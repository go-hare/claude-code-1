import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { randomUUID, type UUID } from 'crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getSessionId,
  setOriginalCwd,
  setSessionPersistenceDisabled,
  switchSession,
} from '../../bootstrap/state.js'
import { openAgentsViaLeftArrow } from '../../cli/bg/leftArrowAgents.js'
import {
  checkSessionTranscriptSavedForBackground,
  PERSISTENCE_DISABLED_BACKGROUND_ERROR,
  runExitBackgroundHandoff,
  UNSAVED_SESSION_BACKGROUND_ERROR,
} from '../../components/BackgroundAndExit.js'
import { resolveBgCopyRespawnLaunch } from '../../daemon/bgManager.js'
import {
  filterMidTurnAbsorbableCommands,
  isClearQueuedSlashCommand,
} from '../../query/toolRoundHelpers.js'
import {
  getAgentMemoryDir,
  loadAgentMemoryPrompt,
} from '../../tools/AgentTool/agentMemory.js'
import { EnterWorktreeTool } from '../../tools/EnterWorktreeTool/EnterWorktreeTool.js'
import type { QueuedCommand } from '../../types/textInputTypes.js'
import { asSessionId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import {
  deserializeMessagesWithInterruptDetection,
  SESSION_ENDED_TOOL_RESULT_MESSAGE,
} from '../conversationRecovery.js'
import { getCwd, setCwd } from '../cwd.js'
import {
  evaluateIsolationWorktreePin,
  isHardIsolationPinRefuse,
} from '../isolationWorktreePin.js'
import { createAssistantMessage, createUserMessage } from '../messages.js'
import {
  buildTranscriptGcKeepLineSet,
  flushSessionStorage,
  getTranscriptPath,
  loadTranscriptFile,
  recordContentReplacement,
  recordTranscript,
  resetProjectForTesting,
  restoreSessionMetadata,
} from '../sessionStorage.js'
import {
  CANNOT_ENTER_EXISTING_WORKTREE_NOT_GIT_REPO,
  checkWorktreeForMountedPaths,
  parseMountinfoMountPoints,
  validateEnterExistingWorktreeCwd,
  withWorktreeRepoMutationLock,
  WORKTREE_DELETE_UNVERIFIABLE_ERROR,
  WORKTREE_MOUNTED_FILES_ERROR,
} from '../worktree.js'
import {
  isWorktreeRegistrationRaceError,
  retryOnWorktreeRegistrationRace,
} from '../worktree/gitRefsAndInspection.js'

const temps: string[] = []
const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
const prevShowsCutOff = process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS
const prevTestPersist = process.env.TEST_ENABLE_SESSION_PERSISTENCE

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Test'], {
    cwd: dir,
    stdio: 'ignore',
  })
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

