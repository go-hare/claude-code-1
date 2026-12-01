/**
 * densable 2.1.283 leftover `_o` @202276282 BODY wrap.
 *
 * Gold SEA `/tmp/official-283/package/claude`:
 *   leftover `jtr` @202143707 · leftover `s` @202143914
 *   leftover `TIe` @202144104 · leftover `RIe` @202144178
 *   leftover `$2e` @202144248 · leftover `nVt` @202144326
 *   leftover `_o` @202276282 next `function Hi(`
 *
 * Gold leftover `_o`:
 *   `function _o(e){let n=TIe(e);return n===void 0?void 0:{attestation:n,heldBack:RIe(n)}}`
 *
 * Wraps existing GrowthBook `getFeatureValue_CACHED_MAY_BE_STALE` (`x`) for
 * leftover `jtr` (`tengu_breezy_fairy` → `tengu_vast_tulip`) and leftover `Yle`
 * (`tengu_bridge_attestation_enforce` / elevated-auth / enforce_config).
 * leftover `s` CALLs leftover `aMr` + leftover `gzn` ladder.
 *
 * The policy-limits, compliance taints, HIPAA stamp, principal, and verdict
 * core lives in `src/utils/policyLimitsCore.ts` and is re-exported below.
 *
 * NEVER `export function _o`. No Far store, no WS, no
 * `CLAUDE_CODE_NO_DEVICE_PROOF`.
 */
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import {
  isPolicyEnforcedOrHintedByRefusedCache,
  REQUIRE_TRUSTED_DEVICES,
} from '../utils/policyLimitsCore.js'

export {
  POLICY_DENIED_UNDER,
  POLICY_LIMITS_CATALOG,
  REQUIRE_TRUSTED_DEVICES,
  dropLeftoverPolicyHints,
  evaluatePolicyLimitsAgainst,
  hintFromRefusedPolicyBody,
  isEnforceOrRequirePolicyKey,
  isKnownPolicyLimitsKey,
  isPolicyEnforced,
  isPolicyEnforcedOrHintedByRefusedCache,
  isPolicyLimitsAllowed,
  isPolicyLimitsEligible,
  isServerPopulatedPolicyKey,
  isTranscriptScanPolicyKey,
  leftoverAnonymousHipaaStampBody,
  leftoverBuildHipaaStamp,
  leftoverComplianceTaintsSettled,
  leftoverHashPrincipalDescriptor,
  leftoverHipaaEvidence,
  leftoverHipaaEvidenceBlocks,
  leftoverPersistHipaaStamp,
  leftoverPolicyLimitsDp,
  leftoverPolicyLimitsDs,
  leftoverPolicyLimitsDu,
  leftoverPolicyLimitsHost,
  leftoverPolicyLimitsIe,
  leftoverPolicyLimitsPrincipal,
  leftoverPolicyLimitsQzn,
  leftoverPolicyLimitsRh,
  leftoverRegisterPolicyLimitsVerdict,
  leftoverRemoveHipaaStamp,
  leftoverTaintsInclude,
  lookupPolicyLimitsEntry,
  policyDeniedByTaints,
  policyDeniedUnderPairs,
  policyHardBlockUnderPairs,
  policyLimitsFeatureCopy,
  type HipaaEvidence,
  type PolicyLimitsAllowedSeams,
  type PolicyLimitsCatalogEntry,
  type PolicyLimitsFetchOutcome,
  type PolicyLimitsHostCache,
  type PolicyLimitsOnCacheMiss,
  type PolicyLimitsOnFailOpenVerdict,
  type PolicyLimitsPrincipal,
} from '../utils/policyLimitsCore.js'

/** leftover `jtr` @202143707 — `x("tengu_breezy_fairy", false)` else tulip. */
const TENGU_BREEZY_FAIRY = 'tengu_breezy_fairy'
/** leftover `jtr` @202143707 */
const TENGU_VAST_TULIP = 'tengu_vast_tulip'
/** leftover `Yle` @180890124 */
const TENGU_BRIDGE_ATTESTATION_ENFORCE = 'tengu_bridge_attestation_enforce'
/** leftover `Yle` `f` @180888421 */
const TENGU_SESSIONS_ELEVATED_AUTH_ENFORCEMENT =
  'tengu_sessions_elevated_auth_enforcement'
