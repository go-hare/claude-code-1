/**
 * densable `fkt` / `spo` / `d` — reserved Anthropic-own plugin names.
 * Gold @207301700. Confusable fold is densable `DEe`/`uu`/`P` @180458013.
 */

const MARKS = ['claude', 'anthropic', 'anthropics'] as const
const BUILTIN_LEAD = 'cc-plugin'
const PRODUCTS = ['claude-code', 'claude-mods'] as const
const LEAD = [...MARKS, BUILTIN_LEAD]
const WHOLE = [...MARKS, ...PRODUCTS]

const OFFICIAL_BESIDE =
  /official[^a-z0-9]*(anthropic|claude)|(?:anthropic|claude)[^a-z0-9]*official/i
const NON_ASCII = /[^ -~]/

/** densable `P` — lookalike letters folded to ASCII. */
const CONFUSABLE: Record<string, string> = {
  а: 'a',
  е: 'e',
  о: 'o',
  р: 'p',
  с: 'c',
  у: 'y',
  х: 'x',
  к: 'k',
  і: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  ԛ: 'q',
  ԝ: 'w',
  һ: 'h',
  ӏ: 'l',
  В: 'b',
  М: 'm',
  Н: 'h',
  Т: 't',
  α: 'a',
  ε: 'e',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  τ: 't',
  υ: 'u',
  χ: 'x',
  ϳ: 'j',
  Β: 'b',
  Ζ: 'z',
  Η: 'h',
  Μ: 'm',
  Ν: 'n',
  Υ: 'y',
  ᴀ: 'a',
  ʙ: 'b',
  ᴄ: 'c',
  ᴅ: 'd',
  ᴇ: 'e',
  ꜰ: 'f',
  ɢ: 'g',
  ʜ: 'h',
  ɪ: 'i',
  ᴊ: 'j',
  ᴋ: 'k',
  ʟ: 'l',
  ᴍ: 'm',
  ɴ: 'n',
  ᴏ: 'o',
  ᴘ: 'p',
  ʀ: 'r',
  ꜱ: 's',
  ᴛ: 't',
  ᴜ: 'u',
  ᴠ: 'v',
  ᴡ: 'w',
  ʏ: 'y',
  ᴢ: 'z',
  ɑ: 'a',
  ɡ: 'g',
  ı: 'i',
  ѵ: 'v',
  т: 't',
  м: 'm',
  ꭰ: 'd',
  ꭱ: 'r',
  ꭲ: 't',
  ꭹ: 'y',
  ꭺ: 'a',
  ꭻ: 'j',
  ꭼ: 'e',
  ꮃ: 'w',
  ꮇ: 'm',
  ꮋ: 'h',
  ꮐ: 'g',
  ꮒ: 'h',
  ꮓ: 'z',
  ꮜ: 'u',
  ꮟ: 'b',
  ꮢ: 'r',
  ꮤ: 'w',
  ꮩ: 'v',
  ꮪ: 's',
  ꮮ: 'l',
  ꮯ: 'c',
  ꮲ: 'p',
  ꮶ: 'k',
  ꮷ: 'd',
  ᏼ: 'b',
  ꓐ: 'b',
  ꓑ: 'p',
  ꓓ: 'd',
  ꓔ: 't',
  ꓖ: 'g',
  ꓗ: 'k',
  ꓙ: 'j',
  ꓚ: 'c',
  ꓜ: 'z',
  ꓝ: 'f',
  ꓟ: 'm',
  ꓠ: 'n',
  ꓡ: 'l',
  ꓢ: 's',
  ꓣ: 'r',
  ꓦ: 'v',
  ꓧ: 'h',
  ꓪ: 'w',
  ꓫ: 'x',
  ꓬ: 'y',
  ꓮ: 'a',
  ꓰ: 'e',
  ꓲ: 'i',
  ꓳ: 'o',
  ꓴ: 'u',
  զ: 'q',
  հ: 'h',
  ո: 'n',
  ս: 'u',
  ց: 'g',
  օ: 'o',
  ϲ: 'c',
  ⲥ: 'c',
  ɩ: 'i',
  ⲁ: 'a',
  ⲃ: 'b',
  ⲉ: 'e',
  ⲏ: 'h',
  ⲓ: 'i',
  ⲕ: 'k',
  ⲙ: 'm',
  ⲛ: 'n',
  ⲟ: 'o',
  ⲣ: 'p',
  ⲧ: 't',
  ⲩ: 'y',
  ⲭ: 'x',
  ⲍ: 'z',
}

const CONFUSABLE_FOLD = (() => {
  const table: Record<string, string> = { ...CONFUSABLE }
  for (const [from, to] of Object.entries(CONFUSABLE)) {
    const upper = from.toUpperCase()
    if (
      upper !== from &&
      [...upper].length === 1 &&
      !(upper in table) &&
      !/^[A-Za-z]$/.test(upper)
    ) {
      table[upper] = to
    }
  }
  return {
    table,
    pattern: new RegExp(`[${Object.keys(table).join('')}]`, 'gu'),
  }
})()

function stripMarks(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}+/gu, '')
}

/** densable `DEe`. */
function foldConfusableName(value: string): string {
  const { table, pattern } = CONFUSABLE_FOLD
  const fold = (s: string) => s.replace(pattern, ch => table[ch] ?? ch)
  return fold(stripMarks(fold(value))).normalize('NFKC')
}

function nameTokens(value: string): string[] {
  return value.split(/[^a-z0-9]+/i).filter(t => t !== '')
}

