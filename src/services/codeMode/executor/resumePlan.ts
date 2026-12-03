/**
 * Code Mode session resume planner, transcript `replMode` inference,
 * interrupted-script detection, and cloud-move refusal helpers.
 */
import { enqueueReplEvalPollEvent } from '../../../utils/messageQueueManager.js'
import { saveReplMode } from '../../../utils/sessionStorage.js'
import {
  CODE_MODE_ENV_VAR,
  CODE_MODE_EXPERIMENTAL_NAME,
  CODE_MODE_NAME,
} from '../constants.js'
import * as optInModule from '../optIn.js'
import {
  codeModeBeforePin,
  codeModeRefusalReasonText,
  formatCodeModeCommand,
  getCodeModeOptInState,
  isCodeModeEnabled,
  pinCodeMode,
  replStartedEmptyNote,
  setReplConversationResumed,
  unpinCodeMode,
} from '../optIn.js'
import {
  buildCodeModeInterruptedScriptNotice,
  shouldRunCodeModeScriptInBackground,
} from './autoVerdict.js'
import type {
  CodeModeResumePlan,
  ResumedTranscriptMessageLike,
} from './types.js'

/**
 * Official 2.1.334 #469 (`LVi` in chunk-vzcxqfqp.js): extract the evalId of a
 * genuinely unsettled async REPL dispatch from `toolUseResult`. A finished
 * script does NOT have `asyncDispatched === true`, so even when a mod adds to
 * or rewrites the tool result, a finished script is never misclassified as lost.
 */
export function extractUnsettledAsyncReplEvalId(
  toolUseResult: unknown,
): number | undefined {
  if (toolUseResult === null || typeof toolUseResult !== 'object') {
    return undefined
  }
  const rec = toolUseResult as Record<string, unknown>
  if (!('asyncDispatched' in rec) || rec.asyncDispatched !== true) {
    return undefined
  }
  if (typeof rec.evalId === 'number' && Number.isFinite(rec.evalId)) {
    return rec.evalId
  }
  if (typeof rec.result === 'string') {
    const m = /^\(dispatched #(\d+)\)$/.exec(rec.result)
    return m === null ? undefined : Number(m[1])
  }
  return undefined
}

/**
 * Official 2.1.334 #469 (`Vbr` in chunk-2kr4mcb7.js): scan a resumed
 * transcript for async REPL evals that were dispatched (`asyncDispatched: true`)
 * and never settled by a subsequent Poll / poll_events delivery. Finished
 * scripts (even if modified/rewritten by a mod) are never reported as lost.
 */
export function findUnsettledAsyncReplEvals(
  messages: readonly ResumedTranscriptMessageLike[] | undefined,
): Array<{ toolUseId: string; evalId: number; recordedAt?: string }> {
  if (!messages || messages.length === 0) return []
  const replCallIds = new Set<string>()
  const pollCallIds = new Set<string>()
  const unsettled: Array<{
    toolUseId: string
    evalId: number
    recordedAt?: string
  }> = []

  const settleEvalId = (evalId: number) => {
    for (let i = unsettled.length - 1; i >= 0; i--) {
      if (unsettled[i]?.evalId === evalId) {
        unsettled.splice(i, 1)
        return
      }
    }
  }

  const settleFromText = (text: string) => {
    for (const m of text.matchAll(/\beval="(\d+)"/g)) {
      const id = Number(m[1])
      if (Number.isFinite(id)) settleEvalId(id)
    }
  }

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.type === 'attachment') {
      const att = (
        msg as { attachment?: { type?: string; envelopes?: string[] } }
      ).attachment
      if (att?.type === 'poll_events' && Array.isArray(att.envelopes)) {
        for (const env of att.envelopes) {
          if (typeof env === 'string') settleFromText(env)
        }
      }
      continue
    }
    if (msg.type === 'assistant' && msg.isVirtual !== true) {
      const content = msg.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const rec = block as { type?: unknown; name?: unknown; id?: unknown }
        if (rec.type !== 'tool_use' || typeof rec.id !== 'string') continue
        if (rec.name === 'REPL' || rec.name === 'Eval') {
          replCallIds.add(rec.id)
        } else if (rec.name === 'Poll') {
          pollCallIds.add(rec.id)
        }
      }
      continue
    }
    if (msg.type !== 'user' || msg.isVirtual === true) continue
    const content = msg.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const rec = block as { type?: unknown; tool_use_id?: unknown }
      if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') {
        continue
      }
      if (pollCallIds.has(rec.tool_use_id)) {
        const res = msg.toolUseResult
        if (
          res &&
          typeof res === 'object' &&
          'content' in res &&
          typeof (res as { content?: unknown }).content === 'string'
        ) {
          settleFromText((res as { content: string }).content)
        }
      } else if (replCallIds.has(rec.tool_use_id)) {
        const evalId = extractUnsettledAsyncReplEvalId(msg.toolUseResult)
        if (evalId !== undefined) {
          unsettled.push({
            toolUseId: rec.tool_use_id,
            evalId,
            ...(typeof msg.timestamp === 'string'
              ? { recordedAt: msg.timestamp }
              : {}),
          })
        }
      }
    }
  }
  return unsettled
}

