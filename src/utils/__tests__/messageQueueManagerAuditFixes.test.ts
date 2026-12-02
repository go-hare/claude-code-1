import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AgentId } from '../../types/ids.js'
import {
  clearCommandQueue,
  collapseBacklogTaskNotifications,
  consume,
  countRemainingWakePollEventsAfter,
  createMessageQueue,
  demoteFromNow,
  dequeueAll,
  dequeueAllMatching,
  enqueue,
  enqueuePendingNotification,
  getCommandQueue,
  getCommandQueueSnapshot,
  getCommandsByMaxPriority,
  holdBack,
  letHeldBackGo,
  popAllEditable,
  popEditableAt,
  promoteMainThreadQueueToNow,
  promoteToNow,
  queueAfterTurn,
  releaseQueuedAfterTurn,
  remove,
  resetCommandQueue,
  settleScreening,
  subscribeCommandsConsumed,
  subscribeCommandsDiscarded,
  subscribeToCommandQueue,
} from '../messageQueueManager.js'
import { recordCommandRunWait } from '../processUserInput/commandRunWaits.js'
import { recordPromptSubmitWait } from '../processUserInput/promptSubmitWaits.js'

beforeEach(() => {
  resetCommandQueue()
})

afterEach(() => {
  resetCommandQueue()
})

