import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { clearAutoMemPathCache, getAutoMemPath } from '../../memdir/paths.js'
import {
  getOriginalCwd,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from '../../bootstrap/state.js'
import { asAgentId, asSessionId } from '../../types/ids.js'
import type { TranscriptMessage } from '../../types/logs.js'
import { createUserMessage } from '../messages.js'
import {
  getSessionInfoImpl,
  getSessionMessagesImpl,
  listSessionsImpl,
} from '../listSessionsImpl.js'
import {
  clearAgentTranscriptSubdir,
  getAgentTranscriptPath,
  getMainSessionObserverPointerPath,
  isSafeAgentId,
  sessionIdExists,
  setAgentTranscriptSubdir,
} from '../sessionPaths.js'
import { createSessionHost } from '../sessionHost.js'
import { createRootSession, runWithSession } from '../sessionRoot.js'
import {
  canonicalizePath,
  findProjectDirs,
  getProjectDir,
  getProjectsDir,
  isSafeSessionId,
  MAX_SANITIZED_LENGTH,
  readTranscriptForLoad,
  resolveSessionFilePath,
  sanitizePath,
  sanitizePathLegacyWyhash,
  sanitizePathRaw,
} from '../sessionStoragePortable.js'
import {
  applySnipRemovals,
  buildConversationChain,
  CheckpointReachTracker,
  hasLeafCheckpointInTranscriptFile,
} from '../sessionStorage/transcriptChain.js'
import {
  appendEntryToFile,
  iterateTranscriptFileLines,
} from '../sessionStorage/fsHelpers.js'
import {
  getActiveProjectSessionFile,
  isNotChainParent,
  markTornTailForNextAppend,
  registerTornTailHook,
} from '../sessionStorage/sessionState.js'
import {
  compactTranscriptFileAtomic,
  defaultTranscriptGcKeepLine,
} from '../sessionStorage/transcriptGc.js'
import { loadSessionFile } from '../sessionStorage/transcriptLoader.js'
import {
  clearBridgeSession,
  clearSessionMessagesCache,
  clearSessionMetadata,
  fetchLogs,
  flushSessionStorage,
  getLastSessionLog,
  getProject,
  getResumeHeadPath,
  getSessionMessages,
  getSessionMessagesCache,
  getTranscriptPathForSession,
  hydrateFromCCRv2InternalEvents,
  loadAllLogsFromSessionFile,
  loadFullLog,
  loadSameRepoMessageLogs,
  loadTranscriptFile,
  loadTranscriptFromFile,
  parseResumeHead,
  planResumeHeadForTranscript,
  recordSidechainTranscript,
  recordTranscript,
  removeTranscriptMessage,
  resetProjectForTesting,
  RESUME_HEAD_RULES,
  RESUME_HEAD_WINDOW_BYTES,
  saveCustomTitle,
  saveExplicitClearCheckpoint,
  serializeResumeHead,
  setInternalEventReader,
  streamTranscriptFileLowMemory,
  writeCCRTip,
  writeCustomTitleSidecar,
  writeResumeHeadFile,
} from '../sessionStorage.js'

const tempDirs: string[] = []
let origConfigDir: string | undefined
let origTestEnablePersistence: string | undefined
let origCwd: string

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  origConfigDir = process.env.CLAUDE_CONFIG_DIR
  origTestEnablePersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
  process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
  origCwd = getOriginalCwd()
})

afterEach(() => {
  clearSessionMessagesCache()
  clearSessionMetadata()
  resetProjectForTesting()
  registerTornTailHook(undefined)
  setOriginalCwd(origCwd)
  if (origConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = origConfigDir
  }
  if (origTestEnablePersistence === undefined) {
    delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
  } else {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = origTestEnablePersistence
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Auditor D — C1: sessionId validation and path containment', () => {
  test('isSafeSessionId rejects traversal, separators, NUL, dots, empty, and Windows reserved names', () => {
    expect(isSafeSessionId(randomUUID())).toBe(true)
    expect(isSafeSessionId('session-abc_123')).toBe(true)

    for (const bad of [
      '',
      '.',
      '..',
      '../secret',
      '../../etc/passwd',
      '..\\secret',
      'a/b',
      'a\\b',
      'abc\0def',
      '-leading-dash',
      'has space',
      'has.dot',
      'CON',
      'nul',
      'COM1',
      'a'.repeat(200),
      null,
      undefined,
      123,
    ]) {
      expect(isSafeSessionId(bad)).toBe(false)
    }
  })

  test('resolveSessionFilePath, getSessionInfoImpl, and getSessionMessagesImpl block traversal and external symlinks', async () => {
    const root = makeTempDir('auditor-d-c1-')
    const configDir = join(root, 'config')
    const projectPath = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(projectPath, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    // Create an external secret .jsonl outside projects/
    const externalFile = join(root, 'secret.jsonl')
    const secretLine = JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: 'secret',
      cwd: projectPath,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'TOP_SECRET_DATA' },
    })
    writeFileSync(externalFile, `${secretLine}\n`, 'utf8')

    const canonProject = await canonicalizePath(projectPath)
    const projectDir = getProjectDir(canonProject)
    mkdirSync(projectDir, { recursive: true })

    // Traversal payloads attempting to reach ../../secret.jsonl
    for (const traversal of [
      '../../../secret',
      '../../secret',
      '../secret',
      '..\\..\\secret',
      'sub/../../secret',
      'secret\0',
    ]) {
      expect(
        await resolveSessionFilePath(traversal, projectPath),
      ).toBeUndefined()
      expect(await resolveSessionFilePath(traversal)).toBeUndefined()
      expect(await getSessionInfoImpl(traversal, projectPath)).toBeNull()
      expect(await getSessionMessagesImpl(traversal, projectPath)).toBeNull()
    }

    // Symlink inside projectDir pointing to external secret.jsonl must also be blocked
    const symlinkSid = randomUUID()
    symlinkSync(externalFile, join(projectDir, `${symlinkSid}.jsonl`))
    expect(
      await resolveSessionFilePath(symlinkSid, projectPath),
    ).toBeUndefined()
    expect(await resolveSessionFilePath(symlinkSid)).toBeUndefined()
    expect(await getSessionInfoImpl(symlinkSid, projectPath)).toBeNull()
    expect(await getSessionMessagesImpl(symlinkSid, projectPath)).toBeNull()

    // Valid regular file inside projectDir succeeds
    const validSid = randomUUID()
    writeFileSync(
      join(projectDir, `${validSid}.jsonl`),
      `${secretLine}\n`,
      'utf8',
    )
    const resolved = await resolveSessionFilePath(validSid, projectPath)
    expect(resolved).toBeDefined()
    expect(resolved?.filePath).toBe(join(projectDir, `${validSid}.jsonl`))
    const msgs = await getSessionMessagesImpl(validSid, projectPath)
    expect(msgs?.length).toBe(1)
  })
})