/** leftover `Yle` @180890124 */
const TENGU_BRIDGE_ATTESTATION_ENFORCE_CONFIG =
  'tengu_bridge_attestation_enforce_config'
/** leftover `jtr` catch copy @202143707 */
export const TOOL_HOST_ATTESTATION_TULIP_THREW =
  'tool host attestation: reading tengu_vast_tulip threw; observing'

/** leftover `ge` next leftover `uFe` */
const DEVICE_ATTESTATION_STATUS_PREFIX = 'DEVICE_ATTESTATION_STATUS_'

/** leftover `je` next leftover `uFe` */
export const DEVICE_ATTESTATION_STATUSES = [
  'UNSPECIFIED',
  'ABSENT',
  'VERIFIED',
  'VERIFIED_BY_GATE',
  'INVALID',
  'UNCHECKED',
  'VERIFIED_KEYLESS_DEVICE',
  'SERVICE_VOUCHED',
  'SERVER_AUTHORED',
  'SERVER_REPLAYED',
  'TRANSITIVELY_VOUCHED',
] as const

/** leftover `He` next leftover `uFe` — numeric index table. */
const DEVICE_ATTESTATION_STATUS_BY_INDEX = [
  'UNSPECIFIED',
  'ABSENT',
  'VERIFIED',
  'VERIFIED_BY_GATE',
  'INVALID',
  'UNCHECKED',
] as const

/** leftover `z` next leftover `gzn` @180877408 */
const ATTESTATION_MEETS_LEVEL_LADDER = [
  'VERIFIED',
  'VERIFIED_KEYLESS_DEVICE',
  'VERIFIED_BY_GATE',
] as const

/** leftover `Qe` next leftover `t0o` @180877521 */
const ATTESTATION_ACCEPT_STATUSES = [
  'UNSPECIFIED',
  'ABSENT',
  'INVALID',
  'UNCHECKED',
] as const

export type DeviceAttestationStatus =
  (typeof DEVICE_ATTESTATION_STATUSES)[number]

export type ToolHostTulipMode = 'off' | 'enforce' | 'observe'

export type ToolHostAttestationVerdict =
  | 'not_policed'
  | 'pass'
  | 'config_exception'
  | 'below_floor'

export type ToolHostAttestation = {
  mode: Exclude<ToolHostTulipMode, 'off'>
  status: string
  verdict: ToolHostAttestationVerdict
}

/** leftover `hzn` @180877525 — default leftover `Yle` when enforce GB is off. */
export const DEFAULT_TOOL_HOST_ATTESTATION_POLICY = {
  enforce: false,
  acceptLevel: 'VERIFIED',
  acceptStatuses: new Set<string>(),
} as const

export type ToolHostAttestationPolicy = {
  enforce: boolean
  acceptLevel: string
  acceptStatuses: ReadonlySet<string>
}

/** leftover `lSt` @200266752 */
export const SERVED_CALLS_UNATTESTED_NOTICE_KEY = 'served-calls-unattested'

/** leftover `Di["repository_trust.served_calls.unattested"]` @181895223 */
export const SERVED_CALLS_UNATTESTED_COPY =
  "This computer refused a call from the cloud session: the service could not vouch for the call's sender under your organization's trusted-device policy."

export type ToolHostAttestationSeams = {
  tulipMode?: () => ToolHostTulipMode
  normalizeStatus?: (status: unknown) => DeviceAttestationStatus
  policy?: ToolHostAttestationPolicy
  isPolicyEnforcedOrHintedByRefusedCache?: () => boolean
  restrictions?: Record<string, { allowed?: boolean }> | null
  hintedEnforcedKeys?: readonly string[]
  sessionAttributed?: boolean
  eligible?: boolean
  meetsLevel?: (status: string, policy: ToolHostAttestationPolicy) => boolean
  configException?: (
    status: string,
    policy: ToolHostAttestationPolicy,
  ) => boolean
}

