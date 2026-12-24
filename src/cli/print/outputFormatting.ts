/**
 * Headless print output formatting, wire serialization, TTY sanitization, and notice writers.
 */
import {
  getRemoteSystemPromptGbFeatureKey,
  resolveSystemPromptWithRemoteGb,
} from 'src/utils/residualMoreEnvGates.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { normalizeInformationalContent } from 'src/QueryEngine.js'
import {
  RetractedWireUuidTracker,
  buildRetractedWireFields,
} from 'src/query/queryHelpers.js'
import chalk from 'chalk'
import { writeToStdout } from 'src/utils/process.js'
import { logError } from 'src/utils/log.js'
import { toError } from '../../utils/errors.js'
import { logEvent } from 'src/services/analytics/index.js'
import { applyAutoModeUncheckedResultError } from './wave337PrintRuntime.js'

/**
 * Official densable — when CLAUDE_CODE_REMOTE + SYSTEM_PROMPT_GB_FEATURE, prefer
 * the GrowthBook string override for the print/SDK system prompt.
 */
export function resolvePrintSystemPrompt(
  base: string | undefined,
): string | undefined {
  const key = getRemoteSystemPromptGbFeatureKey()
  if (!key) return base
  const gbValue = getFeatureValue_CACHED_MAY_BE_STALE(key, '')
  return resolveSystemPromptWithRemoteGb({ base, gbValue })
}

/** densable PD — system subtypes and message types that must not pin lastMessage. */
const HEADLESS_LAST_MESSAGE_SKIP_TYPES: ReadonlySet<string> = new Set([
  'control_response',
  'control_request',
  'control_cancel_request',
  'command_lifecycle',
  'conversation_reset',
  'active_goal',
  'autocompact_state',
  'stream_event',
  'keep_alive',
  'tool_progress',
  'transcript_mirror',
  'streamlined_text',
  'streamlined_tool_use_summary',
  'prompt_suggestion',
  'rate_limit_event',
  'auth_status',
])

const HEADLESS_LAST_MESSAGE_SKIP_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set(
  [
    'session_state_changed',
    'permission_denied',
    'task_notification',
    'task_started',
    'task_updated',
    'task_progress',
    'background_tasks_changed',
    'feedback_draft_queued',
    'control_request_progress',
    'notification',
    'post_turn_summary',
    'task_summary',
    'session_metadata',
    'hook_started',
    'hook_progress',
    'hook_response',
    'commands_changed',
    'elicitation_complete',
    'files_persisted',
    'mirror_error',
    'code_change_published',
    'tool_host_result',
    'peer_message_hold',
    'ui_invalidate',
    'ui_log',
    'ui_toast',
    'ui_status',
    'ui_panes',
    'ui_scroll',
    'ui_focus',
    'vcs_state_changed',
    'dev_intent',
    'session_title_changed',
    'turn_preempted',
    'per_turn_effort_changed',
    'instruction_size_warning',
    'api_retry',
    'file_attachments_missing',
    'model_fallback',
    'model_refusal_no_fallback',
    'model_consent_fallback',
    'session_goal',
    'task_output',
  ],
)

/** densable `Y0 = _u = 5000` — delay before printing background wait notice */
export const PRINT_WAIT_NOTICE_DELAY_MS = 5000

/** densable `WP` — write wait notice on stderr when stderr is a TTY (unless json/stream-json also on TTY stdout) */
export function shouldWriteWaitNoticeOnStderr(opts: {
  outputFormat?: string
  stderrIsTerminal: boolean
  stdoutIsTerminal: boolean
}): boolean {
  return (
    opts.stderrIsTerminal &&
    !(
      (opts.outputFormat === 'json' || opts.outputFormat === 'stream-json') &&
      opts.stdoutIsTerminal
    )
  )
}

function truncateWaitDesc(desc: string | undefined, maxLen = 60): string {
  if (!desc) return ''
  return desc.length <= maxLen ? desc : `${desc.slice(0, maxLen - 1)}…`
}

function formatWaitTaskType(task: { type: string; kind?: string }): string {
  if (task.type === 'local_bash' && task.kind === 'monitor') return 'monitor'
  switch (task.type) {
    case 'local_bash':
      return 'bash'
    case 'local_agent':
      return 'agent'
    case 'remote_agent':
      return 'remote agent'
    case 'local_workflow':
      return 'workflow'
    case 'monitor_mcp':
    case 'monitor_ws':
      return 'monitor'
    default:
      return task.type
  }
}

