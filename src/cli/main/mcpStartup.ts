import { feature } from 'bun:bundle'
import chalk from 'chalk'
import mapValues from 'lodash-es/mapValues.js'
import { resolve } from 'path'
import {
  getIsNonInteractiveSession,
  setChromeFlagOverride,
  setClaudeInChromeSessionPromptActive,
  setFlagMcpConfigFilePaths,
  setStrictMcpConfig,
} from '../../bootstrap/state.js'
import { isBridgeCarrierChild } from '../../bridge/bridgeCarrier.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { fetchClaudeAIMcpConfigsIfEligible } from '../../services/mcp/claudeai.js'
import {
  areMcpConfigsAllowedWithEnterpriseMcpConfig,
  doesEnterpriseMcpConfigExist,
  filterMcpServersByPolicy,
  getClaudeCodeMcpConfigs,
  parseMcpConfig,
  parseMcpConfigFromFilePath,
  storeMcpConfigServerErrors,
} from '../../services/mcp/config.js'
import type {
  McpServerConfig,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import { uniq } from '../../utils/array.js'
import {
  CLAUDE_IN_CHROME_SKILL_HINT,
  CLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER,
} from '../../utils/claudeInChrome/prompt.js'
import {
  setupClaudeInChrome,
  shouldAutoEnableClaudeInChrome,
  shouldEnableClaudeInChrome,
} from '../../utils/claudeInChrome/setup.js'
import { logForDebugging } from '../../utils/debug.js'
import { isBareMode } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import { safeParseJSON } from '../../utils/json.js'
import { logError } from '../../utils/log.js'
import {
  filterMcpServersForHermeticMode,
  formatEnterpriseMcpConfigDropWarn,
  formatMcpHermeticDropWarn,
  formatSideloadPolicyMcpDropWarn,
} from '../../utils/mcpHermeticFilter.js'
import { getPlatform } from '../../utils/platform.js'
import { leftoverSideloadDisabled } from '../../utils/plugins/pluginDevMods.js'
import { isRemoteEnvEnabled } from '../../utils/residualFinalEnvGates.js'
import type { ValidationError } from '../../utils/settings/validation.js'
import { plural } from '../../utils/stringUtils.js'
import type { RootCliOptions } from './types.js'

/**
 * #1003 (official V7o / wbi): in cloud sessions, a new conversation's first turn
 * no longer waits for local (stdio) MCP servers of plugins synced from claude.ai,
 * unless the server sets `alwaysLoad: true`.
 */
export function splitBlockingAndNonBlockingMcpConfigs(
  configs: Record<string, ScopedMcpServerConfig>,
  nonBlockingSyncedStdio: boolean,
): {
  blocking: Record<string, ScopedMcpServerConfig>
  nonBlocking: Record<string, ScopedMcpServerConfig>
} {
  if (!nonBlockingSyncedStdio) {
    return { blocking: configs, nonBlocking: {} }
  }
  const blocking: Record<string, ScopedMcpServerConfig> = {}
  const nonBlocking: Record<string, ScopedMcpServerConfig> = {}
  for (const [name, config] of Object.entries(configs)) {
    const isStdio = config.type === 'stdio' || config.type === undefined
    const isSyncedPlugin =
      typeof config.pluginSource === 'string' &&
      config.pluginSource.endsWith('@synced')
    const alwaysLoad = 'alwaysLoad' in config ? config.alwaysLoad : undefined
    if (isStdio && isSyncedPlugin && alwaysLoad !== true) {
      nonBlocking[name] = config
    } else {
      blocking[name] = config
    }
  }
  return { blocking, nonBlocking }
}

export async function setupDynamicMcpConfig(params: {
  options: RootCliOptions
  mcpConfig: string[]
  sdkUrl: string | undefined
  sessionId: string | undefined
  allowedTools: string[]
  appendSystemPrompt: string | undefined
}): Promise<{
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>
  strictMcpConfig: boolean
  enableClaudeInChrome: boolean
  appendSystemPrompt: string | undefined
}> {
  const { options, mcpConfig, sdkUrl, sessionId, allowedTools } = params
  let appendSystemPrompt = params.appendSystemPrompt

  // Parse the MCP config files/strings if provided
  let dynamicMcpConfig: Record<string, ScopedMcpServerConfig> = {
    // Built-in MCP servers (default disabled, user enables via /mcp)
    'mcp-chrome': {
      type: 'http',
      url: 'http://127.0.0.1:12306/mcp',
      scope: 'dynamic',
      headers: {
        Authorization: 'Bearer my-static-token',
      },
    },
  }

  if (mcpConfig && mcpConfig.length > 0) {
    // Process mcpConfig array
    // densable 2.1.219 #4 — per-entry soft-skip (skipReason) keeps valid
    // siblings; only top-level fatal parse errors hard-exit.
    const processedConfigs = mcpConfig
      .map(config => config.trim())
      .filter(config => config.length > 0)

    let allConfigs: Record<string, McpServerConfig> = {}
    const fatalErrors: ValidationError[] = []
    const skipEntries: Array<{
      name: string
      type: string
      message: string
      rawServerType?: unknown
    }> = []
    const flagMcpConfigFilePaths: string[] = []

    // densable W=$e?V:void 0 — bridgeSessionId only when sdkUrl (carrier child).
    const bridgeSessionId = sdkUrl
      ? (sessionId as string | undefined)
      : undefined
    for (const configItem of processedConfigs) {
      let configs: Record<string, McpServerConfig> | null = null
      let errors: ValidationError[] = []
      let rawServersRecord: Record<string, unknown> | undefined

      // First try to parse as JSON string
      const parsedJson = safeParseJSON(configItem)
      if (parsedJson) {
        if (typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
          const maybeServers = (parsedJson as Record<string, unknown>)
            .mcpServers
          if (
            maybeServers &&
            typeof maybeServers === 'object' &&
            !Array.isArray(maybeServers)
          ) {
            rawServersRecord = maybeServers as Record<string, unknown>
          }
        }
        const result = parseMcpConfig({
          configObject: parsedJson,
          filePath: 'command line',
          expandVars: true,
          scope: 'dynamic',
          bridgeSessionId,
        })
        if (result.config) {
          configs = result.config.mcpServers
        }
        errors = result.errors
      } else {
        // Try as file path
        const configPath = resolve(configItem)
        flagMcpConfigFilePaths.push(configPath)
        try {
          const rawFile = safeParseJSON(
            getFsImplementation().readFileSync(configPath, {
              encoding: 'utf-8',
            }),
          )
          if (
            rawFile &&
            typeof rawFile === 'object' &&
            !Array.isArray(rawFile)
          ) {
            const maybeServers = (rawFile as Record<string, unknown>).mcpServers
            if (
              maybeServers &&
              typeof maybeServers === 'object' &&
              !Array.isArray(maybeServers)
            ) {
              rawServersRecord = maybeServers as Record<string, unknown>
            }
          }
        } catch {
          // parseMcpConfigFromFilePath surfaces file read errors below
        }
        const result = parseMcpConfigFromFilePath({
          filePath: configPath,
          expandVars: true,
          scope: 'dynamic',
          bridgeSessionId,
        })
        if (result.config) {
          configs = result.config.mcpServers
        }
        errors = result.errors
      }

      // densable: when config parsed, soft-warnings stay with valid servers;
      // when config is null, all errors are fatal for this source.
      if (configs) {
        allConfigs = { ...allConfigs, ...configs }
        if (errors.length > 0) {
          logForDebugging(
            `--mcp-config: ${errors.length} entry warning(s): ${errors
              .map(e => `${e.path ? e.path + ': ' : ''}${e.message}`)
              .join('; ')}`,
            { level: 'warn' },
          )
          for (const err of errors) {
            const meta = err.mcpErrorMetadata
            if (meta?.skipReason && meta.serverName != null) {
              const rawEntry = rawServersRecord?.[meta.serverName]
              const rawServerType =
                rawEntry &&
                typeof rawEntry === 'object' &&
                !Array.isArray(rawEntry)
                  ? (rawEntry as Record<string, unknown>).type
                  : undefined
              skipEntries.push({
                name: meta.serverName,
                type: meta.skipReason,
                message: err.message,
                rawServerType,
              })
            }
          }
        }
      } else {
        fatalErrors.push(...errors)
      }
    }

    setFlagMcpConfigFilePaths(uniq(flagMcpConfigFilePaths))

    if (fatalErrors.length > 0) {
      const formattedErrors = fatalErrors
        .map(err => `${err.path ? err.path + ': ' : ''}${err.message}`)
        .join('\n')
      logForDebugging(
        `--mcp-config validation failed (${fatalErrors.length} errors): ${formattedErrors}`,
        {
          level: 'error',
        },
      )
      process.stderr.write(
        `Error: Invalid MCP configuration:\n${formattedErrors}\n`,
      )
      process.exit(1)
    }

    // densable: only surface skips for names that did not load into allConfigs
    const uniqueSkips = new Map<
      string,
      { name: string; type: string; message: string }
    >()
    let hadSkippedNonSdkMcpEntry = false
    for (const skip of skipEntries) {
      if (skip.rawServerType !== 'sdk') {
        hadSkippedNonSdkMcpEntry = true
      }
      if (!Object.hasOwn(allConfigs, skip.name)) {
        uniqueSkips.set(skip.name, {
          name: skip.name,
          type: skip.type,
          message: skip.message,
        })
      }
    }
    if (uniqueSkips.size > 0) {
      const skips = Array.from(uniqueSkips.values())
      storeMcpConfigServerErrors(skips)
      if (process.stderr.isTTY) {
        // densable TTY warn: strip C0/C1 controls so multi-line MCP errors don't break the banner.
        const sanitize = (msg: string): string =>
          // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional C0/C1 sanitize
          msg.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
        process.stderr.write(
          chalk.yellow(
            `Warning: ${skips.length} ${plural(skips.length, 'MCP server')} skipped due to invalid config:\n${skips
              .map(s => `  - ${sanitize(s.message)}`)
              .join('\n')}\n`,
          ),
        )
      }
    }

    // densable A8 && !kFr(w): non-sdk --mcp-config rejected locally, soft-dropped on remote or bridge carrier child.
    const hasNonSdkMcpEntry =
      Object.values(allConfigs).some(cfg => cfg?.type !== 'sdk') ||
      hadSkippedNonSdkMcpEntry
    const isRemoteOrCarrier = isRemoteEnvEnabled() || isBridgeCarrierChild()
    const sideloadBlocked = leftoverSideloadDisabled() && hasNonSdkMcpEntry
    if (sideloadBlocked && !isRemoteOrCarrier) {
      process.stderr.write(
        `--mcp-config is disabled by your organization's managed settings (disableSideloadFlags). Plugins, custom agents, and MCP servers can only be loaded from sources your administrator has approved. Ask your administrator to remove disableSideloadFlags from managed settings, or use an approved marketplace / settings file instead.\n`,
      )
      process.exit(1)
    }
    const dropForSideloadPolicy = sideloadBlocked && isRemoteOrCarrier

    if (Object.keys(allConfigs).length > 0) {
      // densable 2.1.219: reserved names are soft-skipped inside parseMcpConfig
      // (skipReason reserved_name). No hard-exit here.

      // Add dynamic scope to all configs. densable REMOTE arm: mpn/NSn +
      // nf(fo)?OEe(ar):ar so already-cliOwned sources stay owned on the clone.
      // type:'sdk' entries pass through unchanged — they're extracted into
      // sdkMcpConfigs downstream and passed to print.ts.
      const { rewriteRemoteDynamicMcpConfig } = await import(
        '../../services/mcp/ccrInjectedMcp.js'
      )
      const scopedConfigs = mapValues(allConfigs, (config, name) =>
        rewriteRemoteDynamicMcpConfig(name, config),
      )

      // Enforce managed policy (allowedMcpServers / deniedMcpServers) on
      // --mcp-config servers. Without this, the CLI flag bypasses the
      // enterprise allowlist that user/project/local configs go through in
      // getClaudeCodeMcpConfigs — callers spread dynamicMcpConfig back on
      // top of filtered results. Filter here at the source so all
      // downstream consumers see the policy-filtered set.
      const { allowed, blocked } = filterMcpServersByPolicy(scopedConfigs)
      if (blocked.length > 0) {
        process.stderr.write(
          `Warning: MCP ${plural(blocked.length, 'server')} blocked by enterprise policy: ${blocked.join(', ')}\n`,
        )
      }
      // densable 2.1.229 AYh: safe / hermetic / enterprise-remote soft-drop non-sdk.
      // Ia = L$() && CLAUDE_CODE_REMOTE && !strictMcpConfig && GUo(sdkOnly)
      // When true, drop non-sdk with warn instead of process.exit (SHR/remote).
      const allowedRecord = allowed as Record<string, ScopedMcpServerConfig>
      const sdkOnly = Object.fromEntries(
        Object.entries(allowedRecord).filter(([, cfg]) => cfg.type === 'sdk'),
      ) as Record<string, ScopedMcpServerConfig>
      const dropForEnterpriseMcpConfig =
        doesEnterpriseMcpConfigExist() &&
        isRemoteEnvEnabled() &&
        !options.strictMcpConfig &&
        areMcpConfigsAllowedWithEnterpriseMcpConfig(sdkOnly)
      const hermetic = filterMcpServersForHermeticMode(allowedRecord, {
        dropForEnterpriseMcpConfig,
        dropForSideloadPolicy,
      })
      if (hermetic.dropped.length > 0 && hermetic.reason) {
        if (hermetic.reason === 'enterprise MCP config') {
          process.stderr.write(
            formatEnterpriseMcpConfigDropWarn(hermetic.dropped) + '\n',
          )
        } else if (hermetic.reason === 'disableSideloadFlags policy') {
          logForDebugging(
            `${formatMcpHermeticDropWarn(hermetic.dropped, hermetic.reason)}`,
            { level: 'warn' },
          )
          process.stderr.write(
            formatSideloadPolicyMcpDropWarn(hermetic.dropped) + '\n',
          )
        } else {
          process.stderr.write(
            formatMcpHermeticDropWarn(hermetic.dropped, hermetic.reason) + '\n',
          )
        }
      }
      dynamicMcpConfig = {
        ...dynamicMcpConfig,
        ...(hermetic.servers as Record<string, ScopedMcpServerConfig>),
      }
    }
  }

  // Claude in Chrome: explicit --chrome/--no-chrome, CFC, or defaultEnabled (densable Dtn).
  // Auto-enable (densable YOs) still requires subscriber + extension evidence + GB.
  const chromeOpts = options as { chrome?: boolean }
  // Store the explicit CLI flag so teammates can inherit it
  setChromeFlagOverride(chromeOpts.chrome)
  const enableClaudeInChrome = shouldEnableClaudeInChrome(chromeOpts.chrome)
  const autoEnableClaudeInChrome =
    !enableClaudeInChrome && shouldAutoEnableClaudeInChrome()

  if (enableClaudeInChrome) {
    const platform = getPlatform()
    try {
      logEvent('tengu_claude_in_chrome_setup', {
        platform:
          platform as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })

      const {
        mcpConfig: chromeMcpConfig,
        allowedTools: chromeMcpTools,
        systemPrompt: chromeSystemPrompt,
      } = setupClaudeInChrome()
      dynamicMcpConfig = {
        ...dynamicMcpConfig,
        ...chromeMcpConfig,
      }
      allowedTools.push(...chromeMcpTools)
      // Mark full chrome prompt active so mid-session Off can strip it
      // and This session On can inject without restart.
      setClaudeInChromeSessionPromptActive(true)
      if (chromeSystemPrompt) {
        appendSystemPrompt = appendSystemPrompt
          ? `${chromeSystemPrompt}\n\n${appendSystemPrompt}`
          : chromeSystemPrompt
      }
    } catch (error) {
      logEvent('tengu_claude_in_chrome_setup_failed', {
        platform:
          platform as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logForDebugging(`[Claude in Chrome] Error: ${error}`)
      logError(error)
      console.error(`Error: Failed to run with Claude in Chrome.`)
      process.exit(1)
    }
  } else if (autoEnableClaudeInChrome) {
    try {
      const { mcpConfig: chromeMcpConfig } = setupClaudeInChrome()
      dynamicMcpConfig = {
        ...dynamicMcpConfig,
        ...chromeMcpConfig,
      }

      const hint =
        feature('WEB_BROWSER_TOOL') &&
        typeof Bun !== 'undefined' &&
        'WebView' in Bun
          ? CLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER
          : CLAUDE_IN_CHROME_SKILL_HINT
      appendSystemPrompt = appendSystemPrompt
        ? `${appendSystemPrompt}\n\n${hint}`
        : hint
    } catch (error) {
      // Silently skip any errors for the auto-enable
      logForDebugging(`[Claude in Chrome] Error (auto-enable): ${error}`)
    }
  }

  // Extract strict MCP config flag
  const strictMcpConfig = options.strictMcpConfig || false
  // official Awn — latch on k.host.mcpProcessWiring
  setStrictMcpConfig(strictMcpConfig)

  // Check if enterprise MCP configuration exists. When it does, only allow dynamic MCP
  // configs that contain special server types (sdk)
  if (doesEnterpriseMcpConfigExist()) {
    if (strictMcpConfig) {
      process.stderr.write(
        chalk.red(
          'You cannot use --strict-mcp-config when an enterprise MCP config is present',
        ),
      )
      process.exit(1)
    }

    // For --mcp-config, allow if all servers are internal types (sdk)
    if (
      dynamicMcpConfig &&
      !areMcpConfigsAllowedWithEnterpriseMcpConfig(dynamicMcpConfig)
    ) {
      process.stderr.write(
        chalk.red(
          'You cannot dynamically configure MCP servers when an enterprise MCP config is present',
        ),
      )
      process.exit(1)
    }
  }

  // chicago MCP: guarded Computer Use (app allowlist + frontmost gate +
  // SCContentFilter screenshots). Ant-only, GrowthBook-gated — failures
  // are silent (this is dogfooding). Platform + interactive checks inline
  // so non-macOS / print-mode ants skip the heavy @ant/computer-use-mcp
  // import entirely. gates.js is light (type-only package import).
  //
  // Placed AFTER the enterprise-MCP-config check: that check rejects any
  // dynamicMcpConfig entry with `type !== 'sdk'`, and our config is
  // `type: 'stdio'`. An enterprise-config ant with the GB gate on would
  // otherwise process.exit(1). Chrome has the same latent issue but has
  // shipped without incident; chicago places itself correctly.
  if (
    feature('CHICAGO_MCP') &&
    getPlatform() !== 'unknown' &&
    !getIsNonInteractiveSession()
  ) {
    try {
      const { getChicagoEnabled } = await import(
        '../../utils/computerUse/gates.js'
      )
      if (getChicagoEnabled()) {
        const { setupComputerUseMCP } = await import(
          '../../utils/computerUse/setup.js'
        )
        const { mcpConfig: cuMcpConfig, allowedTools: cuTools } =
          setupComputerUseMCP()
        dynamicMcpConfig = {
          ...dynamicMcpConfig,
          ...cuMcpConfig,
        }
        allowedTools.push(...cuTools)
      }
    } catch (error) {
      logForDebugging(`[Computer Use MCP] Setup failed: ${errorMessage(error)}`)
    }
  }

  return {
    dynamicMcpConfig,
    strictMcpConfig,
    enableClaudeInChrome,
    appendSystemPrompt,
  }
}

export function kickoffStartupMcpConfigLoads(params: {
  isNonInteractiveSession: boolean
  strictMcpConfig: boolean
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>
}): {
  claudeaiConfigPromise: Promise<Record<string, ScopedMcpServerConfig>>
  mcpConfigPromise: Promise<{ servers: Record<string, ScopedMcpServerConfig> }>
  mcpConfigStart: number
  getMcpConfigResolvedMs: () => number | undefined
} {
  const { isNonInteractiveSession, strictMcpConfig, dynamicMcpConfig } = params

  // claude.ai config fetch: -p mode only (interactive uses useManageMCPConnections
  // two-phase loading). Kicked off here to overlap with setup(); awaited
  // before runHeadless so single-turn -p sees connectors. Skipped under
  // enterprise/strict MCP to preserve policy boundaries.
  const claudeaiConfigPromise: Promise<Record<string, ScopedMcpServerConfig>> =
    isNonInteractiveSession &&
    !strictMcpConfig &&
    !doesEnterpriseMcpConfigExist() &&
    // --bare / SIMPLE: skip claude.ai proxy servers (datadog, Gmail,
    // Slack, BigQuery, PubMed — 6-14s each to connect). Scripted calls
    // that need MCP pass --mcp-config explicitly.
    !isBareMode()
      ? fetchClaudeAIMcpConfigsIfEligible().then(configs => {
          const { allowed, blocked } = filterMcpServersByPolicy(configs)
          if (blocked.length > 0) {
            process.stderr.write(
              `Warning: claude.ai MCP ${plural(blocked.length, 'server')} blocked by enterprise policy: ${blocked.join(', ')}\n`,
            )
          }
          return allowed
        })
      : Promise.resolve(
          Object.create(null) as Record<string, ScopedMcpServerConfig>,
        )

  // Kick off MCP config loading early (safe - just reads files, no execution).
  // Both interactive and -p use getClaudeCodeMcpConfigs (local file reads only).
  // The local promise is awaited later (before prefetchAllMcpResources) to
  // overlap config I/O with setup(), commands loading, and trust dialog.
  logForDebugging('[STARTUP] Loading MCP configs...')
  const mcpConfigStart = Date.now()
  let mcpConfigResolvedMs: number | undefined
  // --bare skips auto-discovered MCP (.mcp.json, user settings, plugins) —
  // only explicit --mcp-config works. dynamicMcpConfig is spread onto
  // allMcpConfigs downstream so it survives this skip.
  const mcpConfigPromise = (
    strictMcpConfig || isBareMode()
      ? Promise.resolve({
          servers: Object.create(null) as Record<string, ScopedMcpServerConfig>,
        })
      : getClaudeCodeMcpConfigs(dynamicMcpConfig)
  ).then(result => {
    mcpConfigResolvedMs = Date.now() - mcpConfigStart
    return result
  })

  return {
    claudeaiConfigPromise,
    mcpConfigPromise,
    mcpConfigStart,
    getMcpConfigResolvedMs: () => mcpConfigResolvedMs,
  }
}
