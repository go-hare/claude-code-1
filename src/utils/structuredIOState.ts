import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

/**
 * Synthetic tool name used when forwarding sandbox network permission
 * requests via the can_use_tool control_request protocol. SDK hosts
 * see this as a normal tool permission prompt.
 */
export const SANDBOX_NETWORK_ACCESS_TOOL_NAME = 'SandboxNetworkAccess'

/**
 * Structural handle for the active headless StructuredIO instance.
 * Keeps `src/utils/` and `src/services/` decoupled from `src/cli/structuredIO.ts`.
 */
export interface StructuredIOHandle {
  takeHeldRemoteTool(requestId: string):
    | {
        late: Promise<Record<string, unknown>>
        withdraw: () => void
        takeBack: () => boolean
        accepted: () => boolean
        delivery: () => 'queued' | 'in_flight' | 'delivered'
      }
    | undefined
  requestRemoteToolCall(
    request: {
      instanceId: string
      host: string
      name: string
      input: Record<string, unknown>
      envelope: Record<string, unknown>
      toolUseId: string
      issuedAt: number
      deadlineMs: number
    },
    onUpload?: (
      phase: 'sending' | 'accepted' | 'not_accepted' | 'indeterminate',
    ) => void,
  ): Promise<Record<string, unknown> | undefined>
  requestRemoteToolsReannounce(request: {
    workerEpoch: number
    deadlineMs: number
  }): Promise<void>
  requestRemotePlumbingCall(request: {
    instanceId: string
    host: string
    name: string
    args: Record<string, unknown>
    issuedAt: number
    deadlineMs: number
  }): Promise<Record<string, unknown> | undefined>
  requestRemoteToolsProbe(request: {
    instanceId: string
    issuedAt: number
    deadlineMs: number
  }): Promise<Record<string, unknown> | undefined>
  requestUiPromptRead(
    surface: string,
    clientId: string,
  ): Promise<{ text: string; cursor: number } | undefined>
  requestUiCopy(
    surface: string,
    clientId: string,
    plugin: string,
    text: string,
  ): Promise<boolean>
  requestUiPromptFill(request: {
    surface: string
    clientId: string
    text: string
    mode: 'replace' | 'append' | 'insert'
    decorations?: unknown[]
  }): Promise<boolean>
  requestUiPromptSuggest(
    surface: string,
    clientId: string,
    text: string,
  ): Promise<boolean>
  requestUiReadSelection(
    surface: string,
    clientId: string,
  ): Promise<{ text: string; instance_id?: string } | undefined>
}

const structuredIOHostSlot = new HostSlot<{
  current: StructuredIOHandle | undefined
}>(() => ({
  current: undefined,
}))

/**
 * @internal Intended only for `StructuredIO` lifecycle registration in
 * `src/cli/structuredIO.ts`.
 * densable `r` for the live headless stream. prompt.read sends through it.
 */
export function setCurrentStructuredIO(
  io: StructuredIOHandle | undefined,
): void {
  structuredIOHostSlot.of(getBootstrapSessionHost()).current = io
}

export function getCurrentStructuredIO(): StructuredIOHandle | undefined {
  return structuredIOHostSlot.of(getBootstrapSessionHost()).current
}
