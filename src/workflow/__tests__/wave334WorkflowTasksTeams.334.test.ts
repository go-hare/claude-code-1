/**
 * Wave 3A (2.1.331 -> 2.1.334) comprehensive regression tests for all 11 Workflow,
 * Tasks & Agent Teams/SendMessage items:
 * #57, #152, #236, #238, #250, #251, #258, #260, #459, #510, #529
 */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeHooks } from '../../../packages/workflow-engine/src/engine/hooks.js'
import { createEngineContext } from '../../../packages/workflow-engine/src/engine/context.js'
import { createProgressBus } from '../progress/bus.js'
import { createProgressStoreFromBus } from '../progress/store.js'
import {
  appendTeammateTranscriptMessage,
  TEAMMATE_MESSAGES_UI_CAP,
} from '../../tasks/InProcessTeammateTask/types.js'
import {
  findRunningWorkflowAgent,
  listRunningWorkflowAgents,
  type LocalWorkflowTaskState,
  stopSingleWorkflowAgent,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { formatTaskNotFoundMessage } from '../../tasks/resolveTaskForStop.js'
import { getPrompt as getSendMessagePrompt } from '../../tools/SendMessageTool/prompt.js'
import { SendMessageTool } from '../../tools/SendMessageTool/SendMessageTool.js'
import { TaskGetTool } from '../../tools/TaskGetTool/TaskGetTool.js'
import { TaskStopTool } from '../../tools/TaskStopTool/TaskStopTool.js'
import { TaskUpdateTool } from '../../tools/TaskUpdateTool/TaskUpdateTool.js'
import type { Message } from '../../types/message.js'
import {
  createMailboxPollState,
  pollTeammateMailboxOnce,
  shouldRetryMailboxPoll,
} from '../../utils/swarm/inProcessRunner.js'
import {
  blockTask,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  updateTask,
} from '../../utils/tasks.js'
import {
  getInboxPath,
  MAILBOX_MARK_RETRY_LIMIT,
  markMessagesAsRead,
  readUnreadMessages,
  writeToMailbox,
} from '../../utils/teammateMailbox.js'
import { createFollowMoveJournalStore } from '../persistence.js'
import {
  installWorkflowTaskProgressBridge,
  WORKFLOW_PENDING_LOG_CAP,
} from '../taskProgressBridge.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origTaskListEnv = process.env.CLAUDE_CODE_TASK_LIST_ID
const origConfigDirEnv = process.env.CLAUDE_CONFIG_DIR

afterEach(() => {
  if (origTaskListEnv === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
  else process.env.CLAUDE_CODE_TASK_LIST_ID = origTaskListEnv
  if (origConfigDirEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = origConfigDirEnv
  for (const d of tempDirs.splice(0)) {
    try {
      chmodSync(d, 0o755)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})

describe('Wave 3A Workflows, Tasks & Agent Teams Alignment (2.1.331 -> 2.1.334)', () => {
  test('#57 & #251: concurrent linked deletes never reuse IDs or resurrect deleted tasks, and TaskGet filters completed blockers', async () => {
    const cfgDir = makeTempDir('w3a-tasks-')
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    const listId = `list-${Date.now()}`
    process.env.CLAUDE_CODE_TASK_LIST_ID = listId

    const id1 = await createTask(listId, {
      subject: 'Task 1',
      description: 'First',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    const id2 = await createTask(listId, {
      subject: 'Task 2',
      description: 'Second',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    const id3 = await createTask(listId, {
      subject: 'Task 3',
      description: 'Third',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    await blockTask(listId, id1, id2)
    await blockTask(listId, id2, id3)

    // Delete linked tasks concurrently — none should resurrect, and next ID must advance past id3
    await Promise.all([deleteTask(listId, id1), deleteTask(listId, id2)])
    const remaining = await listTasks(listId)
    expect(remaining.map(t => t.id)).toEqual([id3])
    expect(remaining[0]!.blockedBy).toEqual([])

    const id4 = await createTask(listId, {
      subject: 'Task 4',
      description: 'Never reuses deleted id',
      status: 'pending',
      blocks: [],
      blockedBy: [],
    })
    expect(Number(id4)).toBeGreaterThan(Number(id3))

    // TaskGet filters out completed tasks from blockedBy
    await blockTask(listId, id3, id4)
    await updateTask(listId, id3, { status: 'completed' })
    const getRes = await TaskGetTool.call({ taskId: id4 }, {} as never)
    expect(getRes.data.task?.blockedBy).toEqual([])
  })

  test('#529: TaskUpdateTool passes updated subject/description to mailbox assignment when same update changes them', async () => {
    const cfgDir = makeTempDir('w3a-taskupdate-')
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    const prevTeams = process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
    process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
    try {
      const listId = `list-529-${Date.now()}`
      process.env.CLAUDE_CODE_TASK_LIST_ID = listId

      const taskId = await createTask(listId, {
        subject: 'Old subject',
        description: 'Old description',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      })

      const teamName = listId
      const fakeCtx = {
        agentId: 'lead',
        getAppState: () => ({
          teamContext: {
            teamName,
            selfAgentName: 'team-lead',
            teammates: {
              'w1@team': { name: 'worker1', agentId: 'w1@team' },
            },
          },
          tasks: {},
        }),
        setAppState: () => {},
      } as never

      await TaskUpdateTool.call(
        {
          taskId,
          subject: 'New subject',
          description: 'New description',
          owner: 'worker1',
        },
        fakeCtx,
      )

      const inboxMsgs = await readUnreadMessages('worker1', teamName)
      expect(inboxMsgs.length).toBe(1)
      const payload = JSON.parse(inboxMsgs[0]!.text) as {
        type: string
        subject: string
        description: string
      }
      expect(payload.type).toBe('task_assignment')
      expect(payload.subject).toBe('New subject')
      expect(payload.description).toBe('New description')
    } finally {
      if (prevTeams === undefined) {
        delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
      } else {
        process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = prevTeams
      }
    }
  })

  test('#510: cmux pane IDs longer than 10 digits are accepted without becoming [invalid id]', async () => {
    const cfgDir = makeTempDir('w3a-cmux-')
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    const teamName = `team-cmux-${Date.now()}`
    const longPaneId = '%123456789012345678'
    await writeToMailbox(
      'worker',
      {
        from: 'team-lead',
        text: JSON.stringify({
          type: 'permission_request',
          paneId: longPaneId,
        }),
        timestamp: new Date().toISOString(),
      },
      teamName,
    )
    const msgs = await readUnreadMessages('worker', teamName)
    expect(msgs.length).toBe(1)
    expect(msgs[0]!.text).toContain(longPaneId)
    expect(msgs[0]!.text).not.toContain('[invalid id]')
  })

  test('#236: corrupt/unreadable inbox is never clobbered on write and teammate poll bounds mark-read retries without infinite loop', async () => {
    const cfgDir = makeTempDir('w3a-mailbox-236-')
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    const teamName = `team-236-${Date.now()}`
    const inboxPath = getInboxPath('alice', teamName)
    mkdirSync(join(inboxPath, '..'), { recursive: true })
    writeFileSync(inboxPath, '{not valid json', 'utf8')

    // writeToMailbox must not clobber corrupt inbox (returns undefined on soft-fail)
    const msgId = await writeToMailbox(
      'alice',
      { from: 'lead', text: 'hello', timestamp: new Date().toISOString() },
      teamName,
    )
    expect(msgId).toBeUndefined()
    expect(readFileSync(inboxPath, 'utf8')).toBe('{not valid json')
    expect(await markMessagesAsRead('alice', teamName)).toBe(false)

    // pollTeammateMailboxOnce delivers a message once even when markRead repeatedly fails,
    // stopping retries after MAILBOX_MARK_RETRY_LIMIT instead of repeating turns endlessly.
    const state = createMailboxPollState()
    const identity = {
      agentId: 'alice@team',
      agentName: 'alice',
      teamName,
      parentSessionId: 'sess-1',
      planModeRequired: false,
    }
    const msg = {
      from: 'team-lead',
      text: 'do the task once',
      timestamp: '2026-01-01T00:00:00.000Z',
      read: false,
    }
    let markCalls = 0
    const deliveries: string[] = []
    let nowMs = 1_000
    // Polls 1..4 retry marking read; poll 5 delivers unmarked once; polls 6+ never re-deliver
    for (let i = 0; i < MAILBOX_MARK_RETRY_LIMIT + 4; i++) {
      nowMs += 1_000
      const res = await pollTeammateMailboxOnce(
        identity,
        'task-alice',
        () => {},
        state,
        {
          readMailboxFn: async () => [msg],
          markBatchFn: async () => {
            markCalls++
            return false
          },
          now: () => nowMs,
        },
      )
      if (res?.type === 'new_message') {
        deliveries.push(res.message)
      }
    }
    expect(deliveries).toEqual(['do the task once'])
    expect(markCalls).toBe(MAILBOX_MARK_RETRY_LIMIT)
    expect(shouldRetryMailboxPoll(state)).toBe(false)
  })

  test('#250: ephemeral tool progress messages coalesce in place without blanking teammate view', () => {
    const initial: Message[] = [
      {
        type: 'user',
        uuid: 'u1',
        message: { role: 'user', content: 'run tests' },
      } as unknown as Message,
      {
        type: 'assistant',
        uuid: 'a1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Running...' }],
        },
      } as unknown as Message,
    ]
    let transcript = initial
    for (let i = 0; i < TEAMMATE_MESSAGES_UI_CAP + 40; i++) {
      transcript = appendTeammateTranscriptMessage(transcript, {
        type: 'progress',
        uuid: `p-${i}`,
        data: { type: 'bash_progress', output: `line ${i}` },
      } as unknown as Message)
    }
    // Original user + assistant messages MUST still be present (not evicted by 90 progress ticks!)
    expect(transcript.length).toBe(3)
    expect(String(transcript[0]!.uuid)).toBe('u1')
    expect(String(transcript[1]!.uuid)).toBe('a1')
    expect(String(transcript[2]!.uuid)).toBe(
      `p-${TEAMMATE_MESSAGES_UI_CAP + 39}`,
    )
  })

  test('#152 & #258: can stop one running workflow agent while others continue, and SendMessage refuses messaging it', async () => {
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const wfTask = {
      id: 'wf-task-1',
      type: 'local_workflow',
      status: 'running',
      description: 'Release pipeline',
      startTime: Date.now(),
      outputFile: '/tmp/wf.log',
      outputOffset: 0,
      notified: false,
      workflowRunId: 'run-1',
      workflowName: 'release',
      abortController: new AbortController(),
      agentControllers: new Map([
        ['wf-agent-1', ac1],
        ['wf-agent-2', ac2],
      ]),
    } as unknown as LocalWorkflowTaskState
    const tasks = { [wfTask.id]: wfTask }

    expect(listRunningWorkflowAgents(tasks).map(a => a.agentId)).toEqual([
      'wf-agent-1',
      'wf-agent-2',
    ])
    expect(findRunningWorkflowAgent('wf-agent-1', tasks)?.workflow.id).toBe(
      'wf-task-1',
    )
    expect(
      formatTaskNotFoundMessage(
        'missing-id',
        () => ({ tasks }) as never,
        undefined,
        undefined,
      ),
    ).toContain('wf-agent-1')

    // #258: SendMessage to a running workflow agent refuses instead of starting a second copy
    const sendRes = await SendMessageTool.call(
      { to: 'wf-agent-1', message: 'hello' },
      {
        agentId: undefined,
        getAppState: () => ({ tasks, teamContext: undefined }),
        setAppState: () => {},
      } as never,
    )
    expect(sendRes.data.success).toBe(false)
    expect(sendRes.data.message).toBe(
      'Agent wf-agent-1 is still running in a workflow and takes no messages. TaskStop with its ID, from the main conversation, stops it.',
    )

    // #152: TaskStop stops ONLY wf-agent-1 with user-skip while wf-agent-2 keeps running
    const stopRes = await TaskStopTool.call({ task_id: 'wf-agent-1' }, {
      agentId: undefined,
      getAppState: () => ({ tasks }),
      setAppState: (updater: (prev: { tasks: typeof tasks }) => unknown) => {
        updater({ tasks })
      },
    } as never)
    expect(stopRes.data.task_type).toBe('workflow_agent')
    expect(ac1.signal.aborted).toBe(true)
    expect((ac1.signal.reason as Error)?.message).toBe('user-skip')
    expect(ac2.signal.aborted).toBe(false)
    expect(wfTask.status).toBe('running')

    // Stopping same agent again returns false (already aborted)
    const secondStop = stopSingleWorkflowAgent(
      wfTask.id,
      'wf-agent-1',
      updater => {
        updater({ tasks })
      },
    )
    expect(secondStop).toBe(false)
  })

  test('#260: SendMessage prompt & lead-with-no-teammates message accurately describe busy inbox & main routing', () => {
    const prompt = getSendMessagePrompt(true)
    expect(prompt).toContain(
      'Exception: when the result says "Message sent to <name>\'s inbox", a busy teammate or team lead sees that message only after its current turn ends.',
    )

    const cfgDir = makeTempDir('w3a-sendmsg-260-')
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    const teamName = `team-260-${Date.now()}`

    return SendMessageTool.call({ to: 'team-lead', message: 'ping' }, {
      agentId: 'team-lead',
      getAppState: () => ({
        tasks: {},
        teamContext: {
          teamName,
          selfAgentName: 'team-lead',
          leadAgentId: 'team-lead',
          teammates: {},
        },
      }),
      setAppState: () => {},
    } as never).then(res => {
      expect(res.data.success).toBe(true)
      expect(res.data.message).toBe(
        'Message saved to team-lead\'s inbox, but team-lead will not read it until this session has a teammate. Send to "main" to reach it.',
      )
    })
  })

  test('#238: workflow script tight-loop logging bounds memory in both engine hooks and taskProgressBridge', async () => {
    // 1. Engine hook caps synchronous log bursts per tick without blowing memory
    const emittedLogs: string[] = []
    const ctx = createEngineContext({
      runId: 'run-tight-log',
      workflowName: 'tight-log',
      ports: {
        journalStore: {
          read: async () => [],
          append: async () => {},
          truncate: async () => {},
        },
        progressEmitter: {
          emit: (ev: { type: string; message?: string }) => {
            if (ev.type === 'log' && typeof ev.message === 'string') {
              emittedLogs.push(ev.message)
            }
          },
        },
        agentRunner: async () => ({
          kind: 'ok' as const,
          text: '',
          costUsd: 0,
          tokenCount: 0,
          toolCount: 0,
        }),
      } as never,
      host: {
        readFile: async () => '',
        exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      } as never,
      signal: new AbortController().signal,
      cwd: process.cwd(),
      budgetTotal: null,
      journal: [],
    })
    const hooks = makeHooks(ctx, async () => {
      throw new Error('sub-workflow unused')
    })
    for (let i = 0; i < 20_000; i++) {
      hooks.log(`line ${i}`)
    }
    expect(emittedLogs.length).toBeLessThanOrEqual(2_500)

    // 2. taskProgressBridge prunes excess workflow_log items while preserving agent/phase events
    const bus = createProgressBus()
    const store = createProgressStoreFromBus(bus)
    const flushed: Array<{ type: string }> = []
    const bridge = installWorkflowTaskProgressBridge({
      bus,
      store,
      flushMs: 60_000,
      resendIntervalMs: 0,
      getBinding: runId => ({
        taskId: `task-${runId}`,
        description: 'tight log test',
        startTime: Date.now(),
      }),
      emit: params => {
        if (Array.isArray(params.workflowProgress)) {
          flushed.push(...(params.workflowProgress as Array<{ type: string }>))
        }
      },
    })
    try {
      bus.emit({
        type: 'agent_started',
        runId: 'run-log',
        agentId: 1,
        label: 'reviewer',
        promptPreview: 'Check PR',
      })
      for (let i = 0; i < WORKFLOW_PENDING_LOG_CAP * 4; i++) {
        bus.emit({
          type: 'log',
          runId: 'run-log',
          message: `spam ${i}`,
        })
      }
      bus.emit({
        type: 'phase_started',
        runId: 'run-log',
        phase: 'finalizing',
      })
      bridge.forceFlush('run-log')
      expect(flushed.some(x => x.type === 'workflow_agent')).toBe(true)
      expect(flushed.some(x => x.type === 'workflow_phase')).toBe(true)
      expect(
        flushed.filter(x => x.type === 'workflow_log').length,
      ).toBeLessThanOrEqual(WORKFLOW_PENDING_LOG_CAP * 2)
    } finally {
      bridge.dispose()
    }
  })

  test('#459: running workflow journal store follows session folder/worktree moves without losing progress', async () => {
    const dirA = makeTempDir('w3a-wf-dirA-')
    const dirB = makeTempDir('w3a-wf-dirB-')
    let activeDir = dirA
    const store = createFollowMoveJournalStore(() => activeDir)

    const runId = 'run-move-459'
    await store.append(runId, {
      seq: 1,
      ts: Date.now(),
      kind: 'phase',
      phase: 'init',
    } as never)

    // Simulate session moving to a new worktree/folder and moving the runs dir with it
    renameSync(join(dirA, runId), join(dirB, runId))
    activeDir = dirB

    await store.append(runId, {
      seq: 2,
      ts: Date.now(),
      kind: 'phase',
      phase: 'verifying',
    } as never)

    expect(existsSync(join(dirB, runId, 'journal.jsonl'))).toBe(true)
    const entries = await store.read(runId)
    expect(entries.length).toBe(2)
  })
})
