// Modularized global & project config entry point.
// Re-exports externally referenced symbols; implementations live under ./config/*.

export { EDITOR_MODES, NOTIFICATION_CHANNELS } from './configConstants.js'
export {
  filterUnseenSecurityWarnings,
  getCustomApiKeyStatus,
  getOrCreateUserID,
  isFeedbackRefusedByServer,
  markSecurityWarningsSeen,
  recordFeedbackRefusedByServer,
  recordFirstStartTime,
} from './config/accountAndFeedback.js'
export {
  type AutoUpdaterDisabledReason,
  formatAutoUpdaterDisabledReason,
  getAutoUpdaterDisabledReason,
  isAutoUpdaterDisabled,
  shouldSkipPluginAutoupdate,
} from './config/autoUpdater.js'
export {
  detectTwoConfigFiles,
  findMostRecentBackup,
  formatTwoConfigFilesWarning,
  getUnparseableConfigAdvice,
  renewGlobalConfigBackupIfNeeded,
  warnIfTwoConfigFilesExist,
} from './config/backups.js'
export {
  _ensureGlobalConfigFreshnessMaForTesting,
  _handleGlobalConfigFreshnessWatchEndedForTesting,
  _isGlobalConfigFreshnessWatcherStartedForTesting,
  _resetGlobalConfigFreshnessWatchForTesting,
  _startGlobalConfigFreshnessWatchCdForTesting,
} from './config/freshness.js'
export {
  _setGlobalConfigCacheForTesting,
  _wouldLoseAuthStateForTesting,
  getFullDiskSaveCode,
  getGlobalConfigWriteCount,
  getGlobalConfigWriteFlagsForTesting,
  hasOwedReloadThroughStorage,
  isUnparseableFileLeftAlone,
  leaveUnparseableFileAlone,
  oweReloadThroughStorage,
  reloadThroughStorageOnce,
  resetEnableConfigsForTesting,
  resetGlobalConfigWriteFlagsForTesting,
} from './config/hostState.js'
export {
  getManagedClaudeRulesDir,
  getMemoryPath,
  getUserClaudeRulesDir,
} from './config/memoryPaths.js'
export {
  getCurrentProjectConfig,
  getProjectConfigEntryForPath,
  getProjectPathForConfig,
  saveCurrentProjectConfig,
} from './config/project.js'
export {
  getRemoteHomeSettingsMode,
  isRemoteHomeSettingsCapabilityOpen,
  parseRemoteHomeSettingsMode,
  persistRemoteHomeSettingsMode,
  probeRemoteHomeSettingsCapability,
  REMOTE_HOME_SETTINGS_GRANT_BLOCKERS,
  type RemoteHomeSettingsGrantBlocker,
  readStoredRemoteHomeSettingsMode,
  remoteHomeSettingsNotStoredMessage,
} from './config/remoteHomeSettings.js'
export {
  type AccountInfo,
  DEFAULT_GLOBAL_CONFIG,
  GLOBAL_CONFIG_KEYS,
  type GlobalConfig,
  type HistoryEntry,
  type InstallMethod,
  type OutputStyle,
  type PastedContent,
  type ProjectConfig,
  type ReleaseChannel,
} from './config/schema.js'
export {
  _getConfigForTesting,
  enableConfigs,
  getGlobalConfig,
  isConfigSaveOutOfMemoryError,
  readGlobalConfigFromDisk,
  refreshGlobalConfigFromStorage,
  saveGlobalConfig,
} from './config/storage.js'
export {
  CONFIG_UNREADABLE_TRUST_REASON,
  checkFolderTrustFailClosed,
  checkFolderTrustForNonTtyLaunch,
  checkHasTrustDialogAccepted,
  FOLDER_NOT_TRUSTED_NON_TTY_REASON,
  isPathTrusted,
  resetTrustDialogAcceptedCacheForTesting,
  walkHasTrustDialogAcceptedBounded,
} from './config/trust.js'
export {
  getAutoScrollEnabled,
  getEffectiveGlobalConfig,
  getRemoteControlAtStartup,
  resolveAutoScrollEnabled,
  resolveUserIntentSetting,
  saveUserIntentSetting,
  USER_INTENT_SETTING_KEYS,
} from './config/userIntentSettings.js'
