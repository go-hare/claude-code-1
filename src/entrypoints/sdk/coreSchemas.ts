/**
 * SDK Core Schemas - Zod schemas for serializable SDK data types.
 *
 * These schemas are the single source of truth for SDK data types.
 * TypeScript types are generated from these schemas and committed for IDE support.
 *
 * @see scripts/generate-sdk-types.ts for type generation
 */

import { z } from 'zod/v4'
import { HOOK_EVENTS } from '../../types/hookEvents.js'
import { lazySchema } from '../../utils/lazySchema.js'

// ============================================================================
// Usage & Model Types
// ============================================================================

export const ModelUsageSchema = lazySchema(() =>
  z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadInputTokens: z.number(),
    cacheCreationInputTokens: z.number(),
    webSearchRequests: z.number(),
    costUSD: z.number(),
    contextWindow: z.number(),
    maxOutputTokens: z.number(),
  }),
)

// ============================================================================
// Output Format Types
// ============================================================================

export const OutputFormatTypeSchema = lazySchema(() => z.literal('json_schema'))

export const BaseOutputFormatSchema = lazySchema(() =>
  z.object({
    type: OutputFormatTypeSchema(),
  }),
)

export const JsonSchemaOutputFormatSchema = lazySchema(() =>
  z.object({
    type: z.literal('json_schema'),
    schema: z.record(z.string(), z.unknown()),
  }),
)

export const OutputFormatSchema = lazySchema(() =>
  JsonSchemaOutputFormatSchema(),
)

// ============================================================================
// Config Types
// ============================================================================

export const ApiKeySourceSchema = lazySchema(() =>
  z.enum(['user', 'project', 'org', 'temporary', 'oauth']),
)

export const ConfigScopeSchema = lazySchema(() =>
  z.enum(['local', 'user', 'project']).describe('Config scope for settings.'),
)

export const SdkBetaSchema = lazySchema(() =>
  z.literal('context-1m-2025-08-07'),
)

export const ThinkingAdaptiveSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('adaptive'),
    })
    .describe('Claude decides when and how much to think (Opus 4.6+).'),
)

export const ThinkingEnabledSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('enabled'),
      budgetTokens: z.number().optional(),
    })
    .describe('Fixed thinking token budget (older models)'),
)

export const ThinkingDisabledSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('disabled'),
    })
    .describe('No extended thinking'),
)

export const ThinkingConfigSchema = lazySchema(() =>
  z
    .union([
      ThinkingAdaptiveSchema(),
      ThinkingEnabledSchema(),
      ThinkingDisabledSchema(),
    ])
    .describe(
      "Controls Claude's thinking/reasoning behavior. When set, takes precedence over the deprecated maxThinkingTokens.",
    ),
)

// ============================================================================
// MCP Server Config Types (serializable only)
// ============================================================================

/**
 * densable kMf — per-tool permission policy on mcp_set_servers for remote
 * servers. `org_max_permission` folds into toolPermissions (a$f → uUt).
 */
export const McpServerToolPolicySchema = lazySchema(() =>
  z
    .object({
      name: z.string(),
      permission_policy: z
        .enum(['always_allow', 'always_ask', 'always_deny'])
        .optional(),
      org_max_permission: z
        .enum(['allow', 'ask', 'blocked'])
        .optional()
        .describe(
          "Org admin's per-tool ceiling. Drives the auto-mode isOrgAskCeiling gate so an admin 'ask' cap forces a user prompt even in auto mode.",
        ),
    })
    .describe(
      'Per-tool permission policy carried on mcp_set_servers for remote servers.',
    ),
)

/** densable qHr — org max permission value. */
export const McpToolPermissionWireSchema = lazySchema(() =>
  z.enum(['allow', 'ask', 'blocked']),
)

export const McpStdioServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('stdio').optional(), // Optional for backwards compatibility
    command: z.string(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }),
)

export const McpSSEServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('sse'),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    // densable UQb: tools[] + org ceiling map for dynamic remote MCP.
    tools: z.array(McpServerToolPolicySchema()).optional(),
    toolPermissions: z
      .record(z.string(), McpToolPermissionWireSchema())
      .optional(),
    timeout: z.number().optional(),
    alwaysLoad: z.boolean().optional(),
  }),
)

export const McpHttpServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('http'),
    url: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    // densable qQb: tools[] + org ceiling map for dynamic remote MCP.
    tools: z.array(McpServerToolPolicySchema()).optional(),
    toolPermissions: z
      .record(z.string(), McpToolPermissionWireSchema())
      .optional(),
    timeout: z.number().optional(),
    alwaysLoad: z.boolean().optional(),
  }),
)

export const McpSdkServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('sdk'),
    name: z.string(),
  }),
)

export const McpServerConfigForProcessTransportSchema = lazySchema(() =>
  z.union([
    McpStdioServerConfigSchema(),
    McpSSEServerConfigSchema(),
    McpHttpServerConfigSchema(),
    McpSdkServerConfigSchema(),
  ]),
)

export const McpClaudeAIProxyServerConfigSchema = lazySchema(() =>
  z.object({
    type: z.literal('claudeai-proxy'),
    url: z.string(),
    id: z.string(),
  }),
)

// Broader config type for status responses (includes claudeai-proxy which is output-only)
export const McpServerStatusConfigSchema = lazySchema(() =>
  z.union([
    McpServerConfigForProcessTransportSchema(),
    McpClaudeAIProxyServerConfigSchema(),
  ]),
)

export const McpServerStatusSchema = lazySchema(() =>
  z
    .object({
      name: z.string().describe('Server name as configured'),
      status: z
        .enum(['connected', 'failed', 'needs-auth', 'pending', 'disabled'])
        .describe('Current connection status'),
      serverInfo: z
        .object({
          name: z.string(),
          version: z.string(),
        })
        .optional()
        .describe('Server information (available when connected)'),
      error: z
        .string()
        .optional()
        .describe("Error message (available when status is 'failed')"),
      config: McpServerStatusConfigSchema()
        .optional()
        .describe('Server configuration (includes URL for HTTP/SSE servers)'),
      scope: z
        .string()
        .optional()
        .describe(
          'Configuration scope (e.g., project, user, local, claudeai, managed)',
        ),
      tools: z
        .array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            annotations: z
              .object({
                readOnly: z.boolean().optional(),
                destructive: z.boolean().optional(),
                openWorld: z.boolean().optional(),
              })
              .optional(),
          }),
        )
        .optional()
        .describe('Tools provided by this server (available when connected)'),
      capabilities: z
        .object({
          experimental: z.record(z.string(), z.unknown()).optional(),
        })
        .optional()
        .describe(
          "@internal Server capabilities (available when connected). experimental['claude/channel'] is only present if the server's plugin is on the approved channels allowlist — use its presence to decide whether to show an Enable-channel prompt.",
        ),
    })
    .describe('Status information for an MCP server connection.'),
)

export const McpSetServersResultSchema = lazySchema(() =>
  z
    .object({
      added: z.array(z.string()).describe('Names of servers that were added'),
      removed: z
        .array(z.string())
        .describe('Names of servers that were removed'),
      errors: z
        .record(z.string(), z.string())
        .describe(
          'Map of server names to error messages for servers that failed to connect',
        ),
    })
    .describe('Result of a setMcpServers operation.'),
)

// ============================================================================
// Permission Types
// ============================================================================

export const PermissionUpdateDestinationSchema = lazySchema(() =>
  z.enum([
    'userSettings',
    'projectSettings',
    'localSettings',
    'session',
    'cliArg',
  ]),
)

export const PermissionBehaviorSchema = lazySchema(() =>
  z.enum(['allow', 'deny', 'ask']),
)

export const PermissionRuleValueSchema = lazySchema(() =>
  z.object({
    toolName: z.string(),
    ruleContent: z.string().optional(),
  }),
)

export const PermissionUpdateSchema = lazySchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('addRules'),
      rules: z.array(PermissionRuleValueSchema()),
      behavior: PermissionBehaviorSchema(),
      destination: PermissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('replaceRules'),
      rules: z.array(PermissionRuleValueSchema()),
      behavior: PermissionBehaviorSchema(),
      destination: PermissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('removeRules'),
      rules: z.array(PermissionRuleValueSchema()),
      behavior: PermissionBehaviorSchema(),
      destination: PermissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('setMode'),
      mode: z.lazy(() => PermissionModeSchema()),
      destination: PermissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('addDirectories'),
      directories: z.array(z.string()),
      destination: PermissionUpdateDestinationSchema(),
    }),
    z.object({
      type: z.literal('removeDirectories'),
      directories: z.array(z.string()),
      destination: PermissionUpdateDestinationSchema(),
    }),
  ]),
)

export const PermissionDecisionClassificationSchema = lazySchema(() =>
  z
    .enum(['user_temporary', 'user_permanent', 'user_reject'])
    .describe(
      'Classification of this permission decision for telemetry. SDK hosts ' +
        'that prompt users (desktop apps, IDEs) should set this to reflect ' +
        'what actually happened: user_temporary for allow-once, user_permanent ' +
        'for always-allow (both the click and later cache hits), user_reject ' +
        'for deny. If unset, the CLI infers conservatively (temporary for ' +
        'allow, reject for deny). The vocabulary matches tool_decision OTel ' +
        'events (monitoring-usage docs).',
    ),
)

export const PermissionResultSchema = lazySchema(() =>
  z.union([
    z.object({
      behavior: z.literal('allow'),
      // Optional - may not be provided if hook sets permission without input modification
      updatedInput: z.record(z.string(), z.unknown()).optional(),
      updatedPermissions: z.array(PermissionUpdateSchema()).optional(),
      toolUseID: z.string().optional(),
      decisionClassification:
        PermissionDecisionClassificationSchema().optional(),
    }),
    z.object({
      behavior: z.literal('deny'),
      message: z.string(),
      interrupt: z.boolean().optional(),
      toolUseID: z.string().optional(),
      decisionClassification:
        PermissionDecisionClassificationSchema().optional(),
    }),
  ]),
)

export const PermissionModeSchema = lazySchema(() =>
  z
    .enum([
      'default',
      'acceptEdits',
      'bypassPermissions',
      'plan',
      'dontAsk',
      'auto',
    ])
    .describe(
      'Permission mode for controlling how tool executions are handled. ' +
        "'default' - Standard behavior, prompts for dangerous operations. " +
        "'acceptEdits' - Auto-accept file edit operations. " +
        "'bypassPermissions' - Bypass all permission checks (requires allowDangerouslySkipPermissions). " +
        "'plan' - Planning mode, no actual tool execution. " +
        "'dontAsk' - Don't prompt for permissions, deny if not pre-approved. " +
        "'auto' - Automatic mode (transcript classifier).",
    ),
)