function* prefixJoins(
  value: string,
  max: number,
): Generator<{ joined: string; isWhole: boolean }> {
  const parts = nameTokens(value)
  let joined = ''
  for (const [i, part] of parts.entries()) {
    joined += part
    yield { joined, isWhole: i === parts.length - 1 }
    if (joined.length > max) return
  }
}

function setOfJoined(names: readonly string[]): Set<string> {
  return new Set(names.map(n => nameTokens(n).join('')))
}

const LEAD_JOINED = setOfJoined(LEAD)
const WHOLE_JOINED = setOfJoined(WHOLE)
const JOIN_CAP = Math.max(
  ...[...LEAD_JOINED, ...WHOLE_JOINED].map(s => s.length),
)

function orList(items: readonly string[]): string {
  return new Intl.ListFormat('en', { type: 'disjunction' }).format(
    items.map(n => `"${n}"`),
  )
}

const THIRD_PARTY_RULE = `A third party's plugin name cannot start with ${orList(LEAD.map(n => `${n}-`))}, be ${orList(WHOLE)}, or put "official" beside "claude" or "anthropic".`
const NAME_IT = 'Name it for what it does.'

/** densable `spo`. */
export const ANTHROPIC_OWN_PLUGIN_VALIDATE_MARKETPLACE =
  "If this is one of Anthropic's own plugins, validate the marketplace that lists it."

export type ReservedPluginNameHit = {
  severity: 'error' | 'warning'
  message: string
}

/**
 * densable `fkt` — reserved / reads-as-own plugin name.
 */
export function checkAnthropicOwnPluginName(
  name: string,
): ReservedPluginNameHit | undefined {
  const folded = NON_ASCII.test(name) ? foldConfusableName(name) : name
  const lower = folded.toLowerCase()
  const shown = NON_ASCII.test(name)
    ? `"${name}" (read as "${lower}")`
    : `"${name}"`
  const tokens = nameTokens(lower)
  const reserved = [...prefixJoins(lower, JOIN_CAP)].some(
    ({ joined, isWhole }) => (isWhole ? WHOLE_JOINED : LEAD_JOINED).has(joined),
  )
  if (
    reserved ||
    OFFICIAL_BESIDE.test(lower) ||
    OFFICIAL_BESIDE.test(tokens.join(''))
  ) {
    return {
      severity: 'error',
      message: `Plugin name ${shown} is reserved: it passes as one of Anthropic's own. ${THIRD_PARTY_RULE} ${NAME_IT}`,
    }
  }
  if (MARKS.some(mark => tokens.includes(mark))) {
    return {
      severity: 'warning',
      message: `Plugin name ${shown} reads as one of Anthropic's own. ${NAME_IT}`,
    }
  }
  return undefined
}

export const COMPUTER_USE_RESERVED_SKILL_NAME = 'computer-use'

export type ComputerUseReservationEnv = {
  platform?: NodeJS.Platform
  computerUseEnabled?: boolean
}

let computerUseSkillReservationOverride: boolean | undefined

export function setComputerUseSkillReservationForTesting(
  enabled: boolean | undefined,
): void {
  computerUseSkillReservationOverride = enabled
}

/**
 * Official 2.1.332 (#105): `computer-use` is a reserved skill name on macOS
 * when computer use is enabled. User skills/commands of that name stop loading
 * and a start-up notice tells the user to rename them.
 */
export function isComputerUseSkillNameReserved(
  env?: ComputerUseReservationEnv,
): boolean {
  const platform = env?.platform ?? process.platform
  if (platform !== 'darwin') return false
  if (env?.computerUseEnabled !== undefined) {
    return env.computerUseEnabled
  }
  if (computerUseSkillReservationOverride !== undefined) {
    return computerUseSkillReservationOverride
  }
  if (process.env.CLAUDE_CODE_DISABLE_COMPUTER_USE === '1') {
    return false
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isComputerUseEnabled } =
      require('../computerUse/eligibility.js') as {
        isComputerUseEnabled?: () => boolean
      }
    if (typeof isComputerUseEnabled === 'function') {
      return isComputerUseEnabled()
    }
  } catch {
    // Fallback when computerUse module is unavailable
  }
  return false
}

export function isReservedBundledSkillName(
  name: string,
  env?: ComputerUseReservationEnv,
): boolean {
  const normalized = name.trim().toLowerCase()
  if (normalized === COMPUTER_USE_RESERVED_SKILL_NAME) {
    return isComputerUseSkillNameReserved(env)
  }
  return false
}

const reservedSkillNotices = new Set<string>()

export function formatReservedSkillIgnoredNotice(
  ignoredNames: readonly string[],
  reservedNames: readonly string[],
): string {
  const formattedIgnored = [...new Set(ignoredNames)]
    .map(n => `/${n}`)
    .join(', ')
  const formattedReserved = [...new Set(reservedNames)].join(', ')
  return `[skills] Ignored ${formattedIgnored}: each uses a name reserved for a skill built into Claude Code or for a plugin (${formattedReserved}). Rename a command to run it.`
}

export function recordReservedSkillStartupNotice(
  ignoredName: string,
  reservedName: string = ignoredName,
): string {
  const notice = formatReservedSkillIgnoredNotice([ignoredName], [reservedName])
  reservedSkillNotices.add(notice)
  return notice
}

export function getReservedSkillStartupNotices(): string[] {
  return [...reservedSkillNotices]
}

export function clearReservedSkillStartupNotices(): void {
  reservedSkillNotices.clear()
}
