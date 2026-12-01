/**
 * Official 2.1.326 CLI argv helpers:
 * - #45 (`oTt`): detect a prompt typed after a variadic list option such as
 *   `--add-dir` or `--allowedTools` that Commander consumed as an option value.
 * - #173: detect `claude --help | less` (piped help) so early raw-mode stdin
 *   capture does not steal keys from the pager.
 * - #341 (`rt` / `Ae`): refuse `--await-initialize`, `--managed-settings-in-initialize`,
 *   and `--initialize-fields` with `--bg`, `--background`, `--routine`,
 *   `--worktree --tmux`, or background session commands like `claude logs`.
 */

import {
  detectPromptReadAsOptionValue,
  eagerFindCliArg,
  eagerHasCliFlag,
  findFirstPositionalIndex,
  type PromptReadAsOptionWarning,
  shouldSkipEarlyInputForPipedHelp,
  stepCliArgIndex,
  VARIADIC_LIST_OPTIONS,
} from '../utils/pipedHelpDetection.js'

export {
  detectPromptReadAsOptionValue,
  eagerFindCliArg,
  eagerHasCliFlag,
  findFirstPositionalIndex,
  type PromptReadAsOptionWarning,
  shouldSkipEarlyInputForPipedHelp,
  stepCliArgIndex,
  VARIADIC_LIST_OPTIONS,
}

/**
 * Official 2.1.326 #341 (`rt`) — returns whichever initialize-stdin option is
 * present in argv before `--`, if any.
 */
export function findInitializeCliOption(
  argv: readonly string[],
): string | undefined {
  if (eagerHasCliFlag('--managed-settings-in-initialize', argv)) {
    return '--managed-settings-in-initialize'
  }
  if (
    eagerFindCliArg(
      t => t === '--initialize-fields' || t.startsWith('--initialize-fields='),
      argv,
    ) !== -1
  ) {
    return '--initialize-fields'
  }
  return eagerHasCliFlag('--await-initialize', argv)
    ? '--await-initialize'
    : undefined
}

/**
 * Official 2.1.326 #341 (`Ae`) — format the refusal error message when an
 * initialize-stdin option is combined with `--bg`, `--background`, `--routine`,
 * `--worktree --tmux`, or a background session command.
 */
export function formatInitializeConflictError(
  argv: readonly string[],
): string | undefined {
  const opt = findInitializeCliOption(argv)
  if (opt === undefined) return undefined
  return `Error: ${opt} can't be combined with \`--bg\`, \`--background\`, \`--routine\`, \`--worktree --tmux\` or a background session command such as \`claude logs\`: none of those reads the initialize request, so managed settings, settings, denied tools, plugins or MCP servers sent in it would be lost. Nothing was started. Remove those options, or remove ${opt} and pass the values with --managed-settings, --settings, --disallowedTools, --plugin-dir or --mcp-config.`
}
