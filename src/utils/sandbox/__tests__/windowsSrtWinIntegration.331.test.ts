import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  installWindowsSandbox,
  resolveSrtWin,
  SandboxManager as BaseSandboxManager,
} from '@anthropic-ai/sandbox-runtime'
import {
  createSrtWinNativeProvider,
  resolveSrtWinBinaryPath,
} from '../../../../packages/win-sandbox-native/src/index.js'
import { runWithNewHostSession } from '../../sessionHost.js'
import type { SettingsJson } from '../../settings/types.js'
import {
  _resetSandboxHeldStateForTesting,
  convertToSandboxRuntimeConfig,
  estimateWindowsCommandLineUtf16Length,
  isSandboxDisabledThisSession,
  registerWindowsSandboxNativeProvider,
  SandboxInitFailedError,
  SandboxManager,
} from '../sandbox-adapter.js'
import {
  adaptSrtWinNativeProvider,
  createDefaultWindowsSandboxNativeProvider,
  isWindowsCmdExeSlashS,
  WINDOWS_SANDBOX_DEFAULT_PROXY_PORT_RANGE,
} from '../windowsSandbox.js'

const origPlatformDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'platform',
)
const savedStateDir = process.env.SRT_WIN_TEST_STATE_DIR
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeStateScopedSrtWinExe(binPath: string, stateDir: string): string {
  const shimPath = join(stateDir, 'srt-win-shim.sh')
  writeFileSync(
    shimPath,
    `#!/bin/sh\nSRT_WIN_TEST_STATE_DIR=${JSON.stringify(stateDir)} exec ${JSON.stringify(binPath)} "$@"\n`,
    'utf8',
  )
  chmodSync(shimPath, 0o755)
  return shimPath
}

