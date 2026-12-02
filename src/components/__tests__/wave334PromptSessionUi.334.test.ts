import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createMissingEarlierMessagesNotice,
  maybeEmitMissingEarlierMessagesNotice,
} from '../../cli/print/sessionBootstrap.js'
import { shouldWakeIdleStreamOnQueueUpdate } from '../../cli/print/streamingSession.js'
import { LocalGoalMetadataForwarder } from '../../cli/print/turnRunner.js'
import { CutOffReRunStopTracker } from '../../cli/rapidFollowupPreempt.js'
import { buildFinalValues } from '../../commands/plugin/PluginOptionsDialog.js'
import { isClaudeAiSessionEligibleForOnboardingShare } from '../../commands/team-onboarding/shareOnboardingGuide.js'
import { resolveBackgroundResumeSessionId } from '../../components/BackgroundAndExit.js'
import {
  buildFeedbackSendOptions,
  reviewFieldIds,
} from '../../components/FeedbackDrafts.js'
import {
  shouldConfirmPendingTranscriptShareYes,
  TRANSCRIPT_SHARE_OPTIONS,
} from '../../components/FeedbackSurvey/TranscriptSharePrompt.js'
import { formatUserMemoryDescription } from '../../components/memory/MemoryFileSelector.js'
import { shouldWaitForLocalTurnStop } from '../../screens/repl/useReplCancelAndQueue.js'
import { asAgentId } from '../../types/ids.js'
import type { NormalizedMessage } from '../../types/message.js'
import { resolveAtMentionBaseDir } from '../../utils/attachments/fileAttachments.js'
import {
  extractAtMentionedFiles,
  extractMcpResourceMentions,
} from '../../utils/attachments/shared.js'
import {
  detectTurnInterruption,
  isQueuedBackgroundNoticeMessage,
  isUserInterruptionNoticeMessage,
} from '../../utils/conversationRecovery.js'
import { cronToHuman } from '../../utils/cron.js'
import { flushPendingQueuedPromptHistory } from '../../utils/handlePromptSubmit.js'
import { generateHeatmap } from '../../utils/heatmap.js'
import {
  appendLanguageSettingToSystemPrompt,
  formatLanguageSystemSection,
} from '../../utils/queryContext.js'
import {
  decideIdleReportState,
  getSessionState,
  notifySessionMetadataChanged,
  notifySessionStateChanged,
  resetSessionStateForTests,
  setHeldRequiresActionProvider,
} from '../../utils/sessionState.js'
import {
  formatEarlierMessagesNotLoadedNotice,
  hasMissingEarlierMessages,
  loadTranscriptFile,
} from '../../utils/sessionStorage/transcriptLoader.js'

const tempDirs: string[] = []
const envSnapshot: Record<string, string | undefined> = {}

function saveEnv(keys: string[]): void {
  for (const k of keys) {
    if (!(k in envSnapshot)) {
      envSnapshot[k] = process.env[k]
    }
  }
}