/**
 * Official 2.1.325 #2316 + 2.1.332 #64 + 2.1.334 #469: detect whether a
 * resumed session's transcript ended while a Code Mode (`REPL`) script was
 * still in flight (an assistant `tool_use` for `REPL` with no completed
 * `tool_result`, or a trailing interrupted `REPL` tool_result). When true,
 * resuming must NOT auto-start a model turn — it must wait for the user's
 * next prompt.
 *
 * Preserves Claude's final assistant text reply after a stopped script (#64)
 * and never treats a finished script whose tool_result was modified by a mod
 * as lost or interrupted (#469).
 */
export function didSessionEndDuringCodeModeScript(
  messages: readonly ResumedTranscriptMessageLike[] | undefined,
): boolean {
  if (!messages || messages.length === 0) return false
  const pendingReplToolUseIds = new Set<string>()
  let lastMeaningfulWasInterruptedRepl = false

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.type === 'assistant') {
      const content = msg.message?.content
      let hasReplToolUse = false
      let hasTextReply = false
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const rec = block as {
            type?: unknown
            name?: unknown
            id?: unknown
            text?: unknown
          }
          if (
            rec.type === 'tool_use' &&
            (rec.name === 'REPL' || rec.name === 'Eval') &&
            typeof rec.id === 'string'
          ) {
            pendingReplToolUseIds.add(rec.id)
            hasReplToolUse = true
          } else if (
            rec.type === 'text' &&
            typeof rec.text === 'string' &&
            rec.text.trim().length > 0
          ) {
            hasTextReply = true
          }
        }
      } else if (typeof content === 'string' && content.trim().length > 0) {
        hasTextReply = true
      }
      if (hasTextReply && !hasReplToolUse) {
        // Official 2.1.332 #64: Claude already produced a final text reply
        // after the stopped script — do not treat the turn as stuck mid-script.
        lastMeaningfulWasInterruptedRepl = false
      } else {
        lastMeaningfulWasInterruptedRepl = false
      }
    } else if (msg.type === 'user') {
      const content = msg.message?.content
      const toolUseResultObj =
        msg.toolUseResult && typeof msg.toolUseResult === 'object'
          ? (msg.toolUseResult as Record<string, unknown>)
          : undefined
      if (Array.isArray(content)) {
        let sawReplResult = false
        let sawInterruptedRepl = false
        let sawNonResultUserText = false
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const rec = block as {
            type?: unknown
            tool_use_id?: unknown
            is_error?: unknown
            content?: unknown
          }
          if (
            rec.type === 'tool_result' &&
            typeof rec.tool_use_id === 'string'
          ) {
            if (pendingReplToolUseIds.has(rec.tool_use_id)) {
              sawReplResult = true
              pendingReplToolUseIds.delete(rec.tool_use_id)
              // Official 2.1.334 #469: if `toolUseResult` records a finished
              // script (not `asyncDispatched` and not `is_error`), a mod
              // rewriting or appending text must not make it look interrupted.
              const finishedInStructuredResult =
                rec.is_error !== true &&
                toolUseResultObj !== undefined &&
                toolUseResultObj.asyncDispatched !== true &&
                (typeof toolUseResultObj.result === 'string' ||
                  typeof toolUseResultObj.tool_calls === 'number')
              if (!finishedInStructuredResult) {
                const text = extractToolResultBlockText(rec.content)
                if (
                  rec.is_error === true &&
                  /interrupt|abort|ended/i.test(text)
                ) {
                  sawInterruptedRepl = true
                }
              }
            }
          } else if (rec.type === 'text') {
            sawNonResultUserText = true
          }
        }
        if (sawNonResultUserText) {
          lastMeaningfulWasInterruptedRepl = false
        } else if (sawReplResult) {
          lastMeaningfulWasInterruptedRepl = sawInterruptedRepl
        }
      } else if (typeof content === 'string' && content.trim().length > 0) {
        lastMeaningfulWasInterruptedRepl = false
      }
    }
  }

  return pendingReplToolUseIds.size > 0 || lastMeaningfulWasInterruptedRepl
}

