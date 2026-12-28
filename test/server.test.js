import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../server.js'
import { defaults, endpoints, hosts } from '../src/endpoints.js'
import { moveData } from '../src/move.js'
import { connect, migrate, services, Subscriptions, Vault } from '../src/store.js'

const { version: packageVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
// An empty Postgres that these tests may fill, for example postgres://postgres:postgres@localhost:5432/postgres
const db = connect(process.env.TEST_DATABASE_URL)
before(async () => {
  await migrate(db)
  await migrate(db)
})
after(() => db.end())

const accounts = ['scout', 'helper'].map(handle => ({
  id: 'si:' + handle, uuid: randomUUID(), display_name: handle, kind: 'silicon',
}))
const [scout, helper] = accounts
const stk = 'stk-123456789abc'
const secret = 'whsec_' + randomBytes(32).toString('base64')
const subscription = {
  name: 'ting.received', arguments: { type: 'dm.syncChanged', event: 'message.created' },
  delivery: { mode: 'webhook', url: 'https://receiver.example/secret-route', secret }, cursor: null,
}

function message(owner, event = 'message.created') {
  return {
    id: 'msg_' + randomUUID(), for: owner.uuid, type: 'dm.syncChanged',
    created_at: new Date().toISOString(), silent: false, read: false,
    data: { event, conversation_id: 'c:ada::' + owner.id, message_id: '00a' }, metadata: {},
  }
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function fixture(t, { realSender = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'silicon-core-mcp-'))
  const vault = new Vault(randomBytes(32))
  const upstream = { calls: [], revoked: false, denied: false, items: [message(scout)] }
  const mock = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    let data = ''
    for await (const part of req) data += part
    const input = data && JSON.parse(data)
    const bearer = req.headers.authorization?.slice(7)
    upstream.calls.push({ path: url.pathname, params: url.searchParams, input, bearer })
    if (upstream.slow) await delay(upstream.slow)
    function reply(value, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const account = accounts.find(a => a.id === input?.id || bearer?.endsWith(a.uuid) || input?.slt === 'slt_ting_' + a.uuid)
    if (url.pathname === '/v1/silicons/login' && account && input.stk === stk)
      return reply({ account, access_token: 'access_' + account.uuid, refresh_token: 'refresh_secret', expires_in: 1800 })
    if (account && bearer === 'access_' + account.uuid && !upstream.denied) {
      if (url.pathname === '/v1/me') return reply(account)
      if (url.pathname === '/v1/me/short-lived-tokens')
        return reply({ slt: 'slt_' + input.app_id + '_' + account.uuid, app_id: input.app_id, expires_at: new Date(Date.now() + 120000) })
    }
    if (url.pathname === '/v1/session' && account && req.headers['idempotency-key'])
      return reply({ session_token: 'ting_' + account.uuid, identity: account })
    if (account && bearer === 'ting_' + account.uuid && !upstream.revoked) {
      if (url.pathname === '/v1/me') return reply({ ...account, authenticated: true })
      const owned = upstream.items.filter(item => item.for === account.uuid)
      if (url.pathname === '/v1/inbox') return reply({ items: owned, next_cursor: 'cur_abc' })
      const record = owned.find(item => url.pathname === '/v1/inbox/' + item.id)
      if (record) return reply(record)
      return reply({}, 404)
    }
    return reply({ error: { message: 'do not expose ' + stk } }, 401)
  })
  const service = await listen(mock)
  const sockets = new Map()
  const OriginalSocket = globalThis.WebSocket
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = url.toString()
      this.session_id = 'recv_' + randomUUID()
      queueMicrotask(() => this.sendFrame({ op: 'ready', protocol: 'v1' }))
    }
    send(json) {
      const frame = JSON.parse(json)
      this.uuid = frame.session_token.slice(5)
      this.register = frame
      sockets.set(this.uuid, this)
      queueMicrotask(() => this.sendFrame({ op: 'watching_inbox', request_id: frame.request_id }))
    }
    sendFrame(frame) {
      this.onmessage({ data: JSON.stringify({ session_id: this.session_id, ...frame }) })
    }
    close() {
      sockets.delete(this.uuid)
      this.onclose()
    }
  }
  const callbacks = []
  const sender = async request => {
    const body = JSON.parse(request.body)
    callbacks.push({ ...request, value: body })
    if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: upstream.badChallenge ? 'wrong' : body.challenge }) }
    return { status: 204, body: '' }
  }

  const urls = { accounts: service, ting: service, core: 'https://core.example' }
  const stored = () => db.query('SELECT id, payload FROM subscriptions WHERE services = $1', [services(urls)]).then(r => r.rows)
  let app, base
  async function restart() {
    await app?.close()
    app = await createApp({ urls, db, vault, sender: realSender ? undefined : sender })
    base = await listen(app.http)
  }
  t.after(async () => {
    await app.close()
    globalThis.WebSocket = OriginalSocket
    mock.close()
    rmSync(dir, { recursive: true })
    await db.query('DELETE FROM subscriptions WHERE services = $1', [services(urls)])
  })
  await restart()

  const request = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
  })
  async function rpc(method, params = {}, who = scout, modern = false) {
    const headers = { Authorization: 'Bearer ' + who.id + ':' + stk, Accept: 'application/json, text/event-stream' }
    if (modern) {
      headers['Mcp-Method'] = method
      headers['MCP-Protocol-Version'] = '2026-07-28'
      params = { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'openclaw', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      } }
    }
    const response = await request('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), headers)
    const body = await response.json()
    return body.error ? { error: body.error, status: response.status } : body.result
  }
  const call = (name, args, who) => rpc('tools/call', { name, arguments: args }, who)
  return { rpc, call, sockets, request, upstream, restart, stop: () => app.close(), callbacks, stored, dir, service, address: () => base }
}

