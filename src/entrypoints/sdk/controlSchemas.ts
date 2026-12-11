/**
 * SDK Control Schemas - Zod schemas for the control protocol.
 *
 * These schemas define the control protocol between SDK implementations and the CLI.
 * Used by SDK builders (e.g., Python SDK) to communicate with the CLI process.
 *
 * SDK consumers should use coreSchemas.ts instead.
 */

import { z } from 'zod/v4'
import { lazySchema } from '../../utils/lazySchema.js'
import {
  AccountInfoSchema,
  AgentDefinitionSchema,
  AgentInfoSchema,
  FastModeStateSchema,
  HookEventSchema,
  HookInputSchema,
  McpServerConfigForProcessTransportSchema,
  McpServerStatusSchema,
  ModelInfoSchema,
  PermissionModeSchema,
  PermissionUpdateSchema,
  SDKMessageSchema,
  SDKPostTurnSummaryMessageSchema,
  SDKStreamlinedTextMessageSchema,
  SDKStreamlinedToolUseSummaryMessageSchema,
  SDKTranscriptMirrorMessageSchema,
  SDKUserMessageSchema,
  SlashCommandSchema,
} from './coreSchemas.js'

// ============================================================================
// External Type Placeholders
// ============================================================================

// JSONRPCMessage structural unknown (densable/v2 client)
export const JSONRPCMessagePlaceholder = lazySchema(() => z.unknown())

// ============================================================================
// Hook Callback Types
// ============================================================================

export const SDKHookCallbackMatcherSchema = lazySchema(() =>
  z
    .object({
      matcher: z.string().optional(),
      hookCallbackIds: z.array(z.string()),
      timeout: z.number().optional(),
      onFailure: z.enum(['continue', 'block']).optional(),
    })
    .describe('Configuration for matching and routing hook callbacks.'),
)

// ============================================================================
// Control Request Types
// ============================================================================

export const SDKControlInitializeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('initialize'),
      hooks: z
        .record(HookEventSchema(), z.array(SDKHookCallbackMatcherSchema()))
        .optional(),
      sdkMcpServers: z.array(z.string()).optional(),
      jsonSchema: z.record(z.string(), z.unknown()).optional(),
      systemPrompt: z.string().optional(),
      appendSystemPrompt: z.string().optional(),
      agents: z.record(z.string(), AgentDefinitionSchema()).optional(),
      promptSuggestions: z.boolean().optional(),
      agentProgressSummaries: z.boolean().optional(),
      /**
       * Official supportedDialogKinds — dialog kinds the SDK host can render
       * for request_user_dialog. Sanitized/capped server-side (vje/cJr).
       */
      supportedDialogKinds: z.array(z.string()).optional(),
    })
    .describe(
      'Initializes the SDK session with hooks, MCP servers, and agent configuration.',
    ),
)

export const SDKControlInitializeResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      output_style: z.string(),
      available_output_styles: z.array(z.string()),
      models: z.array(ModelInfoSchema()),
      account: AccountInfoSchema(),
      pid: z
        .number()
        .optional()
        .describe('@internal CLI process PID for tmux socket isolation'),
      fast_mode_state: FastModeStateSchema().optional(),
      hook_on_failure_supported: z.boolean().optional(),
    })
    .describe(
      'Response from session initialization with available commands, models, and account info.',
    ),
)

export const SDKControlInterruptRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('interrupt'),
    })
    .describe('Interrupts the currently running conversation turn.'),
)

export const SDKControlPermissionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('can_use_tool'),
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()),
      permission_suggestions: z.array(PermissionUpdateSchema()).optional(),
      blocked_path: z.string().optional(),
      decision_reason: z.string().optional(),
      title: z.string().optional(),
      display_name: z.string().optional(),
      tool_use_id: z.string(),
      agent_id: z.string().optional(),
      description: z.string().optional(),
      /**
       * densable 2.1.235 #12 wire field.
       * True when the dialog must not offer the persistent "don't ask again" row
       * for this ask: accepting it would write a whole-tool allow rule broader
       * than the ask's own verb (PermissionAskDecision.suppressAlwaysAllowRule).
       * Hosts rendering approve options should omit any persistent-rule
       * affordance when set.
       */
      suppress_always_allow_rule: z
        .boolean()
        .optional()
        .describe(
          'True when the dialog must not offer the persistent "don\'t ask again" row for this ask: accepting it would write a whole-tool allow rule broader than the ask\'s own verb (PermissionAskDecision.suppressAlwaysAllowRule). Hosts rendering approve options should omit any persistent-rule affordance when set.',
        ),
    })
    .describe('Requests permission to use a tool with the given input.'),
)

export const SDKControlSetPermissionModeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_permission_mode'),
      mode: PermissionModeSchema(),
    })
    .describe('Sets the permission mode for tool execution handling.'),
)

export const SDKControlSetModelRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_model'),
      model: z.string().optional(),
    })
    .describe('Sets the model to use for subsequent conversation turns.'),
)

export const SDKControlSetMaxThinkingTokensRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_max_thinking_tokens'),
      max_thinking_tokens: z.number().nullable(),
    })
    .describe(
      'Sets the maximum number of thinking tokens for extended thinking.',
    ),
)

export const SDKControlMcpStatusRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_status'),
    })
    .describe('Requests the current status of all MCP server connections.'),
)

export const SDKControlMcpStatusResponseSchema = lazySchema(() =>
  z
    .object({
      mcpServers: z.array(McpServerStatusSchema()),
    })
    .describe(
      'Response containing the current status of all MCP server connections.',
    ),
)

export const SDKControlGetContextUsageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_context_usage'),
    })
    .describe(
      'Requests a breakdown of current context window usage by category.',
    ),
)

const ContextCategorySchema = lazySchema(() =>
  z.object({
    name: z.string(),
    tokens: z.number(),
    color: z.string(),
    isDeferred: z.boolean().optional(),
  }),
)

const ContextGridSquareSchema = lazySchema(() =>
  z.object({
    color: z.string(),
    isFilled: z.boolean(),
    categoryName: z.string(),
    tokens: z.number(),
    percentage: z.number(),
    squareFullness: z.number(),
  }),
)

