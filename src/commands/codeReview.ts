/**
 * /code-review — Thorough code review covering bugs, security, performance,
 * and maintainability. Supports effort levels and --comment/--fix flags.
 *
 * densable 2.1.218 WJf / HBT / xol / sdr:
 * - context: fork by default (background subagent via shouldBackgroundForkedSkill)
 * - subcommands: { ultra: "ultrareview" } → `/code-review ultra` redirects to cloud
 * - densable 2.1.246 `ji()` omits disableModelInvocation (loader ?? false)
 * - /simplify is an alias for /code-review --fix
 *
 * densable 2.1.223:
 * - aliases: ['review'] — `/review` is `/code-review`
 * - codeReviewLastEffort — no-level reuses last typed effort
 *
 * densable 2.1.289:
 * - `--max-findings <n>|all|default` — persist as codeReviewLastMaxFindings
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.js'
import type { Command } from '../types/command.js'
import type { ToolUseContext } from '../Tool.js'
import { getPrintOutputFormat } from '../bootstrap/state.js'
import { getMainLoopModel } from '../utils/model/model.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { isBundledSkillKillSwitchOn } from '../skills/bundledSkills.js'
import {
  CODE_REVIEW_CATEGORY_LABELS,
  CODE_REVIEW_NO_ISSUES,
  CODE_REVIEW_SEVERITIES,
  CODE_REVIEW_SEVERITY_LABELS,
  type CodeReviewLabeledCategory,
  type CodeReviewSeverity,
  formatCodeReviewFindings,
  formatCodeReviewForegroundForkResult,
} from '../utils/codeReviewFormat.js'
import {
  detectShallowCloneBranchIssue,
  detectStackedBranchParent,
  formatShallowCloneReviewInstructions,
  formatStackedBranchReviewInstructions,
  type ShallowCloneBranchIssue,
  type StackedBranchInfo,
} from './review/stackBranch.js'
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js'
import {
  detectCurrentRepositoryWithHost,
  getCachedRepositoryHost,
} from '../utils/detectRepository.js'
import { isUltrareviewEnabled } from './review/ultrareviewEnabled.js'

export {
  CODE_REVIEW_CATEGORY_LABELS,
  CODE_REVIEW_NO_ISSUES,
  CODE_REVIEW_SEVERITIES,
  CODE_REVIEW_SEVERITY_LABELS,
  type CodeReviewLabeledCategory,
  type CodeReviewSeverity,
  formatCodeReviewFindings,
  formatCodeReviewForegroundForkResult,
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
type EffortLevel = (typeof EFFORT_LEVELS)[number]

/** densable 2.1.289 — parsed `--max-findings` value (default clears persist). */
export type CodeReviewMaxFindings = number | 'all' | 'default'

const MAX_FINDINGS_FLAG_RE =
  /(^|\s)--max-findings(?:(?:\s*=\s*|\s+)(?!--)(\S+)|\s*=\S*)?(?=\s|$)/g

const BASE_FLAG_RE =
  /(^|\s)--base(?:(?:\s*=\s*|\s+)(?!--)(\S+)|\s*=\S*)?(?=\s|$)/g

/**
 * Official 2.1.354 (#26): strip `--base <branch>` / `--base=<branch>` so the
 * branch name is never misread as the review target itself; diff direction is
 * always `<base>...HEAD` (your own changes against `<base>`).
 */
export function parseCodeReviewBaseFlag(args: string): {
  rest: string
  base?: string
  baseIgnored: boolean
} {
  let captured: string | undefined
  let sawFlag = false
  const rest = args
    .replace(BASE_FLAG_RE, (_m, _lead: string, value?: string) => {
      sawFlag = true
      if (value !== undefined) captured = value
      return ' '
    })
    .replace(/\s+/g, ' ')
    .trim()
  if (!sawFlag) {
    return { rest: args.trim(), baseIgnored: false }
  }
  const trimmed = captured?.trim()
  if (!trimmed) {
    return { rest, baseIgnored: true }
  }
  return { rest, base: trimmed, baseIgnored: false }
}

/**
 * densable 2.1.289 — strip `--max-findings` and parse its value.
 * Valid: whole number > 0, `all`, `default`. Anything else → ignored.
 */
export function parseCodeReviewMaxFindingsFlag(args: string): {
  rest: string
  /** Parsed value when the flag was present and valid (includes `default`). */
  maxFindings?: CodeReviewMaxFindings
  /** Flag present but value not valid. */
  maxFindingsIgnored: boolean
} {
  let captured: string | undefined
  let sawFlag = false
  const rest = args
    .replace(MAX_FINDINGS_FLAG_RE, (_m, _lead: string, value?: string) => {
      sawFlag = true
      if (value !== undefined) captured = value
      return ' '
    })
    .replace(/\s+/g, ' ')
    .trim()
  if (!sawFlag) {
    return { rest: args.trim(), maxFindingsIgnored: false }
  }
  if (captured === undefined) {
    return { rest, maxFindingsIgnored: true }
  }
  const v = captured.trim().toLowerCase()
  if (v === 'all' || v === 'default') {
    return { rest, maxFindings: v, maxFindingsIgnored: false }
  }
  if (/^\d+$/.test(captured.trim())) {
    const n = Number(captured.trim())
    if (Number.isSafeInteger(n) && n > 0) {
      return { rest, maxFindings: n, maxFindingsIgnored: false }
    }
  }
  return { rest, maxFindingsIgnored: true }
}

const COMMENT_SEVERITY_IN_WORDS = `Open each finding's text with its severity in words, never with an emoji: "Important:", "Pre-existing (not from this change, not blocking):" or "Nit (optional):".`

function buildCommentInstructions(includeSeverityInWords: boolean): string {
  return `
## Posting to GitHub (--comment)
The \`--comment\` flag was passed. After producing the findings list, if the
review target is a GitHub PR, post each finding as an inline PR comment via
\`gh api repos/{owner}/{repo}/pulls/{pr}/comments\` with a suggestion block
when the fix is clear.${includeSeverityInWords ? ` ${COMMENT_SEVERITY_IN_WORDS}` : ''} If the target is not a PR, print the findings to the
terminal and note that \`--comment\` was ignored.`
}

const FIX_INSTRUCTIONS = `
## Applying fixes (--fix)
The \`--fix\` flag was passed. After the review phase completes, apply each
confirmed finding to the working tree. For each fix:
1. Make the minimal change that addresses the finding
2. Run the project's lint/typecheck if available
3. If a fix introduces new issues, revert it and note why
Summarize what was fixed and what was skipped.`

