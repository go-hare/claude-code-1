import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { formatCliPluginListStatus } from '../../../cli/handlers/plugins.js'
import type { LoadedPlugin, PluginError } from '../../../types/plugin.js'
import { aggregatePluginSkillListing } from '../../../utils/usagePluginFootprint.js'
import { removeMarketplaceAtomically } from '../ManageMarketplaces.js'
import {
  COMPUTER_USE_OFF_NOT_SAVED_KEY,
  COMPUTER_USE_OFF_NOT_SAVED_MESSAGE,
  formatMcpToggleFailureForPluginUi,
  hasActionableUserConfig,
} from '../ManagePlugins.js'
import {
  isDirectGitInstallAddress,
  parseDirectGitInstallCommand,
  parsePluginArgs,
} from '../parseArgs.js'
import {
  formatPluginListStatus,
  PLUGIN_HELP_TEXT,
  PluginSkillListingFootprintSection,
  runPluginTagForTui,
} from '../PluginSettings.js'

function makePlugin(overrides: Partial<LoadedPlugin> = {}): LoadedPlugin {
  return {
    name: 'demo',
    path: '/tmp/demo',
    source: 'demo@mkt',
    repository: 'demo@mkt',
    enabled: true,
    manifest: {
      name: 'demo',
      version: '1.0.0',
    },
    ...overrides,
  }
}