/** densable `BP` + `announceLongWait` message builder */
export function formatPrintWaitNotice(
  tasks: ReadonlyArray<{ type: string; kind?: string; description?: string }>,
  hasScheduledWakeup: boolean,
): string {
  const taskSummary = tasks
    .map(t => {
      const label = formatWaitTaskType(t)
      const desc = truncateWaitDesc(t.description, 60)
      return desc ? `${label} "${desc}"` : label
    })
    .join(', ')
  const waitingFor = [taskSummary, hasScheduledWakeup ? 'scheduled wakeup' : '']
    .filter(Boolean)
    .join(', ')
  return `Waiting for background work to finish${waitingFor ? ` (${waitingFor})` : ''}. Press Ctrl+C to exit now.`
}

/** densable `XA` — clear queued_turn_count when worker is stopping */
export function finalizeHeldBackResultForShutdown<
  T extends { type?: string; queued_turn_count?: number },
>(result: T, stopping: boolean): T {
  if (
    !stopping ||
    result.type !== 'result' ||
    result.queued_turn_count === undefined ||
    result.queued_turn_count === 0
  ) {
    return result
  }
  return { ...result, queued_turn_count: 0 }
}

/** densable `RP` — flush held results on non-shutdown abort */
export function shouldFlushHeldBackResultOnAbort(opts: {
  aborted: boolean
  shuttingDown: boolean
  abortedForShutdown: boolean
  teardownRequested: boolean
  heldResultCount: number
}): boolean {
  return (
    opts.aborted &&
    !opts.shuttingDown &&
    !opts.abortedForShutdown &&
    !opts.teardownRequested &&
    opts.heldResultCount > 0
  )
}

export type PrintTextResultMessage = {
  type: 'result'
  subtype: string
  result?: unknown
  errors?: unknown[]
  terminal_reason?: unknown
}

function isBlankTextResult(
  msg: PrintTextResultMessage,
  extra?: string,
): boolean {
  return (
    msg.subtype === 'success' &&
    extra === undefined &&
    typeof msg.result === 'string' &&
    msg.result.trim() === ''
  )
}

// ---------------------------------------------------------------------------
// Wave 319-321 print/headless production helpers:
//   #1724 auto_mode no-check exit 1
//   #1734 informational SDK content normalization
//   #1735 & #1912 full-disk stderr warning + stream-json session_writes_lost
//   #1774 cloud session hidden command filter
//   #1918 sendsLeftToReRun subagent recovery tracker
//   #1927 CLAUDE_JOB_DIR/exit-detail on fatal startup exit
//   #1947 AskUserQuestion afkTimeoutMs host denial
//   #1959 set_cwd remote_origin rejection
// ---------------------------------------------------------------------------

/** #1724: Classifier refusal codes that must cause exitCode = 1 in text and JSON. */
export const AUTO_MODE_NO_CHECK_EXIT_CODES = new Set([
  'auto_mode_no_check_in_session',
  'auto_mode_stop_no_check_in_session',
  'auto_mode_stop_no_result_for_calls',
  'auto_mode_stop_no_verdict',
])

export function hasAutoModeNoCheckDenial(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const m = message as {
    type?: unknown
    permission_denials?: unknown
    decision_reason_code?: unknown
  }
  if (
    typeof m.decision_reason_code === 'string' &&
    AUTO_MODE_NO_CHECK_EXIT_CODES.has(m.decision_reason_code)
  ) {
    return true
  }
  if (!Array.isArray(m.permission_denials)) return false
  for (const denial of m.permission_denials) {
    if (!denial || typeof denial !== 'object') continue
    const d = denial as {
      decision_reason_code?: unknown
      decisionReason?: { hostCode?: unknown; reason?: unknown }
      reason?: unknown
    }
    if (
      typeof d.decision_reason_code === 'string' &&
      (AUTO_MODE_NO_CHECK_EXIT_CODES.has(d.decision_reason_code) ||
        d.decision_reason_code.startsWith('auto_mode_stop_'))
    ) {
      return true
    }
    if (
      typeof d.decisionReason?.hostCode === 'string' &&
      (AUTO_MODE_NO_CHECK_EXIT_CODES.has(d.decisionReason.hostCode) ||
        d.decisionReason.hostCode.startsWith('auto_mode_stop_'))
    ) {
      return true
    }
    if (
      typeof d.reason === 'string' &&
      (AUTO_MODE_NO_CHECK_EXIT_CODES.has(d.reason) ||
        d.reason.startsWith('auto_mode_stop_'))
    ) {
      return true
    }
  }
  return false
}

