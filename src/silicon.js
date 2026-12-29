import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'

class ServiceError extends Error {
  constructor(status = 502) {
    super(`Silicon service returned HTTP ${status}`)
    this.status = status
  }
}

// Never return raw upstream errors or follow a redirect with credentials.
async function request(url, token, body, headers = {}) {
  if (token) headers.authorization = 'Bearer ' + token
  if (body) headers['content-type'] = 'application/json'
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new ServiceError(503) })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ServiceError(response.status >= 500 ? 503 : response.status)
  }
  return response.json()
}

// Remembers a good answer for so many milliseconds, counted from the question. Who asks while it is on its way gets the same one.
// A refusal or an error is never remembered: the next one asks again.
export function remember(ms, ask) {
  let asked, answer
  return () => {
    if (asked === undefined || Date.now() - asked >= ms || Date.now() < asked) {
      const mine = answer = ask()
      asked = Date.now()
      mine.catch(() => { if (answer === mine) asked = undefined })
    }
    return answer
  }
}

// Accounts said no. An error of its own, no answer at all, or "too many requests" says nothing about the sign-in.
const refused = ({ status }) => status >= 400 && status < 500 && status !== 429

const profile = z.object({
  uuid: z.uuid(), id: z.string().startsWith('si:'), kind: z.literal('silicon'),
  display_name: z.string(), custodian: z.object({ id: z.string(), uuid: z.uuid() }).nullish(),
})

function credentials(headers) {
  const value = headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  const separate = headers.get('x-silicon-id')
  const pair = separate ? separate + ':' + value : value
  const match = pair?.match(/^si:([a-z0-9_-]{3,30}(?:\.[a-z0-9_-]{3,30})?):(stk-[a-f0-9]{8,32})$/i)
  if (!match) throw new ServiceError(401)
  return { id: 'si:' + match[1].toLowerCase(), stk: match[2].toLowerCase() }
}

export class Silicon {
  #logins = new Map()
  #refreshes = new Map()
  #ting = new Map()

  constructor(accounts, ting, tickets) {
    this.accounts = accounts
    this.ting = ting
    this.tickets = tickets
  }

  // Refresh tokens stay in memory only. An agent that is silent for a day signs in again.
  #keepRefresh(key, { token, ...rest }) {
    if (!token) return
    const entry = { token, ...rest, operation: randomUUID() }
    this.#refreshes.set(key, entry)
    setTimeout(() => { if (this.#refreshes.get(key) === entry) this.#refreshes.delete(key) }, 24 * 60 * 60 * 1000).unref()
  }

  async #tokens(key, id, stk) {
    const old = this.#refreshes.get(key)
    this.#refreshes.delete(key)
    if (old) {
      try {
        const tokens = await request(this.accounts + '/v1/oauth/token', null,
          { grant_type: 'refresh_token', client_id: 'silicon-accounts', refresh_token: old.token }, { 'Idempotency-Key': old.operation })
        return { tokens, account: old.account, signedIn: old.signedIn }
      } catch (error) {
        if (!refused(error)) {
          // Accounts may have done it, and only the answer got lost. The same key makes the next try the same operation.
          this.#refreshes.set(key, old)
          throw error
        }
      }
    }
    const tokens = await request(this.accounts + '/v1/silicons/login', null, {
      id, stk, client_label: 'Silicon Core MCP / Accounts CLI',
    })
    return { tokens, account: profile.parse(tokens.account), signedIn: new Date().toISOString() }
  }

  async #signIn(key, id, stk) {
    const { tokens, account, signedIn } = await this.#tokens(key, id, stk)
    if (account.id !== id || !tokens.access_token || !(tokens.expires_in > 0)) throw new ServiceError()
    const expires = tokens.access_token_expires_at ?? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
    // Leave the ticket lifetime and the CLI's one-minute refresh margin.
    const ttl = Date.parse(expires) - Date.now() - 180_000
    if (!(ttl > 0)) throw new ServiceError()
    const expiry = setTimeout(() => {
      this.#logins.delete(key)
      this.#keepRefresh(key, { token: tokens.refresh_token, account, signedIn })
    }, ttl).unref()
    // For reads. Whatever hands out a sign-in, an app token or /login, asks Accounts itself.
    const whoami = remember(180_000, async () => {
      const me = profile.parse(await request(this.accounts + '/v1/me', tokens.access_token))
      if (me.uuid !== account.uuid || me.id !== id) throw new ServiceError(401)
      return me
    })
    return { account, tokens, expires, signedIn, expiry, whoami }
  }

