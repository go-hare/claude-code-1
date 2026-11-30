import { leftoverBe, leftoverD2 } from './clientData.js'

/** densable `Itn` / `Dtn`. */
const LEFTOVER_SILENT_TURN_ITN =
  "The user hasn't heard from you in a while. As you continue, keep them updated when there's something to tell — a finding, a change of plan."
const LEFTOVER_SILENT_TURN_TURNS = 5
const LEFTOVER_SILENT_TURN_STRETCH = 3

function leftoverEnvOverride(name: string): boolean | undefined {
  const raw = process.env[name]
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '' || v === '0' || v === 'false' || v === 'no' || v === 'off') {
    return false
  }
  return true
}

/** densable `Ltn(e)` — `D2("silent_turn_reminder", Be(e), e, env)`. */
export function leftoverSilentTurnReminder(model?: string): boolean {
  if (typeof model !== 'string') return false
  return leftoverD2(
    'silent_turn_reminder',
    leftoverBe(model),
    model,
    leftoverEnvOverride('CLAUDE_CODE_SILENT_TURN_REMINDER'),
  )
}

/** densable `syt()` — focus view skips silent-turn inject. */
export function leftoverSilentTurnFocusOff(): boolean {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getIsNonInteractiveSession } =
      require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js')
    const { resolveFocusViewActiveFromSession } =
      require('../focusView.js') as typeof import('../focusView.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    return resolveFocusViewActiveFromSession({
      nonInteractive: getIsNonInteractiveSession(),
    })
  } catch {
    return false
  }
}

/** densable `Dtn()`. */
export function leftoverSilentTurnReminderText(): string {
  const env = process.env.CLAUDE_CODE_SILENT_TURN_REMINDER_TEXT
  if (typeof env === 'string' && env.trim() !== '') return env
  return LEFTOVER_SILENT_TURN_ITN
}

/** densable `Ntn()` / `fpr()`. */
function leftoverSilentTurnReminderTurns(): number {
  const env = process.env.CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS
  if (env !== undefined) {
    const n = Number(env)
    if (Number.isFinite(n) && n >= 1) return Math.floor(n)
  }
  return LEFTOVER_SILENT_TURN_TURNS
}

type LeftoverSilentTurnMsg = {
  type?: string
  isVirtual?: boolean
  isMeta?: boolean
  message?: { id?: string; content?: unknown }
  attachment?: { type?: string }
}

function leftoverSilentTurnSpoke(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some(block => {
    if (!block || typeof block !== 'object') return false
    const row = block as { type?: string; text?: string; name?: string }
    if (row.type === 'tool_use' && typeof row.name === 'string') return true
    if (row.type === 'text' && typeof row.text === 'string') {
      return row.text.trim() !== ''
    }
    return false
  })
}

function leftoverSilentTurnHasToolResult(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      block =>
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'tool_result',
    )
  )
}

/** densable `Fpr` — turns since last spoke vs reminder stretch. */
function leftoverSilentTurnCounts(messages: readonly unknown[]): {
  turnsSinceLastReminder: number
  remindersInStretch: number
} {
  let turns = 0
  let reminders = 0
  let currentId: string | undefined
  let spoke = false
  const flush = (): boolean => {
    if (currentId === undefined) return false
    if (spoke) return true
    if (reminders === 0) turns++
    currentId = undefined
    spoke = false
    return false
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as LeftoverSilentTurnMsg | undefined
    if (msg === undefined) continue
    if (
      (msg.type === 'user' || msg.type === 'assistant') &&
      msg.isVirtual === true
    ) {
      continue
    }
    if (msg.type === 'assistant') {
      const id = msg.message?.id
      if (id !== currentId) {
        if (flush()) {
          return {
            turnsSinceLastReminder: turns,
            remindersInStretch: reminders,
          }
        }
        currentId = id
      }
      if (leftoverSilentTurnSpoke(msg.message?.content)) spoke = true
      continue
    }
    if (flush()) {
      return { turnsSinceLastReminder: turns, remindersInStretch: reminders }
    }
    if (
      msg.type === 'attachment' &&
      msg.attachment?.type === 'silent_turn_reminder'
    ) {
      reminders++
      continue
    }
    if (
      msg.type === 'user' &&
      msg.isMeta !== true &&
      !leftoverSilentTurnHasToolResult(msg.message?.content)
    ) {
      break
    }
  }
  flush()
  return { turnsSinceLastReminder: turns, remindersInStretch: reminders }
}

/** densable `$pr(g)`. */
export function leftoverSilentTurnReminderAttachments(
  messages: readonly unknown[],
): Array<{ type: 'silent_turn_reminder'; text: string }> {
  const { turnsSinceLastReminder, remindersInStretch } =
    leftoverSilentTurnCounts(messages)
  if (
    remindersInStretch >= LEFTOVER_SILENT_TURN_STRETCH ||
    turnsSinceLastReminder < leftoverSilentTurnReminderTurns()
  ) {
    return []
  }
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { logEvent } =
      require('../../services/analytics/index.js') as typeof import('../../services/analytics/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    logEvent('silent_turn_reminder', { turns: turnsSinceLastReminder })
  } catch {
    // isolation — optional
  }
  return [
    { type: 'silent_turn_reminder', text: leftoverSilentTurnReminderText() },
  ]
}