describe('Auditor D — C2: remote agentId validation and subagent path containment', () => {
  test('isSafeAgentId and getAgentTranscriptPath reject traversal and unsafe agentIds', () => {
    expect(isSafeAgentId('sub-1')).toBe(true)
    expect(isSafeAgentId('a1234567890abcdef')).toBe(true)
    expect(isSafeAgentId('worker@my-team')).toBe(true)
    expect(isSafeAgentId('researcher@my.project')).toBe(true)

    for (const bad of [
      '',
      '.',
      '..',
      '../escape',
      '../../outside',
      'a/b',
      'a\\b',
      'bad\0id',
      '.leading-dot',
      'trailing-dot.',
      'foo..bar',
      '-flag',
      'CON',
      'CON.txt',
      'nul.1',
    ]) {
      expect(isSafeAgentId(bad)).toBe(false)
      expect(() => getAgentTranscriptPath(asAgentId(bad))).toThrow()
    }

    expect(() => setAgentTranscriptSubdir('valid-agent', '../escape')).toThrow()
    expect(() => setAgentTranscriptSubdir('valid-agent', 'a\\b')).toThrow()
  })

  test('hydrateFromCCRv2InternalEvents rejects traversal agentIds and symlinked subagents dir while hydrating safe agents', async () => {
    const root = makeTempDir('auditor-d-c2-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    const outsideDir = join(root, 'outside')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID()
    const victimFile = join(outsideDir, 'agent-pwned.jsonl')
    writeFileSync(victimFile, '{"original":true}\n', 'utf8')

    const host = createSessionHost()
    const session = createRootSession({
      host,
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      setInternalEventReader(
        async () => ({
          events: [
            {
              event_id: 'fg-1',
              payload: {
                type: 'user',
                uuid: randomUUID(),
                parentUuid: null,
                sessionId: sid,
                timestamp: '2026-01-01T00:00:00.000Z',
                message: { role: 'user', content: 'hello' },
              },
            },
          ],
        }),
        async () => ({
          events: [
            {
              session_agent_id: '../../../../../outside/pwned',
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid,
                message: { role: 'user', content: 'evil' },
              },
            },
            {
              agent_id: '..\\..\\evil',
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid,
                message: { role: 'user', content: 'evil2' },
              },
            },
            {
              session_agent_id: 'safe-agent-1',
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid,
                message: { role: 'user', content: 'legit subagent' },
              },
            },
          ],
        }),
      )

      const ok = await hydrateFromCCRv2InternalEvents(sid, null, false, false)
      expect(ok).toBe(true)

      // External file was NOT touched
      expect(readFileSync(victimFile, 'utf8')).toBe('{"original":true}\n')
      // Safe subagent WAS hydrated inside subagents/
      const safePath = getAgentTranscriptPath(asAgentId('safe-agent-1'))
      expect(existsSync(safePath)).toBe(true)
      expect(readFileSync(safePath, 'utf8')).toContain('legit subagent')
    })

    // Also test symlinked subagents/ dir is refused
    const sid2 = randomUUID()
    const session2 = createRootSession({
      host: createSessionHost(),
      id: sid2,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })
    await runWithSession(session2, async () => {
      const projDir = getProjectDir(workDir)
      const sessDir = join(projDir, sid2)
      mkdirSync(sessDir, { recursive: true })
      symlinkSync(outsideDir, join(sessDir, 'subagents'))
      setInternalEventReader(
        async () => ({
          events: [
            {
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid2,
                message: { role: 'user', content: 'hi' },
              },
            },
          ],
        }),
        async () => ({
          events: [
            {
              session_agent_id: 'escaped-via-symlink',
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid2,
                message: { role: 'user', content: 'should not escape' },
              },
            },
          ],
        }),
      )
      await hydrateFromCCRv2InternalEvents(sid2, null, false, false)
      expect(
        existsSync(join(outsideDir, 'agent-escaped-via-symlink.jsonl')),
      ).toBe(false)
    })
  })
})

describe('Auditor D — H1: resume-head pre-compact blind spot + METADATA_TYPE_MARKERS', () => {
  test('preserves metadata inside [boundaryOffset - 1MiB, boundaryOffset) and all 5 new markers on >5 MB transcripts', async () => {
    const root = makeTempDir('auditor-d-h1-')
    const configDir = join(root, 'config')
    const projDir = join(configDir, 'projects', 'proj-h1')
    mkdirSync(projDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const sid = randomUUID()
    const file = join(projDir, `${sid}.jsonl`)

    // >5 MiB pre-boundary padding so loadTranscriptFile enters the >5MB fast path
    // AND has a full [boundaryOffset - 1MiB, boundaryOffset) region.
    const bigPad = 'p'.repeat(512 * 1024)
    const preRows: string[] = []
    for (let i = 0; i < 11; i++) {
      preRows.push(
        JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: 'user',
          uuid: randomUUID(),
          sessionId: sid,
          timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
          message: { role: 'user', content: bigPad },
        }),
      )
    }
    // Metadata written IMMEDIATELY before compact_boundary (inside the last 1 MiB blind spot!)
    const preBoundaryMetadata = [
      JSON.stringify({
        type: 'custom-title',
        customTitle: 'PreCompact Title In Last 1MiB',
        sessionId: sid,
      }),
      JSON.stringify({
        type: 'history-suppression',
        sessionId: sid,
        cause: 'restored_owner_mismatch',
      }),
      JSON.stringify({
        type: 'relocated',
        sessionId: sid,
        relocatedCwd: '/new/relocated/cwd',
      }),
      JSON.stringify({
        type: 'repl-mode',
        sessionId: sid,
        replMode: true,
      }),
      JSON.stringify({
        type: 'cost-state',
        sessionId: sid,
        totalCostUSD: 1.25,
      }),
      JSON.stringify({
        type: 'content-replacement',
        sessionId: sid,
        replacements: [
          {
            kind: 'tool_result',
            toolUseId: 'tu-1',
            replacement: '[stored]',
          },
        ],
      }),
    ]
    const prefix = `${[...preRows, ...preBoundaryMetadata].join('\n')}\n`
    const boundaryOffset = Buffer.byteLength(prefix, 'utf8')
    expect(boundaryOffset).toBeGreaterThan(5 * 1024 * 1024)

    const cbUuid = randomUUID()
    const postUuid = randomUUID()
    const boundaryLine = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'system',
      subtype: 'compact_boundary',
      uuid: cbUuid,
      sessionId: sid,
      timestamp: '2026-01-01T01:00:00.000Z',
      content: 'Conversation compacted',
    })
    const postLine = JSON.stringify({
      parentUuid: cbUuid,
      isSidechain: false,
      type: 'user',
      uuid: postUuid,
      sessionId: sid,
      timestamp: '2026-01-01T01:00:01.000Z',
      message: { role: 'user', content: 'after compact' },
    })

    writeFileSync(file, `${prefix}${boundaryLine}\n${postLine}\n`, 'utf8')
    const fileSize = statSync(file).size

    // 1. Plan & write resume-head.jsonl and verify rows inside last 1 MiB are indexed
    const planned = await planResumeHeadForTranscript(
      file,
      fileSize,
      boundaryOffset,
    )
    expect(planned).not.toBeNull()
    expect(planned!.rowOffsets.length).toBe(preBoundaryMetadata.length)
    // Verify every metadata row offset sits inside [boundaryOffset - 1MiB, boundaryOffset)
    for (let i = 0; i < planned!.rowOffsets.length; i++) {
      expect(planned!.rowOffsets[i]!).toBeGreaterThan(
        boundaryOffset - RESUME_HEAD_WINDOW_BYTES,
      )
      expect(planned!.rowOffsets[i]! + planned!.rowLengths[i]!).toBeLessThan(
        boundaryOffset,
      )
    }

    const headPath = getResumeHeadPath(file, dirname(dirname(file)))!
    await writeResumeHeadFile(headPath, planned!)

    // 2. Load via resume-head fast path and verify ALL 6 metadata types survive
    const loaded = await loadTranscriptFile(file)
    expect(loaded.customTitles.get(sid as UUID)).toBe(
      'PreCompact Title In Last 1MiB',
    )
    expect(loaded.historySuppressed.has(sid as UUID)).toBe(true)
    expect(loaded.relocatedCwds.get(sid as UUID)).toBe('/new/relocated/cwd')
    expect(loaded.replModes.get(sid as UUID)).toBe(true)
    expect(loaded.costStates.has(sid as UUID)).toBe(true)
    // Official 2.1.352 (#289): pre-boundary content-replacement rows are still
    // indexed in resume-head (verified above), while loadTranscriptFile prunes
    // stale pre-boundary replacements on non-preserved compact_boundary.
    expect(loaded.contentReplacements.get(sid as UUID)).toBeUndefined()

    // 3. Stale rules: 1 resume-head sidecar is rejected as 'other_rules'
    expect(RESUME_HEAD_RULES).toBeGreaterThanOrEqual(2)
    const serialized = serializeResumeHead(planned!)
    const headerEnd = serialized.indexOf(0x0a) + 1
    const bodyObj = JSON.parse(serialized.subarray(headerEnd).toString('utf8'))
    bodyObj.rules = 1
    const v1Body = Buffer.from(`${JSON.stringify(bodyObj)}\n`, 'utf8')
    const { createHash } = await import('crypto')
    const v1Sha = createHash('sha256').update(v1Body).digest('hex')
    const v1Buf = Buffer.concat([
      Buffer.from(`{"sha256":"${v1Sha}"}\n`, 'utf8'),
      v1Body,
    ])
    expect(parseResumeHead(v1Buf)).toBe('other_rules')
  })
})

