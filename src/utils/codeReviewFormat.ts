/**
 * Pure `/code-review` foreground-fork JSON findings formatter extracted from
 * `src/commands/codeReview.ts` so `src/utils/` does not invert into
 * `src/commands/`.
 */
import { getPrintOutputFormat } from '../bootstrap/state.js'
import { safeParseJSON } from './json.js'
import { partiallySanitizeUnicode } from './sanitization.js'

/** Official `QOo` (2.1.328 #665) — ordered severities, most severe first. */
export const CODE_REVIEW_SEVERITIES = [
  'important',
  'pre_existing',
  'nit',
] as const

export type CodeReviewSeverity = (typeof CODE_REVIEW_SEVERITIES)[number]

/**
 * Official 2.1.347 (#584): `"Important"` label is gone because any finding
 * with no label is important. Only `pre_existing` and `nit` carry severity
 * badges; `security` and `review-md` carry category labels.
 */
export const CODE_REVIEW_SEVERITY_LABELS: Record<CodeReviewSeverity, string> = {
  important: '',
  pre_existing: '🟣 Pre-existing',
  nit: '🟡 Nit',
}

/** Official 2.1.347 (#584): category labels for security and REVIEW.md findings. */
export const CODE_REVIEW_CATEGORY_LABELS = {
  security: 'Security',
  'review-md': 'REVIEW.md',
} as const

export type CodeReviewLabeledCategory = keyof typeof CODE_REVIEW_CATEGORY_LABELS

function normalizeCodeReviewCategory(
  raw: unknown,
): CodeReviewLabeledCategory | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
  if (normalized === 'security') return 'security'
  if (normalized === 'review-md' || normalized === 'review.md') {
    return 'review-md'
  }
  return undefined
}

/** Official clean-review text (2.1.328 #665). */
export const CODE_REVIEW_NO_ISSUES = 'Code review found no issues.'

const CODE_REVIEW_JSON_FENCE_RE = /^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim

function normalizeCodeReviewSeverity(
  raw: unknown,
): CodeReviewSeverity | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, '_')
  return (CODE_REVIEW_SEVERITIES as readonly string[]).includes(normalized)
    ? (normalized as CodeReviewSeverity)
    : undefined
}

type ParsedCodeReviewFinding = {
  file: string
  line?: number | string | null
  summary: string
  failure_scenario?: string | null
  severity?: CodeReviewSeverity
  category?: CodeReviewLabeledCategory
}

function parseCodeReviewFindingsArray(
  raw: string,
): ParsedCodeReviewFinding[] | undefined {
  const parsed = safeParseJSON(raw.trim(), false)
  if (!Array.isArray(parsed)) return undefined
  const findings: ParsedCodeReviewFinding[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return undefined
    const rec = item as Record<string, unknown>
    if (typeof rec.file !== 'string' || typeof rec.summary !== 'string') {
      return undefined
    }
    if (
      rec.line !== undefined &&
      rec.line !== null &&
      typeof rec.line !== 'number' &&
      typeof rec.line !== 'string'
    ) {
      return undefined
    }
    if (
      rec.failure_scenario !== undefined &&
      rec.failure_scenario !== null &&
      typeof rec.failure_scenario !== 'string'
    ) {
      return undefined
    }
    findings.push({
      file: rec.file,
      line: rec.line,
      summary: rec.summary,
      failure_scenario: rec.failure_scenario,
      severity: normalizeCodeReviewSeverity(rec.severity),
      category: normalizeCodeReviewCategory(rec.category),
    })
  }
  return findings
}

export type FormatCodeReviewFindingsOptions = {
  /**
   * Official 2.1.348 / 2.1.352 (#341 / #495): severities hidden by default on
   * Fable and Opus 5.5+ below `max` effort unless `--include-nits` or
   * `--include-pre-existing` is passed. Findings whose category is `security`
   * or `review-md` are always shown.
   */
  hideSeverities?: readonly CodeReviewSeverity[]
}

/**
 * Official `Xt` (2.1.328 #665) + 2.1.348/2.1.352 (#341/#495) — render a JSON
 * array of code review findings as a numbered severity-grouped list. An empty
 * array (or all findings filtered out) formats as `"Code review found no issues."`.
 */
