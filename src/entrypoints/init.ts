import { profileCheckpoint } from '../utils/startupProfiler.js'
import '../bootstrap/state.js'
import '../utils/config.js'
import type { Attributes, MetricOptions } from '@opentelemetry/api'
import { getIsNonInteractiveSession } from 'src/bootstrap/state.js'
import type { AttributedCounter } from '../bootstrap/state.js'
import {
  getSessionCounter,
  onSessionSwitch,
  setMeter,
  updateLastInteractionTime,
} from '../bootstrap/state.js'
import { shutdownLspServerManager } from '../services/lsp/manager.js'
import { populateOAuthAccountInfoIfNeeded } from '../services/oauth/client.js'
import {
  initializePolicyLimitsLoadingPromise,
  isPolicyLimitsEligible,
  waitForPolicyLimitsToLoad,
} from '../services/policyLimits/index.js'
import {
  getRemoteSettingsLoadStatus,
  loadRemoteSettingsFromOverrideFile,
  onRemoteSettingsLoadStatusChanged,
} from '../utils/settings/remoteSettingsState.js'
import { preconnectAnthropicApi } from '../utils/apiPreconnect.js'
import { applyExtraCACertsFromConfig } from '../utils/caCertsConfig.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { latchScriptCaps } from '../utils/scriptCaps.js'
import { applyHostCredsFromFileIfManaged } from '../utils/hostCredsFile.js'
import {
  enableConfigs,
  getUnparseableConfigAdvice,
  recordFirstStartTime,
  refreshGlobalConfigFromStorage,
  reloadThroughStorageOnce,
  warnIfTwoConfigFilesExist,
} from '../utils/config.js'
import { getGlobalClaudeFile } from '../utils/env.js'
import { logForDebugging } from '../utils/debug.js'
import { logError } from '../utils/log.js'
import { detectCurrentRepository } from '../utils/detectRepository.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import { initJetBrainsDetection } from '../utils/envDynamic.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { ConfigParseError, errorMessage } from '../utils/errors.js'
// showInvalidConfigDialog is dynamically imported in the error path to avoid loading React at init
import {
  gracefulShutdownSync,
  isShuttingDown,
  setupGracefulShutdown,
} from '../utils/gracefulShutdown.js'
import {
  applyConfigEnvironmentVariables,
  applySafeConfigEnvironmentVariables,
} from '../utils/managedEnv.js'
import { getPreSettingsEnvSnapshot } from '../utils/teleport/seedGitEnvSnapshot.js'
import { configureGlobalMTLS } from '../utils/mtls.js'
import {
  ensureScratchpadDir,
  isScratchpadEnabled,
} from '../utils/permissions/filesystem.js'
// initializeTelemetry is loaded lazily via import() in setMeterState() to defer
// ~400KB of OpenTelemetry + protobuf modules until telemetry is actually initialized.
// gRPC exporters (~700KB via @grpc/grpc-js) are further lazy-loaded within instrumentation.ts.
import {
  configureGlobalAgents,
  repairBareProxySchemeAtStartup,
} from '../utils/proxy.js'
import { isBetaTracingEnabled } from '../utils/telemetry/betaSessionTracing.js'
import {
  getVcsRepositoryTelemetryAttributes,
  resolveVcsRepositoryAttributesForCwd,
  shouldIncludeRepositoryMetrics,
} from '../utils/telemetry/vcsRepositoryAttributes.js'
import { getTelemetryAttributes } from '../utils/telemetryAttributes.js'
import { isSpareParked } from '../cli/spareClaim.js'
import { getCwd } from '../utils/cwd.js'
import {
  buildWindowsStartupProbePlan,
  setShellIfWindows,
  setShellIfWindowsFastPath,
} from '../utils/windowsPaths.js'
import { initSentry } from '../utils/sentry.js'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'
import { initUser } from '../utils/user.js'
import { initLangfuse, shutdownLangfuse } from '../services/langfuse/index.js'
import {
  isReduceMotionActive,
  registerSystemThemeMirror,
  setAppCallbacks,
  setSpinnerReducedMotionGetter,
  setThemeConfigCallbacks,
} from '@anthropic/ink'
import { stopCapturingEarlyInput } from '../utils/earlyInput.js'
import { registerDefaultInkHostAdapter } from '../utils/inkRoot.js'
import { setCachedSystemTheme } from '../utils/systemTheme.js'
import { getThemeSetting, saveThemeSetting } from '../utils/themeSetting.js'

import {
  isTelemetryEnvEnabled,
  isRemoteEnvEnabled,
} from '../utils/residualFinalEnvGates.js'
// densable Ns()=Ht.of(U().host) and gbo k("tengu_event_loop_stall",!1) live
// inside Ink. Do not bind host or GB after load.

