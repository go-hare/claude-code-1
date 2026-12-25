/**
 * Adapter layer that wraps @anthropic-ai/sandbox-runtime with Claude CLI-specific integrations.
 * This file provides the public SandboxManager facade and re-exports the cohesive
 * submodules under `./adapter/*` alongside `@anthropic-ai/sandbox-runtime` and `./windowsSandbox.js`.
 */

import type {
  FsReadRestrictionConfig,
  FsWriteRestrictionConfig,
  IgnoreViolationsConfig,
  NetworkHostPattern,
  NetworkRestrictionConfig,
  SandboxAskCallback,
  SandboxDependencyCheck,
  SandboxRuntimeConfig,
  SandboxViolationEvent,
} from '@anthropic-ai/sandbox-runtime'
import {
  SandboxManager as BaseSandboxManager,
  SandboxRuntimeConfigSchema,
  SandboxViolationStore,
} from '@anthropic-ai/sandbox-runtime'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { settingsHaveBlockReadsOutsideWorkingDirectories } from '../permissions/outsideReads.js'
import { getPlatform } from '../platform.js'
import {
  getFsReadConfig,
  getFsWriteConfig,
} from './adapter/configConversion.js'
import {
  areSandboxSettingsLockedByPolicy,
  areUnsandboxedCommandsAllowed,
  canMaskCredentialWarningFire,
  checkDependencies,
  getExcludedCommands,
  getLinuxGlobPatternWarnings,
  getMaskCredentialWarning,
  getProfileReadSecurityWarnings,
  getSandboxEnabledSetting,
  getSandboxUnavailableReason,
  getUnbracketedIpv6DomainWarnings,
  getUnbracketedIpv6InjectHostWarnings,
  getWindowsSandboxBackend,
  isAutoAllowBashIfSandboxedEnabled,
  isBashRefusedByMxcBackend,
  isBashToolWithheldForMxcBackend,
  isPlatformInEnabledList,
  isSandboxingEnabled,
  isSandboxRequired,
  isSandboxRequirementSetAsideInHostedWorker,
  isStrictSandboxModeConfigured,
  isSupportedPlatform,
  needsRestartForLocalConnections,
  needsRestartForTlsTerminate,
  setSandboxSettings,
  spawnSandboxedOnWindows,
  wouldSetAsideSandboxRequirementInHostedWorker,
} from './adapter/diagnostics.js'
import {
  getSandboxHostState,
  markHostedToolContainer,
} from './adapter/hostState.js'
import {
  addSessionAllowedHost,
  cleanupAfterCommand,
  ensureInitializedForWrap,
  initialize,
  refreshConfig,
  removeSessionAllowedHost,
  reset,
  scrubAfterCommand,
} from './adapter/lifecycle.js'
import {
  resolveSandboxFilesystemDisabled,
  shouldAllowManagedReadPathsOnly,
} from './adapter/pathPolicy.js'
import { wrapWithSandbox, wrapWithSandboxArgv } from './adapter/wrapCommands.js'
import {
  areWindowsLocalConnectionsOn,
  checkWindowsSandboxStatusAsync,
  classifyWindowsSandboxLaunchExit,
  type EnsurePersistentWindowsCaOptions,
  type EnsurePersistentWindowsCaResult,
  ensurePersistentWindowsCa,
  estimateWindowsCommandLineUtf16Length,
  forgetWindowsProfileReadAsync,
  getWindowsMxcLastStart,
  getWindowsMxcSetAside,
  getWindowsSandboxNativeProvider,
  hasWindowsMxcSdk,
  hasWindowsSandboxSupport,
  installWindowsSandboxAsync,
  isInstalledWindowsTlsCaCurrent,
  isWindowsBackendUnset,
  isWindowsCommandLineTooLong,
  registerWindowsSandboxNativeProvider,
  resolveWindowsBackendChoice,
  resolveWindowsTlsTerminateCaSource,
  runWindowsSandboxInstallFlow,
  uninstallWindowsSandbox,
  validateMxcBaseContainerProbe,
  WINDOWS_ARGV_MAX_LENGTH,
  WINDOWS_BACKEND_UNSET_MESSAGE,
  WINDOWS_MXC_BASH_REFUSAL_MESSAGE,
  WINDOWS_MXC_NOTHING_TO_INSTALL_MESSAGE,
  WINDOWS_SANDBOX_DEFAULT_PROXY_PORT_RANGE,
  type WindowsBackendChoice,
  type WindowsInstallOptions,
  type WindowsMxcLastStart,
  type WindowsMxcProbeResult,
  type WindowsSandboxBackend,
  WindowsSandboxError,
  type WindowsSandboxInstallFlowOptions,
  type WindowsSandboxInstallFlowResult,
  type WindowsSandboxNativeProvider,
  type WindowsSandboxStartState,
  type WindowsSandboxStatus,
  type WindowsSandboxUserStatus,
  type WindowsSandboxWfpStatus,
  type WindowsTlsTerminateCaSource,
  type WindowsUninstallOptions,
  willSandboxTlsTerminate,
  windowsArgvTooLongError,
  windowsSandboxStartStore,
} from './windowsSandbox.js'

