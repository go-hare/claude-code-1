import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type AppGrant,
  setComputerUseSessionHostResolver,
} from '@ant/computer-use-mcp'
import type {
  ComputerUseHostAdapter,
  Logger,
  LoggerDetail,
} from '@ant/computer-use-mcp/types'
import { format } from 'util'
import { listLiveSessionRecords } from '../concurrentSessions.js'
import { logForDebugging } from '../debug.js'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { COMPUTER_USE_MCP_SERVER_NAME } from './common.js'
import { recheckAccessibilityWithRunLoopDrain } from './drainRunLoop.js'
import { createCliExecutor } from './executor.js'
import {
  getChicagoEnabled,
  getChicagoSubGates,
  getComputerUseAppMode,
  isMacOSComputerUseSupported,
  SCREEN_CAPTURE_KIT_REQUIRES_MACOS_14,
} from './gates.js'
import {
  ASSISTIVE_CONTROL_BUNDLE_IDS,
  DWELL_CONTROL_BUNDLE_ID,
  getDwellCheckBundleIds,
  type WaitingLocalSessionInfo,
} from './macosSafety.js'
import { requireComputerUseSwift } from './swiftLoader.js'

class DebugLogger implements Logger {
  silly(message: string, detail?: LoggerDetail): void {
    logForDebugging(format(message, detail ?? ''), { level: 'debug' })
  }
  debug(message: string, detail?: LoggerDetail): void {
    logForDebugging(format(message, detail ?? ''), { level: 'debug' })
  }
  info(message: string, detail?: LoggerDetail): void {
    logForDebugging(format(message, detail ?? ''), { level: 'info' })
  }
  warn(message: string, detail?: LoggerDetail): void {
    logForDebugging(format(message, detail ?? ''), { level: 'warn' })
  }
  error(message: string, detail?: LoggerDetail): void {
    logForDebugging(format(message, detail ?? ''), { level: 'error' })
  }
}

// ---------------------------------------------------------------------------
// JXA-based TCC permission probes (fallback when native .node module absent)
// ---------------------------------------------------------------------------

