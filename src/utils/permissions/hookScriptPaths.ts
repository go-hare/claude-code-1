/**
 * Official 2.1.346 (+ 2.1.348 fix) & 2.1.352 auto-mode security helpers:
 * - Detect edits to script files executed by configured `PreToolUse` and
 *   `PermissionRequest` hooks so auto mode classifies them instead of
 *   fast-pathing via `acceptEdits` (while NOT falsely flagging data files like
 *   `package.json` merely mentioned as arguments).
 * - Detect recursive delete tool calls (`rm -rf`, `rm -r`, `find ... -delete`,
 *   PowerShell `Remove-Item -Recurse`) so auto mode runs its safety classifier
 *   and blocks flagged deletes even when an `ask` rule covers them.
 */

import { realpathSync } from 'fs'
import { homedir } from 'os'
import { basename, extname, isAbsolute, join, normalize, resolve } from 'path'
import { getCwd } from '../cwd.js'
import { getPlatform } from '../platform.js'
import {
  isSettingSourceEnabled,
  SETTING_SOURCES,
} from '../settings/constants.js'
import {
  getSettingsForSource,
  getSettingsRootPathForSource,
} from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'

const SECURITY_HOOK_EVENTS = ['PreToolUse', 'PermissionRequest'] as const

const SCRIPT_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'fish',
  'pwsh',
  'powershell',
  'powershell.exe',
  'python',
  'python2',
  'python3',
  'node',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'ruby',
  'perl',
  'php',
  'lua',
  'awk',
  'gawk',
  'mawk',
  'nawk',
])

const INTERPRETER_INLINE_CODE_FLAGS = new Set([
  '-c',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-m',
  '-Command',
  '-EncodedCommand',
  '-enc',
])

const INTERPRETER_VALUE_FLAGS = new Set([
  '-o',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--conditions',
  '--config',
  '--preload',
  '--env-file',
  '-W',
  '-X',
  '-F',
])

const POSIX_SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
])

const AWK_INTERPRETERS = new Set(['awk', 'gawk', 'mawk', 'nawk'])

const BUN_DENO_NON_SCRIPT_SUBCOMMANDS = new Set([
  'test',
  'install',
  'i',
  'add',
  'remove',
  'rm',
  'update',
  'build',
  'x',
  'fmt',
  'lint',
  'check',
  'compile',
  'doc',
  'info',
  'init',
  'create',
  'pm',
  'upgrade',
  'completions',
  'outdated',
  'why',
  'patch',
  'audit',
])

const SCRIPT_FILE_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ksh',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.py',
  '.pyw',
  '.rb',
  '.pl',
  '.pm',
  '.php',
  '.lua',
  '.awk',
  '.ps1',
  '.psm1',
  '.cmd',
  '.bat',
])

const WRAPPER_COMMANDS = new Set([
  'env',
  'exec',
  'command',
  'nohup',
  'nice',
  'time',
  'sudo',
  'doas',
])

/**
 * Common non-script project/data filenames (2.1.348 #439 fix: avoid false
 * positives when a PreToolUse/PermissionRequest hook mentions files like
 * `package.json` rather than executing them).
 */
const NON_SCRIPT_DATA_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'composer.json',
  'cargo.toml',
  'pyproject.toml',
  'go.mod',
  'go.sum',
  'gemfile',
  'gemfile.lock',
  'poetry.lock',
  'uv.lock',
  'readme.md',
  'changelog.md',
  'license',
  'license.md',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  '.gitignore',
  '.npmrc',
  '.env',
  '.env.local',
  '.editorconfig',
  'dockerfile',
])

const NON_SCRIPT_DATA_EXTENSIONS = new Set([
  '.json',
  '.jsonc',
  '.json5',
  '.yaml',
  '.yml',
  '.toml',
  '.lock',
  '.lockb',
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.wasm',
  '.ini',
  '.cfg',
  '.conf',
])

function isNonScriptDataPath(filePath: string): boolean {
  const baseName = basename(filePath).toLowerCase()
  if (NON_SCRIPT_DATA_FILENAMES.has(baseName)) return true
  const ext = extname(baseName).toLowerCase()
  return ext.length > 0 && NON_SCRIPT_DATA_EXTENSIONS.has(ext)
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=.*$/

function tokenizeSimpleShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let hasToken = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[++i]!
      hasToken = true
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) {
    tokens.push(current)
  }
  return tokens
}