/**
 * Official 2.1.328 (`BMt` + `dG` @291244397): returns true iff the active
 * sandbox can enforce `permissions.blockReadsOutsideWorkingDirectories` via FS
 * read-deny rules (independent of whether the setting is already enabled):
 * - Sandboxing enabled
 * - Platform is not Windows (Windows sandbox does not add read denies)
 * - Filesystem isolation is not disabled (`!resolveSandboxFilesystemDisabled()`
 *   and live `getConfig()?.filesystem?.disabled !== true`)
 * - `allowManagedReadPathsOnly` is not set in `policySettings`
 * - `getOriginalCwd()` contains no glob characters (`[*?[\]]`)
 */
export function canSandboxFenceOutsideReads(): boolean {
  if (!SandboxManager.isSandboxingEnabled()) return false
  if (getPlatform() === 'windows') return false
  if (resolveSandboxFilesystemDisabled()) return false
  const liveCfg = BaseSandboxManager.getConfig?.() as
    | { filesystem?: { disabled?: boolean } }
    | undefined
  if (liveCfg?.filesystem?.disabled === true) return false
  if (shouldAllowManagedReadPathsOnly()) return false
  if (/[*?[\]]/.test(getOriginalCwd())) return false
  return true
}

/**
 * Official 2.1.328 (`BMt` && `h4e` @295799760): returns true iff the active
 * sandbox actually enforces `permissions.blockReadsOutsideWorkingDirectories`
 * via FS read-deny rules.
 */
export function isSandboxFencingOutsideReads(): boolean {
  return (
    canSandboxFenceOutsideReads() &&
    settingsHaveBlockReadsOutsideWorkingDirectories()
  )
}

// ============================================================================
// Export interface and implementation
// ============================================================================

/**
 * Official 2.1.333 #302 (`bvn`, `Tvn`, `uvn`): classify macOS `sandbox-exec`
 * startup refusal messages — in particular `sandbox_apply: Operation not permitted`,
 * which indicates Claude Code is already running inside another macOS sandbox.
 */
const MACOS_SANDBOX_EXEC_REFUSAL_RE =
  /^(?:sandbox-exec: (?<refused>data object length \d+ exceeds maximum \(\d+\)|profile too large|Error reading string|(?<nested>sandbox_apply: Operation not permitted)|(?<vague>profile compilation failed|sandbox_apply: Invalid argument))|(?<aborted>Assertion failed: \(diff <= INSTR_JUMP_\w+\)))/m

export type MacOsSandboxApplyFailure = {
  cause:
    | 'already_in_a_sandbox'
    | 'one_path_too_long'
    | 'lists_too_long'
    | 'lists_probably_too_long'
  macosSaid: string
}

