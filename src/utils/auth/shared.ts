import { CLAUDE_AI_INFERENCE_SCOPE } from '../../constants/oauth.js'
import { isEnvTruthy } from '../envUtils.js'
import { getErrnoCode } from '../errors.js'

import { isRemoteEnvEnabled } from '../residualFinalEnvGates.js'
export type ApiKeySource =
  | 'ANTHROPIC_API_KEY'
  | 'apiKeyHelper'
  | '/login managed key'
  | 'none'

/**
 * CCR and Claude Desktop spawn the CLI with OAuth and should never fall back
 * to the user's ~/.claude/settings.json API-key config (apiKeyHelper,
 * env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN). Those settings exist for
 * the user's terminal CLI, not managed sessions. Without this guard, a user
 * who runs `claude` in their terminal with an API key sees every CCD session
 * also use that key — and fail if it's stale/wrong-org.
 */
export function isManagedOAuthContext(): boolean {
  // Official REMOTE densable.
  let isRemote = isRemoteEnvEnabled()
  return isRemote || process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop'
}

/**
 * densable `z` — WeakMap host → slot. Same shape as the other hover-rest
 * host slots. There is no shared helper in storageV5 or this file; `jfe`
 * is the oauth slot (`jfe.of(U().host)`).
 */
export class WeakOwnerCache<T> {
  #e: () => T
  #t = new WeakMap<object, T>()
  constructor(e: () => T) {
    this.#e = e
  }
  of(e: object): T {
    const t = this.#t.get(e)
    if (t !== undefined) return t
    const o = this.#e()
    this.#t.set(e, o)
    return o
  }
}

/**
 * Official `oj` (2.1.301 #851): true when an error (or its cause chain) is a
 * disk-full / quota-exceeded error (`ENOSPC` or `EDQUOT`).
 */
export function isDiskFullError(err: unknown): boolean {
  let cur: unknown = err
  for (let i = 0; i < 5 && cur !== null && typeof cur === 'object'; i++) {
    const code = getErrnoCode(cur)
    if (code === 'ENOSPC' || code === 'EDQUOT') {
      return true
    }
    cur = (cur as { cause?: unknown }).cause
  }
  return false
}

/**
 * Official `YX` (2.1.301 #851): thrown when OAuth token refresh fails because
 * the disk or quota holding the config directory is full.
 */
export class OAuthRefreshDiskFullError extends Error {
  constructor() {
    super(
      'OAuth access token could not be refreshed: the disk that holds the Claude Code config directory, or the disk quota on it, is full; delete files you no longer need on that disk and try again',
    )
    this.name = 'OAuthRefreshDiskFullError'
  }
}

/**
 * Check if the user has Claude.ai authentication scope
 * @private Only call this if you're OAuth / auth related code!
 */
export function shouldUseClaudeAIAuth(scopes: string[] | undefined): boolean {
  return Boolean(scopes?.includes(CLAUDE_AI_INFERENCE_SCOPE))
}

export function isOAuthTokenExpired(expiresAt: number | null): boolean {
  if (expiresAt === null) {
    return false
  }

  const bufferTime = 5 * 60 * 1000
  const now = Date.now()
  const expiresWithBuffer = now + bufferTime
  return expiresWithBuffer >= expiresAt
}
