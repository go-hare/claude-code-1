/**
 * Git submodule selection, SHA-pin verification, sparse-checkout compatibility,
 * commit SHA validation, and git timeout/env constants.
 */

import { logForDebugging } from '../../debug.js'
import { isENOENT } from '../../errors.js'
import { execFileNoThrowWithCwd } from '../../execFileNoThrow.js'
import { getFsImplementation } from '../../fsOperations.js'
import { gitExe } from '../../git.js'
import { jsonParse } from '../../slowOperations.js'
import { ALLOWED_OFFICIAL_MARKETPLACE_NAMES } from '../schemas.js'
import { readlink, stat } from 'fs/promises'
import { isAbsolute, join, posix } from 'path'
import { marketplaceJsonExistsViaV5 } from './catalogParser.js'
import type { KnownMarketplacesStorageV5 } from './types.js'

// densable `h0t` / `Ole` — fail-fast non-interactive git credential env
export const GIT_NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0', // Prevent terminal credential prompts
  GIT_ASKPASS: '', // Disable askpass GUI programs
  GCM_INTERACTIVE: 'never', // Git Credential Manager: never prompt (densable h0t)
}

/**
 * Hardened git `-c` config flags applied to remote clone/fetch/pull operations:
 * disables ext transport, fsmonitor hooks, repository hooks, and forces
 * fail-closed SSH host key checking with BatchMode=yes.
 */
export const GIT_HARDENED_CONFIG_ARGS = [
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
] as const

export const GIT_NO_FILE_PROTOCOL_ARGS = [
  '-c',
  'protocol.file.allow=never',
] as const

/**
 * Reject git ref arguments that could be interpreted as CLI options (leading `-`)
 * or contain control/whitespace/traversal tokens.
 */
