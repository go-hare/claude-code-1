import { getBootstrapSessionHost, HostSlot } from 'src/utils/sessionHost.js'
import type { SettingSource } from 'src/utils/settings/constants.js'

let settingsCacheInvalidator: (() => void) | null = null

/**
 * Register the settings cache invalidator (`resetSettingsCache` from
 * `src/utils/settings/settingsCache.ts`) at module load so `src/bootstrap/`
 * has zero upward dependency on `src/utils/settings/settingsCache.ts`.
 *
 * Returns a restore/unregister callback that clears the registration only if
 * `fn` is still the active invalidator. Because invalidation is registered by
 * callback value, tests observing invalidation should use
 * `getSettingsOwner().onInvalidate(...)` rather than
 * `mock.module('settingsCache')`.
 */
export function registerSettingsCacheInvalidator(fn: () => void): () => void {
  settingsCacheInvalidator = fn
  return () => {
    if (settingsCacheInvalidator === fn) {
      settingsCacheInvalidator = null
    }
  }
}

function invalidateSettingsCache(): void {
  settingsCacheInvalidator?.()
}

const claudeInChromePromptActiveByHost = new HostSlot<{ active: boolean }>(
  () => ({ active: false }),
)

type ClaudeInChromeSessionHooks = {
  get: () => boolean
  set: (value: boolean) => void
}

let claudeInChromeSessionHooks: ClaudeInChromeSessionHooks | null = null

/**
 * Take (read and clear) any pre-registration bootstrap fallback value for a
 * host before `src/utils/claudeInChrome/sessionState.ts` loaded. One-shot so
 * pre-registration state can never linger or resurrect.
 */
export function takeBootstrapClaudeInChromeSessionPromptActive(
  host: object = getBootstrapSessionHost(),
): boolean {
  const active = claudeInChromePromptActiveByHost.peek(host)?.active ?? false
  claudeInChromePromptActiveByHost.drop(host)
  return active
}

/**
 * Register Chrome session prompt hooks from
 * `src/utils/claudeInChrome/sessionState.ts` at module load so `src/bootstrap/`
 * has zero upward dependency on `src/utils/claudeInChrome/`.
 */
export function registerClaudeInChromeSessionHooks(
  hooks: ClaudeInChromeSessionHooks,
): void {
  claudeInChromeSessionHooks = hooks
}

// dev: true on entries that came via --dangerously-load-development-channels.
// The allowlist gate checks this per-entry (not the session-wide
// hasDevChannels bit) so passing both flags doesn't let the dev dialog's
// acceptance leak allowlist-bypass to the --channels entries.
export type ChannelEntry =
  | { kind: 'plugin'; name: string; marketplace: string; dev?: boolean }
  | { kind: 'server'; name: string; dev?: boolean }

/**
 * official xL @178566482 sha=24a623548308081d
 * `function xL(){return n().host.settingsSource.flagSettingsPath()}`
 * export alias `xL as getFlagSettingsPath`
 */
export function getFlagSettingsPath(): string | undefined {
  return getBootstrapSessionHost().settingsSource.flagSettingsPath()
}

/**
 * official XEn @178566546 sha=303873f56ed30ce1
 * `function XEn(e){n().host.settingsSource.replaceFlagSettingsPath(e)}`
 * export alias `XEn as setFlagSettingsPath`
 */
export function setFlagSettingsPath(path: string | undefined): void {
  getBootstrapSessionHost().settingsSource.replaceFlagSettingsPath(path)
}

/**
 * official b0 @178566600 cluster
 * `function b0(){return n().host.settingsSource.flagSettingsExpectedContent()}`
 * export alias `b0 as getFlagSettingsExpectedContent`
 */
export function getFlagSettingsExpectedContent(): unknown {
  return getBootstrapSessionHost().settingsSource.flagSettingsExpectedContent()
}

/**
 * official JEn
 * `function JEn(e){n().host.settingsSource.replaceFlagSettingsExpectedContent(e)}`
 * export alias `JEn as setFlagSettingsExpectedContent`
 */
export function setFlagSettingsExpectedContent(content: unknown): void {
  getBootstrapSessionHost().settingsSource.replaceFlagSettingsExpectedContent(
    content,
  )
}

