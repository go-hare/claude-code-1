import type { ToolPermissionContext } from 'src/Tool.js'
import {
  buildOutsideReadUnanalyzableAsk,
  isAutoModeOrPlanActingAsAuto,
} from 'src/utils/permissions/outsideReads.js'
import type { PermissionResult } from 'src/utils/permissions/PermissionResult.js'
import { isSandboxFencingOutsideReads } from 'src/utils/sandbox/sandbox-adapter.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'
import type { BashToolInput } from '../types.js'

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
 * Official 2.1.349 (#364): When `permissions.blockReadsOutsideWorkingDirectories`
 * is on in auto mode or plan mode (acting as auto), do NOT force a hard
 * `outsideReadsBlocked` ask on ordinary shell commands — let auto mode's
 * classifier decide instead (`Read` still refuses outside files).
 */
export function shouldBypassOutsideReadShellAskForAutoMode(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  if (toolPermissionContext.servedCall === true) {
    return toolPermissionContext.mode === 'auto'
  }
  return (
    isAutoModeOrPlanActingAsAuto(toolPermissionContext.mode, false) ||
    (toolPermissionContext.mode === 'plan' &&
      toolPermissionContext.prePlanMode === 'auto')
  )
}

/**
 * Official 2.1.328 `Jpt` + `PIn` + 2.1.349 (#364): when
 * `blockReadsOutsideWorkingDirectories` is active, the sandbox is NOT fencing
 * outside reads, and we are NOT in auto/plan mode (where auto mode's classifier
 * decides), upgrade any unanalyzable `bashMissKind` ask to
 * `buildOutsideReadUnanalyzableAsk`.
 */
export function upgradeUnanalyzableAskForOutsideReads(
  result: PermissionResult,
  input: BashToolInput,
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
    !shouldBypassOutsideReadShellAskForAutoMode(toolPermissionContext) &&
    !isSandboxFencingOutsideReadsForCall(input, toolPermissionContext)
  ) {
    return buildOutsideReadUnanalyzableAsk(
      reason.reason ?? result.message,
    ) as unknown as PermissionResult
  }
  return result
}

export function isSandboxFencingOutsideReadsForCall(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return (
    toolPermissionContext.servedCall !== true &&
    shouldUseSandbox(input) &&
    isSandboxFencingOutsideReads()
  )
}

/**
 * Official 2.1.349 (#364): True when `blockReadsOutsideWorkingDirectories`
 * should emit a hard `outsideReadsBlocked` ask for an unanalyzable Bash
 * command (false when fenced by the sandbox OR when in auto/plan mode so auto
 * mode's classifier decides).
 */
export function isOutsideReadsBlockedAndUnfencedForBash(
  input: BashToolInput,
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return (
    toolPermissionContext.blockReadsOutsideWorkingDirectories === true &&
    !shouldBypassOutsideReadShellAskForAutoMode(toolPermissionContext) &&
    !isSandboxFencingOutsideReadsForCall(input, toolPermissionContext)
  )
}

const SENSITIVE_SHELL_VAR_NAME_RE =
  /^(?:PATH|LD_.*|DYLD_.*|BASH_ENV|ENV|IFS|HOME|TMPDIR|SHELL|PWD|OLDPWD|NODE_OPTIONS|NODE_PATH|PYTHONPATH|CLASSPATH|RUBYLIB|PERL5?LIB|PERL5OPT|GOFLAGS|RUSTFLAGS|PS4|PROMPT4|CDPATH|GLOBIGNORE|BASH_XTRACEFD|ZDOTDIR|FPATH|SRT_SSH_PROXY_COMMAND|GIT_SSH_COMMAND|GIT_CONFIG_.*)$/

const BENIGN_STANDALONE_VAR_ASSIGN_RE =
  /^([A-Za-z_][A-Za-z0-9_]*)=((?:'[^']*'|"(?:\\.|[^"$`\\])*"|[A-Za-z0-9_./:@,+-]*))$/

/**
 * Official 2.1.352 (#277): Detect a benign standalone shell variable
 * assignment (such as `X=1` in `X=1; ls`) when running on the legacy
 * `splitCommand` path early in a session before tree-sitter finishes loading.
 * Rejects `+=` appends, sensitive/execution-affecting env vars (`PATH`,
 * `LD_*`, `BASH_ENV`, `PWD`, `GIT_SSH_COMMAND`, etc.), and any expansion
 * syntax (`$`, backticks, command substitution).
 */
export function isBenignStandaloneShellVarAssignment(segment: string): boolean {
  const trimmed = segment.trim()
  const match = BENIGN_STANDALONE_VAR_ASSIGN_RE.exec(trimmed)
  if (!match) return false
  const varName = match[1]!
  if (SENSITIVE_SHELL_VAR_NAME_RE.test(varName)) return false
  return true
}

/**
 * Official 2.1.352 (#277): On the legacy `parse-unavailable` fallback path
 * early in a session, strip benign standalone variable assignments (like
 * `X=1` in `X=1; ls`) when at least one non-assignment command remains,
 * matching the tree-sitter AST path where `variable_assignment` nodes are not
 * emitted as standalone subcommands.
 */
export function filterBenignStandaloneVarAssignments(
  subcommands: readonly string[],
): string[] {
  const remaining = subcommands.filter(
    seg => !isBenignStandaloneShellVarAssignment(seg),
  )
  return remaining.length > 0 ? remaining : [...subcommands]
}