export function validateGitRefArg(ref: string, label = 'ref'): string {
  const trimmed = ref.trim()
  if (
    !trimmed ||
    trimmed !== ref ||
    trimmed.startsWith('-') ||
    /[\0\r\n\t ]/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{')
  ) {
    throw new Error(`Invalid git ${label}: ${JSON.stringify(ref)}`)
  }
  return trimmed
}

/**
 * Reject git commit SHA arguments that are not 7-64 hex chars (blocks leading `-`).
 */
export function validateGitShaArg(sha: string): string {
  if (!/^[0-9a-fA-F]{7,64}$/.test(sha)) {
    throw new Error(`Invalid git commit SHA: ${JSON.stringify(sha)}`)
  }
  return sha
}

export function getPluginGitTimeoutMs(): number {
  // Official PLUGIN_GIT_TIMEOUT_MS densable pure parse.
  try {
    const { resolvePluginGitTimeoutMs } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../residualFinalEnvGates.js') as typeof import('../../residualFinalEnvGates.js')
    return resolvePluginGitTimeoutMs()
  } catch {
    const envValue = process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS
    if (envValue) {
      const parsed = parseInt(envValue, 10)
      if (!isNaN(parsed) && parsed > 0) {
        return parsed
      }
    }
    return 120 * 1000
  }
}

/**
 * Sync submodule working dirs after a successful pull. gitClone() uses
 * --recurse-submodules, but gitPull() didn't — the parent repo's submodule
 * pointer would advance while the working dir stayed at the old commit,
 * making plugin sources in submodules unresolvable after marketplace update.
 * Non-fatal: a failed submodule update logs a warning; most marketplaces
 * don't use submodules at all. (gh-30696)
 *
 * Skipped for sparse clones — gitClone's sparse path intentionally omits
 * --recurse-submodules to preserve partial-clone bandwidth savings, and
 * .gitmodules is a root file that cone-mode sparse-checkout always
 * materializes, so the .gitmodules gate alone can't distinguish sparse repos.
 *
 * Perf: git-submodule is a bash script that spawns ~20 subprocesses (~35ms+)
 * even when no submodules exist. .gitmodules is a tracked file — pull
 * materializes it iff the repo has submodules — so gate on its presence to
 * skip the spawn for the common case.
 *
 * --init performs first-contact clone of newly-added submodules, so maintain
 * parity with gitClone's non-sparse path: StrictHostKeyChecking=yes for
 * fail-closed SSH (unknown hosts reject rather than silently populate
 * known_hosts), and --depth 1 for shallow clone (matching --shallow-submodules).
 * --depth only affects not-yet-initialized submodules; existing shallow
 * submodules are unaffected.
 */
const SUBMODULE_CMDLINE_MAX_CHARS = 24000

const SUBMODULE_PLUGIN_PATH_MAX = 10000

const PLUGIN_ROOT_REL_RE =
  /(?:(?:^|[^.\w])\.|(?:\$(?:env:)?\{?|%)CLAUDE_PLUGIN_ROOT[}%]?["']?)[/\\]([^\s"'`$,;:()[\]{}\\]+)/g

const ROOT_PLUGIN_CONFIG_FILES = [
  '.mcp.json',
  '.lsp.json',
  join('hooks', 'hooks.json'),
  join('monitors', 'monitors.json'),
]

/** Official `CGe` — normalize relative submodule/plugin path for prefix matching. */
export function normalizeRelSubmodulePath(p: string): string | undefined {
  const norm = posix
    .normalize(p.replaceAll('\\', '/'))
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
  if (norm === '.' || norm === '') return ''
  if (norm === '..' || norm.startsWith('../')) return undefined
  return norm
}

/** Official `Hoi` — filter recorded submodules to only those overlapping needed paths. */
export function matchSubmodulePaths(
  recordedSubmodules: string[],
  neededPaths: string[],
): string[] {
  const prefixes = neededPaths.map(p => (p === '' ? '' : `${p}/`))
  return recordedSubmodules.filter(sub => {
    const subPrefix = `${sub.toLowerCase()}/`
    return prefixes.some(
      p => p !== '' && (subPrefix.startsWith(p) || p.startsWith(subPrefix)),
    )
  })
}

function collectRelativePluginRefs(
  value: unknown,
  out: Set<string>,
  disallowDotSelf: boolean,
): boolean {
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (typeof cur === 'object' && cur !== null) {
      for (const v of Object.values(cur)) stack.push(v)
      continue
    }
    if (typeof cur !== 'string') continue
    const matches = Array.from(cur.matchAll(PLUGIN_ROOT_REL_RE), m => m[1]!)
    const isRel = cur === '.' || /^\.[/\\]/.test(cur)
    for (const candidate of isRel ? [...matches, cur] : matches) {
      const norm = normalizeRelSubmodulePath(candidate)
      if (norm === '') {
        if (disallowDotSelf && candidate === cur) return false
      } else if (norm !== undefined) {
        out.add(norm)
        if (out.size > SUBMODULE_PLUGIN_PATH_MAX) return false
      }
    }
  }
  return true
}

async function getRecordedSubmodulePaths(
  cwd: string,
  credentialArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<string[] | 'unreadable'> {
  let gitmodulesText: string
  try {
    gitmodulesText = await getFsImplementation().readFile(
      join(cwd, '.gitmodules'),
      { encoding: 'utf8' },
    )
  } catch (err) {
    if (isENOENT(err)) return []
    return 'unreadable'
  }
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    [
      ...credentialArgs,
      'config',
      '--file',
      '-',
      '--no-includes',
      '-z',
      '--get-regexp',
      '^submodule\\..*\\.path$',
    ],
    { cwd, env, input: gitmodulesText, timeout: getPluginGitTimeoutMs() },
  )
  if (res.code === 1 && !res.stderr) return []
  if (res.code !== 0) return 'unreadable'
  const paths = new Set<string>()
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue
    const nl = entry.indexOf('\n')
    const val = nl === -1 ? entry : entry.slice(nl + 1)
    if (val) paths.add(val)
  }
  return [...paths]
}

async function getGitIndexPathsByMode(
  cwd: string,
  credentialArgs: string[],
  env: NodeJS.ProcessEnv,
  targetMode: '160000' | '120000',
): Promise<string[] | 'unreadable'> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    [...credentialArgs, 'ls-files', '-s', '-z'],
    { cwd, env, stdin: 'ignore', timeout: getPluginGitTimeoutMs() },
  )
  if (res.code !== 0) return 'unreadable'
  const paths: string[] = []
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const mode = entry.slice(0, entry.indexOf(' '))
    if (mode === targetMode) {
      paths.push(entry.slice(tab + 1))
    }
  }
  return paths
}