/** #1734: Ensure SDK informational messages always preserve `content` text. */
export function normalizeInformationalSdkMessage<
  T extends Record<string, unknown>,
>(message: T): T {
  if (
    message.type === 'system' &&
    message.subtype === 'informational' &&
    typeof message.content !== 'string'
  ) {
    return {
      ...message,
      content: normalizeInformationalContent(message.content),
    }
  }
  return message
}

/**
 * Official 2.1.328 #1492 (`chunk@294254613.js @3717400`, `chunk@283886268.js @9666`):
 * When an emitted SDK `result` frame carries an auto-mode no-check/no-verdict
 * denial code (`auto_mode_stop_no_verdict`, `auto_mode_no_check_in_session`,
 * `auto_mode_stop_no_check_in_session`, `auto_mode_stop_no_result_for_calls`),
 * mark the result frame as failed (`is_error: true`, `subtype: 'error_during_execution'`)
 * so cloud/headless callers never treat an unchecked stop as a successful turn.
 */
export function enforceAutoModeNoCheckResultFailure<
  T extends Record<string, unknown>,
>(
  message: T,
  opts?: {
    outputFormat?: string
    sdkUrl?: string
    isInteractiveRemoteHost?: boolean
  },
): T {
  if (message.type !== 'result') {
    return message
  }
  // Official 2.1.337 (#396): apply `auto_mode_unchecked` error marking (`CO`).
  const checked = applyAutoModeUncheckedResultError(message, opts)
  if (!hasAutoModeNoCheckDenial(checked)) {
    return checked
  }
  if (
    checked.subtype === 'error_during_execution' &&
    checked.is_error === true
  ) {
    return checked
  }
  const existingErrors = Array.isArray(checked.errors)
    ? checked.errors
    : undefined
  return {
    ...checked,
    subtype: 'error_during_execution',
    is_error: true,
    errors:
      existingErrors && existingErrors.length > 0
        ? existingErrors
        : [
            'Auto mode unavailable \u2014 stopped after repeated responses with no safety verdict',
          ],
  }
}

/**
 * Official 2.1.328 P1-#44 (`chunk@285257860.js @331561`, `chunk@303112704.js @51145`):
 * Wire-serialize outgoing print/SDK messages with normalized informational
 * content, `retracted_message_uuids` via `buildRetractedWireFields`, and
 * `supersedes` via `RetractedWireUuidTracker`.
 */
export function serializePrintWireMessage<T extends Record<string, unknown>>(
  message: T,
  retractedTracker?: RetractedWireUuidTracker,
  opts?: {
    outputFormat?: string
    sdkUrl?: string
    isInteractiveRemoteHost?: boolean
  },
): T {
  let out: Record<string, unknown> = normalizeInformationalSdkMessage(message)
  if (out.type === 'result') {
    out = enforceAutoModeNoCheckResultFailure(out, opts)
  }
  if (
    out.type === 'system' &&
    (out.subtype === 'model_fallback' ||
      out.subtype === 'model_refusal_no_fallback' ||
      out.subtype === 'model_consent_fallback')
  ) {
    const formatted = formatSafeguardModelFallbackEvent({
      subtype: out.subtype,
      originalModel:
        typeof out.original_model === 'string'
          ? out.original_model
          : typeof out.originalModel === 'string'
            ? out.originalModel
            : '',
      fallbackModel:
        typeof out.fallback_model === 'string'
          ? out.fallback_model
          : typeof out.fallbackModel === 'string'
            ? out.fallbackModel
            : undefined,
      safeguardFallbackByCategory:
        typeof out.safeguard_fallback_by_category === 'string'
          ? out.safeguard_fallback_by_category
          : typeof out.safeguardFallbackByCategory === 'string'
            ? out.safeguardFallbackByCategory
            : typeof out.api_refusal_category === 'string'
              ? out.api_refusal_category
              : undefined,
      reason: typeof out.reason === 'string' ? out.reason : undefined,
      sessionId:
        typeof out.session_id === 'string'
          ? out.session_id
          : typeof out.sessionId === 'string'
            ? out.sessionId
            : '',
      uuid: typeof out.uuid === 'string' ? out.uuid : '',
    })
    out = { ...out, ...formatted }
  }
  const rawRetracted = Array.isArray(out.retractedWireUuids)
    ? (out.retractedWireUuids as readonly string[])
    : Array.isArray(out.retractedMessageUuids)
      ? (out.retractedMessageUuids as readonly string[])
      : undefined
  const retractedFields =
    out.retracted_message_uuids === undefined
      ? buildRetractedWireFields({ retractedWireUuids: rawRetracted })
      : {}
  const wireRetracted =
    (out.retracted_message_uuids as readonly string[] | undefined) ??
    retractedFields.retracted_message_uuids
  if (wireRetracted && wireRetracted.length > 0 && retractedTracker) {
    retractedTracker.add(wireRetracted.map(uuid => ({ uuid })))
  }
  if (retractedFields.retracted_message_uuids) {
    out = { ...out, ...retractedFields }
  }
  if (
    out.type === 'assistant' &&
    out.parent_tool_use_id === null &&
    out.supersedes === undefined &&
    retractedTracker
  ) {
    const supersedes = retractedTracker.consumeForSupersedes()
    if (supersedes && supersedes.length > 0) {
      out = { ...out, supersedes }
    }
  }
  return out as T
}

