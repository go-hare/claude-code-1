import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import axios from 'axios'
import {
  getIsInteractive,
  setIsInteractive,
} from '../../bootstrap/state/launchOptions.js'
import { HeadlessControlPlane } from '../../cli/headless/HeadlessControlPlane.js'
import {
  evaluateRestartRescueSuppression,
  matchAlreadyMadeRewindCut,
  StopRetirementTracker,
} from '../../cli/print/wave337PrintRuntime.js'
import {
  ClaudeAuthProvider,
  getServerKey,
  resetCredentialStoreStrictProbeState,
  wrapFetchWithStepUpDetection,
} from '../../services/mcp/auth.js'
import { lookupClaudeAiConnectorDirectory } from '../../services/mcp/claudeai.js'
import { formatHostDisconnectedToolHint } from '../../services/tools/execution/resultFormatting.js'
import {
  classifyTurnTailWithApiErrors,
  detectTurnInterruption,
} from '../../utils/conversationRecovery.js'
import {
  getEffectiveViewMode,
  setSessionBriefTranscript,
} from '../../utils/focusView.js'
import {
  getPluginCriticalPathCoordinator,
  resetWave337RuntimeForTests,
} from '../../utils/plugins/functionHooks/runtimeWave337.js'
import * as secureStorageMod from '../../utils/secureStorage/index.js'
import type {
  SecureStorage,
  SecureStorageData,
} from '../../utils/secureStorage/types.js'
import {
  getCriticalPathWaitKeys,
  isUserDecisionPending,
  isWaitingOnUser,
  notifySessionStateChanged,
  onSessionViewModeChanged,
  onUserDecisionPendingChanged,
  resetSessionStateForTests,
  restoreAndSyncViewMode,
  setMainLoopRefcount,
  setSessionViewMode,
  setWaitingOnUserChangedListener,
} from '../../utils/sessionState.js'
import {
  clearLoadedRewindCutForTests,
  getLoadedRewindCut,
  loadTranscriptFile,
} from '../../utils/sessionStorage/transcriptLoader.js'
import {
  createTurnEndPendingHoldState,
  holdAtTurnEnd,
  isHoldableControlRequest,
  keepsTurnEnded,
  reportAfterTurnEnded,
  shouldSkipIdleTouchOnHostExit,
  type PendingControlRequestEntry,
} from '../turnEndPendingHold.js'

const tempDirs: string[] = []
const spies: Array<{ mockRestore(): void }> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMemoryStorage(initial: SecureStorageData = {}): {
  storage: SecureStorage
  data: () => SecureStorageData
} {
  let state: SecureStorageData = structuredClone(initial)
  const storage: SecureStorage = {
    name: 'memory-test',
    read: () => state,
    readAsync: async () => state,
    readAsyncStrict: async () => state,
    update: next => {
      state = structuredClone(next)
      return { success: true }
    },
    delete: () => {
      state = {}
      return true
    },
  }
  return { storage, data: () => state }
}