export const SDKControlGetContextUsageResponseSchema = lazySchema(() =>
  z
    .object({
      categories: z.array(ContextCategorySchema()),
      totalTokens: z.number(),
      maxTokens: z.number(),
      rawMaxTokens: z.number(),
      percentage: z.number(),
      gridRows: z.array(z.array(ContextGridSquareSchema())),
      model: z.string(),
      memoryFiles: z.array(
        z.object({
          path: z.string(),
          type: z.string(),
          tokens: z.number(),
        }),
      ),
      mcpTools: z.array(
        z.object({
          name: z.string(),
          serverName: z.string(),
          tokens: z.number(),
          isLoaded: z.boolean().optional(),
        }),
      ),
      deferredBuiltinTools: z
        .array(
          z.object({
            name: z.string(),
            tokens: z.number(),
            isLoaded: z.boolean(),
          }),
        )
        .optional(),
      systemTools: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      systemPromptSections: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      agents: z.array(
        z.object({
          agentType: z.string(),
          source: z.string(),
          tokens: z.number(),
        }),
      ),
      slashCommands: z
        .object({
          totalCommands: z.number(),
          includedCommands: z.number(),
          tokens: z.number(),
        })
        .optional(),
      skills: z
        .object({
          totalSkills: z.number(),
          includedSkills: z.number(),
          tokens: z.number(),
          skillFrontmatter: z.array(
            z.object({
              name: z.string(),
              source: z.string(),
              tokens: z.number(),
            }),
          ),
        })
        .optional(),
      autoCompactThreshold: z.number().optional(),
      isAutoCompactEnabled: z.boolean(),
      messageBreakdown: z
        .object({
          toolCallTokens: z.number(),
          toolResultTokens: z.number(),
          attachmentTokens: z.number(),
          assistantMessageTokens: z.number(),
          userMessageTokens: z.number(),
          toolCallsByType: z.array(
            z.object({
              name: z.string(),
              callTokens: z.number(),
              resultTokens: z.number(),
            }),
          ),
          attachmentsByType: z.array(
            z.object({ name: z.string(), tokens: z.number() }),
          ),
        })
        .optional(),
      apiUsage: z
        .object({
          input_tokens: z.number(),
          output_tokens: z.number(),
          cache_creation_input_tokens: z.number(),
          cache_read_input_tokens: z.number(),
        })
        .nullable(),
    })
    .describe(
      'Breakdown of current context window usage by category (system prompt, tools, messages, etc.).',
    ),
)

export const SDKControlRewindFilesRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('rewind_files'),
      user_message_id: z.string(),
      dry_run: z.boolean().optional(),
    })
    .describe('Rewinds file changes made since a specific user message.'),
)

export const SDKControlRewindFilesResponseSchema = lazySchema(() =>
  z
    .object({
      canRewind: z.boolean(),
      error: z.string().optional(),
      filesChanged: z.array(z.string()).optional(),
      insertions: z.number().optional(),
      deletions: z.number().optional(),
    })
    .describe('Result of a rewindFiles operation.'),
)

export const SDKControlCancelAsyncMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('cancel_async_message'),
      message_uuid: z.string(),
    })
    .describe(
      'Drops a pending async user message from the command queue by uuid. No-op if already dequeued for execution.',
    ),
)

export const SDKControlCancelAsyncMessageResponseSchema = lazySchema(() =>
  z
    .object({
      cancelled: z.boolean(),
    })
    .describe(
      'Result of a cancel_async_message operation. cancelled=false means the message was not in the queue (already dequeued or never enqueued).',
    ),
)

export const SDKControlSeedReadStateRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('seed_read_state'),
      path: z.string(),
      mtime: z.number(),
    })
    .describe(
      'Seeds the readFileState cache with a path+mtime entry. Use when a prior Read was removed from context (e.g. by snip) so Edit validation would fail despite the client having observed the Read. The mtime lets the CLI detect if the file changed since the seeded Read — same staleness check as the normal path.',
    ),
)

/**
 * densable 2.1.219 register_repo_root (G0m / He) — SDK twin of /add-dir
 * for registering a strict subdirectory of cwd or launch --add-dir roots.
 */
export const SDKControlRegisterRepoRootRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('register_repo_root'),
      directory: z.string(),
      reload_claude_md: z.boolean().optional(),
      reload_plugins: z.boolean().optional(),
      reload_skills: z.boolean().optional(),
    })
    .describe(
      'Add a directory as a working-directory root and optionally reload CLAUDE.md, skills, and plugins. The directory must resolve to a strict subdirectory of cwd, or of a directory passed at launch via --add-dir / the SDK additionalDirectories option. A directory that is already a registered working directory (including a duplicate of an earlier request) is denied with an error; the registration pipeline and DirectoryAdded hooks do not re-run.',
    ),
)

export const SDKControlRegisterRepoRootResponseSchema = lazySchema(() =>
  z
    .object({
      directory: z
        .string()
        .describe('Canonical (realpath) directory that was registered.'),
    })
    .describe('Result of a successful register_repo_root request.'),
)

/**
 * densable 2.1.218 set_cwd — headless twin of /cd for SDK hosts.
 * SEA: subtype literal set_cwd + trust_accepted + trusted_directory.
 */
export const SDKControlSetCwdRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_cwd'),
      path: z
        .string()
        .describe(
          'Target directory. Tilde-expanded and realpath-canonicalized by the CLI, exactly like an interactive /cd argument.',
        ),
      trust_accepted: z
        .boolean()
        .optional()
        .describe(
          "Host attestation that the user explicitly accepted a trust dialog for this directory. Only send true after showing one — the CLI records the directory as trusted (the same latch /cd's own prompt writes) before relocating. Requires trusted_directory.",
        ),
      trusted_directory: z
        .string()
        .optional()
        .describe(
          'Required whenever trust_accepted is true: the exact directory string from the needs_trust response being answered. This pins the attestation to the canonical path the user was shown — if the raw path canonicalizes differently by the time the re-send arrives (e.g. a symlink component changed during the dialog), nothing is latched and a fresh needs_trust carries the new canonical directory.',
        ),
    })
    .describe(
      '@internal Moves the session to a new working directory — the headless twin of /cd, for SDK hosts like Claude Desktop. Runs the same validation, Cd(...) permission rules, and relocation path as the interactive command, with the trust prompt delegated to the host via the needs_trust response arm. Rejected while a turn is in flight.',
    ),
)

/**
 * densable set_cwd response discriminated union (status ok | needs_trust | rejected).
 */
export const SDKControlSetCwdResponseSchema = lazySchema(() =>
  z
    .discriminatedUnion('status', [
      z.object({
        status: z.literal('ok'),
        cwd: z
          .string()
          .describe(
            'Canonical (realpath) working directory the session now runs in.',
          ),
        changed: z
          .boolean()
          .describe(
            'False when the target already was the working directory — a successful no-op with no side effects.',
          ),
        transcript_relocated: z
          .boolean()
          .describe(
            'True when the transcript lives in the project slot derived from cwd (the normal case, and the no-op case). False only on the documented edge where the move completed but the transcript move failed AND the rollback chdir failed — a cwd-derived resume lookup will then miss the session.',
          ),
      }),
      z.object({
        status: z.literal('needs_trust'),
        trust_root: z
          .string()
          .optional()
          .describe(
            'Present when `directory` sits inside a git repository whose canonical root differs from it (a subdirectory or a linked worktree). Accepting trust grants that whole repository — every subdirectory and linked worktree of the root — so the trust dialog should name this root alongside `directory`. Informational only: the attestation echo still pins `trusted_directory` to `directory`.',
          ),
        directory: z
          .string()
          .describe(
            'Canonical target directory. Nothing changed; show a trust dialog for exactly this string and, on accept, re-send with trust_accepted: true and trusted_directory echoing it verbatim.',
          ),
      }),
      z.object({
        status: z.literal('rejected'),
        reason: z
          .enum([
            'not_found',
            'not_a_directory',
            'blocked_by_rule',
            'busy',
            'unsafe_path',
          ])
          .describe(
            "unsafe_path: the target's canonical path contains characters that do not render as visible, space-distinguishable glyphs — control (Cc), format (Cf), default-ignorable, line/paragraph-separator (Zl/Zp), non-ASCII-space Zs, or braille-blank code points; rejected fail-closed before the trust round-trip, and the offending path is never echoed back.",
          ),
        message: z.string().describe('Human-readable, ANSI-free explanation.'),
      }),
    ])
    .describe(
      '@internal Result of a set_cwd request. Every non-ok outcome leaves the working directory unchanged — but trust may already have been durably recorded when the request carried a valid attestation (a busy rejection or relocation failure after the latch does not unlatch it; the consent was for the directory, not the attempt). Internal failures (e.g. the transcript move failed and was rolled back) arrive as a control_response error instead.',
    ),
)

