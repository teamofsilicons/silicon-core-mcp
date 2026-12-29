import { createHmac, randomUUID } from 'node:crypto'
import { EventsError, EventsExtension, WEBHOOK_SUBSCRIPTION_ID_HEADER } from '@modelcontextprotocol/server/ext/events'
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node'
import { z } from 'zod'
import { log } from './log.js'
import { remember } from './silicon.js'
import { Subscriptions } from './store.js'

const name = 'ting.received'
const fields = z.record(z.string(), z.unknown())
const payload = z.object({
  id: z.string().min(1), type: z.string().min(1), created_at: z.iso.datetime({ offset: true }),
  for: z.uuid(), from: z.string().nullish(), silent: z.boolean(),
  data: fields, metadata: fields, truncated: z.boolean(),
})
const filters = z.strictObject({
  app: z.string().max(80).regex(/^[a-z][a-z0-9_-]*$/).optional().describe('Ting type prefix, e.g. dm.'),
  type: z.string().max(255).regex(/^[\w-]+(?:\.[\w-]+)+$/).optional().describe('Exact Ting type, e.g. dm.syncChanged.'),
  event: z.string().min(1).max(200).optional().describe('Exact data.event, e.g. message.created.'),
})

function matches({ principal }, { data: ting }, args) {
  return principal === ting.for &&
    (!args.app || ting.type.startsWith(args.app + '.')) &&
    (!args.type || ting.type === args.type) &&
    (!args.event || ting.data.event === args.event)
}

// Dots requires the stable event ID in both the body and the signed header.
function signEvent({ body, headers }, record, id) {
  const keys = [record.secret]
  if (record.previousSecret?.expiresAt > Date.now()) keys.push(record.previousSecret.secret)
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signatures = keys.map(key => createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
    .update(`${id}.${timestamp}.${body}`).digest('base64'))
  return { ...headers, 'webhook-id': id, 'webhook-timestamp': timestamp,
    'webhook-signature': signatures.map(s => 'v1,' + s).join(' ') }
}

async function publish(handle, uuid, sessionId, frame) {
  if (frame.session_id !== sessionId || frame.webhook_id || !Array.isArray(frame.tings)) return
  for (const item of frame.tings) {
    if (item?.for !== uuid || (item.session_id && item.session_id !== sessionId)) continue
    if (item.silent && frame.op !== 'silent_digest') continue
    const parsed = payload.safeParse({ ...item, silent: frame.op === 'silent_digest', truncated: false })
    if (!parsed.success) continue
    const ting = parsed.data
    if (Buffer.byteLength(JSON.stringify(ting)) > 64 * 1024) {
      const event = ting.data.event
      ting.data = typeof event === 'string' && event.length <= 200 ? { event } : {}
      ting.metadata = {}
      ting.truncated = true
    }
    await handle.emit({ eventId: ting.id, timestamp: ting.created_at, data: ting })
  }
}

// A direct receiver preserves Ting's routing and digest schedule without marking anything read.
function receive(api, uuid, token, handle, revoked) {
  let socket, reconnect, signedIn, stopped = false, failures = 0
  let ready = Promise.withResolvers()
  const url = new URL('/v1/ws?protocol=v1', api.ting)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  function connect() {
    if (stopped) return
    const ws = socket = new WebSocket(url)
    let sessionId, authorized = false
    const timeout = setTimeout(() => ws.close(), 12_000)
    const healthy = setTimeout(() => { failures = 0 }, 60_000)
    ws.onmessage = ({ data }) => {
      if (stopped || ws !== socket) return
      let frame
      try { frame = JSON.parse(data) } catch { return ws.close() }
      if (frame.op === 'ready' && frame.protocol === 'v1' && frame.session_id && !sessionId) {
        sessionId = frame.session_id
        ws.send(JSON.stringify({ op: 'watch_inbox', request_id: randomUUID(), session_token: token }))
      } else if (frame.op === 'watching_inbox' && sessionId && frame.session_id === sessionId) {
        clearTimeout(timeout)
        authorized = true
        signedIn = remember(30_000, () => api.checkTing(uuid, token))
        ready.resolve()
      } else if (frame.op === 'error' || frame.op === 'paused') {
        signedIn = undefined
        ws.close()
      } else if (authorized && ['tings', 'silent_digest'].includes(frame.op)) {
        publish(handle, uuid, sessionId, frame).catch(() => ws.close())
      }
    }
    ws.onerror = () => ws.close()
    ws.onclose = async () => {
      signedIn = undefined
      clearTimeout(timeout)
      clearTimeout(healthy)
      if (stopped) return
      const previous = ready
      ready = Promise.withResolvers()
      // A restored feed can reconnect with nobody waiting for this particular attempt.
      ready.promise.catch(() => {})
      previous.reject(new EventsError('resourceExhausted', 'Ting receiver unavailable. Retry the subscription.'))
      if (!authorized) api.forgetTing(uuid)
      try {
        await api.checkTing(uuid, token)
      } catch (error) {
        if ([401, 403].includes(error.status)) {
          if (!stopped) revoked()
          return
        }
      }
      if (!stopped) reconnect = setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures++ + Math.random() * 500))
    }
  }
  connect()
  return {
    token, get ready() { return ready.promise }, ids: new Set(),
    // Ting ends the connection when it hears of a sign-out. So while it is open, one answer is good for 30 seconds.
    check: () => signedIn ? signedIn() : api.checkTing(uuid, token),
    close() {
      stopped = true
      clearTimeout(reconnect)
      ready.reject(new EventsError('forbidden', 'Ting receiver closed.'))
      socket.close()
    },
  }
}

