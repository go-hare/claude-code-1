import { logForDebugging } from 'src/utils/debug.js'
import { logEvent } from 'src/services/analytics/index.js'
import { isTrustedDeviceActiveForOrg } from '../../bridge/trustedDevice.js'
import { BOUND_CREATE_MAX_EVENTS } from './consentAndDialogs.js'

const BOUND_CREATE_KEEP_SUBTYPES = new Set([
  'set_permission_mode',
  'set_mcp_permission_mode_override',
  'set_max_thinking_tokens',
  'mcp_toggle',
])

/** densable `J` @179762360 — control_request subtype on a create event. */
function boundCreateControlSubtype(event: {
  data?: { type?: string; request?: { subtype?: string } }
}): string | undefined {
  const n = event.data?.request
  return event.data?.type === 'control_request' &&
    typeof n?.subtype === 'string'
    ? n.subtype
    : undefined
}

/** densable `K` @179762400 — event kept on bound create. */
export function isBoundCreateKeptEvent(event: {
  data?: { type?: string; request?: { subtype?: string } }
}): boolean {
  if (event.data?.type === 'user') return true
  const n = boundCreateControlSubtype(event)
  return n !== undefined && BOUND_CREATE_KEEP_SUBTYPES.has(n)
}

/**
 * densable `Fnn` @179762510 — bound-create body extras.
 * Throws if bound and events > 16. Does not invent a signature.
 */
export function boundCreateSessionBody(opts: {
  deviceBinding?: {
    deviceUUID: string
    kid: string
    signature: string
    issuedAt: string
  }
  events?: Array<{ data: { type?: string; request?: { subtype?: string } } }>
  environmentVariables?: Record<string, string>
  title?: string
  requestElevatedTier?: boolean
  repositoriesTrusted?: boolean
  deferFirstPrompt?: boolean
}): Record<string, unknown> {
  const n = opts.deviceBinding
  const events = opts.events ?? []
  const o = n
    ? events.filter(
        r =>
          isBoundCreateKeptEvent(r) &&
          !(opts.deferFirstPrompt && r.data?.type === 'user'),
      )
    : events
  if (n && o.length > BOUND_CREATE_MAX_EVENTS) {
    throw new Error(
      `session create allows at most ${BOUND_CREATE_MAX_EVENTS} initial events, got ${o.length}`,
    )
  }
  const s = n ? {} : (opts.environmentVariables ?? {})
  return {
    ...(opts.title && { title: opts.title }),
    events: o.map(r => ({ payload: r.data })),
    ...(Object.keys(s).length > 0 && { environment_variables: s }),
    ...(n && {
      target_device_id: n.deviceUUID,
      bind_attestation: { kid: n.kid, signature: n.signature },
      bind_attestation_issued_at: n.issuedAt,
      ...(opts.requestElevatedTier && { security_tier: 'elevated' }),
      ...(opts.repositoriesTrusted && { repositories_trusted: true }),
    }),
  }
}

/** densable `xbo` @179761980 — redact bind signature for logs. */
export function redactBindAttestation<
  T extends { bind_attestation?: { signature?: string } },
>(e: T): T {
  const n = e.bind_attestation
  if (!n) return e
  return { ...e, bind_attestation: { ...n, signature: '<redacted>' } }
}

type BoundCreateAsk =
  | { kind: 'off' }
  | { kind: 'no_token' }
  | { kind: 'ask'; proofHeaders?: Record<string, string> }

type BoundCreateTrust =
  | { kind: 'off' }
  | { kind: 'send'; proofHeaders?: Record<string, string> }
  | { kind: 'not_sent'; why?: string }

function boundCreateResponseStatus(r: unknown): number | undefined {
  if (typeof r === 'object' && r !== null && 'status' in r) {
    const s = (r as { status: unknown }).status
    if (typeof s === 'number') return s
  }
}

function boundCreateRefusalLabel(r: unknown): string {
  if (typeof r === 'object' && r !== null && 'data' in r) {
    const data = (r as { data: unknown }).data
    if (typeof data === 'object' && data !== null && 'error' in data) {
      const reason = (data as { error?: { reason?: unknown } }).error?.reason
      if (typeof reason === 'string' && reason.length > 0) return reason
    }
  }
  return 'refused'
}

/**
 * densable `nzt` @185905017 — attested create POST after QGt prep.
 * Wrap: JGt + elevated-ask 4xx retry. No reregister / Far key store.
 */
