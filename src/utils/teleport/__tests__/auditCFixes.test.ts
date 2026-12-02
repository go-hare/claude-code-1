import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from 'bun:test'
import { lstatSync, readFileSync, constants as fsConstants } from 'fs'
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
import { createAndUploadGitBundle } from '../gitBundle.js'
import { makeSeedAdminDir } from '../seedGitAdmin.js'
import {
  findDriftedEnvKey as findDriftedEnvKeyBase,
  seedGitReadOnlyNoFollowFlags,
} from '../seedGitEnvSnapshot.js'
import {
  dropPreSettingsEnvSnapshot,
  getPreSettingsEnvSnapshot,
  jailSeedGitEnv,
  runSeedGitHardened,
  seedGitDollarE,
  seedGitIr,
  seedGitJ,
  seedGitS,
} from '../seedGitHardened.js'
import { probeSeedGitLayout } from '../seedGitLayout.js'
import { refuseSeedSteerEnv } from '../seedGitSteer.js'
import { buildSeedWipCommit } from '../seedWipWriteTree.js'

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

  test('C-H14 & R3-M16: gitBundle rejects leading-dash baseRef; buildSeedWipCommit rejects symlinked .git/info dir', async () => {
    if (process.platform === 'win32') return
    const root = await mkdtemp(join(tmpdir(), 'seed-wip-symlink-'))
    try {
      const repo = join(root, 'repo')
      const extInfo = join(root, 'external-info')
      await mkdir(repo)
      await mkdir(extInfo)
      const git = async (args: string[]) =>
        execFileNoThrowWithCwd(gitExe(), args, { cwd: repo })
      expect((await git(['init'])).code).toBe(0)
      await writeFile(join(repo, 'a.txt'), 'v1\n')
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

      // Leading-dash baseRef must be refused behaviorally before invoking git
      const badBundle = await createAndUploadGitBundle(
        {
          oauthToken: 'test-token',
          sessionId: 'sess_test',
          baseUrl: 'https://api.example.test',
        },
        { cwd: repo, baseRef: '--exec=evil', forceScope: 'squashed' },
      )
      expect(badBundle.success).toBe(false)
      if (!badBundle.success) {
        expect(badBundle.error).toContain('Invalid baseRef')
      }

      // Make a working-tree change so buildSeedWipCommit inspects .git/info/attributes
      await writeFile(join(repo, 'a.txt'), 'v2\n')
      await writeFile(join(extInfo, 'attributes'), '*.txt text\n')
      const infoDir = join(repo, '.git', 'info')
      await rm(infoDir, { recursive: true, force: true })
      await symlink(extInfo, infoDir)

      const probed = await probeSeedGitLayout(repo)
      expect(probed.kind).toBe('read')
      if (probed.kind !== 'read') return

      const res = await buildSeedWipCommit(repo, probed.layout)
      expect(res.kind).toBe('failed')
      if (res.kind === 'failed') {
        expect(res.step).toBe('check-attr')
        expect(res.detail).toContain('could not be read as a plain file')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('R3-C1: jailSeedGitEnv blocks paths with spaces, empty segments, relative paths, and $ORIGIN tokens', () => {
    if (process.platform === 'win32') return
    const reach = ['/tmp/my repo']
    const jailed = jailSeedGitEnv(
      reach,
      {
        PATH: '/usr/bin:/tmp/my repo/bin',
        GIT_EXEC_PATH: '/tmp/my repo/libexec',
        DYLD_LIBRARY_PATH: '/tmp/my repo/lib',
        LD_LIBRARY_PATH: ':/usr/lib',
        LD_PRELOAD: './evil.so',
        LD_AUDIT: '/usr/lib/$ORIGIN/../../evil.so',
        DYLD_FRAMEWORK_PATH: '/usr/lib',
      },
      '/tmp/my repo',
    )
    expect(jailed.PATH).toBe('/usr/bin')
    expect(jailed.GIT_EXEC_PATH).toBeUndefined()
    expect(jailed.DYLD_LIBRARY_PATH).toBeUndefined()
    expect(jailed.LD_LIBRARY_PATH).toBeUndefined()
    expect(jailed.LD_PRELOAD).toBeUndefined()
    expect(jailed.LD_AUDIT).toBeUndefined()
    // Clean absolute path outside reach is preserved
    expect(jailed.DYLD_FRAMEWORK_PATH).toBe('/usr/lib')

    // Trailing empty segment & double-colon in LD_LIBRARY_PATH fail closed
    expect(
      jailSeedGitEnv(reach, { LD_LIBRARY_PATH: '/usr/lib:' }).LD_LIBRARY_PATH,
    ).toBeUndefined()
    expect(
      jailSeedGitEnv(reach, { LD_LIBRARY_PATH: '/usr/lib::/lib' })
        .LD_LIBRARY_PATH,
    ).toBeUndefined()
    // Space-separated LD_PRELOAD with one segment under reach fails closed
    expect(
      jailSeedGitEnv(reach, {
        LD_PRELOAD: '/usr/lib/ok.so /tmp/my repo/evil.so',
      }).LD_PRELOAD,
    ).toBeUndefined()
    // Clean GIT_EXEC_PATH & LD_PRELOAD outside reach remain preserved
    const clean = jailSeedGitEnv(reach, {
      GIT_EXEC_PATH: '/usr/libexec/git-core',
      LD_PRELOAD: '/usr/lib/libok1.so /usr/lib/libok2.so',
    })
    expect(clean.GIT_EXEC_PATH).toBe('/usr/libexec/git-core')
    expect(clean.LD_PRELOAD).toBe('/usr/lib/libok1.so /usr/lib/libok2.so')
  })

  test('R3-H5 & R3-L21: findDriftedEnvKey detects deleted steered env vars under allowTrustedOverlay; nofollow flags match platform', () => {
    const prevTmpdir = process.env.TMPDIR
    try {
      process.env.TMPDIR = '/var/tmp/original-r3-h5'
      getPreSettingsEnvSnapshot()
      expect(seedGitJ()?.TMPDIR).toBe('/var/tmp/original-r3-h5')

      // Deleting TMPDIR (current === undefined) must NOT silently match empty trustedOverlay
      expect(
        findDriftedEnvKeyBase(['TMPDIR'], {
          currentEnv: {},
          allowTrustedOverlay: true,
          trustedOverlay: {},
        }),
      ).toBe('TMPDIR')

      // Explicit matching non-undefined trustedOverlay value IS allowed
      expect(
        findDriftedEnvKeyBase(['TMPDIR'], {
          currentEnv: { TMPDIR: '/var/tmp/trusted-overlay' },
          allowTrustedOverlay: true,
          trustedOverlay: { TMPDIR: '/var/tmp/trusted-overlay' },
        }),
      ).toBeUndefined()

      // Explicit undefined in trustedOverlay still does not mask deletion
      expect(
        findDriftedEnvKeyBase(['TMPDIR'], {
          currentEnv: {},
          allowTrustedOverlay: true,
          trustedOverlay: { TMPDIR: undefined },
        }),
      ).toBe('TMPDIR')
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevTmpdir
    }

    const flags = seedGitReadOnlyNoFollowFlags()
    if (process.platform === 'win32') {
      expect(flags).toBe(fsConstants.O_RDONLY)
    } else {
      expect(flags).toBe(
        fsConstants.O_RDONLY |
          (fsConstants.O_NOFOLLOW ?? 0) |
          (fsConstants.O_NONBLOCK ?? 0),
      )
    }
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
