/**
 * Command wrapping and platform-specific sandbox post-processing:
 * - macOS Seatbelt `process-info*` hardening
 * - Linux/WSL bwrap `--tmpfs` / `--ro-bind` / `--bind` mount-order fix &
 *   `SRT_ALLOW_NESTED_USERNS` env propagation
 * - Windows native `srt-win.exe` argv wrapping, CRT quoting, multi-line
 *   encoding, and preflight NTFS deny application
 */

import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import { SandboxManager as BaseSandboxManager } from '@anthropic-ai/sandbox-runtime'
import { createHash, randomBytes, X509Certificate } from 'crypto'
import {
  constants as fsConstants,
  existsSync,
  readdirSync,
  realpathSync,
} from 'fs'
import {
  access as fsAccess,
  chmod as fsChmod,
  lstat as fsLstat,
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { join as joinPath, win32 as win32Path } from 'path'
import { rootCertificates } from 'tls'
import {
  getAdditionalDirectoriesForClaudeMd,
  getOriginalCwd,
} from '../../../bootstrap/state.js'
import { getCACertificates, withoutBlockedCerts } from '../../caCerts.js'
import { parseAndNormalizePemBundle } from '../../tlsCaCerts.js'
import { getCwd } from '../../cwd.js'
import { logForDebugging } from '../../debug.js'
import { isENOENT } from '../../errors.js'
import { isEnvTruthy } from '../../envUtils.js'
import { getPlatform } from '../../platform.js'
import { wrapMacOsSandboxedCommandWithDeathGuard } from './sessionIsolation.js'
import { getBootstrapSessionHost, HostSlot } from '../../sessionHost.js'
import { getSettings_DEPRECATED } from '../../settings/settings.js'
import { recheckReadDenyAndCredentialMasksBeforeWrap } from '../readDenyRecheck.js'
import {
  promoteDenyLiteralSymlinkTargets,
  recordWrapWriteRoots,
} from '../symlinkedDenyScrub.js'
import {
  areWindowsLocalConnectionsOn,
  ensureDefaultWindowsSandboxNativeProvider,
  getWindowsSandboxNativeProvider,
  isWindowsBackendUnset,
  isWindowsCmdExeSlashS,
  isWindowsCommandLineTooLong,
  resolveWindowsBackendChoice,
  WINDOWS_BACKEND_UNSET_MESSAGE,
  WindowsSandboxError,
  windowsArgvTooLongError,
} from '../windowsSandbox.js'
import {
  ensureAtomicWriteStagingDirs,
  ensureBridgeSpawnRootDirForWrap,
} from '../wrapPreflight.js'
import {
  convertToSandboxRuntimeConfig,
  resolveTrustedSandboxSettings,
} from './configConversion.js'
import {
  MACOS_SYSTEM_CA_BUNDLE_PATH,
  MACOS_SYSTEM_GITCONFIG_PATH,
  SANDBOX_COMMAND_CA_SAFE_PATH_RE,
  SRT_ALLOW_NESTED_USERNS_ENV,
} from './constants.js'
import { isSandboxingEnabled } from './diagnostics.js'
import { snapshotGitDirBeforeSandboxWrap } from './gitDirGuard.js'
import { hasMultipleStartedSandboxHosts } from './hostState.js'
import { ensureInitializedForWrap } from './lifecycle.js'
import {
  ensureUpdaterStagingDir,
  precreateMissingLinuxAddDirs,
  resolveEffectiveSandboxBwrapPath,
  resolveSandboxFilesystemDisabled,
} from './pathPolicy.js'

/**
 * Official 2.1.323 #2207: harden macOS Seatbelt profile in the wrapped
 * `sandbox-exec -p '...'` command so `process-info*` is denied by default and
 * only allowed for `(target same-sandbox)` plus `process-info-listpids` when
 * defined — matching official SEA `@285714858` without modifying `node_modules/`.
 */
export function hardenMacOsSeatbeltProcessInfo(wrappedCommand: string): string {
  if (!wrappedCommand.includes('(allow process-info* (target same-sandbox))')) {
    return wrappedCommand
  }
  if (wrappedCommand.includes('(deny process-info*')) {
    return wrappedCommand
  }
  const logTagMatch = /; LogTag: ([^\n'"\\]+)/.exec(wrappedCommand)
  const logTag = logTagMatch?.[1]
  // Inside single-quoted shell-quote arguments, a literal `'` must be escaped as `'\''`.
  const isSingleQuoted =
    wrappedCommand.includes("sandbox-exec -p '") ||
    /sandbox-exec\s+-p\s+'/.test(wrappedCommand)
  // Inside double-quoted (or backslash-escaped) shell-quote arguments (e.g. when a path
  // contains `'`), literal `"` must be escaped as `\"` so it does not close the outer quote.
  const isDoubleQuoted =
    /sandbox-exec\s+-p\s+"/.test(wrappedCommand) ||
    (!isSingleQuoted && wrappedCommand.includes('\\"'))
  const denyLine = logTag
    ? isDoubleQuoted
      ? `(deny process-info* (with message \\"${logTag}\\"))`
      : `(deny process-info* (with message "${logTag}"))`
    : '(deny process-info*)'
  const listPidsLine = isSingleQuoted
    ? "(if (defined? '\\''process-info-listpids) (allow process-info-listpids))"
    : "(if (defined? 'process-info-listpids) (allow process-info-listpids))"
  return wrappedCommand.replace(
    '(allow process-info* (target same-sandbox))',
    `${denyLine}\n(allow process-info* (target same-sandbox))\n${listPidsLine}`,
  )
}

/**
 * Official 2.1.352: inject macOS Seatbelt `(allow network-outbound (remote ip "localhost:<port>"))`
 * rules for each valid port configured in `sandbox.network.allowLocalPorts`.
 */
export function applyMacOsSeatbeltAllowLocalPorts(
  wrappedCommand: string,
  allowLocalPorts: readonly number[] | undefined,
): string {
  if (!allowLocalPorts || allowLocalPorts.length === 0) {
    return wrappedCommand
  }
  const validPorts = Array.from(
    new Set(
      allowLocalPorts.filter(
        p =>
          typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535,
      ),
    ),
  )
  if (validPorts.length === 0 || !wrappedCommand.includes('sandbox-exec')) {
    return wrappedCommand
  }
  const isSingleQuoted = /sandbox-exec\s+-p\s+'/.test(wrappedCommand)
  const isDoubleQuoted =
    /sandbox-exec\s+-p\s+"/.test(wrappedCommand) ||
    (!isSingleQuoted && wrappedCommand.includes('\\"'))
  const q = isDoubleQuoted ? '\\"' : '"'
  const portRules = validPorts
    .map(
      port => `(allow network-outbound (remote ip ${q}localhost:${port}${q}))`,
    )
    .filter(rule => !wrappedCommand.includes(rule))
  if (portRules.length === 0) {
    return wrappedCommand
  }
  const block = portRules.join('\n')
  const anchorRe =
    /\(allow network-outbound \(remote ip \\?"localhost:[^"]+\\?"\)\)/
  const anchorMatch = anchorRe.exec(wrappedCommand)
  if (anchorMatch) {
    return wrappedCommand.replace(anchorMatch[0], `${anchorMatch[0]}\n${block}`)
  }
  if (wrappedCommand.includes('(deny network*)')) {
    return wrappedCommand.replace(
      '(deny network*)',
      `(deny network*)\n${block}`,
    )
  }
  if (wrappedCommand.includes('(allow process-info* (target same-sandbox))')) {
    return wrappedCommand.replace(
      '(allow process-info* (target same-sandbox))',
      `(allow process-info* (target same-sandbox))\n${block}`,
    )
  }
  if (wrappedCommand.includes('(deny default)')) {
    return wrappedCommand.replace('(deny default)', `(deny default)\n${block}`)
  }
  return wrappedCommand
}

/**
 * Official 2.1.346: when `sandbox.allowNewRepositories` is enabled on macOS,
 * relax wildcard `**\/.git/hooks/**` and `**\/.git/config` Seatbelt regex deny
 * rules so `git init` / `git clone` can create new repositories inside the
 * project, while preserving explicit subpath protection for the existing
 * repository's `.git/hooks` and `.git/config`.
 */
function escapeRegexForSeatbeltMatch(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isRuleAnchoredToExistingCwdGitDir(
  trimmedLine: string,
  cwd: string,
): boolean {
  const cleanCwd = cwd.replace(/\/+$/, '')
  if (!cleanCwd) return false
  // Match either regex-escaped cwd (as emitted by Seatbelt profile builders,
  // e.g. `/work/my\.app\+1/\.git/(?:hooks|config)`) or literal cwd followed
  // directly by `/.git/hooks` or `/.git/config` — with NO wildcard segment
  // (`.*`, `[^/]*`) between `cwd` and `.git`.
  const escapedCwdForSeatbelt = escapeRegexForSeatbeltMatch(cleanCwd)
  const doubleEscapedCwd = escapedCwdForSeatbelt.replace(/\\/g, '\\\\')
  const variants = [
    escapeRegexForSeatbeltMatch(doubleEscapedCwd),
    escapeRegexForSeatbeltMatch(escapedCwdForSeatbelt),
    escapeRegexForSeatbeltMatch(cleanCwd),
  ]
  const anchoredPattern = new RegExp(
    `(?:\\^|"|')?(?:${variants.join('|')})\\\\?/\\\\?\\.git\\\\?/(?:hooks|config)\\b`,
  )
  return anchoredPattern.test(trimmedLine)
}

export function applyMacOsSeatbeltAllowNewRepositories(
  wrappedCommand: string,
  allowNewRepositories: boolean | undefined,
  cwd?: string,
): string {
  if (!allowNewRepositories || !wrappedCommand.includes('sandbox-exec')) {
    return wrappedCommand
  }
  const lines = wrappedCommand.split('\n')
  const filtered = lines.filter(line => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('(deny file-write')) return true
    if (!trimmed.includes('(regex ')) return true
    const isWildcardGitHooksOrConfig =
      /\\?\.git\/(?:hooks|config)\b/.test(trimmed) &&
      (trimmed.includes('.*') || trimmed.includes('[^/]*'))
    if (!isWildcardGitHooksOrConfig) return true
    // Never remove a rule anchored directly to the existing project's `<cwd>/.git/{hooks,config}`
    if (cwd && isRuleAnchoredToExistingCwdGitDir(trimmed, cwd)) return true
    return false
  })
  return filtered.join('\n')
}

/**
 * Official 2.1.346: ensure Linux/WSL wrapped commands invoke the pinned system
 * or managed `bwrap` path rather than a bare `bwrap` resolved via untrusted PATH.
 * Uses tokenizer-based command-word matching so quoted arguments or inner user
 * commands containing the word `bwrap` are never rewritten.
 */
export function applyLinuxPinnedSandboxBwrapPath(
  wrappedCommand: string,
  bwrapPath: string | undefined,
): string {
  if (!bwrapPath || !bwrapPath.startsWith('/')) {
    return wrappedCommand
  }
  const quotedBwrap = /[\s'"\\$`]/.test(bwrapPath)
    ? `'${bwrapPath.replace(/'/g, "'\\''")}'`
    : bwrapPath
  const tokens = tokenizeShellCommandPreservingRaw(wrappedCommand)
  if (tokens.length === 0) return wrappedCommand

  // Walk leading command-position tokens (skipping leading `VAR=value` assignments,
  // `env` / `exec` wrappers, and shell command separators) until we find the
  // bwrap invocation token. Stop once we reach `-c` (inner command body).
  let replaced = false
  let expectCommand = true
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (!expectCommand) {
      if (
        tok.raw === '&&' ||
        tok.raw === '||' ||
        tok.raw === ';' ||
        tok.raw === '|'
      ) {
        expectCommand = true
      }
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      continue
    }
    if (
      tok.value === 'env' ||
      tok.value === 'exec' ||
      tok.value === 'command'
    ) {
      continue
    }
    if (tok.value === 'bwrap' && tok.raw === 'bwrap') {
      tok.raw = quotedBwrap
      replaced = true
      break
    }
    // First non-wrapper command word reached and it is not bare `bwrap`
    expectCommand = false
  }
  if (!replaced) return wrappedCommand
  return tokens.map(t => t.sep + t.raw).join('')
}

/**
 * Tokenize a POSIX shell command string preserving original token slices so
 * we can inspect and reorder bwrap mount flags without altering shell quoting.
 */
function tokenizeShellCommandPreservingRaw(
  cmd: string,
): Array<{ raw: string; value: string; sep: string }> {
  const tokens: Array<{ raw: string; value: string; sep: string }> = []
  let i = 0
  const n = cmd.length
  while (i < n) {
    const sepStart = i
    while (i < n && /\s/.test(cmd[i]!)) i++
    const sep = cmd.slice(sepStart, i)
    if (i >= n) break
    const rawStart = i
    let value = ''
    while (i < n && !/\s/.test(cmd[i]!)) {
      const ch = cmd[i]!
      if (ch === "'") {
        i++
        while (i < n && cmd[i] !== "'") {
          value += cmd[i++]
        }
        if (i < n) i++
      } else if (ch === '"') {
        i++
        while (i < n && cmd[i] !== '"') {
          if (cmd[i] === '\\' && i + 1 < n) {
            i++
            value += cmd[i++]
          } else {
            value += cmd[i++]
          }
        }
        if (i < n) i++
      } else if (ch === '\\' && i + 1 < n) {
        i++
        value += cmd[i++]
      } else {
        value += cmd[i++]
      }
    }
    tokens.push({ raw: cmd.slice(rawStart, i), value, sep })
  }
  return tokens
}

function isSameOrChildPath(parent: string, child: string): boolean {
  const normParent = parent === '/' ? '/' : parent.replace(/\/+$/, '')
  const normChild = child === '/' ? '/' : child.replace(/\/+$/, '')
  if (normParent === normChild) return true
  const prefix = normParent === '/' ? '/' : `${normParent}/`
  return normChild.startsWith(prefix)
}

function tryCanonicalPath(p: string): string {
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- wrap post-process
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * Official 2.1.325 #2340 (SEA `gj`):
 * Fix Linux/WSL `bwrap: Can't create file` when the working directory (an
 * allowed write path) is below an `allowRead` folder inside a `denyRead`
 * (such as under a symlinked home directory).
 *
 * `@anthropic-ai/sandbox-runtime@0.0.73` emits `--bind <writePath>` BEFORE
 * `--ro-bind <allowRead>` right after `--tmpfs <denyDir>`, so an `allowRead`
 * ancestor overwrites the writable child mount read-only and subsequent
 * `--ro-bind /dev/null <stub>` mounts fail with `Can't create file`.
 *
 * Reordering each `--tmpfs` restore block to emit `--ro-bind` restore mounts
 * BEFORE `--bind` restore mounts (matching 2.1.325 `gj()`) keeps the child
 * write path writable on top of the read-only `allowRead` ancestor.
 */
export function fixLinuxBwrapAllowReadMountOrder(
  wrappedCommand: string,
): string {
  if (!wrappedCommand.includes('--tmpfs')) {
    return wrappedCommand
  }
  const tokens = tokenizeShellCommandPreservingRaw(wrappedCommand)
  let changed = false

  let idx = 0
  while (idx < tokens.length) {
    if (tokens[idx]?.value === '--tmpfs' && idx + 1 < tokens.length) {
      const denyDir = tokens[idx + 1]!.value
      const denyDirReal = tryCanonicalPath(denyDir)
      const blockStart = idx + 2
      let cursor = blockStart
      const roRestoreMounts: Array<typeof tokens> = []
      const rwRestoreMounts: Array<typeof tokens> = []
      const rwRestorePaths: Array<{ raw: string; real: string }> = []

      while (cursor + 2 < tokens.length) {
        const flag = tokens[cursor]!.value
        if (flag !== '--bind' && flag !== '--ro-bind') break
        const src = tokens[cursor + 1]!.value
        const dst = tokens[cursor + 2]!.value
        // Stop if this is a /dev/null file mask or sentinel bind (src !== dst)
        if (src === '/dev/null' || src !== dst) break
        const dstReal = tryCanonicalPath(dst)
        const underDeny =
          isSameOrChildPath(denyDir, dst) ||
          isSameOrChildPath(denyDirReal, dstReal)
        if (!underDeny) break
        const group = tokens.slice(cursor, cursor + 3)
        if (flag === '--ro-bind') {
          // Only treat a `--ro-bind` as an `allowRead` restore mount if it is NOT
          // the same path as or a child of any already-collected `--bind` mount.
          // A `--ro-bind` at or below a writable `--bind` (e.g. `.git/hooks`,
          // `.claude/settings.json`) is a `denyWrite` protection and MUST stay
          // after `--bind` — stop scanning the block immediately.
          const isDenyWriteUnderRw = rwRestorePaths.some(
            rw =>
              isSameOrChildPath(rw.raw, dst) ||
              isSameOrChildPath(rw.real, dstReal),
          )
          if (isDenyWriteUnderRw) break
          roRestoreMounts.push(group)
        } else {
          rwRestoreMounts.push(group)
          rwRestorePaths.push({ raw: dst, real: dstReal })
        }
        cursor += 3
      }

      if (roRestoreMounts.length > 0 && rwRestoreMounts.length > 0) {
        // Check if any --bind appeared before a --ro-bind in the original order
        let seenBind = false
        let needsReorder = false
        for (let k = blockStart; k < cursor; k += 3) {
          if (tokens[k]!.value === '--bind') {
            seenBind = true
          } else if (tokens[k]!.value === '--ro-bind' && seenBind) {
            needsReorder = true
            break
          }
        }
        if (needsReorder) {
          // Emit --ro-bind restore mounts first (shallow-first), then --bind restore mounts
          const reordered = [...roRestoreMounts, ...rwRestoreMounts].flat()
          // Preserve original leading separators for each slot
          const originalSeps = tokens
            .slice(blockStart, cursor)
            .map(t => t.sep || ' ')
          for (let k = 0; k < reordered.length; k++) {
            tokens[blockStart + k] = {
              ...reordered[k]!,
              sep: originalSeps[k] ?? ' ',
            }
          }
          changed = true
        }
      }
      idx = cursor
    } else {
      idx++
    }
  }

  if (!changed) return wrappedCommand
  return tokens.map(t => `${t.sep}${t.raw}`).join('')
}

/**
 * Official 2.1.328 `Gq(e)` (`chunk@290312616.js@740798, 757066`):
 * Propagate `SRT_ALLOW_NESTED_USERNS=0|1` on Linux/WSL wrapped sandbox commands
 * so seccomp filters receive the official default-deny signal even when running
 * `@anthropic-ai/sandbox-runtime@0.0.73`.
 */
export function applyLinuxNestedUsernsEnv(
  wrappedCommand: string,
  allowNestedUserNamespaces: boolean,
): string {
  const value = allowNestedUserNamespaces ? '1' : '0'
  const assignment = `${SRT_ALLOW_NESTED_USERNS_ENV}=${value}`
  if (wrappedCommand.includes(`${SRT_ALLOW_NESTED_USERNS_ENV}=`)) {
    return wrappedCommand.replace(/SRT_ALLOW_NESTED_USERNS=[01]/g, assignment)
  }
  if (/(?:^|\s)(?:\S*\/)?bwrap\s/.test(wrappedCommand)) {
    const withSetenv = wrappedCommand.includes(' -- ')
      ? wrappedCommand.replace(
          ' -- ',
          ` --setenv ${SRT_ALLOW_NESTED_USERNS_ENV} ${value} -- `,
        )
      : wrappedCommand
    return `${assignment} ${withSetenv}`
  }
  return `${assignment} ${wrappedCommand}`
}

function quoteWindowsCommandArg(arg: string): string {
  if (arg.length === 0) {
    return '""'
  }
  if (!/[\s"]/.test(arg)) {
    return arg
  }
  let out = '"'
  let pendingBackslashes = 0
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]
    if (ch === '\\') {
      pendingBackslashes++
    } else if (ch === '"') {
      out += '\\'.repeat(pendingBackslashes * 2 + 1) + '"'
      pendingBackslashes = 0
    } else {
      if (pendingBackslashes > 0) {
        out += '\\'.repeat(pendingBackslashes)
        pendingBackslashes = 0
      }
      out += ch
    }
  }
  if (pendingBackslashes > 0) {
    out += '\\'.repeat(pendingBackslashes * 2)
  }
  out += '"'
  return out
}

// cmd.exe /s /c strips only the outer quote pair and does not unescape MSVCRT `\"`.
function formatWindowsWrappedCommandLine(argv: readonly string[]): string {
  const dashDashIdx = argv.indexOf('--')
  const cmdStart = dashDashIdx >= 0 ? dashDashIdx + 1 : 0
  if (
    cmdStart < argv.length &&
    isWindowsCmdExeSlashS(argv[cmdStart]!, argv.slice(cmdStart + 1))
  ) {
    const prefix = argv.slice(0, -1).map(quoteWindowsCommandArg)
    const cmdPayload = argv[argv.length - 1]!
    return [...prefix, `"${cmdPayload}"`].join(' ')
  }
  return argv.map(quoteWindowsCommandArg).join(' ')
}

function prepareWindowsRuntimeExecCall(
  command: string,
  binShell: string | undefined,
  customConfig: Partial<SandboxRuntimeConfig> | undefined,
  effectiveCustomConfig: Partial<SandboxRuntimeConfig> | undefined,
): {
  command: string
  binShell: string | { exe: string; args: string[] } | undefined
  customConfig: Partial<SandboxRuntimeConfig> | undefined
} {
  let execCommand = command
  let execBinShell: string | { exe: string; args: string[] } | undefined =
    binShell
  if (/[\r\n]/.test(command)) {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const defaultPsExe = win32Path.join(
      systemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )
    if (binShell === undefined) {
      execCommand = Buffer.from(command, 'utf16le').toString('base64')
      execBinShell = {
        exe: defaultPsExe,
        args: ['-NoProfile', '-NonInteractive', '-EncodedCommand'],
      }
    } else {
      const lowerShell = binShell.toLowerCase()
      if (lowerShell.endsWith('cmd.exe') || lowerShell === 'cmd') {
        throw new WindowsSandboxError(
          'wrap_unsupported',
          'Multi-line commands cannot be passed to cmd.exe under Windows sandbox (CR/LF rejected by srt-win); use PowerShell or bash.',
          'exec',
        )
      }
      if (lowerShell.includes('pwsh') || lowerShell.includes('powershell')) {
        const psExe = win32Path.isAbsolute(binShell)
          ? binShell
          : lowerShell.startsWith('pwsh')
            ? win32Path.join(
                process.env.ProgramFiles ?? 'C:\\Program Files',
                'PowerShell',
                '7',
                'pwsh.exe',
              )
            : defaultPsExe
        execCommand = Buffer.from(command, 'utf16le').toString('base64')
        execBinShell = {
          exe: psExe,
          args: ['-NoProfile', '-NonInteractive', '-EncodedCommand'],
        }
      } else {
        const encoded = Buffer.from(command, 'utf8').toString('base64')
        execCommand = `eval "$(printf '%s' '${encoded}' | base64 -d)"`
      }
    }
  }

  let execCustomConfig = effectiveCustomConfig
  if (
    customConfig?.filesystem?.allowRead === undefined &&
    customConfig?.filesystem?.allowWrite === undefined &&
    effectiveCustomConfig?.filesystem
  ) {
    const {
      allowRead: _allowRead,
      allowWrite: _allowWrite,
      ...restFs
    } = effectiveCustomConfig.filesystem
    execCustomConfig = {
      ...effectiveCustomConfig,
      filesystem: restFs as SandboxRuntimeConfig['filesystem'],
    }
  }
  return {
    command: execCommand,
    binShell: execBinShell,
    customConfig: execCustomConfig,
  }
}

function buildWindowsNativeWrapArgv(
  command: string,
  binShell?: string,
  cwd?: string,
): { argv: string[]; env: NodeJS.ProcessEnv } {
  const provider =
    getWindowsSandboxNativeProvider() ??
    ensureDefaultWindowsSandboxNativeProvider()
  if (!provider) {
    throw new WindowsSandboxError(
      'wrap_unsupported',
      'Windows sandbox wrapping requires a registered Windows native provider (srt-win.exe); use SandboxManager.wrapWithSandboxArgv() or SandboxManager.spawnSandboxedOnWindows().',
      'run',
    )
  }
  const spec = provider.srtWinCommand ?? {
    exe: 'srt-win.exe',
    prependArgs: [],
  }
  const args: string[] = [...spec.prependArgs, 'run']
  if (cwd) {
    args.push('--cwd', cwd)
  }
  const proxyPort = BaseSandboxManager.getProxyPort?.()
  if (typeof proxyPort === 'number' && proxyPort >= 1024) {
    args.push('--proxy-port', String(proxyPort))
  } else {
    // R1-C2: when no proxy port is active for this command, pass --no-net so
    // srt-win strips proxy env vars without requiring WFP proxy-range filter
    // uninstall on normally installed machines.
    args.push('--no-net')
  }
  if (!areWindowsLocalConnectionsOn()) {
    args.push('--no-allow-loopback')
  }
  const hasNewline = /[\r\n]/.test(command)
  let shellExe = binShell ?? 'cmd.exe'
  let lowerShell = shellExe.toLowerCase()
  const isCmdShell = lowerShell.endsWith('cmd.exe') || lowerShell === 'cmd'
  if (isCmdShell && hasNewline) {
    if (binShell === undefined) {
      shellExe = 'powershell.exe'
      lowerShell = 'powershell.exe'
    } else {
      throw new WindowsSandboxError(
        'wrap_unsupported',
        'Multi-line commands cannot be passed to cmd.exe under Windows sandbox (CR/LF rejected by srt-win); use PowerShell or bash.',
        'run',
      )
    }
  }
  const isPowerShell =
    lowerShell.includes('pwsh') || lowerShell.includes('powershell')
  let shellArgs: string[]
  if (lowerShell.endsWith('cmd.exe') || lowerShell === 'cmd') {
    shellArgs = ['/d', '/s', '/c', command]
  } else if (isPowerShell) {
    if (hasNewline) {
      // E5-P1-2: Encode multi-line PowerShell scripts via UTF-16LE base64
      // -EncodedCommand so CR/LF never triggers srt-win security.rs:349 rejection.
      const encoded = Buffer.from(command, 'utf16le').toString('base64')
      shellArgs = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
    } else {
      shellArgs = ['-NoProfile', '-NonInteractive', '-Command', command]
    }
  } else if (hasNewline) {
    // E5-P1-2: Encode multi-line bash/sh scripts via single-line base64 eval
    // so CR/LF never triggers srt-win security.rs:349 rejection.
    const encoded = Buffer.from(command, 'utf8').toString('base64')
    shellArgs = ['-c', `eval "$(printf '%s' '${encoded}' | base64 -d)"`]
  } else {
    shellArgs = ['-c', command]
  }
  args.push('--', shellExe, ...shellArgs)
  if (isWindowsCommandLineTooLong(spec.exe, args)) {
    throw windowsArgvTooLongError()
  }
  return {
    argv: [spec.exe, ...args],
    env: { ...process.env },
  }
}

export type WindowsDeniesConfigInput = {
  denyRead?: readonly string[]
  denyWrite?: readonly string[]
  allowWrite?: readonly string[]
}

export type WindowsDeniesConfigNormalized = {
  denyRead: string[]
  denyWrite: string[]
  allowWrite: string[]
  warnings?: string[]
  fallbackDenyRead?: string[]
  fallbackDenyWrite?: string[]
}

const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/
const WIN_DRIVE_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]?$/
const TRAILING_DIR_GLOB_RE = /[\\/]\*\*?$/

function hasAsciiControlChar(p: string): boolean {
  for (let i = 0; i < p.length; i++) {
    const code = p.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

function isWindowsDriveRootedPath(p: string): boolean {
  return WIN_DRIVE_ROOT_RE.test(p)
}

function isUncOrDeviceNamespacePath(p: string): boolean {
  const norm = p.replace(/\//g, '\\')
  return norm.startsWith('\\\\') || norm.startsWith('\\??\\')
}

function isPosixRootOnlyPath(p: string): boolean {
  return (
    (p.startsWith('/') && !p.startsWith('//')) ||
    (p.startsWith('\\') && !p.startsWith('\\\\'))
  )
}

function hasGlobWildcard(p: string): boolean {
  return p.includes('*') || p.includes('?')
}

function isSafeSrtWinAbsolutePath(p: string): boolean {
  if (!p || hasAsciiControlChar(p)) return false
  if (isUncOrDeviceNamespacePath(p)) return false
  if (!isWindowsDriveRootedPath(p)) return false
  if (hasGlobWildcard(p)) return false
  if (p.slice(2).includes(':')) return false
  const segments = p.replace(/\//g, '\\').split('\\')
  if (segments.some(seg => seg === '..')) return false
  return true
}

function globPatternToRegExp(glob: string): RegExp {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  out += '$'
  return new RegExp(out, 'i')
}

function extractSafeStaticWildcardPrefix(
  expandedGlob: string,
  winHome: string | undefined,
): string | null {
  if (!isWindowsDriveRootedPath(expandedGlob)) return null
  const segments = expandedGlob.replace(/\//g, '\\').split('\\')
  const staticSegments: string[] = []
  for (const seg of segments) {
    if (hasGlobWildcard(seg)) break
    if (seg.length === 0 && staticSegments.length > 0) continue
    staticSegments.push(seg)
  }
  // Reject bare drive root (`C:`) so we never deny an entire drive.
  if (staticSegments.length < 2) return null
  let prefix = win32Path.normalize(staticSegments.join('\\'))
  if (prefix.length > 3 && prefix.endsWith('\\')) {
    prefix = prefix.replace(/\\+$/, '')
  }
  if (WIN_DRIVE_ROOT_ONLY_RE.test(prefix)) return null
  if (!isSafeSrtWinAbsolutePath(prefix)) return null
  if (winHome) {
    const normHome = win32Path
      .normalize(winHome)
      .replace(/\\+$/, '')
      .toLowerCase()
    const prefixLower = prefix.toLowerCase()
    // Never deny the entire user profile directory or its ancestor (e.g. `C:\Users`).
    if (prefixLower === normHome || normHome.startsWith(`${prefixLower}\\`)) {
      return null
    }
  }
  return prefix
}

function collectRelativeFilesUnderRoot(
  root: string,
  maxDepth = 6,
  maxEntries = 2000,
): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let visited = 0
  let truncated = false
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > maxDepth) {
      truncated = true
      return
    }
    if (visited >= maxEntries) {
      truncated = true
      return
    }
    let entries: Array<{
      name: string | Buffer
      isSymbolicLink: () => boolean
      isDirectory: () => boolean
      isFile: () => boolean
    }>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= maxEntries) {
        truncated = true
        break
      }
      const name = String(entry.name)
      if (entry.isSymbolicLink()) continue
      visited++
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (entry.isDirectory()) {
        if (name === 'node_modules' || rel === '.git/objects') continue
        if (depth >= maxDepth) {
          truncated = true
          continue
        }
        walk(`${dir}/${name}`, rel, depth + 1)
      } else if (entry.isFile()) {
        files.push(rel)
      }
    }
  }
  walk(root, '', 0)
  return { files, truncated }
}

/**
 * P0-3 & S3: Normalize and filter a sandbox filesystem config before passing it
 * to Windows `srt-win.exe denies` (`EXIT_VALIDATION=3` rejects relative paths
 * like `'.'`, POSIX-root paths like `'/tmp/...'`, and `*`/`?` glob wildcards):
 * - Resolves relative paths (e.g. `'.'`, `'./out'`, `'.git/config'`) against `cwd`.
 * - Filters out POSIX-root-only paths (`'/tmp/...'`, `'/run/...'`) and UNC/device paths.
 * - Normalizes simple trailing directory globs (`C:\foo\**`, `C:\foo\*`) to concrete dirs.
 * - Materializes supported wildcard deny globs (e.g. `**\/.env`, `**\/.env*`) against
 *   concrete files under `cwd` and strips any remaining raw `*`/`?` patterns.
 * - For wildcard deny rules rooted outside `cwd` or hitting walk bounds
 *   (`maxDepth`/`maxEntries`), records explicit warnings and fails closed to
 *   the enclosing non-root/non-home static prefix directory (applied directly
 *   on walk truncation, and promoted into `denyRead`/`denyWrite` when
 *   `failClosedWildcardPrefixFallback` is enabled, as in `wrapWithSandboxArgv`).
 * - Preserves all concrete Windows drive-rooted paths and deduplicates case-insensitively.
 */
export function normalizeWindowsDeniesConfig(
  fs: WindowsDeniesConfigInput | undefined,
  cwd: string,
  options?: {
    existingRelativeFiles?: readonly string[]
    existingRelativeFilesTruncated?: boolean
    homeDir?: string
    maxDepth?: number
    maxEntries?: number
    failClosedWildcardPrefixFallback?: boolean
  },
): WindowsDeniesConfigNormalized {
  const trimmedCwd = cwd.trim()
  const cwdIsWin = isWindowsDriveRootedPath(trimmedCwd)
  const normalizedCwd = cwdIsWin ? win32Path.normalize(trimmedCwd) : trimmedCwd
  const cwdForward = normalizedCwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const cwdForwardLower = cwdForward.toLowerCase()

  const rawHome = options?.homeDir ?? process.env.USERPROFILE ?? homedir()
  const winHome =
    rawHome && isWindowsDriveRootedPath(rawHome)
      ? win32Path.normalize(rawHome)
      : undefined

  let cachedWalk: { files: readonly string[]; truncated: boolean } | undefined
  const getRelativeWalk = (): {
    files: readonly string[]
    truncated: boolean
  } => {
    if (options?.existingRelativeFiles !== undefined) {
      return {
        files: options.existingRelativeFiles,
        truncated: options.existingRelativeFilesTruncated === true,
      }
    }
    if (cachedWalk === undefined) {
      cachedWalk =
        trimmedCwd && existsSync(trimmedCwd)
          ? collectRelativeFilesUnderRoot(
              trimmedCwd,
              options?.maxDepth,
              options?.maxEntries,
            )
          : { files: [], truncated: false }
    }
    return cachedWalk
  }

  const expandHomePrefix = (entry: string): string | null => {
    if (entry === '~') return winHome ?? null
    if (entry.startsWith('~/') || entry.startsWith('~\\')) {
      if (!winHome) return null
      return win32Path.join(winHome, entry.slice(2))
    }
    return entry
  }

  const resolveConcreteWinPath = (entry: string): string | null => {
    const expanded = expandHomePrefix(entry)
    if (expanded === null) return null
    if (isPosixRootOnlyPath(expanded) || isUncOrDeviceNamespacePath(expanded)) {
      return null
    }
    let resolved: string
    if (isWindowsDriveRootedPath(expanded)) {
      resolved = win32Path.normalize(expanded)
    } else if (cwdIsWin) {
      resolved = win32Path.resolve(normalizedCwd, expanded)
    } else {
      return null
    }
    return isSafeSrtWinAbsolutePath(resolved) ? resolved : null
  }

  const dedupePush = (
    target: string[],
    seen: Set<string>,
    candidate: string,
  ) => {
    const key = candidate.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      target.push(candidate)
    }
  }

  const warnings: string[] = []
  const fallbackDenyRead: string[] = []
  const fallbackDenyReadSeen = new Set<string>()
  const fallbackDenyWrite: string[] = []
  const fallbackDenyWriteSeen = new Set<string>()

  const normalizeDenyList = (
    entries: readonly string[] | undefined,
    kind: 'denyRead' | 'denyWrite',
  ): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    const fallbackOut =
      kind === 'denyRead' ? fallbackDenyRead : fallbackDenyWrite
    const fallbackSeen =
      kind === 'denyRead' ? fallbackDenyReadSeen : fallbackDenyWriteSeen

    for (const raw of entries ?? []) {
      const trimmed = raw.trim()
      if (!trimmed || hasAsciiControlChar(trimmed)) continue
      if (isPosixRootOnlyPath(trimmed) || isUncOrDeviceNamespacePath(trimmed)) {
        continue
      }

      if (!hasGlobWildcard(trimmed)) {
        const concrete = resolveConcreteWinPath(trimmed)
        if (concrete) dedupePush(out, seen, concrete)
        continue
      }

      // Simple trailing directory glob (e.g. `C:\Users\alice\.ssh\**` or `.git/*`)
      if (TRAILING_DIR_GLOB_RE.test(trimmed)) {
        const base = trimmed.replace(TRAILING_DIR_GLOB_RE, '')
        if (base && !hasGlobWildcard(base)) {
          const concrete = resolveConcreteWinPath(base)
          if (concrete) dedupePush(out, seen, concrete)
          continue
        }
      }

      // General wildcard glob (e.g. `**/.env`, `**/.env*`, `C:\work\**\*.pem`):
      // materialize concrete matching files under cwd, and fail closed to the
      // enclosing static prefix (or warn explicitly) for outside-cwd globs or
      // walk-bound truncation.
      const expandedGlob = expandHomePrefix(trimmed)
      if (expandedGlob === null) {
        warnings.push(
          `[sandbox] ${kind} wildcard '${trimmed}' could not be expanded (unresolved home directory)`,
        )
        continue
      }

      let relGlob = expandedGlob.replace(/\\/g, '/')
      let rootedOutsideCwd = false
      if (isWindowsDriveRootedPath(expandedGlob)) {
        const lower = relGlob.toLowerCase()
        if (cwdIsWin && lower.startsWith(`${cwdForwardLower}/`)) {
          relGlob = relGlob.slice(cwdForward.length + 1)
        } else {
          rootedOutsideCwd = true
        }
      } else {
        if (!cwdIsWin) {
          warnings.push(
            `[sandbox] ${kind} wildcard '${trimmed}' could not be expanded (cwd is not a Windows drive path)`,
          )
          continue
        }
        relGlob = relGlob.replace(/^\.\//, '')
      }

      if (rootedOutsideCwd) {
        const staticPrefix = extractSafeStaticWildcardPrefix(
          expandedGlob,
          winHome,
        )
        if (staticPrefix) {
          dedupePush(fallbackOut, fallbackSeen, staticPrefix)
          if (options?.failClosedWildcardPrefixFallback) {
            dedupePush(out, seen, staticPrefix)
          }
          warnings.push(
            `[sandbox] ${kind} wildcard '${trimmed}' is rooted outside cwd; failing closed to enclosing prefix '${staticPrefix}'`,
          )
        } else {
          warnings.push(
            `[sandbox] ${kind} wildcard '${trimmed}' is rooted outside cwd with no safe non-root/non-home prefix and cannot be expanded`,
          )
        }
        continue
      }

      if (!relGlob) continue

      const walk = getRelativeWalk()
      const re = globPatternToRegExp(relGlob)
      for (const relFile of walk.files) {
        const cleanRel = relFile.replace(/\\/g, '/').replace(/^\.\//, '')
        if (!cleanRel || !re.test(cleanRel)) continue
        const abs = win32Path.resolve(normalizedCwd, cleanRel)
        if (isSafeSrtWinAbsolutePath(abs)) {
          dedupePush(out, seen, abs)
        }
      }

      if (walk.truncated) {
        const absGlob = isWindowsDriveRootedPath(expandedGlob)
          ? expandedGlob
          : win32Path.join(normalizedCwd, relGlob)
        const staticPrefix = extractSafeStaticWildcardPrefix(absGlob, winHome)
        const prefixForwardLower = staticPrefix
          ?.replace(/\\/g, '/')
          .replace(/\/+$/, '')
          .toLowerCase()
        if (
          staticPrefix &&
          prefixForwardLower &&
          prefixForwardLower.startsWith(`${cwdForwardLower}/`)
        ) {
          dedupePush(out, seen, staticPrefix)
          dedupePush(fallbackOut, fallbackSeen, staticPrefix)
          warnings.push(
            `[sandbox] ${kind} wildcard '${trimmed}' hit walk bounds; failing closed to enclosing prefix '${staticPrefix}'`,
          )
        } else {
          warnings.push(
            `[sandbox] ${kind} wildcard '${trimmed}' hit walk bounds (maxDepth/maxEntries); deeper matches may not be individually denied`,
          )
        }
      }
    }
    return out
  }

  const normalizeAllowList = (
    entries: readonly string[] | undefined,
  ): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of entries ?? []) {
      let trimmed = raw.trim()
      if (!trimmed || hasAsciiControlChar(trimmed)) continue
      if (isPosixRootOnlyPath(trimmed) || isUncOrDeviceNamespacePath(trimmed)) {
        continue
      }
      if (TRAILING_DIR_GLOB_RE.test(trimmed)) {
        trimmed = trimmed.replace(TRAILING_DIR_GLOB_RE, '')
      }
      if (!trimmed || hasGlobWildcard(trimmed)) continue
      const concrete = resolveConcreteWinPath(trimmed)
      if (concrete) dedupePush(out, seen, concrete)
    }
    return out
  }

  const denyRead = normalizeDenyList(fs?.denyRead, 'denyRead')
  const denyWrite = normalizeDenyList(fs?.denyWrite, 'denyWrite')
  const allowWrite = normalizeAllowList(fs?.allowWrite)

  return {
    denyRead,
    denyWrite,
    allowWrite,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(fallbackDenyRead.length > 0 ? { fallbackDenyRead } : {}),
    ...(fallbackDenyWrite.length > 0 ? { fallbackDenyWrite } : {}),
  }
}