async function eventually(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for delivery')
}

function verify(request, signingSecret = secret) {
  const { headers, body } = request
  const id = headers['webhook-id']
  const mac = createHmac('sha256', Buffer.from(signingSecret.slice(6), 'base64'))
    .update(id + '.' + headers['webhook-timestamp'] + '.' + body).digest('base64')
  assert.ok(headers['webhook-signature'].split(' ').includes('v1,' + mac))
}

test('authenticated discovery, guide, one-time CLI sign-in and app SLTs', async t => {
  const { rpc, request, call, upstream } = await fixture(t)
  assert.equal((await request('/mcp', '{}')).status, 401)
  assert.equal((await request('/mcp', '{}', { Origin: 'https://attacker.example' })).status, 403)
  assert.equal((await request('/mcp?stk=bad', '{}')).status, 400)
  const bad = await request('/mcp', '{}', { Authorization: 'Bearer si:scout:stk-00000000' })
  assert.equal(bad.status, 401)
  assert.ok(!(await bad.text()).includes(stk))
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'host', version: '1' }, capabilities: {} })
  assert.deepEqual(init.capabilities.events, {})
  const discovery = await rpc('server/discover', {}, scout, true)
  assert.deepEqual(discovery.capabilities.events, {})
  assert.deepEqual(discovery.capabilities.extensions['io.modelcontextprotocol/events'], {})
  const list = await rpc('events/list')
  assert.deepEqual(list.events[0].delivery.sort(), ['poll', 'push', 'webhook'])
  const resource = await rpc('resources/read', { uri: 'silicon://ecosystem/guide' })
  assert.equal(resource.contents[0].text, (await call('silicon_guide')).content[0].text)
  const identity = (await call('silicon_whoami')).content[0].text
  assert.deepEqual(JSON.parse(identity), scout)
  assert.equal(upstream.calls.filter(x => x.path === '/v1/session').length, 0)
  const issued = await call('silicon_slt')
  assert.doesNotMatch(JSON.stringify(issued), /stk-|access_|refresh_secret/)
  const { slt } = JSON.parse(issued.content[0].text)
  assert.match(slt, /^mcp_slt_/)
  const attempts = await Promise.all([request('/login', slt), request('/login', slt)])
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401])
  const response = attempts.find(r => r.ok)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const session = await response.json()
  assert.equal(session.account.uuid, scout.uuid)
  assert.equal(session.refresh_token, 'refresh_secret')
  assert.equal(JSON.parse((await call('silicon_slt', { app_id: 'briefcase' })).content[0].text).slt, 'slt_briefcase_' + scout.uuid)
  upstream.denied = true
  assert.equal((await call('silicon_whoami')).status, 401)
})