// ============================================================================
// Hook Types
// ============================================================================

export { HOOK_EVENTS }

export const HookEventSchema = lazySchema(() => z.enum(HOOK_EVENTS))

export const BaseHookInputSchema = lazySchema(() =>
  z.object({
    session_id: z.string(),
    transcript_path: z.string(),
    cwd: z.string(),
    scratchpad_dir: z.string().optional(),
    prompt_id: z.string().optional(),
    effort: z
      .object({
        level: z.string(),
      })
      .optional(),
    model: z
      .string()
      .optional()
      .describe(
        "ID of the model in use, including any [1m] suffix. In a subagent, this is the subagent's model. Present on events such as PreToolUse, PostToolUse, PermissionRequest, Stop and SubagentStop, and on SessionStart when known.",
      ),
    context_window: z
      .object({
        context_window_size: z.number(),
      })
      .optional()
      .describe(
        'Context window of model. Present on the same events as model, except SessionStart.',
      ),
    permission_mode: z.string().optional(),
    agent_id: z
      .string()
      .optional()
      .describe(
        'Subagent identifier. Present only when the hook fires from within a subagent ' +
          '(e.g., a tool called by an AgentTool worker). Absent for the main thread, ' +
          'even in --agent sessions. Use this field (not agent_type) to distinguish ' +
          'subagent calls from main-thread calls.',
      ),
    agent_type: z
      .string()
      .optional()
      .describe(
        'Agent type name (e.g., "general-purpose", "code-reviewer"). Present when the ' +
          'hook fires from within a subagent (alongside agent_id), or on the main thread ' +
          'of a session started with --agent (without agent_id).',
      ),
  }),
)

// Use .and() instead of .extend() to preserve BaseHookInput & {...} in generated types
export const PreToolUseHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PreToolUse'),
      tool_name: z.string(),
      mcp_server: z
        .object({
          name: z.string(),
          source: z.string(),
          built_in: z.literal(true).optional(),
        })
        .optional(),
      tool_input: z.unknown(),
      tool_use_id: z.string(),
    }),
  ),
)

export const PermissionRequestHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PermissionRequest'),
      tool_name: z.string(),
      mcp_server: z
        .object({
          name: z.string(),
          source: z.string(),
          built_in: z.literal(true).optional(),
        })
        .optional(),
      tool_input: z.unknown(),
      permission_suggestions: z.array(PermissionUpdateSchema()).optional(),
    }),
  ),
)

export const PostToolUseHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PostToolUse'),
      tool_name: z.string(),
      mcp_server: z
        .object({
          name: z.string(),
          source: z.string(),
          built_in: z.literal(true).optional(),
        })
        .optional(),
      tool_input: z.unknown(),
      tool_response: z.unknown(),
      duration_ms: z.number().optional(),
      tool_use_id: z.string(),
    }),
  ),
)

export const PostToolUseFailureHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PostToolUseFailure'),
      tool_name: z.string(),
      mcp_server: z
        .object({
          name: z.string(),
          source: z.string(),
          built_in: z.literal(true).optional(),
        })
        .optional(),
      tool_input: z.unknown(),
      tool_use_id: z.string(),
      error: z.string(),
      is_interrupt: z.boolean().optional(),
      duration_ms: z.number().optional(),
    }),
  ),
)

// densable 2.1.289 YH / FH — PostToolBatch (Acn)
export const PostToolBatchCallSchema = lazySchema(() =>
  z.object({
    tool_name: z.string(),
    tool_input: z.unknown(),
    tool_use_id: z.string(),
    tool_response: z.unknown().optional(),
  }),
)

export const PostToolBatchHookInputSchema = lazySchema(() =>
  BaseHookInputSchema()
    .and(
      z.object({
        hook_event_name: z.literal('PostToolBatch'),
        tool_calls: z.array(PostToolBatchCallSchema()),
      }),
    )
    .describe(
      'Hook input for the PostToolBatch event. Fired once after every tool call in a batch has resolved, before the next model request. PostToolUse fires per-tool and may run concurrently for parallel tool calls; PostToolBatch fires exactly once with the full batch.',
    ),
)

export const PermissionDeniedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PermissionDenied'),
      tool_name: z.string(),
      mcp_server: z
        .object({
          name: z.string(),
          source: z.string(),
          built_in: z.literal(true).optional(),
        })
        .optional(),
      tool_input: z.unknown(),
      tool_use_id: z.string(),
      reason: z.string(),
    }),
  ),
)

export const NotificationHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('Notification'),
      message: z.string(),
      title: z.string().optional(),
      notification_type: z.string(),
    }),
  ),
)

export const UserPromptSubmitHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('UserPromptSubmit'),
      prompt: z.string(),
      source: z
        .enum([
          'user',
          'sdk',
          'system',
          'loop_wakeup',
          'schedule_wakeup',
          'poll_event',
        ])
        .optional(),
      session_title: z.string().optional(),
    }),
  ),
)

// densable 2.1.289 QH — UserPromptExpansion (Ze / AMr)
export const UserPromptExpansionHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('UserPromptExpansion'),
      expansion_type: z.enum(['slash_command', 'mcp_prompt']),
      command_name: z.string(),
      command_args: z.string(),
      command_source: z.string().optional(),
      prompt: z.string(),
    }),
  ),
)

export const SessionStartHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('SessionStart'),
      // densable 2.1.214 #47: S.enum(["startup","resume","clear","compact","fork"])
      source: z.enum(['startup', 'resume', 'clear', 'compact', 'fork']),
      agent_type: z.string().optional(),
      model: z.string().optional(),
      // densable 2.1.251 SessionStart schema (arrow @180817935)
      session_title: z.string().optional(),
      seconds_since_last_response: z
        .number()
        .optional()
        .describe(
          "resume/fork: seconds since the resumed transcript's last assistant response",
        ),
      context_tokens: z
        .number()
        .optional()
        .describe(
          "resume/fork: the resumed transcript's last response input + cache_read + cache_creation + output tokens (for a server-side tool loop, its last iteration's window, not the summed totals)",
        ),
      prompt_cache_likely_expired: z
        .boolean()
        .optional()
        .describe(
          'resume/fork: seconds_since_last_response exceeds the prompt-cache TTL, so the first request re-caches context_tokens',
        ),
      estimated_cache_write_usd: z
        .number()
        .optional()
        .describe(
          'resume/fork: estimated cost of re-caching context_tokens on the session model — the managed modelPricing when set, otherwise list price; excludes the response',
        ),
    }),
  ),
)

export const SetupHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('Setup'),
      trigger: z.enum(['init', 'maintenance']),
    }),
  ),
)

const HookBackgroundTaskSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    type: z.string(),
    status: z.string(),
    description: z.string(),
    command: z.string().optional(),
    agent_type: z.string().optional(),
    server: z.string().optional(),
    tool: z.string().optional(),
    name: z.string().optional(),
  }),
)

const HookSessionCronSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    schedule: z.string(),
    recurring: z.boolean(),
    prompt: z.string(),
  }),
)

export const StopHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('Stop'),
      stop_hook_active: z.boolean(),
      last_assistant_message: z
        .string()
        .optional()
        .describe(
          'Text content of the last assistant message before stopping. ' +
            'Avoids the need to read and parse the transcript file.',
        ),
      background_tasks: z.array(HookBackgroundTaskSchema()).optional(),
      session_crons: z.array(HookSessionCronSchema()).optional(),
    }),
  ),
)

export const StopFailureHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('StopFailure'),
      error: SDKAssistantMessageErrorSchema(),
      error_details: z.string().optional(),
      last_assistant_message: z.string().optional(),
    }),
  ),
)

export const InterruptHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('Interrupt'),
      source: z.enum(['user', 'session', 'system']),
      reason: z.enum(['stop', 'permission_denied', 'rewind', 'other']),
      via: z.enum(['terminal', 'client']).optional(),
    }),
  ),
)

export const SubagentStartHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('SubagentStart'),
      agent_id: z.string(),
      agent_type: z.string(),
    }),
  ),
)

export const SubagentStopHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('SubagentStop'),
      stop_hook_active: z.boolean(),
      agent_id: z.string(),
      agent_transcript_path: z.string(),
      agent_type: z.string(),
      last_assistant_message: z
        .string()
        .optional()
        .describe(
          'Text content of the last assistant message before stopping. ' +
            'Avoids the need to read and parse the transcript file.',
        ),
      background_tasks: z.array(HookBackgroundTaskSchema()).optional(),
      session_crons: z.array(HookSessionCronSchema()).optional(),
    }),
  ),
)

export const PreCompactHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PreCompact'),
      trigger: z.enum(['manual', 'auto']),
      custom_instructions: z.string().nullable(),
    }),
  ),
)

export const PostCompactHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PostCompact'),
      trigger: z.enum(['manual', 'auto']),
      compact_summary: z
        .string()
        .describe('The conversation summary produced by compaction'),
    }),
  ),
)

/**
 * densable 2.1.289 `mw` — shared PreModelSwitch / PostModelSwitch input.
 * PreModelSwitch `source`: `["command", "picker", "sdk"]` (`iK` @180717135).
 * PostModelSwitch `source`: `["command", "picker", "sdk", "auto", "resume"]` (`lK` @180717135).
 */
function modelSwitchHookFields<const T extends readonly [string, ...string[]]>(
  sources: T,
) {
  return {
    from_model: z
      .string()
      .describe('Resolved model id the session was running before the switch'),
    to_model: z
      .string()
      .describe('Resolved model id the session runs after the switch'),
    requested_model: z
      .string()
      .nullable()
      .describe(
        'What was asked for (alias such as "opus", a full id, or null for "default")',
      ),
    source: z.enum(sources),
    context_tokens: z
      .number()
      .describe(
        "Prompt tokens the next request re-sends: the last main-thread response's input + cache_read + cache_creation + output tokens (0 before the first response; for a server-side tool loop, its last iteration's window, not the summed totals)",
      ),
    prompt_cache_warm: z
      .boolean()
      .describe(
        "Whether the current model's prompt cache is likely still warm (a switch then forfeits it)",
      ),
    cache_ttl: z.enum(['5m', '1h']),
    estimated_cache_write_usd: z
      .number()
      .describe(
        'Estimated cost of re-caching context_tokens on to_model at its cache-write rate — the managed modelPricing when set, otherwise list price; excludes the response',
      ),
    pricing: z
      .enum(['configured', 'catalog', 'default'])
      .describe(
        'configured: priced at the managed modelPricing setting; catalog: list price; default: to_model unknown, the default tier was assumed',
      ),
  }
}