/** Probe accessibility by asking System Events for a process list. */
function checkAccessibilityJXA(): boolean {
  try {
    const result = spawnSync(
      'osascript',
      [
        '-e',
        'tell application "System Events" to get name of every process whose background only is false',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    return !result.error && result.status === 0
  } catch {
    return false
  }
}

/** Probe screen recording by attempting a 1x1 screencapture. */
function checkScreenRecordingJXA(): boolean {
  try {
    const result = spawnSync(
      'screencapture',
      ['-x', '-R', '0,0,1,1', '/dev/null'],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    return !result.error && result.status === 0
  } catch {
    return false
  }
}

type SwiftWithTccAndWindow = {
  tcc?: {
    checkAccessibility: () => boolean
    checkScreenRecording: () => boolean
  }
  display?: {
    windowNumberAtPoint?: (x: number, y: number) => number
  }
  appScoped?: {
    windowOwner?: (
      windowNumber: number,
    ) => Promise<{ bundleId?: string; displayName?: string } | null>
  }
}

// ---------------------------------------------------------------------------
// Official 2.1.335-337 (#74 / #212 `chunk-7cmsh0c3.js`): macOS Dwell &
// window-at-press-point probes wired into `createCliExecutor`.
// ---------------------------------------------------------------------------

const DWELL_CHECK_JXA = `
ObjC.import('AppKit');
function run(bundleIds) {
  var all = Number($.NSWorkspace.sharedWorkspace.runningApplications.count);
  var counts = bundleIds.map(function (bundleId) {
    return Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundleId).count);
  });
  if (!(all > 0) || counts.some(isNaN)) {
    return '';
  }
  return bundleIds.find(function (_bundleId, i) { return counts[i] > 0; }) || 'none';
}
`

const WINDOW_NUMBER_AT_POINT_JXA = `
ObjC.import('Cocoa');
function run(argv) {
  $.NSApplication.sharedApplication;
  var primaryHeight = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
  var windowNumber = Number($.NSWindow.windowNumberAtPointBelowWindowWithWindowNumber(
    $.NSMakePoint(parseFloat(argv[0]), primaryHeight - parseFloat(argv[1])),
    0,
  ));
  return String(windowNumber || 0);
}
`

const WINDOW_OWNER_BY_NUMBER_JXA = `
ObjC.import('Cocoa');
ObjC.import('CoreGraphics');
ObjC.bindFunction('CGWindowListCopyWindowInfo', ['id', ['unsigned int', 'unsigned int']]);
var INCLUDING_WINDOW = 8;
function run(argv) {
  var windowNumber = parseInt(argv[0], 10);
  if (!(windowNumber > 0)) return '';
  var rows = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(INCLUDING_WINDOW, windowNumber));
  if (!rows || !rows.length) return '';
  var row = rows[0];
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(row.kCGWindowOwnerPID);
  if (!app || app.isNil()) return '';
  var bundleId = app.bundleIdentifier && !app.bundleIdentifier.isNil() ? app.bundleIdentifier.js : '';
  var displayName = app.localizedName && !app.localizedName.isNil() ? app.localizedName.js : '';
  return JSON.stringify({ bundleId: bundleId || undefined, displayName: displayName || undefined });
}
`

export async function checkDwellEnabledMacOs(
  darwinMajor?: number,
): Promise<'off' | 'dwell_active' | 'timeout' | 'osascript_failed'> {
  if (process.platform !== 'darwin') return 'off'
  const bundleIds = getDwellCheckBundleIds(darwinMajor)
  const { stdout, code, timedOut } = await execFileNoThrow(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', DWELL_CHECK_JXA, ...bundleIds],
    { timeout: 2000, useCwd: false },
  )
  const answer = code === 0 ? stdout.trim() : ''
  if (answer === 'none') return 'off'
  if (
    answer === DWELL_CONTROL_BUNDLE_ID ||
    (ASSISTIVE_CONTROL_BUNDLE_IDS as readonly string[]).includes(answer)
  ) {
    return 'dwell_active'
  }
  return timedOut ? 'timeout' : 'osascript_failed'
}

/**
 * Official 2.1.337 (#212 `j()` in `chunk-7cmsh0c3.js@19750`):
 * Find an active local Claude Code session waiting on user input so clicks in
 * a terminal/editor do not accidentally answer a pending prompt.
 */
export async function findWaitingLocalSession(): Promise<
  WaitingLocalSessionInfo | undefined
> {
  const live = await listLiveSessionRecords().catch(() => [])
  for (const record of live) {
    if (
      record.status === 'waiting' &&
      record.hostSessionId === undefined &&
      !record.unwatched
    ) {
      return {
        pid: record.pid,
        status: record.status,
        cwd: record.cwd,
        name: record.name,
        nameSource: record.nameSource,
        hostSessionId: record.hostSessionId,
        unwatched: record.unwatched,
      }
    }
  }
  return undefined
}

export function windowNumberAtPointMacOs(x: number, y: number): number {
  if (process.platform !== 'darwin') return 0
  try {
    const cu = requireComputerUseSwift() as unknown as SwiftWithTccAndWindow
    if (typeof cu.display?.windowNumberAtPoint === 'function') {
      return cu.display.windowNumberAtPoint(x, y)
    }
  } catch {
    // Fall back to JXA below
  }
  try {
    const res = spawnSync(
      '/usr/bin/osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        WINDOW_NUMBER_AT_POINT_JXA,
        '--',
        String(x),
        String(y),
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
      },
    )
    if (res.error || res.status !== 0) return 0
    const parsed = Number(res.stdout.trim())
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

export async function windowOwnerMacOs(
  windowNumber: number,
): Promise<{ bundleId?: string; displayName?: string } | null> {
  if (process.platform !== 'darwin' || windowNumber <= 0) return null
  try {
    const cu = requireComputerUseSwift() as unknown as SwiftWithTccAndWindow
    if (typeof cu.appScoped?.windowOwner === 'function') {
      return await cu.appScoped.windowOwner(windowNumber)
    }
  } catch {
    // Fall back to JXA below
  }
  const { stdout, code } = await execFileNoThrow(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      WINDOW_OWNER_BY_NUMBER_JXA,
      '--',
      String(windowNumber),
    ],
    { timeout: 2000, useCwd: false },
  )
  if (code !== 0) return null
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      bundleId?: unknown
      displayName?: unknown
    }
    const bundleId =
      typeof parsed.bundleId === 'string' && parsed.bundleId.length > 0
        ? parsed.bundleId
        : undefined
    const displayName =
      typeof parsed.displayName === 'string' && parsed.displayName.length > 0
        ? parsed.displayName
        : undefined
    return bundleId || displayName ? { bundleId, displayName } : null
  } catch {
    return null
  }
}

type AllowedAppsReader = () => ReadonlyArray<
  Pick<AppGrant, 'bundleId' | 'displayName' | 'tier'>
>

type HostAdapterHostState = {
  cached: ComputerUseHostAdapter | undefined
  systemKeyCombosGrantReader: () => boolean
  allowedAppsReader: AllowedAppsReader | undefined
}

const hostAdapterHostSlot = new HostSlot<HostAdapterHostState>(() => ({
  cached: undefined,
  systemKeyCombosGrantReader: () => false,
  allowedAppsReader: undefined,
}))

function getHostAdapterHostState(): HostAdapterHostState {
  return hostAdapterHostSlot.of(getBootstrapSessionHost())
}

/**
 * Register the live `systemKeyCombos` grant reader from the bound Computer Use
 * session context (official `le` @308632000: `o?.ctx.getGrantFlags().systemKeyCombos`).
 */
export function setComputerUseSystemKeyCombosReader(
  reader: (() => boolean) | undefined,
): void {
  getHostAdapterHostState().systemKeyCombosGrantReader = reader ?? (() => false)
}

/**
 * Returns whether the active Computer Use session has granted `systemKeyCombos`.
 */
export function isComputerUseSystemKeyCombosGranted(): boolean {
  try {
    return getHostAdapterHostState().systemKeyCombosGrantReader() === true
  } catch {
    return false
  }
}

/**
 * Register a live allowed-apps grant reader from the bound Computer Use
 * session context so `#212` `verifyWindowAtPressPoint` sees full tier grants.
 */
export function setComputerUseAllowedAppsReader(
  reader: AllowedAppsReader | undefined,
): void {
  getHostAdapterHostState().allowedAppsReader = reader
}

export function getComputerUseAllowedApps():
  | ReadonlyArray<Pick<AppGrant, 'bundleId' | 'displayName' | 'tier'>>
  | undefined {
  try {
    return getHostAdapterHostState().allowedAppsReader?.()
  } catch {
    return undefined
  }
}

const resolveBootstrapSessionHost = (): object => getBootstrapSessionHost()

/**
 * Registers the CLI's ALS-backed session host resolver with
 * `@ant/computer-use-mcp` so `left_mouse_down` / `left_mouse_up` drag state
 * is isolated per session host without cross-boundary imports from `packages/`.
 */
export function ensureComputerUseSessionHostResolver(): void {
  setComputerUseSessionHostResolver(resolveBootstrapSessionHost)
}

ensureComputerUseSessionHostResolver()

/**
 * Per-host singleton. Built once on first CU tool call; native modules
 * (both `@ant/computer-use-input` and `@ant/computer-use-swift`) are loaded
 * here via the executor factory, which throws on load failure — there is no
 * degraded mode.
 */
/**
 * Official 2.1.339 (#63 `desktopDeniedAppsRead`): read Claude Desktop's user
 * denied-apps list on macOS (`~/Library/Application Support/Claude/`) so CLI
 * Computer Use refuses apps denied in the Claude Desktop app.
 */
export function readClaudeDesktopDeniedBundleIds(
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'darwin') return []
  const claudeSupportDir = join(
    homeDir,
    'Library',
    'Application Support',
    'Claude',
  )
  const candidateFiles = [
    join(claudeSupportDir, 'config.json'),
    join(claudeSupportDir, 'claude_desktop_config.json'),
  ]
  const denied = new Set<string>()
  const addIds = (raw: unknown): void => {
    if (!Array.isArray(raw)) return
    for (const item of raw) {
      if (typeof item === 'string' && item.trim().length > 0) {
        denied.add(item.trim())
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { bundleId?: unknown }).bundleId === 'string'
      ) {
        const id = (item as { bundleId: string }).bundleId.trim()
        if (id.length > 0) denied.add(id)
      }
    }
  }
  for (const filePath of candidateFiles) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<
        string,
        unknown
      >
      addIds(parsed.deniedBundleIds)
      addIds(parsed.deniedApps)
      const cu = parsed.computerUse as Record<string, unknown> | undefined
      if (cu && typeof cu === 'object') {
        addIds(cu.deniedBundleIds)
        addIds(cu.deniedApps)
        addIds(cu.userDeniedBundleIds)
      }
      const prefs = parsed.preferences as Record<string, unknown> | undefined
      if (prefs && typeof prefs === 'object') {
        addIds(prefs.computerUseDeniedApps)
        addIds(prefs.deniedBundleIds)
      }
    } catch {
      // Missing or unreadable desktop config is normal when Desktop isn't installed
    }
  }
  return [...denied]
}