test('Ting ownership, pagination and untrusted input', async t => {
  const { upstream, call } = await fixture(t)
  const page = JSON.parse((await call('ting_inbox', { read: false, cursor: 'page&x', limit: 5 })).content[0].text)
  assert.equal(page.next_cursor, 'cur_abc')
  const { params } = upstream.calls.at(-1)
  assert.deepEqual(Object.fromEntries(params), { read: 'false', limit: '5', cursor: 'page&x' })
  const id = page.items[0].id
  assert.equal(page.items[0].data, undefined)
  assert.deepEqual(JSON.parse((await call('ting_get', { id })).content[0].text), upstream.items[0])
  assert.equal((await call('ting_get', { id }, helper)).isError, true)
  await call('ting_get', { id: '../me' })
  await call('ting_inbox', { limit: 101 })
  assert.equal(upstream.calls.filter(c => c.path.startsWith('/v1/inbox')).length, 3)
})

test('verified webhooks isolate accounts, filter DM receipts, rotate keys, survive restart and stop', async t => {
  const { callbacks, rpc, sockets, restart, stored } = await fixture(t)
  const first = await rpc('events/subscribe', subscription)
  assert.match(first.id, /^sub_/)
  assert.equal(first.cursor, null)
  assert.equal(callbacks[0].value.type, 'verification')
  verify(callbacks[0])
  const socket = sockets.get(scout.uuid)
  assert.equal(socket.register.op, 'watch_inbox')
  assert.equal(socket.url.includes('ting_'), false)
  const key = 'whsec_' + randomBytes(32).toString('base64')
  const rotated = {
    ...subscription, arguments: { event: 'message.created', type: 'dm.syncChanged' },
    delivery: { ...subscription.delivery, secret: key },
  }
  assert.equal((await rpc('events/subscribe', rotated, scout, true)).id, first.id)
  assert.equal(callbacks.length, 1)
  const other = await rpc('events/subscribe', subscription, helper)
  assert.notEqual(other.id, first.id)
  const good = message(scout)
  socket.sendFrame({ op: 'tings', tings: [
    message(helper), message(scout, 'message.read'), { ...good, silent: true },
    { ...good, session_id: 'another' }, good,
  ] })
  await eventually(() => callbacks.length >= 3)
  const delivered = callbacks[2]
  verify(delivered)
  verify(delivered, key)
  assert.equal(delivered.headers['X-MCP-Subscription-Id'], first.id)
  assert.equal(delivered.headers['webhook-id'], good.id)
  assert.equal(delivered.value.eventId, good.id)
  assert.equal(delivered.value.timestamp, good.created_at)
  assert.deepEqual(delivered.value.data.data, good.data)
  const bytes = Buffer.concat((await stored()).map(row => row.payload))
  assert.ok(bytes.length)
  for (const token of [stk, 'ting_' + scout.uuid, key, 'secret-route']) assert.equal(bytes.includes(token), false)
  await restart()
  const { name, arguments: args, delivery: { mode, url } } = subscription
  const removal = { name, arguments: args, delivery: { mode, url } }
  await rpc('events/unsubscribe', removal, helper)
  assert.equal(sockets.has(helper.uuid), false)
  const large = message(scout)
  large.data.body = 'a'.repeat(100000)
  sockets.get(scout.uuid).sendFrame({ op: 'silent_digest', tings: [large] })
  await eventually(() => callbacks.length >= 4)
  assert.equal(callbacks[3].value.data.silent, true)
  assert.equal(callbacks[3].value.data.truncated, true)
  assert.equal(callbacks[3].value.eventId, large.id)
  verify(callbacks[3], key)
  await rpc('events/unsubscribe', removal)
  await rpc('events/unsubscribe', removal)
  assert.equal(sockets.size, 0)
  await restart()
  assert.equal(sockets.size, 0)
})

test('webhook verification failure and invalid filters never activate a receiver', async t => {
  const { rpc, sockets, upstream, callbacks } = await fixture(t)
  const invalid = await rpc('events/subscribe', { ...subscription, arguments: { for: helper.uuid } })
  assert.equal(invalid.error.code, -32602)
  assert.equal(callbacks.length, 0)
  upstream.badChallenge = true
  const result = await rpc('events/subscribe', subscription)
  assert.equal(result.error.code, -32015)
  assert.equal(result.error.data.reason, 'challenge_failed')
  assert.equal(sockets.size, 0)
})

