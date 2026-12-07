import type { HookEvent } from 'src/entrypoints/agentSdkTypes.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../sessionHost.js'
import {
  clearRegisteredPluginHooks,
  getRegisteredHooks,
  registerHookCallbacks,
} from '../../bootstrap/state.js'
import {
  BUILTIN_MARKETPLACE_NAME,
  isBuiltinPluginId,
  normalizeCanonicalBuiltinPluginId,
} from '../../plugins/builtinPlugins.js'
import {
  computePluginHookOrderRank,
  computePluginHookTier,
  getManagedEnabledPluginIds,
  type PluginHookTierOrder,
  resolvePluginHookTierOrder,
  seatManagedPlugins,
} from '../../plugins/bundled/secDefault.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { logForDebugging } from '../debug.js'
import { settingsChangeDetector } from '../settings/changeDetector.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import type { PluginHookMatcher } from '../settings/types.js'
import { jsonStringify } from '../slowOperations.js'
import { clearPluginCache, loadAllPluginsCacheOnly } from './pluginLoader.js'
import {
  type FunctionHookPlugin,
  listBuiltinFunctionHookPlugins,
  loadFunctionHooksModules,
  runEngineCreateFold,
} from './functionHooksModules.js'
import { ensurePluginToolRegistrarInstalled } from './pluginToolLoopbackRegistrar.js'

type CachedPluginHooksFn = (() => Promise<void>) & {
  cache: Map<unknown, Promise<void>>
}

/**
 * densable 2.1.251 gold-i `se()` hookRegistration* on the existing plugin
 * hook loader (local `fY`). Not a second registry.
 */
export type PluginHookRegistration = {
  hookRegistration: Promise<void> | undefined
  hookRegistrationInFlight: Promise<void> | undefined
  hookRegistrationFailed: boolean
  hookRegistrationRetried: boolean
  hookRegistrationArgs:
    | { storageV5?: unknown; credentials?: unknown }
    | undefined
}

type HostPluginHooksState = {
  hooksCache: Map<unknown, Promise<void>>
  hotReloadSubscribed: boolean
  unsubscribeHotReload: (() => void) | null
  lastPluginSettingsSnapshot: string | undefined
  lastPluginTierSnapshot: string | undefined
  warnedShadowedTierKeys: Set<string>
  pluginHookRegistration: PluginHookRegistration
  /** #205: Serialized rebuild chain so concurrent /reload-plugins never drop active plugin hooks. */
  atomicRebuildTail: Promise<void>
}

const hostPluginHooksSlot = new HostSlot<HostPluginHooksState>(() => ({
  hooksCache: new Map(),
  hotReloadSubscribed: false,
  unsubscribeHotReload: null,
  lastPluginSettingsSnapshot: undefined,
  lastPluginTierSnapshot: undefined,
  warnedShadowedTierKeys: new Set(),
  pluginHookRegistration: {
    hookRegistration: undefined,
    hookRegistrationInFlight: undefined,
    hookRegistrationFailed: false,
    hookRegistrationRetried: false,
    hookRegistrationArgs: undefined,
  },
  atomicRebuildTail: Promise.resolve(),
}))

function hostPluginHooksState(): HostPluginHooksState {
  return hostPluginHooksSlot.of(getBootstrapSessionHost())
}

function foldCanonicalSourceId(id: string): string {
  return normalizeCanonicalBuiltinPluginId(
    id.trim().normalize('NFC').toLowerCase(),
  )
}

/**
 * densable `yqn(e, n, r)` — log tier diagnostics, sort by `MEt`, and stamp `ZEn` tier.
 */
