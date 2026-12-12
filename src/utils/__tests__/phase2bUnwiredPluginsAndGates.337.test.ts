import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { addInvokedSkill, clearInvokedSkills } from '../../bootstrap/state.js'
import {
  classifyPluginConsentDistrust,
  createCloudPluginsPack,
  PLUGIN_FORWARD_UNDECIDED_COPY,
  pluginDistrustCopy,
} from '../../cli/cloudPluginForward.js'
import { isDaemonColdStartConfigured } from '../../daemon/installPrompt.js'
import {
  DEFAULT_DD_ERROR_TRACKING_FLUSH_INTERVAL_MS,
  getDdErrorTrackingFlushIntervalMs,
} from '../../services/analytics/datadog.js'
import {
  createRemoteRecapState,
  maybeStartRemoteRecap,
  resetRemoteRecapForNewTurn,
} from '../../services/awaySummary.js'
import { buildShellSpawnEnv } from '../Shell.js'
import { registerDefaultInkHostAdapter } from '../inkRoot.js'
import {
  getMarketplaceCacheOnly,
  getPluginByIdCacheOnly,
} from '../plugins/marketplace/catalogLookup.js'
import {
  loadPluginDirectoryMarketplaceByPurpose,
  loadPluginDirectoryMarketplaceListing,
  PLUGIN_DIRECTORY_MARKETPLACE_NAME,
  setPluginDirectoryMarketplaceHost,
} from '../plugins/pluginDirectoryMarketplace.js'
import { resolveSyncedPluginInstallTimeoutMs } from '../plugins/syncedPluginCloudSync.js'
import { getBaseRenderOptions } from '../renderOptions.js'
import {
  enforceScriptCaps,
  getLatchedScriptCaps,
  latchScriptCaps,
  resetScriptCapsLatchForTests,
} from '../scriptCaps.js'
import {
  getSessionMetadataSnapshot,
  setSessionMetadataChangedListener,
  setSessionTrackerState,
} from '../sessionState.js'
import {
  getActiveRemoteSettings,
  isMockRemoteSettingsActive,
  loadRemoteSettingsFromOverrideFile,
  resetRemoteSettingsStateForTesting,
  resolveRemoteSettingsOverrideFilePath,
  shouldSkipRemoteSettingsStoragePrime,
} from '../settings/remoteSettingsState.js'
import {
  clearSyncSkillMaterializations,
  runSyncSkillMaterialization,
} from '../syncSkillsMaterialization.js'
import {
  INITIAL_STATE,
  parseMultipleKeypresses,
} from '../../../packages/@ant/ink/src/core/parse-keypress.js'
import { resolveSyncPluginsMcpTimeoutMs } from '../residualFinalEnvGates.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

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

afterEach(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  setPluginDirectoryMarketplaceHost(null)
  resetScriptCapsLatchForTests()
  resetRemoteSettingsStateForTesting()
  clearSyncSkillMaterializations()
  clearInvokedSkills()
  setSessionMetadataChangedListener(null)
  setSessionTrackerState('idle')
})

