/**
 * Runtime Zod validation schemas for hook JSON output and prompt elicitation.
 *
 * Extracted from `src/types/hooks.ts` so `src/types/` stays pure (zero runtime
 * value imports from `src/utils/` or `src/entrypoints/`).
 */
import { z } from 'zod/v4'
import type { PromptRequest } from '../../types/hooks.js'
import { lazySchema } from '../lazySchema.js'
import { permissionUpdateSchema } from '../permissions/PermissionUpdateSchema.js'

// Prompt elicitation protocol schema. The `prompt` key acts as discriminator
// (mirroring the {async:true} pattern), with the id as its value.
export const promptRequestSchema = lazySchema(() =>
  z.object({
    prompt: z.string(), // request id
    message: z.string(),
    options: z.array(
      z.object({
        key: z.string(),
        label: z.string(),
        description: z.string().optional(),
      }),
    ),
  }),
)

type AssertEqual<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false
type AssertTrue<T extends true> = T
// Compile-time bidirectional equivalence guard between `PromptRequest` (in
// `src/types/hooks.ts`) and `promptRequestSchema` so they can never drift.
type _AssertPromptRequestSchemaSync = AssertTrue<
  AssertEqual<PromptRequest, z.infer<ReturnType<typeof promptRequestSchema>>>
>