function orderFunctionHookModules(
  plugins: readonly FunctionHookPlugin[],
  managedIds: ReadonlySet<string> | null,
  order: PluginHookTierOrder,
): FunctionHookPlugin[] {
  if (order.seat !== undefined) {
    logForDebugging(order.seat)
  }
  for (const id of order.append.filter(item => order.prepend.includes(item))) {
    logForDebugging(
      `managed plugin ${id} is named in both prependPlugins and appendPlugins; it is prepended`,
      { level: 'warn' },
    )
  }
  const warnedShadowedTierKeys = hostPluginHooksState().warnedShadowedTierKeys
  for (const key of order.shadowed) {
    if (warnedShadowedTierKeys.has(key)) continue
    warnedShadowedTierKeys.add(key)
    logForDebugging(
      order.shadowedBy === 'seat'
        ? `${key} in user settings ignored: your organization's plan seats ${order.outermost.join(', ')} here, so neither tier key is yours to set`
        : `${key} in user settings ignored: set by managed policy (this machine has managed settings, so both tier keys are the policy's)`,
    )
  }
  const tierLists = {
    prependPlugins: { ids: order.prepend, from: order.from.prepend },
    appendPlugins: { ids: order.append, from: order.from.append },
  }
  const foldedManaged = new Set(
    [...(managedIds ?? [])].map(foldCanonicalSourceId),
  )
  for (const [key, { ids, from }] of Object.entries(tierLists)) {
    if (from !== 'none') {
      logForDebugging(
        `${key} from ${from === 'policy' ? 'managed policy' : 'user settings'}: ${ids.join(', ') || '(none)'}`,
      )
    }
    for (const id of ids) {
      if (order.outermost.includes(id)) continue
      const isManaged = foldedManaged.has(id)
      if (from === 'user' && isManaged) {
        logForDebugging(
          `${key} in user settings names ${id}, a managed plugin; ignored: a user key seats only the person's own plugins`,
          { level: 'warn' },
        )
        continue
      }
      if (
        !(
          (from === 'user' || isManaged) &&
          !isBuiltinPluginId(id) &&
          plugins.some(
            plugin =>
              foldCanonicalSourceId(plugin.source ?? plugin.name) === id,
          )
        )
      ) {
        logForDebugging(
          `${key} names ${id}, which is not an enabled ${from === 'user' ? '' : 'managed '}plugin with a hooks module; skipped`,
        )
      }
    }
  }
  const rankOf = (plugin: FunctionHookPlugin): number =>
    computePluginHookOrderRank(plugin.source ?? plugin.name, managedIds, order)
  return plugins
    .toSorted((a, b) => rankOf(a) - rankOf(b))
    .map(plugin => ({
      ...plugin,
      tier: computePluginHookTier(
        plugin.source ?? plugin.name,
        managedIds,
        order,
      ),
    }))
}

/**
 * Convert plugin hooks configuration to native matchers with plugin context
 */
function convertPluginHooksToMatchers(
  plugin: LoadedPlugin,
): Record<HookEvent, PluginHookMatcher[]> {
  const pluginMatchers: Record<HookEvent, PluginHookMatcher[]> = {
    PreToolUse: [],
    PostToolUse: [],
    PostToolUseFailure: [],
    PostToolBatch: [],
    PermissionDenied: [],
    Notification: [],
    UserPromptSubmit: [],
    UserPromptExpansion: [],
    SessionStart: [],
    SessionEnd: [],
    Stop: [],
    StopFailure: [],
    SubagentStart: [],
    SubagentStop: [],
    PreCompact: [],
    PostCompact: [],
    PreModelSwitch: [],
    PostModelSwitch: [],
    PermissionRequest: [],
    Setup: [],
    TeammateIdle: [],
    TaskCreated: [],
    TaskCompleted: [],
    Elicitation: [],
    ElicitationResult: [],
    ConfigChange: [],
    WorktreeCreate: [],
    WorktreeRemove: [],
    InstructionsLoaded: [],
    CwdChanged: [],
    FileChanged: [],
    DirectoryAdded: [],
    MessageDisplay: [],
    PreSkillShellCommand: [],
    Interrupt: [],
  }

  if (!plugin.hooksConfig) {
    return pluginMatchers
  }

  // Process each hook event - pass through all hook types with plugin context
  for (const [event, matchers] of Object.entries(plugin.hooksConfig)) {
    const hookEvent = event as HookEvent
    if (!pluginMatchers[hookEvent]) {
      continue
    }

    for (const matcher of matchers ?? []) {
      if (matcher.hooks.length > 0) {
        pluginMatchers[hookEvent].push({
          matcher: matcher.matcher,
          hooks: matcher.hooks,
          pluginRoot: plugin.path,
          pluginName: plugin.name,
          pluginId: plugin.source,
        })
      }
    }
  }

  return pluginMatchers
}

export function getPluginHookRegistration(): PluginHookRegistration {
  return hostPluginHooksState().pluginHookRegistration
}