describe('D-H15: messageQueueManager correctness & security fixes', () => {
  test('releaseQueuedAfterTurn ignores passive wake:false poll-events and other agents now items', () => {
    // Passive wake:false poll-event with priority 'now' MUST NOT drop staged main-thread items
    enqueue({
      value: '<status/>',
      mode: 'poll-event',
      priority: 'now',
      isMeta: true,
      pollEvent: { kind: 'repl-status', envelope: '<status/>', wake: false },
    })
    // Another agent's 'now' command MUST NOT drop main-thread staged items
    enqueue({
      value: 'other-agent-urgent',
      mode: 'prompt',
      priority: 'now',
      agentId: 'subagent-99' as AgentId,
    })

    queueAfterTurn({ value: 'after-turn-1', mode: 'prompt' })
    releaseQueuedAfterTurn()

    expect(getCommandQueue().map(c => c.value)).toContain('after-turn-1')
  })

  test('releaseQueuedAfterTurn settles waiters and emits commandsDiscarded when dropping staged items', async () => {
    const discarded: string[] = []
    const unsub = subscribeCommandsDiscarded(cmds => {
      for (const c of cmds) discarded.push(String(c.value))
    })
    try {
      enqueue({ value: 'urgent-now', mode: 'prompt', priority: 'now' })
      const stagedUuid = '00000000-0000-4000-8000-0000000000c1'
      const submitWait = recordPromptSubmitWait(stagedUuid)
      const runWait = recordCommandRunWait(stagedUuid)

      queueAfterTurn({
        value: 'staged-dropped',
        mode: 'prompt',
        uuid: stagedUuid as never,
      })
      releaseQueuedAfterTurn()

      expect(discarded).toEqual(['staged-dropped'])
      await expect(submitWait).resolves.toEqual({
        drop: 'the prompt was removed from the queue before it ran',
      })
      await expect(runWait).rejects.toThrow(
        /removed from the queue before it ran/,
      )
    } finally {
      unsub()
    }
  })

  test('clear() empties queue and transient state BEFORE emitting commandsDiscarded (re-entrant enqueue preserved)', () => {
    enqueue({ value: 'old-1', mode: 'prompt' })
    queueAfterTurn({ value: 'staged-1', mode: 'prompt' })
    holdBack(cmd => cmd.mode === 'prompt')

    const seenDiscarded: string[] = []
    const unsub = subscribeCommandsDiscarded(cmds => {
      for (const c of cmds) seenDiscarded.push(String(c.value))
      // Re-entrantly enqueue inside listener: must survive clear()!
      enqueue({ value: 'reentrant-after-clear', mode: 'prompt' })
    })
    try {
      clearCommandQueue()
      expect(seenDiscarded).toEqual(['old-1', 'staged-1'])
      expect(getCommandQueue().map(c => c.value)).toEqual([
        'reentrant-after-clear',
      ])
      // activeHold was cleared so a fresh holdBack succeeds without throwing
      const release = holdBack(() => false)
      release()
    } finally {
      unsub()
    }
  })

  test('dequeueAll, dequeueAllMatching, and getCommandsByMaxPriority preserve strict now > next > later order', () => {
    enqueuePendingNotification({ value: 'later-1', mode: 'task-notification' })
    enqueue({ value: 'next-1', mode: 'prompt', priority: 'next' })
    enqueue({ value: 'now-1', mode: 'prompt', priority: 'now' })
    enqueuePendingNotification({ value: 'later-2', mode: 'task-notification' })
    enqueue({ value: 'next-2', mode: 'prompt', priority: 'next' })
    enqueue({ value: 'now-2', mode: 'prompt', priority: 'now' })

    expect(getCommandsByMaxPriority('later').map(c => c.value)).toEqual([
      'now-1',
      'now-2',
      'next-1',
      'next-2',
      'later-1',
      'later-2',
    ])

    const matched = dequeueAllMatching(
      c => c.value === 'later-1' || c.value === 'now-2' || c.value === 'next-1',
    )
    expect(matched.map(c => c.value)).toEqual(['now-2', 'next-1', 'later-1'])

    const rest = dequeueAll()
    expect(rest.map(c => c.value)).toEqual(['now-1', 'next-2', 'later-2'])
  })

  test('collapseBacklogTaskNotifications groups by agentId, preserves actual status, and XML-escapes fields', () => {
    const agentA = 'agent-A' as AgentId
    const agentB = 'agent-B' as AgentId
    const cmds = [
      ...Array.from({ length: 4 }, (_, i) => ({
        value: `<task-notification><status>failed</status><summary>Fail A${i} <script>&</summary></task-notification>`,
        mode: 'task-notification' as const,
        agentId: agentA,
      })),
      // Fallback raw text without <summary> tag containing XML injection attempt
      {
        value: 'raw </task-notification><injected>boom & crash</injected>',
        mode: 'task-notification' as const,
        agentId: agentA,
      },
      ...Array.from({ length: 3 }, (_, i) => ({
        value: `<task-notification><status>killed</status><summary>Killed B${i}</summary></task-notification>`,
        mode: 'task-notification' as const,
        agentId: agentB,
      })),
    ]

    // Cap = 3 per agent: agentA (5 -> 2 kept + 1 folded), agentB (3 -> 3 kept verbatim)
    const result = collapseBacklogTaskNotifications(cmds, 3)
    const forA = result.filter(c => c.agentId === agentA)
    const forB = result.filter(c => c.agentId === agentB)

    // Cross-agent deliveries are NEVER merged into agentA
    expect(forA).toHaveLength(3)
    expect(forB).toHaveLength(3)

    const collapsedA = String(forA[2]!.value)
    // Status reflects actual failure (not hardcoded completed)
    expect(collapsedA).toContain('<status>failed</status>')
    // Raw XML injection in fallback text is escaped
    expect(collapsedA).not.toContain('<injected>')
    expect(collapsedA).toContain('&lt;/task-notification&gt;&lt;injected&gt;')
  })
})

