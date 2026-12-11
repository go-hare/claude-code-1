/**
 * Official 2.1.339 (#2, #3) + 2.1.341 (#251): Account-switch protection when
 * resuming a conversation started under a different account, organization, or
 * API key.
 */

import { logEvent } from '../services/analytics/index.js'
import {
  getGlobalConfig,
  saveGlobalConfig,
  type GlobalConfig,
} from './config.js'
import { isEnvTruthy } from './envUtils.js'

export type SessionOwnerAuthKind = 'claudeai' | 'apiKey' | 'other'

export type SessionOwnerInfo = {
  accountUuid?: string
  accountEmail?: string
  organizationUuid?: string
  workspaceName?: string
  authKind: SessionOwnerAuthKind
}

export const ACCOUNT_MISMATCH_BLOCKED_NOTICE =
  'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.'

export const CHANGE_LOGIN_LABEL = 'Change login'

export const DONT_ASK_SAVE_ERROR =
  'Could not save the account dialog\'s "don\'t ask again" choice'

export function formatContinueAsLabel(targetLabel: string): string {
  return `Continue this session as ${targetLabel}`
}

export function formatDontAskAgainLabel(targetLabel: string): string {
  return `Continue, and don't ask again for ${targetLabel}`
}

export function formatForkCopyGuidance(sessionId: string): string {
  return `To continue in a copy, run claude --resume ${sessionId} --fork-session`
}

export function formatPrintModeAccountSwitchGuidance(): string {
  return 'To continue on the current sign-in, add --allow-account-switch (same session) or --fork-session (a copy)'
}

export function isAccountDialogDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isEnvTruthy(env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG)
}

export function sessionOwnerKey(owner: SessionOwnerInfo): string {
  if (owner.authKind === 'apiKey') {
    return `apiKey:${owner.organizationUuid ?? 'default'}`
  }
  const acct = owner.accountUuid ?? owner.accountEmail ?? 'unknown'
  const org = owner.organizationUuid ?? 'personal'
  return `${owner.authKind}:${acct}:${org}`
}

export function formatSessionOwnerDisplay(owner: SessionOwnerInfo): string {
  if (owner.authKind === 'apiKey') {
    return owner.workspaceName ? `API key (${owner.workspaceName})` : 'API key'
  }
  const base = owner.accountEmail ?? owner.accountUuid ?? 'current account'
  return owner.workspaceName ? `${base} (${owner.workspaceName})` : base
}

export function doSessionOwnersMatch(
  sessionOwner: SessionOwnerInfo | null | undefined,
  currentOwner: SessionOwnerInfo | null | undefined,
): boolean {
  if (!sessionOwner || !currentOwner) return true
  if (sessionOwner.authKind !== currentOwner.authKind) return false
  if (sessionOwner.authKind === 'apiKey') {
    if (
      sessionOwner.organizationUuid &&
      currentOwner.organizationUuid &&
      sessionOwner.organizationUuid !== currentOwner.organizationUuid
    ) {
      return false
    }
    return true
  }
  if (
    sessionOwner.accountUuid &&
    currentOwner.accountUuid &&
    sessionOwner.accountUuid !== currentOwner.accountUuid
  ) {
    return false
  }
  if (
    sessionOwner.organizationUuid &&
    currentOwner.organizationUuid &&
    sessionOwner.organizationUuid !== currentOwner.organizationUuid
  ) {
    return false
  }
  return true
}

export function isAccountMoveApproved(
  fromOwner: SessionOwnerInfo,
  toOwner: SessionOwnerInfo,
  config: Pick<GlobalConfig, 'approvedAccountMoves'> = getGlobalConfig(),
): boolean {
  const moves = config.approvedAccountMoves
  if (!moves || typeof moves !== 'object') return false
  const fromKey = sessionOwnerKey(fromOwner)
  const toKey = sessionOwnerKey(toOwner)
  const allowedTargets = moves[fromKey]
  return Array.isArray(allowedTargets) && allowedTargets.includes(toKey)
}

export function rememberApprovedAccountMove(
  fromOwner: SessionOwnerInfo,
  toOwner: SessionOwnerInfo,
): { saved: boolean; error?: string } {
  const fromKey = sessionOwnerKey(fromOwner)
  const toKey = sessionOwnerKey(toOwner)
  try {
    saveGlobalConfig(current => {
      const prevMoves = current.approvedAccountMoves ?? {}
      const existing = Array.isArray(prevMoves[fromKey])
        ? prevMoves[fromKey]!
        : []
      if (existing.includes(toKey)) {
        return current
      }
      return {
        ...current,
        approvedAccountMoves: {
          ...prevMoves,
          [fromKey]: [...existing, toKey],
        },
      }
    })
    logEvent('tengu_session_owner_move_remembered', {})
    return { saved: true }
  } catch {
    return { saved: false, error: DONT_ASK_SAVE_ERROR }
  }
}

export type SessionOwnerMismatchEvaluation =
  | { mismatch: false }
  | {
      mismatch: true
      bypassed: boolean
      bypassReason?: 'env' | 'flag' | 'remembered'
      interactiveNotice: string
      printGuidance: string
      forkGuidance: string
    }

/**
 * Evaluate whether resuming a session under `currentOwner` crosses an account
 * or organization boundary relative to `sessionOwner`.
 */
export function evaluateSessionOwnerMismatch(opts: {
  sessionId: string
  sessionOwner: SessionOwnerInfo | null | undefined
  currentOwner: SessionOwnerInfo | null | undefined
  allowAccountSwitch?: boolean
  env?: NodeJS.ProcessEnv
  config?: Pick<GlobalConfig, 'approvedAccountMoves'>
}): SessionOwnerMismatchEvaluation {
  if (doSessionOwnersMatch(opts.sessionOwner, opts.currentOwner)) {
    return { mismatch: false }
  }
  const fromOwner = opts.sessionOwner!
  const toOwner = opts.currentOwner!
  const forkGuidance = formatForkCopyGuidance(opts.sessionId)
  const printGuidance = formatPrintModeAccountSwitchGuidance()

  if (isAccountDialogDisabledByEnv(opts.env)) {
    return {
      mismatch: true,
      bypassed: true,
      bypassReason: 'env',
      interactiveNotice: ACCOUNT_MISMATCH_BLOCKED_NOTICE,
      printGuidance,
      forkGuidance,
    }
  }
  if (opts.allowAccountSwitch) {
    return {
      mismatch: true,
      bypassed: true,
      bypassReason: 'flag',
      interactiveNotice: ACCOUNT_MISMATCH_BLOCKED_NOTICE,
      printGuidance,
      forkGuidance,
    }
  }
  if (isAccountMoveApproved(fromOwner, toOwner, opts.config)) {
    return {
      mismatch: true,
      bypassed: true,
      bypassReason: 'remembered',
      interactiveNotice: ACCOUNT_MISMATCH_BLOCKED_NOTICE,
      printGuidance,
      forkGuidance,
    }
  }
  return {
    mismatch: true,
    bypassed: false,
    interactiveNotice: ACCOUNT_MISMATCH_BLOCKED_NOTICE,
    printGuidance,
    forkGuidance,
  }
}
