/**
 * Code Mode `$` shell template rendering, quoting, `.env()` validation,
 * 2.1.334 `shell.prelude.js` interpolation safety lexer (`checkPlaces`,
 * `isListFromText`, `noteRefusedValue`), and prefixed `dangerousRemoval`
 * circuit-breaker check (2.1.326 #232 & #293, 2.1.334 #471).
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { types as utilTypes } from 'node:util'
import type { Tool, ToolUseContext } from '../../../Tool.js'

/**
 * Official 2.1.334 (#471, `o2e` / `T0` in chunk-gd6s5pqh.js): AsyncLocalStorage
 * context carrying `{ ignoreBelowRm }` so checking a script's `rm` of many
 * files does not freeze the terminal doing O(N) per-target traversal below `rm`.
 */
const dangerousRemovalCheckAls = new AsyncLocalStorage<{
  ignoreBelowRm: boolean
}>()

export function isIgnoringBelowRmCheck(): boolean {
  return dangerousRemovalCheckAls.getStore()?.ignoreBelowRm === true
}

export function runWithDangerousRemovalCheckContext<T>(
  fn: () => T,
  options: { ignoreBelowRm: boolean } = dangerousRemovalCheckAls.getStore() ?? {
    ignoreBelowRm: false,
  },
): T {
  return dangerousRemovalCheckAls.run(options, fn)
}

// Official 2.1.326 #293 + 2.1.334 (`shell.prelude.js-1ca402cb.txt`):
// `$` shell helper refusal constants & patterns.
const SHELL_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const PS_TYPOGRAPHIC_QUOTE_RE = /[\u2018-\u201F]/

export const LIST_FROM_TEXT_REFUSAL =
  "a list parsed from an MCP tool's text.\nIt may be outside data where a string was expected, so check it first. If one value belongs here, do not spread the list: its items could become options or a command. Where the command takes many names, such as files, ${[...x]} passes one argument per item. Put -- before it if the command supports that, so that no item is read as an option. ${JSON.stringify(x)} passes it as JSON, in one argument."

const ABSENT_ADVICE =
  ".\nFind out why first: an earlier script may have stopped before assigning the variable, or a field or regex group is missing. If the argument is optional, write ${x ?? []} to omit it or ${x ?? ''} for an empty one. Inside a word such as ${x}/build both leave /build, so check x instead."
const UNWRITTEN_RAW =
  'an object with a raw field, but not a one-key {raw: ...} literal written in a script and unchanged since.\nIt may be outside data, such as parsed JSON, where a string was expected, or a literal whose raw field was set again, so check the value first. ${x.raw} passes its text as one quoted argument. The {raw: ...} form is only for shell text that the script wrote itself: build that string first, then wrap it once.'
const NOT_ONE_WORD =
  "an array, in a place that seems to take one word: it is joined to other text, as in NAME=${x}, \"${x}\" or ${x}/dist, or it follows a redirect such as > or <.\nThe other items could run as the command or become its arguments. The value may be outside data, such as parsed JSON, where a string was expected, so check it first. With no quotes of your own around them, ${x} between spaces passes one argument per item, ${x.join(' ')} passes one word, and ${x.map(s => s + '/dist')} adds text to each item. For a file's text, use write() in place of a here-document."
const NO_TARGET =
  'an empty array, so the redirect before it has no file or takes the next word.\nCheck the value first.'
const NOT_SAFE_HERE =
  'text that could run as shell syntax here: the quotes $ adds do not protect it in a here-document, arithmetic, a numeric test in [[ ]], backticks or a comment.\nThe value may be outside data, so check it first. Pass text as an argument, as <<< ${x} on stdin, or with write() for a file. Use $( ) in place of backticks, and keep text out of comments. Do arithmetic and comparisons in JavaScript, or pass a Number. If it is an argument already, run that step as a separate $ command.'
const IN_OWN_QUOTES =
  "text that could run as shell syntax here: the quotes $ adds do not protect it inside quote marks of your own.\nThe value may be outside data, so check it first. If another program runs the quoted text as code, keep x out of that text and pass it as an argument: sh -c 'cmd \"$1\"' sh ${x}, or jq --arg x ${x}. For ssh, write ${'cmd ' + $.escape(x)}. Otherwise write ${x} bare: \"$HOME/\"${x}, ${'fix: ' + x}. For the shell's own ${ or backtick, write \\${ or \\`."
const UNKNOWN_SYNTAX =
  'text that could run as shell syntax here: it is in or after shell syntax that $ cannot check, at '
const AFTER_UNKNOWN_SYNTAX =
  '. From there on, at most ASCII letters, digits and _ . / : @ % + , = - pass. Only a number passes in or before arithmetic or a numeric test, and in an index. In a command with <<, only a number is sure to pass, since a here-document can end early.\nThe value may be outside data, so check it first. Do arithmetic and comparisons in JavaScript, or pass a Number. For text, use a simpler command, or pass it with .env({ X: x }) and write "$X" as an argument, not inside code for a second shell. Use $( ) in place of backticks.'
const READ_AGAIN =
  'text that could run as shell syntax here: this command may read text a second time, in arithmetic, an index, a numeric or -v test, an expansion such as ${!name}, a file name after >&, or a here-document that a program runs, and quotes do not protect it then.\nThe value may be outside data, so check it first. Do arithmetic and comparisons in JavaScript, or pass a Number. Before a file name, write &> in place of >&. Or run that step as a separate $ command without this value. A (( in quoted code or in a here-document counts as arithmetic too. If a program needs the text, write() it to a file and have the program read that file. Do not read it back into the shell with $(cat) or read.'
const IN_PROGRAM =
  "text that could run as code here: the here-document goes to a program that runs it.\nThe value may be outside data, so check it first. Pass it as an argument, as in python3 - ${x} <<'EOF' or bash -s -- ${x} <<'EOF', or in a variable with .env({ X: x }), and keep the quotes on 'EOF'. For make, pass it only with .env({ X: x }) and read it as \"$$X\" in a recipe, since make runs code in X=${x}, $(X) and $X."
const AFTER_DOLLAR =
  "text that could run as shell syntax here: right after a $ of your own, the quotes $ adds can become $'...', where the shell reads escapes.\nThe value may be outside data, so check it first. For a dollar sign, put it in the value and pass ${'$' + x} as an argument, not inside code for a second shell. For a file's text, use write(). For the environment variable that x names, use printenv ${x}. For a field or an argument such as $1, pass a Number."

