// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { APIError } from '@anthropic-ai/sdk'
import chalk from 'chalk'
import { getEnabledSettingSources } from './settings/constants.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from './settings/settings.js'
import type { SettingsJson } from './settings/types.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { getAPIProvider } from './model/providers.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  RootSessionSlot,
} from './sessionHost.js'
import { get3PModelCapabilityOverride } from './model/modelSupportOverrides.js'
import {
  isAlwaysEnableEffortEnvEnabled,
  resolveEffortLevelOverride,
} from './residualFinalEnvGates.js'
import type { EffortLevel } from 'src/entrypoints/sdk/runtimeTypes.js'
import { resolveAntModel } from './model/antModels.js'
import { getAntModelOverrideConfig } from './model/antModels.js'
import {
  isChatGPTAuthMode,
  isChatGPTCodexReasoningModel,
} from './model/chatgptModels.js'
import {
  areAllEffortLaunchPinsUnpinned,
  catalogHasEffort,
  catalogHasMaxEffort,
  catalogHasXhighEffort,
  catalogSupportedLevels,
  clampEffortToOrgLimit,
  filterEffortLevelsByOrgLimit,
  getCatalogDefaultEffort,
  getCombinedMaxEffortLevel,
  getLockedEffortLevel,
  getOrgMaxEffortLevel,
  getSettingsMaxEffortLevel,
  isEffortDenyListed,
  isEffortLaunchPinned,
  isMaxEffortDenyListed,
  isXhighEffortDenyListed,
  launchPinModels,
  providerDefaultsEffortSupport,
  unpinAllEffortLaunchPins,
} from './model/effortCatalog.js'

import {
  getOrgDefaultEffort,
  getOrgModelDefaultCache,
  shouldOrgDefaultOverrideUserEffort,
} from './model/orgDefaultModel.js'

export type { EffortLevel }
export {
  areAllEffortLaunchPinsUnpinned,
  getLockedEffortLevel,
  getOrgDefaultEffort,
  isEffortLaunchPinned,
  unpinAllEffortLaunchPins,
}

// NOTE: 'ultracode' is NOT an effort level. It is a session-scoped multi-agent
// orchestration opt-in injected by the harness (claude.ai/client) as a
// system-reminder, orthogonal to the effort parameter. EffortLevel / EffortValue
// must never include 'ultracode'; /effort only accepts the levels below.
export const EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[]

export type EffortValue = EffortLevel | number

/** densable sessionEffort tagged union (`ee` inherit / `ye` default / `O8` level). */
export type SessionEffortTag =
  | { kind: 'inherit' }
  | { kind: 'default' }
  | { kind: 'level'; value: EffortValue }

export type SettingsEffortTable = {
  default?: EffortValue
  byModel?: Record<string, EffortValue | undefined>
  legacyUserEffort?: unknown
  /** Official 2.1.332 (#118) `Wvo`: model keys whose effort was carried across remote model switches. */
  keptKeys?: string[]
}

export const INHERIT_SESSION_EFFORT: SessionEffortTag = Object.freeze({
  kind: 'inherit',
})
export const DEFAULT_SESSION_EFFORT: SessionEffortTag = Object.freeze({
  kind: 'default',
})

/** densable O8 */
export function levelSessionEffort(value: EffortValue): SessionEffortTag {
  return { kind: 'level', value }
}

/** densable RJe — undefined → default, else level. */
export function explicitSessionEffort(
  value: EffortValue | undefined,
): SessionEffortTag {
  return value === undefined
    ? DEFAULT_SESSION_EFFORT
    : levelSessionEffort(value)
}

/** densable oZ — structural equality on SessionEffortTag. */
export function sessionEffortEquals(
  a: SessionEffortTag | undefined,
  b: SessionEffortTag | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  return a.kind !== 'level' || b.kind !== 'level' || a.value === b.value
}

/** densable ve(zQn(cliEffort)) — CLI-only (`undefined → inherit`, else `level`; `ultracode` alias maps via `c_t`). */
export function bootstrapSessionEffort(
  cliEffort: string | EffortValue | undefined,
  model?: string,
): SessionEffortTag {
  if (
    typeof cliEffort === 'string' &&
    cliEffort.trim().toLowerCase() === 'ultracode'
  ) {
    const wire =
      model !== undefined ? getUltracodeEffortForModel(model) : 'xhigh'
    if (wire === undefined) {
      return INHERIT_SESSION_EFFORT
    }
    unpinAllEffortLaunchPins()
    return levelSessionEffort(wire)
  }
  const parsed =
    typeof cliEffort === 'string' ? parseEffortValue(cliEffort) : cliEffort
  if (parsed === undefined) {
    return INHERIT_SESSION_EFFORT
  }
  unpinAllEffortLaunchPins()
  return levelSessionEffort(parsed)
}

function defaultMainLoopModelFallback(): string | undefined {
  try {
    const { getDefaultMainLoopModel } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./model/model.js') as typeof import('./model/model.js')
    return getDefaultMainLoopModel()
  } catch {
    return undefined
  }
}

/**
 * densable Pd — session effort for rd/ck, not env/pin (those are iw/cme).
 */
export function pdSessionEffort(
  state: {
    sessionEffort?: SessionEffortTag
    effortValue?: EffortValue
    settingsEffortTable?: SettingsEffortTable
    mainLoopModel?: string | null
    mainLoopModelForSession?: string | null
  },
  model?: string,
): EffortValue | undefined {
  const tagged =
    state.sessionEffort ??
    (state.effortValue !== undefined
      ? levelSessionEffort(state.effortValue)
      : INHERIT_SESSION_EFFORT)
  switch (tagged.kind) {
    case 'level':
      return tagged.value
    case 'default':
      return undefined
    case 'inherit': {
      const table = state.settingsEffortTable
      if (table === undefined) {
        return undefined
      }
      if (isEmptySettingsEffortTable(table)) {
        return table.default
      }
      return lookupSettingsEffortTable(
        table,
        model ??
          state.mainLoopModelForSession ??
          state.mainLoopModel ??
          defaultMainLoopModelFallback(),
      )
    }
  }
}

/** densable Me */
function isEmptySettingsEffortTable(table: {
  byModel?: Record<string, EffortValue | undefined>
  legacyUserEffort?: unknown
}): boolean {
  if (table.legacyUserEffort !== undefined) {
    return false
  }
  for (const _key in table.byModel ?? {}) {
    return false
  }
  return true
}

const LEGACY_USER_EFFORT_MODELS = new Set([
  'claude-3-5-haiku',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'claude-haiku-4-5',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-mythos-5',
  'claude-mythos-5-1',
])

const STANDARD_CLAUDE_TRAILER_RE =
  /^(?:-fast|-latest)?(?:-v\d{1,3}@\d{8}|[-@]\d{8})?(?:-v\d{1,3}(?::\d{1,3})?)?$/

/** densable PW(Hu(e)) — true when `model` is a standard untrailered Claude ID. */
function isStandardClaudeModelWithoutTrailer(model: string): boolean {
  let n = model.trim().toLowerCase()
  if (n === '' || /\s/.test(n)) return false
  n = n.replace(/\[[12]m\]$/, '')
  const slash = n.lastIndexOf('/')
  if (slash !== -1) n = n.slice(slash + 1)
  const bedrock = /^(?:([a-z-]+)\.)?anthropic\.(claude-.*)$/.exec(n)
  if (bedrock) {
    n = bedrock[2] ?? ''
  }
  const modern = /^claude-([a-z]+)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(n)
  const legacy =
    modern ?? /^claude-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?-([a-z]+)/.exec(n)
  if (!legacy) return false
  const rest = n.slice(legacy[0].length)
  if (rest !== '' && !/^[-@]/.test(rest)) return false
  return STANDARD_CLAUDE_TRAILER_RE.test(rest)
}

const fallbackEffortHost: object = {}
const legacyUserEffortModelCacheByHost = new HostSlot<Map<string, boolean>>(
  () => new Map(),
)