/**
 * official vde
 * `function vde(){return n().host.settingsSource.flagSettingsFilePinnedContent()}`
 * export alias `vde as getFlagSettingsFilePinnedContent`
 */
export function getFlagSettingsFilePinnedContent(): unknown {
  return getBootstrapSessionHost().settingsSource.flagSettingsFilePinnedContent()
}

/**
 * official QEn
 * `function QEn(e){n().host.settingsSource.replaceFlagSettingsFilePinnedContent(e)}`
 * export alias `QEn as setFlagSettingsFilePinnedContent`
 */
export function setFlagSettingsFilePinnedContent(content: unknown): void {
  getBootstrapSessionHost().settingsSource.replaceFlagSettingsFilePinnedContent(
    content,
  )
}

/**
 * official x2 @178566924 sha=db64f18924e34971
 * `function x2(){return n().host.settingsSource.flagSettingsInline()}`
 * export alias `x2 as getFlagSettingsInline`
 */
export function getFlagSettingsInline(): Record<string, unknown> | null {
  return getBootstrapSessionHost().settingsSource.flagSettingsInline()
}

/**
 * official AEe @178566990 sha=1a22b65420e75761
 * `function AEe(e){n().host.settingsSource.replaceFlagSettingsInline(e)}`
 * export alias `AEe as setFlagSettingsInline`
 */
export function setFlagSettingsInline(
  settings: Record<string, unknown> | null,
): void {
  getBootstrapSessionHost().settingsSource.replaceFlagSettingsInline(settings)
}

/**
 * official ZEn @178567059 sha=58473ba8ed203462
 * `function ZEn(){return n().host.settingsSource.parentManagedSettings()}`
 * export alias `ZEn as getParentManagedSettings`
 */
export function getParentManagedSettings(): Record<string, unknown> | null {
  return getBootstrapSessionHost().settingsSource.parentManagedSettings()
}

/**
 * official ekn @178567129 sha=3a3b6bea328da4d2
 * `function ekn(e){n().host.settingsSource.replaceParentManagedSettings(e)}`
 * export alias `ekn as setParentManagedSettings`
 * leftover: resetSettingsCache  - mGt.of(host).invalidateAll() (SettingsOwner).
 */
export function setParentManagedSettings(
  settings: Record<string, unknown> | null,
  meta: unknown = null,
  hostPolicyVerdict = false,
): void {
  getBootstrapSessionHost().settingsSource.replaceParentManagedSettings(
    settings,
    meta,
    hostPolicyVerdict,
  )
  invalidateSettingsCache()
}

/**
 * official kde @178569888 sha=ba9ccdd1990b29b7
 * `function kde(){return n().host.settingsSource.allowedSettingSources()}`
 * export alias `kde as getAllowedSettingSources`
 */
export function getAllowedSettingSources(): SettingSource[] {
  return getBootstrapSessionHost().settingsSource.allowedSettingSources() as SettingSource[]
}

/**
 * official mkn @178569958 sha=142a9cea176da4d4
 * `function mkn(e){n().host.settingsSource.replaceAllowedSettingSources(e)}`
 * export alias `mkn as setAllowedSettingSources`
 */
export function setAllowedSettingSources(sources: SettingSource[]): void {
  getBootstrapSessionHost().settingsSource.replaceAllowedSettingSources(sources)
}

/**
 * official m7e @178570112 sha=ea4a9d396eb30fb4
 * `function m7e(e){n().host.extensionsConfig.replaceInlinePlugins(e)}`
 * export alias `m7e as setInlinePlugins`
 */
export function setInlinePlugins(plugins: Array<string>): void {
  getBootstrapSessionHost().extensionsConfig.replaceInlinePlugins(plugins)
}

/**
 * official C4 @178570178 sha=bde3aecf59bfb66e
 * `function C4(){return n().host.extensionsConfig.inlinePlugins()}`
 * export alias `C4 as getInlinePlugins`
 */
export function getInlinePlugins(): Array<string> {
  return getBootstrapSessionHost().extensionsConfig.inlinePlugins()
}

