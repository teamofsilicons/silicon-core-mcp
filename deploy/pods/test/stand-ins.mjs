// Plays Accounts, Ting (with its WebSocket) and the webhook address of an AI host, under their real names inside the
// closed test network. check.mjs steers it on port 9000. Nothing here is a real secret.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer as plain } from 'node:http'
import { createServer } from 'node:https'

const account = { id: 'si:scout', uuid: '3f0c5a52-6d0b-4c7e-9a41-0d6a1a3c2b10', display_name: 'Scout', kind: 'silicon' }
const state = { logins: 0, callbacks: [], slow: 0 }
const watchers = new Map(), inbox = []

async function read(req) {
  let text = ''
  for await (const part of req) text += part
  return text
}

const tls = { key: readFileSync('/certs/key.pem'), cert: readFileSync('/certs/cert.pem') }
const server = createServer(tls, async (req, res) => {
  const text = await read(req)
  const reply = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
  const at = req.headers.host + req.url
  const bearer = req.headers.authorization
  if (state.slow) await new Promise(done => setTimeout(done, state.slow))
  if (req.headers.host === 'hooks.example.com') {
    const body = JSON.parse(text)
    if (body.type === 'verification') return reply({ challenge: body.challenge })
    state.callbacks.push({ headers: req.headers, text })
    return res.writeHead(204).end()
  }
  if (at === 'backend.accounts.teamofsilicons.com/v1/silicons/login') {
    state.logins++
    return reply({ account, access_token: 'access', refresh_token: 'refresh', expires_in: 1800 })
  }
  if (at === 'backend.accounts.teamofsilicons.com/v1/me' && bearer === 'Bearer access') return reply(account)
  if (at === 'backend.accounts.teamofsilicons.com/v1/me/short-lived-tokens' && bearer === 'Bearer access')
    return reply({ slt: 'slt_1', app_id: JSON.parse(text).app_id, expires_at: new Date(Date.now() + 120_000) })
  if (at === 'backend.ting.teamofsilicons.com/v1/session') return reply({ session_token: 'ting', identity: account })
  if (at === 'backend.ting.teamofsilicons.com/v1/me' && bearer === 'Bearer ting') return reply({ ...account, authenticated: true })
  if (at.startsWith('backend.ting.teamofsilicons.com/v1/inbox?') && bearer === 'Bearer ting') return reply({ items: inbox })
  reply({}, 401)
})

function frame(value) {
  const data = Buffer.from(JSON.stringify(value))
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
  return Buffer.concat([head, data])
}

// Just enough WebSocket for this test: one short text message from the client, which is always masked.
server.on('upgrade', (req, socket) => {
  const session_id = 'recv_' + randomUUID()
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  socket.write(frame({ op: 'ready', protocol: 'v1', session_id }))
  socket.on('error', () => {})
  socket.on('close', () => watchers.delete(session_id))
  let bytes = Buffer.alloc(0)
  socket.on('data', data => {
    bytes = Buffer.concat([bytes, data])
    if (bytes.length >= 2 && (bytes[0] & 15) === 8) return socket.end(Buffer.from([0x88, 0]))
    const length = bytes[1] & 127
    const start = length === 126 ? 8 : 6
    if (bytes.length < start) return
    const size = length === 126 ? bytes.readUInt16BE(2) : length
    if (bytes.length < start + size) return
    const mask = bytes.subarray(start - 4, start)
    const message = JSON.parse(Buffer.from(bytes.subarray(start, start + size).map((byte, i) => byte ^ mask[i % 4])))
    bytes = Buffer.alloc(0)
    if (message.op !== 'watch_inbox' || message.session_token !== 'ting') return socket.destroy()
    watchers.set(session_id, socket)
    socket.write(frame({ op: 'watching_inbox', session_id, request_id: message.request_id }))
  })
})
server.listen(443)

plain(async (req, res) => {
  const text = await read(req)
  if (req.url === '/ting') {
    const ting = { id: 'msg_' + randomUUID(), for: account.uuid, type: 'dm.syncChanged', created_at: new Date().toISOString(),
      silent: false, read: false, data: { event: 'message.created', text: JSON.parse(text).text }, metadata: {} }
    inbox.unshift(ting)
    for (const [session_id, socket] of watchers) socket.write(frame({ op: 'tings', session_id, tings: [ting] }))
    return res.end(JSON.stringify(ting))
  }
  if (req.url === '/slow') state.slow = Number(text)
  res.end(JSON.stringify({ ...state, watchers: watchers.size }))
}).listen(9000)
