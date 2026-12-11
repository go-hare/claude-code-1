/**
 * Stub：自动生成的 SDK Core 类型。
 *
 * 在完整构建中，这些类型会基于 coreSchemas.ts 中的 Zod schema 自动生成。
 * 这里提供的是类型化的 stub，用于覆盖代码库中引用到的所有相关类型。
 */

import type { UUID } from 'crypto'
import type { MessageContent } from '../../types/message.js'
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

// Usage & Model
export type ModelUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  webSearchRequests: number
  costUSD: number
  contextWindow: number
  maxOutputTokens: number
}

export type ApiKeySource = string

export type ModelInfo = {
  name: string
  displayName?: string
  [key: string]: unknown
}

// MCP — densable UQb/qQb/kMf: stdio | sse | http | sdk (process transport subset)
export type McpServerToolPolicy = {
  name: string
  permission_policy?: 'always_allow' | 'always_ask' | 'always_deny'
  org_max_permission?: 'allow' | 'ask' | 'blocked'
}

export type McpServerConfigForProcessTransport =
  | {
      type?: 'stdio'
      command: string
      args?: string[]
      env?: Record<string, string>
      scope?: string
      pluginSource?: string
    }
  | {
      type: 'sse' | 'http'
      url: string
      headers?: Record<string, string>
      tools?: McpServerToolPolicy[]
      toolPermissions?: Record<string, 'allow' | 'ask' | 'blocked'>
      timeout?: number
      alwaysLoad?: boolean
      scope?: string
      pluginSource?: string
    }
  | {
      type: 'sdk'
      name: string
      scope?: string
      pluginSource?: string
    }

export type McpServerStatus = {
  name: string
  status: 'connected' | 'disconnected' | 'error'
  [key: string]: unknown
}

// Permissions
export type PermissionMode = string

export type PermissionResult =
  | { behavior: 'allow' }
  | { behavior: 'deny'; message?: string }

export type PermissionUpdate = {
  path: string
  permission: string
  [key: string]: unknown
}

// Rewind
export type RewindFilesResult = {
  canRewind?: boolean
  error?: string
  filesChanged?: string[]
  insertions?: number
  deletions?: number
  /** densable skippedLinks — only on real (non-dryRun) rewind */
  skippedLinks?: number
  [key: string]: unknown
}

// Account
export type AccountInfo = Record<string, unknown>

// 钩子输入类型
export type HookInputBase = {
  session_id: string // 会话 ID
  transcript_path: string // 转录文件路径
  cwd: string // 当前工作目录
  scratchpad_dir?: string
  prompt_id?: string
  effort?: { level: string }
  model?: string
  context_window?: { context_window_size: number }
  permission_mode?: string // 权限模式（可选）
  /** 仅在从子代理触发的钩子中存在 */
  agent_id?: string
  /** 在子代理钩子中存在，或在使用 --agent 启动的主线程会话中存在 */
  agent_type?: string
}