/** Official 2.1.349 (#395) + 2.1.352 + 2.1.354 (#26): valid flags accepted by `/code-review`. */
export const CODE_REVIEW_VALID_FLAGS = [
  '--fix',
  '--comment',
  '--stack',
  '--base',
  '--max-findings',
  '--include-nits',
  '--include-pre-existing',
  '--post',
  '--no-post',
] as const

const CODE_REVIEW_BOOLEAN_FLAG_NAMES = [
  'comment',
  'fix',
  'stack',
  'include-nits',
  'include-pre-existing',
  'post',
  'no-post',
] as const

/**
 * Official 2.1.349 (#395): format a clear error naming any mistyped flag
 * (e.g. `--fixx`) alongside the list of valid `/code-review` flags.
 */
export function formatUnknownCodeReviewFlagsError(
  unknownFlags: readonly string[],
): string {
  const unique = Array.from(new Set(unknownFlags))
  const label = unique.length === 1 ? 'flag' : 'flags'
  return `Unknown /code-review ${label}: ${unique.join(', ')}. Valid flags: ${CODE_REVIEW_VALID_FLAGS.join(', ')}`
}

/**
 * densable AJf — strip known boolean flags anywhere; keep raw first token
 * (pre-strip) for ultra detection, collect any unknown `--*` flags (#395),
 * and return the residual scope string.
 */
export function parseCodeReviewFlagArgs(
  args: string,
  flagNames: readonly string[] = CODE_REVIEW_BOOLEAN_FLAG_NAMES,
): {
  rawFirstToken: string
  flags: Set<string>
  unknownFlags: string[]
  rest: string
} {
  const trimmed = args.trim()
  const rawFirstToken = trimmed.split(/\s+/, 1)[0] ?? ''
  const flags = new Set<string>()
  let rest = trimmed
  for (const name of flagNames) {
    const re = new RegExp(`(?:^|\\s)--${name}(?=\\s|$)`, 'g')
    const next = rest.replace(re, '')
    if (next !== rest) {
      flags.add(name)
      rest = next.trim()
    }
  }
  const unknownFlags: string[] = []
  const keptTokens: string[] = []
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    if (/^--[a-zA-Z0-9]/.test(token)) {
      unknownFlags.push(token)
    } else {
      keptTokens.push(token)
    }
  }
  return {
    rawFirstToken,
    flags,
    unknownFlags,
    rest: keptTokens.join(' '),
  }
}

/** densable DBT — effort-like token that is not a known level. */
const UNRECOGNIZED_EFFORT_RE = new RegExp(
  `^(${EFFORT_LEVELS.map(l => l.slice(0, 3)).join('|')})[a-z]*$`,
  'i',
)

/** densable okt — exact effort level (case-insensitive). */
function parseEffortLevelToken(token: string): EffortLevel | undefined {
  const lower = token.trim().toLowerCase()
  return (EFFORT_LEVELS as readonly string[]).includes(lower)
    ? (lower as EffortLevel)
    : undefined
}

/**
 * densable xol — parse effort / ultra / --comment / --fix / --max-findings / target.
 * First token `ultra` → ultraFallback (subcommand redirect handles real launch;
 * this is for getPrompt when ultra is not redirected).
 *
 * densable 2.1.223: when no explicit level, prefer `lastEffort` (codeReviewLastEffort)
 * over hard-coded medium.
 *
 * densable 2.1.289: `--max-findings` parsed before effort tokens; invalid values
 * set `maxFindingsIgnored` and leave the flag out of `rest`.
 */
export function parseCodeReviewArgs(
  args: string,
  lastEffort?: EffortLevel,
): {
  level: EffortLevel
  target: string
  comment: boolean
  fix: boolean
  ultraFallback: boolean
  unrecognizedLevel?: string
  /** densable xol.explicit — set only when user named a valid effort level. */
  explicit?: EffortLevel
  /** densable: last stored effort reused when user typed no level. */
  reusedLastEffort?: EffortLevel
  /**
   * densable 2.1.289 — flag value when present and valid (`default` included).
   * Absent when the flag was omitted.
   */
  maxFindings?: CodeReviewMaxFindings
  /** densable 2.1.289 — flag present but value not valid. */
  maxFindingsIgnored: boolean
  /** densable He — `--post` stripped so it is not a review target. */
  post: boolean
  /** densable He — `--no-post` stripped so it is not a review target. */
  noPost: boolean
  /** Official 2.1.352: `--stack` reviews the full branch stack instead of only the current branch. */
  stack: boolean
  /** Official 2.1.348 / 2.1.352: `--include-nits` includes minor findings. */
  includeNits: boolean
  /** Official 2.1.348 / 2.1.352: `--include-pre-existing` includes pre-existing bugs. */
  includePreExisting: boolean
  /** Official 2.1.354 (#26): `--base <branch>` reviews `<base>...HEAD` (your changes vs base). */
  base?: string
  /** Official 2.1.354 (#26): `--base` passed without a branch name. */
  baseIgnored: boolean
  /** Official 2.1.349 (#395): unrecognized `--*` flags (e.g. `--fixx`). */
  unknownFlags: string[]
  /** Official 2.1.349 (#395): formatted error naming mistyped flags and valid flags. */
  unknownFlagsError?: string
} {
  const maxFlag = parseCodeReviewMaxFindingsFlag(args)
  const baseFlag = parseCodeReviewBaseFlag(maxFlag.rest)
  const { rawFirstToken, flags, unknownFlags, rest } = parseCodeReviewFlagArgs(
    baseFlag.rest,
  )
  const comment = flags.has('comment')
  const fix = flags.has('fix')
  const post = flags.has('post')
  const noPost = flags.has('no-post')
  const stack = flags.has('stack')
  const includeNits = flags.has('include-nits')
  const includePreExisting = flags.has('include-pre-existing')
  const unknownFlagsError =
    unknownFlags.length > 0
      ? formatUnknownCodeReviewFlagsError(unknownFlags)
      : undefined
  const tokens = rest.split(/\s+/).filter(Boolean)
  const first = tokens[0] ?? ''
  const maxFields = {
    maxFindings: maxFlag.maxFindings,
    maxFindingsIgnored: maxFlag.maxFindingsIgnored,
    ...(baseFlag.base !== undefined ? { base: baseFlag.base } : {}),
    baseIgnored: baseFlag.baseIgnored,
    post,
    noPost,
    stack,
    includeNits,
    includePreExisting,
    unknownFlags,
    ...(unknownFlagsError ? { unknownFlagsError } : {}),
  }

  // densable: ultra is detected on raw first token (before flag strip)
  if (rawFirstToken.toLowerCase() === 'ultra') {
    return {
      level: 'max',
      target: tokens.slice(1).join(' '),
      comment,
      fix,
      ultraFallback: true,
      ...maxFields,
    }
  }

  const explicit =
    first.toLowerCase() === 'ultra' ? undefined : parseEffortLevelToken(first)
  if (explicit !== undefined) {
    return {
      level: explicit,
      explicit,
      target: tokens.slice(1).join(' '),
      comment,
      fix,
      ultraFallback: false,
      ...maxFields,
    }
  }

  // densable: unrecognized effort-like token keeps full rest as target
  const unrecognizedLevel = UNRECOGNIZED_EFFORT_RE.test(first)
    ? first
    : undefined
  const fallback = lastEffort ?? 'medium'
  return {
    level: fallback,
    target: rest,
    comment,
    fix,
    ultraFallback: false,
    unrecognizedLevel,
    reusedLastEffort: lastEffort,
    ...maxFields,
  }
}

