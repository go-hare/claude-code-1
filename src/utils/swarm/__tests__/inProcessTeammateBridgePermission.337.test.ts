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
})