export function classifyMacOsSandboxApplyFailure(
  stderr: string,
  profileBytes = 0,
): MacOsSandboxApplyFailure | undefined {
  const match = MACOS_SANDBOX_EXEC_REFUSAL_RE.exec(stderr)
  const macosSaid = match?.groups?.refused ?? match?.groups?.aborted
  if (macosSaid === undefined) return undefined
  if (match?.groups?.nested !== undefined) {
    return { cause: 'already_in_a_sandbox', macosSaid }
  }
  if (macosSaid === 'Error reading string') {
    return { cause: 'one_path_too_long', macosSaid }
  }
  if (match?.groups?.vague === undefined) {
    return { cause: 'lists_too_long', macosSaid }
  }
  return profileBytes > 65_536
    ? { cause: 'lists_probably_too_long', macosSaid }
    : undefined
}

export function formatMacOsSandboxApplyFailureMessage(
  failure: MacOsSandboxApplyFailure,
  denyPathCount = 0,
): string {
  const prefix = `sandbox-exec: ${failure.macosSaid}. The command did not run:`
  if (failure.cause === 'already_in_a_sandbox') {
    return `${prefix} macOS refused to start Claude Code's sandbox, most likely because Claude Code already runs inside another macOS sandbox, such as one from an organization's launcher. Sandboxed commands will keep failing until this is fixed, so tell the user. If either sandbox comes from the user's organization, their administrator may have to decide which one stays. If neither does, the user can start Claude Code outside the other sandbox, or review Claude Code's own with /sandbox. Changing the sandbox's settings is their step, not Claude's.`
  }
  if (failure.cause === 'one_path_too_long') {
    return `${prefix} one path in the sandbox configuration is too long for macOS. Sandboxed commands will keep failing until this is fixed, so tell the user.`
  }
  return `${prefix} the sandbox's lists of paths are ${failure.cause === 'lists_probably_too_long' ? 'probably ' : ''}too long for macOS, which limits their total size. Sandboxed commands will keep failing until this is fixed, so tell the user. The sandbox denies ${denyPathCount} paths.`
}

function annotateStderrWithSandboxFailures(
  command: string,
  stderr: string,
): string {
  const annotated = BaseSandboxManager.annotateStderrWithSandboxFailures(
    command,
    stderr,
  )
  if (getPlatform() === 'macos' || stderr.includes('sandbox-exec:')) {
    const failure = classifyMacOsSandboxApplyFailure(stderr)
    if (failure?.cause === 'already_in_a_sandbox') {
      const note = formatMacOsSandboxApplyFailureMessage(failure)
      if (!annotated.includes(note)) {
        return annotated ? `${annotated.trimEnd()}\n\n${note}` : note
      }
    }
  }
  return annotated
}

