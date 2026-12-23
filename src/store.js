import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// The SDK owns the subscription lifecycle. Store the receiver credential in the same transaction.
export class Subscriptions {
  constructor(file, key, sessionFor) {
    if (key.length !== 32) throw new Error('Expected a 32-byte storage key')
    this.key = key
    this.sessionFor = sessionFor
    this.db = new DatabaseSync(file)
    this.db.exec('CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, payload BLOB NOT NULL)')
  }

  async put(record) {
    const session = this.sessionFor(record.principal)
    if (!session) throw new Error('No active Ting receiver')
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(record.id))
    const bytes = cipher.update(JSON.stringify({ ...record, session }))
    const payload = Buffer.concat([nonce, bytes, cipher.final(), cipher.getAuthTag()])
    this.db.prepare('INSERT OR REPLACE INTO subscriptions VALUES (?, ?)').run(record.id, payload)
  }

  decode({ id, payload }) {
    const cipher = createDecipheriv('aes-256-gcm', this.key, payload.subarray(0, 12))
    cipher.setAAD(Buffer.from(id))
    cipher.setAuthTag(payload.subarray(-16))
    return JSON.parse(Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()]))
  }

  async get(id) {
    const row = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id)
    if (row) return this.decode(row)
  }

  async delete(id) {
    return this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(id).changes > 0
  }

  async *listByName(name) {
    for (const row of this.db.prepare('SELECT * FROM subscriptions').all()) {
      const record = this.decode(row)
      if (record.name === name) yield record
    }
  }
}