/**
 * Official 2.1.325 #2283 (`_0t` + `QJo`):
 * When `claude -p` writes text output to a TTY, strip terminal control
 * sequences other than SGR text styling (`\x1b[...m` with `[0-9;:]` params)
 * and C0/C1 control characters (keeping `\t` and `\n`, normalizing `\r\n?` to
 * `\n`). Pipes and files are unchanged.
 */
const NON_SGR_TTY_CONTROL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape/control sequence filtering
  /(?!\x1b\[[0-9;:]*m)[\x00-\x08\x0b-\x1f\x7f-\x9f]/g

export function sanitizePrintTextForTty(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(NON_SGR_TTY_CONTROL_RE, '')
}

/**
 * Official 2.1.326 #149 (`qWn`) — human-readable label for API retry status.
 */
export function formatApiRetryStatusLabel(status: number | undefined): string {
  switch (status) {
    case 429:
      return 'Rate limited'
    case 529:
      return 'API overloaded'
    case 401:
    case 403:
      return 'Authentication failed'
    default:
      return 'API error'
  }
}

function formatRetrySeconds(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1000))
  return `${secs}s`
}

/**
 * Official 2.1.326 #149 (`class uv`) — writes API retry progress lines to
 * stderr in `claude -p` when retrying an overloaded or failing request on a
 * terminal (after `PRINT_WAIT_NOTICE_DELAY_MS`, non-stream-json only).
 */
export class PrintRetryNoticeWriter {
  private readonly isShown: boolean
  private waitingSince: number
  private lastShownAttempt: number | undefined

  constructor(
    outputFormat?: string,
    private readonly deps: {
      writeStderr?: (text: string) => void
      now?: () => number
      stderrIsTerminal?: boolean
      stdoutIsTerminal?: boolean
      delayMs?: number
    } = {},
  ) {
    this.waitingSince = (deps.now ?? Date.now)()
    this.isShown =
      outputFormat !== 'stream-json' &&
      shouldWriteWaitNoticeOnStderr({
        outputFormat,
        stderrIsTerminal:
          deps.stderrIsTerminal ?? process.stderr.isTTY === true,
        stdoutIsTerminal:
          deps.stdoutIsTerminal ?? process.stdout.isTTY === true,
      })
  }