/**
 * densable 2.1.223 — persist last typed effort (only when user named a valid level).
 */
export function rememberCodeReviewEffort(level: EffortLevel): void {
  saveGlobalConfig(current => {
    if (current.codeReviewLastEffort === level) return current
    return { ...current, codeReviewLastEffort: level }
  })
}

/**
 * densable 2.1.289 — persist last `--max-findings`. `default` clears the field.
 */
export function rememberCodeReviewMaxFindings(
  value: CodeReviewMaxFindings,
): void {
  const next = value === 'default' ? undefined : value
  saveGlobalConfig(current => {
    if (current.codeReviewLastMaxFindings === next) return current
    return { ...current, codeReviewLastMaxFindings: next }
  })
}

const REMOTE_REPORT_FINDINGS_ENTRYPOINTS = new Set([
  'remote',
  'remote_desktop',
  'remote_mobile',
  'remote_trigger',
])

const COWORK_ENTRYPOINTS = new Set(['remote_cowork', 'remote_cowork_trigger'])

/**
 * densable `Et` — ReportFindings path is on for `CLAUDE_CODE_REPORT_FINDINGS`
 * (`"spawn"`) or for Desktop/Web remote-control / cloud sessions gated by
 * `tengu_purring_micali` (`"message"`), excluding Cowork and subagents.
 */
export function codeReviewUsesReportFindings(context: ToolUseContext): boolean {
  if (context.options.isSkillPreload || context.agentId !== undefined) {
    return false
  }
  const format = getPrintOutputFormat()
  if (format === 'text' || format === 'json') return false
  if (!context.options.tools.some(tool => tool.name === 'ReportFindings')) {
    return false
  }
  if (process.env.CLAUDE_CODE_REPORT_FINDINGS) return true

  const platform = context.options.messageClientPlatform
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  const isCowork =
    entrypoint !== undefined && COWORK_ENTRYPOINTS.has(entrypoint)
  const isBridge = process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge'
  const isRemoteSession =
    Boolean(process.env.CLAUDE_CODE_REMOTE) &&
    entrypoint !== undefined &&
    REMOTE_REPORT_FINDINGS_ENTRYPOINTS.has(entrypoint)

  return (
    (platform === 'desktop_app' || platform === 'web_claude_ai') &&
    !isCowork &&
    (isBridge || isRemoteSession) &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_purring_micali', true)
  )
}

/** densable `We` — ReportFindings / o5-bmin ceiling. */
export const CODE_REVIEW_FINDINGS_CAP = 32

type CodeReviewModelFamily =
  | 'default'
  | 'claude-sonnet-5'
  | 'claude-opus-4-8'
  | 'claude-opus-5'

/**
 * densable `me` cell names. Only the names that change the findings ceiling
 * matter here: `low-sonnet5` has no maximum; `o5-bmin` clamps all / >32 to 32.
 */
export const CODE_REVIEW_CELLS: Record<
  CodeReviewModelFamily,
  Record<EffortLevel, string>
> = {
  default: {
    low: 'bugs-low-v1',
    medium: 'bugs-conventions-v1',
    high: 'bugs-conventions-v1',
    xhigh: 'bugs-conventions-xhigh-v1',
    max: 'bugs-conventions-max-v1',
  },
  'claude-sonnet-5': {
    low: 'low-sonnet5',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  },
  'claude-opus-4-8': {
    low: 'o48-low-v1',
    medium: 'o48-med-v1',
    high: 'o48-high-v1',
    xhigh: 'o48-xhigh-v1',
    max: 'max',
  },
  'claude-opus-5': {
    low: 'low',
    medium: 'o5-bmin',
    high: 'o5-bmin',
    xhigh: 'o48-xhigh-v1',
    max: 'max',
  },
}

/** densable `Ge` — family key in `me`, else `default`. */
export function codeReviewModelFamily(
  model: string | undefined,
): CodeReviewModelFamily {
  if (!model) return 'default'
  const lower = model.toLowerCase()
  if (lower.includes('claude-opus-4-8')) return 'claude-opus-4-8'
  if (/claude-sonnet-5(?![-.0-9])/.test(lower)) return 'claude-sonnet-5'
  if (/claude-opus-5(?![-.0-9])/.test(lower)) return 'claude-opus-5'
  return 'default'
}

export function codeReviewEffortCell(
  model: string | undefined,
  level: EffortLevel,
): string {
  return CODE_REVIEW_CELLS[codeReviewModelFamily(model)][level]
}

/**
 * Official 2.1.348 / 2.1.352 (#341 / #495): On Fable and on Opus 5.5 or later,
 * at every effort level below `max`, `/code-review` actively checks for missed
 * bugs and hides minor findings (`nit` and `pre_existing`, except `security`
 * and `review-md`) by default unless `--include-nits` or `--include-pre-existing`
 * is passed.
 */
export function shouldHideMinorFindingsByDefault(
  model: string | undefined,
  level: EffortLevel,
): boolean {
  if (level === 'max' || !model) return false
  const lower = model.toLowerCase()
  if (lower.includes('fable')) return true
  const opusMatch = /opus[-_ ]?(\d+)[._-](\d+)/.exec(lower)
  if (opusMatch) {
    const major = Number(opusMatch[1])
    const minor = Number(opusMatch[2])
    return major > 5 || (major === 5 && minor >= 5)
  }
  const opusMajorOnly = /opus[-_ ]?(\d+)(?![._-\d])/.exec(lower)
  if (opusMajorOnly) {
    return Number(opusMajorOnly[1]) >= 6
  }
  return false
}