export type HookInput =
  | (HookInputBase & {
      hook_event_name: 'PreToolUse'
      tool_name: string
      mcp_server?: { name: string; source: string; built_in?: true }
      tool_input: unknown
      tool_use_id: string
    })
  | (HookInputBase & {
      hook_event_name: 'PermissionRequest'
      tool_name: string
      mcp_server?: { name: string; source: string; built_in?: true }
      tool_input: unknown
      permission_suggestions?: PermissionUpdate[]
    })
  | (HookInputBase & {
      hook_event_name: 'PostToolUse'
      tool_name: string
      mcp_server?: { name: string; source: string; built_in?: true }
      tool_input: unknown
      tool_response: unknown
      duration_ms?: number
      tool_use_id: string
    })
  | (HookInputBase & {
      hook_event_name: 'PostToolUseFailure'
      tool_name: string
      mcp_server?: { name: string; source: string; built_in?: true }
      tool_input: unknown
      tool_use_id: string
      error: string
      is_interrupt?: boolean
      duration_ms?: number
    })
  | (HookInputBase & {
      hook_event_name: 'PostToolBatch'
      tool_calls: Array<{
        tool_name: string
        tool_input: unknown
        tool_use_id: string
        tool_response?: unknown
      }>
    })
  | (HookInputBase & {
      hook_event_name: 'PermissionDenied'
      tool_name: string
      mcp_server?: { name: string; source: string; built_in?: true }
      tool_input: unknown
      tool_use_id: string
      reason: string
    })
  | (HookInputBase & {
      hook_event_name: 'Notification'
      message: string
      title?: string
      notification_type: string
    })
  | (HookInputBase & {
      hook_event_name: 'UserPromptSubmit'
      prompt: string
      source?:
        | 'user'
        | 'sdk'
        | 'system'
        | 'loop_wakeup'
        | 'schedule_wakeup'
        | 'poll_event'
      session_title?: string
    })
  | (HookInputBase & {
      hook_event_name: 'UserPromptExpansion'
      expansion_type: 'slash_command' | 'mcp_prompt'
      command_name: string
      command_args: string
      command_source?: string
      prompt: string
    })
  | (HookInputBase & {
      hook_event_name: 'SessionStart'
      // densable 2.1.214 #47
      source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork'
      agent_type?: string
      model?: string
      /** densable 2.1.251 SessionStart schema */
      session_title?: string
      seconds_since_last_response?: number
      context_tokens?: number
      prompt_cache_likely_expired?: boolean
      estimated_cache_write_usd?: number
    })
  | (HookInputBase & {
      hook_event_name: 'SessionEnd'
      reason:
        | 'clear'
        | 'resume'
        | 'logout'
        | 'prompt_input_exit'
        | 'other'
        | 'bypass_permissions_disabled'
    })
  | (HookInputBase & {
      hook_event_name: 'Setup'
      trigger: 'init' | 'maintenance'
    })
  | (HookInputBase & {
      hook_event_name: 'Stop'
      stop_hook_active: boolean
      last_assistant_message?: string
      background_tasks?: Array<{
        id: string
        type: string
        status: string
        description: string
        command?: string
        agent_type?: string
        server?: string
        tool?: string
        name?: string
      }>
      session_crons?: Array<{
        id: string
        schedule: string
        recurring: boolean
        prompt: string
      }>
    })
  | (HookInputBase & {
      hook_event_name: 'StopFailure'
      error: string
      error_details?: unknown
      last_assistant_message?: string
    })
  | (HookInputBase & {
      hook_event_name: 'Interrupt'
      source: 'user' | 'session' | 'system'
      reason: 'stop' | 'permission_denied' | 'rewind' | 'other'
      via?: 'terminal' | 'client'
    })
  | (HookInputBase & {
      hook_event_name: 'SubagentStart'
      agent_id: string
      agent_type: string
    })
  | (HookInputBase & {
      hook_event_name: 'SubagentStop'
      stop_hook_active: boolean
      agent_id: string
      agent_transcript_path: string
      agent_type: string
      last_assistant_message?: string
      background_tasks?: Array<{
        id: string
        type: string
        status: string
        description: string
        command?: string
        agent_type?: string
        server?: string
        tool?: string
        name?: string
      }>
      session_crons?: Array<{
        id: string
        schedule: string
        recurring: boolean
        prompt: string
      }>
    })
  | (HookInputBase & {
      hook_event_name: 'PreCompact'
      trigger: 'manual' | 'auto'
      custom_instructions: string | null
    })
  | (HookInputBase & {
      hook_event_name: 'PostCompact'
      trigger: 'manual' | 'auto'
      compact_summary: string
    })
  | (HookInputBase & {
      hook_event_name: 'PreModelSwitch'
      from_model: string
      to_model: string
      requested_model: string | null
      source: 'command' | 'picker' | 'sdk' | (string & {})
      context_tokens: number
      prompt_cache_warm: boolean
      cache_ttl: '5m' | '1h'
      estimated_cache_write_usd: number
      pricing: 'configured' | 'catalog' | 'default'
    })
  | (HookInputBase & {
      hook_event_name: 'PostModelSwitch'
      from_model: string
      to_model: string
      requested_model: string | null
      source: 'command' | 'picker' | 'sdk' | 'auto' | 'resume' | (string & {})
      context_tokens: number
      prompt_cache_warm: boolean
      cache_ttl: '5m' | '1h'
      estimated_cache_write_usd: number
      pricing: 'configured' | 'catalog' | 'default'
    })
  | (HookInputBase & {
      hook_event_name: 'TeammateIdle'
      teammate_name: string
      team_name: string
    })
  | (HookInputBase & {
      hook_event_name: 'TaskCreated'
      task_id: string
      task_subject: string
      task_description?: string
      teammate_name?: string
      team_name?: string
    })
  | (HookInputBase & {
      hook_event_name: 'TaskCompleted'
      task_id: string
      task_subject: string
      task_description?: string
      teammate_name?: string
      team_name?: string
    })
  | (HookInputBase & {
      hook_event_name: 'Elicitation'
      mcp_server_name: string
      message: string
      mode?: 'form' | 'url'
      url?: string
      elicitation_id?: string
      requested_schema?: Record<string, unknown>
    })
  | (HookInputBase & {
      hook_event_name: 'ElicitationResult'
      mcp_server_name: string
      elicitation_id?: string
      mode?: 'form' | 'url'
      action: 'accept' | 'decline' | 'cancel'
      content?: Record<string, unknown>
    })
  | (HookInputBase & {
      hook_event_name: 'ConfigChange'
      source:
        | 'user_settings'
        | 'project_settings'
        | 'local_settings'
        | 'policy_settings'
        | 'skills'
      file_path?: string
    })
  | (HookInputBase & {
      hook_event_name: 'InstructionsLoaded'
      file_path: string
      memory_type: 'User' | 'Project' | 'Local' | 'Managed'
      load_reason:
        | 'session_start'
        | 'nested_traversal'
        | 'path_glob_match'
        | 'include'
        | 'compact'
      globs?: string[]
      trigger_file_path?: string
      parent_file_path?: string
    })
  | (HookInputBase & { hook_event_name: 'WorktreeCreate'; name: string })
  | (HookInputBase & {
      hook_event_name: 'WorktreeRemove'
      worktree_path: string
    })
  | (HookInputBase & {
      hook_event_name: 'CwdChanged'
      old_cwd: string
      new_cwd: string
    })
  | (HookInputBase & {
      hook_event_name: 'FileChanged'
      file_path: string
      event: 'change' | 'add' | 'unlink'
    })
  | (HookInputBase & {
      hook_event_name: 'DirectoryAdded'
      directory: string
      source: 'slash_command' | 'register_repo_root'
    })
  // densable 2.1.222 MessageDisplay (wth/GCr)
  | (HookInputBase & {
      hook_event_name: 'MessageDisplay'
      turn_id: string
      message_id: string
      index: number
      final: boolean
      delta: string
    })
  // Official 2.1.332 #2 PreSkillShellCommand
  | (HookInputBase & {
      hook_event_name: 'PreSkillShellCommand'
      tool_name: string
      tool_input: { command: string }
      tool_use_id: string
      command_name: string
      command_source?: string
      invoked_by: 'user' | 'claude' | 'other'
    })

