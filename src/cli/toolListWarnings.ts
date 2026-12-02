/**
 * Official 2.1.326 #2 (`Om`, `$l`, `Wl`) — startup warning when an
 * `--allowedTools`, `--disallowedTools` or `--tools` CLI value has an entry
 * that doesn't look like a complete rule or tool name.
 */
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { parseToolListFromCLI } from '../utils/permissions/permissionSetup.js'
import { permissionRuleValueFromString } from '../utils/permissions/permissionRuleParser.js'
import {
  findFirstPositionalIndex,
  stepCliArgIndex,
  VARIADIC_LIST_OPTIONS,
} from '../utils/pipedHelpDetection.js'
import { truncateToWidth } from '../utils/truncate.js'

function countChar(text: string, ch: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++
  }
  return count
}

/**
 * Official `Om(e)` — returns true when a parsed CLI rule entry looks malformed
 * or split across commas/parentheses.
 */
export function looksLikeIncompleteToolRule(entry: string): boolean {
  const trimmed = entry.trim()
  if (!trimmed) return false
  const openIdx = trimmed.indexOf('(')
  const closeIdx = trimmed.lastIndexOf(')')
  if (openIdx !== -1 || closeIdx !== -1) {
    // Missing closing paren, empty parens, closing paren before opening, or trailing text after ')'
    if (
      openIdx === -1 ||
      closeIdx === -1 ||
      closeIdx <= openIdx + 1 ||
      closeIdx !== trimmed.length - 1
    ) {
      return true
    }
    const toolPart = trimmed.slice(0, openIdx)
    // Empty tool name or space before '('
    if (!toolPart || /\s$/.test(toolPart) || /\s/.test(toolPart)) {
      return true
    }
    const parsed = permissionRuleValueFromString(trimmed)
    if (!parsed.toolName) {
      return true
    }
  }
  const unescaped = trimmed.replace(/\\[\s\S]/g, '')
  if (
    trimmed.includes(',') &&
    countChar(unescaped, '(') !== countChar(unescaped, ')')
  ) {
    return true
  }
  return false
}

/**
 * Plain tool name check for `--tools`: parentheses are never valid in `--tools`
 * (official `Wl` passes `--tools` through `Om` and also rejects `Tool(...)` rules).
 */
export function looksLikeInvalidToolsEntry(entry: string): boolean {
  const trimmed = entry.trim()
  if (!trimmed) return false
  if (trimmed.includes('(') || trimmed.includes(')')) {
    return true
  }
  return looksLikeIncompleteToolRule(trimmed)
}

function formatRuleHint(
  consequence: string,
  settingKey: 'allow' | 'deny',
): string {
  return `doesn't look like a complete rule, so ${consequence}. A rule looks like Bash or Bash(git *). Check for a missing ")", a space before "(", or text after ")". If a ")" belongs inside your rule, the list may have split there and the quoted text is only part of it: move the whole rule to permissions.${settingKey} in settings this session reads.`
}

function splitDisallowedPreservingParens(raw: readonly string[]): string[] {
  const out: string[] = []
  for (const item of raw) {
    let depth = 0
    let start = 0
    for (let i = 0; i < item.length; i++) {
      const ch = item[i]
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '(') depth++
      else if (ch === ')' && depth > 0) depth--
      else if (ch === ',' && depth === 0) {
        const piece = item.slice(start, i).trim()
        if (piece) out.push(piece)
        start = i + 1
      }
    }
    const tail = item.slice(start).trim()
    if (tail) out.push(tail)
  }
  return out
}

export type IncompleteCliToolListInput = {
  allowedTools: readonly string[]
  disallowedTools: readonly string[]
  tools: readonly string[]
}

/**
 * Official `Wl({ allowedTools, disallowedTools, tools })` — returns one
 * startup warning per CLI flag that contains entries looking like incomplete
 * permission rules (or non-tool-names for `--tools`).
 */
