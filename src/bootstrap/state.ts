// DO NOT ADD MORE STATE HERE - BE JUDICIOUS WITH GLOBAL STATE
//
// Thin facade preserving 100% of the `src/bootstrap/state.ts` export surface.
// Implementations live in strictly acyclic submodules under `src/bootstrap/state/`.

export * from './state/costAndBudget.js'
export * from './state/credentialsAndWiring.js'
export * from './state/launchOptions.js'
export * from './state/modelSelection.js'
export * from './state/requestAndLatches.js'
export * from './state/sessionFeatures.js'
export * from './state/sessionLifecycle.js'
export {
  type ChannelEntry,
  getAdditionalDirectoriesForClaudeMd,
  getAllowedChannels,
  getAllowedSettingSources,
  getChromeFlagOverride,
  getClaudeInChromeSessionPromptActive,
  getFlagMcpConfigFilePaths,
  getFlagSettingsExpectedContent,
  getFlagSettingsFilePinnedContent,
  getFlagSettingsInline,
  getFlagSettingsPath,
  getHasDevChannels,
  getInlinePlugins,
  getInlinePluginsNoMcp,
  getInlinePluginUrls,
  getInstructionDirectories,
  getParentManagedSettings,
  getSyncedPluginDirs,
  getUseCoworkPlugins,
  setAdditionalDirectoriesForClaudeMd,
  setAllowedChannels,
  setAllowedSettingSources,
  setChromeFlagOverride,
  setClaudeInChromeSessionPromptActive,
  setFlagMcpConfigFilePaths,
  setFlagSettingsExpectedContent,
  setFlagSettingsFilePinnedContent,
  setFlagSettingsInline,
  setFlagSettingsPath,
  setHasDevChannels,
  setInlinePlugins,
  setInlinePluginsNoMcp,
  setInlinePluginUrls,
  setInstructionDirectories,
  setParentManagedSettings,
  setSyncedPluginDirs,
  setUseCoworkPlugins,
} from './state/settingsAndExtensions.js'
export * from './state/surfaceAndPresence.js'
export * from './state/telemetryAndDiagnostics.js'

// Official 2.1.331 CCS / Multi-Tenant Host Hooks (#51 / #1517) + subconversation overrides
export {
  declareSdkDialogKinds,
  deriveSingleShotPrintSession,
  getDefaultSessionHost,
  getDesktopAppHostsTenant,
  getHostOtelState,
  getHostPolicyVerdict,
  getHostRendersChromeSetupOffer,
  getMcpClientsFromAccessorOrTenant,
  getSdkDialogCapabilitySource,
  getSdkPerTaskStopAffordance,
  getToolsConfirmedOnHost,
  getToolsMachine,
  getToolsMayBeOnHost,
  hasSdkHostLeftCallUnanswered,
  holdGatewayHostStrict,
  isCcsTenant,
  isDisklessLaunch,
  isDisklessProcess,
  isGatewayHostHeldStrict,
  isGatewayRequiredByHostPolicy,
  markSdkHostLeftCallUnanswered,
  releaseGatewayHost,
  setDesktopAppHostsTenant,
  setDisklessLaunch,
  setGatewayRequiredByHostPolicyReader,
  setHostOtelState,
  setHostPolicyVerdict,
  setHostRendersChromeSetupOffer,
  setSdkPerTaskStopAffordance,
  setSessionOverridesGetter,
  setTenantMcpClientsAccessor,
  setToolsConfirmedOnHost,
  setToolsMachine,
  setToolsMayBeOnHost,
  type ToolsMachineInfo,
} from 'src/utils/sessionHost.js'