export const SDKHookCallbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('hook_callback'),
      callback_id: z.string(),
      input: HookInputSchema(),
      tool_use_id: z.string().optional(),
      issued_at: z.number().int().nonnegative().optional(),
      deadline_ms: z.number().int().positive().optional(),
    })
    .describe('Delivers a hook callback with its input data.'),
)

export const SDKControlMcpMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_message'),
      server_name: z.string(),
      message: JSONRPCMessagePlaceholder(),
    })
    .describe('Sends a JSON-RPC message to a specific MCP server.'),
)

export const SDKControlMcpSetServersRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_set_servers'),
      servers: z.record(z.string(), McpServerConfigForProcessTransportSchema()),
    })
    .describe('Replaces the set of dynamically managed MCP servers.'),
)

export const SDKControlMcpSetServersResponseSchema = lazySchema(() =>
  z
    .object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      errors: z.record(z.string(), z.string()),
    })
    .describe(
      'Result of replacing the set of dynamically managed MCP servers.',
    ),
)

export const SDKControlReloadPluginsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('reload_plugins'),
    })
    .describe(
      'Reloads plugins from disk and returns the refreshed session components.',
    ),
)

export const SDKControlReloadPluginsResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      plugins: z.array(
        z.object({
          name: z.string(),
          path: z.string(),
          source: z.string().optional(),
        }),
      ),
      mcpServers: z.array(McpServerStatusSchema()),
      error_count: z.number(),
    })
    .describe(
      'Refreshed commands, agents, plugins, and MCP server status after reload.',
    ),
)

export const SDKControlMcpReconnectRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_reconnect'),
      serverName: z.string(),
    })
    .describe('Reconnects a disconnected or failed MCP server.'),
)

export const SDKControlMcpToggleRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_toggle'),
      serverName: z.string(),
      enabled: z.boolean(),
    })
    .describe('Enables or disables an MCP server.'),
)

/**
 * Official 2.1.x control channel: pin an MCP server to a tighten-only mode
 * (`default` / `auto`) or clear the pin with null. Used by Remote Control /
 * claude-in-chrome set_permission_mode demotion paths.
 */
export const SDKControlSetMcpPermissionModeOverrideRequestSchema = lazySchema(
  () =>
    z
      .object({
        subtype: z.literal('set_mcp_permission_mode_override'),
        serverName: z.string(),
        // null clears the override; string values are validated tighten-only
        // at the handler (WDu) so unknown modes can return a clear error.
        mode: z.string().nullable(),
      })
      .describe(
        "Sets a per-MCP-server permission mode override (tighten-only: 'default', 'auto', or null to clear).",
      ),
)

export const SDKControlStopTaskRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('stop_task'),
      task_id: z.string(),
    })
    .describe('Stops a running task.'),
)

/**
 * Official 2.1.x control: Ctrl+B semantics over stream-json.
 * tool_use_id targets the single task started by that tool_use; omit = all
 * foreground tasks.
 */
export const SDKControlBackgroundTasksRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('background_tasks'),
      tool_use_id: z
        .string()
        .optional()
        .describe(
          'When set, backgrounds only the task whose originating tool_use block has this id. When omitted, backgrounds all foreground tasks (Ctrl+B semantics).',
        ),
    })
    .describe(
      'Backgrounds in-flight foreground tasks (Bash commands and subagents). With tool_use_id, targets the single task started by that tool_use block; without it, backgrounds all foreground tasks — the control-request equivalent of pressing Ctrl+B in the terminal. Each blocking tool call returns immediately with a "running in the background" tool_result and the turn continues; the task keeps running and emits a task_notification when it settles.',
    ),
)

export const SDKControlApplyFlagSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('apply_flag_settings'),
      settings: z.record(z.string(), z.unknown()),
    })
    .describe(
      'Merges the provided settings into the flag settings layer, updating the active configuration.',
    ),
)

export const SDKControlGetSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_settings'),
    })
    .describe(
      'Returns the effective merged settings and the raw per-source settings.',
    ),
)

export const SDKControlRenameSessionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('rename_session'),
      title: z.string(),
      source: z.enum(['remote', 'host']).optional(),
    })
    .describe('Renames the current session.'),
)

export const SDKControlGetSessionCostRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_session_cost') })
    .describe('Returns the running USD cost of this session.'),
)

export const SDKControlListModelsRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('list_models') })
    .describe('Lists models the host can select.'),
)

export const SDKControlGetUsageRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_usage') })
    .describe('Returns the session usage summary.'),
)

export const SDKControlGetBinaryVersionRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_binary_version') })
    .describe('Returns the CLI version string.'),
)

export const SDKControlGetTaskOutputRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_task_output'),
      task_id: z.string(),
      max_bytes: z.number().optional(),
    })
    .describe('Returns the tail of a background task output file.'),
)

export const SDKControlReloadOutputStylesRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('reload_output_styles') })
    .describe('Reloads output styles and returns the available names.'),
)

export const SDKControlReloadSkillsRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('reload_skills') })
    .describe('Reloads skills from disk.'),
)

export const SDKControlFileSuggestionsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('file_suggestions'),
      query: z.string().optional(),
    })
    .describe('Returns file-path suggestions for the host composer.'),
)

export const SDKControlGetPlanRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_plan') })
    .describe('Returns the current plan file, if one exists.'),
)

export const SDKControlGetWorkspaceDiffRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_workspace_diff') })
    .describe('Returns the workspace diff for the remote sidebar.'),
)

export const SDKControlGetHooksListingRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_hooks_listing') })
    .describe('Returns the registered hooks listing.'),
)

export const SDKControlUpdateSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('update_settings'),
      source: z.string(),
      settings: z.record(z.string(), z.unknown()),
    })
    .describe('Writes settings into one source layer.'),
)

export const SDKControlGetMemoryDialogRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_memory_dialog') })
    .describe('Asks for the memory dialog. Not available on this connection.'),
)

export const SDKControlGetSkillsDialogRequestSchema = lazySchema(() =>
  z
    .object({ subtype: z.literal('get_skills_dialog') })
    .describe('Asks for the skills dialog. Not available on this connection.'),
)

export const SDKControlMcpCallRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_call'),
      tool: z.string(),
      arguments: z.record(z.string(), z.unknown()).optional(),
    })
    .describe('Invokes an MCP tool from the host.'),
)

/**
 * densable `Na` — CLI → attached client. `$.prompt.read` in a headless
 * session asks the client that named `ui_prompt_read` on attach.
 */
export const SDKControlUiPromptReadRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('ui_prompt_read'),
      surface: z.string(),
      client_id: z.string(),
    })
    .describe("Reads the attached client's composer draft and cursor."),
)

export const SDKControlUiPromptReadResponseSchema = lazySchema(() =>
  z.object({
    text: z.string(),
    cursor: z.number().int().nonnegative(),
  }),
)

/** densable `ka` — `$.ui.copy` to a remote surface. Answer `{copied}`. */
export const SDKControlUiCopyRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_copy'),
    surface: z.string(),
    client_id: z.string(),
    plugin: z.string(),
    text: z.string(),
  }),
)

/** densable `Ma` — `prompt.fill` to the attached composer. Answer `{filled}`. */
export const SDKControlUiPromptFillRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_prompt_fill'),
    surface: z.string(),
    client_id: z.string(),
    text: z.string(),
    mode: z.enum(['replace', 'append', 'insert']),
    decorations: z.array(z.unknown()).optional(),
  }),
)

/** densable `Pa` — `prompt.suggest`. Answer `{shown}`. */
export const SDKControlUiPromptSuggestRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_prompt_suggest'),
    surface: z.string(),
    client_id: z.string(),
    text: z.string(),
  }),
)

/** densable `Ia` — `ui.selection` asks every attached client. Answer `{text, instance_id}`. */
export const SDKControlUiReadSelectionRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_read_selection'),
    surface: z.string(),
    client_id: z.string(),
  }),
)

/** densable `askOnce` — ask the attached client to announce again. */
export const SDKControlRemoteToolsReannounceRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('remote_tools_reannounce'),
    worker_epoch: z.number().int().positive(),
    deadline_ms: z.number().int().positive(),
  }),
)

/** densable `q` — liveness probe before a stale remote call. */
export const SDKControlRemoteToolsProbeRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('remote_tools_probe'),
    instance_id: z.string(),
    issued_at: z.number().int().nonnegative(),
    deadline_ms: z.number().int().positive(),
  }),
)

/** densable `mqo` — CLI forwards a remote tool call to the announced machine. */
export const SDKControlRemoteToolCallRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('remote_tool_call'),
    instance_id: z.string(),
    host: z.string(),
    name: z.string(),
    input: z.record(z.string(), z.unknown()),
    envelope: z.record(z.string(), z.unknown()),
    tool_use_id: z.string(),
    issued_at: z.number().int().nonnegative(),
    deadline_ms: z.number().int().positive(),
  }),
)

/** densable `hqo` — CLI forwards a plumbing call (`sync_files`). */
export const SDKControlRemotePlumbingCallRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('remote_plumbing_call'),
    instance_id: z.string(),
    host: z.string(),
    name: z.string(),
    args: z.record(z.string(), z.unknown()),
    issued_at: z.number().int().nonnegative(),
    deadline_ms: z.number().int().positive(),
  }),
)

export const SDKControlGetSettingsResponseSchema = lazySchema(() =>
  z
    .object({
      effective: z.record(z.string(), z.unknown()),
      sources: z
        .array(
          z.object({
            source: z.enum([
              'userSettings',
              'projectSettings',
              'localSettings',
              'flagSettings',
              'policySettings',
            ]),
            settings: z.record(z.string(), z.unknown()),
          }),
        )
        .describe(
          'Ordered low-to-high priority — later entries override earlier ones.',
        ),
      applied: z
        .object({
          model: z.string(),
          // String levels only — numeric effort is ant-only and the
          // Zod→proto generator can't emit enum∪number unions.
          effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable(),
          lockedEffortLevel: z
            .enum(['low', 'medium', 'high', 'xhigh', 'max'])
            .optional()
            .describe(
              "@internal The effort level that managed settings lock (lockedEffortLevel), before caps and what the model supports. A client offers no other level. Absent: no lock on this frame's model, or an older CLI.",
            ),
          // densable get_settings.applied.advisor / ultracode (nZn / Dee).
          advisor: z
            .string()
            .nullable()
            .optional()
            .describe(
              'Advisor model that will be attached to API requests, after enablement, allowlist, and pairing validation. Null when none will be attached; absent on workers that predate the field.',
            ),
          ultracode: z
            .boolean()
            .optional()
            .describe(
              'Whether ultracode (top-tier effort plus standing dynamic-workflow orchestration) is active for the session. Set per session via the `ultracode` settings key (--settings or apply_flag_settings).',
            ),
          // Fork extension (densable applied has only model/effort/advisor/
          // ultracode) — lets hosts render the effort slider without a
          // client-side catalog copy. Optional: absent on older workers.
          effortLevels: z
            .array(z.enum(['low', 'medium', 'high', 'xhigh', 'max']))
            .optional()
            .describe(
              'Effort levels the current model supports (capability ladder filtered by org limit). Empty when the model has no effort capability. Fork extension — not present in densable applied.',
            ),
          ultracodeOfferable: z
            .boolean()
            .optional()
            .describe(
              'Whether ultracode can be offered for the current model (workflows feature enabled AND the model has a top-tier wire). Hosts should hide the Ultracode tier when false. Fork extension — not present in densable applied.',
            ),
        })
        .optional()
        .describe(
          'Runtime-resolved values after env overrides, session state, and model-specific defaults are applied. Unlike `effective` (disk merge), these reflect what will actually be sent to the API.',
        ),
      // densable get_settings.errors — non-warning validation failures.
      errors: z
        .array(
          z.object({
            file: z
              .string()
              .optional()
              .describe(
                'Path to the settings file that failed to parse or validate.',
              ),
            path: z
              .string()
              .describe(
                'Dot-notation path to the field with the error, or empty string for whole-file errors.',
              ),
            message: z.string().describe('Human-readable error message.'),
          }),
        )
        .optional()
        .describe(
          'Settings parse and validation errors. When non-empty, the listed files were skipped during the merge — their settings are not reflected in `effective` or `sources`.',
        ),
    })
    .describe(
      'Effective merged settings plus raw per-source settings in merge order.',
    ),
)

export const SDKControlElicitationRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('elicitation'),
      mcp_server_name: z.string(),
      message: z.string(),
      mode: z.enum(['form', 'url']).optional(),
      url: z.string().optional(),
      elicitation_id: z.string().optional(),
      requested_schema: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'Requests the SDK consumer to handle an MCP elicitation (user input request).',
    ),
)

export const SDKControlElicitationResponseSchema = lazySchema(() =>
  z
    .object({
      action: z.enum(['accept', 'decline', 'cancel']),
      content: z.record(z.string(), z.unknown()).optional(),
    })
    .describe('Response from the SDK consumer for an elicitation request.'),
)

/**
 * Official oauth_token_refresh control request — CLI asks SDK host for a
 * fresh OAuth access token after 401 when the host owns refresh.
 * @internal
 */
export const SDKControlOauthTokenRefreshRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('oauth_token_refresh'),
    })
    .describe(
      '@internal Request from the CLI subprocess to the SDK host for a fresh OAuth access token after a 401 with no local refresh token.',
    ),
)

/** Official lSf response: accessToken string | null. */
export const SDKControlOauthTokenRefreshResponseSchema = lazySchema(() =>
  z
    .object({
      accessToken: z.string().nullable(),
    })
    .describe(
      '@internal Fresh OAuth access token returned by the SDK host getOAuthToken callback, or null when the host has no token available.',
    ),
)

