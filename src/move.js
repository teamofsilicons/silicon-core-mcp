import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const checksum = rows => {
  const hash = createHash('sha256')
  for (const { id, payload } of rows) hash.update(id + '\0' + Buffer.from(payload).toString('hex') + '\n')
  return hash.digest('hex')
}

// Copies the subscriptions of the versions before 0.2, which kept them in a SQLite file. The file is only read.
// It can run again: rows that are already there must be the same, and any difference stops it with nothing changed.
export async function moveData({ from, db, vault, services }) {
  const file = join(from, 'subscriptions.sqlite')
  if (!existsSync(file)) throw new Error('subscriptions.sqlite is missing in the folder of the old data')
  const sqlite = new DatabaseSync(file, { readOnly: true })
  const old = sqlite.prepare('SELECT id, payload FROM subscriptions ORDER BY id').all()
  sqlite.close()
  old.forEach(({ id, payload }, n) => {
    try { vault.open(id, Buffer.from(payload)) } catch {
      throw new Error(`MCP_STORAGE_KEY does not open old record ${n + 1} of ${old.length}. Nothing was copied`)
    }
  })
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    let copied = 0
    for (const { id, payload } of old) {
      const { rowCount } = await client.query(
        'INSERT INTO subscriptions (services, id, payload) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [services, id, Buffer.from(payload)])
      copied += rowCount
    }
    const { rows } = await client.query(
      'SELECT id, payload FROM subscriptions WHERE services = $1 AND id = ANY($2) ORDER BY id COLLATE "C"',
      [services, old.map(row => row.id)])
    if (rows.length !== old.length || checksum(rows) !== checksum(old))
      throw new Error('The copy differs from the old data. Nothing was changed')
    await client.query('COMMIT')
    return { old: old.length, copied, already_there: old.length - copied, checksum: checksum(old) }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