function splitHookCommandSegments(command: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      segments.push(command.slice(start, i))
      if (ch === '|' && command[i + 1] === '|') i++
      start = i + 1
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      segments.push(command.slice(start, i))
      i++
      start = i + 1
    }
  }
  segments.push(command.slice(start))
  return segments.map(s => s.trim()).filter(Boolean)
}

function expandHookScriptCandidate(
  rawToken: string,
  baseDir: string,
): string | null {
  const token = rawToken.trim()
  if (!token || token === '-' || token.startsWith('-')) return null
  if (/[*?[\]`<>]/.test(token)) return null
  const substituted = token
    .replace(/\$\{CLAUDE_PROJECT_DIR\}/g, baseDir)
    .replace(/\$CLAUDE_PROJECT_DIR\b/g, baseDir)
    .replace(/\$\{HOME\}/g, homedir())
    .replace(/\$HOME\b/g, homedir())
  // Skip tokens that still contain unresolved shell variables
  if (substituted.includes('$')) return null
  if (isNonScriptDataPath(substituted)) return null
  if (substituted === '~') return null
  if (substituted.startsWith('~/')) {
    return normalize(join(homedir(), substituted.slice(2)))
  }
  if (isAbsolute(substituted)) {
    return normalize(substituted)
  }
  return normalize(resolve(baseDir, substituted))
}

function looksLikeExplicitPath(token: string): boolean {
  return (
    token.includes('/') ||
    token.includes('\\') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/') ||
    token.startsWith('$CLAUDE_PROJECT_DIR') ||
    token.startsWith('${CLAUDE_PROJECT_DIR}')
  )
}

/**
 * Official 2.1.346 (+ 2.1.348 fix): extract resolved script file paths that a
 * `PreToolUse` or `PermissionRequest` hook command directly executes (either as
 * argv[0] path or as the script operand to an interpreter like `bash`, `node`,
 * `bun`, `python3`, `tsx`, `pwsh`). Does NOT extract data files passed as later
 * arguments (such as `package.json`).
 */
export function extractHookExecutedScriptPaths(
  command: string,
  baseDir: string = getCwd(),
): string[] {
  const results: string[] = []
  const seen = new Set<string>()
  const addCandidate = (token: string) => {
    const resolved = expandHookScriptCandidate(token, baseDir)
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved)
      results.push(resolved)
    }
  }

  for (const segment of splitHookCommandSegments(command)) {
    const tokens = tokenizeSimpleShellSegment(segment)
    let idx = 0
    while (idx < tokens.length) {
      const tok = tokens[idx]!
      if (ENV_ASSIGN_RE.test(tok)) {
        idx++
        continue
      }
      const cmdBase = basename(tok).toLowerCase()
      if (cmdBase === 'timeout') {
        idx++
        while (idx < tokens.length && tokens[idx]!.startsWith('-')) idx++
        // Skip timeout duration positional
        if (idx < tokens.length) idx++
        continue
      }
      if (WRAPPER_COMMANDS.has(cmdBase)) {
        idx++
        while (idx < tokens.length) {
          const wTok = tokens[idx]!
          if (ENV_ASSIGN_RE.test(wTok)) {
            idx++
            continue
          }
          if (wTok === '--') {
            idx++
            break
          }
          if (!wTok.startsWith('-')) break
          if (cmdBase === 'env' && (wTok === '-u' || wTok === '-C')) {
            idx += 2
          } else {
            idx++
          }
        }
        continue
      }
      break
    }

    if (idx >= tokens.length) continue
    const head = tokens[idx]!
    const headBase = basename(head).toLowerCase()

    // Case 1: direct script execution via path (e.g. `./hooks/guard.sh`)
    if (looksLikeExplicitPath(head) && !SCRIPT_INTERPRETERS.has(headBase)) {
      addCandidate(head)
      continue
    }

    // Case 2: script interpreter execution (e.g. `node scripts/hook.mjs`,
    // `python3 ./guard.py`, `bun run ./check.ts`, `pwsh -File ./hook.ps1`)
    if (SCRIPT_INTERPRETERS.has(headBase)) {
      let argIdx = idx + 1
      let isBunOrDenoRunSubcommand = false
      // Handle `bun run <script>` or `deno run [flags] <script>`, and ignore
      // non-script subcommands like `bun test`, `bun install`, `deno check`.
      if (headBase === 'bun' || headBase === 'deno') {
        const sub = tokens[argIdx]
        if (sub === 'run') {
          isBunOrDenoRunSubcommand = true
          argIdx++
        } else if (sub && BUN_DENO_NON_SCRIPT_SUBCOMMANDS.has(sub)) {
          continue
        }
      }
      const isPosixShell = POSIX_SHELL_INTERPRETERS.has(headBase)
      const isAwk = AWK_INTERPRETERS.has(headBase)
      let sawInlineCode = false
      while (argIdx < tokens.length) {
        const arg = tokens[argIdx]!
        if (arg === '--') {
          argIdx++
          break
        }
        const eqIdx = arg.indexOf('=')
        const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg
        if (
          INTERPRETER_INLINE_CODE_FLAGS.has(arg) ||
          INTERPRETER_INLINE_CODE_FLAGS.has(flagName) ||
          (isPosixShell && /^-[A-Za-z]*c[A-Za-z]*$/.test(arg))
        ) {
          sawInlineCode = true
          break
        }
        if (
          (headBase === 'pwsh' ||
            headBase === 'powershell' ||
            headBase === 'powershell.exe') &&
          arg.toLowerCase() === '-file' &&
          argIdx + 1 < tokens.length
        ) {
          addCandidate(tokens[argIdx + 1]!)
          sawInlineCode = true
          break
        }
        if (isAwk) {
          if (
            (arg === '-f' || arg === '--file') &&
            argIdx + 1 < tokens.length
          ) {
            addCandidate(tokens[argIdx + 1]!)
            argIdx += 2
            continue
          }
          if (arg.startsWith('--file=') && arg.length > '--file='.length) {
            addCandidate(arg.slice('--file='.length))
            argIdx++
            continue
          }
          if (arg.startsWith('-f') && arg.length > 2) {
            addCandidate(arg.slice(2))
            argIdx++
            continue
          }
          if (arg.startsWith('-')) {
            argIdx += INTERPRETER_VALUE_FLAGS.has(arg) ? 2 : 1
            continue
          }
          // Inline awk program followed by data input files (e.g. `awk '{print}' package.json`)
          sawInlineCode = true
          break
        }
        if (isPosixShell && /^[+-][A-Za-z]*o$/.test(arg)) {
          // e.g. `bash -euo pipefail ./hooks/guard.sh` -> skip `pipefail`
          argIdx += 2
          continue
        }
        if (arg.startsWith('-')) {
          if (eqIdx < 0 && INTERPRETER_VALUE_FLAGS.has(arg)) {
            argIdx += 2
          } else {
            argIdx++
          }
          continue
        }
        // For `bun run <name>` / `deno run <name>`, a bare identifier without
        // a path separator or script extension is a package.json/deno.json task
        // name (e.g. `bun run lint`), not a script file on disk.
        if (
          isBunOrDenoRunSubcommand &&
          !looksLikeExplicitPath(arg) &&
          !SCRIPT_FILE_EXTENSIONS.has(extname(arg).toLowerCase())
        ) {
          sawInlineCode = true
          break
        }
        // First non-flag positional is the script being executed
        addCandidate(arg)
        break
      }
      if (sawInlineCode) continue
    }
  }

  return results
}

function normalizeForComparison(filePath: string): string {
  const normalized = normalize(filePath).normalize('NFC')
  const plat = getPlatform()
  return plat === 'macos' || plat === 'windows'
    ? normalized.toLowerCase()
    : normalized
}

function addWithRealpath(targetSet: Set<string>, filePath: string): void {
  targetSet.add(normalizeForComparison(filePath))
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- sync permission check
    const real = realpathSync(filePath)
    if (real !== filePath) {
      targetSet.add(normalizeForComparison(real))
    }
  } catch {
    // file may not exist yet
  }
}

function collectHooksFromSettingsObject(
  settings: SettingsJson | null | undefined,
  baseDir: string,
  out: Set<string>,
): void {
  const hooks = settings?.hooks as
    | Record<
        string,
        Array<{
          hooks?: Array<{
            type?: string
            command?: string
            script?: string
          }>
        }>
      >
    | undefined
  if (!hooks || typeof hooks !== 'object') return

  for (const eventName of SECURITY_HOOK_EVENTS) {
    const matchers = hooks[eventName]
    if (!Array.isArray(matchers)) continue
    for (const matcher of matchers) {
      if (!matcher || !Array.isArray(matcher.hooks)) continue
      for (const hook of matcher.hooks) {
        if (!hook || typeof hook !== 'object') continue
        if (typeof hook.command === 'string' && hook.command.trim()) {
          for (const scriptPath of extractHookExecutedScriptPaths(
            hook.command,
            baseDir,
          )) {
            addWithRealpath(out, scriptPath)
          }
        }
        if (typeof hook.script === 'string' && hook.script.trim()) {
          const resolved = expandHookScriptCandidate(hook.script, baseDir)
          if (resolved) {
            addWithRealpath(out, resolved)
          }
        }
      }
    }
  }
}

/**
 * Official 2.1.346: collect all normalized script paths referenced by
 * configured `PreToolUse` and `PermissionRequest` hooks.
 */
export function collectSecurityHookScriptPaths(opts?: {
  settings?: SettingsJson | null
  cwd?: string
}): Set<string> {
  const out = new Set<string>()
  const cwd = opts?.cwd ?? getCwd()
  if (opts?.settings !== undefined) {
    collectHooksFromSettingsObject(opts.settings, cwd, out)
    return out
  }
  for (const source of SETTING_SOURCES) {
    if (!isSettingSourceEnabled(source)) continue
    const sourceSettings = getSettingsForSource(source)
    if (!sourceSettings?.hooks) continue
    const rootDir =
      source === 'projectSettings' || source === 'localSettings'
        ? cwd
        : getSettingsRootPathForSource(source)
    collectHooksFromSettingsObject(sourceSettings, rootDir, out)
  }
  return out
}

/**
 * Official 2.1.346: returns true if `filePath` is a script executed by a
 * configured `PreToolUse` or `PermissionRequest` hook.
 */
export function isPathReferencedBySecurityHook(
  filePath: string,
  opts?: { settings?: SettingsJson | null; cwd?: string },
): boolean {
  if (!filePath || typeof filePath !== 'string') return false
  if (isNonScriptDataPath(filePath)) return false
  const hookScripts = collectSecurityHookScriptPaths(opts)
  if (hookScripts.size === 0) return false
  const cwd = opts?.cwd ?? getCwd()
  const resolved = isAbsolute(filePath)
    ? normalize(filePath)
    : normalize(resolve(cwd, filePath))
  if (hookScripts.has(normalizeForComparison(resolved))) {
    return true
  }
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- sync permission check
    const real = realpathSync(resolved)
    if (hookScripts.has(normalizeForComparison(real))) {
      return true
    }
  } catch {
    // target may not exist yet
  }
  return false
}

/**
 * Extract the target file path from a file-editing tool input (Edit, Write,
 * NotebookEdit).
 */
export function extractFileEditTargetPath(
  toolName: string,
  input: Record<string, unknown>,
): string | null {
  if (
    toolName !== 'Edit' &&
    toolName !== 'Write' &&
    toolName !== 'NotebookEdit'
  ) {
    return null
  }
  const candidate = input.file_path ?? input.notebook_path ?? input.path
  return typeof candidate === 'string' && candidate.length > 0
    ? candidate
    : null
}

/**
 * Official 2.1.352 + 2.1.348 (#440): detect whether a tool call genuinely
 * performs a recursive delete (`rm -r`/`rm -rf`/`rm --recursive` with target
 * operands, `find ... -delete`, PowerShell `Remove-Item ... -Recurse` without
 * `-WhatIf`). Strips comments, heredoc bodies, and non-command positions so
 * commands that delete nothing (such as `echo "rm -rf /"`, `grep "rm -rf"`,
 * `# rm -rf`, `rm --help`, `rm -rf` with no targets, or `Remove-Item -WhatIf`)
 * are NEVER misclassified as dangerous removals.
 */
const RECURSIVE_DELETE_SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
  'coproc',
])

const RECURSIVE_DELETE_WRAPPERS = new Set([
  'env',
  'exec',
  'command',
  'nohup',
  'nice',
  'time',
  'sudo',
  'doas',
  'stdbuf',
  'setsid',
  'ionice',
])

const POWERSHELL_DELETE_COMMANDS = new Set([
  'remove-item',
  'ri',
  'rm',
  'del',
  'erase',
  'rd',
  'rmdir',
])

function stripCommentsAndHeredocs(command: string): string {
  // Blank heredoc bodies first (outside quotes)
  let text = command
  const lines = text.split('\n')
  const outLines: string[] = []
  let activeHeredocDelim: string | null = null
  for (const line of lines) {
    if (activeHeredocDelim !== null) {
      if (line.replace(/^\t+/, '').trimEnd() === activeHeredocDelim) {
        activeHeredocDelim = null
      }
      continue
    }
    // Strip unquoted `#` comments on this line
    let quote: "'" | '"' | null = null
    let cleaned = ''
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      if (quote === "'") {
        if (ch === "'") quote = null
        cleaned += ch
        continue
      }
      if (ch === '\\' && i + 1 < line.length) {
        cleaned += ch + line[++i]!
        continue
      }
      if (quote === '"') {
        if (ch === '"') quote = null
        cleaned += ch
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        cleaned += ch
        continue
      }
      if (ch === '#' && (i === 0 || /[\s;&|()]/.test(line[i - 1]!))) {
        break
      }
      cleaned += ch
    }
    const heredocMatch =
      /(?:^|[^<$(])<<-?\s*\\?["']?([A-Za-z_][A-Za-z0-9_]*)["']?/.exec(cleaned)
    if (heredocMatch?.[1]) {
      activeHeredocDelim = heredocMatch[1]
    }
    outLines.push(cleaned)
  }
  return outLines.join('\n')
}

function splitBashDeleteSegments(command: string): string[] {
  const cleaned = stripCommentsAndHeredocs(command)
  const segments: string[] = []
  let start = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      segments.push(cleaned.slice(start, i))
      if (ch === '|' && cleaned[i + 1] === '|') i++
      start = i + 1
      continue
    }
    if (ch === '&') {
      const prev = cleaned[i - 1]
      const next = cleaned[i + 1]
      if (prev === '>' || prev === '<' || next === '>') {
        continue
      }
      segments.push(cleaned.slice(start, i))
      if (next === '&') i++
      start = i + 1
    }
  }
  segments.push(cleaned.slice(start))
  return segments.map(s => s.trim()).filter(Boolean)
}

