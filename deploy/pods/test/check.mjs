// One step of deploy/pods/test.sh, run inside the closed test network: check.mjs STEP. It ends with an error if something is wrong.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { request as http } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const secret = 'whsec_' + Buffer.alloc(32, 9).toString('base64')
const subscription = { name: 'ting.received', arguments: { type: 'dm.syncChanged' }, delivery: { mode: 'webhook', url: 'https://hooks.example.com/callback', secret } }
const signedIn = { Authorization: 'Bearer si:scout:stk-123456789abc', Accept: 'application/json, text/event-stream' }

const call = (host, port, method, path, { body, headers } = {}) => new Promise((done, fail) => {
  const req = http({ host, port, method, path, headers }, async res => {
    try {
      const bytes = Buffer.concat(await res.toArray())
      done({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString() })
    } catch (error) { fail(error) }
  })
  req.on('error', fail)
  req.end(body)
})
const core = (method, path, { host = 'backend.core.teamofsilicons.com', headers, body } = {}) =>
  call('core', 8080, method, path, { body, headers: { Host: host, ...headers } })
const standIns = async (path, body = '') => JSON.parse((await call('stand-ins', 9000, 'POST', path, { body })).text)

async function rpc(method, params = {}) {
  const { status, text } = await core('POST', '/mcp', {
    headers: { 'Content-Type': 'application/json', ...signedIn }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  assert.equal(status, 200, text)
  const { result, error } = JSON.parse(text)
  assert.ok(result, JSON.stringify(error))
  return result
}
const tool = async (name, args = {}) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text)

async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    const value = await Promise.resolve(check()).catch(() => false)
    if (value) return value
    await delay(100)
  }
  assert.fail('waited 30 seconds for ' + what)
}

// Ting says something, and it must arrive once at the webhook, signed, for the subscription of the first step.
async function delivery(text) {
  await until(async () => (await standIns('/state')).watchers === 1, 'the connection to Ting')
  const ting = await standIns('/ting', JSON.stringify({ text }))
  const arrived = async () => (await standIns('/state')).callbacks.filter(c => c.headers['webhook-id'] === ting.id)
  const [{ headers, text: body }] = await until(async () => (await arrived()).length && arrived(), 'the webhook')
  const signature = createHmac('sha256', Buffer.alloc(32, 9)).update(`${ting.id}.${headers['webhook-timestamp']}.${body}`).digest('base64')
  assert.ok(headers['webhook-signature'].split(' ').includes('v1,' + signature))
  assert.equal(JSON.parse(body).data.data.text, text)
  await delay(1000)
  assert.equal((await arrived()).length, 1)
  return headers['x-mcp-subscription-id']
}
const reached = async id => (await standIns('/state')).callbacks.some(c => c.headers['webhook-id'] === id)
const save = (name, value) => writeFileSync('/state/' + name, JSON.stringify(value))
const saved = name => JSON.parse(readFileSync('/state/' + name))

const steps = {
  async ready() {
    await until(async () => (await core('GET', '/readyz')).status === 200, '/readyz')
  },
  // What a stranger sees, under the new and the old name.
  async outside() {
    for (const path of ['/healthz', '/readyz']) {
      const { status, text } = await core('GET', path, { host: '10.1.2.3:8080' })
      assert.equal(status, 200)
      const { version, commit } = JSON.parse(text)
      assert.match(version, /^\d+\.\d+\.\d+$/)
      if (process.env.COMMIT) assert.equal(commit, process.env.COMMIT)
    }
    for (const host of ['backend.core.teamofsilicons.com', 'core.teamofsilicons.com']) {
      const json = { headers: { 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', host }
      assert.equal((await core('POST', '/mcp', json)).status, 401)
      assert.ok((await core('GET', '/', { host })).text.includes('https://backend.core.teamofsilicons.com/login.py'))
      assert.ok((await core('GET', '/login.py', { host })).text.includes('CORE = "https://backend.core.teamofsilicons.com"'))
      const zip = (await core('GET', '/silicon-plugin.zip', { host })).bytes
      assert.equal(zip.subarray(0, 2).toString(), 'PK')
      for (const name of ['plugin.json', 'mcp.json']) assert.ok(zip.includes(name))
      assert.equal((await core('POST', '/mcp', { ...json, headers: { ...json.headers, ...signedIn } })).status, 200)
    }
    assert.equal((await core('GET', '/', { host: 'example.com' })).status, 403)
    assert.equal((await core('GET', '/src/store.js')).status, 404)
  },
  async subscribe() {
    assert.equal((await tool('silicon_whoami')).id, 'si:scout')
    const { id } = await rpc('events/subscribe', subscription)
    assert.equal(await delivery('first'), id)
    save('subscription', id)
    save('ticket', (await tool('silicon_slt')).slt)
  },
  // The service is away. This Ting is only in the inbox.
  async missed() {
    const { id } = await standIns('/ting', JSON.stringify({ text: 'while away' }))
    assert.equal(await reached(id), false)
    save('missed', id)
  },
  // Nobody signs in again: the subscription works by itself after the start, and so does the ticket from before.
  async restored() {
    await steps['caught-up']()
    assert.equal(await delivery('after the restart'), saved('subscription'))
    assert.equal((await standIns('/state')).logins, saved('logins'))
    const body = saved('ticket')
    const answers = await Promise.all([1, 2].map(() => core('POST', '/login', { body })))
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 401])
  },
  async 'caught-up'() {
    await until(() => reached(saved('missed')), 'the Ting from the time without the service')
  },
  async again() {
    assert.equal(await delivery('again'), saved('subscription'))
  },
  // The last step before the stop. Whoever signs in after it does so because of the restart.
  async crowd() {
    await Promise.all(Array.from({ length: 30 }, async () => {
      for (let i = 0; i < 10; i++) assert.equal((await tool('silicon_whoami')).id, 'si:scout')
    }))
    save('logins', (await standIns('/state')).logins)
  },
  // test.sh stops the copy while this request waits for Accounts.
  async running() {
    await tool('silicon_whoami')
    await standIns('/slow', '3000')
    const answer = tool('silicon_whoami')
    await delay(500)
    save('running', true)
    assert.equal((await answer).id, 'si:scout')
    await standIns('/slow', '0')
  },
  async 'no-database'() {
    await until(async () => (await core('GET', '/readyz')).status === 503, '/readyz to say 503')
    assert.equal((await core('GET', '/healthz')).status, 200)
  },
}

await steps[process.argv[2]]()
console.log('ok   ' + process.argv[2])
