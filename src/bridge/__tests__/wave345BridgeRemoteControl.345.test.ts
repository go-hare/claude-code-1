import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  addToTotalCostState,
  resetCostState,
} from '../../bootstrap/state/costAndBudget.js'
import { getCwd, setCwd } from '../../utils/cwd.js'
import {
  getCurrentWorktreeSession,
  setCurrentWorktreeSession,
} from '../../utils/worktree/constantsAndState.js'
import {
  buildBridgeCostMetadata,
  handleServerControlRequest,
  makeResultMessage,
} from '../bridgeMessaging.js'
import { resolveRemoteControlStartupConsent } from '../bridgeEnabled.js'
import { createBridgeLogger } from '../bridgeUI.js'
import {
  buildWorkspaceDiffResponse,
  readWorkspaceDiffContextLines,
} from '../buildWorkspaceDiffResponse.js'
import {
  classifyAccountIdentityChange,
  HELD_REPLY_ACCOUNT_CHANGED,
} from '../hostSignedOut.js'
import {
  disposeTransportClose,
  evaluateClockSkewAwareRemint,
} from '../remintRecovery.js'
import type { ReplBridgeTransport } from '../replBridgeTransport.js'
import { buildSessionChildEnv } from '../sessionChildEnv.js'
import {
  BridgeAccountIdentityWatcher,
  BridgeClockSkewTracker,
  BridgeTitleSyncCoordinator,
  InboundBridgeRequeueTracker,
  RemoteControlStartupPromptGuard,
  RemoteQuestionCardAnswerMerger,
  TranscriptUploadAckBarrier,
  buildActiveGoalBridgeFrame,
  buildBridgeFastModeSnapshot,
  buildLiveTaskOutputBridgeFrame,
  buildModelFallbackBridgeFrame,
  buildSessionTitleChangedBridgeFrame,
  classifyBridgeMessageOrigin,
  extractBridgeMessageText,
  extractRequeueableBridgeContent,
  normalizeBridgeFastModeState,
  replaceBridgeMessageText,
  resolveBridgeCodeModePropagation,
  resolveRemoteControlAutostartDecision,
  shouldRetryTransientBridgeRefusal,
  sliceTaskOutputPage,
} from '../wave345BridgeRuntime.js'

function makeFakeTransport(): {
  transport: ReplBridgeTransport
  written: Record<string, unknown>[]
} {
  const written: Record<string, unknown>[] = []
  const transport = {
    write: async (msg: unknown) => {
      written.push(msg as Record<string, unknown>)
    },
    writeBatch: async (msgs: unknown[]) => {
      for (const m of msgs) written.push(m as Record<string, unknown>)
    },
    connect: () => {},
    close: () => {},
    setOnData: () => {},
    setOnClose: () => {},
    setOnConnect: () => {},
    isConnectedStatus: () => true,
    getStateLabel: () => 'connected',
    getLastSequenceNum: () => 0,
    droppedBatchCount: 0,
  } as unknown as ReplBridgeTransport
  return { transport, written }
}