function getLegacyUserEffortModelCache(): Map<string, boolean> {
  try {
    const host = getBootstrapSessionHost()
    if (host) return legacyUserEffortModelCacheByHost.of(host)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return legacyUserEffortModelCacheByHost.of(fallbackEffortHost)
}

/** densable a3r — legacy top-level userSettings.effortLevel applies to pre-5.5 Claude models and custom/3P IDs. */
function allowsLegacyUserEffort(canonicalKey: string): boolean {
  if (Object.hasOwn(Object.prototype, canonicalKey)) {
    return false
  }
  const cache = getLegacyUserEffortModelCache()
  let cached = cache.get(canonicalKey)
  if (cached === undefined) {
    cached =
      LEGACY_USER_EFFORT_MODELS.has(canonicalKey) ||
      !isStandardClaudeModelWithoutTrailer(canonicalKey)
    cache.set(canonicalKey, cached)
  }
  return cached
}

/** densable ne(Ez(model)) */
function lookupSettingsEffortTable(
  table: {
    default?: EffortValue
    byModel?: Record<string, EffortValue | undefined>
    legacyUserEffort?: unknown
  },
  model?: string,
): EffortValue | undefined {
  if (model === undefined) {
    return table.default
  }
  const key = canonicalEffortModelKey(model)
  const byModel = table.byModel ?? {}
  if (Object.hasOwn(byModel, key)) {
    return byModel[key]
  }
  if (table.default !== undefined || table.legacyUserEffort === undefined) {
    return table.default
  }
  return allowsLegacyUserEffort(key)
    ? (table.legacyUserEffort as EffortValue | undefined)
    : undefined
}

/** densable `swn` @183135050 — org startup effort when `override_user_effort` is active. */
export function getOrgOverrideStartupEffort(model: string): EffortLevel | null {
  if (!model || !shouldOrgDefaultOverrideUserEffort(model)) {
    return null
  }
  const table = teSettingsEffortTable()
  const fromTable = table ? lookupSettingsEffortTable(table, model) : undefined
  const raw = fromTable ?? getDefaultEffortForModel(model)
  if (raw === undefined) {
    return null
  }
  const clamped = clampEffortForModel(raw, model)
  return convertEffortValueToLevel(clamped)
}

/** densable te() — settings sources → Pd inherit table (`userSettings` → `legacyUserEffort`). */
export function teSettingsEffortTable(
  sourcesOverride?: Array<{ source: string; settings: EffortSettingsSlice }>,
): SettingsEffortTable {
  try {
    const entries =
      sourcesOverride ??
      getEnabledSettingSources().flatMap(source => {
        const settings = getSettingsForSource(source)
        return settings
          ? [
              {
                source,
                settings: {
                  effortLevel: settings.effortLevel,
                  modelSettings:
                    settings.modelSettings as EffortSettingsSlice['modelSettings'],
                  ultracode: settings.ultracode,
                },
              },
            ]
          : []
      })
    const orgDefault = getOrgModelDefaultCache()
    const orgEffortKey =
      orgDefault !== null && shouldOrgDefaultOverrideUserEffort(orgDefault.name)
        ? canonicalEffortModelKey(orgDefault.name)
        : undefined
    let legacyUserEffort: EffortLevel | undefined
    let defaultHolder: { level: EffortLevel | undefined } | undefined
    const ordered: Array<{
      source: string
      setsTopLevel: boolean
      settings: EffortSettingsSlice
    }> = []
    for (const { source, settings } of entries) {
      const hasTopLevel = settings.effortLevel !== undefined
      if (source === 'userSettings') {
        legacyUserEffort = normalizeStoredEffort(settings.effortLevel)
        ordered.push({ source, setsTopLevel: false, settings })
        continue
      }
      if (hasTopLevel) {
        defaultHolder = { level: normalizeStoredEffort(settings.effortLevel) }
      }
      ordered.push({ source, setsTopLevel: hasTopLevel, settings })
    }
    ordered.reverse()
    const maps = ordered.map(({ settings }) => {
      const perModel = new Map<string, unknown>()
      for (const [raw, entry] of Object.entries(settings.modelSettings ?? {})) {
        const level = entry?.effortLevel
        if (level === undefined) continue
        const canonical = canonicalEffortModelKey(raw)
        if (raw === canonical || !perModel.has(canonical)) {
          perModel.set(canonical, level)
        }
      }
      return perModel
    })
    const keys = new Set<string>()
    if (orgEffortKey !== undefined) keys.add(orgEffortKey)
    for (const map of maps) {
      for (const key of map.keys()) keys.add(key)
    }
    const byModel: Record<string, EffortValue | undefined> = {}
    for (const key of keys) {
      if (key === orgEffortKey) byModel[key] = undefined
      for (let i = 0; i < ordered.length; i++) {
        if (
          key === orgEffortKey &&
          ordered[i]!.source !== 'policySettings' &&
          ordered[i]!.source !== 'flagSettings'
        ) {
          continue
        }
        const perModel = maps[i]!.get(key)
        if (perModel !== undefined) {
          byModel[key] = normalizeStoredEffort(perModel)
          break
        }
        if (ordered[i]!.setsTopLevel) {
          byModel[key] = normalizeStoredEffort(ordered[i]!.settings.effortLevel)
          break
        }
      }
    }
    if (defaultHolder !== undefined) {
      legacyUserEffort = undefined
    }
    if (legacyUserEffort !== undefined) {
      for (const key of launchPinModels()) {
        if (
          !Object.hasOwn(byModel, key) &&
          !Object.hasOwn(Object.prototype, key)
        ) {
          byModel[key] = undefined
        }
      }
    }
    return {
      default: defaultHolder?.level,
      legacyUserEffort,
      byModel,
    }
  } catch {
    return {
      default: undefined,
      legacyUserEffort: undefined,
      byModel: {},
    }
  }
}

/**
 * densable Host `apply_flag_settings` pure patch for effortLevel / ultracode.
 * print.ts applies this via setAppState; tests cover without the full CLI.
 *
 * ## Same-packet conflict order (fixed)
 *
 * Keys are applied **effortLevel first, then ultracode** (later key wins for
 * the flag field). densable 2.1.289: ultracode no longer overwrites effortValue.
 * This is intentional and stable — Hosts must not rely on JSON key order.
 *
 * | Same-packet keys | Result |
 * |------------------|--------|
 * densable 2.1.289 (orthogonal ultracode — prefer over pre-289 table above):
 * | only effortLevel normal | wire=that level, ultracode untouched, N9 |
 * | only effortLevel null | clear effort, ultracode untouched, N9 |
 * | only effortLevel "ultracode" | if offerable: flag+N9 (no wire force); else **no-op** + note |
 * | only ultracode:true | if offerable: flag+N9 (effortValue untouched); else force false + note |
 * | only ultracode:false | flag=false (effortValue untouched) |
 * | effortLevel normal + ultracode:true | keep wire + flag on (+ note) |
 * | effortLevel "ultracode" + ultracode:false | alias opens then false **wins** |
 * | effortLevel null + ultracode:true | clear effort + flag on |
 *
 * ## No-wire Host feedback (product decision)
 *
 * **Do not hard-fail** `apply_flag_settings` (`control_response` error).
 * Reasons:
 * 1. Multi-key merge: model / other flags may already be applied in the same
 *    request before effort resolution — a hard error would leave partial state
 *    with a failed request_id (worse for Host reconcilers).
 * 2. densable bootstrap / settings path also soft-refuses empty ultracode flag
 *    rather than aborting the whole settings apply.
 * 3. Authoritative UI state is always `get_settings.applied` after apply.
 *
 * Instead: still return **success**, and surface soft refusals in
 * `response.effortNotes` (see HostEffortFlagNote). Hosts that care about
 * "user asked ultracode but model has no wire" should read notes and/or
 * re-query `applied.ultracode` / `applied.ultracodeOfferable`.
 *
 * Rules (align bootstrap + applySettingsChange):
 * - null effortLevel → clear effortValue + ultracode flag + N9
 * - normal effortLevel → set wire + clear ultracode + N9
 * - effortLevel "ultracode" → only if model has wire; else no-op (no empty flag) + note
 * - ultracode true → only if wire; else force ultracode false + note
 * - ultracode false → clear flag (keep effortValue)
 */
export type HostEffortFlagNoteCode =
  /** effortLevel:"ultracode" but model has no catalog wire — patch left empty */
  | 'ultracode_alias_no_wire'
  /** ultracode:true but model has no catalog wire — forced flag false */
  | 'ultracode_true_no_wire'
  /**
   * Same packet had both effortLevel (non-alias) and ultracode:true with wire:
   * ultracode overwrote effortValue to catalog top tier.
   */
  | 'same_packet_ultracode_overrode_effort'
  /**
   * Same packet: effortLevel "ultracode" opened flag+wire, then ultracode:false
   * cleared flag (wire top effort may remain).
   */
  | 'same_packet_ultracode_false_after_alias'
  /**
   * effortLevel present but not null/alias/parseable EffortValue — ignored
   * (soft success; same as no-wire refusals, not control error).
   */
  | 'effort_level_ignored'

export type HostEffortFlagNote = {
  code: HostEffortFlagNoteCode
  message: string
}

export type HostEffortFlagPatch = {
  effortValue?: EffortValue | undefined
  ultracode?: boolean
  clearEffort?: boolean
  unpin?: boolean
  /** Soft refusals / conflict resolutions for Host (never hard-fail). */
  notes?: HostEffortFlagNote[]
}

function pushNote(
  patch: HostEffortFlagPatch,
  code: HostEffortFlagNoteCode,
  message: string,
): void {
  if (!patch.notes) patch.notes = []
  patch.notes.push({ code, message })
}

export function resolveHostEffortFlagPatch(args: {
  model: string
  effortLevel?: unknown
  hasEffortLevel?: boolean
  ultracode?: unknown
  hasUltracode?: boolean
}): HostEffortFlagPatch {
  const patch: HostEffortFlagPatch = {}
  const hasEffort = args.hasEffortLevel === true
  const hasUltra = args.hasUltracode === true

  // Snapshot pre-ultra effort intent for conflict notes (effort applied first).
  let effortOpenedUltraAlias = false
  let effortSetNormalLevel = false

  if (hasEffort) {
    const raw = args.effortLevel
    if (raw == null) {
      // densable 2.1.289: clear effort only — leave ultracode alone.
      patch.clearEffort = true
      patch.unpin = true
    } else if (isUltracodeEffortAlias(raw)) {
      // densable 2.1.289: alias opens flag without forcing wire effort.
      if (isUltracodeOfferable(args.model)) {
        patch.ultracode = true
        patch.unpin = true
        effortOpenedUltraAlias = true
      } else {
        pushNote(
          patch,
          'ultracode_alias_no_wire',
          `effortLevel "ultracode" ignored: model ${args.model} cannot run ultracode (no empty ultracode flag).`,
        )
      }
    } else {
      const wire = parseEffortValue(raw)
      if (wire !== undefined) {
        // densable 2.1.289: normal effort does not clear ultracode.
        patch.effortValue = wire
        patch.unpin = true
        effortSetNormalLevel = true
      } else {
        // Unparseable effortLevel (not null / not ultracode alias) — soft ignore.
        // Hosts should re-query get_settings.applied; do not hard-fail the packet.
        pushNote(
          patch,
          'effort_level_ignored',
          `effortLevel ${JSON.stringify(raw)} ignored: not a known EffortLevel or ultracode alias.`,
        )
      }
    }
  }

  // ultracode key always runs second — later key wins for the flag.
  // densable 2.1.289: ultracode:true does not overwrite effortValue.
  if (hasUltra) {
    const on = args.ultracode === true
    if (on) {
      if (isUltracodeOfferable(args.model)) {
        if (effortSetNormalLevel) {
          // Same packet: effort level kept; flag turns on (orthogonal).
          pushNote(
            patch,
            'same_packet_ultracode_overrode_effort',
            'Same packet: ultracode:true left effortLevel wire unchanged (orthogonal flag; effort applied first, ultracode second).',
          )
        }
        patch.ultracode = true
        patch.unpin = true
      } else {
        patch.ultracode = false
        pushNote(
          patch,
          'ultracode_true_no_wire',
          `ultracode:true refused: model ${args.model} cannot run ultracode; forced ultracode=false (soft success, not control error).`,
        )
      }
    } else {
      patch.ultracode = false
      if (effortOpenedUltraAlias) {
        pushNote(
          patch,
          'same_packet_ultracode_false_after_alias',
          'Same packet: effortLevel "ultracode" opened the flag, then ultracode:false cleared it (effortValue untouched).',
        )
      }
    }
  }

  return patch
}

/**
 * densable kk — whether the model accepts output_config.effort.
 */
export function modelSupportsEffort(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (isEffortDenyListed(model)) {
    return false
  }
  if (isAlwaysEnableEffortEnvEnabled()) {
    return true
  }
  // Fork: ChatGPT Codex reasoning models expose effort-like controls.
  if (
    getAPIProvider() === 'openai' &&
    isChatGPTAuthMode() &&
    isChatGPTCodexReasoningModel(model)
  ) {
    return true
  }
  const catalog = catalogHasEffort(model)
  if (catalog !== undefined) {
    return catalog
  }
  if (getEffortCanonicalMythos(model)) {
    return true
  }
  // densable Uq(Nb): Anthropic-style providers default true for unknown strings.
  return providerDefaultsEffortSupport()
}

function getEffortCanonicalMythos(model: string): boolean {
  return model.toLowerCase().includes('mythos-5')
}

/** densable h4e */
export function modelSupportsMaxEffort(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'max_effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (isMaxEffortDenyListed(model)) {
    return false
  }
  const catalog = catalogHasMaxEffort(model)
  if (catalog !== undefined) {
    return catalog
  }
  if (getEffortCanonicalMythos(model)) {
    return true
  }
  return providerDefaultsEffortSupport()
}

