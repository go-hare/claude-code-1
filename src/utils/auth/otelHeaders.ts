import chalk from 'chalk'
import { stat } from 'fs/promises'
import { resolve } from 'path'
import { execHelperCommandWithHardTimeout } from './apiKey.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { checkHasTrustDialogAccepted } from '../config/trust.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { isSafeModeEnabled } from '../safeMode.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import { createSignal } from '../signal.js'
import { jsonParse } from '../slowOperations.js'

/**
 * Get the configured otelHeadersHelper from settings.
 * densable BNt: policySettings when safe-mode, else merged settings.
 */
function getConfiguredOtelHeadersHelper(): string | undefined {
  if (isSafeModeEnabled()) {
    return getSettingsForSource('policySettings')?.otelHeadersHelper
  }
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.otelHeadersHelper
}

/**
 * Check if the configured otelHeadersHelper comes from project settings (projectSettings or localSettings)
 */
function isOtelHeadersHelperFromProjectOrLocalSettings(): boolean {
  const otelHeadersHelper = getConfiguredOtelHeadersHelper()
  if (!otelHeadersHelper) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.otelHeadersHelper === otelHeadersHelper ||
    localSettings?.otelHeadersHelper === otelHeadersHelper
  )
}

type OtelHeadersHelperFailureKind =
  | 'timeout'
  | 'exit_code'
  | 'killed'
  | 'spawn_failed'
  | 'empty_output'
  | 'invalid_json'
  | 'not_an_object'
  | 'non_string_value'
  | 'unknown'

class OtelHeadersHelperError extends Error {
  kind: OtelHeadersHelperFailureKind
  exitCode: number | undefined
  constructor(
    message: string,
    kind: OtelHeadersHelperFailureKind,
    exitCode?: number,
  ) {
    super(message)
    this.kind = kind
    this.exitCode = exitCode
  }
}

type OtelHeadersHelperState = {
  cache: Record<string, string> | null
  timestamp: number
  inflight: Promise<Record<string, string>> | null
  lastFailure: string | null
  failed: ReturnType<typeof createSignal<[string]>>
  prefetched: boolean
}

function createOtelHeadersHelperState(): OtelHeadersHelperState {
  return {
    cache: null,
    timestamp: 0,
    inflight: null,
    lastFailure: null,
    failed: createSignal<[string]>(),
    prefetched: false,
  }
}

const otelHeadersHelperStates = new HostSlot<
  Map<string, OtelHeadersHelperState>
>(() => new Map())

function getOtelHeadersHelperState(): OtelHeadersHelperState {
  const byHostKey = otelHeadersHelperStates.of(getBootstrapSessionHost())
  const hostKey = process.env.CLAUDE_CODE_HOST ?? 'default'
  let state = byHostKey.get(hostKey)
  if (!state) {
    state = createOtelHeadersHelperState()
    byHostKey.set(hostKey, state)
  }
  return state
}

const DEFAULT_OTEL_HEADERS_DEBOUNCE_MS = 1_740_000

/** densable jYe — NaN falls back; 0 is a valid debounce. */
function resolveOtelHeadersDebounceMs(): number {
  const raw = process.env.CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS
  if (raw === undefined) return DEFAULT_OTEL_HEADERS_DEBOUNCE_MS
  const n = Number(raw)
  return Number.isNaN(n) ? DEFAULT_OTEL_HEADERS_DEBOUNCE_MS : n
}

export function clearOtelHeadersCache(): void {
  const state = getOtelHeadersHelperState()
  state.cache = null
  state.timestamp = 0
  state.inflight = null
  state.lastFailure = null
  state.prefetched = false
}

/**
 * densable $Nr — fire-and-forget prefetch of otelHeadersHelper for HTTP OTLP.
 * No-op in non-interactive sessions; once per host.
 */
export function prefetchOtelHeadersFromHelper(): void {
  if (getIsNonInteractiveSession()) return
  const state = getOtelHeadersHelperState()
  if (state.prefetched) return
  state.prefetched = true
  void getOtelHeadersFromHelperAsync().catch(() => {})
}

/**
 * densable H3n — async otelHeadersHelper exec with debounce, inflight share,
 * file-or-shell spawn, and tengu_otel_headers_helper_failed on first failure.
 */
export async function getOtelHeadersFromHelperAsync(): Promise<
  Record<string, string>
