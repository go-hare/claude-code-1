import { getBootstrapSessionHost, HostSlot } from 'src/utils/sessionHost.js'

/**
 * official De @178562998 sha=24d56d9e8d939b15
 * `function De(){return!n().host.launchOptions.isInteractive()}`
 * export alias `De as getIsNonInteractiveSession`
 */
export function getIsNonInteractiveSession(): boolean {
  return !getBootstrapSessionHost().launchOptions.isInteractive()
}

/**
 * official vu @178563058 sha=d1703532effe70e3
 * `function vu(){return n().host.launchOptions.isInteractive()}`
 * export alias `vu as getIsInteractive`
 */
export function getIsInteractive(): boolean {
  return getBootstrapSessionHost().launchOptions.isInteractive()
}

/**
 * official AEn @178563118 sha=14e588a7fc2b68bb
 * `function AEn(e){n().host.launchOptions.replaceIsInteractive(e)}`
 * export alias `AEn as setIsInteractive`
 */
export function setIsInteractive(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceIsInteractive(value)
}

/**
 * official xEn @178563181
 * `function xEn(){return n().host.launchOptions.printOutputFormat()}`
 * export alias `xEn as getPrintOutputFormat`
 */
export function getPrintOutputFormat(): string | null {
  return getBootstrapSessionHost().launchOptions.printOutputFormat()
}

/**
 * official CEn @178563181
 * `function CEn(e){n().host.launchOptions.replacePrintOutputFormat(e)}`
 * export alias `CEn as setPrintOutputFormat`
 */
export function setPrintOutputFormat(format: string | null): void {
  getBootstrapSessionHost().launchOptions.replacePrintOutputFormat(format)
}

/**
 * official bvt @178563313
 * `function bvt(){return n().host.launchOptions.thinkingDisplayExplicit()}`
 * export alias `bvt as getThinkingDisplayExplicit`
 */
export function getThinkingDisplayExplicit(): boolean {
  return getBootstrapSessionHost().launchOptions.thinkingDisplayExplicit()
}

/**
 * official qLe @178563384
 * `function qLe(e){n().host.launchOptions.replaceThinkingDisplayExplicit(e)}`
 * export alias `qLe as setThinkingDisplayExplicit`
 */
export function setThinkingDisplayExplicit(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceThinkingDisplayExplicit(value)
}

/**
 * official W$ @178563384 cluster
 * `function W$(){return n().host.launchOptions.permissionPromptToolName()}`
 * export alias `W$ as getPermissionPromptToolName`
 */
export function getPermissionPromptToolName(): string | undefined {
  return getBootstrapSessionHost().launchOptions.permissionPromptToolName()
}

/**
 * official REn
 * `function REn(e){n().host.launchOptions.replacePermissionPromptToolName(e)}`
 * export alias `REn as setPermissionPromptToolName`
 */
export function setPermissionPromptToolName(name: string | undefined): void {
  getBootstrapSessionHost().launchOptions.replacePermissionPromptToolName(name)
}

/**
 * official s7e @178564184 sha=ff82b7610114e372
 * `function s7e(){return n().host.launchOptions.hasStreamingInput()}`
 * export alias `s7e as getHasStreamingInput`
 */
export function getHasStreamingInput(): boolean {
  return getBootstrapSessionHost().launchOptions.hasStreamingInput()
}

/**
 * official DEn @178564288
 * `function DEn(e){n().host.launchOptions.replaceHasStreamingInput(e)}`
 * export alias `DEn as setHasStreamingInput`
 */
export function setHasStreamingInput(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceHasStreamingInput(value)
}

/**
 * official NEn @178564512 sha=e84db354ee3682be
 * `function NEn(){return n().host.launchOptions.singleShotPrintSession()}`
 * export alias `NEn as isSingleShotPrintSession`
 */
export function isSingleShotPrintSession(): boolean {
  return getBootstrapSessionHost().launchOptions.singleShotPrintSession()
}

/**
 * official LEn
 * `function LEn(e){n().host.launchOptions.replaceSingleShotPrintSession(e)}`
 * export alias `LEn as setSingleShotPrintSession`
 */
export function setSingleShotPrintSession(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceSingleShotPrintSession(value)
}