/** densable ume */
export function modelSupportsXhighEffort(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(model, 'xhigh_effort')
  if (supported3P !== undefined) {
    return supported3P
  }
  if (isXhighEffortDenyListed(model)) {
    return false
  }
  const catalog = catalogHasXhighEffort(model)
  if (catalog !== undefined) {
    return catalog
  }
  if (getEffortCanonicalMythos(model)) {
    return true
  }
  return providerDefaultsEffortSupport()
}

/**
 * Capability ladder only (no org MDe filter).
 * Used by clamp/resolve/ultracode wire so densable cme can still receive
 * requested levels above org cap and clamp via wve — Ulc needs the pre-org value.
 */
export function getCapabilitySupportedEffortLevels(
  model: string,
): EffortLevel[] {
  if (!modelSupportsEffort(model)) {
    return []
  }
  const fromCatalog = catalogSupportedLevels(model)
  if (fromCatalog !== undefined) {
    return fromCatalog
  }
  return EFFORT_LEVELS.filter(level => {
    if (level === 'max') return modelSupportsMaxEffort(model)
    if (level === 'xhigh') return modelSupportsXhighEffort(model)
    return true
  })
}

/**
 * Supported effort ladder for UI + /effort help (densable MDe).
 * Capability levels filtered by org maxEffortLevel (g4e) when present.
 * API resolve uses clampEffortForModel → clampEffortToOrgLimit instead.
 */
export function getSupportedEffortLevels(model: string): EffortLevel[] {
  const capFiltered = filterEffortLevelsByOrgLimit(
    getCapabilitySupportedEffortLevels(model),
    model,
  )
  // Official 2.1.340 (#124): When managed settings lock effort level, offer only
  // the effective locked level (clamped by maxEffortLevel & model capability).
  const locked = getLockedEffortLevel(model)
  if (locked !== null && capFiltered.length > 0) {
    const clamped = clampEffortToOrgLimit(
      clampEffortForModel(locked, model) as EffortLevel,
      model,
    )
    const effective = capFiltered.includes(clamped)
      ? clamped
      : capFiltered[capFiltered.length - 1]!
    return [effective]
  }
  return capFiltered
}

/**
 * densable Ulc(requested, model) — bootstrap org-exceed message, or null.
 * When requested string effort exceeds org maxEffortLevel, warn with the
 * post-cme clamped value that will actually apply.
 */
export function formatOrgEffortExceedMessage(
  requested: EffortValue | undefined,
  model: string,
): string | null {
  if (typeof requested !== 'string' || !isEffortLevel(requested)) {
    return null
  }
  const cap = getCombinedMaxEffortLevel(model)
  if (cap === null) return null
  // densable: HQe(e) <= HQe(r) → null
  const order = EFFORT_LEVELS as readonly EffortLevel[]
  if (order.indexOf(requested) <= order.indexOf(cap)) {
    return null
  }
  // densable APo: n = Tw(n,e) ?? r
  const using = resolveAppliedEffort(model, requested) ?? cap
  return `Effort '${requested}' exceeds the cap for ${model} set by your settings or organization; using '${using}'.`
}

/**
 * densable Ulc emit after QBn: Q6 yellow stderr unless json/stream-json/bg.
 * densable else branch: C(`[effort] ${on}`, {level:"warn"}).
 */
export function emitOrgEffortExceedWarning(
  requested: EffortValue | undefined,
  model: string,
  opts?: {
    outputFormat?: string
    sessionKind?: string | null
  },
): void {
  const msg = formatOrgEffortExceedMessage(requested, model)
  if (msg === null) return
  const format = opts?.outputFormat
  const sessionKind =
    opts?.sessionKind ?? process.env.CLAUDE_CODE_SESSION_KIND ?? null
  if (format !== 'json' && format !== 'stream-json' && sessionKind !== 'bg') {
    // densable Q6: yellow + newline
    process.stderr.write(chalk.yellow(msg) + '\n')
  } else {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { logForDebugging } =
        require('./debug.js') as typeof import('./debug.js')
      logForDebugging(`[effort] ${msg}`, { level: 'warn' })
    } catch {
      // optional in isolated tests
    }
  }
}

/**
 * densable ultracode wire effort (sLy uses xhigh when ume allows).
 * Prefer xhigh when on the catalog ladder; otherwise the highest supported
 * tier (max → high → medium → low). Ultracode is NOT an EffortLevel —
 * orchestration is separate; wire must still follow per-model catalog.
 */