describe('Auditor D — H2: sessionHistorySuppressed preserved without bridgeSessionId', () => {
  test('survives across loadTranscriptFromFile, loadFullLog, loadAllLogsFromSessionFile, and getLastSessionLog when bridgeSessionId is absent or tombstoned', async () => {
    const root = makeTempDir('auditor-d-h2-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID()
    const projDir = getProjectDir(workDir)
    mkdirSync(projDir, { recursive: true })
    const file = join(projDir, `${sid}.jsonl`)

    const u1 = randomUUID()
    const a1 = randomUUID()
    const lines = [
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: u1,
        sessionId: sid,
        cwd: workDir,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'sensitive prompt' },
      }),
      JSON.stringify({
        parentUuid: u1,
        isSidechain: false,
        type: 'assistant',
        uuid: a1,
        sessionId: sid,
        cwd: workDir,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'reply' }],
        },
      }),
      JSON.stringify({
        type: 'history-suppression',
        sessionId: sid,
        cause: 'restored_owner_mismatch',
      }),
      // Tombstoned bridge-session (clearBridgeSession writes empty string)
      JSON.stringify({
        type: 'bridge-session',
        sessionId: sid,
        bridgeSessionId: '',
        lastSequenceNum: 0,
      }),
    ]
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')

    // clearBridgeSession tombstone leaves bridgeSessionId undefined, yet
    // sessionHistorySuppressed MUST remain true everywhere!
    const fromFile = await loadTranscriptFromFile(file)
    expect(fromFile.bridgeSessionId).toBeUndefined()
    expect(fromFile.sessionHistorySuppressed).toBe(true)

    const fullLog = await loadFullLog({
      date: '2026-01-01T00:00:01.000Z',
      messages: [],
      fullPath: file,
      value: 0,
      created: new Date('2026-01-01T00:00:00.000Z'),
      modified: new Date('2026-01-01T00:00:01.000Z'),
      firstPrompt: 'sensitive prompt',
      messageCount: 0,
      sessionId: sid,
      isSidechain: false,
    })
    expect(fullLog.bridgeSessionId).toBeUndefined()
    expect(fullLog.sessionHistorySuppressed).toBe(true)

    const allLogs = await loadAllLogsFromSessionFile(file)
    expect(allLogs.length).toBe(1)
    expect(allLogs[0]!.bridgeSessionId).toBeUndefined()
    expect(allLogs[0]!.sessionHistorySuppressed).toBe(true)

    const lastLog = await getLastSessionLog(sid as UUID)
    expect(lastLog).not.toBeNull()
    expect(lastLog!.bridgeSessionId).toBeUndefined()
    expect(lastLog!.sessionHistorySuppressed).toBe(true)
    void clearBridgeSession
  })
})

describe('Auditor D — H3: applySnipRemovals breaks parentUuid cycles cleanly', () => {
  test('terminates cleanly on 2-node cycle and self-cycle inside snipped region', () => {
    const uA = randomUUID() as UUID
    const uB = randomUUID() as UUID
    const uSelf = randomUUID() as UUID
    const uSurv1 = randomUUID() as UUID
    const uSurv2 = randomUUID() as UUID
    const uBoundary = randomUUID() as UUID

    const makeRow = (uuid: UUID, parentUuid: UUID | null): TranscriptMessage =>
      ({
        type: 'user',
        uuid,
        parentUuid,
        isSidechain: false,
        sessionId: 'sid',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: uuid },
      }) as unknown as TranscriptMessage

    const messages = new Map<UUID, TranscriptMessage>([
      [uA, makeRow(uA, uB)],
      [uB, makeRow(uB, uA)],
      [uSelf, makeRow(uSelf, uSelf)],
      [uSurv1, makeRow(uSurv1, uA)],
      [uSurv2, makeRow(uSurv2, uSelf)],
      [
        uBoundary,
        {
          type: 'system',
          uuid: uBoundary,
          parentUuid: null,
          isSidechain: false,
          sessionId: 'sid',
          timestamp: '2026-01-01T00:00:01.000Z',
          snipMetadata: { removedUuids: [uA, uB, uSelf] },
        } as unknown as TranscriptMessage,
      ],
    ])

    applySnipRemovals(messages)

    expect(messages.has(uA)).toBe(false)
    expect(messages.has(uB)).toBe(false)
    expect(messages.has(uSelf)).toBe(false)
    expect(messages.get(uSurv1)?.parentUuid).toBeNull()
    expect(messages.get(uSurv2)?.parentUuid).toBeNull()
  })
})

describe('Auditor D — H4: removeMessageByUuid atomic rewrite + exact JSON uuid match', () => {
  test('never deletes a later message quoting targetUuid in its body and preserves concurrent appends', async () => {
    const root = makeTempDir('auditor-d-h4-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID()
    const host = createSessionHost()
    const session = createRootSession({
      host,
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const targetUuid = randomUUID() as UUID
      const quoterUuid = randomUUID() as UUID
      const concurrentUuid = randomUUID() as UUID

      const m1 = createUserMessage({
        content: 'target to remove',
        uuid: targetUuid,
      })
      const m2 = createUserMessage({
        content: `I am quoting {"uuid":"${targetUuid}"} inside my text!`,
        uuid: quoterUuid,
      })
      await recordTranscript([m1, m2])
      await flushSessionStorage()

      const sessionFile = getProject().sessionFile!
      expect(existsSync(sessionFile)).toBe(true)

      // Fire removal concurrently with a new append
      const m3 = createUserMessage({
        content: 'concurrently appended message',
        uuid: concurrentUuid,
      })
      await Promise.all([
        removeTranscriptMessage(targetUuid),
        recordTranscript([m3]),
      ])
      await flushSessionStorage()

      const lines = readFileSync(sessionFile, 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l) as { uuid?: string })
      const uuids = lines.map(l => l.uuid).filter(Boolean)

      // Target deleted; quoter AND concurrent message both preserved!
      expect(uuids).not.toContain(targetUuid)
      expect(uuids).toContain(quoterUuid)
      expect(uuids).toContain(concurrentUuid)
      // No stray .tmp files left behind
      expect(
        readdirSync(dirname(sessionFile)).some(f => f.includes('.tmp.')),
      ).toBe(false)
    })
  })
})