/**
 * official a7e @178564582 sha=2f8bbb80e1ffd52a
 * `function a7e(){return n().host.launchOptions.clientType()}`
 * export alias `a7e as getClientType`
 */
export function getClientType(): string {
  return getBootstrapSessionHost().launchOptions.clientType()
}

/**
 * official $En @178564640 sha=7785748c61755ff3
 * `function $En(e){n().host.launchOptions.replaceClientType(e)}`
 * export alias `$En as setClientType`
 */
export function setClientType(type: string): void {
  getBootstrapSessionHost().launchOptions.replaceClientType(type)
}

/**
 * official _de @178564700 sha=e6cf26bd0be95d4d
 * `function _de(){return n().host.launchOptions.sdkAgentProgressSummariesEnabled()}`
 * export alias `_de as getSdkAgentProgressSummariesEnabled`
 */
export function getSdkAgentProgressSummariesEnabled(): boolean {
  return getBootstrapSessionHost().launchOptions.sdkAgentProgressSummariesEnabled()
}

/**
 * official FEn @178564780 sha=6d323909ce362264
 * `function FEn(e){n().host.launchOptions.replaceSdkAgentProgressSummariesEnabled(e)}`
 * export alias `FEn as setSdkAgentProgressSummariesEnabled`
 */
export function setSdkAgentProgressSummariesEnabled(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceSdkAgentProgressSummariesEnabled(
    value,
  )
}

/**
 * official jEn @178565376
 * `function jEn(e){if(e===!1)throw Error("setWizardOperatorToolsEnabled(false) is test-only: …");n().host.launchOptions.replaceWizardOperatorToolsEnabled(e)}`
 * export alias `jEn as setWizardOperatorToolsEnabled`
 */
export function setWizardOperatorToolsEnabled(value: boolean): void {
  if (value === false) {
    throw new Error(
      'setWizardOperatorToolsEnabled(false) is test-only: the wizard latch is one-way in production',
    )
  }
  getBootstrapSessionHost().launchOptions.replaceWizardOperatorToolsEnabled(
    value,
  )
}

/**
 * official zEn @178565570
 * `function zEn(){return n().host.launchOptions.wizardOperatorToolsEnabled()}`
 * export alias `zEn as getWizardOperatorToolsEnabled`
 */
export function getWizardOperatorToolsEnabled(): boolean {
  return getBootstrapSessionHost().launchOptions.wizardOperatorToolsEnabled()
}

/**
 * official WEn @178565644 sha=c33de4f025e14564
 * `function WEn(){return n().host.launchOptions.pollEventIngressWired()}`
 * export alias `WEn as isPollEventIngressWired`
 */
export function isPollEventIngressWired(): boolean {
  return getBootstrapSessionHost().launchOptions.pollEventIngressWired()
}

/**
 * official GEn @178565713 sha=a6fc7bd3515ccfe9
 * `function GEn(){n().host.launchOptions.markPollEventIngressWired()}`
 * export alias `GEn as markPollEventIngressWired`
 */
export function markPollEventIngressWired(): void {
  getBootstrapSessionHost().launchOptions.markPollEventIngressWired()
}

/**
 * official VEn @178565899
 * `function VEn(){return n().host.launchOptions.searchToolsOptIn()}`
 * export alias `VEn as getSearchToolsOptIn`
 */
export function getSearchToolsOptIn(): boolean {
  return getBootstrapSessionHost().launchOptions.searchToolsOptIn()
}

/**
 * official qEn @178565963
 * `function qEn(e){n().host.launchOptions.replaceSearchToolsOptIn(e)}`
 * export alias `qEn as setSearchToolsOptIn`
 */
export function setSearchToolsOptIn(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceSearchToolsOptIn(value)
}

/**
 * official BEn @178564984 sha=fb757c8b36edec71
 * `function BEn(){return n().host.launchOptions.strictToolResultPairing()}`
 * export alias `BEn as getStrictToolResultPairing`
 */
export function getStrictToolResultPairing(): boolean {
  return getBootstrapSessionHost().launchOptions.strictToolResultPairing()
}

/**
 * official hEr @178565055 sha=485aa9835cb72f8c
 * `function hEr(e){n().host.launchOptions.replaceStrictToolResultPairing(e)}`
 * export alias `hEr as setStrictToolResultPairing`
 */
export function setStrictToolResultPairing(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceStrictToolResultPairing(value)
}