export function getUltracodeEffortForModel(
  model: string,
): EffortLevel | undefined {
  // densable UBn → "xhigh" without org; cme/wve clamp later. Use capability
  // ladder only so settings.ultracode still surfaces Ulc when org caps below.
  const levels = getCapabilitySupportedEffortLevels(model)
  if (levels.length === 0) return undefined
  if (levels.includes('xhigh')) return 'xhigh'
  for (let i = EFFORT_LEVELS.length - 1; i >= 0; i--) {
    const cand = EFFORT_LEVELS[i]!
    if (levels.includes(cand)) return cand
  }
  return levels[levels.length - 1]
}

/**
 * densable XLr — CLI/settings effort aliases that are not EffortLevels.
 * Currently only `ultracode` (maps via UBn-shaped resolve below).
 */
export function isUltracodeEffortAlias(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'ultracode'
}

/**
 * densable UBn-shaped alias → wire effort.
 * densable hardcodes ultracode→xhigh; we map to catalog top tier for the model.
 */
export function resolveUltracodeAliasWire(
  model: string,
): EffortLevel | undefined {
  return getUltracodeEffortForModel(model)
}

/**
 * densable Qwi(cli, settings) adapted for multi-model catalog wire:
 *   M9(cli.effort) ?? UBn(cli.effort)
 *   if settings.ultracode → catalog wire (densable: always "xhigh")
 *   else f4e(settings.effortLevel)
 *
 * densable QBn side-effect: parseable CLI effort (M9) → N9 unpin.
 * (sAi also unpins for ultracode — see resolveBootstrapUltracodeFlag.)
 *
 * Does not set AppState.ultracode — use resolveBootstrapUltracodeFlag.
 */
export function resolveBootstrapEffortValue(args: {
  cliEffort?: string | undefined
  settingsUltracode?: boolean | undefined
  settingsEffortLevel?: EffortLevel | undefined
  model: string
}): EffortValue | undefined {
  const parsedCli = parseEffortValue(args.cliEffort)
  if (parsedCli !== undefined) {
    // densable QBn: if (M9(cli) !== undefined) N9()
    unpinAllEffortLaunchPins()
    return parsedCli
  }
  if (isUltracodeEffortAlias(args.cliEffort)) {
    // densable UBn → xhigh; fork → catalog top tier (may be high on grok).
    // No wire for this model → undefined (do not fall through to settings).
    // Unpin here too so Qwi alone (without sAi) cannot leave pin active.
    const wire = resolveUltracodeAliasWire(args.model)
    if (wire !== undefined) {
      unpinAllEffortLaunchPins()
    }
    return wire
  }
  if (args.settingsUltracode === true) {
    return resolveUltracodeAliasWire(args.model)
  }
  return toPersistableEffort(args.settingsEffortLevel)
}

/**
 * densable sAi(cliEffort): settings.ultracode || XLr(cli)==="ultracode".
 * densable side-effect: when true, N9 unpins all launch defaults.
 *
 * Fork: if model is known and has no ultracode wire tier, return false so we
 * never raise an empty ultracode flag (densable only offers xhigh-capable models).
 */
export function resolveBootstrapUltracodeFlag(args: {
  cliEffort?: string | undefined
  settingsUltracode?: boolean | undefined
  /** When provided, refuse flag if model has no catalog ultracode wire. */
  model?: string
}): boolean {
  const wants =
    args.settingsUltracode === true || isUltracodeEffortAlias(args.cliEffort)
  if (!wants) return false
  if (
    args.model !== undefined &&
    args.model !== '' &&
    getUltracodeEffortForModel(args.model) === undefined
  ) {
    return false
  }
  unpinAllEffortLaunchPins()
  return true
}

/**
 * densable gY-shaped offerable (fork: no xhigh-only org hard-reject):
 * FE() workflows feature on AND model has a catalog ultracode wire tier.
 *
 * Same FE gate as keyword attachments (policy allow_workflows + disable +
 * available + enableWorkflows), so panel / /effort ultracode / Dee stay
 * consistent with workflow_keyword_request.
 */
export function isUltracodeOfferable(model: string): boolean {
  try {
    const { isWorkflowFeatureEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./workflowDisableGate.js') as typeof import('./workflowDisableGate.js')
    const settings = getInitialSettings()
    if (
      !isWorkflowFeatureEnabled(process.env, {
        settingsDisableWorkflows: settings.disableWorkflows,
        enableWorkflows: settings.enableWorkflows,
      })
    ) {
      return false
    }
  } catch {
    // Gate module optional in some test stubs — treat as unavailable.
    return false
  }
  return getUltracodeEffortForModel(model) !== undefined
}

/**
 * densable 2.1.289: ultracode is orthogonal to effort — active when the
 * session flag is on and the model can run ultracode, at any effort level.
 * Pre-289 Dee required applied effort === catalog wire (xhigh/top); that
 * forced `/effort ultracode` to pin wire effort. appStateEffort is unused.
 */
export function isUltracodeModeActive(
  model: string,
  _appStateEffort: EffortValue | undefined,
  ultracodeFlag: boolean | undefined,
): boolean {
  if (ultracodeFlag !== true) return false
  return isUltracodeOfferable(model)
}

/**
 * Clamp a chosen effort onto the model's supported ladder.
 *
 * densable Claude: unsupported max/xhigh → high.
 * Custom ladders (DeepSeek high|max, Kimi low|high|max, Grok low|med|high):
 * map to nearest tier by EFFORT_LEVELS order (prefer lower or equal, else higher).
 * DeepSeek official compat: xhigh → max (when max is supported and xhigh is not).
 */
export function clampEffortForModel(
  value: EffortValue,
  model: string,
): EffortValue {
  if (typeof value !== 'string') {
    return value
  }
  // Capability ladder first (densable max/xhigh→high), then org wve.
  // Do not use MDe-filtered getSupportedEffortLevels here — that would
  // pre-hide org-exceeding levels and skip densable Ulc messaging paths.
  const supported = getCapabilitySupportedEffortLevels(model)
  if (supported.length === 0) {
    return clampEffortToOrgLimit(value, model)
  }
  if (supported.includes(value)) {
    return clampEffortToOrgLimit(value, model)
  }

  // Official DeepSeek / Kimi-style: xhigh → max when max exists and xhigh does not
  // and the ladder is not densable-style (densable keeps medium).
  if (
    value === 'xhigh' &&
    !supported.includes('xhigh') &&
    supported.includes('max') &&
    !supported.includes('medium')
  ) {
    return clampEffortToOrgLimit('max', model)
  }

  // Kimi-style (low|high|max): medium is not an API value → high
  if (
    value === 'medium' &&
    !supported.includes('medium') &&
    supported.includes('high')
  ) {
    return clampEffortToOrgLimit('high', model)
  }

  // densable: max/xhigh without capability → high when high is available
  if (
    (value === 'max' || value === 'xhigh') &&
    supported.includes('high') &&
    !supported.includes(value)
  ) {
    return clampEffortToOrgLimit('high', model)
  }

  // Nearest tier on full order: walk down then up from requested index
  const order = EFFORT_LEVELS as readonly EffortLevel[]
  const idx = order.indexOf(value)
  if (idx >= 0) {
    for (let i = idx; i >= 0; i--) {
      const cand = order[i]!
      if (supported.includes(cand)) {
        return clampEffortToOrgLimit(cand, model)
      }
    }
    for (let i = idx + 1; i < order.length; i++) {
      const cand = order[i]!
      if (supported.includes(cand)) {
        return clampEffortToOrgLimit(cand, model)
      }
    }
  }

  const fallback =
    supported.find(l => l === 'high') ??
    supported[supported.length - 1] ??
    supported[0]!
  return clampEffortToOrgLimit(fallback, model)
}

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

/**
 * densable `Ie` capture for assistant transcript stamping (2.1.212 #44).
 *
 * densable (paramsFromContext / queryModel):
 * ```js
 * let ra = Qa.output_config?.effort
 * Ie = typeof ra === "string" && MPe(ra) ? ra : void 0
 * ```
 * Only string wire levels in AR (`MPe` ≡ `isEffortLevel`) are recorded.
 * Numeric `effort_override` (ant-only) is intentionally NOT stamped.
 */
export function transcriptEffortFromOutputConfig(
  outputConfig: { effort?: unknown } | null | undefined,
): EffortLevel | undefined {
  const ra = outputConfig?.effort
  return typeof ra === 'string' && isEffortLevel(ra) ? ra : undefined
}

/**
 * densable qlc — CLI/settings effort string aliases that are not EffortLevels.
 * `med` → `medium` (densable only; keep table explicit so we do not invent more).
 */
const EFFORT_STRING_ALIASES: Readonly<Record<string, EffortLevel>> = {
  med: 'medium',
}

/**
 * densable ZSt — string → EffortLevel after qlc alias, no numeric.
 * Used by CLI soft-parse (YBn) before alias/ultracode (XLr).
 */
export function parseEffortLevelString(value: string): EffortLevel | undefined {
  const raw = value.trim().toLowerCase()
  const aliased = EFFORT_STRING_ALIASES[raw] ?? raw
  return isEffortLevel(aliased) ? aliased : undefined
}

/**
 * densable YBn — CLI `--effort` soft parser.
 * Known level (incl. `med`) or ultracode alias → {level}; unknown → warning + ignore.
 * densable warning lists cH only (not ultracode); ultracode is accepted via XLr.
 */
export function parseCliEffortArg(raw: string): {
  level: string | undefined
  warning: string | undefined
} {
  const level = parseEffortLevelString(raw)
  if (level !== undefined) {
    return { level, warning: undefined }
  }
  if (isUltracodeEffortAlias(raw)) {
    return { level: 'ultracode', warning: undefined }
  }
  return {
    level: undefined,
    warning: `Unknown --effort value '${raw}' — ignoring it and using the default effort. Valid values: ${EFFORT_LEVELS.join(', ')}.`,
  }
}

export function parseEffortValue(value: unknown): EffortValue | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  if (typeof value === 'number' && isValidNumericEffort(value)) {
    return value
  }
  // densable M9: String(e).toLowerCase(), then qlc[t]??t, then DQe / numeric.
  const str = String(value).trim().toLowerCase()
  const aliased = EFFORT_STRING_ALIASES[str] ?? str
  if (isEffortLevel(aliased)) {
    return aliased
  }
  const numericValue = parseInt(str, 10)
  if (!isNaN(numericValue) && isValidNumericEffort(numericValue)) {
    return numericValue
  }
  return undefined
}

