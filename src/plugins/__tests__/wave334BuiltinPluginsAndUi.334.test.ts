import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { openRadio } from '../../commands/radio/radio.js'
import { call as callStickers } from '../../commands/stickers/stickers.js'
import {
  dedupeDisabledFavoriteItems,
  getModNounConsumersForPlugin,
  pluginErrorMatchesPluginId,
} from '../../commands/plugin/pluginDetailsHelpers.js'
import { hoistFavoritePluginGroups } from '../../commands/plugin/ManagePlugins.js'
import { resolveAndInstallUpdatedPluginDependencies } from '../../services/plugins/pluginOperations.js'
import * as pluginPolicyMod from '../../utils/plugins/pluginPolicy.js'
import { getSpinnerVerbs } from '../../constants/spinnerVerbs.js'
import { turnCompletionVerbFromUuid } from '../../constants/turnCompletionVerbs.js'
import {
  BUILTIN_PLUGIN_CATEGORY_LABELS,
  BUILTIN_PLUGIN_ORG_LOCK_LABELS,
  clearBuiltinPlugins,
  formatDisabledBuiltinCommandMessage,
  getBuiltinPluginDisplayName,
  getBuiltinPluginOrgLock,
  groupBuiltinPluginsByCategory,
  isExamplePromptsBuiltinEnabled,
  isPrivacyBuiltinEnabled,
  isPromosBuiltinEnabled,
  isSpinnerTipsBuiltinEnabled,
  isSpinnerVerbsBuiltinEnabled,
  isTabTitleMarkBuiltinEnabled,
  isTerminalProgressBarBuiltinEnabled,
  markBuiltinPluginsInitialized,
  registerBuiltinPlugin,
} from '../builtinPlugins.js'
import {
  exampleOf,
  registerExamplePromptsBuiltinPlugin,
} from '../bundled/examplePrompts.js'
import { registerPrivacyBuiltinPlugin } from '../bundled/privacy.js'
import { registerPromosBuiltinPlugin } from '../bundled/promos.js'
import { registerTerminalProgressBuiltinPlugin } from '../bundled/terminalProgress.js'
import {
  markedTitle,
  registerTitleMarkBuiltinPlugin,
} from '../bundled/titleMark.js'
import {
  isVerbsPluginAvailable,
  registerVerbsBuiltinPlugin,
} from '../bundled/verbs.js'
import { registerTipsBuiltinPlugin } from '../bundled/tips.js'
import {
  ACCOUNT_EMAIL_USER_AGENT_REFUSAL,
  checkAccountEmailUserAgent,
  filterValidNonNoreplyEmails,
} from '../../utils/permissions/accountEmailUserAgentCheck.js'
import {
  retellSlashCommandResult,
  slashCommandRun,
} from '../../utils/processUserInput/processSlashCommand.js'
import { createCommandInputMessage } from '../../utils/messages/factories.js'
import * as bootstrapState from '../../bootstrap/state.js'
import * as settingsMod from '../../utils/settings/settings.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import type { SettingsJson } from '../../utils/settings/types.js'
import type { Command } from '../../commands.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wave334-builtin-'))
  tempDirs.push(dir)
  return dir
}

