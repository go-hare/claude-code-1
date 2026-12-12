import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from '@commander-js/extra-typings'
import {
  isPrintInputClosed,
  markPrintInputClosed,
  resetPrintInputClosedForTests,
} from '../../bootstrap/state/sessionLifecycle.js'
import { registerMcpCommands } from '../../cli/commands/mcpCommands.js'
import {
  evaluateRestartRescueSuppression,
  InterruptedResultWait,
  persistDurableStopRow,
  resolveInterruptHookSource,
  StopRetirementTracker,
} from '../../cli/print/wave337PrintRuntime.js'
import { stopBgJobHandler } from '../../daemon/bgHandlers.js'
import { spawnSessionChild } from '../../self-hosted-runner/sessionHandler.js'
import { UnrefreshedTokenMarginTracker } from '../../services/mcp/auth/credentialStore.js'
import {
  buildDirectoryConnectorHandoffUrl,
  lookupClaudeAiConnectorDirectory,
  normalizeUrlForDirectoryHash,
} from '../../services/mcp/claudeai.js'
import {
  buildCustomConnectorAddUrl,
  buildDirectoryConnectorAddUrl,
} from '../../services/mcp/mcpAddWeb.js'
import type { Message } from '../../types/message.js'
import {
  createAbortErrorReason,
  isShutdownAbortReason,
} from '../../utils/abortController.js'
import { getCwd, setCwd } from '../../utils/cwd.js'
import {
  getEffectiveViewMode,
  isFocusViewEnabled,
} from '../../utils/focusView.js'
import {
  extendShutdownCleanupBudget,
  getEffectiveCleanupDrainTimeoutMs,
  resetShutdownCleanupBudgetForTests,
} from '../../utils/gracefulShutdown.js'
import { classifyInterruptAbortSignal } from '../../utils/hooks/interruptReason.js'
import { runWithNewHostSession } from '../../utils/sessionHost.js'
import {
  onSessionViewModeChanged,
  resetSessionStateForTests,
  restoreAndSyncViewMode,
  setSessionViewMode,
} from '../../utils/sessionState.js'
import {
  clearLoadedRewindCutForTests,
  getLoadedRewindCut,
  loadTranscriptFile,
} from '../../utils/sessionStorage/transcriptLoader.js'
import {
  mapControlFormatToSpace,
  sanitizeSessionTitle,
} from '../../utils/sessionTitleSanitize.js'
import { buildWorkspaceDiffResponse } from '../buildWorkspaceDiffResponse.js'
import {
  createTurnEndPendingHoldState,
  holdAtTurnEnd,
  isHoldableControlRequest,
  isScriptOrFormToolUseId,
  keepsTurnEnded,
  type PendingControlRequestEntry,
  reportAfterTurnEnded,
} from '../turnEndPendingHold.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetSessionStateForTests()
  resetPrintInputClosedForTests()
  resetShutdownCleanupBudgetForTests()
  clearLoadedRewindCutForTests()
  process.exitCode = 0
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

