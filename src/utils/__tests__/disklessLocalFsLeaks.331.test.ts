import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  addToHistory,
  clearPendingHistoryEntries,
  makeHistoryReader,
} from '../../history.js'
import {
  _resetDebugLoggerForTesting,
  enableDebugLogging,
  flushDebugLogs,
  logForDebugging,
  updateLatestDebugLogSymlinkForPath,
} from '../debug.js'
import {
  type DisklessWriteSkippedEvent,
  subscribeDisklessWriteSkipped,
} from '../disklessGuards.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import {
  fileHistoryEnabled,
  fileHistoryTrackEdit,
  type FileHistoryState,
} from '../fileHistory.js'
import {
  cleanupOldPastes,
  hashPastedText,
  retrievePastedText,
  storePastedText,
} from '../pasteStore.js'
import { runWithNewHostSession, setDisklessLaunch } from '../sessionHost.js'
import {
  recordHoverRestDecision,
  resetHoverRestPinForTests,
  tryCreateLocalV5Backend,
} from '../storageV5/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('M-DL1: Diskless mode blocks all 5 local-FS write leaks', () => {
  test('zero local FS writes across debug, history, pasteStore, fileHistory, and storageV5 when isDisklessActive() is true', async () => {
    const configDir = makeTempDir('diskless-config-home-')
    const workDir = makeTempDir('diskless-work-')
    const targetFile = join(workDir, 'tracked.txt')
    writeFileSync(targetFile, 'initial content\n', 'utf8')

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const prevNodeEnv = process.env.NODE_ENV
    const prevForcePersistence =
      process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE
    const skippedEvents: DisklessWriteSkippedEvent[] = []
    const unsubSkipped = subscribeDisklessWriteSkipped(ev => {
      skippedEvents.push(ev)
    })

    process.env.CLAUDE_CONFIG_DIR = configDir
    process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE = '1'
    getClaudeConfigHomeDir.cache.clear()

    try {
      await runWithNewHostSession(
        { id: 'diskless-mdl1-sess', cwd: workDir, originalCwd: workDir },
        async () => {
          setDisklessLaunch(true)

          // 1. debug.ts — must NOT create ~/.claude/debug/<sid>.txt or latest symlink
          _resetDebugLoggerForTesting()
          enableDebugLogging()
          process.env.NODE_ENV = 'production'
          try {
            logForDebugging('should never touch local disk', { level: 'info' })
            await flushDebugLogs()
            const symlinkCreated = await updateLatestDebugLogSymlinkForPath(
              join(configDir, 'debug', 'diskless-mdl1-sess.txt'),
            )
            expect(symlinkCreated).toBe(false)
          } finally {
            process.env.NODE_ENV = prevNodeEnv
            _resetDebugLoggerForTesting()
          }
          expect(existsSync(join(configDir, 'debug'))).toBe(false)

          // 2. history.ts — must NOT create history.jsonl or lockfile, yet keeps in-memory entries readable
          clearPendingHistoryEntries()
          addToHistory('diskless prompt entry')
          await new Promise(resolve => setTimeout(resolve, 40))
          expect(existsSync(join(configDir, 'history.jsonl'))).toBe(false)
          expect(existsSync(join(configDir, 'history.jsonl.lock'))).toBe(false)
          const seenHistory: string[] = []
          for await (const entry of makeHistoryReader()) {
            seenHistory.push(entry.display)
          }
          expect(seenHistory).toContain('diskless prompt entry')
          clearPendingHistoryEntries()

          // 3. pasteStore.ts — must NOT mkdir/write/read/unlink paste-cache
          const pasteBody = 'x'.repeat(2048)
          const hash = hashPastedText(pasteBody)
          await storePastedText(hash, pasteBody)
          expect(existsSync(join(configDir, 'paste-cache'))).toBe(false)
          expect(await retrievePastedText(hash)).toBeNull()
          await cleanupOldPastes(new Date(Date.now() + 60_000))
          expect(existsSync(join(configDir, 'paste-cache'))).toBe(false)

          // 4. fileHistory.ts — disabled and creates ZERO backups under file-history
          expect(fileHistoryEnabled()).toBe(false)
          let fhState: FileHistoryState = {
            snapshots: [],
            trackedFiles: new Set(),
            snapshotSequence: 0,
          }
          await fileHistoryTrackEdit(
            updater => {
              fhState = updater(fhState)
            },
            targetFile,
            '00000000-0000-4000-8000-000000000001',
          )
          expect(existsSync(join(configDir, 'file-history'))).toBe(false)

          // 5. storageV5/index.ts — tryCreateLocalV5Backend returns undefined even with hover-rest ON
          resetHoverRestPinForTests()
          recordHoverRestDecision(true)
          const localBackend = tryCreateLocalV5Backend()
          expect(localBackend).toBeUndefined()
          resetHoverRestPinForTests()

          // Entire CLAUDE_CONFIG_DIR must remain completely untouched (0 entries)
          expect(readdirSync(configDir)).toEqual([])
        },
      )

      // Verify diskless-write-skipped telemetry fired for history, pasteStore, and storageV5
      const writers = new Set(skippedEvents.map(e => e.writer))
      expect(writers.has('history')).toBe(true)
      expect(writers.has('pasteStore')).toBe(true)
      expect(writers.has('storageV5')).toBe(true)
    } finally {
      unsubSkipped()
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = prevNodeEnv
      }
      if (prevForcePersistence === undefined) {
        delete process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE
      } else {
        process.env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE = prevForcePersistence
      }
      getClaudeConfigHomeDir.cache.clear()
    }
  })
})