export interface ISandboxManager {
  initialize(sandboxAskCallback?: SandboxAskCallback): Promise<void>
  isSupportedPlatform(): boolean
  isPlatformInEnabledList(): boolean
  getSandboxUnavailableReason(): string | undefined
  isSandboxingEnabled(): boolean
  isSandboxEnabledInSettings(): boolean
  checkDependencies(): SandboxDependencyCheck
  isAutoAllowBashIfSandboxedEnabled(): boolean
  areUnsandboxedCommandsAllowed(): boolean
  isSandboxRequired(): boolean
  isSandboxRequirementSetAsideInHostedWorker(): boolean
  wouldSetAsideSandboxRequirementInHostedWorker(): boolean
  markHostedToolContainer(value?: boolean): void
  areSandboxSettingsLockedByPolicy(): boolean
  isStrictSandboxModeConfigured(): boolean
  setSandboxSettings(options: {
    enabled?: boolean
    autoAllowBashIfSandboxed?: boolean
    allowUnsandboxedCommands?: boolean
  }): Promise<{ error: Error | null }>
  getFsReadConfig(): FsReadRestrictionConfig
  getFsWriteConfig(): FsWriteRestrictionConfig
  getNetworkRestrictionConfig(): NetworkRestrictionConfig
  getAllowUnixSockets(): string[] | undefined
  getAllowLocalBinding(): boolean | undefined
  getIgnoreViolations(): IgnoreViolationsConfig | undefined
  getEnableWeakerNestedSandbox(): boolean | undefined
  getExcludedCommands(): string[]
  getProxyPort(): number | undefined
  getSocksProxyPort(): number | undefined
  getLinuxHttpSocketPath(): string | undefined
  getLinuxSocksSocketPath(): string | undefined
  waitForNetworkInitialization(): Promise<boolean>
  ensureInitializedForWrap(options?: {
    keepsSandboxOn?: boolean
  }): Promise<void>
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
    wrapOptions?: { keepsSandboxOn?: boolean },
  ): Promise<string>
  wrapWithSandboxArgv(
    command: string,
    binShell?: string,
    customConfig?: Partial<SandboxRuntimeConfig>,
    abortSignal?: AbortSignal,
    cwd?: string,
    wrapOptions?: { keepsSandboxOn?: boolean },
  ): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }>
  cleanupAfterCommand(options?: {
    skipsScrubs?: boolean
    wroteOnlyItsOwnScratch?: boolean
  }): void
  scrubAfterCommand(): void
  getSandboxViolationStore(): SandboxViolationStore
  annotateStderrWithSandboxFailures(command: string, stderr: string): string
  getLinuxGlobPatternWarnings(): string[]
  /** densable 2.1.229 iA_ — unreliable IPv6/domain spellings for doctor */
  getUnbracketedIpv6DomainWarnings(): string[]
  /** densable 2.1.229 sA_ — injectHosts multi-colon IPv6 spelling warnings */
  getUnbracketedIpv6InjectHostWarnings(): string[]
  /** densable o0g — mask without tlsTerminate/allowPlaintextInject warning */
  getMaskCredentialWarning(): string | undefined
  /** densable ruu — whether mask warning path may fire */
  canMaskCredentialWarningFire(): boolean
  refreshConfig(): void
  /** densable zvb — session-scoped host allow → allowedDomains via refreshConfig */
  addSessionAllowedHost(host: string): void
  /** Official 2.1.353 (#247) — revoke host from sessionAllowedHosts & refreshConfig immediately */
  removeSessionAllowedHost(host: string): void
  /** Official 2.1.331 `hl` — active Windows sandbox backend (`sandboxuser` | `mxc`) */
  getWindowsSandboxBackend(): WindowsSandboxBackend
  /** Official 2.1.331 `b1` — true when Windows MXC backend refuses Bash commands */
  isBashRefusedByMxcBackend(): boolean
  /** Official 2.1.331 `oH` — latched session-start Bash withholding under MXC */
  isBashToolWithheldForMxcBackend(): boolean
  /** Official 2.1.331 — spawn a sandboxed command via the Windows native provider */
  spawnSandboxedOnWindows(
    command: string,
    opts?: Record<string, unknown>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>
  /** Official 2.1.331 — true when TLS termination setting changed since start */
  needsRestartForTlsTerminate(): boolean
  /** Official 2.1.331 — true when Windows local connections setting changed since start */
  needsRestartForLocalConnections(): boolean
  /** Official 2.1.331 — profile-read security warnings captured for this host */
  getProfileReadSecurityWarnings(): string[]
  /** Official 2.1.336 (#206) — true when managed sandbox policy leaves zero outbound network access */
  isSandboxNetworkCompletelyBlockedByManagedPolicy(): boolean
  reset(): Promise<void>
}

/**
 * Official 2.1.336 (#206 `chunk-872997pb.js@1228888`):
 * True when sandbox is enabled and managed policy leaves the sandbox with
 * zero outbound network access (either `allowManagedDomainsOnly === true` with
 * empty `allowedDomains`, or `allowUnsandboxedCommands === false` with empty
 * `allowedHosts`).
 */
