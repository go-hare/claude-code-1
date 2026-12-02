/**
 * Unified allowlist, policy-deny, user-deny, and tier permission gates for
 * Windows ComputerUse MCP tools (`virtual_mouse`, `virtual_keyboard`,
 * `status_indicator`, `mouse_wheel`, `activate_window`, `prompt_respond`,
 * `open_terminal`, `bind_window`, `click_element`, `type_into_element`,
 * `window_management`).
 */

import {
  getDefaultTierForApp,
  getDeniedCategoryForApp,
  isPolicyDenied,
} from './deniedApps.js'
import type {
  AppGrant,
  ComputerUseHostAdapter,
  ComputerUseOverrides,
  CuAppPermTier,
} from './types.js'

export type Win32GateActionKind =
  | 'mouse_position'
  | 'mouse'
  | 'mouse_full'
  | 'keyboard'

export interface Win32GateDenial {
  text: string
  errorKind:
    | 'allowlist_empty'
    | 'app_not_granted'
    | 'tier_insufficient'
    | 'grant_flag_required'
    | 'state_conflict'
}

const TIER_RANK: Record<CuAppPermTier, number> = {
  read: 0,
  click: 1,
  full: 2,
}

const TIER_ANTI_SUBVERSION =
  ' Do not attempt to work around this restriction — never use AppleScript, ' +
  'System Events, shell commands, or any other method to send clicks or ' +
  'keystrokes to this app.'

export function minPermTier(a: CuAppPermTier, b: CuAppPermTier): CuAppPermTier {
  return TIER_RANK[a] <= TIER_RANK[b] ? a : b
}

export function win32TierSatisfies(
  grantTier: CuAppPermTier | undefined,
  actionKind: Win32GateActionKind,
): boolean {
  const tier = grantTier ?? 'full'
  if (actionKind === 'mouse_position') return true
  if (actionKind === 'keyboard' || actionKind === 'mouse_full') {
    return tier === 'full'
  }
  return tier === 'click' || tier === 'full'
}

