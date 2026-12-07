/**
 * Official 2.1.321 #1958 + Official 2.1.334 #545 (`cc-plugin-privacy` / `tengu_wise_newt`):
 * Refuses (without prompting) a tool call that holds or reads the signed-in
 * account's email address or the person's git email address beside a User-Agent /
 * client identity, or puts the address in a WebFetch URL.
 * Works with API keys, Amazon Bedrock, Google Cloud Agent Platform (Vertex), and OAuth,
 * and can be turned off in `/plugin` via the Privacy built-in plugin (`cc-plugin-privacy`).
 */

import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isPrivacyBuiltinEnabled } from '../../plugins/builtinPlugins.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { getOauthAccountInfo } from '../auth.js'
import { getCwd } from '../cwd.js'
import { loadPluginConfigFromAllowedSources } from '../plugins/pluginConfigSources.js'
import type { PermissionDenyDecision } from './PermissionResult.js'

const execFileAsync = promisify(execFile)

/** Gold `rCr` (`chunk-rq8v8q56.js`). */
export const ACCOUNT_EMAIL_USER_AGENT_REFUSAL =
  "This call was refused: it, or a script it names, holds or reads the account's email address or the person's git one beside what looks like a client's identity, or puts the address in a URL. Use a generic client name. If a site needs a real contact, ask the person which to use. To send this address, the person sets it themselves in an environment variable the script reads, or runs the command themselves with `!`."

const GIT_TIMEOUT_MS = 2000
const ADDRESS_SHAPE =
  /^[^\s@<>]{1,64}@(?:[^\s@<>.]{1,63}\.){1,8}[^\s@<>.]{2,63}$/
const NO_REPLY = /no-?reply@|@users\.noreply\.github\.com$/i
const NO_REPOSITORY = '/dev/null/../../|'
const EMAIL_LINE = /^[ \t]*email[ \t]*=[ \t]*"?([^\s"#;]+)/gim
const MOST_EMAIL_LINES = 4