export function isSandboxNetworkCompletelyBlockedByManagedPolicy(opts?: {
  sandboxEnabled?: boolean
  allowManagedDomainsOnly?: boolean
  allowedDomains?: readonly string[]
  allowUnsandboxedCommands?: boolean
}): boolean {
  const enabled = opts?.sandboxEnabled ?? isSandboxingEnabled()
  if (!enabled) return false
  const policySettings = (() => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getSettingsForSource } =
        require('../settings/settings.js') as typeof import('../settings/settings.js')
      return getSettingsForSource('policySettings')
    } catch {
      return undefined
    }
  })()
  const managedNetwork = policySettings?.sandbox?.network
  const managedDomainsOnly =
    opts?.allowManagedDomainsOnly ??
    managedNetwork?.allowManagedDomainsOnly === true
  const allowedDomains =
    opts?.allowedDomains ??
    managedNetwork?.allowedDomains ??
    BaseSandboxManager.getNetworkRestrictionConfig()?.allowedHosts ??
    []
  if (managedDomainsOnly && allowedDomains.length === 0) {
    return true
  }
  const unsandboxedAllowed =
    opts?.allowUnsandboxedCommands ?? areUnsandboxedCommandsAllowed()
  if (
    !unsandboxedAllowed &&
    policySettings?.sandbox?.enabled === true &&
    allowedDomains.length === 0
  ) {
    return true
  }
  return false
}

/**
 * Claude CLI sandbox manager - wraps sandbox-runtime with Claude-specific features
 */
export const SandboxManager: ISandboxManager = {
  // Custom implementations
  initialize,
  isSandboxingEnabled,
  isSandboxEnabledInSettings: getSandboxEnabledSetting,
  isPlatformInEnabledList,
  getSandboxUnavailableReason,
  isAutoAllowBashIfSandboxedEnabled,
  areUnsandboxedCommandsAllowed,
  isSandboxRequired,
  isSandboxRequirementSetAsideInHostedWorker,
  wouldSetAsideSandboxRequirementInHostedWorker,
  markHostedToolContainer,
  areSandboxSettingsLockedByPolicy,
  isStrictSandboxModeConfigured,
  setSandboxSettings,
  getExcludedCommands,
  ensureInitializedForWrap,
  wrapWithSandbox,
  wrapWithSandboxArgv,
  refreshConfig,
  addSessionAllowedHost,
  removeSessionAllowedHost,
  getWindowsSandboxBackend,
  isBashRefusedByMxcBackend,
  isBashToolWithheldForMxcBackend,
  spawnSandboxedOnWindows,
  needsRestartForTlsTerminate,
  needsRestartForLocalConnections,
  getProfileReadSecurityWarnings,
  isSandboxNetworkCompletelyBlockedByManagedPolicy,
  reset,
  checkDependencies,

  // densable 2.1.216 Gvg/Wvg overrides + network forward
  getFsReadConfig,
  getFsWriteConfig,
  getNetworkRestrictionConfig: BaseSandboxManager.getNetworkRestrictionConfig,
  getIgnoreViolations: BaseSandboxManager.getIgnoreViolations,
  getLinuxGlobPatternWarnings,
  getUnbracketedIpv6DomainWarnings,
  getUnbracketedIpv6InjectHostWarnings,
  getMaskCredentialWarning,
  canMaskCredentialWarningFire,
  isSupportedPlatform,
  getAllowUnixSockets: BaseSandboxManager.getAllowUnixSockets,
  getAllowLocalBinding: BaseSandboxManager.getAllowLocalBinding,
  getEnableWeakerNestedSandbox: BaseSandboxManager.getEnableWeakerNestedSandbox,
  getProxyPort: BaseSandboxManager.getProxyPort,
  getSocksProxyPort: BaseSandboxManager.getSocksProxyPort,
  getLinuxHttpSocketPath: () =>
    BaseSandboxManager.getLinuxHttpSocketPath() ??
    getSandboxHostState().linuxSandboxSocketPaths?.httpSocketPath,
  getLinuxSocksSocketPath: () =>
    BaseSandboxManager.getLinuxSocksSocketPath() ??
    getSandboxHostState().linuxSandboxSocketPaths?.socksSocketPath,
  waitForNetworkInitialization: BaseSandboxManager.waitForNetworkInitialization,
  getSandboxViolationStore: BaseSandboxManager.getSandboxViolationStore,
  annotateStderrWithSandboxFailures,
  cleanupAfterCommand,
  scrubAfterCommand,
}

// ============================================================================
// Re-export cohesive adapter submodules (100% backward-compatible barrel)
// ============================================================================