/**
 * Official 2.1.348 / 2.1.352 (#341 / #495): compute which finding severities
 * are hidden from the user for the given model, effort level, and flags.
 */
export function getCodeReviewHiddenSeverities(options: {
  model?: string
  level: EffortLevel
  includeNits?: boolean
  includePreExisting?: boolean
}): CodeReviewSeverity[] {
  if (!shouldHideMinorFindingsByDefault(options.model, options.level)) {
    return []
  }
  const hidden: CodeReviewSeverity[] = []
  if (!options.includeNits) {
    hidden.push('nit')
  }
  if (!options.includePreExisting) {
    hidden.push('pre_existing')
  }
  return hidden
}

/** densable `tt` — modelEffort for a family/level (`claude-sonnet-5` low -> `medium`, else `level`). */
export function codeReviewModelEffort(
  model: string | undefined,
  level: EffortLevel,
): EffortLevel {
  const family = codeReviewModelFamily(model)
  if (family === 'claude-sonnet-5' && level === 'low') return 'medium'
  return level
}

/**
 * densable `on` — resolve asked/stated/reused max-findings for this review.
 * Reuses stored last when the flag was omitted (not on low-sonnet5 or skill preload).
 * ReportFindings or cell `o5-bmin` clamps `all` and values above 32 to 32.
 * `low-sonnet5` leaves stated unset.
 */
export function resolveCodeReviewMaxFindings(options: {
  maxFindings?: CodeReviewMaxFindings
  maxFindingsIgnored: boolean
  lastMaxFindings?: number | 'all'
  cell?: string
  isSkillPreload?: boolean
  usesReportFindings?: boolean
}): {
  asked?: number | 'all'
  stated?: number | 'all'
  reused: boolean
  ignored: boolean
} {
  const {
    maxFindings,
    maxFindingsIgnored,
    lastMaxFindings,
    cell = 'low',
    isSkillPreload = false,
    usesReportFindings = false,
  } = options
  const lastValid =
    lastMaxFindings === 'all' ||
    (typeof lastMaxFindings === 'number' &&
      Number.isSafeInteger(lastMaxFindings) &&
      lastMaxFindings > 0)
  const canReuse =
    maxFindings === undefined &&
    cell !== 'low-sonnet5' &&
    !isSkillPreload &&
    lastValid
  const asked = canReuse
    ? lastMaxFindings
    : maxFindings === 'default'
      ? undefined
      : maxFindings
  const stated =
    cell === 'low-sonnet5'
      ? undefined
      : (usesReportFindings || cell === 'o5-bmin') &&
          (asked === 'all' ||
            (typeof asked === 'number' && asked > CODE_REVIEW_FINDINGS_CAP))
        ? CODE_REVIEW_FINDINGS_CAP
        : asked
  return {
    asked,
    stated,
    reused: canReuse,
    ignored: maxFindingsIgnored,
  }
}

/** densable `nn` plus the fork/local wrapper around a non-empty notice. */
export function formatCodeReviewMaxFindingsNotice(options: {
  asked?: number | 'all'
  stated?: number | 'all'
  reused: boolean
  ignored: boolean
  /** densable `D` — local fork report, not the ReportFindings path. */
  willRunAsFork?: boolean
  /** densable `r` — prompt copy says "the user". */
  voice?: 'the user' | 'you'
}): string {
  const {
    asked,
    stated,
    reused,
    ignored,
    willRunAsFork = true,
    voice = 'the user',
  } = options
  const parts: string[] = []
  if (ignored) {
    parts.push(
      `\`--max-findings\` was ignored: type a whole number above zero, \`all\`, or \`default\` after it.${
        reused ? '' : ' Using the usual limit.'
      }`,
    )
  }
  const capSentence = `This review reports at most ${CODE_REVIEW_FINDINGS_CAP} findings, so the limit is ${CODE_REVIEW_FINDINGS_CAP} here.`
  if (asked !== undefined && stated === undefined) {
    parts.push(
      '`--max-findings` does not change this review: low effort here has no maximum.',
    )
  } else if (stated !== asked) {
    parts.push(
      reused
        ? `${voice === 'you' ? 'You' : 'The user'} set \`--max-findings ${asked}\` last time. ${capSentence}`
        : capSentence,
    )
  } else if (reused && asked !== undefined) {
    parts.push(
      asked === 'all'
        ? `Reporting every finding, as ${voice} chose last time with \`--max-findings all\`.`
        : `Reporting up to ${asked} ${asked === 1 ? 'finding' : 'findings'}, the limit ${voice} set last time with \`--max-findings\`.`,
    )
  }
  const notice = parts.join(' ')
  if (!notice) return ''
  const reuseHint = reused
    ? 'passing `--max-findings default` goes back to the usual limit'
    : undefined
  if (willRunAsFork) {
    return `(${notice} Open your report with one short line telling the user this${
      reuseHint ? `, and that ${reuseHint}` : ''
    }; that opening line reaches them with the findings.)\n`
  }
  return `(${notice} Tell the user this in one short line as you begin${
    reuseHint ? `, including that ${reuseHint}` : ''
  }.)\n`
}

/**
 * densable notice when reusing last effort / ignoring unrecognized level.
 */
export function formatCodeReviewEffortNotice(options: {
  level: EffortLevel
  reusedLastEffort?: EffortLevel
  unrecognizedLevel?: string
}): string {
  const { level, reusedLastEffort, unrecognizedLevel } = options
  if (unrecognizedLevel) {
    const reuseHint =
      reusedLastEffort !== undefined && reusedLastEffort === level
        ? ', the level the user typed last time'
        : ''
    return `(Ignoring unrecognized effort "${unrecognizedLevel}"; valid: ${EFFORT_LEVELS.join(', ')}. Using ${level}${reuseHint}.)\n`
  }
  if (reusedLastEffort !== undefined) {
    return `(No effort level given — reusing ${reusedLastEffort}, the level the user typed last time. Type a level like \`/code-review high\` to change it.)\n`
  }
  return ''
}

function defaultMaxFindingsForLevel(level: EffortLevel): number {
  if (level === 'low') return 5
  if (level === 'medium') return 8
  if (level === 'high') return 10
  return 15
}

