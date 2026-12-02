/**
 * Pure policy-limits, compliance taints, HIPAA stamp, principal, and verdict
 * core extracted from `src/cli/leftoverTulip.ts`.
 *
 * Kept in `src/utils/` with 0 imports from `src/cli/` so `src/utils/` and
 * `src/services/` callers do not create upward layer inversions into `src/cli/`.
 *
 * Gold SEA `/tmp/official-283/package/claude`:
 * leftover `E()` `fLt` wraps leftover `eya` / leftover `C_()`. leftover
 * `h()` @179070612 is a module cache (`hintedEnforcedKeys` / `sessionAttributed`);
 * leftover `hintFromRefusedBody` @179069478. leftover `VDr`/`ldt`/`qDr` catalog
 * wrap. leftover `Jt`/`pLt` catalog lookup wrap. leftover `oe`/`WDr`/`UX`
 * host-cache + leftover `je`/`T`/`L` disk stamp READ
 * (`policy-limits.json.stamp.json`). leftover `zle` sha256 of the principal
 * descriptor. leftover `nGo`/`YIo` AND leftover `hDo`/`_Do`
 * (`tengu_validated_clover` / `tengu_hashed_lark` servedTrue). leftover
 * `Mhe`/`_B` unix-socket placeholder skip. leftover `ODr`/`FGn`/`$Gn`/`GIo`
 * stamp WRITE. leftover `UX`/`jn`/`Ohe` OAuth/WIF/key principal. leftover
 * `KIo` UX()===null fail-open. NEVER `export function Jt`. NEVER `export
 * function oe`. NEVER `export function zle`. NEVER `export function je`.
 * NEVER `export function ODr`. NEVER `export function UX`.
 */
import { logEvent } from '../services/analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { createHash } from 'crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'fs'
import { unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage, isENOENT } from './errors.js'
import { safeParseJSON } from './json.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { jsonStringify } from './slowOperations.js'

export type PolicyEnforcedOrHintedSeams = {
  restrictions?: Record<string, { allowed?: boolean }> | null
  hintedEnforcedKeys?: readonly string[]
  sessionAttributed?: boolean
  eligible?: boolean
}

/** leftover `u` @180888421 next leftover `Yle` */
export const REQUIRE_TRUSTED_DEVICES = 'require_trusted_devices'

/**
 * leftover `eya` — `restrictions[policy].allowed === true` on leftover `h()`.
 */
export function isPolicyEnforced(policy: string): boolean {
  return leftoverPolicyLimitsHost().sessionCache?.[policy]?.allowed === true
}

/**
 * densable `dl` — leftover taint store `t().taints.includes(e)`.
 * Analog is host hintedTaints ∪ complianceTaints (not `isPolicyEnforced`).
 */
export function leftoverTaintsInclude(taint: string): boolean {
  const host = leftoverPolicyLimitsHost()
  return (
    host.hintedTaints.includes(taint) || host.complianceTaints.includes(taint)
  )
}

function createPolicyLimitsVerdict(): NonNullable<
  PolicyLimitsHostCache['verdict']
> {
  return {
    isPolicyAllowed: (e: string) => isPolicyLimitsAllowed(e),
    commandPolicyGateAllows: leftoverGas,
    policyDenyKind: (e: string) => leftoverPolicyLimitsRh(e),
    policyDeniedReason: leftoverPolicyLimitsDp,
    complianceTaintsSettled: leftoverCer,
    policyLimitsCacheLoaded: leftoverVk,
    autoDefaultVerdictState: leftoverMas,
    policyVerdictAbsent: () => leftoverPolicyLimitsDu(),
    principalSeenUnderHipaa: leftoverVkr,
    coreSkills: leftoverHas,
    rememberedCoreSkills: leftoverYas,
  }
}

/**
 * densable PJo — `t().registerVerdict(e)`. Gold init pins leftoverGas /
 * leftoverVk / leftoverMas / leftoverVkr / leftoverCer.
 */
export function leftoverRegisterPolicyLimitsVerdict(): void {
  leftoverPolicyLimitsHost().verdict = createPolicyLimitsVerdict()
}

/**
 * densable sTn — `t().verdict?.complianceTaintsSettled()??!1`.
 * Gold does not auto-PJo.
 */
export function leftoverComplianceTaintsSettled(): boolean {
  return leftoverPolicyLimitsHost().verdict?.complianceTaintsSettled() ?? false
}

/**
 * leftover `C_()` / `bK()` @183094 — firstParty + first-party base URL, then
 * Console API key OR Team/Enterprise OAuth with inference scope.
 */
export function isPolicyLimitsEligible(): boolean {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { CLAUDE_AI_INFERENCE_SCOPE } =
    require('../constants/oauth.js') as typeof import('../constants/oauth.js')
  const { getAnthropicApiKeyWithSource, getClaudeAIOAuthTokens } =
    require('./auth.js') as typeof import('./auth.js')
  const { getAPIProvider, isFirstPartyAnthropicBaseUrl } =
    require('./model/providers.js') as typeof import('./model/providers.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (getAPIProvider() !== 'firstParty') return false
  if (!isFirstPartyAnthropicBaseUrl()) return false
  try {
    const { key: apiKey } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    if (apiKey) return true
  } catch {
    // No API key — continue to OAuth.
  }
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens?.accessToken) return false
  if (!tokens.scopes?.includes(CLAUDE_AI_INFERENCE_SCOPE)) return false
  if (tokens.subscriptionType == null) return true
  return (
    tokens.subscriptionType === 'enterprise' ||
    tokens.subscriptionType === 'team'
  )
}

/** leftover `ze` @179068348 — hinted key cap. */
const POLICY_HINT_CAP = 256

export type PolicyLimitsOnCacheMiss = 'allow' | 'deny' | 'hold'

/** densable `onFailOpenVerdict:"deny"` — leftover `g4o` set. */
export type PolicyLimitsOnFailOpenVerdict = 'deny'

export type PolicyLimitsCatalogEntry = {
  deniedUnder: readonly string[]
  onCacheMiss: PolicyLimitsOnCacheMiss
  /** densable `g4o` — only `"deny"` is present in gold YKr. */
  onFailOpenVerdict?: PolicyLimitsOnFailOpenVerdict
  label: string
  verb: string
  requirementId: string
  serverPopulated?: true
  transcriptScan?: true
  hardBlockUnder?: readonly string[]
  /** Official 2.1.326 #154: omit admin-remedy hint when org policy disables the feature. */
  denialNamesNoRemedy?: true
}

/**
 * leftover `VDr` @176860862 — leftover `ldt`/`qDr` catalog. Gold `...{}`
 * spreads are no-ops. Do not invent leftover `Jt`/`pLt` HIPAA fetch.
 */
export const POLICY_LIMITS_CATALOG: Record<string, PolicyLimitsCatalogEntry> = {
  allow_product_feedback: {
    deniedUnder: ['hipaa', 'zdr'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Feedback',
    verb: 'is',
    requirementId: 'HIPAA-R1',
  },
  allow_web_fetch: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'allow',
    label: 'Web fetch',
    verb: 'is',
    requirementId: 'HIPAA-R3',
  },
  allow_memory_sync: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'allow',
    label: 'Memory sync',
    verb: 'is',
    requirementId: 'HIPAA-R5',
    hardBlockUnder: ['hipaa'],
  },
  allow_design_sync: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'allow',
    label: 'Design sync',
    verb: 'is',
    requirementId: 'HIPAA-R9',
  },
  allow_workflows: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'allow',
    label: 'Workflows',
    verb: 'are',
    requirementId: 'HIPAA-R59',
  },
  allow_quick_web_setup: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'allow',
    label: 'Quick web setup',
    verb: 'is',
    requirementId: 'HIPAA-R60',
  },
  allow_routines: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Routines',
    verb: 'are',
    requirementId: 'HIPAA-R61',
  },
  allow_projects_tool: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'hold',
    label: 'Projects',
    verb: 'are',
    requirementId: 'HIPAA-R17',
    hardBlockUnder: ['hipaa'],
  },
  allow_claude_browser_extension: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'allow',
    label: 'Claude in Chrome',
    verb: 'is',
    denialNamesNoRemedy: true,
    requirementId: 'HIPAA-R34',
  },
  allow_remote_sessions: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Cloud sessions',
    verb: 'are',
    requirementId: 'HIPAA-R6',
  },
  allow_remote_control: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Remote Control',
    verb: 'is',
    requirementId: 'HIPAA-R6',
  },
  allow_cobalt_plinth: {
    deniedUnder: ['hipaa', 'zdr'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Artifacts',
    verb: 'are',
    requirementId: 'HIPAA-R16',
  },
  allow_team_onboarding: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'hold',
    label: 'Team onboarding',
    verb: 'is',
    requirementId: 'HIPAA-R13',
    hardBlockUnder: ['hipaa'],
  },
  allow_error_reporting: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'Error reporting',
    verb: 'is',
    requirementId: 'HIPAA-R19',
  },
  allow_auto_mode_sibling_docs: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Repository lookups',
    verb: 'are',
    requirementId: 'HIPAA-R36',
  },
  allow_repo_visibility_probe: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'hold',
    label: 'Repository visibility checks',
    verb: 'are',
    requirementId: 'HIPAA-R36',
  },
  allow_send_file: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'File upload',
    verb: 'is',
    requirementId: 'HIPAA-R37',
  },
  allow_heap_dump: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'Heap dumps',
    verb: 'are',
    requirementId: 'HIPAA-R38',
  },
  allow_local_checkpoint_commit: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'Usage-limit checkpoints',
    verb: 'are',
    requirementId: 'HIPAA-R39',
  },
  allow_plugin_skill_search: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Plugin and skill search',
    verb: 'is',
    requirementId: 'HIPAA-R26',
  },
  allow_plugin_directory_search: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    onFailOpenVerdict: 'deny',
    label: 'The plugin directory',
    verb: 'is',
    requirementId: 'HIPAA-R35',
  },
  allow_connector_suggest: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    onFailOpenVerdict: 'deny',
    label: 'Connector suggestions',
    verb: 'are',
    requirementId: 'HIPAA-R43',
  },
  allow_mcp_task_worker_wake: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Restarting a worker for a background task',
    verb: 'is',
    requirementId: 'HIPAA-R57',
  },
  allow_account_skills_sync: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Account skills sync',
    verb: 'is',
    requirementId: 'HIPAA-R29',
  },
  allow_account_plugins_sync: {
    deniedUnder: ['hipaa'],
    serverPopulated: true,
    onCacheMiss: 'deny',
    label: 'Account plugins sync',
    verb: 'is',
    requirementId: 'HIPAA-R30',
  },
  allow_bundled_skills: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'allow',
    label: 'Bundled skills',
    verb: 'are',
    requirementId: 'HIPAA-R56',
  },
  allow_mycelium: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'Peer messaging',
    verb: 'is',
    requirementId: 'HIPAA-R25',
    hardBlockUnder: ['hipaa'],
  },
  allow_usage_transcript_scan: {
    deniedUnder: ['hipaa'],
    transcriptScan: true,
    onCacheMiss: 'deny',
    label: 'Usage patterns',
    verb: 'are',
    requirementId: 'HIPAA-R31',
  },
  allow_skill_doctor_transcript_scan: {
    deniedUnder: ['hipaa'],
    transcriptScan: true,
    onCacheMiss: 'deny',
    label: 'Skill token counts',
    verb: 'are',
    requirementId: 'HIPAA-R32',
  },
  allow_insights: {
    deniedUnder: ['hipaa'],
    transcriptScan: true,
    onCacheMiss: 'deny',
    label: 'Insights',
    verb: 'are',
    requirementId: 'HIPAA-R40',
  },
  allow_stats_transcript_scan: {
    deniedUnder: ['hipaa'],
    transcriptScan: true,
    onCacheMiss: 'deny',
    label: 'Usage stats',
    verb: 'are',
    requirementId: 'HIPAA-R42',
  },
  allow_model_catalog: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'allow',
    label: 'The model catalog',
    verb: 'is',
    requirementId: 'HIPAA-R33',
  },
  allow_container_result_files: {
    deniedUnder: ['hipaa', 'zdr'],
    onCacheMiss: 'deny',
    label: 'Saving large tool results in the tool container',
    verb: 'is',
    requirementId: 'HIPAA-R53',
  },
  allow_promo_offers: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Promotional offers',
    verb: 'are',
    requirementId: 'HIPAA-R54',
  },
  allow_previous_conversation_pointer: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Linking a new conversation to the one it replaces',
    verb: 'is',
    requirementId: 'HIPAA-R58',
  },
  allow_api_auth_warm: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Warming the API credential cache',
    verb: 'is',
    requirementId: 'HIPAA-R59',
  },
  allow_cache_keepalive: {
    deniedUnder: ['hipaa'],
    onCacheMiss: 'deny',
    label: 'Renewing the prompt cache lifetime',
    verb: 'is',
    requirementId: 'HIPAA-R65',
  },
}

