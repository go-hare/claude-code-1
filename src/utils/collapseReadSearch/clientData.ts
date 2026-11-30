import { logEvent } from '../../services/analytics/index.js'
import {
  getActiveSessionFromAls,
  getBootstrapSessionHost,
  HostSlot,
} from '../sessionHost.js'
import { DENSABLE_EHL_CATALOG } from '../model/densableEhlCatalog.219.js'

/**
 * densable D2 `Fr` — silent_turn_reminder / quizzical_shore default-on when
 * family has `opus_5_5_prompt_bundle`.
 */
const LEFTOVER_D2_FAMILY_DEFAULT_ON = new Set([
  'silent_turn_reminder',
  'quizzical_shore',
])

type LeftoverCatalogRow = {
  id: string
  capabilities: readonly string[]
  provider_ids: Readonly<Record<string, string | null | undefined>>
}

function leftoverCatalogCap(
  model: string,
  capability: string,
): true | undefined {
  const stripped = model
    .replace(/\[1m\]/gi, '')
    .trim()
    .toLowerCase()
  const models = DENSABLE_EHL_CATALOG.models as readonly LeftoverCatalogRow[]
  const entry = models.find(m => {
    if (m.id.toLowerCase() === stripped) return true
    return Object.values(m.provider_ids).some(
      pid => typeof pid === 'string' && pid.toLowerCase() === stripped,
    )
  })
  if (entry === undefined) return undefined
  return entry.capabilities.includes(capability) ? true : undefined
}

/**
 * densable `Be` analog — catalog id from exact id or provider id.
 */
export function leftoverBe(model: string): string {
  const stripped = model.replace(/\[1m\]/gi, '').trim()
  const lower = stripped.toLowerCase()
  const models = DENSABLE_EHL_CATALOG.models as readonly LeftoverCatalogRow[]
  for (const m of models) {
    if (m.id.toLowerCase() === lower) return m.id
    for (const pid of Object.values(m.provider_ids)) {
      if (typeof pid === 'string' && pid.toLowerCase() === lower) return m.id
    }
  }
  return stripped
}

/**
 * densable `Qrr` / `Sw` client_data.
 * Gold: ReadGate (`ne()`) → CacheKey → `le().clientDataCacheSlots[key]` →
 * windowSeed → `le().clientDataCache`, then clientDataOverride(data, model).
 */
type LeftoverQrrSlot = {
  data: Record<string, unknown> | null
  model?: string
  /** densable nWe — slot filled at this timestamp. */
  at?: number
  /** densable xE stale-match needle. */
  entrypoint?: string | null
  org?: string | null
}

type LeftoverQrrOverrideFn = (
  data: Record<string, unknown> | null,
  model?: string,
) => Record<string, unknown> | null

type LeftoverQrrStaleNeedle = {
  entrypoint: string | null
  model?: string
  org: string | null
}

/**
 * Boot-installed client-data defaults registered outside ALS (e.g. `init.ts:366`).
 * Fresh `CollapseD2HostState` instances inherit these defaults unless the host
 * sets an explicit per-host override (including an explicit `null` override).
 */
let defaultReadGate: (() => boolean) | null = null
let defaultStrictReadGate: (() => boolean) | null = null
let defaultOverride: LeftoverQrrOverrideFn | null = null
let defaultStaleMatchGetter: (() => LeftoverQrrStaleNeedle | null) | null = null

function isOutsideCollapseSessionAls(): boolean {
  try {
    return getActiveSessionFromAls() === undefined
  } catch {
    return true
  }
}