export const PreModelSwitchHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PreModelSwitch'),
      ...modelSwitchHookFields(['command', 'picker', 'sdk']),
    }),
  ),
)

export const PostModelSwitchHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PostModelSwitch'),
      ...modelSwitchHookFields(['command', 'picker', 'sdk', 'auto', 'resume']),
    }),
  ),
)

export const TeammateIdleHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('TeammateIdle'),
      teammate_name: z.string(),
      team_name: z.string(),
    }),
  ),
)

export const TaskCreatedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('TaskCreated'),
      task_id: z.string(),
      task_subject: z.string(),
      task_description: z.string().optional(),
      teammate_name: z.string().optional(),
      team_name: z.string().optional(),
    }),
  ),
)

export const TaskCompletedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('TaskCompleted'),
      task_id: z.string(),
      task_subject: z.string(),
      task_description: z.string().optional(),
      teammate_name: z.string().optional(),
      team_name: z.string().optional(),
    }),
  ),
)

export const ElicitationHookInputSchema = lazySchema(() =>
  BaseHookInputSchema()
    .and(
      z.object({
        hook_event_name: z.literal('Elicitation'),
        mcp_server_name: z.string(),
        message: z.string(),
        mode: z.enum(['form', 'url']).optional(),
        url: z.string().optional(),
        elicitation_id: z.string().optional(),
        requested_schema: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .describe(
      'Hook input for the Elicitation event. Fired when an MCP server requests user input. Hooks can auto-respond (accept/decline) instead of showing the dialog.',
    ),
)

export const ElicitationResultHookInputSchema = lazySchema(() =>
  BaseHookInputSchema()
    .and(
      z.object({
        hook_event_name: z.literal('ElicitationResult'),
        mcp_server_name: z.string(),
        elicitation_id: z.string().optional(),
        mode: z.enum(['form', 'url']).optional(),
        action: z.enum(['accept', 'decline', 'cancel']),
        content: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .describe(
      'Hook input for the ElicitationResult event. Fired after the user responds to an MCP elicitation. Hooks can observe or override the response before it is sent to the server.',
    ),
)

export const CONFIG_CHANGE_SOURCES = [
  'user_settings',
  'project_settings',
  'local_settings',
  'policy_settings',
  'skills',
] as const

export const ConfigChangeHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('ConfigChange'),
      source: z.enum(CONFIG_CHANGE_SOURCES),
      file_path: z.string().optional(),
    }),
  ),
)

export const INSTRUCTIONS_LOAD_REASONS = [
  'session_start',
  'nested_traversal',
  'path_glob_match',
  'include',
  'compact',
] as const

export const INSTRUCTIONS_MEMORY_TYPES = [
  'User',
  'Project',
  'Local',
  'Managed',
] as const

export const InstructionsLoadedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('InstructionsLoaded'),
      file_path: z.string(),
      memory_type: z.enum(INSTRUCTIONS_MEMORY_TYPES),
      load_reason: z.enum(INSTRUCTIONS_LOAD_REASONS),
      globs: z.array(z.string()).optional(),
      trigger_file_path: z.string().optional(),
      parent_file_path: z.string().optional(),
    }),
  ),
)

export const WorktreeCreateHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('WorktreeCreate'),
      name: z.string(),
    }),
  ),
)

export const WorktreeRemoveHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('WorktreeRemove'),
      worktree_path: z.string(),
    }),
  ),
)

export const CwdChangedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('CwdChanged'),
      old_cwd: z.string(),
      new_cwd: z.string(),
    }),
  ),
)

export const FileChangedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('FileChanged'),
      file_path: z.string(),
      event: z.enum(['change', 'add', 'unlink']),
    }),
  ),
)

/** densable 2.1.219 s2t / DirectoryAdded — /add-dir or SDK register_repo_root */
export const DirectoryAddedHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('DirectoryAdded'),
      directory: z
        .string()
        .describe('Absolute path of the directory that was added.'),
      source: z
        .enum(['slash_command', 'register_repo_root'])
        .describe(
          'How the directory was added: "slash_command" for /add-dir, "register_repo_root" for the SDK control_request.',
        ),
    }),
  ),
)

// densable 2.1.222 MessageDisplay (wth/GCr) — streaming display transform hooks
export const MessageDisplayHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('MessageDisplay'),
      turn_id: z.string(),
      message_id: z.string(),
      index: z.number(),
      final: z.boolean(),
      delta: z.string(),
    }),
  ),
)

// Official 2.1.332 #2 PreSkillShellCommand — before a skill's inline shell command runs
export const PreSkillShellCommandHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('PreSkillShellCommand'),
      tool_name: z.string(),
      tool_input: z.object({ command: z.string() }),
      tool_use_id: z.string(),
      command_name: z.string(),
      command_source: z.string().optional(),
      invoked_by: z.enum(['user', 'claude', 'other']),
    }),
  ),
)

export const EXIT_REASONS = [
  'clear',
  'resume',
  'logout',
  'prompt_input_exit',
  'other',
  'bypass_permissions_disabled',
] as const

export const ExitReasonSchema = lazySchema(() => z.enum(EXIT_REASONS))

export const SessionEndHookInputSchema = lazySchema(() =>
  BaseHookInputSchema().and(
    z.object({
      hook_event_name: z.literal('SessionEnd'),
      reason: ExitReasonSchema(),
    }),
  ),
)

export const HookInputSchema = lazySchema(() =>
  z.union([
    PreToolUseHookInputSchema(),
    PostToolUseHookInputSchema(),
    PostToolUseFailureHookInputSchema(),
    PostToolBatchHookInputSchema(),
    PermissionDeniedHookInputSchema(),
    NotificationHookInputSchema(),
    UserPromptSubmitHookInputSchema(),
    UserPromptExpansionHookInputSchema(),
    SessionStartHookInputSchema(),
    SessionEndHookInputSchema(),
    StopHookInputSchema(),
    StopFailureHookInputSchema(),
    InterruptHookInputSchema(),
    SubagentStartHookInputSchema(),
    SubagentStopHookInputSchema(),
    PreCompactHookInputSchema(),
    PostCompactHookInputSchema(),
    PreModelSwitchHookInputSchema(),
    PostModelSwitchHookInputSchema(),
    PermissionRequestHookInputSchema(),
    SetupHookInputSchema(),
    TeammateIdleHookInputSchema(),
    TaskCreatedHookInputSchema(),
    TaskCompletedHookInputSchema(),
    ElicitationHookInputSchema(),
    ElicitationResultHookInputSchema(),
    ConfigChangeHookInputSchema(),
    InstructionsLoadedHookInputSchema(),
    WorktreeCreateHookInputSchema(),
    WorktreeRemoveHookInputSchema(),
    CwdChangedHookInputSchema(),
    FileChangedHookInputSchema(),
    DirectoryAddedHookInputSchema(),
    MessageDisplayHookInputSchema(),
    PreSkillShellCommandHookInputSchema(),
  ]),
)

export const AsyncHookJSONOutputSchema = lazySchema(() =>
  z.object({
    async: z.literal(true),
    asyncTimeout: z.number().optional(),
  }),
)

export const PreToolUseHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PreToolUse'),
    permissionDecision: z.enum(['allow', 'deny', 'ask', 'defer']).optional(),
    permissionDecisionReason: z.string().optional(),
    updatedInput: z.record(z.string(), z.unknown()).optional(),
    additionalContext: z.string().optional(),
  }),
)

export const UserPromptSubmitHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('UserPromptSubmit'),
    additionalContext: z.string().optional(),
    sessionTitle: z.string().optional().describe('Set the session title'),
    suppressOriginalPrompt: z
      .boolean()
      .optional()
      .describe(
        'When decision is "block", omit the original prompt from the block message',
      ),
  }),
)

// densable 2.1.289 NK — additionalContext + suppressOriginalPrompt
export const UserPromptExpansionHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('UserPromptExpansion'),
    additionalContext: z.string().optional(),
    suppressOriginalPrompt: z
      .boolean()
      .optional()
      .describe(
        'When decision is "block", omit the original prompt from the block message',
      ),
  }),
)

export const SessionStartHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('SessionStart'),
    additionalContext: z.string().optional(),
    initialUserMessage: z.string().optional(),
    sessionTitle: z.string().optional().describe('Set the session title'),
    watchPaths: z.array(z.string()).optional(),
    reloadSkills: z
      .boolean()
      .optional()
      .describe(
        'Re-scan skill and command directories after SessionStart hooks complete, so skills installed by the hook are available in the same session',
      ),
  }),
)

export const SetupHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('Setup'),
    additionalContext: z.string().optional(),
  }),
)

export const PreModelSwitchHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PreModelSwitch'),
    permissionDecision: z.enum(['allow', 'deny', 'ask']).optional(),
    permissionDecisionReason: z.string().optional(),
  }),
)

export const PostModelSwitchHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PostModelSwitch'),
    additionalContext: z.string().optional(),
  }),
)

export const StopHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('Stop'),
    additionalContext: z.string().optional(),
  }),
)

export const SubagentStopHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('SubagentStop'),
    additionalContext: z.string().optional(),
  }),
)

export const SubagentStartHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('SubagentStart'),
    additionalContext: z.string().optional(),
  }),
)

export const PostToolUseHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PostToolUse'),
    additionalContext: z.string().optional(),
    classifierContext: z.string().optional(),
    updatedToolOutput: z.unknown().optional(),
    updatedMCPToolOutput: z.unknown().optional(),
  }),
)

export const PostToolUseFailureHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PostToolUseFailure'),
    additionalContext: z.string().optional(),
  }),
)

// densable 2.1.289 UK — PostToolBatch additionalContext
export const PostToolBatchHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PostToolBatch'),
    additionalContext: z.string().optional(),
  }),
)

export const PermissionDeniedHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PermissionDenied'),
    retry: z.boolean().optional(),
  }),
)

export const NotificationHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('Notification'),
    additionalContext: z.string().optional(),
  }),
)

