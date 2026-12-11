import { afterEach, describe, expect, test } from 'bun:test'
import { BaseHookInputSchema } from '../../entrypoints/sdk/coreSchemas.js'
import { resolveAgentSummaryMode } from '../../services/AgentSummary/agentSummary.js'
import { ActivityManager } from '../activityManager.js'
import { extractAgentMentions } from '../attachments/shared.js'
import {
  clearFrontmatterTooLargeFiles,
  getFrontmatterTooLargeFiles,
  MAX_FRONTMATTER_BYTES,
  parseFrontmatter,
  recordFrontmatterTooLargeFile,
} from '../frontmatterParser.js'
import {
  handlePeerMessageStatusFrame,
  noteOutstandingSend,
  notifyUnreadPeersOnSessionExit,
  resetPeerReceiptsForTests,
  setOnPeerMessageStatus,
  setSendPeerReceipt,
} from '../peerReceipts.js'
import {
  filterClassifierDisallowedTools,
  leavesAutoModeUnchecked,
} from '../permissions/yoloClassifier.js'
import { buildConfigAndFileDiagnostics } from '../status.js'

afterEach(() => {
  clearFrontmatterTooLargeFiles()
  resetPeerReceiptsForTests()
  ActivityManager.resetInstance()
})

describe('Wave 2 Convergence Lane 1 wired production behaviors', () => {
  test('#29: extractAgentMentions strips trailing sentence period from @agent-name.', () => {
    expect(extractAgentMentions('Please ask @agent-reviewer.')).toEqual([
      'agent-reviewer',
    ])
    expect(
      extractAgentMentions('Talk to @agent-foo:bar. And @agent-baz..'),
    ).toEqual(['agent-foo:bar', 'agent-baz'])
  })

  test('#35: notifyUnreadPeersOnSessionExit emits peer-session-ended drop receipt and correlates on sender', () => {
    const sent: Array<{
      status: string
      dropReason?: string
      origMsgId?: string
    }> = []
    setSendPeerReceipt((msg, status, extra) => {
      sent.push({
        status,
        dropReason: extra?.dropReason,
        origMsgId: msg.origin?.msg_id,
      })
    })
    const count = notifyUnreadPeersOnSessionExit([
      {
        from: 'uds:/tmp/sender.sock',
        msg_id: '11111111-1111-4111-8111-111111111111',
      },
      {
        from: 'bridge:remote-session',
        msg_id: '22222222-2222-4222-8222-222222222222',
      },
    ])
    expect(count).toBe(1)
    expect(sent).toEqual([
      {
        status: 'dropped',
        dropReason: 'peer-session-ended',
        origMsgId: '11111111-1111-4111-8111-111111111111',
      },
    ])

    const received: Array<{
      status: string
      dest: string
      dropReason?: string
    }> = []
    noteOutstandingSend(
      '11111111-1111-4111-8111-111111111111',
      'uds:/tmp/target.sock',
    )
    setOnPeerMessageStatus((status, dest, extra) => {
      received.push({ status, dest, dropReason: extra?.dropReason })
    })
    const handled = handlePeerMessageStatusFrame({
      action: 'peer_message_status',
      status: 'dropped',
      drop_reason: 'peer-session-ended',
      orig_msg_id: '11111111-1111-4111-8111-111111111111',
    })
    expect(handled).toBe(true)
    expect(received).toEqual([
      {
        status: 'dropped',
        dest: 'uds:/tmp/target.sock',
        dropReason: 'peer-session-ended',
      },
    ])
  })

  test('#172: parseFrontmatter rejects >64 KB frontmatter and /status lists skipped file path', () => {
    const huge = `---\ndescription: "${'x'.repeat(MAX_FRONTMATTER_BYTES + 100)}"\n---\nbody`
    const parsed = parseFrontmatter(huge, '/repo/.claude/skills/big/SKILL.md')
    expect(parsed.frontmatterTooLarge).toBe(true)
    expect(parsed.asWrittenProblem).toContain('frontmatter_too_large')
    expect(parsed.content).toBe('body')

    recordFrontmatterTooLargeFile(
      '/repo/.claude/skills/big/SKILL.md',
      parsed.asWrittenProblem,
    )
    expect(getFrontmatterTooLargeFiles()).toHaveLength(1)
    const problems = buildConfigAndFileDiagnostics({ commands: [] })
    expect(
      problems.some(
        line =>
          typeof line === 'string' &&
          line.includes('SKILL.md') &&
          line.includes('frontmatter_too_large'),
      ),
    ).toBe(true)
  })

  test('#296: BaseHookInputSchema accepts model and context_window.context_window_size', () => {
    const parsed = BaseHookInputSchema().parse({
      session_id: 'sess-1',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/tmp',
      model: 'claude-opus-5-5[1m]',
      context_window: { context_window_size: 1_000_000 },
    })
    expect(parsed.model).toBe('claude-opus-5-5[1m]')
    expect(parsed.context_window?.context_window_size).toBe(1_000_000)
  })

  test('#324: leavesAutoModeUnchecked omits CLI-self-disabled PowerShell from classifier disallowed tools', () => {
    expect(
      leavesAutoModeUnchecked('PowerShell', { isPowerShellEnabled: false }),
    ).toBe(true)
    expect(
      leavesAutoModeUnchecked('PowerShell', { isPowerShellEnabled: true }),
    ).toBe(false)
    expect(
      leavesAutoModeUnchecked('Bash', { isPowerShellEnabled: false }),
    ).toBe(false)
    expect(
      filterClassifierDisallowedTools(
        ['PowerShell', 'PowerShell(*)', 'Bash(rm:*)'],
        {
          isPowerShellEnabled: false,
        },
      ),
    ).toEqual(['Bash(rm:*)'])
  })

  test('#335: ActivityManager wires AwakeActiveTimeTracker to record CLI active time', () => {
    let now = 1_000
    const recorded: Array<{ seconds: number; type: string }> = []
    const mgr = ActivityManager.createInstance({
      getNow: () => now,
      getActiveTimeCounter: () => ({
        add(val: number, attrs?: Record<string, string>) {
          recorded.push({ seconds: val, type: attrs?.type ?? '' })
        },
      }),
    })
    mgr.startCLIActivity('op-1')
    now += 2_500
    mgr.endCLIActivity('op-1')
    expect(recorded).toEqual([{ seconds: 2.5, type: 'cli' }])
  })

  test('#345: resolveAgentSummaryMode forces short notes behind custom ANTHROPIC_BASE_URL proxy', () => {
    const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
    try {
      process.env.ANTHROPIC_BASE_URL = 'https://proxy.corp.internal/anthropic'
      const decision = resolveAgentSummaryMode({
        provider: 'firstParty',
        flagValue: { mode: 'full' },
      })
      expect(decision).toEqual({ mode: 'short', source: 'release' })
    } finally {
      if (prevBaseUrl === undefined) {
        delete process.env.ANTHROPIC_BASE_URL
      } else {
        process.env.ANTHROPIC_BASE_URL = prevBaseUrl
      }
    }
  })
})