async function registerPluginHooksOnce(): Promise<void> {
  const { enabled } = await loadAllPluginsCacheOnly()
  const allPluginHooks: Record<HookEvent, PluginHookMatcher[]> = {
    PreToolUse: [],
    PostToolUse: [],
    PostToolUseFailure: [],
    PostToolBatch: [],
    PermissionDenied: [],
    Notification: [],
    UserPromptSubmit: [],
    UserPromptExpansion: [],
    SessionStart: [],
    SessionEnd: [],
    Stop: [],
    StopFailure: [],
    SubagentStart: [],
    SubagentStop: [],
    PreCompact: [],
    PostCompact: [],
    PreModelSwitch: [],
    PostModelSwitch: [],
    PermissionRequest: [],
    Setup: [],
    TeammateIdle: [],
    TaskCreated: [],
    TaskCompleted: [],
    Elicitation: [],
    ElicitationResult: [],
    ConfigChange: [],
    WorktreeCreate: [],
    WorktreeRemove: [],
    InstructionsLoaded: [],
    CwdChanged: [],
    FileChanged: [],
    DirectoryAdded: [],
    MessageDisplay: [],
    PreSkillShellCommand: [],
    Interrupt: [],
  }

  // Process each enabled plugin
  for (const plugin of enabled) {
    if (!plugin.hooksConfig) {
      continue
    }

    logForDebugging(`Loading hooks from plugin: ${plugin.name}`)
    const pluginMatchers = convertPluginHooksToMatchers(plugin)

    // Merge plugin hooks into the main collection
    for (const event of Object.keys(pluginMatchers) as HookEvent[]) {
      allPluginHooks[event].push(...pluginMatchers[event])
    }
  }

  // #205 (2.1.336): Prepare both classic command hooks AND function-hook modules
  // BEFORE swapping `STATE.registeredHooks`, so a concurrent `/reload-plugins`
  // or partial error never drops active plugin hooks.
  const seenHookSources = new Set<string>()
  const dedupedBuiltinHookPlugins: FunctionHookPlugin[] = []
  for (const builtinPlugin of listBuiltinFunctionHookPlugins()) {
    const key = foldCanonicalSourceId(
      builtinPlugin.source ?? builtinPlugin.name,
    )
    if (seenHookSources.has(key)) continue
    seenHookSources.add(key)
    dedupedBuiltinHookPlugins.push(builtinPlugin)
  }
  const installedHookPlugins: FunctionHookPlugin[] = []
  for (const plugin of enabled) {
    const key = foldCanonicalSourceId(plugin.source)
    if (
      plugin.isBuiltin === true ||
      isBuiltinPluginId(key) ||
      plugin.path === BUILTIN_MARKETPLACE_NAME ||
      seenHookSources.has(key)
    ) {
      continue
    }
    seenHookSources.add(key)
    installedHookPlugins.push({
      name: plugin.name,
      path: plugin.path,
      source: plugin.source,
      // densable `Gue` — user-installed copy (`link !== undefined`).
      link: plugin.source,
      tier: 'user' as const,
    })
  }
  // densable `YNo(),Ejo(ve)` then `aF()` — seat managed plugins before the
  // managed-id filter so vouched ids survive into the hook tier.
  seatManagedPlugins(enabled)
  const managedIds = getManagedEnabledPluginIds()
  const tierOrder = resolvePluginHookTierOrder()
  const orderedFunctionHooks = orderFunctionHookModules(
    [...dedupedBuiltinHookPlugins, ...installedHookPlugins],
    managedIds,
    tierOrder,
  )
  // Load function-hook modules first; only after modules are ready do we
  // atomically swap classic plugin hooks in a single synchronous turn.
  await loadFunctionHooksModules(orderedFunctionHooks)
  clearRegisteredPluginHooks()
  registerHookCallbacks(allPluginHooks)
  try {
    await runEngineCreateFold()
  } catch (err) {
    logForDebugging(
      `engine.create failed: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }
  try {
    // densable Kpn.get()?.() after hook swap (jt path).
    const { leftoverDevModsCatchUpSlot } = await import('./pluginDevMods.js')
    leftoverDevModsCatchUpSlot()?.()
  } catch {
    // densable Kpn optional when plugin_dev_mods host is absent
  }

  const totalHooks = Object.values(allPluginHooks).reduce(
    (sum, matchers) => sum + matchers.reduce((s, m) => s + m.hooks.length, 0),
    0,
  )
  logForDebugging(
    `Registered ${totalHooks} hooks from ${enabled.length} plugins`,
  )
}

/**
 * Load and register hooks from all enabled plugins.
 * Tracks gold-i `hookRegistrationInFlight` / `hookRegistrationFailed` on the
 * existing registration object so Osn/Lsn can await and retry once.
 */
function createLoadPluginHooks(): CachedPluginHooksFn {
  const fn = (): Promise<void> => {
    const state = hostPluginHooksState()
    if (state.hooksCache.has(undefined)) {
      return state.hooksCache.get(undefined)!
    }
    // densable YNo — install $.tool.register HTTP registrar once plugins load.
    ensurePluginToolRegistrarInstalled()
    const reg = state.pluginHookRegistration
    const prevRebuild = state.atomicRebuildTail.catch(() => {})
    const flight = prevRebuild
      .then(() => registerPluginHooksOnce())
      .then(() => {
        reg.hookRegistrationFailed = false
      })
      .catch((err: unknown) => {
        reg.hookRegistrationFailed = true
        throw err
      })
      .finally(() => {
        if (reg.hookRegistrationInFlight === flight) {
          reg.hookRegistrationInFlight = undefined
        }
      })
    state.atomicRebuildTail = flight.catch(() => {})
    reg.hookRegistration = flight
    reg.hookRegistrationInFlight = flight
    state.hooksCache.set(undefined, flight)
    return flight
  }
  Object.defineProperty(fn, 'cache', {
    get(): Map<unknown, Promise<void>> {
      return hostPluginHooksState().hooksCache
    },
    configurable: true,
    enumerable: true,
  })
  return fn as unknown as CachedPluginHooksFn
}

export const loadPluginHooks: CachedPluginHooksFn = createLoadPluginHooks()

export function resetPluginHookRegistrationForTests(): void {
  const state = hostPluginHooksState()
  state.pluginHookRegistration.hookRegistration = undefined
  state.pluginHookRegistration.hookRegistrationInFlight = undefined
  state.pluginHookRegistration.hookRegistrationFailed = false
  state.pluginHookRegistration.hookRegistrationRetried = false
  state.pluginHookRegistration.hookRegistrationArgs = undefined
  state.warnedShadowedTierKeys.clear()
  loadPluginHooks.cache?.clear?.()
}

export function clearPluginHookCache(): void {
  // Only invalidate the memoize — do NOT wipe STATE.registeredHooks here.
  // Wiping here left plugin hooks dead between clearAllCaches() and the next
  // loadPluginHooks() call, which for Stop hooks might never happen
  // (gh-29767). The clear now lives inside loadPluginHooks() as an atomic
  // clear-then-register, so old hooks stay valid until the fresh load swaps
  // them out.
  loadPluginHooks.cache?.clear?.()
}

/**
 * Remove hooks from plugins no longer in the enabled set, without adding
 * hooks from newly-enabled plugins. Called from clearAllCaches() so
 * uninstalled/disabled plugins stop firing hooks immediately (gh-36995),
 * while newly-enabled plugins wait for /reload-plugins — consistent with
 * how commands/agents/MCP behave.
 *
 * The full swap (clear + register all) still happens via loadPluginHooks(),
 * which /reload-plugins awaits.
 */
export async function pruneRemovedPluginHooks(): Promise<void> {
  // Early return when nothing to prune — avoids seeding the loadAllPluginsCacheOnly
  // memoize in test/preload.ts beforeEach (which clears registeredHooks).
  if (!getRegisteredHooks()) return
  const { enabled } = await loadAllPluginsCacheOnly()
  const enabledRoots = new Set(enabled.map(p => p.path))

  // Re-read after the await: a concurrent loadPluginHooks() (hot-reload)
  // could have swapped STATE.registeredHooks during the gap. Holding the
  // pre-await reference would compute survivors from stale data.
  const current = getRegisteredHooks()
  if (!current) return

  // Collect plugin hooks whose pluginRoot is still enabled, then swap via
  // the existing clear+register pair (same atomic-pair pattern as
  // loadPluginHooks above). Callback hooks are preserved by
  // clearRegisteredPluginHooks; we only need to re-register survivors.
  const survivors: Partial<Record<HookEvent, PluginHookMatcher[]>> = {}
  for (const [event, matchers] of Object.entries(current)) {
    const kept = (matchers ?? []).filter(
      (m): m is PluginHookMatcher =>
        'pluginRoot' in m && enabledRoots.has(m.pluginRoot),
    )
    if (kept.length > 0) survivors[event as HookEvent] = kept
  }

  clearRegisteredPluginHooks()
  registerHookCallbacks(survivors)
}

/**
 * Reset hot reload subscription state. Only for testing.
 */
export function resetHotReloadState(): void {
  const state = hostPluginHooksState()
  state.unsubscribeHotReload?.()
  state.unsubscribeHotReload = null
  state.hotReloadSubscribed = false
  state.lastPluginSettingsSnapshot = undefined
  state.lastPluginTierSnapshot = undefined
  state.warnedShadowedTierKeys.clear()
}

/**
 * Build a stable string snapshot of the settings that feed into
 * `loadAllPluginsCacheOnly()` for change detection. Sorts keys so comparison is
 * deterministic regardless of insertion order.
 *
 * Hashes FOUR fields — not just enabledPlugins — because the memoized
 * loadAllPluginsCacheOnly() also reads strictKnownMarketplaces, blockedMarketplaces
 * (pluginLoader.ts:1933 via getBlockedMarketplaces), and
 * extraKnownMarketplaces. If remote managed settings set only one of
 * these (no enabledPlugins), a snapshot keyed only on enabledPlugins
 * would never diff, the listener would skip, and the memoized result
 * would retain the pre-remote marketplace allow/blocklist.
 * See #23085 / #23152 poisoned-cache discussion (Slack C09N89L3VNJ).
 */
// Exported for testing — the listener at setupPluginHookHotReload uses this
// for change detection; tests verify it diffs on the fields that matter.
export function getPluginAffectingSettingsSnapshot(): string {
  const merged = getSettings_DEPRECATED()
  const policy = getSettingsForSource('policySettings')
  const tierOrder = resolvePluginHookTierOrder()
  // Key-sort the two Record fields so insertion order doesn't flap the hash.
  // Array fields (strictKnownMarketplaces, blockedMarketplaces) have
  // schema-stable order.
  const sortKeys = <T extends Record<string, unknown>>(o: T | undefined) =>
    o ? Object.fromEntries(Object.entries(o).sort()) : {}
  return jsonStringify({
    enabledPlugins: sortKeys(merged.enabledPlugins),
    extraKnownMarketplaces: sortKeys(merged.extraKnownMarketplaces),
    strictKnownMarketplaces: policy?.strictKnownMarketplaces ?? [],
    blockedMarketplaces: policy?.blockedMarketplaces ?? [],
    prependPlugins: tierOrder.prepend,
    appendPlugins: tierOrder.append,
    outermost: tierOrder.outermost,
  })
}

/**
 * Set up hot reload for plugin hooks when remote settings change.
 * When policySettings changes (e.g., from remote managed settings),
 * compares the plugin-affecting settings snapshot and only reloads if it
 * actually changed.
 */
export function setupPluginHookHotReload(): void {
  const state = hostPluginHooksState()
  if (state.hotReloadSubscribed) {
    return
  }
  state.hotReloadSubscribed = true

  // Capture the initial snapshot so the first policySettings change can compare
  state.lastPluginSettingsSnapshot = getPluginAffectingSettingsSnapshot()
  state.lastPluginTierSnapshot = jsonStringify(resolvePluginHookTierOrder())

  const currentSession = getBootstrapSession()
  const sessionRef = new WeakRef(currentSession.root ?? currentSession)
  const stateRef = new WeakRef(state)
  let unsubscribe: (() => void) | null = null
  unsubscribe = settingsChangeDetector.subscribe(source => {
    const targetSession = sessionRef.deref()
    if (!targetSession) {
      unsubscribe?.()
      const currentState = stateRef.deref()
      if (currentState) {
        currentState.hotReloadSubscribed = false
        if (currentState.unsubscribeHotReload === unsubscribe) {
          currentState.unsubscribeHotReload = null
        }
      }
      return
    }
    runWithSession(targetSession, () => {
      const activeState = hostPluginHooksState()
      const newTierSnapshot = jsonStringify(resolvePluginHookTierOrder())
      const tierChanged = newTierSnapshot !== activeState.lastPluginTierSnapshot
      if (
        source === 'policySettings' ||
        (source === 'userSettings' && tierChanged)
      ) {
        const newSnapshot = getPluginAffectingSettingsSnapshot()
        if (newSnapshot === activeState.lastPluginSettingsSnapshot) {
          logForDebugging(
            'Plugin hooks: skipping reload, plugin-affecting settings unchanged',
          )
          return
        }

        activeState.lastPluginSettingsSnapshot = newSnapshot
        activeState.lastPluginTierSnapshot = newTierSnapshot
        logForDebugging(
          'Plugin hooks: reloading due to plugin-affecting settings change',
        )

        // Clear all plugin-related caches
        clearPluginCache('loadPluginHooks: plugin-affecting settings changed')
        clearPluginHookCache()

        // Reload hooks (fire-and-forget, don't block)
        // Official 2.1.334 (#431): after late-loaded plugin hooks finish
        // registering, run SessionStart hooks for newly loaded plugins so they
        // are not skipped in terminal/background sessions.
        void loadPluginHooks().then(() => {
          try {
            const { runLateLoadedPluginSessionStartHooks } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('../hooks/hookSessionAndPromptEvents.js') as typeof import('../hooks/hookSessionAndPromptEvents.js')
            void runLateLoadedPluginSessionStartHooks()
          } catch {
            // ignore if hook runner unavailable
          }
        })
      }
    })
  })
  state.unsubscribeHotReload = unsubscribe
}
