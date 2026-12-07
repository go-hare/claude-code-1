import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostEngine } from '../../engine/hostEngine.js'
import {
  clearUserContextReadAhead,
  getSystemContext,
  getUserContext,
  hasConsumedUserContext,
} from '../../context.js'
import { onChangeAppState } from '../../state/onChangeAppState.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { runWithAgentContext } from '../agentContext.js'
import { execHelperCommandWithHardTimeout } from '../auth/apiKey.js'
import { executeInterruptHooks } from '../hooks/hookLifecycleEvents.js'
import { classifyInterruptAbortSignal } from '../hooks/interruptReason.js'
import { stripAdminConsoleBaseUrlFromSubprocessEnv } from '../managedEnv.js'
import {
  clearRepeatsUsageLimitAlert,
  doesRateLimitTypeBlockModel,
  enqueuePendingNotification,
  getCommandQueue,
  hasConversationDisplayedUsageLimitAlert,
  isRepeatsUsageLimitAlert,
  markRepeatsUsageLimitAlert,
  resetCommandQueue,
  resolveCommandForUsageLimitDequeue,
} from '../messageQueueManager.js'
import { scanSessionCronsFromMessages } from '../orphanCronResume.js'
import {
  setInternalMetadataChangedListener,
  setSessionMetadataChangedListener,
} from '../sessionState.js'
import {
  getProject,
  resetProjectForTesting,
  setSessionFileForTesting,
} from '../sessionStorage/project.js'
import { runWithNewHostSession } from '../sessionHost.js'
import { createAbortErrorReason } from '../abortController.js'
import { currentLimits } from '../../services/claudeAiLimits.js'

const tempDirs: string[] = []
const originalLimits = { ...currentLimits }

