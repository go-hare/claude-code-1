/**
 * Official 2.1.331 `claude gateway --config <path>` CLI subcommand handler.
 *
 * Validates and parses the gateway YAML/JSON config, starts the cross-process
 * HTTP auth & OTLP telemetry proxy server (`startGatewayServer`), and installs
 * graceful `SIGINT`/`SIGTERM` draining.
 */
import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { stripUtf8Bom } from '../../utils/safeJson.js'
import {
  type GatewayManagedPolicyEntry,
  validateClaudeAppsGatewayStartupConfig,
} from './claudeAppsGateway.js'
import {
  type GatewayConfig,
  type GatewayServerHandle,
  parseGatewayConfig,
  startGatewayServer,
} from './gatewayServer.js'

export const GATEWAY_AVAILABLE_CHECKS = ['config'] as const

/**
 * Official 2.1.334 #426 (`chunk-10a4gvb1.js` + `_S` in `chunk-nwvdh2a9.js`):
 * Parse and validate `--check <checks...>` arguments (comma or space separated).
 */
export function parseGatewayCheckArgs(
  rawChecks: readonly string[] | undefined,
): { ok: true; checks: string[] } | { ok: false; unknown: string[] } {
  if (!rawChecks || rawChecks.length === 0) {
    return { ok: true, checks: [] }
  }
  const split = rawChecks
    .flatMap(entry => entry.split(','))
    .map(s => s.trim())
    .filter(Boolean)
  const unknown = split.filter(
    item => !(GATEWAY_AVAILABLE_CHECKS as readonly string[]).includes(item),
  )
  if (unknown.length > 0) {
    return { ok: false, unknown }
  }
  return { ok: true, checks: split }
}

/**
 * Official 2.1.334 #426 (`_S` in `chunk-nwvdh2a9.js`): validate a gateway config
 * file and its managed policies WITHOUT connecting to Postgres or starting the
 * HTTP listener.
 */
export async function checkGatewayConfig(
  configPath: string,
  opts?: { warn?: (msg: string) => void },
): Promise<{ config: GatewayConfig; warnings: string[]; summary: string }> {
  const validated = await validateGatewayConfigPath(configPath)
  if (!validated.ok) {
    throw new Error(validated.error)
  }
  const config = parseGatewayConfig(validated.content)
  const { warnings } = validateClaudeAppsGatewayStartupConfig({
    managedPolicies: config.managed?.policies as
      | GatewayManagedPolicyEntry[]
      | undefined,
  })
  const warn = opts?.warn ?? (msg => process.stderr.write(`warn: ${msg}\n`))
  for (const w of warnings) {
    warn(w)
  }
  const summary = `${configPath}: no errors found. This does not check the database, identity provider, upstreams, credentials, certificates, or listen address.`
  return { config, warnings, summary }
}

export type GatewayConfigValidationResult =
  | { ok: true; resolvedPath: string; content: string }
  | { ok: false; error: string }

export async function validateGatewayConfigPath(
  configPath: string,
): Promise<GatewayConfigValidationResult> {
  if (!configPath || configPath.trim() === '') {
    return { ok: false, error: 'Missing required --config <path> value.' }
  }
  const resolvedPath = resolve(configPath)
  try {
    const info = await stat(resolvedPath)
    if (!info.isFile()) {
      return {
        ok: false,
        error: `Gateway config path is not a file: ${resolvedPath}`,
      }
    }
    const content = stripUtf8Bom(await readFile(resolvedPath, 'utf8'))
    if (content.trim().length === 0) {
      return {
        ok: false,
        error: `Gateway config file is empty: ${resolvedPath}`,
      }
    }
    return { ok: true, resolvedPath, content }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      error: `Cannot read gateway config ${resolvedPath}: ${message}`,
    }
  }
}

export async function startGatewayOrExit(
  configPath: string,
  opts?: {
    signal?: AbortSignal
    onListening?: (handle: GatewayServerHandle) => void
  },
): Promise<GatewayServerHandle> {
  const validated = await validateGatewayConfigPath(configPath)
  if (!validated.ok) {
    process.stderr.write(`claude gateway: ${validated.error}\n`)
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
    return undefined as never
  }

  let config: ReturnType<typeof parseGatewayConfig>
  try {
    config = parseGatewayConfig(validated.content)
    // Official 2.1.334 #426: validate managed policies BEFORE connecting to
    // Postgres or starting the HTTP listener.
    const { warnings } = validateClaudeAppsGatewayStartupConfig({
      managedPolicies: config.managed?.policies as
        | GatewayManagedPolicyEntry[]
        | undefined,
    })
    for (const w of warnings) {
      process.stderr.write(`claude gateway: warning: ${w}\n`)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(
      `claude gateway: invalid config in ${validated.resolvedPath}: ${message}\n`,
    )
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
    return undefined as never
  }

  let handle: GatewayServerHandle
  try {
    handle = await startGatewayServer(config)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`claude gateway: failed to start server: ${message}\n`)
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
    return undefined as never
  }

  process.stdout.write(
    `claude gateway: listening on ${handle.url} (config: ${validated.resolvedPath})\n`,
  )
  opts?.onListening?.(handle)

  await new Promise<void>(resolveDrain => {
    let draining = false
    const drain = (): void => {
      if (draining) return
      draining = true
      process.off('SIGINT', drain)
      process.off('SIGTERM', drain)
      opts?.signal?.removeEventListener('abort', drain)
      void handle.close().finally(() => {
        resolveDrain()
      })
    }

    process.on('SIGINT', drain)
    process.on('SIGTERM', drain)
    if (opts?.signal) {
      if (opts.signal.aborted) {
        drain()
      } else {
        opts.signal.addEventListener('abort', drain, { once: true })
      }
    }
  })

  return handle
}

export function registerGatewayCommand(
  program: CommanderCommand,
): CommanderCommand {
  const gatewayCmd = program
    .command('gateway')
    .description('Run the enterprise auth/telemetry gateway')
    .requiredOption('--config <path>', 'Path to gateway YAML config')
    .option(
      '--check <checks...>',
      'Run these checks (comma or space-separated) and exit without starting. Available: config',
    )
    .action(async ({ config, check }: { config: string; check?: string[] }) => {
      const parsedChecks = parseGatewayCheckArgs(check)
      if (!parsedChecks.ok) {
        process.stderr.write(
          `claude gateway: unknown --check ${parsedChecks.unknown.join(', ')}. Available: config\n`,
        )
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(1)
        return
      }
      try {
        if (parsedChecks.checks.length > 0) {
          const result = await checkGatewayConfig(config)
          process.stdout.write(`${result.summary}\n`)
          // eslint-disable-next-line custom-rules/no-process-exit
          process.exit(0)
          return
        }
        await startGatewayOrExit(config)
      } catch (err) {
        process.stderr.write(
          `claude gateway: ${err instanceof Error ? err.message : String(err)}\n`,
        )
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(1)
      }
    })
  return gatewayCmd
}
