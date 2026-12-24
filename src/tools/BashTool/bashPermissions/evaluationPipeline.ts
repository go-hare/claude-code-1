import { feature } from 'bun:bundle'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { logEvent } from 'src/services/analytics/index.js'
import type { ToolUseContext } from 'src/Tool.js'
import { count } from 'src/utils/array.js'
import {
  checkSemantics,
  nodeTypeId,
  type ParseForSecurityResult,
  parseForSecurityFromAst,
  type Redirect,
  type SimpleCommand,
} from 'src/utils/bash/ast.js'
import {
  getCommandSubcommandPrefix,
  splitCommand_DEPRECATED,
} from 'src/utils/bash/commands.js'
import { PARSE_ABORTED, parseCommandRaw } from 'src/utils/bash/parser.js'
import { tryParseShellCommand } from 'src/utils/bash/shellQuote.js'
import { getCwd } from 'src/utils/cwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import { isCommandInjectionCheckDisabled } from 'src/utils/residualFinalEnvGates.js'
import { AbortError } from 'src/utils/errors.js'
import {
  buildOutsideReadUnanalyzableAsk,
  isOutsideReadsBlockedReason,
  isStdinCodeInterpreterArgv,
} from 'src/utils/permissions/outsideReads.js'
import {
  classifyBashCommand,
  getBashPromptAskDescriptions,
  getBashPromptDenyDescriptions,
  isClassifierPermissionsEnabled,
} from 'src/utils/permissions/bashClassifier.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from 'src/utils/permissions/PermissionResult.js'
import type { PermissionRuleValue } from 'src/utils/permissions/PermissionRule.js'
import { extractRules } from 'src/utils/permissions/PermissionUpdate.js'
import type { PermissionUpdate } from 'src/utils/permissions/PermissionUpdateSchema.js'
import { permissionRuleValueToString } from 'src/utils/permissions/permissionRuleParser.js'
import { createPermissionRequestMessage } from 'src/utils/permissions/permissions.js'
import { isSandboxAutoAllowSuspended as isSandboxAutoAllowSuspendedForContext } from 'src/utils/permissions/ruleMatching.js'
import { getPlatform } from 'src/utils/platform.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import { windowsPathToPosixPath } from 'src/utils/windowsPaths.js'
import {
  detectDangerousVariableRm,
  type GuardedPermissionAskDecision,
  type SafetyCheckDecisionReason,
  tryGuardDangerousRmAsk,
} from '../dangerousRmGuard.js'
import { checkCommandOperatorPermissions } from '../bashCommandHelpers.js'
import {
  bashCommandIsSafeAsync_DEPRECATED,
  stripSafeHeredocSubstitutions,
} from '../bashSecurity.js'
import {
  checkPathConstraintsAsync,
  runWithPermissionYield,
} from '../pathValidation.js'
import { checkAccountEmailUserAgent } from 'src/utils/permissions/accountEmailUserAgentCheck.js'
import { commandWritesToGitInternalPaths } from '../readOnlyValidation.js'
import { shouldUseSandbox } from '../shouldUseSandbox.js'
import { BASH_TOOL_NAME } from '../toolName.js'
import type { BashToolInput } from '../types.js'
import {
  BASH_HAS_EXPANSION_SYNTAX_RE,
  MAX_SUBCOMMANDS_FOR_SECURITY_CHECK,
  MAX_SUGGESTED_RULES_FOR_COMPOUND,
  dangerousRemovalAsk,
  evaluateBashTooLongExpansion,
} from './constantsAndEnv.js'
import {
  filterBenignStandaloneVarAssignments,
  isOutsideReadsBlockedAndUnfencedForBash,
  isSandboxFencingOutsideReadsForCall,
  upgradeUnanalyzableAskForOutsideReads,
} from './outsideReadsHelpers.js'
import {
  commandHasAnyCd,
  isNormalizedCdCommand,
  isNormalizedGitCommand,
  suggestionForExactCommand,
  suggestionForPrefix,
} from './wrapperStripping.js'
import {
  bashToolCheckExactMatchPermission,
  bashToolCheckPermission,
  checkCommandAndSuggestRules,
} from './ruleMatching.js'
import {
  buildPendingClassifierCheck,
  logClassifierResultForAnts,
} from './classifierSpeculative.js'
import {
  checkDangerousAwkInCommand,
  checkDangerousRmAfterEutPeel,
  checkDangerousRmInShellDashC,
  checkFindPruneWithDelete,
  checkWindowsDirectHomeRmInCommand,
  maybeAllowAutoModeCheckForWindowsImplicitRm,
} from './dangerousCommandChecks.js'
import {
  applyAssignedVariableGate,
  applyBackgroundOperatorCircuitBreaker,
  buildUnparsedDangerousRmAsk,
  checkCompoundDirectoryChangesPathConstraints,
  checkEarlyExitDeny,
  checkPlainHeredocSandboxAutoAllow,
  checkPreGateDenyRules,
  checkSandboxAutoAllow,
  checkSandboxEnvAssignmentWhenAutoAllowOff,
  checkSandboxFilesystemAskPaths,
  checkSemanticsDeny,
  enforceDangerouslyDisableSandboxAsk,
  enforceUnsandboxedVarAssignWithStartupFileAsk,
  filterCdCwdSubcommands,
  hasLegacyStdinCodeInterpreter,
  hasNonSandboxOverridableAsk,
  isNonSandboxOverridableAsk,
  recheckRedirectDenyRules,
} from './securityGates.js'

// DCE cliff: Bun's feature() evaluator has a per-function complexity budget.
// bashToolHasPermission is right at the limit. `import { X as Y }` aliases
// inside the import block count toward this budget; when they push it over
// the threshold Bun can no longer prove feature('BASH_CLASSIFIER') is a
// constant and silently evaluates the ternaries to `false`, dropping every
// pendingClassifierCheck spread. Keep aliases as top-level const rebindings
// instead.
const bashCommandIsSafeAsync = bashCommandIsSafeAsync_DEPRECATED
const splitCommand = splitCommand_DEPRECATED

