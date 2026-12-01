import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createExplicitToolDeps,
  createToolCallContext,
  type ToolCallContext,
} from '../../../Tool.js'
import * as approvedOpenMod from '../../../utils/fileToolApprovedOpen.js'
import {
  clearApprovedFileToolPathsForTests,
  noteApprovedFileToolPath,
  openReadBoundToApproval,
  refusingReadAfterPermissionMessage,
  takeApprovedFileToolPath,
} from '../../../utils/fileToolApprovedOpen.js'
import { GrepTool } from '../../GrepTool/GrepTool.js'
import { FileReadTool } from '../FileReadTool.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearApprovedFileToolPathsForTests()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('M1: FileReadTool & fileToolApprovedOpen dual symlink-TOCTOU hardening', () => {
  test('concurrent reads of the same path (both toolUseId-tagged and untagged) cannot evict each other and fall back to swapped symlinks', async () => {
    if (process.platform === 'win32') return

    const dir = await makeTempDir('m1-concurrent-')
    const safeFile = join(dir, 'safe.txt')
    const secretFile = join(dir, 'secret.txt')
    const linkPath = join(dir, 'target.txt')
    await writeFile(safeFile, 'SAFE_CONTENT')
    await writeFile(secretFile, 'SECRET_CONTENT')
    await symlink(safeFile, linkPath)

    // 1. Two concurrent permission checks with distinct toolUseIds
    noteApprovedFileToolPath(linkPath, 'tu-read-1')
    noteApprovedFileToolPath(linkPath, 'tu-read-2')

    // Attacker swaps symlink AFTER both permission checks completed
    await unlink(linkPath)
    await symlink(secretFile, linkPath)

    // First read consumes tu-read-1 -> MUST detect swap
    const approved1 = takeApprovedFileToolPath(linkPath, 'tu-read-1', 'read')
    expect(approved1.has(safeFile)).toBe(true)
    expect(approved1.has(secretFile)).toBe(false)
    await expect(openReadBoundToApproval(linkPath, approved1)).rejects.toThrow(
      refusingReadAfterPermissionMessage(linkPath),
    )

    // Second read consumes tu-read-2 -> MUST NOT have been evicted by tu-read-1!
    const approved2 = takeApprovedFileToolPath(linkPath, 'tu-read-2', 'read')
    expect(approved2.has(safeFile)).toBe(true)
    expect(approved2.has(secretFile)).toBe(false)
    await expect(openReadBoundToApproval(linkPath, approved2)).rejects.toThrow(
      refusingReadAfterPermissionMessage(linkPath),
    )

    // 2. Two concurrent untagged permission checks also ref-count via queue
    await unlink(linkPath)
    await symlink(safeFile, linkPath)
    noteApprovedFileToolPath(linkPath)
    noteApprovedFileToolPath(linkPath)
    await unlink(linkPath)
    await symlink(secretFile, linkPath)

    const untagged1 = takeApprovedFileToolPath(linkPath)
    const untagged2 = takeApprovedFileToolPath(linkPath)
    expect(untagged1.has(safeFile)).toBe(true)
    expect(untagged1.has(secretFile)).toBe(false)
    expect(untagged2.has(safeFile)).toBe(true)
    expect(untagged2.has(secretFile)).toBe(false)
  })

  test('FileReadTool text read uses approval-bound openedHandle directly and never re-opens pathname after openReadBoundToApproval', async () => {
    if (process.platform === 'win32') return

    const dir = await makeTempDir('m1-fd-read-')
    const targetFile = join(dir, 'doc.txt')
    const swappedFile = join(dir, 'attacker-secret.txt')
    await writeFile(targetFile, 'ORIGINAL_LINE_1\nORIGINAL_LINE_2\n')
    await writeFile(swappedFile, 'ATTACKER_SECRET_DATA\n')

    const origOpen = approvedOpenMod.openReadBoundToApproval
    let swappedDuringOpen = false
    const openSpy = spyOn(
      approvedOpenMod,
      'openReadBoundToApproval',
    ).mockImplementation(async (...args) => {
      const opened = await origOpen(...args)
      // Immediately replace the file at `targetFile` with a symlink to `swappedFile`
      // AFTER `openReadBoundToApproval` returned the open FileHandle.
      // Any pathname re-open on macOS/Windows would read ATTACKER_SECRET_DATA!
      if (!swappedDuringOpen) {
        swappedDuringOpen = true
        await unlink(targetFile)
        await symlink(swappedFile, targetFile)
      }
      return opened
    })

    try {
      const deps = createExplicitToolDeps({
        permissions: () => ({
          mode: 'bypassPermissions',
          additionalWorkingDirectories: new Map([
            [dir, { path: dir, source: 'session' }],
          ]),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: true,
        }),
      })
      const bound = FileReadTool.create(deps)
      const callCtx: ToolCallContext = createToolCallContext({
        toolUseId: 'tu-fd-bound-1',
      })

      await bound.checkPermissions?.({ file_path: targetFile }, callCtx)
      const res = await bound.call({ file_path: targetFile }, callCtx)

      expect(swappedDuringOpen).toBe(true)
      expect(res.data.type).toBe('text')
      if (res.data.type === 'text') {
        expect(res.data.file.content).toContain('ORIGINAL_LINE_1')
        expect(res.data.file.content).toContain('ORIGINAL_LINE_2')
        expect(res.data.file.content).not.toContain('ATTACKER_SECRET_DATA')
      }
      // Confirm on-disk path really points to the swapped file now
      expect(await readFile(targetFile, 'utf8')).toBe('ATTACKER_SECRET_DATA\n')
    } finally {
      openSpy.mockRestore()
    }
  })

  test('FileReadTool and GrepTool pass callCtx.toolUseId between checkPermissions and call', async () => {
    const dir = await makeTempDir('m1-tool-use-id-')
    const file = join(dir, 'sample.txt')
    await writeFile(file, 'needle-value\n')

    const noteSpy = spyOn(approvedOpenMod, 'noteApprovedFileToolPath')
    const takeSpy = spyOn(approvedOpenMod, 'takeApprovedFileToolPath')
    try {
      const deps = createExplicitToolDeps({
        permissions: () => ({
          mode: 'bypassPermissions',
          additionalWorkingDirectories: new Map([
            [dir, { path: dir, source: 'session' }],
          ]),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: true,
        }),
      })

      const readBound = FileReadTool.create(deps)
      const readCtx = createToolCallContext({ toolUseId: 'tu-read-check' })
      await readBound.checkPermissions?.({ file_path: file }, readCtx)
      await readBound.call({ file_path: file }, readCtx)
      expect(noteSpy).toHaveBeenCalledWith(file, 'tu-read-check')
      expect(takeSpy).toHaveBeenCalledWith(file, 'tu-read-check', 'read')

      const grepBound = GrepTool.create(deps)
      const grepCtx = createToolCallContext({ toolUseId: 'tu-grep-check' })
      await grepBound.checkPermissions?.(
        { pattern: 'needle', path: dir },
        grepCtx,
      )
      expect(noteSpy).toHaveBeenCalledWith(dir, 'tu-grep-check')
    } finally {
      noteSpy.mockRestore()
      takeSpy.mockRestore()
    }
  })
})