const BEFORE_WORDS_BASH =
  /(?:^|(?:^|[^\\])[ \t\n;&|(])(?:-[\w.-]*=?)?(?:\\\n)*$/
const BEFORE_WORDS_PS = /(?:^|(?:^|[^`])[ \t\n;&|(])(?:-[\w.-]*=?)?(?:`\r?\n)*$/
const AFTER_WORDS_BASH = /^(?:\\\n)*(?:[ \t\n;&|)]|[<>](?!(?:\\\n)*\()|$)/
const AFTER_QUOTED_WORDS_BASH =
  /^(?:\\\n|\\?['"`]|[.,:!?])*(?:[ \t\n;&|)]|[<>](?!(?:\\\n)*\()|$)/
const AFTER_QUOTED_WORDS_PS = /^(?:`\r?\n|['"])*(?:[ \t\r\n;&|)}<>]|$)/
const BEFORE_TARGET_BASH =
  /(?:^|[^\\])(?:\\\\)*(?:<<-|[<>]&?[|!]?)(?:[ \t]|\\\n)*(?:-[\w.-]*=?(?:\\\n)*)?$/
const BEFORE_TARGET_PS = /[<>](?:[ \t]|`\r?\n)*(?:-[\w.-]*=?(?:`\r?\n)*)?$/

const PLAIN_NUMBER = /^[ \t]*(?:[+-]?[0-9]+(?:\.[0-9]+)?[ \t]*)?$/
const WORD_BREAK = /[ \t\n;&|()<>]/
const HERE_WORDS =
  /\\.|'[^']*'|"(?:\\.|[^"\\$]|\$(?!\()|\$\((?:[^()"'\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*"|\((?:[^()"'\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*")*\))*\))*(?:"|(?=\$\())|\$?\(\(.*?\)\)|(?:^|[ \t;&|(])#.*|<<<|<<(-?)[ \t]*((?:\\.|'[^']*'|"[^"]*"|[^ \t;&|()<>'"\\])+)/g
const ENDS_IN_HERE_WORD = /(?:^|[^<])<<-?[ \t]*[^ \t\n;&|()<>]*$/
const OPEN_TEST = /^(?:[\s\S]*[ \t\n;&|()<>`])?\[\[[ \t\n(\\]/
const NUMERIC_TEST_AFTER = /^[^ \t\n)]*[ \t\n]+-(?:eq|ne|lt|le|gt|ge)[ \t\n]/
const NUMERIC_TEST_BEFORE = /[ \t\n]-(?:eq|ne|lt|le|gt|ge)[ \t\n]+[^ \t\n(]*$/

const BARE_NUMBER = /^(?:[+-]?[0-9]+(?:\.[0-9]+)?)?$/
const PLAIN_TEXT = /^[A-Za-z0-9_./:@%+,=-]*$/
const CLOSED_QUOTES = /(^|[ \t\n([{=,:])'[\w ./:=,@%+-]*'(?=[ \t\n)\]},;:.])/g
const RISKY_START = /'|\\["$`\0]|\\$|<<|\(\(|\[\[[ \t\n(\\]/
const CODED_CHARACTER = /\\(?:[xuU][0-9A-Fa-f]|[0-7])/
const PLAIN_WORDS = /^[\w ./:@%+,=\u0080-\uffff-]*$/
const OPENS_INDEX = /^\[(?![ \t\n[])/
const OPENS_OFFSET = /^\{[#!]?[\w@*]+(?:\[[^\]]*\])?:(?![-=+?])/
const TAKES_DATA = /^(?:git|gh|curl|cat|tee|echo|printf|grep)$/
const LIVE_DOLLAR = /(?:^|[^\\]|\\\\)\$[\w{(@*#+=^~]/
const OPENS_EXPANDING_BODY = /(?:^|[^<])<<(?:-|(?!-))[ \t]*[^ \t'"\\<]/
const BEFORE_COMMAND =
  /[;&|({!<>`]$|(?:^|[ \t;&|({])(?:time|if|then|else|elif|do|while|until|exec|command|env|sudo|nohup|\w+=[^ \t]*)$|^[0-9]*[<>]+[ \t]*[^ \t]+$/
const ASSIGNS = /=|\+\+|--/
const NUMERIC_WORD = /[ \t\n]-(?:eq|ne|lt|le|gt|ge|v)[ \t\n]/
const HERE_WORD = /<<-?[ \t]*[^ \t\n;&|()<>]/
const INTERPRETERS =
  '(?:(?:ba|z|da|k|fi|t?c|a)?sh|ssh|eval|source|python[0-9.]*|node(?:js)?|bun|deno|ruby|perl|php|lua|tclsh|expect|Rscript|osascript|pwsh|psql|mysql|sqlite3|(?:[bg]|gnu|mingw32-)?make)'
const RUNS_INPUT = new RegExp(`(?:^|/)${INTERPRETERS}(?:\\.exe)?$`)
const NAMES_INTERPRETER = new RegExp(`(?:^|[^\\w.-])${INTERPRETERS}\\b`)
const OPENS_TEST = /\[\[[ \t\n(\\]/
const NUMERIC_TEST = /^-(?:eq|ne|lt|le|gt|ge)$/
const TAKES_NO_VALUE = /(?:^|[^<])<<-?[ \t]*[^ \t\n;&|()<>]*$|\\$/
const PLAIN_SUBSTITUTION = '\\$\\((?![\\w ./+%=:-]*case)[\\w ./+%=:-]*\\)'
const PLAIN_COMMAND = `${PLAIN_SUBSTITUTION}|\\x60[\\w ./+%=:-]*\\x60`
const BRACES =
  '\\$\\{#?(?:\\w+|[@*?#!-])(?:\\[(?:[@*]|-?[0-9]+)\\])?' +
  '(?:(?::?[-=+?]|##?|%%?|/[/#%]?|\\^\\^?|,,?)(?:[\\w ./*:@%+,=?~-]|\\\\[./]|\\$[A-Za-z_]\\w*(?=[ ./}-])|' +
  PLAIN_SUBSTITUTION +
  ')*|:[0-9]+(?::-?[0-9]+)?)?\\}'
const ZSH_MODIFIER = '(?::[A-Za-z&][0-9]*)*:[sSgwfFW&]'
const EXPANSION = new RegExp(
  `${BRACES}|${PLAIN_COMMAND}|\\$(?:[A-Za-z_]\\w*|[0-9@*?!-]|#(?![@*?#$!{-]))(?![\\w[]|[\\w\\u0080-\\uffff]+[[:]|\\\\(?:\\n|$)|${ZSH_MODIFIER})|\\$\\$(?=[\\w \\t\\n;&|)"./-])`,
  'y',
)
const MATH_RUN = /[\w \t+*/%>=!&|^,.?:;~-]+|<(?!<)/y
const MATH_NAME = /(?:^|\W)(?!RANDOM\b|SECONDS\b)[A-Za-z_]/
const COUNTS = /^\$(?:[?#$!]|\{#[\w@*]+(?:\[[@*]\])?\})$/
const ESCAPE_STRING = /\$'(?:[^'\\]|\\[A-Za-z0-9\\])*'/y
const HERE_START =
  /<<(?:-|(?!-))[ \t]*(?:'([\w.-]+)'|"([\w.-]+)"|\\([\w.-]+)|([\w.-]+))(?=[ \t\n;&|)]|>(?!\())/y
const REDIRECT = /&>>?|<<<|<>|>>|>\||>&?|<(?![0-9]*-[0-9]*>)&?/y
const SEPARATOR = /&&|\|\||\|&|[;&|](?![;&])/y
const PLAIN_BRACKETS = /\[[\w.,:*@+/!^-]*\]/y
// biome-ignore lint/suspicious/noControlCharactersInRegex: official shell.prelude.js plainRun excludes ASCII control chars
const PLAIN_RUN = /[^ ;&|()<>'"`\\$#[\x00-\x1f\x7f]+/y
const DOUBLE_QUOTED_RUN =
  /[^"`\\$]+|\\(?!\\{1,9}[$`])[^\n]|\$(?=[ \t\n"|)/.,:;%\]]|\\[^\n])/y
const KEEPS_START =
  /^(?:if|then|else|elif|do|while|until|for|function|time|!|\{)$/
const CLOSED_EXPANSIONS = new RegExp(
  `${BRACES}|${PLAIN_COMMAND}|\\\\[^\\n]`,
  'g',
)
const OPEN_EXPANSION = new RegExp(
  `\\x60|\\$[({[]|\\$[#+=^~]*(?:[\\w\\u0080-\\uffff]+|[@*?#$!-])(?:\\[|${ZSH_MODIFIER})|[\\\\$]$`,
)

const SHOWN_EACH_SIDE = 60

export type ShellTemplatePart = {
  kind: 'script' | 'raw' | 'value' | 'listEnd'
  text: string
  index: number
  path: string
}

/**
 * Official 2.1.334 (`shell.prelude.js`): detect an array parsed from an MCP
 * tool's text (marked by `guardLists` with an own `slice` property).
 */
export function isListFromText(v: unknown): v is unknown[] {
  return Array.isArray(v) && Object.hasOwn(v, 'slice')
}

/**
 * Mark an array parsed from an MCP tool's text so `$` refuses direct
 * unquoted interpolation (`isListFromText(v) === true`).
 * Clones non-extensible / frozen arrays first so `Object.defineProperty`
 * never throws `TypeError`.
 */
export function markListFromText<T extends unknown[]>(arr: T): T {
  const target = (Object.isExtensible(arr) ? arr : arr.slice()) as T
  Object.defineProperty(target, 'slice', {
    value: Array.prototype.slice,
    writable: true,
    enumerable: false,
    configurable: true,
  })
  return target
}

/**
 * Official 2.1.334 (`kernel.prelude.js` `reply.g ? parts.guardLists(value) : value`):
 * Recursively mark every array in a JSON-parsed MCP tool output with
 * `markListFromText` so interpolating MCP-returned lists into `$` triggers
 * `LIST_FROM_TEXT_REFUSAL`. Safely clones non-extensible / frozen arrays (and
 * frozen container objects holding them) rather than throwing `TypeError`.
 */
export function guardListsFromMcpOutput<T>(
  value: T,
  seen = new WeakMap<object, unknown>(),
): T {
  if (value === null || typeof value !== 'object') {
    return value
  }
  const obj = value as object
  if (seen.has(obj)) return seen.get(obj) as T
  if (Array.isArray(obj)) {
    const target = markListFromText(obj)
    seen.set(obj, target)
    if (target !== obj) {
      seen.set(target, target)
    }
    for (let i = 0; i < target.length; i++) {
      const next = guardListsFromMcpOutput(target[i], seen)
      if (next !== target[i]) {
        target[i] = next
      }
    }
    return target as unknown as T
  }
  const record = obj as Record<string, unknown>
  let targetObj: Record<string, unknown> = record
  seen.set(obj, targetObj)
  for (const key of Object.keys(record)) {
    const orig = record[key]
    const next = guardListsFromMcpOutput(orig, seen)
    if (next !== orig) {
      if (targetObj === record && !Object.isExtensible(record)) {
        targetObj = { ...record }
        seen.set(obj, targetObj)
      }
      try {
        targetObj[key] = next
      } catch {
        if (targetObj === record) {
          targetObj = { ...record }
          seen.set(obj, targetObj)
        }
        targetObj[key] = next
      }
    }
  }
  return targetObj as unknown as T
}

export function quoteCodeModeShellArg(
  value: unknown,
  shellKind: 'bash' | 'powershell' = 'bash',
): string {
  const str = String(value)
  if (shellKind === 'powershell') {
    const match = PS_TYPOGRAPHIC_QUOTE_RE.exec(str)
    if (match !== null) {
      const hex = (match[0]!.codePointAt(0) ?? 0)
        .toString(16)
        .toUpperCase()
        .padStart(4, '0')
      throw new Error(
        `$ cannot quote this value for PowerShell: it contains U+${hex}, a typographic quote (U+2018-U+201F) that PowerShell's tokenizer can take for a quote delimiter; remove or replace that character`,
      )
    }
    return `'${str.replaceAll("'", "''")}'`
  }
  return `'${str.replaceAll("'", "'\\''")}'`
}

/**
 * Official 2.1.326 #293: validates `.env()` passed to Code Mode's `$` shell
 * helper and formats the shell export prefix. Throws before anything runs if
 * `.env()` receives a string/array or a key that is not a valid shell var name.
 */
export function buildCodeModeShellEnvPrefix(
  env: unknown,
  shellKind: 'bash' | 'powershell' = 'bash',
): string {
  if (env === undefined || env === null) return ''
  if (typeof env === 'string' || Array.isArray(env)) {
    throw new Error(
      `$ did not run this command: .env() takes an object of variable names and values, and this call gave it ${Array.isArray(env) ? 'an array' : 'a string'}. Pass an object like { NAME: "value" }.`,
    )
  }
  if (typeof env !== 'object') {
    throw new Error(
      `$ did not run this command: .env() takes an object of variable names and values. Pass an object like { NAME: "value" }.`,
    )
  }
  const record = env as Record<string, unknown>
  const names = Object.keys(record)
  for (const name of names) {
    if (!SHELL_ENV_KEY_PATTERN.test(name)) {
      const cp = name.codePointAt(79)
      const end = cp !== undefined && cp > 0xffff ? 79 : 80
      const shown = name.length > 80 ? `${name.slice(0, end)}...` : name
      throw new Error(
        `$ did not run this command: the .env() key ${JSON.stringify(shown)} is not a shell variable name (ASCII letters, digits and underscores, not starting with a digit). $ writes each key into the command unquoted, so a key like this could change the command. Rename the key.`,
      )
    }
  }
  if (names.length === 0) return ''
  if (shellKind === 'powershell') {
    return `${names.map(k => `$env:${k} = ${quoteCodeModeShellArg(record[k], 'powershell')};`).join(' ')} `
  }
  return `export ${names.map(k => `${k}=${quoteCodeModeShellArg(record[k], 'bash')}`).join(' ')}; `
}

// ============================================================================
// Official 2.1.334 `shell.prelude.js-1ca402cb.txt`: Shell interpolation safety
// lexer (`checkFor`, `readBody`, `readOn`, `refusalAt`, `checkPlaces`).
// ============================================================================

type HereState = {
  end: string
  tabs: boolean
  expands: boolean
  nested?: boolean
  isCode?: boolean
  depth?: number
}

type LexLevel = {
  opener: string
  quote: string
  word: string | undefined
  wordIsQuoted: boolean
  isBothStreams: boolean
  opensHere: boolean
  runsInput: boolean
  takesData: boolean
  inPipe: boolean
  atStart: boolean
  test: string[] | undefined
}

type LexState = {
  levels: LexLevel[]
  lost: boolean
  script: string
  joined: string
  place: number
  readsAgain: boolean
  expandsAgain: boolean
  runsText: boolean
  endedEarly: boolean
  sawRunner: boolean
  namesRunner: boolean | undefined
  inComment: boolean
  due: HereState | undefined
  body: HereState | undefined
  line: string
  last: string
}

function matchAt(
  pattern: RegExp,
  s: string,
  at: number,
): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(s)
}

function withoutTabs(line: string): string {
  let start = 0
  while (start < line.length && line[start] === '\t') {
    start++
  }
  return line.slice(start)
}

function newLevel(opener: string): LexLevel {
  return {
    opener,
    quote: '',
    word: undefined,
    wordIsQuoted: false,
    isBothStreams: false,
    opensHere: false,
    runsInput: false,
    takesData: false,
    inPipe: false,
    atStart: true,
    test: undefined,
  }
}

function innermost(r: LexState): LexLevel {
  return r.levels[r.levels.length - 1]!
}

function isMath(level: LexLevel): boolean {
  return level.opener === '((' || level.opener === '+'
}

function isNested(r: LexState): boolean {
  for (let i = 0; i < r.levels.length; i++) {
    const { opener } = r.levels[i]!
    if (opener === '$' || opener === '>') return true
  }
  return false
}

function namesRunner(s: string): boolean {
  return NAMES_INTERPRETER.test(s.replace(/['"\\]/g, ''))
}

function opensHere(word: string): boolean {
  const found = HERE_WORD.exec(word)
  return found !== null && /[\n\0]|\$'|\\n/.test(word.slice(found.index))
}

function hasMath(s: string): boolean {
  return /\(\(|\$\[/.test(s) || (s.includes('[[') && NUMERIC_WORD.test(s))
}

function endsHere(
  line: string,
  here: { end: string; tabs: boolean },
  loose: boolean,
): string | undefined {
  let start = 0
  while (here.tabs && start < line.length && line[start] === '\t') {
    start++
  }
  const text = line.slice(start)
  if (text === here.end) return ''
  const after = text.slice(here.end.length)
  return loose && text.startsWith(here.end) && after.includes(')')
    ? after
    : undefined
}

function wordOf(word: string): string {
  let end = ''
  let inSingle = false
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!
    const next = i + 1 < word.length ? word[i + 1]! : ''
    if (c === "'") {
      inSingle = !inSingle
    } else if (inSingle) {
      end += c
    } else if (c === '\\') {
      end += next
      i++
    } else if (c !== '"' && !(c === '$' && (next === "'" || next === '"'))) {
      end += c
    }
  }
  return end
}

function hereOn(line: string): HereState | undefined {
  let here: HereState | undefined
  HERE_WORDS.lastIndex = 0
  for (;;) {
    const found = HERE_WORDS.exec(line)
    if (found === null) return here
    if (found[2] !== undefined) {
      const end = wordOf(found[2])
      here = { end, tabs: found[1] !== '', expands: end === found[2] }
    }
  }
}

function placeAtEnd(text: string): {
  parens: string
  inDouble: boolean
  inBackticks: boolean
  inComment: boolean
  openQuote: boolean
} {
  let parens = ''
  let inDouble = false
  let inBackticks = false
  let inComment = false
  let openQuote = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    const before = i === 0 ? '\n' : text[i - 1]!
    if (c === '\\') {
      i++
    } else if (c === '`') {
      inBackticks = !inBackticks
    } else if (c === '"') {
      inDouble = !inDouble
    } else if (c === "'" && !inDouble) {
      i = text.indexOf("'", i + 1)
      if (i < 0) {
        openQuote = true
        break
      }
    } else if (c === '#' && !inDouble && WORD_BREAK.test(before)) {
      i = text.indexOf('\n', i)
      if (i < 0) {
        inComment = true
        break
      }
    } else if (c === '(' && (!inDouble || before === '$')) {
      const outer = parens.slice(-1)
      parens +=
        before === '('
          ? '1'
          : before === '$'
            ? inDouble
              ? '2'
              : '0'
            : outer === '2'
              ? '0'
              : outer
      inDouble = false
    } else if (c === ')' && !inDouble) {
      inDouble = parens.slice(-1) === '2'
      parens = parens.slice(0, -1)
    }
  }
  return { parens, inDouble, inBackticks, inComment, openQuote }
}

function opensSubshell(parens: string, rest: string): boolean {
  let depth = 0
  for (let i = parens.length - 1; i >= 0 && parens[i] === '1'; i--) {
    depth++
  }
  for (let i = 0; i + 1 < rest.length; i++) {
    const c = rest[i]!
    const next = rest[i + 1]!
    if (
      c === "'" ||
      c === '"' ||
      c === '`' ||
      c === '\\' ||
      c === '$' ||
      (c === ')' && next === ')')
    ) {
      return false
    }
    depth += c === '(' ? 1 : c === ')' ? -1 : 0
    if (depth === 0) return next !== '\\'
  }
  return false
}

function anyLineEnds(text: string, here: HereState, loose: boolean): boolean {
  const textLines = text.split('\n')
  for (let l = 0; l < textLines.length; l++) {
    if (endsHere(textLines[l]!, here, loose) !== undefined) return true
  }
  return false
}

function checkFor(
  script: string,
  rest: string,
  quoteFn: (s: string) => string,
): (value: string) => boolean {
  const lines = script.split('\n')
  const last = lines.length - 1
  let text = ''
  let here: HereState | undefined
  let inSubstitution = false
  let looseEnded: HereState | undefined
  for (let l = 0; l < last; l++) {
    if (looseEnded !== undefined && anyLineEnds(lines[l]!, looseEnded, false)) {
      looseEnded = undefined
    }
    const command =
      here === undefined ? lines[l]! : endsHere(lines[l]!, here, inSubstitution)
    if (command !== undefined) {
      looseEnded = here !== undefined && command !== '' ? here : looseEnded
      text += `${command}\n`
      here = hereOn(command)
      inSubstitution =
        here !== undefined && /[02]/.test(placeAtEnd(text).parens)
    }
  }
  const tail =
    here !== undefined && inSubstitution
      ? endsHere(lines[last]!, here, true)
      : undefined
  const endsOnLine = tail !== undefined && tail !== ''
  const body = endsOnLine ? undefined : here
  const strictBody = endsOnLine ? here : looseEnded
  text += body !== undefined ? '' : (tail ?? lines[last]!)
  const { parens, inDouble, inBackticks, inComment, openQuote } =
    placeAtEnd(text)
  if (openQuote && body === undefined && strictBody === undefined) {
    return () => false
  }
  const testWord = OPEN_TEST.exec(text)
  const test = testWord === null ? -1 : testWord[0]!.length - 3
  const inParens = parens.slice(-1) === '1'
  const inSubshell = inParens && opensSubshell(parens, rest)
  const onlyNumber =
    (inParens && !inSubshell) ||
    (test > text.lastIndexOf(' ]]') &&
      (NUMERIC_TEST_AFTER.test(rest) ||
        NUMERIC_TEST_BEFORE.test(text.slice(test))))
  const inHereWord =
    body === undefined &&
    !inComment &&
    !inDouble &&
    ENDS_IN_HERE_WORD.test(text)
  const lineStart = inSubstitution ? lines[last]! : ''
  return value => {
    if (body !== undefined) {
      if (anyLineEnds(`${quoteFn(value)})`, body, true)) return true
      const firstLine = quoteFn(value).split('\n')[0]!
      if (
        lineStart !== '' &&
        endsHere(lineStart + firstLine, body, true) !== undefined
      ) {
        return true
      }
    }
    if (
      strictBody !== undefined &&
      (anyLineEnds(quoteFn(value), strictBody, false) ||
        (strictBody.expands && /[$`\\]/.test(value)))
    ) {
      return true
    }
    return (
      inHereWord ||
      (onlyNumber && !PLAIN_NUMBER.test(value)) ||
      (inSubshell && value.includes('))')) ||
      (inBackticks && value.includes('`')) ||
      (inComment && value.includes('\n')) ||
      (body !== undefined && body.expands && /[$`\\]/.test(value))
    )
  }
}

function enterGroup(r: LexState): void {
  if (r.due !== undefined && r.due.isCode === undefined) {
    r.namesRunner ??= namesRunner(r.joined)
    r.due.isCode = r.namesRunner || undefined
  }
}

function endPipeline(r: LexState, level: LexLevel): void {
  if (r.due?.depth === r.levels.length && r.due.isCode === undefined) {
    r.due.isCode = level.inPipe
    for (let i = 0; i < r.levels.length; i++) {
      r.due.isCode ||= r.levels[i]!.runsInput
    }
  }
  level.runsInput = false
  level.takesData = false
  level.opensHere = false
}

function followsMatch(level: LexLevel): boolean {
  return level.test !== undefined && level.test[level.test.length - 1] === '=~'
}

function endWord(r: LexState, level: LexLevel): void {
  const { word, wordIsQuoted, test } = level
  if (word === undefined) return
  level.word = undefined
  level.wordIsQuoted = false
  r.expandsAgain ||= level.isBothStreams && /[\0~$`]/.test(word)
  r.readsAgain ||= wordIsQuoted && hasMath(word)
  level.opensHere ||=
    wordIsQuoted &&
    (opensHere(word) || word.lastIndexOf('$((') > word.lastIndexOf('))'))
  level.isBothStreams = false
  level.inPipe = false
  const isCommand = level.atStart && !wordIsQuoted
  level.takesData =
    (level.takesData || (isCommand && TAKES_DATA.test(word))) &&
    !/^(?:ssh|run|foreach)$/.test(word)
  const runs = /^(?:\.|eval|source|expect)$/.test(word)
    ? level.atStart
    : !level.takesData && RUNS_INPUT.test(word)
  r.sawRunner ||= runs
  level.runsInput ||=
    runs || (isCommand && r.sawRunner && /^(?:\}|done|fi|\0)$/.test(word))
  if (isCommand && /^(?:\{|while|until|if|for)$/.test(word)) {
    enterGroup(r)
  }
  level.atStart &&= !wordIsQuoted && KEEPS_START.test(word)
  if (test !== undefined) {
    const isPattern = followsMatch(level)
    const operator = test[test.length - 1] ?? ''
    r.readsAgain ||= NUMERIC_TEST.test(operator)
      ? !/^-?[0-9]+ -?[0-9]+$/.test(`${test[test.length - 2] ?? ''} ${word}`)
      : operator === '-v' && !/^\w+$/.test(word)
    test.push(word)
    level.test = word === ']]' && !wordIsQuoted && !isPattern ? undefined : test
  } else if (/^[{\0]*\[\[$/.test(word)) {
    level.test = []
  }
  r.lost ||= !wordIsQuoted && /^[{\0]*case$/.test(word)
}

function readBody(
  r: LexState,
  here: HereState,
  text: string,
  at: number,
): number {
  const newline = text.indexOf('\n', at)
  const end = newline < 0 ? text.length : newline
  const part = text.slice(at, end)
  const line = r.line + part
  r.line = newline < 0 ? line : ''
  const start = withoutTabs(line)
  if (newline >= 0 && (here.tabs ? start : line) === here.end) {
    r.body = undefined
    r.last = '\n'
    return end + 1
  }
  const startsWithEnd = Boolean(here.nested) && start.startsWith(here.end)
  r.endedEarly = startsWithEnd && start[here.end.length] !== ')'
  r.readsAgain ||= hasMath(line)
  r.runsText ||= here.isCode === true && here.expands && LIVE_DOLLAR.test(part)
  r.lost =
    startsWithEnd ||
    part.includes('\r') ||
    (here.expands && part.includes('\\\\')) ||
    ((Boolean(here.nested) || here.expands) && /\\$/.test(line)) ||
    (here.expands && OPEN_EXPANSION.test(part.replace(CLOSED_EXPANSIONS, '_')))
  return end + 1
}

function readOn(r: LexState, text: string): void {
  const { levels } = r
  const start = r.place
  let at = 0
  while (at < text.length && !r.lost) {
    r.place = start + at
    if (r.body !== undefined) {
      at = readBody(r, r.body, text, at)
      continue
    }
    const level = innermost(r)
    const c = text[at]!
    const next = at + 1 < text.length ? text[at + 1]! : ''
    const add = (s: string, length: number) => {
      level.word = (level.word ?? '') + s
      at += length
    }
    let found: RegExpExecArray | null
    if (r.inComment || level.quote === "'") {
      const end = text.indexOf(r.inComment ? '\n' : "'", at)
      const inside = text.slice(at, end < 0 ? text.length : end)
      if (r.inComment) {
        at += inside.length
        r.inComment = end < 0
      } else {
        add(inside, end < 0 ? inside.length : inside.length + 1)
        level.quote = end < 0 ? "'" : ''
      }
    } else if (c === '\\' && next === '\n') {
      r.lost =
        r.due !== undefined ||
        !(/[ \t'"]/.test(r.last) || /[ \t]/.test(text[at + 2] ?? ''))
      at += 2
      continue
    } else if (isMath(level) && c !== '$') {
      found = matchAt(MATH_RUN, text, at)
      r.readsAgain ||= found !== null && MATH_NAME.test(found[0]!)
      if (c === '(') {
        levels.push(newLevel('+'))
      } else if (c === ')' && (level.opener === '+' || next === ')')) {
        levels.length--
      } else {
        r.lost = found === null
      }
      at += found?.[0]?.length ?? (c === ')' ? level.opener.length : 1)
    } else if (c === '"' || (c === "'" && level.quote === '')) {
      add('', 1)
      level.wordIsQuoted = true
      level.quote = level.quote === '' ? c : ''
    } else if (
      level.quote === '"' &&
      (found = matchAt(DOUBLE_QUOTED_RUN, text, at)) !== null
    ) {
      add(found[0]!, found[0]!.length)
    } else if (c === '$' && next === '(') {
      const opener = text[at + 2] === '(' ? '((' : '$'
      r.readsAgain ||= isMath(level)
      add('\0', 1 + opener.length)
      levels.push(newLevel(opener))
    } else if ((found = matchAt(EXPANSION, text, at)) !== null) {
      const isNumber = COUNTS.test(found[0]!)
      add(isNumber ? '0' : '\0', found[0]!.length)
      r.readsAgain ||= isMath(level) && !isNumber
    } else if (level.quote === '"' || isMath(level)) {
      r.lost = true
    } else if (c === '$') {
      found = matchAt(ESCAPE_STRING, text, at)
      r.lost = found === null && (isNested(r) || !/[ \t\n;&|)]/.test(next))
      level.wordIsQuoted ||= found !== null
      add(found?.[0] ?? c, found?.[0]?.length ?? 1)
    } else if (c === '\\') {
      r.lost =
        next === '' || (next === '\\' && !/[\w"]/.test(text[at + 2] ?? ''))
      level.wordIsQuoted = true
      add(c + next, 2)
    } else if (c === ' ' || c === '\t' || c === '\n') {
      endWord(r, level)
      at++
      if (c === '\n') {
        endPipeline(r, level)
        level.atStart = level.test === undefined
        r.lost ||= r.due !== undefined && r.due.depth !== levels.length
        r.body = r.due
        r.due = undefined
      }
    } else if (c === '#') {
      r.inComment = level.word === undefined
      r.lost = r.inComment
        ? isNested(r) || level.test !== undefined || !/[ \t\n;]/.test(r.last)
        : !/[\w./'"=:,-]/.test(r.last)
      if (!r.inComment) {
        add(c, 1)
      }
    } else if (c === '[') {
      found = matchAt(PLAIN_BRACKETS, text, at)
      const { word = '' } = level
      const isIndex =
        word.length > 200 || /^[{\0]*[\w\u0080-\uffff]+(?:\[|$)/.test(word)
      r.lost = found === null && isIndex
      r.readsAgain ||=
        isIndex &&
        found !== null &&
        /[A-Za-z_]/.test(found[0]!) &&
        /[=+]/.test(text[at + found[0]!.length] ?? '=')
      add(c, found === null ? 1 : found[0]!.length)
    } else if (
      level.test !== undefined &&
      (level.word !== ']]' || level.wordIsQuoted) &&
      /[()<>;]/.test(c)
    ) {
      r.lost = true
    } else if (c === '(' && next === ')' && level.atStart) {
      r.lost = level.wordIsQuoted || !/^[\w-]+$/.test(level.word ?? '')
      level.word = undefined
      at += 2
    } else if (c === '(' || (next === '(' && (c === '<' || c === '>'))) {
      r.lost =
        level.word !== undefined ||
        (c === '(' ? !level.atStart : text[at + 2] === '(')
      enterGroup(r)
      add(c === '(' ? '\0' : '/', next === '(' ? 2 : 1)
      levels.push(
        newLevel(c === '<' ? '$' : c === '>' ? c : next === '(' ? '((' : '('),
      )
    } else if (c === ')') {
      endWord(r, level)
      r.lost ||=
        levels.length === 1 ||
        r.due?.depth === levels.length ||
        (level.opener === '(' && !/[ \t\n;&|)<>]/.test(next))
      levels.length -= r.lost ? 0 : 1
      innermost(r).runsInput ||= /[(>]/.test(level.opener) && r.sawRunner
      at++
    } else if (c === '<' && next === '<' && text[at + 2] !== '<') {
      endWord(r, level)
      found = matchAt(HERE_START, text, at)
      r.lost ||= found === null || r.due !== undefined
      if (found !== null) {
        r.due = {
          end: (found[1] ?? found[2] ?? found[3] ?? found[4])!,
          tabs: text[at + 2] === '-',
          expands: found[4] !== undefined,
          nested: isNested(r),
          isCode: undefined,
          depth: levels.length,
        }
        level.atStart = false
        at += found[0]!.length
      }
    } else if ((found = matchAt(REDIRECT, text, at)) !== null) {
      endWord(r, level)
      level.isBothStreams = found[0] === '>&'
      level.atStart = false
      at += found[0]!.length
    } else if ((found = matchAt(SEPARATOR, text, at)) !== null) {
      r.lost = level.word !== undefined && followsMatch(level)
      endWord(r, level)
      r.lost ||= level.test !== undefined && found[0]!.length === 1
      level.inPipe = found[0] === '|' || found[0] === '|&'
      level.takesData = false
      if (!level.inPipe) {
        endPipeline(r, level)
      }
      level.atStart = level.test === undefined
      at += found[0]!.length
    } else if ((found = matchAt(PLAIN_RUN, text, at)) !== null) {
      add(found[0]!, found[0]!.length)
    } else {
      r.lost = true
    }
    r.last = at > 0 ? text[at - 1]! : r.last
  }
  r.place = r.lost ? r.place : start + text.length
}

function endsBody(value: string, here: HereState): boolean {
  const whole = `${value}'`.replaceAll('\r', '')
  const lines = whole.split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = here.tabs || here.nested ? withoutTabs(lines[i]!) : lines[i]!
    if (
      line === here.end ||
      (here.nested && (line.startsWith(here.end) || /\\$/.test(lines[i - 1]!)))
    ) {
      return true
    }
  }
  return false
}

function unknownText(r: LexState): string {
  return r.script.slice(r.place > 0 ? r.place - 1 : 0).replaceAll('\\\n', '')
}

function mayDoMath(r: LexState): boolean {
  let text = unknownText(r)
  for (let i = 0; i < r.levels.length; i++) {
    const level = r.levels[i]!
    if (isMath(level)) return true
    text += (level.test === undefined ? ' ' : '[[') + (level.word ?? '')
  }
  return (
    /\(\(|\$\[/.test(text) ||
    (text.includes('[[') && NUMERIC_WORD.test(r.joined))
  )
}

function mayBeCommand(before: string, hereWords: string): boolean {
  const lineAt = before.lastIndexOf('\n')
  const line = before.slice(lineAt + 1).trim()
  return (
    hereWords.includes('<<') &&
    (BEFORE_COMMAND.test(line) ||
      (lineAt >= 0 && hereWords.includes(`<<${line}`)))
  )
}

function stillOpen(s: string, opening: string, closing: string): string {
  let depth = 0
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === opening && depth === 0) return s.slice(i)
    depth += s[i] === closing ? 1 : s[i] === opening ? -1 : 0
  }
  return ''
}

function shortened(s: string): string {
  const cut = s.slice(0, -400)
  let marks = ''
  for (let pair = 0; pair < 2; pair++) {
    let rest = cut
    for (let n = 0; n < 20; n++) {
      const open = stillOpen(rest, '[{'[pair]!, ']}'[pair]!)
      if (open === '') break
      const counts = (pair === 0 ? OPENS_INDEX : OPENS_OFFSET).test(open)
      marks = (counts ? ['[%', '{a:%'] : ['[ ', '{ '])[pair]! + marks
      rest = rest.slice(0, -open.length)
    }
  }
  return marks + s.slice(-400)
}

function isInSecondBody(r: LexState): boolean {
  for (let i = 0; i < r.levels.length; i++) {
    const { opensHere: opened, word, wordIsQuoted } = r.levels[i]!
    if (opened || (wordIsQuoted && opensHere(word ?? ''))) return true
  }
  return false
}

function refusalAt(
  r: LexState,
  value: string,
  before: string,
  isMathAhead: boolean,
): string | undefined {
  const level = innermost(r)
  const { quote: open, word } = level
  const hasNewline = value.includes('\n')
  const isRead = !r.lost && r.body === undefined
  if (
    (!isRead || open === '"') &&
    /\$(?:\\\n)*$/.test((isRead ? word : before) ?? '')
  ) {
    return AFTER_DOLLAR
  }
  if (!r.lost && isMath(level)) {
    return PLAIN_NUMBER.test(value) ? undefined : NOT_SAFE_HERE
  }
  if (!r.lost && r.body?.isCode && !PLAIN_TEXT.test(value)) {
    return IN_PROGRAM
  }
  if (!r.lost && r.body !== undefined) {
    return endsBody(value, r.body) || (r.body.expands && /[$`\\]/.test(value))
      ? NOT_SAFE_HERE
      : undefined
  }
  const opensInner =
    word !== undefined &&
    (opensHere(word) || OPENS_TEST.test(word) || /\$\(\(|\$\[/.test(word))
  if (!r.lost && open === '' && !opensInner) {
    return (hasNewline && (r.inComment || r.due !== undefined)) ||
      (/[$`\\\n]/.test(value) && isInSecondBody(r))
      ? NOT_SAFE_HERE
      : undefined
  }
  if (
    !r.lost &&
    open === '"' &&
    !RISKY_START.test((word ?? '').replace(CLOSED_QUOTES, '$1'))
  ) {
    return value !== '$' &&
      /["$`\n\r\u2028\u2029]|\\(?![A-Za-z0-9.])/.test(value)
      ? IN_OWN_QUOTES
      : undefined
  }
  const mayEndBody =
    value !== '' &&
    r.joined.includes('<<') &&
    (r.joined.includes(`${value}\n`) || r.joined.includes(`${value}'`))
  if (!r.lost) {
    return PLAIN_TEXT.test(value) &&
      !mayEndBody &&
      (BARE_NUMBER.test(value) ||
        !(OPENS_TEST.test(word ?? '') || /\$\(\(|\$\[/.test(word ?? ''))) &&
      !(ASSIGNS.test(value) && /\(\(|\$\[/.test(word ?? ''))
      ? undefined
      : IN_OWN_QUOTES
  }
  const isInIndex =
    OPENS_INDEX.test(stillOpen(before, '[', ']')) ||
    OPENS_OFFSET.test(stillOpen(before, '{', '}'))
  return (isMathAhead || isInIndex ? BARE_NUMBER : PLAIN_TEXT).test(value) &&
    !mayEndBody &&
    !value.includes(':F') &&
    !TAKES_NO_VALUE.test(before.replaceAll('\\\n', ''))
    ? undefined
    : UNKNOWN_SYNTAX
}

function checkPlaces(
  parts: readonly ShellTemplatePart[],
  settings: readonly ShellTemplatePart[],
  powershell: boolean,
): [ShellTemplatePart, string] | undefined {
  const afterQuotedWords = powershell
    ? AFTER_QUOTED_WORDS_PS
    : AFTER_QUOTED_WORDS_BASH
  let script = ''
  let shown = ''
  for (let i = 0; i < parts.length; i++) {
    const { kind, text } = parts[i]!
    const own = kind === 'value' ? '%' : kind === 'listEnd' ? '' : text
    script += own
    shown += kind === 'raw' ? ''.padStart(own.length, '?') : own
  }
  const r: LexState = {
    levels: [newLevel('')],
    lost: powershell,
    script,
    joined: `${script.replaceAll('\\\n', '')}\n`,
    place: 0,
    readsAgain: false,
    expandsAgain: false,
    runsText: false,
    endedEarly: false,
    sawRunner: false,
    namesRunner: undefined,
    inComment: false,
    due: undefined,
    body: undefined,
    line: '',
    last: '\n',
  }
  const unknownSyntax = () =>
    UNKNOWN_SYNTAX +
    JSON.stringify(shown.slice(r.place < 8 ? 0 : r.place - 8, r.place + 16)) +
    AFTER_UNKNOWN_SYNTAX

  const tested: Array<{
    part: ShellTemplatePart
    level: LexLevel
    words: string[]
    at: number
  }> = []
  let isMathAhead: boolean | undefined
  let hereWords: string | undefined
  let unread = ''
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (part.kind === 'script' || part.kind === 'raw') {
      unread += part.text
    } else if (part.kind === 'listEnd') {
      if (!/[<>&|;(]$/.test(unread)) {
        readOn(r, unread)
        unread = r.lost ? unread : ''
      }
      const { quote: open } = innermost(r)
      const isBare = !r.lost && r.body === undefined && open === ''
      if (!(isBare ? AFTER_WORDS_BASH : afterQuotedWords).test(part.text)) {
        return [part, NOT_ONE_WORD]
      }
    } else if (!powershell) {
      readOn(r, unread)
      if (r.lost) {
        isMathAhead ??= mayDoMath(r)
        hereWords ??= r.joined
          .replace(/['"\\$]|<<</g, '')
          .replace(/<<-?[ \t]*/g, '<<')
        if (
          !BARE_NUMBER.test(part.text) &&
          (r.endedEarly || mayBeCommand(unread, hereWords))
        ) {
          return [part, unknownSyntax()]
        }
      }
      const why = refusalAt(r, part.text, unread, isMathAhead === true)
      if (why !== undefined) {
        return [part, why === UNKNOWN_SYNTAX ? unknownSyntax() : why]
      }
      unread = r.lost ? shortened(`${unread}%`) : ''
      r.place += r.lost ? 0 : 1
      const level = innermost(r)
      if (level.test !== undefined) {
        tested.push({
          part,
          level,
          words: level.test,
          at: level.test.length,
        })
      }
      if (r.body !== undefined) {
        r.line += '%'
      } else if (!r.inComment) {
        level.word = `${level.word ?? ''}\0`
        level.wordIsQuoted = true
        r.last = "'"
      }
    }
  }
  readOn(r, `${unread}\n`)
  for (let i = 0; i < tested.length; i++) {
    const { part, level, words, at } = tested[i]!
    if (PLAIN_NUMBER.test(part.text)) continue
    if (
      NUMERIC_TEST.test(words[at - 1] ?? '') ||
      NUMERIC_TEST.test(words[at + 1] ?? '')
    ) {
      return [part, NOT_SAFE_HERE]
    }
    if (level.test === words && (isMathAhead ??= mayDoMath(r))) {
      return [part, unknownSyntax()]
    }
  }
  const unknown = r.lost ? `${unknownText(r)}\n` : ''
  let readsAgain = r.readsAgain || /\(\(|\[|\$\{|:F/.test(unknown)
  let expandsAgain =
    r.expandsAgain || />&(?![ \t]*[\w./-]+[ \t\n;&|)<>\x60])/.test(unknown)
  for (let i = 0; r.lost && i < r.levels.length; i++) {
    const level = r.levels[i]!
    readsAgain ||= isMath(level) || level.test !== undefined
    expandsAgain ||= level.isBothStreams
  }
  let runsText = r.runsText || /@[PE]\}|\$\{\(|\$\{?[=^]*~/.test(unknown)
  if (unknown.includes('$')) {
    const lines = r.joined.split('\n')
    for (let i = 0; i < lines.length; i++) {
      runsText ||=
        OPENS_EXPANDING_BODY.test(lines[i]!) && namesRunner(lines[i]!)
    }
  }
  let hasIndex = /[^ \t\n;&|[]\[|\[[^ \t\n[]/.test(r.joined)
  let startsBracket = false
  for (let i = 0; i < parts.length + settings.length; i++) {
    const { kind, text } =
      i < parts.length ? parts[i]! : settings[i - parts.length]!
    hasIndex ||=
      kind === 'value' &&
      (/(?:^|[^ \t\n])\[|\[(?![\w .,:/#@-]*\])/.test(text) ||
        CODED_CHARACTER.test(text))
    startsBracket ||= kind === 'value' && /^[({[]/.test(text)
  }
  for (let i = 0; !powershell && i < parts.length + settings.length; i++) {
    const part = i < parts.length ? parts[i]! : settings[i - parts.length]!
    const next = i + 1 < parts.length ? parts[i + 1]!.text : ''
    if (
      part.kind === 'value' &&
      ((readsAgain &&
        hasIndex &&
        (/\$(?![ \t\n|)0-9]|$)|`|[<>]['"\\{(]/.test(part.text) ||
          CODED_CHARACTER.test(part.text) ||
          (/[$<>]$/.test(part.text) &&
            (startsBracket || /^[([]/.test(next))))) ||
        (expandsAgain && !PLAIN_WORDS.test(part.text)) ||
        (runsText && !PLAIN_TEXT.test(part.text)))
    ) {
      return [part, READ_AGAIN]
    }
  }
  return undefined
}

function refusalKindOf(why: string): string {
  if (why === NOT_SAFE_HERE || why === IN_PROGRAM || why === AFTER_DOLLAR) {
    return 'place'
  }
  if (why === IN_OWN_QUOTES) return 'own_quotes'
  if (why === NOT_ONE_WORD || why === NO_TARGET) return 'list'
  if (why.includes(UNKNOWN_SYNTAX)) return 'unknown_syntax'
  if (why === READ_AGAIN) return 'read_again'
  return 'other'
}

export type RenderCodeModeShellTemplateOptions = {
  shellKind?: 'bash' | 'powershell'
  mayLeaveUnquoted?: (value: object, rawText: string) => boolean
  placeCheckIsOff?: boolean
  noteRefusedValue?: (kind: string, place: string) => void
}

/**
 * Official 2.1.334 (`shell.prelude.js`): check `.env()` / `.cwd()` values
 * against the rendered command parts so values that would be re-read as shell
 * syntax (`READ_AGAIN`) are refused before execution.
 */
export function checkCodeModeShellSettingsSafety(
  parts: readonly ShellTemplatePart[],
  settingValues: readonly string[],
  options: {
    shellKind?: 'bash' | 'powershell'
    placeCheckIsOff?: boolean
    noteRefusedValue?: (kind: string, place: string) => void
  } = {},
): void {
  if (settingValues.length === 0 || options.placeCheckIsOff) return
  const powershell = options.shellKind === 'powershell'
  const settings: ShellTemplatePart[] = settingValues.map(text => ({
    kind: 'value',
    text,
    index: 0,
    path: '',
  }))
  if (checkPlaces(parts, settings, powershell) !== undefined) {
    options.noteRefusedValue?.('read_again', 'a value of .env() or .cwd()')
    throw new Error(
      `$ did not run this command: a value of .env() or .cwd() is ${READ_AGAIN}`,
    )
  }
}

/**
 * Official 2.1.326 #293 + 2.1.334 (`shell.prelude.js`): renders a `` $`...` ``
 * template literal into `{ cmd, parts }`, refusing `undefined`/`null`,
 * `isListFromText` MCP-parsed arrays, unverified `{ raw }` objects, arrays in
 * non-word-boundary or redirect positions, unsafe shell-syntax places, and
 * PowerShell typographic quotes — throwing an Error before anything runs.
 */
export function renderCodeModeShellTemplateWithParts(
  strings: readonly string[] & { raw?: readonly string[] },
  values: readonly unknown[],
  options: RenderCodeModeShellTemplateOptions = {},
): { cmd: string; parts: ShellTemplatePart[] } {
  const shellKind = options.shellKind ?? 'bash'
  const powershell = shellKind === 'powershell'
  const mayLeaveUnquoted = options.mayLeaveUnquoted ?? (() => false)
  const beforeWords = powershell ? BEFORE_WORDS_PS : BEFORE_WORDS_BASH
  const beforeTarget = powershell ? BEFORE_TARGET_PS : BEFORE_TARGET_BASH
  const quoteFn = (s: string) => quoteCodeModeShellArg(s, shellKind)

  const lift = (s: string) =>
    s.replace(/\\\\|\\(\$\{|`)/g, (m, g: string | undefined) =>
      g === undefined ? m : g,
    )
  const rawArr =
    Array.isArray(strings.raw) &&
    strings.raw.length === strings.length &&
    strings.raw.every(x => typeof x === 'string')
      ? strings.raw
      : undefined
  const textAt = (i: number) =>
    rawArr === undefined ? String(strings[i] ?? '') : lift(rawArr[i] ?? '')

  const makeRefusal = (
    i: number,
    word: { why: string; path: string },
  ): Error => {
    let before = textAt(0)
    for (let j = 1; j <= i; j++) before += `\${}${textAt(j)}`
    let after = textAt(i + 1)
    for (let j = i + 2; j <= values.length; j++) after += `\${}${textAt(j)}`
    const place = JSON.stringify(
      (before.length > SHOWN_EACH_SIDE ? '...' : '') +
        before.slice(-SHOWN_EACH_SIDE) +
        '${?}' +
        after.slice(0, SHOWN_EACH_SIDE) +
        (after.length > SHOWN_EACH_SIDE ? '...' : ''),
    )
    options.noteRefusedValue?.(refusalKindOf(word.why), `the \${?} in ${place}`)
    return new Error(
      `$ did not run this command: ${word.path === '' ? '' : `item ${word.path} of `}\${} value ${i + 1} of ${values.length} (the \${?} in ${place}) is ${word.why}`,
    )
  }

  type RenderState = {
    shape: string
    script: string
    rest: string
    breaksOut: ((value: string) => boolean) | undefined
    brokeOut: ShellTemplatePart | undefined
    parts: ShellTemplatePart[]
    index: number
    path: string
  }

  const addPart = (
    soFar: RenderState,
    kind: ShellTemplatePart['kind'],
    text: string,
  ) => {
    soFar.parts.push({
      kind,
      text,
      index: soFar.index,
      path: soFar.path,
    })
  }

  const quoted = (v: unknown, soFar: RenderState): string => {
    const text = String(v)
    addPart(soFar, 'value', text)
    if (soFar.brokeOut === undefined && !powershell) {
      soFar.breaksOut ??= checkFor(soFar.script, soFar.rest, quoteFn)
      soFar.brokeOut = soFar.breaksOut(text)
        ? soFar.parts[soFar.parts.length - 1]
        : undefined
    }
    soFar.shape = '%'
    soFar.script += '%'
    return quoteFn(text)
  }

  const renderPiece = (
    v: unknown,
    soFar: RenderState,
    after: string,
  ): string | { why: string; path: string } => {
    if (v === undefined || v === null) {
      return { why: `${String(v)}${ABSENT_ADVICE}`, path: '' }
    }
    if (
      typeof v === 'number' ||
      typeof v === 'bigint' ||
      typeof v === 'boolean'
    ) {
      soFar.shape = '%'
      const word = String(v)
      soFar.script += word
      addPart(soFar, 'raw', word)
      return word
    }
    if (Array.isArray(v)) {
      if (isListFromText(v)) {
        return { why: LIST_FROM_TEXT_REFUSAL, path: '' }
      }
      const items = v.slice()
      if (items.length !== 1) {
        const lastQuote = soFar.shape.lastIndexOf("'")
        const end = soFar.shape.slice(lastQuote < 0 ? 0 : lastQuote)
        if (beforeTarget.test(end)) {
          return {
            why: items.length > 1 ? NOT_ONE_WORD : NO_TARGET,
            path: '',
          }
        }
      }
      if (items.length > 1 && !beforeWords.test(soFar.shape)) {
        return { why: NOT_ONE_WORD, path: '' }
      }
      const savedPath = soFar.path
      let words = ''
      for (let i = 0; i < items.length; i++) {
        soFar.shape += i === 0 ? '' : ' '
        soFar.script += i === 0 ? '' : ' '
        addPart(soFar, 'script', i === 0 ? '' : ' ')
        soFar.path = `${savedPath}[${i}]`
        const word = renderPiece(
          items[i],
          soFar,
          i + 1 < items.length ? '' : after,
        )
        if (typeof word !== 'string') {
          return { why: word.why, path: `[${i}]${word.path}` }
        }
        words += (i === 0 ? '' : ' ') + word
      }
      soFar.path = savedPath
      if (items.length > 1) {
        addPart(soFar, 'listEnd', after)
      }
      return words
    }
    if (
      typeof v === 'object' &&
      v !== null &&
      typeof (v as { stdout?: unknown }).stdout === 'string' &&
      'exitCode' in v
    ) {
      return quoted(
        (v as unknown as { stdout: string }).stdout.replace(/\n$/, ''),
        soFar,
      )
    }
    if (
      typeof v === 'object' &&
      v !== null &&
      !utilTypes.isProxy(v) &&
      Object.hasOwn(v, 'raw')
    ) {
      // Security (H2): inspect the own descriptor once and reject accessors
      // so a getter on `{ raw }` cannot return a benign string during
      // validation and unquoted shell syntax during interpolation (TOCTOU).
      const rawDesc = Object.getOwnPropertyDescriptor(v, 'raw')
      if (rawDesc !== undefined && ('get' in rawDesc || 'set' in rawDesc)) {
        return { why: UNWRITTEN_RAW, path: '' }
      }
      if (rawDesc !== undefined && typeof rawDesc.value === 'string') {
        const rawText = rawDesc.value
        if (!mayLeaveUnquoted(v, rawText)) {
          return { why: UNWRITTEN_RAW, path: '' }
        }
        soFar.shape += rawText
        soFar.script += rawText
        soFar.breaksOut = undefined
        const inside = rawText.slice(1, -1).replaceAll("'\\''", "'")
        if (!powershell && rawText === quoteCodeModeShellArg(inside, 'bash')) {
          addPart(soFar, 'value', inside)
        } else {
          addPart(soFar, 'raw', rawText)
        }
        return rawText
      }
    }
    return quoted(v, soFar)
  }

  let cmd = textAt(0)
  const soFar: RenderState = {
    shape: cmd,
    script: cmd,
    rest: '',
    breaksOut: undefined,
    brokeOut: undefined,
    parts: [],
    index: 0,
    path: '',
  }
  addPart(soFar, 'script', cmd)
  for (let i = 0; i < values.length; i++) {
    const next = textAt(i + 1)
    soFar.rest = next
    soFar.breaksOut = undefined
    soFar.index = i
    const word = renderPiece(
      values[i],
      soFar,
      i + 1 < values.length ? `${next}%` : next,
    )
    if (typeof word !== 'string') {
      throw makeRefusal(i, word)
    }
    cmd += word + next
    soFar.shape += next
    soFar.script += next
    addPart(soFar, 'script', next)
  }
  const refused =
    values.length === 0 || options.placeCheckIsOff
      ? undefined
      : (checkPlaces(soFar.parts, [], powershell) ??
        (soFar.brokeOut ? [soFar.brokeOut, NOT_SAFE_HERE] : undefined))
  if (refused !== undefined) {
    throw makeRefusal(refused[0].index, {
      why: refused[1],
      path: refused[0].path,
    })
  }
  return { cmd, parts: soFar.parts }
}

export function renderCodeModeShellTemplate(
  strings: readonly string[] & { raw?: readonly string[] },
  values: readonly unknown[],
  options: RenderCodeModeShellTemplateOptions = {},
): string {
  return renderCodeModeShellTemplateWithParts(strings, values, options).cmd
}

/**
 * Official 2.1.326 #232 + 2.1.334 #471 (`_a`, `ka`, `gn`, `Ra`, `Oa`, `Ea` in
 * `chunk-5ej2kk40.js @74924`): checks whether a prefixed shell command (from
 * `$`'s `.cwd()` / `.env()`) hides a `dangerousRemoval` circuit breaker that
 * would trigger on the unprefixed written command, returning a refusal string
 * if so.
 *
 * Matches gold `ka` + `_a` 1:1:
 * - Keeps exports only when their variable name is referenced in `written` (`Oa`/`Ra`).
 * - Checks BOTH `candidate` and the full sent `command`: refuses only when
 *   `candidate` trips `dangerousRemoval` and `command` does NOT already trip it.
 * - Retries under `runWithDangerousRemovalCheckContext(..., { ignoreBelowRm: true })`
 *   when a non-circuit-breaker deny prevented reaching `dangerousRemoval`.
 */
function extractExportedVarNames(exportsPrefix: string): string[] {
  return [...exportsPrefix.matchAll(/ (\w+)='[^']*(?:'\\''[^']*)*'/g)].map(
    ([, name]) => name ?? '',
  )
}

function attachReferencedExports(
  exportsPrefix: string,
  written: string,
): string {
  if (!exportsPrefix) return written
  const referenced = new Set(
    [...written.matchAll(/\$\{?[!#]?([A-Za-z_]\w*)/g)].map(([, v]) => v),
  )
  return extractExportedVarNames(exportsPrefix).some(name =>
    referenced.has(name),
  )
    ? exportsPrefix + written
    : written
}

export async function checkPrefixedCodeModeShellCommand(
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolUseContext,
): Promise<string | undefined> {
  const command = typeof input.command === 'string' ? input.command : undefined
  if (!command || typeof tool.checkPermissions !== 'function') return undefined
  // Extract written body when prefixed with Bash (`cd ... && `, `export ...; `)
  // or PowerShell (`Set-Location -LiteralPath '...' -ErrorAction Stop; `, `$env:K = '...'; `).
  const isPowerShell = tool.name === 'PowerShell'
  const prefixMatch = isPowerShell
    ? /^(?:Set-Location -LiteralPath '(?:[^']|'')*' -ErrorAction Stop;\s*)?((?:(?:\$env:[A-Za-z_][A-Za-z0-9_]* = '(?:[^']|'')*';\s*)+)?)([\s\S]+)$/.exec(
        command,
      )
    : /^(?:cd\s+'(?:[^']|'\\'')*'\s*&&\s*)?((?:export\s+(?:[A-Za-z_][A-Za-z0-9_]*='(?:[^']|'\\'')*'\s*)+;\s*)?)([\s\S]+)$/.exec(
        command,
      )
  const exportsPrefix = prefixMatch?.[1] ?? ''
  const written = prefixMatch?.[2]
  const removalRe = isPowerShell
    ? /\b(?:r\W*m|remove-item|del|ri|rd|rmdir|erase)\b/i
    : /\br\W*m/i
  if (!written || written === command || !removalRe.test(written)) {
    return undefined
  }

  const candidate = isPowerShell
    ? written
    : attachReferencedExports(exportsPrefix, written)

  const checkDangerousRemoval = async (
    cmdToCheck: string,
    opts?: { ignoreBelowRm: boolean },
  ): Promise<{ reason?: string; denied: boolean }> => {
    if (context.abortController?.signal?.aborted) {
      return { denied: false }
    }
    const res = await runWithDangerousRemovalCheckContext(
      () =>
        tool.checkPermissions!(
          { ...input, command: cmdToCheck } as never,
          context,
        ),
      opts,
    )
    const typed = res as {
      behavior?: string
      decisionReason?: { circuitBreaker?: string; reason?: string }
    }
    const reason =
      typed?.decisionReason?.circuitBreaker === 'dangerousRemoval'
        ? typed.decisionReason.reason
        : undefined
    return { reason, denied: typed?.behavior === 'deny' }
  }

  const runCheckPass = async (
    checkFn: (
      cmdToCheck: string,
    ) => Promise<{ reason?: string; denied: boolean }>,
  ): Promise<string | undefined> => {
    const candidateRes = await checkFn(candidate)
    if (candidateRes.reason === undefined) return undefined
    // Official 2.1.334 `ka`: also check the full sent `command` — if the full
    // command already trips `dangerousRemoval`, let normal permission checks
    // handle it rather than emitting a duplicate refusal here.
    const sentRes = await checkFn(command)
    if (sentRes.reason !== undefined) return undefined
    return `This command was not run. ${candidateRes.reason}.\nIf you mean to remove it, write the full path in the command itself, not a shell variable or a relative path. The command then gets the normal permission check.`
  }

  try {
    let sawDeny = false
    const first = await runCheckPass(async cmdToCheck => {
      const r = await checkDangerousRemoval(cmdToCheck)
      if (r.denied) sawDeny = true
      return r
    })
    if (first !== undefined) return first
    if (sawDeny) {
      return await runCheckPass(cmdToCheck =>
        checkDangerousRemoval(cmdToCheck, { ignoreBelowRm: true }),
      )
    }
  } catch {
    // Best-effort check; fail open only if checkPermissions itself isn't applicable
  }
  return undefined
}