export function formatCodeReviewFindings(
  raw: string,
  options?: FormatCodeReviewFindingsOptions,
): string | undefined {
  const parsed = parseCodeReviewFindingsArray(raw)
  if (parsed === undefined) return undefined
  const hidden =
    options?.hideSeverities && options.hideSeverities.length > 0
      ? new Set<CodeReviewSeverity>(options.hideSeverities)
      : null
  const data = hidden
    ? parsed.filter(
        item =>
          item.category === 'security' ||
          item.category === 'review-md' ||
          item.severity === undefined ||
          !hidden.has(item.severity),
      )
    : parsed
  if (data.length === 0) return CODE_REVIEW_NO_ISSUES

  const buckets: Array<ParsedCodeReviewFinding[]> = [
    ...CODE_REVIEW_SEVERITIES,
    undefined,
  ].map(sev => data.filter(item => item.severity === sev))
  const ordered = buckets.flat()

  const lines = ordered.map((item, idx) => {
    const loc = item.line ? `${item.file}:${item.line}` : item.file
    const scenario = item.failure_scenario
      ? `\n\nFailure scenario: ${item.failure_scenario}`
      : ''
    const prefix = `${idx + 1}. `
    const labels: string[] = []
    if (item.category) {
      labels.push(`[${CODE_REVIEW_CATEGORY_LABELS[item.category]}]`)
    }
    const sevLabel = item.severity
      ? CODE_REVIEW_SEVERITY_LABELS[item.severity]
      : ''
    if (sevLabel) {
      labels.push(sevLabel)
    }
    const badge = labels.length > 0 ? `${labels.join(' ')} ` : ''
    // Official 2.1.328 `oF(...)` — strip invisible/control Unicode characters
    // (preserving newlines/tabs) before indenting multiline findings.
    const sanitized = partiallySanitizeUnicode(
      `${prefix}${badge}\`${loc}\`: ${item.summary}${scenario}`,
    ).replace(/\p{Cc}/gu, ch => (ch === '\n' || ch === '\t' ? ch : ''))
    return sanitized.replace(/\n(?=[^\n])/g, `\n${' '.repeat(prefix.length)}`)
  })

  const labeledBreakdown = buckets.flatMap(bucket => {
    const first = bucket[0]
    if (!first || !first.severity) return []
    const label = CODE_REVIEW_SEVERITY_LABELS[first.severity]
    if (!label) return []
    return [`${bucket.length} ${label}`]
  })
  const securityCount = ordered.filter(i => i.category === 'security').length
  const reviewMdCount = ordered.filter(i => i.category === 'review-md').length
  const breakdown: string[] = []
  if (securityCount > 0) {
    breakdown.push(`${securityCount} ${CODE_REVIEW_CATEGORY_LABELS.security}`)
  }
  if (reviewMdCount > 0) {
    breakdown.push(
      `${reviewMdCount} ${CODE_REVIEW_CATEGORY_LABELS['review-md']}`,
    )
  }
  breakdown.push(...labeledBreakdown)

  const headerSuffix =
    ordered.length === 1
      ? ''
      : breakdown.length > 0
        ? ` (${breakdown.join(', ')})`
        : ', most severe first'

  const noun = ordered.length === 1 ? 'finding' : 'findings'
  return `${ordered.length} ${noun}${headerSuffix}:\n\n${lines.join('\n\n')}`
}

/**
 * Official 2.1.348 / 2.1.352 (#341 / #495): fallback severity filter for
 * `/code-review` when invoked via a command object that does not carry its own
 * `formatForegroundForkResult` hook.
 */
export function resolveFallbackCodeReviewHiddenSeverities(
  args: string,
  model: string | undefined,
): CodeReviewSeverity[] {
  const lowerModel = (model ?? '').toLowerCase()
  const isFableOrOpus55Plus =
    lowerModel.includes('fable') ||
    /claude-opus-(?:5-(?:[5-9]|\d{2,})|[6-9]|\d{2,})/.test(lowerModel)
  if (!isFableOrOpus55Plus) return []
  const tokens = args.trim().split(/\s+/).filter(Boolean)
  if (tokens.some(t => t.toLowerCase() === 'max')) return []
  const hidden: CodeReviewSeverity[] = []
  if (!tokens.includes('--include-nits')) {
    hidden.push('nit')
  }
  if (!tokens.includes('--include-pre-existing')) {
    hidden.push('pre_existing')
  }
  return hidden
}

/**
 * Official `Jt` (2.1.328 #665) — `formatForegroundForkResult` hook for
 * `/code-review`. Leaves `--output-format text|json` untouched; otherwise
 * renders JSON findings (bare array or fenced `json` block) into the
 * severity-badged list or `"Code review found no issues."`.
 */
export function formatCodeReviewForegroundForkResult(
  text: string,
  options?: FormatCodeReviewFindingsOptions,
): string {
  const format = getPrintOutputFormat()
  if (format === 'text' || format === 'json') return text
  if (text.trimStart().startsWith('[')) {
    const formatted = formatCodeReviewFindings(text, options)
    if (formatted !== undefined) return formatted
  }
  return text.replace(
    CODE_REVIEW_JSON_FENCE_RE,
    (match, body: string) => formatCodeReviewFindings(body, options) ?? match,
  )
}
