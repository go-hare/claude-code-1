/**
 * densable `otp` / ScheduleWakeup (SEA 2.1.221) — 1:1 product tool.
 *
 * Always registered in the base tools pool (no isEnabled). Call-time gate is
 * densable `jKe` (248 always-on); TX never-defers when jKe is on.
 * Runtime: QKu / JKu / $$t via src/utils/loopDynamic.ts.
 */

import { z } from 'zod/v4'
import {
  getLoopChainStartedAt,
  getLoopTickInFlightPrompt,
} from 'src/bootstrap/state.js'
import type { CanUseToolFn } from 'src/hooks/useCanUseTool.js'
import {
  buildTool,
  resolveToolUseContext,
  type ToolCallExecutionOptions,
  type ToolCallProgress,
  type ToolDef,
  type ToolProgressData,
  type ToolResult,
  type ToolResultBlockParam,
  type ToolUseContext,
} from 'src/Tool.js'
import type { AssistantMessage } from 'src/types/message.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import {
  isKairosLoopDynamicEnabled,
  isLoopNoopFoldEnabled,
  isLoopStartedInSession,
  markLoopEnded,
  scheduleModelWakeup,
  stopDynamicLoop,
} from 'src/utils/loopDynamic.js'
import { isLoopDefaultSentinel } from 'src/utils/loopFire.js'
import {
  firstPartyNameToCanonical,
  getMainLoopModel,
} from 'src/utils/model/model.js'
import { modelHasCatalogCapability } from 'src/utils/model/modelCatalogCapabilities.js'
import {
  type PendingWakeupRecord,
  writePendingWakeup,
} from 'src/utils/orphanCronResume.js'
import { semanticNumber } from 'src/utils/semanticNumber.js'
import { getBootstrapSession, RootSessionSlot } from 'src/utils/sessionHost.js'
import { getBgJobDirectory } from 'src/utils/sessionNameJobSidecar.js'
import { BRIEF_TOOL_NAME } from '../BriefTool/prompt.js'
import {
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
} from '../ScheduleCronTool/prompt.js'
import { TASK_STOP_TOOL_NAME } from '../TaskStopTool/prompt.js'
import {
  AUTONOMOUS_LOOP_DYNAMIC_SENTINEL,
  AUTONOMOUS_LOOP_SENTINEL,
  SCHEDULE_WAKEUP_DESCRIPTION,
  SCHEDULE_WAKEUP_TOOL_NAME,
} from './constants.js'

function getPromptHelpers(): typeof import('./prompt.js') {
  return require('./prompt.js') as typeof import('./prompt.js')
}

/** densable `Tw` — Monitor tool wire name (no shared constant export). */
const MONITOR_TOOL_NAME = 'Monitor'

type ArmedWakeupMeta = {
  scheduledFor: number
  chainStartedAt: number
  persisted: boolean
}

type ScheduleWakeupSessionState = {
  lastArmedWakeupMeta: ArmedWakeupMeta | undefined
}

const fallbackWakeupSession: { readonly root: object } = {
  get root() {
    return fallbackWakeupSession
  },
}

function getActiveWakeupSession(explicitSession?: { readonly root: object }): {
  readonly root: object
} {
  if (
    explicitSession !== undefined &&
    explicitSession !== null &&
    typeof explicitSession === 'object' &&
    explicitSession.root !== null &&
    typeof explicitSession.root === 'object'
  ) {
    return explicitSession
  }
  try {
    const session = getBootstrapSession()
    if (
      session !== null &&
      typeof session === 'object' &&
      session.root !== null &&
      typeof session.root === 'object'
    ) {
      return session
    }
  } catch {
    // Fall back when sessionHost is mocked in tests
  }
  return fallbackWakeupSession
}

const scheduleWakeupSessionSlot =
  new RootSessionSlot<ScheduleWakeupSessionState>(() => ({
    lastArmedWakeupMeta: undefined,
  }))

function getScheduleWakeupSessionState(session?: {
  readonly root: object
}): ScheduleWakeupSessionState {
  return scheduleWakeupSessionSlot.of(getActiveWakeupSession(session))
}