describe('Auditor D — H5: deterministic sanitizePath and cross-hash discovery', () => {
  test('sanitizePath is deterministic (djb2 base36) and all loaders find sessions across legacy sibling hash dirs', async () => {
    const root = makeTempDir('auditor-d-h5-')
    const configDir = join(root, 'config')
    process.env.CLAUDE_CONFIG_DIR = configDir

    // Build a real directory path > 200 chars so sanitizePath hashes it
    const nested = join(
      root,
      'a'.repeat(70),
      'b'.repeat(70),
      'c'.repeat(70),
      'proj',
    )
    mkdirSync(nested, { recursive: true })
    const canonNested = await canonicalizePath(nested)
    expect(sanitizePathRaw(canonNested).length).toBeGreaterThan(
      MAX_SANITIZED_LENGTH,
    )

    // Determinism check: even if globalThis.Bun is hidden, sanitizePath returns identical result
    const exactSlug = sanitizePath(canonNested)
    expect(
      exactSlug.startsWith(
        sanitizePathRaw(canonNested).slice(0, MAX_SANITIZED_LENGTH) + '-',
      ),
    ).toBe(true)

    // Create BOTH exact dir (with session A) AND legacy sibling hash dir (with session B)
    const exactDir = getProjectDir(canonNested)
    const legacyDir = join(
      getProjectsDir(),
      `${sanitizePathRaw(canonNested).slice(0, MAX_SANITIZED_LENGTH)}-legacywyhash`,
    )
    mkdirSync(exactDir, { recursive: true })
    mkdirSync(legacyDir, { recursive: true })

    const sidA = randomUUID() as UUID
    const sidB = randomUUID() as UUID
    const writeSess = (dir: string, sid: UUID, text: string) => {
      const line = JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: randomUUID(),
        sessionId: sid,
        cwd: canonNested,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: text },
      })
      writeFileSync(join(dir, `${sid}.jsonl`), `${line}\n`, 'utf8')
    }
    writeSess(exactDir, sidA, 'session in exact dir')
    writeSess(legacyDir, sidB, 'session in legacy wyhash dir')

    // 1. resolveSessionFilePath finds BOTH A and B even when exact dir exists!
    const resA = await resolveSessionFilePath(sidA, canonNested)
    const resB = await resolveSessionFilePath(sidB, canonNested)
    expect(resA?.filePath).toBe(join(exactDir, `${sidA}.jsonl`))
    expect(resB?.filePath).toBe(join(legacyDir, `${sidB}.jsonl`))

    // 2. listSessionsImpl finds BOTH A and B
    const listed = await listSessionsImpl({
      dir: canonNested,
      includeWorktrees: false,
    })
    expect(listed.map(s => s.sessionId).sort()).toEqual([sidA, sidB].sort())

    // 3. fetchLogs, loadSameRepoMessageLogs (single worktree / non-git), and loadSessionFile find B!
    setOriginalCwd(canonNested)
    switchSession(asSessionId(sidB), null)
    const fetched = await fetchLogs()
    expect(fetched.map(l => l.sessionId).sort()).toEqual([sidA, sidB].sort())

    const sameRepo = await loadSameRepoMessageLogs([canonNested])
    expect(sameRepo.map(l => l.sessionId).sort()).toEqual([sidA, sidB].sort())

    const loadedB = await loadSessionFile(sidB)
    expect(loadedB.messages.size).toBe(1)
  })
})

