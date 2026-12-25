import { z } from 'zod/v4'
import { lazySchema } from 'src/utils/lazySchema.js'

export type { BashProgress } from 'src/types/tools.js'

/**
 * Full input type for BashTool (always includes optional `run_in_background`
 * and internal `_simulatedSedEdit` even when omitted from the model-facing schema).
 */
export type BashToolInput = {
  command: string
  timeout?: number
  description?: string
  run_in_background?: boolean
  dangerouslyDisableSandbox?: boolean
  _simulatedSedEdit?: {
    filePath: string
    newContent: string
  }
}

export const outputSchema = lazySchema(() =>
  z.object({
    stdout: z.string().describe('The standard output of the command'),
    stderr: z.string().describe('The standard error output of the command'),
    rawOutputPath: z
      .string()
      .optional()
      .describe('Path to raw output file for large MCP tool outputs'),
    interrupted: z.boolean().describe('Whether the command was interrupted'),
    isImage: z
      .boolean()
      .optional()
      .describe('Flag to indicate if stdout contains image data'),
    backgroundTaskId: z
      .string()
      .optional()
      .describe(
        'ID of the background task if command is running in background',
      ),
    backgroundedByUser: z
      .boolean()
      .optional()
      .describe(
        'True if the user manually backgrounded the command with Ctrl+B',
      ),
    assistantAutoBackgrounded: z
      .boolean()
      .optional()
      .describe(
        'True if assistant-mode auto-backgrounded a long-running blocking command',
      ),
    backgroundedToDeliverMessage: z.boolean().optional(),
    backgroundedByTurnAbort: z.boolean().optional(),
    timedOutAfterMs: z.number().optional(),
    backgroundCwdHint: z
      .string()
      .optional()
      .describe(
        'Model-facing note that the session cwd was not changed by a backgrounded command containing a directory-change builtin (cd/pushd/popd/chdir)',
      ),
    backgroundEndsWithFinalResponse: z
      .literal(true)
      .optional()
      .describe(
        'True when this backgrounded command is owned by a synchronous subagent and is therefore terminated when that agent gives its final response; absent when the command survives (main loop, async subagents)',
      ),
    dangerouslyDisableSandbox: z
      .boolean()
      .optional()
      .describe('Flag to indicate if sandbox mode was overridden'),
    returnCodeInterpretation: z
      .string()
      .optional()
      .describe(
        'Semantic interpretation for non-error exit codes with special meaning',
      ),
    noOutputExpected: z
      .boolean()
      .optional()
      .describe(
        'Whether the command is expected to produce no output on success',
      ),
    structuredContent: z
      .array(z.any())
      .optional()
      .describe('Structured content blocks'),
    persistedOutputPath: z
      .string()
      .optional()
      .describe(
        'Path to the persisted full output in tool-results dir (set when output is too large for inline)',
      ),
    persistedOutputSize: z
      .number()
      .optional()
      .describe(
        'Total size of the output in bytes (set when output is too large for inline)',
      ),
    outputTruncatedNotSaved: z
      .boolean()
      .optional()
      .describe(
        'True when long command output was truncated and could not be persisted to disk',
      ),
    bashEditDiff: z
      .object({
        files: z.array(
          z.object({
            filePath: z.string(),
            hunks: z.array(
              z.object({
                oldStart: z.number(),
                oldLines: z.number(),
                newStart: z.number(),
                newLines: z.number(),
                lines: z.array(z.string()),
              }),
            ),
            created: z.boolean().optional(),
            deleted: z.boolean().optional(),
          }),
        ),
        moreFiles: z.number(),
        changedFiles: z
          .array(z.string())
          .optional()
          .describe(
            'Absolute paths of every changed file known, shown or not, at most 200; for PostToolUse Bash hooks',
          ),
        skipped: z.boolean().optional(),
        unavailable: z.boolean().optional(),
        shared: z.boolean().optional(),
      })
      .optional()
      .describe(
        'Diff of files a Bash command changed (PostToolUse hooks get changedFiles). Not always shown to the model.',
      ),
    hiddenRunFailure: z
      .enum(['tests', 'other'])
      .optional()
      .describe(
        'Set when a piped test/build run failed even though the downstream pipe exited 0',
      ),
  }),
)

export type OutputSchema = ReturnType<typeof outputSchema>
export type Out = z.infer<OutputSchema>