describe('Phase 2B Lane 2 — 2.1.337 unwired Bucket-A modules', () => {
  test('A1: pluginDirectoryMarketplace resolves local cache-v2 host and wires into catalogLookup', async () => {
    const configDir = makeTempDir('claude-plugindir-')
    const pluginsDir = join(configDir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    setEnv('CLAUDE_CONFIG_DIR', configDir)

    writeFileSync(
      join(pluginsDir, 'plugin-directory-marketplace.json'),
      JSON.stringify({ enabled: true }),
    )
    writeFileSync(
      join(pluginsDir, 'plugin-directory-cache-v2.json'),
      JSON.stringify({
        schemaVersion: 2,
        fetchedAt: new Date().toISOString(),
        listings: [
          {
            id: 'listing-1',
            name: 'dir-plugin',
            source: './dir-plugin',
          },
        ],
        missedListings: [
          {
            listing: {
              id: 'listing-2',
              name: 'missed-plugin',
              source: './missed-plugin',
            },
          },
        ],
        entryNames: { 'listing-1': 'dir-plugin-renamed' },
      }),
    )

    const listing = await loadPluginDirectoryMarketplaceListing()
    expect(listing).not.toBeNull()
    const mkt = listing!.marketplace as {
      name: string
      plugins: Array<{ name: string }>
    }
    expect(mkt.name).toBe(PLUGIN_DIRECTORY_MARKETPLACE_NAME)
    expect(mkt.plugins.map(p => p.name)).toEqual(['dir-plugin-renamed'])

    const missed = await loadPluginDirectoryMarketplaceListing({
      onlyMissedListings: true,
    })
    const missedMkt = missed!.marketplace as {
      plugins: Array<{ name: string }>
    }
    expect(missedMkt.plugins.map(p => p.name)).toEqual(['missed-plugin'])

    // Live marketplace catalogLookup integration
    const cacheOnlyMkt = await getMarketplaceCacheOnly(
      PLUGIN_DIRECTORY_MARKETPLACE_NAME,
    )
    expect(cacheOnlyMkt?.plugins.map(p => p.name)).toEqual([
      'dir-plugin-renamed',
    ])

    const byId = await getPluginByIdCacheOnly(
      `dir-plugin-renamed@${PLUGIN_DIRECTORY_MARKETPLACE_NAME}`,
    )
    expect(byId?.entry.name).toBe('dir-plugin-renamed')
    expect(byId?.marketplaceInstallLocation).toContain(
      PLUGIN_DIRECTORY_MARKETPLACE_NAME,
    )

    // Installed-plugin ignoreToggle: when toggle is disabled, non-install purpose
    // still resolves if plugin has an installed record.
    writeFileSync(
      join(pluginsDir, 'plugin-directory-marketplace.json'),
      JSON.stringify({ enabled: false }),
    )
    writeFileSync(
      join(pluginsDir, 'installed_plugins_v2.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          [`dir-plugin-renamed@${PLUGIN_DIRECTORY_MARKETPLACE_NAME}`]: [
            { scope: 'user', installPath: '/tmp/fake', version: '1.0.0' },
          ],
        },
      }),
    )
    expect(
      await loadPluginDirectoryMarketplaceByPurpose(
        'dir-plugin-renamed',
        undefined,
        'install',
      ),
    ).toBeNull()
    const loadedForInstalled = await loadPluginDirectoryMarketplaceByPurpose(
      'dir-plugin-renamed',
      undefined,
      'load',
    )
    expect(loadedForInstalled).not.toBeNull()
  })

  test('A2: cloudPluginForward classifies distrust roots and drives cloud plugins pack', async () => {
    const root = makeTempDir('claude-cloud-plugins-')
    const launchDir = join(root, 'launch')
    const syncDir = join(root, 'sync')
    const otherDir = join(root, 'other')
    const safeDir = join(root, 'safe-config')
    for (const d of [launchDir, syncDir, otherDir, safeDir]) {
      mkdirSync(d, { recursive: true })
    }

    expect(
      await classifyPluginConsentDistrust({
        consentPath: join(launchDir, 'cloud-plugins-consent.json'),
        launchRoots: [launchDir],
        syncRoots: [syncDir],
        otherWriteRoots: [otherDir],
      }),
    ).toBe('in_launch_dir')

    expect(
      await classifyPluginConsentDistrust({
        consentPath: join(syncDir, 'cloud-plugins-consent.json'),
        launchRoots: [launchDir],
        syncRoots: [syncDir],
        otherWriteRoots: [otherDir],
      }),
    ).toBe('in_sync_root')

    expect(
      await classifyPluginConsentDistrust({
        consentPath: join(otherDir, 'cloud-plugins-consent.json'),
        launchRoots: [launchDir],
        syncRoots: [syncDir],
        otherWriteRoots: [otherDir],
      }),
    ).toBe('in_other_root')

    expect(
      await classifyPluginConsentDistrust({
        consentPath: join(safeDir, 'cloud-plugins-consent.json'),
        launchRoots: [launchDir],
        syncRoots: [syncDir],
        otherWriteRoots: [otherDir],
      }),
    ).toBe('outside')

    const notices: Array<{ level: string; text: string }> = []
    const pack = createCloudPluginsPack()

    // Untrusted store inside launch dir emits warning notice and disables plugins
    const untrusted = await pack({
      trigger: 'create',
      bound: true,
      consentPath: join(launchDir, 'cloud-plugins-consent.json'),
      launchRoots: [launchDir],
      onNotice: n => notices.push(n),
    })
    expect(untrusted.report()).toMatchObject({
      state: 'off',
      reason: 'no_consent',
      source: 'default',
      message: pluginDistrustCopy('in_launch_dir'),
    })
    expect(notices[0]).toEqual({
      level: 'warning',
      text: pluginDistrustCopy('in_launch_dir'),
    })

    // Safe store with unset consent emits info (mapped from notice) undecided copy
    const undecided = await pack({
      trigger: 'attach',
      bound: true,
      configHome: safeDir,
      launchRoots: [launchDir],
      onNotice: n => notices.push(n),
    })
    expect(undecided.report()).toMatchObject({
      state: 'off',
      reason: 'no_consent',
      message: PLUGIN_FORWARD_UNDECIDED_COPY,
    })
    expect(notices[1]).toEqual({
      level: 'info',
      text: PLUGIN_FORWARD_UNDECIDED_COPY,
    })

    // Accepted stored consent admits plugin forwarding
    writeFileSync(
      join(safeDir, 'cloud-plugins-consent.json'),
      JSON.stringify({ consent: 'accepted' }),
    )
    const admitted = await pack({
      trigger: 'create',
      bound: true,
      configHome: safeDir,
      launchRoots: [launchDir],
    })
    expect(admitted.report()).toEqual({
      state: 'on',
      reason: 'admitted',
      source: 'stored',
    })
  })

  test('A3: remoteRecapGate gates idle turn-end recap metadata publishing', async () => {
    const published: Array<Record<string, unknown>> = []
    setSessionMetadataChangedListener(meta => {
      published.push(meta as Record<string, unknown>)
    })
    setSessionTrackerState('idle')

    const state = createRemoteRecapState()
    // Disabled when env is falsy
    expect(
      maybeStartRemoteRecap(state, {
        env: { CLAUDE_CODE_ENABLE_REMOTE_RECAP: '0' },
        generate: async () => 'Should not run',
      }),
    ).toBe(false)

    // Enabled via env publishes recap metadata once per turn end
    expect(
      maybeStartRemoteRecap(state, {
        env: { CLAUDE_CODE_ENABLE_REMOTE_RECAP: '1' },
        generate: async () => 'Wrapped up Phase 2B wiring; run tests next.',
      }),
    ).toBe(true)
    // Duplicate trigger in same turn is ignored
    expect(
      maybeStartRemoteRecap(state, {
        env: { CLAUDE_CODE_ENABLE_REMOTE_RECAP: '1' },
        generate: async () => 'Duplicate',
      }),
    ).toBe(false)

    await Promise.resolve()
    await Promise.resolve()
    expect(published.at(-1)).toEqual({
      recap: 'Wrapped up Phase 2B wiring; run tests next.',
    })
    expect(getSessionMetadataSnapshot().recap).toBe(
      'Wrapped up Phase 2B wiring; run tests next.',
    )

    // Resetting for new turn allows next idle recap, and drops if running
    resetRemoteRecapForNewTurn(state)
    setSessionTrackerState('running')
    expect(
      maybeStartRemoteRecap(state, {
        env: { CLAUDE_CODE_ENABLE_REMOTE_RECAP: '1' },
        generate: async () => 'Dropped while running',
      }),
    ).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(getSessionMetadataSnapshot().recap).toBe(
      'Wrapped up Phase 2B wiring; run tests next.',
    )
  })

  test('A4: scriptCaps latches at startup and enforces cumulative call caps', () => {
    setEnv('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', '1')
    setEnv('CLAUDE_CODE_SCRIPT_CAPS', JSON.stringify({ 'deploy.sh': 2 }))

    expect(latchScriptCaps()).toEqual({ 'deploy.sh': 2 })
    // Mutating env after latch must not relax caps
    setEnv('CLAUDE_CODE_SCRIPT_CAPS', JSON.stringify({ 'deploy.sh': 99 }))
    expect(getLatchedScriptCaps()).toEqual({ 'deploy.sh': 2 })

    expect(() => enforceScriptCaps('./deploy.sh --dry-run')).not.toThrow()
    expect(() => enforceScriptCaps('./deploy.sh --apply')).not.toThrow()
    expect(() => enforceScriptCaps('./deploy.sh --again')).toThrow(
      /Script call limit exceeded: deploy\.sh has been called 3 times \(cap: 2\)/,
    )
  })

  test('A5: keyboardEnv wires BS_AS_CTRL_BACKSPACE and ALTGR_AS_TEXT into Ink parseMultipleKeypresses', () => {
    registerDefaultInkHostAdapter()

    setEnv('CLAUDE_CODE_BS_AS_CTRL_BACKSPACE', '1')
    const [bsOnList] = parseMultipleKeypresses(INITIAL_STATE, '\b')
    const bsOn = bsOnList[0]
    expect(bsOn?.kind).toBe('key')
    if (bsOn?.kind === 'key') {
      expect(bsOn.name).toBe('backspace')
      expect(bsOn.ctrl).toBe(true)
    }

    setEnv('CLAUDE_CODE_BS_AS_CTRL_BACKSPACE', '0')
    const [bsOffList] = parseMultipleKeypresses(INITIAL_STATE, '\b')
    const bsOff = bsOffList[0]
    expect(bsOff?.kind).toBe('key')
    if (bsOff?.kind === 'key') {
      expect(bsOff.name).toBe('backspace')
      expect(bsOff.ctrl).toBe(false)
    }

    // CSI u Ctrl+Alt+a (codepoint 97, modifier 7 = 1 + ctrl(4) + alt(2))
    setEnv('CLAUDE_CODE_ALTGR_AS_TEXT', '1')
    const [altGrList] = parseMultipleKeypresses(INITIAL_STATE, '\x1b[97;7u')
    const altGrForced = altGrList[0]
    expect(altGrForced?.kind).toBe('key')
    if (altGrForced?.kind === 'key') {
      expect(altGrForced.name).toBe('a')
      expect(altGrForced.ctrl).toBe(false)
      expect(altGrForced.meta).toBe(false)
    }

    setEnv('CLAUDE_CODE_ALTGR_AS_TEXT', '0')
    const [altGrOffList] = parseMultipleKeypresses(INITIAL_STATE, '\x1b[97;7u')
    const altGrOff = altGrOffList[0]
    expect(altGrOff?.kind).toBe('key')
    if (altGrOff?.kind === 'key') {
      expect(altGrOff.name).toBe('a')
      expect(altGrOff.ctrl).toBe(true)
      expect(altGrOff.meta).toBe(true)
    }
  })

  test('A6 & B9: terminalFeatureGates (nativeCursor) and benchLiveCounts wire into renderOptions', () => {
    setEnv('CLAUDE_CODE_ACCESSIBILITY', '0')
    setEnv('CLAUDE_AX_SCREEN_READER', '0')
    setEnv('CLAUDE_CODE_NATIVE_CURSOR', '1')
    setEnv('CLAUDE_CODE_BENCH_LIVE_COUNTS', '1')
    const optsOn = getBaseRenderOptions(false)
    expect(optsOn.nativeCursor).toBe(true)
    expect(optsOn.benchLiveCounts).toBe(true)

    setEnv('CLAUDE_CODE_NATIVE_CURSOR', '0')
    setEnv('CLAUDE_CODE_BENCH_LIVE_COUNTS', '0')
    const optsOff = getBaseRenderOptions(false)
    expect(optsOff.nativeCursor).toBe(false)
    expect(optsOff.benchLiveCounts).toBe(false)
  })
})

