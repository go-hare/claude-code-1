/**
 * Shared leaf constants and helpers extracted from leftoverUnique.ts to break
 * the static-value cycle cloudRefuse.ts ↔ leftoverHeadlessClient.ts ↔ leftoverUnique.ts.
 *
 * All exports are re-exported by leftoverUnique.ts so external callers stay unchanged.
 */
import { sleep } from 'src/utils/sleep.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  logRemoteCreatePermissionModeNotTaken,
  logRemoteCreatePermissionModeTaken,
} from './leftoverHeadlessCopy.js'
import {
  CLOUD_SYNC_CONSENT_KIND,
  UNATTENDED_SERVING_CONSENT_KIND,
} from './cloudSession/consentAndDialogs.js'
import type { HeadlessCloudNotApplied } from './cloudSession/controlRouting.js'
import { DEVICE_MCP_CONSENT_KIND } from './cloudSession/deviceMcpConsent.js'

/** gold `zi` @202288000 — PWt set_permission_mode timeout. */
const PERMISSION_MODE_PUSH_TIMEOUT_MS = 300_000
/** gold `Bi` @202288010 */
const PERMISSION_MODE_PUSH_RETRY_MS = [400, 1200] as const
/** gold `Gi` @202288020 */
const PERMISSION_MODE_PUSH_RETRY_WINDOW_MS = 5000
/** gold `qje` @191133040 — clip cap used by clipOfflineError. */
const CLOUD_ENVELOPE_STRING_CAP = 200

/** gold `C7n` @202288040 */
export const PERMISSION_MODE_PUSH_GAVE_UP_IDLE =
  "Switch permission modes away and back once to keep this session's mode: it couldn't be saved on the server, so the session may fall back to default after idling."
/** gold `Ki` @202288150 */
export const PERMISSION_MODE_PUSH_GAVE_UP =
  "Switch permission modes away and back once: this session's mode couldn't be saved on the server."
/** gold `Ji` @202288230 */
export const PERMISSION_MODE_PUSH_SESSION_INACTIVE =
  "This session's permission mode couldn't be saved: the server says the session isn't active. Switch modes away and back once it is."

/** gold `Lre.kind` @202287586 */
export const CLOUD_SYNC_OFFLINE_KIND = 'cloud_sync_offline'
/** densable `Lre.result` @202287582 */
export const CLOUD_SYNC_OFFLINE_RESULTS = ['continue', 'unanswered'] as const
/** densable `Lre.default` @202287582 */
export const CLOUD_SYNC_OFFLINE_DEFAULT = 'unanswered' as const

/** gold Di `sync_offline.title` @181891599 */
export const CLOUD_SYNC_OFFLINE_TITLE = 'File sync is offline for this session'
/** gold Di `sync_offline.body` @181891599 */
export const CLOUD_SYNC_OFFLINE_BODY =
  'Changes are no longer being copied between this project directory and the cloud session until service is restored. Your session will continue without file sync and Claude will run its tools on your local files only instead.'

/** gold `Hoe` @195753406 — lastError clip 200 + ellipsis. */
function clipOfflineError(r: string): string {
  return r.length <= CLOUD_ENVELOPE_STRING_CAP
    ? r
    : `${r.slice(0, CLOUD_ENVELOPE_STRING_CAP - 1)}…`
}

/**
 * gold `xWt` @202287816 — `cloud_sync_offline` copy.
 */
export function cloudSyncOfflineCopy(opts: {
  folder: string
  attempts: number
  lastError?: string
}): {
  folder: string
  title: string
  body: string
  attempts: number
  lastError?: string
} {
  const s =
    opts.lastError === undefined
      ? undefined
      : clipOfflineError(opts.lastError.replace(/\s+/g, ' ').trim())
  return {
    folder: opts.folder,
    title: CLOUD_SYNC_OFFLINE_TITLE,
    body: CLOUD_SYNC_OFFLINE_BODY,
    attempts: opts.attempts,
    ...(s !== undefined && s !== '' && { lastError: s }),
  }
}

/**
 * gold `Zi` @202288489 — retryable permission-mode POST.
 */
export function isRetryablePermissionModePost(e: {
  outcome: string
  cause?: string
  status?: number
}): boolean {
  return (
    e.outcome === 'failed' &&
    (e.cause === 'network' ||
      (e.cause === 'http' &&
        e.status !== undefined &&
        (e.status >= 500 || e.status === 429)))
  )
}

export type PermissionModePostResult = {
  outcome: string
  cause?: string
  status?: number
}

/**
 * gold `PWt` @202288606 — create `set_permission_mode` push wrap.
 * Posts via `manager.postControlRequest` / `sendPayloadToRemoteSession`.
 */