function isBashSegmentRecursiveDelete(segment: string, depth = 0): boolean {
  let trimmed = segment.trim()
  while (trimmed.startsWith('(') || trimmed.startsWith('{')) {
    trimmed = trimmed.slice(1).trim()
  }
  const tokens = tokenizeSimpleShellSegment(trimmed)
  let idx = 0
  let viaXargs = false

  while (idx < tokens.length) {
    const tok = tokens[idx]!
    if (ENV_ASSIGN_RE.test(tok) || RECURSIVE_DELETE_SHELL_KEYWORDS.has(tok)) {
      idx++
      continue
    }
    const base = basename(tok.replace(/^\\/, '')).toLowerCase()
    if (base === 'timeout') {
      idx++
      while (idx < tokens.length && tokens[idx]!.startsWith('-')) idx++
      if (idx < tokens.length) idx++
      continue
    }
    if (base === 'xargs') {
      viaXargs = true
      idx++
      while (idx < tokens.length) {
        const xTok = tokens[idx]!
        if (xTok === '--') {
          idx++
          break
        }
        if (!xTok.startsWith('-')) break
        if (
          xTok === '-I' ||
          xTok === '-L' ||
          xTok === '-n' ||
          xTok === '-P' ||
          xTok === '-d' ||
          xTok === '-s' ||
          xTok === '-E'
        ) {
          idx += 2
        } else {
          idx++
        }
      }
      continue
    }
    if (RECURSIVE_DELETE_WRAPPERS.has(base)) {
      idx++
      while (idx < tokens.length) {
        const wTok = tokens[idx]!
        if (ENV_ASSIGN_RE.test(wTok)) {
          idx++
          continue
        }
        if (wTok === '--') {
          idx++
          break
        }
        if (!wTok.startsWith('-')) break
        if (
          (base === 'env' && (wTok === '-u' || wTok === '-C')) ||
          (base === 'sudo' && (wTok === '-u' || wTok === '-g'))
        ) {
          idx += 2
        } else {
          idx++
        }
      }
      continue
    }
    break
  }

  if (idx >= tokens.length) return false
  const cmdWord = basename(tokens[idx]!.replace(/^\\/, '')).toLowerCase()
  const args = tokens.slice(idx + 1)

  if (cmdWord === 'rm') {
    let hasRecursive = false
    let hasHelpOrVersion = false
    let hasTarget = viaXargs
    let afterDoubleDash = false
    for (const arg of args) {
      if (!afterDoubleDash && arg === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
        if (arg === '--help' || arg === '--version') {
          hasHelpOrVersion = true
        } else if (
          arg === '--recursive' ||
          /^-[A-Za-z]*[rR][A-Za-z]*$/.test(arg)
        ) {
          hasRecursive = true
        }
        continue
      }
      if (arg.length > 0) {
        hasTarget = true
      }
    }
    return hasRecursive && hasTarget && !hasHelpOrVersion
  }

  if (cmdWord === 'find' || cmdWord === 'gfind') {
    let hasDelete = false
    let hasHelpOrVersion = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--help' || arg === '--version') {
        hasHelpOrVersion = true
      } else if (arg === '-delete') {
        hasDelete = true
      } else if (
        (arg === '-exec' ||
          arg === '-execdir' ||
          arg === '-ok' ||
          arg === '-okdir') &&
        i + 1 < args.length
      ) {
        // Check if `-exec rm -rf {} +` is invoked
        const execCmd = basename(args[i + 1]!.replace(/^\\/, '')).toLowerCase()
        if (execCmd === 'rm') {
          const execArgs: string[] = []
          for (let j = i + 2; j < args.length; j++) {
            const ea = args[j]!
            if (ea === ';' || ea === '\\;' || ea === '+') break
            execArgs.push(ea)
          }
          if (
            isBashSegmentRecursiveDelete(`rm ${execArgs.join(' ')}`, depth + 1)
          ) {
            return true
          }
        }
      }
    }
    return hasDelete && !hasHelpOrVersion
  }

  // Inline `sh -c "..."` / `bash -c "..."`
  if (depth < 2 && POSIX_SHELL_INTERPRETERS.has(cmdWord)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (arg === '--') break
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) && i + 1 < args.length) {
        const inlineScript =
          args[i + 1] === '--' && i + 2 < args.length
            ? args[i + 2]!
            : args[i + 1]!
        return splitBashDeleteSegments(inlineScript).some(sub =>
          isBashSegmentRecursiveDelete(sub, depth + 1),
        )
      }
    }
  }

  return false
}