test('production sender refuses loopback destinations', async t => {
  const { rpc, sockets } = await fixture(t, { realSender: true })
  const result = await rpc('events/subscribe', {
    ...subscription, delivery: { ...subscription.delivery, url: 'https://127.0.0.1/callback' },
  })
  assert.equal(result.error.code, -32015)
  assert.equal(sockets.size, 0)
})

test('polling and a live MCP stream share one receiver but never another Silicon’s events', { timeout: 5000 }, async t => {
  const { request, rpc, sockets } = await fixture(t)
  const params = { name: 'ting.received', arguments: { app: 'dm' } }
  assert.deepEqual((await rpc('events/poll', params)).events, [])
  assert.deepEqual((await rpc('events/poll', params, helper)).events, [])
  const socket = sockets.get(scout.uuid)
  const response = await request('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/stream', params }), {
    'X-Silicon-ID': scout.id, Authorization: 'Bearer ' + stk, Accept: 'application/json, text/event-stream',
  })
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.getReader()
  let output = ''
  async function until(value) {
    while (!output.includes(value)) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      output += Buffer.from(chunk.value).toString()
    }
  }
  await until('notifications/events/active')
  assert.equal(sockets.get(scout.uuid), socket)
  const item = message(scout)
  socket.sendFrame({ op: 'tings', tings: [item] })
  await until(item.id)
  assert.match(output, /notifications\/events\/event/)
  await reader.cancel()
  assert.deepEqual((await rpc('events/poll', params)).events.map(e => e.eventId), [item.id])
  assert.deepEqual((await rpc('events/poll', params, helper)).events, [])
  assert.deepEqual((await rpc('events/poll', params)).events, [])
})

test('Ting revocation stops new webhook deliveries', async t => {
  const { rpc, upstream, callbacks, sockets } = await fixture(t)
  await rpc('events/subscribe', subscription)
  upstream.revoked = true
  const socket = sockets.get(scout.uuid)
  socket.sendFrame({ op: 'tings', tings: [message(scout)] })
  await eventually(() => upstream.calls.some(c => c.path === '/v1/me' && c.bearer?.startsWith('ting_')))
  socket.sendFrame({ op: 'paused', reason: 'session_expired' })
  await eventually(() => !sockets.has(scout.uuid))
  await delay(30)
  assert.ok(!callbacks.some(c => c.value.eventId))
})

test('expired CLI tickets and stored webhook subscriptions stay expired', async t => {
  const { call, rpc, request, sockets, restart } = await fixture(t)
  const ticket = JSON.parse((await call('silicon_slt')).content[0].text)
  const sub = await rpc('events/subscribe', { ...subscription, ttlMs: 60_000 })
  assert.ok(sub.id)
  assert.equal(sockets.size, 1)
  const future = Date.now() + 121_000
  t.mock.method(Date, 'now', () => future)
  assert.equal((await request('/login', ticket.slt)).status, 401)
  await restart()
  assert.equal(sockets.size, 0)
})

test('a dropped Ting socket reconnects and resumes the same subscription', async t => {
  const { rpc, sockets, callbacks } = await fixture(t)
  const sub = await rpc('events/subscribe', subscription)
  const first = sockets.get(scout.uuid)
  first.close()
  await eventually(() => sockets.has(scout.uuid) && sockets.get(scout.uuid) !== first)
  const ting = message(scout)
  sockets.get(scout.uuid).sendFrame({ op: 'tings', tings: [ting] })
  await eventually(() => callbacks.length >= 2)
  assert.equal(callbacks[1].headers['X-MCP-Subscription-Id'], sub.id)
  assert.equal(callbacks[1].value.eventId, ting.id)
  verify(callbacks[1])
})

test('addresses: flag, then environment, then default, and https only', () => {
  assert.deepEqual(endpoints(), defaults)
  const env = { SILICON_ACCOUNTS_BACKEND_URL: 'https://accounts.example/', SILICON_TING_BACKEND_URL: '' }
  assert.deepEqual(endpoints([], env), { ...defaults, accounts: 'https://accounts.example' })
  assert.equal(endpoints(['--accounts-backend-url', 'http://localhost:9100'], env).accounts, 'http://localhost:9100')
  for (const bad of ['http://accounts.example', 'https://user:pass@accounts.example', 'https://accounts.example/v1', 'accounts.example'])
    assert.throws(() => endpoints([], { SILICON_ACCOUNTS_BACKEND_URL: bad }), /accounts-backend-url must be an https address/)
  // Another Accounts or Ting never sees the saved sign-ins of these.
  const names = [defaults, { ...defaults, accounts: 'https://a.example' }, { ...defaults, ting: 'https://a.example' }].map(services)
  assert.equal(new Set(names).size, 3)
})

