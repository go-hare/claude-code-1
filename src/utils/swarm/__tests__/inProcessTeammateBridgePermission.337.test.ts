import { describe, expect, test } from 'bun:test'
import type { BridgePermissionCallbacks } from '../../../bridge/bridgePermissionCallbacks.js'
import { TeammateBridgePermissionTracker } from '../../../bridge/bridgePermissionCallbacks.js'
import { createInProcessCanUseTool } from '../inProcessRunner.js'

describe('Official 2.1.336 #130: in-process teammate Remote Control permission chain', () => {
  test('createInProcessCanUseTool forwards ask prompt with agent_id over replBridgePermissionCallbacks and resolves on remote allow', async () => {
    const tracker = new TeammateBridgePermissionTracker()
    const unsubs = new Map<string, () => void>()
    const sentRequests: Array<{
      requestId: string
      toolName: string
      toolUseId: string
      agentId?: string
    }> = []
    const cancelledIds: string[] = []

    const bridgeCallbacks: BridgePermissionCallbacks = {
      sendRequest(
        requestId,
        toolName,
        _input,
        toolUseId,
        _description,
        _suggestions,
        _blockedPath,
        _suppressAlwaysAllow,
        _chromeSite,
        agentId,
      ) {
        sentRequests.push({ requestId, toolName, toolUseId, agentId })
      },
      sendResponse() {},
      cancelRequest(requestId) {
        cancelledIds.push(requestId)
        unsubs.get(requestId)?.()
      },
      onResponse(requestId, handler, expectedToolName, agentId) {
        expect(agentId).toBe('worker-1@team-a')
        const unsub = tracker.register(
          requestId,
          agentId!,
          resp => {
            unsubs.delete(requestId)
            handler(resp)
          },
          expectedToolName,
        )
        const cleanup = () => {
          unsubs.delete(requestId)
          unsub()
        }
        unsubs.set(requestId, cleanup)
        return cleanup
      },
    }

    const ac = new AbortController()
    const canUseTool = createInProcessCanUseTool(
      {
        agentId: 'worker-1@team-a',
        agentName: 'worker-1',
        teamName: 'team-a',
        color: 'cyan',
        planModeRequired: false,
        parentSessionId: 'parent-session-1',
      },
      ac,
    )

    const fakeTool = {
      name: 'Bash',
      description: async () => 'Run echo hi',
    }
    const fakeContext = {
      options: { isNonInteractiveSession: false, tools: [] },
      getAppState: () => ({
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        },
        replBridgePermissionCallbacks: bridgeCallbacks,
      }),
    }

    const decisionPromise = canUseTool(
      fakeTool as never,
      { command: 'echo hi' },
      fakeContext as never,
      {} as never,
      'tu-remote-1',
      {
        behavior: 'ask',
        message: 'Needs approval',
      } as never,
    )

    // Allow description() microtask to run
    await new Promise(r => setTimeout(r, 15))
    expect(sentRequests).toHaveLength(1)
    const req = sentRequests[0]!
    expect(req.toolName).toBe('Bash')
    expect(req.toolUseId).toBe('tu-remote-1')
    expect(req.agentId).toBe('worker-1@team-a')
    expect(tracker.isTeammateRequest(req.requestId)).toBe(true)

    // Simulate Remote Control control_response approving the teammate tool
    const handled = tracker.handleControlResponse({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: req.requestId,
        response: {
          behavior: 'allow',
          updatedInput: { command: 'echo remote-approved' },
        },
      },
    } as never)
    expect(handled).toBe(true)
    expect(tracker.size).toBe(0)

    const decision = await decisionPromise
    expect(decision.behavior).toBe('allow')
    if (decision.behavior === 'allow') {
      expect(decision.updatedInput).toEqual({ command: 'echo remote-approved' })
    }
    expect(cancelledIds).toEqual([])
  })

  test('aborting teammate work cancels pending bridge request and cleans up TeammateBridgePermissionTracker', async () => {
    const tracker = new TeammateBridgePermissionTracker()
    const unsubs = new Map<string, () => void>()
    const cancelledIds: string[] = []
    let capturedRequestId = ''

    const bridgeCallbacks: BridgePermissionCallbacks = {
      sendRequest(requestId) {
        capturedRequestId = requestId
      },
      sendResponse() {},
      cancelRequest(requestId) {
        cancelledIds.push(requestId)
        unsubs.get(requestId)?.()
      },
      onResponse(requestId, handler, expectedToolName, agentId) {
        const unsub = tracker.register(
          requestId,
          agentId!,
          handler,
          expectedToolName,
        )
        const cleanup = () => {
          unsubs.delete(requestId)
          unsub()
        }
        unsubs.set(requestId, cleanup)
        return cleanup
      },
    }

    const ac = new AbortController()
    const canUseTool = createInProcessCanUseTool(
      {
        agentId: 'worker-2@team-a',
        agentName: 'worker-2',
        teamName: 'team-a',
        planModeRequired: false,
        parentSessionId: 'parent-session-1',
      },
      ac,
    )

    const fakeTool = {
      name: 'Bash',
      description: async () => 'Run sleep 10',
    }
    const fakeContext = {
      options: { isNonInteractiveSession: false, tools: [] },
      getAppState: () => ({
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        },
        replBridgePermissionCallbacks: bridgeCallbacks,
      }),
    }

    const decisionPromise = canUseTool(
      fakeTool as never,
      { command: 'sleep 10' },
      fakeContext as never,
      {} as never,
      'tu-remote-2',
      { behavior: 'ask', message: 'Needs approval' } as never,
    )

    await new Promise(r => setTimeout(r, 15))
    expect(capturedRequestId).not.toBe('')
    expect(tracker.size).toBe(1)

    ac.abort()
    const decision = await decisionPromise
    expect(decision.behavior).toBe('ask')
    expect(cancelledIds).toEqual([capturedRequestId])
    expect(tracker.size).toBe(0)
  })

  test('#130 hardening: redacts secrets in description, propagates tool.suppressesAlwaysAllowRule, and strips setMode + whole-tool grants', async () => {
    const tracker = new TeammateBridgePermissionTracker()
    const unsubs = new Map<string, () => void>()
    let capturedDescription: string | undefined
    let capturedSuppressAlwaysAllow: boolean | undefined
    let capturedRequestId = ''

    const bridgeCallbacks: BridgePermissionCallbacks = {
      sendRequest(
        requestId,
        _toolName,
        _input,
        _toolUseId,
        description,
        _suggestions,
        _blockedPath,
        suppressAlwaysAllow,
      ) {
        capturedRequestId = requestId
        capturedDescription = description
        capturedSuppressAlwaysAllow = suppressAlwaysAllow
      },
      sendResponse() {},
      cancelRequest(requestId) {
        unsubs.get(requestId)?.()
      },
      onResponse(requestId, handler, expectedToolName, agentId) {
        const unsub = tracker.register(
          requestId,
          agentId!,
          handler,
          expectedToolName,
        )
        const cleanup = () => {
          unsubs.delete(requestId)
          unsub()
        }
        unsubs.set(requestId, cleanup)
        return cleanup
      },
    }

    const appliedContexts: Array<{ mode: string; rules: unknown }> = []
    const {
      registerLeaderSetToolPermissionContext,
      unregisterLeaderSetToolPermissionContext,
    } = await import('../leaderPermissionBridge.js')
    registerLeaderSetToolPermissionContext(ctx => {
      appliedContexts.push({ mode: ctx.mode, rules: ctx.alwaysAllowRules })
    })

    const ac = new AbortController()
    const canUseTool = createInProcessCanUseTool(
      {
        agentId: 'worker-sec@team-a',
        agentName: 'worker-sec',
        teamName: 'team-a',
        planModeRequired: false,
        parentSessionId: 'parent-session-sec',
      },
      ac,
    )

    const fakeSecret =
      'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890'
    const fakeTool = {
      name: 'Bash',
      description: async () => `curl -H "x-api-key: ${fakeSecret}"`,
      suppressesAlwaysAllowRule: () => true,
    }
    const fakeContext = {
      options: { isNonInteractiveSession: false, tools: [] },
      getAppState: () => ({
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        },
        replBridgePermissionCallbacks: bridgeCallbacks,
      }),
    }

    const decisionPromise = canUseTool(
      fakeTool as never,
      { command: 'curl ...' },
      fakeContext as never,
      {} as never,
      'tu-remote-sec',
      {
        behavior: 'ask',
        message: 'Needs approval',
      } as never,
    )

    await new Promise(r => setTimeout(r, 15))
    expect(capturedRequestId).not.toBe('')
    expect(capturedDescription).toBeDefined()
    expect(capturedDescription).not.toContain(fakeSecret)
    expect(capturedSuppressAlwaysAllow).toBe(true)

    // Respond with both a forbidden `setMode` update and an unauthorized whole-tool grant
    tracker.handleControlResponse({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: capturedRequestId,
        response: {
          behavior: 'allow',
          updatedPermissions: [
            {
              type: 'setMode',
              mode: 'bypassPermissions',
              destination: 'session',
            },
            {
              type: 'addRules',
              behavior: 'allow',
              destination: 'session',
              rules: [{ toolName: 'Bash' }],
            },
          ],
        },
      },
    } as never)

    const decision = await decisionPromise
    expect(decision.behavior).toBe('allow')
    // Both `setMode` and suppressed whole-tool always-allow must be stripped!
    expect(appliedContexts).toHaveLength(0)

    unregisterLeaderSetToolPermissionContext()
  })

  test('#340 permissionPromptStartTimeMs uses wall-clock Date.now() while onPermissionWaitMs keeps monotonic duration', async () => {
    const {
      registerLeaderToolUseConfirmQueue,
      unregisterLeaderToolUseConfirmQueue,
    } = await import('../leaderPermissionBridge.js')

    let confirmQueue: Array<{
      permissionPromptStartTimeMs?: number
      onAllow?: (
        updatedInput: Record<string, unknown>,
        permissionUpdates: unknown[],
      ) => Promise<void> | void
    }> = []
    registerLeaderToolUseConfirmQueue(updater => {
      confirmQueue = updater(confirmQueue as never) as typeof confirmQueue
    })

    const waitMsSamples: number[] = []
    const ac = new AbortController()
    const canUseTool = createInProcessCanUseTool(
      {
        agentId: 'worker-wallclock@team-a',
        agentName: 'worker-wallclock',
        teamName: 'team-a',
        planModeRequired: false,
        parentSessionId: 'parent-session-wallclock',
      },
      ac,
      ms => waitMsSamples.push(ms),
    )

    const fakeTool = {
      name: 'Bash',
      description: async () => 'Run ls',
    }
    const fakeContext = {
      options: { isNonInteractiveSession: false, tools: [] },
      getAppState: () => ({
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        },
      }),
    }

    try {
      const beforeEpoch = Date.now()
      const decisionPromise = canUseTool(
        fakeTool as never,
        { command: 'ls' },
        fakeContext as never,
        {} as never,
        'tu-wallclock-1',
        { behavior: 'ask', message: 'Needs approval' } as never,
      )
      await new Promise(r => setTimeout(r, 15))
      const afterEpoch = Date.now()

      expect(confirmQueue).toHaveLength(1)
      const pushed = confirmQueue[0]!
      expect(typeof pushed.permissionPromptStartTimeMs).toBe('number')
      expect(pushed.permissionPromptStartTimeMs!).toBeGreaterThanOrEqual(
        beforeEpoch,
      )
      expect(pushed.permissionPromptStartTimeMs!).toBeLessThanOrEqual(
        afterEpoch,
      )

      await pushed.onAllow?.({ command: 'ls' }, [])
      const decision = await decisionPromise
      expect(decision.behavior).toBe('allow')
      expect(waitMsSamples).toHaveLength(1)
      expect(waitMsSamples[0]!).toBeGreaterThanOrEqual(0)
      expect(waitMsSamples[0]!).toBeLessThan(10_000)
    } finally {
      unregisterLeaderToolUseConfirmQueue()
    }
  })
})
