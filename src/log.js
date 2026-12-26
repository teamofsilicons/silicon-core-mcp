// One JSON line per message. Never pass tokens, addresses of callbacks or anything an agent sent.
export const log = (level, message, fields) =>
  console[level === 'info' ? 'log' : 'error'](JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }))