/**
 * Official host_auth_token_refresh control request — CLI asks SDK host for a
 * fresh provider auth token after 401 (Cowork 3P / host-managed).
 * @internal
 */
export const SDKControlHostAuthTokenRefreshRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('host_auth_token_refresh'),
    })
    .describe(
      '@internal Request from the CLI subprocess to the SDK host for a fresh provider auth token after a 401 when the host owns the credential (Cowork 3P).',
    ),
)

/** Official uSf response: authToken string | null. */
export const SDKControlHostAuthTokenRefreshResponseSchema = lazySchema(() =>
  z
    .object({
      authToken: z.string().nullable(),
    })
    .describe(
      '@internal Fresh provider auth token returned by the SDK host getHostAuthToken callback, or null when the host has no token available.',
    ),
)

/**
 * Official request_user_dialog control request — CLI parks a host-rendered
 * dialog (refusal_fallback_prompt, etc.) until the SDK consumer answers.
 * @internal
 */
export const SDKControlRequestUserDialogRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('request_user_dialog'),
      dialog_kind: z.string(),
      payload: z.unknown().optional(),
      tool_use_id: z.string().optional(),
    })
    .describe(
      '@internal Request from the CLI to the SDK host to present a user dialog. Host answers with behavior completed|cancelled + optional result.',
    ),
)

/**
 * Official iSf response for request_user_dialog.
 * behavior completed|cancelled; result is dialog-kind-specific opaque payload.
 */
export const SDKControlRequestUserDialogResponseSchema = lazySchema(() =>
  z
    .object({
      behavior: z.enum(['completed', 'cancelled']),
      result: z
        .unknown()
        .optional()
        .describe(
          'Dialog-specific result payload. Opaque to the protocol; the caller and dialog renderer agree on the shape per dialog_kind.',
        ),
    })
    .describe(
      'Response from the SDK consumer for a request_user_dialog request.',
    ),
)

// ============================================================================
// Control Request/Response Wrappers
// ============================================================================

/**
 * densable ofn @177714320 — claim_session control request.
 */
export const SDKControlClaimSessionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('claim_session'),
      cwd: z
        .string()
        .describe(
          "The session's working directory. Tilde-expanded and realpath-canonicalized; treated exactly like the cwd a process is spawned in (no trust prompt, no Cd(...) rule check) — the host chose it, as it chooses a spawn cwd.",
        ),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Per-session environment additions. Only keys on the claim allow-list are accepted (keys the process has already consumed — config dir, base URL, proxy/TLS, provider, telemetry, entrypoint — must be part of the spare's spawn env); any other key rejects the claim and leaves the spare parked.",
        ),
      additional_directories: z
        .array(z.string())
        .optional()
        .describe('Extra directories the session may access, as --add-dir.'),
      permission_mode: z
        .string()
        .optional()
        .describe(
          "Session permission mode, as --permission-mode. Part of the claim (not a follow-up set_permission_mode) so that a mode the process cannot take — bypassPermissions on a spare spawned without --allow-dangerously-skip-permissions, a mode this build does not know, one the claimed directory's settings disable — refuses or fails the claim instead of letting the first turn run under the spare's mode.",
        ),
      system_prompt: z
        .array(z.string())
        .optional()
        .describe('As initialize.systemPrompt.'),
      append_system_prompt: z
        .string()
        .optional()
        .describe('As initialize.appendSystemPrompt.'),
      agents: z
        .record(z.string(), AgentDefinitionSchema())
        .optional()
        .describe('As initialize.agents.'),
      title: z.string().optional().describe('As initialize.title.'),
      sdk_mcp_servers: z
        .array(z.string())
        .optional()
        .describe(
          "The session's final set of in-process SDK MCP server names. Diffed against the set registered while parked: new names are connected, missing ones disconnected. Omitted: the parked set stays.",
        ),
      include_initialize: z
        .boolean()
        .optional()
        .describe(
          'When true the ok response also carries the payload an initialize response would (commands, agents, models, account …) computed for the claimed directory, for hosts that render them.',
        ),
      workspace_trust: z
        .object({
          accepted: z.boolean(),
          directory: z.string(),
        })
        .optional()
        .describe(
          "As initialize.workspaceTrust, for a claimed spare: the host's attestation that the user accepted a trust dialog for the session's folder.",
        ),
    })
    .describe(
      '@internal Binds a parked spare (a process started with --await-claim) to its session.',
    ),
)

export const SDKControlClaimSessionResponseSchema = lazySchema(() =>
  z
    .object({
      status: z.literal('ok'),
      cwd: z.string().optional(),
      session_id: z.string(),
      parked_ms: z.number().optional(),
      sdk_mcp_settled: z.boolean(),
      initialize: z.record(z.string(), z.unknown()).optional(),
      workspace_trust_recorded: z.boolean().optional(),
    })
    .describe(
      '@internal Result of a successful claim_session. Failures arrive as a control_response error whose message starts with a reason token (not_a_spare, already_claimed, busy, turn_started, env_key_not_claimable:<KEY>, cwd_not_found, cwd_not_a_directory, …); the spare stays parked after any of them.',
    ),
)

// ============================================================================
// Official 2.1.331 Cloud / Worker / Handoff / Policy Control Request Schemas
// ============================================================================

export const SDKControlComparisonForkRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('comparison_fork'),
      turn_id: z.string().optional(),
      model: z.string().optional(),
      prompt: z.string().optional(),
    })
    .describe(
      'Forks a comparison response turn with optional turn_id, model, or prompt.',
    ),
)

export const SDKControlWorkerShuttingDownRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('worker_shutting_down'),
      reason: z.string().optional(),
      grace_ms: z.number().int().nonnegative().optional(),
      worker_epoch: z.number().int().nonnegative().optional(),
    })
    .describe('Signals that a multi-tenant worker is shutting down.'),
)

export const SDKControlUpgradeRelayMarkerRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('upgrade_relay_marker'),
      marker: z.string().min(1),
      epoch: z.number().int().nonnegative().optional(),
    })
    .describe(
      'Upgrades the session relay marker for turn handoff coordination.',
    ),
)

export const SDKControlRegisterDeviceHooksRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('register_device_hooks'),
      hooks: z.array(z.record(z.string(), z.unknown())),
      device_id: z.string().optional(),
    })
    .describe('Registers device-level hooks with the session host.'),
)

export const SDKControlUploadDeviceHookTemplateRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('upload_device_hook_template'),
      template_id: z.string().min(1),
      name: z.string().min(1),
      content: z.string(),
    })
    .describe('Uploads a named device hook template.'),
)

export const SDKControlRemoteControlWorkSecretRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('remote_control_work_secret'),
      secret: z.string().min(1),
      expires_at: z.union([z.string(), z.number()]).optional(),
    })
    .describe('Delivers a work secret for remote control sessions.'),
)

export const SDKControlRemoteToolsAnnounceRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('remote_tools_announce'),
      instance_id: z.string().min(1),
      host: z.object({
        name: z.string().min(1),
        epoch: z.string().min(1),
        home_dir: z.string().min(1).max(1024).optional(),
      }),
      tools: z.array(
        z.object({
          name: z.string().min(1),
          protocol_versions: z.array(z.number().int().positive()).optional(),
        }),
      ),
      passthrough: z
        .array(
          z.object({
            name: z.string().min(1),
          }),
        )
        .optional(),
      plumbing: z.array(z.string().min(1)).optional(),
    })
    .describe('Announces remote tools served by a connected host machine.'),
)

export const SDKControlGetStatusRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_status'),
      include_mcp: z.boolean().optional(),
      include_tasks: z.boolean().optional(),
    })
    .describe('Requests live session status metadata.'),
)

export const SDKControlListPermissionRulesRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('list_permission_rules'),
      scope: z.string().optional(),
    })
    .describe('Lists active session permission rules.'),
)

export const SDKControlGetSandboxDialogRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_sandbox_dialog'),
      dialog_kind: z.string().optional(),
    })
    .describe('Requests sandbox configuration dialog state.'),
)

export const SDKControlGetChromeBrowsersRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_chrome_browsers'),
    })
    .describe('Lists connected Chrome browser instances.'),
)

export const SDKControlSelectChromeBrowserRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('select_chrome_browser'),
      device_id: z.string().min(1),
    })
    .describe('Selects the active Chrome browser instance.'),
)

export const SDKControlSetChromeBrowserHintsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_chrome_browser_hints'),
      localDeviceIds: z.array(z.string().min(1)).max(32),
      preferredDeviceId: z.string().min(1).nullable().optional(),
      hostPlatform: z.enum(['darwin', 'win32', 'linux']).optional(),
    })
    .describe('Sets preferred Chrome browser pairing hints.'),
)

export const SDKControlGetChromeDialogRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_chrome_dialog'),
    })
    .describe('Requests Claude in Chrome setup dialog state.'),
)

export const SDKControlListCloudSessionsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('list_cloud_sessions'),
      limit: z.number().int().positive().optional(),
      cursor: z.string().optional(),
    })
    .describe('Lists cloud-hosted sessions.'),
)

export const SDKControlGetCloudSessionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_cloud_session'),
      session_id: z.string().min(1),
    })
    .describe('Retrieves metadata for a specific cloud session.'),
)

export const SDKControlGetCloudSessionTranscriptRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_cloud_session_transcript'),
      session_id: z.string().min(1),
    })
    .describe('Retrieves the transcript for a specific cloud session.'),
)

export const SDKControlUpdateCloudSessionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('update_cloud_session'),
      session_id: z.string().min(1),
      title: z.string().optional(),
      archived: z.boolean().optional(),
    })
    .describe('Updates title or archive state of a cloud session.'),
)

export const SDKControlStartShellTaskRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('start_shell_task'),
      command: z.string().min(1),
      cwd: z.string().optional(),
      background: z.boolean().optional(),
    })
    .describe('Starts a shell task from the control channel.'),
)

export const SDKControlSubmitFeedbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('submit_feedback'),
      rating: z
        .union([z.number(), z.enum(['positive', 'negative'])])
        .optional(),
      comment: z.string().optional(),
      message_id: z.string().optional(),
    })
    .describe('Submits user feedback for a session or message.'),
)

export const SDKControlSubmitSurveyFeedbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('submit_survey_feedback'),
      survey_id: z.string().min(1),
      answers: z.record(z.string(), z.unknown()),
    })
    .describe('Submits structured survey feedback.'),
)

export const SDKControlReloadConnectorsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('reload_connectors'),
      server_names: z.array(z.string()).optional(),
    })
    .describe('Reloads connector MCP servers.'),
)

export const SDKControlPluginInstallRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('plugin_install'),
      plugin: z.string().min(1),
      scope: z.string().optional(),
    })
    .describe('Installs a plugin from the control channel.'),
)

export const SDKControlExportConversationRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('export_conversation'),
      format: z.string().optional(),
      path: z.string().optional(),
    })
    .describe('Exports the active conversation transcript.'),
)

export const SDKControlReadFileRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('read_file'),
      path: z.string().min(1),
      max_bytes: z.number().int().positive().optional(),
      encoding: z.enum(['base64', 'utf-8']).optional(),
    })
    .describe('Reads a workspace file over the control channel.'),
)

export const SDKControlListDirectoryRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('list_directory'),
      path: z.string().min(1),
    })
    .describe('Lists a workspace directory over the control channel.'),
)

export const SDKControlMcpReadResourceRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_read_resource'),
      server: z.string().min(1),
      uri: z.string().min(1),
    })
    .describe('Reads an MCP resource from a named server.'),
)

export const SDKControlSetPromptSuggestionsPausedRequestSchema = lazySchema(
  () =>
    z
      .object({
        subtype: z.literal('set_prompt_suggestions_paused'),
        paused: z.boolean(),
      })
      .describe('Pauses or resumes prompt suggestions.'),
)

export const SDKControlSetHasSubscribersRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_has_subscribers'),
      has_subscribers: z.boolean(),
    })
    .describe('Indicates whether remote subscribers are attached.'),
)

export const SDKControlSetMessageWaitingRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_message_waiting'),
      waiting: z.boolean(),
    })
    .describe('Signals whether a message is waiting for delivery.'),
)

export const SDKControlSetColorRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_color'),
      color: z.string(),
    })
    .describe('Sets the session accent color.'),
)

export const SDKControlDictateRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('dictate'),
      action: z.string().min(1),
    })
    .describe('Controls voice dictation state.'),
)

export const SDKControlDevIntentRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('dev_intent'),
      intent: z.string().min(1),
    })
    .describe('Signals a developer intent hint to the session.'),
)

export const SDKControlLogHostEventsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('log_host_events'),
      events: z.array(z.record(z.string(), z.unknown())),
    })
    .describe('Forwards host telemetry events for logging.'),
)

export const SDKControlTurnHandoffRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('turn_handoff'),
    request_id: z.string().optional(),
    action: z.enum(['export', 'hydrate']).optional(),
    session_id: z.string().optional(),
    shared_message_id: z.string().optional(),
    rewind_request_id: z.string().optional(),
    payload: z.unknown().optional(),
    tool_use_ids: z.array(z.string()).optional(),
    messages: z.array(z.unknown()).optional(),
    stopped: z.boolean().optional(),
    continues: z.boolean().optional(),
    relay_marker: z.unknown().optional(),
    file_names: z.unknown().optional(),
    memory_context: z.unknown().optional(),
  }),
)

export const SDK_EXTENDED_CONTROL_SUBTYPES = [
  'turn_handoff',
  'comparison_fork',
  'worker_shutting_down',
  'upgrade_relay_marker',
  'register_device_hooks',
  'upload_device_hook_template',
  'remote_control_work_secret',
  'remote_tools_announce',
  'get_status',
  'list_permission_rules',
  'get_sandbox_dialog',
  'get_chrome_browsers',
  'select_chrome_browser',
  'set_chrome_browser_hints',
  'get_chrome_dialog',
  'list_cloud_sessions',
  'get_cloud_session',
  'get_cloud_session_transcript',
  'update_cloud_session',
  'start_shell_task',
  'submit_feedback',
  'submit_survey_feedback',
  'reload_connectors',
  'plugin_install',
  'export_conversation',
  'read_file',
  'list_directory',
  'mcp_read_resource',
  'set_prompt_suggestions_paused',
  'set_has_subscribers',
  'set_message_waiting',
  'set_color',
  'dictate',
  'dev_intent',
  'log_host_events',
] as const

