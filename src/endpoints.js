import { parseArgs } from 'node:util'

// Every teamofsilicons.com address this service calls or answers on.
export const defaults = {
  accounts: 'https://backend.accounts.teamofsilicons.com',
  ting: 'https://backend.ting.teamofsilicons.com',
  core: 'https://backend.core.teamofsilicons.com',
}
const local = ['localhost', '127.0.0.1', '[::1]']
// The name of the versions before 0.2 keeps working: people have it in the settings of their AI hosts.
const earlier = 'core.teamofsilicons.com'
export const hosts = core => [new URL(core).hostname, ...core === defaults.core ? [earlier] : [], 'localhost', '127.0.0.1', '::1']

function origin(value, name) {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local.includes(url.hostname))) ||
      url.href !== url.origin + '/')
    throw new Error(`${name} must be an https address without a path (http works for localhost only)`)
  return url.origin
}

// --accounts-backend-url wins over SILICON_ACCOUNTS_BACKEND_URL, which wins over the default. Same for ting and core.
export function endpoints(args = [], env = {}) {
  const flag = app => app + '-backend-url'
  const apps = Object.keys(defaults)
  const { values } = parseArgs({ args, options: Object.fromEntries(apps.map(app => [flag(app), { type: 'string' }])) })
  return Object.fromEntries(apps.map(app => [app, origin(
    values[flag(app)] || env[`SILICON_${app.toUpperCase()}_BACKEND_URL`] || defaults[app], flag(app))]))
}