export const PermissionRequestHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PermissionRequest'),
    decision: z.union([
      z.object({
        behavior: z.literal('allow'),
        updatedInput: z.record(z.string(), z.unknown()).optional(),
        updatedPermissions: z.array(PermissionUpdateSchema()).optional(),
      }),
      z.object({
        behavior: z.literal('deny'),
        message: z.string().optional(),
        interrupt: z.boolean().optional(),
      }),
    ]),
  }),
)

export const CwdChangedHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('CwdChanged'),
    watchPaths: z.array(z.string()).optional(),
  }),
)

export const FileChangedHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('FileChanged'),
    watchPaths: z.array(z.string()).optional(),
  }),
)

// densable 2.1.222 MessageDisplay hookSpecificOutput.displayContent
export const MessageDisplayHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('MessageDisplay'),
    displayContent: z.string().optional(),
  }),
)

// Official 2.1.332 #2 PreSkillShellCommand hookSpecificOutput
export const PreSkillShellCommandHookSpecificOutputSchema = lazySchema(() =>
  z.object({
    hookEventName: z.literal('PreSkillShellCommand'),
    permissionDecision: z.enum(['allow', 'deny', 'ask', 'defer']).optional(),
    permissionDecisionReason: z.string().optional(),
    updatedInput: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SyncHookJSONOutputSchema = lazySchema(() =>
  z.object({
    continue: z.boolean().optional(),
    suppressOutput: z.boolean().optional(),
    stopReason: z.string().optional(),
    decision: z.enum(['approve', 'block']).optional(),
    systemMessage: z.string().optional(),
    terminalSequence: z
      .string()
      .optional()
      .describe(
        'A terminal escape sequence (e.g. OSC 9 / OSC 777 desktop-notification) for Claude Code to emit on your behalf. Only notification/title OSCs (0, 1, 2, 9, 99, 777) and BEL are permitted; anything else is dropped.',
      ),
    reason: z.string().optional(),
    hookSpecificOutput: z
      .union([
        PreToolUseHookSpecificOutputSchema(),
        UserPromptSubmitHookSpecificOutputSchema(),
        UserPromptExpansionHookSpecificOutputSchema(),
        SessionStartHookSpecificOutputSchema(),
        SetupHookSpecificOutputSchema(),
        PreModelSwitchHookSpecificOutputSchema(),
        PostModelSwitchHookSpecificOutputSchema(),
        SubagentStartHookSpecificOutputSchema(),
        PostToolUseHookSpecificOutputSchema(),
        PostToolUseFailureHookSpecificOutputSchema(),
        PostToolBatchHookSpecificOutputSchema(),
        StopHookSpecificOutputSchema(),
        SubagentStopHookSpecificOutputSchema(),
        PermissionDeniedHookSpecificOutputSchema(),
        NotificationHookSpecificOutputSchema(),
        PermissionRequestHookSpecificOutputSchema(),
        ElicitationHookSpecificOutputSchema(),
        ElicitationResultHookSpecificOutputSchema(),
        CwdChangedHookSpecificOutputSchema(),
        FileChangedHookSpecificOutputSchema(),
        WorktreeCreateHookSpecificOutputSchema(),
        MessageDisplayHookSpecificOutputSchema(),
        PreSkillShellCommandHookSpecificOutputSchema(),
      ])
      .optional(),
  }),
)

export const ElicitationHookSpecificOutputSchema = lazySchema(() =>
  z
    .object({
      hookEventName: z.literal('Elicitation'),
      action: z.enum(['accept', 'decline', 'cancel']).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'Hook-specific output for the Elicitation event. Return this to programmatically accept or decline an MCP elicitation request.',
    ),
)

export const ElicitationResultHookSpecificOutputSchema = lazySchema(() =>
  z
    .object({
      hookEventName: z.literal('ElicitationResult'),
      action: z.enum(['accept', 'decline', 'cancel']).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'Hook-specific output for the ElicitationResult event. Return this to override the action or content before the response is sent to the MCP server.',
    ),
)

export const WorktreeCreateHookSpecificOutputSchema = lazySchema(() =>
  z
    .object({
      hookEventName: z.literal('WorktreeCreate'),
      worktreePath: z.string(),
    })
    .describe(
      'Hook-specific output for the WorktreeCreate event. Provides the absolute path to the created worktree directory. Command hooks print the path on stdout instead.',
    ),
)

export const HookJSONOutputSchema = lazySchema(() =>
  z.union([AsyncHookJSONOutputSchema(), SyncHookJSONOutputSchema()]),
)

export const PromptRequestOptionSchema = lazySchema(() =>
  z.object({
    key: z
      .string()
      .describe('Unique key for this option, returned in the response'),
    label: z.string().describe('Display text for this option'),
    description: z
      .string()
      .optional()
      .describe('Optional description shown below the label'),
  }),
)

export const PromptRequestSchema = lazySchema(() =>
  z.object({
    prompt: z
      .string()
      .describe(
        'Request ID. Presence of this key marks the line as a prompt request.',
      ),
    message: z.string().describe('The prompt message to display to the user'),
    options: z
      .array(PromptRequestOptionSchema())
      .describe('Available options for the user to choose from'),
  }),
)

export const PromptResponseSchema = lazySchema(() =>
  z.object({
    prompt_response: z
      .string()
      .describe('The request ID from the corresponding prompt request'),
    selected: z.string().describe('The key of the selected option'),
  }),
)

// ============================================================================
// Skill/Command Types
// ============================================================================

export const SlashCommandSchema = lazySchema(() =>
  z
    .object({
      name: z.string().describe('Skill name (without the leading slash)'),
      description: z.string().describe('Description of what the skill does'),
      argumentHint: z
        .string()
        .describe('Hint for skill arguments (e.g., "<file>")'),
    })
    .describe(
      'Information about an available skill (invoked via /command syntax).',
    ),
)

export const AgentInfoSchema = lazySchema(() =>
  z
    .object({
      name: z.string().describe('Agent type identifier (e.g., "Explore")'),
      description: z.string().describe('Description of when to use this agent'),
      model: z
        .string()
        .optional()
        .describe(
          "Model alias this agent uses. If omitted, inherits the parent's model",
        ),
    })
    .describe(
      'Information about an available subagent that can be invoked via the Task tool.',
    ),
)

export const ModelInfoSchema = lazySchema(() =>
  z
    .object({
      value: z.string().describe('Model identifier to use in API calls'),
      displayName: z.string().describe('Human-readable display name'),
      description: z
        .string()
        .describe("Description of the model's capabilities"),
      supportsEffort: z
        .boolean()
        .optional()
        .describe('Whether this model supports effort levels'),
      supportedEffortLevels: z
        .array(z.enum(['low', 'medium', 'high', 'xhigh', 'max']))
        .optional()
        .describe('Available effort levels for this model'),
      supportsAdaptiveThinking: z
        .boolean()
        .optional()
        .describe(
          'Whether this model supports adaptive thinking (Claude decides when and how much to think)',
        ),
      supportsFastMode: z
        .boolean()
        .optional()
        .describe('Whether this model supports fast mode'),
      supportsAutoMode: z
        .boolean()
        .optional()
        .describe('Whether this model supports auto mode'),
    })
    .describe('Information about an available model.'),
)

export const AccountInfoSchema = lazySchema(() =>
  z
    .object({
      email: z.string().optional(),
      organization: z.string().optional(),
      subscriptionType: z.string().optional(),
      tokenSource: z.string().optional(),
      apiKeySource: z.string().optional(),
      apiProvider: z
        .enum(['firstParty', 'bedrock', 'vertex', 'foundry'])
        .optional()
        .describe(
          'Active API backend. Anthropic OAuth login only applies when "firstParty"; for 3P providers the other fields are absent and auth is external (AWS creds, gcloud ADC, etc.).',
        ),
    })
    .describe("Information about the logged in user's account."),
)

// ============================================================================
// Agent Definition Types
// ============================================================================

export const AgentMcpServerSpecSchema = lazySchema(() =>
  z.union([
    z.string(),
    z.record(z.string(), McpServerConfigForProcessTransportSchema()),
  ]),
)

export const AgentDefinitionSchema = lazySchema(() =>
  z
    .object({
      description: z
        .string()
        .describe('Natural language description of when to use this agent'),
      tools: z
        .array(z.string())
        .optional()
        .describe(
          'Array of allowed tool names. If omitted, inherits all tools from parent',
        ),
      disallowedTools: z
        .array(z.string())
        .optional()
        .describe('Array of tool names to explicitly disallow for this agent'),
      prompt: z.string().describe("The agent's system prompt"),
      model: z
        .string()
        .optional()
        .describe(
          "Model alias (e.g. 'sonnet', 'opus', 'haiku') or full model ID (e.g. 'claude-opus-4-5'). If omitted or 'inherit', uses the main model",
        ),
      mcpServers: z.array(AgentMcpServerSpecSchema()).optional(),
      criticalSystemReminder_EXPERIMENTAL: z
        .string()
        .optional()
        .describe('Experimental: Critical reminder added to system prompt'),
      skills: z
        .array(z.string())
        .optional()
        .describe('Array of skill names to preload into the agent context'),
      initialPrompt: z
        .string()
        .optional()
        .describe(
          'Auto-submitted as the first user turn when this agent is the main thread agent. Slash commands are processed. Prepended to any user-provided prompt.',
        ),
      maxTurns: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Maximum number of agentic turns (API round-trips) before stopping',
        ),
      background: z
        .boolean()
        .optional()
        .describe(
          'Run this agent as a background task (non-blocking, fire-and-forget) when invoked',
        ),
      memory: z
        .enum(['user', 'project', 'local'])
        .optional()
        .describe(
          "Scope for auto-loading agent memory files. 'user' - ~/.claude/agent-memory/<agentType>/, 'project' - .claude/agent-memory/<agentType>/, 'local' - .claude/agent-memory-local/<agentType>/",
        ),
      effort: z
        .union([
          z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
          z.number().int(),
        ])
        .optional()
        .describe(
          'Reasoning effort level for this agent. Either a named level or an integer',
        ),
      permissionMode: PermissionModeSchema()
        .optional()
        .describe(
          'Permission mode controlling how tool executions are handled',
        ),
    })
    .describe(
      'Definition for a custom subagent that can be invoked via the Agent tool.',
    ),
)

// ============================================================================
// Settings Types
// ============================================================================

export const SettingSourceSchema = lazySchema(() =>
  z
    .enum(['user', 'project', 'local'])
    .describe(
      'Source for loading filesystem-based settings. ' +
        "'user' - Global user settings (~/.claude/settings.json). " +
        "'project' - Project settings (.claude/settings.json). " +
        "'local' - Local settings (.claude/settings.local.json).",
    ),
)

export const SdkPluginConfigSchema = lazySchema(() =>
  z
    .object({
      type: z
        .literal('local')
        .describe("Plugin type. Currently only 'local' is supported"),
      path: z
        .string()
        .describe('Absolute or relative path to the plugin directory'),
    })
    .describe('Configuration for loading a plugin.'),
)

// ============================================================================
// Rewind Types
// ============================================================================

/** densable lrl — only on real (non-dryRun) rewind. */
const REWIND_SKIPPED_LINKS_DESCRIBE =
  'Count of tracked files NOT restored or deleted because a symlink, hard link, or other non-regular file was detected at the tracked path, its parent directory no longer resolves to where it pointed when the checkpoint was taken, or its backup could not be safely read. Only populated by a real (non-dryRun) rewind — on a dryRun response the field is never set and the preview counts do not reflect link-safety refusals. Absent or 0 on a real rewind means no link-safety refusals occurred; other per-file failures (for example a missing backup file) are logged and reported in telemetry but are not counted here.'

export const RewindFilesResultSchema = lazySchema(() =>
  z
    .object({
      canRewind: z.boolean(),
      error: z.string().optional(),
      filesChanged: z.array(z.string()).optional(),
      insertions: z.number().int().optional(),
      deletions: z.number().int().optional(),
      skippedLinks: z
        .number()
        .optional()
        .describe(REWIND_SKIPPED_LINKS_DESCRIBE),
    })
    .describe('Result of a rewindFiles operation.'),
)

// ============================================================================
// External Type Placeholders
// ============================================================================
//
// These schemas use z.unknown() as placeholders for external types.
// The generation script uses TypeOverrideMap to output the correct TS type references.
// This allows us to define SDK message types in Zod while maintaining proper typing.

/** Placeholder for APIUserMessage from @anthropic-ai/sdk */
export const APIUserMessagePlaceholder = lazySchema(() => z.unknown())

/** Placeholder for APIAssistantMessage from @anthropic-ai/sdk */
export const APIAssistantMessagePlaceholder = lazySchema(() => z.unknown())

/** Placeholder for RawMessageStreamEvent from @anthropic-ai/sdk */
export const RawMessageStreamEventPlaceholder = lazySchema(() => z.unknown())

/** Placeholder for UUID from crypto */
export const UUIDPlaceholder = lazySchema(() => z.string())

/** Placeholder for NonNullableUsage (mapped type over Usage) */
export const NonNullableUsagePlaceholder = lazySchema(() => z.unknown())

// ============================================================================
// SDK Message Types
// ============================================================================

export const SDKAssistantMessageErrorSchema = lazySchema(() =>
  z.enum([
    'authentication_failed',
    'account_on_hold',
    'oauth_org_not_allowed',
    'billing_error',
    'rate_limit',
    'invalid_request',
    'server_error',
    'unknown',
    'max_output_tokens',
    'model_not_found',
    'overloaded',
  ]),
)

export const SDKStatusSchema = lazySchema(() =>
  z.union([z.literal('compacting'), z.literal('requesting'), z.null()]),
)

/**
 * densable W6a / NMf — message origin on the SDK wire.
 * Official accepts many kinds (human, channel, peer, observer,
 * observer-activity, task-notification, auto-continuation, coordinator, …)
 * plus catchall fields (senderTaskId, from, server, name…).
 * Structural validation of required peer/channel fields is Ace-side, not schema.
 */
export const SDKMessageOriginSchema = lazySchema(() =>
  z
    .object({
      kind: z.string().min(1),
    })
    .catchall(z.unknown()),
)

// SDKUserMessage content without uuid/session_id
const SDKUserMessageContentSchema = lazySchema(() =>
  z.object({
    type: z.literal('user'),
    message: APIUserMessagePlaceholder(),
    parent_tool_use_id: z.string().nullable(),
    isSynthetic: z.boolean().optional(),
    tool_use_result: z.unknown().optional(),
    priority: z.enum(['now', 'next', 'later']).optional(),
    // densable NMf: origin rides the wire for remote Ace / peer visibility.
    origin: SDKMessageOriginSchema().optional(),
    timestamp: z
      .string()
      .optional()
      .describe(
        'ISO timestamp when the message was created on the originating process. Older emitters omit it; consumers should fall back to receive time.',
      ),
    client_composed: z
      .literal(true)
      .optional()
      .describe(
        'The client composed this turn from content the user did not type; the CLI delivers its text as written, with no `@path` file-mention expansion and no slash-command dispatch. On current CLIs the turn-start attachment pass is skipped as a whole.',
      ),
    seeded_summon: z
      .literal(true)
      .optional()
      .describe("@internal Desktop host only: the host's own seeded summon."),
  }),
)

export const SDKUserMessageSchema = lazySchema(() =>
  SDKUserMessageContentSchema().extend({
    // Official 2.1.334 (#499): accept `uuid: null` as absent.
    uuid: z.preprocess(
      val => (val === null ? undefined : val),
      UUIDPlaceholder().optional(),
    ),
    session_id: z.string().optional(),
  }),
)

export const SDKUserMessageReplaySchema = lazySchema(() =>
  SDKUserMessageContentSchema().extend({
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    isReplay: z.literal(true),
    file_attachments: z.array(z.unknown()).optional(),
  }),
)

export const SDKRateLimitInfoSchema = lazySchema(() =>
  z
    .object({
      status: z.enum(['allowed', 'allowed_warning', 'rejected']),
      resetsAt: z.number().optional(),
      rateLimitType: z
        .enum([
          'five_hour',
          'seven_day',
          'seven_day_opus',
          'seven_day_sonnet',
          'overage',
        ])
        .optional(),
      utilization: z.number().optional(),
      overageStatus: z
        .enum(['allowed', 'allowed_warning', 'rejected'])
        .optional(),
      overageResetsAt: z.number().optional(),
      overageDisabledReason: z
        .enum([
          'overage_not_provisioned',
          'org_level_disabled',
          'org_level_disabled_until',
          'out_of_credits',
          'seat_tier_level_disabled',
          'member_level_disabled',
          'seat_tier_zero_credit_limit',
          'group_zero_credit_limit',
          'member_zero_credit_limit',
          'org_service_level_disabled',
          'org_service_zero_credit_limit',
          'no_limits_configured',
          'unknown',
        ])
        .optional(),
      isUsingOverage: z.boolean().optional(),
      surpassedThreshold: z.number().optional(),
    })
    .describe('Rate limit information for claude.ai subscription users.'),
)

export const SDKAssistantMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('assistant'),
    message: APIAssistantMessagePlaceholder(),
    parent_tool_use_id: z.string().nullable(),
    error: SDKAssistantMessageErrorSchema().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKRateLimitEventSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('rate_limit_event'),
      rate_limit_info: SDKRateLimitInfoSchema(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe('Rate limit event emitted when rate limit info changes.'),
)

export const SDKStreamlinedTextMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('streamlined_text'),
      text: z
        .string()
        .describe('Text content preserved from the assistant message'),
      session_id: z.string(),
      uuid: UUIDPlaceholder(),
    })
    .describe(
      '@internal Streamlined text message - replaces SDKAssistantMessage in streamlined output. Text content preserved, thinking and tool_use blocks removed.',
    ),
)

export const SDKStreamlinedToolUseSummaryMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('streamlined_tool_use_summary'),
      tool_summary: z
        .string()
        .describe('Summary of tool calls (e.g., "Read 2 files, wrote 1 file")'),
      session_id: z.string(),
      uuid: UUIDPlaceholder(),
    })
    .describe(
      '@internal Streamlined tool use summary - replaces tool_use blocks in streamlined output with a cumulative summary string.',
    ),
)