describe('Wave 1B (2.1.335–2.1.337) — /plugin TUI & Slash Command', () => {
  test('#309: /plugin install <git address> matches SSH/HTTPS/owner-repo BEFORE @ split', () => {
    // SSH git@ address must NOT split at `@` into plugin="git", marketplace="github.com:..."
    expect(
      parsePluginArgs('install git@github.com:anthropics/my-plugin.git'),
    ).toEqual({
      type: 'install',
      marketplace: 'git@github.com:anthropics/my-plugin.git',
    })
    expect(parsePluginArgs('install owner/repo@v1.2.3')).toEqual({
      type: 'install',
      marketplace: 'owner/repo@v1.2.3',
    })
    expect(
      parsePluginArgs('install https://github.com/anthropics/my-plugin'),
    ).toEqual({
      type: 'install',
      marketplace: 'https://github.com/anthropics/my-plugin',
    })
    // Regular plugin@marketplace still parses as plugin + marketplace
    expect(parsePluginArgs('install my-plugin@official')).toEqual({
      type: 'install',
      plugin: 'my-plugin',
      marketplace: 'official',
    })

    expect(isDirectGitInstallAddress('git@github.com:owner/repo')).toBe(true)
    expect(isDirectGitInstallAddress('owner/repo')).toBe(true)
    expect(isDirectGitInstallAddress('my-plugin@official')).toBe(false)

    expect(
      parseDirectGitInstallCommand('install git@github.com:owner/repo'),
    ).toEqual({
      kind: 'address',
      address: 'git@github.com:owner/repo',
    })
    expect(parseDirectGitInstallCommand('i demo@official')).toEqual({
      kind: 'pluginId',
      pluginId: 'demo@official',
    })
  })

  test('#209: hasActionableUserConfig hides single-choice option matching default unless command hooks exist', () => {
    const singleChoiceDefault = makePlugin({
      manifest: {
        name: 'demo',
        version: '1.0.0',
        userConfig: {
          mode: {
            type: 'string',
            title: 'Mode',
            default: 'standard',
            choices: ['standard'],
          } as never,
        },
      },
    })
    expect(hasActionableUserConfig(singleChoiceDefault)).toBe(false)

    // Same single-choice default WITH command hooks IS actionable
    const withCommandHooks = makePlugin({
      manifest: singleChoiceDefault.manifest,
      hooksConfig: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: './hook.sh' }],
          },
        ],
      } as never,
    })
    expect(hasActionableUserConfig(withCommandHooks)).toBe(true)

    // Multi-choice or free-form option IS actionable
    const multiChoice = makePlugin({
      manifest: {
        name: 'demo',
        version: '1.0.0',
        userConfig: {
          apiKey: {
            type: 'string',
            title: 'API Key',
            description: 'API key for demo plugin',
          },
        },
      },
    })
    expect(hasActionableUserConfig(multiChoice)).toBe(true)
  })

  test('#346: /plugin help exports formatted plain-text command list for displayOnly completion', () => {
    expect(PLUGIN_HELP_TEXT).toContain('Plugin Command Usage:')
    expect(PLUGIN_HELP_TEXT).toContain('/plugin install <git-address>')
    expect(PLUGIN_HELP_TEXT).toContain('/plugin tag [path]')
    expect(PLUGIN_HELP_TEXT).toContain('/plugin stats')
  })

  test('#348: /plugin tag catches errors and returns plain text without hanging', async () => {
    const unknownOut = await runPluginTagForTui({ unknownFlag: '--bad' })
    expect(unknownOut).toContain('Unknown option for /plugin tag')

    const threwOut = await runPluginTagForTui({
      path: '/nonexistent/repo',
      planFn: async () => {
        throw new Error('git exploded')
      },
    })
    expect(threwOut).toContain('Tag failed: git exploded')

    const dryRunOut = await runPluginTagForTui({
      path: '.',
      dryRun: true,
      planFn: async () => ({
        ok: true,
        warnings: [],
        plan: {
          pluginName: 'demo',
          version: '1.2.3',
          versionFrom: 'plugin.json',
          tag: 'demo--v1.2.3',
          pluginRoot: '/tmp/my repo/demo',
          gitRoot: '/tmp/my repo',
        },
      }),
    })
    expect(dryRunOut).toContain('demo--v1.2.3')
    expect(dryRunOut).toContain("git -C '/tmp/my repo'")
  })

  test('#354: PluginSkillListingFootprintSection integrates aggregatePluginSkillListing output', () => {
    const footprint = aggregatePluginSkillListing([
      {
        type: 'prompt',
        name: 'demo:review',
        description: 'Review code carefully',
        pluginInfo: {
          pluginManifest: { name: 'demo' },
        },
      } as never,
    ])
    expect(footprint.byPlugin).toHaveLength(1)
    expect(footprint.byPlugin[0]?.pluginName).toBe('demo')
    expect(footprint.byPlugin[0]?.skillCount).toBe(1)
    const el = PluginSkillListingFootprintSection({ footprint })
    expect(el).not.toBeNull()

    const empty = aggregatePluginSkillListing([])
    expect(PluginSkillListingFootprintSection({ footprint: empty })).toBeNull()
  })

  test('#372: turning off computer-use failure maps to computer-use-off-not-saved warning', () => {
    expect(COMPUTER_USE_OFF_NOT_SAVED_KEY).toBe('computer-use-off-not-saved')
    const cuFail = formatMcpToggleFailureForPluginUi(
      new Error('EACCES writing settings.json'),
      'computer-use',
      'disable',
    )
    expect(cuFail.isComputerUseOffNotSaved).toBe(true)
    expect(cuFail.message).toBe(COMPUTER_USE_OFF_NOT_SAVED_MESSAGE)

    const otherFail = formatMcpToggleFailureForPluginUi(
      new Error('disk full'),
      'github-mcp',
      'disable',
    )
    expect(otherFail.isComputerUseOffNotSaved).toBe(false)
    expect(otherFail.message).toBe('disk full')
  })

  test('#373: removeMarketplaceAtomically aborts BEFORE disabling plugins if removal is refused, and only disables exact listed IDs on success', async () => {
    const disabled: string[] = []
    await expect(
      removeMarketplaceAtomically({
        marketplaceName: 'locked-mkt',
        listedPluginIds: ['a@locked-mkt', 'b@locked-mkt'],
        removeSource: async () => {
          throw new Error('Refused by managed policy')
        },
        disablePlugins: ids => {
          disabled.push(...ids)
        },
      }),
    ).rejects.toThrow('Refused by managed policy')
    // ZERO plugins disabled when removal failed!
    expect(disabled).toEqual([])

    const callOrder: string[] = []
    const res = await removeMarketplaceAtomically({
      marketplaceName: 'custom-mkt',
      listedPluginIds: ['a@custom-mkt'],
      removeSource: async name => {
        callOrder.push(`remove:${name}`)
      },
      disablePlugins: ids => {
        callOrder.push(`disable:${ids.join(',')}`)
        disabled.push(...ids)
      },
    })
    expect(res.removed).toBe(true)
    expect(res.uninstalledPluginIds).toEqual(['a@custom-mkt'])
    expect(callOrder).toEqual(['remove:custom-mkt', 'disable:a@custom-mkt'])
    expect(disabled).toEqual(['a@custom-mkt'])
  })

  test('#10, #40, #199: claude plugin list (CLI human & JSON) and /plugin list classify partly-loaded, pass installationPreference, and resolve managed enabledPlugins', () => {
    const partialError: PluginError = {
      type: 'mcp-config-invalid',
      source: 'demo@mkt',
      plugin: 'demo',
      serverName: 'broken',
      validationError: 'invalid command',
    }
    // #199: /plugin list distinguishes partly-loaded from load-failed
    const tuiPartly = formatPluginListStatus({
      pluginId: 'demo@mkt',
      isEnabled: true,
      loadedEnabledSources: new Set(['demo@mkt']),
      pluginErrors: [partialError],
    })
    expect(tuiPartly.loadStatus).toBe('partly-loaded')
    expect(tuiPartly.status).toContain('partly loaded')
    expect(tuiPartly.status).not.toContain('failed to load')

    const tuiFailed = formatPluginListStatus({
      pluginId: 'demo@mkt',
      isEnabled: true,
      loadedEnabledSources: new Set(),
      pluginErrors: [partialError],
    })
    expect(tuiFailed.loadStatus).toBe('load-failed')
    expect(tuiFailed.status).toContain('failed to load')
    expect(tuiFailed.reloadHint).toBe('')

    const tuiPendingReload = formatPluginListStatus({
      pluginId: 'demo@mkt',
      isEnabled: true,
      loadedEnabledSources: new Set(),
      pluginErrors: [],
    })
    expect(tuiPendingReload.loadStatus).toBe('loaded')
    expect(tuiPendingReload.status).toContain('enabled')
    expect(tuiPendingReload.reloadHint).toContain('/reload-plugins')

    // #199: CLI human-readable status formats partly-loaded vs load-failed vs enabled/disabled
    expect(
      formatCliPluginListStatus({
        loadStatus: 'partly-loaded',
        isEnabled: true,
      }),
    ).toContain('partly loaded')
    expect(
      formatCliPluginListStatus({
        loadStatus: 'partly-loaded',
        isEnabled: true,
      }),
    ).not.toContain('failed to load')
    expect(
      formatCliPluginListStatus({
        loadStatus: 'load-failed',
        isEnabled: false,
      }),
    ).toContain('failed to load')
    expect(
      formatCliPluginListStatus({ loadStatus: 'loaded', isEnabled: true }),
    ).toContain('enabled')
    expect(
      formatCliPluginListStatus({ loadStatus: 'loaded', isEnabled: false }),
    ).toContain('disabled')

    // #10, #40, #199: verify CLI handler wires installationPreference, inline/synced requiredByOrganization,
    // resolvePluginEnabled in human mode, and classifyPluginLoadStatus in human mode + PluginSettings.tsx
    const pluginsCliSrc = readFileSync(
      join(import.meta.dir, '../../../cli/handlers/plugins.ts'),
      'utf8',
    )
    expect(pluginsCliSrc).toContain(
      'isPluginRequiredByOrganization(\n          pluginId,\n          loadedPlugin?.installationPreference,',
    )
    expect(pluginsCliSrc).toContain(
      'isPluginRequiredByOrganization(\n        p.source,\n        p.installationPreference,',
    )
    const humanSection = pluginsCliSrc.slice(
      pluginsCliSrc.indexOf("printCli('Installed plugins:\\n')"),
    )
    expect(humanSection).toContain(
      'resolvePluginEnabled(\n        pluginId,\n        enabledPlugins.has(pluginId),',
    )
    expect(humanSection).toContain('classifyPluginLoadStatus(')
    expect(humanSection).toContain('formatCliPluginListStatus(')

    const pluginSettingsSrc = readFileSync(
      join(import.meta.dir, '../PluginSettings.tsx'),
      'utf8',
    )
    expect(pluginSettingsSrc).toContain(
      'resolvePluginEnabled(pluginId, editableScopes.has(pluginId))',
    )
    expect(pluginSettingsSrc).toContain('classifyPluginLoadStatus(')
  })
})
