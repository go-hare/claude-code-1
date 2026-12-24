import { randomUUID } from 'crypto'
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'fs'
import { dirname, isAbsolute, join, resolve, sep } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import { BASH_TOOL_NAME } from '../constants/toolNames.js'
import { parseForSecurity } from './bash/ast.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import {
  AbortError,
  errorMessage,
  isAbortError,
  MalformedCommandError,
  ShellError,
} from './errors.js'
import type { FrontmatterShell } from './frontmatterParser.js'
import { isAutomountMapRoot } from './fsOperations.js'
import {
  type AggregatedHookResult,
  executePreSkillShellCommandHooks,
  hasHookForEvent,
} from './hooks.js'
import {
  PRE_SKILL_SHELL_HOOK_COULD_NOT_RUN,
  PRE_SKILL_SHELL_HOOK_DID_NOT_ANSWER,
  PRE_SKILL_SHELL_REFUSAL_REASONS,
} from './hooks/hookOutputProcessor.js'
import { createAssistantMessage, createSystemMessage } from './messages.js'
import { firstLineOf } from './stringUtils.js'
import { hasPermissionsToUseTool } from './permissions/permissions.js'
import { processToolResultBlock } from './toolResultStorage.js'
import {
  resolveCodeModePrimitiveTools,
  willHideCodeModeOnlyTools,
} from '../services/codeMode/optIn.js'
import { isSkillInlineCommandHandoffEnabled } from './skills/skillInlineCommandHandoff.js'

import {
  isSkillShellExecutionDisabled,
  stripSkillShellCommands,
} from './residualFinalEnvGates.js'
// Narrow structural slice both BashTool and PowerShellTool satisfy. We can't
// use the base Tool type: it marks call()'s canUseTool/parentMessage as
// required, but both concrete tools have them optional and the original code
// called BashTool.call({ command }, ctx) with just 2 args. We can't use
// `typeof BashTool` either: BashTool's input schema has fields (e.g.
// _simulatedSedEdit) that PowerShellTool's does not.
// NOTE: call() is invoked directly here, bypassing validateInput — any
// load-bearing check must live in call() itself (see PR #23311).
type ShellOut = { stdout: string; stderr: string; interrupted: boolean }
type PromptShellTool = Tool & {
  call(
    input: { command: string },
    context: ToolUseContext,
  ): Promise<{ data: ShellOut }>
}

import { isPowerShellToolEnabled } from './shell/shellToolUtils.js'

// Lazy: this file is on the startup import chain (main → commands →
// loadSkillsDir → here). A static import would load PowerShellTool.ts
// (and transitively parser.ts, validators, etc.) at startup on all
// platforms, defeating tools.ts's lazy require. Deferred until the
// first skill with `shell: powershell` actually runs.
/* eslint-disable @typescript-eslint/no-require-imports */
const getPowerShellTool = (() => {
  let cached: PromptShellTool | undefined
  return (): PromptShellTool => {
    if (!cached) {
      cached = (
        require('src/tools/PowerShellTool/PowerShellTool.js') as typeof import('src/tools/PowerShellTool/PowerShellTool.js')
      ).PowerShellTool
    }
    return cached
  }
})()
/* eslint-enable @typescript-eslint/no-require-imports */

// Pattern for code blocks: ```! command ```
const BLOCK_PATTERN = /```!\s*\n?([\s\S]*?)\n?```/g

// Pattern for inline: !`command`
// Uses a positive lookbehind to require whitespace or start-of-line before !
// This prevents false matches inside markdown inline code spans like `!!` or
// adjacent spans like `foo`!`bar`, and shell variables like $!
// eslint-disable-next-line custom-rules/no-lookbehind-regex -- gated by text.includes('!`') below (PR#22986)
const INLINE_PATTERN = /(?<=^|\s)!`([^`]+)`/gm

/** official Xdn — invisible characters refused for non-Bash prompt shell tools */
const INVISIBLE_PROMPT_SHELL_CHAR_RE = /[\u180e\ufeff]/

/** official QCr */
const INVISIBLE_PROMPT_SHELL_CHAR_MSG =
  'command contains the invisible character U+FEFF (byte order mark) or U+180E (Mongolian vowel separator), and was not run. Remove the character, keep the text that needs it in a file that the command reads, or write it as $([char]0xFEFF) or $([char]0x180E) inside a double-quoted string'

/** official ebs — trim and normalize Windows CRLF line endings to LF */
export function normalizePromptShellCommand(raw: string): string {
  return raw.trim().replaceAll('\r\n', '\n')
}

export type ExtractedPromptShellCommand = {
  raw: string
  command: string
  at: number | undefined
}

/**
 * official Umo — extract and CRLF-normalize embedded shell commands from prompt text.
 */
export function extractPromptShellCommands(
  text: string,
): ExtractedPromptShellCommand[] {
  const blockMatches = text.matchAll(BLOCK_PATTERN)
  const inlineMatches = text.includes('!`') ? text.matchAll(INLINE_PATTERN) : []
  const extracted: ExtractedPromptShellCommand[] = []
  for (const match of [...blockMatches, ...inlineMatches]) {
    const command = normalizePromptShellCommand(match[1] ?? '')
    if (command) {
      extracted.push({ raw: match[0], command, at: match.index })
    }
  }
  return extracted
}