export const SDKPermissionDenialSchema = lazySchema(() =>
  z.object({
    tool_name: z.string(),
    tool_use_id: z.string(),
    tool_input: z.record(z.string(), z.unknown()),
  }),
)

export const SDKResultSuccessSchema = lazySchema(() =>
  z.object({
    type: z.literal('result'),
    subtype: z.literal('success'),
    duration_ms: z.number(),
    duration_api_ms: z.number(),
    is_error: z.boolean(),
    num_turns: z.number(),
    result: z.string(),
    stop_reason: z.string().nullable(),
    total_cost_usd: z.number(),
    usage: NonNullableUsagePlaceholder(),
    modelUsage: z.record(z.string(), ModelUsageSchema()),
    permission_denials: z.array(SDKPermissionDenialSchema()),
    structured_output: z.unknown().optional(),
    earlier_results: z.array(z.string()).optional(),
    fast_mode_state: FastModeStateSchema().optional(),
    deferred_tool_use: z
      .object({
        id: z.string(),
        name: z.string(),
        input: z.unknown(),
      })
      .optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKResultErrorSchema = lazySchema(() =>
  z.object({
    type: z.literal('result'),
    subtype: z.enum([
      'error_during_execution',
      'error_max_turns',
      'error_max_budget_usd',
      'error_max_structured_output_retries',
    ]),
    duration_ms: z.number(),
    duration_api_ms: z.number(),
    is_error: z.boolean(),
    num_turns: z.number(),
    stop_reason: z.string().nullable(),
    total_cost_usd: z.number(),
    usage: NonNullableUsagePlaceholder(),
    modelUsage: z.record(z.string(), ModelUsageSchema()),
    permission_denials: z.array(SDKPermissionDenialSchema()),
    errors: z.array(z.string()),
    earlier_results: z.array(z.string()).optional(),
    fast_mode_state: FastModeStateSchema().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKResultMessageSchema = lazySchema(() =>
  z.union([SDKResultSuccessSchema(), SDKResultErrorSchema()]),
)

export const SDKSystemMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('init'),
    agents: z.array(z.string()).optional(),
    apiKeySource: ApiKeySourceSchema(),
    betas: z.array(z.string()).optional(),
    claude_code_version: z.string(),
    cwd: z.string(),
    tools: z.array(z.string()),
    mcp_servers: z.array(
      z.object({
        name: z.string(),
        status: z.string(),
      }),
    ),
    model: z.string(),
    permissionMode: PermissionModeSchema(),
    slash_commands: z.array(z.string()),
    output_style: z.string(),
    skills: z.array(z.string()),
    plugins: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        source: z
          .string()
          .optional()
          .describe(
            '@internal Plugin source identifier in "name\\@marketplace" format. Sentinels: "name\\@inline" for --plugin-dir, "name\\@builtin" for built-in plugins, "name\\@synced" for claude.ai-synced plugins.',
          ),
      }),
    ),
    // densable 2.1.219 #4 — plugin / MCP config validation errors on init
    plugin_errors: z
      .array(
        z.object({
          plugin: z.string(),
          type: z.string(),
          message: z.string(),
          path: z
            .string()
            .optional()
            .describe(
              'Present only when a --plugin-dir, SDK `plugins` or synced directory entry did not load at all: the path of that entry, resolved against the cwd. `plugin` is then the positional `inline[N]` / `synced[N]` tag.',
            ),
        }),
      )
      .optional()
      .describe(
        'Plugin load/validation errors surfaced on headless stream-json init.',
      ),
    plugin_warnings: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe('Plugin load warnings surfaced on headless stream-json init.'),
    mcp_server_errors: z
      .array(
        z.object({
          name: z.string(),
          type: z.string(),
          message: z.string(),
        }),
      )
      .optional()
      .describe(
        '@internal MCP server config entries from --mcp-config that failed validation and were skipped (e.g. a `url` entry with no `type`). Affected servers are absent from `mcp_servers[]`. `type` is a stable category, currently one of: unknown_type, url_missing_type, invalid_config, or reserved_name. Open set — treat values you do not recognize as a generic skip. The key is omitted when there are no errors; CI can fail on `(mcp_server_errors?.length ?? 0) > 0`.',
      ),
    fast_mode_state: FastModeStateSchema().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKPartialAssistantMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('stream_event'),
    event: RawMessageStreamEventPlaceholder(),
    parent_tool_use_id: z.string().nullable(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    api_message_id: z
      .string()
      .optional()
      .describe(
        "@internal The API's id (`msg_…`) of the response this event belongs to: `event.message.id` on its `message_start`, `message.id` on its assistant messages. Not a message `uuid`. Set on every event from a response's `message_start` to its `message_stop`, so that a consumer that missed the `message_start` can still tell responses apart. Two responses can share an id, as when a `message_start` is replayed; the key does not tell those apart. Absent on pings, when the `message_start` had no id or an empty one, on Remote Control (interactive terminal) sessions and from older producers. The events that Claude Code produces itself to close a response cut short carry it too. Events that a plugin produced or rewrote, and those that Claude Code builds in their place or to close them, can lack it. An absent key states nothing about which response the event belongs to.",
      ),
    abandoned_blocks: z
      .object({
        api_message_id: z
          .string()
          .describe(
            "The API's id (`msg_…`) of the response that was cut short: `event.message.id` on its `message_start`, `message.id` on its assistant messages. Not a message `uuid`. Should two responses share an id, the one meant is the one this `message_stop` closes.",
          ),
        from_block_index: z
          .number()
          .int()
          .nonnegative()
          .describe(
            "Blocks of the response at this index and above have no assistant message and never will. It is an `event.index` as on the response's `content_block_*` events, not a count of assistant messages. 0 means the whole response. Can be higher than every index the consumer has seen, and then there is nothing to remove.",
          ),
      })
      .optional()
      .describe(
        "@internal Set on a `message_stop` that Claude Code produced itself, after it stopped reading the response that `message_stop` closes because the API's stream failed, stalled or ended early, or because the turn was interrupted. That response's content blocks at index `from_block_index` and above have no assistant message and will never get one, so a consumer that drew or stored them from stream events, and holds no assistant message for them, can remove them, even a block that has had its `content_block_stop`. Nothing is stated about lower blocks: some may have no assistant message, and what follows may repeat or replace them. What follows can be, among others, a retry (a new `message_start`), the same request without streaming (assistant messages under another id, with no `message_start` before them), or a `result`. Absent when the stream ran to completion, from older producers, or when `api_message_id` is absent.",
      ),
  }),
)

export const SDKCompactBoundaryMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('compact_boundary'),
    compact_metadata: z.object({
      trigger: z.enum(['manual', 'auto']),
      pre_tokens: z.number(),
      preserved_segment: z
        .object({
          head_uuid: UUIDPlaceholder(),
          anchor_uuid: UUIDPlaceholder(),
          tail_uuid: UUIDPlaceholder(),
        })
        .optional()
        .describe(
          'Relink info for messagesToKeep. Loaders splice the preserved ' +
            'segment at anchor_uuid (summary for suffix-preserving, ' +
            'boundary for prefix-preserving partial compact) so resume ' +
            'includes preserved content. Unset when compaction summarizes ' +
            'everything (no messagesToKeep).',
        ),
    }),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    // densable 2.1.218 #23 — forkSession backpointer across compaction break
    logical_parent_uuid: UUIDPlaceholder()
      .nullable()
      .optional()
      .describe(
        '@internal uuid of the last pre-compact message — the backpointer ' +
          'forkSession follows across the compaction break. Distinct from the ' +
          'session-file chain parent (which is the post-compact summary). ' +
          'Absent from older producers.',
      ),
  }),
)