test('answers only to its own address, and hands out its own addresses', async t => {
  const { address, service } = await fixture(t)
  const as = async (host, path = '/login.py') => {
    const [response] = await once(get(address() + path, { headers: { Host: host } }), 'response')
    return { status: response.statusCode, text: Buffer.concat(await response.toArray()).toString() }
  }
  assert.equal((await as('core.example')).status, 200)
  for (const host of ['core.teamofsilicons.com', 'attacker.example']) assert.equal((await as(host)).status, 403)
  // The name of the versions before 0.2 keeps working next to the new one, and only there.
  assert.deepEqual(hosts(defaults.core).slice(0, 2), ['backend.core.teamofsilicons.com', 'core.teamofsilicons.com'])
  // Kubernetes and the load balancer ask with the address of the pod.
  for (const path of ['/healthz', '/readyz']) {
    const { status, text } = await as('10.0.0.7:8080', path)
    assert.equal(status, 200)
    assert.deepEqual(JSON.parse(text), { status: 'ok', version: packageVersion, commit: 'unknown' })
  }
  const health = await as('10.0.0.7:8080', '/health')
  assert.equal(health.status, 200)
  const metrics = JSON.parse(health.text)
  assert.equal(metrics.service, 'silicon-core-mcp')
  assert.equal(typeof metrics.requests_total, 'number')
  assert.equal(typeof metrics.process.pid, 'number')
  const helper = (await as('core.example', '/login.py')).text
  assert.ok(helper.includes('CORE = "https://core.example"') && helper.includes(`ACCOUNTS = "${service}"`))
  assert.ok((await as('core.example', '/')).text.includes('curl -fsS https://core.example/login.py'))
  const source = readFileSync(new URL('../login.py', import.meta.url), 'utf8')
  assert.ok(source.includes(`CORE = "${defaults.core}"`) && source.includes(`ACCOUNTS = "${defaults.accounts}"`))
})

// Stands in for this release's silicon-accounts: it finds a sign-in only in the folder of its Accounts address.
const accountsCli = String.raw`#!/usr/bin/env node
const { existsSync, readFileSync } = require('node:fs')
const { values, positionals } = require('node:util').parseArgs({ allowPositionals: true, options: {
  json: { type: 'boolean' }, offline: { type: 'boolean' }, 'accounts-backend-url': { type: 'string' },
} })
const state_dir = process.env.SILICON_HOME + '/.accounts'
const commands = {
  'config home': () => ({ state_dir }),
  'login status': () => {
    const url = new URL(values['accounts-backend-url'] || process.env.SILICON_ACCOUNTS_BACKEND_URL).href.replace(/\/+$/, '')
    const folder = String(new URLSearchParams([[url.replace(/^https:\/\//, ''), '']])).slice(0, -1)
    const file = state_dir + '/backends/' + folder + '/session.json'
    const saved = existsSync(file) && JSON.parse(readFileSync(file))
    if (saved?.url !== url) return { authenticated: false }
    return { authenticated: true, kind: saved.kind, id: saved.account.id, uuid: saved.account.uuid, url }
  },
}
console.log(JSON.stringify(commands[positionals.join(' ')]()))
`

// An agent's computer: login.py, silicon-accounts and a private home. status() asks silicon-accounts who is signed in.
async function computer(t) {
  const { address, call, dir, service } = await fixture(t)
  const home = join(dir, 'home')
  const state = join(home, '.accounts')
  mkdirSync(home, { mode: 0o700 })
  const install = cli => writeFileSync(join(dir, 'silicon-accounts'), cli, { mode: 0o755 })
  install(accountsCli)
  const run = (command, args, input = '', env = {}) => new Promise(done => {
    const child = execFile(command, args, { env: { PATH: dir + ':' + process.env.PATH, HOME: home, SILICON_HOME: home, ...env } },
      (error, out, err) => done({ error, out, err }))
    child.stdin.end(input)
  })
  const login = async ({ accounts = service, core = address() } = {}) => {
    const { slt } = JSON.parse((await call('silicon_slt')).content[0].text)
    const result = await run('python3', ['login.py', scout.id, ...accounts ? ['--accounts-backend-url', accounts] : []],
      slt + '\n', { SILICON_CORE_BACKEND_URL: core })
    assert.doesNotMatch(result.out + result.err, /mcp_slt_|access_|refresh_/)
    return result
  }
  const status = async (accounts = service) => {
    const { out } = await run(join(dir, 'silicon-accounts'), ['login', 'status', '--json'], '', { SILICON_ACCOUNTS_BACKEND_URL: accounts })
    const { authenticated, id, uuid, url } = JSON.parse(out)
    return authenticated ? { id, uuid, url } : false
  }
  return { login, status, state, service, install, file: join(state, 'backends', encodeURIComponent(service), 'session.json') }
}

