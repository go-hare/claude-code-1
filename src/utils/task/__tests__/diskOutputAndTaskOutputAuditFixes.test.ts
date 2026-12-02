import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runWithNewHostSession } from '../../sessionRoot.js'
import {
  _clearOutputsForTest,
  _resetTaskOutputDirForTest,
  _setLinksInheritedBeforeForTest,
  appendTaskOutput,
  appendTaskOutputTrailer,
  cleanupTaskOutput,
  DiskTaskOutput,
  getTaskOutput,
  getTaskOutputDelta,
  getTaskOutputDir,
  getTaskOutputPath,
  getTaskOutputSize,
  initTaskOutput,
  MAX_TASK_OUTPUT_BYTES,
  resolveTaskOutputReadPath,
  validateTaskOutputId,
} from '../diskOutput.js'
import { notifySweptBackgroundAgents } from '../framework.js'
import { TaskOutput } from '../TaskOutput.js'

const temps: string[] = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

afterEach(async () => {
  await _clearOutputsForTest()
  _resetTaskOutputDirForTest()
  _setLinksInheritedBeforeForTest(undefined)
  for (const d of temps.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('D-H11: taskId traversal validation, pre-session symlink scope, TaskOutput.#tick, byte cap', () => {
  test('validateTaskOutputId and all diskOutput entrypoints reject path traversal taskIds', async () => {
    const badIds = [
      '',
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      'foo\0bar',
      'foo..bar',
      'C:evil',
      'line\nbreak',
    ]
    for (const id of badIds) {
      expect(() => validateTaskOutputId(id)).toThrow(/Invalid task ID/)
      expect(() => getTaskOutputPath(id)).toThrow(/Invalid task ID/)
      expect(() => appendTaskOutput(id, 'x')).toThrow(/Invalid task ID/)
      expect(() => new TaskOutput(id, null, false)).toThrow(/Invalid task ID/)
      await expect(initTaskOutput(id)).rejects.toThrow(/Invalid task ID/)
      await expect(cleanupTaskOutput(id)).rejects.toThrow(/Invalid task ID/)
    }
  })

  test('inheritPreSessionOutputSymlink rejects ~/.claude/settings.json and credentials, allows projects/*.jsonl', async () => {
    if (process.platform === 'win32') return
    const prevConfig = process.env.CLAUDE_CONFIG_DIR
    const fakeConfig = realpathSync(makeTempDir('h11-cfg-'))
    process.env.CLAUDE_CONFIG_DIR = fakeConfig
    try {
      const settingsFile = join(fakeConfig, 'settings.json')
      const credsFile = join(fakeConfig, '.credentials.json')
      const projectsSub = join(fakeConfig, 'projects', 'demo', 'subagents')
      mkdirSync(projectsSub, { recursive: true })
      const transcriptFile = join(projectsSub, 'agent-1.jsonl')
      const nonJsonlInProjects = join(projectsSub, 'notes.txt')
      writeFileSync(settingsFile, '{"secret":1}\n')
      writeFileSync(credsFile, '{"token":"abc"}\n')
      writeFileSync(transcriptFile, '{"type":"user"}\n')
      writeFileSync(nonJsonlInProjects, 'plain text')

      const tasksDir = getTaskOutputDir()
      mkdirSync(tasksDir, { recursive: true })
      _setLinksInheritedBeforeForTest(Date.now() + 60_000)

      const settingsLink = join(tasksDir, `pre-settings-${Date.now()}.output`)
      const credsLink = join(tasksDir, `pre-creds-${Date.now()}.output`)
      const txtLink = join(tasksDir, `pre-txt-${Date.now()}.output`)
      const jsonlLink = join(tasksDir, `pre-jsonl-${Date.now()}.output`)
      symlinkSync(settingsFile, settingsLink)
      symlinkSync(credsFile, credsLink)
      symlinkSync(nonJsonlInProjects, txtLink)
      symlinkSync(transcriptFile, jsonlLink)

      await expect(resolveTaskOutputReadPath(settingsLink)).rejects.toThrow(
        /unregistered symlink of a shape this session does not create/,
      )
      await expect(resolveTaskOutputReadPath(credsLink)).rejects.toThrow(
        /unregistered symlink of a shape this session does not create/,
      )
      await expect(resolveTaskOutputReadPath(txtLink)).rejects.toThrow(
        /unregistered symlink of a shape this session does not create/,
      )
      await expect(resolveTaskOutputReadPath(jsonlLink)).resolves.toBe(
        transcriptFile,
      )
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfig
    }
  })

  test('TaskOutput.#tick uses openTaskOutputRead/tailTaskOutput and refuses swapped symlink', async () => {
    if (process.platform === 'win32') return
    const taskOutputSrc = readFileSync(
      join(import.meta.dir, '../TaskOutput.ts'),
      'utf8',
    )
    expect(taskOutputSrc).toContain('tailTaskOutput(entry.path')
    expect(taskOutputSrc).not.toContain('tailFile(')

    const extDir = makeTempDir('h11-tick-ext-')
    const secret = join(extDir, 'secret.txt')
    writeFileSync(secret, 'SUPER_SECRET_LEAK\n', 'utf8')

    const taskId = `tick-swap-${Date.now()}`
    const leaked: string[] = []
    const out = new TaskOutput(
      taskId,
      (lastLines, allLines) => {
        leaked.push(lastLines, allLines)
      },
      true,
    )
    try {
      mkdirSync(getTaskOutputDir(), { recursive: true })
      symlinkSync(secret, out.path)
      TaskOutput.startPolling(taskId)
      // Wait for at least one poll cycle (~1100ms) or check direct read
      await Bun.sleep(1150)
      expect(leaked.join('')).not.toContain('SUPER_SECRET_LEAK')
    } finally {
      out.clear()
      await cleanupTaskOutput(taskId)
    }
  })

  test('DiskTaskOutput.append uses Buffer.byteLength (UTF-8 bytes, not UTF-16 code units)', () => {
    const src = readFileSync(join(import.meta.dir, '../diskOutput.ts'), 'utf8')
    expect(src).toContain(
      "this.#bytesWritten += Buffer.byteLength(content, 'utf8')",
    )
    expect(MAX_TASK_OUTPUT_BYTES).toBe(5_368_709_120)
  })
})

describe('D-H12: DiskTaskOutput Windows EBUSY trailer retry & diskless safety', () => {
  test('diskless mode: appendTaskOutput, DiskTaskOutput, TaskOutput, and notifySweptBackgroundAgents do not throw', async () => {
    await runWithNewHostSession({ diskless: true }, async () => {
      // Direct path getter still refuses in diskless mode
      expect(() => getTaskOutputPath('ok-id')).toThrow(/diskless session/)

      // Operations gracefully no-op / avoid disk instead of crashing
      expect(() => appendTaskOutput('ok-id', 'hello\n')).not.toThrow()
      expect(() => appendTaskOutputTrailer('ok-id', 'killed')).not.toThrow()
      expect(await getTaskOutput('ok-id')).toBe('')
      expect(await getTaskOutputDelta('ok-id', 0)).toEqual({
        content: '',
        newOffset: 0,
      })
      expect(await getTaskOutputSize('ok-id')).toBe(0)

      // Pipe-mode TaskOutput works cleanly in diskless mode (even past maxMemory!)
      const out = new TaskOutput('hook-diskless', null, false, 10)
      out.writeStdout('line1\nline2\nline3\n')
      const stdout = await out.getStdout()
      expect(stdout).toContain('diskless session')
      await expect(out.deleteOutputFile()).resolves.toBeUndefined()
      out.clear()

      // notifySweptBackgroundAgents does not crash in diskless mode
      const enqueued: unknown[] = []
      const swept = notifySweptBackgroundAgents(
        {
          'agent-1': {
            id: 'agent-1',
            type: 'local_agent',
            status: 'running',
            description: 'worker',
            startTime: Date.now(),
            outputFile: '',
            outputOffset: 0,
            notified: false,
            isBackgrounded: true,
          } as never,
        },
        () => {},
        {
          enqueue: item => enqueued.push(item),
          emitTerminatedSdk: () => false,
        },
      )
      expect(swept).toEqual(['agent-1'])
      expect(enqueued).toHaveLength(1)
    })
  })

  test('DiskTaskOutput preserves trailer batch & trailerKind when Windows EBUSY fires during appendFile', () => {
    const src = readFileSync(join(import.meta.dir, '../diskOutput.ts'), 'utf8')
    expect(src).toContain('const batchTrailerKind = this.#trailerKind')
    expect(src).toContain('this.#queue.unshift(...savedBatch)')
    expect(src).toContain('this.#trailerKind = batchTrailerKind')
    // DiskTaskOutput constructor & append still write cleanly on normal path
    const dir = makeTempDir('h12-ebusy-')
    const outPath = join(dir, 'task.output')
    const writer = new DiskTaskOutput('t1', outPath)
    writer.append('body\n')
    writer.appendTrailer('\n[killed]\n', 'killed')
    return writer.flush().then(() => {
      expect(readFileSync(outPath, 'utf8')).toBe('body\n\n[killed]\n')
    })
  })
})
