import { hostname } from 'os'
import { isDeepStrictEqual } from 'util'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { isEssentialTrafficOnly } from 'src/utils/privacyLevel.js'
import { isAbortError, errorMessage } from 'src/utils/errors.js'
import { getMcpPrefix } from 'src/services/mcp/mcpStringUtils.js'
import {
  isMcpServerDisabled,
  getClaudeCodeMcpConfigs,
} from 'src/services/mcp/config.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import {
  type HeadlessCloudDialogs,
  hostedServeDialogsGateOn,
} from './consentAndDialogs.js'

/** densable `Bt` @202330960 / `Cgt.servers.max` */
const DEVICE_MCP_MAX_SERVERS = 64

/** densable `Ge` @202330968 / `Cgt` name max */
const DEVICE_MCP_NAME_CAP = 128

/** densable `Ss` @202330976 / `Cgt.machine_name.max` */
const DEVICE_MCP_MACHINE_CAP = 256

/** densable `Ve` @202330954 / `Cgt.tool_names.max` */
const DEVICE_MCP_TOOL_NAMES_CAP = 20

/** densable `BXn` @200427230 — withheld-diff name cap for `ws` / `Mqr.diffNamesCap` */
const DEVICE_MCP_DIFF_NAMES_CAP = 8

/** densable `vH` @179060173 — `Ate` input cap */
const DEVICE_MCP_ATE_INPUT_CAP = 256

export type DeviceMcpConsentServer = {
  name: string
  scope: 'user' | 'local' | 'plugin'
  transport: 'stdio' | 'http' | 'sse' | 'ws'
  tool_count: number
  tool_names: string[]
  tool_names_truncated: boolean
}

export type DeviceMcpConsentPayload = {
  v: 1
  machine_name: string
  reconsent: boolean
  changed_servers?: string[]
  servers: DeviceMcpConsentServer[]
}

export type DeviceMcpOfferedConfig = {
  scope?: string
  type?: string
  pluginSource?: string
}

export type DeviceMcpToolSnapshot =
  | 'unreadable'
  | {
      servers: Record<string, 'declined' | Record<string, unknown>>
      withheld?: Record<string, { added: string[]; changed: string[] }>
    }

export type DeviceMcpWithheldDiff = { added: string[]; changed: string[] }

/**
 * densable `I` @179058669 — presentable after stripping VS16 / Mongolian / braille blank.
 */
function isPresentableDeviceMcpText(e: string): boolean {
  return e.replace(/[\uFE0E\uFE0F\u180B-\u180F\u2800]/gu, '').trim().length > 0
}

/**
 * densable `YW` @179059615 — presentable after dropping replacement-char pairs.
 */
function isPresentableDeviceMcpName(e: string): boolean {
  const n: string[] = []
  let i = false
  for (const r of Array.from(e)) {
    if (r !== '\n' && !isPresentableDeviceMcpText(r)) {
      i = true
      continue
    }
    if (r === '\uFFFD' && i) {
      i = false
      continue
    }
    i = false
    n.push(r)
  }
  return isPresentableDeviceMcpText(n.join(''))
}

/** densable `Ate` @179060185 — collapse whitespace, cap, presentable. */
function presentableDeviceMcpName(e: string): string {
  const n = e.slice(0, DEVICE_MCP_ATE_INPUT_CAP)
  return n.replace(/\s+/g, ' ').trim()
}

/**
 * densable `Hke` @179060519 — NFC-unique names stay as `Ate`; collisions escape.
 */
function uniquePresentableDeviceMcpNames(
  e: string[],
  n: (d: string) => string,
): string[] {
  const i = new Map<string, Set<string>>()
  const r = (d: string) => n(d).normalize('NFC')
  for (const d of e) {
    const p = r(d)
    const m = i.get(p) ?? new Set<string>()
    m.add(d)
    i.set(p, m)
  }
  const c = new Map<string, Map<string, number>>()
  return e.map(d => {
    const p = r(d)
    if ((i.get(p)?.size ?? 0) <= 1) return n(d)
    const m = n(d)
    const g = c.get(m) ?? new Map<string, number>()
    c.set(m, g)
    const y = g.get(d) ?? g.size + 1
    g.set(d, y)
    return y > 1 ? `${m} (#${y})` : m
  })
}

