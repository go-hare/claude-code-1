import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  executeEffort,
  setUltracodeEffort,
} from '../../../commands/effort/effort.js'
import {
  validateGitWorktreeBacklinkTrust,
  validateWindowsGitBashLinkWrite,
  WINDOWS_GIT_BASH_LINK_ASK_MESSAGE,
  WINDOWS_GIT_BASH_LINK_COMPLEX_MESSAGE,
} from '../../../tools/BashTool/bashSecurity.js'
import type { ToolPermissionContext } from '../../../Tool.js'
import {
  clearCustomHeadersHelperCache,
  resolveCustomHeadersFromHelper,
} from '../../auth/customHeadersHelper.js'
import { resolveSandboxRuntimeOnPath } from '../../sandbox/adapter/diagnostics.js'
import {
  SandboxNetworkVerdictCache,
  wrapSandboxAskCallbackWithPermissionMode,
} from '../../sandbox/sandboxNetworkDecision.js'
import { runWithNewHostSession } from '../../sessionHost.js'
import { shouldSkipTccProtectedPathForWatchedCwds } from '../../settings/changeDetector.js'
import * as mdmSettings from '../../settings/mdm/settings.js'
import {
  resetRemoteSettingsStateForTesting,
  setVerifiedRemoteSettingsForTesting,
} from '../../settings/remoteSettingsState.js'
import { getSettingsForSource } from '../../settings/settings.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
import {
  _resetForTesting as resetAutoModeState,
  setAutoModeActive,
} from '../autoModeState.js'
import { isSandboxAutoAllowSuspended } from '../ruleMatching.js'

function makeBaseContext(
  overrides: Partial<ToolPermissionContext> = {},
): ToolPermissionContext {
  return {
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
    ...overrides,
  }
}

