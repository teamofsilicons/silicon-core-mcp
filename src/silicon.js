import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'

const accountsUrl = 'https://accounts.teamofsilicons.com'
const tingUrl = 'https://backend.ting.teamofsilicons.com'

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
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ServiceError(response.status)
  }
  return response.json()
}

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
  #tickets = new Map()
  #ting = new Map()

  constructor(accounts = accountsUrl, ting = tingUrl) {
    this.accounts = accounts
    this.ting = ting
  }

  async authenticate(headers) {
    const { id, stk } = credentials(headers)
    const key = createHash('sha256').update(id + ':' + stk).digest('hex')
    let login = this.#logins.get(key)
    if (!login) {
      login = request(this.accounts + '/v1/silicons/login', null, {
        id, stk, client_label: 'Silicon Core MCP / Accounts CLI',
      }).then(tokens => {
        const account = profile.parse(tokens.account)
        if (account.id !== id || !tokens.access_token || !(tokens.expires_in > 0)) throw new ServiceError()
        const expires = tokens.access_token_expires_at ?? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
        // Leave the ticket lifetime and the CLI's one-minute refresh margin.
        const ttl = Date.parse(expires) - Date.now() - 180_000
        if (!(ttl > 0)) throw new ServiceError()
        const expiry = setTimeout(() => this.#logins.delete(key), ttl).unref()
        return { account, tokens, expires, signedIn: new Date().toISOString(), expiry }
      })
      this.#logins.set(key, login)
    }
    let session
    try {
      session = await login
      const access = session.tokens.access_token
      const me = profile.parse(await request(this.accounts + '/v1/me', access))
      if (me.uuid !== session.account.uuid || me.id !== id) throw new ServiceError(401)
      return {
        me, access,
        issueTicket: () => {
          // Hand off exactly one refresh family. Concurrent callers cannot both take it.
          if (this.#logins.get(key) !== login) throw new ServiceError(409)
          clearTimeout(session.expiry)
          this.#logins.delete(key)
          const slt = 'mcp_slt_' + randomBytes(32).toString('base64url')
          const expires_at = new Date(Date.now() + 120_000).toISOString()
          this.#tickets.set(slt, { session, expires_at })
          setTimeout(() => this.#tickets.delete(slt), 120_000).unref()
          return { slt, expires_at, app_id: 'silicon-accounts', id: me.id }
        },
      }
    } catch (error) {
      if (this.#logins.get(key) === login) {
        this.#logins.delete(key)
        clearTimeout(session?.expiry)
      }
      throw error
    }
  }

  async redeem(slt) {
    const ticket = this.#tickets.get(slt)
    this.#tickets.delete(slt)
    if (!ticket || Date.parse(ticket.expires_at) <= Date.now()) throw new ServiceError(401)
    const { account, tokens, expires, signedIn } = ticket.session
    const me = profile.parse(await request(this.accounts + '/v1/me', tokens.access_token))
    if (me.uuid !== account.uuid || me.id !== account.id) throw new ServiceError(401)
    // shortcut: Accounts CLI 0.8 has no first-party SLT grant, retire when it accepts one.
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

  async checkTing(uuid, token) {
    const me = await request(this.ting + '/v1/me', token)
    if (!me.authenticated || me.kind !== 'silicon' || me.uuid !== uuid) throw new ServiceError(401)
  }
}
