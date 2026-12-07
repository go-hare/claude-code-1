/**
 * Official 2.1.335 (#17) `chunk-rkr0nekp.js`:
 * Numeric, duration, currency/accounting-parentheses, underflow, and
 * headerless-table cell parsing for terminal chart rendering.
 */

export type ParsedNumberCell = {
  kind: 'number'
  value: number
  unit: string | null
}

export type ParsedEmptyCell = {
  kind: 'empty'
  why: 'empty'
}

export type ParsedUnreadCell = {
  kind: 'unread'
  why: string
}

export type ParsedTableCell =
  | ParsedNumberCell
  | ParsedEmptyCell
  | ParsedUnreadCell

const THOUSAND = 1_000
const MILLION = 1_000_000
const BILLION = 1_000_000_000
const TRILLION = 1_000_000_000_000
const QUADRILLION = 1_000_000_000_000_000
const KIBI = 1024
const MEBI = 1024 * 1024
const GIBI = 1024 * 1024 * 1024
const TEBI = GIBI * KIBI

const MAX_MAGNITUDE = Number.MAX_VALUE
const MIN_POSITIVE_MAGNITUDE = Number.MIN_VALUE

const EMPTY_CELL_RE = /^(?:--?|null|none|nan|n\/a|na|\\n|[-+]inf)?$/i
export const STRICT_DURATION_RE =
  /^(?:(?<days>\d+)d ?)?(?:(?<hours>\d+)h ?)?(?:(?<minutes>\d+)m ?)?(?:(?<seconds>[\d.]+)s)?$/
const HAS_NONZERO_DIGIT_RE = /[1-9]/
const PLAIN_NUMBER_RE = /^-?\d+(?:\.\d+)?$/
const ALL_CAPS_CODE_RE = /^[A-Z]{2,3}$/
const AMBIGUOUS_BARE_UNIT_RE = /^(?:[btgG]|[cC][rR]|[tT][nN]|MN)$/
const UNCLEAR_MULTIPLE_RE =
  /^(?:[mbtg]|mm|[mb]l?n|tr?n|mill?|mio|mrd|tsd|bil|trill?|lakhs?|lacs?|crores?|cr|(?:m|b|tr)illi[ao][a-z]*|mlr?d|[mb]illones|mili(?:on[ei]|ard[oi])|milj(?:oen|ard))$/i

const DURATION_SECONDS: Record<string, number> = {
  days: 86_400,
  hours: 3_600,
  minutes: 60,
  seconds: 1,
}

const MULTIPLIER_MAP = new Map<string, number>(
  Object.entries({
    k: THOUSAND,
    K: THOUSAND,
    M: MILLION,
    B: BILLION,
    T: TRILLION,
    thousand: THOUSAND,
    thousands: THOUSAND,
    mln: MILLION,
    million: MILLION,
    millions: MILLION,
    bn: BILLION,
    bln: BILLION,
    billion: BILLION,
    billions: BILLION,
    tn: TRILLION,
    trn: TRILLION,
    trillion: TRILLION,
    trillions: TRILLION,
  }),
)

const UNIT_ENTRIES: ReadonlyArray<readonly [string, Record<string, number>]> = [
  [
    '',
    {
      k: THOUSAND,
      K: THOUSAND,
      M: MILLION,
      G: BILLION,
      T: TRILLION,
      short: 1,
      none: 1,
    },
  ],
  [
    'B',
    {
      B: 1,
      kB: THOUSAND,
      KB: THOUSAND,
      MB: MILLION,
      GB: BILLION,
      TB: TRILLION,
      PB: QUADRILLION,
    },
  ],
  ['B', { Ki: KIBI, Mi: MEBI, Gi: GIBI, Ti: TEBI }],
  ['B', { KiB: KIBI, MiB: MEBI, GiB: GIBI, TiB: TEBI }],
  ['B', { bytes: 1, decbytes: 1 }],
  ['s', { ns: 1e-9, us: 1e-6, µs: 1e-6, ms: 1e-3, s: 1 }],
  ['s', { min: 60, h: 3600, d: 86400 }],
  ['%', { '%': 1, percent: 1, percentunit: 100 }],
]

const UNIT_MAP = new Map<string, { unit: string; size: number }>(
  UNIT_ENTRIES.flatMap(([unit, sizes]) =>
    Object.entries(sizes).map(([key, size]) => [key, { unit, size }] as const),
  ),
)

