import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { pdSessionEffort } from '../../utils/effort.js'
import type { Command, LocalCommandResult } from '../../types/command.js'
import {
  explainTuiKeptRenderer,
  formatRendererLabel,
  fullscreenModeForGateReason,
  getFullscreenGateReason,
  isFullscreenEnvEnabled,
} from '../../utils/fullscreen.js'
import { isTuiJustSwitchedFromFullscreen } from '../../utils/residualFinalEnvGates.js'
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

/**
 * Path to the TUI-mode marker file.
 *
 * When this file exists, the user has opted in to flicker-free TUI mode
 * (alternate screen buffer via CLAUDE_CODE_NO_FLICKER=1). The marker is
 * session-independent: it persists across restarts so the user only needs to
 * run `/tui on` once.
 *
 * Official 2.1.210 also persists `settings.tui` ("default" | "fullscreen"),
 * which `isFullscreenEnvEnabled()` reads. `/tui on|off` writes both the
 * legacy marker and settings.tui so opt-out survives default-on fullscreen.
 *
 * Shell-profile integration: add the following to ~/.bashrc / ~/.zshrc to
 * auto-enable TUI mode when the marker is present:
 *
 *   [ -f "$HOME/.claude/.tui-mode" ] && export CLAUDE_CODE_NO_FLICKER=1
 *
 * Note: setting CLAUDE_CODE_NO_FLICKER at runtime cannot retroactively enter
 * the alternate screen buffer — the Ink render tree is already mounted. The
 * change takes effect on the NEXT session start.
 */
export function getTuiMarkerPath(): string {
  return join(getClaudeConfigHomeDir(), '.tui-mode')
}

/**
 * Returns true when the TUI-mode marker file is present, meaning the user has
 * opted in to flicker-free alternate-screen rendering.
 */
export function isTuiModeEnabled(): boolean {
  return existsSync(getTuiMarkerPath())
}

/**
 * Persist settings.tui so isFullscreenEnvEnabled() honors /tui on|off under
 * the official default-on fullscreen policy (settings.tui beats auto default).
 * Best-effort — marker + env inject still work if settings write fails.
 */
export function persistTuiSettings(target: 'fullscreen' | 'default'): {
  error: Error | null
} {
  try {
    return updateSettingsForSource('userSettings', { tui: target })
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) }
  }
}

/** Read userSettings.tui when present. */
export function readPersistedTuiSetting():
  | 'default'
  | 'fullscreen'
  | undefined {
  try {
    const tui = (
      getSettingsForSource('userSettings') as { tui?: string } | null
    )?.tui
    if (tui === 'default' || tui === 'fullscreen') return tui
  } catch {
    // settings unavailable
  }
  return undefined
}

/**
 * Whether the user has an active opt-in for fullscreen TUI via marker OR
 * settings.tui=fullscreen. Used for toggle direction under default-on.
 */
export function isTuiOptedIn(): boolean {
  if (isTuiModeEnabled()) return true
  return readPersistedTuiSetting() === 'fullscreen'
}

/**
 * Whether the user has explicitly opted out via settings.tui=default.
 * Under default-on, absent marker alone is NOT off.
 */
export function isTuiOptedOut(): boolean {
  return readPersistedTuiSetting() === 'default'
}

const USAGE_TEXT = [
  'Usage: /tui [classic|fullscreen|status|on|off|toggle]',
  '',
  '  (no args)   Toggle flicker-free TUI mode (alternate screen buffer)',
  '  classic     Use the classic (non-fullscreen) renderer (alias: default, off)',
  '  fullscreen  Use the fullscreen renderer (alias: on)',
  '  status      Show current TUI mode state',
  '',
  'TUI mode uses the ANSI alternate screen buffer (\\x1b[?1049h) so the',
  'Claude Code UI occupies a clean full-screen area with no scroll-back',
  'flicker.  Preference is stored in settings.tui and ~/.claude/.tui-mode',
  'and takes effect on the next session start.',
  '',
  'Shell-profile integration (auto-enable on every start):',
  '  [ -f "$HOME/.claude/.tui-mode" ] && export CLAUDE_CODE_NO_FLICKER=1',
  '',
  'Environment override:',
  '  CLAUDE_CODE_NO_FLICKER=1   force on (overrides settings)',
  '  CLAUDE_CODE_NO_FLICKER=0   force off (overrides settings)',
].join('\n')