const signedIn = url => ({ id: scout.id, uuid: scout.uuid, url })
const mode = path => statSync(path).mode & 0o777

test('login.py signs the agent in, as silicon-accounts itself reports', async t => {
  const { login, status, service, file } = await computer(t)
  assert.match((await login({ accounts: '' })).err, /Unexpected Silicon account/)
  assert.match((await login({ accounts: 'http://accounts.example' })).err, /https address/)
  assert.equal(await status(), false)
  assert.match((await login()).out, /Installed Accounts session/)
  assert.deepEqual(await status(), signedIn(service))
  assert.equal(mode(file), 0o600)
  for (let path = dirname(file); !path.endsWith('home'); path = dirname(path)) assert.equal(mode(path), 0o700)
  // Another ticket never replaces that sign-in.
  const before = readFileSync(file)
  assert.match((await login()).err, /Session exists/)
  assert.deepEqual(readFileSync(file), before)
})

test('login.py finds the folder of an https Accounts', async t => {
  const { login, status, state } = await computer(t)
  const accounts = 'https://accounts.example'
  const core = createServer((req, res) => res.end(JSON.stringify({ url: accounts, kind: 'silicon', account: scout, access_token: 'fake' })))
  t.after(() => core.close())
  assert.match((await login({ accounts, core: await listen(core) })).out, /Installed Accounts session/)
  assert.deepEqual(await status(accounts), signedIn(accounts))
  assert.ok(existsSync(join(state, 'backends', 'accounts.example', 'session.json')))
})

test('login.py leaves the session.json of earlier versions alone', async t => {
  const { login, status, state, service } = await computer(t)
  const earlier = join(state, 'session.json')
  const text = JSON.stringify({ url: service, kind: 'silicon', account: scout, access_token: 'earlier' })
  mkdirSync(state, { mode: 0o700 })
  writeFileSync(earlier, text, { mode: 0o600 })
  assert.equal(await status(), false)
  assert.match((await login()).out, /Installed Accounts session/)
  assert.deepEqual(await status(), signedIn(service))
  assert.equal(readFileSync(earlier, 'utf8'), text)
})

test('login.py keeps nothing when silicon-accounts does not see the sign-in', async t => {
  const { login, state, service, install, file } = await computer(t)
  const other = JSON.stringify({ authenticated: true, ...helper, url: service })
  // An older CLI refuses the unknown flag. The others answer, but not with this sign-in.
  for (const answer of ['exit 2', 'echo null', `echo '{"authenticated":false}'`, `echo '${other}'`]) {
    install(`#!/bin/sh\nif [ "$1" = config ]; then echo '${JSON.stringify({ state_dir: state })}'; else ${answer}; fi\n`)
    const { error, out, err } = await login()
    assert.ok(error && !out.includes('Installed'))
    assert.match(err, /Update silicon-accounts/)
    assert.deepEqual(readdirSync(dirname(file)), [])
  }
})

test('login.py refuses a home that is not private or is a symlink', async t => {
  const { login, status, state } = await computer(t)
  mkdirSync(state)
  chmodSync(state, 0o755)
  assert.match((await login()).err, /private Accounts home/)
  chmodSync(state, 0o700)
  mkdirSync(join(state, 'elsewhere'), { mode: 0o700 })
  symlinkSync('elsewhere', join(state, 'backends'))
  assert.match((await login()).err, /private Accounts home/)
  assert.deepEqual(readdirSync(join(state, 'elsewhere')), [])
  assert.equal(await status(), false)
})

