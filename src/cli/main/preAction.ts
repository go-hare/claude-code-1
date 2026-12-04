import { feature } from 'bun:bundle'
import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import {
  setInlinePlugins,
  setInlinePluginsNoMcp,
  setInlinePluginUrls,
  setInstructionDirectories,
} from '../../bootstrap/state.js'
import { init } from '../../entrypoints/init.js'
import { loadPolicyLimits } from '../../services/policyLimits/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { applyConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import { clearPluginCache } from '../../utils/plugins/pluginLoader.js'
import { leftoverSideloadDisabled } from '../../utils/plugins/pluginDevMods.js'
import { writeToStderr } from '../../utils/process.js'
import { ensureKeychainPrefetchCompleted } from '../../utils/secureStorage/keychainPrefetch.js'
import { ensureMdmSettingsLoaded } from '../../utils/settings/mdm/settings.js'
import { rereadManagedSettingsIfNeeded } from '../../utils/settings/settings.js'
import {
  profileCheckpoint,
  recordStartupPhase,
} from '../../utils/startupProfiler.js'
import {
  concatPluginDirs,
  startAwaitInitializeStdinRead,
  streamJsonStdinChunks,
  waitForAwaitInitialize,
} from '../awaitInitialize.js'
import { runMigrations } from '../mainBootstrap.js'