// Field name 'userMsgOptIn' avoids excluded-string substrings ('BriefTool',
// 'SendUserMessage'  - case-insensitive). All callers are inside feature()
// guards so these accessors don't need their own (matches getKairosActive).
/**
 * official _x @178565779 sha=c390e1eab3ea545b
 * `function _x(){return n().host.launchOptions.userMsgOptIn()}`
 * export alias `_x as getUserMsgOptIn`
 */
export function getUserMsgOptIn(): boolean {
  return getBootstrapSessionHost().launchOptions.userMsgOptIn()
}

/**
 * official c7 @178565838 sha=6a1148ff6d34ee9e
 * `function c7(e){n().host.launchOptions.replaceUserMsgOptIn(e)}`
 * export alias `c7 as setUserMsgOptIn`
 */
export function setUserMsgOptIn(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceUserMsgOptIn(value)
}

/**
 * official KEn @178566074
 * `function KEn(){return n().host.launchOptions.todoToolsOptIn()}`
 * export alias `KEn as getTodoToolsOptIn`
 */
export function getTodoToolsOptIn(): boolean {
  return getBootstrapSessionHost().launchOptions.todoToolsOptIn()
}

/**
 * official YEn @178566130
 * `function YEn(e){n().host.launchOptions.replaceTodoToolsOptIn(e)}`
 * export alias `YEn as setTodoToolsOptIn`
 */
export function setTodoToolsOptIn(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceTodoToolsOptIn(value)
}

/**
 * official xwn @178553113
 * `function xwn(){return n().host.launchOptions.cliSessionConfigCarried()}`
 * export alias `xwn as getCliSessionConfigCarried`
 */
export function getCliSessionConfigCarried(): boolean {
  return getBootstrapSessionHost().launchOptions.cliSessionConfigCarried()
}

/**
 * official qYe @178553184
 * `function qYe(e){n().host.launchOptions.replaceCliSessionConfigCarried(e)}`
 * export alias `qYe as setCliSessionConfigCarried`
 */
export function setCliSessionConfigCarried(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceCliSessionConfigCarried(value)
}

/**
 * official Yk @178565128 sha=004e8eb906e6711a
 * `function Yk(){return n().host.launchOptions.restrictedSession()}`
 * export alias `Yk as isRestrictedSession`
 */
export function getRestrictedSession(): boolean {
  return getBootstrapSessionHost().launchOptions.restrictedSession()
}

/**
 * official c7e @178565192 sha=97529dc3fc652d06
 * `function c7e(e){n().host.launchOptions.replaceRestrictedSession(e)}`
 * export alias `c7e as setRestrictedSession`
 */
export function setRestrictedSession(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceRestrictedSession(value)
}

/**
 * official NGt @178566285 sha=6dec09ff225b5afe
 * `function NGt(){return n().host.launchOptions.questionPreviewFormat()}`
 * export alias `NGt as getQuestionPreviewFormat`
 */
export function getQuestionPreviewFormat(): 'markdown' | 'html' | undefined {
  return getBootstrapSessionHost().launchOptions.questionPreviewFormat() as
    | 'markdown'
    | 'html'
    | undefined
}

/**
 * official $Gt @178566354 sha=d4d32e9f74d592d4
 * `function $Gt(e){n().host.launchOptions.replaceQuestionPreviewFormat(e)}`
 * export alias `$Gt as setQuestionPreviewFormat`
 */
export function setQuestionPreviewFormat(format: 'markdown' | 'html'): void {
  getBootstrapSessionHost().launchOptions.replaceQuestionPreviewFormat(format)
}

/**
 * official f7e @178570030 sha=8c25954fc4115dac
 * `function f7e(){return De()&&n().host.launchOptions.clientType()!=="claude-vscode"}`
 * IDE extension should behave as 1P for authentication reasons.
 */
export function preferThirdPartyAuthentication(): boolean {
  return getIsNonInteractiveSession() && getClientType() !== 'claude-vscode'
}

/**
 * official kkn @178572069
 * `function kkn(e){n().host.launchOptions.replaceDisableSlashCommands(e)}`
 * export alias `kkn as setDisableSlashCommands`
 */
export function setDisableSlashCommands(value: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceDisableSlashCommands(value)
}

