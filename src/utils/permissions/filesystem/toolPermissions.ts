import {
  CLAUDE_FOLDER_PERMISSION_PATTERN,
  FILE_EDIT_TOOL_NAME,
  GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN,
} from 'src/tools/FileEditTool/constants.js'
import { GLOB_TOOL_NAME } from 'src/tools/GlobTool/prompt.js'
import type { z } from 'zod/v4'
import type { AnyObject, Tool, ToolPermissionContext } from '../../../Tool.js'
import { walkPermissionPaths } from '../../fsOperations.js'
import { expandPath } from '../../path.js'
import { isPathInLocalMarketplacePluginSync } from '../../plugins/marketplaceManager.js'
import { SETTING_SOURCES } from '../../settings/constants.js'
import { getSettingsForSource } from '../../settings/settings.js'
import {
  matchSandboxFilesystemAskPath,
  resolveSandboxFilesystemAskPaths,
} from '../../sandbox/adapter/pathPolicy.js'
import { isEvalConfined } from '../evalConfined.js'
import { contextBlocksOutsideReads } from '../outsideReads.js'
import type {
  PermissionAskDecision,
  PermissionDecision,
  PermissionDenyDecision,
} from '../PermissionResult.js'
import type { PermissionUpdate } from '../PermissionUpdateSchema.js'
import {
  isAutomountMapPath,
  isKernelRedirectPath,
  isNetRootPath,
  isNetworkBrowsePath,
  isTrustedNetworkPath,
  isUncOrNtPath,
  isWslUncPath,
} from '../trustedNetworkDirectories.js'
import {
  checkEditableInternalPath,
  checkReadableInternalPath,
} from './internalPaths.js'
import {
  denySymlinkLeafWrite,
  getClaudeSkillScope,
  shouldHonorAllowForServedCall,
  unresolvedPathDeny,
} from './pathHelpers.js'
import {
  matchingAllowRuleForAllPaths,
  matchingRuleForInput,
} from './pathRuleMatching.js'
import {
  checkPathSafetyForAutoEdit,
  claudeSegmentCountAfterCwd,
  hasNonClaudeAutoEditSafetyBlock,
  hasSuspiciousWindowsPathPatternForTrust,
  isBlockedDeviceOrProcessPath,
  isClaudeSignInFilePath,
  isJsonOrSettingsPathForWriteBlock,
  isModsFolderWithUnsafeSymlink,
} from './protectedPaths.js'
import {
  allWorkingDirectories,
  defaultPathAccessAsk,
  denyBlockedOutsideReadsForFileTool,
  denyRestrictedFileToolOutsideCwd,
  formatCaseOnlyHint,
  generateSuggestions,
  pathInAllowedWorkingPath,
  pathInWorkingDirectorySet,
  symlinkCarryForWorkingDirectorySet,
  symlinkCarrySentence,
  workingDirectoriesForOutsideReadFence,
} from './workingDirectories.js'

const BLOCK_WRITES_OUTSIDE_MESSAGE =
  'Writes outside the working directories are blocked (permissions.blockWritesOutsideWorkingDirectories). Add the directory with /add-dir, or remove that setting.'

const BLOCK_WRITES_SETTINGS_MESSAGE =
  'Writes to Claude Code settings files are blocked while permissions.blockWritesOutsideWorkingDirectories is on, because a settings file can lift that block. While a managed settings folder cannot be resolved, any .json file counts as one.'

const BLOCK_WRITES_OUTSIDE_WHY =
  'the permissions.blockWritesOutsideWorkingDirectories setting blocks writes outside the working directories.'

export type ToolPermissionContextWithWriteBlock = ToolPermissionContext & {
  blockWritesOutsideWorkingDirectories?: boolean
}

function contextBlocksOutsideWrites(
  context: ToolPermissionContextWithWriteBlock,
): boolean {
  return context.blockWritesOutsideWorkingDirectories === true
}

export function settingsHaveBlockWritesOutsideWorkingDirectories(): boolean {
  if (isEvalConfined()) return false
  return SETTING_SOURCES.some(source => {
    const perms = getSettingsForSource(source)?.permissions as
      | { blockWritesOutsideWorkingDirectories?: boolean }
      | undefined
    return perms?.blockWritesOutsideWorkingDirectories === true
  })
}