class CollapseD2HostState {
  leftoverD2ClientData: Record<string, unknown> | null = null
  leftoverD2ClientModel: string | undefined = undefined
  /** Isolation fallback when `le()` / config is unbound. Gold slots live on `le()`. */
  leftoverQrrSlotsIsolation: Record<string, LeftoverQrrSlot> | null = null
  leftoverQrrWindowSeed: {
    key: string
    data: Record<string, unknown>
  } | null = null
  leftoverQrrReadGate: (() => boolean) | null | undefined = undefined
  leftoverQrrStrictReadGate: (() => boolean) | null | undefined = undefined
  leftoverQrrCacheKey: ((model?: string) => string) | null = null
  leftoverQrrOverride: LeftoverQrrOverrideFn | null | undefined = undefined
  leftoverQrrStaleMatchGetter:
    | (() => LeftoverQrrStaleNeedle | null)
    | null
    | undefined = undefined
  leftoverD2Logged = new Set<string>()
  leftoverFetchesClientData = false
  leftoverClientDataFetches = new Map<string, Promise<unknown> | 'over'>()
  leftoverD2DiskHydrated = false
}

function getEffectiveQrrReadGate(
  hostState: CollapseD2HostState,
): (() => boolean) | null {
  return hostState.leftoverQrrReadGate !== undefined
    ? hostState.leftoverQrrReadGate
    : defaultReadGate
}

function getEffectiveQrrStrictReadGate(
  hostState: CollapseD2HostState,
): (() => boolean) | null {
  return hostState.leftoverQrrStrictReadGate !== undefined
    ? hostState.leftoverQrrStrictReadGate
    : defaultStrictReadGate
}

function getEffectiveQrrOverride(
  hostState: CollapseD2HostState,
): LeftoverQrrOverrideFn | null {
  return hostState.leftoverQrrOverride !== undefined
    ? hostState.leftoverQrrOverride
    : defaultOverride
}

function getEffectiveQrrStaleMatchGetter(
  hostState: CollapseD2HostState,
): (() => LeftoverQrrStaleNeedle | null) | null {
  return hostState.leftoverQrrStaleMatchGetter !== undefined
    ? hostState.leftoverQrrStaleMatchGetter
    : defaultStaleMatchGetter
}

const fallbackCollapseD2Host: object = {}
const collapseD2ByHost = new HostSlot<CollapseD2HostState>(
  () => new CollapseD2HostState(),
)

function getCollapseD2HostState(): CollapseD2HostState {
  try {
    const host = getBootstrapSessionHost()
    if (host) return collapseD2ByHost.of(host)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return collapseD2ByHost.of(fallbackCollapseD2Host)
}

/** densable xE window: 7d behind, 5min ahead. */
const LEFTOVER_QRR_STALE_PAST_MS = 604_800_000
const LEFTOVER_QRR_STALE_FUTURE_MS = 300_000

function leftoverQrrLeConfig(): {
  getGlobalConfig: () => {
    clientDataCache?: Record<string, unknown> | null
    clientDataCacheSlots?: Record<string, LeftoverQrrSlot> | null
  }
  saveGlobalConfig: (
    updater: <
      T extends {
        clientDataCache?: Record<string, unknown> | null
        clientDataCacheSlots?: Record<string, LeftoverQrrSlot> | null
      },
    >(
      current: T,
    ) => T,
  ) => void
} | null {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    return require('../config.js') as unknown as ReturnType<
      typeof leftoverQrrLeConfig
    >
    /* eslint-enable @typescript-eslint/no-require-imports */
  } catch {
    return null
  }
}

/** densable `le().clientDataCacheSlots`. Isolation only when `le()` is unbound. */
function leftoverQrrReadSlots(): Record<string, LeftoverQrrSlot> | null {
  const cfg = leftoverQrrLeConfig()
  if (cfg === null) return getCollapseD2HostState().leftoverQrrSlotsIsolation
  return cfg.getGlobalConfig().clientDataCacheSlots ?? null
}

/** densable persist `le().clientDataCacheSlots`. */
function leftoverQrrWriteSlots(
  slots: Record<string, LeftoverQrrSlot> | null,
): void {
  getCollapseD2HostState().leftoverQrrSlotsIsolation = slots
  const cfg = leftoverQrrLeConfig()
  if (cfg === null) return
  cfg.saveGlobalConfig(current => ({
    ...current,
    clientDataCacheSlots: slots ?? undefined,
  }))
}