/** leftover `Yr().attestation.malformedConfigReported` — module flag only. */
let malformedEnforceConfigReported = false

/** leftover `t0o` malformed copy @180877728 */
export const BRIDGE_ATTESTATION_MALFORMED_CONFIG_PREFIX =
  '[bridge:attestation] malformed enforce config — failing closed to accept_level=VERIFIED with no accept_statuses: '

/**
 * leftover `jtr` @202143707
 * `if(!fRr())return"off";try{return x("tengu_vast_tulip",!1)===!0?"enforce":"observe"}catch{…;"observe"}`
 * leftover `fRr` is `x("tengu_breezy_fairy", false)` — wrap GB, do not invent fRr.
 */
export function readToolHostTulipMode(): ToolHostTulipMode {
  try {
    if (!getFeatureValue_CACHED_MAY_BE_STALE(TENGU_BREEZY_FAIRY, false)) {
      return 'off'
    }
  } catch {
    return 'off'
  }
  try {
    return getFeatureValue_CACHED_MAY_BE_STALE(TENGU_VAST_TULIP, false) === true
      ? 'enforce'
      : 'observe'
  } catch {
    logForDebugging(TOOL_HOST_ATTESTATION_TULIP_THREW, { level: 'warn' })
    return 'observe'
  }
}

/**
 * leftover `uFe` @180876947 — device_attestation_status normalize.
 */
export function normalizeDeviceAttestationStatus(
  e: unknown,
): DeviceAttestationStatus {
  if (e === undefined || e === null) return 'UNSPECIFIED'
  if (typeof e === 'number') {
    return DEVICE_ATTESTATION_STATUS_BY_INDEX[e] ?? 'UNSPECIFIED'
  }
  if (typeof e !== 'string') return 'UNSPECIFIED'
  if (e === 'server_authored') return 'SERVER_AUTHORED'
  if (e === 'server_replayed') return 'SERVER_REPLAYED'
  if (e === 'transitively_vouched') return 'TRANSITIVELY_VOUCHED'
  const r = e.startsWith(DEVICE_ATTESTATION_STATUS_PREFIX)
    ? e.slice(DEVICE_ATTESTATION_STATUS_PREFIX.length)
    : e
  return (
    DEVICE_ATTESTATION_STATUSES.find(status => status === r) ?? 'UNSPECIFIED'
  )
}

/**
 * leftover `gzn` @180877408
 * `if(e==="SERVICE_VOUCHED")return!0;let s=z.findIndex((n)=>n===e);return s!==-1&&s<=z.indexOf(r)`
 */
export function meetsAttestationLevel(
  status: string,
  acceptLevel: string,
): boolean {
  if (status === 'SERVICE_VOUCHED') return true
  const s = (ATTESTATION_MEETS_LEVEL_LADDER as readonly string[]).indexOf(
    status,
  )
  const r = (ATTESTATION_MEETS_LEVEL_LADDER as readonly string[]).indexOf(
    acceptLevel,
  )
  return s !== -1 && s <= r
}

/**
 * leftover `t0o` @180877728 — enforce:true; malformed → VERIFIED + empty statuses.
 */
