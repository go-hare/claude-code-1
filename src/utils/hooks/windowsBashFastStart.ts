/**
 * Official 2.1.333 (#305) Windows Git Bash fast-start optimizations:
 * - `withoutGitBashLauncher` (chunk-afx0v5ws.js): bypasses Git for Windows'
 *   `bin\bash.exe` launcher wrapper in favor of `usr\bin\bash.exe` once a
 *   background equivalence probe confirms identical environment + git output.
 * - `withoutOuterShell` (chunk-fdaj5xfn.js): invokes simple `bash <script> ...`
 *   hooks directly via `usr\bin\bash.exe` argv without an outer `bash -c`
 *   wrapper once a background equivalence probe passes.
 */

import { createHash } from 'crypto'
import { readdir, stat } from 'fs/promises'
import { win32 as win32Path } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { HostSlot } from '../sessionHost.js'
import { getSettingsForSource } from '../settings/settings.js'
import { windowsPathToPosixPath } from '../windowsPaths.js'

export const GIT_BASH_DIRECT_FLAG = 'tengu_groovy_crane'
export const HOOK_WITHOUT_OUTER_SHELL_FLAG = 'tengu_rosy_lighthouse'

const MSYSTEM_BY_FOLDER = new Map<string, string>([
  ['mingw64', 'MINGW64'],
  ['ucrt64', 'UCRT64'],
  ['clangarm64', 'CLANGARM64'],
  ['mingw32', 'MINGW32'],
])

const RELEVANT_ENV_KEY_RE =
  /^(EXEPATH|HOME|HOMEDRIVE|HOMEPATH|MSYS|MSYSTEM|PATH|PLINK_PROTOCOL|USERPROFILE)$/

const LAUNCHER_PROBE_CMD =
  '\\builtin set -o pipefail; { \\builtin export -p; \\builtin echo "$0 $BASH $-"; \\command git --version; } | /usr/bin/cat'

const MAX_PATH_LENGTH = 30_000
const CACHE_TTL_MS = 600_000
const PROBE_DELAY_MS = 2_000
const PROBE_TIMEOUT_MS = 10_000
const MAX_LAUNCHER_CACHE_ENTRIES = 8

type GitBashInstall = {
  folder: string
  stamp: string
}

type GitBashCheckEntry = {
  at: number
  install: GitBashInstall | undefined
}

export const gitBashChecks = new HostSlot<Map<string, GitBashCheckEntry>>(
  () => new Map(),
)