/**
 * Official 325 `Ufn(e, n, r)` (#1354): returns an error message if
 * `permissions.blockWritesOutsideWorkingDirectories` blocks writing to `path`
 * (either because it is outside working directories or because it is a settings/json file).
 */
export function checkBlockWritesOutsideWorkingDirectories(
  path: string,
  context: ToolPermissionContextWithWriteBlock,
  precomputedPathsToCheck?: readonly string[],
): string | undefined {
  const paths = precomputedPathsToCheck ?? [expandPath(path)]
  for (const p of paths) {
    const denyRule = matchingRuleForInput(p, context, 'edit', 'deny')
    if (denyRule) {
      return `Permission to edit ${path} has been denied.`
    }
  }
  if (!contextBlocksOutsideWrites(context)) return undefined
  const writeFenceDirs = workingDirectoriesForOutsideReadFence(context)
  if (!pathInWorkingDirectorySet(path, writeFenceDirs, paths)) {
    const carry = symlinkCarryForWorkingDirectorySet(
      path,
      writeFenceDirs,
      paths,
    )
    const caseHint = formatCaseOnlyHint(path, writeFenceDirs, carry)
    return `${path}${caseHint}: ${BLOCK_WRITES_OUTSIDE_MESSAGE}`
  }
  if (isJsonOrSettingsPathForWriteBlock(paths)) {
    return `${path}: ${BLOCK_WRITES_SETTINGS_MESSAGE}`
  }
  return undefined
}

/**
 * Official 325 `hDo` (#1354): deny file-tool writes outside working directories
 * or to settings/json files when `permissions.blockWritesOutsideWorkingDirectories` is on.
 */
export function denyBlockedOutsideWritesForFileTool(
  path: string,
  context: ToolPermissionContextWithWriteBlock,
  precomputedPathsToCheck?: readonly string[],
): PermissionDenyDecision | null {
  if (!contextBlocksOutsideWrites(context)) return null
  const paths = precomputedPathsToCheck ?? [expandPath(path)]
  const writeFenceDirs = workingDirectoriesForOutsideReadFence(context)
  if (!pathInWorkingDirectorySet(path, writeFenceDirs, paths)) {
    const carry = symlinkCarryForWorkingDirectorySet(
      path,
      writeFenceDirs,
      paths,
    )
    const caseHint = formatCaseOnlyHint(path, writeFenceDirs, carry)
    return {
      behavior: 'deny',
      message: `${path}${caseHint}: ${BLOCK_WRITES_OUTSIDE_WHY}`,
      decisionReason: {
        type: 'other',
        reason: BLOCK_WRITES_OUTSIDE_MESSAGE,
      },
      blockedPath: carry?.carriedOut ? carry.landing : path,
    }
  }
  if (isJsonOrSettingsPathForWriteBlock(paths)) {
    return {
      behavior: 'deny',
      message: `${path}: ${BLOCK_WRITES_SETTINGS_MESSAGE}`,
      decisionReason: {
        type: 'other',
        reason: BLOCK_WRITES_SETTINGS_MESSAGE,
      },
      blockedPath: path,
    }
  }
  return null
}

function askSandboxFilesystemPath(
  pathsToCheck: readonly string[],
  actionVerb: 'read from' | 'write to',
): PermissionAskDecision | null {
  const askPaths = resolveSandboxFilesystemAskPaths()
  if (askPaths.length === 0) return null
  for (const pathToCheck of pathsToCheck) {
    const matched = matchSandboxFilesystemAskPath(pathToCheck, askPaths)
    if (matched !== null) {
      const reason = `Path matches "${matched}" listed in sandbox.filesystem.ask and requires approval`
      return {
        behavior: 'ask',
        message: `Claude requested permissions to ${actionVerb} ${pathToCheck}, which matches "${matched}" in sandbox.filesystem.ask.`,
        decisionReason: {
          type: 'other',
          reason,
        },
        suppressAlwaysAllowRule: true,
      }
    }
  }
  return null
}

function askOther(message: string, reason: string): PermissionAskDecision {
  return {
    behavior: 'ask',
    message,
    decisionReason: { type: 'other', reason },
  }
}

/**
 * Gold `Xe` — network-shape read ask returns a non-classifier-approvable
 * `safetyCheck` so PreToolUse hook `allow`, `bypassPermissions`, and auto mode
 * cannot silently approve UNC/automount/kernel-redirect reads (#205).
 */