export function pushCreatePermissionMode(opts: {
  manager: {
    postControlRequest: (
      req: { subtype: string; [key: string]: unknown },
      extra?: {
        answerExpected?: boolean
        background?: boolean
        timeoutMs?: number
        signal?: AbortSignal
      },
    ) => {
      posted: Promise<PermissionModePostResult>
      response: Promise<unknown>
    }
  }
  mode: string
  surface: string
  sessionId: string
  superseded: () => boolean
  observedMode?: () => string | undefined
  seededModeReported?: () => boolean
  onRefused?: (posted: Promise<PermissionModePostResult>) => void
  onGaveUp?: (copy: string) => void
  onTaken?: () => void
  linkDown?: () => boolean
  now?: () => number
  delay?: (ms: number) => Promise<void>
}): Promise<PermissionModePostResult> {
  const now = opts.now ?? Date.now
  const delay = opts.delay ?? sleep
  const x = (T: Record<string, unknown>) => {
    logEvent('tengu_remote_create_permission_mode_push', {
      surface:
        opts.surface as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      mode: opts.mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      kind: String(
        T.kind,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      posted_mode: String(
        T.postedMode,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome: String(
        T.outcome,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  const P = (): boolean => {
    const T = opts.observedMode?.()
    return (
      opts.superseded() ||
      (T !== undefined &&
        T !== opts.mode &&
        (T !== 'default' || (opts.seededModeReported?.() ?? false)))
    )
  }
  const O = async (
    T: string,
    j: string,
    A = now(),
    L = 1,
  ): Promise<{
    result: PermissionModePostResult
    response: Promise<unknown> | null
  }> => {
    const U = new AbortController()
    const N = opts.manager.postControlRequest(
      { subtype: 'set_permission_mode', mode: T },
      {
        answerExpected: false,
        background: true,
        timeoutMs: PERMISSION_MODE_PUSH_TIMEOUT_MS,
        signal: U.signal,
      },
    )
    N.response.catch(() => {})
    const V = await N.posted
    x({ ...V, kind: j, postedMode: T, attempt: L })
    if (V.outcome === 'accepted') return { result: V, response: N.response }
    U.abort()
    if (P()) {
      x({ kind: j, postedMode: T, outcome: 'superseded' })
      return { result: V, response: null }
    }
    const B = PERMISSION_MODE_PUSH_RETRY_MS[L - 1]
    if (
      B !== undefined &&
      isRetryablePermissionModePost(V) &&
      now() - A < PERMISSION_MODE_PUSH_RETRY_WINDOW_MS
    ) {
      await delay(B)
      if (!P()) return O(T, j, A, L + 1)
      x({ kind: j, postedMode: T, outcome: 'superseded' })
      return { result: V, response: null }
    }
    x({ kind: j, postedMode: T, outcome: 'gave_up' })
    if (!(V.outcome === 'failed' && V.cause === 'closed')) {
      opts.onGaveUp?.(
        V.outcome === 'session_inactive'
          ? PERMISSION_MODE_PUSH_SESSION_INACTIVE
          : j === 'push'
            ? PERMISSION_MODE_PUSH_GAVE_UP_IDLE
            : PERMISSION_MODE_PUSH_GAVE_UP,
      )
    }
    return { result: V, response: null }
  }
  return O(opts.mode, 'push').then(({ result: V, response: N }) => {
    if (V.outcome === 'accepted' && N) {
      N.then(
        () => {
          x({ kind: 'push', postedMode: opts.mode, outcome: 'taken' })
          opts.onTaken?.()
          logRemoteCreatePermissionModeTaken(opts.mode)
        },
        (j: unknown) => {
          logRemoteCreatePermissionModeNotTaken(opts.mode, j)
          x({ kind: 'push', postedMode: opts.mode, outcome: 'unanswered' })
        },
      )
    }
    void opts.onRefused
    void opts.linkDown
    return V
  })
}

/**
 * gold `Xe` @202333532 — host-dialog kinds QUe/Lre/be/Cgt.
 */
export function isHeadlessHostDialogKind(kind: string): boolean {
  return (
    kind === CLOUD_SYNC_CONSENT_KIND ||
    kind === CLOUD_SYNC_OFFLINE_KIND ||
    kind === UNATTENDED_SERVING_CONSENT_KIND ||
    kind === DEVICE_MCP_CONSENT_KIND
  )
}

/** leftover `Qs` @202358474 unique `Xs` copy — keep `applyInterruptCancelQueued`. */
export const CLOUD_MESSAGE_NOT_DELIVERED =
  'Your message was not delivered to the cloud session'

/**
 * gold `So` @202402208 — not_applied_lost / not_applied_kept / preference.
 */
export function groupNotApplied(entries: readonly HeadlessCloudNotApplied[]): {
  not_applied_lost: HeadlessCloudNotApplied[]
  not_applied_kept: HeadlessCloudNotApplied[]
  not_applied_preference: HeadlessCloudNotApplied[]
} {
  return {
    not_applied_lost: entries.filter(({ kind }) => kind === 'lost'),
    not_applied_kept: entries.filter(({ kind }) => kind === 'kept'),
    not_applied_preference: entries.filter(({ kind }) => kind === 'preference'),
  }
}