export type SDKExtendedControlSubtype =
  (typeof SDK_EXTENDED_CONTROL_SUBTYPES)[number]

export const SDKExtendedControlRequestSchema = lazySchema(() =>
  z.discriminatedUnion('subtype', [
    SDKControlTurnHandoffRequestSchema(),
    SDKControlComparisonForkRequestSchema(),
    SDKControlWorkerShuttingDownRequestSchema(),
    SDKControlUpgradeRelayMarkerRequestSchema(),
    SDKControlRegisterDeviceHooksRequestSchema(),
    SDKControlUploadDeviceHookTemplateRequestSchema(),
    SDKControlRemoteControlWorkSecretRequestSchema(),
    SDKControlRemoteToolsAnnounceRequestSchema(),
    SDKControlGetStatusRequestSchema(),
    SDKControlListPermissionRulesRequestSchema(),
    SDKControlGetSandboxDialogRequestSchema(),
    SDKControlGetChromeBrowsersRequestSchema(),
    SDKControlSelectChromeBrowserRequestSchema(),
    SDKControlSetChromeBrowserHintsRequestSchema(),
    SDKControlGetChromeDialogRequestSchema(),
    SDKControlListCloudSessionsRequestSchema(),
    SDKControlGetCloudSessionRequestSchema(),
    SDKControlGetCloudSessionTranscriptRequestSchema(),
    SDKControlUpdateCloudSessionRequestSchema(),
    SDKControlStartShellTaskRequestSchema(),
    SDKControlSubmitFeedbackRequestSchema(),
    SDKControlSubmitSurveyFeedbackRequestSchema(),
    SDKControlReloadConnectorsRequestSchema(),
    SDKControlPluginInstallRequestSchema(),
    SDKControlExportConversationRequestSchema(),
    SDKControlReadFileRequestSchema(),
    SDKControlListDirectoryRequestSchema(),
    SDKControlMcpReadResourceRequestSchema(),
    SDKControlSetPromptSuggestionsPausedRequestSchema(),
    SDKControlSetHasSubscribersRequestSchema(),
    SDKControlSetMessageWaitingRequestSchema(),
    SDKControlSetColorRequestSchema(),
    SDKControlDictateRequestSchema(),
    SDKControlDevIntentRequestSchema(),
    SDKControlLogHostEventsRequestSchema(),
  ]),
)

// ============================================================================
// Official 2.1.331 Desktop App Multi-Pane `ui_*` Control Request Schemas
// ============================================================================

export const SDKControlUiAttachRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_attach'),
    surface: z.string().optional(),
    client_id: z.string().optional(),
    viewport: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SDKControlUiDetachRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_detach'),
    client_id: z.string().optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiPaneShowRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_pane_show'),
    id: z.string().min(1),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiPaneFocusRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_pane_focus'),
    id: z.string().min(1),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiPanesRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_panes'),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiRenderRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_render'),
    component: z.string().optional(),
    instance_id: z.string().optional(),
    surface: z.string().optional(),
    props: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SDKControlUiToastRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_toast'),
    message: z.string(),
    level: z.enum(['info', 'success', 'warning', 'error']).optional(),
    duration_ms: z.number().int().nonnegative().optional(),
  }),
)

export const SDKControlUiNotifyRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_notify'),
    id: z.string().optional(),
    message: z.string(),
    level: z.enum(['info', 'success', 'warning', 'error']).optional(),
  }),
)

export const SDKControlUiNotifyCancelRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_notify_cancel'),
    id: z.string().min(1),
  }),
)

export const SDKControlUiStatusRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_status'),
    status: z.string().optional(),
    surface: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SDKControlUiInputRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_input'),
    text: z.string(),
    surface: z.string().optional(),
    client_id: z.string().optional(),
  }),
)

export const SDKControlUiPressRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_press'),
    key: z.string(),
    surface: z.string().optional(),
    plugin: z.string().optional(),
    handle: z.string().optional(),
  }),
)

export const SDKControlUiScrollRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_scroll'),
    delta: z.number(),
    surface: z.string().optional(),
    id: z.string().optional(),
  }),
)

export const SDKControlUiSelectRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_select'),
    index: z.number().int().nonnegative().optional(),
    value: z.string().optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiFocusRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_focus'),
    focused: z.boolean(),
    surface: z.string().optional(),
    element: z.string().optional(),
  }),
)

export const SDKControlUiCloseRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_close'),
    id: z.string().optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiInvalidateRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_invalidate'),
    id: z.string().optional(),
    surface: z.string().optional(),
    reason: z.string().optional(),
  }),
)

export const SDKControlUiMessageRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_message'),
    plugin: z.string().optional(),
    component: z.string().optional(),
    data: z.unknown().optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiLogRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_log'),
    message: z.string().optional(),
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SDKControlUiPlacedRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_placed'),
    id: z.string().optional(),
    surface: z.string().optional(),
    bounds: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const SDKControlUiPromptEditRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_prompt_edit'),
    text: z.string().optional(),
    cursor: z.number().int().nonnegative().optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiPromptPaintRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_prompt_paint'),
    surface: z.string().optional(),
    decorations: z.array(z.unknown()).optional(),
  }),
)

export const SDKControlUiPromptAutocompleteRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_prompt_autocomplete'),
    query: z.string().optional(),
    items: z.array(z.unknown()).optional(),
    surface: z.string().optional(),
  }),
)

export const SDKControlUiClientModuleRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_client_module'),
    plugin: z.string().optional(),
    module: z.string().optional(),
  }),
)

export const SDKControlUiClientPressRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_client_press'),
    plugin: z.string().optional(),
    component: z.string().optional(),
    element: z.string().optional(),
    event: z.unknown().optional(),
  }),
)

export const SDKControlUiClientFaultRequestSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('ui_client_fault'),
    plugin: z.string().optional(),
    component: z.string().optional(),
    phase: z.string().optional(),
    reason: z.string().optional(),
  }),
)

export const DESKTOP_UI_CONTROL_SUBTYPES = [
  'ui_attach',
  'ui_detach',
  'ui_pane_show',
  'ui_pane_focus',
  'ui_panes',
  'ui_render',
  'ui_toast',
  'ui_notify',
  'ui_notify_cancel',
  'ui_status',
  'ui_input',
  'ui_press',
  'ui_scroll',
  'ui_select',
  'ui_focus',
  'ui_close',
  'ui_invalidate',
  'ui_message',
  'ui_log',
  'ui_placed',
  'ui_prompt_edit',
  'ui_prompt_paint',
  'ui_prompt_autocomplete',
  'ui_client_module',
  'ui_client_press',
  'ui_client_fault',
] as const

export type DesktopUiControlSubtype =
  (typeof DESKTOP_UI_CONTROL_SUBTYPES)[number]

const DESKTOP_UI_CONTROL_SUBTYPE_SET: ReadonlySet<string> = new Set(
  DESKTOP_UI_CONTROL_SUBTYPES,
)

