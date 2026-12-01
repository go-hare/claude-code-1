import { getBootstrapSessionHost } from 'src/utils/sessionHost.js'

export function getDirectConnectServerUrl(): string | undefined {
  return getBootstrapSessionHost().mcpProcessWiring.directConnectServerUrl()
}

export function setDirectConnectServerUrl(url: string): void {
  getBootstrapSessionHost().mcpProcessWiring.replaceDirectConnectServerUrl(url)
}

/**
 * official pde @178551845
 * `function pde(){return n().host.mcpProcessWiring.connectNonBlocking()}`
 */
export function getConnectNonBlocking(): boolean {
  return getBootstrapSessionHost().mcpProcessWiring.connectNonBlocking()
}

/**
 * official mwn @178551908
 * `function mwn(e){n().host.mcpProcessWiring.replaceConnectNonBlocking(e)}`
 */
export function setConnectNonBlocking(value: boolean): void {
  getBootstrapSessionHost().mcpProcessWiring.replaceConnectNonBlocking(value)
}

/**
 * official TL @178552986
 * `function TL(){return n().host.mcpProcessWiring.strictConfig()}`
 */
export function getStrictMcpConfig(): boolean {
  return getBootstrapSessionHost().mcpProcessWiring.strictConfig()
}

/**
 * official Awn @178553048
 * `function Awn(e){n().host.mcpProcessWiring.replaceStrictConfig(e)}`
 */
export function setStrictMcpConfig(value: boolean): void {
  getBootstrapSessionHost().mcpProcessWiring.replaceStrictConfig(value)
}

/**
 * official zLe @178559140
 * `function zLe(){return n().host.accountCreditLatches.longContext1mCreditsBlocked()}`
 */
export function getLongContext1mCreditsBlocked(): boolean {
  return getBootstrapSessionHost().accountCreditLatches.longContext1mCreditsBlocked()
}

/**
 * official eEn @178559207
 * `function eEn(e){n().host.accountCreditLatches.replaceLongContext1mCreditsBlocked(e)}`
 */
export function setLongContext1mCreditsBlocked(value: boolean): void {
  getBootstrapSessionHost().accountCreditLatches.replaceLongContext1mCreditsBlocked(
    value,
  )
}

/**
 * official tEn @178559306
 * `function tEn(){return n().host.accountCreditLatches.fableCreditsRequired()}`
 */
export function getFableCreditsRequired(): boolean {
  return getBootstrapSessionHost().accountCreditLatches.fableCreditsRequired()
}

/**
 * official fvt @178559366
 * `function fvt(e){n().host.accountCreditLatches.replaceFableCreditsRequired(e)}`
 */
export function setFableCreditsRequired(value: boolean): void {
  getBootstrapSessionHost().accountCreditLatches.replaceFableCreditsRequired(
    value,
  )
}

/**
 * official bEr @178574149
 * `function bEr(){return n().host.proactivity.selectorGate()}`
 */
export function getSelectorGate(): boolean {
  return getBootstrapSessionHost().proactivity.selectorGate()
}

/**
 * official _Er @178574207
 * `function _Er(){return n().host.proactivity.selectorGateEverOn()}`
 */
export function getSelectorGateEverOn(): boolean {
  return getBootstrapSessionHost().proactivity.selectorGateEverOn()
}

/**
 * official SEr @178574255
 * `function SEr(){n().host.proactivity.inheritSelectorGateEverOn()}`
 */
export function inheritSelectorGateEverOn(): void {
  getBootstrapSessionHost().proactivity.inheritSelectorGateEverOn()
}

/**
 * official vEr @178574341
 * `function vEr(e){n().host.proactivity.replaceSelectorGate(e)}`
 */
export function setSelectorGate(value: boolean): void {
  getBootstrapSessionHost().proactivity.replaceSelectorGate(value)
}

/**
 * official wEr @178574380
 * `function wEr(e){n().host.proactivity.resampleSelectorGate(e)}`
 */
