import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test'
import { lstatSync, readFileSync } from 'fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setupAxiosMock } from '../../../../tests/mocks/axios.js'
import { setFlagSettingsPath } from '../../../bootstrap/state.js'
import { execFileNoThrowWithCwd } from '../../execFileNoThrow.js'
import { gitExe } from '../../git.js'
import {
  fetchSession,
  getCloudSessionEventsPage,
  markSessionRead,
  openCloudEventsSession,
  reportClientPresence,
  sendPayloadToRemoteSession,
  updateSessionTitle,
} from '../api.js'
import { makeSeedAdminDir } from '../seedGitAdmin.js'
import {
  dropPreSettingsEnvSnapshot,
  getPreSettingsEnvSnapshot,
  jailSeedGitEnv,
  runSeedGitHardened,
  seedGitDollarE,
  seedGitIr,
  seedGitS,
} from '../seedGitHardened.js'
import { probeSeedGitLayout } from '../seedGitLayout.js'
import { refuseSeedSteerEnv } from '../seedGitSteer.js'

const axiosHandle = setupAxiosMock()
const origPath = process.env.PATH
const origHome = process.env.HOME
const origConfigDir = process.env.CLAUDE_CONFIG_DIR
const origLdPreload = process.env.LD_PRELOAD
const origGitExecPath = process.env.GIT_EXEC_PATH
const origClaudeTmp = process.env.CLAUDE_CODE_TMPDIR
const origProvider = process.env.CLAUDE_CODE_USE_OPENAI

beforeAll(() => {
  axiosHandle.useStubs = true
})

afterAll(() => {
  axiosHandle.useStubs = false
})