async function readMarketplaceNeededPluginPaths(
  cwd: string,
): Promise<string[] | undefined> {
  const manifestPath = join(cwd, '.claude-plugin', 'marketplace.json')
  let raw: string
  try {
    raw = await getFsImplementation().readFile(manifestPath, {
      encoding: 'utf8',
    })
  } catch {
    return undefined
  }
  let parsed: { plugins?: Array<{ source?: unknown; [k: string]: unknown }> }
  try {
    parsed = jsonParse(raw) as typeof parsed
  } catch {
    return undefined
  }
  if (!parsed || !Array.isArray(parsed.plugins)) return undefined
  const paths = new Set<string>()
  const rootEntries: unknown[] = []
  for (const plugin of parsed.plugins) {
    if (!plugin || typeof plugin !== 'object') continue
    const src = plugin.source
    if (typeof src !== 'string') continue
    const norm =
      src === '.'
        ? ''
        : src.startsWith('./')
          ? normalizeRelSubmodulePath(src)
          : undefined
    if (norm === '') {
      rootEntries.push(plugin)
    } else if (norm !== undefined) {
      paths.add(norm)
    }
  }
  if (rootEntries.length > 0) {
    for (const entry of rootEntries) {
      if (!collectRelativePluginRefs(entry, paths, true)) return undefined
    }
    for (const relFile of ROOT_PLUGIN_CONFIG_FILES) {
      try {
        const content = await getFsImplementation().readFile(
          join(cwd, relFile),
          { encoding: 'utf8' },
        )
        const obj = jsonParse(content)
        if (!collectRelativePluginRefs(obj, paths, false)) return undefined
      } catch {
        // Absent or unreadable optional config file
      }
    }
  }
  if (paths.size > SUBMODULE_PLUGIN_PATH_MAX) return undefined
  return [...paths]
}

export async function selectNeededSubmodules(
  cwd: string,
  recordedSubmodules: string[],
  credentialArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<string[] | 'all'> {
  const needed = await readMarketplaceNeededPluginPaths(cwd)
  if (needed === undefined) return 'all'
  const symlinks = await getGitIndexPathsByMode(
    cwd,
    credentialArgs,
    env,
    '120000',
  )
  if (symlinks === 'unreadable') return 'all'
  const symlinkTargets: string[] = []
  for (const linkPath of symlinks) {
    try {
      const target = await readlink(join(cwd, linkPath))
      if (!isAbsolute(target)) {
        const norm = normalizeRelSubmodulePath(
          posix.join(posix.dirname(linkPath.replaceAll('\\', '/')), target),
        )
        if (norm !== undefined) symlinkTargets.push(norm)
      }
    } catch {
      // Ignore unreadable symlink target
    }
  }
  return matchSubmodulePaths(recordedSubmodules, [...needed, ...symlinkTargets])
}

/**
 * Official 2.1.323 #2050 (`qt`): pass `-c core.longpaths=true` so git clones
 * and submodule checkouts do not fail on Windows when a path reaches 260 chars.
 */
export const GIT_LONGPATHS_ARGS = ['-c', 'core.longpaths=true'] as const

type SubmoduleShaPinFailure = {
  message: string
  errorKind: 'sha_pin_mismatch' | 'other'
}

const SUBMODULE_CHECK_TIMEOUT_MS = 10_000

async function gitRevParseVerify(
  cwd: string,
  ref: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    [...GIT_LONGPATHS_ARGS, 'rev-parse', '--verify', '-q', ref],
    {
      cwd,
      timeout: SUBMODULE_CHECK_TIMEOUT_MS,
      stdin: 'ignore',
      ...(env ? { env } : {}),
    },
  )
  return res.code === 0 ? res.stdout.trim() : undefined
}

async function listInitializedSubmodulePaths(
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    [...GIT_LONGPATHS_ARGS, 'ls-tree', '-r', '-z', 'HEAD'],
    {
      cwd,
      timeout: SUBMODULE_CHECK_TIMEOUT_MS,
      stdin: 'ignore',
      ...(env ? { env } : {}),
    },
  )
  if (res.code !== 0 || !res.stdout) return []
  const paths: string[] = []
  for (const entry of res.stdout.split('\0')) {
    if (!entry.startsWith('160000 ')) continue
    const tabIdx = entry.indexOf('\t')
    if (tabIdx !== -1) {
      const subPath = entry.slice(tabIdx + 1)
      if (subPath) paths.push(subPath)
    }
  }
  return paths
}