const BUGS_SEVERITY_GUIDANCE = `Every finding's \`severity\` is one of:
- \`important\`: a bug that should be fixed before merging because this change adds it or makes it worse. If someone can hit it, a rare trigger does not lower the severity.
- \`pre_existing\`: a bug that exists in the codebase but that this change did not introduce. A bug in unchanged lines is \`pre_existing\` if the change only fails to fix it, and \`important\` if the change re-exposes it.
- \`nit\`: a minor issue, worth fixing but not blocking: a broken CLAUDE.md rule, or a bug that harms nobody, such as a misleading log line.

Order findings most-severe first: \`important\`, then \`pre_existing\`, then \`nit\`. Never drop a finding for its severity.
Write each \`summary\` in two or three short sentences. Start with the problem as a user of the code would see it. Next say where it happens and what sets it off. End with "Fix:" and the change to make, or what to check if you are not sure.`

export function buildPrompt(
  level: EffortLevel,
  target: string,
  comment: boolean,
  fix: boolean,
  ultraFallbackNote = '',
  unrecognizedNote = '',
  maxFindingsNote = '',
  maxFindingsCap?: number | 'all',
  cell?: string,
  usesReportFindings = false,
  reviewMdText = '',
  extraFlags?: {
    stack?: boolean
    base?: string
    includeNits?: boolean
    includePreExisting?: boolean
    stackedBranch?: StackedBranchInfo | null
    shallowClone?: ShallowCloneBranchIssue | null
    model?: string
  },
): string {
  const isBugsOnlyCell = (cell ?? '').startsWith('bugs-')
  const header = `You are performing a thorough code review at **${level}** effort level.`
  const hideMinorByDefault = shouldHideMinorFindingsByDefault(
    extraFlags?.model,
    level,
  )
  const hiddenSeverities = getCodeReviewHiddenSeverities({
    model: extraFlags?.model,
    level,
    includeNits: extraFlags?.includeNits,
    includePreExisting: extraFlags?.includePreExisting,
  })

  const stackInstr = extraFlags?.stack
    ? '\n\n## Branch Stack Review (--stack)\nThe `--stack` flag was passed. Review the entire branch stack from the base branch (e.g. `origin/main...HEAD`) plus any uncommitted changes, rather than only the current branch in a Graphite or git-town stack.'
    : ''

  const stackedLayerInstr =
    !target &&
    !extraFlags?.base &&
    !extraFlags?.stack &&
    extraFlags?.stackedBranch
      ? `\n\n## Current Stack Layer\n${formatStackedBranchReviewInstructions(extraFlags.stackedBranch)}`
      : ''

  const shallowCloneInstr = extraFlags?.shallowClone
    ? `\n\n## Shallow Clone Branch Guard\n${formatShallowCloneReviewInstructions(extraFlags.shallowClone)}`
    : ''

  const baseBranch = extraFlags?.base
  const baseInstr = baseBranch
    ? `\n\n## Base Branch Comparison (--base ${baseBranch})\nThe \`--base ${baseBranch}\` flag specifies the base branch to compare YOUR OWN changes against. Review the diff of your current branch and uncommitted changes relative to \`${baseBranch}\` by running \`git diff ${baseBranch}...HEAD\` (merge-base of \`${baseBranch}\` and \`HEAD\` to \`HEAD\`, i.e. \`git merge-base ${baseBranch} HEAD\`) plus any uncommitted working tree changes (\`git diff HEAD\`). Do NOT review commits on \`${baseBranch}\` itself and do NOT invert the diff direction to \`HEAD...${baseBranch}\`.`
    : ''

  const severityFilterNotes: string[] = []
  if (hideMinorByDefault) {
    severityFilterNotes.push(
      'Before finalizing, run an explicit missed-bugs check over every changed hunk, caller, and edge case so no real correctness bug is missed.',
    )
  }
  if (hiddenSeverities.length > 0) {
    const gradedList = hiddenSeverities.map(s => `\`${s}\``).join(' or ')
    severityFilterNotes.push(
      `The user is not shown the findings graded ${gradedList}, other than those whose category is \`security\` or \`review-md\`. Act only on the findings that are shown. Do not post, fix, count or mention the others beside the list, not even as skipped.`,
    )
  }
  if (extraFlags?.includeNits) {
    severityFilterNotes.push(
      'The `--include-nits` flag was passed: include minor/nit findings in your report.',
    )
  }
  if (extraFlags?.includePreExisting) {
    severityFilterNotes.push(
      'The `--include-pre-existing` flag was passed: include pre-existing bugs found in touched/surrounding code.',
    )
  }
  const severityFilterInstr =
    severityFilterNotes.length > 0 ? severityFilterNotes.join('\n') : ''

  const targetInstr = target
    ? `Review target: \`${target}\`\n\nIf this is a PR number, run \`gh pr diff ${target}\` to get the diff. If it's a file path, read the file. If empty, review the current git diff (\`git diff HEAD\`).${baseInstr}${stackInstr}${shallowCloneInstr}`
    : baseBranch
      ? `Review your changes against base branch \`${baseBranch}\`: run \`git diff ${baseBranch}...HEAD\` (plus any uncommitted changes via \`git diff HEAD\`).${baseInstr}${stackInstr}${shallowCloneInstr}`
      : extraFlags?.stackedBranch && !extraFlags?.stack
        ? `Review the current branch layer of the stack: run \`git diff ${extraFlags.stackedBranch.parentBranch}...HEAD\` plus any uncommitted working tree changes (\`git diff HEAD\`).${stackedLayerInstr}${shallowCloneInstr}`
        : `Review the current changes: run \`git diff HEAD\` (or \`git diff --cached\` if staged).${stackInstr}${shallowCloneInstr}`

  const cap =
    maxFindingsCap === 'all'
      ? 'every confirmed finding (no cap)'
      : typeof maxFindingsCap === 'number'
        ? String(maxFindingsCap)
        : cell === 'low-sonnet5'
          ? 'no maximum'
          : String(defaultMaxFindingsForLevel(level))

  const anglesSection = isBugsOnlyCell
    ? level === 'low'
      ? `### Phase 2 — Find issues (bugs)
Flag runtime-correctness bugs visible from the hunk alone:
- Logic errors, inverted/wrong conditions, off-by-one, null/undefined deref
- Removed guards, falsy-zero checks, missing \`await\`, wrong-variable copy-paste, error swallowed in catch
Do **not** flag reuse, simplification, efficiency, style, naming, or missing tests (run \`/simplify\` for cleanup passes).`
      : `### Phase 2 — Find issues (bugs + CLAUDE.md conventions)
Run independent analysis passes looking ONLY for:

**Correctness angles:**
- Logic errors, off-by-one, null/undefined paths
- Race conditions, async/await misuse
- Removed invariants/guards or broken cross-file callers
- Type mismatches the compiler can't catch

**Conventions (CLAUDE.md) angle:**
- Check governing \`CLAUDE.md\` / \`CLAUDE.local.md\` files for clear violations of stated rules, quoting the exact rule and the line that breaks it.

Do **not** report reuse, simplification, efficiency, or altitude cleanups here (run \`/simplify\` for those).`
    : `### Phase 2 — Find issues (${level === 'low' ? '3' : level === 'medium' ? '5' : '7'} angles)
Run independent analysis passes looking for:

**Correctness angles:**
- Logic errors, off-by-one, null/undefined paths
- Race conditions, async/await misuse
- Type mismatches the compiler can't catch

**Quality angles:**
- Code that duplicates existing utilities (check imports)
- Missing error handling at system boundaries
- Performance: O(n²) where O(n) exists, unnecessary allocations

${
  level !== 'low'
    ? `**Altitude angle:**
- Does the change fit the project's architecture?
- Are there simpler approaches the author may have missed?`
    : ''
}`

  const reportSection = usesReportFindings
    ? isBugsOnlyCell
      ? `Call the \`ReportFindings\` tool once with \`{level, findings}\` ranked most-severe first. Each entry has \`file\`, \`line\`, \`summary\`, \`short_summary\` (<=60 chars), \`failure_scenario\`, \`severity\` (\`important\`, \`pre_existing\`, or \`nit\`), and \`category\` (\`security\` for security issues, \`review-md\` for a break of a REVIEW.md rule, or \`correctness\`/\`conventions\`). If nothing survives, call it with an empty array and do not also print the findings as text.\n\n${BUGS_SEVERITY_GUIDANCE}`
      : `Call the \`ReportFindings\` tool once with the verified findings ranked most-severe first (pass an empty array if nothing survived verification) and do not also print the findings as text.`
    : isBugsOnlyCell
      ? `Return findings as a JSON array (most severe first), or \`[]\` if nothing survives:
\`\`\`json
[
  {
    "file": "path/to/file.ext",
    "line": 123,
    "summary": "the problem, where it happens and what sets it off. Fix: the change to make",
    "failure_scenario": "concrete inputs/state → wrong output/crash",
    "severity": "one of: important, nit, pre_existing",
    "category": "optional: security (for security issues) or review-md (for a break of a REVIEW.md rule)"
  }
]
\`\`\`

Give security findings the category \`security\`, and a break of a REVIEW.md rule the category \`review-md\`. Findings with no label are shown as important by default.

${BUGS_SEVERITY_GUIDANCE}`
      : `Present confirmed findings as a numbered list (never as a raw JSON array):
\`\`\`
1. [severity] file:line — title
   Description of the issue and how to fix it.
\`\`\``

  const phases = `
## Review Process

### Phase 1 — Gather context
1. Get the diff (see target above)
2. Read any files referenced in the diff that need full context
3. Check for test files related to changed code

${anglesSection}

For each finding, note: file, line, ${isBugsOnlyCell ? 'severity (`important`, `pre_existing`, or `nit`), summary ending with `Fix:`' : 'severity (bug/perf/style), one-line summary'}, and a concrete failure scenario.

### Phase 3 — Verify (adversarial)
For each candidate finding, ask: "Can I construct a specific input or sequence that triggers this?" Drop findings where the answer is no.

### Phase 4 — Report
${reportSection}

Cap at ${cap} findings. ${isBugsOnlyCell ? 'Correctness bugs always outrank conventions findings when the cap forces a cut.' : 'Prioritize bugs over style.'}
If no issues found, ${isBugsOnlyCell && !usesReportFindings ? 'return `[]` (formatted as "Code review found no issues.").' : 'say so clearly.'}`

  return [
    ultraFallbackNote,
    unrecognizedNote,
    maxFindingsNote,
    header,
    targetInstr,
    severityFilterInstr,
    phases,
    reviewMdText,
    comment ? buildCommentInstructions(isBugsOnlyCell) : '',
    fix ? FIX_INSTRUCTIONS : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * densable `hve` + `yGe` + `hR` — port stripped, www-stripped, then
 * github.com / gitlab.com / bitbucket.org plus ssh aliases. No self-hosted
 * hostname table (gold `n` is only `ssh.github.com` / `altssh.gitlab.com` /
 * `altssh.bitbucket.org`).
 */
function gitRemoteHostKind(
  host: string,
): 'github' | 'gitlab' | 'bitbucket' | 'other' {
  let h = host
    .replace(/:\d+$/, '')
    .replace(/[\t\n\r]/g, '')
    .toLowerCase()
  while (h.endsWith('.')) h = h.slice(0, -1)
  while (h.startsWith('www.')) h = h.slice(4)
  if (h === 'github.com' || h === 'ssh.github.com') return 'github'
  if (h === 'gitlab.com' || h === 'altssh.gitlab.com') return 'gitlab'
  if (
    h === 'bitbucket.org' ||
    h === 'ssh.bitbucket.org' ||
    h === 'altssh.bitbucket.org'
  ) {
    return 'bitbucket'
  }
  return 'other'
}

/**
 * densable `oto` / `Tee` — GitLab MR target (`/-/merge_requests/N`, `!N`, or
 * a non-URL target while the cached origin host is GitLab).
 */
export function isGitLabCodeReviewTarget(target: string): boolean {
  if (/\/-\/merge_requests\/\d/.test(target) || /^!\d+$/.test(target)) {
    return true
  }
  if (/^https?:\/\//i.test(target)) return false
  const host = getCachedRepositoryHost()
  return host !== null && gitRemoteHostKind(host) === 'gitlab'
}

/**
 * densable `Oa` / `x(T)` — `--post` is ultra-only. Local review strips it from
 * the target; only `post===true` prefixes the ignored sentence onto the local
 * notice. `--no-post` strips with no sentence. `gitlabTarget` is gold `oto`.
 */
export function wrapCodeReviewPostIgnored(
  note: string,
  options: {
    post: boolean
    comment: boolean
    gitlabTarget?: boolean
  },
): string {
  if (!options.post) return note
  const gitlab = options.gitlabTarget === true
  const clause = options.comment
    ? gitlab
      ? 'when the target is a GitLab merge request, your `--comment` is what posts the findings as one general MR note via glab'
      : 'when the target is a GitHub PR, your `--comment` is what posts the findings as inline PR comments'
    : gitlab
      ? 'this local review will not post to GitLab; `--comment` is the flag that posts local findings as a general MR note'
      : 'this local review will not post to GitHub; `--comment` is the flag that posts local findings as inline PR comments'
  return `${note}(The typed \`--post\` applies only to the \`/code-review ultra\` cloud review and was ignored — ${clause}. Tell the user this in one short line.)\n`
}

/**
 * densable FBT — ultraFallback note when cloud path is not available or not
 * launched via subcommand redirect (e.g. model-invoked path / ultraFallback).
 *
 * densable branches:
 * - !$Z() (ultraEnabled false): environment / account access copy
 * - ultraEnabled + ultrareview command registered: tell user to type /code-review ultra
 * - ultraEnabled + command not registered: terminal `claude ultrareview` / silent local --fix
 */
export function formatCodeReviewUltraFallbackNote(options: {
  ultraEnabled: boolean
  fix: boolean
  level: EffortLevel
  isNonInteractive?: boolean
  /** densable: commands.some(name===ultrareview && enabled) */
  ultraCommandAvailable?: boolean
}): string {
  const {
    ultraEnabled,
    fix,
    level,
    isNonInteractive,
    ultraCommandAvailable = true,
  } = options
  if (!ultraEnabled) {
    if (fix) {
      return `(Running a local ${level}-effort review and applying its findings.)\n`
    }
    if (isNonInteractive) {
      return `(ultra (cloud review) requires claude.ai account access this session doesn't have — see https://code.claude.com/docs/en/ultrareview. Falling back to a local ${level}-effort review.)\n`
    }
    return `(ultra (cloud review) isn't available in this environment — see https://code.claude.com/docs/en/ultrareview. Falling back to a local ${level}-effort review.)\n`
  }
  if (fix) {
    return ultraCommandAvailable
      ? `(Claude can't launch the cloud review directly — type \`/code-review ultra --fix\` to review in the cloud and apply the findings locally when it completes. Running a local ${level}-effort review and applying its findings for now.)\n`
      : `(Running a local ${level}-effort review and applying its findings.)\n`
  }
  return ultraCommandAvailable
    ? `(Claude can't launch the cloud review directly — type \`/code-review ultra\` to run it. Falling back to a local ${level}-effort review for now.)\n`
    : `(Claude can't launch the cloud review directly — the user can run \`claude ultrareview\` from a terminal to start it. Falling back to a local ${level}-effort review for now.)\n`
}

/** densable `Ea` / `Ks` — effort level first before any target, remembered --max-findings, ultra --post. */
function codeReviewCommandDescription(): string {
  const ultra = isUltrareviewEnabled()
  const effortTail = ultra
    ? '; ultra: deep multi-agent review in the cloud (requires claude.ai account access)'
    : ''
  const postTail = ultra
    ? ' For ultra on a GitHub.com PR target, --post asks to post the finished review’s findings to the PR as a single comment from the user’s GitHub account (not a review; the launch dialog still confirms in interactive sessions, while non-interactive mode posts on the flag alone) and --no-post hides that option.'
    : ''
  return `Review the current diff, or a PR number/branch/path target, for correctness bugs (plus broken CLAUDE.md rules and cleanups where the model's recipe covers them; see /simplify) at the effort level given first, before any target (${EFFORT_LEVELS.join('|')}: from few high-confidence findings to many, some uncertain${effortTail}); with no level given, it reuses the level you typed last. On Fable and on Opus 5.5 or later, at every level but max, nits and bugs that predate the change are left out unless you pass --include-nits or --include-pre-existing. Pass --comment to post findings as inline PR comments, or --fix to apply them to the working tree after the review. Pass --max-findings <n> to report up to n findings, or --max-findings all for every finding. The choice stays until you pass --max-findings default.${postTail}`
}

/** Official `Vs` (#1293) — only use max/ultra when explicitly requested. */
function codeReviewWhenToUse(): string {
  return isUltrareviewEnabled()
    ? 'Use the max or ultra level only when the user, or instructions such as CLAUDE.md or a skill, explicitly ask for one, never on your own judgment: they are the costliest reviews and start many reviewer subagents.'
    : 'Use the max level only when the user, or instructions such as CLAUDE.md or a skill, explicitly ask for it, never on your own judgment: it is the costliest level and starts many reviewer subagents.'
}

/** densable `Ra`. */
function codeReviewArgumentHint(): string {
  const levels = isUltrareviewEnabled()
    ? `${EFFORT_LEVELS.join('|')}|ultra`
    : EFFORT_LEVELS.join('|')
  return `[${levels}] [--fix] [--comment] [<pr#>|<branch>|<path>] [--stack] [--max-findings <n>|all] [--include-nits] [--include-pre-existing]`
}

const codeReview = {
  type: 'prompt',
  name: 'code-review',
  // densable 2.1.223: /review is an alias of /code-review
  aliases: ['review'],
  // densable WJf menuDescription / Ea description (2.1.328 #664)
  menuDescription: 'Review the current diff or a PR for bugs',
  description: codeReviewCommandDescription(),
  whenToUse: codeReviewWhenToUse(),
  argumentHint: codeReviewArgumentHint(),
  userInvocable: true,
  // densable 2.1.218: fork by default → background subagent + task-notification
  context: 'fork' as const,
  // densable Cvo: background defaults true for fork
  background: true,
  // densable sdr: first-arg redirect /code-review ultra → /ultrareview
  subcommands: { ultra: 'ultrareview' },
  // densable registers /code-review as a bundled skill (`ks`), so a user
  // skill of the same name shadows it in the slash menu (`xLt`).
  source: 'bundled' as const,
  loadedFrom: 'bundled' as const,
  isEnabled: () => !isBundledSkillKillSwitchOn(),
  progressMessage: 'Reviewing code...',
  contentLength: 2000,
  formatForegroundForkResult: (
    text: string,
    opts?: { args?: string; model?: string },
  ): string => {
    const storedLast = getGlobalConfig().codeReviewLastEffort
    const lastEffort =
      storedLast && (EFFORT_LEVELS as readonly string[]).includes(storedLast)
        ? (storedLast as EffortLevel)
        : undefined
    const parsed = parseCodeReviewArgs(opts?.args ?? '', lastEffort)
    const hideSeverities = getCodeReviewHiddenSeverities({
      model: opts?.model ?? getMainLoopModel(),
      level: parsed.level,
      includeNits: parsed.includeNits,
      includePreExisting: parsed.includePreExisting,
    })
    return formatCodeReviewForegroundForkResult(text, { hideSeverities })
  },
  async getPromptForCommand(
    args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]> {
    const storedLast = getGlobalConfig().codeReviewLastEffort
    const lastEffort =
      storedLast && (EFFORT_LEVELS as readonly string[]).includes(storedLast)
        ? (storedLast as EffortLevel)
        : undefined
    const {
      level,
      target,
      comment,
      fix,
      ultraFallback,
      unrecognizedLevel,
      explicit,
      reusedLastEffort,
      maxFindings,
      maxFindingsIgnored,
      base,
      post,
      stack,
      includeNits,
      includePreExisting,
      unknownFlagsError,
    } = parseCodeReviewArgs(args, lastEffort)
    if (unknownFlagsError) {
      throw new Error(unknownFlagsError)
    }
    // densable onUserTypedArgs / uYT — only persist when user named a valid level
    if (explicit !== undefined) {
      rememberCodeReviewEffort(explicit)
    }
    // densable 2.1.289 — persist --max-findings when present and valid (default clears)
    if (maxFindings !== undefined) {
      rememberCodeReviewMaxFindings(maxFindings)
    }
    const cell = codeReviewEffortCell(context.options.mainLoopModel, level)
    const usesReportFindings = codeReviewUsesReportFindings(context)
    const maxResolved = resolveCodeReviewMaxFindings({
      maxFindings,
      maxFindingsIgnored,
      lastMaxFindings: getGlobalConfig().codeReviewLastMaxFindings,
      cell,
      isSkillPreload: context.options.isSkillPreload === true,
      usesReportFindings,
    })
    const maxFindingsNote = formatCodeReviewMaxFindingsNotice({
      ...maxResolved,
      willRunAsFork: !usesReportFindings,
    })
    const ultraEnabled = isUltrareviewEnabled()
    const ultraCommandAvailable =
      context.options?.commands?.some(
        c => c.name === 'ultrareview' && c.isEnabled?.() !== false,
      ) ?? false
    const ultraNote = ultraFallback
      ? formatCodeReviewUltraFallbackNote({
          ultraEnabled,
          fix,
          level,
          isNonInteractive: context.options?.isNonInteractiveSession,
          ultraCommandAvailable: ultraEnabled && ultraCommandAvailable,
        })
      : ''
    // densable 2.1.223 effort notice (reuse last / ignore unrecognized)
    const effortNote = !ultraFallback
      ? formatCodeReviewEffortNotice({
          level,
          reusedLastEffort,
          unrecognizedLevel,
        })
      : ''

    // Official 2.1.333 (#151) & 2.1.334 (#425): dynamically load root + folder
    // REVIEW.md module (matching gold `await import(...)` in chunk-65dycmy1.js).
    let reviewMdText = ''
    if (
      !context.options?.isSkillPreload &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_floating_flame', true) !==
        false
    ) {
      const { findReviewMd, isValidGitDiffRange, reviewMdSection } =
        await import('./review/reviewMd.js')
      const firstToken = target.split(' ', 1)[0] ?? ''
      const effectiveRangeTarget = !target && base ? `${base}...HEAD` : target
      const diffRange =
        !effectiveRangeTarget ||
        (effectiveRangeTarget === `${firstToken} plus uncommitted changes` &&
          isValidGitDiffRange(firstToken) !== undefined)
          ? ''
          : isValidGitDiffRange(effectiveRangeTarget)
      const permissionContext = context.getAppState?.()
        ?.toolPermissionContext ?? {
        mode: 'default' as const,
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }
      const found = await findReviewMd(diffRange, permissionContext).catch(
        () => undefined,
      )
      const urlRepo =
        found !== undefined && /^https?:\/\//i.test(firstToken)
          ? await detectCurrentRepositoryWithHost()
          : undefined
      if (
        found !== undefined &&
        (urlRepo === undefined ||
          (urlRepo !== null &&
            firstToken
              .toLowerCase()
              .replace(/^https?:\/\//, '')
              .startsWith(
                `${urlRepo.host}/${urlRepo.owner}/${urlRepo.name}/`.toLowerCase(),
              )))
      ) {
        reviewMdText = reviewMdSection(
          found,
          !usesReportFindings,
          ['text', 'json'].includes(getPrintOutputFormat() ?? ''),
        )
      }
    }

    // Official 2.1.347 (#583): when invoked with no target and without --stack
    // or --base, detect Graphite / git-town stacked branch metadata so we review
    // only the current branch layer by default.
    const stackedBranch =
      !target && !base && !stack && !context.options?.isSkillPreload
        ? await detectStackedBranchParent().catch(() => null)
        : null

    // Official 2.1.346 (#624): detect shallow clones lacking a merge-base so
    // reviewing a branch never reports unrelated commits that it never made.
    const shallowClone = !context.options?.isSkillPreload
      ? await detectShallowCloneBranchIssue({
          target,
          base,
          stackedParent: stackedBranch?.parentBranch,
        }).catch(() => null)
      : null

    const prompt = buildPrompt(
      level,
      target,
      comment,
      fix,
      wrapCodeReviewPostIgnored(ultraNote || effortNote, {
        post,
        comment,
        gitlabTarget: isGitLabCodeReviewTarget(target),
      }),
      '',
      maxFindingsNote,
      maxResolved.stated,
      cell,
      usesReportFindings,
      reviewMdText,
      {
        stack,
        base,
        includeNits,
        includePreExisting,
        stackedBranch,
        shallowClone,
        model: context.options.mainLoopModel,
      },
    )
    return [{ type: 'text', text: prompt }]
  },
} satisfies Command

const simplify = {
  type: 'prompt',
  name: 'simplify',
  description:
    'Review the current diff and apply the fixes — equivalent to /code-review --fix',
  argumentHint: '[low|medium|high] [--comment] [<target>]',
  userInvocable: true,
  // densable: simplify also forks like code-review local path
  context: 'fork' as const,
  background: true,
  source: 'builtin' as const,
  progressMessage: 'Reviewing and fixing...',
  contentLength: 2000,
  async getPromptForCommand(
    args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]> {
    return codeReview.getPromptForCommand(`${args} --fix`.trim(), context)
  },
} satisfies Command

export { codeReview, simplify }