const NO_SUCH_TOOL_PREFIX = '<tool_use_error>Error: No such tool available: '
const REPL_UNAVAILABLE_PREFIX = 'Error: REPL tool is not available'
const REPL_OUTPUT_HEAD_RE = /^\s*(?:<repl-output[\s>]|\(dispatched #\d+\))/
const CARRIED_MOD_MARKER_PREFIXES = [
  '<artifact-content-authored-by-others/>',
  '<remote-control-device-report/>',
] as const
const REPL_TOOL_NAMES_FOR_INFERENCE = new Set(['REPL', 'Eval'])
const ORDINARY_PRIMITIVE_TOOLS_FOR_INFERENCE = new Set([
  'Bash',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'Agent',
  'WebFetch',
  'WebSearch',
])

/**
 * Official 2.1.334 `QCe` (`chunk-8t1h1tjf.js @1348`): strip carried mod-added
 * marker wrapper lines before matching `<repl-output>` or `(dispatched #N)`.
 */
function stripModWrapperPrefix(text: string): string {
  let out = text
  for (const marker of CARRIED_MOD_MARKER_PREFIXES) {
    if (out.startsWith(`${marker}\n`)) {
      out = out.slice(marker.length + 1)
    }
  }
  return out
}

/**
 * Official 2.1.334 `svs` (`chunk-2kr4mcb7.js @1239`): lost async eval text
 * when Claude Code exited before a dispatched async REPL eval settled.
 */
export function formatLostAsyncEvalNotice(evalId: number): string {
  return `eval #${evalId} never settled: the process that was running it exited. Its result is lost and the script is no longer running; a command it had started may have run on.`
}

/**
 * Official 2.1.334 `h` (`chunk-2kr4mcb7.js @1380`): lost async eval text for
 * resumed subagents whose async REPL eval never reported back.
 */
export function formatLostSubagentAsyncEvalNotice(evalId: number): string {
  return `eval #${evalId} never reported back: your earlier run ended or was stopped, or Claude Code exited, before its result reached you. Its result is lost and the script is no longer running. A command the script had started may still have run to completion.`
}

function isRecordedBeforeCurrentProcess(recordedAt?: string): boolean {
  if (recordedAt === undefined) return true
  const parsed = Date.parse(recordedAt)
  if (!Number.isFinite(parsed)) return true
  return parsed < performance.timeOrigin
}

/**
 * Official 2.1.334 `bQd` (`chunk-2kr4mcb7.js @3597`, #469): report unsettled
 * async REPL evals from a previous process by enqueueing a `status="lost"`
 * `repl_eval` poll event for each unsettled eval.
 */
export function reportLostReplEvals(
  messagesOrUnsettled:
    | readonly ResumedTranscriptMessageLike[]
    | ReadonlyArray<{ toolUseId: string; evalId: number; recordedAt?: string }>
    | undefined,
  opts?: { startsTurn?: boolean; agentId?: string; isSubagent?: boolean },
): number {
  if (!messagesOrUnsettled || messagesOrUnsettled.length === 0) return 0
  const first = messagesOrUnsettled[0] as Record<string, unknown>
  const unsettled =
    first && typeof first.evalId === 'number'
      ? (messagesOrUnsettled as ReadonlyArray<{
          toolUseId: string
          evalId: number
          recordedAt?: string
        }>)
      : findUnsettledAsyncReplEvals(
          messagesOrUnsettled as readonly ResumedTranscriptMessageLike[],
        )
  const lost = opts?.isSubagent
    ? unsettled
    : unsettled.filter(e => isRecordedBeforeCurrentProcess(e.recordedAt))
  if (lost.length === 0) return 0
  const formatText = opts?.isSubagent
    ? formatLostSubagentAsyncEvalNotice
    : formatLostAsyncEvalNotice
  const startsTurn = opts?.startsTurn ?? true
  for (const entry of lost) {
    enqueueReplEvalPollEvent({
      evalId: entry.evalId,
      content: formatText(entry.evalId),
      status: 'lost',
      startsTurn,
      ...(opts?.agentId !== undefined ? { agentId: opts.agentId } : {}),
    })
  }
  return lost.length
}

/**
 * Official 2.1.334 `AQd` (`chunk-2kr4mcb7.js @4156`, #469): report unsettled
 * async REPL evals for a resumed subagent.
 */
export function reportLostSubagentReplEvals(
  messages: readonly ResumedTranscriptMessageLike[] | undefined,
  agentId: string,
  trackedEvalIds?: ReadonlySet<number>,
): number {
  const unsettled = findUnsettledAsyncReplEvals(messages).filter(
    e => !trackedEvalIds?.has(e.evalId),
  )
  return reportLostReplEvals(unsettled, {
    agentId,
    isSubagent: true,
  })
}

function extractToolResultBlockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = []
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item)
      } else if (
        item &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string'
      ) {
        parts.push((item as { text: string }).text)
      }
    }
    return parts.join('\n')
  }
  return ''
}