> {
  const otelHeadersHelper = getConfiguredOtelHeadersHelper()
  if (!otelHeadersHelper) return {}

  const debounceMs = resolveOtelHeadersDebounceMs()
  const state = getOtelHeadersHelperState()
  if (state.cache && Date.now() - state.timestamp < debounceMs) {
    return state.cache
  }
  if (state.inflight) return state.inflight

  if (isOtelHeadersHelperFromProjectOrLocalSettings()) {
    if (!checkHasTrustDialogAccepted()) return {}
  }

  state.inflight = (async () => {
    try {
      const trimmed = otelHeadersHelper.trim()
      let isFile = false
      try {
        let cwd: string | null
        try {
          cwd = getCwd()
        } catch {
          cwd = null
        }
        const candidate = cwd === null ? trimmed : resolve(cwd, trimmed)
        isFile = (await stat(candidate)).isFile()
      } catch {
        // not a file path
      }

      let result: Awaited<
        ReturnType<typeof execHelperCommandWithHardTimeout>
      > | null = null
      let cwd: string | null
      try {
        cwd = getCwd()
      } catch {
        cwd = null
      }
      const cwdOpt = cwd !== null ? { cwd } : {}
      if (isFile) {
        try {
          const fileRun = await execHelperCommandWithHardTimeout(trimmed, {
            ...cwdOpt,
            shell: false,
            args: [],
            timeoutMs: 30_000,
          })
          const unstarted =
            fileRun.failed &&
            !fileRun.timedOut &&
            typeof fileRun.exitCode !== 'number' &&
            !fileRun.signal
          if (!unstarted) result = fileRun
        } catch {
          // fall through to shell
        }
      }
      if (!result) {
        result = await execHelperCommandWithHardTimeout(otelHeadersHelper, {
          ...cwdOpt,
          shell: true,
          timeoutMs: 30_000,
        })
      }

      if (result.failed) {
        let why: string
        let kind: OtelHeadersHelperFailureKind
        if (result.timedOut) {
          why = 'timed out'
          kind = 'timeout'
        } else if (typeof result.exitCode === 'number') {
          why = `exited ${result.exitCode}`
          kind = 'exit_code'
        } else if (result.signal) {
          why = `was killed by ${result.signal}`
          kind = 'killed'
        } else {
          why = 'could not be started'
          kind = 'spawn_failed'
        }
        const stderr = result.stderr?.toString().trim()
        throw new OtelHeadersHelperError(
          stderr ? `${why}: ${stderr}` : why,
          kind,
          kind === 'exit_code' ? (result.exitCode ?? undefined) : undefined,
        )
      }

      const stdout = result.stdout?.toString().trim()
      if (!stdout) {
        throw new OtelHeadersHelperError(
          'otelHeadersHelper did not return a valid value',
          'empty_output',
        )
      }

      let headers: unknown
      try {
        headers = jsonParse(stdout)
      } catch {
        throw new OtelHeadersHelperError(
          'otelHeadersHelper did not return valid JSON',
          'invalid_json',
        )
      }
      if (
        typeof headers !== 'object' ||
        headers === null ||
        Array.isArray(headers)
      ) {
        throw new OtelHeadersHelperError(
          'otelHeadersHelper must return a JSON object with string key-value pairs',
          'not_an_object',
        )
      }
      for (const [key, value] of Object.entries(headers)) {
        if (typeof value !== 'string') {
          throw new OtelHeadersHelperError(
            `otelHeadersHelper returned non-string value for key "${key}": ${typeof value}`,
            'non_string_value',
          )
        }
      }

      state.cache = headers as Record<string, string>
      state.timestamp = Date.now()
      state.lastFailure = null
      return state.cache
    } catch (error) {
      const message = errorMessage(error)
      const firstFailure = state.lastFailure === null
      state.lastFailure = message
      logForDebugging(
        `Error getting OpenTelemetry headers from otelHeadersHelper (in settings): ${message}`,
        { level: 'error' },
      )
      if (firstFailure) {
        if (getIsNonInteractiveSession()) {
          process.stderr.write(
            chalk.red(
              `otelHeadersHelper failed (OpenTelemetry export headers unavailable): ${message}`,
            ) + '\n',
          )
        }
        const kind =
          error instanceof OtelHeadersHelperError ? error.kind : 'unknown'
        try {
          state.failed.emit(message)
        } catch (listenerError) {
          logForDebugging(
            `otelHeadersHelper failure listener threw: ${errorMessage(listenerError)}`,
            { level: 'error' },
          )
        }
        logEvent('tengu_otel_headers_helper_failed', {
          failure_kind:
            kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          exit_code:
            error instanceof OtelHeadersHelperError
              ? (error.exitCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
              : (undefined as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS),
        })
      }
      throw error
    } finally {
      state.inflight = null
    }
  })()
  return state.inflight
}