export function resampleSelectorGate(value: boolean): void {
  getBootstrapSessionHost().proactivity.resampleSelectorGate(value)
}

/**
 * official EEr @178574448
 * `function EEr(e){return n().host.proactivity.subscribeSelectorGateChanged(e)}`
 */
export function onSelectorGateChanged(
  listener: (on: boolean) => void,
): () => void {
  return getBootstrapSessionHost().proactivity.subscribeSelectorGateChanged(
    listener,
  )
}

/**
 * official kEr @178574380
 * `function kEr(e){n().host.proactivity.replaceHostGateSubscription(e)}`
 */
export function replaceHostGateSubscription(unsub: () => void): void {
  getBootstrapSessionHost().proactivity.replaceHostGateSubscription(unsub)
}

/**
 * official Ge.dropHostGateSubscription
 * `dropHostGateSubscription(){this.replaceHostGateSubscription(rn)}`
 */
export function dropHostGateSubscription(): void {
  getBootstrapSessionHost().proactivity.dropHostGateSubscription()
}

/**
 * official w7e @178575755
 * `function w7e(e){n().host.mcpProcessWiring.registerEnsureConnectedClient(e)}`
 */
export function registerEnsureConnectedClient(fn: unknown): void {
  getBootstrapSessionHost().mcpProcessWiring.registerEnsureConnectedClient(fn)
}

/**
 * official vx @178575755
 * `function vx(){return n().host.mcpProcessWiring.ensureConnectedClient()}`
 * Returns the registered dial fn (or undefined)  - not the MCP impl itself.
 */
export function ensureConnectedClient(): unknown {
  return getBootstrapSessionHost().mcpProcessWiring.ensureConnectedClient()
}

/**
 * official Ne.claim  - first caller wins.
 */
export function claimBackgroundHousekeeping(): boolean {
  return getBootstrapSessionHost().backgroundHousekeeping.claim()
}

/**
 * official Ne.claimStagingReap  - first staging reap wins.
 */
export function claimStagingReap(): boolean {
  return getBootstrapSessionHost().backgroundHousekeeping.claimStagingReap()
}

export function getSessionIngressToken(): string | null | undefined {
  return getBootstrapSessionHost().credentialSlots.sessionIngressToken()
}

export function setSessionIngressToken(token: string | null): void {
  getBootstrapSessionHost().credentialSlots.replaceSessionIngressToken(token)
}

export function getOauthTokenFromFd(): string | null | undefined {
  return getBootstrapSessionHost().credentialSlots.oauthTokenFromFd()
}

export function setOauthTokenFromFd(token: string | null): void {
  getBootstrapSessionHost().credentialSlots.replaceOauthTokenFromFd(token)
}

export function getApiKeyFromFd(): string | null | undefined {
  return getBootstrapSessionHost().credentialSlots.apiKeyFromFd()
}

export function setApiKeyFromFd(key: string | null): void {
  getBootstrapSessionHost().credentialSlots.replaceApiKeyFromFd(key)
}

/**
 * official Gne  - `n().host.credentialSlots.oauthTokenFromBgSnapshot()`
 * export alias `Gne as isOauthTokenFromBgSnapshot`
 */
export function isOauthTokenFromBgSnapshot(): boolean {
  return getBootstrapSessionHost().credentialSlots.oauthTokenFromBgSnapshot()
}

export function setOauthTokenFromBgSnapshot(value: boolean): void {
  getBootstrapSessionHost().credentialSlots.replaceOauthTokenFromBgSnapshot(
    value,
  )
}

export function getOauthScopesFromFd(): unknown {
  return getBootstrapSessionHost().credentialSlots.oauthScopesFromFd()
}

export function setOauthScopesFromFd(scopes: unknown): void {
  getBootstrapSessionHost().credentialSlots.replaceOauthScopesFromFd(scopes)
}

/** densable `Nso`. */
export function descriptorAnnouncementConsumed(envVar: string): boolean {
  return getBootstrapSessionHost().credentialSlots.descriptorAnnouncementConsumed(
    envVar,
  )
}