const NUMERIC_CELL_RE = new RegExp(
  String.raw`^(?<sign>[-+\u2212(]?)(?<currency>[$\u20AC\u00A3\u00A5])?` +
    String.raw`(?=\.?\d)(?<integer>\d{1,3}(?:,\d{3})+|\d+)?(?<fraction>\.\d+)?` +
    String.raw`(?:e(?<exponent>[-+]?\d+))?` +
    String.raw`(?<space>\s?)(?<suffix>[a-z\u00B5%]*(?:\/[a-z]+)?)\)?$`,
  'i',
)

function unread(why: string): ParsedUnreadCell {
  return { kind: 'unread', why }
}

function makeBoundedNumber(
  value: number,
  unit: string,
): ParsedNumberCell | ParsedUnreadCell {
  const abs = Math.abs(value)
  if (!(abs <= MAX_MAGNITUDE)) return unread('too large')
  if (abs > 0 && abs < MIN_POSITIVE_MAGNITUDE) return unread('too small')
  return { kind: 'number', value, unit: value === 0 ? null : unit }
}

/** Official `ut(suffix, attached)` — resolve numeric scale multiplier. */
export function resolveMultiplier(
  suffix: string,
  attached: boolean,
): number | undefined {
  if (
    ALL_CAPS_CODE_RE.test(suffix) ||
    (!attached && AMBIGUOUS_BARE_UNIT_RE.test(suffix))
  ) {
    return undefined
  }
  return MULTIPLIER_MAP.get(suffix) ?? MULTIPLIER_MAP.get(suffix.toLowerCase())
}

function scaleWithUnit(
  value: number,
  suffix: string,
  currency: string | undefined,
  attached = true,
): ParsedNumberCell | ParsedUnreadCell {
  if (currency === undefined) {
    const known = UNIT_MAP.get(suffix) ?? { unit: suffix, size: 1 }
    return makeBoundedNumber(value * known.size, known.unit)
  }
  const [prefix = ''] = suffix.split('/')
  const mult = resolveMultiplier(prefix, attached)
  if (
    mult === undefined &&
    value !== 0 &&
    UNCLEAR_MULTIPLE_RE.test(prefix) &&
    (attached || !AMBIGUOUS_BARE_UNIT_RE.test(prefix))
  ) {
    return unread('unclear multiple')
  }
  return makeBoundedNumber(value * (mult ?? 1), currency)
}

/** Official `Kt(parsed, rawDigits)` — guard float underflow (e.g. `1e-400` -> `'too small'`, NOT `0`). */
function guardUnderflow(
  parsed: ParsedNumberCell | ParsedUnreadCell,
  digits: string,
): ParsedNumberCell | ParsedUnreadCell {
  if (
    parsed.kind === 'number' &&
    parsed.value === 0 &&
    HAS_NONZERO_DIGIT_RE.test(digits)
  ) {
    return unread('too small')
  }
  return parsed
}

/**
 * Official 2.1.335 `xe(raw, allowUnknownSuffix)` (#17):
 * Parse a single table cell into number/empty/unread, handling:
 * - unclosed accounting parentheses (`(7` -> unread `'bracket left open'`)
 * - currency + multiplier (`$1.2bn` -> `{ kind: 'number', value: 1.2e9, unit: '$' }`)
 * - float underflow (`1e-400` -> unread `'too small'`)
 * - strict multi-part durations (`1h 30m`, rejecting malformed durations)
 */
