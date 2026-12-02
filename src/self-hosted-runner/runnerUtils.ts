/**
 * Pure leaf constants & helpers shared across self-hosted-runner modules
 * (`sessionSeed`, `launcherHooks`, `sessionHooks`, `rootRunner`, `gitPrepare`,
 * `orchestrator`, `scmConnector`).
 *
 * Must NOT import any sibling `src/self-hosted-runner/*` modules.
 */

/** densable `J2h` — fs op stuck timeout (HV wrapper) */
export const SEED_FS_OP_TIMEOUT_MS = 5_000

/** densable default checkout hook timeout (30 min) */
export const DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS = 1_800_000

/** densable `Dd` — integer parse (NaN if invalid) */
export function parseDenseInt(raw: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return Number.NaN
  return Math.trunc(n)
}

/** densable `tR` — promise timeout */
export async function withTimeoutMs<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        reject(new Error(`${label} timed out after ${ms}ms`))
      },
      Math.min(ms, 2_147_483_647),
    )
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    // densable: e.catch(()=>{}) — swallow late rejection of original
    promise.catch(() => {})
  }
}

/** densable `TE` — redact secrets in log lines */
export function redactLogText(text: string): string {
  return text
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^@/\s]+@/gi, '$1***:***@')
    .replace(/sk-ant-[A-Za-z0-9_.-]+/g, '[REDACTED]')
    .replace(
      /((?:secret|key|token|password|credential)[^=:\s]*\s*[=:]\s*)\S+/gi,
      '$1***',
    )
}
