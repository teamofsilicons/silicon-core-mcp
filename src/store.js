import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import pg from 'pg'
import { log } from './log.js'

export function connect(url, max = 5) {
  if (!url) throw new Error('Set DATABASE_URL to the address of the Postgres database')
  const db = new pg.Pool({
    connectionString: url, max, application_name: 'silicon-core-mcp',
    connectionTimeoutMillis: 5000, query_timeout: 10_000,
  })
  // A lost idle connection must not end the process. The pool opens a new one.
  db.on('error', () => log('warn', 'Lost a database connection'))
  return db
}

// Two updates at once wait for each other. Only add things here: the version before still runs with this database if we go back.
export async function migrate(db) {
  await db.query(`BEGIN;
    SELECT pg_advisory_xact_lock(hashtext('silicon-core-mcp migrate'));
    CREATE TABLE IF NOT EXISTS subscriptions (
      services text NOT NULL, id text NOT NULL, payload bytea NOT NULL, PRIMARY KEY (services, id));
    CREATE TABLE IF NOT EXISTS tickets (
      id bytea PRIMARY KEY, payload bytea NOT NULL, expires_at timestamptz NOT NULL);
    COMMIT`)
}

// Saved sign-ins stay with the services that issued them. With other addresses the service starts empty.
export const services = ({ accounts, ting }) => accounts + ' ' + ting

export class Vault {
  constructor(key) {
    if (key?.length !== 32) throw new Error('Expected a 32-byte storage key')
    this.key = key
  }

  seal(name, value) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(name))
    const bytes = cipher.update(JSON.stringify(value))
    return Buffer.concat([nonce, bytes, cipher.final(), cipher.getAuthTag()])
  }

  open(name, payload) {
    const cipher = createDecipheriv('aes-256-gcm', this.key, payload.subarray(0, 12), { authTagLength: 16 })
    cipher.setAAD(Buffer.from(name))
    cipher.setAuthTag(payload.subarray(-16))
    return JSON.parse(Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()]))
  }
}

// The SDK owns the subscription lifecycle. The receiver credential is saved in the same row.
export class Subscriptions {
  constructor(db, vault, services, sessionFor) {
    Object.assign(this, { db, vault, services, sessionFor })
  }

  async put(record) {
    const session = this.sessionFor(record.principal)
    if (!session) throw new Error('No active Ting receiver')
    await this.db.query(`INSERT INTO subscriptions (services, id, payload) VALUES ($1, $2, $3)
      ON CONFLICT (services, id) DO UPDATE SET payload = excluded.payload`,
    [this.services, record.id, this.vault.seal(record.id, { ...record, session })])
  }

  async get(id) {
    const { rows: [row] } = await this.db.query(
      'SELECT payload FROM subscriptions WHERE services = $1 AND id = $2', [this.services, id])
    if (row) return this.vault.open(id, row.payload)
  }

  async delete(id) {
    const { rowCount } = await this.db.query(
      'DELETE FROM subscriptions WHERE services = $1 AND id = $2', [this.services, id])
    return rowCount > 0
  }

  async *listByName(name) {
    const { rows } = await this.db.query('SELECT id, payload FROM subscriptions WHERE services = $1', [this.services])
    for (const { id, payload } of rows) {
      const record = this.vault.open(id, payload)
      if (record.name === name) yield record
    }
  }
}

// One-use login tickets. Only a hash of the ticket is saved, next to the encrypted sign-in it stands for.
export class Tickets {
  constructor(db, vault, services) {
    Object.assign(this, { db, vault })
    this.id = slt => createHash('sha256').update(services + ' ' + slt).digest()
  }

  async save(slt, session, expiresAt) {
    const id = this.id(slt)
    await this.db.query('INSERT INTO tickets (id, payload, expires_at) VALUES ($1, $2, $3)',
      [id, this.vault.seal('ticket:' + id.toString('hex'), session), expiresAt])
    setTimeout(() => this.clean().catch(() => log('warn', 'Could not delete expired tickets')),
      Date.parse(expiresAt) - Date.now() + 1000).unref()
  }

  // Deletes and reads in one step, so a ticket works once, whoever asks at the same time.
  async take(slt) {
    const id = this.id(slt)
    const { rows: [row] } = await this.db.query(
      'DELETE FROM tickets WHERE id = $1 RETURNING payload, expires_at > $2 AS valid', [id, new Date(Date.now())])
    if (row?.valid) return this.vault.open('ticket:' + id.toString('hex'), row.payload)
  }

  async clean() {
    await this.db.query('DELETE FROM tickets WHERE expires_at <= $1', [new Date(Date.now())])
  }
}