describe('Lane R1 post-review fixes — Permissions, Settings, Sandbox, Bash & Effort (2.1.339–2.1.345)', () => {
  afterEach(() => {
    resetAutoModeState()
    resetRemoteSettingsStateForTesting()
    mdmSettings.clearMdmSettingsCache()
    resetSettingsCache()
    clearCustomHeadersHelperCache()
  })

  test('#245 CRITICAL: MDM settings refresh on auto mode entry never wipes MDM cache via clearMdmSettingsCache', async () => {
    // Verify production source uses refreshMdmSettings + setMdmSettingsCache and
    // never calls clearMdmSettingsCache inside transitionPermissionMode.
    const permSetupSrc = await Bun.file(
      join(import.meta.dir, '../permissionSetup.ts'),
    ).text()
    const autoEntryIdx = permSetupSrc.indexOf(
      'checkManagedDisableAutoModeOnEntry',
    )
    expect(autoEntryIdx).toBeGreaterThan(-1)
    const snippet = permSetupSrc.slice(autoEntryIdx, autoEntryIdx + 600)
    expect(snippet).not.toContain('clearMdmSettingsCache')
    expect(snippet).toContain('refreshMdmSettings')
    expect(snippet).toContain('setMdmSettingsCache')

    // Behavior test: seed MDM settings, refresh via refreshMdmSettings +
    // setMdmSettingsCache + resetSettingsCache, and verify MDM settings remain
    // intact and disableAutoMode is readable.
    const initialMdm = {
      settings: { disableAutoMode: 'disable' as const },
      errors: [],
    }
    const emptyHkcu = { settings: {}, errors: [] }
    mdmSettings.setMdmSettingsCache(initialMdm, emptyHkcu)
    resetSettingsCache()
    expect(mdmSettings.getMdmSettings().settings.disableAutoMode).toBe(
      'disable',
    )

    const refreshSpy = spyOn(
      mdmSettings,
      'refreshMdmSettings',
    ).mockResolvedValue({
      mdm: initialMdm,
      hkcu: emptyHkcu,
    })
    const clearSpy = spyOn(mdmSettings, 'clearMdmSettingsCache')
    try {
      const { mdm, hkcu } = await mdmSettings.refreshMdmSettings()
      mdmSettings.setMdmSettingsCache(mdm, hkcu)
      resetSettingsCache()
      expect(clearSpy).not.toHaveBeenCalled()
      expect(refreshSpy).toHaveBeenCalledTimes(1)
      expect(mdmSettings.getMdmSettings().settings.disableAutoMode).toBe(
        'disable',
      )
      expect(getSettingsForSource('policySettings')?.disableAutoMode).toBe(
        'disable',
      )
    } finally {
      refreshSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })

  test('#56: wrapSandboxAskCallbackWithPermissionMode respects denyInsteadOfPrompting and caches verdicts per host', async () => {
    let askCalls = 0
    const denyCtx = makeBaseContext({
      mode: 'auto',
      denyInsteadOfPrompting: true,
      shouldAvoidPermissionPrompts: false,
    })
    const wrappedDeny = wrapSandboxAskCallbackWithPermissionMode({
      ask: async () => {
        askCalls++
        return true
      },
      getPermissionContext: () => denyCtx,
      getMessages: () => [],
      getTools: () => [],
    })
    // In test mode TRANSCRIPT_CLASSIFIER is unavailable; denyInsteadOfPrompting
    // must fail closed without invoking ask().
    expect(await wrappedDeny({ host: 'api.example.com', port: 443 })).toBe(
      false,
    )
    expect(askCalls).toBe(0)

    // Interactive auto mode without denyInsteadOfPrompting falls back to ask().
    const interactiveCtx = makeBaseContext({
      mode: 'auto',
      denyInsteadOfPrompting: false,
      shouldAvoidPermissionPrompts: false,
    })
    const wrappedInteractive = wrapSandboxAskCallbackWithPermissionMode({
      ask: async () => {
        askCalls++
        return true
      },
      getPermissionContext: () => interactiveCtx,
      getMessages: () => [],
      getTools: () => [],
    })
    expect(
      await wrappedInteractive({ host: 'api.example.com', port: 443 }),
    ).toBe(true)
    expect(askCalls).toBe(1)

    // Per-host verdict cache reuses allow verdicts for same transcript watermark.
    const cache = new SandboxNetworkVerdictCache()
    let runCalls = 0
    const watermark = { messageCount: 2, lastMessageUuid: 'u-2' }
    const v1 = await cache.getOrClassify(
      'pkg.dev',
      443,
      watermark,
      async () => {
        runCalls++
        return { allow: true, unavailable: false, transcriptTooLong: false }
      },
    )
    const v2 = await cache.getOrClassify(
      'pkg.dev',
      443,
      watermark,
      async () => {
        runCalls++
        return { allow: false, unavailable: false, transcriptTooLong: false }
      },
    )
    expect(v1).toBe(true)
    expect(v2).toBe(true)
    expect(runCalls).toBe(1)
  })

  test('#222: metadata-only $schema remote settings do not shadow MDM managed settings', () => {
    mdmSettings.setMdmSettingsCache(
      {
        settings: { sandbox: { failIfUnavailable: true } },
        errors: [],
      },
      { settings: {}, errors: [] },
    )
    setVerifiedRemoteSettingsForTesting({
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
    })
    resetSettingsCache()

    // Remote only had $schema -> must fall through to MDM!
    const policy = getSettingsForSource('policySettings')
    expect(policy?.sandbox?.failIfUnavailable).toBe(true)

    // When remote has a real recognized setting key alongside $schema, remote wins.
    setVerifiedRemoteSettingsForTesting({
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      model: 'claude-sonnet-5',
    })
    resetSettingsCache()
    const policyWithRemote = getSettingsForSource('policySettings')
    expect(policyWithRemote?.model).toBe('claude-sonnet-5')
  })

  test('#330/#47: macOS TCC subdir skipping only applies when watching $HOME, not projects inside ~/Documents or ~/Desktop', () => {
    const home = '/Users/alice'
    // Project lives explicitly inside ~/Documents -> MUST NOT be skipped!
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Documents/my-app/.claude',
        ['/Users/alice/Documents/my-app'],
        home,
        'darwin',
      ),
    ).toBe(false)
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Desktop/demo/.claude',
        ['/Users/alice/Desktop/demo'],
        home,
        'darwin',
      ),
    ).toBe(false)
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Downloads/repo/.claude',
        ['/Users/alice/Downloads/repo'],
        home,
        'darwin',
      ),
    ).toBe(false)

    // Running directly in $HOME -> TCC subdirs ARE skipped!
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Documents',
        ['/Users/alice'],
        home,
        'darwin',
      ),
    ).toBe(true)
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Desktop',
        ['/Users/alice'],
        home,
        'darwin',
      ),
    ).toBe(true)

    // Mixed multi-session host: $HOME + ~/Documents/my-app watches my-app but skips ~/Desktop
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Documents/my-app/.claude',
        ['/Users/alice', '/Users/alice/Documents/my-app'],
        home,
        'darwin',
      ),
    ).toBe(false)
    expect(
      shouldSkipTccProtectedPathForWatchedCwds(
        '/Users/alice/Desktop',
        ['/Users/alice', '/Users/alice/Documents/my-app'],
        home,
        'darwin',
      ),
    ).toBe(true)
  })

  test('#352: isSandboxAutoAllowSuspended covers plan-acting-as-auto and permissionLayers blanket Bash ask rules', () => {
    // Plan entered from auto
    expect(
      isSandboxAutoAllowSuspended(
        makeBaseContext({ mode: 'plan', prePlanMode: 'auto' }),
      ),
    ).toBe(true)

    // Plan while autoModeActive is true
    setAutoModeActive(true)
    expect(
      isSandboxAutoAllowSuspended(
        makeBaseContext({ mode: 'plan', prePlanMode: 'default' }),
      ),
    ).toBe(true)
    setAutoModeActive(false)

    // Ordinary plan mode from default does not suspend
    expect(
      isSandboxAutoAllowSuspended(
        makeBaseContext({ mode: 'plan', prePlanMode: 'default' }),
      ),
    ).toBe(false)

    // permissionLayers carrying flag_settings blanket Bash ask rule
    expect(
      isSandboxAutoAllowSuspended(makeBaseContext({ mode: 'default' }), {
        permissionLayers: [
          {
            kind: 'flag_settings',
            settings: { permissions: { ask: ['Bash'] } },
          },
        ],
      }),
    ).toBe(true)

    // permissionLayers carrying permission_mode=auto
    expect(
      isSandboxAutoAllowSuspended(makeBaseContext({ mode: 'default' }), {
        permissionLayers: [{ kind: 'permission_mode', mode: 'auto' }],
      }),
    ).toBe(true)

    // permissionLayers carrying non-Bash ask rule does not suspend
    expect(
      isSandboxAutoAllowSuspended(makeBaseContext({ mode: 'default' }), {
        permissionLayers: [
          {
            kind: 'flag_settings',
            settings: { permissions: { ask: ['WebFetch'] } },
          },
        ],
      }),
    ).toBe(false)
  })

  test('#356: resolveSandboxRuntimeOnPath checks execute bit via accessSync(X_OK) on POSIX', () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'srt-path-probe-'))
    try {
      const binPath = join(dir, 'srt')
      writeFileSync(binPath, '#!/bin/sh\necho ok\n')
      chmodSync(binPath, 0o644) // readable, NOT executable
      const nonExec = resolveSandboxRuntimeOnPath({
        env: { PATH: dir },
        homeDir: dir,
      })
      expect(nonExec.found).toBe(false)

      chmodSync(binPath, 0o755) // executable
      const exec = resolveSandboxRuntimeOnPath({
        env: { PATH: dir },
        homeDir: dir,
      })
      expect(exec.found).toBe(true)
      expect(exec.path).toBe(binPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#259 & P2: validateWindowsGitBashLinkWrite allows benign quoted echo redirect while catching dynamic targets & links', () => {
    // Benign quoted variable echo to literal file -> passthrough
    const benign = validateWindowsGitBashLinkWrite(
      {
        originalCommand: 'echo "$MSG" > out.txt',
        baseCommand: 'echo',
        unquotedContent: 'echo  > out.txt',
        fullyUnquotedContent: 'echo  > out.txt',
        fullyUnquotedPreStrip: 'echo  > out.txt',
        unquotedKeepQuoteChars: 'echo "" > out.txt',
      },
      'win32',
    )
    expect(benign.behavior).toBe('passthrough')

    // Dynamic redirect target -> ask (complex)
    const dynRedirect = validateWindowsGitBashLinkWrite(
      {
        originalCommand: 'echo hello > $OUT',
        baseCommand: 'echo',
        unquotedContent: 'echo hello > $OUT',
        fullyUnquotedContent: 'echo hello > $OUT',
        fullyUnquotedPreStrip: 'echo hello > $OUT',
        unquotedKeepQuoteChars: 'echo hello > $OUT',
      },
      'win32',
    )
    expect(dynRedirect.behavior).toBe('ask')
    if (dynRedirect.behavior === 'ask') {
      expect(dynRedirect.message).toBe(WINDOWS_GIT_BASH_LINK_COMPLEX_MESSAGE)
    }

    // Unquoted variable path target in mutating command -> ask (complex)
    const dynRm = validateWindowsGitBashLinkWrite(
      {
        originalCommand: 'rm $TARGET',
        baseCommand: 'rm',
        unquotedContent: 'rm $TARGET',
        fullyUnquotedContent: 'rm $TARGET',
        fullyUnquotedPreStrip: 'rm $TARGET',
        unquotedKeepQuoteChars: 'rm $TARGET',
      },
      'win32',
    )
    expect(dynRm.behavior).toBe('ask')
    if (dynRm.behavior === 'ask') {
      expect(dynRm.message).toBe(WINDOWS_GIT_BASH_LINK_COMPLEX_MESSAGE)
    }

    // Link-creating command -> ask (link)
    const lnCmd = validateWindowsGitBashLinkWrite(
      {
        originalCommand: 'ln -s target link',
        baseCommand: 'ln',
        unquotedContent: 'ln -s target link',
        fullyUnquotedContent: 'ln -s target link',
        fullyUnquotedPreStrip: 'ln -s target link',
        unquotedKeepQuoteChars: 'ln -s target link',
      },
      'win32',
    )
    expect(lnCmd.behavior).toBe('ask')
    if (lnCmd.behavior === 'ask') {
      expect(lnCmd.message).toBe(WINDOWS_GIT_BASH_LINK_ASK_MESSAGE)
    }

    // Non-git command passes through validateGitWorktreeBacklinkTrust (uses getCwd())
    const nonGit = validateGitWorktreeBacklinkTrust({
      originalCommand: 'ls -la',
      baseCommand: 'ls',
      unquotedContent: 'ls -la',
      fullyUnquotedContent: 'ls -la',
      fullyUnquotedPreStrip: 'ls -la',
      unquotedKeepQuoteChars: 'ls -la',
    })
    expect(nonGit.behavior).toBe('passthrough')
  })

  test('#124: /effort ultracode is rejected when managed lockedEffortLevel is set', () => {
    mdmSettings.setMdmSettingsCache(
      {
        settings: { lockedEffortLevel: 'medium' },
        errors: [],
      },
      { settings: {}, errors: [] },
    )
    resetSettingsCache()

    const ultraRes = setUltracodeEffort('claude-opus-4-7', false)
    expect(ultraRes.effortUpdate).toBeUndefined()
    expect(ultraRes.message).toContain('lockedEffortLevel')
    expect(ultraRes.message).toContain('medium')

    const levelRes = executeEffort('high', 'claude-opus-4-7', false)
    expect(levelRes.effortUpdate).toBeUndefined()
    expect(levelRes.message).toContain('lockedEffortLevel')

    const autoRes = executeEffort('auto', 'claude-opus-4-7', false)
    expect(autoRes.effortUpdate).toBeUndefined()
    expect(autoRes.message).toContain('lockedEffortLevel')
  })

  test('#199 P2: customHeadersHelper cache is isolated per SessionHost via HostSlot', async () => {
    let hostACalls = 0
    let hostBCalls = 0
    await runWithNewHostSession(
      { id: 'custom-headers-host-a', cwd: '/tmp', originalCwd: '/tmp' },
      async () => {
        const resA1 = resolveCustomHeadersFromHelper({
          command: 'emit-token',
          nowMs: 1_000,
          execFn: () => {
            hostACalls++
            return JSON.stringify({ 'X-Host': 'A' })
          },
        })
        expect(resA1).toEqual({ 'X-Host': 'A' })

        await runWithNewHostSession(
          { id: 'custom-headers-host-b', cwd: '/tmp', originalCwd: '/tmp' },
          async () => {
            const resB = resolveCustomHeadersFromHelper({
              command: 'emit-token',
              nowMs: 1_500,
              execFn: () => {
                hostBCalls++
                return JSON.stringify({ 'X-Host': 'B' })
              },
            })
            expect(resB).toEqual({ 'X-Host': 'B' })
          },
        )

        // Host A still sees its own cached value without re-executing
        const resA2 = resolveCustomHeadersFromHelper({
          command: 'emit-token',
          nowMs: 2_000,
          execFn: () => {
            hostACalls++
            return JSON.stringify({ 'X-Host': 'A2' })
          },
        })
        expect(resA2).toEqual({ 'X-Host': 'A' })
      },
    )
    expect(hostACalls).toBe(1)
    expect(hostBCalls).toBe(1)
  })
})