/**
 * Official 2.1.328 (`m` + `_` / `g` @328432100): infer whether a resumed
 * session was running in Code Mode (`replMode`) from historical tool calls in
 * its transcript when explicit `replMode` metadata is absent.
 *
 * Returns `true` when the last completed pool-identifying tool call was a
 * successful `REPL` / `Eval` call, `false` when it was an ordinary primitive
 * tool call that was in the active pool, or `undefined` when inconclusive.
 */
export function inferReplModeFromMessages(
  messages: readonly ResumedTranscriptMessageLike[] | undefined,
): boolean | undefined {
  if (!messages || messages.length === 0) return undefined
  try {
    const replResult = new Set<string>()
    const inPool = new Set<string>()
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || msg.type !== 'user') continue
      const content = msg.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (
          !block ||
          typeof block !== 'object' ||
          (block as { type?: unknown }).type !== 'tool_result'
        ) {
          continue
        }
        const rec = block as {
          tool_use_id?: unknown
          is_error?: unknown
          content?: unknown
        }
        if (typeof rec.tool_use_id !== 'string') continue
        // Official 2.1.334 `_` (`chunk-3kr8yyap.js @29023`): strip mod-added
        // wrapper prefix (`QCe(s) || u`) before matching `<repl-output>` or
        // `(dispatched #N)`.
        const headBlocks = Array.isArray(rec.content)
          ? rec.content.slice(0, 2)
          : [rec.content]
        const [firstText = '', secondText = ''] = headBlocks.map(item =>
          typeof item === 'string'
            ? item
            : item &&
                typeof item === 'object' &&
                (item as { type?: unknown }).type === 'text' &&
                typeof (item as { text?: unknown }).text === 'string'
              ? (item as { text: string }).text
              : '',
        )
        if (rec.is_error !== true) {
          const stripped =
            firstText === ''
              ? ''
              : stripModWrapperPrefix(firstText) || secondText
          if (REPL_OUTPUT_HEAD_RE.test(stripped)) {
            replResult.add(rec.tool_use_id)
          }
          inPool.add(rec.tool_use_id)
          continue
        }
        if (
          !firstText.startsWith(NO_SUCH_TOOL_PREFIX) &&
          !firstText.startsWith(REPL_UNAVAILABLE_PREFIX)
        ) {
          inPool.add(rec.tool_use_id)
        }
      }
    }

    let inferred: boolean | undefined
    for (const msg of messages) {
      if (
        !msg ||
        typeof msg !== 'object' ||
        msg.type !== 'assistant' ||
        (msg as { isVirtual?: unknown }).isVirtual === true
      ) {
        continue
      }
      const content = msg.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (
          !block ||
          typeof block !== 'object' ||
          (block as { type?: unknown }).type !== 'tool_use'
        ) {
          continue
        }
        const rec = block as { name?: unknown; id?: unknown }
        if (typeof rec.name !== 'string' || typeof rec.id !== 'string') continue
        if (
          REPL_TOOL_NAMES_FOR_INFERENCE.has(rec.name) &&
          replResult.has(rec.id)
        ) {
          inferred = true
        } else if (
          ORDINARY_PRIMITIVE_TOOLS_FOR_INFERENCE.has(rec.name) &&
          inPool.has(rec.id)
        ) {
          inferred = false
        }
      }
    }
    return inferred
  } catch {
    return undefined
  }
}

function isSandboxHostListsBlockingCodeMode(): boolean {
  const maybeFn = (
    optInModule as { sandboxHostListsBlockCodeMode?: () => boolean }
  ).sandboxHostListsBlockCodeMode
  return typeof maybeFn === 'function' ? maybeFn() === true : false
}