export type AsyncHookJSONOutput = {
  async: true
  asyncTimeout?: number
}

export type SyncHookJSONOutput = {
  continue?: boolean
  suppressOutput?: boolean
  stopReason?: string
  decision?: 'approve' | 'block'
  systemMessage?: string
  terminalSequence?: string
  reason?: string
  hookSpecificOutput?:
    | {
        hookEventName: 'PreToolUse'
        permissionDecision?: string
        permissionDecisionReason?: string
        updatedInput?: Record<string, unknown>
        additionalContext?: string
      }
    | {
        hookEventName: 'UserPromptSubmit'
        additionalContext?: string
        sessionTitle?: string
        suppressOriginalPrompt?: boolean
      }
    | {
        hookEventName: 'UserPromptExpansion'
        additionalContext?: string
        suppressOriginalPrompt?: boolean
      }
    | {
        hookEventName: 'SessionStart'
        additionalContext?: string
        initialUserMessage?: string
        sessionTitle?: string
        watchPaths?: string[]
        reloadSkills?: boolean
      }
    | { hookEventName: 'Setup'; additionalContext?: string }
    | {
        hookEventName: 'PreModelSwitch'
        permissionDecision?: 'allow' | 'deny' | 'ask'
        permissionDecisionReason?: string
      }
    | { hookEventName: 'PostModelSwitch'; additionalContext?: string }
    | { hookEventName: 'SubagentStart'; additionalContext?: string }
    | {
        hookEventName: 'PostToolUse'
        additionalContext?: string
        classifierContext?: string
        updatedToolOutput?: unknown
        updatedMCPToolOutput?: unknown
      }
    | { hookEventName: 'PostToolUseFailure'; additionalContext?: string }
    | { hookEventName: 'PostToolBatch'; additionalContext?: string }
    | { hookEventName: 'Stop'; additionalContext?: string }
    | { hookEventName: 'SubagentStop'; additionalContext?: string }
    | { hookEventName: 'PermissionDenied'; retry?: boolean }
    | { hookEventName: 'Notification'; additionalContext?: string }
    | {
        hookEventName: 'PermissionRequest'
        decision:
          | {
              behavior: 'allow'
              updatedInput?: Record<string, unknown>
              /**
               * 注意：钩子使用的 JSON schema 为 PermissionUpdateSchema()，
               * 它是一个比传统 `{path, permission}` 结构更丰富的联合类型。
               */
              updatedPermissions?: unknown[]
            }
          | { behavior: 'deny'; message?: string; interrupt?: boolean }
      }
    | {
        hookEventName: 'Elicitation'
        action?: 'accept' | 'decline' | 'cancel'
        content?: Record<string, unknown>
      }
    | {
        hookEventName: 'ElicitationResult'
        action?: 'accept' | 'decline' | 'cancel'
        content?: Record<string, unknown>
      }
    | { hookEventName: 'CwdChanged'; watchPaths?: string[] }
    | { hookEventName: 'FileChanged'; watchPaths?: string[] }
    | { hookEventName: 'WorktreeCreate'; worktreePath: string }
    // densable 2.1.222 MessageDisplay
    | { hookEventName: 'MessageDisplay'; displayContent?: string }
    // Official 2.1.332 #2 PreSkillShellCommand
    | {
        hookEventName: 'PreSkillShellCommand'
        permissionDecision?: 'allow' | 'deny' | 'ask' | 'defer'
        permissionDecisionReason?: string
        updatedInput?: Record<string, unknown>
      }
}

