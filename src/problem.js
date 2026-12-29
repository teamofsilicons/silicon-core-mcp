// Every error has the same shape: a code for programs, a message for people, and a hint that says what to do next.
export const problem = (status, code, message, hint, headers) =>
  Response.json({ error: { code, message, hint } }, { status, headers })

const refusals = {
  401: ['unauthorized', 'Silicon authentication required.', 'Send Authorization: Bearer si:<handle>:stk-<hex>. If you do, check the STK in Silicon Accounts.'],
  403: ['forbidden', 'Silicon Accounts does not allow this.', 'Check in Silicon Accounts whether this Silicon is active and may do this.'],
  423: ['locked', 'This Silicon is locked.', 'Its custodian can see why in Silicon Accounts.'],
  429: ['rate_limited', 'Too many requests.', 'Wait a minute, then try again.'],
  503: ['unavailable', 'Silicon Accounts or Ting does not answer.', 'Nothing is wrong with your request. Try again in a minute.'],
}

export function refusal({ status }) {
  if (!refusals[status]) return problem(502, 'bad_answer', 'Silicon Accounts or Ting gave an unexpected answer.', 'Try again later. If it stays, tell the people who run this service.')
  return problem(status, ...refusals[status], status === 401 ? { 'WWW-Authenticate': 'Bearer realm="Silicon"' } : {})
}