function resolveWakeupToolUseId(
  context?: { toolUseId?: string },
  parentMessage?: { message?: { content?: unknown } },
): string | undefined {
  if (typeof context?.toolUseId === 'string' && context.toolUseId.length > 0) {
    return context.toolUseId
  }
  const content = parentMessage?.message?.content
  if (Array.isArray(content)) {
    for (let i = content.length - 1; i >= 0; i--) {
      const block = content[i]
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_use' &&
        (block as { name?: unknown }).name === SCHEDULE_WAKEUP_TOOL_NAME &&
        typeof (block as { id?: unknown }).id === 'string'
      ) {
        return (block as { id: string }).id
      }
    }
  }
  return undefined
}

async function persistPendingWakeupBestEffort(
  record: PendingWakeupRecord | undefined,
): Promise<void> {
  const jobDir = getBgJobDirectory()
  if (!jobDir) return
  try {
    await writePendingWakeup(jobDir, record)
  } catch {
    // Best-effort persistence (matches official EWn ENOENT/write handling).
  }
}

/**
 * Clear `.pending-wakeup` when a scheduled wakeup fires or is cancelled outside
 * `ScheduleWakeupTool.call`.
 */
export async function clearPendingWakeupOnFire(): Promise<void> {
  getScheduleWakeupSessionState().lastArmedWakeupMeta = undefined
  await persistPendingWakeupBestEffort(undefined)
}

function hasFable5Mitigations(canonical: string, raw?: string): boolean {
  const cap =
    modelHasCatalogCapability(canonical, 'fable_5_mitigations') ??
    (raw !== undefined
      ? modelHasCatalogCapability(raw, 'fable_5_mitigations')
      : undefined)
  if (cap !== undefined) return cap
  if (canonical === 'claude-mythos-5') return true
  return false
}

/** densable `fMr` — unnamed plugin subagent cannot schedule work after Stop. */
export const UNNAMED_PLUGIN_SCHEDULE_REFUSAL =
  'A plugin started or resumed this subagent, or the one that spawned it, and that plugin is not known in this session. It cannot schedule work: nothing would hold that work after a Stop.'

/**
 * Gold 2.1.325 `Sre(context)`: true when an unnamed plugin started/resumed
 * this subagent (no `hookCaller`, `pluginUnnamed === true`) and non-builtin
 * function-hook modules are loaded.
 */
export function isUnnamedPluginScheduleRefused(
  context:
    | {
        hookCaller?: string
        pluginUnnamed?: boolean
      }
    | undefined,
): boolean {
  if (
    !context ||
    context.hookCaller !== undefined ||
    context.pluginUnnamed !== true
  ) {
    return false
  }
  try {
    const { getLoadedFunctionHooksModules } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('src/utils/plugins/functionHooksModules.js') as typeof import('src/utils/plugins/functionHooksModules.js')
    const mods = getLoadedFunctionHooksModules()
    return mods.some(
      mod =>
        mod.tier !== 'builtin' && mod.tier !== 'prepend' && mod.tier !== 'core',
    )
  } catch {
    return false
  }
}

/** densable `H3o` */
export class ScheduleWakeupInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScheduleWakeupInputError'
  }
}

/** densable `QYs` — `noop` always optional on the wire schema.
 * densable sticky-gated the field on first resolve via Cfr; that poisons
 * suites when GrowthBook defaults ON before this module warms. Call/prompt
 * still gate on live `isLoopNoopFoldEnabled()` (Cfr). */