afterEach(() => {
  while (spies.length > 0) {
    spies.pop()?.mockRestore()
  }
  resetSessionStateForTests()
  resetWave337RuntimeForTests()
  clearLoadedRewindCutForTests()
  resetCredentialStoreStrictProbeState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Lane 3 Deep-Audit P0/P1/P2 Regressions (2.1.337 1:1)', () => {
  test('#50 & #151: isHoldableControlRequest matches official p(t) and v2 remoteBridgeCore wires hold + host_exit skip', () => {
    expect(
      isHoldableControlRequest({
        request: { subtype: 'can_use_tool', tool_use_id: 'repl_123' },
      }),
    ).toBe(true)
    expect(
      isHoldableControlRequest({
        request: {
          subtype: 'request_user_dialog',
          tool_use_id: 'toolu_cc_456',
        },
      }),
    ).toBe(true)
    expect(
      isHoldableControlRequest({
        request: { subtype: 'can_use_tool', tool_use_id: 'toolu_01normal' },
      }),
    ).toBe(false)
    // Elicitation is handled separately via hasPendingElicitation, NOT p(t)
    expect(
      isHoldableControlRequest({
        request: { subtype: 'elicitation', tool_use_id: 'repl_elic_1' },
      }),
    ).toBe(false)

    // Verify hold state transitions on script prompt
    const state = createTurnEndPendingHoldState()
    const entry: PendingControlRequestEntry = {
      request: {
        request: { subtype: 'can_use_tool', tool_use_id: 'repl_script_1' },
      },
      details: {
        tool_name: 'ScriptPrompt',
        action_description: 'Approve',
        tool_use_id: 'repl_script_1',
        request_id: 'req-script-1',
      },
    }
    const pending = new Map([['req-script-1', entry]])
    expect(keepsTurnEnded(state, entry.request)).toBe(true)
    const states: string[] = []
    expect(
      holdAtTurnEnd(
        state,
        pending,
        id => pending.has(id),
        'running',
        s => states.push(s),
      ),
    ).toBe(true)
    pending.delete('req-script-1')
    reportAfterTurnEnded(
      state,
      pending,
      id => pending.has(id),
      'requires_action',
      s => states.push(s),
    )
    expect(states).toEqual(['requires_action', 'idle'])

    // Verify #151 skip predicate
    expect(
      shouldSkipIdleTouchOnHostExit({
        reason: 'host_exit',
        currentState: 'idle',
        globalSessionState: 'idle',
        hasPendingHold: false,
      }),
    ).toBe(true)
    expect(
      shouldSkipIdleTouchOnHostExit({
        reason: 'host_exit',
        currentState: 'idle',
        globalSessionState: 'idle',
        hasPendingHold: true,
      }),
    ).toBe(false)

    // Verify v2 remoteBridgeCore and v1 replBridge wiring
    const remoteCoreSrc = readFileSync(
      join(import.meta.dir, '../remoteBridgeCore.ts'),
      'utf8',
    )
    expect(remoteCoreSrc).toContain('createTurnEndPendingHoldState()')
    expect(remoteCoreSrc).toContain('holdAtTurnEnd(')
    expect(remoteCoreSrc).toContain('keepsTurnEnded(')
    expect(remoteCoreSrc).toContain('noteScriptPromptsShown(')
    expect(remoteCoreSrc).toContain('reportAfterTurnEnded(')
    expect(remoteCoreSrc).toContain('shouldSkipIdleTouchOnHostExit(')
    expect(remoteCoreSrc).toContain(
      'transport.reportMetadata({ view_mode: mode })',
    )

    const replBridgeSrc = readFileSync(
      join(import.meta.dir, '../replBridge.ts'),
      'utf8',
    )
    expect(replBridgeSrc).toContain(
      'transport?.reportMetadata?.({ view_mode: mode })',
    )
    expect(replBridgeSrc).not.toContain(
      'notifyInternalMetadataChanged({ view_mode: mode })',
    )
    expect(replBridgeSrc).toContain(
      "reportBridgeState('requires_action', reqEntry.details)",
    )
  })

  test('#53: HeadlessControlPlane apply_flag_settings viewMode & /focus off-flip fire viewModeListeners', () => {
    const synced: Array<Record<string, unknown>> = []
    const observed: string[] = []
    const unsubListen = onSessionViewModeChanged(mode => observed.push(mode))
    const unsubSync = restoreAndSyncViewMode(
      { external: null, internal: {} },
      { notifyInternalMetadataChanged: meta => synced.push(meta) },
    )
    try {
      const responses: unknown[] = []
      const plane = new HeadlessControlPlane({
        output: {
          enqueue: (msg: unknown) => {
            responses.push(msg)
          },
        },
        getAppState: () =>
          ({
            toolPermissionContext: { mode: 'default' },
          }) as never,
        setAppState: () => {},
        tools: [],
        commands: [],
        mcpClients: [],
      } as never)

      plane.handleApplyFlagSettings(
        {
          type: 'control_request',
          request_id: 'req-view-1',
          request: {
            subtype: 'apply_flag_settings',
            settings: { viewMode: 'focus' },
          },
        },
        {
          setActiveUserSpecifiedModel: () => {},
          injectModelSwitchBreadcrumbs: () => {},
        },
      )
      expect(getEffectiveViewMode(true)).toBe('focus')
      expect(synced).toEqual([{ view_mode: 'focus' }])
      expect(observed).toEqual(['focus'])

      plane.handleApplyFlagSettings(
        {
          type: 'control_request',
          request_id: 'req-view-2',
          request: {
            subtype: 'apply_flag_settings',
            settings: { viewMode: 'default' },
          },
        },
        {
          setActiveUserSpecifiedModel: () => {},
          injectModelSwitchBreadcrumbs: () => {},
        },
      )
      expect(getEffectiveViewMode(true)).toBe('default')
      expect(synced).toEqual([{ view_mode: 'focus' }, { view_mode: 'default' }])

      // Simulate interactive /focus toggling OFF when sessionBriefTranscript was
      // already true while hostState.viewMode was still 'default'
      const prevInteractive = getIsInteractive()
      setIsInteractive(true)
      resetSessionStateForTests()
      setSessionBriefTranscript(true)
      const flipEvents: string[] = []
      const unsubFlip = onSessionViewModeChanged(m => flipEvents.push(m))
      try {
        setSessionViewMode('default')
        setSessionBriefTranscript(false)
        expect(flipEvents).toEqual(['default'])
      } finally {
        unsubFlip()
        setIsInteractive(prevInteractive)
      }
    } finally {
      unsubSync()
      unsubListen()
    }
  })

  test('#26: mid-turn turn_stopped_durable is not skipped by conversationRecovery and suppresses rescue even behind synthetic rows', () => {
    const midTurnStoppedMessages = [
      {
        type: 'user',
        uuid: 'u-1',
        message: { role: 'user', content: 'run tests' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }],
        },
      },
      {
        type: 'user',
        uuid: 'u-2',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'turn_stopped_durable',
        kind: 'esc_stopped',
        isMeta: true,
        uuid: 's-stop-1',
      },
    ]

    expect(
      classifyTurnTailWithApiErrors(midTurnStoppedMessages as never).state,
    ).toEqual({ kind: 'none' })
    expect(detectTurnInterruption(midTurnStoppedMessages as never)).toEqual({
      kind: 'none',
    })

    // Even if synthetic continuation + NO_RESPONSE_REQUESTED rows trail after turn_stopped_durable:
    const withTrailingSynthetic = [
      ...midTurnStoppedMessages,
      {
        type: 'user',
        isMeta: true,
        uuid: 'u-synth-cont',
        message: { role: 'user', content: 'Continue from where you left off.' },
      },
      {
        type: 'assistant',
        uuid: 'a-synth-no-resp',
        message: {
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: 'No response requested.' }],
        },
      },
    ]
    expect(
      evaluateRestartRescueSuppression({ messages: withTrailingSynthetic }),
    ).toEqual({
      suppress: true,
      reason: 'esc_stopped',
    })

    // Trailing stop_hook_summary / met goal_status (previously dead code) also suppresses:
    expect(
      evaluateRestartRescueSuppression({
        messages: [
          {
            type: 'user',
            uuid: 'u-1',
            message: { role: 'user', content: 'go' },
          },
          { type: 'system', subtype: 'stop_hook_summary', uuid: 's-1' },
        ],
      }),
    ).toEqual({ suppress: true, reason: 'stop_hook_limit' })
  })

  test('#42: rewindCut stores real TranscriptMessage with prefillText, rejects /clear bogus UUIDs, and never leaks across sessions', async () => {
    const dir = makeTempDir('rewind-cut-deep-')
    const sessA = randomUUID()
    const sessB = randomUUID()
    const fileA = join(dir, `${sessA}.jsonl`)
    const fileB = join(dir, `${sessB}.jsonl`)
    const u1 = randomUUID()
    const a1 = randomUUID()
    const u2 = randomUUID()

    const rowsA = [
      {
        type: 'user',
        uuid: u1,
        parentUuid: null,
        sessionId: sessA,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'assistant',
        uuid: a1,
        parentUuid: u1,
        sessionId: sessA,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'world' }],
        },
      },
      {
        type: 'user',
        uuid: u2,
        parentUuid: a1,
        sessionId: sessA,
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'edit this prompt' }],
        },
      },
      {
        type: 'last-prompt',
        sessionId: sessA,
        rewound: true,
        cutUuid: u2,
        lastPrompt: 'hello',
        leafUuid: a1,
      },
    ]
    writeFileSync(fileA, `${rowsA.map(r => JSON.stringify(r)).join('\n')}\n`)
    const loadedA = await loadTranscriptFile(fileA)

    // Cross-session lookup MUST NOT fall back to session A's rewindCut
    expect(getLoadedRewindCut(fileA)).toEqual(loadedA.rewindCut)
    expect(getLoadedRewindCut(sessB)).toBeUndefined()
    expect(getLoadedRewindCut(fileB)).toBeUndefined()
    expect(getLoadedRewindCut(undefined)).toBeUndefined()

    const tracker = new StopRetirementTracker()
    tracker.setLoadedRewindCut(loadedA.rewindCut)
    const matched = tracker.tryMatchAlreadyMadeRewindCut(
      [
        { type: 'user', uuid: u1 },
        { type: 'assistant', uuid: a1 },
      ],
      u2,
    )
    expect(matched).toEqual({
      rewound: true,
      targetMessageUuid: u2,
      prefillText: 'edit this prompt',
      precedingAssistantUuid: a1,
    })
    expect('resolution' in (matched as Record<string, unknown>)).toBe(false)

    // Plain /clear (`clearedToEmpty: true, cutRow: undefined`) must NOT match bogus UUIDs
    expect(
      matchAlreadyMadeRewindCut(
        [],
        { anchorUuid: undefined, cutRow: undefined, clearedToEmpty: true },
        '00000000-0000-4000-8000-000000000000',
      ),
    ).toBeUndefined()
  })

  test('#337 & #55: same-provider re-auth after invalidateCredentials persists new tokens, stale pre-clear era is blocked, and 401/403 escalates 5m token margin', async () => {
    const serverConfig = {
      type: 'http' as const,
      url: 'https://mcp.reauth-era.example.com/v1',
    }
    const serverKey = getServerKey('era-srv', serverConfig)
    const mem = makeMemoryStorage({
      mcpOAuth: {
        [serverKey]: {
          serverName: 'era-srv',
          serverUrl: serverConfig.url,
          accessToken: 'old-tok-5m',
          refreshToken: 'old-refresh',
          expiresAt: Date.now() + 250_000,
          receivedAt: Date.now() - 50_000,
        },
      },
    })
    spies.push(
      spyOn(secureStorageMod, 'getSecureStorage').mockReturnValue(mem.storage),
    )

    const provider = new ClaudeAuthProvider(
      'era-srv',
      serverConfig,
      'http://localhost:3118/callback',
      false,
    )
    const staleEra = provider.signInEra

    // #55: Verify 5m token initially has 150s margin, and HTTP 401/403 via wrapFetchWithStepUpDetection escalates to 300s
    const initialTokens = await provider.tokens()
    expect(initialTokens?.access_token).toBe('old-tok-5m')
    const tokenEntry = mem.data().mcpOAuth![serverKey]!
    expect(provider._unrefreshedTokens.marginSeconds(tokenEntry)).toBe(150)

    const wrapped401 = wrapFetchWithStepUpDetection(
      async () => new Response('unauthorized', { status: 401 }),
      provider,
    )
    await wrapped401(serverConfig.url, {
      headers: { Authorization: 'Bearer old-tok-5m' },
    })
    expect(provider._unrefreshedTokens.marginSeconds(tokenEntry)).toBe(300)

    // Non-insufficient_scope 403 also escalates unseen token via noteForbidden
    const wrapped403 = wrapFetchWithStepUpDetection(
      async () => new Response('forbidden', { status: 403 }),
      provider,
    )
    await wrapped403(serverConfig.url, {
      headers: { Authorization: 'Bearer tok-403-bare' },
    })
    expect(
      provider._unrefreshedTokens.marginSeconds({
        accessToken: 'tok-403-bare',
        expiresAt: Date.now() + 250_000,
        receivedAt: Date.now() - 50_000,
      }),
    ).toBe(300)

    // #337: invalidateCredentials -> stale pre-clear save is BLOCKED; fresh OAuth flow on SAME provider SUCCEEDS
    await provider.invalidateCredentials('tokens')
    expect(mem.data().mcpOAuth?.[serverKey]?.accessToken).toBe('')

    // Stale pre-clear background refresh carrying old signInEra MUST be blocked
    await provider.saveTokens(
      {
        access_token: 'stale-refreshed-tok',
        token_type: 'Bearer',
        expires_in: 3600,
      },
      undefined,
      { signInEra: staleEra },
    )
    expect(mem.data().mcpOAuth?.[serverKey]?.accessToken).toBe('')

    // Starting a new OAuth flow on the SAME provider advances _signInEra past clearedAt
    await provider.saveCodeVerifier('pkce-verifier-new')
    await provider.redirectToAuthorization(
      new URL('https://auth.example.com/authorize?scope=read'),
    )
    expect(provider.signInEra).toBeGreaterThan(staleEra)

    await provider.saveTokens({
      access_token: 'brand-new-tok',
      refresh_token: 'brand-new-refresh',
      token_type: 'Bearer',
      expires_in: 3600,
    })
    expect(mem.data().mcpOAuth?.[serverKey]?.accessToken).toBe('brand-new-tok')
    expect(mem.data().mcpOAuth?.[serverKey]?.refreshToken).toBe(
      'brand-new-refresh',
    )
  })

  test('#1: lookupClaudeAiConnectorDirectory validates verified_tier (anthropic/partner), remote.url, and maxContentLength; mcpAddWeb accepts omitted eligible', async () => {
    const targetUrl = 'https://mcp.sentry.dev/mcp'
    let capturedConfig: Record<string, unknown> | undefined
    const axiosSpy = spyOn(axios, 'get').mockImplementation((async (
      _url: string,
      config?: Record<string, unknown>,
    ) => {
      capturedConfig = config
      return {
        status: 200,
        data: {
          servers: [
            {
              id: 'srv-1',
              slug: 'sentry',
              name: 'Sentry',
              verified_tier: 'community',
              remote: { url: targetUrl },
            },
          ],
        },
      }
    }) as never)
    spies.push(axiosSpy)

    // Untrusted verified_tier rejected
    expect(await lookupClaudeAiConnectorDirectory(targetUrl)).toBeUndefined()
    expect(capturedConfig?.maxContentLength).toBe(1048576)

    // Mismatched remote.url rejected even with trusted tier
    axiosSpy.mockResolvedValueOnce({
      status: 200,
      data: {
        servers: [
          {
            id: 'srv-1',
            slug: 'sentry',
            name: 'Sentry',
            verified_tier: 'partner',
            remote: { url: 'https://evil.example.com/mcp' },
          },
        ],
      },
    } as never)
    expect(await lookupClaudeAiConnectorDirectory(targetUrl)).toBeUndefined()

    // Trusted tier + matching normalized remote.url accepted
    axiosSpy.mockResolvedValueOnce({
      status: 200,
      data: {
        servers: [
          {
            id: 'srv-1',
            slug: 'sentry',
            name: 'Sentry',
            verified_tier: 'partner',
            remote: { url: 'https://mcp.sentry.dev/mcp/' },
          },
        ],
      },
    } as never)
    const match = await lookupClaudeAiConnectorDirectory(targetUrl)
    expect(match?.slug).toBe('sentry')
    expect(match?.name).toBe('Sentry')

    const mcpAddWebSrc = readFileSync(
      join(import.meta.dir, '../../services/mcp/mcpAddWeb.ts'),
      'utf8',
    )
    expect(mcpAddWebSrc).toContain(
      'c.eligible !== false && c.ineligibleReason === undefined',
    )
  })

  test('#41: PluginCriticalPathCoordinator forwards ui.ask / ui.pane(wait:true) directly into REAL sessionState waitingOnUser & userDecisionPending', () => {
    const waitingChanges: boolean[] = []
    const decisionChanges: boolean[] = []
    setWaitingOnUserChangedListener(w => waitingChanges.push(w))
    const unsubDecision = onUserDecisionPendingChanged(p =>
      decisionChanges.push(p),
    )
    try {
      setMainLoopRefcount(1)
      notifySessionStateChanged('requires_action')
      expect(isWaitingOnUser()).toBe(false)
      expect(isUserDecisionPending()).toBe(false)

      const coord = getPluginCriticalPathCoordinator()
      coord.beginUserDecision()
      coord.notifyCriticalPathWaitBlocking('ui.ask:mod-a:1')

      expect(isUserDecisionPending()).toBe(true)
      expect(getCriticalPathWaitKeys()).toEqual(['ui.ask:mod-a:1'])
      expect(isWaitingOnUser()).toBe(true)
      expect(waitingChanges).toEqual([true])
      expect(decisionChanges).toEqual([true])

      coord.notifyCriticalPathWaitUnblocking('ui.ask:mod-a:1')
      coord.endUserDecision()

      expect(isUserDecisionPending()).toBe(false)
      expect(getCriticalPathWaitKeys()).toEqual([])
      expect(isWaitingOnUser()).toBe(false)
      expect(waitingChanges).toEqual([true, false])
      expect(decisionChanges).toEqual([true, false])

      // Orphan critical-path wait is swept when mainLoopRefcount drops to 0
      coord.notifyCriticalPathWaitBlocking('ui.pane.wait:leaked')
      expect(getCriticalPathWaitKeys()).toEqual(['ui.pane.wait:leaked'])
      setMainLoopRefcount(0)
      expect(getCriticalPathWaitKeys()).toEqual([])
    } finally {
      unsubDecision()
    }
  })

  test('#72: hallucinated unknown tool in one-shot claude -p does NOT falsely claim "was available earlier"', () => {
    expect(
      formatHostDisconnectedToolHint('HallucinatedTool', {
        wasSeenEarlier: false,
        hostDisconnected: true,
        canAnswerAskUserQuestion: false,
      }),
    ).toBe('')
    expect(
      formatHostDisconnectedToolHint('HallucinatedTool', {
        hostDisconnected: true,
      }),
    ).toBe('')
    expect(
      formatHostDisconnectedToolHint('AskUserQuestion', {
        wasSeenEarlier: false,
        hostDisconnected: true,
        canAnswerAskUserQuestion: false,
      }),
    ).not.toContain('was available earlier')
    expect(
      formatHostDisconnectedToolHint('mcp__host__action', {
        wasSeenEarlier: true,
      }),
    ).toContain('was available earlier in this conversation')
  })

  test('#11, #364, #324, #18: controlLoop shutdown interrupt, print.ts mantleOverride & orphan opts, SIGTERM hold & failsafe headroom', () => {
    const controlLoopSrc = readFileSync(
      join(import.meta.dir, '../../cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(controlLoopSrc).toContain(
      "streamCtx.hostEngine.interrupt('shutdown')",
    )
    expect(controlLoopSrc).toContain('interruptSource,')

    const printSrc = readFileSync(
      join(import.meta.dir, '../../cli/print.ts'),
      'utf8',
    )
    expect(printSrc).toContain(
      'setMainLoopModelOverride(fallbackRes.mantleOverride)',
    )
    expect(printSrc).toContain('formatWorkerRestartOrphanReminder(orphans, {')
    expect(printSrc).toContain('isDiskless: isDisklessActive()')

    const streamingSrc = readFileSync(
      join(import.meta.dir, '../../cli/print/streamingSession.ts'),
      'utf8',
    )
    expect(streamingSrc).toContain(
      'streamCtx.running || streamCtx.abortController !== undefined',
    )

    const shutdownSrc = readFileSync(
      join(import.meta.dir, '../../utils/gracefulShutdown.ts'),
      'utf8',
    )
    expect(shutdownSrc).toContain(
      'cleanupBudgetMs + FAILSAFE_CLEANUP_HEADROOM_MS',
    )
  })
})