describe('D-M4: messageQueueManager accounting, snapshot immutability, and FIFO fidelity', () => {
  test('remove and consume only emit/settle for commands actually present in the queue', () => {
    enqueue({ value: 'real', mode: 'prompt' })
    const real = getCommandQueue()[0]!
    const phantom = { value: 'phantom', mode: 'prompt' as const }

    const discarded: string[] = []
    const consumed: string[] = []
    const unsubD = subscribeCommandsDiscarded(cmds => {
      for (const c of cmds) discarded.push(String(c.value))
    })
    const unsubC = subscribeCommandsConsumed(cmds => {
      for (const c of cmds) consumed.push(String(c.value))
    })
    try {
      remove([phantom])
      consume([phantom])
      expect(discarded).toEqual([])
      expect(consumed).toEqual([])

      consume([real, phantom])
      expect(consumed).toEqual(['real'])
    } finally {
      unsubD()
      unsubC()
    }
  })

  test('popAllEditable and popEditableAt fail commandRunWaits', async () => {
    const uuid1 = '00000000-0000-4000-8000-0000000000d1'
    const uuid2 = '00000000-0000-4000-8000-0000000000d2'
    const wait1 = recordCommandRunWait(uuid1)
    const wait2 = recordCommandRunWait(uuid2)

    enqueue({ value: 'first', mode: 'prompt', uuid: uuid1 as never })
    enqueue({ value: 'second', mode: 'prompt', uuid: uuid2 as never })

    popEditableAt(0, '', 0)
    await expect(wait1).rejects.toThrow(/removed from the queue before it ran/)

    popAllEditable('', 0)
    await expect(wait2).rejects.toThrow(/removed from the queue before it ran/)
  })

  test('snapshot objects are never mutated in place by promote/demote/holdBack/settleScreening', () => {
    const uuid = '00000000-0000-4000-8000-0000000000e1'
    enqueue({
      value: 'immutable-cmd',
      mode: 'prompt',
      priority: 'next',
      uuid: uuid as never,
      screeningPending: true,
    })
    const snap1 = getCommandQueueSnapshot()
    const obj1 = snap1[0]!
    expect(obj1.priority).toBe('next')
    expect(obj1.screeningPending).toBe(true)
    expect(obj1.passive).toBeUndefined()

    expect(promoteToNow(uuid)).toBe(true)
    expect(obj1.priority).toBe('next')
    expect(getCommandQueueSnapshot()[0]!.priority).toBe('now')

    expect(demoteFromNow(uuid, 'later')).toBe(true)
    expect(getCommandQueueSnapshot()[0]!.priority).toBe('later')

    const snapBeforeHold = getCommandQueueSnapshot()
    const release = holdBack(c => c.uuid === uuid)
    expect(snapBeforeHold[0]!.passive).toBeUndefined()
    expect(getCommandQueueSnapshot()[0]!.passive).toBe(true)

    expect(letHeldBackGo(c => c.uuid === uuid)).toBe(1)
    expect(getCommandQueueSnapshot()[0]!.passive).toBeUndefined()
    release()

    const snapBeforeScreen = getCommandQueueSnapshot()
    expect(settleScreening(uuid, { drainOnly: true })).toBe(true)
    expect(snapBeforeScreen[0]!.screeningPending).toBe(true)
    expect(getCommandQueueSnapshot()[0]!.screeningPending).toBeUndefined()
    expect(getCommandQueueSnapshot()[0]!.drainOnly).toBe(true)
  })

  test('holdBack release preserves original FIFO order within same priority', () => {
    enqueue({ value: 'held-first', mode: 'prompt', priority: 'next' })
    const release = holdBack(c => c.value === 'held-first')
    enqueue({ value: 'unheld-second', mode: 'prompt', priority: 'next' })

    expect(release()).toBe(1)
    expect(getCommandQueue().map(c => c.value)).toEqual([
      'held-first',
      'unheld-second',
    ])
  })

  test('countRemainingWakePollEventsAfter scopes to caller agent when taken has no poll-event', () => {
    enqueue({ value: 'main-prompt', mode: 'prompt' })
    enqueue({
      value: 'sub-wake',
      mode: 'poll-event',
      agentId: 'sub-agent-1' as AgentId,
      pollEvent: { kind: 'idle', envelope: '<e/>', wake: true },
    })
    const mainPrompt = getCommandQueue()[0]!
    expect(countRemainingWakePollEventsAfter([mainPrompt])).toBe(0)
  })

  test('promoteMainThreadQueueToNow notifies subscribers exactly once for multiple commands', () => {
    enqueue({
      value: 'a',
      mode: 'prompt',
      uuid: '00000000-0000-4000-8000-0000000000f1' as never,
    })
    enqueue({
      value: 'b',
      mode: 'prompt',
      uuid: '00000000-0000-4000-8000-0000000000f2' as never,
    })
    enqueue({
      value: 'c',
      mode: 'prompt',
      uuid: '00000000-0000-4000-8000-0000000000f3' as never,
    })

    let notifications = 0
    const unsub = subscribeToCommandQueue(() => {
      notifications++
    })
    try {
      expect(promoteMainThreadQueueToNow()).toBe(3)
      expect(notifications).toBe(1)
    } finally {
      unsub()
    }
  })
})