/** densable `xPn`. */
export function markDescriptorAnnouncementConsumed(envVar: string): void {
  getBootstrapSessionHost().credentialSlots.markDescriptorAnnouncementConsumed(
    envVar,
  )
}

export function clearDescriptorAnnouncements(): void {
  getBootstrapSessionHost().credentialSlots.clearDescriptorAnnouncements()
}

/** densable `Vcr`. `undefined` means not read yet; `null` means read and empty. */
export function getGatewayTokenFromDescriptor(): string | null | undefined {
  return getBootstrapSessionHost().credentialSlots.gatewayTokenFromDescriptor()
}

/** densable `PPn`. Not cleared by `resetFdCredentialState`. */
export function setGatewayTokenFromDescriptor(
  token: string | null | undefined,
): void {
  getBootstrapSessionHost().credentialSlots.replaceGatewayTokenFromDescriptor(
    token,
  )
}

export function resetFdCredentialState(): void {
  getBootstrapSessionHost().credentialSlots.resetFdCredentialState()
}

export function getAuthenticatedAccount(): unknown {
  return getBootstrapSessionHost().credentialSlots.authenticatedAccount()
}

export function getAuthenticatedAccountEpoch(): number {
  return getBootstrapSessionHost().credentialSlots.authenticatedAccountEpoch()
}

export function stampAuthenticatedAccount(
  account: {
    accountUuid?: string
    emailAddress?: string
    organizationUuid?: string
  } | null,
): void {
  getBootstrapSessionHost().credentialSlots.stampAuthenticatedAccount(account)
}

export function isGatewayServerProcess(): boolean {
  return getBootstrapSessionHost().credentialSlots.gatewayServerProcess()
}

export function setGatewayServerProcess(value: boolean): void {
  getBootstrapSessionHost().credentialSlots.replaceGatewayServerProcess(value)
}

export function getStartupPolicySnapshot(): unknown {
  return getBootstrapSessionHost().credentialSlots.startupPolicySnapshot()
}

export function setStartupPolicySnapshot(snapshot: unknown): void {
  getBootstrapSessionHost().credentialSlots.replaceStartupPolicySnapshot(
    snapshot,
  )
}

/**
 * official JLe  - `n().host.credentialSlots.gatewayRefreshInFlight()`
 * export alias `JLe as getGatewayRefreshInFlight`
 */
export function getGatewayRefreshInFlight(): unknown {
  return getBootstrapSessionHost().credentialSlots.gatewayRefreshInFlight()
}

/**
 * official jGt  - `n().host.credentialSlots.replaceGatewayRefreshInFlight(e)`
 */
export function setGatewayRefreshInFlight(promise: unknown): void {
  getBootstrapSessionHost().credentialSlots.replaceGatewayRefreshInFlight(
    promise,
  )
}

/**
 * official kEe  - `n().host.credentialSlots.sdkOAuthTokenRefreshCallback()`
 * export alias `kEe as getSdkOAuthTokenRefreshCallback`
 */
export function getSdkOAuthTokenRefreshCallback(): unknown {
  return getBootstrapSessionHost().credentialSlots.sdkOAuthTokenRefreshCallback()
}

/**
 * official WLe  - `n().host.credentialSlots.replaceSdkOAuthTokenRefreshCallback(e)`
 */
export function setSdkOAuthTokenRefreshCallback(cb: unknown): void {
  getBootstrapSessionHost().credentialSlots.replaceSdkOAuthTokenRefreshCallback(
    cb,
  )
}

/**
 * official e7e  - `n().host.credentialSlots.hostAuthTokenRefreshCallback()`
 * export alias `e7e as getHostAuthTokenRefreshCallback`
 */
export function getHostAuthTokenRefreshCallback(): unknown {
  return getBootstrapSessionHost().credentialSlots.hostAuthTokenRefreshCallback()
}

export function setHostAuthTokenRefreshCallback(cb: unknown): void {
  getBootstrapSessionHost().credentialSlots.replaceHostAuthTokenRefreshCallback(
    cb,
  )
}