export const SDKStatusMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('status'),
    status: SDKStatusSchema(),
    permissionMode: PermissionModeSchema().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKPostTurnSummaryMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('post_turn_summary'),
      summarizes_uuid: z.string(),
      status_category: z.enum([
        'blocked',
        'waiting',
        'completed',
        'review_ready',
        'failed',
      ]),
      status_detail: z.string(),
      is_noteworthy: z.boolean(),
      title: z.string(),
      description: z.string(),
      recent_action: z.string(),
      needs_action: z.string(),
      artifact_urls: z.array(z.string()),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe(
      '@internal Background post-turn summary emitted after each assistant turn. summarizes_uuid points to the assistant message this summarizes.',
    ),
)

export const SDKAPIRetryMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('api_retry'),
      attempt: z.number(),
      max_retries: z.number(),
      retry_delay_ms: z.number(),
      error_status: z.number().nullable(),
      error: SDKAssistantMessageErrorSchema(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe(
      'Emitted when an API request fails with a retryable error and will be retried after a delay. error_status is null for connection errors (e.g. timeouts) that had no HTTP response.',
    ),
)

export const SDKLocalCommandOutputMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('local_command_output'),
      content: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe(
      'Output from a local slash command (e.g. /voice, /cost). Displayed as assistant-style text in the transcript.',
    ),
)

export const SDKHookStartedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('hook_started'),
    hook_id: z.string(),
    hook_name: z.string(),
    hook_event: z.string(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKHookProgressMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('hook_progress'),
    hook_id: z.string(),
    hook_name: z.string(),
    hook_event: z.string(),
    stdout: z.string(),
    stderr: z.string(),
    output: z.string(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKHookResponseMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('hook_response'),
    hook_id: z.string(),
    hook_name: z.string(),
    hook_event: z.string(),
    output: z.string(),
    stdout: z.string(),
    stderr: z.string(),
    exit_code: z.number().optional(),
    outcome: z.enum(['success', 'error', 'cancelled']),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKToolProgressMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('tool_progress'),
    tool_use_id: z.string(),
    tool_name: z.string(),
    parent_tool_use_id: z.string().nullable(),
    elapsed_time_seconds: z.number(),
    task_id: z.string().optional(),
    /** densable 214 tool_heartbeat twin yield */
    heartbeat: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKAuthStatusMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('auth_status'),
    isAuthenticating: z.boolean(),
    output: z.array(z.string()),
    error: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKFilesPersistedEventSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('files_persisted'),
    files: z.array(
      z.object({
        filename: z.string(),
        file_id: z.string(),
      }),
    ),
    failed: z.array(
      z.object({
        filename: z.string(),
        error: z.string(),
      }),
    ),
    processed_at: z.string(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

/**
 * densable 2.1.216 #27 — stream-json notifies hosts when slash commands/skills
 * change mid-session (skill watcher reload).
 * densable aa: {type:"system",subtype:"commands_changed",commands:DVe(...)}
 */
export const SDKCommandsChangedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('commands_changed'),
    commands: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        argumentHint: z.string().optional(),
        aliases: z.array(z.string()).optional(),
      }),
    ),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKTaskNotificationMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_notification'),
    task_id: z.string(),
    tool_use_id: z.string().optional(),
    status: z.enum(['completed', 'failed', 'stopped']),
    reason: z.enum(['worker_restart']).optional(),
    output_file: z.string(),
    summary: z.string(),
    usage: z
      .object({
        total_tokens: z.number(),
        tool_uses: z.number(),
        duration_ms: z.number(),
      })
      .optional(),
    resource_links: z.array(z.unknown()).optional(),
    skip_transcript: z.boolean().optional(),
    ambient: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKTaskStartedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_started'),
    task_id: z.string(),
    tool_use_id: z.string().optional(),
    description: z.string(),
    subagent_type: z
      .string()
      .optional()
      .describe('Subagent type for Task tool subagents.'),
    is_backgrounded: z.boolean().optional(),
    spawn_depth: z.number().optional(),
    task_type: z.string().optional(),
    workflow_name: z
      .string()
      .optional()
      .describe(
        "meta.name from the workflow script (e.g. 'spec'). Only set when task_type is 'local_workflow'.",
      ),
    prompt: z.string().optional(),
    skip_transcript: z
      .boolean()
      .optional()
      .describe(
        'Ambient/housekeeping task. Consumers should hide this from the inline transcript; it may still appear in a tasks panel.',
      ),
    ambient: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKSessionStateChangedMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('session_state_changed'),
      state: z.enum(['idle', 'running', 'requires_action']),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      timestamp: z.string().optional(),
    })
    .describe(
      "Mirrors notifySessionStateChanged. 'idle' fires after heldBackResult flushes and the bg-agent do-while exits — authoritative turn-over signal.",
    ),
)

/** Official 2.1.x stream-json command ack (densable Host non-transcript / oWK). */
export const SDKCommandLifecycleMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('command_lifecycle'),
      uuid: z
        .string()
        .describe(
          'User-command uuid being acked (same id Host/CCR delivery tracks).',
        ),
      state: z.enum([
        'queued',
        'started',
        'completed',
        'cancelled',
        'discarded',
      ]),
      session_id: z.string().optional(),
      timestamp: z.string().optional(),
    })
    .describe(
      'Emitted when a user command is queued, starts, completes, is cancelled mid-turn, or discarded after engine close. densable S8o host engine (2.1.218 #11). Not conversation content.',
    ),
)