function askNetworkSafetyCheck(
  message: string,
  reason: string,
): PermissionAskDecision {
  return {
    behavior: 'ask',
    message,
    decisionReason: {
      type: 'safetyCheck',
      classifierApprovable: false,
      reason,
    },
  }
}

function isUntrustedUncForRead(
  spelling: string,
  trusted: ToolPermissionContext['trustedNetworkDirectories'],
): boolean {
  return (
    isUncOrNtPath(spelling) &&
    !isWslUncPath(spelling) &&
    !isTrustedNetworkPath(spelling, trusted)
  )
}

function isUntrustedNetAutomount(
  spelling: string,
  trusted: ToolPermissionContext['trustedNetworkDirectories'],
): boolean {
  return (
    (isAutomountMapPath(spelling) || isNetRootPath(spelling)) &&
    !isTrustedNetworkPath(spelling, trusted)
  )
}

function isUntrustedNetworkBrowse(
  spelling: string,
  trusted: ToolPermissionContext['trustedNetworkDirectories'],
): boolean {
  return (
    isNetworkBrowsePath(spelling) && !isTrustedNetworkPath(spelling, trusted)
  )
}

function isUntrustedKernelRedirect(
  spelling: string,
  trusted: ToolPermissionContext['trustedNetworkDirectories'],
): boolean {
  return (
    isKernelRedirectPath(spelling) && !isTrustedNetworkPath(spelling, trusted)
  )
}

/**
 * densable `a6n` @179653234 — network-shape ask after deny+kl.
 */
function askNetworkReadDefense(
  tool: Tool,
  input: { [key: string]: unknown },
  path: string,
  context: ToolPermissionContext,
  pathsToCheck: readonly string[],
): PermissionAskDecision | null {
  const trusted = context.trustedNetworkDirectories
  if (isUntrustedNetAutomount(path, trusted)) {
    return askNetworkSafetyCheck(
      `Claude requested permissions to read from ${path}, which is under the /net automount map and could trigger a DNS lookup and NFS mount to a remote host.`,
      'Automount -hosts path detected (defense-in-depth check)',
    )
  }
  if (isUntrustedNetworkBrowse(path, trusted)) {
    return askNetworkSafetyCheck(
      `Claude requested permissions to read from ${path}, which is under the /Network automount browse surface and could trigger a directory-service lookup and mount to a remote host.`,
      'Automount browse surface detected (defense-in-depth check)',
    )
  }
  if (isUntrustedKernelRedirect(path, trusted)) {
    return askNetworkSafetyCheck(
      `Claude requested permissions to read from ${path}, which is under /.vol, /.file, /.nofollow or /.resolve (paths the macOS kernel redirects) and could reach a network mount, triggering a DNS lookup and mount to a remote host.`,
      'Kernel-resolved path prefix (/.vol etc.) detected (defense-in-depth check)',
    )
  }
  for (const spelling of pathsToCheck) {
    if (isUntrustedUncForRead(spelling, trusted)) {
      return askNetworkSafetyCheck(
        `Claude requested permissions to read from ${path}, which appears to be a UNC path that could access network resources.`,
        'UNC path detected (defense-in-depth check)',
      )
    }
    if (isUntrustedNetAutomount(spelling, trusted)) {
      return askNetworkSafetyCheck(
        `Claude requested permissions to read from ${path}, which is under the /net automount map and could trigger a DNS lookup and NFS mount to a remote host.`,
        'Automount -hosts path detected (defense-in-depth check)',
      )
    }
    if (isUntrustedNetworkBrowse(spelling, trusted)) {
      return askNetworkSafetyCheck(
        `Claude requested permissions to read from ${path}, which is under the /Network automount browse surface and could trigger a directory-service lookup and mount to a remote host.`,
        'Automount browse surface detected (defense-in-depth check)',
      )
    }
    if (isUntrustedKernelRedirect(spelling, trusted)) {
      return askNetworkSafetyCheck(
        `Claude requested permissions to read from ${path}, which is under /.vol, /.file, /.nofollow or /.resolve (paths the macOS kernel redirects) and could reach a network mount, triggering a DNS lookup and mount to a remote host.`,
        'Kernel-resolved path prefix (/.vol etc.) detected (defense-in-depth check)',
      )
    }
  }
  if (tool.name === GLOB_TOOL_NAME) {
    const pattern = input.pattern
    if (typeof pattern === 'string') {
      if (isUntrustedUncForRead(pattern, trusted)) {
        return askNetworkSafetyCheck(
          `Claude requested permissions to glob ${pattern}, which appears to be a UNC pattern that could access network resources.`,
          'UNC glob pattern detected (defense-in-depth check)',
        )
      }
      if (isUntrustedNetAutomount(pattern, trusted)) {
        return askNetworkSafetyCheck(
          `Claude requested permissions to glob ${pattern}, which is under the /net automount map and could trigger a DNS lookup and NFS mount to a remote host.`,
          'Automount -hosts glob pattern detected (defense-in-depth check)',
        )
      }
      if (isUntrustedNetworkBrowse(pattern, trusted)) {
        return askNetworkSafetyCheck(
          `Claude requested permissions to glob ${pattern}, which is under the /Network automount browse surface and could trigger a directory-service lookup and mount to a remote host.`,
          'Automount browse surface glob pattern detected (defense-in-depth check)',
        )
      }
      if (isUntrustedKernelRedirect(pattern, trusted)) {
        return askNetworkSafetyCheck(
          `Claude requested permissions to glob ${pattern}, which is under /.vol, /.file, /.nofollow or /.resolve (paths the macOS kernel redirects) and could reach a network mount, triggering a DNS lookup and mount to a remote host.`,
          'Kernel-resolved path prefix (/.vol etc.) glob pattern detected (defense-in-depth check)',
        )
      }
    }
  }
  for (const spelling of pathsToCheck) {
    if (hasSuspiciousWindowsPathPatternForTrust(spelling, trusted)) {
      return askOther(
        `Claude requested permissions to read from ${path}, which contains a suspicious Windows path pattern that requires manual approval.`,
        'Path contains suspicious Windows-specific patterns (alternate data streams, short names, long path prefixes, or three or more consecutive dots) that require manual verification',
      )
    }
  }
  return null
}

