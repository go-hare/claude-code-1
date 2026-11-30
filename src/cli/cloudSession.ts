/**
 * densable 2.1.283 `--cloud` commander + `os()` / `hZn` / `iXe` / print-attach BODY.
 *
 * Gold SEA `/tmp/official-283/package/claude`:
 * - commander `--cloud [description|session_id|url]` @81206980 / @192115985
 * - `os()` @191780828
 * - `hZn` @188907230
 * - `iXe` / `xi` @191760290
 * - print attach send @192081124 (`runHeadlessCloudAttach` destructure + `QFe`)
 * - interactive create/attach gates @192151632 / @81214948
 * - `In` @202416789 / `EVo` create @202420586 / `vVo` attach @202432597
 * - `Wo` / `Lo` TTY+string refuse @202418900 / @202415169
 * - `Dn` features @202421000 (LaunchOptions slots only)
 *
 * HTTP client is existing first-party `fetchSession` + `sendEventToRemoteSession`
 * (`TI` / `QFe`) and CCR `teleportToRemote` / poll.
 * gold `m_n` @202374511 = `{done: new tn(e).done}` — local twin is
 * `startHeadlessCloudSession` wrapping `runHeadlessCloudHost`. SDK `{done}`
 * host STAYS here. leftover `Yo`/`tn.initializeWorker` compositor BODY is
 * leftoverHeadlessAttach.ts / leftoverHeadlessWorker.ts.
 */