/**
 * Official env inject for child relaunch after /tui switch.
 * Full process relaunch (OLt/PNe) is denser; densable path records the target
 * so bounce detection (`isTuiJustSwitchedFromFullscreen`) can fire on next session.
 */
export function buildTuiJustSwitchedEnv(
  target: 'fullscreen' | 'default',
): Record<string, string> {
  return {
    CLAUDE_CODE_TUI_JUST_SWITCHED: target,
    CLAUDE_CODE_TUI_ASKED: target,
  }
}

/**
 * Official 2.1.326 (#182): when `/tui` saved `target` but an override (env var,
 * managed/project/local/--settings tui, tmux -CC, Windows SSH, crash canary)
 * still forces the other renderer, explain what keeps the renderer.
 */
function getKeptRendererWarning(
  target: 'fullscreen' | 'default',
): string | null {
  try {
    const reason = getFullscreenGateReason({ ignoreSessionLatch: true })
    if (reason === 'bg_forced_on') return null
    const effective = fullscreenModeForGateReason(reason)
    if (effective === target) return null
    return `Still the ${formatRendererLabel(effective)} renderer · ${explainTuiKeptRenderer(reason, target)}`
  } catch {
    return null
  }
}

/**
 * Official bounce: env was fullscreen and user is switching to default.
 * Used for product-feedback / downsell survey gating on denser paths.
 */
export function isTuiBounceToDefault(
  target: 'fullscreen' | 'default',
): boolean {
  return target === 'default' && isTuiJustSwitchedFromFullscreen()
}

/** densable 2.1.234 Cmt+Rmt / W4e / iyt inputs from AppState when available. */
export type TuiRelaunchCarryInput = {
  toolPermissionContext?: import('../../types/permissions.js').ToolPermissionContext
  effort?: unknown
  /** densable `t.taskRegistry.all()` — AppState.tasks for iyt. */
  tasks?: Record<string, import('../../tasks/types.js').TaskState>
  /** official Ake y — session messages for leftover zL. */
  messages?: readonly import('../../types/message.js').Message[]
  /** official getProactivityLevel() — leftover AppState.proactivityLevel. */
  getProactivityLevel?: () => unknown
  proactivityLevel?: unknown
  /** official Ake C — storageV5 pass-through to leftover zL. */
  storageV5?: unknown
  /** official Ake m — leftover zL `{responseStreaming}`. */
  responseStreaming?: boolean
}

function logTuiRefused(
  meta: Record<string, boolean | number | undefined>,
): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logEvent } =
      require('../../services/analytics/index.js') as typeof import('../../services/analytics/index.js')
    logEvent('tengu_tui_refused', meta)
  } catch {
    // analytics optional
  }
}

/**
 * densable W4e + iyt gate (p) — UYh / active-task refuse + tengu_tui_refused.
 * `deferred` marks the post-xve second check (analytics only).
 * Returns refuse message or null when carryable.
 */
export function getTuiRelaunchRefuseMessage(
  target: 'fullscreen' | 'default',
  carry?: TuiRelaunchCarryInput,
  opts: { deferred?: boolean } = {},
): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getTuiUncarriableReasons, formatTuiUncarriableRefuseMessage } =
      require('../../utils/tuiRelaunchCarry.js') as typeof import('../../utils/tuiRelaunchCarry.js')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getForkRestrictedLaunchConfig } =
      require('../../utils/forkReplayLaunchConfig.js') as typeof import('../../utils/forkReplayLaunchConfig.js')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getEmptyToolPermissionContext } =
      require('../../Tool.js') as typeof import('../../Tool.js')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getTuiRelaunchBlocker, formatTuiActiveTaskRefuseMessage } =
      require('../../utils/tuiRelaunchBlocker.js') as typeof import('../../utils/tuiRelaunchBlocker.js')
    const ctx = carry?.toolPermissionContext ?? getEmptyToolPermissionContext()
    const reasons = getTuiUncarriableReasons(
      ctx,
      getForkRestrictedLaunchConfig(),
    )
    if (reasons.length > 0) {
      logTuiRefused({ uncarriable: true })
      return formatTuiUncarriableRefuseMessage(target, reasons)
    }
    const blocker = getTuiRelaunchBlocker(carry?.tasks ?? {})
    if (blocker !== undefined) {
      logTuiRefused({
        active_tasks: blocker.activeTasks,
        comment_monitor: blocker.kind === 'comment_monitor',
        ...(opts.deferred ? { deferred: true } : {}),
      })
      return formatTuiActiveTaskRefuseMessage(blocker)
    }
    return null
  } catch {
    return null
  }
}

