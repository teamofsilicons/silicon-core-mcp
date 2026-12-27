import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { totalmem } from 'node:os'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { hostHeaderValidationResponse, originValidationResponse } from '@modelcontextprotocol/server'
import { Silicon } from './src/silicon.js'
import { defaults, endpoints, hosts } from './src/endpoints.js'
import { log } from './src/log.js'
import { protocol } from './src/mcp.js'
import { connect, migrate, services, Tickets, Vault } from './src/store.js'
import { tingEvents } from './src/events.js'

const local = name => new URL(name, import.meta.url)
const { version } = JSON.parse(readFileSync(local('package.json'), 'utf8'))
const release = { version, commit: process.env.GIT_COMMIT_SHA || 'unknown' }

// What agents download names this service's own addresses, so a sign-in never goes to another Core or Accounts.
function page(name, urls) {
  const text = readFileSync(local(name), 'utf8')
  return Object.keys(defaults).reduce((t, app) => t.replaceAll(defaults[app], urls[app]), text)
}

export async function createApp({ urls = defaults, db, vault, sender }) {
  const store = { db, vault, services: services(urls) }
  const tickets = new Tickets(db, vault, store.services)
  await tickets.clean()
  const api = new Silicon(urls.accounts, urls.ting, tickets)
  const allowed = hosts(urls.core)
  const guide = page('GUIDE.md', urls)
  const helper = page('login.py', urls)
  // Only the image has this file. The Dockerfile makes it from plugin/.
  const plugin = existsSync(local('silicon-plugin.zip')) ? readFileSync(local('silicon-plugin.zip')) : null
  const events = await tingEvents(api, store, sender)
  const mcp = protocol(api, events.extension, guide, version)
  let stopping = false, busy = 0
  const started = Date.now()
  const requests = { total: 0, byEndpoint: Object.create(null) }

  async function route(request) {
    const rejection = hostHeaderValidationResponse(request, allowed) ?? originValidationResponse(request, allowed)
    if (rejection) return rejection
    const { pathname, search } = new URL(request.url)
    if (search) return new Response(null, { status: 400 })
    if (request.method === 'GET') {
      if (pathname === '/') return new Response(guide, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
      if (pathname === '/login.py') return new Response(helper)
      if (pathname === '/silicon-plugin.zip' && plugin) return new Response(plugin, { headers: { 'Content-Type': 'application/zip' } })
    }
    if (!['/mcp', '/', '/login'].includes(pathname)) return new Response(null, { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    try {
      if (pathname === '/login') return Response.json(await api.redeem((await request.text()).trim()))
      return await mcp.fetch(request, await api.authenticate(request.headers))
    } catch (error) {
      const status = [401, 403, 423, 429].includes(error.status) ? error.status : 502
      return Response.json({ error: status === 401 ? 'Silicon authentication required' : 'Silicon request failed' },
        { status, headers: status === 401 ? { 'WWW-Authenticate': 'Bearer realm="Silicon"' } : {} })
    }
  }

  function storage() {
    try {
      const stat = statfsSync('/')
      return { used_bytes: Number(stat.blocks - stat.bfree) * Number(stat.bsize), total_bytes: Number(stat.blocks) * Number(stat.bsize) }
    } catch {
      return { used_bytes: null, total_bytes: null }
    }
  }

  // /healthz: the program runs. /readyz: its database answers too. /health exposes process metrics.
  // Health checks come with any Host header.
  async function health(path, res) {
    const ok = path === '/healthz' || (!stopping && await db.query({
      text: 'SELECT (SELECT count(*) FROM subscriptions WHERE false) + (SELECT count(*) FROM tickets WHERE false)', query_timeout: 3000,
    }).then(() => true, () => false))
    res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' })
    if (path === '/health') {
      const rss = process.memoryUsage().rss
      res.end(JSON.stringify({
        status: ok ? 'ok' : 'unavailable', service: 'silicon-core-mcp',
        uptime_seconds: Math.floor((Date.now() - started) / 1000),
        memory: { used_bytes: rss, total_bytes: totalmem() }, storage: storage(),
        requests_total: requests.total, requests_by_endpoint: { ...requests.byEndpoint },
        process: { pid: process.pid }, ...release,
      }))
    } else {
      res.end(JSON.stringify({ status: ok ? 'ok' : 'unavailable', ...release }))
    }
  }

  const handler = toNodeHandler({
    async fetch(request) {
      busy++
      try { return await route(request) } finally { busy-- }
    },
  }, { maxRequestBodySize: 128 * 1024 })
  const http = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    if (!['/health', '/healthz', '/readyz'].includes(pathname)) {
      res.once('finish', () => {
        requests.total++
        requests.byEndpoint[pathname] = (requests.byEndpoint[pathname] || 0) + 1
      })
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    if (stopping) res.setHeader('Connection', 'close')
    return ['/health', '/healthz', '/readyz'].includes(pathname) ? health(pathname, res) : handler(req, res)
  })
  // Longer than the 900 seconds after which the load balancer drops a silent connection, so it never sends into a closed one.
  http.keepAliveTimeout = 910_000

  return {
    http, restored: events.restored,
    // Finishes what is running, then ends open event streams, so their hosts connect again. Takes at most 23 seconds.
    async close() {
      stopping = true
      const closed = new Promise(done => http.close(done))
      for (let i = 0; busy && i < 150; i++) await delay(100)
      await mcp.close()
      await events.close(7000)
      await Promise.race([closed, delay(1000, null, { ref: false })])
      http.closeAllConnections()
    },
  }
}

async function main([command, ...args]) {
  if (!['serve', 'migrate', 'move-data'].includes(command))
    throw new Error('Usage: node server.js serve | migrate | move-data --from FOLDER')
  const { DATABASE_URL, MCP_STORAGE_KEY: key, HOST = '127.0.0.1', PORT = 8787 } = process.env
  const db = connect(DATABASE_URL, Number(process.env.DATABASE_MAX_CONNECTIONS || 5))
  if (command === 'migrate') {
    await migrate(db)
    log('info', 'The database is up to date')
    return db.end()
  }
  if (!/^[0-9a-f]{64}$/i.test(key ?? '')) throw new Error('Set MCP_STORAGE_KEY to 32 random bytes in hex')
  const vault = new Vault(Buffer.from(key, 'hex'))
  if (command === 'move-data') {
    const { values: { from } } = parseArgs({ args, options: { from: { type: 'string' } } })
    if (!from) throw new Error('move-data needs --from FOLDER')
    const { moveData } = await import('./src/move.js')
    log('info', 'Copied and compared', await moveData({ from, db, vault, services: services(endpoints([], process.env)) }))
    return db.end()
  }
  const app = await createApp({ urls: endpoints(args, process.env), db, vault })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
    log('info', 'Stopping')
    setTimeout(() => process.exit(1), 25_000).unref()
    await app.close()
    await db.end()
    log('info', 'Stopped')
    process.exit(0)
  })
  app.http.listen(Number(PORT), HOST, () => log('info', 'Listening', { host: HOST, port: Number(PORT), subscriptions: app.restored, ...release }))
}

if (import.meta.main) {
  // Messages of the database can hold its address, so only our own texts and error codes are logged.
  main(process.argv.slice(2)).catch(error => {
    const own = !error.code || String(error.code).startsWith('ERR_')
    log('error', own ? error.message : 'The database refused or did not answer', own ? {} : { code: error.code })
    process.exit(1)
  })
}
