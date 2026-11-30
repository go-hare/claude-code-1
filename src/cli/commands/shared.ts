import type { Option } from '@commander-js/extra-typings'

type SortedHelpConfig = {
  sortSubcommands: true
  sortOptions: true
}

/**
 * Create help config that sorts options by long option name.
 * Commander supports compareOptions at runtime but @commander-js/extra-typings
 * doesn't include it in the type definitions, so we use Object.assign to add it.
 */
export function createSortedHelpConfig(): SortedHelpConfig {
  const getOptionSortKey = (opt: Option): string =>
    opt.long?.replace(/^--/, '') ?? opt.short?.replace(/^-/, '') ?? ''
  return Object.assign({ sortSubcommands: true, sortOptions: true } as const, {
    compareOptions: (a: Option, b: Option) =>
      getOptionSortKey(a).localeCompare(getOptionSortKey(b)),
  })
}

const AGENTS_SERIALIZED_VALUE_FLAGS = new Map<string, string>([
  ['cwd', '--cwd'],
  ['settings', '--settings'],
  ['permissionMode', '--permission-mode'],
  ['model', '--model'],
  ['effort', '--effort'],
  ['agent', '--agent'],
  ['fallbackModel', '--fallback-model'],
  ['appendSystemPrompt', '--append-system-prompt'],
  ['jsonSchema', '--json-schema'],
])

const AGENTS_SERIALIZED_MULTI_FLAGS = new Map<string, string>([
  ['addDir', '--add-dir'],
  ['mcpConfig', '--mcp-config'],
  ['pluginDir', '--plugin-dir'],
])

const AGENTS_SERIALIZED_BOOL_FLAGS = new Map<string, string>([
  ['json', '--json'],
  ['all', '--all'],
  ['dangerouslySkipPermissions', '--dangerously-skip-permissions'],
  ['allowDangerouslySkipPermissions', '--allow-dangerously-skip-permissions'],
  ['strictMcpConfig', '--strict-mcp-config'],
  ['restricted', '--restricted'],
])

const AGENTS_KNOWN_CLI_VALUE_FLAGS = new Set([
  ...AGENTS_SERIALIZED_VALUE_FLAGS.values(),
  ...AGENTS_SERIALIZED_MULTI_FLAGS.values(),
])
const AGENTS_KNOWN_CLI_BOOL_FLAGS = new Set([
  ...AGENTS_SERIALIZED_BOOL_FLAGS.values(),
])

/**
 * #1883: Build the `agentsMain(args)` argv array from Commander's
 * `cmd.optsWithGlobals()` merged with any unknown trailing args after `agents`,
 * so leading global flags before `agents` (e.g. `claude --model opus agents`)
 * are preserved on the Commander fallback path as well as the fast-path.
 */
export function buildAgentsArgsFromOptsWithGlobals(
  mergedOpts: Record<string, unknown>,
  argv: readonly string[],
): string[] {
  const out: string[] = []

  for (const [key, flag] of AGENTS_SERIALIZED_VALUE_FLAGS) {
    const val = mergedOpts[key]
    if (typeof val === 'string' && val.length > 0) {
      out.push(flag, val)
    }
  }

  for (const [key, flag] of AGENTS_SERIALIZED_MULTI_FLAGS) {
    const val = mergedOpts[key]
    if (typeof val === 'string' && val.length > 0) {
      out.push(flag, val)
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.length > 0) {
          out.push(flag, item)
        }
      }
    }
  }

  for (const [key, flag] of AGENTS_SERIALIZED_BOOL_FLAGS) {
    if (mergedOpts[key] === true) {
      out.push(flag)
    }
  }

  // Preserve any unknown trailing flags after `agents` (since `.allowUnknownOption(true)`).
  const agentsIdx = argv.indexOf('agents')
  if (agentsIdx >= 0) {
    const trailing = argv.slice(agentsIdx + 1)
    for (let i = 0; i < trailing.length; i++) {
      const token = trailing[i]!
      const eq = token.indexOf('=')
      const flag = eq > 0 ? token.slice(0, eq) : token
      if (AGENTS_KNOWN_CLI_BOOL_FLAGS.has(flag)) {
        continue
      }
      if (AGENTS_KNOWN_CLI_VALUE_FLAGS.has(flag)) {
        if (
          eq < 0 &&
          i + 1 < trailing.length &&
          !trailing[i + 1]!.startsWith('-')
        ) {
          i++
        }
        continue
      }
      out.push(token)
    }
  }

  return out
}