/**
 * official h7e @178570241 sha=e7c19f8b6f92af8c
 * `function h7e(e){n().host.extensionsConfig.replaceInlinePluginsNoMcp(e)}`
 * export alias `h7e as setInlinePluginsNoMcp`
 */
export function setInlinePluginsNoMcp(plugins: Array<string>): void {
  getBootstrapSessionHost().extensionsConfig.replaceInlinePluginsNoMcp(plugins)
}

/**
 * official R4 @178570312 sha=f9416924118f1b70
 * `function R4(){return n().host.extensionsConfig.inlinePluginsNoMcp()}`
 * export alias `R4 as getInlinePluginsNoMcp`
 */
export function getInlinePluginsNoMcp(): Array<string> {
  return getBootstrapSessionHost().extensionsConfig.inlinePluginsNoMcp()
}

/**
 * official hkn @178570380 sha=0218cc636114e1c1
 * `function hkn(e){n().host.extensionsConfig.replaceInlinePluginUrls(e)}`
 * export alias `hkn as setInlinePluginUrls`
 */
export function setInlinePluginUrls(urls: Array<string>): void {
  getBootstrapSessionHost().extensionsConfig.replaceInlinePluginUrls(urls)
}

/**
 * official Vne @178570449 sha=9d232015003264f3
 * `function Vne(){return n().host.extensionsConfig.inlinePluginUrls()}`
 * export alias `Vne as getInlinePluginUrls`
 */
export function getInlinePluginUrls(): Array<string> {
  return getBootstrapSessionHost().extensionsConfig.inlinePluginUrls()
}

/**
 * official Tde @178570516 sha=19533a129f85d650
 * `function Tde(e){n().host.extensionsConfig.replaceSyncedPluginDirs(e)}`
 * export alias `Tde as setSyncedPluginDirs`
 */
export function setSyncedPluginDirs(dirs: Array<string>): void {
  getBootstrapSessionHost().extensionsConfig.replaceSyncedPluginDirs(dirs)
}

/**
 * official xEe @178570914 sha=fd08c415b0ad3587
 * `function xEe(){return n().host.extensionsConfig.syncedPluginDirs()}`
 * export alias `xEe as getSyncedPluginDirs`
 */
export function getSyncedPluginDirs(): Array<string> {
  return getBootstrapSessionHost().extensionsConfig.syncedPluginDirs()
}

/**
 * official Skn @178571487 sha=45d67edaf40e0af6
 * `function Skn(e){n().host.extensionsConfig.replaceChromeFlagOverride(e)}`
 * export alias `Skn as setChromeFlagOverride`
 */
export function setChromeFlagOverride(value: boolean | undefined): void {
  getBootstrapSessionHost().extensionsConfig.replaceChromeFlagOverride(value)
}

/**
 * official Ade @178571558 sha=60311b7a51c6b5e6
 * `function Ade(){return n().host.extensionsConfig.chromeFlagOverride()}`
 * export alias `Ade as getChromeFlagOverride`
 */
export function getChromeFlagOverride(): boolean | undefined {
  return getBootstrapSessionHost().extensionsConfig.chromeFlagOverride()
}

export function setClaudeInChromeSessionPromptActive(value: boolean): void {
  if (claudeInChromeSessionHooks) {
    claudeInChromePromptActiveByHost.drop(getBootstrapSessionHost())
    claudeInChromeSessionHooks.set(value)
    return
  }
  claudeInChromePromptActiveByHost.of(getBootstrapSessionHost()).active = value
}

export function getClaudeInChromeSessionPromptActive(): boolean {
  if (claudeInChromeSessionHooks) {
    return claudeInChromeSessionHooks.get()
  }
  return (
    claudeInChromePromptActiveByHost.peek(getBootstrapSessionHost())?.active ??
    false
  )
}

/**
 * official G$ @178571899 sha=7510de2679e5128a
 * `function G$(e){let t=n();t.host.settingsSource.replaceUseCoworkPlugins(e),mGt.of(t.host).invalidateAll()}`
 * export alias `G$ as setUseCoworkPlugins`
 * leftover: resetSettingsCache  - mGt.of(host).invalidateAll() (SettingsOwner).
 */