export async function bashToolHasPermission(
  input: BashToolInput,
  context: ToolUseContext,
  getCommandSubcommandPrefixFn = getCommandSubcommandPrefix,
): Promise<PermissionResult> {
  // Official 2.1.321 #1958 (`tengu_wise_newt`): refuse shell commands holding
  // the signed-in account's email beside a User-Agent directly without asking.
  const wiseNewtDeny = await checkAccountEmailUserAgent('Bash', input)
  if (wiseNewtDeny) {
    return wiseNewtDeny
  }

  // Official 2.1.331 `ZQ` + `Ukn` early gate — possibly-empty `$VAR/*` or
  // `$VAR/<root_child>` on rm/rmdir; rewrite with `${VAR:?}` when guarded gate is active.
  // SECURITY (E-M1): always enforce explicit deny rules before returning any early ask.
  const preGateAskOrDeny = (askResult: PermissionResult): PermissionResult => {
    if (askResult.behavior === 'deny') return askResult
    return (
      checkPreGateDenyRules(
        input,
        context.getAppState().toolPermissionContext,
      ) ?? askResult
    )
  }
  const emptyVarRm = detectDangerousVariableRm(input.command, {
    mayBeUnset: () => true,
  })
  if (emptyVarRm) {
    const askRes = dangerousRemovalAsk(
      emptyVarRm.command,
      `Dangerous ${emptyVarRm.command} operation detected: '${emptyVarRm.target}'\n\nThis target is a shell variable expansion that points at the filesystem root (or a top-level directory) when the variable is unset or empty. e.g. \`rm -rf $UNSET/*\` becomes \`rm -rf /*\`. This requires explicit approval and cannot be auto-allowed by permission rules.`,
      `on possibly-empty variable path: ${emptyVarRm.target}`,
      emptyVarRm.removalRule,
    )
    const preDeny = checkPreGateDenyRules(
      input,
      context.getAppState().toolPermissionContext,
    )
    if (preDeny) {
      return preDeny
    }
    if (
      askRes.behavior === 'ask' &&
      askRes.decisionReason?.type === 'safetyCheck'
    ) {
      const guarded = tryGuardDangerousRmAsk(
        input,
        askRes as GuardedPermissionAskDecision<typeof input>,
        askRes.decisionReason as SafetyCheckDecisionReason,
      )
      if (guarded !== undefined) {
        return guarded as PermissionResult
      }
    }
    return askRes
  }

  // Official 2.1.348 (#431): on Windows Git Bash, refuse an `rm` of the user's
  // home folder typed directly in a Bash command (not inside scripts, `bash -c`,
  // or PowerShell).
  const winDirectHomeRmDeny = checkWindowsDirectHomeRmInCommand(input.command)
  if (winDirectHomeRmDeny) {
    return (
      checkPreGateDenyRules(
        input,
        context.getAppState().toolPermissionContext,
      ) ?? winDirectHomeRmDeny
    )
  }

  // densable 2.1.289 — unwrap bash/sh -c before allow/bypass can skip rm checks.
  const shellDashCDanger = checkDangerousRmInShellDashC(input.command)
  if (shellDashCDanger) {
    return preGateAskOrDeny(shellDashCDanger)
  }

  // densable eut→RH — bare rm/rmdir after A6o/P6o/M6o peel (flock/script/env -S).
  // Official 2.1.358 (#358): pass permission mode & working dirs so auto mode on
  // Windows Git Bash can check implicit-target `rm` (e.g. `cd out && rm -rf *`).
  const permCtxForPeel = context.getAppState().toolPermissionContext
  const eutPeeledDanger = checkDangerousRmAfterEutPeel(
    input.command,
    getCwd(),
    {
      mode: permCtxForPeel.mode,
      workingDirs: Array.from(
        permCtxForPeel.additionalWorkingDirectories.keys(),
      ),
    },
  )
  if (eutPeeledDanger) {
    return preGateAskOrDeny(eutPeeledDanger)
  }

  // #673: refuse dangerous awk programs (system(), pipes, @load/@include/@indirect, extension(), /inet/)
  const awkDanger = checkDangerousAwkInCommand(input.command)
  if (awkDanger) {
    return preGateAskOrDeny(awkDanger)
  }

  // Official 2.1.353 (#161): refuse `find` commands combining both `-prune` and `-delete`.
  const findPruneDeleteDeny = checkFindPruneWithDelete(input.command)
  if (findPruneDeleteDeny) {
    return findPruneDeleteDeny
  }

  // Official 2.1.326 #312 (`Ojo` / `Bpt`): check if variables/substitutions
  // exceed the permission check's read cap before running inner checks.
  const preTooLongResult = evaluateBashTooLongExpansion(
    input.command,
    context.getAppState().toolPermissionContext,
    { hasNoInteractivePrompt: context.options?.isNonInteractiveSession },
  )
  if (preTooLongResult) {
    return preGateAskOrDeny(preTooLongResult)
  }

  const astCapture: { astResult?: ParseForSecurityResult } = {}
  const innerResult = await runWithPermissionYield(
    () => context.getAppState().toolPermissionContext,
    () =>
      bashToolHasPermissionInner(
        input,
        context,
        getCommandSubcommandPrefixFn,
        astCapture,
      ),
  )
  if (
    astCapture.astResult?.kind === 'too-complex' &&
    astCapture.astResult.nodeType === 'PARSE_ABORT' &&
    BASH_HAS_EXPANSION_SYNTAX_RE.test(input.command) &&
    innerResult.behavior !== 'deny'
  ) {
    const abortTooLong = evaluateBashTooLongExpansion(
      input.command,
      context.getAppState().toolPermissionContext,
      {
        forceTooLong: true,
        hasNoInteractivePrompt: context.options?.isNonInteractiveSession,
      },
    )
    if (abortTooLong) {
      return abortTooLong
    }
  }
  const result = await recheckRedirectDenyRules(
    upgradeUnanalyzableAskForOutsideReads(
      applyAssignedVariableGate(
        input.command,
        innerResult,
        astCapture.astResult,
      ),
      input,
      context.getAppState().toolPermissionContext,
    ),
    input,
    context,
  )
  const finalPermCtx = context.getAppState().toolPermissionContext
  return maybeAllowAutoModeCheckForWindowsImplicitRm(
    input.command,
    enforceUnsandboxedVarAssignWithStartupFileAsk(
      input,
      enforceDangerouslyDisableSandboxAsk(
        input,
        await applyBackgroundOperatorCircuitBreaker(input, result),
      ),
      astCapture.astResult,
    ),
    {
      mode: finalPermCtx.mode,
      cwd: getCwd(),
      workingDirs: Array.from(finalPermCtx.additionalWorkingDirectories.keys()),
    },
  )
}

