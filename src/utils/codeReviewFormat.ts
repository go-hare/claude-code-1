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

/** Official `Kt` (2.1.328 #665) — display badges for formatted findings. */
export const CODE_REVIEW_SEVERITY_LABELS: Record<CodeReviewSeverity, string> = {
  important: '🔴 Important',
  pre_existing: '🟣 Pre-existing',
  nit: '🟡 Nit',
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
    })
  }
  return findings
}

/**
 * Official `Xt` (2.1.328 #665) — render a JSON array of code review findings as
 * a numbered severity-grouped list. An empty array formats as
 * `"Code review found no issues."`.
 */
export function formatCodeReviewFindings(raw: string): string | undefined {
  const data = parseCodeReviewFindingsArray(raw)
  if (data === undefined) return undefined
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
    const badge = item.severity
      ? `${CODE_REVIEW_SEVERITY_LABELS[item.severity]} `
      : ''
    // Official 2.1.328 `oF(...)` — strip invisible/control Unicode characters
    // (preserving newlines/tabs) before indenting multiline findings.
    const sanitized = partiallySanitizeUnicode(
      `${prefix}${badge}\`${loc}\`: ${item.summary}${scenario}`,
    ).replace(/\p{Cc}/gu, ch => (ch === '\n' || ch === '\t' ? ch : ''))
    return sanitized.replace(/\n(?=[^\n])/g, `\n${' '.repeat(prefix.length)}`)
  })

  const breakdown = buckets.flatMap(bucket => {
    const first = bucket[0]
    if (!first) return []
    const label = first.severity
      ? CODE_REVIEW_SEVERITY_LABELS[first.severity]
      : 'with no severity'
    return [`${bucket.length} ${label}`]
  })

  const headerSuffix =
    ordered.length === 1
      ? ''
      : ordered.some(item => item.severity !== undefined)
        ? ` (${breakdown.join(', ')})`
        : ', most severe first'

  const noun = ordered.length === 1 ? 'finding' : 'findings'
  return `${ordered.length} ${noun}${headerSuffix}:\n\n${lines.join('\n\n')}`
}

/**
 * Official `Jt` (2.1.328 #665) — `formatForegroundForkResult` hook for
 * `/code-review`. Leaves `--output-format text|json` untouched; otherwise
 * renders JSON findings (bare array or fenced `json` block) into the
 * severity-badged list or `"Code review found no issues."`.
 */
export function formatCodeReviewForegroundForkResult(text: string): string {
  const format = getPrintOutputFormat()
  if (format === 'text' || format === 'json') return text
  if (text.trimStart().startsWith('[')) {
    const formatted = formatCodeReviewFindings(text)
    if (formatted !== undefined) return formatted
  }
  return text.replace(
    CODE_REVIEW_JSON_FENCE_RE,
    (match, body: string) => formatCodeReviewFindings(body) ?? match,
  )
}
