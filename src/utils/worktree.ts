// Modularized git worktree management entry point.
// Re-exports only externally referenced symbols; implementations live under ./worktree/*.

export {
  BACKGROUND_WORK_COMMIT_WARNING,
  CLAUDE_CODE_LAZY_WORKTREE_ENV,
  WORKTREE_RESOLUTION_CHANGED,
  type WorktreeHeadState,
  type WorktreeSession,
  countActiveBackgroundWorkForCommit,
  formatNoLazyFetchObjectMissingHint,
  getBackgroundWorkCommitWarning,
  getCurrentWorktreeSession,
  getWorktreeExtensionRoot,
  getWorktreeNoLazyFetchEnv,
  isDesktopWorktreePutUpAllowed,
  isLazyWorktreeEnvSet,
  isLinkedGitWorktree,
  isLinkedWorktree,
  restoreWorktreeSession,
} from './worktree/constantsAndState.js'
export {
  assertHookWorktreePathSafe,
  assertWorktreeCreateContainment,
  assertWorktreeCreatePathsNotSymlinked,
  findWorktreePathSymlinkComponent,
  isUnsafeSymlinkDirectoryEntry,
  isUnsafeWorktreeWriteDestination,
  isWorktreePathNetworkRelativeToCwd,
  isWorktreePathRemovable,
  resolveJobWorktreeGitRoot,
  resolveWorktreeExitTargetDir,
  shouldExpandCollapsedWorktreeIncludeDir,
  symlinkDirectories,
  validateWorktreeSlug,
  worktreeBranchName,
} from './worktree/pathAndSymlinkSafety.js'
export {
  codeChangeNumberPrefix,
  codeChangeProviderFromHostname,
  codeChangeProviderFromUrl,
  createTmuxSessionForWorktree,
  generateTmuxSessionName,
  getTmuxInstallInstructions,
  gitRemoteHostname,
  isTmuxAvailable,
  killTmuxSession,
  parseCodeChangeUrl,
  parsePRReference,
  prFetchSpecsForProvider,
} from './worktree/prAndTmux.js'
export {
  assertGitRefTargetPlain,
  assertWorktreeNotForeignRepo,
  classifyManagedClaudeWorktree,
  cleanupWorktreeReftableAdminDir,
  formatWorktreeBaseResolveError,
  formatWorktreeCommitDescription,
  formatWorktreeResumeSkipNotice,
  hasRemainingClaudeLinkedWorktrees,
  hasWorktreeChanges,
  healOrphanedWorktreeDir,
  inspectWorktreeHeadState,
  isBareRepositoryLayoutRoot,
  isJobWorktreeFullyUpstream,
  isWorktreeToplevelElsewhere,
  listPorcelainWorktrees,
  readWorktreeBaseline,
  resolveCommonGitDirForRefCheck,
  resolveGitRootIfPresent,
  resolveOriginHeadRef,
  writeWorktreeBaseline,
} from './worktree/gitRefsAndInspection.js'
export {
  canReapDespiteLock,
  claudeWorktreeLockPid,
  mayReleaseWorktreeLock,
  parseClaudeWorktreeLockPid,
} from './worktree/locksAndConfig.js'
export {
  execIntoTmuxWorktree,
  getOrCreateWorktree,
} from './worktree/creationAndSetup.js'
export {
  cleanupStaleAgentWorktrees,
  reapJobWorktreeIfSafe,
  removeAgentWorktree,
} from './worktree/cleanupAndReaping.js'
export {
  adoptWorktreeForBgBoot,
  cleanupWorktree,
  createAgentWorktree,
  createWorktreeForSession,
  enterExistingWorktreeSession,
  keepWorktree,
} from './worktree/sessionLifecycle.js'