async function nzt<T>(
  e: {
    buildBody: (attestation?: unknown, repositoriesTrusted?: boolean) => unknown
    post: (body: unknown, headers?: Record<string, string>) => Promise<T>
    dropRepositoriesTrustedOn4xx?: boolean
  },
  r: {
    ask: BoundCreateAsk
    trust: BoundCreateTrust
    firstPromptDeferred: boolean
    attestation: unknown
  },
): Promise<{
  response: T
  bind: { ok: true }
  attested: true
  firstPromptDeferred: boolean
}> {
  const { ask: s, trust: g, firstPromptDeferred: h, attestation: b } = r
  const D: { refusal?: string } = {}
  const throughJGt =
    g.kind === 'send' || e.dropRepositoriesTrustedOn4xx === true
  const postOnce = (
    trusted: boolean | undefined,
    headers?: Record<string, string>,
  ) => e.post(e.buildBody(b, trusted), headers)
  const viaJGt = (headers: Record<string, string> | undefined) =>
    postCreateDropRepositoriesTrusted(
      (trusted, hdrs) =>
        postOnce(trusted, hdrs) as Promise<
          T & { status: number; data?: unknown }
        >,
      headers,
      { kind: 'send' },
      D,
    ) as Promise<T>
  const askHeaders = s.kind === 'ask' ? s.proofHeaders : undefined
  let F = throughJGt
    ? await viaJGt(askHeaders)
    : await postOnce(undefined, askHeaders)
  const status = boundCreateResponseStatus(F)
  if (
    s.kind === 'ask' &&
    status !== undefined &&
    status >= 400 &&
    status < 500
  ) {
    const W = boundCreateRefusalLabel(F)
    logForDebugging(
      `[deviceBind] the create that asked for the elevated tier got ${status} (${W}); repeating the bound create without the ask`,
    )
    F = throughJGt
      ? await viaJGt(undefined)
      : await postOnce(undefined, undefined)
  }
  return {
    response: F,
    bind: { ok: true },
    attested: true,
    firstPromptDeferred: h,
  }
}

/**
 * densable `QGt` @185903716 — bound create POST wrap.
 * No key.sign → post unsigned (`bind: sign` fail path).
 */
export async function postBoundCreateSession<T>(opts: {
  prepared?:
    | { ok: true; value: { sign: () => Promise<unknown> } }
    | { ok: false }
  buildBody: (attestation?: unknown, repositoriesTrusted?: boolean) => unknown
  post: (body: unknown, headers?: Record<string, string>) => Promise<T>
  dropRepositoriesTrustedOn4xx?: boolean
  firstPromptDeferred?: boolean
  callerSendsFirstPrompt?: boolean
  drops?: { envVars?: boolean; events?: string[] }
  ask?: BoundCreateAsk
  trust?: BoundCreateTrust
}): Promise<{
  response: T
  bind: { ok: true } | { ok: false; error?: string } | undefined
  attested: boolean
  firstPromptDeferred: boolean
}> {
  if (!opts.prepared?.ok) {
    return {
      response: await opts.post(opts.buildBody(undefined)),
      bind: opts.prepared,
      attested: false,
      firstPromptDeferred: false,
    }
  }
  const w = await opts.prepared.value.sign()
  if (!w) {
    logForDebugging('[deviceBind] bound create unsigned: sign returned empty')
    return {
      response: await opts.post(opts.buildBody(undefined)),
      bind: { ok: false, error: 'sign' },
      attested: false,
      firstPromptDeferred: false,
    }
  }
  const s = opts.drops ?? { envVars: false, events: [] as string[] }
  const droppedEvents = s.events ?? []
  logEvent('tengu_device_bind_prepared', {
    dropped_env_vars: Boolean(s.envVars) as never,
    dropped_events: droppedEvents.length as never,
  })
  const D = [...(s.envVars ? ['environment_variables'] : []), ...droppedEvents]
  if (D.length > 0) {
    // biome-ignore format: gold QGt @185903716 source-locks D.join(", ")
    logForDebugging(`[deviceBind] bound create dropped ${D.join(", ")}`)
  }
  const ask = opts.ask ?? { kind: 'off' as const }
  const firstPromptDeferred = Boolean(
    opts.firstPromptDeferred ??
      (opts.callerSendsFirstPrompt === true && ask.kind !== 'off'),
  )
  if (firstPromptDeferred) {
    logForDebugging(
      '[deviceBind] bound create leaves the first prompt out: this client sends it signed once the permission mode it pushes has been stored',
    )
  }
  const q = opts.trust ?? { kind: 'off' as const }
  if (q.kind === 'not_sent') {
    logForDebugging(
      `[deviceBind] bound create goes without repositories_trusted (${q.why})`,
    )
  }
  return nzt(opts, {
    ask,
    trust: q,
    firstPromptDeferred,
    attestation: w,
  })
}

const REPO_TRUST_TAG_TRUSTED = 'config:repo-trusted'

const REPO_TRUST_TAG_NONE = 'config:no-git-repo'

const REPO_TRUST_TAG_DECLINED = 'config:repo-trust-declined'

/** densable `g` @200266839 */
export const REPO_TRUST_POLL_MS = 30000

const REQUEST_COMPUTER_FOLDER = 'request_computer_folder'

/** densable f7r — `repository_trust_required` | declined | unavailable */
const REPO_TRUST_TOOL_ERROR_RE = new RegExp(
  `^(?:<tool_use_error>)?\\s*${REQUEST_COMPUTER_FOLDER}: \\[repository_trust_(required|declined|unavailable)\\]`,
)

