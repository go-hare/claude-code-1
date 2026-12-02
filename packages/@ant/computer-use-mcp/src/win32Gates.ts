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

function normalizeExeBasename(id: string): string {
  const base = id.toLowerCase().split(/[\\/]/).pop() ?? ''
  return base.replace(/\.exe$/, '').trim()
}

function grantMatchesWindowTitle(grant: AppGrant, titleLower: string): boolean {
  const displayLower = grant.displayName.toLowerCase().trim()
  if (displayLower.length >= 2 && titleLower.includes(displayLower)) {
    return true
  }
  const base = normalizeExeBasename(grant.bundleId)
  if (base.length >= 2 && titleLower.includes(base)) {
    return true
  }
  return false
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
 * Match a Windows target window (by HWND and/or title) against session grants,
 * policy blocklist, user deny list, and category-capped effective tier.
 */
export function matchWindowToGrant(
  windowInfo: { hwnd?: string; title?: string },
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
  const label = title || hwnd || 'the target window'
  const userDeniedSet = new Set(overrides.userDeniedBundleIds)

  if (isPolicyDenied(hwnd || undefined, title)) {
    return {
      allowed: false,
      denial: {
        text: `"${label}" is blocked by policy for computer use.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  if (hwnd && userDeniedSet.has(hwnd)) {
    return {
      allowed: false,
      denial: {
        text: `"${label}" is in the user's denied applications list.`,
        errorKind: 'app_not_granted',
      },
    }
  }

  let matchedGrant: AppGrant | undefined
  if (hwnd) {
    matchedGrant = overrides.allowedApps.find(
      g =>
        g.bundleId === hwnd || g.bundleId.toLowerCase() === hwnd.toLowerCase(),
    )
  }
  if (!matchedGrant && title) {
    const titleLower = title.toLowerCase()
    matchedGrant = overrides.allowedApps.find(g =>
      grantMatchesWindowTitle(g, titleLower),
    )
  }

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
    userDeniedSet.has(matchedGrant.bundleId) ||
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

  // Cap effective tier using both the stored grant tier and live title/bundle
  // category classification so binding a terminal/browser/trading window can
  // never escalate past its category tier.
  const grantTier: CuAppPermTier = matchedGrant.tier ?? 'full'
  const inferredTier: CuAppPermTier = getDefaultTierForApp(
    matchedGrant.bundleId,
    title || matchedGrant.displayName,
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
    { hwnd: status.hwnd, title: status.title },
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
  candidate: { hwnd?: string; title?: string },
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
  T extends { hwnd: string; pid: number; title: string },
>(windows: readonly T[], overrides: ComputerUseOverrides): T[] {
  return windows.filter(
    w =>
      matchWindowToGrant({ hwnd: w.hwnd, title: w.title }, overrides).allowed,
  )
}

const TERMINAL_MATCH_TOKENS: Record<
  'wt' | 'powershell' | 'cmd',
  readonly string[]
> = {
  wt: ['windows terminal', 'windowsterminal', 'wt', 'terminal'],
  powershell: ['powershell', 'pwsh', 'windows powershell'],
  cmd: ['command prompt', 'cmd'],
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
  const tokens = TERMINAL_MATCH_TOKENS[terminalKind]
  const userDeniedSet = new Set(overrides.userDeniedBundleIds)

  const matchedGrant = overrides.allowedApps.find(g => {
    const displayLower = g.displayName.toLowerCase()
    const base = normalizeExeBasename(g.bundleId)
    return tokens.some(tok => displayLower.includes(tok) || base === tok)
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