export function isDesktopUiControlSubtype(
  subtype: string,
): subtype is DesktopUiControlSubtype {
  return DESKTOP_UI_CONTROL_SUBTYPE_SET.has(subtype)
}

export const DesktopUiControlRequestSchema = lazySchema(() =>
  z.discriminatedUnion('subtype', [
    SDKControlUiAttachRequestSchema(),
    SDKControlUiDetachRequestSchema(),
    SDKControlUiPaneShowRequestSchema(),
    SDKControlUiPaneFocusRequestSchema(),
    SDKControlUiPanesRequestSchema(),
    SDKControlUiRenderRequestSchema(),
    SDKControlUiToastRequestSchema(),
    SDKControlUiNotifyRequestSchema(),
    SDKControlUiNotifyCancelRequestSchema(),
    SDKControlUiStatusRequestSchema(),
    SDKControlUiInputRequestSchema(),
    SDKControlUiPressRequestSchema(),
    SDKControlUiScrollRequestSchema(),
    SDKControlUiSelectRequestSchema(),
    SDKControlUiFocusRequestSchema(),
    SDKControlUiCloseRequestSchema(),
    SDKControlUiInvalidateRequestSchema(),
    SDKControlUiMessageRequestSchema(),
    SDKControlUiLogRequestSchema(),
    SDKControlUiPlacedRequestSchema(),
    SDKControlUiPromptEditRequestSchema(),
    SDKControlUiPromptPaintRequestSchema(),
    SDKControlUiPromptAutocompleteRequestSchema(),
    SDKControlUiClientModuleRequestSchema(),
    SDKControlUiClientPressRequestSchema(),
    SDKControlUiClientFaultRequestSchema(),
  ]),
)

export const SDKControlRequestInnerSchema = lazySchema(() =>
  z.union([
    SDKControlInterruptRequestSchema(),
    SDKControlPermissionRequestSchema(),
    SDKControlInitializeRequestSchema(),
    SDKControlSetPermissionModeRequestSchema(),
    SDKControlSetModelRequestSchema(),
    SDKControlSetMaxThinkingTokensRequestSchema(),
    SDKControlMcpStatusRequestSchema(),
    SDKControlGetContextUsageRequestSchema(),
    SDKHookCallbackRequestSchema(),
    SDKControlMcpMessageRequestSchema(),
    SDKControlRewindFilesRequestSchema(),
    SDKControlCancelAsyncMessageRequestSchema(),
    SDKControlSeedReadStateRequestSchema(),
    SDKControlRegisterRepoRootRequestSchema(),
    SDKControlSetCwdRequestSchema(),
    SDKControlClaimSessionRequestSchema(),
    SDKControlMcpSetServersRequestSchema(),
    SDKControlReloadPluginsRequestSchema(),
    SDKControlMcpReconnectRequestSchema(),
    SDKControlMcpToggleRequestSchema(),
    SDKControlSetMcpPermissionModeOverrideRequestSchema(),
    SDKControlStopTaskRequestSchema(),
    SDKControlBackgroundTasksRequestSchema(),
    SDKControlApplyFlagSettingsRequestSchema(),
    SDKControlGetSettingsRequestSchema(),
    SDKControlRenameSessionRequestSchema(),
    SDKControlGetSessionCostRequestSchema(),
    SDKControlListModelsRequestSchema(),
    SDKControlGetUsageRequestSchema(),
    SDKControlGetBinaryVersionRequestSchema(),
    SDKControlGetTaskOutputRequestSchema(),
    SDKControlReloadOutputStylesRequestSchema(),
    SDKControlReloadSkillsRequestSchema(),
    SDKControlFileSuggestionsRequestSchema(),
    SDKControlGetPlanRequestSchema(),
    SDKControlGetWorkspaceDiffRequestSchema(),
    SDKControlGetHooksListingRequestSchema(),
    SDKControlUpdateSettingsRequestSchema(),
    SDKControlGetMemoryDialogRequestSchema(),
    SDKControlGetSkillsDialogRequestSchema(),
    SDKControlMcpCallRequestSchema(),
    SDKControlUiPromptReadRequestSchema(),
    SDKControlUiCopyRequestSchema(),
    SDKControlUiPromptFillRequestSchema(),
    SDKControlUiPromptSuggestRequestSchema(),
    SDKControlUiReadSelectionRequestSchema(),
    SDKControlRemoteToolCallRequestSchema(),
    SDKControlRemotePlumbingCallRequestSchema(),
    SDKControlRemoteToolsProbeRequestSchema(),
    SDKControlRemoteToolsReannounceRequestSchema(),
    SDKControlElicitationRequestSchema(),
    SDKControlOauthTokenRefreshRequestSchema(),
    SDKControlHostAuthTokenRefreshRequestSchema(),
    SDKControlRequestUserDialogRequestSchema(),
    SDKExtendedControlRequestSchema(),
    DesktopUiControlRequestSchema(),
  ]),
)

export const SDKControlRequestSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_request'),
    request_id: z.string(),
    request: SDKControlRequestInnerSchema(),
  }),
)

export const ControlResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('success'),
    request_id: z.string(),
    response: z.record(z.string(), z.unknown()).optional(),
    // densable 2.1.214: prompt redelivery fields also on success responses
    // (sibling of error schema; RemoteSessionManager may re-arm dialogs).
    pending_permission_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
    pending_user_dialog_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
  }),
)

export const ControlErrorResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('error'),
    request_id: z.string(),
    error: z.string(),
    pending_permission_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
    /** Official pending_user_dialog_requests redelivery on initialize error. */
    pending_user_dialog_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
  }),
)

export const SDKControlResponseSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_response'),
    response: z.union([ControlResponseSchema(), ControlErrorResponseSchema()]),
  }),
)

export const SDKControlCancelRequestSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('control_cancel_request'),
      request_id: z.string(),
    })
    .describe('Cancels a currently open control request.'),
)

export const SDKKeepAliveMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('keep_alive'),
    })
    .describe('Keep-alive message to maintain WebSocket connection.'),
)

export const SDKUpdateEnvironmentVariablesMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('update_environment_variables'),
      variables: z.record(z.string(), z.string()),
    })
    .describe('Updates environment variables at runtime.'),
)

// ============================================================================
// Aggregate Message Types
// ============================================================================

export const StdoutMessageSchema = lazySchema(() =>
  z.union([
    SDKMessageSchema(),
    SDKStreamlinedTextMessageSchema(),
    SDKStreamlinedToolUseSummaryMessageSchema(),
    SDKPostTurnSummaryMessageSchema(),
    SDKControlResponseSchema(),
    SDKControlRequestSchema(),
    SDKControlCancelRequestSchema(),
    SDKKeepAliveMessageSchema(),
    SDKTranscriptMirrorMessageSchema(),
  ]),
)

export const StdinMessageSchema = lazySchema(() =>
  z.union([
    SDKUserMessageSchema(),
    SDKControlRequestSchema(),
    SDKControlResponseSchema(),
    SDKKeepAliveMessageSchema(),
    SDKUpdateEnvironmentVariablesMessageSchema(),
  ]),
)