export function parseBridgeAttestationEnforceConfig(
  e: unknown,
): ToolHostAttestationPolicy {
  const parsed = parseEnforceConfigObject(e)
  if (!parsed.ok && !malformedEnforceConfigReported) {
    malformedEnforceConfigReported = true
    try {
      logForDebugging(
        `${BRIDGE_ATTESTATION_MALFORMED_CONFIG_PREFIX}${parsed.message}`,
        { level: 'error' },
      )
      logEvent('bridge_event_attestation', {
        reason:
          'malformed_config' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    } catch (err) {
      logForDebugging(
        `[bridge:attestation] malformed-config report threw: ${errorMessage(err)}`,
        { level: 'error' },
      )
    }
  }
  return {
    enforce: true,
    acceptLevel: parsed.ok ? parsed.acceptLevel : 'VERIFIED',
    acceptStatuses: new Set(parsed.ok ? parsed.acceptStatuses : []),
  }
}

function parseEnforceConfigObject(
  e: unknown,
):
  | { ok: true; acceptLevel: string; acceptStatuses: string[] }
  | { ok: false; message: string } {
  if (typeof e !== 'object' || e === null) {
    return { ok: false, message: 'expected object' }
  }
  const row = e as { accept_level?: unknown; accept_statuses?: unknown }
  let acceptLevel = 'VERIFIED'
  if (row.accept_level !== undefined) {
    if (
      typeof row.accept_level !== 'string' ||
      !(ATTESTATION_MEETS_LEVEL_LADDER as readonly string[]).includes(
        row.accept_level,
      )
    ) {
      return { ok: false, message: 'accept_level' }
    }
    acceptLevel = row.accept_level
  }
  let acceptStatuses: string[] = []
  if (row.accept_statuses !== undefined) {
    if (!Array.isArray(row.accept_statuses)) {
      return { ok: false, message: 'accept_statuses' }
    }
    for (const status of row.accept_statuses) {
      if (
        typeof status !== 'string' ||
        !(ATTESTATION_ACCEPT_STATUSES as readonly string[]).includes(status)
      ) {
        return { ok: false, message: 'accept_statuses' }
      }
    }
    acceptStatuses = row.accept_statuses as string[]
  }
  return { ok: true, acceptLevel, acceptStatuses }
}

/**
 * leftover `Yle` @180890124
 * `if(!x("tengu_bridge_attestation_enforce",!1))return hzn;
 *  if(!x(f,!1)||!E().isPolicyEnforcedOrHintedByRefusedCache(u))return hzn;
 *  return t0o(x("tengu_bridge_attestation_enforce_config",{}))`
 * leftover `E()` CALL `isPolicyEnforcedOrHintedByRefusedCache(require_trusted_devices)`.
 */
export function readToolHostAttestationPolicy(
  seams?: ToolHostAttestationSeams,
): ToolHostAttestationPolicy {
  if (seams?.policy !== undefined) return seams.policy
  try {
    if (
      !getFeatureValue_CACHED_MAY_BE_STALE(
        TENGU_BRIDGE_ATTESTATION_ENFORCE,
        false,
      )
    ) {
      return DEFAULT_TOOL_HOST_ATTESTATION_POLICY
    }
    if (
      !getFeatureValue_CACHED_MAY_BE_STALE(
        TENGU_SESSIONS_ELEVATED_AUTH_ENFORCEMENT,
        false,
      ) ||
      !(
        seams?.isPolicyEnforcedOrHintedByRefusedCache?.() ??
        isPolicyEnforcedOrHintedByRefusedCache(REQUIRE_TRUSTED_DEVICES, seams)
      )
    ) {
      return DEFAULT_TOOL_HOST_ATTESTATION_POLICY
    }
    return parseBridgeAttestationEnforceConfig(
      getFeatureValue_CACHED_MAY_BE_STALE(
        TENGU_BRIDGE_ATTESTATION_ENFORCE_CONFIG,
        {},
      ),
    )
  } catch {
    return DEFAULT_TOOL_HOST_ATTESTATION_POLICY
  }
}

/**
 * leftover `aMr` @180883700 — leftover `s` always `{isCloudWorker:!1}`.
 */
export function assessToolHostAttestation(
  status: string,
  policy: ToolHostAttestationPolicy,
  opts?: { isCloudWorker?: boolean; vouchWithheld?: boolean },
): { status: string; meetsLevel: boolean; configException: boolean } {
  const isCloudWorker = opts?.isCloudWorker ?? false
  const vouchWithheld = opts?.vouchWithheld ?? false
  const remapped =
    !isCloudWorker &&
    (status === 'SERVER_AUTHORED' || status === 'SERVER_REPLAYED')
      ? 'UNSPECIFIED'
      : status
  const transitivelyMeets =
    !isCloudWorker &&
    remapped === 'TRANSITIVELY_VOUCHED' &&
    meetsAttestationLevel('VERIFIED_KEYLESS_DEVICE', policy.acceptLevel) &&
    !vouchWithheld
  return {
    status: remapped,
    meetsLevel:
      transitivelyMeets || meetsAttestationLevel(remapped, policy.acceptLevel),
    configException:
      policy.acceptStatuses.has(remapped) ||
      (remapped === 'TRANSITIVELY_VOUCHED' &&
        policy.acceptStatuses.has('UNSPECIFIED')),
  }
}

/**
 * leftover `s` @202143914
 * `function s(e){let o=Yle(),{status:r,meetsLevel:n,configException:i}=aMr(e,o,{isCloudWorker:!1});return{status:r,verdict:!o.enforce?"not_policed":n?"pass":i?"config_exception":"below_floor"}}`
 */
export function gradeToolHostAttestation(
  status: string,
  policy: ToolHostAttestationPolicy = DEFAULT_TOOL_HOST_ATTESTATION_POLICY,
  seams?: Pick<ToolHostAttestationSeams, 'meetsLevel' | 'configException'>,
): { status: string; verdict: ToolHostAttestationVerdict } {
  const assessed = assessToolHostAttestation(status, policy)
  const meets =
    seams?.meetsLevel?.(assessed.status, policy) ?? assessed.meetsLevel
  const configException =
    seams?.configException?.(assessed.status, policy) ??
    assessed.configException
  return {
    status: assessed.status,
    verdict: !policy.enforce
      ? 'not_policed'
      : meets
        ? 'pass'
        : configException
          ? 'config_exception'
          : 'below_floor',
  }
}

/**
 * leftover `TIe` @202144104
 * `function TIe(e){let o=jtr();return o==="off"?void 0:{mode:o,...s(uFe(e))}}`
 */
export function attestToolHostStatus(
  e: unknown,
  seams?: ToolHostAttestationSeams,
): ToolHostAttestation | undefined {
  const mode = (seams?.tulipMode ?? readToolHostTulipMode)()
  if (mode === 'off') return
  const status = (seams?.normalizeStatus ?? normalizeDeviceAttestationStatus)(e)
  const policy = seams?.policy ?? readToolHostAttestationPolicy(seams)
  return { mode, ...gradeToolHostAttestation(status, policy, seams) }
}

/**
 * leftover `RIe` @202144178
 * `function RIe(e){return e?.mode==="enforce"&&e.verdict==="below_floor"}`
 */
export function isToolHostAttestationHeldBack(
  e: ToolHostAttestation | undefined,
): boolean {
  return e?.mode === 'enforce' && e.verdict === 'below_floor'
}

/**
 * leftover `_o` @202276282 BODY.
 * Semantic export; NEVER `export function _o`.
 */
export function leftoverHookAttestationBag(
  e: unknown,
  seams?: ToolHostAttestationSeams,
): { attestation: ToolHostAttestation; heldBack: boolean } | undefined {
  const n = attestToolHostStatus(e, seams)
  if (n === undefined) return
  return { attestation: n, heldBack: isToolHostAttestationHeldBack(n) }
}

/**
 * leftover `$2e` @202144248
 * `function $2e(){let e=TIe("UNSPECIFIED");return{attestation:e,heldBack:RIe(e)}}`
 */
export function unspecifiedToolHostAttestationBag(
  seams?: ToolHostAttestationSeams,
): {
  attestation: ToolHostAttestation | undefined
  heldBack: boolean
} {
  const e = attestToolHostStatus('UNSPECIFIED', seams)
  return { attestation: e, heldBack: isToolHostAttestationHeldBack(e) }
}

/**
 * leftover `nVt` @202144326
 * `function nVt(e){try{e?.(lSt,Di["repository_trust.served_calls.unattested"])}catch(o){t(\`[remote-tools] the notice sink threw on ${lSt}: ${l(o)}\`,{level:"error"})}}`
 */
export function notifyServedCallsUnattested(
  sink?: (key: string, text: string) => void,
): void {
  try {
    sink?.(SERVED_CALLS_UNATTESTED_NOTICE_KEY, SERVED_CALLS_UNATTESTED_COPY)
  } catch (err) {
    logForDebugging(
      `[remote-tools] the notice sink threw on ${SERVED_CALLS_UNATTESTED_NOTICE_KEY}: ${errorMessage(err)}`,
      { level: 'error' },
    )
  }
}