const inputSchema = lazySchema(() =>
  z.strictObject({
    delaySeconds: semanticNumber(z.number().optional()).describe(
      'Seconds from now to wake up. Clamped to [60, 3600] by the runtime. Required unless `stop` is true.',
    ),
    reason: z
      .string()
      .optional()
      .describe(
        'One short sentence explaining the chosen delay. Goes to telemetry and is shown to the user. Be specific. Required unless `stop` is true.',
      ),
    prompt: z
      .string()
      .optional()
      .describe(
        `The /loop input to fire on wake-up. Pass the same /loop input verbatim each turn so the next firing re-enters the skill and continues the loop. For autonomous /loop (no user prompt), pass the literal sentinel \`${AUTONOMOUS_LOOP_DYNAMIC_SENTINEL}\` instead (the dynamic-pacing variant, not the CronCreate-mode \`${AUTONOMOUS_LOOP_SENTINEL}\`). Required unless \`stop\` is true.`,
      ),
    stop: z
      .boolean()
      .optional()
      .describe(
        'Set to true to end the dynamic loop immediately instead of scheduling another wakeup. When true, all other fields are ignored and no further wakeups fire.',
      ),
    noop: z
      .boolean()
      .optional()
      .describe(
        "true = nothing changed (you checked and there is nothing to report). false = something happened worth keeping (edited a file, posted a message, advanced state, surfaced a finding). Consecutive noop:true ticks are collapsed in the user's terminal view and tracked as a streak. Required unless `stop` is true.",
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>
type ScheduleWakeupInput = z.infer<InputSchema>

/** densable `Q9y` */
const outputSchema = lazySchema(() =>
  z.object({
    scheduledFor: z
      .number()
      .describe('Epoch ms timestamp when the next wakeup will fire'),
    clampedDelaySeconds: z
      .number()
      .describe('Actual delay used after clamping to runtime bounds'),
    wasClamped: z
      .boolean()
      .describe('True if the requested delaySeconds was outside [60, 3600]'),
    stopped: z
      .boolean()
      .optional()
      .describe('True when the model ended the loop via `stop: true`'),
    cancelledWakeups: z
      .number()
      .optional()
      .describe(
        'How many pending dynamic-loop wakeups stop:true cancelled. 0 means nothing was pending — a recurring /loop cron is not cancelled by stop:true.',
      ),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type ScheduleWakeupOutput = z.infer<OutputSchema>

type ScheduleWakeupLegacyContext =
  | ToolUseContext
  | {
      hookCaller?: string
      pluginUnnamed?: boolean
      toolUseId?: string
    }

const builtScheduleWakeupTool = buildTool({
  name: SCHEDULE_WAKEUP_TOOL_NAME,
  // densable searchHint via EU / CronDelete
  searchHint: `self-pace the dynamic /loop: pick a delay before the next tick, or stop/end/cancel the dynamic loop with stop:true (a fixed-interval /loop is a recurring cron — cancel it with ${CRON_DELETE_TOOL_NAME})`,
  backgrounding: 'never',
  // densable maxResultSizeChars:1000
  maxResultSizeChars: 1000,
  // densable 2.1.289 shouldDefer:!1
  shouldDefer: false,
  whenToUse: `schedules when this session resumes work, 60 to 3600 seconds from now. Use it, not ${CRON_CREATE_TOOL_NAME}, to pace a /loop that has no interval.`,

  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },

  async description() {
    return SCHEDULE_WAKEUP_DESCRIPTION
  },

  async prompt() {
    // densable: FKu("noop"in QYs().shape, …) — use live Cfr (schema always
    // carries optional noop so sticky first-resolve cannot poison tests).
    const { buildScheduleWakeupPrompt, resolveScheduleWakeupCacheGuidance } =
      getPromptHelpers()
    return buildScheduleWakeupPrompt(
      isLoopNoopFoldEnabled(),
      resolveScheduleWakeupCacheGuidance(),
    )
  },

  // densable userFacingName:()=>""
  userFacingName() {
    return ''
  },

  toAutoClassifierInput(input: ScheduleWakeupInput) {
    if (input.stop === true) {
      return 'stop the /loop — cancel pending wakeups, schedule nothing'
    }
    if (input.delaySeconds == null || input.prompt == null) {
      return `malformed ${SCHEDULE_WAKEUP_TOOL_NAME} call missing delaySeconds/prompt — the tool will reject it`
    }
    return `wake in ${input.delaySeconds}s: ${input.prompt}`
  },

  // densable renderToolUseMessage(){return null}
  renderToolUseMessage() {
    return null
  },

  create(deps) {
    return {
      async checkPermissions(input) {
        // densable: if(bn(t).mode==="auto") return passthrough
        if (deps.permissions().mode === 'auto') {
          return {
            behavior: 'passthrough' as const,
            message: 'Scheduling a /loop wakeup requires classifier review.',
          }
        }
        return { behavior: 'allow' as const, updatedInput: input }
      },
      async call(input: ScheduleWakeupInput, callCtx) {
        const { delaySeconds, reason, prompt, stop } = input
        const rawCtx = resolveToolUseContext(deps, callCtx) as {
          hookCaller?: string
          pluginUnnamed?: boolean
        }
        const pluginCtx = {
          hookCaller: deps.hookCaller ?? rawCtx.hookCaller,
          pluginUnnamed: rawCtx.pluginUnnamed,
        }
        const refusal =
          stop !== true && isUnnamedPluginScheduleRefused(pluginCtx)
            ? UNNAMED_PLUGIN_SCHEDULE_REFUSAL
            : undefined
        if (refusal !== undefined) {
          try {
            const { logForDebugging } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('src/utils/debug.js') as typeof import('src/utils/debug.js')
            logForDebugging(`ScheduleWakeup refused: ${refusal}`)
          } catch {
            // debug log optional
          }
          throw new ScheduleWakeupInputError(refusal)
        }
        const wakeupState = getScheduleWakeupSessionState(deps.session)
        // densable stop path → QKu
        if (stop === true) {
          const cancelledWakeups = stopDynamicLoop()
          wakeupState.lastArmedWakeupMeta = undefined
          await persistPendingWakeupBestEffort(undefined)
          return {
            data: {
              scheduledFor: 0,
              clampedDelaySeconds: 0,
              wasClamped: false,
              stopped: true,
              cancelledWakeups,
            },
          }
        }
        if (delaySeconds === undefined || reason === undefined) {
          throw new ScheduleWakeupInputError(
            '`delaySeconds` and `reason` are required when `stop` is not true.',
          )
        }
        if (prompt === undefined) {
          throw new ScheduleWakeupInputError(
            '`prompt` is required when `stop` is not true.',
          )
        }
        // Official 2.1.352 (#309): when nobody started `/loop` in this session,
        // reject autonomous `/loop` sentinel prompts so a wake-up Claude
        // schedules for itself cannot accidentally run as a `/loop`.
        if (
          isLoopDefaultSentinel(prompt) &&
          !isLoopStartedInSession() &&
          getLoopTickInFlightPrompt() === null
        ) {
          throw new ScheduleWakeupInputError(
            'No /loop is active in this session. Do not pass an autonomous /loop sentinel prompt for a self-scheduled wakeup; pass a specific prompt describing what to check on wake-up.',
          )
        }
        // densable !jKe → $$t("gate_off") + zeros
        if (!isKairosLoopDynamicEnabled()) {
          markLoopEnded('gate_off')
          wakeupState.lastArmedWakeupMeta = undefined
          await persistPendingWakeupBestEffort(undefined)
          return {
            data: {
              scheduledFor: 0,
              clampedDelaySeconds: 0,
              wasClamped: false,
            },
          }
        }
        // densable JKu(t,n,r)
        const scheduled = scheduleModelWakeup(delaySeconds, prompt, reason)
        if (scheduled === null) {
          wakeupState.lastArmedWakeupMeta = undefined
          await persistPendingWakeupBestEffort(undefined)
          return {
            data: {
              scheduledFor: 0,
              clampedDelaySeconds: 0,
              wasClamped: false,
            },
          }
        }
        const chainStartedAt =
          getLoopChainStartedAt(prompt)?.startedAt ?? Date.now()
        const toolUseId = resolveWakeupToolUseId(callCtx, callCtx.parentMessage)
        if (toolUseId !== undefined) {
          wakeupState.lastArmedWakeupMeta = {
            scheduledFor: scheduled.scheduledFor,
            chainStartedAt,
            persisted: true,
          }
          await persistPendingWakeupBestEffort({
            toolUseId,
            scheduledFor: scheduled.scheduledFor,
            chainStartedAt,
          })
        } else {
          wakeupState.lastArmedWakeupMeta = {
            scheduledFor: scheduled.scheduledFor,
            chainStartedAt,
            persisted: false,
          }
        }
        return {
          data: {
            scheduledFor: scheduled.scheduledFor,
            clampedDelaySeconds: scheduled.clampedDelaySeconds,
            wasClamped: scheduled.wasClamped,
          },
        }
      },
    }
  },

  mapToolResultToToolResultBlockParam(
    content: ScheduleWakeupOutput,
    toolUseID: string,
  ): ToolResultBlockParam {
    const {
      scheduledFor,
      clampedDelaySeconds,
      wasClamped,
      stopped,
      cancelledWakeups,
    } = content
    const lastArmedWakeupMeta =
      getScheduleWakeupSessionState().lastArmedWakeupMeta
    if (
      stopped !== true &&
      scheduledFor > 0 &&
      lastArmedWakeupMeta &&
      !lastArmedWakeupMeta.persisted &&
      lastArmedWakeupMeta.scheduledFor === scheduledFor
    ) {
      lastArmedWakeupMeta.persisted = true
      void persistPendingWakeupBestEffort({
        toolUseId: toolUseID,
        scheduledFor,
        chainStartedAt: lastArmedWakeupMeta.chainStartedAt,
      })
    }
    const briefMode = (
      require('../BriefTool/BriefTool.js') as typeof import('../BriefTool/BriefTool.js')
    ).isBriefEnabled()
    const outcomeHint = `Then ${getPromptHelpers().buildLoopEndOutcomeGuidance({ briefMode })} — and end the turn.`
    if (stopped === true) {
      const monitorHint = `If you armed a ${MONITOR_TOOL_NAME} for this loop, ${TASK_STOP_TOOL_NAME} it now. ${outcomeHint}`
      if (cancelledWakeups === 0) {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `Loop stopped — any dynamic loop in this session is ended; there was no pending wakeup to cancel. If you are running a fixed-interval /loop (a recurring cron), it is NOT stopped by this call — cancel it with ${CRON_DELETE_TOOL_NAME}. ${monitorHint}`,
        }
      }
      const cancelled =
        cancelledWakeups === undefined
          ? 'no further wakeups scheduled'
          : `cancelled ${cancelledWakeups} pending wakeup(s); no further dynamic-loop wakeups scheduled`
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Loop stopped — ${cancelled}. ${monitorHint}`,
      }
    }
    if (scheduledFor === 0) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Wakeup not scheduled. The loop reached its maximum duration — the loop has ended; do not re-issue. ${outcomeHint}`,
      }
    }
    const time = new Date(scheduledFor).toTimeString().slice(0, 8)
    const inSeconds = Math.max(
      0,
      Math.round((scheduledFor - Date.now()) / 1000),
    )
    const clampNote = wasClamped
      ? ` (clamped to ${clampedDelaySeconds}s from your requested value)`
      : ''
    const statusAction = briefMode
      ? `send it now via ${BRIEF_TOOL_NAME} (\`status: 'proactive'\`) — plain response text is treated as unread in this session`
      : 'write it now as ordinary response text'
    const model = getMainLoopModel()
    const preArm = hasFable5Mitigations(firstPartyNameToCanonical(model), model)
    const statusHint = preArm
      ? `When this call is your only tool call, the turn ends when it returns — there is no post-arm slot for a status update, so ${briefMode ? `send the per-tick update via ${BRIEF_TOOL_NAME} (\`status: 'proactive'\`)` : 'write the per-tick update as ordinary response text'} immediately BEFORE calling ${SCHEDULE_WAKEUP_TOOL_NAME}. If you are reading this mid-turn, end the turn now — the harness re-invokes you when the wakeup fires or a task-notification arrives.`
      : `If you owe the user a status update this tick, ${statusAction}; then end the turn — the harness re-invokes you when the wakeup fires or a task-notification arrives.`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `Next wakeup scheduled for ${time} (in ${inSeconds}s)${clampNote}. ${statusHint}`,
    }
  },
} satisfies ToolDef<InputSchema, ScheduleWakeupOutput> & { whenToUse: string })

export const ScheduleWakeupTool: Omit<
  typeof builtScheduleWakeupTool,
  'call'
> & {
  call(
    args: ScheduleWakeupInput,
    context?: ScheduleWakeupLegacyContext,
    canUseTool?: CanUseToolFn,
    parentMessage?: AssistantMessage,
    onProgress?: ToolCallProgress<ToolProgressData>,
    opts?: ToolCallExecutionOptions,
  ): Promise<ToolResult<ScheduleWakeupOutput>>
} = builtScheduleWakeupTool as unknown as Omit<
  typeof builtScheduleWakeupTool,
  'call'
> & {
  call(
    args: ScheduleWakeupInput,
    context?: ScheduleWakeupLegacyContext,
    canUseTool?: CanUseToolFn,
    parentMessage?: AssistantMessage,
    onProgress?: ToolCallProgress<ToolProgressData>,
    opts?: ToolCallExecutionOptions,
  ): Promise<ToolResult<ScheduleWakeupOutput>>
}
