// Modularized BashTool permission evaluation entry point.
// Re-exports only externally referenced symbols; implementations live under ./bashPermissions/*.

export {
  BASH_TOO_LONG_TO_JUDGE_MESSAGE,
  BINARY_HIJACK_VARS,
  evaluateBashTooLongExpansion,
  extractBareEnvAssignmentNames,
  hasUnsafeBareEnvAssignment,
  hasUnsafeEnvVarPrefix,
  isSafeEnvVarValue,
  stripAllLeadingEnvVars,
} from './bashPermissions/constantsAndEnv.js'
export {
  commandHasAnyCd,
  eutPeelArgv,
  getFirstWordPrefix,
  getSimpleCommandPrefix,
  isNormalizedCdCommand,
  isNormalizedGitCommand,
  stripSafeWrappers,
} from './bashPermissions/wrapperStripping.js'
export {
  bashPermissionRule,
  bashToolCheckPermission,
  checkCommandAndSuggestRules,
  isAttachedWildcardAllowBlocked,
  matchWildcardPattern,
  permissionRuleExtractPrefix,
} from './bashPermissions/ruleMatching.js'
export {
  _setSpeculativeClassifierCheckForTesting,
  awaitClassifierAutoApproval,
  clearSpeculativeChecks,
  consumeSpeculativeClassifierCheck,
  executeAsyncClassifierCheck,
  peekSpeculativeClassifierCheck,
  startSpeculativeClassifierCheck,
} from './bashPermissions/classifierSpeculative.js'
export {
  checkDangerousAwkInCommand,
  checkDangerousAwkProgram,
  checkDangerousRmAfterEutPeel,
  checkDangerousRmInShellDashC,
  detectPossiblyEmptyVariableRm,
  extractShellDashCScripts,
  shouldPromptUnreadableShellDashC,
} from './bashPermissions/dangerousCommandChecks.js'
export {
  applyAssignedVariableGate,
  buildUnparsedDangerousRmAsk,
  checkCompoundDirectoryChangesPathConstraints,
  checkTooComplexRedirectDeny,
  enforceDangerouslyDisableSandboxAsk,
  hasBareBackgroundOperatorHeuristic,
} from './bashPermissions/securityGates.js'
export { bashToolHasPermission } from './bashPermissions/evaluationPipeline.js'
