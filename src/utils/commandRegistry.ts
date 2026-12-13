import { type Command, getCommandName } from '../types/command.js'

export type CommandRegistryHooks = {
  builtInCommandNames: () => Set<string>
  clearCommandsCache: () => void
  getBridgeCommandSafety: (
    cmd: Command,
    args: string,
  ) => { ok: true } | { ok: false; reason?: string }
}

let registeredHooks: CommandRegistryHooks | null = null

export function registerCommandRegistryHooks(
  hooks: CommandRegistryHooks,
): void {
  registeredHooks = hooks
}

function getOrLoadHooks(): CommandRegistryHooks {
  if (registeredHooks) return registeredHooks
  // Lazy load when callers (e.g., isolated unit tests) invoke helpers before
  // src/commands.ts has been imported.
  const commandsMod =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../commands.js') as typeof import('../commands.js')
  return {
    builtInCommandNames: commandsMod.builtInCommandNames,
    clearCommandsCache: commandsMod.clearCommandsCache,
    getBridgeCommandSafety: commandsMod.getBridgeCommandSafety,
  }
}

export function getBuiltInCommandNames(): Set<string> {
  return getOrLoadHooks().builtInCommandNames()
}

export function clearRegisteredCommandsCache(): void {
  if (!registeredHooks) return
  registeredHooks.clearCommandsCache()
}

export function getRegisteredBridgeCommandSafety(
  cmd: Command,
  args: string,
): { ok: true } | { ok: false; reason?: string } {
  return getOrLoadHooks().getBridgeCommandSafety(cmd, args)
}

export function findCommand(
  commandName: string,
  commands: Command[],
): Command | undefined {
  return commands.find(
    _ =>
      _.name === commandName ||
      getCommandName(_) === commandName ||
      _.aliases?.includes(commandName),
  )
}

export function hasCommand(commandName: string, commands: Command[]): boolean {
  return findCommand(commandName, commands) !== undefined
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII-range check for mYe comparator
const ASCII_NAME_RE = /^[\x00-\x7f]*$/

/**
 * Official `mYe` (2.1.293 #330) — sort ASCII names before non-ASCII names.
 */
export function compareAsciiFirst(a: string, b: string): number {
  const aAscii = ASCII_NAME_RE.test(a)
  if (aAscii !== ASCII_NAME_RE.test(b)) return aAscii ? -1 : 1
  if (aAscii) return a.localeCompare(b)
  if (a === b) return 0
  return a < b ? -1 : 1
}