// Ink owns the OSC 11 cache. Mirror it into src across all hosts so
// resolveThemeSetting('auto') sees the same value ThemeProvider paints.
registerSystemThemeMirror(setCachedSystemTheme)
// Eagerly register GrowthBook, screen-reader, and tmux control-mode host
// callbacks so early Ink renders (before createRoot() runs) observe live gates.
registerDefaultInkHostAdapter()

// initialize1PEventLogging is dynamically imported to defer OpenTelemetry sdk-logs/resources

type HostMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerHost<Args extends unknown[], Result, Key = Args[0]>(
  fn: (...args: Args) => Result,
  resolver?: (...args: Args) => Key,
): HostMemoized<Args, Result> {
  const slot = new HostSlot<{ cache: Map<unknown, Result> }>(() => ({
    cache: new Map<unknown, Result>(),
  }))
  const memoized = (...args: Args): Result => {
    const key = resolver ? resolver(...args) : args[0]
    const cache = slot.of(getBootstrapSessionHost()).cache
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSessionHost()).cache,
    set: (next: Map<unknown, Result>) => {
      slot.of(getBootstrapSessionHost()).cache = next
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as HostMemoized<Args, Result>
}

// Host-scoped telemetry initialization state (official 2.1.331 HostSlot)
type InitTelemetryHostState = {
  telemetryInitialized: boolean
  sessionCountRecorded: boolean
  // Official 2.1.326 (#333): Cowork cloud sessions hold org OTel export
  // (and `claude_code.session.count`) until the first turn arrives.
  deferredTelemetryPending: boolean
  firstTurnTelemetryReleased: boolean
  remoteManagedSettingsLoadPromise: Promise<void> | null
  pendingTelemetryInitPromise: Promise<void> | null
  telemetryInitializerHookForTesting: (() => Promise<void>) | null
}

const initTelemetryHostSlot = new HostSlot<InitTelemetryHostState>(() => ({
  telemetryInitialized: false,
  sessionCountRecorded: false,
  deferredTelemetryPending: false,
  firstTurnTelemetryReleased: false,
  remoteManagedSettingsLoadPromise: null,
  pendingTelemetryInitPromise: null,
  telemetryInitializerHookForTesting: null,
}))

function getInitTelemetryHostState(): InitTelemetryHostState {
  return initTelemetryHostSlot.of(getBootstrapSessionHost())
}

/** Official 2.1.328 `QDe` bounded remote-settings wait timeout before telemetry init. */
export const REMOTE_SETTINGS_TELEMETRY_WAIT_TIMEOUT_MS = 10_000

const PROXY_ENV_KEYS = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
] as const

const TELEMETRY_TRANSPORT_ENV_KEYS = [
  'NODE_EXTRA_CA_CERTS',
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'no_proxy',
  'NO_PROXY',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
] as const

/**
 * Official 2.1.328 `Xw` (`chunk@302699776.js@14585`): structured error raised
 * when an HTTP/HTTPS proxy environment variable contains a malformed URL.
 */
export class ProxyConfigError extends Error {
  readonly source: string
  readonly rawValue: string

  constructor(message: string, source = 'HTTP_PROXY', rawValue = '') {
    super(message)
    this.name = 'ProxyConfigError'
    this.source = source
    this.rawValue = rawValue
  }
}

/** Official `dD(e)` (`chunk@284851610.js@209051`): find first configured proxy env entry. */
export function getConfiguredProxyEnvEntry(
  env: NodeJS.ProcessEnv = process.env,
): { source: string; value: string } | undefined {
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]
    if (value) {
      return { source: key, value }
    }
  }
  return undefined
}

