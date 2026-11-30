export {
  getFlagMcpConfigFilePaths,
  setFlagMcpConfigFilePaths,
} from '../../bootstrap/state.js'
export {
  getScratchpadDirCacheForHost,
  resetScratchpadDirCache,
} from './filesystem/hostState.js'
export {
  boundProjectTempSegmentForWindows,
  checkEditableInternalPath,
  checkReadableInternalPath,
  ensureScratchpadDir,
  getBundledSkillsRoot,
  getClaudeTempDir,
  getClaudeTempDirName,
  getProjectTempDir,
  getScratchpadDir,
  getSessionMemoryDir,
  getSessionMemoryPath,
  isBgJobTmpPath,
  isCurrentSessionTaskOutputPath,
  isScratchpadEnabled,
  isScratchpadFile,
} from './filesystem/internalPaths.js'
export {
  DANGEROUS_DIRECTORIES,
  DANGEROUS_FILES,
  denySymlinkLeafWrite,
  normalizeCaseForComparison,
  relativePath,
  resolvePathWithExistingAncestorRealpath,
  shouldHonorAllowForServedCall,
  unresolvedPathDeny,
} from './filesystem/pathHelpers.js'
export {
  adjustPermissionPatternForIgnore,
  getFileReadIgnorePatterns,
  matchesPathRule,
  matchingRuleForInput,
  normalizePatternsToPath,
  patternWithRoot,
  rootPathForSource,
} from './filesystem/pathRuleMatching.js'
export {
  checkPathSafetyForAutoEdit,
  classifyBlockedDeviceOrProcessPath,
  getClaudeSignInFilePaths,
  getProfileStoreDenyPaths,
  getRemoteSettingsCachePaths,
  isBlockedDeviceOrProcessPath,
  isClaudeSettingsPath,
  isClaudeSignInFilePath,
  isModsFolderWithUnsafeSymlink,
  isPathUnderDevModsRoot,
  isProfileStorePath,
} from './filesystem/protectedPaths.js'
export {
  checkBlockWritesOutsideWorkingDirectories,
  checkReadPermissionForTool,
  checkWritePermissionForTool,
  denyBlockedOutsideWritesForFileTool,
  settingsHaveBlockWritesOutsideWorkingDirectories,
  type ToolPermissionContextWithWriteBlock,
} from './filesystem/toolPermissions.js'
export {
  allWorkingDirectories,
  denyBlockedOutsideReadsForFileTool,
  denyRestrictedFileToolOutsideCwd,
  findCaseOnlyWorkingDirMatch,
  generateSuggestions,
  getFolderIdentityKey,
  getResolvedWorkingDirPaths,
  holdWorkingDirPathAsNamed,
  isSameFolderIdentity,
  isWorkingDirPathHeldAsNamed,
  pathInAllowedWorkingPath,
  pathInOutsideReadFenceWorkingPath,
  pathInWorkingPath,
  resolvedWorkingDirPaths,
  workingDirectoriesForOutsideReadFence,
  workingDirPathsForPermission,
  workingDirPathsHeldAsNamed,
} from './filesystem/workingDirectories.js'
export { toPosixPath } from './filesystemPaths.js'