export type HookJSONOutput = AsyncHookJSONOutput | SyncHookJSONOutput

export type PreToolUseHookInput = HookInput & { tool_name: string }
export type PostToolUseHookInput = HookInput & { tool_name: string }
export type PostToolUseFailureHookInput = HookInput & { tool_name: string }
/** densable 2.1.289 YH — batch of resolved tool calls */
export type PostToolBatchHookInput = Extract<
  HookInput,
  { hook_event_name: 'PostToolBatch' }
>
export type PermissionRequestHookInput = HookInput & { tool_name: string }
export type PermissionDeniedHookInput = HookInput
export type NotificationHookInput = HookInput & { message: string }
export type UserPromptSubmitHookInput = Extract<
  HookInput,
  { hook_event_name: 'UserPromptSubmit' }
>
/** densable 2.1.289 QH — slash / MCP prompt expansion */
export type UserPromptExpansionHookInput = Extract<
  HookInput,
  { hook_event_name: 'UserPromptExpansion' }
>
export type SessionStartHookInput = Extract<
  HookInput,
  { hook_event_name: 'SessionStart' }
>
/** densable 2.1.251 jw — model-switch hook input */
export type PreModelSwitchHookInput = Extract<
  HookInput,
  { hook_event_name: 'PreModelSwitch' }
>
export type PostModelSwitchHookInput = Extract<
  HookInput,
  { hook_event_name: 'PostModelSwitch' }
>
export type SessionEndHookInput = HookInput & { exit_reason: string }
export type SetupHookInput = HookInput
export type StopHookInput = Extract<HookInput, { hook_event_name: 'Stop' }>
export type StopFailureHookInput = HookInput
export type InterruptHookInput = Extract<
  HookInput,
  { hook_event_name: 'Interrupt' }
>
export type SubagentStartHookInput = HookInput
export type SubagentStopHookInput = Extract<
  HookInput,
  { hook_event_name: 'SubagentStop' }
>
export type PreCompactHookInput = HookInput
export type PostCompactHookInput = HookInput
export type TeammateIdleHookInput = HookInput
export type TaskCreatedHookInput = HookInput
export type TaskCompletedHookInput = HookInput
export type ElicitationHookInput = HookInput
export type ElicitationResultHookInput = HookInput
export type ConfigChangeHookInput = HookInput
export type InstructionsLoadedHookInput = HookInput
export type CwdChangedHookInput = HookInput & { cwd: string }
export type FileChangedHookInput = HookInput & { path: string }
/** densable 2.1.219 DirectoryAdded — /add-dir or register_repo_root */
export type DirectoryAddedHookInput = HookInput & {
  hook_event_name: 'DirectoryAdded'
  directory: string
  source: 'slash_command' | 'register_repo_root'
}
/** densable 2.1.222 MessageDisplay */
export type MessageDisplayHookInput = HookInput & {
  hook_event_name: 'MessageDisplay'
  turn_id: string
  message_id: string
  index: number
  final: boolean
  delta: string
}
/** Official 2.1.332 #2 PreSkillShellCommand */
export type PreSkillShellCommandHookInput = Extract<
  HookInput,
  { hook_event_name: 'PreSkillShellCommand' }
>

