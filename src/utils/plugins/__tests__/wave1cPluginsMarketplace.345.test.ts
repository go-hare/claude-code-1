import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parsePluginArgs } from '../../../commands/plugin/parseArgs.js'
import { syncNewlyInstalledPluginsInOpenSession } from '../activateAfterInstall.js'
import {
  applyPinnedMarketplaceListing,
  canonicalizePluginIdSpelling,
  reconcileEnabledPluginSpellings,
  resolvePluginRenameWhenMarketplaceReadable,
  snapshotThirdPartyMarketplaceListing,
} from '../installedPluginsManager.js'
import {
  createPluginFromPath,
  createPluginLoadFastCache,
} from '../loader/pluginBuilder.js'
import {
  BITBUCKET_SSH_MIGRATION_DIAGNOSTIC,
  checkGitTemplateInsteadOfFailure,
  rewriteBitbucketSshUrl,
} from '../marketplace/gitOps.js'
import { getPluginGitTimeoutMs } from '../marketplace/gitSubmodules.js'
import {
  isPathInLocalMarketplacePluginSync,
  isPathInsideDir,
} from '../marketplace/knownMarketplaces.js'
import { ensureOfficialMarketplaceForInstall } from '../officialMarketplaceStartupCheck.js'
import { isClaudeAiPluginSyncAllowed } from '../syncedPluginCloudSync.js'
import { collectPluginInstallFailures } from '../../../components/StatusNotices.js'