async function bashToolHasPermissionInner(
  input: BashToolInput,
  context: ToolUseContext,
  getCommandSubcommandPrefixFn = getCommandSubcommandPrefix,
  astCapture?: { astResult?: ParseForSecurityResult },
): Promise<PermissionResult> {
  let appState = context.getAppState()

  // 0. AST-based security parse. This replaces both tryParseShellCommand
  // (the shell-quote pre-check) and the bashCommandIsSafe misparsing gate.
  // tree-sitter produces either a clean SimpleCommand[] (quotes resolved,
  // no hidden substitutions) or 'too-complex' — which is exactly the signal
  // we need to decide whether splitCommand's output can be trusted.
  //
  // When tree-sitter WASM is unavailable OR the injection check is disabled
  // via env var, we fall back to the old path (legacy gate at ~1370 runs).
  const injectionCheckDisabled = isCommandInjectionCheckDisabled()
  // GrowthBook killswitch for shadow mode — when off, skip the native parse
  // entirely. Computed once; feature() must stay inline in the ternary below.
  const shadowEnabled = feature('TREE_SITTER_BASH_SHADOW')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_birch_trellis', true)
    : false
  // Parse once here; the resulting AST feeds both parseForSecurityFromAst
  // and bashToolCheckCommandOperatorPermissions.
  let astRoot = injectionCheckDisabled
    ? null
    : feature('TREE_SITTER_BASH_SHADOW') && !shadowEnabled
      ? null
      : await parseCommandRaw(input.command)
  let astResult: ParseForSecurityResult = astRoot
    ? parseForSecurityFromAst(input.command, astRoot)
    : { kind: 'parse-unavailable' }
  let astSubcommands: string[] | null = null
  let astRedirects: Redirect[] | undefined
  let astCommands: SimpleCommand[] | undefined
  let shadowLegacySubs: string[] | undefined

  // Shadow-test tree-sitter: record its verdict, then force parse-unavailable
  // so the legacy path stays authoritative. parseCommand stays gated on
  // TREE_SITTER_BASH (not SHADOW) so legacy internals remain pure regex.
  // One event per bash call captures both divergence AND unavailability
  // reasons; module-load failures are separately covered by the
  // session-scoped tengu_tree_sitter_load event.
  if (feature('TREE_SITTER_BASH_SHADOW')) {
    const available = astResult.kind !== 'parse-unavailable'
    let tooComplex = false
    let semanticFail = false
    let subsDiffer = false
    if (available) {
      tooComplex = astResult.kind === 'too-complex'
      semanticFail =
        astResult.kind === 'simple' && !checkSemantics(astResult.commands).ok
      const tsSubs =
        astResult.kind === 'simple'
          ? astResult.commands.map(c => c.text)
          : undefined
      const legacySubs = splitCommand(input.command)
      shadowLegacySubs = legacySubs
      subsDiffer =
        tsSubs !== undefined &&
        (tsSubs.length !== legacySubs.length ||
          tsSubs.some((s, i) => s !== legacySubs[i]))
    }
    logEvent('tengu_tree_sitter_shadow', {
      available,
      astTooComplex: tooComplex,
      astSemanticFail: semanticFail,
      subsDiffer,
      injectionCheckDisabled,
      killswitchOff: !shadowEnabled,
      cmdOverLength: input.command.length > 10000,
    })
    // Always force legacy — shadow mode is observational only.
    astResult = { kind: 'parse-unavailable' }
    astRoot = null
  }

  if (astCapture) {
    astCapture.astResult = astResult
  }

  if (astResult.kind === 'too-complex') {
    // Parse succeeded but found structure we can't statically analyze
    // (command substitution, expansion, control flow, parser differential).
    // Respect exact-match deny, full-command + subcommand prefix/wildcard deny,
    // and redirect deny BEFORE any exact-match ask/allow or fallback ask.
    const validAstRoot = astRoot && astRoot !== PARSE_ABORTED ? astRoot : null
    const earlyExit = checkEarlyExitDeny(
      input,
      appState.toolPermissionContext,
      validAstRoot,
    )
    if (earlyExit !== null) return earlyExit
    const outsideReadsBlockedAndUnfenced =
      isOutsideReadsBlockedAndUnfencedForBash(
        input,
        appState.toolPermissionContext,
      )
    // #73 SEA `plainUnquotedHeredocs` + `tengu_amber_larch` (@290168397):
    // Sandboxed commands that pipe a plain unquoted heredoc into another
    // command (`cat <<EOF | python3`) can be auto-allowed by the sandbox
    // (unless outside-reads block is active and NOT fenced by the sandbox).
    const isSandboxAutoAllowSuspendedForHeredoc =
      isSandboxAutoAllowSuspendedForContext(
        appState.toolPermissionContext,
        context,
      )
    const canTryPlainUnquotedHeredoc =
      !context.forRemoteExecution &&
      !isSandboxAutoAllowSuspendedForHeredoc &&
      !outsideReadsBlockedAndUnfenced &&
      ((astResult.nodeType === 'heredoc_redirect' &&
        astResult.differential === true) ||
        (astResult.nodeType === 'pipeline' &&
          astResult.afterHeredocDelimiter === true)) &&
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
      shouldUseSandbox(input) &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_amber_larch', true)
    if (canTryPlainUnquotedHeredoc && validAstRoot) {
      const plainResult = parseForSecurityFromAst(input.command, validAstRoot, {
        plainUnquotedHeredocs: true,
      })
      if (
        plainResult.kind === 'simple' &&
        checkSemantics(plainResult.commands).ok
      ) {
        const skipPromptClassifier = feature('TRANSCRIPT_CLASSIFIER')
          ? appState.toolPermissionContext.mode === 'auto'
          : false
        const sandboxAutoAllowResult = await checkPlainHeredocSandboxAutoAllow(
          input,
          context,
          plainResult.commands,
          skipPromptClassifier,
        )
        if (sandboxAutoAllowResult.behavior !== 'passthrough') {
          return sandboxAutoAllowResult
        }
      }
    }
    // Official 2.1.327 (#478, SEA `fpe`): when the parser fails on an ERROR
    // syntax node, return the dangerousRemoval unparsed_line ask — with the
    // plain-syntax resend guidance when the command contains no `rm`/`rmdir`.
    // When blockReadsOutsideWorkingDirectories is active and unfenced, also
    // attach `also: ['outsideReadsBlocked']` so bypassPermissions / auto mode
    // cannot waive it.
    if (astResult.nodeType === 'ERROR') {
      return buildUnparsedDangerousRmAsk(input.command, undefined, {
        alsoOutsideReadsBlocked: outsideReadsBlockedAndUnfenced,
      })
    }
    // Official 2.1.327 (#503, SEA `dte`): under blockReadsOutsideWorkingDirectories,
    // an unanalyzable command asks with circuitBreaker: 'outsideReadsBlocked'.
    if (outsideReadsBlockedAndUnfenced) {
      return buildOutsideReadUnanalyzableAsk(
        astResult.reason,
      ) as unknown as PermissionResult
    }
    const decisionReason: PermissionDecisionReason = {
      type: 'other' as const,
      reason: astResult.reason,
      bashMissKind: 'too-complex',
    }
    logEvent('tengu_bash_ast_too_complex', {
      nodeTypeId: nodeTypeId(astResult.nodeType),
    })
    return {
      behavior: 'ask',
      decisionReason,
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
      suggestions: [],
      ...(feature('BASH_CLASSIFIER')
        ? {
            pendingClassifierCheck: buildPendingClassifierCheck(
              input.command,
              appState.toolPermissionContext,
            ),
          }
        : {}),
    }
  }

  if (astResult.kind === 'simple') {
    // Official 2.1.328 (`UYr` @295873453): under blockReadsOutsideWorkingDirectories,
    // an interpreter reading code from stdin via heredoc (`<<`), here-string (`<<<`),
    // or a pipeline (`idx > 0 && command.includes('|')`) cannot be checked against
    // the read block. Must run before checkSemantics / bashSecurity newline checks.
    if (
      isOutsideReadsBlockedAndUnfencedForBash(
        input,
        appState.toolPermissionContext,
      ) &&
      astResult.commands.some(
        (sc, idx) =>
          isStdinCodeInterpreterArgv(sc.argv) &&
          (/<<</.test(input.command) ||
            /<<(?!<)/.test(input.command) ||
            (idx > 0 && input.command.includes('|'))),
      )
    ) {
      return buildOutsideReadUnanalyzableAsk(
        'code on stdin cannot be checked against the read block',
      ) as unknown as PermissionResult
    }
    // Clean parse: check semantic-level concerns (zsh builtins, eval, etc.)
    // that tokenize fine but are dangerous by name.
    const sem = checkSemantics(astResult.commands)
    if (!sem.ok) {
      // Same deny-rule enforcement as the too-complex path: a user with
      // `Bash(eval:*)` deny expects `eval "rm"` blocked, not downgraded.
      const earlyExit = checkSemanticsDeny(
        input,
        appState.toolPermissionContext,
        astResult.commands,
      )
      if (earlyExit !== null) return earlyExit
      const semReason = (sem as { ok: false; reason: string }).reason
      if (
        isOutsideReadsBlockedAndUnfencedForBash(
          input,
          appState.toolPermissionContext,
        )
      ) {
        return buildOutsideReadUnanalyzableAsk(
          semReason,
        ) as unknown as PermissionResult
      }
      const decisionReason: PermissionDecisionReason = {
        type: 'other' as const,
        reason: semReason,
        bashMissKind: 'semantics',
      }
      return {
        behavior: 'ask',
        decisionReason,
        message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
        suggestions: [],
      }
    }
    // Stash the tokenized subcommands for use below. Downstream code (rule
    // matching, path extraction, cd detection) still operates on strings, so
    // we pass the original source span for each SimpleCommand. Downstream
    // processing (stripSafeWrappers, parseCommandArguments) re-tokenizes
    // these spans — that re-tokenization has known bugs (stripCommentLines
    // mishandles newlines inside quotes), but checkSemantics already caught
    // any argv element containing a newline, so those bugs can't bite here.
    // Migrating downstream to operate on argv directly is a later commit.
    astSubcommands = astResult.commands.map(c => c.text)
    astRedirects = astResult.commands.flatMap(c => c.redirects)
    astCommands = astResult.commands
  }

  // Legacy shell-quote pre-check. Only reached on 'parse-unavailable'
  // (tree-sitter not loaded OR TREE_SITTER_BASH feature gated off). Falls
  // through to the full legacy path below.
  if (astResult.kind === 'parse-unavailable') {
    logForDebugging(
      'bashToolHasPermission: tree-sitter unavailable, using legacy shell-quote path',
    )
    const parseResult = tryParseShellCommand(input.command)
    if (!parseResult.success) {
      const parseReason = `Command contains malformed syntax that cannot be parsed: ${(parseResult as { success: false; error: string }).error}`
      if (
        isOutsideReadsBlockedAndUnfencedForBash(
          input,
          appState.toolPermissionContext,
        )
      ) {
        return buildOutsideReadUnanalyzableAsk(
          parseReason,
        ) as unknown as PermissionResult
      }
      const decisionReason = {
        type: 'other' as const,
        reason: parseReason,
      }
      return {
        behavior: 'ask',
        decisionReason,
        message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
      }
    }
    // Official 2.1.328 (`UYr` @295873453) legacy fallback when tree-sitter is
    // unavailable: gate stdin-code interpreters (`<<`, `<<<`, `|`) BEFORE
    // bashSecurity.ts newline checks so `circuitBreaker: 'outsideReadsBlocked'`
    // is preserved.
    if (
      isOutsideReadsBlockedAndUnfencedForBash(
        input,
        appState.toolPermissionContext,
      ) &&
      hasLegacyStdinCodeInterpreter(input.command)
    ) {
      return buildOutsideReadUnanalyzableAsk(
        'code on stdin cannot be checked against the read block',
      ) as unknown as PermissionResult
    }
  }

  const sandboxAutoAllowSuspended = isSandboxAutoAllowSuspendedForContext(
    appState.toolPermissionContext,
    context,
  )

  const outsideReadsBlockedAndUnfencedForAutoAllow =
    appState.toolPermissionContext.blockReadsOutsideWorkingDirectories ===
      true &&
    !isSandboxFencingOutsideReadsForCall(input, appState.toolPermissionContext)

  // Defer sandbox auto-allow until AFTER prompt deny/ask rules, subcommand
  // deny/ask rules, checkPathConstraints (Read/Edit deny & safetyChecks), and
  // cd+git checks so compound/control-flow payloads can never bypass them.
  const sandboxAutoAllowEligible =
    !sandboxAutoAllowSuspended &&
    !outsideReadsBlockedAndUnfencedForAutoAllow &&
    SandboxManager.isSandboxingEnabled() &&
    SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
    shouldUseSandbox(input)

  // Check exact match first
  const exactMatchResult = bashToolCheckExactMatchPermission(
    input,
    appState.toolPermissionContext,
  )

  // Exact command was denied
  if (exactMatchResult.behavior === 'deny') {
    return exactMatchResult
  }

  // Official 2.1.326 #306: helper to downgrade non-exact 'allow' decisions to
  // 'ask' when sandbox is enabled, auto-allow is OFF, and the command sets
  // environment variables. Applied ONLY after all deny, path-validation, and
  // safety checks have run so deny rules and safetyChecks are never masked.
  const maybeDowngradeSandboxEnvAllow = (
    res: PermissionResult,
  ): PermissionResult => {
    if (res.behavior !== 'allow') return res
    return checkSandboxEnvAssignmentWhenAutoAllowOff(input, astResult) ?? res
  }

  // Check Bash prompt deny and ask rules in parallel (both use Haiku).
  // Deny takes precedence over ask, and both take precedence over allow rules.
  // Skip when in auto mode - auto mode classifier handles all permission decisions
  if (
    isClassifierPermissionsEnabled() &&
    !(
      feature('TRANSCRIPT_CLASSIFIER') &&
      appState.toolPermissionContext.mode === 'auto'
    )
  ) {
    const denyDescriptions = getBashPromptDenyDescriptions(
      appState.toolPermissionContext,
    )
    const askDescriptions = getBashPromptAskDescriptions(
      appState.toolPermissionContext,
    )
    const hasDeny = denyDescriptions.length > 0
    const hasAsk = askDescriptions.length > 0

    if (hasDeny || hasAsk) {
      const [denyResult, askResult] = await Promise.all([
        hasDeny
          ? classifyBashCommand(
              input.command,
              getCwd(),
              denyDescriptions,
              'deny',
              context.abortController.signal,
              context.options.isNonInteractiveSession,
            )
          : null,
        hasAsk
          ? classifyBashCommand(
              input.command,
              getCwd(),
              askDescriptions,
              'ask',
              context.abortController.signal,
              context.options.isNonInteractiveSession,
            )
          : null,
      ])

      if (context.abortController.signal.aborted) {
        throw new AbortError()
      }

      if (denyResult) {
        logClassifierResultForAnts(
          input.command,
          'deny',
          denyDescriptions,
          denyResult,
        )
      }
      if (askResult) {
        logClassifierResultForAnts(
          input.command,
          'ask',
          askDescriptions,
          askResult,
        )
      }

      // Deny takes precedence
      if (denyResult?.matches && denyResult.confidence === 'high') {
        return {
          behavior: 'deny',
          message: `Denied by Bash prompt rule: "${denyResult.matchedDescription}"`,
          decisionReason: {
            type: 'other',
            reason: `Denied by Bash prompt rule: "${denyResult.matchedDescription}"`,
          },
        }
      }

      if (askResult?.matches && askResult.confidence === 'high') {
        // Skip the Haiku call — the UI computes the prefix locally
        // and lets the user edit it. Still call the injected function
        // when tests override it.
        let suggestions: PermissionUpdate[]
        if (getCommandSubcommandPrefixFn === getCommandSubcommandPrefix) {
          suggestions = suggestionForExactCommand(input.command)
        } else {
          const commandPrefixResult = await getCommandSubcommandPrefixFn(
            input.command,
            context.abortController.signal,
            context.options.isNonInteractiveSession,
          )
          if (context.abortController.signal.aborted) {
            throw new AbortError()
          }
          suggestions = commandPrefixResult?.commandPrefix
            ? suggestionForPrefix(commandPrefixResult.commandPrefix)
            : suggestionForExactCommand(input.command)
        }
        return {
          behavior: 'ask',
          message: createPermissionRequestMessage(BASH_TOOL_NAME),
          decisionReason: {
            type: 'other',
            reason: `Required by Bash prompt rule: "${askResult.matchedDescription}"`,
            bashMissKind: 'prompt-ask-rule',
          },
          suggestions,
          ...(feature('BASH_CLASSIFIER')
            ? {
                pendingClassifierCheck: buildPendingClassifierCheck(
                  input.command,
                  appState.toolPermissionContext,
                ),
              }
            : {}),
        }
      }
    }
  }

  // Check for non-subcommand Bash operators like `>`, `|`, etc.
  // This must happen before dangerous path checks so that piped commands
  // are handled by the operator logic (which generates "multiple operations" messages)
  const commandOperatorResult = await checkCommandOperatorPermissions(
    input,
    (i: BashToolInput) =>
      bashToolHasPermission(i, context, getCommandSubcommandPrefixFn),
    { isNormalizedCdCommand, isNormalizedGitCommand },
    astRoot,
  )
  if (commandOperatorResult.behavior !== 'passthrough') {
    // SECURITY FIX: When pipe segment processing returns 'allow', we must still validate
    // the ORIGINAL command. The pipe segment processing strips redirections before
    // checking each segment, so commands like:
    //   echo 'x' | xargs printf '%s' >> /tmp/file
    // would have both segments allowed (echo and xargs printf) but the >> redirection
    // would bypass validation. We must check:
    // 1. Path constraints for output redirections
    // 2. Command safety for dangerous patterns (backticks, etc.) in redirect targets
    if (commandOperatorResult.behavior === 'allow') {
      // Check for dangerous patterns (backticks, $(), etc.) in the original command
      // This catches cases like: echo x | xargs echo > `pwd`/evil.txt
      // where the backtick is in the redirect target (stripped from segments)
      // Gate on AST: when astSubcommands is non-null, tree-sitter already
      // validated structure (backticks/$() in redirect targets would have
      // returned too-complex). Matches gating at ~1481, ~1706, ~1755.
      // Avoids FP: `find -exec {} \; | grep x` tripping on backslash-;.
      // bashCommandIsSafe runs the full legacy regex battery (~20 patterns) —
      // only call it when we'll actually use the result.
      const safetyResult =
        astSubcommands === null
          ? await bashCommandIsSafeAsync(input.command)
          : null
      if (
        safetyResult !== null &&
        safetyResult.behavior !== 'passthrough' &&
        safetyResult.behavior !== 'allow'
      ) {
        // Attach pending classifier check - may auto-approve before user responds
        appState = context.getAppState()
        return {
          behavior: 'ask',
          message: createPermissionRequestMessage(BASH_TOOL_NAME, {
            type: 'other',
            reason:
              safetyResult.message ??
              'Command contains patterns that require approval',
          }),
          decisionReason: {
            type: 'other',
            reason:
              safetyResult.message ??
              'Command contains patterns that require approval',
          },
          ...(feature('BASH_CLASSIFIER')
            ? {
                pendingClassifierCheck: buildPendingClassifierCheck(
                  input.command,
                  appState.toolPermissionContext,
                ),
              }
            : {}),
        }
      }

      appState = context.getAppState()
      // SECURITY: Compute compoundCommandHasCd from the full command, NOT
      // hardcode false. The pipe-handling path previously passed `false` here,
      // disabling the cd+redirect check at pathValidation.ts:821. Appending
      // `| echo done` to `cd .claude && echo x > settings.json` routed through
      // this path with compoundCommandHasCd=false, letting the redirect write
      // to .claude/settings.json without the cd+redirect block firing.
      const pathResult = await checkPathConstraintsAsync(
        input,
        getCwd(),
        appState.toolPermissionContext,
        commandHasAnyCd(input.command),
        astRedirects,
        astCommands,
      )
      if (pathResult.behavior !== 'passthrough') {
        if (
          pathResult.behavior === 'ask' &&
          sandboxAutoAllowEligible &&
          !isNonSandboxOverridableAsk(pathResult) &&
          checkSandboxAutoAllow(
            input,
            appState.toolPermissionContext,
            astCommands,
          ).behavior === 'allow'
        ) {
          // Sandbox enforces working-dir write boundary; no deny or safetyCheck fired.
        } else {
          return pathResult
        }
      }
    }

    // When pipe/operator processing returns 'ask' (e.g. shell-operators on a
    // subshell like `(curl ...)`), enforce deny rules first so explicit deny
    // rules can never be downgraded to 'ask' (E-C2 / E-M1).
    if (commandOperatorResult.behavior === 'ask') {
      appState = context.getAppState()
      const opDeny = checkPreGateDenyRules(
        input,
        appState.toolPermissionContext,
      )
      if (opDeny !== null) {
        return opDeny
      }
      return {
        ...commandOperatorResult,
        ...(feature('BASH_CLASSIFIER')
          ? {
              pendingClassifierCheck: buildPendingClassifierCheck(
                input.command,
                appState.toolPermissionContext,
              ),
            }
          : {}),
      }
    }

    return maybeDowngradeSandboxEnvAllow(commandOperatorResult)
  }

  // SECURITY: Legacy misparsing gate. Only runs when the tree-sitter module
  // is not loaded. Timeout/abort is fail-closed via too-complex (returned
  // early above), not routed here. When the AST parse succeeded,
  // astSubcommands is non-null and we've already validated structure; this
  // block is skipped entirely. The AST's 'too-complex' result subsumes
  // everything isBashSecurityCheckForMisparsing covered — both answer the
  // same question: "can splitCommand be trusted on this input?"
  if (astSubcommands === null && !isCommandInjectionCheckDisabled()) {
    const originalCommandSafetyResult = await bashCommandIsSafeAsync(
      input.command,
    )
    if (
      originalCommandSafetyResult.behavior === 'ask' &&
      originalCommandSafetyResult.isBashSecurityCheckForMisparsing
    ) {
      // Compound commands with safe heredoc patterns ($(cat <<'EOF'...EOF))
      // trigger the $() check on the unsplit command. Strip the safe heredocs
      // and re-check the remainder — if other misparsing patterns exist
      // (e.g. backslash-escaped operators), they must still block.
      const remainder = stripSafeHeredocSubstitutions(input.command)
      const remainderResult =
        remainder !== null ? await bashCommandIsSafeAsync(remainder) : null
      if (
        remainder === null ||
        (remainderResult?.behavior === 'ask' &&
          remainderResult.isBashSecurityCheckForMisparsing)
      ) {
        // Always enforce deny rules before legacy misparsing ask/allow.
        appState = context.getAppState()
        const misparseDeny = checkPreGateDenyRules(
          input,
          appState.toolPermissionContext,
        )
        if (misparseDeny !== null) {
          return misparseDeny
        }
        // Allow if the exact command has an explicit allow permission — the user
        // made a conscious choice to permit this specific command.
        const exactMatchResult = bashToolCheckExactMatchPermission(
          input,
          appState.toolPermissionContext,
        )
        if (exactMatchResult.behavior === 'allow') {
          return exactMatchResult
        }
        // Attach pending classifier check - may auto-approve before user responds
        const decisionReason: PermissionDecisionReason = {
          type: 'other' as const,
          reason: originalCommandSafetyResult.message,
        }
        return {
          behavior: 'ask',
          message: createPermissionRequestMessage(
            BASH_TOOL_NAME,
            decisionReason,
          ),
          decisionReason,
          suggestions: [], // Don't suggest saving a potentially dangerous command
          ...(feature('BASH_CLASSIFIER')
            ? {
                pendingClassifierCheck: buildPendingClassifierCheck(
                  input.command,
                  appState.toolPermissionContext,
                ),
              }
            : {}),
        }
      }
    }
  }

  // Split into subcommands. Prefer the AST-extracted spans; fall back to
  // splitCommand only when tree-sitter was unavailable. The cd-cwd filter
  // strips the `cd ${cwd}` prefix that models like to prepend.
  const cwd = getCwd()
  const cwdMingw =
    getPlatform() === 'windows' ? windowsPathToPosixPath(cwd) : cwd
  const rawSubcommands =
    astSubcommands ??
    shadowLegacySubs ??
    filterBenignStandaloneVarAssignments(splitCommand(input.command))
  const { subcommands, astCommandsByIdx } = filterCdCwdSubcommands(
    rawSubcommands,
    astCommands,
    cwd,
    cwdMingw,
  )

  // CC-643: Cap subcommand fanout. Only the legacy splitCommand path can
  // explode — the AST path returns a bounded list (astSubcommands !== null)
  // or short-circuits to 'too-complex' for structures it can't represent.
  if (
    astSubcommands === null &&
    subcommands.length > MAX_SUBCOMMANDS_FOR_SECURITY_CHECK
  ) {
    const fanoutDeny = checkPreGateDenyRules(
      input,
      appState.toolPermissionContext,
    )
    if (fanoutDeny !== null) {
      return fanoutDeny
    }
    logForDebugging(
      `bashPermissions: ${subcommands.length} subcommands exceeds cap (${MAX_SUBCOMMANDS_FOR_SECURITY_CHECK}) — returning ask`,
      { level: 'debug' },
    )
    const decisionReason = {
      type: 'other' as const,
      reason: `Command splits into ${subcommands.length} subcommands, too many to safety-check individually`,
    }
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
      decisionReason,
    }
  }

  // Track cd & git presence for compound guards — evaluated AFTER subcommand,
  // tracked-cwd, and original-command deny checks so explicit deny rules always
  // take precedence over multi-cd / cd-git-compound asks (E-M1).
  const cdCommands = subcommands.filter(subCommand =>
    isNormalizedCdCommand(subCommand),
  )
  const compoundCommandHasCd = cdCommands.length > 0
  const hasGitCommand = subcommands.some(cmd =>
    isNormalizedGitCommand(cmd.trim()),
  )

  appState = context.getAppState() // re-compute the latest in case the user hit shift+tab

  // SECURITY FIX: Check Bash deny/ask rules BEFORE path constraints
  // This ensures that explicit deny rules like Bash(ls:*) take precedence over
  // path constraint checks that return 'ask' for paths outside the project.
  // Without this ordering, absolute paths outside the project (e.g., ls /home)
  // would bypass deny rules because checkPathConstraints would return 'ask' first.
  //
  // Note: bashToolCheckPermission calls checkPathConstraints internally, which handles
  // output redirection validation on each subcommand. However, since splitCommand strips
  // redirections before we get here, we MUST validate output redirections on the ORIGINAL
  // command AFTER checking deny rules but BEFORE returning results.
  const subcommandPermissionDecisions = subcommands.map((command, i) =>
    bashToolCheckPermission(
      { command },
      appState.toolPermissionContext,
      compoundCommandHasCd,
      astCommandsByIdx[i],
    ),
  )

  // Deny if any subcommands are denied
  const deniedSubresult = subcommandPermissionDecisions.find(
    _ => _.behavior === 'deny',
  )
  if (deniedSubresult !== undefined) {
    return {
      behavior: 'deny',
      message: `Permission to use ${BASH_TOOL_NAME} with command ${input.command} has been denied.`,
      decisionReason: {
        type: 'subcommandResults',
        reasons: new Map(
          subcommandPermissionDecisions.map((result, i) => [
            subcommands[i]!,
            result,
          ]),
        ),
      },
    }
  }

  // Official 2.1.321 #1849 (`Dnt`): when a compound command includes
  // `cd`/`chdir`/`pushd`/`popd`, validate subsequent subcommands against every
  // candidate working directory tracked across the chain.
  // Only short-circuit on 'deny' here; defer 'ask' until after `pathResult`
  // (so output-redirection 'deny' like `> /etc/secret` is never masked) and
  // apply the GH#28784 guard against silently approving sibling subcommands.
  const trackedCwdDecision = compoundCommandHasCd
    ? checkCompoundDirectoryChangesPathConstraints(
        subcommands,
        astCommandsByIdx,
        getCwd(),
        appState.toolPermissionContext,
      )
    : null
  if (trackedCwdDecision?.behavior === 'deny') {
    return trackedCwdDecision
  }

  // Validate output redirections on the ORIGINAL command (before splitCommand stripped them)
  // This must happen AFTER checking deny rules but BEFORE returning results.
  // Output redirections like "> /etc/passwd" are stripped by splitCommand, so the per-subcommand
  // checkPathConstraints calls won't see them. We validate them here on the original input.
  // SECURITY: When AST data is available, pass AST-derived redirects so
  // checkPathConstraints uses them directly instead of re-parsing with
  // shell-quote (which has a known single-quote backslash misparsing bug
  // that can silently hide redirect operators).
  const pathResult = await checkPathConstraintsAsync(
    input,
    getCwd(),
    appState.toolPermissionContext,
    compoundCommandHasCd,
    astRedirects,
    astCommands,
  )
  if (pathResult.behavior === 'deny') {
    return pathResult
  }

  // Ask if there are multiple `cd` commands (evaluated after all deny checks)
  if (cdCommands.length > 1) {
    const decisionReason = {
      type: 'other' as const,
      reason:
        'Multiple directory changes in one command require approval for clarity',
      bashMissKind: 'multi-cd',
    }
    return {
      behavior: 'ask',
      decisionReason,
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    }
  }

  // SECURITY: create bare-repo structure (HEAD/objects/refs/hooks) then run git.
  if (hasGitCommand && commandWritesToGitInternalPaths(input.command)) {
    const decisionReason = {
      type: 'other' as const,
      reason:
        'This command creates git repository structure files (HEAD/objects/refs/hooks) and then runs git, which can execute hooks/fsmonitor from the created files.',
      bashMissKind: 'cd-git-compound',
    }
    return {
      behavior: 'ask',
      decisionReason,
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    }
  }

  // SECURITY: Block compound commands that have both cd AND git
  if (compoundCommandHasCd && hasGitCommand) {
    const decisionReason = {
      type: 'other' as const,
      reason:
        'This command changes directory before running git, which can execute untrusted hooks from the target directory. Approve only if you trust it.',
      bashMissKind: 'cd-git-compound',
    }
    return {
      behavior: 'ask',
      decisionReason,
      message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    }
  }

  // Official 2.1.354: sandboxed commands accessing `sandbox.filesystem.ask`
  // paths must prompt before proceeding (even if autoAllowBashIfSandboxed or
  // an allow rule would otherwise permit them).
  const sandboxFsAskResult = checkSandboxFilesystemAskPaths(input, cwd)
  if (sandboxFsAskResult !== null) {
    return sandboxFsAskResult
  }

  // Sandbox auto-allow (E-C2): evaluated ONLY after prompt deny/ask rules,
  // subcommand deny/ask rules, path constraints (Read/Edit deny & safetyChecks),
  // and multi-cd / cd+git guards have all executed, and using AST-extracted
  // `astCommands` (failing closed on unparsed compound/control-flow commands).
  if (
    sandboxAutoAllowEligible &&
    !hasNonSandboxOverridableAsk(
      subcommandPermissionDecisions,
      trackedCwdDecision,
      pathResult,
    )
  ) {
    const sandboxAutoAllowResult = checkSandboxAutoAllow(
      input,
      appState.toolPermissionContext,
      astCommands,
    )
    if (sandboxAutoAllowResult.behavior !== 'passthrough') {
      return sandboxAutoAllowResult
    }
  }

  const askSubresult = subcommandPermissionDecisions.find(
    _ => _.behavior === 'ask',
  )
  const nonAllowCount = count(
    subcommandPermissionDecisions,
    _ => _.behavior !== 'allow',
  )

  // Official #1849 + GH#28784 guard: after confirming neither compound-cwd nor
  // original-command pathResult denied, surface a tracked-cwd 'ask'. When any
  // subcommand also needs approval (nonAllowCount > 0), strip path-only
  // suggestions so approving a Read/Edit rule cannot silently approve sibling
  // commands (e.g. `cd /outside && touch x && python3 evil.py`).
  if (trackedCwdDecision?.behavior === 'ask') {
    return nonAllowCount > 0
      ? { ...trackedCwdDecision, suggestions: undefined }
      : trackedCwdDecision
  }

  // SECURITY (GH#28784): Only short-circuit on a path-constraint 'ask' when no
  // subcommand independently produced an 'ask'. checkPathConstraints re-runs the
  // path-command loop on the full input, so `cd <outside-project> && python3 foo.py`
  // produces an ask with ONLY a Read(<dir>/**) suggestion — the UI renders it as
  // "Yes, allow reading from <dir>/" and picking that option silently approves
  // python3. When a subcommand has its own ask (e.g. the cd subcommand's own
  // path-constraint ask), fall through: either the askSubresult short-circuit
  // below fires (single non-allow subcommand) or the merge flow collects Bash
  // rule suggestions for every non-allow subcommand. The per-subcommand
  // checkPathConstraints call inside bashToolCheckPermission already captures
  // the Read rule for the cd target in that path.
  //
  // When no subcommand asked (all allow, or all passthrough like `printf > file`),
  // pathResult IS the only ask — return it so redirection checks surface.
  if (pathResult.behavior === 'ask' && askSubresult === undefined) {
    return pathResult
  }

  // Ask if any subcommands require approval (e.g., ls/cd outside boundaries).
  // Only short-circuit when exactly ONE subcommand needs approval — if multiple
  // do (e.g. cd-outside-project ask + python3 passthrough), fall through to the
  // merge flow so the prompt surfaces Bash rule suggestions for all of them
  // instead of only the first ask's Read rule (GH#28784).
  if (askSubresult !== undefined && nonAllowCount === 1) {
    return {
      ...askSubresult,
      ...(feature('BASH_CLASSIFIER')
        ? {
            pendingClassifierCheck: buildPendingClassifierCheck(
              input.command,
              appState.toolPermissionContext,
            ),
          }
        : {}),
    }
  }

  // Official 2.1.327 (#503): under blockReadsOutsideWorkingDirectories, a
  // bypass-immune outside-reads ask from any subcommand (e.g. non-allowlisted
  // sed or outside path) must never be bypassed by a compound exact allow rule.
  const outsideReadsSubresult = subcommandPermissionDecisions.find(
    d => d.behavior === 'ask' && isOutsideReadsBlockedReason(d.decisionReason),
  )
  if (outsideReadsSubresult !== undefined) {
    return outsideReadsSubresult
  }

  // Allow if exact command was allowed
  if (exactMatchResult.behavior === 'allow') {
    return exactMatchResult
  }

  // If all subcommands are allowed via exact or prefix match, allow the
  // command — but only if no command injection is possible. When the AST
  // parse succeeded, each subcommand is already known-safe (no hidden
  // substitutions, no structural tricks); the per-subcommand re-check is
  // redundant. When on the legacy path, re-run bashCommandIsSafeAsync per sub.
  let hasPossibleCommandInjection = false
  if (astSubcommands === null && !isCommandInjectionCheckDisabled()) {
    // CC-643: Batch divergence telemetry into a single logEvent. The per-sub
    // logEvent was the hot-path syscall driver (each call → /proc/self/stat
    // via process.memoryUsage()). Aggregate count preserves the signal.
    let divergenceCount = 0
    const onDivergence = () => {
      divergenceCount++
    }
    const results = await Promise.all(
      subcommands.map(c => bashCommandIsSafeAsync(c, onDivergence)),
    )
    hasPossibleCommandInjection = results.some(
      r => r.behavior !== 'passthrough',
    )
    if (divergenceCount > 0) {
      logEvent('tengu_tree_sitter_security_divergence', {
        quoteContextDivergence: true,
        count: divergenceCount,
      })
    }
  }
  if (
    subcommandPermissionDecisions.every(_ => _.behavior === 'allow') &&
    !hasPossibleCommandInjection
  ) {
    return maybeDowngradeSandboxEnvAllow({
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'subcommandResults',
        reasons: new Map(
          subcommandPermissionDecisions.map((result, i) => [
            subcommands[i]!,
            result,
          ]),
        ),
      },
    })
  }

  // Query Haiku for command prefixes
  // Skip the Haiku call — the UI computes the prefix locally and
  // lets the user edit it. Still call when a custom fn is injected (tests).
  let commandSubcommandPrefix: Awaited<
    ReturnType<typeof getCommandSubcommandPrefixFn>
  > = null
  if (getCommandSubcommandPrefixFn !== getCommandSubcommandPrefix) {
    commandSubcommandPrefix = await getCommandSubcommandPrefixFn(
      input.command,
      context.abortController.signal,
      context.options.isNonInteractiveSession,
    )
    if (context.abortController.signal.aborted) {
      throw new AbortError()
    }
  }

  // If there is only one command, no need to process subcommands
  appState = context.getAppState() // re-compute the latest in case the user hit shift+tab
  if (subcommands.length === 1) {
    const result = await checkCommandAndSuggestRules(
      { ...input, command: subcommands[0]! },
      appState.toolPermissionContext,
      commandSubcommandPrefix,
      compoundCommandHasCd,
      astSubcommands !== null,
    )
    // If command wasn't allowed, attach pending classifier check.
    // At this point, 'ask' can only come from bashCommandIsSafe (security check inside
    // checkCommandAndSuggestRules), NOT from explicit ask rules - those were already
    // filtered out at step 13 (askSubresult check). The classifier can bypass security.
    if (result.behavior === 'ask' || result.behavior === 'passthrough') {
      return {
        ...result,
        ...(feature('BASH_CLASSIFIER')
          ? {
              pendingClassifierCheck: buildPendingClassifierCheck(
                input.command,
                appState.toolPermissionContext,
              ),
            }
          : {}),
      }
    }
    return maybeDowngradeSandboxEnvAllow(result)
  }

  // Check subcommand permission results
  const subcommandResults: Map<string, PermissionResult> = new Map()
  for (const subcommand of subcommands) {
    subcommandResults.set(
      subcommand,
      await checkCommandAndSuggestRules(
        {
          // Pass through input params like `sandbox`
          ...input,
          command: subcommand,
        },
        appState.toolPermissionContext,
        commandSubcommandPrefix?.subcommandPrefixes.get(subcommand),
        compoundCommandHasCd,
        astSubcommands !== null,
      ),
    )
  }

  // Allow if all subcommands are allowed
  // Note that this is different than 6b because we are checking the command injection results.
  if (
    subcommands.every(subcommand => {
      const permissionResult = subcommandResults.get(subcommand)
      return permissionResult?.behavior === 'allow'
    })
  ) {
    // Keep subcommandResults as PermissionResult for decisionReason
    return maybeDowngradeSandboxEnvAllow({
      behavior: 'allow',
      updatedInput: input,
      decisionReason: {
        type: 'subcommandResults',
        reasons: subcommandResults,
      },
    })
  }

  // Otherwise, ask for permission
  const collectedRules: Map<string, PermissionRuleValue> = new Map()

  for (const [subcommand, permissionResult] of subcommandResults) {
    if (
      permissionResult.behavior === 'ask' ||
      permissionResult.behavior === 'passthrough'
    ) {
      const updates =
        'suggestions' in permissionResult
          ? permissionResult.suggestions
          : undefined

      const rules = extractRules(updates)
      for (const rule of rules) {
        // Use string representation as key for deduplication
        const ruleKey = permissionRuleValueToString(rule)
        collectedRules.set(ruleKey, rule)
      }

      // GH#28784 follow-up: security-check asks (compound-cd+write, process
      // substitution, etc.) carry no suggestions. In a compound command like
      // `cd ~/out && rm -rf x`, that means only cd's Read rule gets collected
      // and the UI labels the prompt "Yes, allow reading from <dir>/" — never
      // mentioning rm. Synthesize a Bash(exact) rule so the UI shows the
      // chained command. Skip explicit ask rules (decisionReason.type 'rule')
      // where the user deliberately wants to review each time.
      if (
        permissionResult.behavior === 'ask' &&
        rules.length === 0 &&
        permissionResult.decisionReason?.type !== 'rule'
      ) {
        for (const rule of extractRules(
          suggestionForExactCommand(subcommand),
        )) {
          const ruleKey = permissionRuleValueToString(rule)
          collectedRules.set(ruleKey, rule)
        }
      }
      // Note: We only collect rules, not other update types like mode changes
      // This is appropriate for bash subcommands which primarily need rule suggestions
    }
  }

  const decisionReason = {
    type: 'subcommandResults' as const,
    reasons: subcommandResults,
  }

  // GH#11380: Cap at MAX_SUGGESTED_RULES_FOR_COMPOUND. Map preserves insertion
  // order (subcommand order), so slicing keeps the leftmost N.
  const cappedRules = Array.from(collectedRules.values()).slice(
    0,
    MAX_SUGGESTED_RULES_FOR_COMPOUND,
  )
  const suggestedUpdates: PermissionUpdate[] | undefined =
    cappedRules.length > 0
      ? [
          {
            type: 'addRules',
            rules: cappedRules,
            behavior: 'allow',
            destination: 'localSettings',
          },
        ]
      : undefined

  // Attach pending classifier check - may auto-approve before user responds.
  // Behavior is 'ask' if any subcommand was 'ask' (e.g., path constraint or ask
  // rule) — before the GH#28784 fix, ask subresults always short-circuited above
  // so this path only saw 'passthrough' subcommands and hardcoded that.
  return {
    behavior: askSubresult !== undefined ? 'ask' : 'passthrough',
    message: createPermissionRequestMessage(BASH_TOOL_NAME, decisionReason),
    decisionReason,
    suggestions: suggestedUpdates,
    ...(feature('BASH_CLASSIFIER')
      ? {
          pendingClassifierCheck: buildPendingClassifierCheck(
            input.command,
            appState.toolPermissionContext,
          ),
        }
      : {}),
  }
}
