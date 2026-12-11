/**
 * Wave 1B alignment tests for Official Claude Code 2.1.345 Daemon / BG / AgentView / Workflows
 * (11 items: #43, #150, #205, #206, #207, #218, #219, #241, #289, #320, #321).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  classifyUnconnectedNamedPipeStdinAction,
  detectWindowsUnconnectedNamedPipeStdin,
} from '../../cli/bg/windowsNamedPipeStdin.js'
import {
  CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV,
  RETIRE_GRACE_AGENTS_VIEW_MS,
  RETIRE_GRACE_LONG_MS,
  RETIRE_GRACE_MS,
  detectMacOsLogoutTokenLost,
  formatCronCarryNote,
  getActiveScheduledTaskLeaseCountForTests,
  hashCarriedPrompts,
  releaseScheduledTaskLease,
  resetScheduledTaskLeasesForTests,
  shouldSuppressReplayedRespawnPrompt,
  tryAcquireScheduledTaskLease,
  waitForTurnHandoffWithBound,
} from '../bgWorker.js'
import { selectJobsForRespawnAll } from '../bgHandlers.js'
import { getBgRetireHoldHours, resolveBgRetireGraceMs } from '../bgManager.js'
import {
  CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV,
  consumeAgentViewRelaunchMarker,
  getAgentViewStopSlashHint,
  serializeAgentViewRelaunchChoices,
} from '../../screens/agentView/helpers.js'
import {
  buildBackgroundHandoffState,
  deliverMessageToHandedOffSubagent,
  noteAgentsEnded,
  staysForBackgroundAgentAfterReply,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import {
  canResumeWorkflowStatus,
  checkWorkflowNotRunningForResume,
  filterUnfinishedJournalAgents,
  formatWorkflowResumePrompt,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'

afterEach(() => {
  resetScheduledTaskLeasesForTests()
  delete process.env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV]
  delete process.env.CLAUDE_CODE_AGENT_VIEW_RELAUNCH
})

describe('2.1.345 Daemon / BG / AgentView / Workflows (#43, #150, #205-#207, #218-#219, #241, #289, #320-#321)', () => {
  test('#43 Windows unconnected named-pipe stdin handling for --bg, -p, and -p --input-format=stream-json', () => {
    const unconnected = detectWindowsUnconnectedNamedPipeStdin({
      platform: 'win32',
      isTTY: false,
      fstatFn: () => ({ isSocket: () => true, isFIFO: () => false }),
      readProbeFn: () => {
        throw Object.assign(new Error('not connected'), { code: 'ENOTCONN' })
      },
    })
    expect(unconnected.isNamedPipeSocket).toBe(true)
    expect(unconnected.hasUnpiped).toBe(true)

    expect(
      classifyUnconnectedNamedPipeStdinAction(['--bg', 'fix bug'], unconnected),
    ).toBe('bg-ignore')
    expect(
      classifyUnconnectedNamedPipeStdinAction(['-p', 'hello'], unconnected),
    ).toBe('print-warn')
    expect(
      classifyUnconnectedNamedPipeStdinAction(
        ['-p', '--input-format=stream-json'],
        unconnected,
      ),
    ).toBe('stream-json-error')

    // Non-Windows is unaffected
    expect(
      detectWindowsUnconnectedNamedPipeStdin({ platform: 'darwin' }).hasUnpiped,
    ).toBe(false)
  })

  test('#150 respawn --all skips already-run exec commands and includes finished old-version sessions', () => {
    const jobs = [
      {
        short: 'aaaa1111',
        state: {
          state: 'working',
          cliVersion: '2.1.337',
          template: undefined,
          respawnFlags: [],
        },
      },
      {
        short: 'bbbb2222',
        state: {
          state: 'done',
          cliVersion: '2.1.337',
          template: undefined,
          respawnFlags: [],
        },
      },
      {
        short: 'cccc3333',
        state: {
          state: 'done',
          cliVersion: '2.1.345',
          template: undefined,
          respawnFlags: [],
        },
      },
      {
        short: 'dddd4444',
        state: {
          state: 'done',
          cliVersion: '2.1.337',
          template: 'exec',
          respawnFlags: [],
        },
      },
    ]
    const selected = selectJobsForRespawnAll(
      jobs,
      '2.1.345',
      s => s.state === 'done',
      s => s.template === 'exec' && s.respawnFlags.length === 0,
    )
    expect(selected.liveToRespawn.map(j => j.short)).toEqual(['aaaa1111'])
    expect(selected.finishedOldVersion.map(j => j.short)).toEqual(['bbbb2222'])
    expect(selected.skippedExec.map(j => j.short)).toEqual(['dddd4444'])
  })

  test('#205 scheduled task cross-session lease deduplication and cronCarryNote', () => {
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: '2026-12-11T04:00',
        sessionId: 'sess-A',
      }),
    ).toBe(true)
    // Another concurrent session cannot fire the same scheduled task bucket
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: '2026-12-11T04:00',
        sessionId: 'sess-B',
      }),
    ).toBe(false)
    releaseScheduledTaskLease('cron-1', '2026-12-11T04:00', 'sess-A')
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: '2026-12-11T04:00',
        sessionId: 'sess-B',
      }),
    ).toBe(true)

    const note = formatCronCarryNote([
      { id: 'c1', cron: '*/5 * * * *', prompt: 'check CI', recurring: true },
    ])
    expect(note).toContain('check CI')
    expect(note).toContain('*/5 * * * *')

    // Expired lease entries are pruned on subsequent acquire/release calls
    resetScheduledTaskLeasesForTests()
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-old-1',
        fireBucket: 100,
        sessionId: 'sess-A',
        ttlMs: 1_000,
        nowMs: 1_000,
      }),
    ).toBe(true)
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-old-2',
        fireBucket: 101,
        sessionId: 'sess-A',
        ttlMs: 1_000,
        nowMs: 1_000,
      }),
    ).toBe(true)
    expect(getActiveScheduledTaskLeaseCountForTests()).toBe(2)
    // Advancing past expiry prunes both stale leases when a new lease is acquired
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-new',
        fireBucket: 200,
        sessionId: 'sess-B',
        ttlMs: 1_000,
        nowMs: 5_000,
      }),
    ).toBe(true)
    expect(getActiveScheduledTaskLeaseCountForTests()).toBe(1)
  })

  test('#206 CLAUDE_BG_CARRIED_PROMPTS_SHA256 & parked_at_restart prevent replaying initial prompt/tool call', () => {
    expect(CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV).toBe(
      'CLAUDE_BG_CARRIED_PROMPTS_SHA256',
    )
    const sha = hashCarriedPrompts(['run tests'])
    expect(
      shouldSuppressReplayedRespawnPrompt({
        candidatePrompt: 'run tests',
        carriedPromptsSha256: sha,
      }),
    ).toEqual({ suppress: true, reason: 'carried_prompts_sha256_match' })

    expect(
      shouldSuppressReplayedRespawnPrompt({
        candidatePrompt: 'run tests',
        parkedAtRestart: true,
      }),
    ).toEqual({ suppress: true, reason: 'parked_at_restart' })

    expect(
      shouldSuppressReplayedRespawnPrompt({
        candidatePrompt: 'brand new follow-up',
        carriedPromptsSha256: sha,
      }),
    ).toEqual({ suppress: false })
  })

  test('#207 detects macOS logout token/network loss for automatic respawn in claude agents', () => {
    expect(
      detectMacOsLogoutTokenLost({
        platform: 'darwin',
        jobState: {
          state: 'blocked',
          detail: 'Keychain error: errSecInteractionNotAllowed after logout',
        },
      }),
    ).toBe(true)
    expect(
      detectMacOsLogoutTokenLost({
        platform: 'darwin',
        jobState: { state: 'idle', darwinBootSessionId: 'boot-old' },
        currentDarwinBootSessionId: 'boot-new',
      }),
    ).toBe(true)
    expect(
      detectMacOsLogoutTokenLost({
        platform: 'linux',
        jobState: { state: 'blocked', detail: 'Keychain error' },
      }),
    ).toBe(false)
  })

  test('#218 finished subagents stay addressable across background_handoff and receive delivered messages', () => {
    const runningTask = {
      id: 'agent-1',
      type: 'local_agent',
      status: 'running',
      description: 'worker 1',
      isBackgrounded: true,
      pendingMessages: [],
    } as never
    const finishedTask = {
      id: 'agent-2',
      type: 'local_agent',
      status: 'completed',
      description: 'worker 2',
      isBackgrounded: true,
      pendingMessages: [],
    } as never

    expect(staysForBackgroundAgentAfterReply(finishedTask)).toBe(true)
    const handoff = buildBackgroundHandoffState({
      'agent-1': runningTask,
      'agent-2': finishedTask,
    })
    expect(handoff.kind).toBe('background_handoff')
    expect(handoff.moveRunning.map(a => a.agentId)).toEqual(['agent-1'])
    expect(handoff.endedAgents.map(a => a.agentId)).toEqual(['agent-2'])

    const afterEnd = noteAgentsEnded(handoff, ['agent-1'])
    expect(afterEnd.moveRunning).toEqual([])
    expect(afterEnd.endedAgents.map(a => a.agentId)).toEqual([
      'agent-2',
      'agent-1',
    ])

    const received: Array<{ agentId: string; msg: string }> = []
    const delivered = deliverMessageToHandedOffSubagent(
      afterEnd,
      'agent-2',
      'please check one more file',
      undefined,
      (agentId, msg) => received.push({ agentId, msg }),
    )
    expect(delivered).toBe(true)
    expect(received).toEqual([
      { agentId: 'agent-2', msg: 'please check one more file' },
    ])
  })

  test('#219 CLAUDE_AGENTS_RELAUNCH_CHOICES preserves /model, /effort, and /fast across update relaunch', () => {
    const serialized = serializeAgentViewRelaunchChoices({
      model: 'claude-opus-4-6',
      effort: 'high',
      fastMode: true,
    })
    expect(serialized).toBeDefined()
    const env: NodeJS.ProcessEnv = {
      CLAUDE_CODE_AGENT_VIEW_RELAUNCH: '1',
      [CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV]: serialized,
    }
    const consumed = consumeAgentViewRelaunchMarker(env)
    expect(consumed.relaunched).toBe(true)
    expect(consumed.choices).toEqual({
      model: 'claude-opus-4-6',
      effort: 'high',
      fastMode: true,
    })
    // One-shot consumption clears env vars
    expect(env[CLAUDE_AGENTS_RELAUNCH_CHOICES_ENV]).toBeUndefined()
    expect(env.CLAUDE_CODE_AGENT_VIEW_RELAUNCH).toBeUndefined()
  })

  test('#241 finished agents stay ready up to 4 hours while AgentView is open (1 hour otherwise; low-mem still sheds)', () => {
    expect(RETIRE_GRACE_AGENTS_VIEW_MS).toBe(14_400_000)
    expect(RETIRE_GRACE_LONG_MS).toBe(3_600_000)
    expect(
      resolveBgRetireGraceMs({ isAgentsViewOpen: true, lowMem: false }),
    ).toBe(14_400_000)
    expect(
      resolveBgRetireGraceMs({ isAgentsViewOpen: false, lowMem: false }),
    ).toBe(3_600_000)
    expect(
      resolveBgRetireGraceMs({ isAgentsViewOpen: true, lowMem: true }),
    ).toBe(RETIRE_GRACE_MS)
    expect(getBgRetireHoldHours(true)).toBe(4)
    expect(getBgRetireHoldHours(false)).toBe(1)
  })

  test('#289 workflows in failed/killed/stopped/paused states are resumable, running duplicate is blocked, and finished agents skipped', () => {
    expect(canResumeWorkflowStatus('paused')).toBe(true)
    expect(canResumeWorkflowStatus('failed')).toBe(true)
    expect(canResumeWorkflowStatus('killed')).toBe(true)
    expect(canResumeWorkflowStatus('stopped')).toBe(true)
    expect(canResumeWorkflowStatus('running')).toBe(false)
    expect(canResumeWorkflowStatus('completed')).toBe(false)

    const runningGuard = checkWorkflowNotRunningForResume('run-123', {
      t1: {
        id: 't1',
        type: 'local_workflow',
        status: 'running',
        workflowRunId: 'run-123',
      } as never,
    })
    expect(runningGuard.ok).toBe(false)
    if (!runningGuard.ok) {
      expect(runningGuard.message).toContain(
        'is still running (task t1). Resuming now would run two copies of its agents against the same journal.',
      )
    }

    const remaining = filterUnfinishedJournalAgents([
      { id: 'a1', status: 'completed' },
      { id: 'a2', status: 'failed' },
      { id: 'a3', status: 'pending' },
    ])
    expect(remaining.map(a => a.id)).toEqual(['a2', 'a3'])

    expect(
      formatWorkflowResumePrompt({
        scriptPath: 'wf.ts',
        workflowRunId: 'run-123',
        status: 'failed',
      }),
    ).toContain('Resume the failed workflow')
  })

  test('#320 /stop in claude agents displays open-session hint instead of starting a new session', () => {
    const hint = getAgentViewStopSlashHint()
    expect(hint).toContain('Open the session you mean')
    expect(hint).toContain('/stop')
  })

  test('#321 waitForTurnHandoffWithBound bounds first-turn hydration stall on long restarted sessions', async () => {
    const neverResolves = new Promise<void>(() => {})
    const res = await waitForTurnHandoffWithBound({
      hydratePromise: neverResolves,
      msgsLoaded: () => 42,
      msgsInJsonl: 5000,
      maxWaitMs: 30,
    })
    expect(res.timedOut).toBe(true)
    expect(res.msgsLoaded).toBe(42)
    expect(res.msgsInJsonl).toBe(5000)
    expect(res.waitedMs).toBeLessThan(500)
  })
})