/**
 * leftover `VDr.deniedUnder` — leftover `KDr` pairs `[taint, policy]`.
 */
export const POLICY_DENIED_UNDER: Record<string, readonly string[]> =
  Object.fromEntries(
    Object.entries(POLICY_LIMITS_CATALOG).map(([policy, row]) => [
      policy,
      row.deniedUnder,
    ]),
  )

/** leftover `qDr` @176865010 — `Object.hasOwn(VDr,e)`. NEVER `export function qDr`. */
export function isKnownPolicyLimitsKey(e: string): boolean {
  return Object.hasOwn(POLICY_LIMITS_CATALOG, e)
}

/** leftover `ldt` @176865054 — `qDr(e)?VDr[e]:void 0`. NEVER `export function ldt`. */
export function lookupPolicyLimitsEntry(
  e: string,
): PolicyLimitsCatalogEntry | undefined {
  return isKnownPolicyLimitsKey(e) ? POLICY_LIMITS_CATALOG[e] : undefined
}

/**
 * leftover `PK` @176865140
 * `{featureLabel:n?.label??e,verb:n?.verb??"is"}`
 */
export function policyLimitsFeatureCopy(e: string): {
  featureLabel: string
  verb: string
} {
  const n = lookupPolicyLimitsEntry(e)
  return { featureLabel: n?.label ?? e, verb: n?.verb ?? 'is' }
}

/**
 * leftover `KDr` @179086848
 * `W().flatMap((e)=>(ldt(e)?.deniedUnder??[]).map((n)=>[n,e]))`
 */
export function policyDeniedUnderPairs(): Array<[string, string]> {
  return Object.entries(POLICY_LIMITS_CATALOG).flatMap(([policy, row]) =>
    row.deniedUnder.map((taint): [string, string] => [taint, policy]),
  )
}

/**
 * leftover `rGo` @176865214
 * `W().flatMap((e)=>(ldt(e)?.hardBlockUnder??[]).map((n)=>[n,e]))`
 */
export function policyHardBlockUnderPairs(): Array<[string, string]> {
  return Object.entries(POLICY_LIMITS_CATALOG).flatMap(([policy, row]) =>
    (row.hardBlockUnder ?? []).map((taint): [string, string] => [
      taint,
      policy,
    ]),
  )
}

/** leftover `$e` @176865094 */
const HIPAA_TAINT = new Set(['hipaa'])

/**
 * leftover `Ap.servedTrue` @178209276 — `reader(e,false)===true`, missing
 * reader / throw → false. Host is GB cached getter.
 */
function leftoverServedTrue(flag: string): boolean {
  try {
    return getFeatureValue_CACHED_MAY_BE_STALE(flag, false) === true
  } catch {
    return false
  }
}

/** leftover `hDo` @178209601 — `On.servedTrue("tengu_validated_clover")`. */
function leftoverValidatedClover(): boolean {
  return leftoverServedTrue('tengu_validated_clover')
}

/** leftover `yDo` @178209663 — `On.servedTrue("tengu_tranquil_crescent")`. */
function leftoverTranquilCrescent(): boolean {
  return leftoverServedTrue('tengu_tranquil_crescent')
}

/** leftover `_Do` @178209726 — `On.servedTrue("tengu_hashed_lark")`. */
function leftoverHashedLark(): boolean {
  return leftoverServedTrue('tengu_hashed_lark')
}

/**
 * leftover `nGo` @179086600
 * `ldt(e)?.serverPopulated===!0&&!hDo()`.
 */
export function isServerPopulatedPolicyKey(e: string): boolean {
  return (
    lookupPolicyLimitsEntry(e)?.serverPopulated === true &&
    !leftoverValidatedClover()
  )
}

/**
 * leftover `YIo` @179086660
 * `ldt(e)?.transcriptScan===!0&&!_Do()`.
 */
export function isTranscriptScanPolicyKey(e: string): boolean {
  return (
    lookupPolicyLimitsEntry(e)?.transcriptScan === true && !leftoverHashedLark()
  )
}

/**
 * leftover `z` @176867888
 * `for(let[i,r] of KDr) if(r===e&&n.includes(i)) return !0`
 */
export function policyDeniedByTaints(
  policy: string,
  taints: readonly string[],
): boolean {
  if (taints.length === 0) return false
  for (const [taint, key] of policyDeniedUnderPairs()) {
    if (key === policy && taints.includes(taint)) return true
  }
  return false
}

/**
 * leftover `pLt` @176866957. Catalog lookup against restrictions + taints.
 * NEVER invent gold `oe`/`WDr`/`UX` HIPAA evidence fetch.
 */
export function evaluatePolicyLimitsAgainst(
  e: {
    restrictions?: Record<string, { allowed?: boolean } | undefined>
    compliance_taints?: string[]
  },
  n: string,
  i: readonly string[] = [],
): boolean {
  const r = e.compliance_taints ?? []
  if (
    policyHardBlockUnderPairs().some(
      ([d, p]) => p === n && (r.includes(d) || i.includes(d)),
    )
  ) {
    return false
  }
  const s = e.restrictions?.[n]
  if (s) return s.allowed === true
  if (isTranscriptScanPolicyKey(n)) return true
  const c = isServerPopulatedPolicyKey(n)
    ? [
        ...i.filter(d => !(HIPAA_TAINT.has(d) && r.includes(d))),
        ...r.filter(d => !HIPAA_TAINT.has(d)),
      ]
    : [...i, ...r]
  return !policyDeniedByTaints(n, c)
}

export type HipaaEvidence = {
  seen: string[]
  incomplete: boolean
  ruledOut: string[]
}

export type PolicyLimitsPrincipal = {
  kind?: 'org' | 'key' | 'wif' | 'token'
  descriptor: string
  unclassified?: boolean
  storedLoginOrgless?: boolean
  bearerDigest?: string
} | null

export type PolicyLimitsAllowedSeams = {
  eligible?: boolean
  restrictions?: Record<string, { allowed?: boolean }> | null
  latchedTaints?: readonly string[]
  tranquilCrescent?: boolean
  hashedLark?: boolean
  attributedBearerDigest?: string | null
  principal?: PolicyLimitsPrincipal
  hipaaEvidence?: HipaaEvidence
  skipDiskStamp?: boolean
}

/** leftover `Xn` @176865640 */
const HIPAA_EVIDENCE_POLICY_KEYS = new Set([
  'allow_web_fetch',
  'allow_design_sync',
])

/** leftover `UGn` @179067826 */
const POLICY_LIMITS_CACHE_FILENAME = 'policy-limits.json'
/** Disk policy cache TTL (6 hours, matches REVALIDATE_IN_FULL_AFTER_MS). */
export const POLICY_LIMITS_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const POLICY_LIMITS_CLOCK_SKEW_MS = 5 * 60 * 1000
/** leftover `an` @179051287 */
const HIPAA_STAMP_SUFFIX = '.stamp.json'
/** leftover `ge` @179051247 — stamp file size cap. */
const HIPAA_STAMP_MAX_BYTES = 4096
/** leftover `P` @179051247 — stamp seen / ruledOut cap. */
const HIPAA_STAMP_SEEN_CAP = 8
/** leftover `lRe` @177805089 — unix-socket placeholder. */
const UNIX_SOCKET_AUTH_PLACEHOLDER = 'ssh-placeholder'
/** leftover `BGn` @179067866 — oauth principal memo TTL. */
const OAUTH_PRINCIPAL_MEMO_TTL_MS = 30_000
/** leftover `FGn` mode 384. */
const HIPAA_STAMP_FILE_MODE = 0o600
/** leftover `We` @179067866 */
const HIPAA_STAMP_ABSENT = { kind: 'absent' } as const
/** leftover `ln` @179052200 */
const HIPAA_STAMP_IO_CODES = new Set([
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EBUSY',
  'EINTR',
])

type HipaaStampRead =
  | { kind: 'ok'; stamp: HipaaEvidence }
  | { kind: 'absent' }
  | { kind: 'unusable'; cause: 'io' | 'content' }

/**
 * leftover `zle` @179051657
 * `he("sha256").update(e.descriptor).digest("hex")`.
 * NEVER `export function zle`.
 */
export function leftoverHashPrincipalDescriptor(descriptor: string): string {
  return createHash('sha256').update(descriptor).digest('hex')
}

/**
 * leftover `Ohe` @179051728
 * `he("sha256").update(e).digest("hex").slice(0,32)`.
 * NEVER `export function Ohe`.
 */
function leftoverHashPrincipalShort(e: string): string {
  return createHash('sha256').update(e).digest('hex').slice(0, 32)
}

/** leftover `Pw` @179072372 — `Wn(be(), UGn)`. */
function leftoverPolicyLimitsCachePath(): string {
  return join(getClaudeConfigHomeDir(), POLICY_LIMITS_CACHE_FILENAME)
}

/** leftover `iFe` @179051623 — `${e}${an}`. */
function leftoverHipaaStampPath(cachePath: string): string {
  return `${cachePath}${HIPAA_STAMP_SUFFIX}`
}

/**
 * leftover `_B` @179072406 then leftover `Mhe` @179071835.
 * Unix-socket + placeholder oauth/api-key. No diskless `jo()` invent.
 */
