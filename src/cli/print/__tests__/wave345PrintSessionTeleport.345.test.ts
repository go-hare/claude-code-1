import { describe, expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { shouldSpareBackgroundAgentOnEsc } from '../../../bridge/remoteInterruptHandling.js'
import {
  AGENT_CALL_INTERRUPTED_RECOVERY_MESSAGE,
  buildConversationChain,
  synthesizeInterruptedCallRecovery,
  TOOL_CALL_INTERRUPTED_RECOVERY_MESSAGE,
  unfinishedCallsOfResponse,
} from '../../../utils/sessionStorage/transcriptChain.js'
import { walkChainBeforeParse } from '../../../utils/sessionStorage/transcriptLoader.js'
import {
  resetTranscriptWriteFailureWarningForTests,
  warnTranscriptWriteFailureInPrint,
} from '../../../utils/sessionStorage/transcriptWriter.js'
import type { TranscriptMessage } from '../../../types/logs.js'
import type { Message } from '../../../types/message.js'
import {
  filterForeignBackgroundShellStoppedNotices,
  shouldSuppressPrintTaskNotificationCommand,
} from '../streamingSession.js'
import { extractTeleportSessionId } from '../../../utils/teleport/api.js'
import {
  formatSafeguardModelFallbackEvent,
  PrintTextResults,
  resolveBuiltInCommandErrorResult,
  serializePrintWireMessage,
} from '../outputFormatting.js'
import {
  filesPlacedByNameRead,
  hydrateResumedReadFileStateForUnchangedFiles,
} from '../sessionBootstrap.js'
import {
  CloudUsageLimitNotificationGuard,
  noteControlResponseUnreadAtParkEnd,
  PermissionModePinTracker,
  reportCcrPendingActionLate,
  SendNowAndDrainLatch,
  StopRetirementTracker,
} from '../wave337PrintRuntime.js'

describe('Wave 2C (2.1.339–2.1.345) Print, Headless, SessionStorage & Teleport', () => {
  test('#37 & #45 Stop all tasks latches wasLastTurnStopped and prevents notifications/retries from starting a new reply', () => {
    const tracker = new StopRetirementTracker()
    const guard = new CloudUsageLimitNotificationGuard()

    expect(tracker.isStopAllLatched).toBe(false)
    tracker.markStopAll()
    expect(tracker.isStopAllLatched).toBe(true)
    expect(tracker.wasLastTurnStopped).toBe(true)

    // Even when NOT at usage limit, wasLastTurnStopped suppresses background/task notifications (#45)
    expect(
      guard.repeatsUsageLimitAlert({
        mode: 'task-notification',
        wasLastTurnStopped: tracker.wasLastTurnStopped,
      }),
    ).toBe(true)

    // Fresh human prompt clears stop-all latch
    tracker.clearStopAllOnNewHumanTurn()
    expect(tracker.isStopAllLatched).toBe(false)
    expect(tracker.wasLastTurnStopped).toBe(false)
  })

  test('#126 warnTranscriptWriteFailureInPrint writes visible stderr warning in claude -p mode', () => {
    resetTranscriptWriteFailureWarningForTests()
    const stderrLines: string[] = []
    const emitted = warnTranscriptWriteFailureInPrint(
      'recordTranscript',
      new Error('ENOSPC: no space left on device'),
      {
        filePath: '/tmp/session.jsonl',
        isPrintMode: true,
        writeStderr: s => stderrLines.push(s),
      },
    )
    expect(emitted).toBe(true)
    expect(stderrLines).toHaveLength(1)
    expect(stderrLines[0]).toContain('Could not save session transcript')
    expect(stderrLines[0]).toContain('ENOSPC')
    // Deduplicated after first warning unless forceEmit is set
    expect(
      warnTranscriptWriteFailureInPrint(
        'recordTranscript',
        new Error('ENOSPC'),
        {
          isPrintMode: true,
          writeStderr: s => stderrLines.push(s),
        },
      ),
    ).toBe(false)
    expect(stderrLines).toHaveLength(1)
  })

  test('#131 unfinishedCallsOfResponse & buildConversationChain synthesize interrupted tool/agent recovery messages without dropping messages', () => {
    const u1 = randomUUID()
    const a1 = randomUUID()
    const u2 = randomUUID()
    const a2 = randomUUID()
    const baseMeta = {
      isSidechain: false,
      userType: 'external' as const,
      cwd: '/tmp',
      sessionId: 'sess-131',
      version: '2.1.345',
      timestamp: '2026-12-11T00:00:00.000Z',
    }
    const rowU1 = {
      ...baseMeta,
      type: 'user',
      uuid: u1,
      parentUuid: null,
      message: { role: 'user', content: 'run bash and agent' },
    } as unknown as TranscriptMessage
    const rowA1 = {
      ...baseMeta,
      type: 'assistant',
      uuid: a1,
      parentUuid: u1,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu-bash',
            name: 'Bash',
            input: { command: 'ls' },
          },
          {
            type: 'tool_use',
            id: 'tu-agent',
            name: 'Agent',
            input: { prompt: 'check' },
          },
        ],
      },
    } as unknown as TranscriptMessage
    const rowU2 = {
      ...baseMeta,
      type: 'user',
      uuid: u2,
      parentUuid: a1,
      message: { role: 'user', content: 'are you still there?' },
    } as unknown as TranscriptMessage
    const rowA2 = {
      ...baseMeta,
      type: 'assistant',
      uuid: a2,
      parentUuid: u2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'yes!' }] },
    } as unknown as TranscriptMessage

    const map = new Map<UUID, TranscriptMessage>([
      [u1, rowU1],
      [a1, rowA1],
      [u2, rowU2],
      [a2, rowA2],
    ])
    const unfinished = unfinishedCallsOfResponse([rowU1, rowA1, rowU2, rowA2])
    expect(unfinished.map(c => c.toolUseId)).toEqual(['tu-bash', 'tu-agent'])
    expect(unfinished[0]?.isAgent).toBe(false)
    expect(unfinished[1]?.isAgent).toBe(true)

    const chain = buildConversationChain(map, rowA2)
    // Preceding (u1, a1) and trailing (u2, a2) messages are ALL preserved plus synthetic recovery row
    expect(chain.some(m => m.uuid === u1)).toBe(true)
    expect(chain.some(m => m.uuid === u2)).toBe(true)
    expect(chain.some(m => m.uuid === a2)).toBe(true)
    const recoveryRow = chain.find(
      m => m.type === 'user' && m.uuid !== u1 && m.uuid !== u2,
    )
    expect(recoveryRow).toBeDefined()
    const blocks = (
      recoveryRow as {
        message: { content: Array<{ tool_use_id: string; content: string }> }
      }
    ).message.content
    expect(blocks.find(b => b.tool_use_id === 'tu-bash')?.content).toBe(
      TOOL_CALL_INTERRUPTED_RECOVERY_MESSAGE,
    )
    expect(blocks.find(b => b.tool_use_id === 'tu-agent')?.content).toBe(
      AGENT_CALL_INTERRUPTED_RECOVERY_MESSAGE,
    )

    // Trailing unfinished calls also recover when includeTrailing is requested
    const trailingRecovered = synthesizeInterruptedCallRecovery(
      [rowU1, rowA1],
      {
        includeTrailing: true,
      },
    )
    expect(trailingRecovered).toHaveLength(3)
  })

  test('#147 & #319 Esc in cloud sessions spares independent background agents but ALWAYS kills commands moved to background by Send now', () => {
    // Cloud Esc spares independent background agent
    expect(
      shouldSpareBackgroundAgentOnEsc({
        isCloudOrRemote: true,
        isStopAll: false,
        isBackgroundAgent: true,
        wasBackgroundedBySendNow: false,
      }),
    ).toBe(true)
    // Stop all tasks kills background agents too
    expect(
      shouldSpareBackgroundAgentOnEsc({
        isCloudOrRemote: true,
        isStopAll: true,
        isBackgroundAgent: true,
      }),
    ).toBe(false)
    // #319: command backgrounded by "Send now" is NEVER spared by Esc/Stop
    expect(
      shouldSpareBackgroundAgentOnEsc({
        isCloudOrRemote: true,
        isStopAll: false,
        isBackgroundAgent: true,
        wasBackgroundedBySendNow: true,
      }),
    ).toBe(false)

    const latch = new SendNowAndDrainLatch()
    latch.beginTurn()
    latch.markSendNowCut()
    latch.trackSendNowBackgroundedTask('shell-task-42')
    expect(latch.hasSendNowBackgroundedTasks()).toBe(true)
    expect(latch.consumeSendNowBackgroundedTasks()).toEqual(['shell-task-42'])
    expect(latch.hasSendNowBackgroundedTasks()).toBe(false)
  })

  test('#210 walkChainBeforeParse preserves earlier messages with reordered JSON keys & hydrateResumedReadFileState refreshes unchanged files', () => {
    const id1 = randomUUID()
    const id2 = randomUUID()
    const id3 = randomUUID()
    const ts = '2026-12-11T00:00:00.000Z'
    // Row 1 and Row 2 have "type" BEFORE "parentUuid" (non-standard key order!)
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: id1,
        timestamp: ts,
        parentUuid: null,
        message: { role: 'user', content: 'first prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: id2,
        timestamp: ts,
        parentUuid: id1,
        message: { role: 'assistant', content: 'first reply' },
      }),
      // Row 3 uses standard parentUuid-first order
      `{"parentUuid":"${id2}","type":"user","uuid":"${id3}","timestamp":"${ts}","message":{"role":"user","content":"second prompt"}}`,
    ]
    const inputBuf = Buffer.from(`${lines.join('\n')}\n`, 'utf8')
    const walked = walkChainBeforeParse(inputBuf).toString('utf8')
    expect(walked).toContain(id1)
    expect(walked).toContain(id2)
    expect(walked).toContain(id3)

    // Hydrate readFileState for unchanged file whose mtime drifted forward on resume
    const stateMap = new Map<string, { content: string; timestamp: number }>([
      ['/repo/unchanged.ts', { content: 'const x = 1\n', timestamp: 1000 }],
      ['/repo/modified.ts', { content: 'const y = 1\n', timestamp: 1000 }],
    ])
    const hydrated = hydrateResumedReadFileStateForUnchangedFiles(stateMap, {
      statMtimeMs: () => 5000,
      readFileUtf8: p =>
        p === '/repo/unchanged.ts' ? 'const x = 1\n' : 'const y = 2\n',
    })
    expect(hydrated).toEqual(['/repo/unchanged.ts'])
    expect(stateMap.get('/repo/unchanged.ts')?.timestamp).toBe(5000)
    expect(stateMap.get('/repo/modified.ts')?.timestamp).toBe(1000)
    expect(filesPlacedByNameRead().has('/repo/unchanged.ts')).toBe(true)
    expect(filesPlacedByNameRead().has('/repo/modified.ts')).toBe(false)
  })

  test('#211 claude -p prints built-in command error instead of blank line', () => {
    const rawResult = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '',
    }
    const fixed = resolveBuiltInCommandErrorResult(
      rawResult,
      'Error compacting conversation: nothing to compact',
    )
    expect(fixed.is_error).toBe(true)
    expect(fixed.result).toBe(
      'Error compacting conversation: nothing to compact',
    )
    expect(fixed.errors).toEqual([
      'Error compacting conversation: nothing to compact',
    ])

    const out: string[] = []
    const printer = new PrintTextResults(
      {},
      s => out.push(s),
      () => false,
    )
    printer.printAtExit({
      type: 'result',
      subtype: 'success',
      result: '',
      errors: ['Error compacting conversation: nothing to compact'],
    } as unknown as import('../outputFormatting.js').PrintTextResultMessage)
    expect(out.join('')).toContain(
      'Error compacting conversation: nothing to compact',
    )
    expect(out.join('')).not.toBe('\n')
  })

  test('#226 extractTeleportSessionId extracts session IDs from full claude.ai/code links', () => {
    expect(
      extractTeleportSessionId('https://claude.ai/code/session_01ABCdef12345'),
    ).toBe('session_01ABCdef12345')
    expect(
      extractTeleportSessionId(
        'https://claude.ai/code/session_01XYZ987?utm_source=app#top',
      ),
    ).toBe('session_01XYZ987')
    expect(
      extractTeleportSessionId('https://claude.ai/code/cse_01QWERTY/'),
    ).toBe('cse_01QWERTY')
    expect(extractTeleportSessionId('session_01DIRECT')).toBe(
      'session_01DIRECT',
    )
  })

  test('#228 & #336 PermissionModePinTracker protects user-chosen mode & late pending action telemetry works', () => {
    const pin = new PermissionModePinTracker()
    pin.pinUserChosenMode('acceptEdits')
    expect(pin.startupModePinned).toBe(true)
    expect(
      pin.shouldRejectStaleModeOverwrite('default', 'worker_metadata'),
    ).toBe(true)
    expect(pin.shouldRejectStaleModeOverwrite('default', 'default')).toBe(true)
    expect(pin.shouldRejectStaleModeOverwrite('plan', 'user')).toBe(false)

    // Ensure telemetry helpers execute cleanly without throwing
    reportCcrPendingActionLate({
      requestId: 'req-late',
      toolName: 'Bash',
      waitMs: 500,
    })
    noteControlResponseUnreadAtParkEnd({
      requestId: 'req-park',
      toolUseId: 'tu-1',
    })

    const fallbackEvent = formatSafeguardModelFallbackEvent({
      subtype: 'model_consent_fallback',
      originalModel: 'claude-opus-4-6',
      fallbackModel: 'claude-sonnet-4-6',
      safeguardFallbackByCategory: 'safety',
      sessionId: 'sess-1',
      uuid: randomUUID(),
    })
    expect(fallbackEvent.subtype).toBe('model_consent_fallback')
  })

  test('Wave 1 -> 2C hookups (#38, #214, #321) are wired in real production files', () => {
    const diffSrc = readFileSync(
      join(import.meta.dir, '../../../bridge/buildWorkspaceDiffResponse.ts'),
      'utf8',
    )
    const streamingSrc = readFileSync(
      join(import.meta.dir, '../streamingSession.ts'),
      'utf8',
    )
    const controlPlaneSrc = readFileSync(
      join(import.meta.dir, '../../headless/HeadlessControlPlane.ts'),
      'utf8',
    )
    const turnRunnerSrc = readFileSync(
      join(import.meta.dir, '../turnRunner.ts'),
      'utf8',
    )
    expect(diffSrc).toContain('resolveWorktreeBaseBranchForDiff')
    expect(streamingSrc).toContain('ensureWorktreeCwdPreservedAfterRewind')
    expect(streamingSrc).toContain(
      'shouldSuppressForeignBackgroundShellStoppedNotice',
    )
    expect(controlPlaneSrc).toContain('ensureWorktreeCwdPreservedAfterRewind')
    expect(turnRunnerSrc).toContain('waitForTurnHandoffWithBound')
  })

  test('#144 streaming print suppresses foreign background shell stopped notices in side chats and forks', () => {
    const foreignTaskStatus = {
      type: 'attachment',
      uuid: randomUUID(),
      attachment: {
        type: 'task_status',
        taskId: 'parent-shell-1',
        taskType: 'local_bash',
        status: 'killed',
        description: 'dev server',
      },
    } as unknown as Message
    const ownTaskStatus = {
      type: 'attachment',
      uuid: randomUUID(),
      attachment: {
        type: 'task_status',
        taskId: 'own-shell-2',
        taskType: 'local_bash',
        status: 'killed',
        description: 'local lint',
      },
    } as unknown as Message
    const completedTaskStatus = {
      type: 'attachment',
      uuid: randomUUID(),
      attachment: {
        type: 'task_status',
        taskId: 'parent-shell-3',
        taskType: 'local_bash',
        status: 'completed',
        description: 'build',
      },
    } as unknown as Message
    const foreignNotifXml = `<task-notification>\n<task-id>parent-shell-1</task-id>\n<status>killed</status>\n<summary>Background command "dev server" was stopped</summary>\n</task-notification>`
    const foreignNotifMsg = {
      type: 'user',
      uuid: randomUUID(),
      message: { role: 'user', content: foreignNotifXml },
    } as unknown as Message

    // Forked session suppresses foreign stopped shell attachment + XML, keeps own + completed
    const filteredFork = filterForeignBackgroundShellStoppedNotices(
      [foreignTaskStatus, ownTaskStatus, completedTaskStatus, foreignNotifMsg],
      {
        isForkedSession: true,
        ownedTaskIds: new Set(['own-shell-2']),
        env: {},
      },
    )
    expect(filteredFork).toEqual([ownTaskStatus, completedTaskStatus])

    // Side chat env suppresses foreign stopped shell XML command
    expect(
      shouldSuppressPrintTaskNotificationCommand(foreignNotifXml, {
        ownedTaskIds: new Set(['own-shell-2']),
        env: { CLAUDE_CODE_SIDE_CHAT: '1' },
      }),
    ).toBe(true)

    // Own task is NOT suppressed even in side chat
    expect(
      shouldSuppressPrintTaskNotificationCommand(
        foreignNotifXml.replace('parent-shell-1', 'own-shell-2'),
        {
          ownedTaskIds: new Set(['own-shell-2']),
          env: { CLAUDE_CODE_SIDE_CHAT: '1' },
        },
      ),
    ).toBe(false)

    // Normal session (neither fork nor side chat) does NOT suppress
    expect(
      shouldSuppressPrintTaskNotificationCommand(foreignNotifXml, {
        ownedTaskIds: new Set(),
        env: {},
      }),
    ).toBe(false)
  })

  test('All print/headless Wave 2C runtime helpers (#210, #228, #236, #336) are wired into production callers', () => {
    // Behavioral check: serializePrintWireMessage formats safeguard model fallback frames
    const serialized = serializePrintWireMessage({
      type: 'system',
      subtype: 'model_consent_fallback',
      originalModel: 'claude-opus-4-6',
      fallbackModel: 'claude-sonnet-4-6',
      safeguardFallbackByCategory: 'cyber',
      reason: 'safeguard_fallback',
      sessionId: 'sess-wire',
      uuid: 'uuid-wire-1',
    }) as Record<string, unknown>
    expect(serialized.original_model).toBe('claude-opus-4-6')
    expect(serialized.fallback_model).toBe('claude-sonnet-4-6')
    expect(serialized.safeguard_fallback_by_category).toBe('cyber')
    expect(serialized.session_id).toBe('sess-wire')

    const turnDrainSrc = readFileSync(
      join(import.meta.dir, '../turnDrain.ts'),
      'utf8',
    )
    const streamingSrc = readFileSync(
      join(import.meta.dir, '../streamingSession.ts'),
      'utf8',
    )
    const controlPlaneSrc = readFileSync(
      join(import.meta.dir, '../../headless/HeadlessControlPlane.ts'),
      'utf8',
    )
    const controlLoopSrc = readFileSync(
      join(import.meta.dir, '../controlLoop.ts'),
      'utf8',
    )
    expect(turnDrainSrc).toContain('formatSafeguardModelFallbackEvent')
    expect(streamingSrc).toContain('filesPlacedByNameRead')
    expect(controlPlaneSrc).toContain('PermissionModePinTracker')
    expect(controlPlaneSrc).not.toContain('private _startupModePinned')
    expect(controlPlaneSrc).toContain('noteControlResponseUnreadAtParkEnd')
    expect(controlPlaneSrc).toContain('reportCcrPendingActionLate')
    expect(controlLoopSrc).toContain('shouldRejectStalePermissionMode')
    expect(controlLoopSrc).toContain('reportParkedPendingActionStatus')
    expect(controlLoopSrc).toContain('deferSessionStartHooksForRewind')
    expect(controlLoopSrc).toContain('mergeTypedAnswerIfOpen')
    expect(controlPlaneSrc).toContain('RemoteQuestionCardAnswerMerger')
    expect(controlPlaneSrc).toContain('lockedEffortLevel')
  })

  test('#2/#3/#251 transcript session-owner stamping, hydration, and print-mode mismatch check', async () => {
    const { mkdtempSync, rmSync } = await import('fs')
    const { tmpdir } = await import('os')
    const { randomUUID } = await import('crypto')
    const { saveSessionOwner } = await import(
      '../../../utils/sessionStorage/transcriptWriter.js'
    )
    const {
      clearLoadedSessionOwnerForTests,
      getLoadedSessionOwner,
      loadTranscriptFile,
    } = await import('../../../utils/sessionStorage/transcriptLoader.js')
    const { enforcePrintSessionOwnerMatch } = await import(
      '../sessionBootstrap.js'
    )

    const dir = mkdtempSync(join(tmpdir(), 'cc-owner-345-'))
    try {
      const sid = randomUUID()
      const filePath = join(dir, `${sid}.jsonl`)
      const ownerA = {
        authKind: 'claudeai' as const,
        accountUuid: 'acct-aaa',
        accountEmail: 'a@example.com',
        organizationUuid: 'org-111',
      }
      const ownerB = {
        authKind: 'claudeai' as const,
        accountUuid: 'acct-bbb',
        accountEmail: 'b@example.com',
        organizationUuid: 'org-222',
      }
      saveSessionOwner(sid, ownerA, filePath)
      const loaded = await loadTranscriptFile(filePath)
      expect(loaded.sessionOwners.get(sid)).toEqual(ownerA)
      expect(getLoadedSessionOwner(sid)).toEqual(ownerA)

      // Matching owner is allowed
      const matchRes = enforcePrintSessionOwnerMatch({
        sessionId: sid,
        transcriptPath: filePath,
        currentOwner: ownerA,
      })
      expect(matchRes.allowed).toBe(true)
      expect(matchRes.sessionOwner).toEqual(ownerA)

      // Mismatched owner is allowed with --allow-account-switch or --fork-session
      expect(
        enforcePrintSessionOwnerMatch({
          sessionId: sid,
          transcriptPath: filePath,
          currentOwner: ownerB,
          allowAccountSwitch: true,
        }).allowed,
      ).toBe(true)
      expect(
        enforcePrintSessionOwnerMatch({
          sessionId: sid,
          transcriptPath: filePath,
          currentOwner: ownerB,
          forkSession: true,
        }).allowed,
      ).toBe(true)
    } finally {
      clearLoadedSessionOwnerForTests()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#16 ensureProjectDirSync/Async catches ENAMETOOLONG and falls back to <=143-byte dir', async () => {
    const { mkdtempSync, existsSync, rmSync } = await import('fs')
    const { tmpdir } = await import('os')
    const {
      ensureProjectDirAsync,
      ensureProjectDirSync,
      resetEncryptedHomeFallbackForTests,
    } = await import('../../../utils/sessionStoragePortable.js')

    const base = mkdtempSync(join(tmpdir(), 'cc-enametoolong-345-'))
    try {
      const longSlug = `-${'very-long-encrypted-home-segment-'.repeat(6)}project`
      expect(Buffer.byteLength(longSlug, 'utf8')).toBeGreaterThan(143)
      const target = join(base, longSlug)

      const createdSync = ensureProjectDirSync(
        target,
        { recursive: true, mode: 0o700 },
        ((p: string, opts?: unknown) => {
          if (p === target) {
            throw Object.assign(new Error('name too long'), {
              code: 'ENAMETOOLONG',
            })
          }
          const { mkdirSync } = require('fs') as typeof import('fs')
          return mkdirSync(p, opts as Parameters<typeof mkdirSync>[1])
        }) as unknown as typeof import('fs').mkdirSync,
      )
      expect(createdSync).not.toBe(target)
      expect(
        Buffer.byteLength(createdSync.split('/').pop() ?? '', 'utf8'),
      ).toBeLessThanOrEqual(143)
      expect(existsSync(createdSync)).toBe(true)

      resetEncryptedHomeFallbackForTests()
      const createdAsync = await ensureProjectDirAsync(
        target,
        { recursive: true, mode: 0o700 },
        (async (p: string, opts?: unknown) => {
          if (p === target) {
            throw Object.assign(new Error('name too long'), {
              code: 'ENAMETOOLONG',
            })
          }
          const { mkdir } =
            require('fs/promises') as typeof import('fs/promises')
          return mkdir(p, opts as Parameters<typeof mkdir>[1])
        }) as unknown as typeof import('fs/promises').mkdir,
      )
      expect(createdAsync).toBe(createdSync)
    } finally {
      resetEncryptedHomeFallbackForTests()
      rmSync(base, { recursive: true, force: true })
    }
  })

  test('#2/#3/#251 loadMessagesFromJsonlPath hydrates sessionOwner and enforcePrintSessionOwnerMatch supports CLAUDE_CODE_RESUME_SESSION_OWNER_JSON', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('fs')
    const { tmpdir } = await import('os')
    const { randomUUID } = await import('crypto')
    const { loadMessagesFromJsonlPath } = await import(
      '../../../utils/conversationRecovery.js'
    )
    const { clearLoadedSessionOwnerForTests } = await import(
      '../../../utils/sessionStorage/transcriptLoader.js'
    )
    const { enforcePrintSessionOwnerMatch } = await import(
      '../sessionBootstrap.js'
    )

    const dir = mkdtempSync(join(tmpdir(), 'cc-jsonl-owner-345-'))
    try {
      const sid = randomUUID()
      const msgUuid = randomUUID()
      const filePath = join(dir, `${sid}.jsonl`)
      const ownerA = {
        authKind: 'claudeai' as const,
        accountUuid: 'acct-jsonl-1',
        accountEmail: 'jsonl@example.com',
        organizationUuid: 'org-jsonl-1',
      }
      const ownerB = {
        authKind: 'apiKey' as const,
        workspaceName: 'Console Org',
      }
      const lines = [
        JSON.stringify({
          type: 'user',
          uuid: msgUuid,
          parentUuid: null,
          sessionId: sid,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: 'hello' },
        }),
        JSON.stringify({
          type: 'session-owner',
          sessionId: sid,
          sessionOwner: ownerA,
        }),
      ]
      writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')

      const loaded = await loadMessagesFromJsonlPath(filePath)
      expect(loaded.sessionId).toBe(sid)
      expect(loaded.sessionOwner).toEqual(ownerA)

      // Env fallback when no hydrated/cached owner is present
      clearLoadedSessionOwnerForTests()
      const envRes = enforcePrintSessionOwnerMatch({
        sessionId: randomUUID(),
        currentOwner: ownerB,
        allowAccountSwitch: true,
        env: {
          CLAUDE_CODE_RESUME_SESSION_OWNER_JSON: JSON.stringify(ownerA),
        },
      })
      expect(envRes.allowed).toBe(true)
      expect(envRes.sessionOwner).toEqual(ownerA)
      expect(envRes.switchedToOwner).toEqual(ownerB)
    } finally {
      clearLoadedSessionOwnerForTests()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#308 applyPrintGatewayResumedSessionModel preserves gateway model on -p resume behind ANTHROPIC_BASE_URL', async () => {
    const { getMainLoopModelOverride, setMainLoopModelOverride } = await import(
      '../../../bootstrap/state.js'
    )
    const { applyPrintGatewayResumedSessionModel } = await import(
      '../sessionBootstrap.js'
    )

    const prevOverride = getMainLoopModelOverride()
    try {
      setMainLoopModelOverride(undefined)
      let state = {
        mainLoopModel: 'claude-sonnet-4-6',
      } as unknown as import('../../../state/AppStateStore.js').AppState
      const setAppState = (
        f: (
          prev: import('../../../state/AppStateStore.js').AppState,
        ) => import('../../../state/AppStateStore.js').AppState,
      ) => {
        state = f(state)
      }

      const preserved = applyPrintGatewayResumedSessionModel(
        {
          sessionModel: 'corp-gateway/claude-sonnet-custom',
          messages: [],
        },
        setAppState,
        { ANTHROPIC_BASE_URL: 'https://gateway.internal.example.com' },
      )
      expect(preserved).toBe('corp-gateway/claude-sonnet-custom')
      expect(state.mainLoopModel).toBe('corp-gateway/claude-sonnet-custom')
      expect(getMainLoopModelOverride()).toBe(
        'corp-gateway/claude-sonnet-custom',
      )

      // Does not override when explicit --model override is already set
      setMainLoopModelOverride('explicit-model')
      const skipped = applyPrintGatewayResumedSessionModel(
        {
          sessionModel: 'corp-gateway/other-model',
          messages: [],
        },
        setAppState,
        { ANTHROPIC_BASE_URL: 'https://gateway.internal.example.com' },
      )
      expect(skipped).toBeUndefined()
      expect(getMainLoopModelOverride()).toBe('explicit-model')
    } finally {
      setMainLoopModelOverride(prevOverride)
    }
  })

  test('#308 sessionBootstrap runs applyPrintGatewayResumedSessionModel strictly after restoreSessionStateFromLog so refusal-fallback hydration cannot overwrite preserved gateway model', async () => {
    const { getMainLoopModelOverride, setMainLoopModelOverride } = await import(
      '../../../bootstrap/state.js'
    )
    const { restoreSessionStateFromLog } = await import(
      '../../../utils/sessionRestore.js'
    )
    const { applyPrintGatewayResumedSessionModel } = await import(
      '../sessionBootstrap.js'
    )

    const bootstrapSrc = readFileSync(
      join(import.meta.dir, '../sessionBootstrap.ts'),
      'utf8',
    )
    const restoreMatches = [
      ...bootstrapSrc.matchAll(
        /restoreSessionStateFromLog\(result, setAppState\)/g,
      ),
    ]
    const applyMatches = [
      ...bootstrapSrc.matchAll(
        /applyPrintGatewayResumedSessionModel\(result, setAppState\)/g,
      ),
    ]
    expect(restoreMatches).toHaveLength(2)
    expect(applyMatches).toHaveLength(2)
    expect(applyMatches[0]!.index!).toBeGreaterThan(restoreMatches[0]!.index!)
    expect(applyMatches[1]!.index!).toBeGreaterThan(restoreMatches[1]!.index!)

    // Behavioral check: even when refusal-fallback hydration runs in restoreSessionStateFromLog,
    // applying gateway resumed model afterward preserves the recorded gateway model.
    const prevOverride = getMainLoopModelOverride()
    try {
      setMainLoopModelOverride(undefined)
      const { getDefaultAppState } = await import(
        '../../../state/AppStateStore.js'
      )
      let state = getDefaultAppState()
      const setAppState = (
        f: (
          prev: import('../../../state/AppStateStore.js').AppState,
        ) => import('../../../state/AppStateStore.js').AppState,
      ) => {
        state = f(state)
      }
      const resumed = {
        messages: [
          {
            type: 'system',
            subtype: 'model_fallback',
            originalModel: 'claude-opus-4-6',
            fallbackModel: 'claude-sonnet-4-6',
            uuid: 'sys-fb-1',
            timestamp: new Date().toISOString(),
          },
          {
            type: 'assistant',
            uuid: 'asst-gw-1',
            message: {
              role: 'assistant',
              model: 'corp-gateway/claude-opus-custom',
              content: [{ type: 'text', text: 'ok' }],
            },
          },
        ],
        sessionModel: 'corp-gateway/claude-opus-custom',
      } as unknown as Parameters<typeof restoreSessionStateFromLog>[0]

      restoreSessionStateFromLog(resumed, setAppState)
      const preserved = applyPrintGatewayResumedSessionModel(
        resumed as {
          sessionModel?: string | null
          messages?: import('../../../types/message.js').Message[]
        },
        setAppState,
        { ANTHROPIC_BASE_URL: 'https://gateway.internal.example.com' },
      )
      expect(preserved).toBe('corp-gateway/claude-opus-custom')
      expect(state.mainLoopModel).toBe('corp-gateway/claude-opus-custom')
      expect(getMainLoopModelOverride()).toBe('corp-gateway/claude-opus-custom')
    } finally {
      setMainLoopModelOverride(prevOverride)
    }
  })

  test('#39 headless RC bridge onInboundMessage merges partial card answers recorded via control_response', async () => {
    const { HeadlessControlPlane } = await import(
      '../../headless/HeadlessControlPlane.js'
    )
    const { mergeInboundBridgeTypedAnswer } = await import(
      '../remoteAndSessionControlHandlers.js'
    )

    const controlPlane = new HeadlessControlPlane({
      output: { enqueue: () => {} } as never,
      getAppState: () => ({}) as never,
      setAppState: () => {},
    })

    // 1. Outgoing AskUserQuestion prompt observed
    controlPlane.observeOutgoingControlRequest({
      type: 'control_request',
      request_id: 'ask-rc-39',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-39',
        input: {
          questions: [
            { question: 'framework' },
            { question: 'styling' },
            { question: 'extra' },
          ],
        },
      } as never,
    })

    // 2. Partial card answers arrive via control_response with keepsOpenAsk=true
    controlPlane.observeControlResponse({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'ask-rc-39',
        response: {
          keepsOpenAsk: true,
          remoteBrowserCardAnswers: {
            framework: 'React',
            styling: 'Tailwind',
          },
        },
      },
    } as never)

    // 3. User types final answer over Remote Control -> merged with partial card answers
    const mergedText = mergeInboundBridgeTypedAnswer(
      controlPlane,
      'Use Vite too',
    )
    expect(mergedText).toContain('framework: React')
    expect(mergedText).toContain('styling: Tailwind')
    expect(mergedText).toContain('Use Vite too')

    // Also supports ContentBlockParam[] while preserving non-text blocks
    controlPlane.observeOutgoingControlRequest({
      type: 'control_request',
      request_id: 'ask-rc-39-blocks',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-39b',
        input: { questions: [{ question: 'db' }, { question: 'notes' }] },
      } as never,
    })
    controlPlane.observeControlResponse({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'ask-rc-39-blocks',
        response: {
          typeInstead: true,
          remoteBrowserCardAnswers: { db: 'Postgres' },
        },
      },
    } as never)
    const mergedBlocks = mergeInboundBridgeTypedAnswer(controlPlane, [
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'abc' },
      },
      { type: 'text', text: 'Enable pgvector' },
    ])
    expect(mergedBlocks[0]!.type).toBe('image')
    expect((mergedBlocks[1] as { text: string }).text).toContain('db: Postgres')
    expect((mergedBlocks[1] as { text: string }).text).toContain(
      'Enable pgvector',
    )

    // Verify remoteAndSessionControlHandlers.ts wires mergeInboundBridgeTypedAnswer inside onInboundMessage
    const handlerSrc = readFileSync(
      join(import.meta.dir, '../remoteAndSessionControlHandlers.ts'),
      'utf8',
    )
    expect(handlerSrc).toContain(
      'mergeInboundBridgeTypedAnswer(\n                streamCtx.controlPlane,\n                content,',
    )
  })

  test('#141b print rewind passes keptMessages/removedMessages so Turn 2+ rewind does not re-queue SessionStart hooks', async () => {
    const {
      consumeOverdueSessionStartHooks,
      recordCapturedSessionStartResult,
      resetDeferredSessionStartHooksForTests,
    } = await import('../../../utils/hooks/hookSessionAndPromptEvents.js')
    const { deferSessionStartHooksForRewind } = await import(
      '../remoteAndSessionControlHandlers.js'
    )

    resetDeferredSessionStartHooksForTests()
    try {
      const sid = 'sess-print-rewind-141b'
      const sessionStartMsg = {
        type: 'attachment',
        uuid: 'ss-uuid-1',
        attachment: {
          type: 'hook_additional_context',
          hookEvent: 'SessionStart',
        },
      } as unknown as import('../../../types/message.js').Message
      recordCapturedSessionStartResult(sid, {
        message: sessionStartMsg,
      } as never)

      const turn1User = {
        type: 'user',
        uuid: 'u-turn-1',
        message: { role: 'user', content: 'turn 1' },
      } as unknown as import('../../../types/message.js').Message
      const turn2User = {
        type: 'user',
        uuid: 'u-turn-2',
        message: { role: 'user', content: 'turn 2' },
      } as unknown as import('../../../types/message.js').Message

      // Turn 2+ rewind keeps SessionStart message -> MUST NOT re-queue SessionStart hooks
      deferSessionStartHooksForRewind(sid, {
        keptMessages: [sessionStartMsg, turn1User],
        removedMessages: [turn2User],
      })
      expect(consumeOverdueSessionStartHooks(sid)).toEqual([])

      // Rewinding past SessionStart (removing ss-uuid-1) DOES re-queue SessionStart hooks
      deferSessionStartHooksForRewind(sid, {
        keptMessages: [],
        removedMessages: [sessionStartMsg, turn1User],
      })
      expect(consumeOverdueSessionStartHooks(sid)).toHaveLength(1)

      // Verify controlLoop.ts passes keptMessages & removedMessages
      const controlLoopSrc = readFileSync(
        join(import.meta.dir, '../controlLoop.ts'),
        'utf8',
      )
      expect(controlLoopSrc).toContain(
        'keptMessages: streamCtx.mutableMessages',
      )
      expect(controlLoopSrc).toContain('removedMessages: removed')
    } finally {
      resetDeferredSessionStartHooksForTests()
    }
  })
})