/**
 * Official 2.1.323 #2185 (`tmo` / `TGe`): recursively verify every initialized
 * git submodule is checked out at the exact commit its parent repository records.
 */
export async function verifySubmoduleShaPins(
  checkoutDir: string,
  opts: { env?: NodeJS.ProcessEnv; prefix?: string } = {},
): Promise<SubmoduleShaPinFailure | undefined> {
  const prefix = opts.prefix ?? ''
  const subPaths = await listInitializedSubmodulePaths(checkoutDir, opts.env)
  for (const subPath of subPaths) {
    const subDir = join(checkoutDir, subPath)
    try {
      await stat(join(subDir, '.git'))
    } catch {
      continue
    }
    const label = `${prefix}${subPath}`
    const expected = await gitRevParseVerify(
      checkoutDir,
      `HEAD:${subPath}`,
      opts.env,
    )
    if (expected === undefined) {
      logForDebugging(
        `Could not check a clone's submodules: git could not read the commit recorded for "${label}"`,
        { level: 'warn' },
      )
      return {
        message: `Could not verify submodule "${label}" in cloned repository.`,
        errorKind: 'other',
      }
    }
    const actual = await gitRevParseVerify(subDir, 'HEAD', opts.env)
    if (actual === undefined) {
      logForDebugging(
        `Could not check a clone's submodules: git could not read the commit checked out at "${label}"`,
        { level: 'warn' },
      )
      return {
        message: `Could not verify submodule "${label}" in cloned repository.`,
        errorKind: 'other',
      }
    }
    if (actual !== expected) {
      return {
        message: `SHA pin verification failed: submodule "${label}" is on commit ${actual}, but its parent repository records ${expected}. The submodule's remote may have removed the recorded commit, or have a branch named after it. Refusing to use this repository; ask the repository's maintainer to fix the submodule.`,
        errorKind: 'sha_pin_mismatch',
      }
    }
    const nested = await verifySubmoduleShaPins(subDir, {
      env: opts.env,
      prefix: `${label}/`,
    })
    if (nested !== undefined) return nested
  }
  return undefined
}

export async function gitSubmoduleUpdate(
  cwd: string,
  credentialArgs: string[],
  env: NodeJS.ProcessEnv,
  sparsePaths: string[] | undefined,
  storageV5?: KnownMarketplacesStorageV5,
): Promise<void> {
  if (sparsePaths && sparsePaths.length > 0) return
  const gitmodules = join(cwd, '.gitmodules')
  const hasGitmodules = await marketplaceJsonExistsViaV5(
    storageV5,
    gitmodules,
    () =>
      getFsImplementation()
        .stat(gitmodules)
        .then(
          () => true,
          () => false,
        ),
  )
  if (!hasGitmodules) return

  const recorded = await getRecordedSubmodulePaths(cwd, credentialArgs, env)
  if (Array.isArray(recorded) && recorded.length === 0) return
  const gitlinks = Array.isArray(recorded)
    ? await getGitIndexPathsByMode(cwd, credentialArgs, env, '160000')
    : recorded
  const gitlinkSet = new Set(Array.isArray(gitlinks) ? gitlinks : [])
  const intersection =
    Array.isArray(recorded) && Array.isArray(gitlinks)
      ? recorded.filter(s => gitlinkSet.has(s))
      : undefined
  const rawSelection: string[] | 'all' =
    intersection === undefined
      ? 'all'
      : intersection.length === 0
        ? []
        : await selectNeededSubmodules(cwd, intersection, credentialArgs, env)
  const selection: string[] | 'all' =
    rawSelection !== 'all' &&
    rawSelection.join(' ').length <= SUBMODULE_CMDLINE_MAX_CHARS
      ? rawSelection
      : 'all'

  logForDebugging(
    `Marketplace clone: ${intersection?.length ?? 'an unknown number of'} submodules recorded, fetching ${selection === 'all' ? 'all' : selection.length}`,
  )
  if (Array.isArray(selection) && selection.length === 0) return

  const result = await execFileNoThrowWithCwd(
    gitExe(),
    [
      ...GIT_LONGPATHS_ARGS,
      '-c',
      'core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
      ...credentialArgs,
      ...(selection === 'all' ? ['-c', 'submodule.active=.'] : []),
      'submodule',
      'update',
      '--init',
      '--recursive',
      '--depth',
      '1',
      ...(selection === 'all' ? [] : ['--', ...selection]),
    ],
    { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
  )
  if (result.code !== 0) {
    logForDebugging(
      `git submodule update failed (non-fatal): ${result.stderr}`,
      { level: 'warn' },
    )
  }
  // Always verify SHA pins of any submodules that were checked out, even when
  // git submodule update exited non-zero on another submodule.
  const pinFailure = await verifySubmoduleShaPins(cwd, { env })
  if (pinFailure !== undefined) {
    throw new Error(pinFailure.message)
  }
}

/**
 * Official 2.1.325 #2310 (`Yla` / `b6` / `T6`):
 * Older git versions (such as 2.34) do not support `sparse-checkout set --cone`
 * keeping root files in one step — git >= 2.35 is required. On git < 2.35,
 * configure `core.sparseCheckout=true` + `core.sparseCheckoutCone=true` when
 * running `sparse-checkout set -- <paths>` and then `sparse-checkout init --cone`
 * so root files of the repository are preserved.
 */
export function parseGitVersionTuple(
  versionOutput: string,
): { major: number; minor: number } | null {
  const m = /git version (\d+)\.(\d+)/i.exec(versionOutput)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]) }
}