function delayUnref(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function buildDirectBashConfig(
  gitRoot: string,
  folder: string,
  env: NodeJS.ProcessEnv,
  keyCasing: Map<string, string>,
  homeDir: string,
): { shell: string; env: NodeJS.ProcessEnv } {
  const pathKey = keyCasing.get('PATH') ?? 'PATH'
  return {
    shell: win32Path.join(gitRoot, 'usr', 'bin', 'bash.exe'),
    env: {
      ...env,
      [keyCasing.get('MSYSTEM') ?? 'MSYSTEM']: MSYSTEM_BY_FOLDER.get(folder),
      [keyCasing.get('EXEPATH') ?? 'EXEPATH']: win32Path.join(gitRoot, 'bin'),
      ...(!keyCasing.has('PLINK_PROTOCOL') && { PLINK_PROTOCOL: 'ssh' }),
      ...(!keyCasing.has('HOME') && { HOME: homeDir }),
      [pathKey]: [
        win32Path.join(gitRoot, folder, 'bin'),
        win32Path.join(gitRoot, 'usr', 'bin'),
        win32Path.join(homeDir, 'bin'),
        env[pathKey],
      ].join(win32Path.delimiter),
    },
  }
}

async function computeInstallStamp(
  gitRoot: string,
  folder: string,
): Promise<string | undefined> {
  try {
    const stats = await Promise.all(
      [
        gitRoot,
        win32Path.join(gitRoot, 'bin', 'bash.exe'),
        win32Path.join(gitRoot, folder, 'bin', 'git.exe'),
      ].map(p => stat(p)),
    )
    return stats.map(s => [s.ino, s.size, s.mtimeMs]).join()
  } catch {
    return undefined
  }
}

async function probeGitBashDirect(
  gitRoot: string,
  launcher: { shell: string; env: NodeJS.ProcessEnv },
  keyCasing: Map<string, string>,
  homeDir: string,
): Promise<GitBashInstall | undefined> {
  await delayUnref(PROBE_DELAY_MS)
  const folders = (await readdir(gitRoot).catch(() => [] as string[]))
    .map(name => name.toLowerCase())
    .filter(name => MSYSTEM_BY_FOLDER.has(name))
  const [folder, ...extra] = folders
  const stamp =
    folder !== undefined
      ? await computeInstallStamp(gitRoot, folder)
      : undefined
  if (folder === undefined || stamp === undefined || extra.length > 0) {
    return undefined
  }
  const outputs: string[] = []
  for (const target of [
    launcher,
    buildDirectBashConfig(gitRoot, folder, launcher.env, keyCasing, homeDir),
  ]) {
    const res = await execFileNoThrowWithCwd(
      target.shell,
      ['-c', LAUNCHER_PROBE_CMD],
      {
        cwd: gitRoot,
        env: target.env,
        timeout: PROBE_TIMEOUT_MS,
      },
    )
    if (res.code !== 0 || res.stdout === '') {
      return undefined
    }
    outputs.push(res.stdout)
  }
  if (outputs[0] !== outputs[1]) {
    return undefined
  }
  return { folder, stamp }
}

export async function withoutGitBashLauncher(
  host: object,
  target: { shell: string; env: NodeJS.ProcessEnv },
): Promise<{ shell: string; env: NodeJS.ProcessEnv }> {
  const gitRoot = /^([A-Za-z]:\\.+)\\bin\\bash\.exe$/i.exec(target.shell)?.[1]
  if (
    gitRoot === undefined ||
    /\\usr$/i.test(gitRoot) ||
    (
      getSettingsForSource('policySettings') as
        | { disableWindowsBashCommandSplit?: boolean }
        | null
        | undefined
    )?.disableWindowsBashCommandSplit === true ||
    getFeatureValue_CACHED_MAY_BE_STALE(GIT_BASH_DIRECT_FLAG, true) === false
  ) {
    return target
  }

  const keyCasing = new Map<string, string>()
  const valuesByUpper = new Map<string, string>()
  const minimalEnv: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(target.env)) {
    const upper = k.toUpperCase()
    if (v === undefined || !RELEVANT_ENV_KEY_RE.test(upper)) continue
    if (keyCasing.has(upper) || v === '') return target
    keyCasing.set(upper, k)
    valuesByUpper.set(upper, v)
    minimalEnv[k] = v
  }
  const pathVal = valuesByUpper.get('PATH')
  const driveHome = `${valuesByUpper.get('HOMEDRIVE')}${valuesByUpper.get('HOMEPATH')}`
  const homeDir = valuesByUpper.get('HOME') ?? driveHome
  if (
    pathVal === undefined ||
    pathVal.length > MAX_PATH_LENGTH ||
    (!valuesByUpper.has('HOME') &&
      driveHome.toLowerCase() !==
        valuesByUpper.get('USERPROFILE')?.toLowerCase())
  ) {
    return target
  }
  valuesByUpper.delete('PATH')
  const cacheKey = [
    target.shell,
    ...keyCasing.values(),
    ...valuesByUpper.values(),
  ].join('\x00')
  const cache = gitBashChecks.of(host)
  const existing = cache.get(cacheKey)
  if (existing !== undefined && Date.now() - existing.at < CACHE_TTL_MS) {
    const { install } = existing
    if (install === undefined) return target
    if (
      (await computeInstallStamp(gitRoot, install.folder)) === install.stamp
    ) {
      return buildDirectBashConfig(
        gitRoot,
        install.folder,
        target.env,
        keyCasing,
        homeDir,
      )
    }
    existing.install = undefined
    return target
  }
  if (existing !== undefined || cache.size < MAX_LAUNCHER_CACHE_ENTRIES) {
    const entry: GitBashCheckEntry = { at: Date.now(), install: undefined }
    cache.set(cacheKey, entry)
    void probeGitBashDirect(
      gitRoot,
      { shell: target.shell, env: minimalEnv },
      keyCasing,
      homeDir,
    ).then(install => {
      entry.install = install
    })
  }
  return target
}