function leftoverUnixSocketTunnel(): string | undefined {
  const e = leftoverPolicyLimitsHost()
  if (e.tunnelSocket === undefined) {
    const n = process.env.ANTHROPIC_UNIX_SOCKET
    const i = process.env.CLAUDE_CODE_OAUTH_TOKEN
    const r = process.env.ANTHROPIC_API_KEY
    const s =
      !process.env.ANTHROPIC_AUTH_TOKEN &&
      ((i === UNIX_SOCKET_AUTH_PLACEHOLDER && !r) ||
        (r === UNIX_SOCKET_AUTH_PLACEHOLDER && !i))
    e.tunnelSocket = n && s ? n : null
  }
  return e.tunnelSocket ?? undefined
}

function leftoverHipaaStampSkipped(): boolean {
  return leftoverUnixSocketTunnel() !== undefined
}

function leftoverErrnoCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null || !('code' in e)) return
  const code = (e as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** leftover `Kcn` @179052200 — `unusable && cause==="io"`. */
function leftoverHipaaStampIoUnusable(e: HipaaStampRead): boolean {
  return e.kind === 'unusable' && e.cause === 'io'
}

/** leftover `aLt` @179051843. */
function leftoverHipaaEvidenceFromStamp(raw: {
  hipaa_seen?: unknown
  hipaa_seen_incomplete?: unknown
  hipaa_ruled_out?: unknown
}): HipaaEvidence {
  const seen = Array.isArray(raw.hipaa_seen)
    ? raw.hipaa_seen.filter((row): row is string => typeof row === 'string')
    : []
  const ruledOut = Array.isArray(raw.hipaa_ruled_out)
    ? raw.hipaa_ruled_out.filter(
        (row): row is string => typeof row === 'string',
      )
    : []
  return {
    seen,
    incomplete: raw.hipaa_seen_incomplete === true,
    ruledOut,
  }
}

type RawHipaaStampRead =
  | { kind: 'ok'; raw: Record<string, unknown>; stamp: HipaaEvidence }
  | { kind: 'absent' }
  | { kind: 'unusable'; cause: 'io' | 'content' }

/**
 * leftover `L` @179052200 — sync stamp READ. No stamp WRITE.
 * NEVER `export function L`. NEVER `export function je`.
 */
function readRawHipaaStampFile(cachePath: string): RawHipaaStampRead {
  const path = leftoverHipaaStampPath(cachePath)
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      fsConstants.O_RDONLY |
        ('O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0),
    )
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > HIPAA_STAMP_MAX_BYTES) {
      return { kind: 'unusable', cause: 'content' }
    }
    const buf = Buffer.alloc(stat.size)
    const n = readSync(fd, buf, 0, stat.size, 0)
    const parsed = safeParseJSON(buf.toString('utf8', 0, n), false)
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return { kind: 'unusable', cause: 'content' }
    }
    const raw = parsed as Record<string, unknown>
    return {
      kind: 'ok',
      raw,
      stamp: leftoverHipaaEvidenceFromStamp(
        raw as {
          hipaa_seen?: unknown
          hipaa_seen_incomplete?: unknown
          hipaa_ruled_out?: unknown
        },
      ),
    }
  } catch (err) {
    const code = leftoverErrnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') return HIPAA_STAMP_ABSENT
    logForDebugging(
      `Policy limits: stamp unreadable (${errorMessage(err)}); cache reads as unvouched`,
    )
    return {
      kind: 'unusable',
      cause: code && HIPAA_STAMP_IO_CODES.has(code) ? 'io' : 'content',
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // leftover L finally swallows close
      }
    }
  }
}

function leftoverReadHipaaStampFile(cachePath: string): HipaaStampRead {
  const result = readRawHipaaStampFile(cachePath)
  if (result.kind === 'ok') {
    return { kind: 'ok', stamp: result.stamp }
  }
  return result
}

export type DiskPolicyCacheVerification =
  | { verified: true; principalDigest: string; bearerDigest: string | null }
  | {
      verified: false
      reason:
        | 'stamp_skipped'
        | 'stamp_absent'
        | 'stamp_unusable'
        | 'stamp_invalid'
        | 'sha_mismatch'
        | 'expired'
        | 'principal_unavailable'
        | 'principal_mismatch'
    }

/**
 * Verify a disk `policy-limits.json` payload against its companion
 * `policy-limits.json.stamp.json` (body SHA-256, principal SHA-256 identity,
 * and TTL). Fails closed on any mismatch so cross-account or stale disk cache
 * entries are never adopted as attributed verdicts.
 */
export function verifyDiskPolicyCache(
  rawBody: string,
  cachePath: string = leftoverPolicyLimitsCachePath(),
  nowMs: number = Date.now(),
  seams?: Pick<PolicyLimitsAllowedSeams, 'principal'>,
): DiskPolicyCacheVerification {
  if (leftoverHipaaStampSkipped()) {
    return { verified: false, reason: 'stamp_skipped' }
  }
  const stampRead = readRawHipaaStampFile(cachePath)
  if (stampRead.kind === 'absent') {
    return { verified: false, reason: 'stamp_absent' }
  }
  if (stampRead.kind === 'unusable') {
    return { verified: false, reason: 'stamp_unusable' }
  }
  const { raw } = stampRead
  if (
    raw.v !== 1 ||
    typeof raw.identity !== 'string' ||
    raw.identity.length !== 64 ||
    typeof raw.sha !== 'string' ||
    raw.sha.length !== 64 ||
    typeof raw.confirmed_at !== 'number' ||
    !Number.isFinite(raw.confirmed_at) ||
    raw.confirmed_at <= 0
  ) {
    return { verified: false, reason: 'stamp_invalid' }
  }
  const bodySha = createHash('sha256').update(rawBody, 'utf8').digest('hex')
  if (raw.sha !== bodySha) {
    return { verified: false, reason: 'sha_mismatch' }
  }
  if (
    nowMs - raw.confirmed_at > POLICY_LIMITS_CACHE_TTL_MS ||
    raw.confirmed_at > nowMs + POLICY_LIMITS_CLOCK_SKEW_MS
  ) {
    return { verified: false, reason: 'expired' }
  }
  let principal: PolicyLimitsPrincipal
  try {
    principal = leftoverPolicyLimitsPrincipal(seams)
  } catch {
    return { verified: false, reason: 'principal_unavailable' }
  }
  if (
    principal === null ||
    principal.unclassified === true ||
    principal.storedLoginOrgless === true
  ) {
    return { verified: false, reason: 'principal_unavailable' }
  }
  const expectedDigest = leftoverHashPrincipalDescriptor(principal.descriptor)
  if (raw.identity !== expectedDigest) {
    return { verified: false, reason: 'principal_mismatch' }
  }
  return {
    verified: true,
    principalDigest: expectedDigest,
    bearerDigest: principal.bearerDigest ?? null,
  }
}

/**
 * Record `settledWithoutVerdictFor` using the canonical SHA-256 principal
 * descriptor hash so `leftoverSettledWithoutVerdict` and `leftoverVwe` agree.
 */
export function recordPolicyLimitsSettledWithoutVerdict(
  seams?: Pick<PolicyLimitsAllowedSeams, 'principal'>,
): void {
  const host = leftoverPolicyLimitsHost()
  try {
    const principal = leftoverPolicyLimitsPrincipal(seams)
    host.settledWithoutVerdictFor =
      principal === null
        ? ''
        : leftoverHashPrincipalDescriptor(principal.descriptor)
  } catch {
    host.settledWithoutVerdictFor = null
  }
}

/**
 * leftover `je` @179080371
 * `Mhe()?We:L(Pw())`.
 */
function leftoverReadHipaaStamp(): HipaaStampRead {
  if (leftoverHipaaStampSkipped()) return HIPAA_STAMP_ABSENT
  return leftoverReadHipaaStampFile(leftoverPolicyLimitsCachePath())
}

/**
 * leftover `T` @179080209
 * `hipaaEvidenceLoaded=!Kcn(e)`; ok → aLt; unusable&&!Kcn → hipaaSeenUnreadable.
 */
function leftoverApplyHipaaStamp(e: HipaaStampRead): void {
  const n = leftoverPolicyLimitsHost()
  n.hipaaEvidenceLoaded = !leftoverHipaaStampIoUnusable(e)
  if (e.kind === 'ok') n.hipaaEvidence = e.stamp
  else if (e.kind === 'unusable' && !leftoverHipaaStampIoUnusable(e)) {
    n.hipaaSeenUnreadable = true
  }
}

/**
 * leftover `WDr` @176858651 / leftover `WDr` @179080127
 * `if(!e.hipaaEvidenceLoaded)T(je());return e.hipaaEvidence`.
 * Disk stamp READ via leftover `L`. NEVER `export function WDr`.
 */
export function leftoverHipaaEvidence(
  seams?: Pick<PolicyLimitsAllowedSeams, 'hipaaEvidence' | 'skipDiskStamp'>,
): HipaaEvidence {
  if (seams?.hipaaEvidence) return seams.hipaaEvidence
  const host = leftoverPolicyLimitsHost()
  if (!host.hipaaEvidenceLoaded) {
    if (seams?.skipDiskStamp === true) host.hipaaEvidenceLoaded = true
    else leftoverApplyHipaaStamp(leftoverReadHipaaStamp())
  }
  return host.hipaaEvidence
}

/**
 * leftover `te` @179078543 — `{kind:"org",descriptor:"org:"+lower}`.
 */
function leftoverOrgPrincipal(e: string): Exclude<PolicyLimitsPrincipal, null> {
  return { kind: 'org', descriptor: `org:${e.toLowerCase()}` }
}

function leftoverOAuthTokenSource(): 'store' | 'env' | 'fd' | 'none' {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return 'env'
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getOAuthTokenFromFileDescriptor } =
    require('./authFileDescriptor.js') as typeof import('./authFileDescriptor.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (getOAuthTokenFromFileDescriptor()) return 'fd'
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getClaudeAIOAuthTokens } =
    require('./auth.js') as typeof import('./auth.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  return getClaudeAIOAuthTokens()?.accessToken ? 'store' : 'none'
}

/**
 * leftover `jn` @179078543 — OAuth bearer principal + memo.
 * NEVER `export function jn`.
 */
function leftoverOauthBearerPrincipal(e: string): PolicyLimitsPrincipal {
  const n = leftoverPolicyLimitsHost()
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getOauthAccountInfo } =
    require('./auth.js') as typeof import('./auth.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const i = getOauthAccountInfo()
  const r = process.env.CLAUDE_CODE_ORGANIZATION_UUID?.trim()
  const s = leftoverHashPrincipalShort(e)
  const p = [
    s,
    r ?? '',
    i?.organizationUuid ?? '',
    '',
    process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'env' : '',
  ].join('|')
  const m = n.oauthPrincipalMemo
  if (m?.key === p && (m.expiresAtMs === null || Date.now() < m.expiresAtMs)) {
    return m.principal
  }
  let g: PolicyLimitsPrincipal = { kind: 'token', descriptor: `token:${s}` }
  const source = leftoverOAuthTokenSource()
  switch (source) {
    case 'store': {
      const b = i?.organizationUuid?.trim() ?? null
      if (b) g = leftoverOrgPrincipal(b)
      else
        g = {
          kind: 'token',
          descriptor: `token:${s}`,
          storedLoginOrgless: true,
        }
      break
    }
    case 'env':
    case 'fd':
      if (r) {
        const org = leftoverOrgPrincipal(r)
        g = {
          kind: org.kind,
          descriptor: org.descriptor,
          bearerDigest: s,
        }
      }
      break
    case 'none':
      g = { kind: 'token', descriptor: `token:${s}`, unclassified: true }
      break
  }
  n.oauthPrincipalMemo = {
    key: p,
    principal: g,
    daemonSnapshotWorker: false,
    expiresAtMs:
      source === 'none' || g === null
        ? Date.now() + OAUTH_PRINCIPAL_MEMO_TTL_MS
        : null,
  }
  return g
}

