/**
 * Pure CLI argv scanning and piped-help detection helpers.
 * Extracted from `src/cli/promptAfterListOption.ts` so `src/utils/earlyInput.ts`
 * does not depend on `src/cli/`.
 */

/** Options taking one or more space-separated values (Commander `<items...>`). */
export const VARIADIC_LIST_OPTIONS = new Set<string>([
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--tools',
  '--add-dir',
  '--mcp-config',
  '--betas',
  '--file',
  '--channels',
  '--dangerously-load-development-channels',
])

/** Options taking an optional single value (only consumed when next token is not a flag). */
const OPTIONAL_VALUE_OPTIONS = new Set<string>([
  '-d',
  '--debug',
  '-r',
  '--resume',
  '--from-pr',
  '-w',
  '--worktree',
  '--teleport',
  '--cloud',
  '--remote',
  '--project',
  '--remote-control',
  '--rc',
  '--prompt-suggestions',
])

/** Options taking a required value (including all variadic options). */
const VALUE_TAKING_OPTIONS = new Set<string>([
  ...VARIADIC_LIST_OPTIONS,
  '--model',
  '--effort',
  '--agent',
  '--permission-mode',
  '--inherit-permission-mode',
  '--settings',
  '--managed-settings',
  '--setting-sources',
  '--debug-file',
  '--system-prompt',
  '--system-prompt-file',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--system-prompt-snapshot',
  '--append-subagent-system-prompt',
  '--append-subagent-system-prompt-file',
  '--plan-mode-instructions',
  '--permission-prompt-tool',
  '--permission-prompts',
  '--json-schema',
  '--fallback-model',
  '--advisor',
  '--agents',
  '--name',
  '-n',
  '--plugin-dir',
  '--plugin-dir-no-mcp',
  '--plugin-url',
  '--remote-control-session-name-prefix',
  '--exec',
  '-m',
  '--sdk-url',
  '--thinking',
  '--thinking-display',
  '--max-thinking-tokens',
  '--max-turns',
  '--max-budget-usd',
  '--task-budget',
  '--autocompact',
  '--rewind-files',
  '--resume-session-at',
  '--resume-drops-turn',
  '--workload',
  '--output-format',
  '--input-format',
  '--teammate-mode',
  '--messaging-socket-path',
  '--session-id',
  '--environment',
  '--pool',
  '--ref',
  '--on-branch',
  '--correlation-id',
  '--metadata',
  '--forward-home-settings',
  '--project-config-root',
  '--attach-serve',
  '--runner-declares',
  '--session-began-as-copy',
  '--initialize-fields',
])

function isFlagToken(token: string): boolean {
  return token.length > 1 && token.startsWith('-')
}

/** Official `ije(argv, index)` — return last index consumed by argv[index]. */
export function stepCliArgIndex(
  argv: readonly string[],
  index: number,
): number {
  const token = argv[index]
  if (token !== undefined && OPTIONAL_VALUE_OPTIONS.has(token)) {
    const next = argv[index + 1]
    return next !== undefined && !isFlagToken(next) ? index + 1 : index
  }
  if (token === undefined || !VALUE_TAKING_OPTIONS.has(token)) {
    return index
  }
  let end = index + 1
  if (VARIADIC_LIST_OPTIONS.has(token)) {
    while (end + 1 < argv.length && !isFlagToken(argv[end + 1]!)) {
      end++
    }
  }
  return Math.min(end, argv.length - 1)
}

/** Official `Han(argv)` — index of first positional arg, or -1 if none. */
export function findFirstPositionalIndex(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') {
      return i + 1 < argv.length ? i + 1 : -1
    }
    if (!isFlagToken(token)) {
      return i
    }
    i = stepCliArgIndex(argv, i)
  }
  return -1
}

/** Official `fit(predicate, argv)` — find first matching token before `--`, skipping option values. */
export function eagerFindCliArg(
  predicate: (token: string) => boolean,
  argv: readonly string[],
): number {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') break
    if (token !== undefined && predicate(token)) return i
    i = stepCliArgIndex(argv, i)
  }
  return -1
}

export function eagerHasCliFlag(
  flag: string,
  argv: readonly string[],
): boolean {
  return eagerFindCliArg(t => t === flag, argv) !== -1
}

/**
 * Official 2.1.326 #173 — returns true when `-h` or `--help` is passed and stdout
 * is not a TTY (e.g. `claude --help | less`), so early raw-mode stdin capture
 * must be skipped to leave the pager in control of the terminal.
 */
export function shouldSkipEarlyInputForPipedHelp(
  argv: readonly string[] = process.argv.slice(2),
  stdoutIsTTY: boolean = process.stdout.isTTY === true,
): boolean {
  if (stdoutIsTTY) return false
  return eagerFindCliArg(t => t === '-h' || t === '--help', argv) !== -1
}