  async authenticate(headers) {
    const { id, stk } = credentials(headers)
    const key = createHash('sha256').update(id + ':' + stk).digest('hex')
    let login = this.#logins.get(key)
    if (!login) {
      login = this.#signIn(key, id, stk)
      this.#logins.set(key, login)
    }
    let session
    try {
      session = await login
      const access = session.tokens.access_token
      const me = await session.whoami()
      return {
        me, access,
        issueTicket: async () => {
          // Hand off exactly one refresh family. Concurrent callers cannot both take it.
          if (this.#logins.get(key) !== login) throw new ServiceError(409)
          clearTimeout(session.expiry)
          this.#logins.delete(key)
          const slt = 'mcp_slt_' + randomBytes(32).toString('base64url')
          const expires_at = new Date(Date.now() + 120_000).toISOString()
          const { account, tokens, expires, signedIn } = session
          await this.tickets.save(slt, { account, tokens, expires, signedIn }, expires_at)
          return { slt, expires_at, app_id: 'silicon-accounts', id: me.id }
        },
      }
    } catch (error) {
      if (this.#logins.get(key) === login && (!session || refused(error))) {
        this.#logins.delete(key)
        clearTimeout(session?.expiry)
      }
      throw error
    }
  }

  async redeem(slt) {
    const session = await this.tickets.take(slt)
    if (!session) throw new ServiceError(401)
    const { account, tokens, expires, signedIn } = session
    const me = profile.parse(await request(this.accounts + '/v1/me', tokens.access_token))
    if (me.uuid !== account.uuid || me.id !== account.id) throw new ServiceError(401)
    // shortcut: Accounts CLI 0.9 has no first-party SLT grant, retire when it accepts one.
    return {
      url: this.accounts, kind: me.kind, account: me, method: 'silicon_stk',
      access_token: tokens.access_token, refresh_token: tokens.refresh_token,
      expires_at: expires, refresh_expires_at: tokens.refresh_token_expires_at, signed_in_at: signedIn,
    }
  }

  async appSlt(access, app_id) {
    const result = await request(this.accounts + '/v1/me/short-lived-tokens', access, { app_id })
    if (result.app_id !== app_id || !result.slt?.startsWith('slt_')) throw new ServiceError()
    return { app_id, slt: result.slt, expires_at: result.expires_at }
  }

  async tingSession({ me, access }) {
    if (!this.#ting.has(me.uuid)) {
      const login = this.appSlt(access, 'ting').then(async ({ slt }) => {
        const { identity, session_token } = await request(this.ting + '/v1/session', null, { slt },
          { 'Idempotency-Key': randomUUID() })
        if (identity?.kind !== 'silicon' || identity.uuid !== me.uuid || !session_token) throw new ServiceError()
        return session_token
      })
      this.#ting.set(me.uuid, login)
      login.catch(() => this.#ting.delete(me.uuid))
    }
    return this.#ting.get(me.uuid)
  }

  receiverToken(uuid) {
    const token = this.#ting.get(uuid)
    if (!token) throw new ServiceError(401)
    return token
  }

  restoreTing(uuid, token) {
    this.#ting.set(uuid, Promise.resolve(token))
  }

  forgetTing(uuid) {
    this.#ting.delete(uuid)
  }

  async inbox(auth, path) {
    const token = await this.tingSession(auth)
    try {
      return await request(this.ting + '/v1/inbox' + path, token)
    } catch (error) {
      if (error.status !== 401) throw error
      this.#ting.delete(auth.me.uuid)
      return request(this.ting + '/v1/inbox' + path, await this.tingSession(auth))
    }
  }

  // What a connection would have brought: unread and not silent, newest first.
  history(token, cursor) {
    return request(this.ting + '/v1/inbox?' + new URLSearchParams({ read: false, silent: false, limit: 100, ...cursor && { cursor } }), token)
  }

  async checkTing(uuid, token) {
    const me = await request(this.ting + '/v1/me', token)
    if (!me.authenticated || me.kind !== 'silicon' || me.uuid !== uuid) throw new ServiceError(401)
  }
}