describe('Wave 2C (2.1.339–2.1.345) Bridge & Remote Control v1+v2 parity', () => {
  test('#4 Code Mode allows Remote Control, /background, and /fork while restricting teammates and propagates child env', () => {
    expect(
      resolveBridgeCodeModePropagation({
        codeModeOptIn: true,
        isRemoteControl: true,
      }),
    ).toEqual({
      allowed: true,
      codeModeRouted: true,
      codeModeWhy: 'remote_control_enabled',
    })
    expect(
      resolveBridgeCodeModePropagation({
        codeModeOptIn: true,
        isBackground: true,
      }).allowed,
    ).toBe(true)
    expect(
      resolveBridgeCodeModePropagation({
        codeModeOptIn: true,
        isFork: true,
      }).allowed,
    ).toBe(true)
    expect(
      resolveBridgeCodeModePropagation({
        codeModeOptIn: true,
        isTeammate: true,
      }),
    ).toEqual({
      allowed: false,
      codeModeRouted: false,
      codeModeWhy: 'teammate_restricted',
      code_mode_refusal: 'teammate',
    })

    const childEnv = buildSessionChildEnv(
      { PATH: '/usr/bin' },
      { accessToken: 'tok', codeModeOptIn: true },
    )
    expect(childEnv.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe('1')
  })

  test('#5 get_task_output supports cursor pagination (after), follow, done, lostOutput, appendTrailer, and swap refusal', async () => {
    const page1 = sliceTaskOutputPage({
      taskId: 'task-1',
      fullOutput: 'hello world from running cmd',
      after: 0,
      maxBytes: 11,
      follow: true,
      isTaskRunning: true,
    })
    expect(page1.output).toBe('hello world')
    expect(page1.next_after).toBe(11)
    expect(page1.done).toBe(false)
    expect(page1.follow).toBe(true)
    expect(page1.appendTrailer).toContain('after=11')

    const page2 = sliceTaskOutputPage({
      taskId: 'task-1',
      fullOutput: 'hello world from running cmd',
      after: 11,
      maxBytes: 100,
      follow: true,
      isTaskRunning: false,
    })
    expect(page2.output).toBe(' from running cmd')
    expect(page2.done).toBe(true)

    const lost = sliceTaskOutputPage({
      taskId: 'task-1',
      fullOutput: 'short',
      after: 500,
      isTaskRunning: false,
    })
    expect(lost.lostOutput).toBe(true)
    expect(lost.after).toBe(0)
    expect(lost.output).toBe('short')

    const swapped = sliceTaskOutputPage({
      taskId: 'task-1',
      fullOutput: 'abc',
      after: 2,
      isTaskRunning: true,
      outputSwapped: true,
    })
    expect(swapped.taskOutputSwapRefused).toBe(true)

    const frame = buildLiveTaskOutputBridgeFrame('sess-1', page2)
    expect(frame.subtype).toBe('task_output')
    expect(frame.done).toBe(true)

    const { transport, written } = makeFakeTransport()
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'req-task-out',
        request: {
          subtype: 'get_task_output',
          task_id: 'task-1',
          after: 0,
          max_bytes: 11,
          follow: true,
        } as unknown as import('../../entrypoints/sdk/controlTypes.js').SDKControlRequest['request'],
      },
      {
        transport,
        sessionId: 'sess-1',
        onGetTaskOutput: async () => page1,
      },
    )
    await new Promise(r => setTimeout(r, 10))
    expect(written).toHaveLength(1)
    const resp = (
      written[0] as {
        response: {
          subtype: string
          response: { next_after: number; done: boolean }
        }
      }
    ).response
    expect(resp.subtype).toBe('success')
    expect(resp.response.next_after).toBe(11)
    expect(resp.response.done).toBe(false)
  })

  test('#36 automatic desktop continue messages are tagged synthetic/host-initiated, not human-typed', () => {
    const autoContinue = classifyBridgeMessageOrigin({
      text: 'continue',
      isSynthetic: true,
      hostInitiator: 'desktop_auto_continue',
      autoContinue: true,
      projectsHumanEnabled: true,
    })
    expect(autoContinue.synthetic_message).toBe(true)
    expect(autoContinue.syntheticLabelIsFlagged).toBe(true)
    expect(autoContinue.text_not_typed).toBe(true)
    expect(autoContinue.bridge_projects_human_origin).toBe(false)
    expect(autoContinue.isTypedInAnApp).toBe(false)
    expect(autoContinue.demoted).toBe(true)

    const humanMsg = classifyBridgeMessageOrigin({
      text: 'fix the failing test',
      clientPlatform: 'ios',
      isTypedInAnApp: true,
      projectsHumanEnabled: true,
    })
    expect(humanMsg.isHumanTyped).toBe(true)
    expect(humanMsg.synthetic_message).toBe(false)
    expect(humanMsg.bridge_projects_human_origin).toBe(true)
  })

  test('#39 RemoteQuestionCardAnswerMerger merges partial question card answers with typed final answer', () => {
    const merger = new RemoteQuestionCardAnswerMerger()
    merger.openQuestionPrompt({
      requestId: 'ask-1',
      questionIds: ['framework', 'styling', 'extra'],
    })
    merger.recordCardAnswers('ask-1', {
      framework: 'React',
      styling: 'Tailwind',
    })
    const open = merger.getOpenAsk()
    expect(open?.keepsOpenAsk).toBe(true)
    expect(open?.remoteBrowserCardAnswers).toEqual({
      framework: 'React',
      styling: 'Tailwind',
    })

    const merged = merger.mergeTypedAnswerIfOpen('Use Vite too')
    expect(merged.merged).toBe(true)
    expect(merged.typeInstead).toBe(true)
    expect(merged.answers).toEqual({
      framework: 'React',
      styling: 'Tailwind',
      extra: 'Use Vite too',
    })
    expect(merged.formattedText).toContain('framework: React')
    expect(merged.formattedText).toContain('styling: Tailwind')
    expect(merged.formattedText).toContain('Use Vite too')
    expect(merger.getOpenAsk()).toBeNull()
  })

  test('#40 buildActiveGoalBridgeFrame mirrors /goal active_goal updates to Remote Control', () => {
    const active = buildActiveGoalBridgeFrame('sess-1', {
      goal: 'Ship v2.1.345 parity',
      status: 'active',
    })
    expect(active.type).toBe('active_goal')
    expect(active.active_goal).toBe('Ship v2.1.345 parity')
    expect(active.goal_status).toBe('active')

    const cleared = buildActiveGoalBridgeFrame('sess-1', null)
    expect(cleared.active_goal).toBeNull()
    expect(cleared.goal_status).toBeNull()
  })

  test('#54 & #134 Remote Control asks in terminal by default while managed policy auto-starts, and isolates startup typeahead', () => {
    const policyOn = resolveRemoteControlAutostartDecision({
      policyRemoteControlAtStartup: true,
      defaultAutoOnEnabled: true,
      isInteractiveTty: true,
    })
    expect(policyOn.mode).toBe('policy_autostart')
    expect(policyOn.shouldPromptInTerminal).toBe(false)

    const askTerminal = resolveRemoteControlAutostartDecision({
      defaultAutoOnEnabled: true,
      isInteractiveTty: true,
    })
    expect(askTerminal.mode).toBe('ask_in_terminal')
    expect(askTerminal.shouldPromptInTerminal).toBe(true)

    const helperDecision = resolveRemoteControlStartupConsent({
      policyRemoteControlAtStartup: true,
    })
    expect(helperDecision.mode).toBe('policy_autostart')

    const guard = new RemoteControlStartupPromptGuard()
    guard.openPrompt(1000)
    // Message typed during startup (before prompt opened or from typeahead buffer) MUST NOT answer prompt
    expect(
      guard.shouldAcceptAsPromptAnswer({
        text: 'yes',
        receivedAtMs: 500,
      }),
    ).toBe(false)
    expect(
      guard.shouldAcceptAsPromptAnswer({
        text: 'y',
        fromTypeaheadBuffer: true,
        receivedAtMs: 1200,
      }),
    ).toBe(false)
    expect(
      guard.shouldAcceptAsPromptAnswer({
        text: 'please refactor foo.ts',
        receivedAtMs: 1300,
      }),
    ).toBe(false)
    // Explicit direct confirmation after prompt opened IS accepted
    expect(
      guard.shouldAcceptAsPromptAnswer({
        text: 'y',
        receivedAtMs: 1500,
      }),
    ).toBe(true)
    const preserved = guard.closePrompt()
    expect(preserved).toEqual(['yes', 'y', 'please refactor foo.ts'])
  })

  test('#159 InboundBridgeRequeueTracker preserves unread messages within requeue_if_interrupted_within_ms', () => {
    const tracker = new InboundBridgeRequeueTracker()
    tracker.trackInbound({
      uuid: 'msg-1',
      content: 'first',
      requeue_if_interrupted_within_ms: 30_000,
      nowMs: 10_000,
    })
    tracker.trackInbound({
      uuid: 'msg-2',
      content: 'second',
      requeue_if_interrupted_within_ms: 30_000,
      nowMs: 12_000,
    })
    expect(tracker.pendingBesidesTop('msg-1', 15_000).map(m => m.uuid)).toEqual(
      ['msg-2'],
    )
    tracker.markConsumed('msg-1')
    const drained = tracker.drainForShutdownRequeue(20_000)
    expect(drained.map(m => m.uuid)).toEqual(['msg-2'])
    expect(tracker.size).toBe(0)
  })

  test('#169 BridgeAccountIdentityWatcher detects account switch and emits held_reply_account_changed', () => {
    const watcher = new BridgeAccountIdentityWatcher()
    watcher.recordInitialIdentity({
      accountUuid: 'acct-A',
      organizationUuid: 'org-1',
    })
    expect(
      watcher.checkCurrentIdentity({
        accountUuid: 'acct-A',
        organizationUuid: 'org-1',
      }),
    ).toEqual({ changed: false })
    const switched = watcher.checkCurrentIdentity({
      accountUuid: 'acct-B',
      organizationUuid: 'org-1',
    })
    expect(switched.changed).toBe(true)
    if (switched.changed) {
      expect(switched.reason).toBe('host_account_changed')
      expect(switched.remoteControlLockReason).toBe(HELD_REPLY_ACCOUNT_CHANGED)
    }
    expect(
      classifyAccountIdentityChange(
        { accountUuid: 'acct-A' },
        { accountUuid: 'acct-B' },
      ),
    ).toBeOneOf(['identity_changed', 'signed_out'])
  })

  test('#194 TranscriptUploadAckBarrier resolves waiters once noteTranscriptUploadAccepted is recorded', async () => {
    const barrier = new TranscriptUploadAckBarrier()
    expect(barrier.transcriptUploadAccepted('sess-upload')).toBe(false)
    const waitP = barrier.waitForTranscriptUploadAccepted('sess-upload', 2_000)
    barrier.noteTranscriptUploadAccepted('sess-upload')
    expect(await waitP).toBe(true)
    expect(barrier.transcriptUploadAccepted('sess-upload')).toBe(true)
  })

  test('#195 makeResultMessage & buildBridgeCostMetadata report real cumulative cost instead of $0.00', () => {
    resetCostState()
    addToTotalCostState(
      1.75,
      {
        inputTokens: 1200,
        outputTokens: 450,
        cacheReadInputTokens: 300,
        cacheCreationInputTokens: 100,
        webSearchRequests: 0,
        costUSD: 1.75,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
      },
      'claude-sonnet-4-6',
    )
    try {
      const result = makeResultMessage('sess-cost')
      expect(result.total_cost_usd).toBeCloseTo(1.75, 5)
      const usage = result.usage as {
        input_tokens?: number
        output_tokens?: number
      }
      expect(usage.input_tokens).toBe(1200)
      expect(usage.output_tokens).toBe(450)
      const meta = buildBridgeCostMetadata()
      expect(meta.cumulative_cost_usd).toBeCloseTo(1.75, 5)
      expect(meta.cumulative_input_tokens).toBe(1200)
      expect(meta.cumulative_output_tokens).toBe(450)
      expect(meta.cumulative_cache_read_tokens).toBe(300)
      expect(meta.cumulative_cache_write_tokens).toBe(100)
      expect(JSON.parse(meta.cost_state).totalCostUSD).toBeCloseTo(1.75, 5)
    } finally {
      resetCostState()
    }
  })

  test('#38 & #195 buildWorkspaceDiffResponse uses worktree base branch and includes expandable context lines + rootId', async () => {
    const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'wave345-diff-')))
    const prevProcessCwd = process.cwd()
    const prevCwd = getCwd()
    const prevWorktree = getCurrentWorktreeSession()
    try {
      const git = (args: string[]) =>
        execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim()
      git(['init', '-b', 'release-base'])
      git(['config', 'user.email', 'test@example.com'])
      git(['config', 'user.name', 'Test User'])
      const initialLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
      writeFileSync(join(repoDir, 'sample.txt'), `${initialLines.join('\n')}\n`)
      git(['add', 'sample.txt'])
      git(['commit', '-m', 'base commit'])
      const baseOid = git(['rev-parse', 'HEAD'])
      git(['checkout', '-b', 'worktree-feat'])
      const updatedLines = [...initialLines]
      updatedLines[10] = 'line 11 MODIFIED'
      writeFileSync(join(repoDir, 'sample.txt'), `${updatedLines.join('\n')}\n`)
      git(['add', 'sample.txt'])
      git(['commit', '-m', 'worktree change'])
      updatedLines[15] = 'line 16 WORKING'
      writeFileSync(join(repoDir, 'sample.txt'), `${updatedLines.join('\n')}\n`)

      process.chdir(repoDir)
      setCwd(repoDir)
      setCurrentWorktreeSession({
        sessionId: 'wave345-diff-session',
        originalCwd: repoDir,
        worktreePath: repoDir,
        worktreeName: 'worktree-feat',
        worktreeBranch: 'worktree-feat',
        originalBranch: 'release-base',
        baseBranch: 'release-base',
        baseRef: baseOid,
      })

      const permCtx = {
        mode: 'default' as const,
        additionalWorkingDirectories: new Map([
          [repoDir, { path: repoDir, source: 'cliArg' as const }],
        ]),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }
      const res = await buildWorkspaceDiffResponse({}, permCtx)
      expect(res.diff).not.toBeNull()
      // #38: diff source uses recorded worktree baseBranch instead of generic working-tree
      expect(res.diff?.source).toEqual({
        kind: 'branch',
        baseBranch: 'release-base',
        baseRef: baseOid,
      })
      // #195: expandable full context lines & rootId present
      expect(res.diff?.rootId).toBeTruthy()
      const fileHunk = res.diff?.hunks.find(h => h.path === 'sample.txt')
      expect(fileHunk).toBeDefined()
      expect(fileHunk?.oldLineCount).toBe(20)
      expect(fileHunk?.newLineCount).toBe(20)
      expect(fileHunk?.newLines?.[0]).toBe('line 1')
      expect(fileHunk?.newLines?.[19]).toBe('line 20')

      const ctxRead = await readWorkspaceDiffContextLines({
        rootId: res.diff!.rootId!,
        path: 'sample.txt',
        permissionContext: permCtx,
        startLine: 1,
        endLine: 4,
      })
      expect(ctxRead.ok).toBe(true)
      if (ctxRead.ok) {
        expect(ctxRead.lines).toEqual(['line 1', 'line 2', 'line 3', 'line 4'])
      }
    } finally {
      setCurrentWorktreeSession(prevWorktree)
      process.chdir(prevProcessCwd)
      setCwd(prevCwd)
      rmSync(repoDir, { recursive: true, force: true })
    }
  })

  test('#234 & #337 clock-skew-aware remint retries single 401/403 refusal and non-TTY bridge logger strips ANSI screen codes', () => {
    const tracker = new BridgeClockSkewTracker()
    const serverTime = Date.UTC(2026, 5, 1, 12, 0, 0)
    const localAhead = serverTime + 180_000 // local clock 3 min ahead
    const skew = tracker.observeServerDateHeader(
      new Date(serverTime).toUTCString(),
      localAhead,
    )
    expect(skew.clockSkewCorrected).toBe(true)
    expect(skew.offsetMs).toBe(-180_000)
    // Token expiring at serverTime + 120s would look expired on ahead local clock,
    // but on server-aligned clock it still has 120s left (> 60s margin)
    expect(
      tracker.isTokenExpiringSoon(serverTime + 120_000, 60_000, localAhead),
    ).toBe(false)

    expect(
      shouldRetryTransientBridgeRefusal({
        status: 403,
        attempt: 0,
        hasRefreshHandler: true,
        clockSkewCorrected: true,
      }),
    ).toBe(true)
    const remint = evaluateClockSkewAwareRemint({
      status: 401,
      serverDateHeader: new Date(serverTime).toUTCString(),
      attempt: 0,
      hasRefreshHandler: true,
      localNowMs: localAhead,
    })
    expect(remint.shouldRemint).toBe(true)
    expect(remint.clockSkewCorrected).toBe(true)

    const chunks: string[] = []
    const logger = createBridgeLogger({
      verbose: false,
      write: s => chunks.push(s),
      isTTY: false,
      dedupeUnchanged: true,
    })
    logger.logStatus('\x1b[32mConnected\x1b[0m\n')
    logger.clearStatus()
    const joined = chunks.join('')
    expect(joined).toContain('Connected')
    expect(joined).not.toContain('\x1b[')
  })

  test('#235 & #338 BridgeTitleSyncCoordinator preserves custom titles across reconnect and adopts offline server renames', () => {
    const coord = new BridgeTitleSyncCoordinator()
    coord.seedFromTail('Original Name')
    // Reconnect with default/stale server title preserves latestAppliedName
    const preserved = coord.reconcileOnReconnect({
      serverTitle: 'Remote Control',
      defaultTitle: 'Remote Control',
    })
    expect(preserved.authoritativeTitle).toBe('Original Name')
    expect(preserved.sessionTitleChanged).toBe(false)

    // Reconnect after user renamed session on claude.ai/code while terminal was closed
    const renamedOffline = coord.reconcileOnReconnect({
      serverTitle: 'Renamed On Web',
      defaultTitle: 'Remote Control',
    })
    expect(renamedOffline.authoritativeTitle).toBe('Renamed On Web')
    expect(renamedOffline.sessionTitleChanged).toBe(true)
    expect(renamedOffline.source).toBe('server_rename_while_closed')

    const titleFrame = buildSessionTitleChangedBridgeFrame(
      'sess-title',
      'Renamed On Web',
      'remote',
    )
    expect(titleFrame.subtype).toBe('session_title_changed')
    expect(titleFrame.title).toBe('Renamed On Web')

    // rename_session control request propagates outbound session_title_changed frame
    const { transport, written } = makeFakeTransport()
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'req-rename',
        request: {
          subtype: 'rename_session',
          title: 'New App Name',
        } as unknown as import('../../entrypoints/sdk/controlTypes.js').SDKControlRequest['request'],
      },
      {
        transport,
        sessionId: 'sess-title',
        onRenameSession: () => ({ ok: true }),
      },
    )
    expect(
      written.some(
        m =>
          m.type === 'system' &&
          m.subtype === 'session_title_changed' &&
          m.title === 'New App Name',
      ),
    ).toBe(true)
  })

  test('#236 buildModelFallbackBridgeFrame emits safeguard model fallback notice', () => {
    const frame = buildModelFallbackBridgeFrame('sess-fb', {
      kind: 'model_fallback',
      originalModel: 'claude-opus-4-6',
      fallbackModel: 'claude-sonnet-4-6',
      safeguardFallbackByCategory: 'cyber',
      reason: 'safeguard_fallback',
    })
    expect(frame.type).toBe('system')
    expect(frame.subtype).toBe('model_fallback')
    expect(frame.fallback_model).toBe('claude-sonnet-4-6')
    expect(frame.safeguard_fallback_by_category).toBe('cyber')
  })

  test('#392 Remote Control Fast mode state normalization, initialize exposure, and set_fast_mode toggle', () => {
    expect(normalizeBridgeFastModeState('on')).toBe('on')
    expect(normalizeBridgeFastModeState('cooldown')).toBe('cooldown')
    expect(normalizeBridgeFastModeState('off')).toBe('off')
    expect(normalizeBridgeFastModeState('bogus')).toBeUndefined()

    const snap = buildBridgeFastModeSnapshot({
      fastModeState: 'on',
    })
    expect(snap.fast_mode_state).toBe('on')
    expect(snap.fastModeState).toBe('on')

    const { transport, written } = makeFakeTransport()
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'req-init',
        request: { subtype: 'initialize' },
      },
      {
        transport,
        sessionId: 'sess-fast',
        getFastModeSnapshot: () => snap,
      },
    )
    const initResp = (
      written[0] as { response: { response: { fast_mode_state?: string } } }
    ).response.response
    expect(initResp.fast_mode_state).toBe('on')

    let fastEnabled = true
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'req-set-fast',
        request: {
          subtype: 'set_fast_mode',
          enabled: false,
        } as unknown as import('../../entrypoints/sdk/controlTypes.js').SDKControlRequest['request'],
      },
      {
        transport,
        sessionId: 'sess-fast',
        onSetFastMode: enabled => {
          fastEnabled = enabled
          return { ok: true, fast_mode_state: enabled ? 'on' : 'off' }
        },
      },
    )
    expect(fastEnabled).toBe(false)
    const toggleResp = (
      written[1] as { response: { response: { fast_mode_state?: string } } }
    ).response.response
    expect(toggleResp.fast_mode_state).toBe('off')
  })

  test('BOTH v1 replBridge.ts AND v2 remoteBridgeCore.ts wire all Wave 2C bridge capabilities', () => {
    const v1Src = readFileSync(
      join(import.meta.dir, '../replBridge.ts'),
      'utf8',
    )
    const v2Src = readFileSync(
      join(import.meta.dir, '../remoteBridgeCore.ts'),
      'utf8',
    )
    const requiredTokens = [
      'resolveBridgeCodeModePropagation',
      'classifyBridgeMessageOrigin',
      'RemoteQuestionCardAnswerMerger',
      'buildActiveGoalBridgeFrame',
      'InboundBridgeRequeueTracker',
      'BridgeAccountIdentityWatcher',
      'sharedTranscriptUploadBarrier',
      'buildBridgeCostMetadata',
      'shouldRetryTransientBridgeRefusal',
      'evaluateClockSkewAwareRemint',
      'classifyAccountIdentityChange',
      'HELD_REPLY_ACCOUNT_CHANGED',
      'BridgeTitleSyncCoordinator',
      'buildModelFallbackBridgeFrame',
      'buildLiveTaskOutputBridgeFrame',
      'getFastModeSnapshot',
      'onSetFastMode',
    ]
    for (const token of requiredTokens) {
      expect(v1Src).toContain(token)
      expect(v2Src).toContain(token)
    }

    // Also verify autostart consent, startup prompt guard, account identity change,
    // and clock-skew remint are wired in initReplBridge, bridgeLoop, and remintRecovery.
    const initSrc = readFileSync(
      join(import.meta.dir, '../initReplBridge.ts'),
      'utf8',
    )
    const loopSrc = readFileSync(
      join(import.meta.dir, '../main/bridgeLoop.ts'),
      'utf8',
    )
    expect(initSrc).toContain('resolveRemoteControlStartupConsent')
    expect(initSrc).toContain('RemoteControlStartupPromptGuard')
    expect(initSrc).toContain('classifyAccountIdentityChange')
    expect(initSrc).toContain('HELD_REPLY_ACCOUNT_CHANGED')
    expect(loopSrc).toContain('classifyAccountIdentityChange')
    expect(loopSrc).toContain('HELD_REPLY_ACCOUNT_CHANGED')

    // Behavioral check: disposeTransportClose routes transient 403 via clock-skew remint
    expect(
      disposeTransportClose({
        authRecoveryInFlight: false,
        code: 403,
        clockSkewAware: {
          attempt: 0,
          hasRefreshHandler: true,
          clockSkewCorrected: true,
        },
      }),
    ).toBe('recover')
  })

  test('#40 setGoalReportedListener supports multiple independent listeners without clobbering', async () => {
    const {
      notifySessionMetadataChanged,
      resetSessionStateForTests,
      setGoalReportedListener,
    } = await import('../../utils/sessionState.js')
    resetSessionStateForTests()
    const seenA: Array<string | null> = []
    const seenB: Array<string | null> = []
    const unsubA = setGoalReportedListener(g =>
      seenA.push(g?.condition ?? null),
    )
    const unsubB = setGoalReportedListener(g =>
      seenB.push(g?.condition ?? null),
    )
    notifySessionMetadataChanged({
      goal: {
        condition: 'Ship v2.1.345',
        met: false,
        iterations: 1,
        set_at: Date.now(),
        tokens_at_start: 0,
      },
    })
    expect(seenA).toEqual(['Ship v2.1.345'])
    expect(seenB).toEqual(['Ship v2.1.345'])
    unsubA()
    notifySessionMetadataChanged({
      goal: {
        condition: 'All tests green',
        met: true,
        iterations: 2,
        set_at: Date.now(),
        tokens_at_start: 100,
      },
    })
    expect(seenA).toEqual(['Ship v2.1.345'])
    expect(seenB).toEqual(['Ship v2.1.345', 'All tests green'])
    unsubB()
    resetSessionStateForTests()
  })

  test('#159, #54/#134, #5, #392 wiring in useReplBridge, initReplBridge, and RemoteSessionManager', () => {
    const hookSrc = readFileSync(
      join(import.meta.dir, '../../hooks/useReplBridge.tsx'),
      'utf8',
    )
    const initSrc = readFileSync(
      join(import.meta.dir, '../initReplBridge.ts'),
      'utf8',
    )
    const rsmSrc = readFileSync(
      join(import.meta.dir, '../../remote/RemoteSessionManager.ts'),
      'utf8',
    )
    expect(hookSrc).toContain('onStartupConsentRequired')
    expect(hookSrc).toContain('startupPromptGuard')
    expect(hookSrc).toContain('onRequeueUnreadMessages')
    expect(hookSrc).toContain('markInboundMessageConsumed')
    expect(hookSrc).toContain('isTaskRunning:')
    expect(hookSrc).toContain('getFastModeSnapshot:')
    expect(hookSrc).toContain('onSetFastMode:')
    expect(initSrc).not.toContain('CLAUDE_CODE_MODE_OPT_IN')
    expect(initSrc).toContain('CODE_MODE_ENV_VAR')
    expect(initSrc).toContain('sendLiveTaskOutput')
    expect(rsmSrc).toContain('normalizeBridgeFastModeState')
    expect(rsmSrc).toContain('spare_background_tasks')
    // #54/#134: never write raw stdout or attach raw stdin.on('data') inside Ink TUI
    expect(hookSrc).not.toContain('process.stdout.write')
    expect(hookSrc).not.toContain("process.stdin.on('data'")
  })

  test('#5 sliceTaskOutputPage backs up endByte to UTF-8 codepoint boundaries and preserves follow=undefined', async () => {
    // 2 ASCII bytes + 4-byte emoji + 3-byte CJK char
    const text = 'ab🎉中'
    const page1 = sliceTaskOutputPage({
      taskId: 't-utf8',
      fullOutput: text,
      after: 0,
      maxBytes: 4, // lands mid-emoji (bytes 2..5)
      isTaskRunning: false,
    })
    expect(page1.output).toBe('ab')
    expect(page1.output).not.toContain('\uFFFD')
    expect(page1.next_after).toBe(2)

    const page2 = sliceTaskOutputPage({
      taskId: 't-utf8',
      fullOutput: text,
      after: page1.next_after,
      maxBytes: 5, // lands mid-'中' (bytes 6..8)
      isTaskRunning: false,
    })
    expect(page2.output).toBe('🎉')
    expect(page2.output).not.toContain('\uFFFD')
    expect(page2.next_after).toBe(6)

    const page3 = sliceTaskOutputPage({
      taskId: 't-utf8',
      fullOutput: text,
      after: page2.next_after,
      maxBytes: 5,
      isTaskRunning: false,
    })
    expect(page3.output).toBe('中')
    expect(page3.done).toBe(true)
    expect(page1.output + page2.output + page3.output).toBe(text)

    // Single codepoint larger than maxBytes still makes forward progress without U+FFFD
    const tinyPage = sliceTaskOutputPage({
      taskId: 't-tiny',
      fullOutput: '🎉x',
      after: 0,
      maxBytes: 2,
      isTaskRunning: false,
    })
    expect(tinyPage.output).toBe('🎉')
    expect(tinyPage.next_after).toBe(4)

    // bridgeMessaging preserves follow === undefined (does not coerce to false)
    const { transport } = makeFakeTransport()
    let seenFollow: boolean | undefined = false
    let called = false
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'req-follow-undef',
        request: {
          subtype: 'get_task_output',
          task_id: 't1',
          after: 0,
        },
      } as never,
      {
        transport,
        sessionId: 'sess-1',
        outboundOnly: false,
        onGetTaskOutput: async req => {
          called = true
          seenFollow = req.follow
          return sliceTaskOutputPage({
            taskId: req.task_id,
            fullOutput: 'ok',
            after: req.after,
            isTaskRunning: true,
          })
        },
      },
    )
    await new Promise(r => setTimeout(r, 10))
    expect(called).toBe(true)
    expect(seenFollow).toBeUndefined()
  })

  test('#39 & #159 extract/replace array content blocks and extract requeueable content from SDKMessage', () => {
    const blocks = [
      { type: 'image', source: { type: 'base64', data: 'abc' } },
      { type: 'text', text: 'Use Vite too' },
    ]
    expect(extractBridgeMessageText(blocks)).toBe('Use Vite too')
    const replaced = replaceBridgeMessageText(
      blocks,
      'framework: React\nUse Vite too',
    ) as Array<{ type: string; text?: string }>
    expect(replaced).toHaveLength(2)
    expect(replaced[0]!.type).toBe('image')
    expect(replaced[1]).toEqual({
      type: 'text',
      text: 'framework: React\nUse Vite too',
    })

    // #159: extractRequeueableBridgeContent extracts string or ContentBlock[] from SDKMessage
    expect(
      extractRequeueableBridgeContent({
        type: 'user',
        uuid: 'u-1',
        message: { role: 'user', content: 'hello from remote' },
      }),
    ).toBe('hello from remote')
    expect(
      extractRequeueableBridgeContent({
        type: 'user',
        uuid: 'u-2',
        message: { role: 'user', content: blocks },
      }),
    ).toEqual(blocks)
    expect(extractRequeueableBridgeContent('plain')).toBe('plain')
    expect(extractRequeueableBridgeContent({ type: 'system' })).toBeUndefined()
  })

  test('#54 resolveRemoteControlAutostartDecision respects explicit userRemoteControlAtStartup=false', () => {
    const userOff = resolveRemoteControlAutostartDecision({
      userRemoteControlAtStartup: false,
      defaultAutoOnEnabled: true,
      isInteractiveTty: true,
    })
    expect(userOff.mode).toBe('disabled')
    expect(userOff.shouldPromptInTerminal).toBe(false)
    expect(userOff.reason).toBe('user_setting_disabled')

    const userOn = resolveRemoteControlAutostartDecision({
      userRemoteControlAtStartup: true,
      defaultAutoOnEnabled: false,
      isInteractiveTty: true,
    })
    expect(userOn.mode).toBe('enabled')
    expect(userOn.shouldPromptInTerminal).toBe(false)
  })

  test('#54 & #134 Ink-safe consent flow isolates startup typeahead, accepts/declines via guard, persists user choice, cleans up on unmount, and fails closed non-TTY', async () => {
    const { requestRemoteControlStartupConsent } = await import(
      '../../hooks/useReplBridge.js'
    )
    const { handleRemoteControlStartupConsentKeyInput } = await import(
      '../../screens/repl/ReplBottomOverlays.js'
    )
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')

    // 1. Non-TTY fails closed cleanly without opening overlay
    {
      const guard = new RemoteControlStartupPromptGuard()
      guard.openPrompt(1000)
      guard.captureStartupTypeahead('typed before headless')
      let state = getDefaultAppState()
      const enqueued: string[] = []
      const persisted: boolean[] = []
      const accepted = await requestRemoteControlStartupConsent({
        guard,
        isInteractiveTty: false,
        isCancelled: () => false,
        setAppState: updater => {
          state = updater(state)
        },
        persistDecision: v => persisted.push(v),
        enqueuePreservedTypeahead: t => enqueued.push(t),
      })
      expect(accepted).toBe(false)
      expect(state.replBridgeStartupConsent).toBeNull()
      expect(persisted).toEqual([])
      expect(enqueued).toEqual(['typed before headless'])
    }

    // 2. Interactive TTY: startup typeahead is isolated & preserved, explicit 'y' accepts & persists
    {
      const guard = new RemoteControlStartupPromptGuard()
      guard.openPrompt(2000)
      let state = getDefaultAppState()
      const enqueued: string[] = []
      const persisted: boolean[] = []
      const decisions: boolean[] = []
      const consentPromise = requestRemoteControlStartupConsent({
        guard,
        isInteractiveTty: true,
        isCancelled: () => false,
        setAppState: updater => {
          state = updater(state)
        },
        onDecision: v => decisions.push(v),
        persistDecision: v => persisted.push(v),
        enqueuePreservedTypeahead: t => enqueued.push(t),
      })
      expect(state.replBridgeStartupConsent).not.toBeNull()
      const req = state.replBridgeStartupConsent!

      // Pre-prompt timestamped 'y', buffered 'y', multi-char text, and char-by-char text must NOT answer
      expect(
        handleRemoteControlStartupConsentKeyInput('y', {}, req, {
          receivedAtMs: 1500,
        }),
      ).toBe('typeahead')
      expect(
        handleRemoteControlStartupConsentKeyInput('y', {}, req, {
          fromTypeaheadBuffer: true,
          receivedAtMs: 2100,
        }),
      ).toBe('typeahead')
      expect(
        handleRemoteControlStartupConsentKeyInput('fix bug ', {}, req, {
          receivedAtMs: 2200,
        }),
      ).toBe('typeahead')
      expect(
        handleRemoteControlStartupConsentKeyInput('!', {}, req, {
          receivedAtMs: 2300,
        }),
      ).toBe('typeahead')
      // Bare Return key must be ignored (never auto-accepts)
      expect(
        handleRemoteControlStartupConsentKeyInput('\r', { return: true }, req, {
          receivedAtMs: 2350,
        }),
      ).toBe('ignored')
      expect(state.replBridgeStartupConsent).not.toBeNull()

      // Explicit post-open 'y' resolves true
      expect(
        handleRemoteControlStartupConsentKeyInput('y', {}, req, {
          receivedAtMs: 2400,
        }),
      ).toBe('accepted')
      expect(await consentPromise).toBe(true)
      expect(state.replBridgeStartupConsent).toBeNull()
      expect(decisions).toEqual([true])
      expect(persisted).toEqual([true])
      expect(enqueued).toEqual(['yyfix bug !'])
    }

    // 3. Interactive TTY decline ('n') persists false and notifies
    {
      const guard = new RemoteControlStartupPromptGuard()
      guard.openPrompt(3000)
      let state = getDefaultAppState()
      const persisted: boolean[] = []
      let notified = false
      const consentPromise = requestRemoteControlStartupConsent({
        guard,
        isInteractiveTty: true,
        isCancelled: () => false,
        setAppState: updater => {
          state = updater(state)
        },
        persistDecision: v => persisted.push(v),
        onDeclinedNotification: () => {
          notified = true
        },
      })
      const req = state.replBridgeStartupConsent!
      expect(
        handleRemoteControlStartupConsentKeyInput('n', {}, req, {
          receivedAtMs: 3100,
        }),
      ).toBe('declined')
      expect(await consentPromise).toBe(false)
      expect(state.replBridgeStartupConsent).toBeNull()
      expect(persisted).toEqual([false])
      expect(notified).toBe(true)
    }

    // 4. Unmount/cancel resolves false, clears overlay & guard, and does NOT persist a user decision
    {
      const guard = new RemoteControlStartupPromptGuard()
      guard.openPrompt(4000)
      let state = getDefaultAppState()
      const cancelHolder: { fn: (() => void) | null } = { fn: null }
      let cancelled = false
      const persisted: boolean[] = []
      const consentPromise = requestRemoteControlStartupConsent({
        guard,
        isInteractiveTty: true,
        isCancelled: () => cancelled,
        setAppState: updater => {
          state = updater(state)
        },
        registerCancel: fn => {
          cancelHolder.fn = fn
        },
        persistDecision: v => persisted.push(v),
      })
      expect(state.replBridgeStartupConsent).not.toBeNull()
      cancelled = true
      cancelHolder.fn?.()
      expect(await consentPromise).toBe(false)
      expect(state.replBridgeStartupConsent).toBeNull()
      expect(guard.isPromptActive()).toBe(false)
      expect(persisted).toEqual([])
    }
  })

  test('#159 both v1 replBridge.ts and v2 remoteBridgeCore.ts stamp synthesized uuid onto UUID-less deliveredMsg', () => {
    const v1Src = readFileSync(
      join(import.meta.dir, '../replBridge.ts'),
      'utf8',
    )
    const v2Src = readFileSync(
      join(import.meta.dir, '../remoteBridgeCore.ts'),
      'utf8',
    )
    for (const src of [v1Src, v2Src]) {
      expect(src).toContain('if (!hasRawUuid)')
      expect(src).toContain('uuid: msgUuid')
    }
  })
})