export function registerPreActionHook(program: CommanderCommand): void {
  // Use preAction hook to run initialization only when executing a command,
  // not when displaying help. This avoids the need for env variable signaling.
  program.hook('preAction', async (thisCommand, actionCommand) => {
    profileCheckpoint('preAction_start')
    // densable Gqr(DXn) — start reading initialize before init/plugin work.
    if (
      thisCommand.getOptionValue('awaitInitialize') === true &&
      thisCommand.getOptionValue('inputFormat') === 'stream-json' &&
      thisCommand.getOptionValue('sdkUrl') === undefined &&
      !process.stdin.isTTY
    ) {
      startAwaitInitializeStdinRead(streamJsonStdinChunks)
    }
    // Await async subprocess loads started at module evaluation.
    // Nearly free — subprocesses complete during the ~135ms of imports above.
    await Promise.all([
      ensureMdmSettingsLoaded(),
      ensureKeychainPrefetchCompleted(),
    ])
    profileCheckpoint('preAction_after_keychain')
    await init()
    profileCheckpoint('preAction_after_init')

    // process.title on Windows sets the console title directly; on POSIX,
    // terminal shell integration may mirror the process name to the tab.
    // After init() so settings.json env can also gate this (gh-4765).
    // Official DISABLE_TERMINAL_TITLE densable.
    let terminalTitleDisabled = isEnvTruthy(
      process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE,
    )
    try {
      const { isTerminalTitleDisabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/residualFinalEnvGates.js') as typeof import('../../utils/residualFinalEnvGates.js')
      terminalTitleDisabled = isTerminalTitleDisabled()
    } catch {
      // residual helpers optional
    }
    if (!terminalTitleDisabled) {
      // densable: process.title="claude" (win32 SetConsoleTitle; no OSC invent).
      process.title = 'claude'
    }

    // Attach logging sinks so subcommand handlers can use logEvent/logError.
    // Before PR #11106 logEvent dispatched directly; after, events queue until
    // a sink attaches. setup() attaches sinks for the default command, but
    // subcommands (doctor, mcp, plugin, auth) never call setup() and would
    // silently drop events on process.exit(). Both inits are idempotent.
    const { initSinks } = await import('../../utils/sinks.js')
    initSinks()
    profileCheckpoint('preAction_after_sinks')

    const awaitInitializeStartedAt = performance.now()
    const awaitInitializeResult = await waitForAwaitInitialize()
    if (awaitInitializeResult) {
      recordStartupPhase(
        'await_initialize_ms',
        performance.now() - awaitInitializeStartedAt,
        awaitInitializeStartedAt,
      )
    }
    if (awaitInitializeResult?.kind === 'violation') {
      writeToStderr(awaitInitializeResult.message)
      process.exit(1)
    }
    const appliedInitialize =
      awaitInitializeResult?.kind === 'applied'
        ? awaitInitializeResult
        : undefined

    // gh-33508: --plugin-dir is a top-level program option. The default
    // action reads it from its own options destructure, but subcommands
    // (plugin list, plugin install, mcp *) have their own actions and
    // never see it. Wire it up here so getInlinePlugins() works everywhere.
    // thisCommand.opts() is typed {} here because this hook is attached
    // before .option('--plugin-dir', ...) in the chain — extra-typings
    // builds the type as options are added. Narrow with a runtime guard;
    // the collect accumulator + [] default guarantee string[] in practice.
    const instructionDirs = thisCommand.getOptionValue('instructionDirs')
    if (
      Array.isArray(instructionDirs) &&
      instructionDirs.every((p: unknown) => typeof p === 'string')
    ) {
      setInstructionDirectories(instructionDirs as string[])
    }
    const pluginDir = concatPluginDirs(
      thisCommand.getOptionValue('pluginDir'),
      appliedInitialize?.pluginDirs,
    )
    if (pluginDir.length > 0) {
      setInlinePlugins(pluginDir)
      clearPluginCache('preAction: --plugin-dir inline plugins')
    }
    // densable: pluginDirNoMcp → setInlinePluginsNoMcp (Hfe / mxr)
    const pluginDirNoMcp = concatPluginDirs(
      thisCommand.getOptionValue('pluginDirNoMcp'),
      appliedInitialize?.pluginDirsNoMcp,
    )
    if (pluginDirNoMcp.length > 0) {
      setInlinePluginsNoMcp(pluginDirNoMcp)
      clearPluginCache('preAction: --plugin-dir-no-mcp inline plugins')
    }
    const pluginUrl = thisCommand.getOptionValue('pluginUrl')
    if (
      Array.isArray(pluginUrl) &&
      pluginUrl.length > 0 &&
      pluginUrl.every((p: unknown) => typeof p === 'string')
    ) {
      setInlinePluginUrls(pluginUrl as string[])
      clearPluginCache('preAction: --plugin-url inline plugins')
    }
    // densable vfr / YAt / n1 — CLAUDE_CODE_PLUGIN_DIRS inline plugins + A8 gate.
    const leftoverSideloadFlagsDisabledMessage = (flags: string[]): string => {
      const listed = flags.join(', ')
      const verb = flags.length === 1 ? 'is' : 'are'
      return `${listed} ${verb} disabled by your organization's managed settings (disableSideloadFlags). Plugins, custom agents, and MCP servers can only be loaded from sources your administrator has approved. Ask your administrator to remove disableSideloadFlags from managed settings, or use an approved marketplace / settings file instead.`
    }
    const {
      delimiter: pathDelimiter,
      isAbsolute: isAbsPath,
      resolve: resolvePath,
    } = require('path') as typeof import('path')
    const { homedir } = require('os') as typeof import('os')
    const expandTildeLocal = (raw: string): string => {
      if (raw === '~') return homedir()
      if (raw.startsWith('~/') || raw.startsWith('~\\'))
        return resolvePath(homedir(), raw.slice(2))
      return raw
    }
    const isValidLocalPluginDir = (p: string): boolean => {
      if (!isAbsPath(p) || p.includes('\x00')) return false
      if (/^[/\\]{2}/.test(p) || /^\\\?\?(?:[/\\]|$)/.test(p)) return false
      const resolved = resolvePath(p)
      if (/^[/\\]{2}/.test(resolved)) return false
      return true
    }
    const parseEnvPluginDirs = (): string[] => {
      const rawEntries = (process.env.CLAUDE_CODE_PLUGIN_DIRS ?? '')
        .split(pathDelimiter)
        .map(entry => expandTildeLocal(entry.trim()))
        .filter(entry => entry !== '')
      const skipped = rawEntries.filter(entry => !isValidLocalPluginDir(entry))
      if (skipped.length > 0) {
        logForDebugging(
          `CLAUDE_CODE_PLUGIN_DIRS: skipped ${skipped.join(', ')}: a plugin folder here is an absolute local path or starts with ~`,
          { level: 'warn' },
        )
      }
      return rawEntries
        .filter(isValidLocalPluginDir)
        .map(entry => resolvePath(entry))
    }
    const dedupePluginDirs = (...lists: string[][]): string[] => {
      const seen = new Map<string, string>()
      for (const entry of lists.flat()) {
        const key = resolvePath(entry)
        if (!seen.has(key)) seen.set(key, entry)
      }
      return [...seen.values()]
    }
    const initNoMcpSet = new Set(
      pluginDirNoMcp.map(entry => resolvePath(entry)),
    )
    const envPluginDirs = parseEnvPluginDirs().filter(
      entry => !initNoMcpSet.has(resolvePath(entry)),
    )
    if (process.env.CLAUDE_CODE_PLUGIN_DIRS !== undefined) {
      process.env.CLAUDE_CODE_PLUGIN_DIRS = envPluginDirs.join(pathDelimiter)
    }
    if (envPluginDirs.length > 0) {
      setInlinePlugins(dedupePluginDirs(pluginDir, envPluginDirs))
      clearPluginCache('preAction: CLAUDE_CODE_PLUGIN_DIRS inline plugins')
    }

    if (leftoverSideloadDisabled()) {
      const leftoverCliFlagOn = (value: unknown): boolean =>
        Array.isArray(value)
          ? value.length > 0
          : typeof value === 'string' && value.length > 0
      const flags: string[] = []
      for (const [optKey, flagLabel] of [
        ['pluginDir', '--plugin-dir'],
        ['pluginDirNoMcp', '--plugin-dir-no-mcp'],
        ['pluginUrl', '--plugin-url'],
        ['agents', '--agents'],
      ] as const) {
        if (
          leftoverCliFlagOn(thisCommand.getOptionValue(optKey)) ||
          leftoverCliFlagOn(actionCommand?.getOptionValue(optKey))
        ) {
          flags.push(flagLabel)
        }
      }
      if (
        appliedInitialize &&
        appliedInitialize.pluginDirs.length +
          appliedInitialize.pluginDirsNoMcp.length >
          0
      ) {
        flags.push('plugins (initialize request)')
      }
      if (envPluginDirs.length > 0) {
        flags.push('CLAUDE_CODE_PLUGIN_DIRS')
      }
      if (flags.length > 0) {
        const copy = leftoverSideloadFlagsDisabledMessage(flags)
        process.stderr.write(
          envPluginDirs.length > 0
            ? `${copy} Unset CLAUDE_CODE_PLUGIN_DIRS (in the environment, or in the settings \`env\` block that sets it) to run without those folders.\n`
            : `${copy}\n`,
        )
        process.exit(1)
      }
    }

    runMigrations()
    profileCheckpoint('preAction_after_migrations')
    if (await rereadManagedSettingsIfNeeded()) {
      applyConfigEnvironmentVariables()
    }

    void loadPolicyLimits()

    profileCheckpoint('preAction_after_remote_settings')

    // Load settings sync (non-blocking, fail-open)
    // CLI: uploads local settings to remote (CCR download is handled by print.ts)
    if (feature('UPLOAD_USER_SETTINGS')) {
      void import('../../services/settingsSync/index.js').then(m =>
        m.uploadUserSettingsInBackground(),
      )
    }

    profileCheckpoint('preAction_after_settings_sync')
  })
}