/**
 * Numeric values are model-default only and not persisted.
 * 'max' is session-scoped for external users (ants can persist it).
 * Write sites call this before saving to settings so the Zod schema
 * (which only accepts string levels) never rejects a write.
 */
export function toPersistableEffort(
  value: EffortValue | undefined,
): EffortLevel | undefined {
  if (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh'
  ) {
    return value
  }
  if (value === 'max' && process.env.USER_TYPE === 'ant') {
    return value
  }
  return undefined
}

export type EffortSettingsSlice = {
  effortLevel?: unknown
  modelSettings?: Record<
    string,
    { effortLevel?: unknown } | null | undefined
  > | null
  ultracode?: unknown
}

/** densable p5e — `fn(Xe(Mt(e),{deterministic:!0}))` modelSettings key. */
export function canonicalEffortModelKey(model: string): string {
  const { getCanonicalName } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/model.js') as typeof import('./model/model.js')
  // densable Mt is identity on the model string; Xe(...,{deterministic:!0})
  // is getCanonicalName (overrides + _k, no profile hop); fn strips [1m].
  return getCanonicalName(model).replace(/\[1m\]$/i, '')
}

/**
 * densable G3 — persisted effort tokens. low|medium|high|xhigh only; no max.
 */
export function parsePersistedEffortLevel(
  value: unknown,
): EffortLevel | undefined {
  if (
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh'
  ) {
    return value
  }
  return undefined
}

function normalizeStoredEffort(value: unknown): EffortLevel | undefined {
  if (typeof value !== 'string') return undefined
  return toPersistableEffort(parseEffortLevelString(value))
}

function normalizeGoldEffort(value: unknown): EffortLevel | undefined {
  if (typeof value !== 'string') return undefined
  return parsePersistedEffortLevel(parseEffortLevelString(value))
}

/**
 * densable J (2.1.251 #61).
 * Sources are low-to-high (Ii / getEnabledSettingSources). The walk is reversed so the
 * highest-priority source wins. Per-model effortLevel is read into byModel.
 * When a source has no entry for a key already seen, that source's
 * effortLevel is copied onto the key. ultracode clears byModel.
 */
export function resolveEffortByModel(input: {
  merged: EffortSettingsSlice
  sourcesLowToHigh: Array<EffortSettingsSlice | null | undefined>
}): { default: EffortLevel | undefined; byModel: Record<string, EffortLevel> } {
  const defaultLevel = normalizeStoredEffort(input.merged.effortLevel)
  if (input.merged.ultracode === true) {
    return { default: defaultLevel, byModel: {} }
  }

  const sources = input.sourcesLowToHigh.filter(
    (source): source is EffortSettingsSlice => source != null,
  )
  const highToLow = [...sources].reverse()
  const maps = highToLow.map(source => {
    const perModel = new Map<string, unknown>()
    const entries = source.modelSettings
    if (entries && typeof entries === 'object') {
      for (const [raw, value] of Object.entries(entries)) {
        const level = value?.effortLevel
        if (level === undefined) continue
        const canonical = canonicalEffortModelKey(raw)
        if (raw === canonical || !perModel.has(canonical)) {
          perModel.set(canonical, level)
        }
      }
    }
    return perModel
  })

  const keys = new Set<string>()
  for (const map of maps) {
    for (const key of map.keys()) keys.add(key)
  }

  const byModel: Record<string, EffortLevel> = {}
  for (const key of keys) {
    for (let index = 0; index < highToLow.length; index++) {
      const perModel = maps[index]!.get(key)
      if (perModel !== undefined) {
        const normalized = normalizeGoldEffort(perModel)
        if (normalized !== undefined) byModel[key] = normalized
        break
      }
      const sourceLevel = highToLow[index]!.effortLevel
      if (sourceLevel !== undefined) {
        const normalized = normalizeGoldEffort(sourceLevel)
        if (normalized !== undefined) byModel[key] = normalized
        break
      }
    }
  }
  return { default: defaultLevel, byModel }
}

/** densable K — persist effort on the canonical model, or top-level for prototype keys. */
export function effortModelSettingsPatch(
  model: string,
  level: EffortLevel,
): SettingsJson {
  const key = canonicalEffortModelKey(model)
  if (Object.hasOwn(Object.prototype, key)) {
    return { effortLevel: level }
  }
  return { modelSettings: { [key]: { effortLevel: level } } }
}

/** /effort auto clears the per-model entry and the legacy top-level effortLevel. */
export function effortModelClearPatch(model: string): SettingsJson {
  const key = canonicalEffortModelKey(model)
  if (Object.hasOwn(Object.prototype, key)) {
    return { effortLevel: undefined }
  }
  return {
    effortLevel: undefined,
    modelSettings: { [key]: undefined },
  }
}

function readEffortSourcesLowToHigh(): Array<SettingsJson | null> {
  return getEnabledSettingSources().map(source => getSettingsForSource(source))
}

export function readPersistedEffortByModel(): {
  default: EffortLevel | undefined
  byModel: Record<string, EffortLevel>
} {
  return resolveEffortByModel({
    merged: getInitialSettings(),
    sourcesLowToHigh: readEffortSourcesLowToHigh(),
  })
}

export function getInitialEffortSetting(
  model?: string,
): EffortLevel | undefined {
  // toPersistableEffort filters 'max' for non-ants on read, so a manually
  // edited settings.json doesn't leak session-scoped max into a fresh session.
  const resolved = readPersistedEffortByModel()
  const target = model ?? currentMainLoopModelForEffort()
  if (target) {
    const perModel = resolved.byModel[canonicalEffortModelKey(target)]
    if (perModel !== undefined) return perModel
  }
  return resolved.default
}

function currentMainLoopModelForEffort(): string | undefined {
  try {
    const { getMainLoopModel } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./model/model.js') as typeof import('./model/model.js')
    return getMainLoopModel()
  } catch {
    return undefined
  }
}

/**
 * densable Dan sticky prior — **userSettings only** (not merged project/policy).
 * Prefer modelSettings[canonical].effortLevel (G3 tokens), else legacy top-level
 * effortLevel. Prototype-key models fall back to top-level only (K write path).
 */
export function readUserSettingsEffortForModel(
  model: string | undefined,
): EffortLevel | undefined {
  const user = getSettingsForSource('userSettings')
  if (!user) return undefined
  if (model && model.length > 0) {
    const key = canonicalEffortModelKey(model)
    if (!Object.hasOwn(Object.prototype, key) && user.modelSettings) {
      for (const [raw, entry] of Object.entries(user.modelSettings)) {
        if (canonicalEffortModelKey(raw) !== key) continue
        const per = parsePersistedEffortLevel(entry?.effortLevel)
        if (per !== undefined) return per
      }
    }
  }
  return parsePersistedEffortLevel(user.effortLevel)
}

/**
 * Decide what effort level (if any) to persist when the user selects a model
 * in ModelPicker. Keeps an explicit prior /effort choice sticky even when it
 * matches the picked model's default, while letting purely-default and
 * session-ephemeral effort (CLI --effort, EffortCallout default) fall through
 * to undefined so it follows future model-default changes.
 *
 * priorPersisted must come from userSettings on disk via
 * readUserSettingsEffortForModel(pickedModel) — modelSettings[canonical] first,
 * else legacy top-level effortLevel. NOT merged settings (project/policy would
 * leak into ~/.claude/settings.json) and NOT AppState.effortValue (session
 * sources that deliberately do not write to settings.json).
 */
