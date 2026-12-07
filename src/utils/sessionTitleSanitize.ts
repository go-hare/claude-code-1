/**
 * densable 2.1.221 session-title sanitize (ly / vhn / uge).
 *
 * SEA gold (darwin 2.1.221):
 *   ly(e)  = e.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
 *   vhn(e) = [...e.replace(/[\x00-\x1f\x7f-\x9f]/g, "")].slice(0, OMb).join("")
 *   OMb    = 200
 *   uge(e) = vhn(ly(e.trim())).trim()
 *
 * Shared by /rename (FXe), LogSelector rename submit, ACP titles, and any
 * other surface that must not store control/format-only names.
 */

/** densable `OMb` — max unicode code points after sanitize. */
export const SESSION_TITLE_MAX_CODE_POINTS = 200

// Official 2.1.337 (#37, `chunk-3efy7t75.js@26000` `Xe`/`Je`/`Ze`/`TEs`/`vEs`):
// Preserve ZWNJ (\u200c) after joining scripts (Arabic/Persian/Indic/etc.) and
// ZWJ (\u200d) after pictographs, variation selectors, or joining scripts, plus
// variation selectors riding pictographs/Han/keycaps. Lone or misplaced
// control/format chars still map to ASCII space so invisible-only names remain empty.
const PICTOGRAPH_OR_MODIFIER_RE =
  /^[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u
const KEYCAP_BASE_RE = /^[#*0-9]$/
const HAN_SCRIPT_RE = /^\p{Script=Han}$/u
const JOINING_SCRIPT_RE =
  /^[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Khmer}]$/u
const CONTROL_FORMAT_OR_LINE_SEP_RE = /^[\p{Cc}\p{Cf}\u2028\u2029]$/u

type JoinerBaseClass =
  | 'none'
  | 'plain'
  | 'keycap'
  | 'pictograph'
  | 'selector'
  | 'han'
  | 'joining'

function classifyJoinerBase(ch: string): JoinerBaseClass {
  const cp = ch.codePointAt(0) ?? 0
  if (cp < 128) return KEYCAP_BASE_RE.test(ch) ? 'keycap' : 'plain'
  if (PICTOGRAPH_OR_MODIFIER_RE.test(ch)) return 'pictograph'
  if (KEYCAP_BASE_RE.test(ch)) return 'keycap'
  if (HAN_SCRIPT_RE.test(ch)) return 'han'
  if (JOINING_SCRIPT_RE.test(ch)) return 'joining'
  return 'plain'
}

function isVariationSelector(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)
}

function isJoinerOrSelector(cp: number): boolean {
  return cp === 0x200c || cp === 0x200d || isVariationSelector(cp)
}

function canJoinerRide(
  cp: number,
  prevClass: JoinerBaseClass,
): { rides: boolean; after: JoinerBaseClass } {
  if (isVariationSelector(cp)) {
    const rides =
      cp <= 0xfe0f
        ? prevClass === 'pictograph' ||
          prevClass === 'han' ||
          (prevClass === 'keycap' && cp === 0xfe0f)
        : prevClass === 'han'
    return {
      rides,
      after: rides && prevClass === 'pictograph' ? 'selector' : 'none',
    }
  }
  return {
    rides:
      cp === 0x200d
        ? prevClass === 'pictograph' ||
          prevClass === 'selector' ||
          prevClass === 'joining'
        : prevClass === 'joining',
    after: 'none',
  }
}

/**
 * densable `ly` + Official 2.1.337 (#37 `vEs`/`Z3n`) — map Cc/Cf + LS/PS runs
 * to a single space while preserving legitimate ZWNJ/ZWJ/variation-selector
 * joiners (e.g. Persian/Hindi ZWNJ and ZWJ emoji sequences).
 */
export function mapControlFormatToSpace(input: string): string {
  const out: string[] = []
  let prevClass: JoinerBaseClass = 'none'
  let inDroppedRun = false

  for (const ch of input) {
    const cp = ch.codePointAt(0) ?? 0
    if (isJoinerOrSelector(cp)) {
      const verdict = canJoinerRide(cp, prevClass)
      if (verdict.rides) {
        out.push(ch)
        prevClass = verdict.after
        inDroppedRun = false
        continue
      }
      if (!inDroppedRun) {
        out.push(' ')
        inDroppedRun = true
      }
      prevClass = 'none'
      continue
    }
    if (CONTROL_FORMAT_OR_LINE_SEP_RE.test(ch)) {
      if (!inDroppedRun) {
        out.push(' ')
        inDroppedRun = true
      }
      prevClass = 'none'
      continue
    }
    out.push(ch)
    prevClass = classifyJoinerBase(ch)
    inDroppedRun = false
  }
  return out.join('')
}

/**
 * densable `vhn` — strip residual C0/C1, then cap by unicode code-point count
 * (spread, not UTF-16 length).
 */
export function capSessionTitleCodePoints(
  input: string,
  max: number = SESSION_TITLE_MAX_CODE_POINTS,
): string {
  // densable vhn — exact C0/C1 strip (biome disallows control-char regex literals)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: densable vhn gold
  const cleaned = input.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
  return [...cleaned].slice(0, max).join('')
}

/**
 * densable `uge` — shared rename sanitize for all surfaces.
 * Returns empty string when only invisible/control content remains.
 */
export function sanitizeSessionTitle(input: string): string {
  return capSessionTitleCodePoints(mapControlFormatToSpace(input.trim())).trim()
}

/** densable empty-after-sanitize copy for /rename (i7o / FXe null). */
export const RENAME_EMPTY_AFTER_SANITIZE_MESSAGE =
  'That name is empty once invisible characters are removed. Usage: /rename <name>'

/** @deprecated densable name is `mapControlFormatToSpace` (ly); kept as alias. */
export const stripInvisibleTitleChars = mapControlFormatToSpace
