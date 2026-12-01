/**
 * Official 2.1.331 hidden `claude sandbox` (`install`, `status`, `uninstall`)
 * subcommands (`chunk-v92hkbj4.js`).
 */
import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import {
  type GetSandboxStatusAsyncOptions,
  getSandboxInstallResult,
  getSandboxStatusPayload,
  getSandboxStatusPayloadAsync,
  getSandboxUninstallResult,
  type RunSandboxInstallOptions,
  type RunSandboxUninstallOptions,
  runSandboxInstallAsync,
  runSandboxUninstallAsync,
  type SandboxInstallResult,
  type SandboxPostureSource,
  type SandboxStatusPayload,
  type SandboxUninstallResult,
} from '../../utils/sandboxInstall.js'
import { jsonStringify } from '../../utils/slowOperations.js'

export {
  type GetSandboxStatusAsyncOptions,
  getSandboxInstallResult,
  getSandboxStatusPayload,
  getSandboxStatusPayloadAsync,
  getSandboxUninstallResult,
  type RunSandboxInstallOptions,
  type RunSandboxUninstallOptions,
  runSandboxInstallAsync,
  runSandboxUninstallAsync,
  type SandboxInstallResult,
  type SandboxPostureSource,
  type SandboxStatusPayload,
  type SandboxUninstallResult,
}

export async function sandboxInstallHandler(): Promise<void> {
  const result = await runSandboxInstallAsync()
  process.stdout.write(`${jsonStringify(result)}\n`)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(result.status === 'ok' ? 0 : 1)
}

export async function sandboxStatusHandler(): Promise<void> {
  const payload = await getSandboxStatusPayloadAsync()
  process.stdout.write(`${jsonStringify(payload)}\n`)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(0)
}

export async function sandboxUninstallHandler(options: {
  json?: boolean
}): Promise<void> {
  const result = await runSandboxUninstallAsync()
  const output = options.json
    ? `${jsonStringify(result)}\n`
    : [
        result.message,
        ...(result.leftBehind.length > 0
          ? ['', 'Left behind:', ...result.leftBehind.map(item => `- ${item}`)]
          : []),
        '',
      ].join('\n')
  process.stdout.write(output)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(
    result.status === 'ok' || result.status === 'not_installed' ? 0 : 1,
  )
}

export function registerSandboxCommands(
  program: CommanderCommand,
): CommanderCommand {
  const sandboxCmd = program.command('sandbox', { hidden: true })

  sandboxCmd
    .command('install')
    .description(
      'Install the Windows sandbox user and network filters. Self-elevates (one UAC prompt). Prints a JSON {status, message} result and exits 0 only when status is "ok".',
    )
    .action(async () => {
      await sandboxInstallHandler()
    })

  sandboxCmd
    .command('status')
    .description(
      'Print the effective sandbox posture (enabled, its source, strict mode, filesystem policy, Bash auto-allow) and the Windows install state as one JSON line.',
    )
    .action(async () => {
      await sandboxStatusHandler()
    })

  sandboxCmd
    .command('uninstall')
    .description(
      'Remove the Windows sandbox account and network filters from this PC, then list what stays behind; Windows may ask for administrator approval',
    )
    .option(
      '--json',
      'Print one JSON line: {status, message, leftBehind, filtersChecked}',
    )
    .action(async (options: { json?: boolean }) => {
      await sandboxUninstallHandler(options)
    })

  return sandboxCmd
}