/** Official `cD(e)` (`chunk@284851610.js@209051`): parse proxy URL and require non-empty host. */
export function parseValidProxyUrl(value: string): URL | undefined {
  try {
    const parsed = new URL(value)
    return parsed.host ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Official `jFn(source, value)` (`chunk@284851610.js@209051`). */
export function formatInvalidProxyUrlMessage(
  source: string,
  value: string,
): string {
  const sanitized = value.replace(/\p{Cc}/gu, '')
  return `Invalid proxy URL in ${source}: "${sanitized}" cannot be parsed as a URL.\nProxy settings must be a complete URL including the scheme, e.g. "http://proxy.example.com:8080".\nFix or unset ${source} and restart Claude Code.`
}

/**
 * Official `chunk@302699776.js@14585`: validate configured HTTP/HTTPS proxy URL
 * before `configureGlobalAgents()` initializes global HTTP dispatchers.
 */
export function validateStartupProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const entry = getConfiguredProxyEnvEntry(env)
  if (entry && !parseValidProxyUrl(entry.value)) {
    throw new ProxyConfigError(
      formatInvalidProxyUrlMessage(entry.source, entry.value),
      entry.source,
      entry.value,
    )
  }
}

/** Register an in-flight remote managed settings fetch promise for `initializeTelemetryAfterTrust()`. */
export function registerRemoteManagedSettingsLoadPromise(
  promise: Promise<void> | null,
): void {
  getInitTelemetryHostState().remoteManagedSettingsLoadPromise = promise
}

export function getPendingTelemetryInitPromiseForTesting(): Promise<void> | null {
  return getInitTelemetryHostState().pendingTelemetryInitPromise
}

export function setTelemetryInitializerForTesting(
  fn: (() => Promise<void>) | null,
): void {
  getInitTelemetryHostState().telemetryInitializerHookForTesting = fn
}

const COWORK_CLOUD_ENTRYPOINTS = new Set([
  'remote_cowork',
  'remote_cowork_trigger',
])

/** Official 2.1.326 (#333, `fNn`/`nkr`): true for Cowork cloud sessions. */
export function isCoworkCloudEntrypoint(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const ep = env.CLAUDE_CODE_ENTRYPOINT
  return ep !== undefined && COWORK_CLOUD_ENTRYPOINTS.has(ep)
}

/**
 * Official 2.1.326 (#333): Cowork cloud sessions defer OpenTelemetry export
 * initialization (and `claude_code.session.count`) until the first user turn
 * unless `CLAUDE_CODE_DISABLE_STARTUP_WORK_GATE` or beta tracing is enabled.
 */
export function shouldDeferTelemetryUntilFirstTurn(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (getInitTelemetryHostState().firstTurnTelemetryReleased) return false
  if (isEnvTruthy(env.CLAUDE_CODE_DISABLE_STARTUP_WORK_GATE)) return false
  if (isBetaTracingEnabled()) return false
  return isCoworkCloudEntrypoint(env)
}

/**
 * Official 2.1.326 (#333): Release deferred Cowork cloud OpenTelemetry
 * initialization when the first turn starts. Sessions that exit without
 * ever receiving a turn never initialize OTel or emit `claude_code.session.count`.
 */
export function releaseDeferredTelemetryForFirstTurn(): boolean {
  const hostState = getInitTelemetryHostState()
  hostState.firstTurnTelemetryReleased = true
  if (!hostState.deferredTelemetryPending) {
    return false
  }
  hostState.deferredTelemetryPending = false
  logForDebugging(
    '[3P telemetry] First turn started — releasing deferred Cowork cloud telemetry init',
  )
  void doInitializeTelemetry().catch(error => {
    logForDebugging(
      `[3P telemetry] Deferred telemetry init failed: ${errorMessage(error)}`,
      { level: 'error' },
    )
  })
  return true
}

export function isTelemetryDeferredForFirstTurn(): boolean {
  return getInitTelemetryHostState().deferredTelemetryPending
}

/**
 * Official 2.1.319 (#1759): record `claude_code.session.count` at most once per
 * host. Parked `--await-claim` / `prewarm()` processes defer this until
 * `claim_session` binds the spare to a real session.
 */
export function recordSessionCountMetricOnce(): boolean {
  const hostState = getInitTelemetryHostState()
  if (hostState.sessionCountRecorded) {
    return false
  }
  const counter = getSessionCounter()
  if (!counter) {
    return false
  }
  hostState.sessionCountRecorded = true
  counter.add(1)
  return true
}

/** Test-only helper for `#1759`, `#333`, and remote-settings telemetry init tests. */
export function resetSessionCountMetricForTesting(): void {
  const hostState = getInitTelemetryHostState()
  hostState.sessionCountRecorded = false
  hostState.deferredTelemetryPending = false
  hostState.firstTurnTelemetryReleased = false
  hostState.telemetryInitialized = false
  hostState.remoteManagedSettingsLoadPromise = null
  hostState.pendingTelemetryInitPromise = null
  hostState.telemetryInitializerHookForTesting = null
}

export const init = memoizePerHost(async (): Promise<void> => {
  const initStartTime = Date.now()
  logForDiagnosticsNoPII('info', 'init_started')
  profileCheckpoint('init_function_start')
  try {
    const { consumeGcTimerForThisProcessEnv } = await import(
      '../utils/cliRelaunch.js'
    )
    consumeGcTimerForThisProcessEnv()
  } catch {
    // optional startup cleanup
  }

  // Validate configs are valid and enable configuration system
  try {
    const configsStart = Date.now()
    enableConfigs()
    // Official 2.1.319 (#1738): warn on stderr when both legacy .config.json
    // and primary .claude.json exist so the legacy file doesn't silently hide config.
    warnIfTwoConfigFilesExist({ version: MACRO.VERSION })
    try {
      const { leftoverQrrInstallClientData } = await import(
        '../utils/collapseReadSearch.js'
      )
      leftoverQrrInstallClientData()
    } catch {
      // isolation — optional
    }
    const { loadCustomThemes, resolveCustomThemeSetting } = await import(
      'src/utils/customThemes.js'
    )
    const { setCustomThemeOverrides } = await import('src/utils/theme.js')
    // densable I8r — commit user theme cache before first d$e / ThemeProvider.
    await loadCustomThemes()
    setThemeConfigCallbacks({
      loadTheme: () => getThemeSetting(),
      saveTheme: saveThemeSetting,
      // Mirror resolved overrides into the src-side getTheme() state — Ink's
      // ThemeProvider only writes its own copy (no ink→src import, Ym), but
      // src components calling getTheme() directly must see them too.
      resolveCustomTheme: setting => {
        const resolved = resolveCustomThemeSetting(setting)
        setCustomThemeOverrides(resolved.overrides)
        return resolved
      },
    })
    setCustomThemeOverrides(
      resolveCustomThemeSetting(getThemeSetting()).overrides,
    )
    // densable Ym → Ink hasReleasedTerminal (no ink→src import).
    // densable handleSetRawMode calls M6() directly. Ink cannot import src,
    // so the same stop is the callback it already invokes.
    setAppCallbacks({
      updateLastInteractionTime,
      stopCapturingEarlyInput,
      logError,
      logForDebugging: (message, opts) =>
        logForDebugging(
          message,
          opts?.level
            ? {
                level: opts.level as
                  | 'verbose'
                  | 'debug'
                  | 'info'
                  | 'warn'
                  | 'error',
              }
            : undefined,
        ),
      isShutdownCommitted: isShuttingDown,
    })
    // densable Ws `Em(Ko(cr))` — LoadingState spinner honors prefersReducedMotion + OS Reduce Motion.
    const { getInitialSettings } = await import('../utils/settings/settings.js')
    setSpinnerReducedMotionGetter(() =>
      isReduceMotionActive(getInitialSettings().prefersReducedMotion),
    )
    logForDiagnosticsNoPII('info', 'init_configs_enabled', {
      duration_ms: Date.now() - configsStart,
    })
    profileCheckpoint('init_configs_enabled')

    // Official densable 2.1.248 init b(): when D() && backend —
    // Npn(seedUserSettings) at configs enable; early _Ke; later $pn after safe env.
    // Pin is set in cli.tsx via pinStorageV5; getPinnedStorageV5() is the wire.
    {
      const { getPinnedStorageV5, isHoverRestOn } = await import(
        '../utils/storageV5/index.js'
      )
      const pinned = getPinnedStorageV5()
      if (isHoverRestOn() && pinned !== undefined) {
        // Official #1662: settle owed global-config reload through StorageV5 once pinned.
        await reloadThroughStorageOnce(() =>
          refreshGlobalConfigFromStorage(pinned),
        )
        const { getSettingsOwner } = await import(
          '../utils/settings/settingsCache.js'
        )
        const { seedUserSettings } = await import(
          '../utils/settings/settingsPrimer.js'
        )
        await seedUserSettings(pinned, getSettingsOwner())
      }
    }

    // Capture pre-settings env snapshot before managed env vars are applied
    // so hardened git seed drift checks see the true startup environment.
    getPreSettingsEnvSnapshot()

    // Apply only safe environment variables before trust dialog
    // Full environment variables are applied after trust is established
    const envVarsStart = Date.now()
    applySafeConfigEnvironmentVariables()

    // Official 2.1.327 (#400): repair bare host:port HTTPS_PROXY / https_proxy
    // immediately after safe config env vars are applied and before
    // configureGlobalAgents() initializes HTTP/HTTPS agents.
    repairBareProxySchemeAtStartup({
      hasProxyAuthHelper: Boolean(getInitialSettings()?.proxyAuthHelper),
    })

    // Official 2.1.321 (#1940): migrate saved `claude-fable-5-1` user pick to `fable`.
    try {
      const { migrateFable51ToFable } = await import(
        '../migrations/migrateFable51ToFable.js'
      )
      migrateFable51ToFable()
    } catch {
      // migration is best-effort
    }

    // Official mLp: host-managed desktop creds file → process.env before TLS.
    await applyHostCredsFromFileIfManaged()

    // Apply NODE_EXTRA_CA_CERTS from settings.json to process.env early,
    // before any TLS connections. Bun caches the TLS cert store at boot
    // via BoringSSL, so this must happen before the first TLS handshake.
    applyExtraCACertsFromConfig()

    logForDiagnosticsNoPII('info', 'init_safe_env_vars_applied', {
      duration_ms: Date.now() - envVarsStart,
    })
    profileCheckpoint('init_safe_env_vars_applied')

    // Official `$pn(i, ra())` @191443858 — settingsPrime after safe env vars.
    {
      const { getPinnedStorageV5 } = await import('../utils/storageV5/index.js')
      const { getSettingsOwner } = await import(
        '../utils/settings/settingsCache.js'
      )
      const { settingsPrime } = await import(
        '../utils/settings/settingsPrimer.js'
      )
      await settingsPrime(getPinnedStorageV5(), getSettingsOwner())
    }

    // Make sure things get flushed on exit
    setupGracefulShutdown()
    // Official 2.1.337 `Oe()` (`chunk-mxtn9y3z.js`): latch CLAUDE_CODE_SCRIPT_CAPS
    // at startup before any subprocess or tool can mutate environment variables.
    latchScriptCaps()
    // Official 2.1.337 `chunk-2qfqm5kw.js@33770`: honor local remote settings
    // override file (`CLAUDE_CODE_REMOTE_SETTINGS_PATH`) or mock mode at startup.
    loadRemoteSettingsFromOverrideFile()
    profileCheckpoint('init_after_graceful_shutdown')

    // densable Ku() — verify temp directory volume has space at startup.
    const { ensureClaudeTempDir } = await import('../utils/tempDir.js')
    ensureClaudeTempDir()

    // Initialize 1P event logging (no security concerns, but deferred to avoid
    // loading OpenTelemetry sdk-logs at startup). growthbook.js is already in
    // the module cache by this point (firstPartyEventLogger imports it), so the
    // second dynamic import adds no load cost.
    void Promise.all([
      import('../services/analytics/firstPartyEventLogger.js'),
      import('../services/analytics/growthbook.js'),
    ]).then(([fp, gb]) => {
      fp.initialize1PEventLogging()
      // Rebuild the logger provider if tengu_1p_event_batch_config changes
      // mid-session. Change detection (isEqual) is inside the handler so
      // unchanged refreshes are no-ops.
      gb.onGrowthBookRefresh(() => {
        void fp.reinitialize1PEventLoggingIfConfigChanged()
      })
    })
    profileCheckpoint('init_after_1p_event_logging')

    // Start balance polling (no-op unless a provider is configured via env).
    void import('../services/providerUsage/balance/poller.js').then(m =>
      m.startBalancePolling(),
    )
    profileCheckpoint('init_after_balance_polling')

    // Populate OAuth account info if it is not already cached in config. This is needed since the
    // OAuth account info may not be populated when logging in through the VSCode extension.
    void populateOAuthAccountInfoIfNeeded()
    profileCheckpoint('init_after_oauth_populate')

    // Initialize JetBrains IDE detection asynchronously (populates cache for later sync access)
    void initJetBrainsDetection()
    profileCheckpoint('init_after_jetbrains_detection')

    // Official 2.1.347 (#573) & 2.1.349 (#409): compute Windows startup probe
    // deferral plan for x64 cold starts and mapped network drive projects.
    const windowsStartupPlan = buildWindowsStartupProbePlan({
      cwd: getCwd(),
    })

    // Detect GitHub repository asynchronously (populates cache for gitDiff PR linking)
    if (windowsStartupPlan.skipSyncNetworkDriveStats) {
      queueMicrotask(() => {
        void detectCurrentRepository()
      })
    } else {
      void detectCurrentRepository()
    }

    if (isPolicyLimitsEligible()) {
      initializePolicyLimitsLoadingPromise()
    }

    // Record the first start time
    recordFirstStartTime()

    // Configure global mTLS settings
    const mtlsStart = Date.now()
    logForDebugging('[init] configureGlobalMTLS starting')
    configureGlobalMTLS()
    logForDiagnosticsNoPII('info', 'init_mtls_configured', {
      duration_ms: Date.now() - mtlsStart,
    })
    logForDebugging('[init] configureGlobalMTLS complete')

    // Official 2.1.328 (`chunk@302699776.js@14585`): validate proxy URL syntax
    // before initializing global HTTP agents so malformed HTTP_PROXY/HTTPS_PROXY
    // fails fast with structured ProxyConfigError.
    validateStartupProxyConfig()

    // Configure global HTTP agents (proxy and/or mTLS)
    const proxyStart = Date.now()
    logForDebugging('[init] configureGlobalAgents starting')
    configureGlobalAgents()
    // Official Lci: load proxyAuthHelper from settings + warm cache (fkn).
    try {
      const { configureProxyAuthHelperFromSettings, prefetchProxyAuthHelper } =
        await import('../utils/proxyAuthHelper.js')
      configureProxyAuthHelperFromSettings()
      prefetchProxyAuthHelper()
    } catch (e) {
      logForDebugging(
        `[init] proxyAuthHelper setup skipped: ${errorMessage(e)}`,
      )
    }
    logForDiagnosticsNoPII('info', 'init_proxy_configured', {
      duration_ms: Date.now() - proxyStart,
    })
    logForDebugging('[init] configureGlobalAgents complete')
    profileCheckpoint('init_network_configured')

    // Initialize Sentry for error reporting (no-op if SENTRY_DSN not set)
    initSentry()

    // Initialize Langfuse tracing (no-op if keys not configured)
    // Pre-warm user email cache so Langfuse traces include userId
    await initUser()
    initLangfuse()
    registerCleanup(shutdownLangfuse)

    // Preconnect to the Anthropic API — overlap TCP+TLS handshake
    // (~100-200ms) with the ~100ms of action-handler work before the API
    // request. After CA certs + proxy agents are configured so the warmed
    // connection uses the right transport. Fire-and-forget; skipped for
    // proxy/mTLS/unix/cloud-provider where the SDK's dispatcher wouldn't
    // reuse the global pool.
    preconnectAnthropicApi()

    // CCR upstreamproxy: start the local CONNECT relay so agent subprocesses
    // can reach org-configured upstreams with credential injection. Gated on
    // CLAUDE_CODE_REMOTE + GrowthBook; fail-open on any error. Lazy import so
    // non-CCR startups don't pay the module load. The getUpstreamProxyEnv
    // function is registered with subprocessEnv.ts so subprocess spawning can
    // inject proxy vars without a static import of the upstreamproxy module.
    // Official REMOTE densable — CCR upstreamproxy only in remote sessions.
    let isRemote = isRemoteEnvEnabled()
    if (isRemote) {
      try {
        const { initUpstreamProxy, getUpstreamProxyEnv } = await import(
          '../upstreamproxy/upstreamproxy.js'
        )
        const { registerUpstreamProxyEnvFn } = await import(
          '../utils/subprocessEnv.js'
        )
        registerUpstreamProxyEnvFn(getUpstreamProxyEnv)
        await initUpstreamProxy()
      } catch (err) {
        logForDebugging(
          `[init] upstreamproxy init failed: ${err instanceof Error ? err.message : String(err)}; continuing without proxy`,
          { level: 'warn' },
        )
      }
    }

    // Set up git-bash if relevant (Gold 334 #80/#264: never let a locked-down
    // Windows shell probe abort init silently with no output; Official 2.1.349
    // #409 / 2.1.347 #573: on Windows x64 cold starts or mapped network drives,
    // use the zero-subprocess fast path synchronously and defer slow PATH/where
    // fallback off the critical startup path).
    try {
      if (windowsStartupPlan.deferSlowGitBashDiscovery) {
        if (!setShellIfWindowsFastPath()) {
          queueMicrotask(() => {
            try {
              setShellIfWindows()
            } catch (err) {
              logForDebugging(
                `[init] deferred setShellIfWindows failed: ${err instanceof Error ? err.message : String(err)}`,
                { level: 'warn' },
              )
            }
          })
        }
      } else {
        setShellIfWindows()
      }
    } catch (err) {
      logForDebugging(
        `[init] setShellIfWindows failed: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }

    // Register LSP manager cleanup (initialization happens in main.tsx after --plugin-dir is processed)
    registerCleanup(shutdownLspServerManager)

    // gh-32730: teams created by subagents (or main agent without
    // explicit TeamDelete) were left on disk forever. Register cleanup
    // for all teams created this session. Lazy import: swarm code is
    // behind feature gate and most sessions never create teams.
    registerCleanup(async () => {
      const { cleanupSessionTeams } = await import(
        '../utils/swarm/teamHelpers.js'
      )
      await cleanupSessionTeams()
    })

    // Initialize scratchpad directory if enabled
    if (isScratchpadEnabled()) {
      const scratchpadStart = Date.now()
      try {
        await ensureScratchpadDir()
        logForDiagnosticsNoPII('info', 'init_scratchpad_created', {
          duration_ms: Date.now() - scratchpadStart,
        })
      } catch (err) {
        logForDebugging(
          `init: ensureScratchpadDir failed: ${errorMessage(err)}`,
          { level: 'error' },
        )
      }
    }

    // Official 2.1.328 (`chunk@302699776.js@16535`): re-ensure scratchpad dir
    // whenever the active session switches so a new session ID gets its own dir.
    onSessionSwitch(() => {
      if (isScratchpadEnabled()) {
        ensureScratchpadDir().catch(err => {
          logForDebugging(
            `onSessionSwitch: ensureScratchpadDir failed: ${errorMessage(err)}`,
            { level: 'error' },
          )
        })
      }
    })

    // Surface ripgrep fallback (e.g. Android/Termux) once per session.
    // Goes to stderr so it doesn't corrupt pipe-mode (`-p`) stdout.
    // Official 2.1.349 (#409) & 2.1.347 (#573): defer synchronous ripgrep probe
    // on Windows x64 cold starts and mapped network drives so startup does not
    // block on cold-cache executable/AV scans.
    const reportRipgrepStatus = async () => {
      try {
        const { getRipgrepStatus } = await import('../utils/ripgrep.js')
        const status = getRipgrepStatus()
        if (status.note) {
          process.stderr.write(`[ripgrep] ${status.note}\n`)
        }
      } catch {
        // Ripgrep status is best-effort; never block init.
        logForDebugging('[init] ripgrep status check skipped')
      }
    }
    if (windowsStartupPlan.deferRipgrepStatusProbe) {
      void Promise.resolve().then(reportRipgrepStatus)
    } else {
      await reportRipgrepStatus()
    }

    // leftover 239 L1h — fire-and-forget first zXl (TaT analog)
    void import('../utils/plugins/syncedPluginCloudSync.js')
      .then(({ kickFirstSyncedPluginSync }) => {
        kickFirstSyncedPluginSync()
      })
      .catch(() => {})

    logForDiagnosticsNoPII('info', 'init_completed', {
      duration_ms: Date.now() - initStartTime,
    })
    profileCheckpoint('init_function_end')
  } catch (error) {
    if (error instanceof ProxyConfigError) {
      logForDiagnosticsNoPII('error', 'proxy_invalid', {
        source: error.source,
      })
      process.stderr.write(`${error.message}\n`)
      gracefulShutdownSync(1)
      return
    }
    if (error instanceof ConfigParseError) {
      // Skip the interactive Ink dialog when we can't safely render it.
      // The dialog breaks JSON consumers (e.g. desktop marketplace plugin
      // manager running `plugin marketplace list --json` in a VM sandbox).
      if (getIsNonInteractiveSession()) {
        const isGlobal = error.filePath === getGlobalClaudeFile()
        const { advice, advicePrinted } = isGlobal
          ? getUnparseableConfigAdvice()
          : { advice: '', advicePrinted: true }
        const message = `Configuration error in ${error.filePath}: ${error.message}\n`
        process.stderr.write(advicePrinted ? message : message + advice)
        gracefulShutdownSync(1)
        return
      }

      // Show the invalid config dialog with the error object and wait for it to complete
      return import('../components/InvalidConfigDialog.js').then(m =>
        m.showInvalidConfigDialog({ error }),
      )
      // Dialog itself handles process.exit, so we don't need additional cleanup here
    } else {
      // For non-config errors, rethrow them
      throw error
    }
  }
})

function snapshotTelemetryTransportEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {}
  for (const key of TELEMETRY_TRANSPORT_ENV_KEYS) {
    snap[key] = process.env[key]
  }
  return snap
}

function didTelemetryTransportEnvChange(
  before: Record<string, string | undefined>,
): boolean {
  return TELEMETRY_TRANSPORT_ENV_KEYS.some(
    key => process.env[key] !== before[key],
  )
}

async function waitForRemoteManagedSettingsSettlement(
  hostState: InitTelemetryHostState,
  timeoutMs: number = REMOTE_SETTINGS_TELEMETRY_WAIT_TIMEOUT_MS,
): Promise<void> {
  const waits: Promise<unknown>[] = []
  if (hostState.remoteManagedSettingsLoadPromise !== null) {
    waits.push(hostState.remoteManagedSettingsLoadPromise)
  }
  if (isPolicyLimitsEligible()) {
    waits.push(waitForPolicyLimitsToLoad())
  }
  if (waits.length === 0 && getRemoteSettingsLoadStatus() === undefined) {
    return
  }
  if (waits.length === 0) {
    return
  }
  let timerId: ReturnType<typeof setTimeout> | undefined
  let unsubStatus: (() => void) | undefined
  try {
    await Promise.race([
      Promise.allSettled(waits),
      new Promise<void>(resolve => {
        // Also resolve early if remote settings status settles via state machine
        // when no explicit promise was provided.
        if (hostState.remoteManagedSettingsLoadPromise === null) {
          unsubStatus = onRemoteSettingsLoadStatusChanged(() => {
            if (getRemoteSettingsLoadStatus() !== undefined) {
              resolve()
            }
          })
        }
        timerId = setTimeout(resolve, timeoutMs)
        timerId.unref()
      }),
    ])
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId)
    }
    unsubStatus?.()
  }
}

/**
 * Initialize telemetry after trust has been granted.
 * Official 2.1.328 `QDe()` (`chunk@302699776.js@17197`):
 * For remote-settings-eligible users (or when a remote managed settings fetch
 * is in-flight), waits for remote settings to settle (non-blocking, bounded
 * timeout), then re-applies env vars, CA certs, mTLS, and proxy configuration
 * before initializing telemetry.
 * For non-eligible users, initializes telemetry immediately.
 * This should only be called once, after the trust dialog has been accepted.
 */
export function initializeTelemetryAfterTrust(opts?: {
  timeoutMs?: number
}): void {
  const hostState = getInitTelemetryHostState()
  // Official 2.1.326 (#333): Cowork cloud sessions hold OTel export until the
  // first turn so idle/unused sessions send nothing (including session.count).
  if (shouldDeferTelemetryUntilFirstTurn()) {
    hostState.deferredTelemetryPending = true
    logForDebugging(
      '[3P telemetry] Deferring OpenTelemetry init in Cowork cloud session until first turn',
    )
    return
  }

  const shouldWaitForRemote =
    hostState.remoteManagedSettingsLoadPromise !== null ||
    isPolicyLimitsEligible()

  if (shouldWaitForRemote) {
    if (getIsNonInteractiveSession() && isBetaTracingEnabled()) {
      void doInitializeTelemetry().catch(error => {
        logForDebugging(
          `[3P telemetry] Eager telemetry init failed (beta tracing): ${errorMessage(error)}`,
          { level: 'error' },
        )
      })
    }
    logForDebugging(
      '[3P telemetry] Waiting for remote managed settings fetch before telemetry init',
    )
    hostState.pendingTelemetryInitPromise =
      waitForRemoteManagedSettingsSettlement(
        hostState,
        opts?.timeoutMs ?? REMOTE_SETTINGS_TELEMETRY_WAIT_TIMEOUT_MS,
      )
        .then(async () => {
          logForDebugging(
            '[3P telemetry] Remote managed settings fetch settled, initializing telemetry',
          )
          const envBefore = snapshotTelemetryTransportEnv()
          applyConfigEnvironmentVariables()
          applyExtraCACertsFromConfig()
          configureGlobalMTLS()
          if (didTelemetryTransportEnvChange(envBefore)) {
            try {
              validateStartupProxyConfig()
              configureGlobalAgents()
            } catch (proxyErr) {
              logForDebugging(
                `[3P telemetry] Proxy reconfiguration skipped after remote settings: ${errorMessage(proxyErr)}`,
                { level: 'error' },
              )
            }
          }
          await doInitializeTelemetry()
        })
        .catch(error => {
          logForDebugging(
            `[3P telemetry] Telemetry init failed (remote settings path): ${errorMessage(error)}`,
            { level: 'error' },
          )
        })
    return
  }

  hostState.pendingTelemetryInitPromise = doInitializeTelemetry().catch(
    error => {
      logForDebugging(
        `[3P telemetry] Telemetry init failed: ${errorMessage(error)}`,
        { level: 'error' },
      )
    },
  )
}

async function doInitializeTelemetry(): Promise<void> {
  const hostState = getInitTelemetryHostState()
  if (hostState.telemetryInitialized) {
    // Already initialized, nothing to do
    return
  }

  if (hostState.telemetryInitializerHookForTesting !== null) {
    hostState.telemetryInitialized = true
    try {
      await hostState.telemetryInitializerHookForTesting()
    } catch (error) {
      hostState.telemetryInitialized = false
      throw error
    }
    return
  }

  // Skip entire OTel initialization when telemetry is not enabled.
  // Prevents PerformanceMeasure accumulation in long-running sessions.
  // Official ENABLE_TELEMETRY densable.
  let telemetryEnabled = isTelemetryEnvEnabled()
  if (!telemetryEnabled) {
    // Do not latch telemetryInitialized = true when disabled: server-managed
    // settings fetched after first-run login or post-/logout sign-in may enable
    // CLAUDE_CODE_ENABLE_TELEMETRY later in the same session.
    logForDebugging(
      '[3P telemetry] Skipped — CLAUDE_CODE_ENABLE_TELEMETRY not set',
    )
    return
  }

  // Set flag before init to prevent double initialization
  hostState.telemetryInitialized = true
  try {
    await setMeterState()
  } catch (error) {
    // Reset flag on failure so subsequent calls can retry
    hostState.telemetryInitialized = false
    throw error
  }
}

async function setMeterState(): Promise<void> {
  // Lazy-load instrumentation to defer ~400KB of OpenTelemetry + protobuf
  const { initializeTelemetry } = await import(
    '../utils/telemetry/instrumentation.js'
  )
  // Initialize customer OTLP telemetry (metrics, logs, traces)
  const meter = await initializeTelemetry()
  if (meter) {
    // Official 2.1.321 (#1873): kick off async vcs.* repository attribute resolution
    // when OTEL_METRICS_INCLUDE_REPOSITORY is enabled.
    if (shouldIncludeRepositoryMetrics()) {
      void resolveVcsRepositoryAttributesForCwd()
    }

    // Create factory function for attributed counters
    const createAttributedCounter = (
      name: string,
      options: MetricOptions,
    ): AttributedCounter => {
      const counter = meter?.createCounter(name, options)

      return {
        add(value: number, additionalAttributes: Attributes = {}) {
          // Always fetch fresh telemetry attributes to ensure they're up to date
          const currentAttributes = getTelemetryAttributes()
          const vcsAttributes = getVcsRepositoryTelemetryAttributes()
          const mergedAttributes = {
            ...currentAttributes,
            ...vcsAttributes,
            ...additionalAttributes,
          }
          counter?.add(value, mergedAttributes)
        },
      }
    }

    setMeter(meter, createAttributedCounter)

    // Official 2.1.319 (#1759): Do not count parked `--await-claim` / Agent SDK
    // `prewarm()` spares until they are actually claimed in `claimSession.ts`.
    const isParkedPrewarmProcess =
      isSpareParked() || process.argv.includes('--await-claim')
    if (!isParkedPrewarmProcess) {
      recordSessionCountMetricOnce()
    }
  }
}