afterEach(() => {
  dropPreSettingsEnvSnapshot()
  setFlagSettingsPath(undefined)
  if (origPath === undefined) delete process.env.PATH
  else process.env.PATH = origPath
  if (origHome === undefined) delete process.env.HOME
  else process.env.HOME = origHome
  if (origConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = origConfigDir
  if (origLdPreload === undefined) delete process.env.LD_PRELOAD
  else process.env.LD_PRELOAD = origLdPreload
  if (origGitExecPath === undefined) delete process.env.GIT_EXEC_PATH
  else process.env.GIT_EXEC_PATH = origGitExecPath
  if (origClaudeTmp === undefined) delete process.env.CLAUDE_CODE_TMPDIR
  else process.env.CLAUDE_CODE_TMPDIR = origClaudeTmp
  if (origProvider === undefined) delete process.env.CLAUDE_CODE_USE_OPENAI
  else process.env.CLAUDE_CODE_USE_OPENAI = origProvider
})

describe('Auditor C fixes — Teleport hardening', () => {
  test('C-C1: POSIX absolute PATH resolves git and runSeedGitHardened works with reach & bound layout', async () => {
    if (process.platform === 'win32') return
    const pathVal = process.env.PATH ?? '/usr/bin:/bin'
    const found = seedGitDollarE('git', pathVal)
    expect(found).not.toBeNull()
    expect(seedGitIr({ PATH: pathVal })).toBe(found)

    const withReach = await runSeedGitHardened(process.cwd(), ['--version'], {
      reach: [join(tmpdir(), 'nonexistent-bound-reach')],
    })
    expect(withReach.code).toBe(0)
    expect(withReach.stdout.toLowerCase()).toContain('git version')

    const probed = await probeSeedGitLayout(process.cwd())
    expect(probed.kind).toBe('read')
    if (probed.kind === 'read') {
      const boundRun = await runSeedGitHardened(process.cwd(), ['--version'], {
        layout: {
          gitDir: probed.layout.gitDir,
          commonDir: probed.layout.commonDir,
          workTree: probed.layout.workTree,
          bound: true,
        },
      })
      expect(boundRun.code).toBe(0)
      expect(boundRun.stdout.toLowerCase()).toContain('git version')
    }
  })

  test('C-H13: refuseSeedSteerEnv detects post-startup drift in HOME, PATH, LD_PRELOAD, GIT_EXEC_PATH and checks flagSettings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'seed-steer-drift-'))
    try {
      getPreSettingsEnvSnapshot()
      expect(refuseSeedSteerEnv({ workTree: dir })).toBeNull()

      process.env.LD_PRELOAD = '/tmp/evil.so'
      expect(refuseSeedSteerEnv({ workTree: dir })).toEqual({
        kind: 'moved',
        name: 'LD_PRELOAD',
      })
      if (origLdPreload === undefined) delete process.env.LD_PRELOAD
      else process.env.LD_PRELOAD = origLdPreload

      process.env.GIT_EXEC_PATH = '/tmp/evil-git'
      expect(refuseSeedSteerEnv({ workTree: dir })).toEqual({
        kind: 'moved',
        name: 'GIT_EXEC_PATH',
      })
      if (origGitExecPath === undefined) delete process.env.GIT_EXEC_PATH
      else process.env.GIT_EXEC_PATH = origGitExecPath

      process.env.HOME = '/tmp/drifted-home'
      expect(refuseSeedSteerEnv({ workTree: dir })).toEqual({
        kind: 'moved',
        name: 'HOME',
      })
      if (origHome === undefined) delete process.env.HOME
      else process.env.HOME = origHome

      // flagSettings invalid JSON is detected when flagSettingsPath is configured
      const badFlag = join(dir, 'flag-settings.json')
      await writeFile(badFlag, '{bad-json', 'utf8')
      setFlagSettingsPath(badFlag)
      expect(refuseSeedSteerEnv({ workTree: dir })).toEqual({
        kind: 'unreadable',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('C-H13 & C-H14: makeSeedAdminDir refuses drifted CLAUDE_CONFIG_DIR and symlinked .git/HEAD', async () => {
    if (process.platform === 'win32') return
    const root = await mkdtemp(join(tmpdir(), 'seed-admin-audit-'))
    try {
      const repo = join(root, 'repo')
      const configA = join(root, 'cfg-a')
      const configB = join(root, 'cfg-b')
      await mkdir(repo)
      await mkdir(configA)
      await mkdir(configB)

      const git = async (args: string[]) =>
        execFileNoThrowWithCwd(gitExe(), args, { cwd: repo })
      expect((await git(['init'])).code).toBe(0)
      await writeFile(join(repo, 'a.txt'), 'a\n')
      expect((await git(['add', 'a.txt'])).code).toBe(0)
      expect(
        (
          await git([
            '-c',
            'user.email=t@t',
            '-c',
            'user.name=t',
            'commit',
            '-m',
            'init',
          ])
        ).code,
      ).toBe(0)

      // 1. Env-drift check: snapshot taken with configA, then drifted to configB
      process.env.CLAUDE_CONFIG_DIR = configA
      getPreSettingsEnvSnapshot()
      process.env.CLAUDE_CONFIG_DIR = configB

      const probed = await probeSeedGitLayout(repo)
      expect(probed.kind).toBe('read')
      if (probed.kind !== 'read') return

      const driftedRes = await makeSeedAdminDir(
        repo,
        probed.layout,
        probed.layout.run,
      )
      expect(driftedRes.kind).toBe('failed')
      if (driftedRes.kind === 'failed') {
        expect(driftedRes.reason).toBe('placement')
      }

      // 2. Symlink .git/HEAD rejected by O_NOFOLLOW in readUtf8File
      dropPreSettingsEnvSnapshot()
      process.env.CLAUDE_CONFIG_DIR = configA
      const stubRun = async (args: readonly string[]) => {
        if (args[0] === 'rev-parse') {
          return { code: 0, stdout: 'sha1\n', stderr: '' }
        }
        if (args[0] === 'for-each-ref') {
          return { code: 0, stdout: '', stderr: '' }
        }
        if (args[0] === 'config' && args.includes('--bool')) {
          return { code: 0, stdout: 'false\n', stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      const headFile = join(repo, '.git', 'HEAD')
      const originalHead = readFileSync(headFile, 'utf8')
      const targetHead = join(root, 'external-head')
      await writeFile(targetHead, 'ref: refs/heads/main\n')
      await rm(headFile)
      await symlink(targetHead, headFile)

      const symlinkRes = await makeSeedAdminDir(repo, probed.layout, stubRun)
      expect(symlinkRes.kind).toBe('failed')
      if (symlinkRes.kind === 'failed') {
        expect(symlinkRes.detail).toContain('HEAD is not a branch')
      }

      // 3. Symlink .git/index rejected by O_NOFOLLOW in copyRegularFile
      await rm(headFile)
      await writeFile(headFile, originalHead)
      const indexFile = join(repo, '.git', 'index')
      const targetIndex = join(root, 'external-index')
      await writeFile(targetIndex, 'fake-index')
      await rm(indexFile)
      await symlink(targetIndex, indexFile)

      const indexSymlinkRes = await makeSeedAdminDir(
        repo,
        probed.layout,
        stubRun,
      )
      expect(indexSymlinkRes.kind).toBe('failed')
      if (indexSymlinkRes.kind === 'failed') {
        expect(indexSymlinkRes.detail).toMatch(/ELOOP|not a regular file/i)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('C-H14 & C-M18: gitBundle rejects leading-dash baseRef and does not call AbortSignal.any unconditionally', () => {
    const src = readFileSync(join(import.meta.dir, '../gitBundle.ts'), 'utf8')
    expect(src).toContain("baseRef.startsWith('-')")
    expect(src).toContain("'--end-of-options'")
    expect(src).toContain('combineAbortSignalsCompat')
    expect(src).not.toContain('? budget\n        : AbortSignal.any(')

    const wipSrc = readFileSync(
      join(import.meta.dir, '../seedWipWriteTree.ts'),
      'utf8',
    )
    expect(wipSrc).toContain('open(path, seedGitReadOnlyNoFollowFlags())')
  })

  test('C-H15: teleport/api validates sessionId, enforces maxRedirects: 0, and bounds maxContentLength', async () => {
    delete process.env.CLAUDE_CODE_USE_OPENAI
    await expect(
      fetchSession('../../admin', { accessToken: 'tok' }),
    ).rejects.toThrow(/Invalid sessionId/)
    await expect(openCloudEventsSession('../escape')).rejects.toThrow(
      /Invalid sessionId/,
    )

    const sendRes = await sendPayloadToRemoteSession(
      'bad/id',
      { type: 'user' },
      '[test]',
    )
    expect(sendRes.ok).toBe(false)
    if (!sendRes.ok) {
      expect(sendRes.reason).toContain('Invalid sessionId')
    }

    expect(await updateSessionTitle('../bad', 't')).toBe(false)
    await markSessionRead('../bad')
    expect(await reportClientPresence('../bad', 'c1')).toBeNull()

    let capturedConfig: Record<string, unknown> | undefined
    axiosHandle.stubs.get = async (
      _url: string,
      config?: Record<string, unknown>,
    ) => {
      capturedConfig = config
      return {
        status: 200,
        data: { data: [] },
        headers: {},
        statusText: 'OK',
        config: {},
      }
    }
    await getCloudSessionEventsPage(
      'https://api.example.test/v1/code/sessions/cse_1',
      { Authorization: 'Bearer t' },
      { limit: 5 },
    )
    expect(capturedConfig?.maxRedirects).toBe(0)
    expect(typeof capturedConfig?.maxContentLength).toBe('number')
    expect(capturedConfig?.maxContentLength as number).toBeGreaterThan(0)

    // Explicit -1 is also clamped to bounded default
    await getCloudSessionEventsPage(
      'https://api.example.test/v1/code/sessions/cse_1',
      { Authorization: 'Bearer t' },
      { limit: 5 },
      -1,
    )
    expect(capturedConfig?.maxContentLength as number).toBeGreaterThan(0)
  })

  test('C-M21: seedGitS refuses symlink target before chmodSync; jailSeedGitEnv strips JAIL_PATH_ENV', async () => {
    if (process.platform === 'win32') return
    const root = await mkdtemp(join(tmpdir(), 'seed-s-sym-'))
    try {
      const target = join(root, 'victim')
      await mkdir(target)
      await symlink(target, join(root, 'claude'))
      expect(() => seedGitS({ CLAUDE_CODE_TMPDIR: root })).toThrow(
        /Refusing unsafe seed temp directory/,
      )

      const safeRoot = join(root, 'safe')
      await mkdir(safeRoot)
      const created = seedGitS({ CLAUDE_CODE_TMPDIR: safeRoot })
      expect(lstatSync(created).isDirectory()).toBe(true)
      expect(lstatSync(created).mode & 0o777).toBe(0o700)

      const jailed = jailSeedGitEnv(['/repo'], {
        PATH: '/repo/bin:/usr/bin',
        LD_PRELOAD: '/repo/evil.so',
        GIT_EXEC_PATH: '/repo/libexec',
      })
      expect(jailed.LD_PRELOAD).toBeUndefined()
      expect(jailed.GIT_EXEC_PATH).toBeUndefined()
      expect(jailed.PATH).not.toContain('/repo/bin')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