/** densable `le().clientDataCache` fallback for `Sw`. */
function leftoverQrrReadLegacyCache(): Record<string, unknown> | null {
  const cfg = leftoverQrrLeConfig()
  if (cfg === null) return getCollapseD2HostState().leftoverD2ClientData
  const cache = cfg.getGlobalConfig().clientDataCache
  if (cache !== null && cache !== undefined && typeof cache === 'object') {
    return cache
  }
  return getCollapseD2HostState().leftoverD2ClientData
}

export function leftoverD2SetClientData(
  data: Record<string, unknown> | null,
  model?: string,
): void {
  const hostState = getCollapseD2HostState()
  hostState.leftoverD2DiskHydrated = true
  hostState.leftoverD2ClientData = data
  hostState.leftoverD2ClientModel = model
  leftoverQrrInstallCacheKey()
  leftoverQrrSeedWindow(data)
  const key = hostState.leftoverQrrCacheKey?.(model) ?? 'default'
  const at = Date.now()
  const identity = leftoverQrrIdentity()
  const slot: LeftoverQrrSlot = {
    data,
    model,
    at,
    entrypoint: identity.entrypoint,
    org: identity.org,
  }
  hostState.leftoverQrrSlotsIsolation = {
    default: slot,
    [key]: slot,
  }
  const cfg = leftoverQrrLeConfig()
  if (cfg !== null) {
    cfg.saveGlobalConfig(current => ({
      ...current,
      clientDataCache: data ?? undefined,
      clientDataCacheSlots: hostState.leftoverQrrSlotsIsolation ?? undefined,
    }))
  }
}

export function leftoverQrrSetSlots(
  slots: Record<string, LeftoverQrrSlot> | null,
): void {
  leftoverQrrWriteSlots(slots)
}

export function leftoverQrrSetWindowSeed(
  seed: { key: string; data: Record<string, unknown> } | null,
): void {
  getCollapseD2HostState().leftoverQrrWindowSeed = seed
}

export function leftoverQrrSetReadGate(gate: (() => boolean) | null): void {
  const hostState = getCollapseD2HostState()
  if (isOutsideCollapseSessionAls()) {
    defaultReadGate = gate
    hostState.leftoverQrrReadGate = undefined
    return
  }
  hostState.leftoverQrrReadGate = gate
}

export function leftoverQrrSetStrictReadGate(
  gate: (() => boolean) | null,
): void {
  const hostState = getCollapseD2HostState()
  if (isOutsideCollapseSessionAls()) {
    defaultStrictReadGate = gate
    hostState.leftoverQrrStrictReadGate = undefined
    return
  }
  hostState.leftoverQrrStrictReadGate = gate
}

export function leftoverQrrSetStaleMatchGetter(
  getter: (() => LeftoverQrrStaleNeedle | null) | null,
): void {
  const hostState = getCollapseD2HostState()
  if (isOutsideCollapseSessionAls()) {
    defaultStaleMatchGetter = getter
    hostState.leftoverQrrStaleMatchGetter = undefined
    return
  }
  hostState.leftoverQrrStaleMatchGetter = getter
}

/** densable Cu + le().oauthAccount — kYr/xE needle. */
function leftoverQrrIdentity(): LeftoverQrrStaleNeedle {
  const entry = process.env.CLAUDE_CODE_ENTRYPOINT
  const entrypoint = entry ? entry : null
  let org: string | null = null
  let model: string | undefined
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getGlobalConfig } =
      require('../config.js') as typeof import('../config.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    org = getGlobalConfig().oauthAccount?.organizationUuid ?? null
  } catch {
    // isolation — optional
  }
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getMainLoopModel } =
      require('../model/model.js') as typeof import('../model/model.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    model = getMainLoopModel()
  } catch {
    // isolation — optional
  }
  return { entrypoint, model, org }
}

export function leftoverQrrSetCacheKey(
  getter: ((model?: string) => string) | null,
): void {
  getCollapseD2HostState().leftoverQrrCacheKey = getter
}

const LEFTOVER_QRR_KEY_PREFIX = 'bi1-'
const LEFTOVER_QRR_KEY_UNAVAILABLE = `${LEFTOVER_QRR_KEY_PREFIX}key-unavailable`