describe('Auditor D — H6: >5 MB rewind, preservedMessages, parallel TR dedup, and getLastSessionLog', () => {
  test('walkChainBeforeParse respects last-prompt rewind checkpoint on >5 MB transcript and ignores quoted isSidechain:true', async () => {
    const root = makeTempDir('auditor-d-h6-rewind-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()
    const u1 = randomUUID()
    const a1 = randomUUID()
    const uDead = randomUUID()
    const aDead = randomUUID()

    const hugeDead = 'd'.repeat(6 * 1024 * 1024)
    const rows = [
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: u1,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: sid,
        message: { role: 'user', content: 'keep this turn' },
      }),
      JSON.stringify({
        parentUuid: u1,
        isSidechain: false,
        type: 'assistant',
        uuid: a1,
        timestamp: '2026-01-01T00:00:01.000Z',
        sessionId: sid,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: 'quoting "isSidechain":true inside normal reply',
            },
          ],
        },
      }),
      JSON.stringify({
        parentUuid: a1,
        isSidechain: false,
        type: 'user',
        uuid: uDead,
        timestamp: '2026-01-01T00:00:02.000Z',
        sessionId: sid,
        message: { role: 'user', content: hugeDead },
      }),
      JSON.stringify({
        parentUuid: uDead,
        isSidechain: false,
        type: 'assistant',
        uuid: aDead,
        timestamp: '2026-01-01T00:00:03.000Z',
        sessionId: sid,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'discarded branch' }],
        },
      }),
      JSON.stringify({
        type: 'last-prompt',
        sessionId: sid,
        leafUuid: a1,
        explicit: true,
        rewound: true,
        cutUuid: uDead,
      }),
    ]
    writeFileSync(file, `${rows.join('\n')}\n`, 'utf8')

    const loaded = await loadTranscriptFile(file)
    expect(loaded.messages.has(a1 as UUID)).toBe(true)
    expect(loaded.leafUuids.has(a1 as UUID)).toBe(true)
    expect(loaded.leafUuids.has(aDead as UUID)).toBe(false)
  })

  test('readTranscriptForLoad preserves pre-boundary rows for compactMetadata.preservedMessages', async () => {
    const root = makeTempDir('auditor-d-h6-preserved-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()
    const keepUuid = randomUUID()
    const cbUuid = randomUUID()

    const pre = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'user',
      uuid: keepUuid,
      sessionId: sid,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'must be preserved' },
    })
    const boundary = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'system',
      subtype: 'compact_boundary',
      uuid: cbUuid,
      sessionId: sid,
      timestamp: '2026-01-01T00:00:01.000Z',
      content: 'Compacted',
      compactMetadata: {
        preservedMessages: {
          anchorUuid: cbUuid,
          uuids: [keepUuid],
        },
      },
    })
    const content = `${pre}\n${boundary}\n`
    writeFileSync(file, content, 'utf8')

    const scan = await readTranscriptForLoad(file, statSync(file).size)
    expect(scan.hasPreservedSegment).toBe(true)
    expect(scan.postBoundaryBuf.toString('utf8')).toContain(keepUuid)
  })

  test('recoverOrphanedParallelToolResults does not duplicate a multi-tool user row', () => {
    const u0 = randomUUID() as UUID
    const asst1 = randomUUID() as UUID
    const asst2 = randomUUID() as UUID
    const trBoth = randomUUID() as UUID
    const uNext = randomUUID() as UUID

    const messages = new Map<UUID, TranscriptMessage>([
      [
        u0,
        {
          type: 'user',
          uuid: u0,
          parentUuid: null,
          isSidechain: false,
          sessionId: 's',
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: 'run 2 tools' },
        } as unknown as TranscriptMessage,
      ],
      [
        asst1,
        {
          type: 'assistant',
          uuid: asst1,
          parentUuid: u0,
          isSidechain: false,
          sessionId: 's',
          timestamp: '2026-01-01T00:00:01.000Z',
          message: {
            id: 'msg_parallel_1',
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} },
            ],
          },
        } as unknown as TranscriptMessage,
      ],
      [
        asst2,
        {
          type: 'assistant',
          uuid: asst2,
          parentUuid: asst1,
          isSidechain: false,
          sessionId: 's',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: {
            id: 'msg_parallel_1',
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu_2', name: 'Read', input: {} },
            ],
          },
        } as unknown as TranscriptMessage,
      ],
      // Single orphaned user row holding tool_results for BOTH asst1 and asst2
      [
        trBoth,
        {
          type: 'user',
          uuid: trBoth,
          parentUuid: asst1,
          isSidechain: false,
          sessionId: 's',
          timestamp: '2026-01-01T00:00:03.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok1' },
              { type: 'tool_result', tool_use_id: 'tu_2', content: 'ok2' },
            ],
          },
        } as unknown as TranscriptMessage,
      ],
      [
        uNext,
        {
          type: 'user',
          uuid: uNext,
          parentUuid: asst2,
          isSidechain: false,
          sessionId: 's',
          timestamp: '2026-01-01T00:00:04.000Z',
          message: { role: 'user', content: 'follow up' },
        } as unknown as TranscriptMessage,
      ],
    ])

    const chain = buildConversationChain(messages, messages.get(uNext)!)
    const trOccurrences = chain.filter(m => m.uuid === trBoth)
    expect(trOccurrences.length).toBe(1)
  })

  test('getLastSessionLog honors leafUuids and does not revive rewound or cleared turns', async () => {
    const root = makeTempDir('auditor-d-h6-lastlog-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const projDir = getProjectDir(workDir)
    mkdirSync(projDir, { recursive: true })

    // Case 1: rewound transcript
    const sidRewound = randomUUID() as UUID
    const u1 = randomUUID()
    const u2 = randomUUID()
    writeFileSync(
      join(projDir, `${sidRewound}.jsonl`),
      [
        JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: 'user',
          uuid: u1,
          sessionId: sidRewound,
          cwd: workDir,
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: 'turn 1' },
        }),
        JSON.stringify({
          parentUuid: u1,
          isSidechain: false,
          type: 'user',
          uuid: u2,
          sessionId: sidRewound,
          cwd: workDir,
          timestamp: '2026-01-01T00:00:05.000Z',
          message: { role: 'user', content: 'rewound turn 2' },
        }),
        JSON.stringify({
          type: 'last-prompt',
          sessionId: sidRewound,
          leafUuid: u1,
          explicit: true,
          rewound: true,
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const rewoundLog = await getLastSessionLog(sidRewound)
    expect(rewoundLog).not.toBeNull()
    expect(rewoundLog!.messages.map(m => m.uuid)).toEqual([u1])

    // Case 2: explicitly cleared transcript
    const sidCleared = randomUUID() as UUID
    writeFileSync(
      join(projDir, `${sidCleared}.jsonl`),
      [
        JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          type: 'user',
          uuid: randomUUID(),
          sessionId: sidCleared,
          cwd: workDir,
          timestamp: '2026-01-01T00:00:00.000Z',
          message: { role: 'user', content: 'cleared turn' },
        }),
        JSON.stringify({
          type: 'last-prompt',
          sessionId: sidCleared,
          leafUuid: null,
          explicit: true,
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    expect(await getLastSessionLog(sidCleared)).toBeNull()
  })
})

describe('Auditor D — H7: streaming GC/scans, chunk seam boundaries, drain recovery, and sidechain serialization', () => {
  test('readTranscriptForLoad detects parentUuid-first compact_boundary straddling 1 MiB chunk seam', async () => {
    const root = makeTempDir('auditor-d-h7-straddle-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()

    // Place compact_boundary so it starts ~20 bytes BEFORE the 1 MiB chunk boundary
    // and starts with `{"parentUuid":null,...}` (NOT `{"type":"system"`).
    const prePrefix = '{"type":"user","uuid":"u0","pad":"'
    const preSuffix = '"}\n'
    const targetBoundaryStart = 1024 * 1024 - 20
    const padLen =
      targetBoundaryStart -
      Buffer.byteLength(prePrefix, 'utf8') -
      Buffer.byteLength(preSuffix, 'utf8')
    const preLine = `${prePrefix}${'a'.repeat(padLen)}${preSuffix}`
    expect(Buffer.byteLength(preLine, 'utf8')).toBe(targetBoundaryStart)

    const boundaryLine =
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'system',
        subtype: 'compact_boundary',
        uuid: randomUUID(),
        sessionId: sid,
        timestamp: '2026-01-01T00:00:01.000Z',
        content: 'Compacted',
      }) + '\n'
    const postLine =
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: 'post-seam-msg',
        sessionId: sid,
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'user', content: 'after seam' },
      }) + '\n'

    writeFileSync(file, preLine + boundaryLine + postLine, 'utf8')
    const scan = await readTranscriptForLoad(file, statSync(file).size)
    expect(scan.boundaryStartOffset).toBe(targetBoundaryStart)
    expect(scan.postBoundaryBuf.toString('utf8')).toBe(boundaryLine + postLine)
  })

  test('hasLeafCheckpointInTranscriptFile streams cleanly past >64KB lines', async () => {
    const root = makeTempDir('auditor-d-h7-ckpt-')
    const file = join(root, 'big.jsonl')
    const hugeLine = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'x'.repeat(200_000) },
    })
    const ckptLine = JSON.stringify({
      type: 'last-prompt',
      leafUuid: randomUUID(),
      explicit: true,
    })
    writeFileSync(file, `${hugeLine}\n${ckptLine}\n`, 'utf8')
    expect(await hasLeafCheckpointInTranscriptFile(file)).toBe(true)
  })

  test('streamTranscriptFileLowMemory keeps messages quoting attribution-snapshot and prunes pre-compact rows in lowMemoryMode', async () => {
    const root = makeTempDir('auditor-d-h7-lowmem-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()
    const uPre = randomUUID()
    const cb = randomUUID()
    const uPost = randomUUID()

    const lines = [
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: uPre,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'old pre-compact message' },
      }),
      JSON.stringify({
        type: 'custom-title',
        sessionId: sid,
        customTitle: 'LowMem Title',
      }),
      JSON.stringify({
        type: 'attribution-snapshot',
        messageId: randomUUID(),
        snapshot: {},
      }),
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'system',
        subtype: 'compact_boundary',
        uuid: cb,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:01.000Z',
        content: 'Compacted',
      }),
      JSON.stringify({
        parentUuid: cb,
        isSidechain: false,
        type: 'user',
        uuid: uPost,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          role: 'user',
          content: 'discussing "type":"attribution-snapshot" in prompt',
        },
      }),
    ]
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')

    const parsedTypes: string[] = []
    await streamTranscriptFileLowMemory(file, entries => {
      for (const e of entries) parsedTypes.push(e.type)
    })
    expect(parsedTypes).not.toContain('attribution-snapshot')
    expect(parsedTypes.filter(t => t === 'user').length).toBe(2)

    const loaded = await loadTranscriptFile(file, { lowMemoryMode: true })
    expect(loaded.messages.has(uPre as UUID)).toBe(false)
    expect(loaded.messages.has(uPost as UUID)).toBe(true)
    expect(loaded.customTitles.get(sid as UUID)).toBe('LowMem Title')
  })

  test('compactTranscriptFileAtomic streams default GC cleanly and preserves U+2028/U+2029', async () => {
    const root = makeTempDir('auditor-d-h7-gc-')
    const file = join(root, 'transcript.jsonl')
    const sid = randomUUID()
    const uOld = randomUUID()
    const cb = randomUUID()
    const uKeep = randomUUID()
    const rows = [
      JSON.stringify({
        type: 'user',
        uuid: uOld,
        parentUuid: null,
        sessionId: sid,
        message: { role: 'user', content: 'x'.repeat(20_000) },
      }),
      JSON.stringify({ type: 'tombstone', uuid: randomUUID() }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: cb,
        parentUuid: null,
        sessionId: sid,
      }),
      JSON.stringify({
        type: 'user',
        uuid: uKeep,
        parentUuid: cb,
        sessionId: sid,
        message: { role: 'user', content: 'line\u2028sep\u2029kept' },
      }),
    ]
    writeFileSync(file, `${rows.join('\n')}\n`, 'utf8')

    const res = await compactTranscriptFileAtomic(
      file,
      defaultTranscriptGcKeepLine,
    )
    expect(res.compacted).toBe(true)
    const after = readFileSync(file, 'utf8')
    expect(after).toContain(uKeep)
    expect(after).toContain('\u2028')
    expect(after).toContain('\u2029')
    expect(after).not.toContain(uOld)
    expect(after).not.toContain('"type":"tombstone"')
  })

  test('scheduled drain failure resets activeDrain and does not poison subsequent flush()', async () => {
    const root = makeTempDir('auditor-d-h7-drain-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID()
    const session = createRootSession({
      host: createSessionHost(),
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const project = getProject()
      // Point sessionFile at a directory path so fsAppendFile fails with EISDIR!
      const badDir = join(root, 'is-a-directory.jsonl')
      mkdirSync(badDir, { recursive: true })
      project.setSessionFile(badDir)

      await project.appendEntry({
        type: 'user',
        uuid: randomUUID() as UUID,
        parentUuid: null,
        isSidechain: false,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'will fail drain' },
      } as unknown as TranscriptMessage)

      // Wait for scheduled immediate drain (setTimeout(..., 0)) to fire and fail
      await new Promise(r => setTimeout(r, 40))

      // activeDrain MUST have been reset in finally — hasPendingWritesForFile is false
      expect(project.hasPendingWritesForFile(badDir)).toBe(false)

      // Switching to a valid file and flushing MUST succeed cleanly
      const goodFile = join(root, 'good.jsonl')
      project.setSessionFile(goodFile)
      await project.appendEntry({
        type: 'tag',
        tag: 'recovered-after-error',
        sessionId: sid as UUID,
      })
      await project.flush()
      expect(readFileSync(goodFile, 'utf8')).toContain('recovered-after-error')
    })
  })

  test('recordSidechainTranscript serializes concurrent writes for the same agentId without unhandled rejection', async () => {
    const root = makeTempDir('auditor-d-h7-sidechain-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID()
    const session = createRootSession({
      host: createSessionHost(),
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const project = getProject()
      const order: string[] = []
      const origInsert = project.insertMessageChain.bind(project)
      let callNum = 0
      project.insertMessageChain = async (...args) => {
        const myCall = ++callNum
        order.push(`start-${myCall}`)
        if (myCall === 1) {
          await new Promise(r => setTimeout(r, 30))
          order.push(`fail-${myCall}`)
          throw new Error('simulated sidechain failure')
        }
        await origInsert(...args)
        order.push(`end-${myCall}`)
      }

      const m1 = createUserMessage({ content: 'first' })
      const m2 = createUserMessage({ content: 'second' })
      const p1 = recordSidechainTranscript([m1], 'agent-serial-1')
      const p2 = recordSidechainTranscript([m2], 'agent-serial-1')

      await expect(p1).rejects.toThrow('simulated sidechain failure')
      await p2

      // Call 2 MUST NOT start until Call 1 settled!
      expect(order).toEqual(['start-1', 'fail-1', 'start-2', 'end-2'])
    })
  })
})