export type RepositoryTrustState =
  | 'trusted'
  | 'no_repository'
  | 'declined'
  | 'not_marked'

export type RepositoryTrustToolError = 'required' | 'declined' | 'unavailable'

/** densable `S`/`Ztr` @200266163 */
export function repositoryTrustFromTags(tags: unknown): RepositoryTrustState {
  const t = new Set(
    Array.isArray(tags)
      ? tags.filter((r): r is string => typeof r === 'string')
      : [],
  )
  if (t.has(REPO_TRUST_TAG_TRUSTED)) return 'trusted'
  if (t.has(REPO_TRUST_TAG_NONE)) return 'no_repository'
  return t.has(REPO_TRUST_TAG_DECLINED) ? 'declined' : 'not_marked'
}

/** densable `Ztr` @200266163 — `S(session.tags)`. */
export function repositoryTrustFromSession(session: {
  tags?: unknown
  session_context?: { tags?: unknown }
}): RepositoryTrustState {
  return repositoryTrustFromTags(session.tags ?? session.session_context?.tags)
}

/** densable `u7r` @200266196 */
export function repositoryTrustNeedsDecision(
  state: RepositoryTrustState,
): boolean {
  return state === 'not_marked' || state === 'declined'
}

/** densable `mVt` @200266252 */
export function repositoryTrustVisible(
  state: RepositoryTrustState,
  showNotMarked: boolean,
): RepositoryTrustState | undefined {
  return state === 'not_marked' && !showNotMarked ? undefined : state
}

/**
 * densable `An` @202438808 — `e===void 0?void 0:mVt(e.current(),Kle())`.
 * `Kle()` = trusted-device policy enforced (`isTrustedDeviceActiveForOrg`).
 */
export function repositoryTrustFromPoll(
  poll: { current: () => RepositoryTrustState | undefined } | undefined,
): RepositoryTrustState | undefined {
  if (poll === undefined) return undefined
  const state = poll.current()
  return state === undefined
    ? undefined
    : repositoryTrustVisible(state, isTrustedDeviceActiveForOrg())
}

/** densable `f7r` @200266544 — parse `repository_trust_required|declined|unavailable`. */
export function parseRepositoryTrustToolError(
  text: string,
): RepositoryTrustToolError | undefined {
  const n = REPO_TRUST_TOOL_ERROR_RE.exec(text)?.[1]
  return n === 'required' || n === 'declined' || n === 'unavailable'
    ? n
    : undefined
}

/**
 * densable `g7r` @200266839 — coalesced poll. Wrap: one in-flight, 30s reuse.
 */
export function coalescedSessionPoll<T>(opts: {
  read: () => Promise<T>
  initial?: Promise<T>
  now?: () => number
}): {
  current: () => T | undefined
  refresh: (force?: { force?: boolean }) => Promise<T | undefined>
  onChanged: (cb: () => void) => () => void
} {
  const now = opts.now ?? Date.now
  let o: T | undefined
  let n: number | undefined
  let s: Promise<T | undefined> | undefined
  const listeners = new Set<() => void>()
  const run = (i: Promise<T>): Promise<T | undefined> => {
    const d = i
      .then(
        l => {
          n = now()
          if (l !== o) {
            o = l
            for (const cb of listeners) cb()
          }
          return l
        },
        () => {
          n = now()
          return o
        },
      )
      .then(v => {
        if (s === d) s = undefined
        return v
      })
    s = d
    return d
  }
  const f = () => run(Promise.resolve().then(opts.read))
  if (opts.initial !== undefined) void run(opts.initial)
  return {
    current: () => o,
    refresh: i => {
      if (s !== undefined) {
        if (i?.force !== true) return s
        return s.then(() => f())
      }
      if (
        i?.force !== true &&
        n !== undefined &&
        now() - n < REPO_TRUST_POLL_MS
      ) {
        return Promise.resolve(o)
      }
      return f()
    },
    onChanged: cb => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
  }
}

/**
 * densable `JGt` @185904619 — drop `repositories_trusted` after 4xx and retry.
 */
export async function postCreateDropRepositoriesTrusted<
  T extends { status: number; data?: unknown },
>(
  post: (trusted: boolean, headers?: Record<string, string>) => Promise<T>,
  headers: Record<string, string> | undefined,
  trust: { kind: string },
  refusal: { refusal?: string },
): Promise<T> {
  if (trust.kind !== 'send' || refusal.refusal !== undefined) {
    return post(false, headers)
  }
  const h = await post(true, headers)
  if (h.status < 400 || h.status >= 500) return h
  const b =
    typeof h.data === 'object' && h.data !== null && 'error' in h.data
      ? String(
          (h.data as { error?: { reason?: string } }).error?.reason ??
            'unnamed',
        )
      : 'unnamed'
  if (b === 'unnamed' && headers !== undefined) return h
  refusal.refusal = b
  logForDebugging(
    `[deviceBind] the create that carried repositories_trusted got ${h.status} (${b}); repeating it without the field`,
  )
  return post(false, headers)
}