export function setUseCoworkPlugins(value: boolean): void {
  getBootstrapSessionHost().settingsSource.replaceUseCoworkPlugins(value)
  invalidateSettingsCache()
}

/**
 * official y7e @178572004 sha=debaad53d2b4c710
 * `function y7e(){return n().host.settingsSource.useCoworkPlugins()}`
 * export alias `y7e as getUseCoworkPlugins`
 */
export function getUseCoworkPlugins(): boolean {
  return getBootstrapSessionHost().settingsSource.useCoworkPlugins()
}

/**
 * official _m @178580940 sha=41b8506aa8b530d5
 * `function _m(){return n().host.extensionsConfig.additionalDirectoriesForClaudeMd()}`
 * export alias `_m as getAdditionalDirectoriesForClaudeMd`
 */
export function getAdditionalDirectoriesForClaudeMd(): string[] {
  return getBootstrapSessionHost().extensionsConfig.additionalDirectoriesForClaudeMd()
}

/**
 * official D4 @178581022 sha=51805e3e12b764db
 * `function D4(e){n().host.extensionsConfig.replaceAdditionalDirectoriesForClaudeMd(e)}`
 * export alias `D4 as setAdditionalDirectoriesForClaudeMd`
 */
export function setAdditionalDirectoriesForClaudeMd(
  directories: string[],
): void {
  getBootstrapSessionHost().extensionsConfig.replaceAdditionalDirectoriesForClaudeMd(
    directories,
  )
}

/**
 * Official 2.1.334 `Zki` (`chunk-2eqf3cr8.js`):
 * `function Zki(){return n().host.extensionsConfig.instructionDirectories()}`
 */
export function getInstructionDirectories(): string[] {
  return getBootstrapSessionHost().extensionsConfig.instructionDirectories()
}

/**
 * Official 2.1.334 `gnl` (`chunk-2eqf3cr8.js`):
 * `function gnl(e){n().host.extensionsConfig.replaceInstructionDirectories(e)}`
 */
export function setInstructionDirectories(directories: string[]): void {
  getBootstrapSessionHost().extensionsConfig.replaceInstructionDirectories(
    directories,
  )
}

/**
 * official Bp @178581106 sha=d2fd1b015c09a08d
 * `function Bp(){return n().host.extensionsConfig.allowedChannels()}`
 * export alias `Bp as getAllowedChannels`
 */
export function getAllowedChannels(): ChannelEntry[] {
  return getBootstrapSessionHost().extensionsConfig.allowedChannels() as ChannelEntry[]
}

/**
 * official p7 @178581171 sha=0ec0fb0d6194dea5
 * `function p7(e){n().host.extensionsConfig.replaceAllowedChannels(e)}`
 * export alias `p7 as setAllowedChannels`
 */
export function setAllowedChannels(entries: ChannelEntry[]): void {
  getBootstrapSessionHost().extensionsConfig.replaceAllowedChannels(entries)
}

/**
 * official R7e @178581238 sha=a58ab8848a3ee024
 * `function R7e(){return n().host.extensionsConfig.hasDevChannels()}`
 * export alias `R7e as getHasDevChannels`
 */
export function getHasDevChannels(): boolean {
  return getBootstrapSessionHost().extensionsConfig.hasDevChannels()
}

/**
 * official o3t @178581303 sha=3b9864cc162f6f6c
 * `function o3t(e){n().host.extensionsConfig.replaceHasDevChannels(e)}`
 * export alias `o3t as setHasDevChannels`
 */
export function setHasDevChannels(value: boolean): void {
  getBootstrapSessionHost().extensionsConfig.replaceHasDevChannels(value)
}

// #1120: SettingsSource.flagMcpConfigFilePaths() (official nLe / Opi)
const flagMcpConfigFilePathsByHost = new HostSlot<{
  paths: readonly string[]
}>(() => ({ paths: [] }))

export function getFlagMcpConfigFilePaths(): readonly string[] {
  return (
    flagMcpConfigFilePathsByHost.peek(getBootstrapSessionHost())?.paths ?? []
  )
}

export function setFlagMcpConfigFilePaths(paths: readonly string[]): void {
  flagMcpConfigFilePathsByHost.of(getBootstrapSessionHost()).paths =
    Object.freeze([...paths])
}
