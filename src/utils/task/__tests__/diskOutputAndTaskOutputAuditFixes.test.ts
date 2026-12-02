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
  openTaskOutputRead,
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

describe('Red-Team R4-H2 & R4-L1: diskOutput symlink containment & Windows reserved IDs', () => {
  test('R4-L1: validateTaskOutputId rejects Windows reserved device names and trailing dots/spaces', () => {
    for (const bad of [
      'CON',
      'con',
      'NUL',
      'PRN',
      'AUX',
      'COM1',
      'com9',
      'LPT1',
      'lpt9',
      'CON.txt',
      'nul.output',
      'trailing.',
      'trailing ',
    ]) {
      expect(() => validateTaskOutputId(bad)).toThrow(/Invalid task ID/)
    }
    expect(() => validateTaskOutputId('console-task-1')).not.toThrow()
  })

  test('R4-H2: dangling pre-session symlink fails closed and post-inheritance symlink swap at target or parent dir is refused on both resolve and open', async () => {
    if (process.platform === 'win32') return
    const prevConfig = process.env.CLAUDE_CONFIG_DIR
    const fakeConfig = realpathSync(makeTempDir('r4-h2-cfg-'))
    const externalDir = realpathSync(makeTempDir('r4-h2-ext-'))
    process.env.CLAUDE_CONFIG_DIR = fakeConfig
    try {
      const secretFile = join(externalDir, 'id_rsa')
      writeFileSync(secretFile, 'PRIVATE_SSH_KEY\n')
      const externalJsonl = join(externalDir, 'tricked.jsonl')
      writeFileSync(externalJsonl, '{"secret":"escaped"}\n')

      const projectsDir = join(fakeConfig, 'projects')
      const realProj = join(projectsDir, 'p-real')
      mkdirSync(realProj, { recursive: true })
      const symProj = join(projectsDir, 'p-sym')
      symlinkSync(externalDir, symProj)

      const tasksDir = getTaskOutputDir()
      mkdirSync(tasksDir, { recursive: true })
      _setLinksInheritedBeforeForTest(Date.now() + 60_000)

      // 1. Dangling pre-session symlink -> nonexistent .jsonl MUST fail closed (not cached!)
      const danglingTarget = join(realProj, 'future.jsonl')
      const danglingLink = join(tasksDir, `dangling-${Date.now()}.output`)
      symlinkSync(danglingTarget, danglingLink)
      await expect(resolveTaskOutputReadPath(danglingLink)).rejects.toThrow(
        /unregistered symlink/,
      )
      await expect(openTaskOutputRead(danglingLink)).rejects.toThrow(
        /unregistered symlink/,
      )

      // 2. Pre-session symlink traversing symlinked subdir under projects/ MUST fail closed
      const symSubdirLink = join(tasksDir, `symsub-${Date.now()}.output`)
      symlinkSync(join(symProj, 'tricked.jsonl'), symSubdirLink)
      await expect(resolveTaskOutputReadPath(symSubdirLink)).rejects.toThrow(
        /unregistered symlink/,
      )

      // 3. Inherited pre-session symlink where target .jsonl is later swapped to symlink -> external secret
      const transcript = join(realProj, 'a.jsonl')
      writeFileSync(transcript, '{"ok":true}\n')
      const inheritedLink = join(tasksDir, `inherited-${Date.now()}.output`)
      symlinkSync(transcript, inheritedLink)
      // Initially succeeds and caches in linkedOutputs
      await expect(resolveTaskOutputReadPath(inheritedLink)).resolves.toBe(
        transcript,
      )

      // Attacker swaps target a.jsonl -> externalDir/id_rsa
      rmSync(transcript)
      symlinkSync(secretFile, transcript)
      await expect(resolveTaskOutputReadPath(inheritedLink)).rejects.toThrow(
        /task output swap refused/,
      )
      await expect(openTaskOutputRead(inheritedLink)).rejects.toThrow(
        /task output swap refused/,
      )

      // 4. Attacker swaps parent dir p-real -> externalDir containing plain tricked.jsonl
      rmSync(realProj, { recursive: true, force: true })
      symlinkSync(externalDir, realProj)
      writeFileSync(join(externalDir, 'a.jsonl'), '{"evil":true}\n')
      await expect(resolveTaskOutputReadPath(inheritedLink)).rejects.toThrow(
        /task output swap refused/,
      )
      await expect(openTaskOutputRead(inheritedLink)).rejects.toThrow(
        /task output swap refused/,
      )
    } finally {
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfig
    }
  })
})
