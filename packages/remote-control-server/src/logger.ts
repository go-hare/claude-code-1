/** Thin logging wrapper — silent in test environment, uses console in production. */
const isTest =
  process.env.NODE_ENV === 'test' ||
  (typeof Bun !== 'undefined' && !!Bun.env.BUN_TEST)

export function isDebugPayloadLoggingEnabled(): boolean {
  return process.env.RCS_DEBUG_PAYLOADS === '1'
}

export function log(...args: unknown[]): void {
  if (!isTest) console.log(...args)
}

export function error(...args: unknown[]): void {
  if (!isTest) console.error(...args)
}