/**
 * Permission result for read permission for the specified tool & tool input
 */
export function checkReadPermissionForTool(
  tool: Tool,
  input: { [key: string]: unknown },
  toolPermissionContext: ToolPermissionContext,
): PermissionDecision {
  if (typeof tool.getPath !== 'function') {
    return {
      behavior: 'ask',
      message: `Claude requested permissions to use ${tool.name}, but you haven't granted it yet.`,
    }
  }
  const path = tool.getPath(input)

  // Get paths to check (includes both original and resolved symlinks).
  // Computed once here and threaded through checkWritePermissionForTool →
  // checkPathSafetyForAutoEdit → pathInAllowedWorkingPath to avoid redundant
  // existsSync/lstatSync/realpathSync syscalls on the same path (previously
  // 6× = 30 syscalls per Read permission check).
  const walk = walkPermissionPaths(path)
  const pathsToCheck = walk.paths

  // 3. Check for READ-SPECIFIC deny rules first - check both the original path and resolved symlink path
  // SECURITY: This must come before any allow checks (including "edit access implies read access")
  // to prevent bypassing explicit read deny rules
  for (const pathToCheck of pathsToCheck) {
    const denyRule = matchingRuleForInput(
      pathToCheck,
      toolPermissionContext,
      'read',
      'deny',
    )
    if (denyRule) {
      return {
        behavior: 'deny',
        message: `Permission to read ${path} has been denied.`,
        decisionReason: {
          type: 'rule',
          rule: denyRule,
        },
      }
    }
  }

  // gold checkRead: after deny rules, `restricted||blockReads` runs `kl`
  // with Aln (when blockReads) **before** ask rules, edit-implies-read, and
  // Aw working-dir allow. ProjectSettings additionalDirectories must not
  // skip the fence.
  const absolutePath = expandPath(path)
  const outsideReads = contextBlocksOutsideReads(toolPermissionContext)
  const internalReadResult = checkReadableInternalPath(
    absolutePath,
    input,
    toolPermissionContext.restricted,
    {
      blockOutsideReads: outsideReads,
      readBlockFence: outsideReads,
    },
    pathsToCheck,
  )
  const restrictedReadDeny = denyRestrictedFileToolOutsideCwd(
    path,
    toolPermissionContext,
    pathsToCheck,
    () => internalReadResult,
  )
  if (restrictedReadDeny) {
    return restrictedReadDeny
  }
  const blockedOutsideReadDeny = denyBlockedOutsideReadsForFileTool(
    path,
    toolPermissionContext,
    pathsToCheck,
    () => internalReadResult,
  )
  if (blockedOutsideReadDeny) {
    return blockedOutsideReadDeny
  }

  // gold Iv: `else if (h.unresolved) return Cl("read from", g)` — only when
  // restricted/blockReads fence did not already return. EACCES-without-hop
  // is not unresolved (gold Rt `j`).
  if (walk.unresolved) {
    return unresolvedPathDeny('read from', path)
  }

  // gold a6n @179653234 — after deny+kl, before ask rules. UNC / automount /
  // kernel-redirect ask unless Le(trustedNetworkDirectories). WSL UNC (Il)
  // is not a network share. Suspicious Windows TX is last in a6n.
  const networkAsk = askNetworkReadDefense(
    tool,
    input,
    path,
    toolPermissionContext,
    pathsToCheck,
  )
  if (networkAsk) {
    return networkAsk
  }

  // 4. Check for READ-SPECIFIC ask rules - check both the original path and resolved symlink path
  // SECURITY: This must come before implicit allow checks to ensure explicit ask rules are honored
  for (const pathToCheck of pathsToCheck) {
    const askRule = matchingRuleForInput(
      pathToCheck,
      toolPermissionContext,
      'read',
      'ask',
    )
    if (askRule) {
      return {
        behavior: 'ask',
        message: `Claude requested permissions to read from ${path}, but you haven't granted it yet.`,
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
      }
    }
  }
  const sandboxReadAsk = askSandboxFilesystemPath(pathsToCheck, 'read from')
  if (sandboxReadAsk) {
    return sandboxReadAsk
  }

  // 5. Edit access implies read access (but only if no read-specific deny/ask rules exist)
  // We check this after read-specific rules so that explicit read restrictions take precedence
  const editResult = checkWritePermissionForTool(
    tool,
    input,
    toolPermissionContext,
    pathsToCheck,
  )
  if (editResult.behavior === 'allow') {
    return editResult
  }

  // 6. Allow reads in working directories
  const isInWorkingDir = pathInAllowedWorkingPath(
    path,
    toolPermissionContext,
    pathsToCheck,
  )
  if (isInWorkingDir) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'mode',
        mode: 'default',
      },
    }
  }

  // 7. Allow reads from internal harness paths (session-memory, plans, tool-results)
  if (
    internalReadResult.behavior !== 'passthrough' &&
    shouldHonorAllowForServedCall(internalReadResult, toolPermissionContext)
  ) {
    return internalReadResult
  }

  // 8. Check for allow rules — require ALL spellings (original + symlink targets)
  // to satisfy allow-rule matching so symlinks inside an allowed root cannot escape.
  const allowRule = matchingAllowRuleForAllPaths(
    path,
    pathsToCheck,
    toolPermissionContext,
    'read',
  )
  if (allowRule) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'rule',
        rule: allowRule,
      },
    }
  }

  // 12. Default to asking for permission
  // gold xl("read from") — carried-out symlink stamps blockedPath.
  return defaultPathAccessAsk(
    'read from',
    path,
    toolPermissionContext,
    pathsToCheck,
    generateSuggestions(path, 'read', toolPermissionContext, pathsToCheck),
  )
}