  observe(msg: {
    type?: string
    subtype?: string
    attempt?: number
    max_retries?: number
    retry_delay_ms?: number
    error_status?: number | null
    error?: string
    no_response?: { waited_ms: number; retry_wait_ms: number }
  }): void {
    const now = (this.deps.now ?? Date.now)()
    if (msg.type !== 'system' || msg.subtype !== 'api_retry') {
      this.waitingSince = now
      this.lastShownAttempt = undefined
      return
    }
    const retryDelayMs = msg.retry_delay_ms ?? 0
    const elapsedPlusDelay = now - this.waitingSince + retryDelayMs
    const threshold = this.deps.delayMs ?? PRINT_WAIT_NOTICE_DELAY_MS
    if (
      !this.isShown ||
      elapsedPlusDelay < threshold ||
      msg.attempt === undefined ||
      msg.attempt === this.lastShownAttempt
    ) {
      return
    }
    this.lastShownAttempt = msg.attempt
    const statusCode =
      msg.error === 'overloaded' ? 529 : (msg.error_status ?? undefined)
    const label = formatApiRetryStatusLabel(statusCode)
    const body = msg.no_response
      ? `No response from the API after ${formatRetrySeconds(msg.no_response.waited_ms)} \u00b7 retrying, waiting up to ${formatRetrySeconds(msg.no_response.retry_wait_ms)}`
      : `${label} \u00b7 retrying in ${formatRetrySeconds(retryDelayMs)}`
    const ofMax =
      msg.max_retries !== undefined && msg.attempt <= msg.max_retries
        ? ` of ${msg.max_retries}`
        : ''
    const write =
      this.deps.writeStderr ?? ((text: string) => process.stderr.write(text))
    write(`${chalk.dim(`${body} \u00b7 attempt ${msg.attempt}${ofMax}`)}\n`)
  }
}

/**
 * Official 2.1.328 (#659) `tengu_dreamy_reef` (default `true`):
 * In `claude -p` text output mode (neither `json` nor `stream-json`), write a
 * concise notice on stderr when a cross-session peer message is held or
 * dropped, explaining how to allow inbound peer messages.
 */
export class PrintPeerHoldNoticeWriter {
  constructor(
    private readonly outputFormat: string | undefined,
    private readonly deps: {
      writeStderr?: (text: string) => void
      isEnabled?: () => boolean
      settingsHint?: string
    } = {},
  ) {}

  observe(msg: {
    type?: string
    subtype?: string
    from?: string
    state?: string
    outcome?: string
    reason?: string
    cause?: string
  }): string | undefined {
    if (
      this.outputFormat === 'json' ||
      this.outputFormat === 'stream-json' ||
      msg.type !== 'system' ||
      msg.subtype !== 'peer_message_hold'
    ) {
      return undefined
    }
    const enabled =
      this.deps.isEnabled?.() ??
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_dreamy_reef', true)
    if (!enabled) return undefined

    const sender = msg.from ? ` from "${msg.from}"` : ''
    const state = msg.state ?? msg.outcome ?? 'held'
    const actionVerb =
      state === 'dropped' ||
      state === 'expired' ||
      state === 'denied' ||
      state === 'refused'
        ? `dropped (${state})`
        : 'held for approval'
    const allowHint =
      this.deps.settingsHint ??
      'run with --settings and a file that sets "crossSessionInbound" to "accept"'
    const text = `Cross-session message${sender} was ${actionVerb}. To allow incoming cross-session messages here, ${allowHint}.`
    const write =
      this.deps.writeStderr ?? ((s: string) => process.stderr.write(s))
    write(`${text}\n`)
    return text
  }
}

/**
 * densable `Sk` / Official 2.1.326 `class cv` — prints each turn's text result
 * immediately when the turn ends, and mirrors error results to stderr when
 * stdout is redirected/captured while stderr is a terminal (#149).
 */
export class PrintTextResults {
  private lastPrinted: PrintTextResultMessage | undefined
  private printedCount = 0
  private endsWithNewline = true

  constructor(
    private readonly limits: {
      maxTurns?: number
      maxBudgetUsd?: number
    },
    private readonly write: (text: string) => void = writeToStdout,
    private readonly isStdoutTty: () => boolean = () =>
      process.stdout.isTTY === true,
    private readonly writeStderr: (text: string) => void = text => {
      process.stderr.write(text)
    },
    private readonly isStderrTty: () => boolean = () =>
      process.stderr.isTTY === true,
  ) {}

  printAtTurnEnd(msg: PrintTextResultMessage, extra?: string): void {
    try {
      if (
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_jazzy_puddle', true) &&
        !isBlankTextResult(msg, extra) &&
        msg.terminal_reason !== 'tool_deferred_unavailable'
      ) {
        this.print(msg, extra)
      }
    } catch (err) {
      logError(toError(err))
    }
  }

  printAtExit(msg: PrintTextResultMessage, extra?: string): void {
    if (
      msg !== this.lastPrinted &&
      (this.printedCount === 0 || !isBlankTextResult(msg, extra))
    ) {
      this.print(msg, extra)
    }
    if (this.printedCount > 1) {
      logEvent('tengu_print_text_results', {
        results_printed: this.printedCount,
      })
    }
  }