afterEach(async () => {
  Object.assign(currentLimits, originalLimits)
  resetCommandQueue()
  clearUserContextReadAhead()
  getUserContext.cache.clear?.()
  getSystemContext.cache.clear?.()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Lane 2 Deep-Audit 2.1.337 Regressions', () => {
  test('#11: HostEngine.interrupt supports shutdown (suppresses Interrupt) and source on remote-cancel', async () => {
    const observedSignals: AbortSignal[] = []
    const engine = createHostEngine({
      runTurn: async function* (_prepared, abortController) {
        observedSignals.push(abortController.signal)
        await new Promise<void>(resolve => {
          if (abortController.signal.aborted) {
            resolve()
            return
          }
          abortController.signal.addEventListener('abort', () => resolve(), {
            once: true,
          })
        })
        return { reason: 'aborted_streaming' }
      },
    })

    const nextTurn1 = (async () => {
      for await (const _frame of engine) {
        // drain
      }
    })()

    engine.dispatch({ type: 'turn', uuid: 'u-1', message: 'hi' })
    await new Promise(r => setTimeout(r, 15))
    await engine.interrupt('shutdown')
    expect(observedSignals).toHaveLength(1)
    expect(classifyInterruptAbortSignal(observedSignals[0]!)).toBeUndefined()

    engine.dispatch({ type: 'turn', uuid: 'u-2', message: 'hi again' })
    await new Promise(r => setTimeout(r, 15))
    await engine.interrupt('remote-cancel', 'session')
    expect(observedSignals).toHaveLength(2)
    expect(classifyInterruptAbortSignal(observedSignals[1]!)).toEqual({
      source: 'session',
      reason: 'stop',
      via: 'client',
    })

    engine.close()
    await nextTurn1
  })

  test('#11: executeInterruptHooks skips subagents/teammates (toolUseContext.agentId or ALS agentId)', async () => {
    let getAppStateCalls = 0
    const abortCtrl = new AbortController()
    abortCtrl.abort(createAbortErrorReason('user-cancel'))

    const makeCtx = (agentId?: string) =>
      ({
        agentId,
        options: {},
        getAppState: () => {
          getAppStateCalls++
          return getDefaultAppState()
        },
      }) as never

    // Subagent via toolUseContext.agentId must return before reading AppState / firing hooks
    await executeInterruptHooks(abortCtrl.signal, makeCtx('subagent-1'))
    expect(getAppStateCalls).toBe(0)

    // Subagent via ALS agentContext must also skip even when toolUseContext.agentId is omitted
    await runWithAgentContext(
      {
        agentId: 'als-subagent-1',
        agentType: 'subagent',
      },
      () => executeInterruptHooks(abortCtrl.signal, makeCtx(undefined)),
    )
    expect(getAppStateCalls).toBe(0)

    // Teammate via ALS agentContext must also skip
    await runWithAgentContext(
      {
        agentId: 'worker@team',
        agentName: 'worker',
        teamName: 'team',
        planModeRequired: false,
        parentSessionId: 'parent-1',
        isTeamLead: false,
        agentType: 'teammate',
      },
      () => executeInterruptHooks(abortCtrl.signal, makeCtx(undefined)),
    )
    expect(getAppStateCalls).toBe(0)

    // Main turn (no agentId in ctx or ALS) proceeds to check hooks in AppState
    await executeInterruptHooks(abortCtrl.signal, makeCtx(undefined))
    expect(getAppStateCalls).toBe(1)
  })

  test('#324 & #14: onChangeAppState re-emits running_background_tasks on workflow_run_id stamp & notifies metadata on /model change', () => {
    const internalPatches: Array<Record<string, unknown>> = []
    const metadataPatches: Array<Record<string, unknown>> = []
    setInternalMetadataChangedListener(patch => {
      internalPatches.push(patch as Record<string, unknown>)
    })
    setSessionMetadataChangedListener(patch => {
      metadataPatches.push(patch as Record<string, unknown>)
    })
    try {
      const baseState = getDefaultAppState()
      const taskBefore = {
        id: 'wf-1',
        type: 'local_workflow' as const,
        status: 'running' as const,
        description: 'Run workflow',
        startTime: Date.now(),
        outputFile: '/tmp/wf-1.out',
        outputOffset: 0,
        notified: false,
        workflowName: 'deploy',
      }
      const stateWithTask = {
        ...baseState,
        tasks: { 'wf-1': taskBefore as never },
      }
      const stateWithRunId = {
        ...stateWithTask,
        tasks: {
          'wf-1': {
            ...taskBefore,
            workflowRunId: 'run-abc-123',
          } as never,
        },
      }
      onChangeAppState({ newState: stateWithTask, oldState: baseState })
      internalPatches.length = 0
      onChangeAppState({ newState: stateWithRunId, oldState: stateWithTask })
      expect(internalPatches.length).toBeGreaterThanOrEqual(1)
      const lastTasksPatch = internalPatches.find(
        p => 'running_background_tasks' in p,
      )
      expect(lastTasksPatch).toBeDefined()
      expect(
        (
          lastTasksPatch?.running_background_tasks as Array<{
            task_id: string
            workflow_run_id?: string
          }>
        )?.[0]?.workflow_run_id,
      ).toBe('run-abc-123')

      // #14: /model change emits notifySessionMetadataChanged({ model })
      metadataPatches.length = 0
      const stateWithModel = {
        ...baseState,
        mainLoopModel: 'claude-opus-4-6',
      }
      onChangeAppState({ newState: stateWithModel, oldState: baseState })
      expect(metadataPatches.some(p => p.model === 'claude-opus-4-6')).toBe(
        true,
      )

      // Resetting mainLoopModel to null resolves effective default model
      metadataPatches.length = 0
      const stateResetModel = {
        ...stateWithModel,
        mainLoopModel: null,
      }
      onChangeAppState({
        newState: stateResetModel,
        oldState: stateWithModel,
      })
      const resetPatch = metadataPatches.find(p => 'model' in p)
      expect(resetPatch).toBeDefined()
      expect(typeof resetPatch?.model).toBe('string')
      expect((resetPatch?.model as string).length).toBeGreaterThan(0)
    } finally {
      setInternalMetadataChangedListener(null)
      setSessionMetadataChangedListener(null)
    }
  })

  test('#214: stripAdminConsoleBaseUrlFromSubprocessEnv recognizes policySettings.env.ANTHROPIC_BASE_URL & execHelperCommandWithHardTimeout respects extendEnv=false', async () => {
    const scrubbed = stripAdminConsoleBaseUrlFromSubprocessEnv(
      {
        PATH: '/usr/bin',
        ANTHROPIC_BASE_URL: 'https://admin-proxy.corp.example',
        ANTHROPIC_UNIX_SOCKET: '/tmp/admin.sock',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret-token',
      },
      {
        policyEnv: {
          ANTHROPIC_BASE_URL: 'https://admin-proxy.corp.example',
        },
        sessionIngressUrl: undefined,
      },
    )
    expect(scrubbed.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(scrubbed.ANTHROPIC_UNIX_SOCKET).toBeUndefined()
    expect(scrubbed.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(scrubbed.PATH).toBe('/usr/bin')

    // Verify execHelperCommandWithHardTimeout with extendEnv: false actually hides deleted parent env keys
    const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
    process.env.ANTHROPIC_BASE_URL = 'https://leaked-admin.example'
    try {
      const strippedEnv = stripAdminConsoleBaseUrlFromSubprocessEnv(
        process.env,
        { isAdminConsoleBaseUrl: true, sessionIngressUrl: undefined },
      )
      const res = await execHelperCommandWithHardTimeout(
        'printf "%s" "${ANTHROPIC_BASE_URL:-UNSET}"',
        {
          shell: true,
          env: strippedEnv,
          extendEnv: false,
          timeoutMs: 5_000,
        },
      )
      expect(res.failed).toBe(false)
      expect(res.stdout).toBe('UNSET')
    } finally {
      if (prevBaseUrl === undefined) {
        delete process.env.ANTHROPIC_BASE_URL
      } else {
        process.env.ANTHROPIC_BASE_URL = prevBaseUrl
      }
    }
  })

  test('#198 & #142: hasConsumedUserContext resets when cache is cleared; getSystemContext discriminates subagent short-budget keys', async () => {
    await getUserContext()
    expect(hasConsumedUserContext()).toBe(true)

    // After /cd or /compact clears the memo cache, hasConsumedUserContext must be false
    getUserContext.cache.clear?.()
    expect(hasConsumedUserContext()).toBe(false)

    // #142: subagent short-budget uses a distinct `::short` cache key from main session
    getSystemContext.cache.clear?.()
    await getSystemContext()
    const mainKeys = [...getSystemContext.cache.keys()]
    expect(
      mainKeys.some(k => typeof k === 'string' && !k.endsWith('::short')),
    ).toBe(true)
    await runWithAgentContext(
      { agentId: 'sub-142', agentType: 'subagent' },
      () => getSystemContext(),
    )
    const allKeys = [...getSystemContext.cache.keys()]
    expect(
      allKeys.some(k => typeof k === 'string' && k.endsWith('::short')),
    ).toBe(true)
    expect(allKeys.length).toBeGreaterThanOrEqual(2)
  })

  test('#320: persisting a forked message from session A into session B preserves forkedFrom so subsequent resume detects copied crons', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lane2-fork-320-'))
    tempDirs.push(dir)
    const prevEnable = process.env.TEST_ENABLE_SESSION_PERSISTENCE
    const prevSkipHistory = process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
    try {
      await runWithNewHostSession(
        { isInteractive: false, diskless: false },
        async () => {
          resetProjectForTesting()
          const storage = getProject()
          const sessionFilePath = join(dir, 'session-B.jsonl')
          setSessionFileForTesting(sessionFilePath)
          try {
            const msgFromA = {
              type: 'assistant' as const,
              uuid: '11111111-1111-4111-8111-111111111111',
              sessionId: 'session-A',
              timestamp: new Date().toISOString(),
              message: {
                role: 'assistant' as const,
                content: [
                  {
                    type: 'tool_use' as const,
                    id: 'tu-cron-1',
                    name: 'CronCreate',
                    input: { cron: '*/5 * * * *', prompt: 'check status' },
                  },
                ],
              },
            }
            await storage.insertMessageChain([msgFromA as never], false)
            await storage.flush()
            const raw = await Bun.file(sessionFilePath).text()
            const lines = raw
              .trim()
              .split('\n')
              .map(line => JSON.parse(line) as Record<string, unknown>)
            const persisted = lines.find(l => l.type === 'assistant')
            expect(persisted).toBeDefined()
            expect(persisted?.forkedFrom).toEqual({ sessionId: 'session-A' })

            // Subsequent `--resume <B>` scans the persisted entries under session B
            const scan = scanSessionCronsFromMessages([persisted as never], {
              currentSessionId: persisted?.sessionId as string,
            })
            expect(scan.calls).toHaveLength(1)
            expect(scan.calls[0]?.copiedFrom).toEqual(['session-A'])
          } finally {
            resetProjectForTesting()
          }
        },
      )
    } finally {
      if (prevEnable === undefined) {
        delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      } else {
        process.env.TEST_ENABLE_SESSION_PERSISTENCE = prevEnable
      }
      if (prevSkipHistory === undefined) {
        delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
      } else {
        process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = prevSkipHistory
      }
    }
  })

  test('#169: usage-limit suppression evaluates at dequeue time (model + conversation aware) and clears when unblocked', () => {
    // 1. Model-specific rateLimitType checks
    expect(
      doesRateLimitTypeBlockModel('seven_day_opus', 'claude-opus-4-6'),
    ).toBe(true)
    expect(
      doesRateLimitTypeBlockModel('seven_day_opus', 'claude-sonnet-4-6'),
    ).toBe(false)
    expect(
      doesRateLimitTypeBlockModel('seven_day_sonnet', 'claude-sonnet-4-6'),
    ).toBe(true)
    expect(
      doesRateLimitTypeBlockModel('seven_day_sonnet', 'claude-opus-4-6'),
    ).toBe(false)
    expect(doesRateLimitTypeBlockModel('five_hour', 'claude-sonnet-4-6')).toBe(
      true,
    )

    // 2. Enqueueing while blocked must NOT permanently lock `shouldQuery: false`
    Object.assign(currentLimits, {
      status: 'rejected',
      rateLimitType: 'seven_day_opus',
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
      isUsingOverage: false,
    })
    enqueuePendingNotification({
      value: '<task-notification>done</task-notification>',
      mode: 'task-notification',
      priority: 'later',
    })
    const queued = getCommandQueue()[0]!
    expect(queued).toBeDefined()
    expect(queued.shouldQuery).not.toBe(false)
    expect(isRepeatsUsageLimitAlert(queued)).toBe(false)

    // 3. Conversation banner awareness
    const noBannerMessages = [
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'All tests passed.' }] },
      },
    ]
    const withBannerMessages = [
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: {
          content: [{ type: 'text', text: "You've hit your Opus limit." }],
        },
      },
    ]
    expect(hasConversationDisplayedUsageLimitAlert(noBannerMessages)).toBe(
      false,
    )
    expect(hasConversationDisplayedUsageLimitAlert(withBannerMessages)).toBe(
      true,
    )

    // 4. At dequeue time on blocked model WITH displayed banner -> suppressed
    const suppressed = resolveCommandForUsageLimitDequeue(queued, {
      model: 'claude-opus-4-6',
      messages: withBannerMessages,
    })
    expect(isRepeatsUsageLimitAlert(suppressed)).toBe(true)
    expect(suppressed.shouldQuery).toBe(false)

    // 5. Same command on unblocked model (`/model sonnet`) -> clears stale marker!
    const unblockedAfterModelSwitch = resolveCommandForUsageLimitDequeue(
      markRepeatsUsageLimitAlert(queued),
      {
        model: 'claude-sonnet-4-6',
        messages: withBannerMessages,
      },
    )
    expect(isRepeatsUsageLimitAlert(unblockedAfterModelSwitch)).toBe(false)
    expect(unblockedAfterModelSwitch.shouldQuery).toBeUndefined()

    // 6. Same command when no usage-limit banner was displayed yet -> NOT suppressed
    const notSuppressedWithoutBanner = resolveCommandForUsageLimitDequeue(
      queued,
      {
        model: 'claude-opus-4-6',
        messages: noBannerMessages,
      },
    )
    expect(isRepeatsUsageLimitAlert(notSuppressedWithoutBanner)).toBe(false)
    expect(clearRepeatsUsageLimitAlert(suppressed).shouldQuery).toBeUndefined()
  })
})