describe('Red-Team R4-H1: stable queue item identity survives shallow-clone replacements', () => {
  test('consume(snap) and remove(snap) still remove items after promoteToNow, demoteFromNow, promoteMainThreadQueueToNow, settleScreening, forgoRequeue, holdBack, release, and letHeldBackGo', () => {
    // 1. Exact repro from redteam_4.md: snap -> promoteToNow -> consume(snap)
    const q = createMessageQueue()
    const id1 = '00000000-0000-4000-8000-000000000001'
    q.enqueue({
      value: 'hello',
      mode: 'prompt',
      uuid: id1 as never,
      priority: 'next',
    })
    const snap1 = q.getCommands()
    expect(q.promoteToNow(id1)).toBe(true)
    const consumed: string[] = []
    q.subscribeCommandsConsumed(cmds => {
      for (const c of cmds) consumed.push(String(c.value))
    })
    q.consume(snap1, { reason: 'absorbed_mid_turn' })
    expect(q.getLength()).toBe(0)
    expect(consumed).toEqual(['hello'])

    // 2. Chain ALL shallow-clone mutations on an item and verify original snap still removes it
    const id2 = '00000000-0000-4000-8000-000000000002'
    q.enqueue({
      value: 'multi-mutated',
      mode: 'prompt',
      uuid: id2 as never,
      priority: 'next',
      screeningPending: true,
      requeueIfInterruptedWithinMs: 5000,
    })
    const origSnap = q.getCommands()
    expect(q.promoteMainThreadQueueToNow()).toBe(1)
    expect(q.demoteFromNow(id2, 'later')).toBe(true)
    expect(q.settleScreening(id2, { drainOnly: true })).toBe(true)
    q.forgoRequeue(id2)
    const releaseHold = q.holdBack(c => c.uuid === id2)
    expect(q.letHeldBackGo(c => c.uuid === id2)).toBe(1)
    releaseHold()
    // Re-hold and release via releaseHold() closure too
    const releaseHold2 = q.holdBack(c => c.uuid === id2)
    expect(releaseHold2()).toBe(1)

    // Even after 7 shallow-clone replacements, consuming original snapshot removes it
    q.consume(origSnap, { reason: 'absorbed_mid_turn' })
    expect(q.getLength()).toBe(0)
    // Snapshot object itself was never mutated in place
    expect(origSnap[0]!.priority).toBe('next')
    expect(origSnap[0]!.screeningPending).toBe(true)

    // 3. remove(snap) also removes after holdBack without release
    const id3 = '00000000-0000-4000-8000-000000000003'
    q.enqueue({ value: 'held-remove', mode: 'prompt', uuid: id3 as never })
    const snap3 = q.getCommands()
    const release3 = q.holdBack(c => c.uuid === id3)
    q.remove(snap3)
    expect(q.getLength()).toBe(0)
    expect(release3()).toBe(0)

    // 4. Phantom object with same uuid but never enqueued does NOT match
    const id4 = '00000000-0000-4000-8000-000000000004'
    q.enqueue({ value: 'real-4', mode: 'prompt', uuid: id4 as never })
    q.consume([{ value: 'real-4', mode: 'prompt', uuid: id4 as never }])
    expect(q.getLength()).toBe(1)
  })
})