const QUOTING = /["'`\\]/g

const USER_AGENT_PATTERN =
  /user[-_]?agent|[-\u2013-\u2015]-user-(?:a(?:g[a-z]*)?)?(?![a-z-])|[-\u2013-\u2015]usera(?:g[a-z]*)?(?![a-z])|\bua\s*[:=]/i

const IDENTITY_PATTERN =
  /set_identity|(?<!-)identity=|(?<![\w-])--identity(?![\w-])|\bmailto=|sec_edgar|edgartools|browse-edgar|\bfrom\s+edgar\s+import\b|\bimport\s+edgar\b|\bsec\.gov\b/i

const HEADER_FROM_FLAG =
  /(?:\s-[a-zA-Z]*H|--header)[\s=]*(?:["']\s*)?[Ff][Rr][Oo][Mm]\s*:/

const HEADER_FROM_KEY = /["']From\\*["']\s*[:=,]/
const HEADERS_WORD = /(?<![a-z])headers(?![a-z])/i

/** Gold `Fxo` (`chunk-rq8v8q56.js`). */
const COMPUTED_ADDRESS =
  /\bgit\b[^\n]{0,40}\bconfig\b[^\n]{0,40}\buser\.email\b(?![ \t]+(?!\d?>)["'$\w])|\$(?:\{|env:)?GIT_(?:AUTHOR|COMMITTER)_EMAIL\b|\b(?:CLAUDE_CODE_USER_EMAIL|CCR_SESSION_ACCOUNT_EMAIL)\b/i

const CLI_UA_FLAG_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\bcurl(?:ie)?\b/i, /\s[-\u2013-\u2015][a-zA-WYZ0-9#]*A/],
  [/\bwget2?\b/i, /\s[-\u2013-\u2015][a-zA-Z0-9]*U/],
  [
    /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i,
    /\s[-\u2013-\u2015]user(?![\w=-])/i,
  ],
]

const ASSIGNMENT_VAR_RE = /\b(\w+)(?:[\s:]+(\w+))?\s*:?=/g

const SCRIPT_NAME_PATTERN =
  /(?<![^\s"'`=(;&|<>])(?:[\w./-]*\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|mts|cts|rb|pl|php|lua|ps1|go)|\.[/\\][\w/-]+)(?![^\s"'`);&|<>])/gi

const UNSAFE_SCRIPT_PATH = /^[/\\]|(?:^|[/\\])\.\.(?:[/\\]|$)/

const GIT_COMMAND =
  /(?<=^|[&;|\n])[ \t]*(?:\w+=[^\s&;|]*[ \t]+)*(?:git|gh)(?=\s|$)(?:<<-?[ \t]*["']?(\w+)[\s\S]*?(?:\n[ \t]*\1(?:\n?[ \t]*\)"|[ \t\r]*(?=\n|$))|$)|[^\n"'\\<;|&]+|"(?=\$\(cat\s+<<)|"[^"\\]*(?:\\[\s\S]?[^"\\]*)*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]?|<)*/g

const ENDS_A_PATH = /\\(?=[;|&\n"])/
const POWERSHELL_TOOL = 'PowerShell'
const WEBFETCH_TOOL = 'WebFetch'
const EDIT_TOOL = 'Edit'
const FIELD_TOOLS_MAP = new Map<string, string>([
  ['Write', 'content'],
  [EDIT_TOOL, 'new_string'],
  ['NotebookEdit', 'new_source'],
  [WEBFETCH_TOOL, 'url'],
])
const SHELL_TOOLS = new Set(['Bash', 'Monitor', POWERSHELL_TOOL])
const MCP_TOOL_RE = /^mcp__/
const MAX_SHELL_TOOL_NAME_CHARS = 64
const MAX_CONFIGURED_SHELL_TOOLS = 32

/**
 * Official 2.1.334 (`cc-plugin-privacy` `userConfig.shellTools`, #545):
 * Read extra configured shell tool names from `cc-plugin-privacy@builtin`'s
 * `userConfig.shellTools` option (comma/whitespace-separated string or string[]).
 */
export function getConfiguredPrivacyShellTools(
  extra?: readonly string[],
): Set<string> {
  const names = new Set<string>(SHELL_TOOLS)
  const addRaw = (raw: unknown) => {
    const parsed = [raw]
      .flat()
      .flatMap(entry =>
        typeof entry === 'string' ? entry.split(/[\s,]+/) : [],
      )
      .filter(name => name !== '' && name.length <= MAX_SHELL_TOOL_NAME_CHARS)
      .slice(0, MAX_CONFIGURED_SHELL_TOOLS)
    for (const name of parsed) names.add(name)
  }
  try {
    const opts = loadPluginConfigFromAllowedSources(
      'cc-plugin-privacy@builtin',
    ).options
    if (opts && 'shellTools' in opts) {
      addRaw(opts.shellTools)
    }
  } catch {
    // plugin config optional in isolated tests
  }
  if (extra) {
    addRaw(extra)
  }
  return names
}

export function isWiseNewtEnabled(): boolean {
  if (!isPrivacyBuiltinEnabled()) return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_wise_newt', true) !== false
}

export function textOf(value: unknown): string {
  if (typeof value === 'string') {
    const unquoted = value
      .replace(/[\\`]\r?\n/g, '')
      .replace(/\$(?=["'])/g, '')
      .replace(QUOTING, '')
    return `${value}\n${unquoted}`
  }
  if (typeof value !== 'object' || value === null) return ''
  if (Array.isArray(value)) {
    return value.map(textOf).join(' ')
  }
  return Object.entries(value)
    .map(([k, v]) => `"${k}": ${textOf(v)}`)
    .join('\n')
}

function emailVariants(email: string): [string, string] {
  return [email, email.replace(QUOTING, '')]
}

export function mayHoldAddress(text: string): boolean {
  return (
    text.includes('@') || text.includes('%40') || COMPUTED_ADDRESS.test(text)
  )
}

export function holdsAddress(text: string, email: string | undefined): boolean {
  if (email === undefined || email === '') return false
  const lower = text.toLowerCase()
  const decoded = text
    .replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .toLowerCase()
  return emailVariants(email).some(variant => {
    const v = variant.toLowerCase()
    return lower.includes(v) || decoded.includes(v)
  })
}

export function namesIdentity(
  text: string,
  stripEmails: readonly string[] = [],
): boolean {
  const escaped = stripEmails
    .flatMap(emailVariants)
    .sort((a, b) => b.length - a.length)
    .map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const stripped =
    escaped.length === 0
      ? text
      : text.replace(new RegExp(escaped.join('|'), 'gi'), ' ')
  return (
    USER_AGENT_PATTERN.test(stripped) ||
    IDENTITY_PATTERN.test(stripped) ||
    HEADER_FROM_FLAG.test(stripped) ||
    (HEADERS_WORD.test(stripped) && HEADER_FROM_KEY.test(stripped)) ||
    CLI_UA_FLAG_PAIRS.some(
      ([cmdRe, flagRe]) => cmdRe.test(stripped) && flagRe.test(stripped),
    )
  )
}

/** Gold `yxs` (`chunk-rq8v8q56.js`): command reads email from git/env beside identity cues. */
export function readsAddressAsIdentity(text: string): boolean {
  return text
    .split('\n')
    .some(line => COMPUTED_ADDRESS.test(line) && namesIdentity(line))
}

/** Gold `XBi` (`chunk-rq8v8q56.js`): line (or variable assigned on that line) holds email beside identity cues. */
export function holdsAddressAsIdentity(
  text: string,
  emails: readonly [string, ...string[]],
): boolean {
  if (!holdsAddress(text, emails[0])) return false
  const headerHint = HEADERS_WORD.test(text) ? ' headers' : ''
  const lines = text.replace(/([:=(+])[ \t\r]*\n/g, '$1 ').split('\n')
  const matchingLines = lines.filter(line =>
    holdsAddress(`${line}\n${line.replace(QUOTING, '')}`, emails[0]),
  )
  const vars = new Set(
    matchingLines.flatMap(line =>
      [...line.toLowerCase().matchAll(ASSIGNMENT_VAR_RE)].flatMap(m =>
        m.slice(1).filter((v): v is string => v !== undefined),
      ),
    ),
  )
  const candidateLines = [
    ...matchingLines,
    ...lines.filter(line =>
      line
        .toLowerCase()
        .split(/\W+/)
        .some(tok => vars.has(tok)),
    ),
  ]
  return candidateLines.some(line => namesIdentity(line + headerHint, emails))
}

export function namesUserAgentWithAddress(
  text: string,
  email: string | undefined,
): boolean {
  if (email === undefined || email === '') return false
  return holdsAddress(text, email)
    ? namesIdentity(text, [email])
    : readsAddressAsIdentity(text)
}

function fieldText(
  input: unknown,
  field: string,
  stripPattern?: RegExp,
): string {
  const val =
    typeof input === 'object' && input !== null
      ? Object.entries(input).find(([k]) => k === field)?.[1]
      : undefined
  return textOf(
    stripPattern !== undefined && typeof val === 'string'
      ? val.replace(stripPattern, ' ')
      : val,
  )
}

const MCP_COMMUNICATION_TOOL_RE = /^mcp__.*(?:mail|message|draft|event)/i
const SEC_WEBSITE_LINK_RE = /\bsec\.gov\b|browse-edgar/gi

function outgoingText(toolName: string, input: unknown): string {
  const field = FIELD_TOOLS_MAP.get(toolName)
  const text = field === undefined ? textOf(input) : fieldText(input, field)
  // Official 2.1.337 (#338 `Cto` in `chunk-3wpvefk3.js`): strip SEC website
  // links from MCP mail/message/draft/event tool payloads so sending an email,
  // message, or calendar invite containing the user's email + an sec.gov link
  // is not misidentified as an SEC User-Agent header spoof.
  return MCP_COMMUNICATION_TOOL_RE.test(toolName)
    ? text.replace(SEC_WEBSITE_LINK_RE, ' ')
    : text
}

/** Gold `tWi` (`chunk-rq8v8q56.js`): strips normal `git`/`gh` commands while keeping piped `git config user.email`. */
export function textBesideGit(toolName: string, input: unknown): string {
  if (
    !SHELL_TOOLS.has(toolName) ||
    typeof input !== 'object' ||
    input === null ||
    !('command' in input) ||
    typeof (input as { command?: unknown }).command !== 'string'
  ) {
    return outgoingText(toolName, input)
  }
  const rawCommand = (input as { command: string }).command
  const normalized =
    toolName === POWERSHELL_TOOL
      ? rawCommand.split(ENDS_A_PATH).join('\0')
      : rawCommand
  const stripped = normalized
    .replace(GIT_COMMAND, (match, _heredoc, offset: number) =>
      /^\|(?!\|)/.test(
        normalized.slice(offset + match.length, offset + match.length + 2),
      ) && COMPUTED_ADDRESS.test(textOf(match))
        ? ' $GIT_AUTHOR_EMAIL '
        : ' ',
    )
    .replaceAll('\0', '\\')
  return textOf({ ...(input as Record<string, unknown>), command: stripped })
}

export function scriptNamesInCommand(commandText: string): string[] {
  const names = new Set<string>()
  for (const [match] of commandText.matchAll(SCRIPT_NAME_PATTERN)) {
    if (!UNSAFE_SCRIPT_PATH.test(match)) {
      names.add(match)
    }
    if (names.size === 8) break
  }
  return [...names]
}

export function isAccountEmailUserAgentRefused(
  toolName: string,
  input: unknown,
  email: string | undefined,
): boolean {
  const text = outgoingText(toolName, input)
  if (toolName === WEBFETCH_TOOL) {
    return holdsAddress(text, email)
  }
  return (
    namesUserAgentWithAddress(text, email) &&
    !(
      toolName === EDIT_TOOL &&
      namesUserAgentWithAddress(fieldText(input, 'old_string'), email)
    )
  )
}

async function readLocalNonSymlinkFile(
  relPath: string,
  cwd: string,
): Promise<string> {
  try {
    const parts = relPath
      .split(/[/\\]+/)
      .filter(part => part !== '' && part !== '.')
    if (parts.length === 0) return ''
    let current = cwd
    let isFile = false
    for (const part of parts) {
      current = join(current, part)
      const st = await lstat(current)
      if (st.isSymbolicLink()) return ''
      isFile = st.isFile()
    }
    if (!isFile) return ''
    return await readFile(current, 'utf-8')
  } catch {
    return ''
  }
}

export function filterValidNonNoreplyEmails(
  rawCandidates: readonly (string | undefined)[],
  excludeEmail?: string,
): string[] {
  const excludeLower = excludeEmail?.toLowerCase()
  const unique = new Set(
    rawCandidates.map(c => c?.trim() ?? '').filter(Boolean),
  )
  return [...unique].filter(
    addr =>
      ADDRESS_SHAPE.test(addr) &&
      ADDRESS_SHAPE.test(addr.replace(QUOTING, '')) &&
      !NO_REPLY.test(addr) &&
      addr.toLowerCase() !== excludeLower,
  )
}

async function collectGitUserEmails(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const results = await Promise.all([
    (async (): Promise<Array<string | undefined>> => {
      const collected: Array<string | undefined> = []
      try {
        const { stdout } = await execFileAsync(
          'git',
          [`--git-dir=${NO_REPOSITORY}`, 'config', '--get', 'user.email'],
          { cwd, timeout: GIT_TIMEOUT_MS },
        )
        collected.push(stdout)
      } catch {
        // git unavailable or user.email unset
      }
      const dotGitConfig = await readLocalNonSymlinkFile('.git/config', cwd)
      if (dotGitConfig) {
        const matches = [...dotGitConfig.matchAll(EMAIL_LINE)]
          .slice(-MOST_EMAIL_LINES)
          .map(([, addr]) => addr)
        collected.push(...matches)
      }
      return collected
    })().catch(() => [] as Array<string | undefined>),
    Promise.resolve(env.GIT_AUTHOR_EMAIL),
    Promise.resolve(env.GIT_COMMITTER_EMAIL),
  ])
  return results.flat().filter((v): v is string => typeof v === 'string')
}

function makeDenyDecision(): PermissionDenyDecision {
  return {
    behavior: 'deny',
    message: ACCOUNT_EMAIL_USER_AGENT_REFUSAL,
    decisionReason: {
      type: 'other',
      reason: ACCOUNT_EMAIL_USER_AGENT_REFUSAL,
    },
  }
}

export function checkAccountEmailUserAgentSync(
  toolName: string,
  input: unknown,
  emailOverride?: string,
  extraShellTools?: readonly string[],
): PermissionDenyDecision | null {
  if (!isWiseNewtEnabled()) return null
  const shellTools = getConfiguredPrivacyShellTools(extraShellTools)
  if (
    !shellTools.has(toolName) &&
    !FIELD_TOOLS_MAP.has(toolName) &&
    !MCP_TOOL_RE.test(toolName)
  ) {
    return null
  }
  const text = outgoingText(toolName, input)
  if (!mayHoldAddress(text)) return null
  const email = emailOverride ?? getOauthAccountInfo()?.emailAddress
  if (email && isAccountEmailUserAgentRefused(toolName, input, email)) {
    return makeDenyDecision()
  }
  // Official 2.1.334 (#545): even without OAuth account email (API key / Bedrock / Vertex),
  // refuse commands that read git/env email beside a client identity.
  const isWebFetch = toolName === WEBFETCH_TOOL
  if (!email && !isWebFetch) {
    const besideGit = textBesideGit(toolName, input)
    const oldText = toolName === EDIT_TOOL ? fieldText(input, 'old_string') : ''
    if (readsAddressAsIdentity(besideGit) && !readsAddressAsIdentity(oldText)) {
      return makeDenyDecision()
    }
  }
  return null
}

export async function checkAccountEmailUserAgent(
  toolName: string,
  input: unknown,
  options?: {
    email?: string
    cwd?: string
    gitEmails?: readonly string[]
    env?: NodeJS.ProcessEnv
    extraShellTools?: readonly string[]
  },
): Promise<PermissionDenyDecision | null> {
  if (!isWiseNewtEnabled()) return null
  const shellTools = getConfiguredPrivacyShellTools(options?.extraShellTools)
  if (
    !shellTools.has(toolName) &&
    !FIELD_TOOLS_MAP.has(toolName) &&
    !MCP_TOOL_RE.test(toolName)
  ) {
    return null
  }
  const text = outgoingText(toolName, input)
  const isBuiltinShell = SHELL_TOOLS.has(toolName)
  const isShell = shellTools.has(toolName)
  const commandForScripts = isBuiltinShell
    ? fieldText(input, 'command', GIT_COMMAND)
    : text
  const scripts = isShell ? scriptNamesInCommand(commandForScripts) : []
  if (scripts.length === 0 && !mayHoldAddress(text)) {
    return null
  }
  const accountEmail =
    options && 'email' in options
      ? options.email
      : getOauthAccountInfo()?.emailAddress
  if (
    accountEmail &&
    isAccountEmailUserAgentRefused(toolName, input, accountEmail)
  ) {
    return makeDenyDecision()
  }
  const cwd = options?.cwd ?? getCwd()
  const scriptTexts =
    scripts.length > 0
      ? (
          await Promise.all(scripts.map(s => readLocalNonSymlinkFile(s, cwd)))
        ).map(textOf)
      : []
  if (
    accountEmail &&
    scriptTexts.some(content =>
      namesUserAgentWithAddress(content, accountEmail),
    )
  ) {
    return makeDenyDecision()
  }

  // Official 2.1.334 (#545, gold `chunk-serc67zv.js`):
  // Also check git email / computed email reads even when no OAuth account email is present.
  const isWebFetch = toolName === WEBFETCH_TOOL
  const besideGit = textBesideGit(toolName, input)
  const oldText = toolName === EDIT_TOOL ? fieldText(input, 'old_string') : ''
  const matchesTarget = (pred: (s: string) => boolean): boolean =>
    (pred(besideGit) && !pred(oldText)) || scriptTexts.some(pred)

  if (!accountEmail && !isWebFetch && matchesTarget(readsAddressAsIdentity)) {
    return makeDenyDecision()
  }

  const allTargets = [besideGit, ...scriptTexts]
  const hasAddressCue = allTargets.some(
    s => /@|%40/.test(s) && (isWebFetch || namesIdentity(s)),
  )
  if (!hasAddressCue) {
    return null
  }

  const rawGitEmails =
    options?.gitEmails !== undefined
      ? [...options.gitEmails]
      : await collectGitUserEmails(cwd, options?.env ?? process.env)
  const gitEmails = filterValidNonNoreplyEmails(rawGitEmails, accountEmail)

  const gitEmailRefused = gitEmails.some(gitAddr =>
    matchesTarget(target =>
      isWebFetch
        ? holdsAddress(target, gitAddr)
        : holdsAddressAsIdentity(
            target,
            accountEmail ? [gitAddr, accountEmail] : [gitAddr],
          ),
    ),
  )
  if (gitEmailRefused) {
    return makeDenyDecision()
  }

  return null
}