/**
 * Permission result for write permission for the specified tool & tool input.
 *
 * @param precomputedPathsToCheck - Optional cached result of
 *   `getPathsForPermissionCheck(tool.getPath(input))`. Callers MUST derive this
 *   from the same `tool` and `input` in the same synchronous frame — `path` is
 *   re-derived internally for error messages and internal-path checks, so a
 *   stale value would silently check deny rules for the wrong path.
 */
export function checkWritePermissionForTool<Input extends AnyObject>(
  tool: Tool<Input>,
  input: z.infer<Input>,
  toolPermissionContext: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
): PermissionDecision {
  // Official 2.1.326 #307 / #309: refuse file-tool writes to Claude Code's
  // sign-in files (e.g. `.credentials.json`, `.device-keys.json`) and blocked
  // device/process files (`/dev/*`, `/proc/*`).
  let precomputedWalk: { paths: string[]; unresolved: boolean } | undefined
  if (typeof tool.getPath === 'function') {
    const rawTarget = tool.getPath(input)
    if (rawTarget) {
      precomputedWalk = precomputedPathsToCheck
        ? { paths: [...precomputedPathsToCheck], unresolved: false }
        : walkPermissionPaths(rawTarget)
      if (isClaudeSignInFilePath(rawTarget)) {
        const msg = `Cannot write to Claude Code sign-in file ${rawTarget}. Sign-in files such as .credentials.json are protected from modification by file tools.`
        return {
          behavior: 'deny',
          message: msg,
          decisionReason: {
            type: 'safetyCheck',
            reason: msg,
            classifierApprovable: false,
            circuitBreaker: 'claudeSettingsFile',
          },
          blockedPath: rawTarget,
        }
      }
      if (isBlockedDeviceOrProcessPath(rawTarget, precomputedWalk.paths)) {
        const msg = `Cannot write to device or process file ${rawTarget}.`
        return {
          behavior: 'deny',
          message: msg,
          decisionReason: { type: 'other', reason: msg },
          blockedPath: rawTarget,
        }
      }
      // Official 2.1.326 #235: edits in a session's mods folder ask when any
      // link there points to an unreadable or network path.
      if (isModsFolderWithUnsafeSymlink(rawTarget)) {
        const msg = `Editing inside mods folder requires confirmation because it contains a symlink to an unreadable or network path: ${rawTarget}`
        return {
          behavior: 'ask',
          message: msg,
          decisionReason: {
            type: 'safetyCheck',
            reason: msg,
            classifierApprovable: false,
          },
          blockedPath: rawTarget,
        }
      }
    }
  }
  const ns = nsWritePermissionForTool(
    tool,
    input,
    toolPermissionContext,
    precomputedPathsToCheck,
    precomputedWalk,
  )
  // gold FileWrite/Edit/NotebookEdit: `h=NS(…); return h.behavior==="deny"?h:pct(s,g)??h`
  if (ns.behavior === 'deny') return ns
  if (typeof tool.getPath !== 'function') return ns
  return denySymlinkLeafWrite(tool.getPath(input)) ?? ns
}