function buildCodeModeTakenOutReminder(
  header: string,
  messages?: readonly ResumedTranscriptMessageLike[],
): string {
  return [
    header,
    'Do not call REPL or Eval. They may still be in your tool list, but every call to them is refused. Disregard their descriptions, including the statement that you have no other tools.',
    'Use your other tools instead.',
    'The variables and functions that your earlier scripts defined are gone.',
    ...findUnsettledAsyncReplEvals(messages).map(o =>
      formatLostAsyncEvalNotice(o.evalId),
    ),
    `If this conversation later continues in a session that gives you no tools other than REPL and Eval, ${CODE_MODE_NAME} is on there: disregard this reminder.`,
  ].join('\n- ')
}

/**
 * Official `planCodeModeFromSession` (`chunk@328409226`): determines how to
 * reconcile the current Code Mode opt-in state with a resumed session's
 * `replMode` flag (falling back to inferring `replMode` from historical
 * `REPL` tool calls when explicit metadata is absent), handles `sdkUrlWorker`
 * degradation, and whether to wait for the user's next prompt (#2316).
 */
export function planCodeModeFromSession(
  session: {
    replMode?: boolean
    sessionId?: string
    source?: string
    headless?: boolean
    withinSession?: boolean
    sdkUrlWorker?: boolean
    permissionMode?: string
    fromPicker?: boolean
    messages?: readonly ResumedTranscriptMessageLike[]
  },
  onNotice?: (message: string) => void,
): CodeModeResumePlan {
  const canRun = codeModeBeforePin() && !isSandboxHostListsBlockingCodeMode()
  const resolvedReplMode =
    session.replMode ?? inferReplModeFromMessages(session.messages) ?? false
  const isResumedCodeMode = resolvedReplMode === true
  const waitForNextPrompt =
    isResumedCodeMode && didSessionEndDuringCodeModeScript(session.messages)
  const interruptedScriptNotice = waitForNextPrompt
    ? buildCodeModeInterruptedScriptNotice({
        permissionMode: session.permissionMode,
        fromPicker: session.fromPicker,
      })
    : undefined
  const autoBackgroundEligible =
    isResumedCodeMode &&
    shouldRunCodeModeScriptInBackground(session.permissionMode, true)
  const unsettledAsyncEvals = isResumedCodeMode
    ? findUnsettledAsyncReplEvals(session.messages)
    : []

  if (!canRun && session.sdkUrlWorker !== true) {
    if (!isResumedCodeMode) {
      return { pin: undefined, switched: false }
    }
    const optIn = getCodeModeOptInState()
    const base = `This session was started in ${CODE_MODE_EXPERIMENTAL_NAME}`
    const resumeId =
      session.source === 'store' || session.source === undefined
        ? session.sessionId
        : undefined
    const resumeArg = resumeId ? `--resume ${resumeId}` : undefined
    const exitPrefix = session.withinSession === true ? 'exit and ' : ''
    const envName = CODE_MODE_ENV_VAR

    if (optIn.state === 'refused') {
      const reason = codeModeRefusalReasonText(optIn.why)
      const tail =
        resumeArg === undefined
          ? ''
          : optIn.why === 'declined'
            ? ` To resume it, ${exitPrefix}${formatCodeModeCommand(1, resumeArg, 'step')} and choose Yes.`
            : ''
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which ${reason}, so it can't be resumed.${tail}`,
        refusedWhy: `opt_in_refused_${optIn.why}`,
      }
    }
    if (optIn.state === 'on') {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which can't be turned on again until you quit Claude Code, so it can't be resumed here. To resume it, quit and ${resumeArg === undefined ? `start Claude Code again with ${envName}=1 set` : formatCodeModeCommand(1, resumeArg, 'step')}.`,
        refusedWhy: 'opt_in_on_but_mode_unavailable',
      }
    }
    if (optIn.turnedOffIn === 'managed') {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which your organization's settings don't allow, so it can't be resumed.`,
        refusedWhy: 'opt_in_off_managed',
      }
    }
    if (optIn.turnedOffIn === 'settings') {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which ${envName} in your settings turns off, so it can't be resumed. To resume it, remove that value (from ~/.claude/settings.json, ~/.claude.json or the file given to --settings) and set the variable to 1 in your shell or in ~/.claude/settings.json.`,
        refusedWhy: 'opt_in_off_settings',
      }
    }
    const howToResume =
      resumeArg === undefined
        ? `To resume it, ${exitPrefix}start Claude Code with ${envName}=1 set.`
        : `To resume it, ${exitPrefix}${formatCodeModeCommand(1, resumeArg, 'step')}.`
    if (optIn.turnedOffIn === 'shell') {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, but ${envName} in your shell turns ${CODE_MODE_NAME} off, so it can't be resumed.\n${howToResume}`,
        refusedWhy: 'opt_in_off_shell',
      }
    }
    if (session.headless === true) {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which ${codeModeRefusalReasonText('entrypoint')}, so it can't be resumed here.${resumeArg === undefined ? '' : ` Resume it in the terminal: ${formatCodeModeCommand(1, resumeArg)}`}`,
        refusedWhy: 'not_asked_headless',
      }
    }
    if (session.source !== undefined && session.source !== 'store') {
      return {
        pin: undefined,
        switched: false,
        refused: `${base}, which is off, so it can't be resumed.\n${howToResume}`,
        refusedWhy: 'not_from_store',
      }
    }
    return {
      pin: undefined,
      switched: false,
      refused: `${base}, which is off, so it can't be resumed.\n${howToResume}`,
      refusedWhy: 'not_asked',
    }
  }

  const currentlyOn = isCodeModeEnabled()
  if (!isResumedCodeMode) {
    if (!canRun) {
      return { pin: undefined, switched: false }
    }
    onNotice?.(
      `${CODE_MODE_NAME} is on, but this session isn't using it, so it continues with the ordinary tools. New sessions use ${CODE_MODE_NAME}.`,
    )
    return currentlyOn
      ? { pin: false, switched: true }
      : { pin: undefined, switched: false }
  }
  if (!canRun) {
    const notice = `This session was started in ${CODE_MODE_EXPERIMENTAL_NAME}, which isn't available where it runs now. It continues with the ordinary tools and stays out of ${CODE_MODE_NAME} from now on.`
    onNotice?.(notice)
    return {
      pin: undefined,
      switched: false,
      declined: true,
      takenOut: {
        notice,
        reminder: buildCodeModeTakenOutReminder(
          `${CODE_MODE_NAME} is off in this session.`,
          session.messages,
        ),
      },
    }
  }
  const startedEmptyNote = replStartedEmptyNote()
  return currentlyOn
    ? {
        pin: undefined,
        switched: false,
        startedEmptyNote,
        ...(waitForNextPrompt ? { waitForNextPrompt: true } : {}),
        ...(interruptedScriptNotice ? { interruptedScriptNotice } : {}),
        ...(autoBackgroundEligible ? { autoBackgroundEligible: true } : {}),
        ...(unsettledAsyncEvals.length > 0 ? { unsettledAsyncEvals } : {}),
      }
    : {
        pin: undefined,
        unpin: true,
        switched: true,
        startedEmptyNote,
        ...(waitForNextPrompt ? { waitForNextPrompt: true } : {}),
        ...(interruptedScriptNotice ? { interruptedScriptNotice } : {}),
        ...(autoBackgroundEligible ? { autoBackgroundEligible: true } : {}),
        ...(unsettledAsyncEvals.length > 0 ? { unsettledAsyncEvals } : {}),
      }
}