export function resolvePickerEffortPersistence(
  picked: EffortLevel | undefined,
  modelDefault: EffortLevel,
  priorPersisted: EffortLevel | undefined,
  toggledInPicker: boolean,
): EffortLevel | undefined {
  const hadExplicit = priorPersisted !== undefined || toggledInPicker
  return hadExplicit || picked !== modelDefault ? picked : undefined
}

export function getEffortEnvOverride(): EffortValue | null | undefined {
  // Official EFFORT_LEVEL densable pure parse (resolveEffortLevelOverride).
  let envOverride: string | null | undefined
  envOverride = resolveEffortLevelOverride()
  if (envOverride === null || envOverride === undefined || envOverride === '') {
    return undefined
  }
  // auto/unset mapping densable at call sites — suppress effort param.
  if (envOverride === 'unset' || envOverride === 'auto') {
    return null
  }
  return parseEffortValue(envOverride)
}

/**
 * Official GGt — parses `CLAUDE_CODE_SUBAGENT_EFFORT` via `parseEffortLevelString`.
 * Returns undefined when unset or unrecognized (e.g. `'inherit'`).
 */
export function getSubagentEffortEnvOverride(): EffortLevel | undefined {
  const raw = process.env.CLAUDE_CODE_SUBAGENT_EFFORT
  return raw === undefined ? undefined : parseEffortLevelString(raw)
}

/**
 * Official fus — resolves the default effort for a subagent from
 * `CLAUDE_CODE_SUBAGENT_EFFORT` when neither the agent definition, an ineligible
 * built-in, nor a permission layer already specifies effort.
 */
export function resolveSubagentDefaultEffort(opts?: {
  agentEffort?: EffortValue
  isIneligible?: boolean
  hasPermissionLayerEffort?: boolean
}): EffortLevel | undefined {
  if (
    opts?.agentEffort !== undefined ||
    opts?.isIneligible ||
    opts?.hasPermissionLayerEffort
  ) {
    return undefined
  }
  const raw = process.env.CLAUDE_CODE_SUBAGENT_EFFORT
  if (raw === undefined) {
    return undefined
  }
  return getSubagentEffortEnvOverride()
}

export type ResolveAppliedEffortOptions = {
  turnEffort?: EffortValue
  hookEffortValue?: EffortValue
  carriedEffort?: EffortLevel | null
  querySource?: string
}

/**
 * Official 2.1.332 (#118) `Wvo`: when switching models from the Claude mobile
 * app or claude.ai, keep the effort level saved for the previous model when
 * none is saved for the new one.
 */
export function carryEffortTableAcrossRemoteModelSwitch(
  state: {
    sessionEffort?: SessionEffortTag
    settingsEffortTable?: SettingsEffortTable
    effortValue?: EffortValue
  },
  fromModel: string,
  toModel: string,
): SettingsEffortTable {
  const table: SettingsEffortTable = state.settingsEffortTable ?? {}
  const byModel = table.byModel ?? {}
  const fromKey = canonicalEffortModelKey(fromModel)
  const toKey = canonicalEffortModelKey(toModel)
  if (lookupSettingsEffortTable(table, fromModel) === undefined) {
    return Object.hasOwn(byModel, fromKey)
      ? table
      : { ...table, byModel: { ...byModel, [fromKey]: undefined } }
  }
  const prevEffort = pdSessionEffort(state, fromModel)
  const sessionKind = state.sessionEffort?.kind ?? 'inherit'
  if (
    sessionKind !== 'inherit' ||
    prevEffort === undefined ||
    !Object.hasOwn(byModel, fromKey) ||
    Object.hasOwn(byModel, toKey) ||
    lookupSettingsEffortTable(table, toModel) !== undefined ||
    getEffortEnvOverride() !== undefined
  ) {
    return table
  }
  const appliedPrev = resolveAppliedEffort(fromModel, prevEffort)
  const carried = typeof appliedPrev === 'string' ? appliedPrev : prevEffort
  return {
    ...table,
    byModel: { ...byModel, [toKey]: carried },
    keptKeys: [...(table.keptKeys ?? []), toKey],
  }
}

/**
 * Official 2.1.333 (#210) `UIe` + `oco`: only the main conversation may inherit
 * the session refusal-fallback latch's carried effort; subagents must never
 * report the main conversation's fallback effort to hooks or shell commands.
 */
export function resolveHeldRefusalFallbackEffort(
  model: string,
  opts?: { isMainThread?: boolean },
): EffortLevel | undefined {
  if (opts?.isMainThread !== true) {
    return undefined
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getMainLoopModelOverride, getRefusalFallbackModelLatch } =
      require('../bootstrap/state.js') as typeof import('../bootstrap/state.js')
    const latch = getRefusalFallbackModelLatch()
    const currentOverride = getMainLoopModelOverride()
    if (!latch?.carriedEffort || !currentOverride) {
      return undefined
    }
    const norm = (m: string) =>
      m
        .replace(/\[1m\]$/i, '')
        .trim()
        .toLowerCase()
    const fb = norm(latch.fallbackModel)
    if (norm(currentOverride) === fb && norm(model) === fb) {
      return latch.carriedEffort as EffortLevel
    }
  } catch {
    // bootstrap state optional in isolated tests
  }
  return undefined
}

/**
 * densable sA / ck(h, Pd, Ly) for hook stdin: iw(model, Pd, {turnEffort, carriedEffort}) ?? "high",
 * normalized to an EffortLevel via DF; returns undefined when model denies effort.
 * Official 2.1.333 (#210): subagents (`isMainThread === false`) never inherit
 * the main conversation's refusal-fallback carried effort.
 */
export function resolveHookStdinEffort(
  model: string,
  pd: EffortValue | undefined,
  turnEffort?: EffortValue,
  options?: { isMainThread?: boolean; carriedEffort?: EffortLevel | null },
): EffortLevel | undefined {
  if (!modelSupportsEffort(model)) {
    return undefined
  }
  const carriedEffort =
    options?.carriedEffort !== undefined
      ? options.carriedEffort
      : options?.isMainThread === true
        ? (resolveHeldRefusalFallbackEffort(model, { isMainThread: true }) ??
          null)
        : null
  const resolved =
    resolveAppliedEffort(model, pd, { turnEffort, carriedEffort }) ?? 'high'
  return convertEffortValueToLevel(resolved)
}

/**
 * densable iw(model, sessionEffort, {turnEffort, hookEffortValue, carriedEffort}) —
 * single resolve path for API, UI, and hook stdin.
 */
export function resolveAppliedEffort(
  model: string,
  appStateEffortValue: EffortValue | undefined,
  options: ResolveAppliedEffortOptions = {},
): EffortValue | undefined {
  const { turnEffort, hookEffortValue, carriedEffort } = options
  const supports = modelSupportsEffort(model)
  const envOverride = getEffortEnvOverride()

  // Fork: OpenAI-compatible stack can still send explicit reasoning_effort for
  // custom model strings that fail Claude-family heuristics. Only honor an
  // explicit env/session override (never invent a catalog default).
  // Skip Claude max/xhigh capability clamp — OpenAI reasoning_effort accepts
  // low|medium|high|xhigh for custom model strings.
  if (!supports) {
    if (getAPIProvider() !== 'openai') {
      return undefined
    }
    if (hookEffortValue !== undefined) {
      return hookEffortValue
    }
    if (envOverride === null) {
      return undefined
    }
    const explicit = envOverride ?? turnEffort ?? appStateEffortValue
    if (explicit === undefined) {
      return undefined
    }
    return explicit
  }

  const hasSettingsCap = getSettingsMaxEffortLevel(model) !== null
  const lockedEffort = getLockedEffortLevel(model)

  // Official 2.1.340 (#124): Managed `lockedEffortLevel` overrides user/CLI/env/hook
  // effort, clamped by `maxEffortLevel` and model capabilities.
  if (lockedEffort !== null) {
    return clampEffortToCap(
      clampEffortForModel(lockedEffort, model),
      getSessionOrgEffortCap(model, options.querySource),
    )
  }

  if (hookEffortValue !== undefined) {
    const normalized =
      typeof hookEffortValue === 'number' && hasSettingsCap
        ? convertEffortValueToLevel(hookEffortValue)
        : hookEffortValue
    return clampEffortForModel(normalized, model)
  }

  // densable iw: env auto/unset suppresses unless settings/policy set maxEffortLevel
  if (envOverride === null && !hasSettingsCap) {
    return undefined
  }

  const modelDefault = getDefaultEffortForModel(model, carriedEffort)
  let selected: EffortValue | undefined =
    envOverride ??
    (envOverride === null ? modelDefault : undefined) ??
    turnEffort ??
    appStateEffortValue ??
    modelDefault

  if (selected === undefined) {
    return undefined
  }

  if (typeof selected === 'number' && hasSettingsCap) {
    selected = convertEffortValueToLevel(selected)
  }

  return clampEffortToCap(
    clampEffortForModel(selected, model),
    getSessionOrgEffortCap(model, options.querySource),
  )
}

