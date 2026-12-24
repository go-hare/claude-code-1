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
import { basename, isAbsolute, join, normalize, resolve } from 'path'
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
  '-O',
  '-I',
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
  '-v',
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
 * Common non-script project/data filenames (2.1.348 fix: avoid false positives
 * when a hook mentions files like `package.json` rather than executing them).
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
  'readme.md',
  'changelog.md',
  'license',
  'license.md',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
])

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
  const baseName = basename(substituted).toLowerCase()
  if (NON_SCRIPT_DATA_FILENAMES.has(baseName)) return null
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
      // Handle `bun run <script>` or `deno run [flags] <script>`
      if (
        (headBase === 'bun' || headBase === 'deno') &&
        tokens[argIdx] === 'run'
      ) {
        argIdx++
      }
      let sawInlineCode = false
      while (argIdx < tokens.length) {
        const arg = tokens[argIdx]!
        if (arg === '--') {
          argIdx++
          break
        }
        if (INTERPRETER_INLINE_CODE_FLAGS.has(arg)) {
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
        if (
          (headBase === 'awk' ||
            headBase === 'gawk' ||
            headBase === 'mawk' ||
            headBase === 'nawk') &&
          (arg === '-f' || arg === '--file') &&
          argIdx + 1 < tokens.length
        ) {
          addCandidate(tokens[argIdx + 1]!)
          sawInlineCode = true
          break
        }
        if (arg.startsWith('-')) {
          if (INTERPRETER_VALUE_FLAGS.has(arg)) {
            argIdx += 2
          } else {
            argIdx++
          }
          continue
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
 * Official 2.1.352: detect whether a tool call performs a recursive delete
 * (e.g. `rm -r`/`rm -rf`/`rm --recursive`, `find ... -delete`, PowerShell
 * `Remove-Item ... -Recurse`). Used in auto mode so a recursive delete flagged
 * by the safety classifier is blocked even when an `ask` rule covers it.
 */
const RECURSIVE_RM_SEGMENT_RE =
  /(?:^|\s)(?:\/[^\s]*\/)?rm\s+(?:[^\n;|&]*\s)?(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(?:\s|$)/
const FIND_DELETE_SEGMENT_RE =
  /(?:^|\s)(?:\/[^\s]*\/)?g?find\s+[^\n;|&]*\s-delete(?:\s|$)/
const POWERSHELL_RECURSE_DELETE_RE =
  /\b(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b[^\n;|&]*(?:-Recurse|-r\b)/i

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
    return POWERSHELL_RECURSE_DELETE_RE.test(command)
  }
  return (
    RECURSIVE_RM_SEGMENT_RE.test(command) ||
    FIND_DELETE_SEGMENT_RE.test(command)
  )
}