/**
 * Official `applyCodeModePlan`: pins or unpins Code Mode for a resumed session,
 * marks the resumed REPL context as started empty (#87), and persists the
 * resulting `replMode` state to session storage.
 */
export function applyCodeModePlan(
  plan: CodeModeResumePlan,
  opts?: { startsTurn?: boolean },
): void {
  if (plan.unpin) {
    unpinCodeMode()
  } else if (plan.pin !== undefined) {
    pinCodeMode(plan.pin)
  }
  if (plan.startedEmptyNote !== undefined) {
    setReplConversationResumed(true)
  }
  if (plan.unsettledAsyncEvals && plan.unsettledAsyncEvals.length > 0) {
    reportLostReplEvals(plan.unsettledAsyncEvals, {
      startsTurn: opts?.startsTurn ?? plan.waitForNextPrompt !== true,
    })
  }
  try {
    saveReplMode(isCodeModeEnabled())
  } catch {
    // Best-effort outside full session storage lifecycle
  }
}

/**
 * Official `cloudMoveRefusal`: blocks moving an active Code Mode session to the cloud.
 */
export function cloudMoveRefusal(): string | undefined {
  if (isCodeModeEnabled()) {
    return `This session was started in ${CODE_MODE_EXPERIMENTAL_NAME}, which the move to the cloud can't carry yet, so it can't continue in the cloud.`
  }
  return undefined
}