  private print(msg: PrintTextResultMessage, extra?: string): void {
    let text = ''
    switch (msg.subtype) {
      case 'success': {
        let raw = String(msg.result ?? '')
        // Official 2.1.341 (#211): when a built-in command (e.g. /compact)
        // fails with empty result text, surface its error message instead of
        // printing a blank line.
        const msgErrors = (msg as { errors?: unknown }).errors
        if (
          raw.trim() === '' &&
          Array.isArray(msgErrors) &&
          msgErrors.length > 0
        ) {
          raw = msgErrors
            .filter((e): e is string => typeof e === 'string' && e.length > 0)
            .join('\n')
        }
        const combined = extra === undefined ? raw : `${extra}\n${raw}`
        text = combined.endsWith('\n') ? combined : combined + '\n'
        break
      }
      case 'error_during_execution':
        text = 'Execution error'
        break
      case 'error_max_turns':
        text = `Error: Reached max turns (${this.limits.maxTurns})`
        break
      case 'error_max_budget_usd':
        text = `Error: Exceeded USD budget (${this.limits.maxBudgetUsd})`
        break
      case 'error_max_structured_output_retries': {
        const errors = msg.errors as string[] | undefined
        text = `Error: ${errors?.[0] ?? 'Failed to provide valid structured output after maximum retries'}`
        break
      }
    }
    const stdoutTty = this.isStdoutTty()
    const output = stdoutTty ? sanitizePrintTextForTty(text) : text
    const prefix =
      this.printedCount === 0 ? '' : this.endsWithNewline ? '\n' : '\n\n'
    // Official 2.1.326 #149: when stdout is redirected/captured and stderr is
    // a terminal, mirror error results to stderr so failures are never silent.
    const isErrorResult =
      (msg as { is_error?: boolean }).is_error === true ||
      msg.subtype !== 'success'
    if (isErrorResult && this.isStderrTty() && !stdoutTty) {
      const errBody =
        msg.subtype === 'success' ? String(msg.result ?? '') : text
      this.writeStderr(`${sanitizePrintTextForTty(errBody).trimEnd()}\n`)
    }
    this.write(prefix + output)
    this.lastPrinted = msg
    this.printedCount++
    this.endsWithNewline = output.endsWith('\n')
  }
}

export function countsAsHeadlessLastMessage(message: {
  type: string
  subtype?: unknown
}): boolean {
  if (HEADLESS_LAST_MESSAGE_SKIP_TYPES.has(message.type)) return false
  return !(
    message.type === 'system' &&
    typeof message.subtype === 'string' &&
    HEADLESS_LAST_MESSAGE_SKIP_SYSTEM_SUBTYPES.has(message.subtype)
  )
}

/**
 * Official 2.1.323 #2008: warning printed by `claude -p` when a claude.ai
 * login ended and Claude Code fell back to `ant auth login`, explicitly noting
 * that `claude auth logout` also removes saved MCP server logins and plugin
 * secrets.
 */
export function formatPrintEndedClaudeAiLoginWarning(
  organization: string,
): string {
  return `Your claude.ai login ended; continuing on the sign-in from ant auth login instead, and its usage is billed to ${organization}. Run claude auth login to sign in again. To keep using the sign-in from ant auth login without this warning, run claude auth logout. That removes the ended login and the other credentials Claude Code has saved, such as MCP server logins and plugin secrets.`
}

/**
 * Official 2.1.341 (#211): normalize a built-in slash command failure (such as
 * `/compact` failing with `tengu_compact_failed`) so `claude -p` never prints a
 * blank line and always sets `is_error: true` + non-empty error text.
 */
export function resolveBuiltInCommandErrorResult<
  T extends {
    type?: string
    subtype?: string
    is_error?: boolean
    result?: unknown
    errors?: string[]
  },
>(result: T, commandErrorText: string | undefined): T & { errors?: string[] } {
  const trimmedErr = commandErrorText?.trim()
  if (!trimmedErr) return result
  const existingResult =
    typeof result.result === 'string' ? result.result.trim() : ''
  const existingErrors = Array.isArray(result.errors) ? result.errors : []
  return {
    ...result,
    is_error: true,
    result: existingResult.length > 0 ? result.result : trimmedErr,
    errors: existingErrors.includes(trimmedErr)
      ? existingErrors
      : [...existingErrors, trimmedErr],
  }
}