/** Replace raw C0/C1 control characters (except \n/\t) with U+FFFD for error display (official ri/$h). */
function sanitizeControlCharsForDisplay(text: string): string {
  // eslint-disable-next-line no-control-regex
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1 control characters
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '\uFFFD')
}

/**
 * official Zds — validate all extracted prompt shell commands against the target
 * tool's inputSchema (plus U+FEFF / U+180E check for non-Bash tools) BEFORE running
 * any command, throwing MalformedCommandError with U+FFFD-marked display on refusal.
 */
export function validatePromptShellCommands(
  text: string,
  shellTool: Tool,
  slashCommandName: string,
): ExtractedPromptShellCommand[] {
  return extractPromptShellCommands(text).map(entry => {
    const parsed = shellTool.inputSchema.safeParse({ command: entry.command })
    const hasInvisibleChar =
      shellTool.name !== BASH_TOOL_NAME &&
      INVISIBLE_PROMPT_SHELL_CHAR_RE.test(entry.command)
    if (parsed.success && !hasInvisibleChar) {
      return entry
    }
    const reason = parsed.success
      ? INVISIBLE_PROMPT_SHELL_CHAR_MSG
      : parsed.error.issues.map(issue => issue.message).join('; ')
    const crlfHint = entry.command.includes('\r\n')
      ? ' A \uFFFD at the end of a line is a carriage return from Windows (CR LF) line endings: if the file has them, save it with LF line endings.'
      : ''
    const displayCommand = hasInvisibleChar
      ? entry.command.replace(
          new RegExp(INVISIBLE_PROMPT_SHELL_CHAR_RE.source, 'g'),
          '\uFFFD',
        )
      : entry.command
    throw new MalformedCommandError(
      sanitizeControlCharsForDisplay(
        `No shell command in ${slashCommandName} was run, because the ${shellTool.name} tool does not accept one of them: ${reason}. Unprintable characters are shown as \uFFFD below: remove them from the skill or command file, or from the arguments or options substituted into it.${crlfHint}\n${displayCommand}`,
      ),
    )
  })
}

/**
 * Official 2.1.325 #2262 (SEA `b`/`_`/`v`/`P` inside `F7e` @279431000):
 * Verify whether a `.git` file, symlink, or directory represents a legitimate
 * git repository checkout — including worktrees of bare repositories,
 * `--separate-git-dir` checkouts, and Android `repo` symlinked `.git` / `HEAD`.
 */
function hasValidGitHead(
  gitDir: string,
  kind: 'dir' | 'gitfile' | 'symlink',
): boolean {
  try {
    const headPath = join(gitDir, 'HEAD')
    const st = lstatSync(headPath)
    if (
      kind === 'gitfile' &&
      st.isSymbolicLink() &&
      process.platform !== 'win32'
    ) {
      return readlinkSync(headPath).startsWith('refs/')
    }
    if (!st.isFile() || st.size > 4096) return false
    const content = readFileSync(headPath, 'utf8').slice(0, 255)
    return (
      /^ref:[ \t]*refs\//.test(content) ||
      /^[0-9a-f]{40}([0-9a-f]{24})?[ \t\n\r]*$/.test(content)
    )
  } catch {
    return false
  }
}

