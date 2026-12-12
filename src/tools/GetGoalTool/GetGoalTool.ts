/**
 * Official 2.1.337 GetGoalTool (`chunk-ye0bdrdy.js` & `chunk-5f84e7ty.js`).
 *
 * Reads the current session goal (`AppState.activeGoal`) and the evaluator's
 * last reason it isn't met.
 */

import { z } from 'zod/v4'
import {
  buildTool,
  type ToolDef,
  type ToolDeps,
  type ToolResultBlockParam,
} from 'src/Tool.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { SET_GOAL_TOOL_NAME } from '../ProposeGoalTool/constants.js'
import { isProposeGoalEnabled } from '../ProposeGoalTool/proposeGoalGate.js'

export const GET_GOAL_TOOL_NAME = 'GetGoal'

const GET_GOAL_WHEN_TO_USE = `Read the session goal, the stop check set by /goal or ${SET_GOAL_TOOL_NAME}, and the evaluator's last reason it isn't met`

const GET_GOAL_DESCRIPTION =
  "Read the /goal stop check's condition and the evaluator's last reason it isn't met"

const GET_GOAL_PROMPT =
  "Read the session goal — the stop check that keeps you working until a separate evaluator confirms its condition is met — and the evaluator's last reason it isn't met. Says so when no goal is active. Use this when you have lost track of the goal, for example after the conversation was summarized."

const inputSchema = lazySchema(() => z.strictObject({}))
type InputSchema = ReturnType<typeof inputSchema>
export type GetGoalInput = z.infer<InputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    condition: z
      .string()
      .nullable()
      .describe('The goal condition, or null when no goal is active'),
    lastReason: z
      .string()
      .optional()
      .describe("The evaluator's last reason the goal isn't met"),
    paused: z
      .boolean()
      .optional()
      .describe("Whether the goal is paused until the user's next message"),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type GetGoalOutput = z.infer<OutputSchema>

type ActiveGoalWithPaused = NonNullable<ReturnType<ToolDeps['activeGoal']>> & {
  paused?: unknown
}

export const GetGoalTool = buildTool({
  name: GET_GOAL_TOOL_NAME,
  backgrounding: 'never',
  maxResultSizeChars: 100_000,
  searchHint: 'read the current session goal and its last check (get_goal)',
  shouldDefer: true,

  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },

  async description() {
    return GET_GOAL_DESCRIPTION
  },
  async prompt() {
    return GET_GOAL_PROMPT
  },

  isEnabled() {
    return isProposeGoalEnabled()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },

  toAutoClassifierInput() {
    return ''
  },
  renderToolUseMessage() {
    return 'Read the session goal'
  },

  mapToolResultToToolResultBlockParam(
    output: GetGoalOutput,
    toolUseID: string,
  ): ToolResultBlockParam {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content:
        output.condition === null
          ? `No goal set with /goal or ${SET_GOAL_TOOL_NAME} is active.`
          : `Session goal: ${output.condition}${
              output.paused === true
                ? "\nIt is paused until the user's next message."
                : ''
            }${
              output.lastReason === undefined
                ? ''
                : `\nThe evaluator's last reason it isn't met: ${output.lastReason}`
            }`,
    }
  },

  create(deps: ToolDeps) {
    return {
      async call() {
        const goal = deps.activeGoal() as ActiveGoalWithPaused | undefined
        return {
          data: {
            condition: goal?.condition ?? null,
            ...(goal?.lastReason !== undefined && {
              lastReason: goal.lastReason,
            }),
            ...(Boolean(goal?.paused) && { paused: true }),
          },
        }
      },
    }
  },
} satisfies ToolDef<InputSchema, GetGoalOutput>)

export { GET_GOAL_WHEN_TO_USE }