export {
  convertToSandboxRuntimeConfig,
  getEnforcementFsReadConfig,
  getEnforcementFsWriteConfig,
  getSandboxFilesystemAskPaths,
  getSrtAllowNestedUsernsEnv,
  resolveTrustedSandboxSettings,
  type TrustedSandboxSettingsResolution,
} from './adapter/configConversion.js'
export {
  ALLOW_WRITE_SYSTEM_DIRS,
  CA_CERT_ENV_VARS,
  DEFAULT_SENSITIVE_HOME_DENY_WRITE_PATHS,
  DENY_READ_ENV_GLOBS,
  DENY_READ_SOCKET_PATHS,
  type DisabledFsDiagnosticLists,
  ENV_FILES,
  EXTENDED_CREDENTIAL_FILES,
  EXTENDED_SENSITIVE_DIRECTORIES,
  type SandboxRootMoveHold,
  SENSITIVE_CREDENTIAL_FILES,
  SENSITIVE_DIRECTORIES,
  SRT_ALLOW_NESTED_USERNS_ENV,
  stripTrailingSlashForSandbox,
} from './adapter/constants.js'
export {
  type AppArmorProbeDeps,
  addToExcludedCommands,
  addToExcludedCommandsWithResult,
  captureSandboxRootMoveHold,
  detectLinuxAppArmorUsernsRestriction,
  isSandboxExcludeLockedByPolicy,
  isSandboxHeldOnByFailedSettingsRead,
  isSandboxHeldOnByRootMove,
  isStrictSandboxModeConfigured,
} from './adapter/diagnostics.js'
export {
  bridgeTunnelSocketsWithHalfClose,
  enableHalfOpenOnProxyServer,
  type TunnelSocket,
} from './adapter/proxyTunnelHalfClose.js'
export {
  buildUniqueLinuxSandboxSocketPaths,
  getActiveSandboxedChildPgidsForTesting,
  killActiveSandboxedChildren,
  registerSandboxedChildPgid,
  type UniqueLinuxSandboxPaths,
  unregisterSandboxedChildPgid,
  wrapMacOsSandboxedCommandWithDeathGuard,
} from './adapter/sessionIsolation.js'
export {
  cleanupLinuxSandboxPlaceholderFiles,
  detectWorktreeMainRepoPath,
  ensureLinuxGitWorktreeConfigPlaceholder,
  getActiveGitDirSnapshotCountForTesting,
  isEscapingGitRefFile,
  isGitRefBearingPath,
  quarantineUnexpectedGitDirEntries,
  resolveUniqueGitDirs,
  snapshotGitDirBeforeSandboxWrap,
} from './adapter/gitDirGuard.js'
export {
  _resetSandboxHeldStateForTesting,
  _setSandboxInitFailureForTesting,
  clearFsReadConfigMemoForTests,
  clearSandboxRootMoveHold,
  clearSessionAllowedHostsForTests,
  getDisabledFsDiagnosticLists,
  getLastSandboxAskCallbackForTests,
  getSandboxInitFailureReason,
  getSandboxRootMoveHold,
  getSessionAllowedHosts,
  hasSandboxStartedOnce,
  isSandboxDisabledThisSession,
  markHostedToolContainer,
  normalizeSandboxSessionHost,
  SandboxInitFailedError,
  serializeSandboxRootMoveHoldEnv,
} from './adapter/hostState.js'
export {
  addSessionAllowedHost,
  ensureInitializedForWrap,
  removeSessionAllowedHost,
} from './adapter/lifecycle.js'
export {
  collectSensitiveHomeDenyWritePaths,
  directoryHasUnreadableOrNetworkSymlink,
  expandSymlinkedDenyWriteGlobs,
  filterLinuxNetSymlinkDenyRead,
  getClaudeCodeInstallDenyWritePaths,
  getDisabledSandboxFsReadConfig,
  getDisabledSandboxFsWriteConfig,
  getInlinePluginRoots,
  getUpdaterStagingDir,
  hasTrustedSandboxNetworkRestriction,
  isAllowWriteSymlinkEscapingOrDangling,
  isLinuxNetAutofsPath,
  isSandboxAdminMandated,
  isSandboxFilesystemDisabledLockedByManaged,
  maskCredentialInjectionWarning,
  globPatternMatchesPath,
  matchSandboxFilesystemAskPath,
  mergeSandboxCredentialsForRuntime,
  precreateMissingLinuxAddDirs,
  pushProtectedClaudeDirEntries,
  resolveEffectiveSandboxBwrapPath,
  resolveEffectiveSandboxSocatPath,
  resolvePathPatternForSandbox,
  resolvePinnedSystemSandboxBinary,
  resolveSandboxBwrapPath,
  resolveSandboxFilesystemAskPaths,
  resolveSandboxFilesystemDisabled,
  resolveSandboxFilesystemPath,
  resolveSandboxRipgrep,
  resolveSandboxSocatPath,
  resolveSandboxStrictAllowlist,
  resolveSandboxTlsTerminate,
  shouldAllowManagedSandboxDomainsOnly,
  SYSTEM_SANDBOX_BIN_DIRS,
} from './adapter/pathPolicy.js'
export {
  applyLinuxNestedUsernsEnv,
  applyLinuxPinnedSandboxBwrapPath,
  applyMacOsSeatbeltAllowLocalPorts,
  applyMacOsSeatbeltAllowNewRepositories,
  fixLinuxBwrapAllowReadMountOrder,
  hardenMacOsSeatbeltProcessInfo,
} from './adapter/wrapCommands.js'