/**
 * densable Zpc — preference already saved; iyt blocks restart → nfo copy.
 */
export function getTuiRelaunchSavedBlockerMessage(
  target: 'fullscreen' | 'default',
  carry?: TuiRelaunchCarryInput,
): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getTuiRelaunchBlocker, formatTuiActiveTaskSavedMessage } =
      require('../../utils/tuiRelaunchBlocker.js') as typeof import('../../utils/tuiRelaunchBlocker.js')
    const blocker = getTuiRelaunchBlocker(carry?.tasks ?? {})
    if (blocker === undefined) return null
    logTuiRefused({
      active_tasks: blocker.activeTasks,
      comment_monitor: blocker.kind === 'comment_monitor',
      deferred: true,
    })
    return formatTuiActiveTaskSavedMessage(target, blocker.kind)
  } catch {
    return null
  }
}

/** Official CU() refuse — screen-reader mode ignores settings.tui. */
export const SCREEN_READER_TUI_NO_EFFECT =
  'Screen-reader mode always uses the classic renderer, so the tui setting has no effect while it is active.'

export const TUI_RELAUNCH_FAILED_OFF_BOX =
  "Couldn't switch renderers (detail withheld on this connection). The setting was saved; restart Claude Code to apply it."

/** Official gRr.catch / Rsr copy after persist. */
export function formatTuiRelaunchFailedMessage(
  detail: string,
  withholdDetail?: boolean,
): string {
  if (withholdDetail === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getIsNonInteractiveSession } =
        require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js')
      withholdDetail = getIsNonInteractiveSession()
    } catch {
      withholdDetail = false
    }
  }
  if (withholdDetail) {
    return TUI_RELAUNCH_FAILED_OFF_BOX
  }
  return `Couldn't switch renderers — ${detail}. The setting was saved; restart Claude Code to apply it.`
}

/**
 * densable gRr/oyt after /tui setting save — Qdo launcher gate, then
 * acceptTuiRelaunch (zZe child env + tAt spawn). Returns official failure
 * copy when spawn/Qdo fails; process.exit on successful spawn.
 */
async function applyTuiRelaunchAfterSwitch(
  target: 'fullscreen' | 'default',
  carry?: TuiRelaunchCarryInput,
): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { assertProcessWrapperRunnableForRelaunch } =
      require('../../utils/processWrapper.js') as typeof import('../../utils/processWrapper.js')
    assertProcessWrapperRunnableForRelaunch()
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { acceptTuiRelaunch } =
      require('../../utils/cliRelaunch.js') as typeof import('../../utils/cliRelaunch.js')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getChromeFlagOverride, getSessionId } =
      require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js')
    const chromeFlag = getChromeFlagOverride()
    const chromeExtraArgs =
      chromeFlag !== undefined
        ? [chromeFlag ? '--chrome' : '--no-chrome']
        : undefined
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { transcriptHasBytes } =
      require('../../utils/sessionStorage.js') as typeof import('../../utils/sessionStorage.js')
    const hasNonEmptyTranscript = await transcriptHasBytes()
    // official Ake zL(y,"relaunch",{responseStreaming:m},C) — leftover host.
    // Ake is NOT `_G`/Mhr: keep injectTuiSwitch default (TUI_JUST_SWITCHED).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { snapshotSessionForRelaunch, withRelaunchKet } =
      require('../../utils/sessionRelaunchSnapshot.js') as typeof import('../../utils/sessionRelaunchSnapshot.js')
    const persist = await snapshotSessionForRelaunch(
      carry?.messages ?? [],
      'relaunch',
      { responseStreaming: carry?.responseStreaming },
      carry?.storageV5,
    )
    // Omit screenReaderEnv so buildTuiRelaunchPlan uses getScreenReaderChildEnv
    // (official zZe). Passing {} is truthy and would strip CLAUDE_AX_SCREEN_READER.
    const result = await withRelaunchKet(persist, () =>
      acceptTuiRelaunch({
        target,
        sessionId: getSessionId(),
        hasNonEmptyTranscript,
        extraArgs: chromeExtraArgs,
        toolPermissionContext: carry?.toolPermissionContext,
        effort: carry?.effort,
        proactivity: {
          proactivityLevel:
            carry?.getProactivityLevel?.() ?? carry?.proactivityLevel,
          toolPermissionContext: carry?.toolPermissionContext,
        },
      }),
    )
    if (result.mode === 'spawned' && result.spawn.ok) {
      process.exit(result.spawn.status ?? 0)
    }
    if (result.mode === 'spawned' && !result.spawn.ok) {
      return formatTuiRelaunchFailedMessage(result.spawn.error)
    }
    return null
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    return formatTuiRelaunchFailedMessage(detail)
  }
}