/** densable `vs` @202332221 — user/local, or plugin via `b5` @176054301. */
function deviceMcpConsentScope(
  e: DeviceMcpOfferedConfig,
): 'user' | 'local' | 'plugin' | undefined {
  switch (e.scope) {
    case 'user':
    case 'local':
      return e.scope
    case 'dynamic':
      return e.pluginSource !== undefined ? 'plugin' : undefined
    default:
      return
  }
}

/** densable `Cs` @202332421 — serve transports only. */
function deviceMcpConsentTransport(
  e: DeviceMcpOfferedConfig,
): 'stdio' | 'http' | 'sse' | 'ws' | undefined {
  switch (e.type) {
    case undefined:
    case 'stdio':
      return 'stdio'
    case 'http':
    case 'sse':
    case 'ws':
      return e.type
    default:
      return
  }
}

/** densable `UXn` @200425541 */
function isDeviceMcpServeTransport(e: DeviceMcpOfferedConfig): boolean {
  return deviceMcpConsentTransport(e) !== undefined
}

/**
 * densable `m4r` @200422647 / `$Xn` @200425327 — not enterprise/managed,
 * project excluded (`Q=!1`).
 */
function isDeviceMcpOfferableScope(scope: string | undefined): boolean {
  if (scope === 'enterprise' || scope === 'managed') return false
  return scope !== 'project'
}

/**
 * densable `rPe` @200425373 — `$Xn && !o`. No first-party design host here.
 */
function isDeviceMcpOfferable(
  name: string,
  config: DeviceMcpOfferedConfig,
): boolean {
  return (
    isDeviceMcpOfferableScope(config.scope) &&
    !isMcpServerDisabled(name) &&
    isDeviceMcpServeTransport(config)
  )
}

/** densable `jXn` @200427242 */
function isDeviceMcpWithheldDiff(e: DeviceMcpWithheldDiff): boolean {
  return e.added.length > 0 || e.changed.length > 0
}

/** densable `Qr(withheld, jXn)` pickBy. */
function pickDeviceMcpWithheldDiffs(
  withheld: Record<string, DeviceMcpWithheldDiff> | undefined,
): Record<string, DeviceMcpWithheldDiff> {
  const out: Record<string, DeviceMcpWithheldDiff> = {}
  for (const [name, diff] of Object.entries(withheld ?? {})) {
    if (isDeviceMcpWithheldDiff(diff)) out[name] = diff
  }
  return out
}

/**
 * densable `ws` @202332555 — tool names from snapshot + withheld.added.
 */
function deviceMcpConsentTools(
  e: string,
  n: DeviceMcpToolSnapshot,
  s: DeviceMcpWithheldDiff | undefined,
  r: number,
): Pick<
  DeviceMcpConsentServer,
  'tool_count' | 'tool_names' | 'tool_names_truncated'
> {
  if (n === 'unreadable') {
    return { tool_count: 0, tool_names: [], tool_names_truncated: true }
  }
  const h = Object.hasOwn(n.servers, e) ? n.servers[e] : undefined
  const g = getMcpPrefix(e).slice(5)
  const v = [
    ...new Set(
      [
        ...(s?.added ?? []),
        ...(h === undefined || h === 'declined' ? [] : Object.keys(h)),
      ].map(E => (E.startsWith(g) ? E.slice(g.length) : E)),
    ),
  ]
  const w = v.filter(E =>
    isPresentableDeviceMcpName(presentableDeviceMcpName(E)),
  )
  const b = uniquePresentableDeviceMcpNames(w, presentableDeviceMcpName)
  return {
    tool_count: v.length,
    tool_names: b.slice(0, DEVICE_MCP_TOOL_NAMES_CAP),
    tool_names_truncated:
      b.length > DEVICE_MCP_TOOL_NAMES_CAP ||
      w.length < v.length ||
      (s !== undefined && Math.max(s.added.length, s.changed.length) >= r),
  }
}