export function detectIncompleteCliToolListWarnings({
  allowedTools,
  disallowedTools,
  tools,
}: IncompleteCliToolListInput): string[] {
  const specs: Array<
    [
      flag: '--allowedTools' | '--disallowedTools' | '--tools',
      values: readonly string[],
      message: string,
    ]
  > = [
    [
      '--allowedTools',
      allowedTools,
      formatRuleHint(
        'this list may allow more or less than you meant',
        'allow',
      ),
    ],
    [
      '--disallowedTools',
      disallowedTools,
      formatRuleHint('a tool you meant to block may still run', 'deny'),
    ],
    [
      '--tools',
      tools,
      "doesn't look like a tool name, so this list may not give you the tools you meant. Use plain names such as Bash or Read, without parentheses.",
    ],
  ]

  // Official Wl: track entries in `--disallowedTools` that cleanly split
  // without embedded commas or escaped closing parens so valid compound rules
  // are not falsely flagged.
  const validDisallowedCounts = new Map<string, number>()
  for (const raw of disallowedTools) {
    for (const part of splitDisallowedPreservingParens([raw])) {
      if (
        !part.includes(',') &&
        !part.includes('\\)') &&
        !looksLikeIncompleteToolRule(part)
      ) {
        for (const token of parseToolListFromCLI([part])) {
          validDisallowedCounts.set(
            token,
            (validDisallowedCounts.get(token) ?? 0) + 1,
          )
        }
      }
    }
  }
  const validDisallowedKeys = new Set(validDisallowedCounts.keys())
  const consumeValidDisallowed = (token: string): boolean => {
    const remaining = validDisallowedCounts.get(token) ?? 0
    validDisallowedCounts.set(token, remaining - 1)
    return (
      remaining > 0 ||
      (validDisallowedKeys.has(token) && disallowedTools.includes(token))
    )
  }

  return specs.flatMap(([flag, values, message]) => {
    if (values.length === 0) return []
    const parsed = parseToolListFromCLI([...values])
    const bad = parsed.filter(entry => {
      if (flag === '--disallowedTools' && consumeValidDisallowed(entry)) {
        return false
      }
      return flag === '--tools'
        ? looksLikeInvalidToolsEntry(entry)
        : looksLikeIncompleteToolRule(entry)
    })
    const first = bad[0]
    if (first === undefined) return []
    const more =
      bad.length > 1 ? ` This list has ${bad.length - 1} more like it.` : ''
    const display = truncateToWidth(first, 64)
    return [`${flag}: "${display}" ${message}${more}`]
  })
}

// ---------------------------------------------------------------------------
// Official 2.1.333 (#325) — chunk-f69j9t40.js (`PKt` / `agl`) &
// chunk-21ewjwz6.js (`Hgt`): stop the launch when `--allowedTools` or
// `--tools` receives a multi-value list that looks like it swallowed a prompt
// or malformed non-tool tokens.
// ---------------------------------------------------------------------------

const TOOL_LIST_STOP_OPTIONS = new Set<string>([
  '--allowedTools',
  '--allowed-tools',
  '--tools',
])

const KNOWN_BUILTIN_TOOLS_FOR_ARG_CHECK = new Set<string>([
  'Agent',
  'Task',
  'Bash',
  'PowerShell',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Skill',
  'TodoWrite',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'TaskStop',
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'EnterWorktree',
  'ExitWorktree',
  'LSP',
  'ToolSearch',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Monitor',
  'Brief',
  'SendUserMessage',
  'SendMessage',
  'REPL',
  'Sleep',
  'ListMcpResources',
  'ReadMcpResource',
  'ListPeers',
  'RemoteTrigger',
  'ScheduleWakeup',
  'PushNotification',
  'SendUserFile',
  'SyntheticOutput',
  'default',
])