describe('Phase 2B Lane 2 — 9 residualFinalEnvGates active env overrides', () => {
  test('B1 & B2: getRemoteSettingsPath and isMockRemoteSettingsEnabled drive remoteSettingsState', () => {
    const dir = makeTempDir('claude-remote-settings-')
    const overrideFile = join(dir, 'remote-override.json')
    writeFileSync(
      overrideFile,
      JSON.stringify({ model: 'claude-sonnet-4-6', awaySummaryEnabled: false }),
    )

    expect(
      resolveRemoteSettingsOverrideFilePath({
        CLAUDE_CODE_REMOTE_SETTINGS_PATH: overrideFile,
      }),
    ).toBe(overrideFile)
    expect(
      shouldSkipRemoteSettingsStoragePrime({
        CLAUDE_CODE_REMOTE_SETTINGS_PATH: overrideFile,
      }),
    ).toBe(true)

    const loaded = loadRemoteSettingsFromOverrideFile({
      CLAUDE_CODE_REMOTE_SETTINGS_PATH: overrideFile,
    })
    expect(loaded.fetchSucceeded).toBe(true)
    expect(loaded.resolution).toBe('local')
    expect(getActiveRemoteSettings()?.model).toBe('claude-sonnet-4-6')

    expect(
      isMockRemoteSettingsActive({ CLAUDE_CODE_MOCK_REMOTE_SETTINGS: '1' }),
    ).toBe(true)
    const mockRes = loadRemoteSettingsFromOverrideFile({
      CLAUDE_CODE_MOCK_REMOTE_SETTINGS: '1',
    })
    expect(mockRes.resolution).toBe('mock')
    expect(mockRes.fetchSucceeded).toBe(true)
  })

  test('B3: resolveSyncSkillsInstallTimeoutMs bounds runSyncSkillMaterialization', async () => {
    const res = await runSyncSkillMaterialization(
      'slow-skill',
      () => new Promise(() => {}),
      {
        env: {
          CLAUDE_CODE_SYNC_SKILLS: '1',
          CLAUDE_CODE_SYNC_SKILLS_INSTALL_TIMEOUT_MS: '25',
        },
      },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toContain('install timed out after 25ms')
    }
  })

  test('B4 & B5: plugin sync install timeout override and MCP timeout env gates', () => {
    expect(resolveSyncedPluginInstallTimeoutMs({})).toBe(30_000)
    expect(
      resolveSyncedPluginInstallTimeoutMs({
        CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS: '4500',
      }),
    ).toBe(4500)
    expect(resolveSyncPluginsMcpTimeoutMs({})).toBe(10_000)
    expect(
      resolveSyncPluginsMcpTimeoutMs({
        CLAUDE_CODE_SYNC_PLUGINS_MCP_TIMEOUT_MS: '0',
      }),
    ).toBe(0)
    expect(
      resolveSyncPluginsMcpTimeoutMs({
        CLAUDE_CODE_SYNC_PLUGINS_MCP_TIMEOUT_MS: '2500',
      }),
    ).toBe(2500)
  })

  test('B6: isDaemonColdStart wired into daemon installPrompt', () => {
    expect(isDaemonColdStartConfigured({})).toBe(false)
    expect(
      isDaemonColdStartConfigured({ CLAUDE_CODE_DAEMON_COLD_START: 'ask' }),
    ).toBe(true)
    expect(
      isDaemonColdStartConfigured({
        CLAUDE_CODE_DAEMON_COLD_START: 'transient',
      }),
    ).toBe(true)
  })

  test('B7: resolveDdErrorTrackingFlushIntervalMs wired into datadog analytics', () => {
    expect(getDdErrorTrackingFlushIntervalMs({})).toBe(
      DEFAULT_DD_ERROR_TRACKING_FLUSH_INTERVAL_MS,
    )
    expect(
      getDdErrorTrackingFlushIntervalMs({
        CLAUDE_CODE_DD_ERROR_TRACKING_FLUSH_INTERVAL_MS: '12500',
      }),
    ).toBe(12500)
  })

  test('B8: getInvokedSkills merges inherited and session skills in buildShellSpawnEnv', () => {
    setEnv('CLAUDE_CODE_INVOKED_SKILLS', 'alpha, beta')
    addInvokedSkill('beta', '/skills/beta', 'beta body', null)
    addInvokedSkill('gamma', '/skills/gamma', 'gamma body', null)

    const env = buildShellSpawnEnv({
      shellType: 'bash',
      binShell: '/bin/bash',
      envOverrides: {},
    })
    expect(env.CLAUDE_CODE_INVOKED_SKILLS).toBe('alpha,beta,gamma')
  })
})
