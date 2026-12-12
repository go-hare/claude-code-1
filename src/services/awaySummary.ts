/**
 * densable ePt — session recap for away_summary.
 * Gold: deny-all tools, under-40-word prompt, 400-char cap, no memory inject.
 */
import { APIUserAbortError } from '@anthropic-ai/sdk'
import { logForDebugging } from '../utils/debug.js'
import { createUserMessage, extractTextContent } from '../utils/messages.js'
import { getLastCacheSafeParams, runForkedAgent } from '../utils/forkedAgent.js'
import { isRemoteRecapEnabled } from '../utils/remoteRecapGate.js'
import {
  getSessionState,
  hasSessionMetadataChangedListener,
  notifySessionMetadataChanged,
} from '../utils/sessionState.js'
import { truncateAtWordBoundary } from '../utils/stringUtils.js'
import { currentLimits } from './claudeAiLimits.js'

/** densable f/Hbm=400 */
export const AWAY_SUMMARY_RECAP_MAX_CHARS = 400

const PROMPT_EN =
  'The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown. Lead with the overall goal and current task, then the one next action. Skip root-cause narrative, fix internals, secondary to-dos, and em-dash tangents.'

export async function generateAwaySummary(
  _messages: readonly unknown[],
  signal: AbortSignal,
  options?: { force?: boolean; billedToUsageCredits?: boolean },
): Promise<string | null> {
  // Official 2.1.326 (#55): skip automatic session recaps when the last reply
  // was billed to usage credits (overage); explicit `/recap` (`force: true`)
  // still runs.
  if (
    !options?.force &&
    (options?.billedToUsageCredits ?? currentLimits.overageInUse === true)
  ) {
    logForDebugging('[awaySummary] skipped: last reply billed to usage credits')
    return null
  }
  const cacheSafeParams = getLastCacheSafeParams()
  if (!cacheSafeParams) {
    logForDebugging('[awaySummary] no CacheSafeParams saved, skipping')
    return null
  }
  if (signal.aborted) return null

  const abortController = new AbortController()
  signal.addEventListener('abort', () => abortController.abort(), {
    once: true,
  })

  try {
    const result = await runForkedAgent({
      promptMessages: [createUserMessage({ content: PROMPT_EN })],
      cacheSafeParams,
      overrides: { abortController },
      canUseTool: async () => ({
        behavior: 'deny',
        message: 'Away summary cannot use tools',
        decisionReason: { type: 'other', reason: 'away_summary' },
      }),
      querySource: 'away_summary',
      forkLabel: 'away_summary',
      skipTranscript: true,
      skipCacheWrite: true,
      maxTurns: 1,
    })
    if (signal.aborted) return null

    const lastAssistant = result.messages
      .slice()
      .reverse()
      .find(m => m.type === 'assistant')
    if (!lastAssistant || lastAssistant.type !== 'assistant') return null
    if (lastAssistant.isApiErrorMessage) return null
    const content = lastAssistant.message?.content
    const text = Array.isArray(content)
      ? extractTextContent(content, ' ')
      : typeof content === 'string'
        ? content
        : null
    const trimmed = text?.trim() || null
    if (!trimmed) return null
    if (trimmed.length > AWAY_SUMMARY_RECAP_MAX_CHARS) {
      const capped = truncateAtWordBoundary(
        trimmed,
        AWAY_SUMMARY_RECAP_MAX_CHARS,
      )
      logForDebugging(
        `[awaySummary] recap capped from ${trimmed.length} to ${capped.length} chars`,
      )
      return capped
    }
    return trimmed
  } catch (err) {
    if (err instanceof APIUserAbortError || signal.aborted) return null
    logForDebugging(`[awaySummary] generation failed: ${err}`)
    return null
  }
}

export type RemoteRecapState = {
  startedForTurnEnd: boolean
  inFlight: AbortController | null
}

export function createRemoteRecapState(): RemoteRecapState {
  return {
    startedForTurnEnd: false,
    inFlight: null,
  }
}

/** Official 2.1.337 `$ql` — clear turn-end latch when a new turn begins. */
export function resetRemoteRecapForNewTurn(state: RemoteRecapState): void {
  state.startedForTurnEnd = false
  state.inFlight?.abort()
  state.inFlight = null
}

/**
 * Official 2.1.337 `gWo` / `k` (`chunk-6y23d5s1.js`):
 * When the session transitions to idle with a metadata listener attached and
 * `isRemoteRecapEnabled()` (`CLAUDE_CODE_ENABLE_REMOTE_RECAP` /
 * `tengu_harbor_moth`) is enabled, generate a turn-end recap in the background
 * and publish it via `notifySessionMetadataChanged({ recap })`.
 */
export function maybeStartRemoteRecap(
  state: RemoteRecapState,
  opts?: {
    env?: NodeJS.ProcessEnv
    gbValue?: boolean
    generate?: (signal: AbortSignal) => Promise<string | null>
  },
): boolean {
  if (!hasSessionMetadataChangedListener()) return false
  if (!isRemoteRecapEnabled({ env: opts?.env, gbValue: opts?.gbValue })) {
    return false
  }
  if (state.startedForTurnEnd) return false
  state.startedForTurnEnd = true

  state.inFlight?.abort()
  const controller = new AbortController()
  state.inFlight = controller
  const runGenerate =
    opts?.generate ?? (signal => generateAwaySummary([], signal))

  void runGenerate(controller.signal)
    .then(text => {
      if (controller.signal.aborted || !text) return
      if (getSessionState() === 'running') {
        logForDebugging(
          '[awaySummary] ccr recap dropped: new turn already running',
        )
        return
      }
      notifySessionMetadataChanged({ recap: text })
    })
    .catch(err => {
      logForDebugging(`[awaySummary] ccr recap failed: ${err}`)
    })
  return true
}