/** densable `Grr` — sha256 slot key `bi1-` + 16 hex. */
export function leftoverGrr(input: {
  entrypoint?: string | null
  model?: string
  ccVersion?: string
  organizationUuid?: string | null
}): string {
  const n = JSON.stringify([
    input.entrypoint ?? null,
    input.model,
    input.ccVersion,
    input.organizationUuid,
  ])
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { createHash } = require('crypto') as typeof import('crypto')
  /* eslint-enable @typescript-eslint/no-require-imports */
  return (
    LEFTOVER_QRR_KEY_PREFIX +
    createHash('sha256').update(n).digest('hex').slice(0, 16)
  )
}

/** densable `et()` / `bYr(Grr)` — install cache key getter. */
export function leftoverQrrInstallCacheKey(): void {
  if (getCollapseD2HostState().leftoverQrrCacheKey !== null) return
  leftoverQrrSetCacheKey(model => {
    try {
      return leftoverGrr({
        model,
        ccVersion: MACRO.VERSION,
      })
    } catch {
      return LEFTOVER_QRR_KEY_UNAVAILABLE
    }
  })
}

/** densable `wYr` — seed window from current cache key. */
export function leftoverQrrSeedWindow(
  data: Record<string, unknown> | null,
): void {
  leftoverQrrInstallCacheKey()
  const key = getCollapseD2HostState().leftoverQrrCacheKey?.()
  leftoverQrrSetWindowSeed(
    key === undefined || data === null ? null : { key, data },
  )
}