export async function wrapWithSandboxArgv(
  command: string,
  binShell?: string,
  customConfig?: Partial<SandboxRuntimeConfig>,
  abortSignal?: AbortSignal,
  cwd?: string,
  wrapOptions?: { keepsSandboxOn?: boolean },
): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }> {
  const plat = getPlatform()
  if (plat === 'windows') {
    if (isWindowsBackendUnset()) {
      throw new WindowsSandboxError(
        'backend_unset',
        WINDOWS_BACKEND_UNSET_MESSAGE,
        'run',
      )
    }
    const effectiveCwd = cwd ?? getCwd()
    let hostScopedConfig: SandboxRuntimeConfig | undefined
    let activeConfigAfterPreflight: SandboxRuntimeConfig | undefined

    // E5-P1-2: Run full sandbox initialization, `.git` snapshot, read-deny /
    // credential-mask recheck, and Windows NTFS `provider.applyDenies(...)`
    // (failing closed on unguarded denies) BEFORE building the wrap argv.
    if (isSandboxingEnabled()) {
      await ensureInitializedForWrap(wrapOptions)
      await ensureBridgeSpawnRootDirForWrap()
      ensureAtomicWriteStagingDirs()
      if (!resolveSandboxFilesystemDisabled()) {
        ensureUpdaterStagingDir()
      }
      const configuredAddDirs = Array.from(
        new Set([
          ...(getSettings_DEPRECATED()?.permissions?.additionalDirectories ??
            []),
          ...getAdditionalDirectoriesForClaudeMd(),
        ]),
      )
      snapshotGitDirBeforeSandboxWrap(getOriginalCwd(), [
        effectiveCwd,
        ...configuredAddDirs,
      ])
      hostScopedConfig =
        customConfig === undefined && hasMultipleStartedSandboxHosts()
          ? convertToSandboxRuntimeConfig(getSettings_DEPRECATED())
          : undefined
      const getActiveConfig = (): SandboxRuntimeConfig | undefined =>
        hostScopedConfig ?? BaseSandboxManager.getConfig?.()
      const updateActiveConfig = (cfg: SandboxRuntimeConfig): void => {
        if (hostScopedConfig !== undefined) {
          hostScopedConfig = cfg
        } else {
          BaseSandboxManager.updateConfig(cfg)
        }
      }
      promoteDenyLiteralSymlinkTargets({
        getConfig: getActiveConfig,
        updateConfig: updateActiveConfig,
      })
      recheckReadDenyAndCredentialMasksBeforeWrap({
        getConfig: getActiveConfig,
        updateConfig: updateActiveConfig,
      })
      activeConfigAfterPreflight = getActiveConfig()
      recordWrapWriteRoots(activeConfigAfterPreflight)
    }

    const effectiveCustomConfig =
      customConfig ??
      hostScopedConfig ??
      (hasMultipleStartedSandboxHosts()
        ? convertToSandboxRuntimeConfig(getSettings_DEPRECATED())
        : undefined)

    const winBackend = resolveWindowsBackendChoice().backend
    const configuredSrtWinPath =
      customConfig?.windows?.srtWin?.path ??
      BaseSandboxManager.getConfig?.()?.windows?.srtWin?.path
    const useRuntimeWindowsExec =
      process.platform === 'win32' &&
      isSandboxingEnabled() &&
      winBackend === 'sandboxuser' &&
      Boolean(configuredSrtWinPath) &&
      typeof BaseSandboxManager.wrapWithSandboxArgv === 'function'

    if (isSandboxingEnabled()) {
      const baseFs =
        activeConfigAfterPreflight?.filesystem ??
        effectiveCustomConfig?.filesystem ??
        convertToSandboxRuntimeConfig(getSettings_DEPRECATED()).filesystem
      const mergedFs = customConfig?.filesystem
        ? { ...baseFs, ...customConfig.filesystem }
        : baseFs
      if (mergedFs?.disabled !== true) {
        const provider =
          getWindowsSandboxNativeProvider() ??
          ensureDefaultWindowsSandboxNativeProvider()
        if (
          provider?.applyDenies &&
          !(useRuntimeWindowsExec && provider.kind === 'srt-win')
        ) {
          // P0-3 & S3: Normalize/filter relative paths, POSIX-only paths, and
          // raw wildcards before invoking srt-win (EXIT_VALIDATION=3), failing
          // closed to enclosing static prefix directories for outside-cwd or
          // walk-truncated wildcard deny rules.
          const normalizedDenies = normalizeWindowsDeniesConfig(
            mergedFs,
            effectiveCwd,
            { failClosedWildcardPrefixFallback: true },
          )
          for (const warning of normalizedDenies.warnings ?? []) {
            logForDebugging(warning, { level: 'warn' })
          }
          // Fail closed: any error applying NTFS denies aborts command wrap.
          await provider.applyDenies({
            denyRead: normalizedDenies.denyRead,
            denyWrite: normalizedDenies.denyWrite,
            allowWrite: normalizedDenies.allowWrite,
          })
        }
      }
    }

    if (useRuntimeWindowsExec) {
      const prepared = prepareWindowsRuntimeExecCall(
        command,
        binShell,
        customConfig,
        effectiveCustomConfig,
      )
      return BaseSandboxManager.wrapWithSandboxArgv(
        prepared.command,
        prepared.binShell,
        prepared.customConfig,
        abortSignal,
        effectiveCwd,
      )
    }
    return buildWindowsNativeWrapArgv(command, binShell, effectiveCwd)
  }
  const wrapped = await wrapWithSandbox(
    command,
    binShell,
    customConfig,
    abortSignal,
    wrapOptions,
  )
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (plat === 'linux' || plat === 'wsl') {
    const customAllowNested = (
      customConfig as { allowNestedUserNamespaces?: boolean } | undefined
    )?.allowNestedUserNamespaces
    const allowNested =
      customAllowNested === false
        ? false
        : resolveTrustedSandboxSettings(getSettings_DEPRECATED())
            .allowNestedUserNamespaces === true
    env[SRT_ALLOW_NESTED_USERNS_ENV] = allowNested ? '1' : '0'
  }
  return {
    argv: [binShell ?? '/bin/sh', '-c', wrapped],
    env,
  }
}