afterEach(async () => {
  if (origPlatformDescriptor) {
    Object.defineProperty(process, 'platform', origPlatformDescriptor)
  }
  if (savedStateDir === undefined) {
    delete process.env.SRT_WIN_TEST_STATE_DIR
  } else {
    process.env.SRT_WIN_TEST_STATE_DIR = savedStateDir
  }
  await SandboxManager.reset()
  _resetSandboxHeldStateForTesting()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Windows srt-win @anthropic-ai/sandbox-runtime integration & cmd.exe /s /c quoting (P0-1, P1-7)', () => {
  test('convertToSandboxRuntimeConfig populates config.windows from trusted sources and ignores untrusted project settings', async () => {
    const platformMod = await import('../../platform.js')
    const settingsMod = await import('../../settings/settings.js')
    const platSpy = spyOn(platformMod, 'getPlatform').mockReturnValue('windows')
    const binPath = resolveSrtWinBinaryPath()!
    const trustedGuid = '33445566-7788-4999-aabb-ccddeeff0011'
    const trustedSettings = {
      sandbox: {
        enabled: true,
        windows: {
          backend: 'sandboxuser',
          sandboxUser: 'ClaudeTrustedUser',
          sublayerGuid: trustedGuid,
          proxyPortRange: [60080, 60089],
        },
      },
    } as unknown as SettingsJson
    const untrustedProjectSettings = {
      sandbox: {
        windows: {
          sandboxUser: 'AttackerUser',
          sublayerGuid: '99999999-9999-4999-9999-999999999999',
          proxyPortRange: [1024, 65535],
        },
      },
    } as unknown as SettingsJson

    const depSpy = spyOn(settingsMod, 'getSettings_DEPRECATED').mockReturnValue(
      trustedSettings,
    )
    const srcSpy = spyOn(
      settingsMod,
      'getSettingsForSource',
    ).mockImplementation(source => {
      if (source === 'userSettings') return trustedSettings
      if (source === 'projectSettings') return untrustedProjectSettings
      return null
    })

    try {
      await runWithNewHostSession({}, async () => {
        const provider = createDefaultWindowsSandboxNativeProvider()
        expect(provider).toBeDefined()
        registerWindowsSandboxNativeProvider(provider!)

        const cfg = convertToSandboxRuntimeConfig(trustedSettings)
        expect(cfg.windows).toBeDefined()
        expect(cfg.windows?.srtWin?.path).toBe(binPath)
        expect(cfg.windows?.sandboxUser).toBe('ClaudeTrustedUser')
        expect(cfg.windows?.sublayerGuid).toBe(trustedGuid)
        expect(cfg.windows?.proxyPortRange).toEqual([
          WINDOWS_SANDBOX_DEFAULT_PROXY_PORT_RANGE[0],
          WINDOWS_SANDBOX_DEFAULT_PROXY_PORT_RANGE[1],
        ])
      })
    } finally {
      platSpy.mockRestore()
      depSpy.mockRestore()
      srcSpy.mockRestore()
    }
  })

  test('on process.platform === "win32", provisioned sandboxuser initializes end-to-end, wraps srt-win exec with live proxy port in [60080, 60089], and revokes ACLs on reset()', async () => {
    const stateDir = makeTempDir('srt-win-e2e-state-')
    const workDir = makeTempDir('srt-win-e2e-work-')

    const binPath = resolveSrtWinBinaryPath()!
    const scopedBinPath = makeStateScopedSrtWinExe(binPath, stateDir)
    installWindowsSandbox({
      srtWin: resolveSrtWin({ path: scopedBinPath }),
      proxyPortRange: [60080, 60089],
    })

    const platformMod = await import('../../platform.js')
    const settingsMod = await import('../../settings/settings.js')
    const platSpy = spyOn(platformMod, 'getPlatform').mockReturnValue('windows')
    const settingsObj = {
      sandbox: {
        enabled: true,
        windows: { backend: 'sandboxuser' as const },
      },
    } as SettingsJson
    const depSpy = spyOn(settingsMod, 'getSettings_DEPRECATED').mockReturnValue(
      settingsObj,
    )
    const srcSpy = spyOn(
      settingsMod,
      'getSettingsForSource',
    ).mockImplementation(source =>
      source === 'userSettings' ? settingsObj : null,
    )
    const initSpy = spyOn(settingsMod, 'getInitialSettings').mockReturnValue(
      settingsObj,
    )

    try {
      await runWithNewHostSession({}, async () => {
        try {
          const provider = adaptSrtWinNativeProvider(
            createSrtWinNativeProvider({
              srtWin: { exe: scopedBinPath, prependArgs: [] },
            }),
          )
          registerWindowsSandboxNativeProvider(provider)

          Object.defineProperty(process, 'platform', {
            value: 'win32',
            configurable: true,
          })

          await SandboxManager.ensureInitializedForWrap({
            keepsSandboxOn: true,
          })
          expect(isSandboxDisabledThisSession()).toBe(false)

          const proxyPort = BaseSandboxManager.getProxyPort()
          expect(typeof proxyPort).toBe('number')
          expect(proxyPort!).toBeGreaterThanOrEqual(60080)
          expect(proxyPort!).toBeLessThanOrEqual(60089)

          const { argv, env } = await SandboxManager.wrapWithSandboxArgv(
            'printf "%s|%s" "$HTTP_PROXY" "$SRT_WIN_SANDBOXED"',
            '/bin/sh',
            undefined,
            undefined,
            workDir,
          )
          expect(argv[0]).toBe(scopedBinPath)
          expect(argv[1]).toBe('--srt-win')
          expect(argv[2]).toBe('exec')

          const child = spawnSync(argv[0]!, argv.slice(1), {
            encoding: 'utf8',
            cwd: workDir,
            env,
          })
          expect(child.status).toBe(0)
          expect(child.stdout).toContain(`:${proxyPort}|1`)

          await SandboxManager.reset()
          const holdersAfterReset = JSON.parse(
            readFileSync(join(stateDir, 'acl-holders.json'), 'utf8'),
          ) as { entries: unknown[] }
          expect(holdersAfterReset.entries).toEqual([])
        } finally {
          await SandboxManager.reset().catch(() => {})
        }
      })
    } finally {
      platSpy.mockRestore()
      depSpy.mockRestore()
      srcSpy.mockRestore()
      initSpy.mockRestore()
    }
  }, 20_000)

  test('on process.platform === "win32", unprovisioned sandboxuser fails closed with not_provisioned instead of srt_win_not_found, while mxc backend initializes without user provisioning', async () => {
    const emptyStateDir = makeTempDir('srt-win-unprov-state-')
    const scopedEmptyBin = makeStateScopedSrtWinExe(
      resolveSrtWinBinaryPath()!,
      emptyStateDir,
    )

    const platformMod = await import('../../platform.js')
    const settingsMod = await import('../../settings/settings.js')
    const platSpy = spyOn(platformMod, 'getPlatform').mockReturnValue('windows')
    const sandboxUserSettings = {
      sandbox: {
        enabled: true,
        windows: { backend: 'sandboxuser' as const },
      },
    } as SettingsJson
    const depSpy = spyOn(settingsMod, 'getSettings_DEPRECATED').mockReturnValue(
      sandboxUserSettings,
    )
    const srcSpy = spyOn(
      settingsMod,
      'getSettingsForSource',
    ).mockImplementation(source =>
      source === 'userSettings' ? sandboxUserSettings : null,
    )
    const initSpy = spyOn(settingsMod, 'getInitialSettings').mockReturnValue(
      sandboxUserSettings,
    )

    try {
      await runWithNewHostSession({}, async () => {
        try {
          const provider = adaptSrtWinNativeProvider(
            createSrtWinNativeProvider({
              srtWin: { exe: scopedEmptyBin, prependArgs: [] },
            }),
          )
          registerWindowsSandboxNativeProvider(provider)

          Object.defineProperty(process, 'platform', {
            value: 'win32',
            configurable: true,
          })

          let caught: unknown
          try {
            await SandboxManager.ensureInitializedForWrap({
              keepsSandboxOn: false,
            })
          } catch (err) {
            caught = err
          }
          expect(caught).toBeInstanceOf(SandboxInitFailedError)
          expect((caught as Error).message).not.toContain(
            'no srt-win path configured',
          )
          expect((caught as Error).message).toContain('not provisioned')
          expect(isSandboxDisabledThisSession()).toBe(true)
        } finally {
          await SandboxManager.reset().catch(() => {})
        }
      })

      const mxcSettings = {
        sandbox: {
          enabled: true,
          windows: { backend: 'mxc' as const },
        },
      } as SettingsJson
      depSpy.mockReturnValue(mxcSettings)
      srcSpy.mockImplementation(source =>
        source === 'userSettings' ? mxcSettings : null,
      )
      initSpy.mockReturnValue(mxcSettings)

      await runWithNewHostSession({}, async () => {
        try {
          registerWindowsSandboxNativeProvider({
            kind: 'bun-ant',
            hasMxcSdk: true,
            async checkStatus() {
              return {
                user: { provisioned: false, credPresent: false },
                wfp: { state: 'absent' },
              }
            },
            async install() {
              return { status: 0, stdout: '{}', stderr: '' }
            },
            async uninstall() {
              return { status: 0, stdout: '{}', stderr: '' }
            },
            async probeMxc() {
              return {
                tier: 'base-container',
                needsDaclAugmentation: false,
                probes: {
                  baseContainerSupportsDenyPaths: true,
                  baseContainerSupportsIdentitylessLoopbackProxy: true,
                  baseContainerSupportsIngressHostLoopbackAllow: true,
                  uiCapabilities: {
                    canBlockClipboardRead: true,
                    canBlockClipboardWrite: true,
                    canBlockInputInjection: true,
                  },
                },
              }
            },
          })

          Object.defineProperty(process, 'platform', {
            value: 'win32',
            configurable: true,
          })

          await SandboxManager.ensureInitializedForWrap({
            keepsSandboxOn: true,
          })
          expect(isSandboxDisabledThisSession()).toBe(false)
        } finally {
          await SandboxManager.reset().catch(() => {})
        }
      })
    } finally {
      platSpy.mockRestore()
      depSpy.mockRestore()
      srcSpy.mockRestore()
      initSpy.mockRestore()
    }
  })

  test('P1-7: cmd.exe /d /s /c wraps payload in outer quotes without backslash-escaping inner quotes', async () => {
    const platformMod = await import('../../platform.js')
    const settingsMod = await import('../../settings/settings.js')
    const platSpy = spyOn(platformMod, 'getPlatform').mockReturnValue('windows')
    const settingsObj = {
      sandbox: {
        enabled: false,
        windows: { backend: 'sandboxuser' as const },
      },
    } as SettingsJson
    const depSpy = spyOn(settingsMod, 'getSettings_DEPRECATED').mockReturnValue(
      settingsObj,
    )
    const srcSpy = spyOn(
      settingsMod,
      'getSettingsForSource',
    ).mockImplementation(source =>
      source === 'userSettings' ? settingsObj : null,
    )

    try {
      await runWithNewHostSession({}, async () => {
        const provider = createDefaultWindowsSandboxNativeProvider()
        registerWindowsSandboxNativeProvider(provider!)

        const cmdWithQuotedExe = '"C:\\Program Files\\Git\\bin\\git.exe" status'
        expect(
          isWindowsCmdExeSlashS('cmd.exe', [
            '/d',
            '/s',
            '/c',
            cmdWithQuotedExe,
          ]),
        ).toBe(true)
        expect(
          isWindowsCmdExeSlashS('C:\\Windows\\System32\\cmd.exe', [
            '/d',
            '/s',
            '/c',
            cmdWithQuotedExe,
          ]),
        ).toBe(true)
        expect(
          isWindowsCmdExeSlashS('powershell.exe', [
            '-NoProfile',
            '-Command',
            cmdWithQuotedExe,
          ]),
        ).toBe(false)

        const wrappedString = await SandboxManager.wrapWithSandbox(
          cmdWithQuotedExe,
          'cmd.exe',
        )
        const afterSlashC = wrappedString.split('/c ')[1]!
        expect(afterSlashC).toBe(`"${cmdWithQuotedExe}"`)
        const cmdExeInterpreted =
          afterSlashC.startsWith('"') && afterSlashC.endsWith('"')
            ? afterSlashC.slice(1, -1)
            : afterSlashC
        expect(cmdExeInterpreted).toBe(cmdWithQuotedExe)
        expect(cmdExeInterpreted.startsWith('\\"')).toBe(false)

        const estimatedLen = estimateWindowsCommandLineUtf16Length('cmd.exe', [
          '/d',
          '/s',
          '/c',
          cmdWithQuotedExe,
        ])
        expect(estimatedLen).toBe(
          `cmd.exe /d /s /c "${cmdWithQuotedExe}"`.length,
        )
      })
    } finally {
      platSpy.mockRestore()
      depSpy.mockRestore()
      srcSpy.mockRestore()
    }
  })
})