const HAS_SPACE_OR_NON_ASCII = /\s|\P{ASCII}/u
const LOOKS_LIKE_PATH_OR_JSON_OR_URI = /^(?:[.~{\\]|\/[^\s/]*\/|\w+:\S)/
const HAS_NON_TOOL_WORD = /(?:^|[\s,])(?![A-Z\s,]|mcp__|$)/
const LOOKS_LIKE_TOOL_OR_RULE_TOKEN =
  /^!?(?:[A-Z]\w*|[^\W_]*_\w*)(?:\*|\(.*\))?$/s

function looksLikeNaturalLanguagePrompt(value: string): boolean {
  return (
    HAS_SPACE_OR_NON_ASCII.test(value) &&
    !LOOKS_LIKE_PATH_OR_JSON_OR_URI.test(value) &&
    HAS_NON_TOOL_WORD.test(value.replace(/\(.*\)/s, ''))
  )
}

function splitToolArgItems(value: string): {
  items: string[]
  isSpaced: boolean
  isUnclosed: boolean
} {
  const items: string[] = []
  let current = ''
  let depth = 0
  let isSpaced = false
  for (const ch of value) {
    if (depth === 0 && /[\s,]/.test(ch)) {
      isSpaced ||= ch !== ','
      items.push(current)
      current = ''
      continue
    }
    depth = Math.max(depth + (ch === '(' ? 1 : ch === ')' ? -1 : 0), 0)
    current += ch
  }
  return {
    items: [...items, current].filter(Boolean),
    isSpaced,
    isUnclosed: depth > 0,
  }
}

function isKnownToolOrRuleName(item: string): boolean {
  const name = item.replace(/^!/, '').replace(/\(.*/s, '')
  return (
    KNOWN_BUILTIN_TOOLS_FOR_ARG_CHECK.has(name) ||
    /^(?:mcp__|preset:)/.test(name)
  )
}

function isSuspiciousToolListValue(value: string): boolean {
  const { items, isSpaced, isUnclosed } = splitToolArgItems(value)
  const parsed = parseToolListFromCLI([value])
  if (
    (isUnclosed && parsed.length > 1 && parsed.some(isKnownToolOrRuleName)) ||
    items.some(item =>
      parseToolListFromCLI([item]).slice(1).some(isKnownToolOrRuleName),
    )
  ) {
    return true
  }
  return (
    !items.every(isKnownToolOrRuleName) &&
    (looksLikeNaturalLanguagePrompt(value) ||
      (isSpaced && items.length > 1) ||
      (items.some(isKnownToolOrRuleName) &&
        items.some(
          item =>
            !isKnownToolOrRuleName(item) &&
            !LOOKS_LIKE_TOOL_OR_RULE_TOKEN.test(item) &&
            (HAS_SPACE_OR_NON_ASCII.test(item) ||
              LOOKS_LIKE_PATH_OR_JSON_OR_URI.test(item) ||
              /[/?#]/.test(item)),
        )))
  )
}

function findBadToolListArg(values: readonly string[]): string | undefined {
  const tail = values.slice(1)
  if (tail.length === 0) return undefined
  const multiNonTool =
    tail.length > 1 &&
    tail
      .flatMap(v => splitToolArgItems(v).items)
      .some(
        item =>
          !isKnownToolOrRuleName(item) &&
          !LOOKS_LIKE_TOOL_OR_RULE_TOKEN.test(item),
      )
  for (let i = values.length - 1; i >= 0; i--) {
    if (isSuspiciousToolListValue(values[i]!)) {
      return values[i]
    }
  }
  return multiNonTool ? tail.join(' ') : undefined
}

export type SwallowedToolListPrompt = {
  option: string
  problem: string
  fix: string
}

function collapseWsForMsg(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function truncateCharsForMsg(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}\u2026`
}

/**
 * Official 2.1.333 (`u(argv)` / `agl(argv)`) — detect when `--allowedTools` or
 * `--tools` consumed several values that look like a swallowed prompt or
 * multi-value list error.
 */
export function detectSwallowedToolListArg(
  argv: readonly string[] = process.argv.slice(2),
): SwallowedToolListPrompt | undefined {
  if (findFirstPositionalIndex(argv) !== -1) return undefined
  for (let i = 0; i < argv.length; i++) {
    const opt = argv[i]!
    const end = stepCliArgIndex(argv, i)
    const vals = argv.slice(i + 1, end + 1).map(v => v.trim())
    const bad = TOOL_LIST_STOP_OPTIONS.has(opt)
      ? findBadToolListArg(vals)
      : VARIADIC_LIST_OPTIONS.has(opt)
        ? vals.slice(1).slice(-1).find(looksLikeNaturalLanguagePrompt)
        : undefined
    if (bad !== undefined && TOOL_LIST_STOP_OPTIONS.has(opt)) {
      return {
        option: opt,
        problem: `"${truncateCharsForMsg(collapseWsForMsg(bad), 40)}" was read as a value of ${opt}, not as a prompt`,
        fix: `put a prompt before ${opt} or after --`,
      }
    }
    i = end
  }
  return undefined
}

/**
 * Official 2.1.333 (#325 `Hgt`) — format the fatal launch-stop message when
 * `--allowedTools` or `--tools` swallowed a prompt or non-tool values given as
 * several CLI tokens (gated by `tengu_crispy_fairy`, default on).
 */
export function formatToolListLaunchStopError(
  argv: readonly string[] = process.argv.slice(2),
): string | undefined {
  const hit = detectSwallowedToolListArg(argv)
  if (
    hit === undefined ||
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_crispy_fairy', true) === false
  ) {
    return undefined
  }
  const { option, problem, fix } = hit
  return `${problem} · ${fix}\nClaude Code stopped before granting tools · for a tool list, repeat ${option} before it`
}