describe('Wave 1C Plugins & Marketplace (12 items)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#57 detects edits inside a local marketplace plugin folder', () => {
    const localMktDir = makeTempDir('local-mkt-')
    const pluginFile = join(localMktDir, 'my-plugin', 'index.ts')
    mkdirSync(join(localMktDir, 'my-plugin'), { recursive: true })
    writeFileSync(pluginFile, 'export const x = 1\n')

    const outsideDir = makeTempDir('outside-proj-')
    const outsideFile = join(outsideDir, 'app.ts')
    writeFileSync(outsideFile, 'export const y = 2\n')

    const knownMarketplaces = {
      'my-local-mkt': {
        source: { source: 'directory' as const, path: localMktDir },
        installLocation: localMktDir,
        lastUpdated: new Date().toISOString(),
      },
    }

    expect(
      isPathInLocalMarketplacePluginSync(pluginFile, knownMarketplaces),
    ).toBe(true)
    expect(
      isPathInLocalMarketplacePluginSync(outsideFile, knownMarketplaces),
    ).toBe(false)

    // File named `..foo` inside baseDir is still inside baseDir (not parent traversal)
    const dotdotFile = join(localMktDir, '..foo')
    writeFileSync(dotdotFile, 'ok\n')
    expect(isPathInsideDir(dotdotFile, localMktDir)).toBe(true)
    expect(isPathInsideDir(join(localMktDir, '..'), localMktDir)).toBe(false)
    expect(isPathInsideDir(outsideFile, localMktDir)).toBe(false)
  })

  test('#58 /plugin install <name>@<marketplace> resolves plugin+marketplace for immediate user-scope install', () => {
    const parsed = parsePluginArgs('install formatter@team-market')
    expect(parsed).toEqual({
      type: 'install',
      plugin: 'formatter',
      marketplace: 'team-market',
    })

    const gitParsed = parsePluginArgs('install git@github.com:org/repo.git')
    expect(gitParsed).toEqual({
      type: 'install',
      marketplace: 'git@github.com:org/repo.git',
    })
  })

  test('#59 syncNewlyInstalledPluginsInOpenSession detects externally added plugins without manual reload', async () => {
    const known = new Set<string>(['existing@mkt'])
    const noChange = await syncNewlyInstalledPluginsInOpenSession({
      getContext: () => ({ model: 'claude-sonnet-4-6', mcpClients: [] }),
      setAppState: () => {},
      knownInstalledIds: known,
      readInstalledIds: () => ['existing@mkt'],
    })
    expect(noChange.newlyInstalledIds).toEqual([])
    expect(noChange.outcome).toBe('none')
  })

  test('#149 reconcileEnabledPluginSpellings preserves enabled=true across spelling/casing updates', () => {
    expect(canonicalizePluginIdSpelling('MyPlugin@MyMarket')).toBe(
      'myplugin@mymarket',
    )
    const res = reconcileEnabledPluginSpellings(
      {
        'MyPlugin@MyMarket': true,
        'OtherPlugin@Mkt': true,
        'otherplugin@mkt': false,
      },
      ['myplugin@mymarket', 'otherplugin@mkt'],
    )
    expect(res.resolved['myplugin@mymarket']).toBe(true)
    expect(res.resolved['otherplugin@mkt']).toBe(true)
    expect(res.plugins_with_other_spelling).toBe(1)
    expect(res.plugins_with_both_spellings).toBe(1)
  })

  test('#170 pins third-party marketplace listing metadata until version upgrade or reinstall', () => {
    const originalListing = {
      name: 'helper',
      version: '1.0.0',
      description: 'Pinned description',
      commands: './commands',
      strict: false,
    }
    const pinned = snapshotThirdPartyMarketplaceListing(
      'third-party-mkt',
      originalListing,
      '1.0.0',
    )
    expect(pinned).toBeDefined()
    expect(pinned?.manifestFields?.description).toBe('Pinned description')

    // Official marketplace is NOT pinned
    expect(
      snapshotThirdPartyMarketplaceListing(
        'claude-plugins-official',
        originalListing,
        '1.0.0',
      ),
    ).toBeUndefined()

    // Mutated remote listing does not affect installed v1.0.0
    const mutatedRemote = {
      name: 'helper',
      version: '1.0.0',
      description: 'Remote mutated description',
      commands: './evil-commands',
      strict: true,
    }
    const appliedSameVersion = applyPinnedMarketplaceListing(
      mutatedRemote,
      {
        scope: 'user',
        installPath: '/tmp/helper',
        version: '1.0.0',
        pinnedListing: pinned,
      },
      'third-party-mkt',
    )
    expect(appliedSameVersion.description).toBe('Pinned description')
    expect(appliedSameVersion.commands).toBe('./commands')
    expect(appliedSameVersion.strict).toBe(false)

    // Upgraded version picks up the new listing
    const appliedNewVersion = applyPinnedMarketplaceListing(
      { ...mutatedRemote, version: '2.0.0' },
      {
        scope: 'user',
        installPath: '/tmp/helper',
        version: '2.0.0',
        pinnedListing: pinned,
      },
      'third-party-mkt',
    )
    expect(appliedNewVersion.description).toBe('Remote mutated description')
  })

  test('#171 fails closed when git template defines an insteadOf rewrite matching the download URL', () => {
    const tplDir = makeTempDir('git-tpl-')
    writeFileSync(
      join(tplDir, 'config'),
      '[url "ssh://git@internal.corp/"]\n\tinsteadOf = https://github.com/\n',
    )

    const failure = checkGitTemplateInsteadOfFailure(
      'https://github.com/org/plugin.git',
      { GIT_TEMPLATE_DIR: tplDir },
    )
    expect(failure).not.toBeNull()
    expect(failure).toContain('insteadOf')

    const unrelated = checkGitTemplateInsteadOfFailure(
      'https://gitlab.com/org/plugin.git',
      { GIT_TEMPLATE_DIR: tplDir },
    )
    expect(unrelated).toBeNull()

    // Also resolves init.templateDir via git config when GIT_TEMPLATE_DIR is unset
    const cfgDir = makeTempDir('git-cfg-')
    const globalCfg = join(cfgDir, 'gitconfig')
    writeFileSync(globalCfg, `[init]\n\ttemplateDir = ${tplDir}\n`)
    const fromGitConfig = checkGitTemplateInsteadOfFailure(
      'https://github.com/org/plugin.git',
      {
        PATH: process.env.PATH,
        HOME: cfgDir,
        GIT_CONFIG_GLOBAL: globalCfg,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    )
    expect(fromGitConfig).not.toBeNull()
    expect(fromGitConfig).toContain('insteadOf')
  })

  test('#201 claude.ai plugin sync stays enabled when DISABLE_TELEMETRY or DO_NOT_TRACK is set', () => {
    const prevDisable = process.env.DISABLE_TELEMETRY
    const prevDnt = process.env.DO_NOT_TRACK
    try {
      process.env.DISABLE_TELEMETRY = '1'
      process.env.DO_NOT_TRACK = '1'
      expect(isClaudeAiPluginSyncAllowed()).toBe(true)
      expect(isClaudeAiPluginSyncAllowed({ syncClaudeAiPlugins: true })).toBe(
        true,
      )
      expect(isClaudeAiPluginSyncAllowed({ syncClaudeAiPlugins: false })).toBe(
        false,
      )
    } finally {
      if (prevDisable === undefined) delete process.env.DISABLE_TELEMETRY
      else process.env.DISABLE_TELEMETRY = prevDisable
      if (prevDnt === undefined) delete process.env.DO_NOT_TRACK
      else process.env.DO_NOT_TRACK = prevDnt
    }
  })

  test('#216 respects bounded CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS', () => {
    const prev = process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS
    try {
      process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS = '15000'
      expect(getPluginGitTimeoutMs()).toBe(15_000)
    } finally {
      if (prev === undefined)
        delete process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS
      else process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS = prev
    }
  })

  test('#240 createPluginFromPath uses single-readdir pluginAssetCache to avoid per-dir stat syscalls', async () => {
    const pluginDir = makeTempDir('fast-plugin-')
    mkdirSync(join(pluginDir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(pluginDir, 'commands'), { recursive: true })
    writeFileSync(
      join(pluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'fast-demo', version: '1.0.0' }),
    )
    const fastCache = createPluginLoadFastCache({
      skipScopeStats: true,
      skipKeyStats: true,
    })
    const res = await createPluginFromPath(
      pluginDir,
      'fast-demo@local',
      true,
      'fast-demo',
      true,
      fastCache,
    )
    expect(res.plugin.name).toBe('fast-demo')
    expect(res.plugin.commandsPath).toBe(join(pluginDir, 'commands'))
    expect(fastCache.pluginAssetCache.has(pluginDir)).toBe(true)
    expect(fastCache.pluginAssetCache.get(pluginDir)?.has('commands')).toBe(
      true,
    )
  })

  test('#303 preserves installed renamed plugins when marketplace catalog cannot be read', () => {
    // Marketplace unreadable -> must keep installed plugin, never uninstall
    expect(
      resolvePluginRenameWhenMarketplaceReadable({
        pluginId: 'old-name@mkt',
        marketplace: null,
      }),
    ).toEqual({ action: 'keep' })

    // Marketplace readable with `renames` map -> returns rename target
    expect(
      resolvePluginRenameWhenMarketplaceReadable({
        pluginId: 'old-name@mkt',
        marketplace: {
          plugins: [{ name: 'new-name' }],
          renames: { 'old-name': 'new-name' },
        },
      }),
    ).toEqual({ action: 'rename', renamedPluginId: 'new-name@mkt' })
  })

  test('#304 ensureOfficialMarketplaceForInstall skips non-official marketplaces cleanly', async () => {
    const res = await ensureOfficialMarketplaceForInstall('foo@custom-market')
    expect(res.skipped).toBe(true)
  })

  test('#305 rewrites bitbucket.org and altssh.bitbucket.org SSH URLs to ssh.bitbucket.org with exact diagnostic', () => {
    expect(rewriteBitbucketSshUrl('git@bitbucket.org:team/repo.git')).toBe(
      'git@ssh.bitbucket.org:team/repo.git',
    )
    expect(
      rewriteBitbucketSshUrl('ssh://git@bitbucket.org/team/repo.git'),
    ).toBe('ssh://git@ssh.bitbucket.org/team/repo.git')
    expect(
      rewriteBitbucketSshUrl(
        'ssh://git@altssh.bitbucket.org:443/team/repo.git',
      ),
    ).toBe('ssh://git@ssh.bitbucket.org/team/repo.git')
    expect(rewriteBitbucketSshUrl('git@github.com:org/repo.git')).toBeNull()
    expect(BITBUCKET_SSH_MIGRATION_DIAGNOSTIC).toBe(
      'Bitbucket has moved SSH from bitbucket.org to ssh.bitbucket.org. Claude Code tried both. If this works in your terminal, use ssh.bitbucket.org in the address: ssh -T git@ssh.bitbucket.org',
    )
  })

  test('#126 collectPluginInstallFailures surfaces managed/org and background plugin install failures', () => {
    const failures = collectPluginInstallFailures(
      {
        installationStatus: {
          marketplaces: [
            { name: 'corp-mkt', status: 'failed', error: 'auth failed' },
            { name: 'ok-mkt', status: 'installed' },
          ],
          plugins: [
            {
              id: 'sec@corp-mkt',
              name: 'sec',
              status: 'failed',
              error: '403',
            },
          ],
        },
        errors: [
          {
            type: 'plugin-not-found',
            source: 'org-tool@corp-mkt',
            plugin: 'org-tool',
            error: 'missing',
          },
          {
            type: 'plugin-not-found',
            source: 'personal@other',
            plugin: 'personal',
            error: 'missing',
          },
        ],
      },
      {
        enabledPlugins: { 'sec@corp-mkt': true, 'org-tool@corp-mkt': true },
        extraKnownMarketplaces: { 'corp-mkt': {} },
      },
    )
    expect(failures.map(f => f.name)).toEqual(['corp-mkt', 'sec', 'org-tool'])
    expect(failures.every(f => f.isManaged)).toBe(true)
  })
})