export function isGitSparseConeSetSupported(
  version: { major: number; minor: number } | null,
): boolean {
  return (
    version !== null &&
    (version.major > 2 || (version.major === 2 && version.minor >= 35))
  )
}

export function buildSparseCheckoutCommands(
  sparsePaths: readonly string[],
  supportsConeSet: boolean,
): string[][] {
  if (supportsConeSet) {
    return [['sparse-checkout', 'set', '--cone', '--', ...sparsePaths]]
  }
  return [
    [
      '-c',
      'core.sparseCheckout=true',
      '-c',
      'core.sparseCheckoutCone=true',
      'sparse-checkout',
      'set',
      '--',
      ...sparsePaths,
    ],
    ['sparse-checkout', 'init', '--cone'],
  ]
}

export async function detectGitSparseConeSetSupport(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const { code, stdout } = await execFileNoThrowWithCwd(
    gitExe(),
    ['--version'],
    { cwd, env, timeout: 10_000, stdin: 'ignore' },
  )
  return code === 0 && isGitSparseConeSetSupported(parseGitVersionTuple(stdout))
}

/**
 * Official 2.1.325 #2378 (`zH` / `q6` / `G7t` / `I8e`) & 2.1.328 `rU` / `GRt`:
 * Full 40-char (SHA-1) or 64-char (SHA-256) hexadecimal commit SHA support for
 * marketplace `ref` pinning.
 */
const FULL_COMMIT_SHA_LOWER_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/

const FULL_COMMIT_SHA_ANYCASE_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

export function isCommitShaRef(ref: string | undefined): ref is string {
  return typeof ref === 'string' && FULL_COMMIT_SHA_ANYCASE_RE.test(ref)
}

export function isFullLowercaseCommitSha(
  ref: string | undefined,
): ref is string {
  return typeof ref === 'string' && FULL_COMMIT_SHA_LOWER_RE.test(ref)
}

export function checkUppercaseCommitShaRefError(
  ref: string | undefined,
): string | undefined {
  if (
    typeof ref === 'string' &&
    !FULL_COMMIT_SHA_LOWER_RE.test(ref) &&
    FULL_COMMIT_SHA_ANYCASE_RE.test(ref)
  ) {
    return `Refusing to clone: this marketplace's \`ref\` (${ref}) looks like a commit id with capital letters, which git would read as a branch name that can move. Write the id in lowercase. If your organization manages this marketplace, ask your administrator.`
  }
  return undefined
}

export function checkReservedOfficialMarketplaceCommitShaRef(
  marketplaceName: string,
  ref: string | undefined,
): string | null {
  if (
    ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has(marketplaceName.toLowerCase()) &&
    typeof ref === 'string' &&
    FULL_COMMIT_SHA_ANYCASE_RE.test(ref)
  ) {
    return `The name '${marketplaceName}' is reserved for official Anthropic marketplaces, which follow a branch or tag. Remove \`ref\`, or use a branch or tag.`
  }
  return null
}