/**
 * leftover `UX` @176853519 / leftover `UX` @179074995. Seams override. Unix-socket `_B` → null.
 * API key `fS`, WIF `ed`/`KS`, OAuth `pt`/`jn`. NEVER `export function UX`.
 */
function leftoverDerivePolicyLimitsPrincipal(): PolicyLimitsPrincipal {
  const e = leftoverPolicyLimitsHost()
  e.principalFromOAuthBearer = false
  if (leftoverUnixSocketTunnel() !== undefined) return null
  let n: string | null = null
  let i = 'none'
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getAnthropicApiKeyWithSource } =
      require('./auth.js') as typeof import('./auth.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    const got = getAnthropicApiKeyWithSource()
    n = got.key
    i = got.source
  } catch {
    // leftover UX catch around fS
  }
  if (!n) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const {
      getAnthropicProfileAccountInfo,
      getAnthropicProfileSource,
      hasAnthropicProfileAuth,
    } =
      require('./anthropicProfile.js') as typeof import('./anthropicProfile.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (hasAnthropicProfileAuth()) {
      if (e.wifAccountDiverged) return null
      try {
        const source = getAnthropicProfileSource()
        const profile = process.env.ANTHROPIC_PROFILE
        const orgRaw = getAnthropicProfileAccountInfo()?.organizationUuid
        const org = typeof orgRaw === 'string' ? orgRaw.trim() : ''
        const c =
          (source === 'env-quad'
            ? process.env.ANTHROPIC_ORGANIZATION_ID?.trim()
            : org) || ''
        if (c && e.wifSourceLocation === undefined) {
          e.wifRecordProfile =
            source === 'profile-explicit' ? profile : undefined
          e.wifSourceLocation = source ?? undefined
        }
        if (e.wifRecordedOrg === undefined) {
          e.wifRecordedOrg = c.toLowerCase() || null
        } else if (e.wifRecordedOrg !== (c.toLowerCase() || null)) {
          logForDebugging(
            'Policy limits: the WIF source now records a different organization than the one this process derived its principal from; its policy verdicts are session-only until restart',
          )
          e.wifAccountDiverged = true
          return null
        }
        if (!c) return null
        return leftoverOrgPrincipal(c)
      } catch (g) {
        logForDebugging(
          `Policy limits: WIF profile unreadable (${errorMessage(g)}); its policy verdicts are session-only until restart`,
        )
        e.wifAccountDiverged = true
        return null
      }
    }
  }
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getClaudeAIOAuthTokens, isClaudeAISubscriber } =
    require('./auth.js') as typeof import('./auth.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (isClaudeAISubscriber()) {
    const r = getClaudeAIOAuthTokens()?.accessToken
    if (!r) return null
    e.principalFromOAuthBearer = true
    return leftoverOauthBearerPrincipal(r)
  }
  if (i === 'apiKeyHelper') return null
  if (n)
    return { kind: 'key', descriptor: `key:${leftoverHashPrincipalShort(n)}` }
  return null
}

export function leftoverPolicyLimitsPrincipal(
  seams?: Pick<PolicyLimitsAllowedSeams, 'principal'>,
): PolicyLimitsPrincipal {
  if (seams && 'principal' in seams) return seams.principal ?? null
  return leftoverDerivePolicyLimitsPrincipal()
}

/**
 * leftover `Ce` @179051880 — incomplete stamp fields.
 */
function leftoverHipaaStampIncompleteFields(e: HipaaEvidence): {
  hipaa_seen_incomplete?: true
  hipaa_ruled_out?: string[]
} {
  return e.incomplete
    ? {
        hipaa_seen_incomplete: true,
        hipaa_ruled_out: e.ruledOut.slice(-HIPAA_STAMP_SEEN_CAP),
      }
    : {}
}

/**
 * leftover `ODr` @179053488. Builds the on-disk stamp object. NEVER
 * `export function ODr`.
 */
export function leftoverBuildHipaaStamp(opts: {
  principal: NonNullable<PolicyLimitsPrincipal>
  bodySha: string
  confirmedAt: number
  bodyTaints: readonly string[]
  previous: HipaaEvidence
  authority?: string
}): {
  v: 1
  identity: string
  kind: string
  sha: string
  confirmed_at: number
  hipaa_seen: string[]
  hipaa_seen_incomplete?: true
  hipaa_ruled_out?: string[]
} {
  const d = leftoverHashPrincipalDescriptor(opts.principal.descriptor)
  const p = opts.bodyTaints.includes('hipaa')
  let m: string[]
  let g: string[]
  if (opts.authority === 'prior_evidence' && !p) {
    m = opts.previous.seen.slice()
    g = opts.previous.ruledOut.slice()
  } else {
    m = opts.previous.seen.filter(_ => _ !== d)
    g = opts.previous.ruledOut.filter(_ => _ !== d)
    if (p) m.push(d)
    else if (opts.previous.incomplete) g.push(d)
  }
  const y = m.length > HIPAA_STAMP_SEEN_CAP
  return {
    v: 1,
    identity: d,
    kind: opts.principal.kind ?? 'token',
    sha: opts.bodySha,
    confirmed_at: opts.confirmedAt,
    hipaa_seen: m.slice(-HIPAA_STAMP_SEEN_CAP),
    ...leftoverHipaaStampIncompleteFields({
      ...opts.previous,
      incomplete: opts.previous.incomplete || y,
      ruledOut: g,
    }),
  }
}

/** leftover `WIo` @179053962. NEVER `export function WIo`. */
function leftoverAnonymousHipaaStamp(e: HipaaEvidence): {
  v: 1
  identity: string
  kind: string
  sha: string
  confirmed_at: number
  hipaa_seen: string[]
  hipaa_seen_incomplete?: true
  hipaa_ruled_out?: string[]
} {
  return {
    v: 1,
    identity: '0'.repeat(64),
    kind: 'token',
    sha: 'none',
    confirmed_at: 0,
    hipaa_seen: e.seen.slice(-HIPAA_STAMP_SEEN_CAP),
    ...leftoverHipaaStampIncompleteFields(e),
  }
}

/**
 * leftover `FGn` @179054102 — `kn(iFe(e), S(n), 384)`.
 * NEVER `export function FGn`.
 */
async function leftoverWriteHipaaStampFile(
  cachePath: string,
  stamp: unknown,
): Promise<void> {
  await writeFile(leftoverHipaaStampPath(cachePath), jsonStringify(stamp), {
    mode: HIPAA_STAMP_FILE_MODE,
  })
}

/**
 * leftover `$Gn` @179054143. NEVER `export function $Gn`.
 */
export async function leftoverPersistHipaaStamp(
  stamp: unknown,
): Promise<boolean> {
  if (leftoverHipaaStampSkipped()) return false
  try {
    await leftoverWriteHipaaStampFile(leftoverPolicyLimitsCachePath(), stamp)
    return true
  } catch (i) {
    logForDebugging(
      `Policy limits: failed to write the cache stamp - ${errorMessage(i)}`,
    )
    return false
  }
}

/**
 * leftover `GIo` @179054278. NEVER `export function GIo`.
 */
export async function leftoverRemoveHipaaStamp(): Promise<void> {
  if (leftoverHipaaStampSkipped()) return
  try {
    await unlink(leftoverHipaaStampPath(leftoverPolicyLimitsCachePath()))
  } catch (n) {
    if (!isENOENT(n)) {
      logForDebugging(
        `Policy limits: failed to remove the cache stamp - ${errorMessage(n)}`,
      )
    }
  }
}

export function leftoverAnonymousHipaaStampBody(
  e: HipaaEvidence,
): ReturnType<typeof leftoverAnonymousHipaaStamp> {
  return leftoverAnonymousHipaaStamp(e)
}

/**
 * leftover `Ye` @176859571
 * `e.unclassified===!0||e.storedLoginOrgless===!0`
 * leftover `Zn` @176866051
 * `try{let e=UX();return e!==null&&Ye(e)}catch{return!0}`
 */
function leftoverPrincipalUnclassifiedOrOrgless(
  seams?: Pick<PolicyLimitsAllowedSeams, 'principal'>,
): boolean {
  try {
    const e = leftoverPolicyLimitsPrincipal(seams)
    return (
      e !== null && (e.unclassified === true || e.storedLoginOrgless === true)
    )
  } catch {
    return true
  }
}

/**
 * leftover `KIo` @176858800 subset — evidence seen / incomplete vs principal.
 * Gold: `if(e===null){let r=h().oauthPrincipalMemo;if(!r?.daemonSnapshotWorker||r.principal!==null)return!1;return s.seen.length>0||s.incomplete}`.
 * Default UX()===null fail-opens (does not treat disk seen as a hit).
 * Ye-path: `n.seen.length>0||n.incomplete&&!r` where
 * `r=storedLoginOrgless&&!unclassified&&ruledOut.includes(zle(e))`.
 * Else `n.seen.includes(zle(e))||n.incomplete&&!n.ruledOut.includes(zle(e))`.
 */
function leftoverHipaaEvidenceHitsPrincipal(
  seams?: Pick<
    PolicyLimitsAllowedSeams,
    'principal' | 'hipaaEvidence' | 'skipDiskStamp'
  >,
): boolean {
  const evidence = leftoverHipaaEvidence(seams)
  let principal: PolicyLimitsPrincipal
  try {
    principal = leftoverPolicyLimitsPrincipal(seams)
  } catch {
    principal = {
      kind: 'token',
      descriptor: 'token:unreadable',
      unclassified: true,
    }
  }
  if (principal === null) {
    const r = leftoverPolicyLimitsHost().oauthPrincipalMemo
    if (!r?.daemonSnapshotWorker || r.principal !== null) return false
    return evidence.seen.length > 0 || evidence.incomplete
  }
  const i = leftoverHashPrincipalDescriptor(principal.descriptor)
  if (leftoverPrincipalUnclassifiedOrOrgless(seams)) {
    const r =
      principal.storedLoginOrgless === true &&
      principal.unclassified !== true &&
      evidence.ruledOut.includes(i)
    return evidence.seen.length > 0 || (evidence.incomplete && !r)
  }
  return (
    evidence.seen.includes(i) ||
    (evidence.incomplete && !evidence.ruledOut.includes(i))
  )
}

/**
 * leftover `oe` @176865717
 * `if(!Xn.has(e)||!C_()||yDo())return!1` then host-cache evidence reread.
 * NEVER invent disk stamp / Far. NEVER `export function oe`.
 */