/**
 * Official 2.1.x live thinking-token estimate (redacted-thinking phase).
 * Digested from thinking_delta.estimated_tokens; not conversation content.
 */
export const SDKThinkingTokensMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('thinking_tokens'),
      estimated_tokens: z.number(),
      estimated_tokens_delta: z.number(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      timestamp: z.string().optional(),
    })
    .describe(
      'Live thinking-token estimate during redacted-thinking (where the API otherwise streams only pings). estimated_tokens is cumulative for the current assistant message; estimated_tokens_delta is the increment from this thinking_delta.',
    ),
)

/** densable 2.1.283 sn — SDK-internal SessionStore transcript_mirror stdout frame. */
export const SDKTranscriptMirrorMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('transcript_mirror'),
      filePath: z.string(),
      entries: z.array(z.unknown()),
    })
    .describe(
      '@internal Emitted after each successful local transcript write. The parent peels these off the stdout stream and batches them to the SessionStore adapter. Not exposed to public SDK consumers.',
    ),
)

/**
 * Official 2.1.x wire-safe TaskState patch for Host Tasks map merge.
 * Excludes abortController / messages / result.
 */
export const SDKTaskUpdatedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_updated'),
    task_id: z.string(),
    patch: z
      .object({
        status: z
          .enum([
            'pending',
            'running',
            'completed',
            'failed',
            'killed',
            'paused',
          ])
          .optional(),
        description: z.string().optional(),
        end_time: z.number().optional(),
        total_paused_ms: z.number().optional(),
        error: z.string().optional(),
        is_backgrounded: z.boolean().optional(),
      })
      .describe(
        'Wire-safe subset of TaskState fields that changed. Excludes abortController, messages, result. Clients merge into their local task map.',
      ),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

/**
 * Official 2.1.x mid-turn progress line (mirrors external_metadata.task_summary).
 * detail null clears on idle.
 */
export const SDKTaskSummaryMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('task_summary'),
      detail: z.string().nullable(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      timestamp: z.string().optional(),
    })
    .describe(
      '@internal Mid-turn progress line from the debounced classifier. Mirrors external_metadata.task_summary so non-CCR consumers (desktop LocalSessionManager) see the same live phrase. detail is null on the idle clear.',
    ),
)

/**
 * Official 2.1.x permanent model fallback notification for Host/SDK.
 */
export const SDKModelFallbackMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('model_fallback'),
      trigger: z.enum(['model_not_found', 'overloaded']),
      original_model: z.string(),
      fallback_model: z.string(),
      content: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      timestamp: z.string().optional(),
    })
    .describe(
      '@internal Emitted when the session is permanently switched to the configured fallback model because the primary model failed with a permanent API error (currently trigger "model_not_found": the API reports the requested model does not exist or is retired). In SDKMessage union; capacity/overloaded uses a warning system message only — trigger "overloaded" is reserved and not emitted on the 529 path.',
    ),
)

/**
 * densable 2.1.211 Zlr/BC — full live background-task set (REPLACE semantics).
 * Level signal; membership changes only (start / complete / kill / mid-bg).
 */
export const SDKBackgroundTasksChangedMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('background_tasks_changed'),
      tasks: z
        .array(
          z.object({
            task_id: z.string(),
            task_type: z.string(),
            description: z.string(),
            ambient: z.boolean().optional(),
          }),
        )
        .describe(
          'Every live background task after the change. REPLACE semantics: swap your set for this payload.',
        ),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
      timestamp: z.string().optional(),
    })
    .describe(
      "The full set of live background tasks, emitted whenever membership changes (start, completion, kill, a foreground agent being backgrounded) or an entry's `ambient` flag flips. A level signal, unlike the task_started/task_notification edge bookends: consumers that only need 'is background work running' should replace their set with each payload rather than pairing edges. Ordering relative to bookends is unspecified; payload carries ids only — do not correlate with the edge stream.",
    ),
)

/** densable workflow_progress item (PhaseProgress fold key `${type}:${index}`). */
export const SdkWorkflowProgressSchema = lazySchema(() =>
  z.union([
    z.object({
      type: z.literal('workflow_phase'),
      index: z.number(),
      title: z.string().optional(),
      state: z.enum(['start', 'done']),
      lastProgressAt: z.number().optional(),
    }),
    z.object({
      type: z.literal('workflow_agent'),
      index: z.number(),
      label: z.string().optional(),
      phaseIndex: z.number().optional(),
      phaseTitle: z.string().optional(),
      agentId: z.string().optional(),
      agentType: z.string().optional(),
      isolation: z.enum(['worktree', 'remote']).optional(),
      model: z.string().optional(),
      // densable mid-flight ticks use 'progress' (IGg kGg full-snapshot gate)
      state: z.enum(['start', 'progress', 'done', 'error']),
      tokens: z.number().optional(),
      toolCalls: z.number().optional(),
      durationMs: z.number().optional(),
      startedAt: z.number().optional(),
      queuedAt: z.number().optional(),
      lastProgressAt: z.number().optional(),
      lastToolName: z.string().optional(),
      promptPreview: z.string().optional(),
      resultPreview: z.string().optional(),
      error: z.string().optional(),
      cached: z.boolean().optional(),
    }),
    z.object({
      type: z.literal('workflow_log'),
      message: z.string(),
      lastProgressAt: z.number().optional(),
    }),
  ]),
)

export const SDKTaskProgressMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_progress'),
    task_id: z.string(),
    tool_use_id: z.string().optional(),
    description: z.string(),
    subagent_type: z
      .string()
      .optional()
      .describe('Subagent type for Task tool subagents.'),
    usage: z.object({
      total_tokens: z.number(),
      tool_uses: z.number(),
      duration_ms: z.number(),
    }),
    last_tool_name: z.string().optional(),
    summary: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKToolUseSummaryMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('tool_use_summary'),
    summary: z.string(),
    preceding_tool_use_ids: z.array(z.string()),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
  }),
)

export const SDKElicitationCompleteMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('system'),
      subtype: z.literal('elicitation_complete'),
      mcp_server_name: z.string(),
      elicitation_id: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe(
      'Emitted when an MCP server confirms that a URL-mode elicitation is complete.',
    ),
)

/** @internal */
export const SDKPromptSuggestionMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('prompt_suggestion'),
      suggestion: z.string(),
      uuid: UUIDPlaceholder(),
      session_id: z.string(),
    })
    .describe(
      'Predicted next user prompt, emitted after each turn when promptSuggestions is enabled.',
    ),
)

// ============================================================================
// Session Listing Types
// ============================================================================

export const SDKSessionInfoSchema = lazySchema(() =>
  z
    .object({
      sessionId: z.string().describe('Unique session identifier (UUID).'),
      summary: z
        .string()
        .describe(
          'Display title for the session: custom title, auto-generated summary, or first prompt.',
        ),
      lastModified: z
        .number()
        .describe('Last modified time in milliseconds since epoch.'),
      fileSize: z
        .number()
        .optional()
        .describe(
          'File size in bytes. Only populated for local JSONL storage.',
        ),
      customTitle: z
        .string()
        .optional()
        .describe('User-set session title via /rename.'),
      aiTitle: z
        .string()
        .optional()
        .describe(
          'AI-generated session title. Distinct from customTitle so a user /rename always wins.',
        ),
      firstPrompt: z
        .string()
        .optional()
        .describe('First meaningful user prompt in the session.'),
      gitBranch: z
        .string()
        .optional()
        .describe('Git branch at the end of the session.'),
      cwd: z.string().optional().describe('Working directory for the session.'),
      tag: z.string().optional().describe('User-set session tag.'),
      createdAt: z
        .number()
        .optional()
        .describe(
          "Creation time in milliseconds since epoch, extracted from the first entry's timestamp.",
        ),
    })
    .describe('Session metadata returned by listSessions and getSessionInfo.'),
)

export const SDKMessageSchema = lazySchema(() =>
  z.union([
    SDKAssistantMessageSchema(),
    SDKUserMessageSchema(),
    SDKUserMessageReplaySchema(),
    SDKResultMessageSchema(),
    SDKSystemMessageSchema(),
    SDKPartialAssistantMessageSchema(),
    SDKCompactBoundaryMessageSchema(),
    SDKStatusMessageSchema(),
    SDKAPIRetryMessageSchema(),
    SDKLocalCommandOutputMessageSchema(),
    SDKHookStartedMessageSchema(),
    SDKHookProgressMessageSchema(),
    SDKHookResponseMessageSchema(),
    SDKToolProgressMessageSchema(),
    SDKAuthStatusMessageSchema(),
    SDKTaskNotificationMessageSchema(),
    SDKTaskStartedMessageSchema(),
    SDKTaskProgressMessageSchema(),
    SDKSessionStateChangedMessageSchema(),
    SDKCommandLifecycleMessageSchema(),
    SDKThinkingTokensMessageSchema(),
    SDKTaskUpdatedMessageSchema(),
    SDKTaskSummaryMessageSchema(),
    SDKModelFallbackMessageSchema(),
    SDKBackgroundTasksChangedMessageSchema(),
    SDKFilesPersistedEventSchema(),
    SDKCommandsChangedMessageSchema(),
    SDKToolUseSummaryMessageSchema(),
    SDKRateLimitEventSchema(),
    SDKElicitationCompleteMessageSchema(),
    SDKPromptSuggestionMessageSchema(),
    SDKTurnHandoffAvailableMessageSchema(),
    SDKTurnPreemptedMessageSchema(),
    SDKPostTurnSummaryMessageSchema(),
    SDKAwaySummaryMessageSchema(),
    SDKMemoryRecallMessageSchema(),
    SDKMemorySavedMessageSchema(),
    SDKModelConsentFallbackMessageSchema(),
    SDKModelRefusalFallbackMessageSchema(),
    SDKModelRefusalNoFallbackMessageSchema(),
    SDKInstructionSizeWarningMessageSchema(),
    SDKLateAllowNotRunMessageSchema(),
    SDKPermissionCheckStatusMessageSchema(),
    SDKPermissionDeniedMessageSchema(),
    SDKPermissionRetryMessageSchema(),
    SDKPerTurnEffortChangedMessageSchema(),
    SDKSessionMetadataMessageSchema(),
    SDKSessionTitleChangedMessageSchema(),
    SDKSessionWritesLostMessageSchema(),
    SDKVcsStateChangedMessageSchema(),
    SDKShellCwdMessageSchema(),
    SDKCodeChangePublishedMessageSchema(),
    SDKCloudSessionDeltaMessageSchema(),
    SDKFileAttachmentsMissingMessageSchema(),
    SDKFileSnapshotMessageSchema(),
    SDKScheduledTaskFireMessageSchema(),
    SDKPeerMessageHoldMessageSchema(),
    SDKInheritedAsksSettledMessageSchema(),
    SDKFeedbackDraftQueuedMessageSchema(),
    SDKPromptDraftActivityMessageSchema(),
    SDKMessageRatedEventSchema(),
    SDKMirrorErrorMessageSchema(),
    SDKInformationalMessageSchema(),
    SDKAgentsKilledMessageSchema(),
    SDKAPIErrorMessageSchema(),
    SDKTaskListStatusesMessageSchema(),
    SDKTurnDurationMessageSchema(),
  ]),
)