/** densable `R()` — firstParty or unscoped anthropicAws. Throws if He() throws. */
function leftoverQrrProviderAllowsClientData(): boolean {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { getAPIProvider } =
    require('../model/providers.js') as typeof import('../model/providers.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const provider = getAPIProvider()
  if (provider === 'firstParty') return true
  if (
    provider === 'anthropicAws' &&
    process.env.ANTHROPIC_AWS_BASE_URL === undefined
  ) {
    return true
  }
  return false
}

/** densable `R()` wrapped for EYr — catch true. */
function leftoverQrrDefaultReadGate(): boolean {
  try {
    return leftoverQrrProviderAllowsClientData()
  } catch {
    return true
  }
}

/** densable `R()` wrapped for vYr — catch false. */
function leftoverQrrDefaultStrictReadGate(): boolean {
  try {
    return leftoverQrrProviderAllowsClientData()
  } catch {
    return false
  }
}

/** densable `et()` companion `EYr`. */
export function leftoverQrrInstallReadGate(): void {
  if (getEffectiveQrrReadGate(getCollapseD2HostState()) !== null) return
  leftoverQrrSetReadGate(() => leftoverQrrDefaultReadGate())
}

/**
 * densable `vYr` — same R() as EYr, catch returns false.
 * No-op if leftoverQrrStrictReadGate already set.
 */
export function leftoverQrrInstallStrictReadGate(): void {
  if (getEffectiveQrrStrictReadGate(getCollapseD2HostState()) !== null) return
  leftoverQrrSetStrictReadGate(() => leftoverQrrDefaultStrictReadGate())
}

/**
 * densable `CYr` — Iso `IAo` merge as leftoverQrr override.
 * No-op if leftoverQrrOverride already set.
 */
export function leftoverQrrInstallOverride(): void {
  if (getEffectiveQrrOverride(getCollapseD2HostState()) !== null) return
  leftoverQrrSetOverride((data, model) => {
    try {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const { mergeLoadedClientDataInto } =
        require('../../cli/clientDataUrl.js') as typeof import('../../cli/clientDataUrl.js')
      /* eslint-enable @typescript-eslint/no-require-imports */
      const merged = mergeLoadedClientDataInto(data, model)
      return merged === undefined ? data : merged
    } catch {
      return data
    }
  })
}

/**
 * densable `kYr` — stale-match needle from R() + v() identity.
 * No-op if leftoverQrrStaleMatchGetter already set.
 */
export function leftoverQrrInstallStaleMatch(): void {
  if (getEffectiveQrrStaleMatchGetter(getCollapseD2HostState()) !== null) return
  leftoverQrrSetStaleMatchGetter(() => {
    try {
      if (!leftoverQrrProviderAllowsClientData()) return null
      return leftoverQrrIdentity()
    } catch {
      return null
    }
  })
}

/**
 * densable `pUn` — install EYr + vYr + CYr + kYr. Called from bootstrap
 * (gold Wn) and client-data fetch (gold xos).
 */
export function leftoverQrrInstallClientData(): void {
  try {
    leftoverQrrInstallReadGate()
    leftoverQrrInstallStrictReadGate()
    leftoverQrrInstallOverride()
    leftoverQrrInstallStaleMatch()
  } catch {
    // isolation — gold c(e)
  }
}

export function leftoverQrrSetOverride(
  override: LeftoverQrrOverrideFn | null,
): void {
  const hostState = getCollapseD2HostState()
  if (isOutsideCollapseSessionAls()) {
    defaultOverride = override
    hostState.leftoverQrrOverride = undefined
    return
  }
  hostState.leftoverQrrOverride = override
}

function leftoverQrrSlotLooksValid(slot: LeftoverQrrSlot | undefined): boolean {
  return slot !== undefined && typeof slot === 'object'
}

/** densable `qbt` — object with data + numeric at. */
function leftoverQrrSlotHasTimedData(
  slot: LeftoverQrrSlot | undefined,
): slot is LeftoverQrrSlot & { at: number } {
  return (
    slot !== undefined &&
    typeof slot === 'object' &&
    'data' in slot &&
    'at' in slot &&
    typeof slot.at === 'number'
  )
}

/** densable `xE` — newest timed slot matching entrypoint/model/org in window. */
function leftoverQrrPickStaleSlot(
  slots: Record<string, LeftoverQrrSlot>,
  needle: LeftoverQrrStaleNeedle,
): LeftoverQrrSlot | null {
  const now = Date.now()
  const from = now - LEFTOVER_QRR_STALE_PAST_MS
  const to = now + LEFTOVER_QRR_STALE_FUTURE_MS
  let best: LeftoverQrrSlot | null = null
  for (const slot of Object.values(slots)) {
    if (!leftoverQrrSlotHasTimedData(slot)) continue
    if ((slot.entrypoint ?? null) !== needle.entrypoint) continue
    if (slot.model !== needle.model) continue
    if (slot.org !== needle.org) continue
    if (!(slot.at >= from && slot.at <= to)) continue
    if (best === null || slot.at > (best.at ?? 0)) best = slot
  }
  return best
}

/** densable `Sw` then optional override. */
export function leftoverQrr(model?: string): LeftoverQrrSlot | null {
  leftoverD2HydrateFromDiskOnce()
  const hostState = getCollapseD2HostState()
  const readGate = getEffectiveQrrReadGate(hostState)
  if (readGate && !readGate()) return null
  const key = hostState.leftoverQrrCacheKey?.(model) ?? 'default'
  const slots = leftoverQrrReadSlots()
  let resolved: LeftoverQrrSlot | null = null
  if (slots != null && Object.hasOwn(slots, key)) {
    const slot = slots[key]
    resolved = leftoverQrrSlotLooksValid(slot)
      ? { data: slot.data ?? null, model: slot.model }
      : null
  } else {
    const needle = getEffectiveQrrStaleMatchGetter(hostState)?.()
    if (needle && slots != null) {
      const stale = leftoverQrrPickStaleSlot(slots, needle)
      if (stale) resolved = { data: stale.data ?? null }
    }
    if (
      resolved === null &&
      hostState.leftoverQrrWindowSeed !== null &&
      hostState.leftoverQrrWindowSeed.key === key
    ) {
      resolved = { data: hostState.leftoverQrrWindowSeed.data }
    } else if (resolved === null) {
      const legacy = leftoverQrrReadLegacyCache()
      if (legacy !== null && typeof legacy === 'object') {
        resolved = { data: legacy, model: hostState.leftoverD2ClientModel }
      }
    }
  }
  const override = getEffectiveQrrOverride(hostState)
  if (!override) return resolved
  const data = resolved?.data ?? null
  const next = override(data, model)
  if (next === data) return resolved
  return { data: next, model: resolved?.model ?? model }
}

/**
 * densable `AYr` / `Lls` — slots[key] under strict read gate. No windowSeed,
 * no disk fallback, no CYr override. Gold Qbn meadow_lantern reads this.
 */
export function leftoverQrrStrict(): Record<string, unknown> | null {
  leftoverD2HydrateFromDiskOnce()
  const hostState = getCollapseD2HostState()
  const strictReadGate = getEffectiveQrrStrictReadGate(hostState)
  if (!strictReadGate || !strictReadGate()) return null
  if (!hostState.leftoverQrrCacheKey) return null
  const key = hostState.leftoverQrrCacheKey()
  const slots = leftoverQrrReadSlots()
  if (slots == null || !Object.hasOwn(slots, key)) {
    return null
  }
  const slot = slots[key]
  if (!leftoverQrrSlotHasTimedData(slot)) return null
  return slot.data ?? null
}

// densable `yyo` / `Ost` / `eor` / `nWe` — inflight client-data fetch map.
// Not a second client_data store; leftoverQrr remains the payload cache.

/** densable `yyo`. */
export function setFetchesClientData(on: boolean): void {
  getCollapseD2HostState().leftoverFetchesClientData = on
}

export function fetchesClientDataEnabled(): boolean {
  return getCollapseD2HostState().leftoverFetchesClientData
}

/** densable logout `clientDataFetches.clear()`. */
export function clearClientDataFetches(): void {
  getCollapseD2HostState().leftoverClientDataFetches.clear()
}

/** densable `eor`. Does not install the getter. */
export function leftoverQrrCacheKeyNow(model?: string): string | undefined {
  return getCollapseD2HostState().leftoverQrrCacheKey?.(model)
}

/** densable `nWe` — getter exists and the slot has `data` + numeric `at`. */
export function leftoverQrrHasTimedSlot(model?: string): boolean {
  const hostState = getCollapseD2HostState()
  if (hostState.leftoverQrrCacheKey === null) return false
  const key = hostState.leftoverQrrCacheKey(model)
  const slot = leftoverQrrReadSlots()?.[key]
  return leftoverQrrSlotLooksValid(slot) && typeof slot?.at === 'number'
}

/** densable `Ost`. */
export function trackClientDataFetch(promise: Promise<unknown>): void {
  const hostState = getCollapseD2HostState()
  leftoverQrrInstallCacheKey()
  const key = hostState.leftoverQrrCacheKey?.()
  if (key === undefined) return
  const existing = hostState.leftoverClientDataFetches.get(key)
  if (existing instanceof Promise) return
  const getter = hostState.leftoverQrrCacheKey
  hostState.leftoverClientDataFetches.set(key, promise)
  void promise.finally(() => {
    if (hostState.leftoverClientDataFetches.get(key) !== promise) return
    if (hostState.leftoverQrrCacheKey === getter)
      hostState.leftoverClientDataFetches.set(key, 'over')
    else hostState.leftoverClientDataFetches.delete(key)
  })
}

export function peekClientDataFetch(
  key: string,
): Promise<unknown> | 'over' | undefined {
  return getCollapseD2HostState().leftoverClientDataFetches.get(key)
}

function leftoverD2HydrateFromDiskOnce(): void {
  const hostState = getCollapseD2HostState()
  if (hostState.leftoverQrrCacheKey === null) leftoverQrrInstallCacheKey()
  if (hostState.leftoverD2DiskHydrated) return
  hostState.leftoverD2DiskHydrated = true
  const cfg = leftoverQrrLeConfig()
  if (cfg === null) return
  const g = cfg.getGlobalConfig()
  hostState.leftoverQrrSlotsIsolation =
    g.clientDataCacheSlots ?? hostState.leftoverQrrSlotsIsolation
  const cache = g.clientDataCache
  if (cache !== null && cache !== undefined && typeof cache === 'object') {
    hostState.leftoverD2ClientData = cache
  }
}

/**
 * densable disk `clientDataCache` cold start — fills `le().clientDataCache`
 * fallback only. Does not mint slots (`Sw` reads slots first).
 */
export function leftoverD2HydrateFromDisk(
  cache: unknown,
  model?: string,
): void {
  const hostState = getCollapseD2HostState()
  hostState.leftoverD2DiskHydrated = true
  if (cache !== null && typeof cache === 'object' && !Array.isArray(cache)) {
    hostState.leftoverD2ClientData = cache as Record<string, unknown>
    hostState.leftoverD2ClientModel = model
  }
}

/**
 * densable `cQr` — `CLAUDE_CODE_MODEL_CAPABILITIES` `family=cap,-cap;...`
 */
function leftoverCqr(family: string): Map<string, boolean> {
  const map = new Map<string, boolean>()
  const raw = process.env.CLAUDE_CODE_MODEL_CAPABILITIES
  if (raw === undefined) return map
  const r = family.replace(/\[1m\]/gi, '')
  for (const s of raw.split(';')) {
    const eq = s.indexOf('=')
    let list = s
    if (eq !== -1) {
      const l = s.slice(0, eq).trim()
      if (l === '') continue
      const match = l.endsWith('*') ? r.startsWith(l.slice(0, -1)) : r === l
      if (!match) continue
      list = s.slice(eq + 1)
    }
    for (const token of list.split(',')) {
      const c = token.trim()
      if (!c) continue
      const on = !c.startsWith('-')
      map.set(on ? c : c.slice(1), on)
    }
  }
  return map
}

/** densable `go` — one-shot tengu_model_capability(_off)_from_client_data. */
function leftoverGo(off: boolean, capability: string, model: string): void {
  const leftoverD2Logged = getCollapseD2HostState().leftoverD2Logged
  const key = `${off ? '-' : ''}${capability}:${model}`
  if (leftoverD2Logged.has(key)) return
  leftoverD2Logged.add(key)
  if (leftoverD2Logged.size > 64) {
    const first = leftoverD2Logged.values().next().value
    if (first !== undefined) leftoverD2Logged.delete(first)
  }
  logEvent(
    off
      ? 'tengu_model_capability_off_from_client_data'
      : 'tengu_model_capability_from_client_data',
    { capability, model },
  )
}

/**
 * densable `D2(e,n,s,r)` — override, env fy, catalog, then Fr/Qrr client_data.
 */
export function leftoverD2(
  capability: string,
  family: string,
  model: string,
  override?: boolean,
): boolean {
  if (override !== undefined) return override
  const env = leftoverCqr(family).get(capability)
  if (env !== undefined) return env
  const fromFamily = leftoverCatalogCap(family, capability)
  if (fromFamily !== undefined) return fromFamily
  const fromModel = leftoverCatalogCap(model, capability)
  if (fromModel !== undefined) return fromModel
  const defaultOn =
    LEFTOVER_D2_FAMILY_DEFAULT_ON.has(capability) &&
    leftoverCatalogCap(family, 'opus_5_5_prompt_bundle') === true
  const qrr = leftoverQrr(model)
  const slot = qrr?.data
  const loggedModel =
    qrr?.model ?? getCollapseD2HostState().leftoverD2ClientModel ?? model
  if (defaultOn) {
    if (slot?.[capability] !== false) return true
    leftoverGo(true, capability, loggedModel)
    return false
  }
  if (slot?.[capability] !== true) return false
  leftoverGo(false, capability, loggedModel)
  return true
}

/**
 * densable Za `L$n(p)` — `typeof e==="string"&&D2("quizzical_shore",Be(e),e)`.
 * True hides Markdown hint `"summary"`.
 */
export function leftoverQuizzicalShore(model?: string): boolean {
  if (typeof model !== 'string') return false
  return leftoverD2('quizzical_shore', leftoverBe(model), model)
}