export function leftoverHipaaEvidenceBlocks(
  e: string,
  seams?: PolicyLimitsAllowedSeams,
): boolean {
  if (!HIPAA_EVIDENCE_POLICY_KEYS.has(e)) return false
  const eligible = seams?.eligible ?? isPolicyLimitsEligible()
  if (!eligible) return false
  if ((seams?.tranquilCrescent ?? leftoverTranquilCrescent()) === true) {
    return false
  }
  const host = leftoverPolicyLimitsHost()
  if (host.sessionCache !== null && host.sessionAttributed) {
    const i =
      seams?.attributedBearerDigest !== undefined
        ? seams.attributedBearerDigest
        : host.attributedBearerDigest
    if (i !== null && i === host.attributedBearerDigest) return false
    if (host.evidenceRereadForBearer !== i) {
      host.evidenceRereadForBearer = i
      host.hipaaEvidenceLoaded = false
    }
    const r = leftoverHipaaEvidence(seams)
    if (
      (r.seen.length === 0 && !r.incomplete) ||
      !leftoverPrincipalUnclassifiedOrOrgless(seams)
    ) {
      return false
    }
  }
  return leftoverHipaaEvidenceHitsPrincipal(seams)
}

/**
 * leftover `SV` @176868050 — fail-open when no session cache.
 */
function leftoverFailOpenWithoutCache(
  seams?: PolicyLimitsAllowedSeams,
): boolean {
  const eligible = seams?.eligible ?? isPolicyLimitsEligible()
  if (!eligible) return false
  const host = leftoverPolicyLimitsHost()
  const n =
    seams?.restrictions !== undefined ? seams.restrictions : host.sessionCache
  return n === null || host.failOpenVerdict
}

/**
 * leftover `Dke` @176868116 — settledWithoutVerdictFor matches current principal.
 */
function leftoverSettledWithoutVerdict(
  seams?: PolicyLimitsAllowedSeams,
): boolean {
  if (!leftoverFailOpenWithoutCache(seams)) return false
  const host = leftoverPolicyLimitsHost()
  if (host.settledWithoutVerdictFor === null) return false
  let hashed: string | null
  try {
    const principal = leftoverPolicyLimitsPrincipal(seams)
    hashed =
      principal === null
        ? null
        : leftoverHashPrincipalDescriptor(principal.descriptor)
  } catch {
    return false
  }
  return host.settledWithoutVerdictFor === (hashed ?? '')
}

/**
 * leftover `Mke` @176868282 — principal unreadable / evidence incomplete.
 */
function leftoverHipaaEvidenceUnreadable(
  seams?: PolicyLimitsAllowedSeams,
): boolean {
  // Always load disk HIPAA stamp evidence BEFORE checking
  // `hipaaSeenUnreadable` / `!hipaaEvidenceLoaded`, so a clean non-HIPAA
  // account with no stamp on disk sets `hipaaEvidenceLoaded = true` instead of
  // short-circuiting to unreadable and falsely denying `onCacheMiss: 'hold'`.
  leftoverHipaaEvidence(seams)
  let e: PolicyLimitsPrincipal
  try {
    e = leftoverPolicyLimitsPrincipal(seams)
  } catch {
    return true
  }
  if (e === null || e.unclassified) return true
  const host = leftoverPolicyLimitsHost()
  const evidenceLoaded =
    seams?.hipaaEvidence !== undefined || host.hipaaEvidenceLoaded
  return (
    host.hipaaSeenUnreadable ||
    !evidenceLoaded ||
    leftoverHipaaEvidenceHitsPrincipal(seams)
  )
}

/**
 * leftover `Jt` @176866119. Catalog + leftover `h()` hinted keys + leftover
 * `oe`/`WDr`/`UX` host-cache. No disk stamp fetch / Far. NEVER `export function Jt`.
 */
export function isPolicyLimitsAllowed(
  e: string,
  seams?: PolicyLimitsAllowedSeams,
): boolean {
  const host = leftoverPolicyLimitsHost()
  const eligible = seams?.eligible ?? isPolicyLimitsEligible()
  const n =
    seams?.restrictions !== undefined ? seams.restrictions : host.sessionCache
  const latched = seams?.latchedTaints ?? []
  if (isTranscriptScanPolicyKey(e)) {
    const s = n?.[e]
    if (s) return s.allowed === true
    return !(eligible && host.hintedDeniedKeys.includes(e))
  }
  if (
    lookupPolicyLimitsEntry(e)?.onFailOpenVerdict === 'deny' &&
    leftoverFailOpenWithoutCache(seams)
  ) {
    return false
  }
  if (!n) {
    const onCacheMiss = lookupPolicyLimitsEntry(e)?.onCacheMiss
    if (onCacheMiss !== undefined && onCacheMiss !== 'allow') {
      const holdOpen =
        onCacheMiss === 'hold' &&
        !leftoverPolicyLimitsJ() &&
        leftoverSettledWithoutVerdict(seams) &&
        !leftoverHipaaEvidenceUnreadable(seams)
      if (eligible && !holdOpen) return false
    }
    if (policyDeniedByTaints(e, latched)) return false
    if (leftoverHipaaEvidenceBlocks(e, seams)) return false
    if (host.hintedDeniedKeys.length === 0 && host.hintedTaints.length === 0) {
      return true
    }
    if (!eligible) return true
    if (host.hintedDeniedKeys.includes(e)) return false
    return evaluatePolicyLimitsAgainst(
      { restrictions: {}, compliance_taints: [] },
      e,
      host.hintedTaints,
    )
  }
  if (n[e] === undefined && host.hintedDeniedKeys.includes(e)) return false
  if (
    lookupPolicyLimitsEntry(e)?.onCacheMiss === 'hold' &&
    leftoverFailOpenWithoutCache(seams) &&
    !(
      !leftoverPolicyLimitsJ() &&
      leftoverSettledWithoutVerdict(seams) &&
      !leftoverHipaaEvidenceUnreadable(seams)
    )
  ) {
    return false
  }
  if (leftoverHipaaEvidenceBlocks(e, seams)) return false
  const r = host.sessionFromServerFetch
  return evaluatePolicyLimitsAgainst(
    {
      restrictions: n,
      compliance_taints: r ? host.complianceTaints : [],
    },
    e,
    [...latched, ...host.hintedTaints, ...(r ? [] : host.complianceTaints)],
  )
}

/**
 * leftover `se` @179089013
 * `function se(e){return e.startsWith("enforce_")||e.startsWith("require_")}`
 */
export function isEnforceOrRequirePolicyKey(e: string): boolean {
  return e.startsWith('enforce_') || e.startsWith('require_')
}

/**
 * densable `p().lastFetchOutcome` object used by `J()` / `ie()` / `QZn()`.
 */
export type PolicyLimitsFetchOutcome = {
  success: boolean
  retrying?: boolean
  errorCode?: string
  httpStatus?: number | null
}

/**
 * leftover `VIo` / leftover `h()` @179070612
 * `function h(){return tGo.of(j().host)}`
 */
export type PolicyLimitsHostCache = {
  hintedEnforcedKeys: string[]
  hintedDeniedKeys: string[]
  hintedTaints: string[]
  sessionAttributed: boolean
  sessionCache: Record<string, { allowed: boolean }> | null
  complianceTaints: string[]
  sessionFromServerFetch: boolean
  hipaaEvidenceLoaded: boolean
  hipaaEvidence: HipaaEvidence
  hipaaSeenUnreadable: boolean
  attributedBearerDigest: string | null
  evidenceRereadForBearer: string | null
  failOpenVerdict: boolean
  /** densable `diskAdoptionSuppressed` — skip `b6t` disk cache in `dS`. */
  diskAdoptionSuppressed: boolean
  /** densable `p().lastServedCoreSkills` — yas fallback. */
  lastServedCoreSkills: unknown[] | null
  /** densable `dS()?.core_skills` analog. */
  sessionCoreSkills: unknown[] | null
  /** densable `p().verdictEnvBearerDigest` — XZn. */
  verdictEnvBearerDigest: string | null
  /**
   * densable `lastFetchOutcome` for `J()` / `ie()` / `QZn()`.
   */
  lastFetchOutcome: PolicyLimitsFetchOutcome | null
  /**
   * densable `t().verdict` — gold `PJo` / `registerVerdict`.
   */
  verdict?: {
    isPolicyAllowed: (e: string) => boolean
    commandPolicyGateAllows: (e: string) => boolean
    policyDenyKind: (e: string) => string | null
    policyDeniedReason: (e: string, n?: unknown, i?: unknown) => string | null
    complianceTaintsSettled: () => boolean
    policyLimitsCacheLoaded: () => boolean
    autoDefaultVerdictState: () => string
    policyVerdictAbsent: () => boolean
    principalSeenUnderHipaa: () => boolean
    coreSkills: () => unknown[]
    rememberedCoreSkills: () => unknown[]
  }
  settledWithoutVerdictFor: string | null
  principalFromOAuthBearer: boolean
  tunnelSocket: string | null | undefined
  wifAccountDiverged: boolean
  wifSourceLocation: string | undefined
  wifRecordProfile: string | undefined
  wifRecordedOrg: string | null | undefined
  oauthPrincipalMemo: {
    key: string
    principal: PolicyLimitsPrincipal
    daemonSnapshotWorker: boolean
    expiresAtMs: number | null
  } | null
}

function createEmptyHipaaEvidence(): HipaaEvidence {
  return {
    seen: [],
    incomplete: false,
    ruledOut: [],
  }
}

function createPolicyLimitsHostCache(): PolicyLimitsHostCache {
  return {
    hintedEnforcedKeys: [],
    hintedDeniedKeys: [],
    hintedTaints: [],
    sessionAttributed: false,
    sessionCache: null,
    complianceTaints: [],
    sessionFromServerFetch: false,
    hipaaEvidenceLoaded: false,
    hipaaEvidence: createEmptyHipaaEvidence(),
    hipaaSeenUnreadable: false,
    attributedBearerDigest: null,
    evidenceRereadForBearer: null,
    failOpenVerdict: false,
    diskAdoptionSuppressed: false,
    lastServedCoreSkills: null,
    sessionCoreSkills: null,
    verdictEnvBearerDigest: null,
    lastFetchOutcome: null,
    verdict: createPolicyLimitsVerdict(),
    settledWithoutVerdictFor: null,
    principalFromOAuthBearer: false,
    tunnelSocket: undefined,
    wifAccountDiverged: false,
    wifSourceLocation: undefined,
    wifRecordProfile: undefined,
    wifRecordedOrg: undefined,
    oauthPrincipalMemo: null,
  }
}

// Official 2.1.331 [W-119 erd]: per-host PolicyLimitsHostCache slot (`HostSlot` on `getBootstrapSessionHost()`).
const policyLimitsHostByHost = new HostSlot<PolicyLimitsHostCache>(
  createPolicyLimitsHostCache,
)

/** leftover `h()` @179070612 */
export function leftoverPolicyLimitsHost(): PolicyLimitsHostCache {
  return policyLimitsHostByHost.of(getBootstrapSessionHost())
}

