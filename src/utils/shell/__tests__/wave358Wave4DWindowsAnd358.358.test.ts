import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseMcpConfigFromFilePath } from '../../../services/mcp/config.js'
import {
  checkDangerousRmAfterEutPeel,
  checkWindowsDirectHomeRmInCommand,
  maybeAllowAutoModeCheckForWindowsImplicitRm,
} from '../../../tools/BashTool/bashPermissions/dangerousCommandChecks.js'
import {
  CYGWIN_MSYS2_GIT_MAN_PATH_WARNING,
  detectCygwinOrMsys2Git,
  fetchAutoModeGitStatus,
  isCygwinOrMsys2GitPath,
  isWindowsGitManPathOutput,
} from '../../permissions/autoModeGitStatus.js'
import { evaluateWindowsProjectUncLink } from '../../permissions/trustedNetworkDirectories.js'
import {
  getWindowsRipgrepPoolStats,
  resetWindowsRipgrepPoolForTesting,
  ripGrep,
  setWindowsRipgrepWorkerFactoryForTesting,
  shouldReuseWindowsRipgrepProcess,
  type WindowsRipgrepSearchRequest,
} from '../../ripgrep.js'
import {
  buildWindowsStartupProbePlan,
  clearWindowsMappedDriveCacheForTesting,
  extractWindowsDriveLetter,
  isWindowsMappedNetworkDrivePath,
  isWindowsX64ColdStartOptimizationEnabled,
  setShellIfWindowsFastPath,
  shouldSkipWhereCandidateAsCwdShadow,
} from '../../windowsPaths.js'
import {
  buildWaitingBashBootstrapScript,
  computeBashHandOverHmac,
  computeWaitingBashReadyTimeoutMs,
  getWaitingBashState,
  isWindowsBashHeadStartEnabled,
  recordBashCommandLaunch,
  recordWindowsGitBashStartupDuration,
  resetWaitingBashForTesting,
  sanitizeEnvForWarmWindowsGitBash,
  startWaitingBash,
  WINDOWS_BASH_WARM_SHELL_SSH_ASKPASS_NOTE,
  WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS,
} from '../bashProvider.js'
import {
  isPowerShellHeadStartEnabled,
  resetWaitingPowerShellForTesting,
  seedInitialPowerShellHeadStartLaunch,
  startWaitingPowerShell,
} from '../powershellProvider.js'
import {
  checkWindowsGitBashDirectHomeRm,
  evaluateWindowsGitBashAutoModeImplicitRm,
  isRmGuardSupportedForShell,
  normalizePathForGitBashRmGuard,
  renderWindowsGitBashRmStandInScript,
} from '../rmGuard.js'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key])
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const [key, prev] of savedEnv.entries()) {
    if (prev === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prev
    }
  }
  savedEnv.clear()
  resetWindowsRipgrepPoolForTesting()
  clearWindowsMappedDriveCacheForTesting()
  await resetWaitingBashForTesting()
  await resetWaitingPowerShellForTesting()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 4D — Windows optimizations & official v2.1.358', () => {
  describe('1. #358 (v2.1.358): Windows Git Bash auto-mode check for implicit-target rm', () => {
    test('cd out && rm -rf * in Windows Git Bash auto mode is eligible for auto-mode check', () => {
      const verdict = evaluateWindowsGitBashAutoModeImplicitRm(
        'cd out && rm -rf *',
        {
          cwd: 'C:\\Users\\alice\\project',
          mode: 'auto',
          platform: 'win32',
          shell: 'bash',
          homeDir: 'C:\\Users\\alice',
        },
      )
      expect(verdict.eligibleForAutoModeCheck).toBe(true)
      if (verdict.eligibleForAutoModeCheck) {
        expect(verdict.effectiveDir).toBe('/c/Users/alice/project/out')
        expect(verdict.operands).toEqual(['*'])
        expect(verdict.keepPaths).toContain('/c/Users/alice/project')
        expect(verdict.keepPaths).toContain('/c/Users/alice')
      }

      // checkDangerousRmAfterEutPeel marks classifierApprovable: true in auto mode on Windows
      const peelRes = checkDangerousRmAfterEutPeel(
        'cd out && rm -rf *',
        '/c/Users/alice/project',
        {
          mode: 'auto',
          platform: 'win32',
          homeDir: '/c/Users/alice',
        },
      )
      expect(peelRes?.behavior).toBe('ask')
      if (
        peelRes?.behavior === 'ask' &&
        peelRes.decisionReason?.type === 'safetyCheck'
      ) {
        expect(peelRes.decisionReason.classifierApprovable).toBe(true)
      }

      // maybeAllowAutoModeCheckForWindowsImplicitRm upgrades a non-approvable ask
      const upgraded = maybeAllowAutoModeCheckForWindowsImplicitRm(
        'cd dist/cache && rm -rf ./*',
        {
          behavior: 'ask',
          message: 'Dangerous rm',
          decisionReason: {
            type: 'safetyCheck',
            reason: 'Dangerous rm on critical path',
            classifierApprovable: false,
            circuitBreaker: 'dangerousRemoval',
          },
        },
        {
          mode: 'auto',
          cwd: 'C:\\Users\\alice\\project',
          platform: 'win32',
          homeDir: 'C:\\Users\\alice',
        },
      )
      expect(upgraded.behavior).toBe('ask')
      if (
        upgraded.behavior === 'ask' &&
        upgraded.decisionReason?.type === 'safetyCheck'
      ) {
        expect(upgraded.decisionReason.classifierApprovable).toBe(true)
      }
    })

    test('unsafe implicit rm targets (root, home, parent, variable cd, non-auto, PowerShell) stay blocked', () => {
      const unsafeCases = [
        'cd / && rm -rf *',
        'cd ~ && rm -rf *',
        'cd .. && rm -rf *',
        'cd $TARGET && rm -rf *',
        'rm -rf *',
        'cd C:\\Windows && rm -rf *',
      ]
      for (const cmd of unsafeCases) {
        const res = evaluateWindowsGitBashAutoModeImplicitRm(cmd, {
          cwd: 'C:\\Users\\alice\\project',
          mode: 'auto',
          platform: 'win32',
          shell: 'bash',
          homeDir: 'C:\\Users\\alice',
        })
        expect(res.eligibleForAutoModeCheck).toBe(false)
      }

      // Non-auto mode stays unapprovable
      const defaultMode = evaluateWindowsGitBashAutoModeImplicitRm(
        'cd out && rm -rf *',
        {
          cwd: 'C:\\Users\\alice\\project',
          mode: 'default',
          platform: 'win32',
          shell: 'bash',
          homeDir: 'C:\\Users\\alice',
        },
      )
      expect(defaultMode.eligibleForAutoModeCheck).toBe(false)

      // PowerShell is not Git Bash
      expect(
        isRmGuardSupportedForShell({ platform: 'win32', shell: 'bash' }),
      ).toBe(true)
      expect(
        isRmGuardSupportedForShell({ platform: 'win32', shell: 'powershell' }),
      ).toBe(false)

      // Windows Git Bash rm-stand-in converts paths to POSIX
      expect(
        normalizePathForGitBashRmGuard('C:\\Users\\alice\\project', 'win32'),
      ).toBe('/c/Users/alice/project')
      const rendered = renderWindowsGitBashRmStandInScript({
        wordsPath: 'C:\\Temp\\words',
        outcome: 'refused',
        refuse: true,
        keepPaths: ['C:\\Users\\alice', 'C:\\Users\\alice\\project'],
        ownDir: 'C:\\Temp\\rm-guard',
      })
      expect(rendered).toContain("'/c/Temp/words'")
      expect(rendered).toContain("'/c/Users/alice\n/c/Users/alice/project'")
      expect(rendered).toContain("'/c/Temp/rm-guard'")
    })
  })

  describe('2. #431 (v2.1.348): Windows direct Git Bash home-folder rm refusal', () => {
    const homeDir = 'C:\\Users\\alice'

    test('refuses direct rm of home folder across tilde, $HOME, $USERPROFILE, POSIX & Windows paths', () => {
      const blockedCommands = [
        'rm -rf ~',
        'rm -rf ~/',
        'rm -rf ~/*',
        'rm -rf $HOME',
        'rm -rf "$HOME"',
        'rm -rf "${HOME}/"',
        'rm -rf $USERPROFILE',
        'rm -rf /c/Users/alice',
        'rm -rf /C/Users/Alice/',
        'rm -rf /cygdrive/c/Users/alice',
        'rm -rf C:\\Users\\alice',
        'rm -rf C:/Users/alice/*',
        'echo ok && rm -rf ~',
        'cd ~ && rm -rf *',
      ]
      for (const cmd of blockedCommands) {
        const hit = checkWindowsGitBashDirectHomeRm(cmd, {
          platform: 'win32',
          shell: 'bash',
          homeDir,
          cwd: 'C:\\Users\\alice\\project',
        })
        expect(hit?.refused).toBe(true)
        const perm = checkWindowsDirectHomeRmInCommand(cmd, {
          platform: 'win32',
          shell: 'bash',
          homeDir,
          cwd: 'C:\\Users\\alice\\project',
        })
        expect(perm?.behavior).toBe('deny')
      }
    })

    test('does NOT fire inside scripts, bash -c, PowerShell, macOS/Linux, or subdirs under home', () => {
      const allowedOrOtherGateCommands = [
        'bash -c "rm -rf ~"',
        "sh -c 'rm -rf $HOME'",
        './cleanup.sh',
        'bash ./scripts/wipe.sh',
        'rm -rf ~/project/dist',
        'rm -rf /c/Users/alice/project/build',
        'rm -rf "$HOME/tmp/cache"',
        "rm -rf '$HOME'",
      ]
      for (const cmd of allowedOrOtherGateCommands) {
        expect(
          checkWindowsGitBashDirectHomeRm(cmd, {
            platform: 'win32',
            shell: 'bash',
            homeDir,
            cwd: 'C:\\Users\\alice\\project',
          }),
        ).toBeNull()
      }

      // PowerShell excluded
      expect(
        checkWindowsGitBashDirectHomeRm('rm -rf ~', {
          platform: 'win32',
          shell: 'powershell',
          homeDir,
        }),
      ).toBeNull()

      // Non-Windows excluded
      expect(
        checkWindowsGitBashDirectHomeRm('rm -rf ~', {
          platform: 'darwin',
          shell: 'bash',
          homeDir: '/Users/alice',
        }),
      ).toBeNull()
    })
  })

  describe('3. #422 (v2.1.349): Windows auto mode assumes uncommitted work for Cygwin/MSYS2 git', () => {
    test('detects Cygwin/MSYS2 git paths and non-Windows git --man-path output', async () => {
      expect(isCygwinOrMsys2GitPath('/usr/bin/git')).toBe(true)
      expect(isCygwinOrMsys2GitPath('C:\\cygwin64\\bin\\git.exe')).toBe(true)
      expect(isCygwinOrMsys2GitPath('C:\\msys64\\usr\\bin\\git.exe')).toBe(true)
      expect(
        isCygwinOrMsys2GitPath('C:\\Program Files\\Git\\cmd\\git.exe'),
      ).toBe(false)

      expect(
        isWindowsGitManPathOutput('C:/Program Files/Git/mingw64/share/man'),
      ).toBe(true)
      expect(isWindowsGitManPathOutput('/usr/share/man')).toBe(false)

      const pathHit = await detectCygwinOrMsys2Git({
        platform: 'windows',
        gitPath: 'C:\\msys64\\usr\\bin\\git.exe',
      })
      expect(pathHit.isCygwinOrMsys2).toBe(true)
      expect(pathHit.warning).toBe(CYGWIN_MSYS2_GIT_MAN_PATH_WARNING)

      const manPathHit = await detectCygwinOrMsys2Git({
        platform: 'windows',
        gitPath: 'git',
        execGitManPath: async () => '/usr/share/man\n',
      })
      expect(manPathHit.isCygwinOrMsys2).toBe(true)
      expect(manPathHit.reason).toBe('man_path')

      const gitForWindowsOk = await detectCygwinOrMsys2Git({
        platform: 'windows',
        gitPath: 'C:\\Program Files\\Git\\cmd\\git.exe',
        execGitManPath: async () => 'C:/Program Files/Git/mingw64/share/man\n',
      })
      expect(gitForWindowsOk.isCygwinOrMsys2).toBe(false)
    })

    test('fetchAutoModeGitStatus assumes uncommitted work on Windows when git is Cygwin/MSYS2', async () => {
      setEnv('CLAUDE_CODE_AUTO_MODE_GIT_STATUS', '1')
      setEnv('CLAUDE_CODE_AUTO_MODE_GIT_STATUS_UPLOADS', '1')
      const destructiveStatus = await fetchAutoModeGitStatus(
        'Bash',
        { command: 'rm -rf dist' },
        undefined,
        {
          platform: 'windows',
          gitPath: 'C:\\cygwin64\\bin\\git.exe',
        },
      )
      expect(destructiveStatus).not.toBeNull()
      expect(destructiveStatus).toMatchObject({
        modified: 1,
        assumedUncommitted: true,
        warning: CYGWIN_MSYS2_GIT_MAN_PATH_WARNING,
      })

      const uploadStatus = await fetchAutoModeGitStatus(
        'Bash',
        { command: 'git push origin main' },
        undefined,
        {
          platform: 'windows',
          gitPath: '/usr/bin/git',
        },
      )
      expect(uploadStatus).not.toBeNull()
      if (uploadStatus && 'porcelain' in uploadStatus) {
        expect(uploadStatus.assumedUncommitted).toBe(true)
        expect(uploadStatus.porcelain).toContain('Cygwin/MSYS2')
      } else {
        throw new Error('Expected porcelain payload for upload command')
      }
    })
  })

  describe('4. #139 (v2.1.354): Windows UNC-linked project agents, commands, and .mcp.json load after trust', () => {
    test('blocks UNC symlinks before folder trust and allows them once trusted', () => {
      const fakeLinkOps = {
        lstatSyncFn: () => ({ isSymbolicLink: () => true }),
        readlinkSyncFn: () => '\\\\fileserver\\team\\shared-agent.md',
      }

      for (const kind of ['agent', 'command', 'mcp.json'] as const) {
        const untrusted = evaluateWindowsProjectUncLink(
          'C:\\repo\\.claude\\agents\\shared.md',
          {
            kind,
            isFolderTrusted: false,
            platform: 'windows',
            ...fakeLinkOps,
          },
        )
        expect(untrusted.allowed).toBe(false)
        expect(untrusted.isUncLink).toBe(true)

        const trusted = evaluateWindowsProjectUncLink(
          'C:\\repo\\.claude\\agents\\shared.md',
          {
            kind,
            isFolderTrusted: true,
            platform: 'windows',
            ...fakeLinkOps,
          },
        )
        expect(trusted.allowed).toBe(true)
        expect(trusted.isUncLink).toBe(true)
      }

      // Raw NT device-namespace links stay blocked even after folder trust
      const ntBlocked = evaluateWindowsProjectUncLink('C:\\repo\\.mcp.json', {
        kind: 'mcp.json',
        isFolderTrusted: true,
        platform: 'windows',
        lstatSyncFn: () => ({ isSymbolicLink: () => true }),
        readlinkSyncFn: () => '\\??\\UNC\\fileserver\\share\\.mcp.json',
      })
      expect(ntBlocked.allowed).toBe(false)
    })

    test('parseMcpConfigFromFilePath respects folder trust for Windows UNC-linked project .mcp.json', () => {
      const dir = makeTempDir('claude-unc-mcp-')
      const mcpPath = join(dir, '.mcp.json')
      writeFileSync(
        mcpPath,
        JSON.stringify({
          mcpServers: {
            shared: { command: 'node', args: ['server.js'] },
          },
        }),
      )

      const mockUncSymlink = {
        platform: 'windows',
        lstatSyncFn: () => ({ isSymbolicLink: () => true }),
        readlinkSyncFn: () => '\\\\fileserver\\share\\.mcp.json',
      }

      const beforeTrust = parseMcpConfigFromFilePath({
        filePath: mcpPath,
        expandVars: false,
        scope: 'project',
        isFolderTrusted: false,
        ...mockUncSymlink,
      })
      expect(beforeTrust.config).toBeNull()
      expect(beforeTrust.errors[0]?.message).toContain('UNC network share')

      const afterTrust = parseMcpConfigFromFilePath({
        filePath: mcpPath,
        expandVars: false,
        scope: 'project',
        isFolderTrusted: true,
        ...mockUncSymlink,
      })
      expect(afterTrust.config?.mcpServers?.shared).toBeDefined()
    })
  })

  describe('5. #339 (v2.1.352): Windows reusable ripgrep search process for Grep and Glob', () => {
    test('enabled across Bedrock, Vertex, Foundry & 1P; opts out with USE_BUILTIN_RIPGREP=0 + system rg', () => {
      for (const provider of ['firstParty', 'bedrock', 'vertex', 'foundry']) {
        expect(
          shouldReuseWindowsRipgrepProcess({
            platform: 'win32',
            env: { DISABLE_TELEMETRY: '1' },
            mode: 'builtin',
            provider,
          }),
        ).toBe(true)
      }

      expect(
        shouldReuseWindowsRipgrepProcess({
          platform: 'win32',
          env: { USE_BUILTIN_RIPGREP: '0' },
          mode: 'system',
          hasSystemRg: true,
          provider: 'bedrock',
        }),
      ).toBe(false)

      expect(
        shouldReuseWindowsRipgrepProcess({
          platform: 'darwin',
          env: {},
          mode: 'builtin',
        }),
      ).toBe(false)
    })

    test('reuses a single search worker across sequential Grep and Glob calls', async () => {
      const seenRequests: WindowsRipgrepSearchRequest[] = []
      let disposed = false

      setWindowsRipgrepWorkerFactoryForTesting(
        () => ({
          pid: 4242,
          isAlive: () => !disposed,
          run: async req => {
            seenRequests.push(req)
            if (req.args.includes('--files')) {
              return { code: 0, stdout: 'src/a.ts\nsrc/b.ts\n', stderr: '' }
            }
            return { code: 0, stdout: 'src/a.ts:1:hello\n', stderr: '' }
          },
          dispose: () => {
            disposed = true
          },
        }),
        'win32',
      )

      const ctrl = new AbortController()
      const globRes = await ripGrep(
        ['--files', '--glob', '*.ts'],
        '.',
        ctrl.signal,
      )
      const grepRes1 = await ripGrep(['hello'], '.', ctrl.signal)
      const grepRes2 = await ripGrep(['world'], '.', ctrl.signal)

      expect(globRes).toEqual(['src/a.ts', 'src/b.ts'])
      expect(grepRes1).toEqual(['src/a.ts:1:hello'])
      expect(grepRes2).toEqual(['src/a.ts:1:hello'])
      expect(seenRequests.length).toBe(3)

      const stats = getWindowsRipgrepPoolStats()
      expect(stats.spawnCount).toBe(1)
      expect(stats.reuseCount).toBe(2)
      expect(stats.active).toBe(true)
    })
  })

  describe('6. #650 (v2.1.346): Windows PowerShell head-start across Bedrock/Vertex/Foundry & telemetry off', () => {
    test('enabled across all providers and with telemetry disabled; CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1 turns it off', async () => {
      for (const provider of ['firstParty', 'bedrock', 'vertex', 'foundry']) {
        expect(
          isPowerShellHeadStartEnabled({
            platform: 'windows',
            provider,
            sandboxEnabled: false,
            env: {
              DISABLE_TELEMETRY: '1',
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            },
          }),
        ).toBe(true)
      }

      expect(
        isPowerShellHeadStartEnabled({
          platform: 'windows',
          provider: 'vertex',
          sandboxEnabled: false,
          env: { CLAUDE_CODE_DISABLE_SHELL_HEAD_START: '1' },
        }),
      ).toBe(false)

      // Seeding an initial launch template allows head-start before command #1
      seedInitialPowerShellHeadStartLaunch({
        powershellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        cwd: 'C:\\repo',
        env: { PATH: 'C:\\Windows' },
      })
      const disabledStart = await startWaitingPowerShell({
        taskId: 'ps-disable-check',
        outputPath: join(tmpdir(), 'unused-ps-headstart.txt'),
        sandboxEnabled: false,
        platform: 'windows',
        provider: 'foundry',
        env: { CLAUDE_CODE_DISABLE_SHELL_HEAD_START: '1' },
      })
      expect(disabledStart).toBe(false)
    })
  })

  describe('7. #494 (v2.1.348): Windows slow Git Bash (>10s) warm shell & SSH_ASKPASS handling', () => {
    test('detects >10s Git Bash startup, widens ready timeout, and neutralizes SSH_ASKPASS', async () => {
      expect(WINDOWS_SLOW_GIT_BASH_THRESHOLD_MS).toBe(10_000)
      expect(
        isWindowsBashHeadStartEnabled({
          platform: 'windows',
          sandboxEnabled: false,
          env: {},
        }),
      ).toBe(true)
      expect(
        isWindowsBashHeadStartEnabled({
          platform: 'windows',
          sandboxEnabled: false,
          env: { CLAUDE_CODE_DISABLE_SHELL_HEAD_START: '1' },
        }),
      ).toBe(false)

      const fast = recordWindowsGitBashStartupDuration(1_500)
      expect(fast.isSlowGitBashDetected).toBe(false)
      expect(computeWaitingBashReadyTimeoutMs()).toBe(15_000)

      const slow = recordWindowsGitBashStartupDuration(12_500)
      expect(slow.isSlowGitBashDetected).toBe(true)
      expect(slow.readyTimeoutMs).toBeGreaterThanOrEqual(30_000)

      const sanitized = sanitizeEnvForWarmWindowsGitBash({
        PATH: '/usr/bin',
        SSH_ASKPASS: '/usr/bin/ssh-askpass',
        CLAUDE_CODE_BASH_HANDOVER_KEY: 'secret',
      })
      expect(sanitized.env.SSH_ASKPASS_REQUIRE).toBe('never')
      expect(sanitized.env.CLAUDE_CODE_BASH_HANDOVER_KEY).toBeUndefined()
      expect(sanitized.sshAskpassNote).toBe(
        WINDOWS_BASH_WARM_SHELL_SSH_ASKPASS_NOTE,
      )

      // HMAC + bootstrap script sanity
      const hmac = computeBashHandOverHmac('abcd', 'echo hi')
      expect(hmac).toMatch(/^[0-9A-F]{64}$/)
      expect(buildWaitingBashBootstrapScript()).toContain(
        'CLAUDE_CODE_BASH_HANDOVER_PATH',
      )

      // Honors CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1
      recordBashCommandLaunch({
        bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
        cwd: 'C:\\repo',
        env: { PATH: 'C:\\Windows' },
      })
      const started = await startWaitingBash({
        taskId: 'bash-disabled',
        outputPath: join(tmpdir(), 'unused-bash-headstart.txt'),
        sandboxEnabled: false,
        platform: 'windows',
        env: { CLAUDE_CODE_DISABLE_SHELL_HEAD_START: '1' },
      })
      expect(started).toBe(false)
      expect(getWaitingBashState().isBashHeadStartAsked).toBe(true)
    })
  })

  describe('8. #573 (v2.1.347): Windows mapped network drive detection & startup probe deferral', () => {
    test('identifies mapped network drives & UNC shares while excluding local & WSL paths', () => {
      expect(extractWindowsDriveLetter('Z:\\team\\repo')).toBe('Z')
      expect(extractWindowsDriveLetter('/z/team/repo')).toBe('Z')
      expect(extractWindowsDriveLetter('\\\\?\\D:\\work')).toBe('D')

      expect(
        isWindowsMappedNetworkDrivePath('Z:\\team\\repo', {
          platform: 'windows',
          realpathSyncFn: () => '\\\\fileserver\\engineering\\',
        }),
      ).toBe(true)

      expect(
        isWindowsMappedNetworkDrivePath('C:\\Users\\alice\\repo', {
          platform: 'windows',
          realpathSyncFn: () => 'C:\\',
        }),
      ).toBe(false)

      expect(
        isWindowsMappedNetworkDrivePath('\\\\fileserver\\share\\repo', {
          platform: 'windows',
        }),
      ).toBe(true)

      expect(
        isWindowsMappedNetworkDrivePath('\\\\wsl$\\Ubuntu\\home\\alice', {
          platform: 'windows',
        }),
      ).toBe(false)

      // Cross-drive candidate vs mapped network cwd does not falsely flag cwd shadow
      expect(
        shouldSkipWhereCandidateAsCwdShadow(
          'C:\\Program Files\\Git\\cmd\\git.exe',
          'Z:\\team\\repo',
        ),
      ).toBe(false)

      const plan = buildWindowsStartupProbePlan({
        platform: 'win32',
        arch: 'arm64',
        cwd: 'Z:\\team\\repo',
        realpathSyncFn: () => '\\\\fileserver\\share\\',
      })
      expect(plan.isMappedNetworkDrive).toBe(true)
      expect(plan.skipSyncNetworkDriveStats).toBe(true)
      expect(plan.deferRipgrepStatusProbe).toBe(true)
    })
  })

  describe('9. #409 (v2.1.349): Windows x64 cold-start startup optimization', () => {
    test('defers non-critical synchronous startup probes on Windows x64 and runs zero-subprocess fast path', () => {
      expect(
        isWindowsX64ColdStartOptimizationEnabled({
          platform: 'win32',
          arch: 'x64',
          env: {},
        }),
      ).toBe(true)
      expect(
        isWindowsX64ColdStartOptimizationEnabled({
          platform: 'win32',
          arch: 'x64',
          env: { CLAUDE_CODE_DISABLE_STARTUP_WORK_GATE: '1' },
        }),
      ).toBe(false)
      expect(
        isWindowsX64ColdStartOptimizationEnabled({
          platform: 'darwin',
          arch: 'arm64',
          env: {},
        }),
      ).toBe(false)

      const x64Plan = buildWindowsStartupProbePlan({
        platform: 'win32',
        arch: 'x64',
        cwd: 'C:\\Users\\alice\\repo',
        isMappedNetworkDrive: false,
        env: {},
      })
      expect(x64Plan.isWindowsX64).toBe(true)
      expect(x64Plan.deferRipgrepStatusProbe).toBe(true)
      expect(x64Plan.deferSlowGitBashDiscovery).toBe(true)
      expect(x64Plan.prewarmShellHeadStart).toBe(true)

      // Fast path sets SHELL without spawning where.exe/git.exe
      const fakeEnv: NodeJS.ProcessEnv = {}
      const resolved = setShellIfWindowsFastPath({
        platform: 'windows',
        env: fakeEnv,
        checkExists: p => p === 'C:\\Program Files\\Git\\bin\\bash.exe',
      })
      expect(resolved).toBe(true)
      expect(fakeEnv.SHELL).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
      expect(fakeEnv.CLAUDE_CODE_GIT_BASH_PATH).toBe(
        'C:\\Program Files\\Git\\bin\\bash.exe',
      )
    })
  })
})