export const FastModeStateSchema = lazySchema(() =>
  z
    .enum(['off', 'cooldown', 'on'])
    .describe(
      'Fast mode state: off, in cooldown after rate limit, or actively enabled.',
    ),
)

// ============================================================================
// Official 2.1.331 Extended SDK System Event Schemas
// ============================================================================

export const SDKTurnHandoffAvailableMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('turn_handoff_available'),
    worker_epoch: z.number().int().nonnegative().optional(),
    tools: z.array(z.string()).optional(),
    shared_message_id: z.string().optional(),
    relay_marker: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKTurnPreemptedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('turn_preempted'),
    reason: z.string().optional(),
    preempted_by: z.string().optional(),
    turn_id: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKAwaySummaryMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('away_summary'),
    summary: z.string(),
    elapsed_ms: z.number().nonnegative().optional(),
    unread_count: z.number().int().nonnegative().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKMemoryRecallMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('memory_recall'),
    memory_paths: z.array(z.string()).optional(),
    count: z.number().int().nonnegative().optional(),
    summary: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKMemorySavedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('memory_saved'),
    memory_path: z.string().optional(),
    memory_type: z.string().optional(),
    summary: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKModelConsentFallbackMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('model_consent_fallback'),
    original_model: z.string(),
    fallback_model: z.string(),
    reason: z.string().optional(),
    content: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKModelRefusalFallbackMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('model_refusal_fallback'),
    original_model: z.string(),
    fallback_model: z.string(),
    reason: z.string().optional(),
    content: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKModelRefusalNoFallbackMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('model_refusal_no_fallback'),
    model: z.string(),
    reason: z.string().optional(),
    content: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKInstructionSizeWarningMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('instruction_size_warning'),
    path: z.string().optional(),
    char_count: z.number().int().nonnegative().optional(),
    threshold: z.number().int().nonnegative().optional(),
    message: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKLateAllowNotRunMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('late_allow_not_run'),
    tool_name: z.string(),
    tool_use_id: z.string().optional(),
    reason: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPermissionCheckStatusMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('permission_check_status'),
    status: z.enum(['pending', 'checking', 'allowed', 'denied', 'ask']),
    tool_name: z.string().optional(),
    tool_use_id: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPermissionDeniedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('permission_denied'),
    tool_name: z.string(),
    tool_use_id: z.string().optional(),
    reason: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPermissionRetryMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('permission_retry'),
    tool_name: z.string(),
    tool_use_id: z.string().optional(),
    attempt: z.number().int().positive().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPerTurnEffortChangedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('per_turn_effort_changed'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable(),
    previous_effort: z
      .enum(['low', 'medium', 'high', 'xhigh', 'max'])
      .nullable()
      .optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKSessionMetadataMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('session_metadata'),
    metadata: z.record(z.string(), z.unknown()),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKSessionTitleChangedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('session_title_changed'),
    title: z.string(),
    source: z.enum(['user', 'ai', 'remote', 'host']).optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKSessionWritesLostMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('session_writes_lost'),
    reason: z.string().optional(),
    lost_count: z.number().int().nonnegative().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKVcsStateChangedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('vcs_state_changed'),
    branch: z.string().nullable().optional(),
    head_sha: z.string().nullable().optional(),
    dirty: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKShellCwdMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('shell_cwd'),
    cwd: z.string(),
    previous_cwd: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKCodeChangePublishedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('code_change_published'),
    commit_sha: z.string().optional(),
    branch: z.string().optional(),
    files_changed: z.array(z.string()).optional(),
    pr_url: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKCloudSessionDeltaMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('cloud_session_delta'),
    cloud_session_id: z.string(),
    delta: z.record(z.string(), z.unknown()),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKFileAttachmentsMissingMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('file_attachments_missing'),
    missing_files: z.array(z.string()),
    message: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKFileSnapshotMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('file_snapshot'),
    message_id: z.string().optional(),
    files: z
      .array(
        z.object({
          path: z.string(),
          hash: z.string().optional(),
        }),
      )
      .optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKScheduledTaskFireMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('scheduled_task_fire'),
    task_id: z.string(),
    schedule: z.string().optional(),
    prompt: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPeerMessageHoldMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('peer_message_hold'),
    peer_id: z.string().optional(),
    held: z.boolean(),
    reason: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKInheritedAsksSettledMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('inherited_asks_settled'),
    settled_count: z.number().int().nonnegative(),
    approved_count: z.number().int().nonnegative().optional(),
    denied_count: z.number().int().nonnegative().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKFeedbackDraftQueuedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('feedback_draft_queued'),
    draft_id: z.string(),
    category: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKPromptDraftActivityMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('prompt_draft_activity'),
    active: z.boolean(),
    length: z.number().int().nonnegative().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKMessageRatedEventSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('message_rated'),
    message_uuid: z.string(),
    sentiment: z.enum(['positive', 'negative']),
    surface: z.enum(['tool_use', 'assistant_text']).optional(),
    cleared: z.boolean().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKMirrorErrorMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('mirror_error'),
    error: z.string(),
    file_path: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKInformationalMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('informational'),
    content: z.string(),
    level: z.enum(['info', 'warning', 'error']).optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKAgentsKilledMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('agents_killed'),
    agent_ids: z.array(z.string()),
    reason: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKAPIErrorMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('api_error'),
    error: SDKAssistantMessageErrorSchema(),
    error_status: z.number().nullable().optional(),
    message: z.string().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKTaskListStatusesMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('task_list_statuses'),
    tasks: z.array(
      z.object({
        task_id: z.string(),
        status: z.string(),
        description: z.string().optional(),
      }),
    ),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDKTurnDurationMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('system'),
    subtype: z.literal('turn_duration'),
    duration_ms: z.number().nonnegative(),
    api_duration_ms: z.number().nonnegative().optional(),
    turn_index: z.number().int().nonnegative().optional(),
    uuid: UUIDPlaceholder(),
    session_id: z.string(),
    timestamp: z.string().optional(),
  }),
)

export const SDK_EXTENDED_SYSTEM_SUBTYPES = [
  'turn_handoff_available',
  'turn_preempted',
  'post_turn_summary',
  'away_summary',
  'memory_recall',
  'memory_saved',
  'model_fallback',
  'model_consent_fallback',
  'model_refusal_fallback',
  'model_refusal_no_fallback',
  'instruction_size_warning',
  'late_allow_not_run',
  'permission_check_status',
  'permission_denied',
  'permission_retry',
  'per_turn_effort_changed',
  'background_tasks_changed',
  'commands_changed',
  'session_metadata',
  'session_state_changed',
  'session_title_changed',
  'session_writes_lost',
  'vcs_state_changed',
  'shell_cwd',
  'code_change_published',
  'cloud_session_delta',
  'file_attachments_missing',
  'file_snapshot',
  'files_persisted',
  'scheduled_task_fire',
  'peer_message_hold',
  'inherited_asks_settled',
  'feedback_draft_queued',
  'prompt_draft_activity',
  'message_rated',
  'mirror_error',
  'informational',
  'agents_killed',
  'api_error',
  'api_retry',
  'task_list_statuses',
  'task_summary',
  'thinking_tokens',
  'turn_duration',
] as const

export type SDKExtendedSystemSubtype =
  (typeof SDK_EXTENDED_SYSTEM_SUBTYPES)[number]

export const SDKExtendedSystemEventSchema = lazySchema(() =>
  z.discriminatedUnion('subtype', [
    SDKTurnHandoffAvailableMessageSchema(),
    SDKTurnPreemptedMessageSchema(),
    SDKPostTurnSummaryMessageSchema(),
    SDKAwaySummaryMessageSchema(),
    SDKMemoryRecallMessageSchema(),
    SDKMemorySavedMessageSchema(),
    SDKModelFallbackMessageSchema(),
    SDKModelConsentFallbackMessageSchema(),
    SDKModelRefusalFallbackMessageSchema(),
    SDKModelRefusalNoFallbackMessageSchema(),
    SDKInstructionSizeWarningMessageSchema(),
    SDKLateAllowNotRunMessageSchema(),
    SDKPermissionCheckStatusMessageSchema(),
    SDKPermissionDeniedMessageSchema(),
    SDKPermissionRetryMessageSchema(),
    SDKPerTurnEffortChangedMessageSchema(),
    SDKBackgroundTasksChangedMessageSchema(),
    SDKCommandsChangedMessageSchema(),
    SDKSessionMetadataMessageSchema(),
    SDKSessionStateChangedMessageSchema(),
    SDKSessionTitleChangedMessageSchema(),
    SDKSessionWritesLostMessageSchema(),
    SDKVcsStateChangedMessageSchema(),
    SDKShellCwdMessageSchema(),
    SDKCodeChangePublishedMessageSchema(),
    SDKCloudSessionDeltaMessageSchema(),
    SDKFileAttachmentsMissingMessageSchema(),
    SDKFileSnapshotMessageSchema(),
    SDKFilesPersistedEventSchema(),
    SDKScheduledTaskFireMessageSchema(),
    SDKPeerMessageHoldMessageSchema(),
    SDKInheritedAsksSettledMessageSchema(),
    SDKFeedbackDraftQueuedMessageSchema(),
    SDKPromptDraftActivityMessageSchema(),
    SDKMessageRatedEventSchema(),
    SDKMirrorErrorMessageSchema(),
    SDKInformationalMessageSchema(),
    SDKAgentsKilledMessageSchema(),
    SDKAPIErrorMessageSchema(),
    SDKAPIRetryMessageSchema(),
    SDKTaskListStatusesMessageSchema(),
    SDKTaskSummaryMessageSchema(),
    SDKThinkingTokensMessageSchema(),
    SDKTurnDurationMessageSchema(),
  ]),
)