/**
 * official vg @178572139
 * `function vg(){return n().host.launchOptions.disableSlashCommands()}`
 * export alias `vg as getDisableSlashCommands`
 */
export function getDisableSlashCommands(): boolean {
  return getBootstrapSessionHost().launchOptions.disableSlashCommands()
}

/**
 * official Tkn @178572206 sha=d4220a054ab217f8
 * `function Tkn(e){n().host.launchOptions.replaceSessionBypassPermissionsMode(e)}`
 * export alias `Tkn as setSessionBypassPermissionsMode`
 */
export function setSessionBypassPermissionsMode(enabled: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceSessionBypassPermissionsMode(
    enabled,
  )
}

/**
 * official H4 @178572284 sha=21fd15a79f014c6f
 * `function H4(){return n().host.launchOptions.sessionBypassPermissionsMode()}`
 * export alias `H4 as getSessionBypassPermissionsMode`
 */
export function getSessionBypassPermissionsMode(): boolean {
  return getBootstrapSessionHost().launchOptions.sessionBypassPermissionsMode()
}

/**
 * official V$ @178572359 sha=6283865dd6f83685
 * `function V$(e){n().host.launchOptions.replaceScheduledTasksEnabled(e)}`
 * export alias `V$ as setScheduledTasksEnabled`
 */
export function setScheduledTasksEnabled(enabled: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceScheduledTasksEnabled(enabled)
}

/**
 * official b7e @178572429 sha=c7d35a518554ada9
 * `function b7e(){return n().host.launchOptions.scheduledTasksEnabled()}`
 * export alias `b7e as getScheduledTasksEnabled`
 */
export function getScheduledTasksEnabled(): boolean {
  return getBootstrapSessionHost().launchOptions.scheduledTasksEnabled()
}

/**
 * official Rkn @178573850 sha=faa245bb728c3110
 * `function Rkn(e){n().host.launchOptions.replaceSessionPersistenceDisabled(e)}`
 * export alias `Rkn as setSessionPersistenceDisabled`
 */
export function setSessionPersistenceDisabled(disabled: boolean): void {
  getBootstrapSessionHost().launchOptions.replaceSessionPersistenceDisabled(
    disabled,
  )
}

/**
 * official qC @178573926 sha=d11e4c26440cc7fc
 * `function qC(){return n().host.launchOptions.sessionPersistenceDisabled()}`
 * export alias `qC as isSessionPersistenceDisabled`
 * FORCE env is official Kce/x0t nested-marker only  - not in qC.
 */
export function isSessionPersistenceDisabled(): boolean {
  return getBootstrapSessionHost().launchOptions.sessionPersistenceDisabled()
}

// SDK init event state
/**
 * official Dkn @178575415 sha=f0b5ffbd9842d8ea
 * `function Dkn(e){n().host.launchOptions.replaceInitJsonSchema(e)}`
 * export alias `Dkn as setInitJsonSchema`
 */
export function setInitJsonSchema(
  schema: Record<string, unknown> | null,
): void {
  getBootstrapSessionHost().launchOptions.replaceInitJsonSchema(schema)
}

/**
 * official xvt @178575479 sha=39d7b198486e4839
 * `function xvt(){return n().host.launchOptions.initJsonSchema()}`
 * export alias `xvt as getInitJsonSchema`
 */
export function getInitJsonSchema(): Record<string, unknown> | null {
  return getBootstrapSessionHost().launchOptions.initJsonSchema() as Record<
    string,
    unknown
  > | null
}

// #1083: LaunchOptions.autoCompactWindowSurface() (official kmi)
const autoCompactWindowSurfaceByHost = new HostSlot<{
  hasOverride: boolean
  value: string | undefined
}>(() => ({ hasOverride: false, value: undefined }))

export function getAutoCompactWindowSurface(): string | undefined {
  const host = getBootstrapSessionHost()
  const slot = autoCompactWindowSurfaceByHost.peek(host)
  if (slot?.hasOverride) {
    return slot.value
  }
  return (
    host.launchOptions as {
      autoCompactWindowSurface?: () => string | undefined
    }
  ).autoCompactWindowSurface?.()
}

export function setAutoCompactWindowSurface(surface: string | undefined): void {
  const slot = autoCompactWindowSurfaceByHost.of(getBootstrapSessionHost())
  slot.hasOverride = true
  slot.value = surface
}