// densable PJo({...}) at module init — gold pins the full verdict once.
leftoverRegisterPolicyLimitsVerdict()

/**
 * densable `b6t` — verified disk `policy-limits.json` payload, or null.
 * Requires valid companion stamp matching principal SHA-256, body SHA-256,
 * and TTL; refused/unverified disk payloads latch restrictive hints fail-closed
 * without adopting into `sessionCache` or setting `sessionAttributed = true`.
 */
function leftoverAdoptDiskPolicyCache(): {
  restrictions: Record<string, { allowed: boolean }>
  complianceTaints: string[]
  coreSkills: unknown[] | null
  bearerDigest: string | null
} | null {
  try {
    const cachePath = leftoverPolicyLimitsCachePath()
    const content = readFileSync(cachePath, 'utf-8')
    const data = safeParseJSON(content, false)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const record = data as {
      restrictions?: unknown
      compliance_taints?: unknown
      core_skills?: unknown
    }
    if (
      !record.restrictions ||
      typeof record.restrictions !== 'object' ||
      Array.isArray(record.restrictions)
    ) {
      return null
    }
    const restrictions = record.restrictions as Record<
      string,
      { allowed: boolean }
    >
    const complianceTaints = Array.isArray(record.compliance_taints)
      ? record.compliance_taints.filter(
          (t): t is string => typeof t === 'string',
        )
      : []
    const coreSkills = Array.isArray(record.core_skills)
      ? record.core_skills
      : null

    const verification = verifyDiskPolicyCache(content, cachePath)
    if (!verification.verified) {
      hintFromRefusedPolicyBody({
        restrictions,
        compliance_taints: complianceTaints,
      })
      return null
    }
    return {
      restrictions,
      complianceTaints,
      coreSkills,
      bearerDigest: verification.bearerDigest,
    }
  } catch {
    return null
  }
}

/**
 * densable `dS` — session cache, else disk adopt unless suppressed.
 * `if(!C_())return null; if(e.sessionCache)return e.sessionCache;
 *  if(e.diskAdoptionSuppressed)return null; let n=b6t(); if(n)return B_t(n),n`
 */
export function leftoverPolicyLimitsDs(): Record<
  string,
  { allowed: boolean }
> | null {
  if (!isPolicyLimitsEligible()) return null
  const e = leftoverPolicyLimitsHost()
  if (e.sessionCache) return e.sessionCache
  if (e.diskAdoptionSuppressed) return null
  const adopted = leftoverAdoptDiskPolicyCache()
  if (adopted) {
    e.sessionCache = adopted.restrictions
    e.complianceTaints = adopted.complianceTaints
    e.sessionCoreSkills = adopted.coreSkills
    e.sessionFromServerFetch = false
    e.sessionAttributed = true
    e.attributedBearerDigest = adopted.bearerDigest
    return adopted.restrictions
  }
  return null
}

/**
 * densable `DU` — `if(!C_())return !1; return dS()===null||p().failOpenVerdict`.
 */
export function leftoverPolicyLimitsDu(): boolean {
  if (!isPolicyLimitsEligible()) return false
  return (
    leftoverPolicyLimitsDs() === null ||
    leftoverPolicyLimitsHost().failOpenVerdict
  )
}

/**
 * densable has — `dS()?.core_skills??[]`. dS is restrictions-only, so
 * leftoverHas reads sessionCoreSkills after leftoverPolicyLimitsDs().
 * Never export minify `has`.
 */
function leftoverHas(): unknown[] {
  leftoverPolicyLimitsDs()
  return (
    leftoverPolicyLimitsHost().sessionCoreSkills ??
    leftoverPolicyLimitsHost().lastServedCoreSkills ??
    []
  )
}

/**
 * densable yas — `if(!C_())return[]; return dS()?.core_skills??p().lastServedCoreSkills`.
 * Never export minify `yas`.
 */
function leftoverYas(): unknown[] {
  if (!isPolicyLimitsEligible()) return []
  leftoverPolicyLimitsDs()
  return (
    leftoverPolicyLimitsHost().sessionCoreSkills ??
    leftoverPolicyLimitsHost().lastServedCoreSkills ??
    []
  )
}

/** densable oie — `t().current` analog complianceTaints. Never export minify `oie`. */
function leftoverOie(): string[] {
  return leftoverPolicyLimitsHost().complianceTaints
}

/** densable NZe. Never export minify `NZe`. */
function leftoverNze(n: unknown): string {
  const topic = typeof n === 'string' ? n.toLowerCase() : 'this'
  return `Couldn't load your organization's policy, which governs ${topic}. The request for /api/claude_code/policy_limits got a 404, which usually means a proxy or gateway between you and the API isn't forwarding that path. Ask your network admin to allow it; \`claude doctor\` (or /status in a session) shows which host was asked.`
}

/** densable Yse. Never export minify `Yse`. */
function leftoverYse(n: unknown): string {
  const topic = typeof n === 'string' ? n.toLowerCase() : 'this'
  return `Couldn't verify your organization's policy for ${topic}. Check your network connection and try again.`
}

/** densable EEe. Never export minify `EEe`. */
function leftoverEee(n: unknown, i: unknown): string {
  return `${n} ${i} disabled for the rest of this session because an organization with a restricted policy was signed in earlier`
}

/** densable pwt. Never export minify `pwt`. */
function leftoverPwt(
  n: unknown,
  i: unknown,
  taints: string[],
  r?: unknown,
): string {
  if (taints.length > 0) {
    return `${n} ${i} disabled by your organization's policy.`
  }
  if (typeof r === 'string') return r
  const them = i === 'are' ? 'them' : 'it'
  return `${n} ${i} disabled by your organization's policy. Contact your organization admin to enable ${them}.`
}

/**
 * densable dp(e,n,i,r). Never export minify `dp`.
 */
export function leftoverPolicyLimitsDp(
  e: string,
  n?: unknown,
  i?: unknown,
  r?: unknown,
): string | null {
  if (isPolicyLimitsAllowed(e)) return null
  if (leftoverPolicyLimitsUie()) return leftoverNze(n)
  switch (leftoverPolicyLimitsRh(e)) {
    case 'route_missing':
      return leftoverNze(n)
    case 'cache_miss':
      return leftoverYse(n)
    case 'latched':
      return leftoverEee(n, i)
    case 'org_denied':
    case null:
    default: {
      // Official 2.1.326 #154 (`dp` @288273456): when the catalog entry sets
      // `denialNamesNoRemedy: true` (e.g. `allow_claude_browser_extension`),
      // omit "Contact your organization admin to enable it."
      const noRemedyOverride =
        r ??
        (POLICY_LIMITS_CATALOG[e]?.denialNamesNoRemedy
          ? `${n} ${i} disabled by your organization's policy.`
          : undefined)
      return leftoverPwt(n, i, leftoverOie(), noRemedyOverride)
    }
  }
}

/** densable ei / oR / mXo — ANTHROPIC_CUSTOM_HEADERS. Never export minify `oR`/`mXo`. */
function leftoverCustomHeaderHas(name: string): boolean {
  const env = process.env.ANTHROPIC_CUSTOM_HEADERS
  if (!env) return false
  return env.split(/\n|\r\n/).some(line => {
    const colon = line.indexOf(':')
    if (colon === -1) return false
    return line.slice(0, colon).trim().toLowerCase() === name
  })
}

function leftoverOrHeader(): boolean {
  return leftoverCustomHeaderHas('x-api-key')
}

function leftoverMxo(): boolean {
  return leftoverCustomHeaderHas('authorization')
}

/** densable cv — gold Ub() is always false, so ANTHROPIC_AUTH_TOKEN. Never export minify `cv`. */
function leftoverCv(): string | undefined {
  return process.env.ANTHROPIC_AUTH_TOKEN
}

/** densable nEn({anthropicAuthEnabled, oauthScopes}). Never export minify `nEn`. */
function leftoverNen(opts: {
  anthropicAuthEnabled: boolean
  oauthScopes?: readonly string[]
}): boolean {
  const { CLAUDE_AI_INFERENCE_SCOPE } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../constants/oauth.js') as typeof import('../constants/oauth.js')
  return (
    opts.anthropicAuthEnabled &&
    Boolean(opts.oauthScopes?.includes(CLAUDE_AI_INFERENCE_SCOPE))
  )
}

/**
 * densable `_d` — ENTRYPOINT in claude-desktop / claude-desktop-3p / local-agent.
 * Never export minify `_d`.
 */
const leftoverDesktopEntrypoints = new Set([
  'claude-desktop',
  'claude-desktop-3p',
  'local-agent',
])

function leftoverDesktopEntrypoint(): boolean {
  const e = process.env.CLAUDE_CODE_ENTRYPOINT
  return e !== undefined && leftoverDesktopEntrypoints.has(e)
}

/**
 * densable pr in the Hnr/gd/Rl/VGt chunk — CLAUDE_CODE_REMOTE || `_d`.
 * Not the AWS_REGION `pr` in another chunk. Never export minify `pr`.
 */
function leftoverPr(): boolean {
  return Boolean(process.env.CLAUDE_CODE_REMOTE) || leftoverDesktopEntrypoint()
}

/**
 * densable VGt — pr() && !CLAUDE_CODE_HOST_AUTH_ENV_VAR &&
 * ENTRYPOINT !== claude-desktop-3p. Never export minify `VGt`.
 */
function leftoverVgt(): boolean {
  return (
    leftoverPr() &&
    !process.env.CLAUDE_CODE_HOST_AUTH_ENV_VAR &&
    process.env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop-3p'
  )
}

/**
 * densable Rl — oW / unix / gd / !Jn / (cv||key)&&!VGt / (Ph||s4)&&!pr.
 * Never export minify `Rl`.
 */
function leftoverRl(): boolean {
  try {
    const { isBareMode } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./envUtils.js') as typeof import('./envUtils.js')
    if (isBareMode()) return false
  } catch {
    // continue
  }
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    return Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN)
  }
  if (leftoverGd()) return false
  const { getAPIProvider } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/providers.js') as typeof import('./model/providers.js')
  const { getAnthropicApiKeyWithSource } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./auth.js') as typeof import('./auth.js')
  const e = getAPIProvider() !== 'firstParty'
  // densable `r=Or()?Ph():n.apiKeyHelper`. oW()===Or() already returned, so nr().
  let n: { apiKeyHelper?: string } = {}
  try {
    const { getSettings_DEPRECATED } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./settings/settings.js') as typeof import('./settings/settings.js')
    n = getSettings_DEPRECATED() ?? {}
  } catch {
    n = {}
  }
  const r = n.apiKeyHelper
  const s = leftoverCv()
  let g: string
  try {
    g = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    }).source
  } catch {
    return false
  }
  const h = g === 'ANTHROPIC_API_KEY' || g === 'apiKeyHelper'
  const b =
    (process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR?.trim() ?? '') !== ''
  const v =
    (Boolean(s || h) && !leftoverVgt()) || (Boolean(r || b) && !leftoverPr())
  return !(e || v)
}

/** densable nJo — mw()!==null analog. Never export minify `nJo`. */
function leftoverNjo(): boolean {
  try {
    const { hasAnthropicProfileAuth } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./anthropicProfile.js') as typeof import('./anthropicProfile.js')
    return hasAnthropicProfileAuth()
  } catch {
    return false
  }
}