const VAR_REF_SOURCE = String.raw`\$(?:\{(\w+)\}|([A-Za-z_]\w*))`
const WORD_TOKEN_RE = new RegExp(
  String.raw`([ \t]+)|([\w./:@%+,=-]+)|'([^']*)'|"((?:[^"\\\x60]|\\[^"\\\x60$\n])*)"|${VAR_REF_SOURCE}|(~(?=/))`,
  'y',
)
const ALLOWED_EXPANDED_VARS = new Set([
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PLUGIN_DATA',
])
const SAFE_ARG_RE =
  /^(?![@~])(?:[\w ./:@%+,=~\u00a1-\ud7ff-]|\\(?=[\w.\u00a1-\ud7ff]))*$/
const SAFE_PATH_RE =
  /^(?:[^/\\]*|[A-Za-z]:[/\\][^:;=]*|[\w.][\w./\u00a1-\ud7ff-]*)$/
const DISALLOWED_BASH_ENV_RE =
  /^(BASH_(ENV|FUNC_.*|COMPAT|XTRACEFD|ARGV0|LOADABLES_PATH)|BASHOPTS|ENV|EXECIGNORE|SHELLOPTS|POSIXLY_CORRECT|SSH2?_CLIENT|TMOUT)$/i
const HASH_SENSITIVE_ENV_RE =
  /^(_|HOME|IFS|LANG|LC_\w+|LD_LIBRARY_PATH|MSYS|OLDPWD|PATH|PWD|SHLVL|TEMP|TERM|TMP|TMPDIR)$/i
// Official 2.1.340 (#164): third-party provider env vars (Bedrock / Vertex /
// Foundry) often carry rotating session tokens or URLs that do not affect Bash
// argv equivalence; exempting them from outerShellChecks value hashing keeps
// Windows hook fast-start cache hot across 3P providers.
const PROVIDER_VOLATILE_ENV_KEY_RE =
  /^(?:CLAUDE_|ANTHROPIC_|AWS_|AZURE_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX_)/i

export function isOuterShellVolatileProviderEnvKey(key: string): boolean {
  return PROVIDER_VOLATILE_ENV_KEY_RE.test(key)
}
const OUTER_SHELL_PROBE_SCRIPT =
  '{ export -p; echo "$0 $# $_ $BASH $-"; for a; do echo "$a"; done; } | /usr/bin/sha256sum'
const MAX_OUTER_SHELL_CACHE_ENTRIES = 16

type OuterShellCheckEntry = {
  at: number
  isSame: boolean
}

export const outerShellChecks = new HostSlot<Map<string, OuterShellCheckEntry>>(
  () => new Map(),
)

function findEnvIgnoreCase(env: NodeJS.ProcessEnv, upperKey: string): string {
  return (
    Object.entries(env).find(([k]) => k.toUpperCase() === upperKey)?.[1] ?? ''
  )
}

export function wordsOf(
  command: string,
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  if (!/^bash[ \t]/.test(command)) return undefined
  const posixHome = windowsPathToPosixPath(findEnvIgnoreCase(env, 'HOME'))
  const words: string[] = []
  let current: string | undefined
  WORD_TOKEN_RE.lastIndex = 4
  while (WORD_TOKEN_RE.lastIndex < command.length) {
    const match = WORD_TOKEN_RE.exec(command)
    if (match === null) return undefined
    const [, ws, bare, singleQ, doubleQ, bracedVar, bareVar, tilde] = match
    if (ws !== undefined) {
      if (current !== undefined) words.push(current)
      current = undefined
      continue
    }
    const isUnquoted = singleQ === undefined && doubleQ === undefined
    let valid = tilde === undefined || current === undefined
    let piece = tilde !== undefined ? posixHome : (bare ?? singleQ)
    if (piece === undefined) {
      const template = doubleQ ?? `\${${bracedVar ?? bareVar}}`
      piece = template.replace(
        new RegExp(`${VAR_REF_SOURCE}|\\$`, 'g'),
        (
          _m,
          bName: string | undefined,
          sName: string | undefined,
          offset: number,
        ) => {
          const varName = bName ?? sName ?? ''
          const val =
            varName === 'HOME' && offset === 0 && current === undefined
              ? posixHome
              : ALLOWED_EXPANDED_VARS.has(varName)
                ? env[varName]
                : undefined
          valid = valid && val !== undefined && val !== ''
          return val ?? ''
        },
      )
    }
    if (!valid || (isUnquoted && tilde === undefined && /\s/.test(piece))) {
      return undefined
    }
    current = (current ?? '') + piece
  }
  if (current !== undefined) words.push(current)
  return words.every(
    w => SAFE_ARG_RE.test(w) && (SAFE_PATH_RE.test(w) || !w.includes('\\')),
  ) && /^[^-+]/.test(words[0] ?? '')
    ? words
    : undefined
}

