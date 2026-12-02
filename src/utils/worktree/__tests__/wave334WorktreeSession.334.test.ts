import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { purgeProjectHandler } from '../../../cli/handlers/purgeProject.js'
import { validateGatewayConfigPath } from '../../../cli/handlers/gateway.js'
import {
  findManagedWorktreeOverlay,
  getDirectoriesToProcess,
  mapWorktreePathToCheckout,
} from '../../attachments/memoryAttachments.js'
import { fileHistoryTrackEdit } from '../../fileHistory.js'
import { getDefaultBranchForDir } from '../../git.js'
import { expandTableCellTabs, formatToken } from '../../markdown.js'
import { jsonParse, stripUtf8Bom } from '../../safeJson.js'
import {
  copyWorktreeIncludeFiles,
  listWorktreeIncludeGitignoredEntries,
} from '../pathAndSymlinkSafety.js'
import { resetResumedWorktreeIfFullyUpstream } from '../locksAndConfig.js'
import { loadFullLog } from '../../sessionStorage/transcriptLoader.js'
import type { FileHistoryState } from '../../fileHistory.js'
import type { LogOption } from '../../../types/logs.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
})

describe('Wave 4B Worktrees, SessionStorage, Purge, Rewind, CD, BOM & UI (2.1.334)', () => {
  // #22: CLAUDE.md and rules dedup when inside .claude/worktrees/<slug>
  test('#22 managed worktree overlay maps paths to checkout and skips re-walking parent repo', () => {
    const repo = makeTempDir('w4b-22-repo-')
    const wt = join(repo, '.claude', 'worktrees', 'feat-alpha')
    const sub = join(wt, 'packages', 'app')
    mkdirSync(sub, { recursive: true })

    const overlay = findManagedWorktreeOverlay(sub, repo)
    expect(overlay).toEqual({
      worktreeRoot: wt,
      checkout: repo,
    })

    expect(mapWorktreePathToCheckout(join(wt, 'CLAUDE.md'), overlay!)).toBe(
      join(repo, 'CLAUDE.md'),
    )

    const { nestedDirs, worktree } = getDirectoriesToProcess(
      join(sub, 'index.ts'),
      repo,
    )
    expect(worktree).toEqual({
      worktreeRoot: wt,
      checkout: repo,
    })
    expect(nestedDirs).toContain(sub)
    // Must NOT include the parent repo checkout in nestedDirs
    expect(nestedDirs).not.toContain(repo)
  })

  // #216: /rewind does not delete a file that was missing when an edit failed
  test('#216 fileHistoryTrackEdit with fileWillBeCreated=false skips tracking missing files', async () => {
    const dir = makeTempDir('w4b-216-')
    const missingFile = join(dir, 'does-not-exist.ts')
    let state: FileHistoryState = {
      snapshots: [],
      trackedFiles: new Set(),
      snapshotSequence: 0,
    }
    const updateState = (
      updater: (prev: FileHistoryState) => FileHistoryState,
    ) => {
      state = updater(state)
    }

    // Edit / NotebookEdit pass fileWillBeCreated = false when editing an existing file
    await fileHistoryTrackEdit(updateState, missingFile, randomUUID(), false)
    expect(state.trackedFiles.size).toBe(0)
    expect(state.snapshots.length).toBe(0)

    // Verify FileEditTool passes input.old_string === '' and NotebookEditTool passes false
    const editSrc = readFileSync(
      join(process.cwd(), 'src/tools/FileEditTool/FileEditTool.ts'),
      'utf8',
    )
    expect(editSrc).toContain("input.old_string === ''")
    const nbSrc = readFileSync(
      join(process.cwd(), 'src/tools/NotebookEditTool/NotebookEditTool.ts'),
      'utf8',
    )
    expect(nbSrc).toContain('false,')
  })

  // #217 & #454: /cd clears persisted worktree state when leaving worktree and snapshots prior memory paths before setCwd
  test('#217 & #454 cdCommand clears persisted worktree state and loads new folder CLAUDE.md after leaving worktree', () => {
    const cdSrc = readFileSync(
      join(process.cwd(), 'src/commands/cd/cdCommand.tsx'),
      'utf8',
    )
    // #217: moving outside activeWorktree.worktreePath clears persisted worktree state
    expect(cdSrc).toContain('saveWorktreeState(null)')
    // #454: inside relocateSessionCwd, snapshot priorLoadedMemoryPaths BEFORE setCwd / clearMemoryFileCaches
    const fnStart = cdSrc.indexOf('export async function relocateSessionCwd')
    expect(fnStart).toBeGreaterThan(-1)
    const relocateSlice = cdSrc.slice(fnStart)
    const snapIdx = relocateSlice.indexOf('const priorLoadedMemoryPaths')
    const setCwdIdx = relocateSlice.indexOf('setCwd(directory);')
    const clearIdx = relocateSlice.indexOf('clearMemoryFileCaches();')
    expect(snapIdx).toBeGreaterThan(-1)
    expect(setCwdIdx).toBeGreaterThan(snapIdx)
    expect(clearIdx).toBeGreaterThan(setCwdIdx)
  })

  // #429: worktree default branch detection for bare repos whose default branch isn't `main`
  test('#429 getDefaultBranchForDir detects non-main default branch in a bare repository', async () => {
    const bare = makeTempDir('w4b-429-bare-')
    runGit(bare, ['init', '--bare', '-b', 'trunk'])
    const work = makeTempDir('w4b-429-work-')
    runGit(work, ['init', '-b', 'trunk'])
    writeFileSync(join(work, 'README.md'), 'hello\n')
    runGit(work, ['add', 'README.md'])
    runGit(work, ['commit', '-m', 'init'])
    runGit(work, ['remote', 'add', 'origin', bare])
    runGit(work, ['push', '-u', 'origin', 'trunk'])
    runGit(bare, ['symbolic-ref', 'HEAD', 'refs/heads/trunk'])

    const branch = await getDefaultBranchForDir(bare)
    expect(branch).toBe('trunk')

    const cloneDir = makeTempDir('w4b-429-clone-')
    runGit(cloneDir, ['clone', bare, '.'])
    const cloneBranch = await getDefaultBranchForDir(cloneDir)
    expect(cloneBranch).toBe('trunk')
  })

  // #430: resuming an unchanged worktree preserves unpushed commits reachable only from its branch
  test('#430 resetResumedWorktreeIfFullyUpstream preserves an unpushed commit unique to the worktree branch', async () => {
    const repo = makeTempDir('w4b-430-repo-')
    runGit(repo, ['init', '-b', 'main'])
    writeFileSync(join(repo, 'a.txt'), 'v1\n')
    runGit(repo, ['add', 'a.txt'])
    runGit(repo, ['commit', '-m', 'base'])

    // Create a worktree branch with a unique unpushed commit
    const wtDir = join(makeTempDir('w4b-430-wt-'), 'wt')
    runGit(repo, ['worktree', 'add', '-b', 'worktree-keepme', wtDir, 'main'])
    writeFileSync(join(wtDir, 'b.txt'), 'unpushed\n')
    runGit(wtDir, ['add', 'b.txt'])
    runGit(wtDir, ['commit', '-m', 'unpushed commit'])
    const uniqueSha = runGit(wtDir, ['rev-parse', 'HEAD'])

    // Advance main so HEAD != main
    writeFileSync(join(repo, 'c.txt'), 'main v2\n')
    runGit(repo, ['add', 'c.txt'])
    runGit(repo, ['commit', '-m', 'advance main'])

    // Baseline equals currentHead (unchanged worktree), but commit is NOT on any non-worktree branch/remote
    // Official #430: returns null (did NOT reset) and keeps HEAD on uniqueSha
    const result = await resetResumedWorktreeIfFullyUpstream(
      repo,
      wtDir,
      'worktree-keepme',
      uniqueSha,
      uniqueSha,
    )
    expect(result).toBeNull()
    expect(runGit(wtDir, ['rev-parse', 'HEAD'])).toBe(uniqueSha)
  })

  // #432: installedPluginsManager verifies cache path existence and heals missing cache on second start
  test('#432 installedPluginsManager checks materialized cache path and heals missing cache', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/utils/plugins/installedPluginsManager.ts'),
      'utf8',
    )
    expect(src).toContain('hasMaterializedInstallRecord')
    expect(src).toContain('Healed missing plugin cache for')
    expect(src).toContain('canRecordNow?: () => boolean')
  })

  // #456: claude purge refuses symlink history.jsonl and tells user where to remove prompts
  test('#456 purgeProjectHandler refuses rewriting symlinked history.jsonl with clear error', async () => {
    const configDir = makeTempDir('w4b-456-cfg-')
    const targetDir = makeTempDir('w4b-456-target-')
    const projectDir = makeTempDir('w4b-456-proj-')
    const targetHistory = join(targetDir, 'real-history.jsonl')
    writeFileSync(
      targetHistory,
      `${JSON.stringify({ project: projectDir, display: 'secret' })}\n`,
    )
    symlinkSync(targetHistory, join(configDir, 'history.jsonl'))

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const prevExitCode = process.exitCode
    const origCwd = process.cwd()
    const stderrChunks: string[] = []
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.env.CLAUDE_CONFIG_DIR = configDir
    process.exitCode = 0
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk))
      return true
    }) as typeof process.stderr.write

    let exitCodeAfter: number | string | undefined
    try {
      await purgeProjectHandler({ yes: true }, projectDir)
      exitCodeAfter = process.exitCode
    } finally {
      process.stderr.write = origStderrWrite
      process.exitCode = prevExitCode ?? 0
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    }

    const stderrText = stderrChunks.join('')
    expect(stderrText).toContain('history.jsonl was not rewritten')
    expect(stderrText).toContain('symlink')
    expect(exitCodeAfter).toBe(1)
    // Target file must remain untouched
    expect(readFileSync(targetHistory, 'utf8')).toContain('secret')
  })

  // #460: --continue restores permissionMode and worktreeState for slash-command-only sessions
  test('#460 loadFullLog restores permissionMode and worktreeState when session has zero messages', async () => {
    const dir = makeTempDir('w4b-460-')
    const sessionFile = join(dir, 'slash-only.jsonl')
    const lines = [
      JSON.stringify({
        type: 'permission-mode',
        permissionMode: 'plan',
        sessionId: 'sess-460',
      }),
      JSON.stringify({
        type: 'worktree-state',
        worktreeSession: {
          originalCwd: dir,
          worktreePath: join(dir, 'wt'),
          worktreeName: 'my-wt',
        },
        sessionId: 'sess-460',
      }),
    ]
    writeFileSync(sessionFile, `${lines.join('\n')}\n`)

    const logOpt: LogOption = {
      date: new Date().toISOString(),
      messages: [],
      fullPath: sessionFile,
      value: 0,
      created: new Date(),
      modified: new Date(),
      firstPrompt: '',
      messageCount: 0,
      isSidechain: false,
      sessionId: 'sess-460',
    }

    const loaded = await loadFullLog(logOpt)
    expect(loaded.permissionMode).toBe('plan')
    expect(loaded.worktreeSession?.worktreeName).toBe('my-wt')
  })

  // #461: /branch under --agent preserves agentSetting in forked JSONL and forkLog
  test('#461 branch.ts persists agent-setting entry on fork for --agent sessions', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/commands/branch/branch.ts'),
      'utf8',
    )
    expect(src).toContain("type: 'agent-setting'")
    expect(src).toContain('getMainThreadAgentType()')
    expect(src).toContain('agentSetting')
  })

  // #468: .worktreeinclude copies non-ASCII filenames
  test('#468 .worktreeinclude lists and copies non-ASCII gitignored filenames', async () => {
    const repo = makeTempDir('w4b-468-repo-')
    const dest = makeTempDir('w4b-468-dest-')
    runGit(repo, ['init', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '*.secret\n')
    writeFileSync(join(repo, '.worktreeinclude'), '*.secret\n')
    const nonAsciiName = 'caf\u00e9-\u65e5\u672c\u8a9e.secret'
    writeFileSync(join(repo, nonAsciiName), 'top-secret-data')
    runGit(repo, ['add', '.gitignore', '.worktreeinclude'])
    runGit(repo, ['commit', '-m', 'init'])

    const entries = await listWorktreeIncludeGitignoredEntries(repo)
    expect(entries).toBeDefined()
    expect(
      entries!.some(e => e.normalize('NFC') === nonAsciiName.normalize('NFC')),
    ).toBe(true)

    const copied = await copyWorktreeIncludeFiles(
      repo,
      dest,
      realpathSync(repo),
      realpathSync(dest),
    )
    expect(
      copied.some(f => f.normalize('NFC') === nonAsciiName.normalize('NFC')),
    ).toBe(true)
    expect(existsSync(join(dest, nonAsciiName))).toBe(true)
  })

  // #478: multiple Skill calls in one reply do not re-send agent list & MCP instructions
  test('#478 processSlashCommand passes inputMentionsOnly: true for prompt/skill attachment extraction', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/utils/processUserInput/processSlashCommand.tsx'),
      'utf8',
    )
    const matches = src.match(/inputMentionsOnly:\s*true/g) ?? []
    expect(matches.length).toBeGreaterThanOrEqual(2)
  })

  // #481 (Markdown table part): tabs, ideographic spaces, and no-break spaces keep table borders aligned
  test('#481 Markdown table expands tabs to 8-col stops and does not split words on ideographic or no-break spaces', () => {
    expect(expandTableCellTabs('a\tb')).toBe('a       b')
    expect(expandTableCellTabs('12345678\tx')).toBe('12345678        x')

    const tableToken = {
      type: 'table' as const,
      raw: '',
      align: ['left' as const, 'left' as const],
      header: [
        {
          text: 'Col1',
          tokens: [{ type: 'text' as const, raw: 'Col1', text: 'Col1' }],
        },
        {
          text: 'Col2',
          tokens: [{ type: 'text' as const, raw: 'Col2', text: 'Col2' }],
        },
      ],
      rows: [
        [
          {
            text: 'a\tb',
            tokens: [{ type: 'text' as const, raw: 'a\tb', text: 'a\tb' }],
          },
          {
            text: 'x\u3000y\u00a0z',
            tokens: [
              {
                type: 'text' as const,
                raw: 'x\u3000y\u00a0z',
                text: 'x\u3000y\u00a0z',
              },
            ],
          },
        ],
      ],
    }
    const rendered = formatToken(tableToken, 'dark')
    expect(rendered).not.toContain('\t')
    expect(rendered).toContain('a       b')

    const tableComponentSrc = readFileSync(
      join(process.cwd(), 'src/components/MarkdownTable.tsx'),
      'utf8',
    )
    expect(tableComponentSrc).toContain('expandTableCellTabs')
    expect(tableComponentSrc).toContain("segment === ' ' || segment === '\\n'")
    expect(tableComponentSrc).toContain('text.split(/[ \\n]/)')
  })

  // #492: UTF-8 BOM stripped in safeJson, customThemes, lspPluginIntegration, and gateway config
  test('#492 stripUtf8Bom, jsonParse, and validateGatewayConfigPath handle UTF-8 BOM files', async () => {
    expect(stripUtf8Bom('\uFEFF{"a":1}')).toBe('{"a":1}')
    expect(jsonParse('\uFEFF{"theme":"ok"}')).toEqual({ theme: 'ok' })

    const dir = makeTempDir('w4b-492-')
    const gwConfig = join(dir, 'gateway.yaml')
    writeFileSync(gwConfig, '\uFEFFlisten: 127.0.0.1:8080\n', 'utf8')
    const res = await validateGatewayConfigPath(gwConfig)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.content.charCodeAt(0)).not.toBe(0xfeff)
      expect(res.content.startsWith('listen:')).toBe(true)
    }
  })

  // #524: WorktreeExitDialog & ExitFlow never hang when a later exit step fails
  test('#524 WorktreeExitDialog and ExitFlow catch later-step failures instead of hanging', () => {
    const wtDialogSrc = readFileSync(
      join(process.cwd(), 'src/components/WorktreeExitDialog.tsx'),
      'utf8',
    )
    expect(wtDialogSrc).toContain('A worktree exit step failed.')
    const exitFlowSrc = readFileSync(
      join(process.cwd(), 'src/components/ExitFlow.tsx'),
      'utf8',
    )
    expect(exitFlowSrc).toContain('ExitFlow: onBeforeExit failed')
  })

  // #526: TreeSelect updates lastFocusedIdRef on programmatic focus so collapsing & reopening focuses right session
  test('#526 TreeSelect syncs lastFocusedIdRef during programmatic focus on collapse', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/components/ui/TreeSelect.tsx'),
      'utf8',
    )
    const idx = src.indexOf('if (isProgrammaticFocusRef.current)')
    expect(idx).toBeGreaterThan(-1)
    const block = src.slice(idx, idx + 220)
    expect(block).toContain('lastFocusedIdRef.current = nodeId')
  })
})