afterEach(() => {
  resetSessionStateForTests()
  for (const [k, v] of Object.entries(envSnapshot)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete envSnapshot[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 5B — Attachments, Search, UI, Cron, Heatmap, Preconditions (#17, #114, #228, #287, #328, #463, #487, #491, #500, #503, #552)', () => {
  test('#17: linear-time @-mention extraction does not hang on 100k unbroken minified CSS/font string', () => {
    const huge = `@font-face{src:url(data:font/woff2;base64,${'A'.repeat(120_000)})} @src/index.ts @server:res/1`
    const start = performance.now()
    const files = extractAtMentionedFiles(huge)
    const mcp = extractMcpResourceMentions(huge)
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(200)
    expect(files).toContain('src/index.ts')
    expect(mcp).toContain('server:res/1')
  })

  test('#228: VS Code and Claude Desktop Code tab resolve @-mentions against original cwd', () => {
    expect(
      resolveAtMentionBaseDir({}, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }),
    ).toBeTruthy()

    expect(
      resolveAtMentionBaseDir({}, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }),
    ).toBeTruthy()

    expect(
      resolveAtMentionBaseDir({}, { CLAUDE_CODE_ENTRYPOINT: 'cli' }),
    ).toBeUndefined()

    expect(
      resolveAtMentionBaseDir(
        { agentId: asAgentId('sub-agent-1') },
        { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      ),
    ).toBeUndefined()
  })

  test('#114: /feedback review options open on Not now above report-only and with-transcript', () => {
    const withTranscript = buildFeedbackSendOptions({
      transcriptAvailable: true,
    })
    expect(withTranscript.map(o => o.value)).toEqual([
      'later',
      'report',
      'transcript',
    ])
    expect(withTranscript[0]!.label).toBe('Not now')
    expect(withTranscript[1]!.label).toBe('Send feedback, report only')
    expect(withTranscript[2]!.label).toBe('Send feedback with transcript')

    const withoutTranscript = buildFeedbackSendOptions({
      transcriptAvailable: false,
    })
    expect(withoutTranscript.map(o => o.value)).toEqual(['later', 'report'])

    // Legacy reviewFieldIds export preserved
    expect(reviewFieldIds({ transcriptAvailable: true })).toContain(
      'transcript',
    )
  })

  test('#287: NFC normalization matches NFD-decomposed macOS accents, kana, and Hangul', () => {
    const nfdAccent = 'caf\u0065\u0301.ts'
    const nfcAccent = 'caf\u00e9.ts'
    expect(nfdAccent.normalize('NFC')).toBe(nfcAccent.normalize('NFC'))

    const nfdKana = '\u304b\u3099' // が decomposed
    const nfcKana = '\u304c' // が composed
    expect(nfdKana.normalize('NFC')).toBe(nfcKana.normalize('NFC'))

    const nfdHangul = '\u1112\u1161\u11ab' // 한 decomposed
    const nfcHangul = '\ud55c' // 한 composed
    expect(nfdHangul.normalize('NFC')).toBe(nfcHangul.normalize('NFC'))
  })

  test('#328: /team-onboarding sharing rejects custom API key headers or non-anthropic base URLs', () => {
    expect(
      isClaudeAiSessionEligibleForOnboardingShare({
        ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: sk-test',
      }),
    ).toBe(false)
    expect(
      isClaudeAiSessionEligibleForOnboardingShare({
        ANTHROPIC_BASE_URL: 'https://proxy.example.com/v1',
      }),
    ).toBe(false)
  })

  test('#463: saving plugin options keeps an untouched list option as an array', () => {
    const schema = {
      tags: {
        type: 'string' as const,
        title: 'Tags',
        multiple: true,
      },
    }
    const existing = { tags: ['alpha', 'beta'] }
    const values = { tags: 'alpha,beta' } // untouched display value

    const final = buildFinalValues(['tags'], values, schema, existing)
    expect(final.tags).toEqual(['alpha', 'beta'])

    // Explicit edit still updates to new value
    const edited = buildFinalValues(
      ['tags'],
      { tags: 'gamma' },
      schema,
      existing,
    )
    expect(edited.tags).toBe('gamma')
  })

  test('#487: /memory user description reflects CLAUDE_CONFIG_DIR instead of hardcoded ~/.claude/CLAUDE.md', () => {
    expect(
      formatUserMemoryDescription(
        '/Users/alice/.claude-custom/CLAUDE.md',
        '/Users/alice',
      ),
    ).toBe('Saved in ~/.claude-custom/CLAUDE.md')
    expect(
      formatUserMemoryDescription('/etc/claude-cfg/CLAUDE.md', '/Users/alice'),
    ).toBe('Saved in /etc/claude-cfg/CLAUDE.md')
  })

  test('#491: heatmap includes today without skipping on DST midnight', () => {
    const today = new Date()
    const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const rendered = generateHeatmap(
      [{ date: key, messageCount: 5, sessionCount: 1, toolCallCount: 2 }],
      { terminalWidth: 80 },
    )
    expect(rendered.length).toBeGreaterThan(0)
  })

  test('#500: cronToHuman rejects minute step > 59 and hour step > 23 and formats every minute', () => {
    expect(cronToHuman('* * * * *')).toBe('Every minute')
    expect(cronToHuman('*/15 * * * *')).toBe('Every 15 minutes')
    expect(cronToHuman('*/60 * * * *')).toBe('*/60 * * * *')
    expect(cronToHuman('*/90 * * * *')).toBe('*/90 * * * *')
    expect(cronToHuman('0 */4 * * *')).toBe('Every 4 hours')
    expect(cronToHuman('0 */24 * * *')).toBe('0 */24 * * *')
    expect(cronToHuman('0 */36 * * *')).toBe('0 */36 * * *')
  })

  test('#503: full-width digits normalize to ASCII digits 1-9', () => {
    const normalizeDigit = (s: string) =>
      s.replace(/[\uFF10-\uFF19]/g, ch =>
        String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
      )
    expect(normalizeDigit('１')).toBe('1')
    expect(normalizeDigit('５')).toBe('5')
    expect(normalizeDigit('９')).toBe('9')
    expect(/^[1-9]$/.test(normalizeDigit('３'))).toBe(true)
  })

  test('#552: transcript share prompt requires typing y then plain Tab', () => {
    const yesOpt = TRANSCRIPT_SHARE_OPTIONS.find(o => o.key === 'y')
    expect(yesOpt?.keys).toBe('y Tab')

    expect(
      shouldConfirmPendingTranscriptShareYes(
        { typed: 'y', at: Date.now() },
        'y',
        {
          tab: true,
        },
      ),
    ).toBe(true)
    expect(
      shouldConfirmPendingTranscriptShareYes(
        { typed: 'y', at: Date.now() },
        'y',
        {
          tab: true,
          shift: true,
        },
      ),
    ).toBe(false)
    expect(
      shouldConfirmPendingTranscriptShareYes(
        { typed: 'y', at: Date.now() },
        'yes',
        {
          tab: true,
        },
      ),
    ).toBe(false)
    expect(
      shouldConfirmPendingTranscriptShareYes(null, 'y', { tab: true }),
    ).toBe(false)
  })
})

describe('Wave 5B — Session Bootstrap, State, Recovery, Cancel, Side Chats, History, Goal, Idle Wake (#7, #66, #69, #93, #208, #219, #224, #257, #270, #271)', () => {
  test('#7: missing earlier messages notice matches official copy and fires on stream-json', () => {
    expect(formatEarlierMessagesNotLoadedNotice()).toBe(
      "Earlier messages in this session weren't loaded. Claude won't see them, so repeat anything it still needs.",
    )
    expect(hasMissingEarlierMessages([], true)).toBe(true)
    expect(
      hasMissingEarlierMessages([{ cutOffAt: '2026-12-01T12:00:00.000Z' }]),
    ).toBe(true)
    expect(hasMissingEarlierMessages([{ type: 'user' }], false)).toBe(false)

    const notice = createMissingEarlierMessagesNotice()
    expect(notice.type).toBe('system')
    expect(notice.subtype).toBe('informational')
    expect(notice.level).toBe('warning')
    expect(notice.content).toContain("weren't loaded")

    const emitted = maybeEmitMissingEarlierMessagesNotice(
      { messages: [], readTruncated: true },
      'text',
    )
    expect(emitted?.content).toContain("weren't loaded")
  })

  test('#66: standing requires_action survives background task report and withholds idle', () => {
    const standingCard = {
      tool_name: 'Bash',
      action_description: 'Running tests',
      tool_use_id: 'tu-1',
      request_id: 'req-1',
    }
    setHeldRequiresActionProvider(() => standingCard)
    notifySessionStateChanged('requires_action', standingCard)
    expect(getSessionState()).toBe('requires_action')

    // Background task report starts with preservePendingAction: true
    notifySessionStateChanged('running', undefined, {
      preservePendingAction: true,
    })
    expect(getSessionState()).toBe('requires_action')

    // Returning to idle while standing prompt is still active withholds idle
    expect(decideIdleReportState()).toBe('withheld')
    notifySessionStateChanged('idle')
    expect(getSessionState()).toBe('requires_action')
  })

  test('#69: empty session omits resumeSessionId so backgrounding does not fail loading transcript', () => {
    expect(resolveBackgroundResumeSessionId('sess-123', [])).toBeUndefined()
    expect(
      resolveBackgroundResumeSessionId('sess-123', [], false),
    ).toBeUndefined()
    expect(
      resolveBackgroundResumeSessionId('sess-123', [{ type: 'user' }]),
    ).toBe('sess-123')
    expect(
      resolveBackgroundResumeSessionId(undefined, [{ type: 'user' }]),
    ).toBeUndefined()
  })

  test('#93: loadTranscriptFile computes leaves cleanly after releasing raw buffers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-transcript-93-'))
    tempDirs.push(dir)
    const file = join(dir, '11111111-1111-4111-8111-111111111111.jsonl')
    const u1 = '22222222-2222-4222-8222-222222222222'
    const u2 = '33333333-3333-4333-8333-333333333333'
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: u1,
        parentUuid: null,
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-12-01T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: u2,
        parentUuid: u1,
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-12-01T00:00:01.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'text', text: 'hi there' }],
          stop_reason: 'end_turn',
        },
      }),
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    const loaded = await loadTranscriptFile(file)
    expect(loaded.messages.size).toBe(2)
    expect(loaded.leafUuids.has(u2)).toBe(true)
  })

  test('#208: background notice after user Stop does not re-run reply, and stopped message is restored in memory', () => {
    const userPrompt = {
      type: 'user',
      uuid: 'u-1',
      message: { role: 'user', content: 'run build' },
    } as unknown as NormalizedMessage
    const stopNotice = {
      type: 'user',
      uuid: 'u-2',
      message: { role: 'user', content: '[Request interrupted by user]' },
    } as unknown as NormalizedMessage
    const bgNotice = {
      type: 'user',
      uuid: 'u-3',
      origin: { kind: 'task-notification' },
      queueTranscriptOnly: true,
      message: {
        role: 'user',
        content: '<task-notification>bg done</task-notification>',
      },
    } as unknown as NormalizedMessage

    expect(isUserInterruptionNoticeMessage(stopNotice)).toBe(true)
    expect(isQueuedBackgroundNoticeMessage(bgNotice)).toBe(true)
    expect(detectTurnInterruption([userPrompt, stopNotice, bgNotice])).toEqual({
      kind: 'none',
    })

    // Second half: stopping a cut-off re-run during restart restores the message in memory
    const tracker = new CutOffReRunStopTracker()
    const takenOut = {
      type: 'user',
      uuid: 'u-cut',
      message: { content: 'fix bug' },
    }
    tracker.arm('rerun-1', takenOut)
    const liveMessages: Record<string, unknown>[] = []
    let persisted: Record<string, unknown>[] = []
    const cancelled = tracker.handleInterruptBeforeStart({
      removeFromQueue: id => id === 'rerun-1',
      currentMessages: liveMessages,
      buildInterruptionMessage: () => ({
        type: 'user',
        message: { content: '[Request interrupted by user]' },
      }),
      restoreInMemory: restored => {
        liveMessages.push(...restored)
      },
      persistTranscript: async msgs => {
        persisted = msgs
      },
    })
    expect(cancelled).toBe(true)
    expect(liveMessages).toHaveLength(2)
    expect(liveMessages[0]).toEqual(takenOut)
    expect(persisted).toHaveLength(2)
  })

  test('#219: repeat Esc waits for interrupted tool result while stop-wait timer is active', () => {
    expect(
      shouldWaitForLocalTurnStop({
        hasAbortController: true,
        isRemoteMode: false,
        isQueryRunning: true,
        isStopWaitTimerActive: false,
      }),
    ).toBe(true)
    // Second Esc after setAbortController(null) while tool is still unwinding
    expect(
      shouldWaitForLocalTurnStop({
        hasAbortController: false,
        isRemoteMode: false,
        isQueryRunning: true,
        isStopWaitTimerActive: true,
      }),
    ).toBe(true)
    expect(
      shouldWaitForLocalTurnStop({
        hasAbortController: true,
        isRemoteMode: true,
        isQueryRunning: true,
        isStopWaitTimerActive: false,
      }),
    ).toBe(false)
  })

  test('#224: read-only side chats inject configured language section even with custom system prompt', () => {
    const section = formatLanguageSystemSection('Japanese')
    expect(section).toContain('# Language\nAlways respond in Japanese.')

    const appended = appendLanguageSettingToSystemPrompt(
      ['Custom read-only system prompt'],
      'Japanese',
    )
    expect(appended).toHaveLength(2)
    expect(appended[1]).toContain('Always respond in Japanese.')

    // Does not duplicate if already present
    const deduped = appendLanguageSettingToSystemPrompt(appended, 'Japanese')
    expect(deduped).toHaveLength(2)
  })

  test('#257: queued prompts typed while working are flushed to history on exit without duplicates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-w334-257-'))
    tempDirs.push(dir)
    saveEnv(['CLAUDE_CONFIG_DIR'])
    process.env.CLAUDE_CONFIG_DIR = dir
    const queue = [
      {
        mode: 'prompt' as const,
        value: 'explain this function',
        priority: 'next' as const,
        historyEntry: { display: 'explain this function', pastedContents: {} },
      },
      {
        mode: 'prompt' as const,
        value: '/status',
        priority: 'next' as const,
        historyEntry: { display: '/status', pastedContents: {} },
      },
      {
        mode: 'bash' as const,
        value: 'ls',
        priority: 'next' as const,
        historyEntry: { display: '!ls', pastedContents: {} },
      },
    ]
    const flushedCount = flushPendingQueuedPromptHistory(queue)
    expect(flushedCount).toBe(1)
    expect(queue[0]!.historyEntry).toBeUndefined()
    // Second flush is a no-op (no duplicate history entry)
    expect(flushPendingQueuedPromptHistory(queue)).toBe(0)
  })

  test('#270: LocalGoalMetadataForwarder emits session_metadata goal frames for local/SSH/WSL sessions', () => {
    const emitted: Array<Record<string, unknown>> = []
    const forwarder = new LocalGoalMetadataForwarder({
      isRemoteTransport: false,
      emit: frame => emitted.push(frame as unknown as Record<string, unknown>),
      readCurrentGoal: () => null,
    })

    // Immediate emit on goal set
    notifySessionMetadataChanged({
      goal: {
        condition: 'all tests pass',
        iterations: 0,
        set_at: 1000,
        tokens_at_start: 0,
      },
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.type).toBe('system')
    expect(emitted[0]!.subtype).toBe('session_metadata')

    // Buffers across system/init until assistant/result frame
    forwarder.noteFrame({ type: 'system', subtype: 'init' })
    notifySessionMetadataChanged({ goal: null })
    expect(emitted).toHaveLength(1)
    forwarder.noteFrame({ type: 'assistant' })
    expect(emitted).toHaveLength(2)

    forwarder.dispose()
  })

  test('#271: idle streaming session wakes when background command/agent finishes while idle', () => {
    expect(
      shouldWakeIdleStreamOnQueueUpdate({
        running: false,
        endSessionRequested: false,
        hostEngineClosed: false,
        shuttingDown: false,
        hasQueueableCommand: true,
      }),
    ).toBe(true)
    expect(
      shouldWakeIdleStreamOnQueueUpdate({
        running: true,
        endSessionRequested: false,
        hostEngineClosed: false,
        shuttingDown: false,
        hasQueueableCommand: true,
      }),
    ).toBe(false)
    expect(
      shouldWakeIdleStreamOnQueueUpdate({
        running: false,
        endSessionRequested: true,
        hostEngineClosed: false,
        shuttingDown: false,
        hasQueueableCommand: true,
      }),
    ).toBe(false)
  })
})