/**
 * Official 2.1.341 (#236): build a stream-json / bridge safeguard model
 * fallback system frame (`model_fallback`, `model_refusal_no_fallback`,
 * `model_consent_fallback`, `safeguard_fallback_by_category`) so phones and
 * `claude.ai/code` display the model switch notice.
 */
export function formatSafeguardModelFallbackEvent(params: {
  subtype:
    | 'model_fallback'
    | 'model_refusal_no_fallback'
    | 'model_consent_fallback'
  originalModel: string
  fallbackModel?: string
  safeguardFallbackByCategory?: string
  reason?: string
  sessionId: string
  uuid: string
}): {
  type: 'system'
  subtype:
    | 'model_fallback'
    | 'model_refusal_no_fallback'
    | 'model_consent_fallback'
  original_model: string
  fallback_model?: string
  safeguard_fallback_by_category?: string
  reason?: string
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: params.subtype,
    original_model: params.originalModel,
    ...(params.fallbackModel ? { fallback_model: params.fallbackModel } : {}),
    ...(params.safeguardFallbackByCategory
      ? { safeguard_fallback_by_category: params.safeguardFallbackByCategory }
      : {}),
    ...(params.reason ? { reason: params.reason } : {}),
    session_id: params.sessionId,
    uuid: params.uuid,
  }
}

/**
 * Official 2.1.353 (#148): extract non-empty text answer from an earlier turn's
 * SDK `result` message so `claude -p --output-format json` can include
 * `earlier_results` when background work starts another turn.
 */
export function extractEarlierResultAnswer(
  msg: { type?: string; subtype?: string; result?: unknown } | undefined,
): string | undefined {
  if (!msg || msg.type !== 'result') return undefined
  if (typeof msg.result !== 'string') return undefined
  if (msg.result.trim() === '') return undefined
  return msg.result
}

/**
 * Official 2.1.353 (#148): attach `earlier_results` onto the final JSON result
 * object printed by `claude -p --output-format json` when prior turns produced
 * non-empty answers before background work started another turn.
 */
export function attachEarlierResultsToJsonResult<
  T extends Record<string, unknown>,
>(
  finalResult: T,
  earlierResults: readonly string[],
): T & { earlier_results?: string[] } {
  if (earlierResults.length === 0) return finalResult
  return {
    ...finalResult,
    earlier_results: [...earlierResults],
  }
}

export type ManagedHookFailureReason =
  | 'timed_out'
  | 'invalid_json'
  | 'failed_to_run'

/**
 * Official 2.1.348 (#429): decide whether `claude -p` should emit a stderr
 * warning when a managed hook fails non-blockingly and execution continues.
 * On macOS/Linux, always warn on stderr; on Windows, only warn with text output
 * when stderr is attached to a terminal.
 */
export function shouldWarnManagedHookFailureOnStderr(opts: {
  outputFormat?: string
  platform?: NodeJS.Platform
  stderrIsTerminal?: boolean
}): boolean {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return true
  const isTextOutput =
    opts.outputFormat === undefined || opts.outputFormat === 'text'
  const isTty = opts.stderrIsTerminal ?? process.stderr.isTTY === true
  return isTextOutput && isTty
}

/**
 * Official 2.1.348 (#429): classify whether a hook response represents a
 * non-blocking continuation failure (couldn't run, timed out, or returned
 * invalid JSON). Blocking exits (exitCode === 2) and successes return undefined.
 */
export function classifyManagedHookFailureReason(event: {
  outcome?: string
  exitCode?: number
  exit_code?: number
  stderr?: string
  output?: string
  stoppedAfterItsTimeout?: boolean
}): ManagedHookFailureReason | undefined {
  const exitCode = event.exitCode ?? event.exit_code
  if (event.outcome === 'success' || event.outcome === 'blocking') {
    return undefined
  }
  if (exitCode === 2) {
    return undefined
  }
  const detail = `${event.stderr ?? ''}\n${event.output ?? ''}`
  if (
    event.stoppedAfterItsTimeout === true ||
    /\btimed?\s*out\b/i.test(detail)
  ) {
    return 'timed_out'
  }
  if (event.outcome === 'cancelled') {
    return undefined
  }
  if (
    /invalid json|json validation failed|not a valid hook output|failed to parse.*json/i.test(
      detail,
    )
  ) {
    return 'invalid_json'
  }
  if (event.outcome === 'error' || (exitCode !== undefined && exitCode !== 0)) {
    return 'failed_to_run'
  }
  return undefined
}