describe('Auditor D — M3 & L1: diskless guards, atomic sidecars, sync flush, queue overflow, and per-host tornTailHook', () => {
  test('diskless mode blocks FS reads in iterateTranscriptFileLines, loadTranscriptFile, loadSessionFile, and streamTranscriptFileLowMemory', async () => {
    const root = makeTempDir('auditor-d-m3-diskless-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID() as UUID
    const projDir = getProjectDir(workDir)
    mkdirSync(projDir, { recursive: true })
    const file = join(projDir, `${sid}.jsonl`)
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        isSidechain: false,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'on disk' },
      })}\n`,
      'utf8',
    )

    const disklessHost = createSessionHost()
    disklessHost.launchOptions.replaceDiskless(true)
    const disklessSession = createRootSession({
      host: disklessHost,
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(disklessSession, async () => {
      const lines: string[] = []
      for await (const line of iterateTranscriptFileLines(file)) {
        lines.push(line)
      }
      expect(lines).toEqual([])
      expect((await loadTranscriptFile(file)).messages.size).toBe(0)
      expect((await loadSessionFile(sid)).messages.size).toBe(0)
      const streamed = await streamTranscriptFileLowMemory(file, () => {
        throw new Error('must not emit entries in diskless mode')
      })
      expect(streamed).toEqual({ linesParsed: 0, linesSkipped: 0 })
    })
  })

  test('sidecars write atomically with 0o600 mode and saveExplicitClearCheckpoint uses 0o600', async () => {
    const root = makeTempDir('auditor-d-m3-sidecars-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID() as UUID
    const transcriptPath = getTranscriptPathForSession(sid)
    mkdirSync(dirname(transcriptPath), { recursive: true })
    writeFileSync(transcriptPath, '{"type":"user"}\n', 'utf8')

    await writeCCRTip(sid, 'evt-1')
    await writeCustomTitleSidecar(transcriptPath, sid, 'Atomic Title')
    const clearFile = join(root, 'clear-ckpt.jsonl')
    await saveExplicitClearCheckpoint(sid, clearFile)

    const tipPath = transcriptPath.replace(/\.jsonl$/, '.ccr-tip.json')
    const titlePath = join(dirname(transcriptPath), sid, 'custom-title.json')
    expect(existsSync(tipPath)).toBe(true)
    expect(existsSync(titlePath)).toBe(true)
    expect(existsSync(clearFile)).toBe(true)

    if (process.platform !== 'win32') {
      expect(statSync(tipPath).mode & 0o777).toBe(0o600)
      expect(statSync(titlePath).mode & 0o777).toBe(0o600)
      expect(statSync(clearFile).mode & 0o777).toBe(0o600)
    }
    expect(
      readdirSync(dirname(transcriptPath)).some(f => f.includes('.tmp.')),
    ).toBe(false)
    expect(
      readdirSync(join(dirname(transcriptPath), sid)).some(f =>
        f.includes('.tmp.'),
      ),
    ).toBe(false)
    void saveCustomTitle
  })

  test('flushQueuedWritesSync seals torn tail and creates missing parent directory', async () => {
    const root = makeTempDir('auditor-d-m3-syncflush-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID() as UUID
    const session = createRootSession({
      host: createSessionHost(),
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const project = getProject()
      const tornFile = join(root, 'torn.jsonl')
      // Write a torn line WITHOUT trailing newline
      writeFileSync(tornFile, '{"torn":true', 'utf8')
      project.setSessionFile(tornFile)
      project.sealTornTailOnNextAppend(tornFile)

      await project.appendEntry({
        type: 'tag',
        tag: 'after-torn-sync',
        sessionId: sid,
      })
      project.flushQueuedWritesSync()

      const content = readFileSync(tornFile, 'utf8')
      const lines = content.split('\n').filter(Boolean)
      expect(lines[0]).toBe('{"torn":true')
      expect(JSON.parse(lines[1]!).tag).toBe('after-torn-sync')

      // Missing subagents dir is auto-created by flushQueuedWritesSync
      const missingSubagentFile = join(
        root,
        'missing-parent',
        'subagents',
        'agent-a1.jsonl',
      )
      project.setSessionFile(missingSubagentFile)
      await project.appendEntry({
        type: 'tag',
        tag: 'created-dir',
        sessionId: sid,
      })
      project.flushQueuedWritesSync()
      expect(readFileSync(missingSubagentFile, 'utf8')).toContain('created-dir')
    })
  })

  test('writeQueues overflow evicts dropped message UUIDs from sessionMessagesCache and marks them non-chain-parents', async () => {
    const root = makeTempDir('auditor-d-m3-overflow-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(workDir)

    const sid = randomUUID() as UUID
    const session = createRootSession({
      host: createSessionHost(),
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const project = getProject()
      const file = join(root, `${sid}.jsonl`)
      project.setSessionFile(file)
      // Pre-populate message cache for sid
      const msgSet = new Set<UUID>()
      getSessionMessagesCache().set(sid, Promise.resolve(msgSet))

      // Official 2.1.332 (#52): the first prompt-flush entry starts an
      // immediate drain when no drain is active. Append a seed user entry first
      // so activeDrain is in flight, leaving firstUuid queued in writeQueues
      // when the subsequent 1005 entries force overflow.
      await project.appendEntry({
        type: 'user',
        uuid: randomUUID() as UUID,
        parentUuid: null,
        isSidechain: false,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'seed-active-drain' },
      } as unknown as TranscriptMessage)

      const firstUuid = randomUUID() as UUID
      await project.appendEntry({
        type: 'user',
        uuid: firstUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'm0' },
      } as unknown as TranscriptMessage)
      expect(msgSet.has(firstUuid)).toBe(true)

      // Enqueue 1005 entries synchronously (same turn before timer drains) to force overflow
      for (let i = 0; i < 1005; i++) {
        await project.appendEntry({
          type: 'tag',
          tag: `t-${i}`,
          sessionId: sid,
        })
      }
      // Allow microtask .then(set => set.delete) to settle
      await new Promise(r => setTimeout(r, 10))
      expect(isNotChainParent(firstUuid)).toBe(true)
      expect((await getSessionMessages(sid)).has(firstUuid)).toBe(false)
      await project.flush()
    })
  })

  test('L1: registerTornTailHook is isolated per ALS session host', () => {
    const sessionA = createRootSession({
      host: createSessionHost(),
      id: randomUUID(),
      project: { originalCwd: '/tmp/a', projectRoot: '/tmp/a', cwd: '/tmp/a' },
    })
    const sessionB = createRootSession({
      host: createSessionHost(),
      id: randomUUID(),
      project: { originalCwd: '/tmp/b', projectRoot: '/tmp/b', cwd: '/tmp/b' },
    })

    const markedA: string[] = []
    const markedB: string[] = []

    runWithSession(sessionA, () => {
      registerTornTailHook({
        getCurrentSessionFile: () => '/host-a/session.jsonl',
        markTornTail: p => markedA.push(p),
      })
    })
    runWithSession(sessionB, () => {
      registerTornTailHook({
        getCurrentSessionFile: () => '/host-b/session.jsonl',
        markTornTail: p => markedB.push(p),
      })
    })

    expect(runWithSession(sessionA, () => getActiveProjectSessionFile())).toBe(
      '/host-a/session.jsonl',
    )
    expect(runWithSession(sessionB, () => getActiveProjectSessionFile())).toBe(
      '/host-b/session.jsonl',
    )

    runWithSession(sessionA, () =>
      markTornTailForNextAppend('/host-a/session.jsonl'),
    )
    expect(markedA).toEqual(['/host-a/session.jsonl'])
    expect(markedB).toEqual([])
  })
})

describe('Red-Team R4-H3, R4-M1..M4, R4-M6, R4-L3, R4-L5a regressions', () => {
  test('R4-H3: legacy Bun Wyhash long-path auto-memory dir and sessionIdExists are preserved without orphaning', async () => {
    const root = makeTempDir('r4-h3-wyhash-')
    const configDir = join(root, 'config')
    const longProject = join(
      root,
      'x'.repeat(70),
      'y'.repeat(70),
      'z'.repeat(70),
      'repo',
    )
    mkdirSync(configDir, { recursive: true })
    mkdirSync(longProject, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const legacySlug = sanitizePathLegacyWyhash(longProject)
    const primarySlug = sanitizePath(longProject)
    expect(legacySlug).not.toBeNull()
    expect(legacySlug).not.toBe(primarySlug)

    const projectsDir = join(configDir, 'projects')
    const legacyProjectDir = join(projectsDir, legacySlug!)
    const legacyMemDir = join(legacyProjectDir, 'memory')
    mkdirSync(legacyMemDir, { recursive: true })
    writeFileSync(join(legacyMemDir, 'MEMORY.md'), '# Pre-upgrade memory\n')
    const sid = randomUUID()
    writeFileSync(
      join(legacyProjectDir, `${sid}.jsonl`),
      '{"type":"user"}\n',
      'utf8',
    )

    const host = createSessionHost()
    const session = createRootSession({
      host,
      id: sid,
      project: {
        originalCwd: longProject,
        projectRoot: longProject,
        cwd: longProject,
      },
    })
    runWithSession(session, () => {
      setOriginalCwd(longProject)
      setProjectRoot(longProject)
      clearAutoMemPathCache()

      // 1. Pre-upgrade legacy Wyhash memory dir is discovered when primary djb2 dir does not exist
      const resolvedMem = getAutoMemPath()
      expect(resolvedMem).toContain(legacySlug!)
      expect(existsSync(join(resolvedMem, 'MEMORY.md'))).toBe(true)

      // 2. sessionIdExists finds pre-upgrade Wyhash session
      expect(sessionIdExists(sid)).toBe(true)
      expect(sessionIdExists(randomUUID())).toBe(false)

      // 3. Once primary djb2 memory dir exists, primary wins
      const primaryMemDir = join(projectsDir, primarySlug, 'memory')
      mkdirSync(primaryMemDir, { recursive: true })
      clearAutoMemPathCache()
      expect(getAutoMemPath()).toContain(primarySlug)
    })
  })

  test('R4-M1: CheckpointReachTracker.reset() clears all state and resetForLowMemoryStreamFallback clears checkpoint + metadata maps', () => {
    const tracker = new CheckpointReachTracker()
    const u1 = randomUUID() as UUID
    const u2 = randomUUID() as UUID
    tracker.onLastPrompt({
      leafUuid: u1,
      explicit: true,
      rewound: true,
      cutUuid: u2,
    })
    expect(tracker.checkpointLeafUuid).toBe(u1)
    expect(tracker.lastPromptWasRewound).toBe(true)
    expect(tracker.rewindCutUuid).toBe(u2)
    expect(tracker.postRewindRows).toBeDefined()

    tracker.reset()
    expect(tracker.cleared).toBe(false)
    expect(tracker.rewoundClear).toBe(false)
    expect(tracker.checkpointLeafUuid).toBeUndefined()
    expect(tracker.checkpointExplicit).toBe(false)
    expect(tracker.lastPromptWasRewound).toBe(false)
    expect(tracker.rewindCutUuid).toBeUndefined()
    expect(tracker.postRewindRows).toBeUndefined()

    const loaderSrc = readFileSync(
      join(import.meta.dir, '../sessionStorage/transcriptLoader.ts'),
      'utf8',
    )
    const resetIdx = loaderSrc.indexOf('const resetForLowMemoryStreamFallback')
    expect(resetIdx).toBeGreaterThan(-1)
    const body = loaderSrc.slice(resetIdx, resetIdx + 1600)
    expect(body).toContain('checkpoint.reset()')
    expect(body).toContain('goals.clear()')
    expect(body).toContain('historySuppressed.clear()')
    expect(body).toContain('bridgeSessionIds.clear()')
  })

  test('R4-M2: planResumeHeadForTranscript ignores quoted metadata markers in message bodies and accepts reordered top-level metadata', async () => {
    const root = makeTempDir('r4-m2-meta-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()

    // User messages quoting `"type":"mode"` and `"type":"custom-title"` inside content
    const noisyRows = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: randomUUID(),
        sessionId: sid,
        timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        message: {
          role: 'user',
          content: `Discussing {"type":"mode","mode":"fake"} and {"type":"custom-title","customTitle":"fake"} ${'x'.repeat(200_000)}`,
        },
      }),
    )
    // Two genuine metadata rows: one anchored, one with reordered keys
    const genuine1 = JSON.stringify({
      type: 'custom-title',
      customTitle: 'Real Title',
      sessionId: sid,
    })
    const genuine2 = JSON.stringify({
      sessionId: sid,
      type: 'mode',
      mode: 'plan',
    })
    const prefix = `${[...noisyRows, genuine1, genuine2].join('\n')}\n`
    const boundaryOffset = Buffer.byteLength(prefix, 'utf8')
    const cbLine = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'system',
      subtype: 'compact_boundary',
      uuid: randomUUID(),
      sessionId: sid,
      timestamp: '2026-01-01T01:00:00.000Z',
      content: 'Compacted',
    })
    writeFileSync(file, `${prefix}${cbLine}\n`, 'utf8')

    const planned = await planResumeHeadForTranscript(
      file,
      statSync(file).size,
      boundaryOffset,
      { ignoreMinGain: true },
    )
    expect(planned).not.toBeNull()
    // ONLY the 2 genuine metadata rows are indexed (NOT the 12 noisy user messages!)
    expect(planned!.rowOffsets.length).toBe(2)
    expect(planned!.rowLengths.length).toBe(2)
  })

  test('R4-M3: getTranscriptPathForSession, getMainSessionObserverPointerPath, and getAgentTranscriptPath enforce isSafeSessionId', () => {
    for (const badSid of ['../evil', 'a/b', 'bad.dot', 'CON', '']) {
      expect(() => getTranscriptPathForSession(badSid)).toThrow(
        /Invalid sessionId/,
      )
      expect(() => getMainSessionObserverPointerPath(badSid)).toThrow(
        /Invalid sessionId/,
      )
    }
    expect(isSafeAgentId('researcher@my.project')).toBe(true)
    const p = getAgentTranscriptPath(asAgentId('researcher@my.project'))
    expect(p.endsWith('agent-researcher@my.project.jsonl')).toBe(true)
  })

  test('R4-M4: hydrateFromCCRv2InternalEvents refuses symlinked intermediate subagent subdir BEFORE mkdir and refuses symlinked foreground sessionFile', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('r4-m4-hydrate-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    const outsideDir = join(root, 'outside')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    // 1. Multi-level subdir a/b/c where subagents/a is symlink to outsideDir
    const sid1 = randomUUID()
    const host1 = createSessionHost()
    const sess1 = createRootSession({
      host: host1,
      id: sid1,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })
    await runWithSession(sess1, async () => {
      const projDir = getProjectDir(workDir)
      const subagentsRoot = join(projDir, sid1, 'subagents')
      mkdirSync(subagentsRoot, { recursive: true })
      symlinkSync(outsideDir, join(subagentsRoot, 'a'))
      setAgentTranscriptSubdir('deep-agent', 'a/b/c')
      try {
        setInternalEventReader(
          async () => ({
            events: [
              {
                payload: {
                  type: 'user',
                  uuid: randomUUID(),
                  sessionId: sid1,
                  message: { role: 'user', content: 'fg' },
                },
              },
            ],
          }),
          async () => ({
            events: [
              {
                session_agent_id: 'deep-agent',
                payload: {
                  type: 'user',
                  uuid: randomUUID(),
                  sessionId: sid1,
                  message: { role: 'user', content: 'sub' },
                },
              },
            ],
          }),
        )
        await hydrateFromCCRv2InternalEvents(sid1, null, false, false)
        // MUST NOT have created b/c inside outsideDir!
        expect(existsSync(join(outsideDir, 'b'))).toBe(false)
      } finally {
        clearAgentTranscriptSubdir('deep-agent')
      }
    })

    // 2. Foreground sessionFile symlink to outside victim is refused before writing
    const sid2 = randomUUID()
    const victimFg = join(outsideDir, 'fg-victim.jsonl')
    writeFileSync(victimFg, 'DO_NOT_OVERWRITE\n', 'utf8')
    const host2 = createSessionHost()
    const sess2 = createRootSession({
      host: host2,
      id: sid2,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })
    await runWithSession(sess2, async () => {
      const projDir = getProjectDir(workDir)
      mkdirSync(projDir, { recursive: true })
      symlinkSync(victimFg, join(projDir, `${sid2}.jsonl`))
      setInternalEventReader(
        async () => ({
          events: [
            {
              payload: {
                type: 'user',
                uuid: randomUUID(),
                sessionId: sid2,
                message: { role: 'user', content: 'overwrite attempt' },
              },
            },
          ],
        }),
        async () => ({ events: [] }),
      )
      const ok = await hydrateFromCCRv2InternalEvents(sid2, null, false, false)
      expect(ok).toBe(false)
      expect(readFileSync(victimFg, 'utf8')).toBe('DO_NOT_OVERWRITE\n')
    })
  })

  test('R4-M6: walkChainBeforeParse resets pre-compaction checkpointCleared when compact_boundary has type first', async () => {
    const root = makeTempDir('r4-m6-cb-')
    const file = join(root, `${randomUUID()}.jsonl`)
    const sid = randomUUID()
    const cbUuid = randomUUID() as UUID
    const postUuid = randomUUID() as UUID

    // Make file > 512KB so walkChainBeforeParse pre-filter triggers, with an
    // explicit clear checkpoint BEFORE a compact_boundary whose first key is "type"
    const bigPre = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type: 'user',
      uuid: randomUUID(),
      sessionId: sid,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'a'.repeat(600_000) },
    })
    const clearCheckpoint = JSON.stringify({
      type: 'last-prompt',
      leafUuid: null,
      explicit: true,
      sessionId: sid,
    })
    // First key is "type", NOT "parentUuid"!
    const compactBoundaryTypeFirst = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      parentUuid: null,
      isSidechain: false,
      uuid: cbUuid,
      sessionId: sid,
      timestamp: '2026-01-01T01:00:00.000Z',
      content: 'Compacted',
    })
    const postMsg = JSON.stringify({
      parentUuid: cbUuid,
      isSidechain: false,
      type: 'user',
      uuid: postUuid,
      sessionId: sid,
      timestamp: '2026-01-01T01:00:01.000Z',
      message: { role: 'user', content: 'post-compact survivor' },
    })
    writeFileSync(
      file,
      `${[bigPre, clearCheckpoint, compactBoundaryTypeFirst, postMsg].join('\n')}\n`,
      'utf8',
    )

    const loaded = await loadTranscriptFile(file)
    expect(loaded.messages.has(postUuid)).toBe(true)
    expect(loaded.leafUuids.has(postUuid)).toBe(true)
  })

  test('R4-L3: removeMessageByUuid evicts targetUuid from sessionMessagesCache and preserves concurrent sync append', async () => {
    const root = makeTempDir('r4-l3-rm-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const sid = randomUUID() as UUID
    const host = createSessionHost()
    const session = createRootSession({
      host,
      id: sid,
      project: { originalCwd: workDir, projectRoot: workDir, cwd: workDir },
    })

    await runWithSession(session, async () => {
      const targetUuid = randomUUID() as UUID
      const keepUuid = randomUUID() as UUID
      await recordTranscript([
        createUserMessage({ content: 'remove me', uuid: targetUuid }),
        createUserMessage({ content: 'keep me', uuid: keepUuid }),
      ])
      await flushSessionStorage()

      // Populate sessionMessagesCache
      const beforeCached = await getSessionMessages(sid)
      expect(beforeCached.has(targetUuid)).toBe(true)

      const sessionFile = getProject().sessionFile!
      // Interleave a synchronous appendEntryToFile while removal runs
      const rmPromise = removeTranscriptMessage(targetUuid)
      appendEntryToFile(sessionFile, {
        type: 'custom-title',
        customTitle: 'Sync Title Must Survive',
        sessionId: sid,
      })
      await rmPromise
      await flushSessionStorage()
      await new Promise(r => setTimeout(r, 10))

      const raw = readFileSync(sessionFile, 'utf8')
      const parsedLines = raw
        .trim()
        .split('\n')
        .map(
          line => JSON.parse(line) as { uuid?: string; customTitle?: string },
        )
      const uuids = parsedLines.map(l => l.uuid).filter(Boolean)
      expect(uuids).not.toContain(targetUuid)
      expect(uuids).toContain(keepUuid)
      expect(
        parsedLines.some(l => l.customTitle === 'Sync Title Must Survive'),
      ).toBe(true)
      expect((await getSessionMessages(sid)).has(targetUuid)).toBe(false)
    })
  })

  test('R4-L5a: findProjectDirs and listSessionsImpl refuse symlinked exact project dir', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('r4-l5a-sym-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    const externalDir = join(root, 'external-sessions')
    mkdirSync(join(configDir, 'projects'), { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const sid = randomUUID()
    writeFileSync(
      join(externalDir, `${sid}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: sid,
        cwd: workDir,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'escaped session' },
      })}\n`,
      'utf8',
    )

    const canonWork = await canonicalizePath(workDir)
    const exactProjectDir = getProjectDir(canonWork)
    symlinkSync(externalDir, exactProjectDir, 'dir')

    expect(await findProjectDirs(canonWork)).toEqual([])
    const listed = await listSessionsImpl({
      dir: workDir,
      includeWorktrees: false,
    })
    expect(listed).toEqual([])
  })
})
