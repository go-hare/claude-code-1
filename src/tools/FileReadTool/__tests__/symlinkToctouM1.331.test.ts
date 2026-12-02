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
  getPendingApprovalStoreStatsForTests,
  noteApprovedFileToolPath,
  openReadBoundToApproval,
  PermissionCheckExpiredError,
  permissionCheckExpiredReadMessage,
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

  test('A-M4: byToolUse eviction cleans paired byPath entry and fails CLOSED on read-lane', async () => {
    const dir = await makeTempDir('m4-evict-')
    const victimFile = join(dir, 'victim-0.txt')
    const secretFile = join(dir, 'secret.txt')
    await writeFile(victimFile, 'SAFE')
    await writeFile(secretFile, 'SECRET')

    // Insert 560 distinct (toolUseId, path) entries (> 512 MAX_PENDING_BY_TOOL_USE)
    for (let i = 0; i < 560; i++) {
      const p = i === 0 ? victimFile : join(dir, `file-${i}.txt`)
      noteApprovedFileToolPath(p, `tu-evict-${i}`)
    }

    const stats = getPendingApprovalStoreStatsForTests()
    expect(stats.byToolUseSize).toBeLessThanOrEqual(512)
    expect(stats.byPathSize).toBeLessThanOrEqual(512)

    // Evicted entry MUST fail CLOSED with PermissionCheckExpiredError on read lane
    // and consume the eviction record cleanly on throw (R1-M1).
    let evictedErr: unknown
    try {
      takeApprovedFileToolPath(victimFile, 'tu-evict-0', 'read')
    } catch (e) {
      evictedErr = e
    }
    expect(evictedErr).toBeInstanceOf(PermissionCheckExpiredError)
    expect((evictedErr as Error).message).toBe(
      permissionCheckExpiredReadMessage(victimFile),
    )

    // Non-evicted recent entry still resolves cleanly
    const recentPath = join(dir, 'file-559.txt')
    const recentApproved = takeApprovedFileToolPath(
      recentPath,
      'tu-evict-559',
      'read',
    )
    expect(recentApproved.has(recentPath)).toBe(true)
  })

  test('R1-M1: long-session >4096 unconsumed evictions do NOT irreversibly poison future reads', async () => {
    const dir = await makeTempDir('m1-no-poison-')
    const freshFile = join(dir, 'fresh.txt')
    await writeFile(freshFile, 'hello\n')

    // Simulate >4096 unconsumed permission checks (e.g., long-running daemon)
    for (let i = 0; i < 4700; i++) {
      noteApprovedFileToolPath(join(dir, `stale-${i}.txt`), `tu-stale-${i}`)
    }

    // A brand-new toolUseId that was never evicted MUST NOT be poisoned
    const approved = takeApprovedFileToolPath(
      freshFile,
      'tu-brand-new-after-churn',
      'read',
    )
    expect(approved.has(freshFile)).toBe(true)
  })

  test('A-M4 / R1-H4: FileReadTool macOS screenshot altPath fallback enforces deny/symlink rules while supporting one-shot out-of-CWD reads & ENOENT', async () => {
    if (process.platform !== 'darwin') return

    // Valid minimal 1x1 transparent PNG
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    )
    const dir = await makeTempDir('m4-screenshot-')
    const requestedPath = join(dir, 'Screenshot 2026-01-01 at 10.00.00 AM.png')
    const altPath = join(dir, 'Screenshot 2026-01-01 at 10.00.00\u202fAM.png')
    await writeFile(altPath, TINY_PNG)

    // 1. Deny rule targeting the alternate thin-space path MUST block fallback read
    const denyDeps = createExplicitToolDeps({
      permissions: () => ({
        mode: 'default',
        additionalWorkingDirectories: new Map([
          [dir, { path: dir, source: 'session' }],
        ]),
        alwaysAllowRules: {},
        alwaysDenyRules: {
          userSettings: [`Read(/${altPath})`],
        },
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }),
    })
    const deniedBound = FileReadTool.create(denyDeps)
    const denyCtx = createToolCallContext({ toolUseId: 'tu-shot-deny' })
    await deniedBound.checkPermissions?.({ file_path: requestedPath }, denyCtx)
    await expect(
      deniedBound.call({ file_path: requestedPath }, denyCtx),
    ).rejects.toThrow(/denied|blocked|permission/i)

    // 2. R1-H4: Realistic non-bypassPermissions default mode with NO additionalWorkingDirectories
    //    (one-shot approved out-of-CWD Desktop screenshot read) MUST succeed and bind via openReadBoundToApproval
    const openSpy = spyOn(approvedOpenMod, 'openReadBoundToApproval')
    try {
      const defaultOutOfCwdDeps = createExplicitToolDeps({
        permissions: () => ({
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        }),
      })
      const oneShotBound = FileReadTool.create(defaultOutOfCwdDeps)
      const oneShotCtx = createToolCallContext({
        toolUseId: 'tu-shot-oneshot-default',
      })
      const initialDecision = await oneShotBound.checkPermissions?.(
        { file_path: requestedPath },
        oneShotCtx,
      )
      expect(initialDecision?.behavior).toBe('ask')
      // User approves once -> tool call() runs
      const res = await oneShotBound.call(
        { file_path: requestedPath },
        oneShotCtx,
      )
      expect(res.data.type).toBe('image')
      expect(openSpy.mock.calls.some(call => call[0] === altPath)).toBe(true)

      // 3. R1-H4: Missing out-of-CWD screenshot (neither space nor U+202F exists)
      //    MUST produce ENOENT ("File does not exist"), NOT "Permission denied"
      const missingRequested = join(
        dir,
        'Screenshot 2026-01-01 at 11.11.11 AM.png',
      )
      const missingCtx = createToolCallContext({ toolUseId: 'tu-shot-missing' })
      await oneShotBound.checkPermissions?.(
        { file_path: missingRequested },
        missingCtx,
      )
      await expect(
        oneShotBound.call({ file_path: missingRequested }, missingCtx),
      ).rejects.toThrow(/File does not exist/i)

      // 4. R1-H4: Symlink at altPath pointing elsewhere outside CWD MUST NOT bypass ask
      const secretDir = await makeTempDir('m4-secret-')
      const secretFile = join(secretDir, 'secret.png')
      await writeFile(secretFile, TINY_PNG)
      const symlinkRequested = join(
        dir,
        'Screenshot 2026-01-01 at 12.12.12 AM.png',
      )
      const symlinkAlt = join(
        dir,
        'Screenshot 2026-01-01 at 12.12.12\u202fAM.png',
      )
      await symlink(secretFile, symlinkAlt)
      const symCtx = createToolCallContext({ toolUseId: 'tu-shot-symlink' })
      await oneShotBound.checkPermissions?.(
        { file_path: symlinkRequested },
        symCtx,
      )
      await expect(
        oneShotBound.call({ file_path: symlinkRequested }, symCtx),
      ).rejects.toThrow(/requested permissions|denied|permission/i)
    } finally {
      openSpy.mockRestore()
    }
  })
})