export async function tingEvents(api, { db, vault, services }, sender = nodeWebhookSender()) {
  const feeds = new Map()
  const store = new Subscriptions(db, vault, services, uuid => feeds.get(uuid)?.token)
  const extension = new EventsExtension({
    getPrincipal: ctx => ctx.http.authInfo.clientId,
    webhookTtlMs: 24 * 60 * 60 * 1000,
    webhookStore: store,
    async webhookSender(request) {
      const event = JSON.parse(request.body)
      if (event.eventId) {
        const record = await store.get(request.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER])
        if (!record || record.expiresAt <= Date.now() || record.url !== request.url ||
            !matches(record, event, record.arguments)) return { status: 410, body: '' }
        try {
          const feed = feeds.get(record.principal)
          await (feed?.token === record.session ? feed.check() : api.checkTing(record.principal, record.session))
        } catch (error) {
          if ([401, 403].includes(error.status)) return { status: 410, body: '' }
          return { error: 'connection_refused' }
        }
        return sender({ ...request, headers: signEvent(request, record, event.eventId) })
      }
      return sender(request)
    },
    // The SDK's own texts name the subscription and the event. Others can hold the address of a webhook, so only their kind is logged.
    onerror: error => log('warn', 'MCP event delivery failed',
      { reason: error.message.startsWith('webhook subscription ') ? error.message : error.code ?? error.name }),
    // For everybody together, up to 64 KiB each. The default of 10,000 is more than the memory of the pod.
    emitBuffer: { maxEvents: 1000 },
  })
  const handle = extension.registerEvent(name, {
    description: 'A Ting delivered to this Silicon. For new DMs use type dm.syncChanged and event message.created. Read the referenced message with DM.',
    inputSchema: filters, payloadSchema: payload, emitOnly: true, replay: false, match: matches,
    async onSubscribe({ principal, subscriptionId }) {
      const feed = attach(principal, subscriptionId, await api.receiverToken(principal))
      try { await feed.ready } catch (error) {
        detach(principal, subscriptionId)
        throw error
      }
    },
    onUnsubscribe: ({ principal, subscriptionId }) => detach(principal, subscriptionId),
  })

  function attach(uuid, id, token) {
    if (!feeds.has(uuid)) {
      const feed = receive(api, uuid, token, handle, () => {
        api.forgetTing(uuid)
        for (const subscriptionId of [...feed.ids]) {
          handle.terminate(new EventsError('forbidden', 'Ting sign-in ended.'), { subscriptionId })
            .catch(() => log('warn', 'Could not end a revoked subscription'))
        }
      })
      feeds.set(uuid, feed)
    }
    const feed = feeds.get(uuid)
    feed.ids.add(id)
    return feed
  }

  function detach(uuid, id) {
    const feed = feeds.get(uuid)
    if (feed?.ids.delete(id) && !feed.ids.size) {
      feed.close()
      feeds.delete(uuid)
    }
  }

  // Restored webhook records have no SDK expiry timer until the first refresh.
  const timers = new Map()
  const expireAfter = (delay, id, principal) => timers.set(id, setTimeout(async () => {
    timers.delete(id)
    try {
      const current = await store.get(id)
      if (current && current.expiresAt <= Date.now()) await store.delete(id)
      if (!current || current.expiresAt <= Date.now()) detach(principal, id)
    } catch {
      log('warn', 'Could not check an expired subscription')
      expireAfter(60_000, id, principal)
    }
  }, delay).unref())
  await store.load()
  for await (const { id, principal, session, expiresAt } of store.listByName(name)) {
    if (expiresAt <= Date.now()) {
      await store.delete(id)
      continue
    }
    api.restoreTing(principal, session)
    attach(principal, id, session).ready.catch(() => log('warn', 'Reconnecting to Ting'))
    expireAfter(expiresAt - Date.now(), id, principal)
  }

  return {
    extension, restored: timers.size,
    // Takes no new Tings, and gives the deliveries that already started some time to arrive.
    async close(wait) {
      for (const timer of timers.values()) clearTimeout(timer)
      for (const feed of feeds.values()) feed.close()
      await extension.settled({ signal: AbortSignal.timeout(wait) }).catch(() => log('warn', 'Stopped with unfinished event deliveries'))
    },
  }
}