/**
 * Official 2.1.348 (#429): format the stderr warning emitted when `claude -p`
 * continues after a managed hook couldn't run, timed out, or returned invalid JSON.
 */
export function formatManagedHookFailureWarning(params: {
  hookEvent: string
  hookName: string
  reason: ManagedHookFailureReason
}): string {
  const phrase =
    params.reason === 'timed_out'
      ? 'timed out'
      : params.reason === 'invalid_json'
        ? 'returned invalid JSON'
        : "couldn't run"
  return `Warning: Managed ${params.hookEvent} hook "${params.hookName}" ${phrase}; continuing.`
}

function isManagedHookInPolicySettings(
  hookEvent: string,
  hookName: string,
): boolean {
  try {
    const { getSettingsForSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('src/utils/settings/settings.js') as typeof import('src/utils/settings/settings.js')
    const policyHooks = getSettingsForSource('policySettings')?.hooks as
      | Record<
          string,
          Array<{
            hooks?: Array<{
              command?: string
              url?: string
              prompt?: string
              tool?: string
            }>
          }>
        >
      | undefined
    const matchers = policyHooks?.[hookEvent]
    if (!Array.isArray(matchers)) return false
    for (const matcher of matchers) {
      for (const h of matcher?.hooks ?? []) {
        const display = h.command ?? h.url ?? h.prompt ?? h.tool
        if (
          typeof display === 'string' &&
          display.length > 0 &&
          (hookName === display || hookName.includes(display))
        ) {
          return true
        }
      }
    }
  } catch {
    // settings lookup optional
  }
  return false
}

export type ManagedHookFailureObservation = {
  hookId?: string
  hook_id?: string
  hookName?: string
  hook_name?: string
  hookEvent?: string
  hook_event?: string
  outcome?: string
  exitCode?: number
  exit_code?: number
  stderr?: string
  output?: string
  isManagedHook?: boolean
  hookSource?: string
  stoppedAfterItsTimeout?: boolean
}

/**
 * Official 2.1.348 (#429): emits a stderr warning in `claude -p` whenever a
 * managed hook couldn't run, timed out, or returned invalid JSON and execution
 * continued (on Windows, only with text output in a terminal).
 */
export class PrintManagedHookWarningWriter {
  private readonly warnedHookIds = new Set<string>()
  private readonly enabled: boolean

  constructor(
    outputFormat?: string,
    private readonly deps: {
      writeStderr?: (text: string) => void
      platform?: NodeJS.Platform
      stderrIsTerminal?: boolean
      isManagedHook?: (hookEvent: string, hookName: string) => boolean
    } = {},
  ) {
    this.enabled = shouldWarnManagedHookFailureOnStderr({
      outputFormat,
      platform: deps.platform,
      stderrIsTerminal: deps.stderrIsTerminal,
    })
  }

  observe(event: ManagedHookFailureObservation): string | undefined {
    if (!this.enabled) return undefined
    const hookId = event.hookId ?? event.hook_id
    if (hookId && this.warnedHookIds.has(hookId)) return undefined

    const hookEvent = event.hookEvent ?? event.hook_event ?? 'Hook'
    const hookName = event.hookName ?? event.hook_name ?? ''
    const isManaged =
      event.isManagedHook === true ||
      event.hookSource === 'policySettings' ||
      (this.deps.isManagedHook
        ? this.deps.isManagedHook(hookEvent, hookName)
        : isManagedHookInPolicySettings(hookEvent, hookName))
    if (!isManaged) return undefined

    const reason = classifyManagedHookFailureReason(event)
    if (!reason) return undefined

    if (hookId) this.warnedHookIds.add(hookId)
    const line = formatManagedHookFailureWarning({
      hookEvent,
      hookName: hookName || hookEvent,
      reason,
    })
    const write =
      this.deps.writeStderr ?? ((text: string) => process.stderr.write(text))
    write(`${line}\n`)
    return line
  }

  observeStreamMessage(message: Record<string, unknown>): string | undefined {
    if (message.type === 'system' && message.subtype === 'hook_response') {
      return this.observe(message as ManagedHookFailureObservation)
    }
    return undefined
  }
}