/** densable `Cgt.payload().safeParse` @202330984 */
function isDeviceMcpConsentPayload(w: DeviceMcpConsentPayload): boolean {
  if (w.v !== 1) return false
  if (
    w.machine_name.length < 1 ||
    w.machine_name.length > DEVICE_MCP_MACHINE_CAP
  ) {
    return false
  }
  if (w.servers.length < 1 || w.servers.length > DEVICE_MCP_MAX_SERVERS) {
    return false
  }
  if (w.reconsent) {
    if (
      w.changed_servers === undefined ||
      w.changed_servers.length !== w.servers.length
    ) {
      return false
    }
  } else if (w.changed_servers !== undefined) {
    return false
  }
  return w.servers.every(b => {
    if (b.name.length < 1 || b.name.length > DEVICE_MCP_NAME_CAP) return false
    if (b.scope !== 'user' && b.scope !== 'local' && b.scope !== 'plugin') {
      return false
    }
    if (
      b.transport !== 'stdio' &&
      b.transport !== 'http' &&
      b.transport !== 'sse' &&
      b.transport !== 'ws'
    ) {
      return false
    }
    if (!Number.isInteger(b.tool_count) || b.tool_count < 0) return false
    if (b.tool_names.length > DEVICE_MCP_TOOL_NAMES_CAP) return false
    return b.tool_names.every(
      name => name.length >= 1 && name.length <= DEVICE_MCP_NAME_CAP,
    )
  })
}

/**
 * densable `Mqr` @202331650 — device MCP consent snapshot. Empty/over-cap → null.
 * Gold fields: v, machine_name, reconsent, changed_servers?, servers[].{name,scope,transport,tool_count,tool_names,tool_names_truncated}
 */
export function deviceMcpConsentSnapshot(opts: {
  machineName: string
  offered: Array<[string, DeviceMcpOfferedConfig]>
  snapshot?: DeviceMcpToolSnapshot
  withheld?: Record<string, DeviceMcpWithheldDiff>
  diffNamesCap?: number
}): DeviceMcpConsentPayload | null {
  const n = opts.offered
  const s = opts.snapshot ?? { servers: {} }
  const r = opts.withheld
  const h = opts.diffNamesCap ?? DEVICE_MCP_DIFF_NAMES_CAP
  const g = r === undefined ? n : n.filter(([b]) => Object.hasOwn(r, b))
  if (g.length === 0 || g.length > DEVICE_MCP_MAX_SERVERS) return null
  const v = g.flatMap(([b, E]) => {
    const D = deviceMcpConsentScope(E)
    const A = deviceMcpConsentTransport(E)
    if (D === undefined || A === undefined) return []
    return [
      {
        name: presentableDeviceMcpName(b),
        scope: D,
        transport: A,
        ...deviceMcpConsentTools(
          b,
          s,
          r !== undefined && Object.hasOwn(r, b) ? r[b] : undefined,
          h,
        ),
      },
    ]
  })
  const w: DeviceMcpConsentPayload = {
    v: 1,
    machine_name: opts.machineName,
    reconsent: r !== undefined,
    ...(r !== undefined && { changed_servers: v.map(b => b.name) }),
    servers: v,
  }
  const uniqueOffered =
    new Set(n.map(([b]) => presentableDeviceMcpName(b).normalize('NFC')))
      .size === n.length
  return v.length === g.length &&
    v.every(b => isPresentableDeviceMcpName(b.name)) &&
    uniqueOffered &&
    isDeviceMcpConsentPayload(w)
    ? w
    : null
}

export const DEVICE_MCP_CONSENT_KIND = 'device_mcp_consent'

/** densable `Cgt.result` @202331200 — HeadlessCloudDialogs wrap. */
export const DEVICE_MCP_CONSENT_RESULTS = ['allow', 'deny', 'not_now'] as const

/** densable `Cgt.default` @202331200 */
export const DEVICE_MCP_CONSENT_DEFAULT = 'not_now' as const

/** densable `Cgt.hideWhile` @202331193 */
export const DEVICE_MCP_CONSENT_HIDE_WHILE: readonly never[] = []