afterEach(() => {
  setSessionPersistenceDisabled(false)
  resetProjectForTesting()
  if (prevConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = prevConfigDir
  }
  if (prevShowsCutOff === undefined) {
    delete process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS
  } else {
    process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS = prevShowsCutOff
  }
  if (prevTestPersist === undefined) {
    delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
  } else {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = prevTestPersist
  }
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Wave 3A (2.1.349–2.1.354) Transcript, Session & Worktree Fixes', () => {
  // ── 1. #289 (2.1.352) ───────────────────────────────────────────────────────
  describe('#289: prevent compaction transcript bloat from repeated tool-call lists', () => {
    test('GC drops superseded tools-used and pre-boundary content-replacement / data-flow rows on non-preserved compact_boundary', () => {
      const sid = randomUUID()
      const lines = [
        // 0: pre-compact user
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: sid,
        }),
        // 1: old tools-used snapshot (must drop)
        JSON.stringify({ type: 'tools-used', sessionId: sid, tools: ['Bash'] }),
        // 2: pre-compact content-replacement (must drop after non-preserved compact_boundary)
        JSON.stringify({
          type: 'content-replacement',
          sessionId: sid,
          replacements: [
            { kind: 'tool-result', toolUseId: 'tu-old', replacement: '[old]' },
          ],
        }),
        // 3: pre-compact data-flow-records (must drop after non-preserved compact_boundary)
        JSON.stringify({
          type: 'data-flow-records',
          sessionId: sid,
          records: [{ id: 'df-old' }],
        }),
        // 4: non-preserved compact_boundary (keep)
        JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'cb1',
          parentUuid: null,
          sessionId: sid,
          compactMetadata: { trigger: 'auto', preTokens: 50000 },
        }),
        // 5: post-compact tools-used (superseded by #7 -> must drop)
        JSON.stringify({
          type: 'tools-used',
          sessionId: sid,
          tools: ['Bash', 'Read'],
        }),
        // 6: post-compact content-replacement (keep)
        JSON.stringify({
          type: 'content-replacement',
          sessionId: sid,
          replacements: [
            { kind: 'tool-result', toolUseId: 'tu-new', replacement: '[new]' },
          ],
        }),
        // 7: latest tools-used (keep)
        JSON.stringify({
          type: 'tools-used',
          sessionId: sid,
          tools: ['Bash', 'Read', 'Edit'],
        }),
        // 8: post-compact user (keep)
        JSON.stringify({
          type: 'user',
          uuid: 'u2',
          parentUuid: 'cb1',
          sessionId: sid,
        }),
      ]

      const keep = buildTranscriptGcKeepLineSet(lines)
      expect(keep.has(0)).toBe(false)
      expect(keep.has(1)).toBe(false)
      expect(keep.has(2)).toBe(false)
      expect(keep.has(3)).toBe(false)
      expect(keep.has(4)).toBe(true)
      expect(keep.has(5)).toBe(false)
      expect(keep.has(6)).toBe(true)
      expect(keep.has(7)).toBe(true)
      expect(keep.has(8)).toBe(true)
    })

    test('loadTranscriptFile discards pre-boundary content-replacements and deduplicates by toolUseId', async () => {
      const dir = makeTempDir('wave3a-289-load-')
      const sid = randomUUID()
      const file = join(dir, `${sid}.jsonl`)
      const ts = new Date().toISOString()
      const rows = [
        JSON.stringify({
          parentUuid: null,
          type: 'user',
          uuid: randomUUID(),
          sessionId: sid,
          timestamp: ts,
          message: { role: 'user', content: 'old turn' },
        }),
        JSON.stringify({
          type: 'content-replacement',
          sessionId: sid,
          replacements: [
            { kind: 'tool-result', toolUseId: 'tu-pre-1', replacement: 'old1' },
            { kind: 'tool-result', toolUseId: 'tu-pre-2', replacement: 'old2' },
          ],
        }),
        JSON.stringify({
          parentUuid: null,
          type: 'system',
          subtype: 'compact_boundary',
          uuid: randomUUID(),
          sessionId: sid,
          timestamp: ts,
          content: 'Compacted',
          compactMetadata: { trigger: 'auto', preTokens: 40000 },
        }),
        JSON.stringify({
          type: 'content-replacement',
          sessionId: sid,
          replacements: [
            { kind: 'tool-result', toolUseId: 'tu-post-1', replacement: 'v1' },
          ],
        }),
        JSON.stringify({
          type: 'content-replacement',
          sessionId: sid,
          replacements: [
            { kind: 'tool-result', toolUseId: 'tu-post-1', replacement: 'v2' },
            { kind: 'tool-result', toolUseId: 'tu-post-2', replacement: 'p2' },
          ],
        }),
      ]
      writeFileSync(file, rows.join('\n') + '\n')

      const loaded = await loadTranscriptFile(file)
      const recs = loaded.contentReplacements.get(sid) ?? []
      expect(recs.map(r => r.toolUseId)).toEqual(['tu-post-1', 'tu-post-2'])
      expect(recs[0]?.replacement).toBe('v2')
    })

    test('recordContentReplacement deduplicates repeated toolUseId writes in the same session', async () => {
      const cfgDir = makeTempDir('wave3a-289-write-')
      const projDir = makeTempDir('wave3a-289-proj-')
      process.env.CLAUDE_CONFIG_DIR = cfgDir
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
      const sid = randomUUID() as UUID
      setOriginalCwd(projDir)
      switchSession(asSessionId(sid), projDir, 'resume')
      resetProjectForTesting()

      const u1 = createUserMessage({ content: 'hello' })
      await recordTranscript([u1])
      await recordContentReplacement([
        { kind: 'tool-result', toolUseId: 'tu-dup', replacement: 'r1' },
      ])
      // Writing the same toolUseId again should be a no-op
      await recordContentReplacement([
        { kind: 'tool-result', toolUseId: 'tu-dup', replacement: 'r1' },
        { kind: 'tool-result', toolUseId: 'tu-fresh', replacement: 'r2' },
      ])
      await flushSessionStorage()

      const filePath = getTranscriptPath()
      const content = readFileSync(filePath, 'utf8')
      const crLines = content
        .trim()
        .split('\n')
        .map(
          l =>
            JSON.parse(l) as {
              type: string
              replacements?: Array<{ toolUseId: string }>
            },
        )
        .filter(e => e.type === 'content-replacement')
      const allIds = crLines.flatMap(e =>
        (e.replacements ?? []).map(r => r.toolUseId),
      )
      expect(allIds).toEqual(['tu-dup', 'tu-fresh'])
    })
  })

  // ── 2. #279 (2.1.352) ───────────────────────────────────────────────────────
  describe('#279: headless/SDK/cloud sessions preserve earlier conversation across empty message or bg job report', () => {
    test('recordTranscript does not sever parentUuid chain when an unrecorded row precedes recorded messages or follows resume', async () => {
      const cfgDir = makeTempDir('wave3a-279-cfg-')
      const projDir = makeTempDir('wave3a-279-proj-')
      process.env.CLAUDE_CONFIG_DIR = cfgDir
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
      const sid = randomUUID() as UUID
      setOriginalCwd(projDir)
      switchSession(asSessionId(sid), projDir, 'resume')
      resetProjectForTesting()

      // Turn 1: persisted conversation [u1 -> a1]
      const u1 = createUserMessage({ content: 'initial question' })
      const a1 = createAssistantMessage({ content: 'initial answer' })
      await recordTranscript([u1, a1])
      await flushSessionStorage()

      // Turn 2: simulate an unpersisted synthetic/empty message sitting before
      // already-persisted messages plus a new background job report & follow-up.
      const unpersistedEarlier = createUserMessage({ content: '' })
      const bgReport = createUserMessage({
        content:
          '<task-notification><task-id>job-1</task-id><status>completed</status></task-notification>',
      })
      const a2 = createAssistantMessage({ content: 'handled report' })

      await recordTranscript([unpersistedEarlier, u1, a1, bgReport, a2])
      await flushSessionStorage()

      const filePath = getTranscriptPath()
      const entries = readFileSync(filePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          l => JSON.parse(l) as { uuid?: string; parentUuid?: string | null },
        )
      const bgRow = entries.find(e => e.uuid === bgReport.uuid)
      const a2Row = entries.find(e => e.uuid === a2.uuid)
      // bgReport MUST chain onto a1 (not onto a disconnected null-parent root)
      expect(bgRow?.parentUuid).toBe(a1.uuid)
      expect(a2Row?.parentUuid).toBe(bgReport.uuid)
    })

    test('restoreSessionMetadata restores leafUuid so resumed slice writes stay attached to earlier history', async () => {
      const cfgDir = makeTempDir('wave3a-279-resume-cfg-')
      const projDir = makeTempDir('wave3a-279-resume-proj-')
      process.env.CLAUDE_CONFIG_DIR = cfgDir
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
      const sid = randomUUID() as UUID
      setOriginalCwd(projDir)
      switchSession(asSessionId(sid), projDir, 'resume')
      resetProjectForTesting()

      const u1 = createUserMessage({ content: 'turn 1' })
      const a1 = createAssistantMessage({ content: 'reply 1' })
      await recordTranscript([u1, a1])
      await flushSessionStorage()

      // Simulate fresh process resume restoring metadata including leafUuid
      resetProjectForTesting()
      restoreSessionMetadata({ leafUuid: a1.uuid })

      const bgReport = createUserMessage({ content: 'background job done' })
      await recordTranscript([bgReport])
      await flushSessionStorage()

      const filePath = getTranscriptPath()
      const entries = readFileSync(filePath, 'utf8')
        .trim()
        .split('\n')
        .map(
          l => JSON.parse(l) as { uuid?: string; parentUuid?: string | null },
        )
      const bgRow = entries.find(e => e.uuid === bgReport.uuid)
      expect(bgRow?.parentUuid).toBe(a1.uuid)
    })
  })

  // ── 3. #280 (2.1.352) ───────────────────────────────────────────────────────
  describe('#280: message sent after /clear while Claude is working is not lost', () => {
    test('isClearQueuedSlashCommand detects /clear, /reset, and /new', () => {
      expect(
        isClearQueuedSlashCommand({ value: '/clear', mode: 'prompt' }),
      ).toBe(true)
      expect(
        isClearQueuedSlashCommand({ value: '  /reset  ', mode: 'prompt' }),
      ).toBe(true)
      expect(isClearQueuedSlashCommand({ value: '/new', mode: 'prompt' })).toBe(
        true,
      )
      expect(
        isClearQueuedSlashCommand({ value: '/compact', mode: 'prompt' }),
      ).toBe(false)
      expect(
        isClearQueuedSlashCommand({ value: 'hello', mode: 'prompt' }),
      ).toBe(false)
    })

    test('filterMidTurnAbsorbableCommands stops at /clear so post-/clear messages stay queued', () => {
      const q1 = randomUUID() as UUID
      const q2 = randomUUID() as UUID
      const q3 = randomUUID() as UUID
      const beforeClear: QueuedCommand = {
        value: 'before clear',
        mode: 'prompt',
        uuid: q1,
      }
      const clearCmd: QueuedCommand = {
        value: '/clear',
        mode: 'prompt',
        uuid: q2,
      }
      const afterClear: QueuedCommand = {
        value: 'after clear message',
        mode: 'prompt',
        uuid: q3,
      }

      const absorbed = filterMidTurnAbsorbableCommands(
        [beforeClear, clearCmd, afterClear],
        {
          isMainThread: true,
          currentAgentId: undefined,
          isMainThreadQueuedCommand: () => true,
        },
      )
      expect(absorbed.map(c => c.uuid)).toEqual([q1])
      expect(absorbed.some(c => c.uuid === q3)).toBe(false)
    })
  })

  // ── 4. #286 (2.1.352) ───────────────────────────────────────────────────────
  describe('#286: refuse backgrounding a session never saved to disk (stay open and explain why)', () => {
    test('runExitBackgroundHandoff refuses when requireSavedTranscript is true and transcript was never saved', async () => {
      const cfgDir = makeTempDir('wave3a-286-exit-')
      const projDir = makeTempDir('wave3a-286-proj-')
      process.env.CLAUDE_CONFIG_DIR = cfgDir
      const sid = randomUUID() as UUID
      setOriginalCwd(projDir)
      switchSession(asSessionId(sid), projDir, 'resume')
      resetProjectForTesting()

      const res = await runExitBackgroundHandoff({
        seed: { intent: 'keep my conversation' },
        resumeSessionId: sid,
        requireSavedTranscript: true,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.refusedUnsaved).toBe(true)
        expect(res.error).toBe(UNSAVED_SESSION_BACKGROUND_ERROR)
      }
    })

    test('checkSessionTranscriptSavedForBackground reports persistence-disabled reason when persistence is off', async () => {
      setSessionPersistenceDisabled(true)
      const check = await checkSessionTranscriptSavedForBackground(randomUUID())
      expect(check.ok).toBe(false)
      if (!check.ok) {
        expect(check.error).toBe(PERSISTENCE_DISABLED_BACKGROUND_ERROR)
      }
    })

    test('openAgentsViaLeftArrow refuses unsaved conversation when requireSavedTranscript is true', async () => {
      const cfgDir = makeTempDir('wave3a-286-left-')
      const projDir = makeTempDir('wave3a-286-left-proj-')
      process.env.CLAUDE_CONFIG_DIR = cfgDir
      const sid = randomUUID() as UUID
      setOriginalCwd(projDir)
      switchSession(asSessionId(sid), projDir, 'resume')
      resetProjectForTesting()

      const res = await openAgentsViaLeftArrow(
        [{ type: 'user', message: { content: 'unsaved turn' } }],
        { requireSavedTranscript: true },
      )
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toBe(UNSAVED_SESSION_BACKGROUND_ERROR)
      }
    })
  })

  // ── 5. #287 (2.1.352) ───────────────────────────────────────────────────────
  describe('#287: background copy from `claude --bg --resume <id>` preserves conversation when restarted before first turn', () => {
    test('respawn before first turn (copy not materialized) resumes source session with fork: true', () => {
      const copyId = '11111111-2222-3333-4444-555555555555'
      const sourceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

      const launch = resolveBgCopyRespawnLaunch({
        jobSessionId: copyId,
        storedResumeSessionId: sourceId,
        ownCopyMaterialized: false,
        baseFlags: ['--model', 'opus'],
        shouldReplyOnResume: false,
        promptArgs: [],
      })

      expect(launch.mode).toBe('resume')
      expect(launch.sessionId).toBe(sourceId)
      expect(launch.fork).toBe(true)
      expect(launch.flagArgs).toEqual(['--model', 'opus'])
    })

    test('respawn after first turn (copy already materialized) resumes copy sessionId with fork: false', () => {
      const copyId = '11111111-2222-3333-4444-555555555555'
      const sourceId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

      const launch = resolveBgCopyRespawnLaunch({
        jobSessionId: copyId,
        storedResumeSessionId: sourceId,
        ownCopyMaterialized: true,
        baseFlags: [],
        shouldReplyOnResume: false,
        promptArgs: [],
      })

      expect(launch.mode).toBe('resume')
      expect(launch.sessionId).toBe(copyId)
      expect(launch.fork).toBe(false)
    })
  })

  // ── 6. #365 (2.1.349) ───────────────────────────────────────────────────────
  describe('#365: resumed session after crash tells Claude cut-off command/edit may have run already', () => {
    test('synthesizes interrupted tool_result by default (without CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS)', () => {
      delete process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS
      const userPrompt = createUserMessage({ content: 'run migration' })
      const crashedAssistant = createAssistantMessage({
        content: [
          {
            type: 'tool_use',
            id: 'toolu_crashed_bash',
            name: 'Bash',
            input: { command: 'rm -rf build && npm run migrate' },
          },
        ],
      })

      const res = deserializeMessagesWithInterruptDetection([
        userPrompt,
        crashedAssistant,
      ])
      const synthesized = res.messages.find(
        m =>
          m.type === 'user' &&
          Array.isArray(m.message?.content) &&
          m.message.content.some(
            b =>
              b.type === 'tool_result' &&
              b.tool_use_id === 'toolu_crashed_bash',
          ),
      )
      expect(synthesized).toBeDefined()
      if (
        synthesized?.type === 'user' &&
        Array.isArray(synthesized.message?.content)
      ) {
        const block = synthesized.message.content[0] as {
          type: string
          content?: string
          is_error?: boolean
        }
        expect(block.is_error).toBe(true)
        expect(block.content).toBe(SESSION_ENDED_TOOL_RESULT_MESSAGE)
      }
    })

    test('still honors explicit CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS=0 opt-out', () => {
      process.env.CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS = '0'
      const userPrompt = createUserMessage({ content: 'edit file' })
      const crashedAssistant = createAssistantMessage({
        content: [
          {
            type: 'tool_use',
            id: 'toolu_optout',
            name: 'Edit',
            input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' },
          },
        ],
      })

      const res = deserializeMessagesWithInterruptDetection([
        userPrompt,
        crashedAssistant,
      ])
      const synthesized = res.messages.find(
        m =>
          m.type === 'user' &&
          Array.isArray(m.message?.content) &&
          m.message.content.some(
            b => b.type === 'tool_result' && b.tool_use_id === 'toolu_optout',
          ),
      )
      expect(synthesized).toBeUndefined()
    })
  })

  // ── 7. #284 (2.1.352) ───────────────────────────────────────────────────────
  describe('#284: refuse worktree removal when a disk or folder is mounted inside it (Linux & WSL)', () => {
    test('parseMountinfoMountPoints decodes octal escapes (e.g. spaces)', () => {
      const sample = [
        '25 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
        '88 25 8:2 / /repo/.claude/worktrees/wt1/my\\040mount rw,relatime - ext4 /dev/sdb1 rw',
      ].join('\n')
      expect(parseMountinfoMountPoints(sample)).toEqual([
        '/',
        '/repo/.claude/worktrees/wt1/my mount',
      ])
    })

    test('blocks removal on linux and wsl when mountinfo lists a mount inside the worktree', async () => {
      const wt = '/repo/.claude/worktrees/wt-mounted'
      const mountinfo = [
        '25 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
        `89 25 0:45 / ${wt}/data rw,relatime - fuse /mnt/d/data rw`,
      ].join('\n')

      for (const platform of ['linux', 'wsl'] as const) {
        const res = await checkWorktreeForMountedPaths(wt, {
          platform,
          realpathImpl: async p => p,
          readMountinfo: async () => mountinfo,
        })
        expect(res.safe).toBe(false)
        if (!res.safe) {
          expect(res.reason).toBe('mounted')
          expect(res.mountPoint).toBe(`${wt}/data`)
          expect(res.errorSummary).toBe(WORKTREE_MOUNTED_FILES_ERROR)
        }
      }
    })

    test('falls back to st_dev comparison when mountinfo is unreadable and fails closed on read errors', async () => {
      const wt = '/repo/.claude/worktrees/wt-dev'
      const mountedRes = await checkWorktreeForMountedPaths(wt, {
        platform: 'linux',
        realpathImpl: async p => p,
        readMountinfo: async () => {
          throw new Error('EACCES')
        },
        lstatImpl: async p => ({
          dev: p === `${wt}/mnt` ? 99 : 1,
          isDirectory: () => true,
          isSymbolicLink: () => false,
        }),
        readdirImpl: async p => (p === wt ? ['mnt'] : []),
      })
      expect(mountedRes.safe).toBe(false)
      if (!mountedRes.safe) {
        expect(mountedRes.reason).toBe('mounted')
        expect(mountedRes.errorSummary).toBe(WORKTREE_MOUNTED_FILES_ERROR)
      }

      const unverifiableRes = await checkWorktreeForMountedPaths(wt, {
        platform: 'linux',
        realpathImpl: async p => p,
        readMountinfo: async () => {
          throw new Error('EACCES')
        },
        lstatImpl: async () => {
          throw new Error('EACCES')
        },
      })
      expect(unverifiableRes.safe).toBe(false)
      if (!unverifiableRes.safe) {
        expect(unverifiableRes.reason).toBe('unverifiable')
        expect(unverifiableRes.errorSummary).toBe(
          WORKTREE_DELETE_UNVERIFIABLE_ERROR,
        )
      }
    })
  })

  // ── 8. #30 (2.1.354) ────────────────────────────────────────────────────────
  describe('#30: concurrent agent exits do not leave worktrees or branches behind', () => {
    test('isWorktreeRegistrationRaceError recognizes concurrent git ref/packed-refs/config/branch locks', () => {
      const transientErrors = [
        "fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.",
        "error: cannot lock ref 'refs/heads/worktree-a': Unable to create '/repo/.git/refs/heads/worktree-a.lock': File exists.",
        'error: could not lock config file /repo/.git/config: File exists',
        "error: cannot delete branch 'worktree-a' used by worktree at '/repo/.claude/worktrees/a'",
        'fatal: Another git process seems to be running in this repository',
      ]
      for (const stderr of transientErrors) {
        expect(isWorktreeRegistrationRaceError({ code: 128, stderr })).toBe(
          true,
        )
      }
      expect(
        isWorktreeRegistrationRaceError({
          code: 1,
          stderr: "error: branch 'nonexistent' not found.",
        }),
      ).toBe(false)
    })

    test('retryOnWorktreeRegistrationRace retries transient lock failures until success', async () => {
      let attempts = 0
      const res = await retryOnWorktreeRegistrationRace(
        async () => {
          attempts++
          if (attempts < 3) {
            return {
              code: 128,
              stderr:
                "fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.",
            }
          }
          return { code: 0, stderr: '' }
        },
        isWorktreeRegistrationRaceError,
        { sleepImpl: async () => {} },
      )
      expect(res.code).toBe(0)
      expect(attempts).toBe(3)
    })

    test('withWorktreeRepoMutationLock serializes concurrent removals for the same repo and allows re-entry', async () => {
      const repo = '/tmp/same-repo-lock-test'
      const timeline: string[] = []
      await Promise.all([
        withWorktreeRepoMutationLock(repo, async () => {
          timeline.push('a-start')
          await new Promise(r => setTimeout(r, 15))
          // Re-entrant call (e.g. removeAgentWorktree -> deleteWorktreeBranch) must not deadlock
          await withWorktreeRepoMutationLock(repo, async () => {
            timeline.push('a-nested')
          })
          timeline.push('a-end')
        }),
        withWorktreeRepoMutationLock(repo, async () => {
          timeline.push('b-start')
          timeline.push('b-end')
        }),
      ])
      expect(timeline).toEqual([
        'a-start',
        'a-nested',
        'a-end',
        'b-start',
        'b-end',
      ])
    })
  })

  // ── 9. #80 (2.1.354) ────────────────────────────────────────────────────────
  describe('#80: EnterWorktree fails in validateInput (before asking approval) outside a git repo', () => {
    test('EnterWorktree.validateInput rejects path when cwd is outside a git repo and target is not a nested repo', async () => {
      const nonGitDir = makeTempDir('wave3a-80-nongit-')
      const externalRepo = makeTempDir('wave3a-80-extrepo-')
      initGitRepo(externalRepo)

      const check = await validateEnterExistingWorktreeCwd(
        externalRepo,
        nonGitDir,
      )
      expect(check.ok).toBe(false)
      if (!check.ok) {
        expect(check.message).toBe(CANNOT_ENTER_EXISTING_WORKTREE_NOT_GIT_REPO)
      }

      const prevCwd = getCwd()
      setCwd(nonGitDir)
      try {
        const validation = await EnterWorktreeTool.validateInput!(
          { path: externalRepo },
          {} as Parameters<
            NonNullable<typeof EnterWorktreeTool.validateInput>
          >[1],
        )
        expect(validation.result).toBe(false)
        if (!validation.result) {
          expect(validation.message).toBe(
            CANNOT_ENTER_EXISTING_WORKTREE_NOT_GIT_REPO,
          )
        }
      } finally {
        setCwd(prevCwd)
      }
    })

    test('validateEnterExistingWorktreeCwd still allows entering a worktree of a repository nested inside cwd', async () => {
      const workspaceDir = makeTempDir('wave3a-80-ws-')
      const nestedRepo = join(workspaceDir, 'subrepo')
      mkdirSync(nestedRepo, { recursive: true })
      initGitRepo(nestedRepo)

      const check = await validateEnterExistingWorktreeCwd(
        nestedRepo,
        workspaceDir,
      )
      expect(check.ok).toBe(true)
    })
  })

  // ── 10. #81 (2.1.354) ───────────────────────────────────────────────────────
  describe('#81: slow git probe does not advise removing a healthy worktree .git entry', () => {
    test('timeout and transient error produce unverifiable refusal WITHOUT advice to remove .git', () => {
      const pin = '/tmp/healthy-wt'

      const timedOut = evaluateIsolationWorktreePin(
        pin,
        { entry: 'present', ids: 'timeout' },
        false,
        [],
        new Set(),
        new Set(),
        [],
      )
      expect(timedOut.ok).toBe(false)
      if (!timedOut.ok) {
        expect(timedOut.reason).toBe('unverifiable')
        expect(isHardIsolationPinRefuse(timedOut.reason)).toBe(false)
        expect(timedOut.message).toContain('timed out')
        expect(timedOut.message).not.toContain('remove the corrupt .git')
      }

      const transientErr = evaluateIsolationWorktreePin(
        pin,
        { entry: 'present', ids: 'error' },
        false,
        [],
        new Set(),
        new Set(),
        [],
      )
      expect(transientErr.ok).toBe(false)
      if (!transientErr.ok) {
        expect(transientErr.reason).toBe('unverifiable')
        expect(transientErr.message).not.toContain('remove the corrupt .git')
      }
    })
  })

  // ── 11. #213 (2.1.353) ──────────────────────────────────────────────────────
  describe('#213: subagent with memory and isolation: worktree does not create empty memory folder in parent dir', () => {
    test('loadAgentMemoryPrompt with skipEnsureDir: true does not mkdir in parent cwd', async () => {
      const parentDir = makeTempDir('wave3a-213-parent-')
      const prevCwd = process.cwd()
      setCwd(parentDir)
      try {
        const expectedDir = getAgentMemoryDir('wt-mem-agent', 'project')
        expect(existsSync(expectedDir)).toBe(false)

        const prompt = loadAgentMemoryPrompt('wt-mem-agent', 'project', {
          skipEnsureDir: true,
        })
        expect(prompt).toContain('Persistent Agent Memory')
        // Allow any microtask/async fs calls to flush if they had been scheduled
        await new Promise(r => setTimeout(r, 30))
        expect(existsSync(expectedDir)).toBe(false)
        expect(existsSync(join(parentDir, '.claude'))).toBe(false)
      } finally {
        setCwd(prevCwd)
      }
    })

    test('loadAgentMemoryPrompt with cwd override points memoryDir at the isolated worktree', () => {
      const parentDir = makeTempDir('wave3a-213-parent2-')
      const wtDir = makeTempDir('wave3a-213-wt-')
      const prevCwd = process.cwd()
      setCwd(parentDir)
      try {
        const prompt = loadAgentMemoryPrompt('wt-mem-agent', 'local', {
          skipEnsureDir: true,
          cwd: wtDir,
        })
        expect(prompt).toContain(wtDir)
        expect(existsSync(join(parentDir, '.claude'))).toBe(false)
      } finally {
        setCwd(prevCwd)
      }
    })
  })
})
