// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import type {
  AsyncHookJSONOutput,
  HookInput,
  HookJSONOutput,
  PermissionUpdate,
  SyncHookJSONOutput,
} from 'src/entrypoints/agentSdkTypes.js'
import type { Message } from 'src/types/message.js'
import type { PermissionResult } from 'src/utils/permissions/PermissionResult.js'
import type { AppState } from '../state/AppState.js'
import { HOOK_EVENTS, type HookEvent } from './hookEvents.js'

export { HOOK_EVENTS, type HookEvent }

/** Official 2.1.335 #11: `Interrupt` hook event name & input types. */
export const INTERRUPT_HOOK_EVENT = 'Interrupt' as const

export type InterruptHookSource = 'user' | 'session' | 'system'
export type InterruptHookReason =
  | 'stop'
  | 'permission_denied'
  | 'rewind'
  | 'other'
export type InterruptHookVia = 'terminal' | 'client'

export type InterruptHookInput = {
  session_id: string
  transcript_path: string
  cwd: string
  permission_mode?: string
  agent_id?: string
  agent_type?: string
  hook_event_name: typeof INTERRUPT_HOOK_EVENT
  source: InterruptHookSource
  reason: InterruptHookReason
  via?: InterruptHookVia
}

/** Official 2.1.337 #311: MCP server metadata delivered to tool hook inputs. */
export type ToolHookMcpServerMetadata = {
  name: string
  source: string
  built_in?: true
}

export function isHookEvent(value: string): value is HookEvent {
  return (
    HOOK_EVENTS.includes(value as HookEvent) || value === INTERRUPT_HOOK_EVENT
  )
}

// Prompt elicitation protocol types. The `prompt` key acts as discriminator
// (mirroring the {async:true} pattern), with the id as its value.
export type PromptRequest = {
  prompt: string // request id
  message: string
  options: Array<{
    key: string
    label: string
    description?: string
  }>
}

export type PromptResponse = {
  prompt_response: string // request id
  selected: string
}

// Type guard function to check if response is sync
export function isSyncHookJSONOutput(
  json: HookJSONOutput,
): json is SyncHookJSONOutput {
  return !('async' in json && json.async === true)
}

// Type guard function to check if response is async
export function isAsyncHookJSONOutput(
  json: HookJSONOutput,
): json is AsyncHookJSONOutput {
  return 'async' in json && json.async === true
}

// Compile-time assertion that SDK and Zod types match
// Disabled: decompilation type mismatch makes these types non-equal

/** Context passed to callback hooks for state access */
export type HookCallbackContext = {
  getAppState: () => AppState
}

/** Hook that is a callback. */
export type HookCallback = {
  type: 'callback'
  callback: (
    input: HookInput,
    toolUseID: string | null,
    abort: AbortSignal | undefined,
    /** Hook index for SessionStart hooks to compute CLAUDE_ENV_FILE path */
    hookIndex?: number,
    /** Optional context for accessing app state */
    context?: HookCallbackContext,
  ) => Promise<HookJSONOutput>
  /** Timeout in seconds for this hook */
  timeout?: number
  /** Internal hooks (e.g. session file access analytics) are excluded from tengu_run_hook metrics */
  internal?: boolean
}

export type HookCallbackMatcher = {
  matcher?: string
  hooks: HookCallback[]
  pluginName?: string
}

export type HookProgress = {
  type: 'hook_progress'
  hookEvent: HookEvent
  hookName: string
  command: string
  promptText?: string
  statusMessage?: string
}

export type HookBlockingError = {
  blockingError: string
  command: string
}

export type PermissionRequestResult =
  | {
      behavior: 'allow'
      updatedInput?: Record<string, unknown>
      updatedPermissions?: PermissionUpdate[]
    }
  | {
      behavior: 'deny'
      message?: string
      interrupt?: boolean
    }

export type HookResult = {
  message?: Message
  systemMessage?: Message
  blockingError?: HookBlockingError
  outcome: 'success' | 'blocking' | 'non_blocking_error' | 'cancelled'
  preventContinuation?: boolean
  stopReason?: string
  permissionBehavior?: 'ask' | 'deny' | 'allow' | 'passthrough' | 'defer'
  hookPermissionDecisionReason?: string
  additionalContext?: string
  initialUserMessage?: string
  sessionTitle?: string
  reloadSkills?: boolean
  suppressOriginalPrompt?: boolean
  updatedInput?: Record<string, unknown>
  updatedMCPToolOutput?: unknown
  permissionRequestResult?: PermissionRequestResult
  retry?: boolean
  /** Official #1868: ask originated from host's own hook (lowest ask tie-break priority). */
  hostsOwnAsk?: boolean
  /** Official #1868: ask originated from session server hook (highest ask tie-break priority). */
  serversOwnAsk?: boolean
}

export type AggregatedHookResult = {
  message?: Message
  blockingErrors?: HookBlockingError[]
  preventContinuation?: boolean
  stopReason?: string
  hookPermissionDecisionReason?: string
  permissionBehavior?: PermissionResult['behavior'] | 'defer'
  additionalContexts?: string[]
  initialUserMessage?: string
  sessionTitle?: string
  reloadSkills?: boolean
  suppressOriginalPrompt?: boolean
  updatedInput?: Record<string, unknown>
  updatedMCPToolOutput?: unknown
  permissionRequestResult?: PermissionRequestResult
  retry?: boolean
  /** Official #1868: ask originated from host's own hook (lowest ask tie-break priority). */
  hostsOwnAsk?: boolean
  /** Official #1868: ask originated from session server hook (highest ask tie-break priority). */
  serversOwnAsk?: boolean
}