/**
 * Wrap command with sandbox, optionally specifying the shell to use
 */
export async function wrapWithSandbox(
  command: string,
  binShell?: string,
  customConfig?: Partial<SandboxRuntimeConfig>,
  abortSignal?: AbortSignal,
  wrapOptions?: { keepsSandboxOn?: boolean },
): Promise<string> {
  const plat = getPlatform()
  // R3-P0-6: BaseSandboxManager.wrapWithSandbox() throws on Windows because
  // Windows wraps to an argv array rather than a POSIX shell string. Route
  // Windows cleanly through wrapWithSandboxArgv() and CRT-quote the argv.
  if (plat === 'windows') {
    const { argv } = await wrapWithSandboxArgv(
      command,
      binShell,
      customConfig,
      abortSignal,
      getCwd(),
      wrapOptions,
    )
    return formatWindowsWrappedCommandLine(argv)
  }

  let hostScopedConfig: SandboxRuntimeConfig | undefined
  // If sandboxing is enabled, ensure initialization is complete
  if (isSandboxingEnabled()) {
    await ensureInitializedForWrap(wrapOptions)
    // densable wrap: await fN(), pN(), VZ(), FZ(), Ahe()
    await ensureBridgeSpawnRootDirForWrap()
    ensureAtomicWriteStagingDirs()
    if (!resolveSandboxFilesystemDisabled()) {
      ensureUpdaterStagingDir()
    }
    // Official 2.1.326 #302 / #301: collect `--add-dir` / additional working
    // directories, snapshot `.git` across cwd + additionalWorkingDirectories,
    // and pre-create missing Linux/WSL add-dirs before bwrap bind-mounts.
    const configuredAddDirs = Array.from(
      new Set([
        ...(getSettings_DEPRECATED()?.permissions?.additionalDirectories ?? []),
        ...getAdditionalDirectoriesForClaudeMd(),
      ]),
    )
    snapshotGitDirBeforeSandboxWrap(getOriginalCwd(), [
      getCwd(),
      ...configuredAddDirs,
    ])
    if (configuredAddDirs.length > 0) {
      precreateMissingLinuxAddDirs(configuredAddDirs)
    }
    hostScopedConfig =
      customConfig === undefined && hasMultipleStartedSandboxHosts()
        ? convertToSandboxRuntimeConfig(getSettings_DEPRECATED())
        : undefined
    const getActiveConfig = (): SandboxRuntimeConfig | undefined =>
      hostScopedConfig ?? BaseSandboxManager.getConfig?.()
    const updateActiveConfig = (cfg: SandboxRuntimeConfig): void => {
      if (hostScopedConfig !== undefined) {
        hostScopedConfig = cfg
      } else {
        BaseSandboxManager.updateConfig(cfg)
      }
    }
    promoteDenyLiteralSymlinkTargets({
      getConfig: getActiveConfig,
      updateConfig: updateActiveConfig,
    })
    recheckReadDenyAndCredentialMasksBeforeWrap({
      getConfig: getActiveConfig,
      updateConfig: updateActiveConfig,
    })
    recordWrapWriteRoots(getActiveConfig())
  }

  // densable Bou / sandbox-runtime@0.0.70: package wrapWithSandbox itself
  // applies filesystem.disabled precedence (override.filesystem present →
  // override.disabled??false, else session). When disabled, package skips FS
  // mounts while still applying credentials.envVars unset/set (Vzi). No host
  // rewrite of path lists needed.
  const effectiveCustomConfig =
    customConfig ??
    hostScopedConfig ??
    (hasMultipleStartedSandboxHosts()
      ? convertToSandboxRuntimeConfig(getSettings_DEPRECATED())
      : undefined)
  // Official 2.1.334 #441: on macOS, when corporate CAs are trusted via
  // NODE_EXTRA_CA_CERTS or extra PEM certs, prepend the GIT_CONFIG_SYSTEM
  // shell prelude so sandboxed `git` commands trust those CAs automatically.
  let commandToWrap = command
  if (plat === 'macos') {
    try {
      const caFile = await getCachedMacOsSandboxCommandCaFile()
      if (caFile) {
        const prelude = buildSandboxGitCaShellPrelude(caFile)
        if (prelude) {
          commandToWrap = `${prelude}; ${command}`
        }
      }
    } catch {
      // Fail open: CA file generation must never block sandboxed commands.
    }
    // Official 2.1.354 (#86): wrap macOS sandboxed commands with a parent-liveness
    // death guard so sandboxed children terminate cleanly if Claude Code dies.
    if (!isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MACOS_DEATH_GUARD)) {
      commandToWrap = wrapMacOsSandboxedCommandWithDeathGuard(commandToWrap)
    }
  }
  const wrapped = await BaseSandboxManager.wrapWithSandbox(
    commandToWrap,
    binShell,
    effectiveCustomConfig,
    abortSignal,
  )
  // 2.1.323 #2207: Harden macOS Seatbelt profile so `lsof` and similar tools
  // cannot inspect processes outside the sandbox.
  // 2.1.346: Honor sandbox.allowNewRepositories on macOS Seatbelt profile.
  // 2.1.352: Honor sandbox.network.allowLocalPorts on macOS Seatbelt profile.
  if (plat === 'macos') {
    const trusted = resolveTrustedSandboxSettings(getSettings_DEPRECATED())
    const customLocalPorts = (
      customConfig?.network as { allowLocalPorts?: number[] } | undefined
    )?.allowLocalPorts
    const customAllowNewRepos = (
      customConfig as { allowNewRepositories?: boolean } | undefined
    )?.allowNewRepositories
    const hardened = hardenMacOsSeatbeltProcessInfo(wrapped)
    const withLocalPorts = applyMacOsSeatbeltAllowLocalPorts(
      hardened,
      customLocalPorts ?? trusted.network.allowLocalPorts,
    )
    return applyMacOsSeatbeltAllowNewRepositories(
      withLocalPorts,
      customAllowNewRepos ?? trusted.allowNewRepositories,
      getOriginalCwd(),
    )
  }
  // 2.1.325 #2340: Ensure `--ro-bind` allowRead mounts precede `--bind`
  // writePath mounts after `--tmpfs <denyRead>` so bwrap does not fail with
  // `Can't create file` when cwd is below an `allowRead` inside a `denyRead`.
  // 2.1.328 (`chunk@290312616.js@740798, 757066`): propagate default-deny
  // `SRT_ALLOW_NESTED_USERNS=0|1` so Linux/WSL seccomp filters enforce userns policy.
  // 2.1.346: Pin Linux bwrap binary path so untrusted PATH overrides are ignored.
  if (plat === 'linux' || plat === 'wsl') {
    const fixed = fixLinuxBwrapAllowReadMountOrder(wrapped)
    const pinnedBwrap = applyLinuxPinnedSandboxBwrapPath(
      fixed,
      customConfig?.bwrapPath ?? resolveEffectiveSandboxBwrapPath(),
    )
    const customAllowNested = (
      customConfig as { allowNestedUserNamespaces?: boolean } | undefined
    )?.allowNestedUserNamespaces
    const allowNested =
      customAllowNested === false
        ? false
        : resolveTrustedSandboxSettings(getSettings_DEPRECATED())
            .allowNestedUserNamespaces === true
    return applyLinuxNestedUsernsEnv(pinnedBwrap, allowNested)
  }
  return wrapped
}