// SDK Message types
export type SDKMessage = { type: string; [key: string]: unknown }
export type SDKUserMessage = {
  type: 'user'
  content: string | Array<{ type: string; [key: string]: unknown }>
  uuid: string
  message?: {
    role?: string
    id?: string
    content?: MessageContent
    usage?: BetaUsage | Record<string, unknown>
    [key: string]: unknown
  }
  tool_use_result?: unknown
  timestamp?: string
  [key: string]: unknown
}
export type SDKUserMessageReplay = SDKUserMessage
export type SDKAssistantMessage = {
  type: 'assistant'
  content: unknown
  message?: {
    role?: string
    id?: string
    content?: MessageContent
    usage?: BetaUsage | Record<string, unknown>
    [key: string]: unknown
  }
  uuid?: UUID
  error?: unknown
  [key: string]: unknown
}
export type SDKAssistantErrorMessage = {
  type: 'assistant_error'
  error: unknown
  [key: string]: unknown
}
export type SDKAssistantMessageError =
  | 'authentication_failed'
  | 'account_on_hold'
  | 'oauth_org_not_allowed'
  | 'billing_error'
  | 'rate_limit'
  | 'invalid_request'
  | 'server_error'
  | 'unknown'
  | 'max_output_tokens'
  | 'model_not_found'
  | 'overloaded'
export type SDKPartialAssistantMessage = {
  type: 'partial_assistant'
  event: { type: string; [key: string]: unknown }
  [key: string]: unknown
}
export type SDKResultMessage = {
  type: 'result'
  subtype?: string
  errors?: string[]
  result?: string
  uuid?: UUID
  [key: string]: unknown
}
export type SDKResultSuccess = {
  type: 'result_success'
  [key: string]: unknown
}
export type SDKSystemMessage = {
  type: 'system'
  subtype?: string
  model?: string
  uuid?: UUID
  [key: string]: unknown
}
export type SDKStatusMessage = {
  type: 'status'
  subtype?: string
  status?: string
  uuid?: UUID
  [key: string]: unknown
}
export type SDKToolProgressMessage = {
  type: 'tool_progress'
  tool_name?: string
  elapsed_time_seconds?: number
  /** densable 214 tool_heartbeat twin yield */
  heartbeat?: boolean
  uuid?: UUID
  tool_use_id?: string
  [key: string]: unknown
}
export type SDKCompactBoundaryMessage = {
  type: 'compact_boundary'
  uuid?: UUID
  compact_metadata: {
    trigger?: unknown
    pre_tokens?: unknown
    preserved_segment?: {
      head_uuid: UUID
      anchor_uuid: UUID
      tail_uuid: UUID
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  [key: string]: unknown
}
export type SDKPermissionDenial = {
  type: 'permission_denial'
  [key: string]: unknown
}
export type SDKRateLimitInfo = { type: 'rate_limit'; [key: string]: unknown }
export type SDKStatus =
  | 'compacting'
  | 'requesting'
  | 'active'
  | 'idle'
  | 'error'
  | string
  | null

export type SDKSessionInfo = {
  sessionId: string
  summary?: string
  [key: string]: unknown
}

// Other referenced types
export type OutputFormat = {
  type: 'json_schema'
  schema: Record<string, unknown>
}
export type ConfigScope = string
export type SdkBeta = string
export type ThinkingConfig = { type: string; [key: string]: unknown }
export type McpStdioServerConfig = {
  command: string
  args: string[]
  type: 'stdio'
  env?: Record<string, string>
}
export type McpSSEServerConfig = {
  type: 'sse'
  url: string
  [key: string]: unknown
}
export type McpHttpServerConfig = {
  type: 'http'
  url: string
  [key: string]: unknown
}
export type McpSdkServerConfig = { type: 'sdk'; [key: string]: unknown }
export type McpClaudeAIProxyServerConfig = {
  type: 'claudeai-proxy'
  [key: string]: unknown
}
export type McpServerStatusConfig = { [key: string]: unknown }
export type McpSetServersResult = { [key: string]: unknown }
export type PermissionUpdateDestination = string
export type PermissionBehavior = string
export type PermissionRuleValue = string
export type PermissionDecisionClassification = string
export type PromptRequestOption = { [key: string]: unknown }
export type PromptRequest = { [key: string]: unknown }
export type PromptResponse = { [key: string]: unknown }
export type SlashCommand = { [key: string]: unknown }
export type AgentInfo = { [key: string]: unknown }
export type AgentMcpServerSpec = { [key: string]: unknown }
export type AgentDefinition = { [key: string]: unknown }
export type SettingSource = { [key: string]: unknown }
export type SdkPluginConfig = { [key: string]: unknown }
export type FastModeState = { [key: string]: unknown }