async function refuseBeforeTuiPersist(
  target: 'fullscreen' | 'default',
  carry?: TuiRelaunchCarryInput,
): Promise<string | null> {
  let refuse = getTuiRelaunchRefuseMessage(target, carry)
  if (refuse) return refuse
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { flushBeforeTuiRelaunchCheck } =
      require('../../utils/tuiRelaunchBlocker.js') as typeof import('../../utils/tuiRelaunchBlocker.js')
    await flushBeforeTuiRelaunchCheck()
  } catch {
    // densable xve catches via xe
  }
  refuse = getTuiRelaunchRefuseMessage(target, carry, { deferred: true })
  return refuse
}

async function enableTui(
  carry?: TuiRelaunchCarryInput,
): Promise<LocalCommandResult> {
  const refuse = await refuseBeforeTuiPersist('fullscreen', carry)
  if (refuse) {
    return { type: 'text', value: refuse }
  }
  const markerPath = getTuiMarkerPath()
  mkdirSync(getClaudeConfigHomeDir(), { recursive: true })
  writeFileSync(markerPath, new Date().toISOString(), 'utf8')
  const settingsResult = persistTuiSettings('fullscreen')
  // densable FJi — /tui fullscreen clears sticky auto-disable + strikes.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { clearFullscreenStickyAutoDisable } =
      require('../../utils/fullscreen.js') as typeof import('../../utils/fullscreen.js')
    clearFullscreenStickyAutoDisable()
  } catch {
    // optional
  }
  // Densable residual: mark intended renderer for next process (official injects on relaunch).
  Object.assign(process.env, buildTuiJustSwitchedEnv('fullscreen'))
  const savedBlock = getTuiRelaunchSavedBlockerMessage('fullscreen', carry)
  if (savedBlock) {
    return { type: 'text', value: savedBlock }
  }
  const relaunchFail = await applyTuiRelaunchAfterSwitch('fullscreen', carry)
  if (relaunchFail) {
    return { type: 'text', value: relaunchFail }
  }
  const keptWarning = getKeptRendererWarning('fullscreen')
  return {
    type: 'text',
    value: [
      '## TUI mode enabled',
      '',
      `Marker written: \`${markerPath}\``,
      'settings.tui set to `fullscreen`',
      settingsResult.error
        ? `Warning: could not persist settings.tui (${settingsResult.error.message})`
        : '',
      keptWarning ?? '',
      '',
      'Flicker-free alternate-screen rendering will be active on the next',
      'session start.  Add this to your shell profile to make it permanent:',
      '',
      '  [ -f "$HOME/.claude/.tui-mode" ] && export CLAUDE_CODE_NO_FLICKER=1',
      '',
      'To disable: `/tui off`',
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

async function disableTui(
  carry?: TuiRelaunchCarryInput,
): Promise<LocalCommandResult> {
  const markerPath = getTuiMarkerPath()
  const hadMarker = existsSync(markerPath)
  const hadOptOut = isTuiOptedOut()
  if (!hadMarker && hadOptOut) {
    return {
      type: 'text',
      value: 'TUI mode was not active.',
    }
  }
  const refuse = await refuseBeforeTuiPersist('default', carry)
  if (refuse) {
    return { type: 'text', value: refuse }
  }
  if (hadMarker) {
    unlinkSync(markerPath)
  }
  // Always persist settings.tui=default — under official default-on fullscreen,
  // removing the marker alone does not opt out (isFullscreenEnvEnabled → true).
  const settingsResult = persistTuiSettings('default')
  // Official bounce: env was fullscreen and target is default.
  const bounce = isTuiBounceToDefault('default')
  Object.assign(process.env, buildTuiJustSwitchedEnv('default'))
  const savedBlock = getTuiRelaunchSavedBlockerMessage('default', carry)
  if (savedBlock) {
    return { type: 'text', value: savedBlock }
  }
  const relaunchFail = await applyTuiRelaunchAfterSwitch('default', carry)
  if (relaunchFail) {
    return { type: 'text', value: relaunchFail }
  }
  const keptWarning = getKeptRendererWarning('default')
  return {
    type: 'text',
    value: [
      '## TUI mode disabled',
      '',
      hadMarker
        ? `Marker removed: \`${markerPath}\``
        : 'Marker was already absent.',
      'settings.tui set to `default` (opts out of default-on fullscreen)',
      settingsResult.error
        ? `Warning: could not persist settings.tui (${settingsResult.error.message})`
        : '',
      keptWarning ?? '',
      '',
      'Standard (non-alternate-screen) rendering will be used on the next',
      'session start (unless CLAUDE_CODE_NO_FLICKER=1 forces on).',
      '',
      bounce
        ? 'Bounce detected (fullscreen → default). Product feedback may prompt on denser paths.'
        : '',
      'To re-enable: `/tui on`',
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

export async function callTui(
  args: string,
  carry?: TuiRelaunchCarryInput,
): Promise<LocalCommandResult> {
  const rawSub = args.trim().toLowerCase()
  const sub = rawSub === 'classic' ? 'default' : rawSub

  // ── status ──────────────────────────────────────────────────────────
  if (sub === 'status') {
    const enabled = isTuiModeEnabled()
    const markerPath = getTuiMarkerPath()
    const settingsTui = readPersistedTuiSetting()
    const envVal = process.env.CLAUDE_CODE_NO_FLICKER
    let envLine: string
    if (envVal === '1' || envVal === 'true') {
      envLine = 'CLAUDE_CODE_NO_FLICKER=1 (forced on via env var)'
    } else if (envVal === '0' || envVal === 'false') {
      envLine = 'CLAUDE_CODE_NO_FLICKER=0 (forced off via env var)'
    } else {
      envLine = 'CLAUDE_CODE_NO_FLICKER not set'
    }
    let effective: string
    try {
      effective = isFullscreenEnvEnabled()
        ? 'fullscreen (effective)'
        : 'default (effective)'
    } catch {
      effective = 'unknown'
    }
    // densable /tui status suffixes for crash_auto_off / sticky / pending.
    let canarySuffix = ''
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getCrashAutoOff, isFullscreenStickyAutoDisabled } =
        require('../../utils/fullscreen.js') as typeof import('../../utils/fullscreen.js')
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getGlobalConfig } =
        require('../../utils/config.js') as typeof import('../../utils/config.js')
      // densable BLOCK E: sticky-only → repeatedly-failed; crashAutoOff OR
      // pending → didn't-finish (do not OR sticky with crashAutoOff).
      if (isFullscreenStickyAutoDisabled()) {
        canarySuffix =
          '(fullscreen was turned off on this machine after it repeatedly failed to start; /tui fullscreen retries)'
      } else if (
        getCrashAutoOff() ||
        Object.keys(getGlobalConfig().fullscreenBootPending ?? {}).length > 0
      ) {
        canarySuffix =
          "(a fullscreen launch on this machine didn't finish starting last time; /tui fullscreen retries)"
      }
    } catch {
      // optional
    }
    return {
      type: 'text',
      value: [
        '## TUI Mode Status',
        '',
        `  Marker file:  ${enabled ? 'present' : 'absent'} (\`${markerPath}\`)`,
        `  settings.tui: ${settingsTui ?? '(unset — default-on fullscreen)'}`,
        `  Marker mode:  ${enabled ? 'enabled' : 'disabled'}`,
        `  Effective:    ${effective}`,
        `  Env var:      ${envLine}`,
        canarySuffix ? `  Canary:       ${canarySuffix}` : '',
        '',
        'Note: changes take effect on the next session start.',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  }

  // Official CU() — screen-reader mode always uses the classic renderer.
  // Must run before persist / relaunch (status is read-only and stays allowed).
  if (
    sub === 'on' ||
    sub === 'fullscreen' ||
    sub === 'off' ||
    sub === 'default' ||
    sub === '' ||
    sub === 'toggle'
  ) {
    if (isScreenReaderModeEnabled()) {
      return { type: 'text', value: SCREEN_READER_TUI_NO_EFFECT }
    }
  }

  // ── on / fullscreen ──────────────────────────────────────────────────
  if (sub === 'on' || sub === 'fullscreen') {
    return await enableTui(carry)
  }

  // ── off / default ────────────────────────────────────────────────────
  if (sub === 'off' || sub === 'default') {
    return await disableTui(carry)
  }

  // ── toggle ───────────────────────────────────────────────────────────
  // Under default-on: toggle off when currently effective fullscreen OR
  // user has opted in; toggle on when settings.tui=default.
  if (sub === '' || sub === 'toggle') {
    if (isTuiOptedOut()) {
      return await enableTui(carry)
    }
    // Opted in via marker/settings, or default-on with no preference → off.
    if (isTuiOptedIn() || isFullscreenEnvEnabled()) {
      return await disableTui(carry)
    }
    return await enableTui(carry)
  }

  // ── unknown subcommand ───────────────────────────────────────────────
  return {
    type: 'text',
    value: [`Unknown subcommand: "${sub}"`, '', USAGE_TEXT].join('\n'),
  }
}

const TUI_COMPLETION_OPTIONS = [
  {
    value: 'classic',
    description: 'Use the classic (non-fullscreen) renderer',
  },
  {
    value: 'fullscreen',
    description: 'Use the fullscreen alternate-screen renderer',
  },
  { value: 'status', description: 'Show current TUI renderer status' },
] as const

export async function getTuiArgumentCompletions(prefix: string) {
  const query = prefix.trim().toLowerCase()
  const items = TUI_COMPLETION_OPTIONS.map(opt => ({
    value: opt.value,
    description: opt.description,
    isFinal: true,
    appendSpace: false,
  }))
  return query ? items.filter(item => item.value.startsWith(query)) : items
}

const tuiCommand = {
  type: 'local-jsx',
  name: 'tui',
  description: 'Set the terminal UI renderer (classic | fullscreen)',
  isHidden: false,
  isEnabled: () => !getIsNonInteractiveSession(),
  argumentHint: '[classic|fullscreen]',
  getArgumentCompletions: (args: string) => getTuiArgumentCompletions(args),
  bridgeSafe: true,
  getBridgeInvocationError: (args: string) =>
    args.trim()
      ? undefined
      : 'Use /tui classic/fullscreen/status/on/off/toggle over Remote Control.',
  load: () => import('./panel.js'),
} satisfies Command

export const tuiNonInteractive: Command = {
  type: 'local',
  name: 'tui',
  description:
    'Toggle flicker-free TUI mode (alternate screen buffer). Subcommands: on, off, status',
  isHidden: false,
  isEnabled: () => getIsNonInteractiveSession(),
  supportsNonInteractive: true,
  bridgeSafe: true,
  load: async () => ({
    call: async (args, context) => {
      let carry: TuiRelaunchCarryInput | undefined
      try {
        const state = context.getAppState?.()
        if (
          state?.toolPermissionContext ||
          state?.tasks ||
          context.messages ||
          context.getProactivityLevel ||
          context.storageV5 !== undefined ||
          state?.proactivityLevel !== undefined
        ) {
          carry = {
            toolPermissionContext: state?.toolPermissionContext,
            effort: state ? pdSessionEffort(state) : undefined,
            tasks: state?.tasks,
            messages: context.messages,
            getProactivityLevel: context.getProactivityLevel,
            storageV5: context.storageV5,
            proactivityLevel: state?.proactivityLevel,
          }
        }
      } catch {
        carry = undefined
      }
      return callTui(args, carry)
    },
  }),
}

export default tuiCommand