function envWithBashUnderscore(target: {
  env: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  return { ...target.env, _: '/usr/bin/bash' }
}

async function probeWithoutOuterShell(target: {
  shell: string
  env: NodeJS.ProcessEnv
}): Promise<boolean> {
  await delayUnref(PROBE_DELAY_MS)
  if (Object.keys(target.env).some(k => DISALLOWED_BASH_ENV_RE.test(k))) {
    return false
  }
  const sampleArgs = ` ~/a "$HOME/a b" C:/a a/b 'C:\\a b\\.c' ""`
  const parsed = wordsOf(`bash${sampleArgs}`, target.env)
  if (parsed === undefined) return false
  const outputs: string[] = []
  const runs: Array<[string[], NodeJS.ProcessEnv]> = [
    [
      ['-c', `bash -c '${OUTER_SHELL_PROBE_SCRIPT}' x${sampleArgs}`],
      target.env,
    ],
    [
      ['-c', OUTER_SHELL_PROBE_SCRIPT, 'x', ...parsed],
      envWithBashUnderscore(target),
    ],
  ]
  for (const [args, env] of runs) {
    const res = await execFileNoThrowWithCwd(target.shell, args, {
      cwd: win32Path.dirname(target.shell),
      env,
      timeout: PROBE_TIMEOUT_MS,
    })
    outputs.push(res.code === 0 ? res.stdout : '')
  }
  return outputs[0] !== '' && outputs[0] === outputs[1]
}

export function withoutOuterShell(
  host: object,
  command: string,
  target: { shell: string; env: NodeJS.ProcessEnv },
  cwd: string,
): { shell: string; args: string[]; env: NodeJS.ProcessEnv } | undefined {
  const args = wordsOf(command, target.env)
  if (
    args === undefined ||
    !/^[A-Za-z]:\\/.test(cwd) ||
    getFeatureValue_CACHED_MAY_BE_STALE(HOOK_WITHOUT_OUTER_SHELL_FLAG, true) ===
      false
  ) {
    return undefined
  }
  const hash = createHash('sha256').update(target.shell)
  const seen = new Set<string>()
  for (const [k, v] of Object.entries(target.env)) {
    if (v === undefined) continue
    const upper = k.toUpperCase()
    if (seen.has(upper)) return undefined
    seen.add(upper)
    if (isOuterShellVolatileProviderEnvKey(k)) {
      continue
    }
    const isSafeValue = SAFE_PATH_RE.test(v) && !HASH_SENSITIVE_ENV_RE.test(k)
    hash.update(`\x00${k}=${isSafeValue ? '' : v}`)
  }
  const digest = hash.digest('hex')
  const cache = outerShellChecks.of(host)
  const now = Date.now()
  // Prune expired cache entries to keep per-session Windows memory compact (#164).
  if (cache.size >= MAX_OUTER_SHELL_CACHE_ENTRIES) {
    for (const [entryKey, entryVal] of cache.entries()) {
      if (now - entryVal.at >= CACHE_TTL_MS) {
        cache.delete(entryKey)
      }
    }
  }
  const existing = cache.get(digest)
  if (existing !== undefined && now - existing.at < CACHE_TTL_MS) {
    return existing.isSame
      ? { shell: target.shell, args, env: envWithBashUnderscore(target) }
      : undefined
  }
  if (existing !== undefined || cache.size < MAX_OUTER_SHELL_CACHE_ENTRIES) {
    const entry: OuterShellCheckEntry = { at: now, isSame: false }
    cache.set(digest, entry)
    void probeWithoutOuterShell(target).then(isSame => {
      entry.isSame = isSame
    })
  }
  return undefined
}
