import { describe, expect, test } from 'bun:test'
import {
  getBootstrapSession,
  runWithSession,
} from '../../../utils/sessionHost.js'
import { runWithNewHostSession } from '../../../utils/sessionRoot.js'
import {
  addSessionCronTask,
  getSessionCronTasks,
  registerLoopCronTaskRemovedHook,
  removeSessionCronTasks,
} from '../sessionFeatures.js'

describe('Auditor A L5: sessionFeatures loopCronTaskRemovedHook multi-host pending flush', () => {
  test('Host A pending loop removal flushes in Host A ALS context when Host B or default host registers the hook once', () => {
    const unregExisting = registerLoopCronTaskRemovedHook(() => {})
    unregExisting()

    const firedSessionIds: string[] = []
    let unreg: (() => void) | undefined
    try {
      runWithNewHostSession({ id: 'l5-host-a' }, sessionA => {
        addSessionCronTask({
          id: 'loop-l5-a',
          cron: '* * * * *',
          prompt: 'tick',
          createdAt: Date.now(),
          kind: 'loop',
        })
        expect(removeSessionCronTasks(['loop-l5-a'])).toBe(1)

        runWithNewHostSession({ id: 'l5-host-b' }, () => {
          unreg = registerLoopCronTaskRemovedHook(() => {
            firedSessionIds.push(getBootstrapSession().id)
          })
        })
        expect(firedSessionIds).toEqual([sessionA.id])

        runWithSession(sessionA, () => {
          expect(getSessionCronTasks()).toEqual([])
          expect(getSessionCronTasks()).toEqual([])
        })
        expect(firedSessionIds).toEqual([sessionA.id])
      })
    } finally {
      unreg?.()
    }
  })
})