export function parseTableCell(
  raw: unknown,
  allowUnknownSuffix = false,
): ParsedTableCell {
  if (typeof raw === 'number') {
    return makeBoundedNumber(raw, '')
  }
  const trimmed = String(raw ?? '').trim()
  if (PLAIN_NUMBER_RE.test(trimmed)) {
    return guardUnderflow(makeBoundedNumber(Number(trimmed), ''), trimmed)
  }
  if (EMPTY_CELL_RE.test(trimmed)) {
    return { kind: 'empty', why: 'empty' }
  }
  const durGroups = STRICT_DURATION_RE.exec(trimmed)?.groups ?? {}
  const durParts = Object.entries(DURATION_SECONDS)
    .filter(([key]) => durGroups[key] !== undefined)
    .map(([key, mult]) => Number(durGroups[key]) * mult)
  if (durParts.length >= 2) {
    const total = durParts.reduce((a, b) => a + b)
    return Number.isNaN(total)
      ? unread('not a duration')
      : makeBoundedNumber(total, 's')
  }

  const groups = NUMERIC_CELL_RE.exec(trimmed)?.groups
  if (!groups) return unread('not a number')

  const [suffixHead = ''] = (groups.suffix ?? '').split('/')
  if (
    groups.space === '' &&
    !allowUnknownSuffix &&
    suffixHead !== '' &&
    !UNIT_MAP.has(suffixHead) &&
    !(groups.currency && resolveMultiplier(suffixHead, true))
  ) {
    return unread('not a number')
  }
  if (groups.sign === '(' && !trimmed.endsWith(')')) {
    return unread('bracket left open')
  }
  if (groups.sign !== '(' && trimmed.endsWith(')')) {
    return unread('not a number')
  }

  const integer = groups.integer ?? '0'
  const fraction = groups.fraction ?? ''
  const exponent = groups.exponent ?? '0'
  const magnitude = Number(
    `${integer.replaceAll(',', '')}${fraction}e${exponent}`,
  )
  const sign = groups.sign ?? ''
  const signed = sign === '' || sign === '+' ? magnitude : -magnitude
  const scaled = scaleWithUnit(
    signed,
    groups.suffix ?? '',
    groups.currency,
    groups.space === '',
  )
  return guardUnderflow(scaled, integer + fraction)
}

export type ParsedTable = {
  source: string
  columns: string[]
  rows: string[][]
  hasMadeUpNames: boolean
  isCut: boolean
}

function cellKindForHeaderCheck(cell: string): 'number' | 'empty' | 'text' {
  const parsed = parseTableCell(cell)
  if (parsed.kind === 'number') return 'number'
  if (parsed.kind === 'empty') return 'empty'
  return 'text'
}

/**
 * Official 2.1.335 `mo(grid, sourceName)` / `wm` (#17):
 * Detect whether row 0 is a header row or already data (headerless table).
 * If row 0 has numeric cells in columns whose body cells are numeric (no column
 * has a text header distinct from its body kind), preserve row 0 as data and
 * synthesize `column 1`, `column 2`, ... with source `"<sourceName> with no header"`.
 */
export function parseTableWithHeaderDetection(
  grid: string[][],
  sourceName = 'columns and rows',
): ParsedTable {
  if (grid.length === 0) {
    return {
      source: sourceName,
      columns: [],
      rows: [],
      hasMadeUpNames: false,
      isCut: false,
    }
  }
  const firstRow = grid[0] ?? []
  const bodyRows = grid.slice(1)
  if (bodyRows.length === 0) {
    return {
      source: `${sourceName} with no header`,
      columns: firstRow.map((_, idx) => `column ${idx + 1}`),
      rows: grid,
      hasMadeUpNames: true,
      isCut: false,
    }
  }

  const colCount = firstRow.length
  const colDominantKinds: Array<'number' | 'text'> = []
  let hasDistinguishingHeader = false

  for (let col = 0; col < colCount; col++) {
    let numCount = 0
    let textCount = 0
    for (const row of bodyRows) {
      const k = cellKindForHeaderCheck(row[col] ?? '')
      if (k === 'number') numCount++
      else if (k === 'text') textCount++
    }
    const dominant: 'number' | 'text' =
      numCount > 0 && textCount === 0 ? 'number' : 'text'
    colDominantKinds.push(dominant)
    const headerCell = (firstRow[col] ?? '').trim()
    const headerKind = cellKindForHeaderCheck(headerCell)
    if (headerCell !== '' && dominant === 'number' && headerKind === 'text') {
      hasDistinguishingHeader = true
    }
  }

  const allTextCols = colDominantKinds.every(k => k === 'text')
  if (allTextCols || hasDistinguishingHeader) {
    return {
      source: sourceName,
      columns: firstRow,
      rows: bodyRows,
      hasMadeUpNames: false,
      isCut: false,
    }
  }

  return {
    source: `${sourceName} with no header`,
    columns: firstRow.map((_, idx) => `column ${idx + 1}`),
    rows: grid,
    hasMadeUpNames: true,
    isCut: false,
  }
}