function isPowerShellRecursiveDelete(command: string): boolean {
  const cleaned = stripCommentsAndHeredocs(command)
  const segments = splitBashDeleteSegments(cleaned)
  for (let i = 0; i < segments.length; i++) {
    const tokens = tokenizeSimpleShellSegment(segments[i]!)
    if (tokens.length === 0) continue
    const cmd = tokens[0]!.toLowerCase()
    if (!POWERSHELL_DELETE_COMMANDS.has(cmd)) continue
    const args = tokens.slice(1)
    let hasRecurse = false
    let hasWhatIf = false
    let hasTarget = i > 0 // may receive piped targets
    for (let j = 0; j < args.length; j++) {
      const a = args[j]!
      const lower = a.toLowerCase()
      if (lower === '-whatif' || lower === '-wi') {
        hasWhatIf = true
        continue
      }
      if (lower === '-recurse' || lower === '-r') {
        hasRecurse = true
        continue
      }
      if (
        (lower === '-path' || lower === '-literalpath') &&
        j + 1 < args.length
      ) {
        hasTarget = true
        j++
        continue
      }
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        hasTarget = true
        continue
      }
      if (!a.startsWith('-')) {
        hasTarget = true
      }
    }
    if (hasRecurse && hasTarget && !hasWhatIf) {
      return true
    }
  }
  return false
}

export function isRecursiveDeleteToolCall(
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') {
    return false
  }
  const command = input.command
  if (typeof command !== 'string' || command.trim().length === 0) {
    return false
  }
  if (toolName === 'PowerShell') {
    return isPowerShellRecursiveDelete(command)
  }
  return splitBashDeleteSegments(command).some(seg =>
    isBashSegmentRecursiveDelete(seg),
  )
}