describe('Official 2.1.334 Wave 6B — Built-in Plugins, /plugin UI, Privacy & Mods', () => {
  const sourceOverrides = new Map<string, SettingsJson>()
  let spies: Array<{ mockRestore: () => void }> = []

  function setTestSettings(source: string, data: SettingsJson): void {
    sourceOverrides.set(source, data)
  }

  function mergedTestSettings(): SettingsJson {
    const merged: SettingsJson = {}
    const mergedEnabled: Record<string, boolean> = {}
    for (const src of [
      'userSettings',
      'projectSettings',
      'localSettings',
      'flagSettings',
      'policySettings',
    ]) {
      const s = sourceOverrides.get(src)
      if (!s) continue
      Object.assign(merged, s)
      if (s.enabledPlugins) {
        Object.assign(mergedEnabled, s.enabledPlugins)
      }
    }
    if (Object.keys(mergedEnabled).length > 0) {
      merged.enabledPlugins = mergedEnabled
    }
    return merged
  }

  beforeEach(() => {
    clearBuiltinPlugins()
    resetSettingsCache()
    sourceOverrides.clear()
    spies = [
      spyOn(settingsMod, 'getSettingsForSource').mockImplementation(
        source => sourceOverrides.get(source) ?? null,
      ),
      spyOn(settingsMod, 'getSettings_DEPRECATED').mockImplementation(() =>
        mergedTestSettings(),
      ),
      spyOn(settingsMod, 'getInitialSettings').mockImplementation(() =>
        mergedTestSettings(),
      ),
    ]
  })

  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
    spies = []
    sourceOverrides.clear()
    clearBuiltinPlugins()
    resetSettingsCache()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#158 + #185: Built-in tab groups built-in plugins by category with plain names, Example prompts toggle, and org lock badges', () => {
    registerTerminalProgressBuiltinPlugin()
    registerTitleMarkBuiltinPlugin()
    registerExamplePromptsBuiltinPlugin()
    registerVerbsBuiltinPlugin()
    registerPromosBuiltinPlugin()
    registerPrivacyBuiltinPlugin()
    registerTipsBuiltinPlugin()

    setTestSettings('policySettings', {
      enabledPlugins: {
        'cc-plugin-privacy@builtin': true,
        'cc-plugin-promos@builtin': false,
      },
    })

    expect(BUILTIN_PLUGIN_CATEGORY_LABELS.interface).toBe('Interface')
    expect(BUILTIN_PLUGIN_CATEGORY_LABELS.commands).toBe('Commands')
    expect(BUILTIN_PLUGIN_CATEGORY_LABELS['model-input']).toBe(
      'What Claude sees',
    )
    expect(BUILTIN_PLUGIN_CATEGORY_LABELS.security).toBe('Security')
    expect(BUILTIN_PLUGIN_ORG_LOCK_LABELS.on).toBe(
      'required by your organization',
    )
    expect(BUILTIN_PLUGIN_ORG_LOCK_LABELS.off).toBe('off by your organization')

    expect(getBuiltinPluginDisplayName('cc-plugin-example-prompts')).toBe(
      'Example prompts',
    )
    expect(getBuiltinPluginDisplayName('cc-plugin-promos')).toBe('Extras')
    expect(getBuiltinPluginDisplayName('cc-plugin-privacy')).toBe('Privacy')
    expect(getBuiltinPluginOrgLock('cc-plugin-privacy@builtin')).toBe('on')
    expect(getBuiltinPluginOrgLock('cc-plugin-promos@builtin')).toBe('off')

    const groups = groupBuiltinPluginsByCategory([
      { name: 'cc-plugin-privacy', id: 'cc-plugin-privacy@builtin' },
      { name: 'cc-plugin-promos', id: 'cc-plugin-promos@builtin' },
      {
        name: 'cc-plugin-example-prompts',
        id: 'cc-plugin-example-prompts@builtin',
      },
      {
        name: 'cc-plugin-terminal-progress',
        id: 'cc-plugin-terminal-progress@builtin',
      },
    ])
    expect(groups.map(g => g.label)).toEqual([
      'Interface',
      'Commands',
      'Security',
    ])
    expect(groups[0]?.items.map(i => i.displayName)).toEqual([
      'Example prompts',
      'Terminal progress',
    ])
    expect(groups[1]?.items[0]?.lock).toBe('off')
    expect(groups[2]?.items[0]?.lock).toBe('on')

    const pluginSettingsSrc = readFileSync(
      join(process.cwd(), 'src/commands/plugin/PluginSettings.tsx'),
      'utf-8',
    )
    expect(pluginSettingsSrc).toContain('<Tab id="builtin" title="Built-in">')
  })

  test('#197: Used by row lists mods calling a noun that a mod provides', () => {
    const mods = [
      {
        name: 'voice-provider',
        pluginStorageId: 'voice-provider@local',
        providesNouns: ['voice'],
        callsNouns: ['ui.toast'],
      },
      {
        name: 'reader-mod',
        pluginStorageId: 'reader-mod@local',
        callsNouns: ['voice.speak', 'session.id'],
      },
      {
        name: 'alerts-mod',
        pluginStorageId: 'alerts-mod@local',
        scan: { calls: ['voice.chime'] },
      },
      {
        name: 'unrelated-mod',
        pluginStorageId: 'unrelated-mod@local',
        scan: { calls: ['ui.toast'] },
      },
    ]
    expect(getModNounConsumersForPlugin('voice-provider@local', mods)).toEqual([
      'alerts-mod',
      'reader-mod',
    ])
    expect(getModNounConsumersForPlugin('unrelated-mod@local', mods)).toEqual(
      [],
    )
  })

  test('#333, #334, #335: terminal progress, tab title mark, example prompts, tips, /radio & /stickers gate on built-in plugins and name plugin as /plugin lists it', async () => {
    const interactiveSpy = spyOn(
      bootstrapState,
      'getIsNonInteractiveSession',
    ).mockReturnValue(false)
    spies.push(interactiveSpy)
    markBuiltinPluginsInitialized()
    registerTerminalProgressBuiltinPlugin()
    registerTitleMarkBuiltinPlugin()
    registerExamplePromptsBuiltinPlugin()
    registerPromosBuiltinPlugin()
    registerBuiltinPlugin({
      name: 'cc-plugin-tips',
      displayName: 'Spinner tips',
      summary: 'The tip line under the spinner',
      category: 'interface',
      description: 'Spinner tips',
      isAvailable: () => true,
    })

    expect(isTerminalProgressBarBuiltinEnabled()).toBe(true)
    expect(isTabTitleMarkBuiltinEnabled()).toBe(true)
    expect(isExamplePromptsBuiltinEnabled()).toBe(true)
    expect(isSpinnerTipsBuiltinEnabled()).toBe(true)
    expect(isPromosBuiltinEnabled()).toBe(true)
    expect(markedTitle({ text: 'Claude', status: 'busy' }).marks).toEqual([
      '◐',
      '◑',
    ])
    expect(exampleOf({ sessionId: 'sess-1', file: 'app.ts' })).toMatch(
      /^Try ".+"$/,
    )

    // Turn off built-in plugins in user settings
    setTestSettings('userSettings', {
      enabledPlugins: {
        'cc-plugin-terminal-progress@builtin': false,
        'cc-plugin-title-mark@builtin': false,
        'cc-plugin-example-prompts@builtin': false,
        'cc-plugin-tips@builtin': false,
        'cc-plugin-promos@builtin': false,
      },
    })

    expect(isTerminalProgressBarBuiltinEnabled()).toBe(false)
    expect(isTabTitleMarkBuiltinEnabled()).toBe(false)
    expect(isExamplePromptsBuiltinEnabled()).toBe(false)
    expect(isSpinnerTipsBuiltinEnabled()).toBe(false)
    expect(isPromosBuiltinEnabled()).toBe(false)

    // #335: /radio and /stickers name "Extras" when turned off by user
    const radioOff = await openRadio(async () => true)
    expect(radioOff).toEqual({
      type: 'text',
      value:
        '/radio comes from Extras, which is turned off. Turn it on in /plugin.',
    })
    const stickersOff = await callStickers()
    expect(stickersOff).toEqual({
      type: 'text',
      value:
        '/stickers comes from Extras, which is turned off. Turn it on in /plugin.',
    })

    // #335: Org policy lock off
    setTestSettings('policySettings', {
      enabledPlugins: { 'cc-plugin-promos@builtin': false },
    })
    expect(formatDisabledBuiltinCommandMessage('radio')).toBe(
      '/radio comes from Extras, which your organization turned off.',
    )

    // #335: Built-in plugin not running (unavailable in this session)
    clearBuiltinPlugins()
    sourceOverrides.clear()
    resetSettingsCache()
    markBuiltinPluginsInitialized()
    registerBuiltinPlugin({
      name: 'cc-plugin-promos',
      displayName: 'Extras',
      category: 'commands',
      description: 'Extras',
      isAvailable: () => false,
    })
    expect(formatDisabledBuiltinCommandMessage('radio')).toBe(
      "/radio comes from Extras, which isn't running in this session.",
    )
  })

  test('#334, #338, #339: spinner & turn-end verbs come from cc-plugin-verbs, fall back to Working/Worked when off, keep spinnerVerbs override, and run in non-interactive/SDK surfaces', () => {
    markBuiltinPluginsInitialized()
    registerVerbsBuiltinPlugin()

    expect(isVerbsPluginAvailable()).toBe(true)
    expect(isSpinnerVerbsBuiltinEnabled()).toBe(true)
    expect(getSpinnerVerbs().length).toBeGreaterThan(10)

    // Turn off cc-plugin-verbs -> Working / Worked
    setTestSettings('userSettings', {
      enabledPlugins: { 'cc-plugin-verbs@builtin': false },
    })
    expect(isSpinnerVerbsBuiltinEnabled()).toBe(false)
    expect(getSpinnerVerbs()).toEqual(['Working'])
    expect(
      turnCompletionVerbFromUuid('12345678-1234-1234-1234-1234567890ab'),
    ).toBe('Worked')

    // User spinnerVerbs override still shows when cc-plugin-verbs is off (#334)
    setTestSettings('userSettings', {
      enabledPlugins: { 'cc-plugin-verbs@builtin': false },
      spinnerVerbs: { mode: 'replace', verbs: ['Orbiting'] },
    })
    expect(getSpinnerVerbs()).toEqual(['Orbiting'])
  })

  test('#340: command answers name only the plugin that wrote them', () => {
    const fakeCmd = {
      type: 'local',
      name: 'demo',
      description: 'Demo',
      supportsNonInteractive: false,
      load: async () => ({
        call: async () => ({ type: 'text' as const, value: 'ok' }),
      }),
    } as Command

    expect(slashCommandRun(fakeCmd, '--flag')).toEqual({
      command: 'demo',
      args: '--flag',
    })
    expect(slashCommandRun(fakeCmd, '--flag', { plugin: 'my-plugin' })).toEqual(
      {
        command: 'demo',
        args: '--flag',
        plugin: 'my-plugin',
      },
    )

    const initialMsg = createCommandInputMessage(
      '<local-command-stdout>first</local-command-stdout>',
      {
        commandRun: { command: 'demo', args: '', plugin: 'plugin-a' },
      },
    )
    const retoldByB = retellSlashCommandResult(
      {
        messages: [initialMsg],
        shouldQuery: false,
        command: fakeCmd,
        resultText: 'first',
      },
      { text: 'second', plugin: 'plugin-b' },
    )
    const msgB = retoldByB?.messages[0]
    expect(
      msgB?.type === 'system' && msgB.subtype === 'local_command'
        ? msgB.commandRun
        : undefined,
    ).toEqual({
      command: 'demo',
      args: '',
      plugin: 'plugin-b',
    })

    // Rewritten without plugin drops prior plugin attribution
    const retoldByEngine = retellSlashCommandResult(
      {
        messages: [initialMsg],
        shouldQuery: false,
        command: fakeCmd,
        resultText: 'first',
      },
      { text: 'engine text' },
    )
    const msgEngine = retoldByEngine?.messages[0]
    expect(
      msgEngine?.type === 'system' && msgEngine.subtype === 'local_command'
        ? msgEngine.commandRun
        : undefined,
    ).toEqual({
      command: 'demo',
      args: '',
    })
  })

  test('#494: /plugin list does not mark a working plugin as errored from a namesake in another marketplace, and deduplicates disabled favorites', () => {
    const otherMarketplaceErr = {
      source: 'my-plugin@marketplace-b',
      plugin: 'my-plugin',
    }
    expect(
      pluginErrorMatchesPluginId(
        otherMarketplaceErr,
        'my-plugin@marketplace-a',
        'my-plugin',
      ),
    ).toBe(false)
    expect(
      pluginErrorMatchesPluginId(
        otherMarketplaceErr,
        'my-plugin@marketplace-b',
        'my-plugin',
      ),
    ).toBe(true)
    expect(
      pluginErrorMatchesPluginId(
        { source: 'local-path', plugin: 'my-plugin' },
        'my-plugin@marketplace-a',
        'my-plugin',
      ),
    ).toBe(true)

    const deduped = dedupeDisabledFavoriteItems(
      [{ id: 'alpha@mkt' }],
      [{ id: 'alpha@mkt' }, { id: 'beta@mkt' }],
    )
    expect(deduped).toEqual([{ id: 'beta@mkt' }])
  })

  test('#329: You should know plugin lets earlier-session topics reappear in different words while still dropping exact repeats', async () => {
    const modPath = join(
      process.cwd(),
      'vendor/claude-code-mods/mods/cc-plugin-you-should-know/hooks/register.ts',
    )
    const mod = (await import(modPath)) as { register: (on: Function) => void }
    const handlers = new Map<string, Function>()
    mod.register(
      (event: string, filterOrHandler: unknown, maybeHandler?: unknown) => {
        const fn =
          typeof filterOrHandler === 'function' ? filterOrHandler : maybeHandler
        if (typeof fn === 'function') handlers.set(event, fn)
      },
    )

    const turnStep = handlers.get('turn.step')
    expect(turnStep).toBeDefined()

    const store = new Map<string, unknown>([
      ['seen', ['Earlier session topic exact wording.']],
      ['known', []],
      ['sessions', []],
    ])
    const promptsSent: string[] = []
    let forkAnswer =
      'learn: Earlier session topic exact wording.\ntag: You should know\nexplain:\n**Title**\nBody text.'

    const api = {
      session: {
        id: async () => 'sess-new',
        surfaces: async () => ['terminal'],
        version: async () => '2.1.334',
      },
      store: {
        get: async (k: string) => store.get(k),
        set: async (k: string, v: unknown) => {
          store.set(k, v)
        },
      },
      env: { get: async () => undefined },
      flag: { value: async (_name: string, def: boolean) => def },
      settings: { read: async () => ({}) },
      telemetry: { log: () => {}, mark: () => {} },
      ui: { invalidate: () => {}, log: () => {}, toast: () => {} },
      model: {
        fork: async ({ prompt }: { prompt: string }) => {
          promptsSent.push(prompt)
          return { isAnswered: true, text: forkAnswer }
        },
      },
    }

    // Step 1: exact repeat from earlier session -> prompt does NOT include earlier-session line,
    // so model can suggest it again in different words, AND exact repeat is still dropped!
    const gen1 = turnStep!(
      api,
      { index: 6, turnId: 'turn-1' },
      async function* () {},
    )
    for await (const _ of gen1) {
      // drain
    }
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(promptsSent.length).toBe(1)
    expect(promptsSent[0]).not.toContain('Earlier session topic exact wording.')
    expect(promptsSent[0]).toContain('(nothing yet)')
    // Exact repeat was dropped (no offer view set)
    const sessionsAfterExact = store.get('sessions') as Array<{
      id: string
      view?: unknown
    }>
    expect(
      sessionsAfterExact.find(s => s.id === 'sess-new')?.view,
    ).toBeUndefined()

    // Step 2: same topic rephrased in different words -> now shown!
    forkAnswer =
      'learn: Earlier session topic phrased in fresh words.\ntag: You should know\nexplain:\n**Fresh title**\nHelpful explanation.'
    const gen2 = turnStep!(
      api,
      { index: 12, turnId: 'turn-2' },
      async function* () {},
    )
    for await (const _ of gen2) {
      // drain
    }
    await new Promise(resolve => setTimeout(resolve, 30))

    const sessionsAfterFresh = store.get('sessions') as Array<{
      id: string
      view?: { kind: string; line: string }
    }>
    expect(sessionsAfterFresh.find(s => s.id === 'sess-new')?.view?.kind).toBe(
      'offer',
    )
    expect(sessionsAfterFresh.find(s => s.id === 'sess-new')?.view?.line).toBe(
      'Earlier session topic phrased in fresh words.',
    )
  })

  test('#545: Privacy built-in plugin checks git email even without OAuth account email and can be turned off in /plugin', async () => {
    markBuiltinPluginsInitialized()
    registerPrivacyBuiltinPlugin()
    expect(isPrivacyBuiltinEnabled()).toBe(true)

    const dir = makeTempDir()
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(
      join(dir, '.git', 'config'),
      '[user]\n\temail = dev-git@example.com\n',
      'utf-8',
    )

    // Filter excludes noreply addresses
    expect(
      filterValidNonNoreplyEmails([
        'noreply@github.com',
        '12345+alice@users.noreply.github.com',
        'dev-git@example.com',
      ]),
    ).toEqual(['dev-git@example.com'])

    // Works with NO OAuth account email (API key / Bedrock / Vertex)
    const gitEmailRefused = await checkAccountEmailUserAgent(
      'Bash',
      {
        command:
          'curl -A "MyApp/1.0 (dev-git@example.com)" https://example.com',
      },
      { email: undefined, cwd: dir, gitEmails: ['dev-git@example.com'] },
    )
    expect(gitEmailRefused?.behavior).toBe('deny')
    expect(gitEmailRefused?.message).toBe(ACCOUNT_EMAIL_USER_AGENT_REFUSAL)

    // Also blocks commands that dynamically read git user.email beside User-Agent without OAuth
    const dynamicReadRefused = await checkAccountEmailUserAgent(
      'Bash',
      {
        command: 'curl -A "App ($(git config user.email))" https://example.com',
      },
      { email: undefined, cwd: dir, gitEmails: [] },
    )
    expect(dynamicReadRefused?.behavior).toBe('deny')

    // Disabling the Privacy built-in plugin stops the check
    setTestSettings('userSettings', {
      enabledPlugins: { 'cc-plugin-privacy@builtin': false },
    })
    expect(isPrivacyBuiltinEnabled()).toBe(false)
    const afterDisable = await checkAccountEmailUserAgent(
      'Bash',
      {
        command:
          'curl -A "MyApp/1.0 (dev-git@example.com)" https://example.com',
      },
      { email: undefined, cwd: dir, gitEmails: ['dev-git@example.com'] },
    )
    expect(afterDisable).toBeNull()
  })

  test('R3 P1 #16: hoistFavoritePluginGroups keeps child MCP rows attached to favorited plugins and preserves scope continuity', () => {
    const unified = [
      {
        type: 'plugin',
        id: 'proj-a@mkt',
        name: 'proj-a',
        marketplace: 'mkt',
        scope: 'project',
        isEnabled: true,
        errors: [],
      },
      {
        type: 'plugin',
        id: 'user-fav@mkt',
        name: 'user-fav',
        marketplace: 'mkt',
        scope: 'user',
        isEnabled: false,
        errors: [],
      },
      {
        type: 'mcp',
        id: 'mcp:plugin:user-fav:db',
        name: 'db',
        scope: 'user',
        indented: true,
        status: 'connected',
      },
      {
        type: 'plugin',
        id: 'user-other@mkt',
        name: 'user-other',
        marketplace: 'mkt',
        scope: 'user',
        isEnabled: true,
        errors: [],
      },
    ] as any[]

    const { items, favoriteSectionIds } = hoistFavoritePluginGroups(unified, [
      'user-fav@mkt',
    ])
    expect(items.map(i => i.id)).toEqual([
      'user-fav@mkt',
      'mcp:plugin:user-fav:db',
      'proj-a@mkt',
      'user-other@mkt',
    ])
    expect(favoriteSectionIds.has('user-fav@mkt')).toBe(true)
    expect(favoriteSectionIds.has('mcp:plugin:user-fav:db')).toBe(true)
    expect(favoriteSectionIds.has('proj-a@mkt')).toBe(false)
    expect(favoriteSectionIds.has('user-other@mkt')).toBe(false)
  })

  test('R3 P2 #6: resolveAndInstallUpdatedPluginDependencies resolves transitive optional deps and filters policy-blocked optional deps', async () => {
    const policySpy = spyOn(
      pluginPolicyMod,
      'isPluginBlockedByPolicy',
    ).mockImplementation(id => id === 'blocked-opt@mkt')
    try {
      const installed: string[] = []
      const res = await resolveAndInstallUpdatedPluginDependencies({
        pluginId: 'root@mkt',
        pluginName: 'root',
        versionedPath: '/nonexistent',
        scope: 'user',
        projectPath: undefined,
        manifest: {
          name: 'root',
          dependencies: ['req-dep'],
        } as any,
        lookupDependency: async depId => {
          if (depId === 'root@mkt') {
            return { dependencies: ['req-dep'], optionalDependencies: [] }
          }
          if (depId === 'req-dep@mkt') {
            return {
              dependencies: [],
              optionalDependencies: ['good-opt', 'blocked-opt'],
            }
          }
          if (depId === 'good-opt@mkt' || depId === 'blocked-opt@mkt') {
            return { dependencies: [], optionalDependencies: [] }
          }
          return null
        },
        isInstalledAtScope: () => false,
        installDependency: async depId => {
          installed.push(depId)
          return { success: true, message: 'ok' }
        },
      })
      expect(res.ok).toBe(true)
      expect(installed).toEqual(['req-dep@mkt', 'good-opt@mkt'])
    } finally {
      policySpy.mockRestore()
    }
  })

  test('R3 P2 #8: alignment-332-334.md Waves 1-6 sum to 439 (+4 baseline = 443 HAVE)', () => {
    const board = readFileSync(
      join(
        process.cwd(),
        'docs/upstream-extraction/v2.1.332-334/boards/alignment-332-334.md',
      ),
      'utf8',
    )
    const waveCounts = [
      ...board.matchAll(/^\| Wave [1-6] \| `[^`]+` \| (\d+) \|/gm),
    ].map(m => Number(m[1]))
    expect(waveCounts).toEqual([72, 56, 64, 75, 74, 98])
    expect(waveCounts.reduce((a, b) => a + b, 0)).toBe(439)
  })
})
