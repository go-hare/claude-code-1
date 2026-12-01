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
  eagerFindCliArg,
  eagerHasCliFlag,
  findFirstPositionalIndex,
  shouldSkipEarlyInputForPipedHelp,
  stepCliArgIndex,
  VARIADIC_LIST_OPTIONS,
} from '../utils/pipedHelpDetection.js'

export {
  eagerFindCliArg,
  eagerHasCliFlag,
  findFirstPositionalIndex,
  shouldSkipEarlyInputForPipedHelp,
  stepCliArgIndex,
  VARIADIC_LIST_OPTIONS,
}

const HAS_SPACE_OR_NON_ASCII = /\s|\P{ASCII}/u
const LOOKS_LIKE_PATH_OR_JSON_OR_URI = /^(?:[.~{\\]|\/[^\s/]*\/|\w+:\S)/
const HAS_NON_TOOL_WORD = /(?:^|[\s,])(?![A-Z\s,]|mcp__|$)/

function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateChars(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}\u2026`
}

export type PromptReadAsOptionWarning = {
  problem: string
  fix: string
}

/**
 * Official 2.1.326 #45 (`oTt`) — returns a warning when argv has no positional
 * prompt AND a variadic list option (`--add-dir`, `--allowedTools`, etc.)
 * consumed more than one value whose last token looks like natural-language
 * prompt text rather than a path, JSON object, URI, or tool name list.
 */
export function detectPromptReadAsOptionValue(
  argv: readonly string[] = process.argv.slice(2),
): PromptReadAsOptionWarning | undefined {
  if (findFirstPositionalIndex(argv) !== -1) return undefined
  for (let i = 0; i < argv.length; i++) {
    const opt = argv[i]!
    const end = stepCliArgIndex(argv, i)
    const lastValue = argv[end]?.trim()
    if (
      VARIADIC_LIST_OPTIONS.has(opt) &&
      end > i + 1 &&
      lastValue !== undefined &&
      HAS_SPACE_OR_NON_ASCII.test(lastValue) &&
      !LOOKS_LIKE_PATH_OR_JSON_OR_URI.test(lastValue) &&
      HAS_NON_TOOL_WORD.test(lastValue.replace(/\(.*\)/s, ''))
    ) {
      return {
        problem: `"${truncateChars(collapseWs(lastValue), 40)}" was read as a value of ${opt}, not as a prompt`,
        fix: `put a prompt before ${opt} or after --`,
      }
    }
    i = end
  }
  return undefined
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
