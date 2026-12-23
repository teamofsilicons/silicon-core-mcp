import { mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { hostHeaderValidationResponse, originValidationResponse } from '@modelcontextprotocol/server'
import { Silicon } from './src/silicon.js'
import { guide, protocol } from './src/mcp.js'
import { tingEvents } from './src/events.js'

const hosts = ['core.teamofsilicons.com', 'localhost', '127.0.0.1', '::1']
const helper = readFileSync(new URL('login.py', import.meta.url), 'utf8')

export async function createApp({ api = new Silicon(), file, key, sender }) {
  const events = await tingEvents(api, file, key, sender)
  const mcp = protocol(api, events.extension)

  async function route(request) {
    const rejection = hostHeaderValidationResponse(request, hosts) ?? originValidationResponse(request, hosts)
    if (rejection) return rejection
    const { pathname, search } = new URL(request.url)
    if (search) return new Response(null, { status: 400 })
    if (request.method === 'GET') {
      if (pathname === '/healthz') return new Response('ok')
      if (pathname === '/') return new Response(guide, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
      if (pathname === '/login.py') return new Response(helper)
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

  const handler = toNodeHandler({ fetch: route }, { maxRequestBodySize: 128 * 1024 })
  const http = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    return handler(req, res)
  })
  return {
    http,
    async close() {
      http.close()
      http.closeAllConnections()
      await mcp.close()
      events.close()
    },
  }
}

if (import.meta.main) {
  const key = process.env.MCP_STORAGE_KEY
  if (!/^[0-9a-f]{64}$/i.test(key ?? '')) throw new Error('Set MCP_STORAGE_KEY to 32 random bytes in hex')
  process.umask(0o077)
  mkdirSync('data', { recursive: true })
  const app = await createApp({ file: 'data/subscriptions.sqlite', key: Buffer.from(key, 'hex') })
  const port = Number(process.env.PORT ?? 8787)
  app.http.listen(port, '127.0.0.1', () => console.log(`Silicon Core MCP listening on http://127.0.0.1:${port}/mcp`))
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close())
}