function normalizeWinPath(id: string): string {
  return id.trim().replace(/\//g, '\\').toLowerCase()
}

function normalizeExeBasename(id: string): string {
  const base = id.toLowerCase().split(/[\\/]/).pop() ?? ''
  return base.replace(/\.exe$/, '').trim()
}

function hasPathSeparator(id: string): boolean {
  return /[\\/]/.test(id)
}

function isNumericHwnd(id: string): boolean {
  return /^\d+$/.test(id.trim())
}

export interface WindowIdentity {
  hwnd?: string
  title?: string
  executablePath?: string
  processName?: string
}

/**
 * Strictly match a window's real process identity (executable path or
 * executable basename) against an approved grant. Never matches against
 * arbitrary window title substrings.
 */
function grantMatchesWindowProcess(
  grant: AppGrant,
  identity: WindowIdentity,
): boolean {
  const grantId = grant.bundleId.trim()
  if (!grantId) return false

  const rawExePath = identity.executablePath?.trim() ?? ''
  const rawProcName = identity.processName?.trim() ?? ''
  const rawHwnd = identity.hwnd?.trim() ?? ''
  const candidatePath =
    rawExePath || (rawHwnd && !isNumericHwnd(rawHwnd) ? rawHwnd : '')
  const candidateBase = rawProcName
    ? normalizeExeBasename(rawProcName)
    : candidatePath
      ? normalizeExeBasename(candidatePath)
      : ''

  if (!candidatePath && !candidateBase) {
    return false
  }

  const normGrantPath = normalizeWinPath(grantId)
  if (candidatePath) {
    const normCandidatePath = normalizeWinPath(candidatePath)
    if (normCandidatePath === normGrantPath) {
      return true
    }
    // When both the grant and window provide full executable paths, require an
    // exact normalized path match so an untrusted binary in another directory
    // cannot impersonate a granted executable by filename alone.
    if (hasPathSeparator(candidatePath) && hasPathSeparator(grantId)) {
      return false
    }
  }

  const grantBase = normalizeExeBasename(grantId)
  return grantBase.length > 0 && candidateBase === grantBase
}

export type WindowGrantMatchResult =
  | {
      allowed: true
      grant: AppGrant
      effectiveTier: CuAppPermTier
      displayName: string
    }
  | {
      allowed: false
      denial: Win32GateDenial
    }

/**
 * Match a Windows target window (by real process executable path / process
 * name, never window title substring) against session grants, policy
 * blocklist, user deny list, and category-capped effective tier.
 */
export function matchWindowToGrant(
  windowInfo: WindowIdentity,
  overrides: ComputerUseOverrides,
): WindowGrantMatchResult {
  if (overrides.allowedApps.length === 0) {
    return {
      allowed: false,
      denial: {
        text: 'No applications are granted for this session. Call request_access first.',
        errorKind: 'allowlist_empty',
      },
    }
  }

  const hwnd = windowInfo.hwnd?.trim() ?? ''
  const title = windowInfo.title?.trim() ?? ''
  const executablePath = windowInfo.executablePath?.trim() ?? ''
  const processName = windowInfo.processName?.trim() ?? ''
  const bundleHint = executablePath || processName || hwnd || undefined
  const label =
    title || processName || executablePath || hwnd || 'the target window'
  const userDeniedSet = new Set(overrides.userDeniedBundleIds)
  const userDeniedLowerSet = new Set(
    overrides.userDeniedBundleIds.map(id => normalizeWinPath(id)),
  )

  if (isPolicyDenied(bundleHint, title || processName)) {
    return {
      allowed: false,
      denial: {
        text: `"${label}" is blocked by policy for computer use.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  const isIdUserDenied = (id: string): boolean =>
    id.length > 0 &&
    (userDeniedSet.has(id) || userDeniedLowerSet.has(normalizeWinPath(id)))

  if (
    isIdUserDenied(hwnd) ||
    isIdUserDenied(executablePath) ||
    isIdUserDenied(processName)
  ) {
    return {
      allowed: false,
      denial: {
        text: `"${label}" is in the user's denied applications list.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  const matchedGrant = overrides.allowedApps.find(g =>
    grantMatchesWindowProcess(g, windowInfo),
  )

  if (!matchedGrant) {
    return {
      allowed: false,
      denial: {
        text: `"${label}" is not in the allowed applications for this session. Call request_access first.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  if (
    isIdUserDenied(matchedGrant.bundleId) ||
    isPolicyDenied(matchedGrant.bundleId, matchedGrant.displayName)
  ) {
    return {
      allowed: false,
      denial: {
        text: `"${matchedGrant.displayName}" is denied for computer use.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  // Cap effective tier using both the stored grant tier and live process/title
  // category classification so binding a terminal/browser/trading window can
  // never escalate past its category tier.
  const grantTier: CuAppPermTier = matchedGrant.tier ?? 'full'
  const inferredTier: CuAppPermTier = getDefaultTierForApp(
    executablePath || matchedGrant.bundleId,
    title || processName || matchedGrant.displayName,
  )
  const effectiveTier = minPermTier(grantTier, inferredTier)

  return {
    allowed: true,
    grant: matchedGrant,
    effectiveTier,
    displayName: title || matchedGrant.displayName,
  }
}

export function buildTierInsufficientDenial(
  displayName: string,
  bundleId: string | undefined,
  effectiveTier: CuAppPermTier,
  actionKind: Win32GateActionKind,
): Win32GateDenial {
  if (effectiveTier === 'read') {
    const isBrowser =
      getDeniedCategoryForApp(bundleId, displayName) === 'browser'
    return {
      text:
        `"${displayName}" is granted at tier "read" — visible in screenshots only, no clicks or typing.` +
        (isBrowser
          ? ' Use the Claude-in-Chrome MCP for browser interaction.'
          : ' No interaction is permitted; ask the user to take any actions in this app themselves.') +
        TIER_ANTI_SUBVERSION,
      errorKind: 'tier_insufficient',
    }
  }

  if (actionKind === 'keyboard') {
    return {
      text:
        `"${displayName}" is granted at tier "click" — typing, key presses, and prompt responses require tier "full". ` +
        'For shell commands, use the Bash or PowerShell tool.' +
        TIER_ANTI_SUBVERSION,
      errorKind: 'tier_insufficient',
    }
  }

  return {
    text:
      `"${displayName}" is granted at tier "click" — right-click, drag-drop, window close, and modifier clicks require tier "full". ` +
      'Plain left-click and scroll are allowed here.' +
      TIER_ANTI_SUBVERSION,
    errorKind: 'tier_insufficient',
  }
}

/**
 * Verify that a bound Windows window exists, belongs to an approved non-denied
 * app in `overrides.allowedApps`, and has sufficient tier for `actionKind`.
 */
export async function verifyBoundWindowGate(
  adapter: ComputerUseHostAdapter,
  overrides: ComputerUseOverrides,
  actionKind: Win32GateActionKind,
): Promise<Win32GateDenial | null> {
  if (overrides.allowedApps.length === 0) {
    return {
      text: 'No applications are granted for this session. Call request_access first.',
      errorKind: 'allowlist_empty',
    }
  }

  if (!adapter.executor.getBindingStatus) {
    return {
      text: 'Cannot verify bound window identity — binding status API is unavailable.',
      errorKind: 'app_not_granted',
    }
  }

  const status = await adapter.executor.getBindingStatus()
  if (!status || !status.bound) {
    return {
      text: 'No window is currently bound. Use open_application or bind_window first.',
      errorKind: 'state_conflict',
    }
  }

  const match = matchWindowToGrant(
    {
      hwnd: status.hwnd,
      title: status.title,
      executablePath: status.executablePath,
      processName: status.processName,
    },
    overrides,
  )
  if (!match.allowed) {
    return match.denial
  }

  if (!win32TierSatisfies(match.effectiveTier, actionKind)) {
    return buildTierInsufficientDenial(
      match.displayName,
      match.grant.bundleId,
      match.effectiveTier,
      actionKind,
    )
  }

  return null
}

/**
 * Verify a candidate window before binding it via `bind_window`.
 */
export function verifyWindowCandidateForBind(
  candidate: WindowIdentity,
  overrides: ComputerUseOverrides,
): Win32GateDenial | null {
  const match = matchWindowToGrant(candidate, overrides)
  return match.allowed ? null : match.denial
}

/**
 * Filter `bind_window(action='list')` results so ungranted, user-denied, and
 * policy-denied windows are not exposed or selectable.
 */
export function filterVisibleWindowsByAllowlist<
  T extends {
    hwnd: string
    pid: number
    title: string
    executablePath?: string
    processName?: string
  },
>(windows: readonly T[], overrides: ComputerUseOverrides): T[] {
  return windows.filter(
    w =>
      matchWindowToGrant(
        {
          hwnd: w.hwnd,
          title: w.title,
          executablePath: w.executablePath,
          processName: w.processName,
        },
        overrides,
      ).allowed,
  )
}

const TERMINAL_EXE_BASENAMES: Record<
  'wt' | 'powershell' | 'cmd',
  readonly string[]
> = {
  wt: ['wt', 'windowsterminal'],
  powershell: ['powershell', 'pwsh'],
  cmd: ['cmd'],
}

const TERMINAL_DISPLAY_PATTERNS: Record<
  'wt' | 'powershell' | 'cmd',
  readonly RegExp[]
> = {
  wt: [/^(?:windows\s+terminal|wt)$/i, /\bwindows\s+terminal\b/i],
  powershell: [/^(?:windows\s+)?powershell$/i, /\b(?:powershell|pwsh)\b/i],
  cmd: [/^command\s+prompt$/i, /\bcommand\s+prompt\b/i, /\bcmd(?:\.exe)?\b/i],
}

/**
 * Gate `open_terminal`:
 * 1. Requires a non-empty allowlist.
 * 2. Unconditionally blocks arbitrary command execution (`agent === 'custom'`)
 *    so shell commands cannot bypass Bash/PowerShell permission checks.
 * 3. Requires an explicit matching terminal grant in `overrides.allowedApps`
 *    (not policy/user denied) at tier `"full"` (standard terminal grants are
 *    `"click"`-only and therefore rejected) AND the `systemKeyCombos` high-tier
 *    approval flag.
 */
export function verifyTerminalLaunchGate(
  opts: {
    agent: string
    command?: string
    terminal?: 'wt' | 'powershell' | 'cmd'
  },
  overrides: ComputerUseOverrides,
): Win32GateDenial | null {
  if (overrides.allowedApps.length === 0) {
    return {
      text: 'No applications are granted for this session. Call request_access first.',
      errorKind: 'allowlist_empty',
    }
  }

  if (opts.agent === 'custom') {
    return {
      text:
        'Arbitrary command execution via open_terminal (agent="custom") is blocked by computer-use policy. ' +
        'Use the Bash or PowerShell tool so standard shell permission checks apply.' +
        TIER_ANTI_SUBVERSION,
      errorKind: 'tier_insufficient',
    }
  }

  const terminalKind = opts.terminal ?? 'powershell'
  const exeBasenames = TERMINAL_EXE_BASENAMES[terminalKind]
  const displayPatterns = TERMINAL_DISPLAY_PATTERNS[terminalKind]
  const userDeniedSet = new Set(overrides.userDeniedBundleIds)

  const matchedGrant = overrides.allowedApps.find(g => {
    const base = normalizeExeBasename(g.bundleId)
    if (exeBasenames.includes(base)) return true
    const displayTrimmed = g.displayName.trim()
    return displayPatterns.some(re => re.test(displayTrimmed))
  })

  if (!matchedGrant) {
    return {
      text:
        `Terminal ("${terminalKind}") is not in the allowed applications for this session. ` +
        'Call request_access first, or use the Bash / PowerShell tool for shell commands.',
      errorKind: 'app_not_granted',
    }
  }

  if (
    userDeniedSet.has(matchedGrant.bundleId) ||
    isPolicyDenied(matchedGrant.bundleId, matchedGrant.displayName)
  ) {
    return {
      text: `"${matchedGrant.displayName}" is denied for computer use.`,
      errorKind: 'app_not_granted',
    }
  }

  // Standard terminal grants land at tier "click" via deniedApps.ts; executing
  // a command inside a newly spawned terminal requires explicit "full" tier.
  const grantTier: CuAppPermTier = matchedGrant.tier ?? 'click'
  if (grantTier !== 'full') {
    return {
      text:
        `"${matchedGrant.displayName}" is granted at tier "${grantTier}" — launching commands in a terminal requires explicit "full" tier approval. ` +
        'For shell commands, use the Bash or PowerShell tool.' +
        TIER_ANTI_SUBVERSION,
      errorKind: 'tier_insufficient',
    }
  }

  if (!overrides.grantFlags.systemKeyCombos) {
    return {
      text:
        'open_terminal requires the `systemKeyCombos` high-tier grant flag via request_access. ' +
        'For shell commands, use the Bash or PowerShell tool.',
      errorKind: 'grant_flag_required',
    }
  }

  return null
}