test('a login ticket works once and survives a restart', async t => {
  const { call, request, restart } = await fixture(t)
  const { slt } = JSON.parse((await call('silicon_slt')).content[0].text)
  const { rows } = await db.query('SELECT id, payload FROM tickets')
  for (const secret of [slt, 'refresh_secret']) assert.ok(rows.every(r => !Buffer.concat([r.id, r.payload]).includes(secret)))
  await restart()
  const answers = await Promise.all([1, 2, 3].map(() => request('/login', slt)))
  assert.deepEqual(answers.map(r => r.status).sort(), [200, 401, 401])
  const session = await answers.find(r => r.status === 200).json()
  assert.equal(session.account.uuid, scout.uuid)
  assert.equal(session.refresh_token, 'refresh_secret')
})

test('stopping finishes a running request and ends open event streams', { timeout: 10_000 }, async t => {
  const { request, call, sockets, stop, upstream } = await fixture(t)
  const stream = await request('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: 'ting.received' } }), {
    Authorization: 'Bearer ' + scout.id + ':' + stk, Accept: 'application/json, text/event-stream',
  })
  await eventually(() => sockets.size === 1)
  upstream.slow = 500
  const running = call('silicon_whoami')
  await delay(100)
  const started = Date.now()
  await stop()
  assert.ok(Date.now() - started < 5000)
  assert.equal(JSON.parse((await running).content[0].text).id, scout.id)
  await stream.text().catch(() => {})
  assert.equal(sockets.size, 0)
})

// Written by src/store.js of 0.1 (8184d09) with a key of 32 times the byte 7.
const oldRecord = 'lOtDpI+DslueYmK8IzNZMQkQh9uLvqFTM3mijwoXHJomRk/fvvzNICCXQKE46qqpvomnQvxK0Ah02AgM3/W73SWFdzOd2PxPYfbo3RPNHBqebTxBDnZWVsfWjnpBFYiB8W2a6OdjHybGhf4rf1iaWngxiWX0SwyuYsDVz0dQkYGGGJb43wIs0QMSD0rLOEQSYUEj/wq7k/6QnJpxqfDk4HGOLHnQAhCZn8jJxeTp3IwRr5RU25bLgNE='

test('move-data copies the old file once, compares it, and stops at a difference', async t => {
  const from = mkdtempSync(join(tmpdir(), 'silicon-core-old-'))
  const where = 'move-data ' + randomUUID()
  t.after(async () => {
    rmSync(from, { recursive: true })
    await db.query('DELETE FROM subscriptions WHERE services = $1', [where])
  })
  const vault = new Vault(Buffer.alloc(32, 7))
  const move = (options = {}) => moveData({ from, db, vault, services: where, ...options })
  await assert.rejects(move(), /subscriptions.sqlite is missing/)

  const old = new DatabaseSync(join(from, 'subscriptions.sqlite'))
  old.exec('CREATE TABLE subscriptions (id TEXT PRIMARY KEY, payload BLOB NOT NULL)')
  const add = (id, payload) => old.prepare('INSERT INTO subscriptions VALUES (?, ?)').run(id, payload)
  add('sub_old', Buffer.from(oldRecord, 'base64'))
  for (const id of ['Z', 'a', 'é🌿', 'x'.repeat(300)]) add(id, vault.seal(id, { id, name: 'ting.received', long: 'ö'.repeat(5000) }))
  const before = readFileSync(join(from, 'subscriptions.sqlite'))

  await assert.rejects(move({ vault: new Vault(randomBytes(32)) }), /does not open old record 1 of 5/)
  const store = new Subscriptions(db, vault, where, () => 'ting')
  assert.equal(await store.get('sub_old'), undefined)
  const first = await move()
  assert.deepEqual([first.old, first.copied, first.already_there], [5, 5, 0])
  assert.deepEqual({ ...await move(), copied: 5, already_there: 0 }, first)
  const record = await store.get('sub_old')
  assert.equal(record.session, 'ting_old')
  assert.equal(record.note, 'ünï 🌿')
  assert.deepEqual(readFileSync(join(from, 'subscriptions.sqlite')), before)

  // Something newer in the new database is never replaced.
  await store.put({ ...record, principal: 'p', note: 'newer' })
  add('late', vault.seal('late', { id: 'late' }))
  await assert.rejects(move(), /differs from the old data/)
  assert.equal((await store.get('sub_old')).note, 'newer')
  assert.equal(await store.get('late'), undefined)
  old.close()
})