/** densable dw — qZ() API key, catch null. Never export minify `dw`. */
function leftoverDw(): string | null {
  try {
    const { getAnthropicApiKeyWithSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./auth.js') as typeof import('./auth.js')
    const { key } = getAnthropicApiKeyWithSource()
    return key ?? null
  } catch {
    return null
  }
}

/** densable QT / qk / Xk. Never export minify `QT`. */
function leftoverQt(): string {
  const { getClaudeAIOAuthTokens } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./auth.js') as typeof import('./auth.js')
  const tokens = getClaudeAIOAuthTokens()
  if (!tokens?.accessToken) return 'none'
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return 'env'
  const { getOAuthTokenFromFileDescriptor } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./authFileDescriptor.js') as typeof import('./authFileDescriptor.js')
  const { isOauthTokenFromBgSnapshot } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../bootstrap/state.js') as typeof import('../bootstrap/state.js')
  const fd = getOAuthTokenFromFileDescriptor()
  const providerManaged = Boolean(
    process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  )
  if (fd && (!isOauthTokenFromBgSnapshot() || providerManaged)) return 'fd'
  const { getSecureStorage } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./secureStorage/index.js') as typeof import('./secureStorage/index.js')
  const stored = getSecureStorage().read()?.claudeAiOauth?.accessToken
  if (stored && stored === tokens.accessToken) return 'store'
  if (fd && tokens.accessToken === fd) return 'fd'
  return 'none'
}

/** densable gas. Never export minify `gas`. */
function leftoverGas(e: string): boolean {
  if (lookupPolicyLimitsEntry(e) === undefined) {
    logForDebugging(
      `[policy] policyGate names unknown policy key "${e}"; denying`,
      { level: 'warn' },
    )
    return false
  }
  return isPolicyLimitsAllowed(e)
}

/** densable vK. Never export minify `vK`. */
function leftoverVk(): boolean {
  if (!isPolicyLimitsEligible()) return true
  return leftoverPolicyLimitsDs() !== null
}

/** densable vwe. Never export minify `vwe`. */
function leftoverVwe(): boolean {
  if (!leftoverPolicyLimitsDu()) return false
  const e = leftoverPolicyLimitsHost()
  if (e.settledWithoutVerdictFor === null) return false
  let n: string | null
  try {
    const principal = leftoverPolicyLimitsPrincipal()
    n =
      principal === null
        ? null
        : leftoverHashPrincipalDescriptor(principal.descriptor)
  } catch {
    return false
  }
  return e.settledWithoutVerdictFor === (n ?? '')
}

/** densable On. Never export minify `On`. */
function leftoverOn(): boolean {
  let e: PolicyLimitsPrincipal
  try {
    e = leftoverPolicyLimitsPrincipal()
  } catch {
    return false
  }
  if (e === null || e.unclassified === true || e.storedLoginOrgless === true) {
    return false
  }
  return leftoverHipaaEvidence().seen.includes(
    leftoverHashPrincipalDescriptor(e.descriptor),
  )
}

/** densable mas. Never export minify `mas`. */
function leftoverMas(): string {
  if (!leftoverPolicyLimitsDu()) return 'loaded'
  if (leftoverVwe()) {
    return leftoverOn() ? 'unobtainable_seen_hipaa' : 'unobtainable'
  }
  return 'pending'
}

/**
 * densable VKr — leftoverPolicyLimitsPrincipal + leftoverHipaaEvidence.
 * Never leftoverTaintsInclude('hipaa') only. Never export minify `VKr`.
 */
function leftoverVkr(): boolean {
  return leftoverHipaaEvidenceHitsPrincipal()
}

/** densable Ph. Never export minify `Ph`. */
function leftoverPh(): string | undefined {
  try {
    const { isBareMode } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./envUtils.js') as typeof import('./envUtils.js')
    const { getSettings_DEPRECATED, getSettingsForSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./settings/settings.js') as typeof import('./settings/settings.js')
    if (isBareMode()) return getSettingsForSource('flagSettings')?.apiKeyHelper
    if (process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) return undefined
    return getSettings_DEPRECATED()?.apiKeyHelper
  } catch {
    return undefined
  }
}

/** densable _zt — tengu_copper_kite. Never export minify `_zt`. */
function leftoverCopperKite(): boolean {
  return leftoverServedTrue('tengu_copper_kite')
}

/**
 * densable Hnr — bare / unix / pr / nc / AUTH_TOKEN / OAUTH / mO / Ph / !Jn.
 * Never export minify `Hnr`.
 */
function leftoverHnr(opts?: { skipApiKeyHelper?: boolean }): boolean {
  try {
    const { isBareMode } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./envUtils.js') as typeof import('./envUtils.js')
    if (isBareMode()) return true
  } catch {
    // continue
  }
  if (process.env.ANTHROPIC_UNIX_SOCKET) return true
  if (leftoverPr()) return true
  if (process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) return true
  if (process.env.ANTHROPIC_AUTH_TOKEN) return true
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true
  try {
    const { getOAuthTokenFromFileDescriptor } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./authFileDescriptor.js') as typeof import('./authFileDescriptor.js')
    if (getOAuthTokenFromFileDescriptor()) return true
  } catch {
    // continue
  }
  if (opts?.skipApiKeyHelper !== true && leftoverPh()) return true
  try {
    const { getAPIProvider } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./model/providers.js') as typeof import('./model/providers.js')
    if (getAPIProvider() !== 'firstParty') return true
  } catch {
    return true
  }
  return false
}

/**
 * densable sls — once flags for YH / qH. Never export minify `sls`.
 */
const leftoverSls = {
  implicitProfileSkippedLogged: false,
  profileAuthSelectedLogged: false,
}

/**
 * densable YH — warn profile skipped because claude.ai login, once.
 * Never export minify `YH`.
 */
function leftoverYh(host: {
  implicitProfileSkippedLogged: boolean
  profileAuthSelectedLogged: boolean
}): void {
  if (host.implicitProfileSkippedLogged) return
  logForDebugging(
    'An Anthropic profile (~/.config/anthropic) is configured, but a claude.ai login exists — using the claude.ai login. Set ANTHROPIC_PROFILE=<name> to use the profile instead.',
    { level: 'warn' },
  )
  queueMicrotask(() => {
    logEvent('tengu_wif_implicit_profile_skipped_stored_login', {})
  })
  host.implicitProfileSkippedLogged = true
}

/**
 * densable qH — info Using Anthropic profile auth, once.
 * Never export minify `qH`.
 */
function leftoverQh(host: {
  implicitProfileSkippedLogged: boolean
  profileAuthSelectedLogged: boolean
}): void {
  if (host.profileAuthSelectedLogged) return
  const { getAnthropicProfileSource, isProfileImplicitUserOauth } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./anthropicProfile.js') as typeof import('./anthropicProfile.js')
  const e = getAnthropicProfileSource() ?? 'profile'
  logForDebugging(
    `Using Anthropic profile auth (${e}); ${
      isProfileImplicitUserOauth()
        ? 'a claude.ai login (/login) would take precedence over it'
        : 'this takes precedence over any stored claude.ai login'
    }`,
    { level: 'info' },
  )
  host.profileAuthSelectedLogged = true
}

/**
 * densable gd — nJo / Hnr / sls YH/qH / profile-implicit szt+eqt.
 * skipApiKeyHelper skips sls. Never export minify `gd`.
 */
function leftoverGd(opts?: { skipApiKeyHelper?: boolean }): boolean {
  if (!leftoverNjo()) return false
  if (leftoverHnr(opts)) return false
  const sls = opts?.skipApiKeyHelper ? undefined : leftoverSls
  const { getAnthropicProfileSource, isProfileImplicitUserOauth } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./anthropicProfile.js') as typeof import('./anthropicProfile.js')
  const { getClaudeAIOAuthTokens } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./auth.js') as typeof import('./auth.js')
  const { CLAUDE_AI_INFERENCE_SCOPE } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../constants/oauth.js') as typeof import('../constants/oauth.js')
  if (getAnthropicProfileSource() === 'profile-implicit') {
    const tokens = getClaudeAIOAuthTokens()
    if (
      Array.isArray(tokens?.scopes) &&
      tokens.scopes.includes(CLAUDE_AI_INFERENCE_SCOPE) &&
      Boolean(tokens?.accessToken) &&
      isProfileImplicitUserOauth()
    ) {
      if (sls) leftoverYh(sls)
      return false
    }
  }
  if (sls) leftoverQh(sls)
  return true
}

/**
 * densable XZn. Never export minify `XZn`.
 */
function leftoverXZn(): boolean | null {
  const e = leftoverPolicyLimitsHost().verdictEnvBearerDigest
  if (e === null) return null
  if (leftoverCopperKite()) return false
  const n = leftoverCv()
  let scopes: readonly string[] | undefined
  try {
    const { getClaudeAIOAuthTokens } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./auth.js') as typeof import('./auth.js')
    scopes = getClaudeAIOAuthTokens()?.scopes
  } catch {
    scopes = undefined
  }
  return (
    n !== undefined &&
    leftoverHashPrincipalShort(n) === e &&
    !leftoverNen({
      anthropicAuthEnabled: leftoverRl(),
      oauthScopes: scopes,
    }) &&
    leftoverDw() === null
  )
}

/**
 * densable cer — XZn / oR / mXo / !ag / firstParty / unix / Ph / cv+nEn / dS
 * / pro-max store / !Or / !key / !gd.
 * NEVER `export function cer`.
 */
function leftoverCer(): boolean {
  const e = leftoverXZn()
  if (e === false) return false
  const { getAPIProvider, isFirstPartyAnthropicBaseUrl } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/providers.js') as typeof import('./model/providers.js')
  const { isBareMode } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./envUtils.js') as typeof import('./envUtils.js')
  const { CLAUDE_AI_INFERENCE_SCOPE } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../constants/oauth.js') as typeof import('../constants/oauth.js')
  const { getAnthropicApiKeyWithSource, getClaudeAIOAuthTokens } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./auth.js') as typeof import('./auth.js')
  const tokens = getClaudeAIOAuthTokens()
  if (
    leftoverOrHeader() ||
    leftoverMxo() ||
    !isFirstPartyAnthropicBaseUrl() ||
    getAPIProvider() !== 'firstParty' ||
    process.env.ANTHROPIC_UNIX_SOCKET !== undefined ||
    leftoverPh() !== undefined ||
    (leftoverCv() !== undefined &&
      !leftoverNen({
        anthropicAuthEnabled: leftoverRl(),
        oauthScopes: tokens?.scopes,
      }) &&
      !(e === true && leftoverPolicyLimitsDs() !== null))
  ) {
    return false
  }
  if (leftoverPolicyLimitsDs() !== null) return true
  let key: string | undefined
  try {
    key =
      getAnthropicApiKeyWithSource({
        skipRetrievingKeyFromApiKeyHelper: true,
      }).key ?? undefined
  } catch {
    key = undefined
  }
  return (
    (tokens?.subscriptionType === 'pro' ||
      tokens?.subscriptionType === 'max') &&
    tokens.scopes?.includes(CLAUDE_AI_INFERENCE_SCOPE) === true &&
    leftoverQt() === 'store' &&
    !isBareMode() &&
    !key &&
    !leftoverGd()
  )
}

/**
 * densable `J` — last fetch unsuccessful 404.
 */
function leftoverPolicyLimitsJ(): boolean {
  const e = leftoverPolicyLimitsHost().lastFetchOutcome
  return e !== null && !e.success && e.httpStatus === 404
}

/**
 * densable `UIe` — eligible, no dS, J().
 */
function leftoverPolicyLimitsUie(): boolean {
  if (!isPolicyLimitsEligible() || leftoverPolicyLimitsDs() !== null) {
    return false
  }
  return leftoverPolicyLimitsJ()
}

/**
 * densable `cEn` — `if(!M(e,dsr())||M(e,oie()))return !1`.
 * Analog: hintedTaints = `dsr`, complianceTaints = `oie`.
 */
function leftoverPolicyLimitsCen(e: string): boolean {
  const host = leftoverPolicyLimitsHost()
  if (
    !policyDeniedByTaints(e, host.hintedTaints) ||
    policyDeniedByTaints(e, host.complianceTaints)
  ) {
    return false
  }
  if (leftoverPolicyLimitsDs() === null) return true
  return leftoverPolicyLimitsHost().sessionCache?.[e]?.allowed !== false
}

/**
 * densable `QKr` — `new Set(x().filter(e=>KJe(e)?.onCacheMiss==="hold"))`.
 * NEVER `export function QKr`.
 */
function leftoverPolicyLimitsQkrHas(e: string): boolean {
  return lookupPolicyLimitsEntry(e)?.onCacheMiss === 'hold'
}

/**
 * densable `g4o` — `new Set(x().filter(e=>KJe(e)?.onFailOpenVerdict==="deny"))`.
 * NEVER `export function g4o`. Gold minify `g4o(` @189639109 is glob, not this Set.
 */
function leftoverPolicyLimitsG4oHas(e: string): boolean {
  return lookupPolicyLimitsEntry(e)?.onFailOpenVerdict === 'deny'
}

/**
 * densable `Ue` — hinted deny, else `!v6t` (`evaluatePolicyLimitsAgainst`).
 * NEVER `export function Ue`.
 */
function leftoverPolicyLimitsUe(
  e: string,
  n: Record<string, { allowed: boolean }>,
): boolean {
  const i = leftoverPolicyLimitsHost()
  if (n[e] === undefined && i.hintedDeniedKeys.includes(e)) return true
  const r = i.sessionFromServerFetch
  return !evaluatePolicyLimitsAgainst(
    {
      restrictions: n,
      compliance_taints: r ? i.complianceTaints : [],
    },
    e,
    [...i.hintedTaints, ...(r ? [] : i.complianceTaints)],
  )
}

/**
 * densable `E6t` — leftover `oe` / `leftoverHipaaEvidenceBlocks` (`wn`).
 * Gold `fas` principalRung arms stay unhosted. NEVER `export function E6t`.
 */
function leftoverPolicyLimitsE6t(e: string): boolean {
  return leftoverHipaaEvidenceBlocks(e)
}

/**
 * densable `Rh` @183114224:
 * `if(sn(e))return null; if(cEn(e))return"latched"; let n=dS();
 *  if(n!==null){ if((QKr.has(e)||g4o.has(e)&&!Ue(e,n))&&DU())
 *    return J()?"route_missing":"cache_miss";
 *    if(!E6t(e))return"org_denied";
 *    return J()?"route_missing":"cache_miss"}
 *  return UIe()?"route_missing":"cache_miss"`
 * NEVER `export function Rh`.
 */
export function leftoverPolicyLimitsRh(e: string): string | null {
  if (isPolicyLimitsAllowed(e)) return null
  if (leftoverPolicyLimitsCen(e)) return 'latched'
  const n = leftoverPolicyLimitsDs()
  if (n !== null) {
    if (
      (leftoverPolicyLimitsQkrHas(e) ||
        (leftoverPolicyLimitsG4oHas(e) && !leftoverPolicyLimitsUe(e, n))) &&
      leftoverPolicyLimitsDu()
    ) {
      return leftoverPolicyLimitsJ() ? 'route_missing' : 'cache_miss'
    }
    if (!leftoverPolicyLimitsE6t(e)) return 'org_denied'
    return leftoverPolicyLimitsJ() ? 'route_missing' : 'cache_miss'
  }
  return leftoverPolicyLimitsUie() ? 'route_missing' : 'cache_miss'
}

/**
 * densable `dze` — 4xx except 408/409/429.
 */
function leftoverPolicyLimitsDze(n: number | null | undefined): boolean {
  return (
    n !== undefined &&
    n !== null &&
    n >= 400 &&
    n < 500 &&
    n !== 408 &&
    n !== 409 &&
    n !== 429
  )
}

/**
 * densable `QZn` — transient fetch fail.
 */
export function leftoverPolicyLimitsQzn(e: PolicyLimitsFetchOutcome): boolean {
  if (e.errorCode === 'network_error' || e.errorCode === 'timeout') return true
  if (e.errorCode !== 'request_failed') return false
  const status = e.httpStatus ?? null
  return (
    status === null ||
    status >= 500 ||
    (status >= 400 && !leftoverPolicyLimitsDze(status))
  )
}

/**
 * densable `ie` — G_n should stash this outcome.
 * `if(!e.retrying)return !0;
 *  if(auth_failed&&401||spurious_304)return !1;
 *  return !QZn(e)`
 */
export function leftoverPolicyLimitsIe(e: PolicyLimitsFetchOutcome): boolean {
  if (!e.retrying) return true
  if (
    (e.errorCode === 'auth_failed' && e.httpStatus === 401) ||
    e.errorCode === 'spurious_304'
  ) {
    return false
  }
  return !leftoverPolicyLimitsQzn(e)
}

/** leftover `dropHintedTaints` @179069387 */
export function dropLeftoverPolicyHints(): void {
  const host = leftoverPolicyLimitsHost()
  host.hintedEnforcedKeys = []
  host.hintedDeniedKeys = []
  host.hintedTaints = []
}

function uniqueCap(values: string[], cap: number): string[] {
  return [...new Set(values)].slice(0, cap)
}

/**
 * Official 2.1.334 #451: policy keys that are denied specifically for API-key
 * credentials (which cannot use claude.ai-only features like `/design-sync`)
 * and therefore must NOT poison `hintedDeniedKeys` when a subsequent signed-in
 * session reads a foreign cache written by an API-key process on the same machine.
 */
export const API_KEY_NON_TRANSFERABLE_POLICY_KEYS: ReadonlySet<string> =
  new Set(['allow_design_sync'])

/**
 * Official 2.1.334 #451: strip API-key-only denials before persisting or
 * hinting a policy-limits body written under an API-key credential (`kind === 'key'`),
 * so a subsequent signed-in session on the same machine can still run `/design-sync`.
 */
export function stripNonTransferableApiKeyDenials(
  restrictions: Record<string, { allowed?: boolean } | undefined>,
  principalKind: 'org' | 'key' | 'wif' | 'token' | undefined,
): Record<string, { allowed?: boolean } | undefined> {
  if (principalKind !== 'key') return restrictions
  const filtered: Record<string, { allowed?: boolean } | undefined> = {}
  for (const [key, row] of Object.entries(restrictions)) {
    if (
      API_KEY_NON_TRANSFERABLE_POLICY_KEYS.has(key) &&
      row?.allowed === false
    ) {
      continue
    }
    filtered[key] = row
  }
  return filtered
}

/**
 * leftover `hintFromRefusedBody` @179069478
 * Skip when sessionCache && sessionAttributed.
 * `compliance_taints` filtered by leftover `KDr` taint names.
 * denied = allowed===false && !se(key); enforced = allowed===true && se(key).
 */
export function hintFromRefusedPolicyBody(
  e: {
    restrictions?: Record<string, { allowed?: boolean } | undefined>
    compliance_taints?: string[]
  },
  opts?: { stampKind?: 'org' | 'key' | 'wif' | 'token' },
): void {
  const host = leftoverPolicyLimitsHost()
  if (host.sessionCache !== null && host.sessionAttributed) return
  const kdr = policyDeniedUnderPairs()
  const taints = (e.compliance_taints ?? []).filter(p =>
    kdr.some(([m]) => m === p),
  )
  const restrictions = stripNonTransferableApiKeyDenials(
    e.restrictions ?? {},
    opts?.stampKind,
  )
  const denied = Object.entries(restrictions)
    .filter(
      ([key, row]) =>
        row?.allowed === false && !isEnforceOrRequirePolicyKey(key),
    )
    .map(([key]) => key)
  const enforced = Object.entries(restrictions)
    .filter(
      ([key, row]) => row?.allowed === true && isEnforceOrRequirePolicyKey(key),
    )
    .map(([key]) => key)
  const nextTaints = uniqueCap(
    [...host.hintedTaints, ...taints],
    POLICY_HINT_CAP,
  )
  const nextDenied = uniqueCap(
    [...host.hintedDeniedKeys, ...denied],
    POLICY_HINT_CAP,
  )
  const nextEnforced = uniqueCap(
    [...host.hintedEnforcedKeys, ...enforced],
    POLICY_HINT_CAP,
  )
  if (
    nextTaints.length === host.hintedTaints.length &&
    nextDenied.length === host.hintedDeniedKeys.length &&
    nextEnforced.length === host.hintedEnforcedKeys.length
  ) {
    return
  }
  host.hintedTaints = nextTaints
  host.hintedDeniedKeys = nextDenied
  host.hintedEnforcedKeys = nextEnforced
}

/**
 * leftover `fLt` @179091527 / leftover `E().isPolicyEnforcedOrHintedByRefusedCache(u)`
 * `if(n?.[e]?.allowed===!0)return!0;
 *  return i.hintedEnforcedKeys.includes(e)&&n?.[e]===void 0&&(n===null||!i.sessionAttributed)&&C_()`
 * First clause wraps existing `isPolicyEnforced`. leftover `h()` supplies
 * hintedEnforcedKeys / sessionAttributed when seams omit them. `C_()` wraps
 * `isPolicyLimitsEligible`.
 */
export function isPolicyEnforcedOrHintedByRefusedCache(
  policy: string = REQUIRE_TRUSTED_DEVICES,
  seams?: PolicyEnforcedOrHintedSeams,
): boolean {
  const host = leftoverPolicyLimitsHost()
  const n =
    seams && 'restrictions' in seams
      ? (seams.restrictions ?? null)
      : (host.sessionCache ?? leftoverPolicyLimitsDs())
  if (n?.[policy]?.allowed === true) return true
  const hinted = seams?.hintedEnforcedKeys ?? host.hintedEnforcedKeys
  const sessionAttributed = seams?.sessionAttributed ?? host.sessionAttributed
  const eligible = seams?.eligible ?? isPolicyLimitsEligible()
  return (
    hinted.includes(policy) &&
    n?.[policy] === undefined &&
    (n === null || !sessionAttributed) &&
    eligible
  )
}