/**
 * Official 2.1.334 #441 (`cPn` / `mzr` in `chunk-gd6s5pqh.js`):
 * On macOS, when a corporate CA is trusted through the macOS keychain or
 * `NODE_EXTRA_CA_CERTS`, write a merged PEM CA file and a companion gitconfig
 * (`[http] sslCAInfo = ...` + `[include]` preserving system gitconfig) so
 * sandboxed `git` commands trust those corporate CAs without needing
 * `GIT_SSL_CAINFO` to be manually set.
 */
export type SandboxCommandCaFile = {
  path: string
  gitConfigPath: string
  gitConfigIncludes: string[]
  privateCertCount: number
  totalCertCount: number
}

const PEM_CERT_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

function extractPemCertificates(raw: string): string[] {
  const matches = raw.match(PEM_CERT_BLOCK_RE)
  return matches ? matches.map(m => m.trim()) : []
}

function normalizePemFingerprint(pem: string): string {
  return pem.replace(/\s+/g, '')
}

function escapeGitConfigString(value: string): string {
  return value.replace(/[\\"]/g, '\\$&')
}

type MacOsSandboxCaHostCache = {
  writes: WeakMap<readonly string[], Promise<SandboxCommandCaFile | undefined>>
  failureReported: WeakSet<readonly string[]>
}

const macOsSandboxCaHostSlot = new HostSlot<MacOsSandboxCaHostCache>(() => ({
  writes: new WeakMap(),
  failureReported: new WeakSet(),
}))

/**
 * Official 2.1.334 #441 (`cPn` in `chunk-gd6s5pqh.js @1153861`):
 * Cache the macOS sandboxed-git CA + gitconfig bundle per `SessionHost` keyed
 * by `getCACertificates()` identity, verify cached temp files via `lstat` +
 * `uid === process.getuid?.()` before reusing, and rebuild if removed or
 * replaced.
 */
export async function getCachedMacOsSandboxCommandCaFile(opts?: {
  platform?: string
  systemCaPath?: string
  systemGitConfigPath?: string
  outputDir?: string
  getCerts?: () => readonly string[] | undefined
}): Promise<SandboxCommandCaFile | undefined> {
  if ((opts?.platform ?? getPlatform()) !== 'macos') return undefined
  const state = macOsSandboxCaHostSlot.of(getBootstrapSessionHost())
  let certs: readonly string[] | undefined
  let inflight: Promise<SandboxCommandCaFile | undefined> | undefined
  try {
    certs = opts?.getCerts ? opts.getCerts() : getCACertificates()
    if (certs === undefined) return undefined
    inflight = state.writes.get(certs)
    if (inflight !== undefined) {
      const existing = await inflight
      if (existing === undefined) return undefined
      const stats = await Promise.all(
        [existing.path, existing.gitConfigPath].map(filePath =>
          fsLstat(filePath).catch((err: unknown) => {
            if (!isENOENT(err)) throw err
            return undefined
          }),
        ),
      )
      const expectedUid = process.getuid?.()
      if (
        stats.every(
          st =>
            st?.isFile() &&
            (expectedUid === undefined || st.uid === expectedUid),
        )
      ) {
        return existing
      }
      const concurrent = state.writes.get(certs)
      if (concurrent !== undefined && concurrent !== inflight) {
        inflight = concurrent
        return await inflight
      }
    }
    inflight = buildMacOsSandboxCommandCaFile({
      extraCaPemBlocks: certs,
      platform: opts?.platform ?? 'macos',
      systemCaPath: opts?.systemCaPath,
      systemGitConfigPath: opts?.systemGitConfigPath,
      outputDir: opts?.outputDir,
    })
    state.writes.set(certs, inflight)
    return await inflight
  } catch (err) {
    logForDebugging(
      `[sandbox] sandboxed commands get no CA file, so their git trusts what it did without one: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    if (certs !== undefined) {
      if (state.writes.get(certs) === inflight) {
        state.writes.delete(certs)
      }
      if (!state.failureReported.has(certs)) {
        state.failureReported.add(certs)
      }
    }
    return undefined
  }
}

export async function buildMacOsSandboxCommandCaFile(opts: {
  extraCaPemBlocks: readonly string[]
  platform?: string
  systemCaPath?: string
  systemGitConfigPath?: string
  outputDir?: string
  extraBlockedCerts?: {
    certificates?: ReadonlySet<string>
    keys?: ReadonlySet<string>
  }
}): Promise<SandboxCommandCaFile | undefined> {
  const plat = opts.platform ?? getPlatform()
  if (plat !== 'macos') return undefined

  const systemCaPath = opts.systemCaPath ?? MACOS_SYSTEM_CA_BUNDLE_PATH
  const systemGitConfigPath =
    opts.systemGitConfigPath ?? MACOS_SYSTEM_GITCONFIG_PATH

  let systemPemRaw = ''
  try {
    systemPemRaw = await fsReadFile(systemCaPath, 'utf8')
  } catch {
    // system CA bundle absent or unreadable
  }

  const systemFingerprints = new Set(
    extractPemCertificates(systemPemRaw).map(normalizePemFingerprint),
  )
  const nodeRootFingerprints = new Set(
    rootCertificates.map(normalizePemFingerprint),
  )

  const extraBlocks: string[] = [...opts.extraCaPemBlocks]
  const nodeExtraCaPath = process.env.NODE_EXTRA_CA_CERTS?.trim()
  if (nodeExtraCaPath) {
    try {
      const nodeExtraRaw = await fsReadFile(nodeExtraCaPath, 'utf8')
      const normalizedExtra = parseAndNormalizePemBundle(nodeExtraRaw)
      extraBlocks.push(
        normalizedExtra.ok ? normalizedExtra.normalizedPem : nodeExtraRaw,
      )
    } catch {
      // ignore unreadable NODE_EXTRA_CA_CERTS
    }
  }

  const verifiedCerts = new Set<string>()
  const filteredPem =
    withoutBlockedCerts(
      [systemPemRaw, ...extraBlocks].join('\n'),
      "the sandboxed commands' CA file",
      verifiedCerts,
      opts.extraBlockedCerts,
    ) ?? ''

  const seen = new Set<string>()
  const mergedCerts: string[] = []
  let privateCertCount = 0

  for (const cert of extractPemCertificates(filteredPem)) {
    const fp = normalizePemFingerprint(cert)
    const isSystem = systemFingerprints.has(fp)
    if (seen.has(fp) || !(isSystem || verifiedCerts.has(cert))) continue
    seen.add(fp)
    let canonicalCert = cert
    if (!isSystem) {
      try {
        canonicalCert = new X509Certificate(cert).toString().trim()
      } catch {
        const normalized = parseAndNormalizePemBundle(cert)
        if (normalized.ok && normalized.blocks[0]) {
          canonicalCert = normalized.blocks[0]
        }
      }
    }
    mergedCerts.push(canonicalCert)
    if (!isSystem && !nodeRootFingerprints.has(fp)) {
      privateCertCount++
    }
  }

  if (privateCertCount === 0) {
    logForDebugging(
      '[sandbox] Claude Code trusts no private certificate, so sandboxed commands get no CA file',
    )
    return undefined
  }

  const outputDir = opts.outputDir ?? joinPath(tmpdir(), 'claude-sandbox-ca')
  await fsMkdir(outputDir, { recursive: true, mode: 0o700 })
  await fsChmod(outputDir, 0o700).catch(() => {})

  const caBundleContent = `${mergedCerts.join('\n')}\n`
  const caHash = createHash('sha256')
    .update(caBundleContent)
    .digest('hex')
    .slice(0, 16)
  const caPath = joinPath(outputDir, `command-ca-${caHash}.pem`)

  const hasSystemGitConfig = await fsAccess(
    systemGitConfigPath,
    fsConstants.R_OK,
  ).then(
    () => true,
    () => false,
  )
  const gitConfigIncludes = hasSystemGitConfig ? [systemGitConfigPath] : []
  const includePaths = [
    '%(prefix)/share/git-core/gitconfig',
    ...gitConfigIncludes,
    '%(prefix)/etc/gitconfig',
    '%(prefix)/../../../Cellar/git/../../etc/gitconfig',
  ]
  const gitConfigContent = [
    '[http]',
    `\tsslCAInfo = "${escapeGitConfigString(caPath)}"`,
    '[include]',
    ...includePaths.map(p => `\tpath = "${escapeGitConfigString(p)}"`),
    '',
  ].join('\n')
  const gitHash = createHash('sha256')
    .update(gitConfigContent)
    .digest('hex')
    .slice(0, 16)
  const gitConfigPath = joinPath(outputDir, `command-git-${gitHash}.gitconfig`)

  const writeAtomicPrivateFile = async (
    targetPath: string,
    content: string,
  ): Promise<void> => {
    const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
      await fsWriteFile(tmpPath, content, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await fsChmod(tmpPath, 0o600).catch(() => {})
      await fsRename(tmpPath, targetPath)
    } catch (err) {
      await fsUnlink(tmpPath).catch(() => {})
      throw err
    }
  }

  try {
    await writeAtomicPrivateFile(caPath, caBundleContent)
    await writeAtomicPrivateFile(gitConfigPath, gitConfigContent)
  } catch (err) {
    await Promise.all([
      fsUnlink(caPath).catch(() => {}),
      fsUnlink(gitConfigPath).catch(() => {}),
    ])
    throw err
  }

  return {
    path: caPath,
    gitConfigPath,
    gitConfigIncludes,
    privateCertCount,
    totalCertCount: mergedCerts.length,
  }
}

/**
 * Official 2.1.334 #441 (`chunk-gd6s5pqh.js @5345286`):
 * Build the POSIX shell prelude that exports `GIT_CONFIG_SYSTEM` pointing to
 * the merged corporate CA gitconfig when neither `GIT_SSL_CAINFO`,
 * `GIT_CONFIG_SYSTEM`, nor `GIT_CONFIG_NOSYSTEM` is already set by the user.
 */
export function buildSandboxGitCaShellPrelude(
  commandCaFile: Pick<
    SandboxCommandCaFile,
    'path' | 'gitConfigPath' | 'gitConfigIncludes'
  >,
): string | null {
  const { path: caPath, gitConfigPath, gitConfigIncludes } = commandCaFile
  const checkPaths = [gitConfigPath, ...gitConfigIncludes]
  if (
    ![caPath, ...checkPaths].every(p => SANDBOX_COMMAND_CA_SAFE_PATH_RE.test(p))
  ) {
    logForDebugging(
      `[sandbox] the shell would take a path apart, so this command's git is not told of the CA file: ${[caPath, ...checkPaths].join(', ')}`,
      { level: 'warn' },
    )
    return null
  }
  const readableChecks = checkPaths.map(p => `[ ! -r ${p} ] || `).join('')
  return `if [ -O ${caPath} ] && [ -r ${caPath} ]; then [ -n "\${GIT_SSL_CAINFO+x}\${GIT_CONFIG_SYSTEM+x}\${GIT_CONFIG_NOSYSTEM+x}" ] || [ ! -O ${gitConfigPath} ] || ${readableChecks}export GIT_CONFIG_SYSTEM=${gitConfigPath}; :; fi`
}
