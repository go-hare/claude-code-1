import type { z } from 'zod/v4'
import type { ToolPermissionContext } from 'src/Tool.js'
import { buildOutsideReadUnanalyzableAsk } from 'src/utils/permissions/outsideReads.js'
import type { PermissionResult } from 'src/utils/permissions/PermissionResult.js'
import { isSandboxFencingOutsideReads } from 'src/utils/sandbox/sandbox-adapter.js'
import type { BashTool } from '../BashTool.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'

const UNANALYZABLE_BASH_MISS_KINDS = new Set([
  'too-complex',
  'semantics',
  'multi-cd',
  'shell-operators',
  'cd-git-compound',
  'process-substitution',
  'loop-later-pass',
])

/**
 * Official 2.1.328 `Jpt` + `PIn`: when `blockReadsOutsideWorkingDirectories`
 * is active and the sandbox is NOT fencing outside reads, upgrade any
 * unanalyzable `bashMissKind` ask to `buildOutsideReadUnanalyzableAsk`
 * (`circuitBreaker: 'outsideReadsBlocked'`, bypass-immune, not classifier-routed).
 */
export function upgradeUnanalyzableAskForOutsideReads(
  result: PermissionResult,
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
): PermissionResult {
  if (result.behavior !== 'ask') return result
  const reason = result.decisionReason as
    | { type?: string; reason?: string; bashMissKind?: string }
    | undefined
  if (
    reason?.type !== 'other' ||
    reason.bashMissKind === undefined ||
    !UNANALYZABLE_BASH_MISS_KINDS.has(reason.bashMissKind)
  ) {
    return result
  }
  if (
    toolPermissionContext.blockReadsOutsideWorkingDirectories === true &&
    !isSandboxFencingOutsideReadsForCall(input, toolPermissionContext)
  ) {
    return buildOutsideReadUnanalyzableAsk(
      reason.reason ?? result.message,
    ) as unknown as PermissionResult
  }
  return result
}

export function isSandboxFencingOutsideReadsForCall(
  input: z.infer<typeof BashTool.inputSchema>,
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return (
    toolPermissionContext.servedCall !== true &&
    shouldUseSandbox(input) &&
    isSandboxFencingOutsideReads()
  )
}