type SessionOrgEffortCapEntry = {
  level: EffortLevel
  told: boolean
}

const fallbackEffortSession = { root: {} as object }
const sessionOrgEffortCapsBySession = new RootSessionSlot<
  Map<string, SessionOrgEffortCapEntry>
>(() => new Map())

function getSessionOrgEffortCaps(): Map<string, SessionOrgEffortCapEntry> {
  try {
    const session = getBootstrapSession()
    if (session?.root) return sessionOrgEffortCapsBySession.of(session)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return sessionOrgEffortCapsBySession.of(fallbackEffortSession)
}

/**
 * Official 2.1.328 (`S9e().clear()`): clear session-learned org effort caps
 * when session effort changes (or on `/clear` / `/login`).
 */
export function clearSessionOrgEffortCaps(): void {
  getSessionOrgEffortCaps().clear()
}

export function _resetSessionOrgEffortCapsForTesting(): void {
  clearSessionOrgEffortCaps()
}

function getOrgEffortCapKey(model: string): string {
  const { getCanonicalName } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/model.js') as typeof import('./model/model.js')
  return getCanonicalName(model).replace(/\[1m\]$/i, '')
}

function extractApiErrorMessageForEffort(error: APIError): string | null {
  const errObj = error.error
  if (typeof errObj === 'object' && errObj !== null) {
    const nested = (errObj as { error?: { message?: unknown } }).error
    if (
      nested &&
      typeof nested.message === 'string' &&
      nested.message.length > 0
    ) {
      return nested.message
    }
    const direct = (errObj as { message?: unknown }).message
    if (typeof direct === 'string' && direct.length > 0) {
      return direct
    }
  }
  return error.message || null
}

/**
 * densable 2.1.314 gce — HTTP 400 "Invalid effort level" from API org cap.
 */
export function isInvalidEffortLevelError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 400) return false
  if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_eager_quilt', false)) {
    return false
  }
  return extractApiErrorMessageForEffort(error) === 'Invalid effort level'
}

function isNonInteractiveCapExemptQuerySource(querySource?: string): boolean {
  return querySource === 'auto_mode' || querySource === 'auto_mode_investigator'
}

/**
 * densable 2.1.314 _ce — session-learned org effort cap for model.
 */
export function getSessionOrgEffortCap(
  model: string,
  querySource?: string,
): EffortLevel | undefined {
  const sessionOrgEffortCaps = getSessionOrgEffortCaps()
  if (
    sessionOrgEffortCaps.size === 0 ||
    isNonInteractiveCapExemptQuerySource(querySource)
  ) {
    return undefined
  }
  const level = sessionOrgEffortCaps.get(getOrgEffortCapKey(model))?.level
  if (level === 'xhigh' && !modelSupportsXhighEffort(model)) {
    return 'high'
  }
  return level
}

/**
 * densable 2.1.314 vN — clamp effort down to cap if effort > cap.
 */
export function clampEffortToCap(
  effort: EffortValue | undefined,
  cap: EffortLevel | undefined,
): EffortValue | undefined {
  if (
    cap !== undefined &&
    typeof effort === 'string' &&
    isEffortLevel(effort) &&
    EFFORT_LEVELS.indexOf(effort) > EFFORT_LEVELS.indexOf(cap)
  ) {
    return cap
  }
  return effort
}

/**
 * densable 2.1.314 qWn — step down one level below `currentEffort` and latch.
 */
export function stepDownOrgEffortCap(
  model: string,
  currentEffort: EffortLevel,
): EffortLevel | undefined {
  const sessionOrgEffortCaps = getSessionOrgEffortCaps()
  const key = getOrgEffortCapKey(model)
  const existing = sessionOrgEffortCaps.get(key)?.level
  const idx = EFFORT_LEVELS.indexOf(currentEffort)
  const next = idx > 0 ? EFFORT_LEVELS[idx - 1] : undefined
  if (next === undefined) {
    sessionOrgEffortCaps.delete(key)
    return undefined
  }
  if (
    existing === undefined ||
    EFFORT_LEVELS.indexOf(existing) > EFFORT_LEVELS.indexOf(next)
  ) {
    sessionOrgEffortCaps.set(key, { level: next, told: false })
    return next
  }
  return existing
}

/**
 * densable 2.1.314 KWn — mark the org effort cap notice as shown once.
 */
export function markOrgEffortCapNotified(model: string): boolean {
  const sessionOrgEffortCaps = getSessionOrgEffortCaps()
  const key = getOrgEffortCapKey(model)
  const entry = sessionOrgEffortCaps.get(key)
  if (entry === undefined || entry.told) return false
  sessionOrgEffortCaps.set(key, { ...entry, told: true })
  return true
}

/**
 * densable 2.1.311/312 QSa — true when changing effort on `model` will
 * invalidate a warm prompt cache.
 */
export function willEffortChangeInvalidateCache(input: {
  target: EffortValue | undefined
  current: EffortValue | undefined
  model: string
  totalOutputTokens: number
  ackedAtOutputTokens?: number
  promptCacheMayBeWarm?: boolean
}): boolean {
  if (!input.promptCacheMayBeWarm) return false
  if (
    input.totalOutputTokens === 0 ||
    input.totalOutputTokens === input.ackedAtOutputTokens
  ) {
    return false
  }
  if (!modelSupportsEffort(input.model)) return false
  // Adaptive-thinking models do not bust the prompt cache on effort change
  // unless either side is a numeric ant override.
  const nextEffort = resolveAppliedEffort(input.model, input.target, {
    carriedEffort: null,
  })
  const prevEffort = resolveAppliedEffort(input.model, input.current)
  const { modelSupportsAdaptiveThinking } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./thinking.js') as typeof import('./thinking.js')
  if (
    typeof nextEffort !== 'number' &&
    typeof prevEffort !== 'number' &&
    modelSupportsAdaptiveThinking(input.model)
  ) {
    return false
  }
  return nextEffort !== prevEffort
}

/**
 * densable 2.1.311 (#1247) wAe — check both session model and plan-mode model
 * (e.g. opusplan uses Opus in plan mode) for prompt cache invalidation.
 */
export function shouldWarnEffortCacheMiss(input: {
  target: EffortValue | undefined
  current: EffortValue | undefined
  mainLoopModel: string
  permissionMode: string
  exceeds200kTokens?: boolean
  totalOutputTokens: number
  ackedAtOutputTokens?: number
  promptCacheMayBeWarm?: boolean
}): boolean {
  const { getRuntimeMainLoopModel } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/model.js') as typeof import('./model/model.js')
  const planModel = getRuntimeMainLoopModel({
    permissionMode:
      input.permissionMode as import('../types/permissions.js').PermissionMode,
    mainLoopModel: input.mainLoopModel,
    exceeds200kTokens:
      input.permissionMode === 'plan' && Boolean(input.exceeds200kTokens),
  })
  const models =
    planModel !== input.mainLoopModel
      ? [input.mainLoopModel, planModel]
      : [input.mainLoopModel]
  return models.some(model =>
    willEffortChangeInvalidateCache({
      target: input.target,
      current: input.current,
      model,
      totalOutputTokens: input.totalOutputTokens,
      ackedAtOutputTokens: input.ackedAtOutputTokens,
      promptCacheMayBeWarm: input.promptCacheMayBeWarm,
    }),
  )
}

/**
 * Resolve the effort level to show the user. Wraps resolveAppliedEffort
 * with the 'high' fallback (what the API uses when no effort param is sent).
 * Single source of truth for the status bar and /effort output (CC-1088).
 */
export function getDisplayedEffortLevel(
  model: string,
  appStateEffort: EffortValue | undefined,
): EffortLevel {
  const resolved = resolveAppliedEffort(model, appStateEffort) ?? 'high'
  return convertEffortValueToLevel(resolved)
}

const EFFORT_RANK: Record<EffortLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4,
}

/**
 * Gold `jjr` / `ake` / `_e` (#1287): returns true when the current model/effort
 * can be boosted to `'xhigh'` for a typed `ultrathink` prompt.
 */
export function canBoostTurnToXhigh(
  model: string,
  appStateEffort: EffortValue | undefined,
): boolean {
  const { isUltrathinkEnabled } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./thinking.js') as typeof import('./thinking.js')
  if (!isUltrathinkEnabled()) return false
  if (!modelSupportsEffort(model) || !modelSupportsXhighEffort(model)) {
    return false
  }
  const current = resolveAppliedEffort(model, appStateEffort)
  if (typeof current !== 'string') return false
  if (
    resolveAppliedEffort(model, appStateEffort, { turnEffort: 'xhigh' }) !==
    'xhigh'
  ) {
    return false
  }
  return EFFORT_RANK[current] < EFFORT_RANK.xhigh
}