const lastUserPromptAtSlot = new HostSlot<{ lastPromptAt: number | undefined }>(
  () => ({ lastPromptAt: undefined }),
)

/**
 * Official 2.1.345 (#355): on macOS, record when the user submits a new prompt
 * so apps allowed within the last 24 hours remain usable again.
 */
export function notifyComputerUseNewUserPrompt(now: number = Date.now()): void {
  if (process.platform !== 'darwin') return
  lastUserPromptAtSlot.of(getBootstrapSessionHost()).lastPromptAt = now
}

export function getComputerUseLastUserPromptAt(): number | undefined {
  return lastUserPromptAtSlot.peek(getBootstrapSessionHost())?.lastPromptAt
}

export function getComputerUseHostAdapter(): ComputerUseHostAdapter {
  ensureComputerUseSessionHostResolver()
  const hostState = getHostAdapterHostState()
  if (hostState.cached) return hostState.cached
  const adapter: ComputerUseHostAdapter = {
    serverName: COMPUTER_USE_MCP_SERVER_NAME,
    logger: new DebugLogger(),
    executor: createCliExecutor({
      getMouseAnimationEnabled: () => getChicagoSubGates().mouseAnimation,
      getHideBeforeActionEnabled: () =>
        getComputerUseAppMode() === 'background' &&
        getChicagoSubGates().hideBeforeAction,
      getAllowSystemKeyCombos: isComputerUseSystemKeyCombosGranted,
      getAllowedApps: getComputerUseAllowedApps,
      checkDwellEnabled: checkDwellEnabledMacOs,
      windowNumberAtPoint: windowNumberAtPointMacOs,
      windowOwner: windowOwnerMacOs,
      findWaitingSession: findWaitingLocalSession,
    }),
    ensureOsPermissions: async () => {
      if (process.platform !== 'darwin') return { granted: true }
      if (!isMacOSComputerUseSupported()) {
        logForDebugging(
          `[Computer Use] OS permissions unavailable: ${SCREEN_CAPTURE_KIT_REQUIRES_MACOS_14}`,
        )
        return {
          granted: false,
          accessibility: false,
          screenRecording: false,
        }
      }
      const cu = requireComputerUseSwift()
      const tcc = (cu as unknown as SwiftWithTccAndWindow).tcc
      // Native Swift .node module provides tcc.checkAccessibility/checkScreenRecording.
      // When absent (decompiled/reverse-engineered build), fall back to JXA probes.
      if (tcc) {
        // Official 2.1.335 (#58) `jWe`: drain CFRunLoop synchronously on retry
        // so freshly-granted macOS Accessibility permissions take effect
        // without restarting Claude Code.
        const accessibility =
          tcc.checkAccessibility() || recheckAccessibilityWithRunLoopDrain()
        const screenRecording = tcc.checkScreenRecording()
        return accessibility && screenRecording
          ? { granted: true }
          : { granted: false, accessibility, screenRecording }
      }
      // JXA fallback: try to query System Events (accessibility) and screencapture (screen recording).
      const accessibility = checkAccessibilityJXA()
      const screenRecording = checkScreenRecordingJXA()
      return accessibility && screenRecording
        ? { granted: true }
        : { granted: false, accessibility, screenRecording }
    },
    isDisabled: () => !getChicagoEnabled(),
    getSubGates: getChicagoSubGates,
    getUserDeniedBundleIds: () => readClaudeDesktopDeniedBundleIds(),
    getLastUserPromptAt: getComputerUseLastUserPromptAt,
    // cleanup.ts always unhides at turn end — no user preference to disable it.
    getAutoUnhideEnabled: () => true,

    // Pixel-validation JPEG decode+crop. MUST be synchronous (the package
    // does `patch1.equals(patch2)` directly on the return value). Cowork uses
    // Electron's `nativeImage` (sync); our `image-processor-napi` is
    // sharp-compatible and async-only. Returning null → validation skipped,
    // click proceeds — the designed fallback per `PixelCompareResult.skipped`.
    // The sub-gate defaults to false anyway.
    cropRawPatch: () => null,
  }
  hostState.cached = adapter
  return adapter
}