export {
  HEADLESS_CLOUD_STDIN_TTY_ERROR,
  CLOUD_OPTION_FLAGS,
  CLOUD_OPTION_HELP,
  REMOTE_ALIAS_HELP,
  ATTACH_SERVE_HELP,
  ENVIRONMENT_OPTION_HELP,
  type CloudCliOptions,
  parseCloudSessionId,
  isHeadlessCloudSdkHost,
  quoteCloudArg,
  cloudSessionViewUrl,
  cloudCombineError,
  parseCloudLaunch,
  isCloudRemoteLaunch,
  registerCloudCliOptions,
  isCloudEgressAllowed,
  formatCloudSessionId,
} from './cloudSession/cliOptions.js'
export {
  stripCloudSessionKey,
  stripEdeDiagnosticErrors,
  CLOUD_SYNC_CONSENT_KIND,
  CLOUD_SYNC_CONSENT_RESULTS,
  CLOUD_SYNC_CONSENT_DEFAULT,
  UNATTENDED_SERVING_CONSENT_KIND,
  parseHeadlessCloudPermissionMode,
  HEADLESS_CLOUD_PERMISSION_MODE_CLI_DEFAULT,
  openingPermissionModeRequests,
  replayCloudUserMessage,
  cloudPlatformLabel,
  cloudDeviceDisplayName,
  BOUND_CREATE_MAX_EVENTS,
  isDirSyncConsentFolder,
  dirSyncConsentCopy,
} from './cloudSession/consentAndDialogs.js'
export {
  CLOUD_HOSTED_LOCAL_PATH,
  CLOUD_HOSTED_LOST_OPTIONS,
  initializeFieldFate,
  classifyCloudInitializeOptions,
  parseSdkMcpServerManifests,
  checkSdkMcpManifestsOrigin,
  routeCloudHostedControlRequest,
  joinCloudSystemPrompt,
  overlayInitializeOnForwarded,
} from './cloudSession/controlRouting.js'
export {
  runHeadlessCloudPrintAttach,
  formatHeadlessCloudPrintSuccess,
  formatCreatedCloudSession,
  CLOUD_ATTACH_DISABLED_ERROR,
  CLOUD_REQUIRES_DESCRIPTION_ERROR,
  ENVIRONMENT_PIPED_STDIN_ERROR,
  cloudBranchMode,
  headlessCloudTeleportPayload,
  resolveBindAccount,
  trustedDeviceTokenForBind,
  NON_INTERACTIVE_ENVIRONMENT_PROMPT_ERROR,
  applyMayForwardHomeSettings,
  applyHomeSettingsHostConsent,
} from './cloudSession/printAndBindPreflight.js'
export {
  withHeadlessCloudAuth,
  postSessionDeviceBind,
  localServeLinkIdentity,
  linkForServing,
  createDeviceBindingBag,
  cloudCreatedUnboundError,
} from './cloudSession/authAndServeLink.js'
export {
  deviceMcpConsentSnapshot,
  DEVICE_MCP_CONSENT_KIND,
  DEVICE_MCP_CONSENT_RESULTS,
  DEVICE_MCP_CONSENT_DEFAULT,
  askHostDeviceMcpConsent,
} from './cloudSession/deviceMcpConsent.js'
export {
  boundCreateSessionBody,
  redactBindAttestation,
  postBoundCreateSession,
  REPO_TRUST_POLL_MS,
  repositoryTrustFromTags,
  repositoryTrustFromSession,
  repositoryTrustNeedsDecision,
  repositoryTrustVisible,
  parseRepositoryTrustToolError,
  coalescedSessionPoll,
  postCreateDropRepositoriesTrusted,
} from './cloudSession/boundCreateAndTrust.js'
export {
  remoteFileMode,
  DIR_SYNC_NOT_SEEDED,
  DIR_SYNC_CUT_SHORT,
  DIR_SYNC_CUT_BEFORE_ARMED,
  dirSyncState,
  directorySyncEnvelope,
  takePendingDirSyncSeed,
  notePendingDirSyncSeed,
  waitDirSyncSeedAtExit,
  DIR_SYNC_CREATED_EMPTY_UNFILLED_LINE,
  DIR_SYNC_ENGINE_DECLINED_LINE,
  DIR_SYNC_ENGINE_UNSUPPORTED_LINE,
  CCR_DIR_SYNC_PULL_ATTACH_ENGINE_DECLINED,
  attachLaptopDirSyncSession,
  LATEST_EVENTS_PAGE,
  fetchLatestCloudEvents,
  createServingReadiness,
  startLaptopRegistration,
  startLaptopDeviceBridge,
  attachDirSyncLookup,
  HEADLESS_CLOUD_STREAM_POSITION_RETRY_MS,
  classifyCloudTurnEvents,
} from './cloudSession/dirSyncAndBridge.js'
export {
  registerAttachDevice,
  cloudSessionEnvelope,
  startRepositoryTrustPoll,
  mergeOpenedCloudSessionNotices,
  separateCopyCutoffAllows,
  dirSyncNotArmedHere,
  serveOnlySeparateCopy,
  cloudBarePromptPresent,
  headlessCloudBareTeleportPayload,
  sessionBindingSnapshot,
  resolveAttachDeviceBinding,
  decideHeadlessCloudPermissionMode,
  headlessCloudModelGate,
  promptDirSyncConsent,
  promptUnattendedServingConsent,
} from './cloudSession/attachBindingAndPolicy.js'
export {
  type HeadlessCloudSessionHost,
  readAutoCompactWindowSurface,
  registeredBuiltInToolNames,
  headlessCloudIgnoredHostOptions,
  notAppliedReport,
  cloudSessionContextExtras,
  HEADLESS_CLOUD_ARGV_POLICY_CODES,
  classifyHeadlessCloudArgvPolicy,
  headlessCloudFeatures,
  headlessCloudServeOnlyFeatures,
} from './cloudSession/hostPolicyAndHelpers.js'
export {
  HeadlessCloudAgentRequests,
  HeadlessCloudHostRequests,
  HEADLESS_CLOUD_QUEUE_CAP,
  HeadlessCloudSendLedger,
  HeadlessCloudOutbound,
  HeadlessCloudFeatureHandles,
  HEADLESS_CLOUD_STALL_MS,
  HeadlessCloudFrames,
  HeadlessCloudLiveness,
} from './cloudSession/protocolQueues.js'
export {
  runHeadlessCloudCreate,
  runHeadlessCloudAttach,
} from './cloudSession/headlessOpeners.js'
export { startAttachSync } from './attachDirSync.js'
export {
  releaseDirectorySyncHandle,
  takeDirectorySyncHandle,
} from './dirSyncLookup.js'
export { serveOnlyLinkStillBound } from './cloudRefuse.js'
export { isLocalServeLinkAllowed } from './serveIdentity.js'
export { UNABLE_TO_CREATE_CLOUD_SESSION_ERROR } from './cloudCreateError.js'
export { logRemoteHeadlessClientWorkerInitialize } from './leftoverHeadlessCopy.js'
export {
  HEADLESS_CLOUD_WATCHDOG_MS_ATTACHED,
  headlessCloudWatchdogMs,
} from './cloudWatchdog.js'
export { servedHostMaxAskMs } from './servedAskLimiter.js'
export {
  CLOUD_ATTACH_SYNC_CONSENT_COPY,
  CLOUD_PRINT_NEEDS_TASK,
  CONSENT_SYNC_TITLE_KEY,
  emptyTranscriptPath,
  logSyncQuestionAbandoned,
  TENGU_DEVICE_HOOK_SERVED,
} from './leftoverCloudCopy.js'