function nsWritePermissionForTool<Input extends AnyObject>(
  tool: Tool<Input>,
  input: z.infer<Input>,
  toolPermissionContext: ToolPermissionContext,
  precomputedPathsToCheck?: readonly string[],
  precomputedWalk?: { paths: string[]; unresolved: boolean },
): PermissionDecision {
  if (typeof tool.getPath !== 'function') {
    return {
      behavior: 'ask',
      message: `Claude requested permissions to use ${tool.name}, but you haven't granted it yet.`,
    }
  }
  const path = tool.getPath(input)

  // 1. Check for deny rules - check both the original path and resolved symlink path
  const walk =
    precomputedWalk ??
    (precomputedPathsToCheck
      ? { paths: [...precomputedPathsToCheck], unresolved: false }
      : walkPermissionPaths(path))
  const pathsToCheck = walk.paths
  for (const pathToCheck of pathsToCheck) {
    const denyRule = matchingRuleForInput(
      pathToCheck,
      toolPermissionContext,
      'edit',
      'deny',
    )
    if (denyRule) {
      return {
        behavior: 'deny',
        message: `Permission to edit ${path} has been denied.`,
        decisionReason: {
          type: 'rule',
          rule: denyRule,
        },
      }
    }
  }

  // 1.5. Allow writes to internal editable paths (plan files, scratchpad)
  // This MUST come before isDangerousFilePathToAutoEdit check since .claude is a dangerous directory
  const absolutePathForEdit = expandPath(path)
  const internalEditResult = checkEditableInternalPath(
    absolutePathForEdit,
    input,
    toolPermissionContext.restricted,
  )
  if (
    internalEditResult.behavior !== 'passthrough' &&
    shouldHonorAllowForServedCall(internalEditResult, toolPermissionContext)
  ) {
    return internalEditResult
  }
  const restrictedWriteDeny = denyRestrictedFileToolOutsideCwd(
    path,
    toolPermissionContext,
    pathsToCheck,
  )
  if (restrictedWriteDeny) {
    return restrictedWriteDeny
  }
  const outsideWriteDeny = denyBlockedOutsideWritesForFileTool(
    path,
    toolPermissionContext,
    pathsToCheck,
  )
  if (outsideWriteDeny) {
    return outsideWriteDeny
  }

  // gold NS: after zo/UNC early returns, before session .claude allow.
  // `if (h.unresolved) return Cl("write to", g)`
  if (walk.unresolved) {
    return unresolvedPathDeny('write to', path)
  }

  // 1.6. Check for .claude/** allow rules BEFORE safety checks
  // This allows session-level permissions to bypass the safety blocks for .claude/
  // We only allow this for session-level rules to prevent users from accidentally
  // permanently granting broad access to their .claude/ folder.
  //
  // matchingRuleForInput returns the first match across all sources. If the user
  // also has a broader Edit(.claude) rule in userSettings (e.g. from sandbox
  // write-allow conversion), that rule would be found first and its source check
  // below would fail. Scope the search to session-only rules so the dialog's
  // "allow Claude to edit its own settings for this session" option actually works.
  const claudeFolderAllowRule = matchingAllowRuleForAllPaths(
    path,
    pathsToCheck,
    {
      ...toolPermissionContext,
      alwaysAllowRules: {
        session: toolPermissionContext.alwaysAllowRules.session ?? [],
      },
    },
    'edit',
  )
  if (claudeFolderAllowRule) {
    // Check if this rule is scoped under .claude/ (project or global).
    // Accepts both the broad patterns ('/.claude/**', '~/.claude/**') and
    // narrowed ones like '/.claude/skills/my-skill/**' so users can grant
    // session access to a single skill without also exposing settings.json
    // or hooks/. ALL spellings (original + symlink targets) already matched
    // the session rule via matchingAllowRuleForAllPaths; reject '..' and
    // enforce non-.claude safety checks so sensitive files (.bashrc, .git/,
    // .mcp.json, settings files under narrowed skill rules, etc.) still flow
    // through checkPathSafetyForAutoEdit.
    const ruleContent = claudeFolderAllowRule.ruleValue.ruleContent
    const isBroadClaudeRule =
      ruleContent === CLAUDE_FOLDER_PERMISSION_PATTERN ||
      ruleContent === GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN
    // densable wit: session .claude allow is skipped while mode==="plan"
    // (plan must not auto-write via Edit(.claude/**) allow).
    // gold NS: skip session .claude allow when TX(trusted), Xa>1
    // (.claude nested after cwd), or any non-.claude auto-edit safety block
    // triggers. Plan already skipped above.
    const skipSessionClaudeAllow =
      pathsToCheck.some(spelling =>
        hasSuspiciousWindowsPathPatternForTrust(
          spelling,
          toolPermissionContext.trustedNetworkDirectories,
        ),
      ) ||
      pathsToCheck.some(spelling => claudeSegmentCountAfterCwd(spelling) > 1) ||
      hasNonClaudeAutoEditSafetyBlock(pathsToCheck, {
        allowClaudeSettingsFile: isBroadClaudeRule,
        trustedNetworkDirectories:
          toolPermissionContext.trustedNetworkDirectories,
      })
    if (
      toolPermissionContext.mode !== 'plan' &&
      !skipSessionClaudeAllow &&
      ruleContent &&
      (ruleContent.startsWith(CLAUDE_FOLDER_PERMISSION_PATTERN.slice(0, -2)) ||
        ruleContent.startsWith(
          GLOBAL_CLAUDE_FOLDER_PERMISSION_PATTERN.slice(0, -2),
        )) &&
      !ruleContent.includes('..') &&
      ruleContent.endsWith('/**')
    ) {
      return {
        behavior: 'allow',
        updatedInput: input,
        decisionReason: {
          type: 'rule',
          rule: claudeFolderAllowRule,
        },
      }
    }
  }

  // 1.7. Check comprehensive safety validations (Windows patterns, Claude config, dangerous files)
  // This MUST come before checking allow rules to prevent users from accidentally granting
  // permission to edit protected files
  const safetyCheck = checkPathSafetyForAutoEdit(
    path,
    pathsToCheck,
    toolPermissionContext.trustedNetworkDirectories,
  )
  if (!safetyCheck.safe) {
    // SDK suggestion: if under .claude/skills/{name}/, emit the narrowed
    // session-scoped addRules that step 1.6 will honor on the next call.
    // Everything else (.claude/settings.json, .git/, .vscode/, .idea/) falls
    // back to generateSuggestions — its setMode suggestion doesn't bypass
    // this check, but preserving it avoids a surprising empty array.
    const skillScope = getClaudeSkillScope(path)
    const safetySuggestions: PermissionUpdate[] = skillScope
      ? [
          {
            type: 'addRules',
            rules: [
              {
                toolName: FILE_EDIT_TOOL_NAME,
                ruleContent: skillScope.pattern,
              },
            ],
            behavior: 'allow',
            destination: 'session',
          },
        ]
      : generateSuggestions(path, 'write', toolPermissionContext, pathsToCheck)
    const failedCheck = safetyCheck as {
      safe: false
      message: string
      classifierApprovable: boolean
      circuitBreaker?:
        | 'dangerousRemoval'
        | 'backgroundOperator'
        | 'suspiciousWindowsPath'
        | 'outsideReadsBlocked'
        | 'claudeSettingsFile'
      also?: readonly string[]
    }
    // gold c6n: append Tl/Tln landing sentence and blockedPath.
    const carry = symlinkCarryForWorkingDirectorySet(
      path,
      allWorkingDirectories(toolPermissionContext),
      pathsToCheck,
    )
    const sentence = carry ? symlinkCarrySentence(path, carry) : null
    const message = sentence
      ? `${failedCheck.message} ${sentence}.`
      : failedCheck.message
    return {
      behavior: 'ask',
      message,
      suggestions: safetySuggestions,
      ...(carry !== null ? { blockedPath: carry.landing } : {}),
      decisionReason: {
        type: 'safetyCheck',
        reason: message,
        classifierApprovable: carry?.carriedOut
          ? false
          : failedCheck.classifierApprovable,
        ...(failedCheck.circuitBreaker
          ? { circuitBreaker: failedCheck.circuitBreaker }
          : {}),
        ...(failedCheck.also ? { also: failedCheck.also } : {}),
      },
    }
  }

  // 2. Check for ask rules - check both the original path and resolved symlink path
  for (const pathToCheck of pathsToCheck) {
    const askRule = matchingRuleForInput(
      pathToCheck,
      toolPermissionContext,
      'edit',
      'ask',
    )
    if (askRule) {
      return {
        behavior: 'ask',
        message: `Claude requested permissions to write to ${path}, but you haven't granted it yet.`,
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
      }
    }
  }
  const sandboxWriteAsk = askSandboxFilesystemPath(pathsToCheck, 'write to')
  if (sandboxWriteAsk) {
    return sandboxWriteAsk
  }

  // densable wit: after safety/ask rules, plan mode forces ask for writes
  // (before acceptEdits / Edit allow rules). Exception: internal plan/scratch
  // paths already returned above via checkEditableInternalPath.
  if (toolPermissionContext.mode === 'plan') {
    return {
      behavior: 'ask',
      message: `Cannot write to ${path} while in plan mode.`,
      decisionReason: {
        type: 'mode',
        mode: 'plan',
      },
      suggestions: generateSuggestions(
        path,
        'write',
        toolPermissionContext,
        pathsToCheck,
      ),
    }
  }

  // Official 2.1.339 (#57): Ask before editing files inside a plugin loaded from
  // a local marketplace folder in `default` and `acceptEdits` modes.
  if (
    (toolPermissionContext.mode === 'default' ||
      toolPermissionContext.mode === 'acceptEdits') &&
    pathsToCheck.some(p => isPathInLocalMarketplacePluginSync(p))
  ) {
    return {
      behavior: 'ask',
      message: `Claude requested permissions to edit ${path}, which is inside a plugin loaded from a local marketplace folder.`,
      decisionReason: {
        type: 'other',
        reason:
          'Editing a file inside a local marketplace plugin requires confirmation',
      },
    }
  }

  // 3. If in acceptEdits or sandboxBashMode mode, allow all writes in original cwd
  const isInWorkingDir = pathInAllowedWorkingPath(
    path,
    toolPermissionContext,
    pathsToCheck,
  )
  if (toolPermissionContext.mode === 'acceptEdits' && isInWorkingDir) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'mode',
        mode: toolPermissionContext.mode,
      },
    }
  }

  // 4. Check for allow rules — require ALL spellings (original + symlink targets)
  // to satisfy allow-rule matching so symlinks inside an allowed root cannot escape.
  const allowRule = matchingAllowRuleForAllPaths(
    path,
    pathsToCheck,
    toolPermissionContext,
    'edit',
  )
  if (allowRule) {
    return {
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'rule',
        rule: allowRule,
      },
    }
  }

  // 5. Default to asking for permission
  // gold xl("write to") — carried-out symlink is safetyCheck, not workingDir.
  return defaultPathAccessAsk(
    'write to',
    path,
    toolPermissionContext,
    pathsToCheck,
    generateSuggestions(path, 'write', toolPermissionContext, pathsToCheck),
  )
}