// Sync hook response schema
export const syncHookResponseSchema = lazySchema(() =>
  z.object({
    continue: z
      .boolean()
      .describe('Whether Claude should continue after hook (default: true)')
      .optional(),
    suppressOutput: z
      .boolean()
      .describe('Hide stdout from transcript (default: false)')
      .optional(),
    stopReason: z
      .string()
      .describe('Message shown when continue is false')
      .optional(),
    decision: z.enum(['approve', 'block']).optional(),
    reason: z.string().describe('Explanation for the decision').optional(),
    systemMessage: z
      .string()
      .describe('Warning message shown to the user')
      .optional(),
    terminalSequence: z
      .string()
      .describe(
        'A terminal escape sequence (e.g. OSC 9 / OSC 777 desktop-notification) for Claude Code to emit on your behalf. Only notification/title OSCs (0, 1, 2, 9, 99, 777) and BEL are permitted; anything else is dropped.',
      )
      .optional(),
    hookSpecificOutput: z
      .union([
        z.object({
          hookEventName: z.literal('PreToolUse'),
          // Official 2.1.239: permissionDecision includes print-only `defer`
          permissionDecision: z
            .enum(['allow', 'deny', 'ask', 'defer'])
            .optional(),
          permissionDecisionReason: z.string().optional(),
          updatedInput: z.record(z.string(), z.unknown()).optional(),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('UserPromptSubmit'),
          additionalContext: z.string().optional(),
          // Official 2.1.x: hooks can set the session title from UPS
          sessionTitle: z.string().optional(),
          // Official: when decision is "block", omit original prompt from the block message
          suppressOriginalPrompt: z
            .boolean()
            .optional()
            .describe(
              'When decision is "block", omit the original prompt from the block message',
            ),
        }),
        // densable 2.1.289 NK — UserPromptExpansion (Ze)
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
        z.object({
          hookEventName: z.literal('SessionStart'),
          additionalContext: z.string().optional(),
          initialUserMessage: z.string().optional(),
          // Official 2.1.x: set session title from SessionStart
          sessionTitle: z.string().describe('Set the session title').optional(),
          watchPaths: z
            .array(z.string())
            .describe('Absolute paths to watch for FileChanged hooks')
            .optional(),
          // Official 2.1.x: re-scan skills after SessionStart so hooks can install skills
          reloadSkills: z
            .boolean()
            .describe(
              'Re-scan skill and command directories after SessionStart hooks complete, so skills installed by the hook are available in the same session',
            )
            .optional(),
        }),
        z.object({
          hookEventName: z.literal('Setup'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('PreModelSwitch'),
          permissionDecision: z.enum(['allow', 'deny', 'ask']).optional(),
          permissionDecisionReason: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('PostModelSwitch'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('SubagentStart'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('PostToolUse'),
          additionalContext: z.string().optional(),
          classifierContext: z.string().optional(),
          updatedToolOutput: z.unknown().optional(),
          updatedMCPToolOutput: z
            .unknown()
            .describe('Updates the output for MCP tools')
            .optional(),
        }),
        z.object({
          hookEventName: z.literal('PostToolUseFailure'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('PostToolBatch'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('Stop'),
          additionalContext: z
            .string()
            .optional()
            .describe(
              'Feedback for the model; the conversation continues so the model can act on it',
            ),
        }),
        z.object({
          hookEventName: z.literal('SubagentStop'),
          additionalContext: z
            .string()
            .optional()
            .describe(
              'Feedback for the model; the conversation continues so the model can act on it',
            ),
        }),
        z.object({
          hookEventName: z.literal('PermissionDenied'),
          retry: z.boolean().optional(),
        }),
        z.object({
          hookEventName: z.literal('Notification'),
          additionalContext: z.string().optional(),
        }),
        z.object({
          hookEventName: z.literal('PermissionRequest'),
          decision: z.union([
            z.object({
              behavior: z.literal('allow'),
              updatedInput: z.record(z.string(), z.unknown()).optional(),
              updatedPermissions: z.array(permissionUpdateSchema()).optional(),
            }),
            z.object({
              behavior: z.literal('deny'),
              message: z.string().optional(),
              interrupt: z.boolean().optional(),
            }),
          ]),
        }),
        z.object({
          hookEventName: z.literal('Elicitation'),
          action: z.enum(['accept', 'decline', 'cancel']).optional(),
          content: z.record(z.string(), z.unknown()).optional(),
        }),
        z.object({
          hookEventName: z.literal('ElicitationResult'),
          action: z.enum(['accept', 'decline', 'cancel']).optional(),
          content: z.record(z.string(), z.unknown()).optional(),
        }),
        z.object({
          hookEventName: z.literal('CwdChanged'),
          watchPaths: z
            .array(z.string())
            .describe('Absolute paths to watch for FileChanged hooks')
            .optional(),
        }),
        z.object({
          hookEventName: z.literal('FileChanged'),
          watchPaths: z
            .array(z.string())
            .describe('Absolute paths to watch for FileChanged hooks')
            .optional(),
        }),
        z.object({
          hookEventName: z.literal('WorktreeCreate'),
          worktreePath: z.string(),
        }),
        z.object({
          hookEventName: z.literal('MessageDisplay'),
          displayContent: z
            .string()
            .optional()
            .describe(
              'Text displayed in place of the delta. Omit (or return the delta unchanged) to display the original.',
            ),
        }),
        z.object({
          hookEventName: z.literal('PreSkillShellCommand'),
          permissionDecision: z
            .enum(['allow', 'deny', 'ask', 'defer'])
            .optional(),
          permissionDecisionReason: z.string().optional(),
          updatedInput: z.record(z.string(), z.unknown()).optional(),
        }),
      ])
      .optional(),
  }),
)

// Zod schema for hook JSON output validation
export const hookJSONOutputSchema = lazySchema(() => {
  // Async hook response schema
  const asyncHookResponseSchema = z.object({
    async: z.literal(true),
    asyncTimeout: z.number().optional(),
  })
  return z.union([asyncHookResponseSchema, syncHookResponseSchema()])
})

/** Official 2.1.335 #11 (`chunk-fhg842zg.js@46799`): Interrupt hook input schema. */
export const interruptHookInputSchema = lazySchema(() =>
  z.object({
    session_id: z.string(),
    transcript_path: z.string(),
    cwd: z.string(),
    permission_mode: z.string().optional(),
    agent_id: z.string().optional(),
    agent_type: z.string().optional(),
    hook_event_name: z.literal('Interrupt'),
    source: z.enum(['user', 'session', 'system']),
    reason: z.enum(['stop', 'permission_denied', 'rewind', 'other']),
    via: z.enum(['terminal', 'client']).optional(),
  }),
)

/** Official 2.1.337 #311 (`chunk-fhg842zg.js@36576`): MCP server metadata on tool hook inputs. */
export const mcpServerHookMetadataSchema = lazySchema(() =>
  z.object({
    name: z.string(),
    source: z.string(),
    built_in: z.literal(true).optional(),
  }),
)