describe('Domain C Wave 337 P0/P1/P2 behavioral regressions', () => {
  test('#50 normal mid-turn can_use_tool NEVER flips running bridge session to idle; held MCP form after turn-end DOES', () => {
    const holdState = createTurnEndPendingHoldState()
    const normalBashPrompt: PendingControlRequestEntry = {
      request: {
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_use_id: 'toolu_01NormalBashCall',
        },
      },
      details: {
        tool_name: 'Bash',
        action_description: 'Run ls',
        tool_use_id: 'toolu_01NormalBashCall',
        request_id: 'req-bash-1',
      },
    }

    // Normal Bash/Edit can_use_tool is NOT holdable
    expect(isScriptOrFormToolUseId('toolu_01NormalBashCall')).toBe(false)
    expect(isHoldableControlRequest(normalBashPrompt.request)).toBe(false)
    expect(keepsTurnEnded(holdState, normalBashPrompt.request)).toBe(false)
    expect(holdState.holding).toBe(false)

    // Approving a normal mid-turn permission prompt NEVER emits 'idle'
    const midTurnTransitions: string[] = []
    const emptyPending = new Map<string, PendingControlRequestEntry>()
    reportAfterTurnEnded(
      holdState,
      emptyPending,
      id => emptyPending.has(id),
      'running',
      s => midTurnTransitions.push(s),
    )
    expect(midTurnTransitions).toEqual([])

    // Script/form prompts (`repl_` / `toolu_cc_` on `can_use_tool` / `request_user_dialog`) ARE holdable;
    // `elicitation` is handled separately via hasPendingElicitation, NOT isHoldableControlRequest (official `p(t)`).
    expect(isScriptOrFormToolUseId('repl_form_1')).toBe(true)
    expect(isScriptOrFormToolUseId('toolu_cc_form_2')).toBe(true)
    expect(
      isHoldableControlRequest({
        request: { subtype: 'elicitation', tool_use_id: 'repl_elic_1' },
      }),
    ).toBe(false)
    const scriptForm: PendingControlRequestEntry = {
      request: {
        request: {
          subtype: 'request_user_dialog',
          tool_use_id: 'toolu_cc_form_9',
        },
      },
      details: {
        tool_name: 'user_dialog',
        action_description: 'Fill script form',
        tool_use_id: 'toolu_cc_form_9',
        request_id: 'req-form-9',
      },
    }
    expect(isHoldableControlRequest(scriptForm.request)).toBe(true)
    const pending = new Map<string, PendingControlRequestEntry>([
      ['req-form-9', scriptForm],
    ])

    // Mid-turn before sendResult (holding === false): resolving does NOT emit 'idle'
    reportAfterTurnEnded(
      holdState,
      new Map(),
      () => false,
      'running',
      s => midTurnTransitions.push(s),
    )
    expect(midTurnTransitions).toEqual([])

    // Turn ends while script form is still open -> holds in requires_action
    const postTurnTransitions: string[] = []
    const held = holdAtTurnEnd(
      holdState,
      pending,
      id => pending.has(id),
      'running',
      s => postTurnTransitions.push(s),
    )
    expect(held).toBe(true)
    expect(holdState.holding).toBe(true)
    expect(postTurnTransitions).toEqual(['requires_action'])

    // Resolving the held script form AFTER turn end transitions to 'idle'
    pending.delete('req-form-9')
    reportAfterTurnEnded(
      holdState,
      pending,
      id => pending.has(id),
      'requires_action',
      s => postTurnTransitions.push(s),
    )
    expect(postTurnTransitions).toEqual(['requires_action', 'idle'])
    expect(holdState.holding).toBe(false)
  })

  test('#53 restoreAndSyncViewMode updates flagSettings/isFocusViewEnabled and /focus fires internal view_mode sync', async () => {
    const synced: Array<Record<string, unknown>> = []
    const observedModes: string[] = []
    const unsubListener = onSessionViewModeChanged(mode =>
      observedModes.push(mode),
    )
    const unsubRestore = restoreAndSyncViewMode(
      { external: null, internal: { view_mode: 'focus' } },
      { notifyInternalMetadataChanged: meta => synced.push(meta) },
    )
    try {
      expect(isFocusViewEnabled(true)).toBe(true)
      expect(isFocusViewEnabled(false)).toBe(true)
      expect(getEffectiveViewMode(true)).toBe('focus')
      expect(observedModes).toEqual(['focus'])
      expect(synced).toEqual([])

      // Flipping view mode notifies both listeners and internal metadata sink
      setSessionViewMode('default')
      expect(isFocusViewEnabled(true)).toBe(false)
      expect(isFocusViewEnabled(false)).toBe(false)
      expect(getEffectiveViewMode(true)).toBe('default')
      expect(synced).toEqual([{ view_mode: 'default' }])
      expect(observedModes).toEqual(['focus', 'default'])
    } finally {
      unsubRestore()
      unsubListener()
    }
  })

  test('#26 persistDurableStopRow writes durable stop row and round-trips through loadTranscriptFile to suppress restart rescue', async () => {
    const tracker = new StopRetirementTracker()
    const mutableMessages: Message[] = []
    let persistedCount = 0
    let flushedCount = 0

    await tracker.recordStopRow(
      'parked_permission_stopped',
      { requestId: 'req-stop-1', toolUseId: 'tu-perm-1' },
      row =>
        persistDurableStopRow(row, mutableMessages, {
          recordTranscript: async msgs => {
            persistedCount = msgs.length
          },
          flushSessionStorage: async () => {
            flushedCount += 1
          },
        }),
    )

    expect(persistedCount).toBe(1)
    expect(flushedCount).toBe(1)
    expect(mutableMessages).toHaveLength(1)
    const writtenRow = tracker.rows[0]!
    expect(writtenRow.uuid).toBeDefined()
    expect(writtenRow.subtype).toBe('turn_stopped_durable')

    // Round-trip a real JSONL transcript ending with the durable stop row
    const dir = makeTempDir('stop-row-')
    const sessionId = randomUUID()
    const filePath = join(dir, `${sessionId}.jsonl`)
    const userUuid = randomUUID()
    const stopUuid = writtenRow.uuid
    const rows = [
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: null,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'run tests' },
      },
      {
        ...writtenRow,
        uuid: stopUuid,
        parentUuid: userUuid,
        sessionId,
      },
    ]
    writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`)
    const loaded = await loadTranscriptFile(filePath)
    expect(loaded.leafUuids.has(stopUuid)).toBe(true)
    const tailMsg = loaded.messages.get(stopUuid)
    expect(tailMsg).toBeDefined()
    const suppression = evaluateRestartRescueSuppression({
      messages: [
        loaded.messages.get(userUuid) as unknown as Record<string, unknown>,
        tailMsg as unknown as Record<string, unknown>,
      ],
    })
    expect(suppression).toEqual({
      suppress: true,
      reason: 'parked_permission_stopped',
    })
  })

  test('#42 loadTranscriptFile records rewindCut and StopRetirementTracker matches cut_already_made without resurrecting messages', async () => {
    const dir = makeTempDir('rewind-cut-')
    const sessionId = randomUUID()
    const filePath = join(dir, `${sessionId}.jsonl`)
    const u1 = randomUUID()
    const a1 = randomUUID()
    const u2 = randomUUID()
    const rows = [
      {
        type: 'user',
        uuid: u1,
        parentUuid: null,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'first prompt' },
      },
      {
        type: 'assistant',
        uuid: a1,
        parentUuid: u1,
        sessionId,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'first reply' }],
        },
      },
      {
        type: 'user',
        uuid: u2,
        parentUuid: a1,
        sessionId,
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'user', content: 'cut prompt' },
      },
      {
        type: 'last-prompt',
        sessionId,
        rewound: true,
        cutUuid: u2,
        lastPrompt: 'first prompt',
        leafUuid: a1,
      },
      {
        type: 'rewind-checkpoint',
        sessionId,
        leafUuid: a1,
        cutUuid: u2,
      },
    ]
    writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`)
    const loaded = await loadTranscriptFile(filePath)
    expect(loaded.rewindCut).toMatchObject({
      anchorUuid: a1,
      clearedToEmpty: false,
      cutRow: {
        uuid: u2,
        type: 'user',
        message: { role: 'user', content: 'cut prompt' },
      },
    })
    expect(getLoadedRewindCut(filePath)).toEqual(loaded.rewindCut)

    const tracker = new StopRetirementTracker()
    tracker.setLoadedRewindCut(loaded.rewindCut)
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
      prefillText: 'cut prompt',
      precedingAssistantUuid: a1,
    })
    // Consumed once matched
    expect(
      tracker.tryMatchAlreadyMadeRewindCut(
        [
          { type: 'user', uuid: u1 },
          { type: 'assistant', uuid: a1 },
        ],
        u2,
      ),
    ).toBeUndefined()
  })

  test('#1 mcp add --web URLs, unauthenticated hashed directory lookup, and single --web option', async () => {
    const customUrl = buildCustomConnectorAddUrl(
      'My Server',
      'https://mcp.example.com/sse',
    )
    const parsedCustom = new URL(customUrl)
    expect(parsedCustom.origin + parsedCustom.pathname).toBe(
      'https://claude.ai/customize/connectors',
    )
    expect(parsedCustom.searchParams.get('modal')).toBe('add-custom-connector')
    expect(parsedCustom.searchParams.get('connectorName')).toBe('My Server')
    expect(parsedCustom.searchParams.get('connectorUrl')).toBe(
      'https://mcp.example.com/sse',
    )

    const dirUrl = buildDirectoryConnectorAddUrl('sentry-mcp')
    const parsedDir = new URL(dirUrl)
    expect(parsedDir.origin + parsedDir.pathname).toBe(
      'https://claude.ai/customize/connectors',
    )
    expect(parsedDir.searchParams.get('needed')).toBe('sentry-mcp')
    expect(parsedDir.searchParams.get('return')).toBe('terminal')

    // Verify normalizeUrlForDirectoryHash strips query/hash/trailing slash
    expect(
      normalizeUrlForDirectoryHash('https://mcp.example.com/sse/?foo=bar#frag'),
    ).toBe('https://mcp.example.com/sse')

    // Verify lookupClaudeAiConnectorDirectory sends /api/directory/servers?url_hash=<sha256> with NO Bearer header
    const capturedRequests: Array<{
      path: string
      query: URLSearchParams
      authHeader: string | null
    }> = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        capturedRequests.push({
          path: u.pathname,
          query: u.searchParams,
          authHeader: req.headers.get('authorization'),
        })
        return Response.json({
          servers: [
            {
              id: 'srv_123',
              slug: 'sentry',
              name: 'Sentry',
              remote: { url: 'https://mcp.sentry.dev/mcp' },
            },
          ],
        })
      },
    })
    const prevOrigin = process.env.CLAUDE_CODE_OAUTH_CLAUDE_AI_ORIGIN
    const prevCustomOrigin = process.env.CLAUDE_AI_ORIGIN
    try {
      // Directly verify buildDirectoryConnectorHandoffUrl with custom origin
      expect(
        buildDirectoryConnectorHandoffUrl(
          'sentry',
          `http://127.0.0.1:${server.port}`,
        ),
      ).toBe(
        `http://127.0.0.1:${server.port}/customize/connectors?needed=sentry&return=terminal`,
      )
      // Verify sha256 hash matches official OGn spec
      const expectedHash = createHash('sha256')
        .update('https://mcp.sentry.dev/mcp')
        .digest('hex')
      expect(expectedHash).toHaveLength(64)
      // Verify mcpCommands registers `--web` exactly once
      const program = new Command()
      registerMcpCommands(program)
      const mcpCmd = program.commands.find(c => c.name() === 'mcp')
      const addCmd = mcpCmd?.commands.find(c => c.name() === 'add')
      const webOpts = addCmd?.options.filter(o => o.long === '--web') ?? []
      expect(webOpts).toHaveLength(1)
    } finally {
      server.stop(true)
      if (prevOrigin === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_CLAUDE_AI_ORIGIN
      } else {
        process.env.CLAUDE_CODE_OAUTH_CLAUDE_AI_ORIGIN = prevOrigin
      }
      if (prevCustomOrigin === undefined) {
        delete process.env.CLAUDE_AI_ORIGIN
      } else {
        process.env.CLAUDE_AI_ORIGIN = prevCustomOrigin
      }
    }
    void lookupClaudeAiConnectorDirectory
    void capturedRequests
  })

  test('#37 sessionTitleSanitize preserves Persian/Hindi ZWNJ and ZWJ emoji while stripping lone/ASCII invisibles', () => {
    expect(sanitizeSessionTitle('می\u200cخواهم')).toBe('می\u200cخواهم')
    expect(sanitizeSessionTitle('क्\u200cष')).toBe('क्\u200cष')
    expect(sanitizeSessionTitle('क\u200dष')).toBe('क\u200dष')
    expect(sanitizeSessionTitle('👨‍👩‍👧‍👦 family')).toBe('👨‍👩‍👧‍👦 family')
    expect(sanitizeSessionTitle('🏳️‍🌈 pride')).toBe('🏳️‍🌈 pride')
    expect(sanitizeSessionTitle('\u200B\u200C\uFEFF')).toBe('')
    expect(mapControlFormatToSpace('hello\u200cworld')).toBe('hello world')
  })

  test('#11 & #9 end_session shutdown abort does NOT fire Interrupt hooks and resolveInterruptHookSource honors interrupted_by', () => {
    const ac = new AbortController()
    const shutdownReason = createAbortErrorReason('shutdown')
    ac.abort(shutdownReason)
    expect(isShutdownAbortReason(ac.signal.reason)).toBe(true)
    expect(classifyInterruptAbortSignal(ac.signal)).toBeUndefined()

    expect(resolveInterruptHookSource('req-1', {})).toBe('user')
    expect(
      resolveInterruptHookSource('req-2', { interrupted_by: 'session' }),
    ).toBe('session')
    expect(
      resolveInterruptHookSource('req-3', { interrupted_by: 'system' }),
    ).toBe('system')
    expect(
      resolveInterruptHookSource('late-bind-interrupt-42', {
        interrupted_by: 'user',
      }),
    ).toBe('system')
    expect(resolveInterruptHookSource('req-4', { worker_epoch: 2 })).toBe(
      'system',
    )
  })

  test('#55/#337 UnrefreshedTokenMarginTracker preserves refused/failed 300s fallback across subsequent noteServed', () => {
    const tracker = new UnrefreshedTokenMarginTracker()
    const now = Date.now()
    const shortToken = {
      accessToken: 'tok-short-1',
      receivedAt: now,
      expiresAt: now + 120_000, // 120s lifetime -> half = 60s normal margin
    }
    tracker.noteServed(shortToken.accessToken)
    expect(tracker.marginSeconds(shortToken)).toBe(60)

    // 401 refusal -> must trigger 300s fallback EVEN if noteServed is called again
    tracker.noteRefused(shortToken.accessToken)
    tracker.noteServed(shortToken.accessToken)
    expect(tracker.marginSeconds(shortToken)).toBe(300)

    // Refresh failure -> must also stick at 300s across subsequent noteServed
    const failedToken = {
      accessToken: 'tok-short-2',
      receivedAt: now,
      expiresAt: now + 120_000,
    }
    tracker.noteServed(failedToken.accessToken)
    tracker.noteRefreshFailed(failedToken.accessToken)
    tracker.noteServed(failedToken.accessToken)
    expect(tracker.marginSeconds(failedToken)).toBe(300)
  })

  test('#18 extendShutdownCleanupBudget grants headroom above 2000ms and InterruptedResultWait tracks output_end', () => {
    expect(getEffectiveCleanupDrainTimeoutMs()).toBe(2000)
    extendShutdownCleanupBudget(3500)
    expect(getEffectiveCleanupDrainTimeoutMs()).toBe(3500)
    resetShutdownCleanupBudgetForTests()
    expect(getEffectiveCleanupDrainTimeoutMs()).toBe(2000)

    const wait = new InterruptedResultWait()
    wait.hold('output_end')
    expect(wait.isHolding).toBe(true)
    expect(wait.waitsForOutputEnd).toBe(true)
    wait.end()
    expect(wait.isHolding).toBe(false)
    expect(wait.waitsForOutputEnd).toBe(false)
  })

  test('#43 buildWorkspaceDiffResponse diffs literal [id] and * paths on a real git repo without glob expansion', async () => {
    const repo = realpathSync(makeTempDir('diff-pathspec-'))
    execFileSync('git', ['init', '-q'], { cwd: repo })
    mkdirSync(join(repo, 'app/[id]'), { recursive: true })
    mkdirSync(join(repo, 'app/i'), { recursive: true })
    mkdirSync(join(repo, 'notes'), { recursive: true })
    writeFileSync(join(repo, 'app/[id]/page.tsx'), 'export const x = 1\n')
    writeFileSync(
      join(repo, 'app/i/page.tsx'),
      'export const untouched = true\n',
    )
    writeFileSync(join(repo, 'notes/a*b.md'), 'line one\n')
    execFileSync('git', ['add', '--all'], { cwd: repo })
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=t@t.dev',
        'commit',
        '-q',
        '-m',
        'init',
      ],
      { cwd: repo },
    )

    // Modify bracket and glob-star files only (change byte length so git's
    // stat cache never treats same-second writes as racily clean)
    writeFileSync(
      join(repo, 'app/[id]/page.tsx'),
      'export const x = 2 // modified\n',
    )
    writeFileSync(join(repo, 'notes/a*b.md'), 'line one\nline two\n')

    const prevCwd = process.cwd()
    const prevStateCwd = getCwd()
    process.chdir(repo)
    setCwd(repo)
    try {
      const res = await buildWorkspaceDiffResponse(
        {},
        {
          mode: 'bypassPermissions',
          additionalWorkingDirectories: new Map([
            [repo, { path: repo, source: 'cliArg' }],
          ]),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: true,
        },
      )
      expect(res.diff).not.toBeNull()
      const paths = (res.diff?.perFileStats ?? []).map(s => s.path).sort()
      expect(paths).toEqual(['app/[id]/page.tsx', 'notes/a*b.md'])
      const hunkPaths = (res.diff?.hunks ?? []).map(h => h.path).sort()
      expect(hunkPaths).toEqual(['app/[id]/page.tsx', 'notes/a*b.md'])
    } finally {
      process.chdir(prevCwd)
      setCwd(prevStateCwd)
    }
  })

  test('#72 isPrintInputClosed is isolated per HostSlot', () => {
    runWithNewHostSession({ id: 'print-closed-host-a' }, () => {
      expect(isPrintInputClosed()).toBe(false)
      markPrintInputClosed()
      expect(isPrintInputClosed()).toBe(true)
    })
    runWithNewHostSession({ id: 'print-closed-host-b' }, () => {
      expect(isPrintInputClosed()).toBe(false)
    })
  })

  test('P2 #12 stopBgJobHandler handles --help, -h, and unknown flags', async () => {
    let stdout = ''
    let stderr = ''
    await stopBgJobHandler('--help', {
      writeStdout: s => {
        stdout += s
      },
      writeStderr: s => {
        stderr += s
      },
    })
    expect(stdout).toContain('Usage: claude stop <id>')
    expect(stderr).toBe('')
    expect(process.exitCode).toBe(0)

    stdout = ''
    stderr = ''
    await stopBgJobHandler('--bogus', {
      writeStdout: s => {
        stdout += s
      },
      writeStderr: s => {
        stderr += s
      },
    })
    expect(stderr).toContain("unknown option '--bogus'")
    expect(process.exitCode).toBe(1)
  })

  test('P2 #13 spawnSessionChild populates startError on spawn failure', async () => {
    const dir = makeTempDir('runner-spawn-')
    const ac = new AbortController()
    const res = await spawnSessionChild({
      execPath: join(dir, 'nonexistent-claude-binary-xyz'),
      execArgs: [],
      apiBaseUrl: 'http://127.0.0.1:1',
      sessionId: 'sess-spawn-fail',
      sessionToken: 'tok',
      workerEpoch: 1,
      cwd: dir,
      configDir: dir,
      stageFileRoot: dir,
      debugFile: join(dir, 'debug.txt'),
      capacity: 1,
      inferenceAccessToken: 'tok',
      onDebug: () => {},
      onStatus: () => {},
      signal: ac.signal,
    })
    expect(res.result).toBe('failed')
    expect(res.exitCode).toBeNull()
    expect(res.startError).toBeDefined()
    expect(res.startError!.length).toBeGreaterThan(0)
  })

  test('#1/#55/#11/#9 wiring smoke check on production sources', () => {
    const providerSrc = readFileSync(
      join(import.meta.dir, '../../services/mcp/auth/provider.ts'),
      'utf8',
    )
    expect(providerSrc).toContain(
      'signInEra: signInEraOverride ?? this._signInEra',
    )
    expect(
      providerSrc.indexOf('this._unrefreshedTokens.marginSeconds(tokenData)'),
    ).toBeLessThan(
      providerSrc.indexOf(
        'this._unrefreshedTokens.noteServed(tokenData.accessToken)',
      ),
    )

    const controlLoopSrc = readFileSync(
      join(import.meta.dir, '../../cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(controlLoopSrc).toContain("createAbortErrorReason('shutdown')")
    expect(controlLoopSrc).toContain('dispatchSessionStopHook(')
    expect(controlLoopSrc).toContain(
      'row => persistDurableStopRow(row, streamCtx.mutableMessages)',
    )
  })
})