function hasValidGitObjectsAndRefs(gitDir: string): boolean {
  try {
    for (const sub of ['objects', 'refs'] as const) {
      const p = join(gitDir, sub)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) {
        if (!statSync(p).isDirectory()) return false
      } else if (!st.isDirectory()) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function isTrustedDotGitEntry(dir: string): boolean {
  const dotGitPath = join(dir, '.git')
  try {
    const st = lstatSync(dotGitPath)
    if (st.isDirectory()) {
      return (
        hasValidGitHead(dotGitPath, 'dir') &&
        hasValidGitObjectsAndRefs(dotGitPath)
      )
    }
    let targetRaw: string
    let kind: 'gitfile' | 'symlink'
    if (st.isSymbolicLink()) {
      kind = 'symlink'
      const linkTarget = readlinkSync(dotGitPath)
      targetRaw = isAbsolute(linkTarget) ? linkTarget : resolve(dir, linkTarget)
    } else if (st.isFile()) {
      if (st.size > 4096) return false
      const text = readFileSync(dotGitPath, 'utf8')
      if (text.includes('\0') || !text.startsWith('gitdir: ')) return false
      const ptr = text.slice(8).replace(/[\r\n]+$/, '')
      if (!ptr) return false
      kind = 'gitfile'
      targetRaw = isAbsolute(ptr) ? ptr : resolve(dir, ptr)
    } else {
      return false
    }
    const targetCanonical = realpathSync(targetRaw)
    if (kind === 'symlink' && lstatSync(targetCanonical).isFile()) {
      return false
    }
    // Follow `commondir` if present (linked worktree / bare-repo worktree)
    let commonCanonical = targetCanonical
    const commonDirFile = join(targetCanonical, 'commondir')
    try {
      const commonSt = lstatSync(commonDirFile)
      if (!commonSt.isFile() || commonSt.size > 4096) return false
      const commonPtr = readFileSync(commonDirFile, 'utf8').replace(
        /[\r\n]+$/,
        '',
      )
      if (!commonPtr || commonPtr.includes('\0')) return false
      commonCanonical = realpathSync(
        isAbsolute(commonPtr) ? commonPtr : resolve(targetCanonical, commonPtr),
      )
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false
    }
    if (!hasValidGitHead(targetCanonical, kind)) return false
    return kind === 'gitfile' || hasValidGitObjectsAndRefs(commonCanonical)
  } catch {
    return false
  }
}

/**
 * 2.1.323 #2163 + 2.1.325 #2262 (SEA `F7e({ needsHead: true }) === 'bare-indicators'`):
 * Detect whether `cwd` or an ancestor directory looks like a bare git
 * repository (has `HEAD` + `objects/` + `refs/` directly without a valid `.git`
 * entry). Worktrees of bare repositories, `--separate-git-dir` checkouts, and
 * Android `repo` checkouts have a valid `.git` file/symlink that stops the
 * upward walk so their inline git commands are not falsely blocked.
 */
export function detectBareGitIndicators(
  startDir: string = getCwd(),
): 'bare-indicators' | 'none' {
  let cur = resolve(startDir)
  const root = cur.substring(0, cur.indexOf(sep) + 1) || sep
  for (;;) {
    if (!isAutomountMapRoot(cur)) {
      if (isTrustedDotGitEntry(cur)) {
        return 'none'
      }
      // No valid `.git` here; check for bare-repository indicators (HEAD + objects + refs)
      try {
        const headStat = statSync(join(cur, 'HEAD'))
        const objectsStat = statSync(join(cur, 'objects'))
        const refsStat = statSync(join(cur, 'refs'))
        if (
          headStat.isFile() &&
          objectsStat.isDirectory() &&
          refsStat.isDirectory()
        ) {
          return 'bare-indicators'
        }
      } catch {
        // Not a bare repo directory
      }
    }
    if (cur === root) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return 'none'
}

/**
 * 2.1.323 #2163 (SEA @292290881):
 * Determine whether skill inline Bash command grants (`alwaysAllowRules.command`
 * and `allowed_tools` permission layer) must be withheld because `cwd` is
 * inside/under a bare-repository layout and the command is non-simple or
 * invokes `git`. Outside `auto` and `bypassPermissions`, this forces the
 * command to stop until explicitly allowed by the user.
 */
export async function shouldWithholdSkillInlineGitGrants(
  command: string,
  cwd: string = getCwd(),
): Promise<boolean> {
  if (detectBareGitIndicators(cwd) !== 'bare-indicators') {
    return false
  }
  const parsed = await parseForSecurity(command)
  if (parsed.kind === 'simple') {
    return parsed.commands.some(cmd => /\bgit\b/i.test(cmd.argv.join(' ')))
  }
  if (parsed.kind === 'parse-unavailable') {
    // When tree-sitter WASM is unavailable (e.g. test harnesses), fall back to
    // checking for shell metacharacters or any git invocation.
    return /[;|&`$(){}<>\n\r]/.test(command) || /\bgit\b/i.test(command)
  }
  return true
}

/** Official `ZOt`: placeholder marker for an inline `!` command handed off to Claude. */
function handOffPlaceholder(index: number): string {
  return `\x00promptShellHandOff:${index}\x00`
}

/** Official `blo`: single inline `!` command handoff instruction. */
function formatSingleHandoff(entry: { command: string; tool: string }): string {
  const prefix =
    entry.tool === BASH_TOOL_NAME
      ? 'run this first, exactly as written, and use its output:'
      : `run this first, exactly as written, with the ${entry.tool} tool and use its output:`
  if (/[`\n]/.test(entry.command)) {
    return `[${prefix}]\n\`\`\`\n${entry.command}\n\`\`\``
  }
  return `[${prefix} \`${entry.command}\`]`
}

/** Official `Tlo`: header listing multiple inline `!` commands handed off to Claude. */
function formatMultiHandoffHeader(
  entries: Array<{ command: string; tool: string }>,
): string {
  const firstTool = entries[0]?.tool
  const sameTool =
    firstTool !== undefined && entries.every(e => e.tool === firstTool)
  const withTool =
    sameTool && firstTool !== BASH_TOOL_NAME
      ? ` with the ${firstTool} tool`
      : ''
  const joinHint = sameTool
    ? `, or all in one ${firstTool} call joined with ${firstTool === BASH_TOOL_NAME ? '&&' : ';'}`
    : ''
  const header = `[Run these ${entries.length} commands first, exactly as written${withTool}, and use their output where each is named below. Run them one per call${joinHint}.]`
  const lines = entries.map(({ command, tool }, idx) => {
    const suffix = sameTool ? '' : ` (${tool} tool)`
    if (/[`\n]/.test(command)) {
      return `${idx + 1}.${suffix}\n\`\`\`\n${command}\n\`\`\``
    }
    return `${idx + 1}. \`${command}\`${suffix}`
  })
  return [header, ...lines].join('\n')
}

/** Official `Rlo`: inline slot reference when multiple `!` commands are handed off. */
function formatMultiHandoffSlot(
  entry: { command: string },
  oneBasedIndex: number,
): string {
  if (/[`\n]/.test(entry.command)) {
    return `[output of command ${oneBasedIndex}]`
  }
  return `[output of command ${oneBasedIndex}, \`${entry.command}\`]`
}

const PRE_SKILL_SHELL_CMD_DISPLAY_LIMIT = 80
const PRE_SKILL_SHELL_REASON_DISPLAY_LIMIT = 200
const PRE_SKILL_SHELL_STOP_PREFIX = 'Stopped by PreSkillShellCommand hook'
const NON_BLOCKING_STATUS_PREFIX = 'Failed with non-blocking status code: '

function collapseSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').trim()
}

function clipForDisplay(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1)}\u2026`
}

function extractPreSkillShellRefusal(
  hookResult: AggregatedHookResult,
): { reason: string; isTheHooksOwn: boolean } | undefined {
  if (hookResult.blockingError !== undefined) {
    const { blockingError, command } = hookResult.blockingError
    const prefix = `[${command}]:`
    const stripped = blockingError.startsWith(prefix)
      ? blockingError.slice(prefix.length).trim()
      : blockingError
    const reason = /^(?:failed|timed out); /.test(stripped)
      ? blockingError
      : stripped
    return { reason, isTheHooksOwn: true }
  }
  if (hookResult.permissionBehavior === 'deny') {
    return {
      reason: hookResult.hookPermissionDecisionReason || 'blocked by hook',
      isTheHooksOwn: true,
    }
  }
  return undefined
}

/**
 * Official 2.1.332 (#2 `ger`/`mer`): gate inline skill shell commands with
 * `PreSkillShellCommand` hooks and synchronize siblings so a `continue: false`
 * stop or refusal prevents later commands from running unchecked.
 */
class PreSkillShellCommandGate {
  private answered = new Set<number>()
  private allAnsweredResolve!: () => void
  private allAnsweredPromise: Promise<void>
  private hasFailed = false
  private stop: string | undefined
  private unchecked = new Map<number, { command: string; why: string }>()

  constructor(
    private readonly toolName: string,
    private readonly commandCount: number,
    private readonly commandName: string,
    private readonly context: ToolUseContext,
  ) {
    this.allAnsweredPromise = new Promise<void>(resolve => {
      this.allAnsweredResolve = resolve
    })
    if (commandCount === 0) {
      this.allAnsweredResolve()
    }
  }

  private get shownName(): string {
    return `/${collapseSingleLine(this.commandName)}`
  }

  private shown(text: string): string {
    return clipForDisplay(
      collapseSingleLine(text),
      PRE_SKILL_SHELL_REASON_DISPLAY_LIMIT,
    )
  }

  private tell(message: string): void {
    const { appendSystemMessage } = this.context
    if (appendSystemMessage !== undefined) {
      appendSystemMessage(
        createSystemMessage(message, 'warning') as Parameters<
          typeof appendSystemMessage
        >[0],
      )
    } else {
      logForDebugging(message, { level: 'warn' })
    }
  }

  private failureIn(
    message: AggregatedHookResult['message'],
  ): string | undefined {
    if (message?.type !== 'attachment' || message.attachment === undefined) {
      return undefined
    }
    const att = message.attachment
    if (att.type === 'hook_cancelled') {
      return 'hook cancelled'
    }
    if (
      att.type !== 'hook_non_blocking_error' &&
      att.type !== 'hook_error_during_execution'
    ) {
      return undefined
    }
    const raw =
      'stderr' in att && typeof att.stderr === 'string'
        ? att.stderr
        : 'content' in att && typeof att.content === 'string'
          ? att.content
          : ''
    const trimmed = raw.trim()
    const stripped = trimmed.startsWith(NON_BLOCKING_STATUS_PREFIX)
      ? trimmed.slice(NON_BLOCKING_STATUS_PREFIX.length)
      : trimmed
    const shown = this.shown(firstLineOf(stripped))
    return shown ? `hook failed: ${shown}` : 'hook failed'
  }

  async refusalOf(
    index: number,
    command: string,
    toolUseId: string,
  ): Promise<string | undefined> {
    let refusal: { reason: string; isTheHooksOwn: boolean } | undefined
    let nonBlockingFailure: string | undefined
    try {
      for await (const res of executePreSkillShellCommandHooks(
        this.toolName,
        command,
        toolUseId,
        this.commandName,
        this.context,
      )) {
        nonBlockingFailure ??= this.failureIn(res.message)
        if (
          res.message?.type === 'attachment' &&
          res.message.attachment?.type === 'hook_system_message'
        ) {
          const att = res.message.attachment as {
            hookName?: string
            content?: string
          }
          const shown = this.shown(att.content ?? '')
          if (shown !== '') {
            this.tell(`${att.hookName ?? 'Hook'} says: ${shown}`)
          }
        }
        if (res.preventContinuation === true) {
          const shownStop = this.shown(res.stopReason ?? '')
          this.stop = shownStop
            ? `${PRE_SKILL_SHELL_STOP_PREFIX}: ${shownStop}`
            : (this.stop ?? PRE_SKILL_SHELL_STOP_PREFIX)
        }
        if (refusal?.isTheHooksOwn !== true) {
          refusal = extractPreSkillShellRefusal(res) ?? refusal
        }
      }
    } catch (err) {
      logForDebugging(
        `PreSkillShellCommand hooks gave no answer: ${errorMessage(err)}`,
        { level: 'error' },
      )
      refusal ??= {
        reason: isAbortError(err)
          ? PRE_SKILL_SHELL_HOOK_DID_NOT_ANSWER
          : PRE_SKILL_SHELL_HOOK_COULD_NOT_RUN,
        isTheHooksOwn: false,
      }
    }

    const displayCmd = clipForDisplay(
      collapseSingleLine(command),
      PRE_SKILL_SHELL_CMD_DISPLAY_LIMIT,
    )
    if (refusal === undefined || this.context.abortController.signal.aborted) {
      if (nonBlockingFailure !== undefined) {
        this.unchecked.set(index, {
          command: displayCmd,
          why: nonBlockingFailure,
        })
      }
      return undefined
    }

    const { reason } = refusal
    const standardSuffix = PRE_SKILL_SHELL_REFUSAL_REASONS.find(
      std => reason === std || reason.endsWith(`; ${std}`),
    )
    const customPart =
      standardSuffix === undefined
        ? reason
        : reason.slice(0, -standardSuffix.length - 2)
    const shownCustom = this.shown(customPart)
    const baseDetail = shownCustom
      ? `blocked by hook: ${shownCustom}`
      : 'blocked by hook'
    const fullDetail =
      standardSuffix === undefined
        ? baseDetail
        : customPart
          ? `${baseDetail}; ${standardSuffix}`
          : standardSuffix
    this.tell(`Not run in ${this.shownName}: ${displayCmd} (${fullDetail})`)
    const shownForPrompt = this.shown(customPart || reason)
    return `[not run: ${shownForPrompt ? `blocked by hook: ${shownForPrompt}` : 'blocked by hook'}]`
  }

  passed(index: number): void {
    this.answered.add(index)
    if (this.answered.size >= this.commandCount) {
      this.allAnsweredResolve()
    }
  }

  async failed(index: number): Promise<void> {
    this.hasFailed = true
    await this.mayRun(index)
  }

  async mayRun(index: number): Promise<boolean> {
    this.passed(index)
    await this.allAnsweredPromise
    if (this.context.abortController.signal.aborted) {
      throw new AbortError()
    }
    const uncheckedEntry = this.unchecked.get(index)
    if (uncheckedEntry !== undefined) {
      this.unchecked.delete(index)
      this.tell(
        this.stop !== undefined || this.hasFailed
          ? `Not run in ${this.shownName}, and not checked: ${uncheckedEntry.command}`
          : `Ran anyway in ${this.shownName}: ${uncheckedEntry.command} (${uncheckedEntry.why})`,
      )
    }
    if (this.stop !== undefined) {
      throw new MalformedCommandError(this.stop)
    }
    return !this.hasFailed
  }
}

function createPreSkillShellCommandGate(
  toolName: string,
  commandCount: number,
  slashCommandName: string,
  context: ToolUseContext,
): PreSkillShellCommandGate | undefined {
  if (commandCount === 0) return undefined
  const appState = context.getAppState()
  const sessionId =
    context.renderedCommand?.preloadedBy?.agentId ??
    context.agentId ??
    getSessionId()
  if (!hasHookForEvent('PreSkillShellCommand', appState, sessionId)) {
    return undefined
  }
  const commandName =
    context.renderedCommand?.name ?? slashCommandName.replace(/^\//, '')
  return new PreSkillShellCommandGate(
    toolName,
    commandCount,
    commandName,
    context,
  )
}

/**
 * Parses prompt text and executes any embedded shell commands.
 * Supports two syntaxes:
 * - Code blocks: ```! command ```
 * - Inline: !`command`
 *
 * @param shell - Shell to route commands through. Defaults to bash.
 *   This is *never* read from settings.defaultShell — it comes from .md
 *   frontmatter (author's choice) or is undefined for built-in commands.
 *   See docs/design/ps-shell-selection.md §5.3.
 */
const SINGLE_PLAIN_WORD_ARG_RE = /^[A-Za-z0-9_.-]+$/

/**
 * Official 2.1.348 (#500): True when a substituted/piped argument is empty or
 * a single plain word (no whitespace, newlines, quotes, or shell syntax).
 */
export function isSinglePlainWordArgument(arg: string | undefined): boolean {
  if (arg === undefined) return true
  const trimmed = arg.trim()
  if (trimmed === '') return true
  return SINGLE_PLAIN_WORD_ARG_RE.test(trimmed)
}

/**
 * Official 2.1.348 (#500): Detect whether an unexpanded `!` command template
 * references skill/command argument placeholders (`$ARGUMENTS`, `$0`, `$1`,
 * or declared named arguments).
 */
export function templatePromptShellUsesArguments(
  templateCommand: string,
  argumentNames: readonly string[] = [],
): boolean {
  if (/\$ARGUMENTS(?:\[\d+\])?|\$\d+(?!\w)/.test(templateCommand)) {
    return true
  }
  for (const name of argumentNames) {
    if (!name) continue
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`\\$${escaped}(?![\\[\\w])`).test(templateCommand)) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.348 (#500): In `claude -p` and piped runs, `!` shell lines in
 * skills and commands that use piped arguments beyond one plain word are left
 * for Claude to run rather than executed eagerly during prompt expansion.
 */
export function shouldDeferPromptShellCommandForPipedArgs(opts: {
  isPrintOrPipedRun: boolean
  rawArguments?: string
  commandUsesArguments: boolean
}): boolean {
  if (!opts.isPrintOrPipedRun || !opts.commandUsesArguments) {
    return false
  }
  if (opts.rawArguments === undefined || opts.rawArguments.trim() === '') {
    return false
  }
  return !isSinglePlainWordArgument(opts.rawArguments)
}

export type PromptShellPipedArgsContext = {
  rawTemplate?: string
  rawArguments?: string
  argumentNames?: readonly string[]
  isPrintOrPipedRun?: boolean
}

export async function executeShellCommandsInPrompt(
  text: string,
  context: ToolUseContext,
  slashCommandName: string,
  shell?: FrontmatterShell,
  pipedArgsContext?: PromptShellPipedArgsContext,
): Promise<string> {
  // densable `nue`: coordinator Skill-tool load strips instead of executing.
  if (context.options.readOnlySkillLoad) {
    return stripSkillShellCommands(text)
  }

  // Official cYn/uYn densable — cowork / policy / settings disable skill shell.
  try {
    let policyDisable = false
    let settingsDisable = false
    try {
      const { getSettingsForSource, getInitialSettings } = await import(
        './settings/settings.js'
      )
      policyDisable =
        getSettingsForSource('policySettings')?.disableSkillShellExecution ===
        true
      settingsDisable = getInitialSettings().disableSkillShellExecution === true
    } catch {
      // Settings optional.
    }
    if (
      isSkillShellExecutionDisabled({
        policyDisableSkillShellExecution: policyDisable,
        settingsDisableSkillShellExecution: settingsDisable,
      })
    ) {
      return stripSkillShellCommands(text)
    }
  } catch {
    // Residual helpers optional — fall through to execute.
  }

  let result = text

  // Resolve the tool once. `shell === undefined` and `shell === 'bash'` both
  // hit BashTool. PowerShell only when the runtime gate allows — a skill
  // author's frontmatter choice doesn't override the user's opt-in/out.
  const shellTool: PromptShellTool =
    shell === 'powershell' && isPowerShellToolEnabled()
      ? getPowerShellTool()
      : (await import('src/tools/BashTool/BashTool.js')).BashTool

  const commands = validatePromptShellCommands(
    text,
    shellTool,
    slashCommandName,
  )
  const templateCommands = pipedArgsContext?.rawTemplate
    ? extractPromptShellCommands(pipedArgsContext.rawTemplate)
    : undefined
  const isPrintOrPipedRun =
    pipedArgsContext?.isPrintOrPipedRun ??
    context.options.isNonInteractiveSession === true

  // Official 2.1.326 #74 & #75 (SEA @298127626):
  // In Code Mode, `Bash`/`PowerShell` is hidden behind `REPL`, so check both
  // direct presence in `context.options.tools` and Code Mode primitive tools.
  // Inject `shellTool` into permissionCheckContext.options.tools when hidden
  // so background subagents preloading skills with inline `!` succeed (#75),
  // and allow auto-mode inline `!` handoff to Claude when approval is needed (#74).
  const appStateForMode = context.getAppState()
  const currentTools = context.options.tools ?? []
  const hasDirectShellTool = currentTools.some(t => t.name === shellTool.name)
  const primitiveGrant = (
    context as ToolUseContext & { primitiveToolGrant?: ReadonlySet<string> }
  ).primitiveToolGrant
  const hasCodeModeShellTool = willHideCodeModeOnlyTools(currentTools)
    ? resolveCodeModePrimitiveTools(
        currentTools,
        appStateForMode.toolPermissionContext,
        primitiveGrant,
      ).some(t => t.name === shellTool.name)
    : false
  const handOffTarget =
    isSkillInlineCommandHandoffEnabled() &&
    appStateForMode.toolPermissionContext.mode === 'auto' &&
    (hasDirectShellTool || hasCodeModeShellTool)
      ? context.promptShellHandOff
      : undefined
  const effectiveOptions = hasDirectShellTool
    ? context.options
    : { ...context.options, tools: [...currentTools, shellTool] }
  const handedOff: Array<{
    index: number
    at: number
    entry: { command: string; tool: string }
  }> = []

  const hookGate = createPreSkillShellCommandGate(
    shellTool.name,
    commands.length,
    slashCommandName,
    {
      ...context,
      ...(context.renderedCommand?.preloadedBy
        ? {
            agentId: context.renderedCommand.preloadedBy
              .agentId as ToolUseContext['agentId'],
          }
        : {}),
      options: effectiveOptions,
      promptShellHandOff: undefined,
    },
  )

  await Promise.all(
    commands.map(async ({ raw, command, at }, index) => {
      try {
        // Official 2.1.348 (#500): In `claude -p` and piped runs, leave `!`
        // shell lines that use piped arguments beyond one plain word for Claude
        // to run rather than executing them during prompt expansion.
        const templateCmd = templateCommands?.[index]?.command
        const usesArgs =
          templateCmd !== undefined
            ? templatePromptShellUsesArguments(
                templateCmd,
                pipedArgsContext?.argumentNames,
              )
            : Boolean(
                pipedArgsContext?.rawArguments &&
                  pipedArgsContext.rawArguments.trim() !== '' &&
                  command.includes(pipedArgsContext.rawArguments.trim()),
              )
        if (
          shouldDeferPromptShellCommandForPipedArgs({
            isPrintOrPipedRun,
            rawArguments: pipedArgsContext?.rawArguments,
            commandUsesArguments: usesArgs,
          })
        ) {
          hookGate?.passed(index)
          const entry = { command: command.trim(), tool: shellTool.name }
          result = result.replace(raw, () => formatSingleHandoff(entry))
          context.promptShellHandOff?.push(entry)
          return
        }
        // 2.1.323 #2163 (SEA @292290881): In bare-repository worktrees and
        // similar folders, withhold skill-supplied `command` allow rules and
        // `allowed_tools` layers for git / non-simple inline commands so they
        // stop until explicitly allowed (outside auto mode and bypass).
        const currentMode = context.getAppState().toolPermissionContext.mode
        const withholdBareGitGrants =
          shellTool.name === BASH_TOOL_NAME &&
          currentMode !== 'auto' &&
          currentMode !== 'bypassPermissions' &&
          (await shouldWithholdSkillInlineGitGrants(command))

        const permissionCheckContext: ToolUseContext = {
          ...context,
          options: effectiveOptions,
          promptShellHandOff: undefined,
          ...(withholdBareGitGrants
            ? {
                getAppState() {
                  const appState = context.getAppState()
                  return {
                    ...appState,
                    toolPermissionContext: {
                      ...appState.toolPermissionContext,
                      alwaysAllowRules: {
                        ...appState.toolPermissionContext.alwaysAllowRules,
                        command: [],
                      },
                    },
                  }
                },
                ...(context.permissionLayers
                  ? {
                      permissionLayers: context.permissionLayers.filter(
                        layer => layer.kind !== 'allowed_tools',
                      ),
                    }
                  : {}),
              }
            : {}),
        }

        // Check permissions before executing
        const permissionResult = await hasPermissionsToUseTool(
          shellTool,
          { command },
          permissionCheckContext,
          createAssistantMessage({ content: [] }),
          '',
        )

        const needsApproval =
          permissionResult.behavior === 'ask' ||
          (permissionResult.behavior === 'deny' &&
            permissionResult.decisionReason?.type === 'asyncAgent')
        if (handOffTarget !== undefined && needsApproval) {
          hookGate?.passed(index)
          const entry = { command: command.trim(), tool: shellTool.name }
          handedOff.push({ index, at: at ?? index, entry })
          result = result.replace(raw, () => handOffPlaceholder(index))
          return
        }

        if (permissionResult.behavior !== 'allow') {
          logForDebugging(
            `Shell command permission check failed for command in ${slashCommandName}: ${command}. Error: ${permissionResult.message}`,
          )
          if (withholdBareGitGrants) {
            throw new MalformedCommandError(
              `Couldn't run \`${command}\` for ${slashCommandName}. This folder or one above it looks like a bare git repository that may not be yours, and git can run commands named in a repository's files. If you trust this folder, allow the git commands this needs, for example with /permissions, and try again.`,
            )
          }
          throw new MalformedCommandError(
            `Shell command permission check failed for pattern "${raw}": ${permissionResult.message || 'Permission denied'}`,
          )
        }

        // Official 2.1.332 (#2): check PreSkillShellCommand hooks before running
        // the inline shell command.
        if (hookGate !== undefined) {
          const toolUseId = randomUUID()
          const refusal = await hookGate.refusalOf(index, command, toolUseId)
          if (refusal !== undefined) {
            hookGate.passed(index)
            result = result.replace(raw, () => refusal)
            return
          }
          if (!(await hookGate.mayRun(index))) {
            return
          }
        }

        // densable 2.1.289 Ct — nested skill-shell tool.call stamps innerCall.
        // Gold promptShellHandOff collector when skill has no dedicated agent.
        context.promptShellHandOff?.push({
          tool: shellTool.name,
          command,
        })
        const { data } = await shellTool.call(
          { command },
          { ...context, options: effectiveOptions, innerCall: true },
        )
        // Reuse the same persistence flow as regular Bash tool calls
        const toolResultBlock = await processToolResultBlock(
          shellTool,
          data,
          randomUUID(),
        )
        // Extract the string content from the block
        const output =
          typeof toolResultBlock.content === 'string'
            ? toolResultBlock.content
            : formatBashOutput(data.stdout, data.stderr)
        // Function replacer — String.replace interprets $$, $&, $`, $' in
        // the replacement string even with a string search pattern. Shell
        // output (especially PowerShell: $env:PATH, $$, $PSVersionTable)
        // is arbitrary user data; a bare string arg would corrupt it.
        result = result.replace(raw, () => output)
      } catch (e) {
        if (hookGate !== undefined) {
          try {
            await hookGate.failed(index)
          } catch {
            // Preserve the original failure when unblocking sibling waiters.
          }
        }
        if (e instanceof MalformedCommandError || isAbortError(e)) {
          throw e
        }
        formatBashError(e, raw)
      }
    }),
  )

  if (handOffTarget !== undefined && handedOff.length > 0) {
    handedOff.sort((a, b) => a.at - b.at)
    const entries = handedOff.map(item => item.entry)
    if (handedOff.length === 1) {
      result = result.replace(handOffPlaceholder(handedOff[0]!.index), () =>
        formatSingleHandoff(handedOff[0]!.entry),
      )
    } else {
      handedOff.forEach(({ index, entry }, pos) => {
        result = result.replace(handOffPlaceholder(index), () =>
          formatMultiHandoffSlot(entry, pos + 1),
        )
      })
      result = `${formatMultiHandoffHeader(entries)}\n\n${result}`
    }
    handOffTarget.push(...entries)
  }

  return result
}

function formatBashOutput(
  stdout: string,
  stderr: string,
  inline = false,
): string {
  const parts: string[] = []

  if (stdout.trim()) {
    parts.push(stdout.trim())
  }

  if (stderr.trim()) {
    if (inline) {
      parts.push(`[stderr: ${stderr.trim()}]`)
    } else {
      parts.push(`[stderr]\n${stderr.trim()}`)
    }
  }

  return parts.join(inline ? ' ' : '\n')
}

function formatBashError(e: unknown, pattern: string, inline = false): never {
  if (e instanceof ShellError) {
    if (e.interrupted) {
      throw new MalformedCommandError(
        `Shell command interrupted for pattern "${pattern}": [Command interrupted]`,
      )
    }
    const output = formatBashOutput(e.stdout, e.stderr, inline)
    throw new MalformedCommandError(
      `Shell command failed for pattern "${pattern}": ${output}`,
    )
  }

  const message = errorMessage(e)
  const formatted = inline ? `[Error: ${message}]` : `[Error]\n${message}`
  throw new MalformedCommandError(formatted)
}