const DEVICE_MCP_NOT_ASKED = { kind: 'not_asked' as const }

/**
 * densable `_g` wrap: `settings.read` only. No `settings.set`.
 */
function readDeviceMcpSettings(): Record<string, unknown> {
  return getSettings_DEPRECATED() as Record<string, unknown>
}

/** densable `eBe` @200425760 — MCP list for device-bridge purpose. */
async function resolveDeviceMcpOffered(
  storageV5?: unknown,
): Promise<Array<[string, DeviceMcpOfferedConfig]>> {
  void storageV5
  void readDeviceMcpSettings()
  const { servers } = await getClaudeCodeMcpConfigs()
  return Object.entries(servers).filter(([name, config]) =>
    isDeviceMcpOfferable(name, config),
  )
}

/**
 * densable `Y` / `askHostDeviceMcpConsent` @211896000 export / Yo @202435689.
 * No dialogs / gate off → not asked → Yo maps to `'settled'`.
 * deny+write fail → `refusal_unsaved`. Writes only via seams (no settings.set).
 */
export async function askHostDeviceMcpConsent(opts: {
  dialogs?: HeadlessCloudDialogs
  storageV5?: unknown
  signal?: AbortSignal
  snapshot?: ReturnType<typeof deviceMcpConsentSnapshot>
  seams?: {
    gateOn?: () => Promise<boolean>
    servingOn?: () => boolean
    egressDenied?: () => boolean
    readSnapshot?: () => Promise<DeviceMcpToolSnapshot>
    readConsent?: () => Promise<
      'unset' | 'accepted' | 'declined' | 'unreadable'
    >
    resolveConfigs?: () => Promise<Record<string, DeviceMcpOfferedConfig>>
    machineName?: () => string
    writeSnapshot?: (next: {
      servers: Record<string, 'declined' | Record<string, unknown>>
      withheld: Record<string, DeviceMcpWithheldDiff>
    }) => Promise<boolean>
    writeConsent?: (choice: 'accepted' | 'declined') => Promise<boolean>
  }
}): Promise<'settled' | 'refusal_unsaved'> {
  let e: { kind: 'not_asked' } | { kind: 'asked'; refusalUnsaved: boolean } =
    DEVICE_MCP_NOT_ASKED
  const mapOutcome = () =>
    e.kind === 'asked' && e.refusalUnsaved ? 'refusal_unsaved' : 'settled'
  try {
    const g = opts.dialogs
    if (
      g === undefined ||
      !(await (opts.seams?.gateOn ?? hostedServeDialogsGateOn)().catch(
        () => false,
      )) ||
      !(opts.seams?.servingOn ?? (() => true))() ||
      (
        opts.seams?.egressDenied ??
        (() => isEssentialTrafficOnly() || getAPIProvider() !== 'firstParty')
      )()
    ) {
      return mapOutcome()
    }
    const u =
      opts.seams?.readSnapshot ??
      (async () => {
        void readDeviceMcpSettings()
        return { servers: {}, withheld: {} } as DeviceMcpToolSnapshot
      })
    const b =
      opts.seams?.readConsent ??
      (async () => {
        void readDeviceMcpSettings()
        return 'unset' as const
      })
    const C = await b()
    if (C === 'declined' || C === 'unreadable') return mapOutcome()
    const w = await u()
    const s =
      C === 'unset'
        ? undefined
        : w === 'unreadable'
          ? {}
          : pickDeviceMcpWithheldDiffs(w.withheld)
    if (s !== undefined && Object.keys(s).length === 0) return mapOutcome()
    const A =
      opts.seams?.resolveConfigs !== undefined
        ? await opts.seams.resolveConfigs()
        : Object.fromEntries(await resolveDeviceMcpOffered(opts.storageV5))
    const M = Object.entries(A).filter(([n, O]) => isDeviceMcpOfferable(n, O))
    const v = M.map(([n]) => n).filter(
      n => s === undefined || Object.hasOwn(s, n),
    )
    if (v.length === 0) return mapOutcome()
    const H = s === undefined ? 'first' : 'reconsent'
    const a = (n: string) => {
      logEvent('tengu_device_mcp_host_consent', {
        action: n as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        mode: H as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        server_count: v.length,
      })
    }
    if (!g.kinds.has(DEVICE_MCP_CONSENT_KIND)) {
      a('unsupported_surface')
      return mapOutcome()
    }
    const k =
      opts.snapshot !== undefined
        ? opts.snapshot
        : deviceMcpConsentSnapshot({
            machineName: (
              opts.seams?.machineName ??
              (() => presentableDeviceMcpName(hostname()))
            )(),
            offered: M,
            snapshot: w,
            ...(s !== undefined && { withheld: s }),
            diffNamesCap: DEVICE_MCP_DIFF_NAMES_CAP,
          })
    if (k === null) {
      a('not_presentable')
      logEvent('tengu_feature_bad', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'not_presentable' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return mapOutcome()
    }
    a('shown')
    e = { kind: 'asked', refusalUnsaved: false }
    const { answer: S, answered: j } = await g.request(
      {
        kind: DEVICE_MCP_CONSENT_KIND,
        result: DEVICE_MCP_CONSENT_RESULTS,
        default: DEVICE_MCP_CONSENT_DEFAULT,
      },
      k,
      { signal: opts.signal },
    )
    if (!j) {
      a('unanswered')
      logEvent('tengu_feature_bad', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'unanswered' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return mapOutcome()
    }
    if (S === 'not_now') {
      a('not_now')
      logEvent('tengu_feature_ok', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return mapOutcome()
    }
    const f = S === 'allow' ? 'accepted' : 'declined'
    e = { kind: 'asked', refusalUnsaved: f === 'declined' }
    const o = await (s === undefined ? b() : u())
    if (o === 'unreadable' || (f === 'accepted' && o === 'declined')) {
      a(o === 'unreadable' ? 'not_saved' : 'superseded')
      logEvent('tengu_feature_bad', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code: (o === 'unreadable'
          ? 'not_saved'
          : 'superseded') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return mapOutcome()
    }
    const D =
      f === 'declined' || typeof o !== 'object'
        ? v
        : v.filter(
            n =>
              s !== undefined &&
              Object.hasOwn(o.withheld ?? {}, n) &&
              isDeepStrictEqual(o.withheld?.[n], s[n]) &&
              o.servers[n] !== 'declined',
          )
    if (o === f || D.length === 0) {
      e = { kind: 'asked', refusalUnsaved: false }
      a('superseded')
      logEvent('tengu_feature_ok', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return mapOutcome()
    }
    const y = () => {
      if (typeof o === 'object') {
        const n: Record<string, 'declined' | Record<string, unknown>> = {
          ...o.servers,
        }
        for (const name of D) {
          if (f === 'accepted') delete n[name]
          else n[name] = 'declined'
        }
        return (opts.seams?.writeSnapshot ?? (async () => false))({
          servers: n,
          withheld: {},
        })
      }
      return (opts.seams?.writeConsent ?? (async () => false))(f)
    }
    if (!((await y()) || (f === 'declined' && (await y())))) {
      a('not_saved')
      logEvent('tengu_feature_bad', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'not_saved' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logForDebugging(
        f === 'declined'
          ? '[headlessCloud] device-MCP refusal not saved; this computer offers none of its MCP servers for this attach'
          : '[headlessCloud] device-MCP answer not saved; asked again at the next attach',
        { level: 'warn' },
      )
      return mapOutcome()
    }
    e = { kind: 'asked', refusalUnsaved: false }
    a(S === 'allow' ? 'allowed' : 'denied')
    logEvent('tengu_feature_ok', {
      feature_name:
        'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return mapOutcome()
  } catch (u) {
    if (isAbortError(u)) {
      logForDebugging(
        `[headlessCloud] device-MCP question abandoned: ${errorMessage(u)}`,
      )
    } else {
      logEvent('tengu_feature_bad', {
        feature_name:
          'device_mcp_host_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logForDebugging(
        `[headlessCloud] device-MCP question failed: ${errorMessage(u)}`,
      )
    }
    return mapOutcome()
  }
}
