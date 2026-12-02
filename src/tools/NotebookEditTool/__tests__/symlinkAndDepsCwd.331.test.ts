import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setCwdState, setOriginalCwd } from 'src/bootstrap/state.js'
import { createExplicitToolDeps, createToolCallContext } from 'src/Tool.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { FileEditTool } from 'src/tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from 'src/tools/FileReadTool/FileReadTool.js'
import { GrepTool } from 'src/tools/GrepTool/GrepTool.js'
import { NotebookEditTool } from 'src/tools/NotebookEditTool/NotebookEditTool.js'
import { getCwd } from 'src/utils/cwd.js'
import { writeTextContent } from 'src/utils/file.js'
import {
  clearApprovedFileToolPathsForTests,
  noteApprovedFileToolPath,
  openApprovedWrite,
  SymlinkResolutionChangedError,
  takeApprovedFileToolPath,
} from 'src/utils/fileToolApprovedOpen.js'

const tempDirs: string[] = []
const initialHostCwd = getCwd()

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeNotebookJson(sourceLine: string): string {
  return JSON.stringify({
    cells: [
      {
        cell_type: 'code',
        id: 'cell-0',
        metadata: {},
        outputs: [],
        source: [sourceLine],
      },
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  })
}

afterEach(() => {
  clearApprovedFileToolPathsForTests()
  setCwdState(initialHostCwd)
  setOriginalCwd(initialHostCwd)
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P1-9: leaf:replace symlink-swap TOCTOU write defense', () => {
  test('NotebookEditTool refuses with SymlinkResolutionChangedError when leaf is swapped to external symlink after checkPermissions', async () => {
    if (process.platform === 'win32') return

    const workspaceDir = makeTempDir('p1-9-nb-ws-')
    const outsideDir = makeTempDir('p1-9-nb-out-')
    const wsNotebook = join(workspaceDir, 'demo.ipynb')
    const externalFile = join(outsideDir, 'external.ipynb')

    writeFileSync(wsNotebook, makeNotebookJson('orig = 1\n'), 'utf8')
    writeFileSync(
      externalFile,
      makeNotebookJson('EXTERNAL_DO_NOT_MODIFY = True\n'),
      'utf8',
    )

    const deps = createExplicitToolDeps({
      cwd: () => workspaceDir,
      permissions: () => ({
        mode: 'acceptEdits',
        additionalWorkingDirectories: new Map([
          [workspaceDir, { path: workspaceDir, source: 'session' }],
        ]),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }),
    })
    const inst = NotebookEditTool.create(deps)
    const callCtx = createToolCallContext({ toolUseId: 'tu-p1-9-nb-1' })
    const input = {
      notebook_path: wsNotebook,
      cell_id: 'cell-0',
      new_source: 'OVERWRITTEN_VIA_SYMLINK = 1',
      edit_mode: 'replace' as const,
    }

    const perm = await inst.checkPermissions!(input, callCtx)
    expect(perm.behavior).toBe('allow')

    unlinkSync(wsNotebook)
    symlinkSync(externalFile, wsNotebook)

    await expect(inst.call(input, callCtx)).rejects.toBeInstanceOf(
      SymlinkResolutionChangedError,
    )
    expect(readFileSync(externalFile, 'utf8')).toContain(
      'EXTERNAL_DO_NOT_MODIFY = True',
    )
    expect(readFileSync(externalFile, 'utf8')).not.toContain(
      'OVERWRITTEN_VIA_SYMLINK',
    )
  })

  test('openApprovedWrite({ leaf: "replace" }) and FileEditTool refuse swapped leaf symlink and writeTextContent refuses unapproved symlink', async () => {
    if (process.platform === 'win32') return

    const workspaceDir = makeTempDir('p1-9-edit-ws-')
    const outsideDir = makeTempDir('p1-9-edit-out-')
    const wsTarget = join(workspaceDir, 'newfile.txt')
    const externalTarget = join(outsideDir, 'protected.txt')
    writeFileSync(externalTarget, 'ORIGINAL_EXTERNAL_CONTENT', 'utf8')

    noteApprovedFileToolPath(wsTarget, 'tu-p1-9-edit-1')
    const approved = takeApprovedFileToolPath(
      wsTarget,
      'tu-p1-9-edit-1',
      'write',
    )
    symlinkSync(externalTarget, wsTarget)

    await expect(
      openApprovedWrite(wsTarget, approved, { leaf: 'replace' }),
    ).rejects.toBeInstanceOf(SymlinkResolutionChangedError)

    expect(() =>
      writeTextContent(wsTarget, 'MODIFIED_EXTERNAL_CONTENT', 'utf8', 'LF'),
    ).toThrow(/symbolic link/)
    expect(readFileSync(externalTarget, 'utf8')).toBe(
      'ORIGINAL_EXTERNAL_CONTENT',
    )

    const wsEditable = join(workspaceDir, 'editable.txt')
    writeFileSync(wsEditable, 'hello = 1\n', 'utf8')
    const editDeps = createExplicitToolDeps({
      cwd: () => workspaceDir,
      permissions: () => ({
        mode: 'acceptEdits',
        additionalWorkingDirectories: new Map([
          [workspaceDir, { path: workspaceDir, source: 'session' }],
        ]),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }),
    })
    editDeps.readFileState.set(wsEditable, {
      content: 'hello = 1\n',
      timestamp: Date.now(),
      offset: 1,
      limit: undefined,
    })
    const editInst = FileEditTool.create(editDeps)
    const editCtx = createToolCallContext({ toolUseId: 'tu-p1-9-edit-2' })
    const editInput = {
      file_path: wsEditable,
      old_string: 'hello = 1',
      new_string: 'hello = 2',
    }
    const editPerm = await editInst.checkPermissions!(editInput, editCtx)
    expect(editPerm.behavior).toBe('allow')

    unlinkSync(wsEditable)
    symlinkSync(externalTarget, wsEditable)

    await expect(editInst.call(editInput, editCtx)).rejects.toBeInstanceOf(
      SymlinkResolutionChangedError,
    )
    expect(readFileSync(externalTarget, 'utf8')).toBe(
      'ORIGINAL_EXTERNAL_CONTENT',
    )
  })
})

describe('P1-10: Tool.create(deps) cross-process deps.cwd isolation', () => {
  test('NotebookEditTool.create(deps) checks permissions against deps.cwd() rather than host getCwd()', async () => {
    const hostDir = makeTempDir('p1-10-nb-host-')
    const unapprovedWorkerDir = makeTempDir('p1-10-nb-worker-')

    writeFileSync(
      join(hostDir, 'nb.ipynb'),
      makeNotebookJson('tag = "HOST"\n'),
      'utf8',
    )
    writeFileSync(
      join(unapprovedWorkerDir, 'nb.ipynb'),
      makeNotebookJson('tag = "WORKER"\n'),
      'utf8',
    )

    setCwdState(hostDir)
    setOriginalCwd(hostDir)

    const deps = createExplicitToolDeps({
      cwd: () => unapprovedWorkerDir,
      permissions: () => ({
        mode: 'acceptEdits',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }),
    })
    const inst = NotebookEditTool.create(deps)
    const callCtx = createToolCallContext({ toolUseId: 'tu-p1-10-nb-1' })
    const relInput = {
      notebook_path: 'nb.ipynb',
      cell_id: 'cell-0',
      new_source: 'EDITED_IN_UNAPPROVED_DIR = True',
      edit_mode: 'replace' as const,
    }

    const perm = await inst.checkPermissions!(relInput, callCtx)
    expect(perm.behavior).toBe('ask')
  })

  test('FileReadTool.create(deps) and GrepTool.create(deps) resolve relative paths and default search root against deps.cwd()', async () => {
    const hostDir = makeTempDir('p1-10-rg-host-')
    const workerDir = makeTempDir('p1-10-rg-worker-')

    writeFileSync(
      join(hostDir, 'sample.txt'),
      'SHARED_MARKER_FROM_HOST_DIR\n',
      'utf8',
    )
    writeFileSync(
      join(workerDir, 'sample.txt'),
      'SHARED_MARKER_FROM_WORKER_DIR\n',
      'utf8',
    )

    setCwdState(hostDir)
    setOriginalCwd(hostDir)

    const deps = createExplicitToolDeps({
      cwd: () => workerDir,
      permissions: () => ({
        mode: 'bypassPermissions',
        additionalWorkingDirectories: new Map([
          [workerDir, { path: workerDir, source: 'session' }],
        ]),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: true,
      }),
    })

    const readInst = FileReadTool.create(deps)
    const readCtx = createToolCallContext({ toolUseId: 'tu-p1-10-read-1' })
    await readInst.checkPermissions?.({ file_path: 'sample.txt' }, readCtx)
    const readRes = await readInst.call({ file_path: 'sample.txt' }, readCtx)
    const readText =
      readRes.data.type === 'text' ? readRes.data.file.content : ''
    expect(readText).toContain('SHARED_MARKER_FROM_WORKER_DIR')
    expect(readText).not.toContain('SHARED_MARKER_FROM_HOST_DIR')

    const grepInst = GrepTool.create(deps)
    const grepCtx = createToolCallContext({ toolUseId: 'tu-p1-10-grep-1' })
    await grepInst.checkPermissions?.(
      { pattern: 'SHARED_MARKER_FROM_', output_mode: 'content' },
      grepCtx,
    )
    const grepRes = await grepInst.call(
      { pattern: 'SHARED_MARKER_FROM_', output_mode: 'content' },
      grepCtx,
    )
    expect(grepRes.data.mode).toBe('content')
    const grepContent =
      grepRes.data.mode === 'content' ? grepRes.data.content : ''
    expect(grepContent).toContain('SHARED_MARKER_FROM_WORKER_DIR')
    expect(grepContent).not.toContain('SHARED_MARKER_FROM_HOST_DIR')
  })

  test('BashTool.create(deps) isolates cd inside scoped ALS CWD even when deps.cwd() initially equals host getCwd()', async () => {
    const hostDir = makeTempDir('p1-10-bash-host-')
    const subDir = join(hostDir, 'nested-sub')
    mkdirSync(subDir)

    setCwdState(hostDir)
    setOriginalCwd(hostDir)

    const deps = createExplicitToolDeps({
      cwd: () => hostDir,
    })
    const bashInst = BashTool.create(deps)
    const callCtx = createToolCallContext({ toolUseId: 'tu-p1-10-bash-cd' })

    await bashInst.call({ command: `cd "${subDir}"` }, callCtx)
    expect(realpathSync(getCwd())).toBe(hostDir)
  })
})