/**
 * Whether effort-related UI should be shown for the current model.
 *
 * OpenAI-compatible requests can carry explicit `reasoning_effort` even for
 * custom model strings, so an explicit env or session override must remain
 * visible in the UI even when the Claude-family heuristic cannot classify the
 * model as supporting effort.
 */
export function shouldShowEffortUI(
  model: string,
  appStateEffort: EffortValue | undefined,
): boolean {
  if (modelSupportsEffort(model)) {
    return true
  }
  if (getAPIProvider() === 'openai') {
    const envOverride = getEffortEnvOverride()
    return envOverride !== undefined || appStateEffort !== undefined
  }
  return false
}

/**
 * densable Spinner effort source: `But(h??Zi(), m??F)`.
 *
 * - `F` = session `appState.effortValue`
 * - `m` = turnEffort (densable per-agent spinner store / LocalAgentTask.effort)
 * - `h` = turnModel (agent model stamp)
 * - `Zi` = main-loop model
 *
 * 2.1.222 #13: subagent transcript spinner must show the agent's own
 * `effort:` setting, not the parent session effort.
 */
export function resolveSpinnerEffortSource(args: {
  sessionEffort: EffortValue | undefined
  sessionModel: string
  viewingAgentTaskId?: string | null
  tasks?: Record<string, unknown> | null
}): { model: string; effortValue: EffortValue | undefined } {
  const { sessionEffort, sessionModel, viewingAgentTaskId, tasks } = args
  if (!viewingAgentTaskId || !tasks) {
    return { model: sessionModel, effortValue: sessionEffort }
  }
  const raw = tasks[viewingAgentTaskId]
  if (!raw || typeof raw !== 'object') {
    return { model: sessionModel, effortValue: sessionEffort }
  }
  const task = raw as {
    type?: string
    effort?: EffortValue
    model?: string
    selectedAgent?: { effort?: EffortValue; model?: string }
  }
  // densable UCa(agentId) is for agent surfaces; local_agent stamps effort at register.
  // In-process teammates do not carry frontmatter effort — keep session F.
  if (task.type !== 'local_agent') {
    return { model: sessionModel, effortValue: sessionEffort }
  }
  const turnEffort =
    task.effort !== undefined
      ? task.effort
      : task.selectedAgent?.effort !== undefined
        ? task.selectedAgent.effort
        : undefined
  const agentModel =
    typeof task.model === 'string' && task.model !== ''
      ? task.model
      : typeof task.selectedAgent?.model === 'string' &&
          task.selectedAgent.model !== ''
        ? task.selectedAgent.model
        : undefined
  return {
    // densable h??Zi()
    model: agentModel ?? sessionModel,
    // densable m??F
    effortValue: turnEffort !== undefined ? turnEffort : sessionEffort,
  }
}

/**
 * Build the ` with {level} effort` suffix shown in Logo/Spinner.
 *
 * densable OQe(model, appStateEffort):
 *   if appStateEffort === undefined → ""
 *   r = cme(model, appStateEffort); if r undefined → ""
 *   return ` with ${level} effort`
 *
 * Only AppState effort (session /effort / panel) triggers the logo suffix —
 * env-only override does not (env is still applied inside cme for API).
 * Wire level is post-clamp (grok max → high). Ultracode is not a suffix.
 */
export function getEffortSuffix(
  model: string,
  effortValue: EffortValue | undefined,
  _ultracodeFlag?: boolean,
): string {
  // densable: gate on appState effort only (not env-alone).
  if (effortValue === undefined) return ''
  if (!shouldShowEffortUI(model, effortValue)) return ''
  const resolved = resolveAppliedEffort(model, effortValue)
  if (resolved === undefined) return ''
  return ` with ${convertEffortValueToLevel(resolved)} effort`
}

export function isValidNumericEffort(value: number): boolean {
  return Number.isInteger(value)
}

export function convertEffortValueToLevel(value: EffortValue): EffortLevel {
  if (typeof value === 'string') {
    // Runtime guard: value may come from remote config (GrowthBook) where
    // TypeScript types can't help us. Coerce unknown strings to 'high'
    // rather than passing them through unchecked.
    return isEffortLevel(value) ? value : 'high'
  }
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    if (value <= 50) return 'low'
    if (value <= 85) return 'medium'
    if (value <= 100) return 'high'
    return 'max'
  }
  return 'high'
}

/**
 * Get user-facing description for effort levels
 *
 * @param level The effort level to describe
 * @returns Human-readable description
 */
export function getEffortLevelDescription(level: EffortLevel): string {
  switch (level) {
    case 'low':
      return 'Quick, straightforward implementation with minimal overhead'
    case 'medium':
      return 'Balanced approach with standard implementation and testing'
    case 'high':
      return 'Comprehensive implementation with extensive testing and documentation'
    case 'xhigh':
      // densable KBn targets Fable 5 / Opus 4.7+ / Sonnet 5; keep user-facing
      // copy free of model names (matches /effort help + existing tests).
      return 'Extended reasoning beyond high, short of maximum capability'
    case 'max':
      return 'Maximum capability with deepest reasoning. May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.'
  }
}

/**
 * Get user-facing description for effort values (both string and numeric)
 *
 * @param value The effort value to describe
 * @returns Human-readable description
 */
export function getEffortValueDescription(value: EffortValue): string {
  if (process.env.USER_TYPE === 'ant' && typeof value === 'number') {
    return `[ANT-ONLY] Numeric effort value of ${value}`
  }

  if (typeof value === 'string') {
    return getEffortLevelDescription(value)
  }
  return 'Balanced approach with standard implementation and testing'
}

export type OpusDefaultEffortConfig = {
  enabled: boolean
  dialogTitle: string
  dialogDescription: string
}

const OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT: OpusDefaultEffortConfig = {
  enabled: true,
  dialogTitle: 'Effort defaults follow the model catalog',
  dialogDescription:
    'Effort controls how deeply Claude reasons. Each model has a catalog default (e.g. Opus 4.7 → xhigh). Use /effort to override for this session or settings.',
}

export function getOpusDefaultEffortConfig(): OpusDefaultEffortConfig {
  const config = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_grey_step2',
    OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT,
  )
  return {
    ...OPUS_DEFAULT_EFFORT_CONFIG_DEFAULT,
    ...config,
  }
}

/**
 * densable LQe + ant/ChatGPT extensions.
 * Returns catalog default when model supports effort; undefined when it does not.
 */
/**
 * Official 2.1.347 (#568): Newer models (4.6+, 5.x+) on first-party, Bedrock,
 * Google Cloud (Vertex), and the Claude apps gateway support GA effort without
 * toggling the legacy `effort-2025-11-24` beta header, so changing `/effort`
 * keeps the prompt cache intact.
 */
export function supportsCachePreservingEffortSwitch(
  model: string,
  provider = getAPIProvider(),
): boolean {
  if (!modelSupportsEffort(model)) {
    return false
  }
  if (
    provider !== 'firstParty' &&
    provider !== 'bedrock' &&
    provider !== 'vertex' &&
    provider !== 'gateway' &&
    provider !== 'anthropicAws'
  ) {
    return false
  }
  const lower = model.toLowerCase()
  return (
    /claude-(?:opus|sonnet)-4-[6-9]/.test(lower) ||
    /claude-(?:opus|sonnet|haiku|fable|mythos)-[5-9]/.test(lower)
  )
}

export function getDefaultEffortForModel(
  model: string,
  carriedEffort?: EffortLevel | null,
): EffortValue | undefined {
  if (process.env.USER_TYPE === 'ant') {
    const config = getAntModelOverrideConfig()
    const isDefaultModel =
      config?.defaultModel !== undefined &&
      model.toLowerCase() === (config.defaultModel as string).toLowerCase()
    if (isDefaultModel && config?.defaultModelEffortLevel) {
      return config.defaultModelEffortLevel as EffortValue
    }
    const antModel = resolveAntModel(model)
    if (antModel) {
      if (antModel.defaultEffortLevel) {
        return antModel.defaultEffortLevel
      }
      if (antModel.defaultEffortValue !== undefined) {
        return antModel.defaultEffortValue
      }
    }
  }

  // Fork-only: ChatGPT Codex reasoning default medium (not densable).
  if (
    getAPIProvider() === 'openai' &&
    isChatGPTAuthMode() &&
    isChatGPTCodexReasoningModel(model)
  ) {
    return 'medium'
  }

  if (!modelSupportsEffort(model)) {
    return undefined
  }

  // densable awn: the organization default precedes carriedEffort and catalog fallback.
  return (
    getOrgDefaultEffort(model) ??
    carriedEffort ??
    getCatalogDefaultEffort(model)
  )
}