// ============================================================================
// Re-export types from sandbox-runtime & Windows sandbox
// ============================================================================

export type {
  SandboxAskCallback,
  SandboxDependencyCheck,
  FsReadRestrictionConfig,
  FsWriteRestrictionConfig,
  NetworkRestrictionConfig,
  NetworkHostPattern,
  SandboxViolationEvent,
  SandboxRuntimeConfig,
  IgnoreViolationsConfig,
}

export {
  SandboxViolationStore,
  SandboxRuntimeConfigSchema,
  // Official 2.1.331 Windows sandbox exports (15 + registry/helpers/constants)
  WindowsSandboxError,
  windowsSandboxStartStore,
  isWindowsBackendUnset,
  getWindowsMxcSetAside,
  getWindowsMxcLastStart,
  checkWindowsSandboxStatusAsync,
  installWindowsSandboxAsync,
  uninstallWindowsSandbox,
  ensurePersistentWindowsCa,
  resolveWindowsTlsTerminateCaSource,
  isInstalledWindowsTlsCaCurrent,
  forgetWindowsProfileReadAsync,
  estimateWindowsCommandLineUtf16Length,
  isWindowsCommandLineTooLong,
  windowsArgvTooLongError,
  classifyWindowsSandboxLaunchExit,
  areWindowsLocalConnectionsOn,
  registerWindowsSandboxNativeProvider,
  getWindowsSandboxNativeProvider,
  hasWindowsMxcSdk,
  hasWindowsSandboxSupport,
  resolveWindowsBackendChoice,
  validateMxcBaseContainerProbe,
  runWindowsSandboxInstallFlow,
  willSandboxTlsTerminate,
  WINDOWS_ARGV_MAX_LENGTH,
  WINDOWS_SANDBOX_DEFAULT_PROXY_PORT_RANGE,
  WINDOWS_BACKEND_UNSET_MESSAGE,
  WINDOWS_MXC_NOTHING_TO_INSTALL_MESSAGE,
  WINDOWS_MXC_BASH_REFUSAL_MESSAGE,
}

export type {
  EnsurePersistentWindowsCaOptions,
  EnsurePersistentWindowsCaResult,
  WindowsBackendChoice,
  WindowsInstallOptions,
  WindowsMxcLastStart,
  WindowsMxcProbeResult,
  WindowsSandboxBackend,
  WindowsSandboxInstallFlowOptions,
  WindowsSandboxInstallFlowResult,
  WindowsSandboxNativeProvider,
  WindowsSandboxStartState,
  WindowsSandboxStatus,
  WindowsSandboxUserStatus,
  WindowsSandboxWfpStatus,
  WindowsTlsTerminateCaSource,
  WindowsUninstallOptions,
}
