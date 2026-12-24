/**
 * Official 2.1.348 (#509, #510, #511) & 2.1.353 (#263) — Untrusted git read
 * hardening helpers for sessions without workspace trust.
 *
 * - #263: Fail untrusted git reads on a split index (advising
 *   `git update-index --no-split-index`), and refuse to search submodules.
 * - #509: Skip most of a clone's git filters during untrusted git reads,
 *   allowing only plain Git LFS (`git-lfs clean/smudge/filter-process`).
 * - #510: Fail untrusted git reads on a symlinked/hardlinked `.git/index` or
 *   symlinked/oversized `.git/objects` entry (including `objects/info/alternates`).
 * - #511: Build clean git wrapper invocations for untrusted git reads, passing
 *   `--exec-path`, `rev-parse`, `config`, sanitized `PATH`, and clean `GIT_*` env.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'

/** Max regular file size for `.git/index` or loose `.git/objects` entries inspected during untrusted reads. */
export const MAX_UNTRUSTED_GIT_OBJECT_BYTES = 128 * 1024 * 1024
/** Max directory entries scanned under `.git/objects` before failing closed. */
export const MAX_UNTRUSTED_GIT_OBJECTS_SCAN_ENTRIES = 8_192

export type UntrustedGitDirInspectionResult =
  | { ok: true }
  | {
      ok: false
      reason:
        | 'split_index'
        | 'bad_index'
        | 'bad_objects'
        | 'alternates'
        | 'missing_git_dir'
      message: string
    }

export type UntrustedSubmoduleSearchCheck =
  | { allowed: true }
  | {
      allowed: false
      reason: 'submodule_gitlink' | 'submodule_flag' | 'inside_submodule'
      message: string
    }

/**
 * Official 2.1.353 (#263) & 2.1.348 (#510): Inspect a `.git` directory before
 * running any git read without workspace trust.
 *
 * Fails closed on:
 * - symlinked, hardlinked (`nlink > 1`), or non-regular `.git/index`
 * - split index (`sharedindex.*` files, `core.splitIndex=true`, or split-index header extension)
 *   — advises `git update-index --no-split-index`
 * - symlinked or non-directory `.git/objects`, `objects/info/alternates`,
 *   or any symlinked / oversized entry under `.git/objects`
 */
export function inspectUntrustedGitDir(
  gitDir: string,
  opts?: { maxObjectBytes?: number; maxEntries?: number },
): UntrustedGitDirInspectionResult {
  const maxBytes = opts?.maxObjectBytes ?? MAX_UNTRUSTED_GIT_OBJECT_BYTES
  const maxEntries = opts?.maxEntries ?? MAX_UNTRUSTED_GIT_OBJECTS_SCAN_ENTRIES

  let dirEntries: string[]
  try {
    const dirSt = lstatSync(gitDir)
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return {
        ok: false,
        reason: 'missing_git_dir',
        message: 'unreadable, linked or oversized .git directory',
      }
    }
    dirEntries = readdirSync(gitDir)
  } catch {
    return {
      ok: false,
      reason: 'missing_git_dir',
      message: 'no .git/config or .git/HEAD',
    }
  }

  // #263: Check for split-index files (`sharedindex.*`)
  if (dirEntries.some(name => name.startsWith('sharedindex.'))) {
    return {
      ok: false,
      reason: 'split_index',
      message:
        'Untrusted git reads do not support a split index (sharedindex.* found in .git). Flatten the index first with `git update-index --no-split-index`, or trust this workspace.',
    }
  }

  // #263: Check `.git/config` for `splitIndex = true`
  try {
    const cfgPath = join(gitDir, 'config')
    const cfgSt = lstatSync(cfgPath)
    if (!cfgSt.isSymbolicLink() && cfgSt.isFile() && cfgSt.size <= maxBytes) {
      const cfgText = readFileSync(cfgPath, 'utf8')
      if (/^\s*splitIndex\s*=\s*(?:true|yes|on|1)\s*$/im.test(cfgText)) {
        return {
          ok: false,
          reason: 'split_index',
          message:
            'Untrusted git reads do not support a split index (core.splitIndex is enabled in .git/config). Run `git update-index --no-split-index` to disable split index, or trust this workspace.',
        }
      }
    }
  } catch {
    // missing config checked elsewhere
  }

  // #510: Inspect `.git/index` — reject symlink, hardlink (nlink > 1), or non-regular file
  const indexPath = join(gitDir, 'index')
  try {
    const idxSt = lstatSync(indexPath)
    if (
      idxSt.isSymbolicLink() ||
      !idxSt.isFile() ||
      (typeof idxSt.nlink === 'number' && idxSt.nlink > 1) ||
      idxSt.size > maxBytes
    ) {
      return {
        ok: false,
        reason: 'bad_index',
        message: 'symlinked, hardlinked or unexpected .git/index',
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') {
      return {
        ok: false,
        reason: 'bad_index',
        message: 'symlinked, hardlinked or unexpected .git/index',
      }
    }
  }

  // #510: Inspect `.git/objects` and its entries — reject symlinks, alternates, or oversized files
  const objectsPath = join(gitDir, 'objects')
  try {
    const objSt = lstatSync(objectsPath)
    if (objSt.isSymbolicLink() || !objSt.isDirectory()) {
      return {
        ok: false,
        reason: 'bad_objects',
        message: 'symlinked or oversized .git/objects entry',
      }
    }
    let scanned = 0
    const walkQueue: string[] = [objectsPath]
    while (walkQueue.length > 0) {
      const curDir = walkQueue.shift()!
      const names = readdirSync(curDir)
      for (const name of names) {
        scanned++
        if (scanned > maxEntries) {
          return {
            ok: false,
            reason: 'bad_objects',
            message: 'symlinked or oversized .git/objects entry',
          }
        }
        const entryPath = join(curDir, name)
        const st = lstatSync(entryPath)
        if (st.isSymbolicLink()) {
          return {
            ok: false,
            reason: 'bad_objects',
            message: 'symlinked or oversized .git/objects entry',
          }
        }
        if (curDir === join(objectsPath, 'info') && name === 'alternates') {
          return {
            ok: false,
            reason: 'alternates',
            message: '.git/objects/info/alternates',
          }
        }
        if (st.isDirectory()) {
          // Only recurse 1 level into `info`, `pack`, or 2-hex loose object fanout dirs
          if (curDir === objectsPath) {
            walkQueue.push(entryPath)
          }
        } else if (st.isFile()) {
          if (st.size > maxBytes) {
            return {
              ok: false,
              reason: 'bad_objects',
              message: 'symlinked or oversized .git/objects entry',
            }
          }
        } else {
          return {
            ok: false,
            reason: 'bad_objects',
            message: 'symlinked or oversized .git/objects entry',
          }
        }
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') {
      return {
        ok: false,
        reason: 'bad_objects',
        message: 'symlinked or oversized .git/objects entry',
      }
    }
  }

  return { ok: true }
}

/**
 * Detect whether a directory is a git submodule checkout (its `.git` file points
 * into a parent repository's `.git/modules/...` directory).
 */
export function isSubmoduleCheckoutDir(dirPath: string): boolean {
  const dotGitPath = join(dirPath, '.git')
  try {
    const st = lstatSync(dotGitPath)
    if (!st.isFile()) return false
    const content = readFileSync(dotGitPath, 'utf8').trim()
    if (!content.startsWith('gitdir:')) return false
    const rawTarget = content.slice('gitdir:'.length).trim()
    const resolvedTarget = resolve(dirPath, rawTarget).replace(/\\/g, '/')
    return /(?:^|\/)\.git\/modules(?:\/|$)/.test(resolvedTarget)
  } catch {
    return false
  }
}

/**
 * Official 2.1.353 (#263): Refuse searching submodules when workspace trust is
 * absent (blocks submodule flags like `--recurse-submodules`, searching inside
 * a submodule checkout, or targeting a submodule path listed in `.gitmodules`).
 */
export function checkUntrustedSubmoduleSearch(opts: {
  repoRoot: string
  targetPath?: string
  gitArgs?: readonly string[]
}): UntrustedSubmoduleSearchCheck {
  for (const arg of opts.gitArgs ?? []) {
    if (
      arg === '--recurse-submodules' ||
      arg.startsWith('--recurse-submodules=') ||
      arg === '--submodule' ||
      arg.startsWith('--submodule=')
    ) {
      return {
        allowed: false,
        reason: 'submodule_flag',
        message:
          'Refusing to search submodules without workspace trust (--recurse-submodules / --submodule is disallowed).',
      }
    }
  }

  const checkDir = opts.targetPath
    ? resolve(opts.repoRoot, opts.targetPath)
    : opts.repoRoot
  if (isSubmoduleCheckoutDir(checkDir)) {
    return {
      allowed: false,
      reason: 'inside_submodule',
      message:
        'Refusing to search inside a git submodule without workspace trust.',
    }
  }

  // Also check `.gitmodules` for any declared submodule path that encloses targetPath
  if (opts.targetPath) {
    try {
      const gmPath = join(opts.repoRoot, '.gitmodules')
      const gmSt = lstatSync(gmPath)
      if (!gmSt.isSymbolicLink() && gmSt.isFile()) {
        const raw = readFileSync(gmPath, 'utf8')
        const normTarget = resolve(opts.repoRoot, opts.targetPath)
        const pathMatches = raw.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)
        for (const m of pathMatches) {
          const subRel = m[1]?.trim()
          if (!subRel) continue
          const subAbs = resolve(opts.repoRoot, subRel)
          if (
            normTarget === subAbs ||
            normTarget.startsWith(`${subAbs}/`) ||
            normTarget.startsWith(`${subAbs}\\`)
          ) {
            return {
              allowed: false,
              reason: 'submodule_gitlink',
              message: `Refusing to search submodule "${subRel}" without workspace trust.`,
            }
          }
        }
      }
    } catch {
      // No .gitmodules or unreadable
    }
  }

  return { allowed: true }
}

/**
 * Official 2.1.348 (#509): Allow ONLY plain Git LFS filter commands during
 * untrusted git reads; every other clone filter (or tampered LFS command)
 * must be skipped/neutralized.
 */
const PLAIN_GIT_LFS_COMMANDS: Readonly<Record<string, RegExp>> = {
  clean: /^git-lfs\s+clean\s+--\s+%f$/,
  smudge: /^git-lfs\s+smudge\s+--\s+%f$/,
  process: /^git-lfs\s+filter-process$/,
}

export function isPlainGitLfsFilterEntry(
  filterName: string,
  subKey: string,
  value: string,
): boolean {
  if (filterName.toLowerCase() !== 'lfs') return false
  const k = subKey.toLowerCase()
  const trimmed = value.trim()
  if (k === 'required') {
    return /^(?:true|false)$/i.test(trimmed)
  }
  const re = PLAIN_GIT_LFS_COMMANDS[k]
  return re ? re.test(trimmed) : false
}

/**
 * Parse `[filter "<name>"]` sections from a repository `.git/config` string
 * and return `-c` overrides that neutralize every non-plain-LFS filter (while
 * preserving plain Git LFS filters).
 */
export function buildUntrustedGitFilterArgs(repoConfigText?: string): string[] {
  const args: string[] = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=',
    '-c',
    'core.sshCommand=',
    '-c',
    'core.pager=cat',
    '-c',
    'diff.external=',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'fetch.recurseSubmodules=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'index.sparse=false',
  ]

  if (!repoConfigText) {
    return args
  }

  // Track filters defined in repo config: filterName -> Map<subKey, value[]>
  const filters = new Map<string, Map<string, string[]>>()
  let currentFilter: string | null = null
  for (const rawLine of repoConfigText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sectionMatch = /^\[filter\s+"([^"]+)"\]$/i.exec(line)
    if (sectionMatch?.[1]) {
      currentFilter = sectionMatch[1]
      if (!filters.has(currentFilter)) {
        filters.set(currentFilter, new Map())
      }
      continue
    }
    if (line.startsWith('[')) {
      currentFilter = null
      continue
    }
    if (currentFilter !== null) {
      const eq = line.indexOf('=')
      if (eq > 0) {
        const subKey = line.slice(0, eq).trim().toLowerCase()
        const val = line
          .slice(eq + 1)
          .trim()
          .replace(/^"(.*)"$/, '$1')
        const map = filters.get(currentFilter)!
        const list = map.get(subKey) ?? []
        list.push(val)
        map.set(subKey, list)
      }
    }
  }

  for (const [filterName, entries] of filters) {
    // Only keep `filter.lfs` when EVERY command entry is plain Git LFS
    let allowPlainLfs = filterName.toLowerCase() === 'lfs'
    if (allowPlainLfs) {
      for (const [subKey, vals] of entries) {
        if (!vals.every(v => isPlainGitLfsFilterEntry(filterName, subKey, v))) {
          allowPlainLfs = false
          break
        }
      }
    }
    if (allowPlainLfs) continue
    args.push(
      '-c',
      `filter.${filterName}.clean=`,
      '-c',
      `filter.${filterName}.smudge=`,
      '-c',
      `filter.${filterName}.process=`,
      '-c',
      `filter.${filterName}.required=false`,
    )
  }

  return args
}

/**
 * Sanitize PATH for untrusted git wrapper invocation: drop empty segments and
 * relative segments (`.` / `..` / non-absolute entries) that could hijack git
 * helpers from the untrusted working tree.
 */
export function sanitizePathForUntrustedGit(
  rawPath: string | undefined,
): string {
  if (!rawPath) return ''
  return rawPath
    .split(delimiter)
    .filter(seg => seg.trim() !== '' && isAbsolute(seg))
    .join(delimiter)
}

/**
 * Official 2.1.348 (#511): Build a clean git wrapper invocation for untrusted
 * git reads, passing `--exec-path`, `rev-parse` / `config` (or read-only
 * subcommand), sanitized `PATH`, and stripped/clean `GIT_*` environment
 * variables.
 */
export function buildUntrustedGitWrapperInvocation(opts: {
  gitBin?: string
  execPath?: string
  subcommand: string
  args?: readonly string[]
  cwd: string
  ceilingDir?: string
  repoConfigText?: string
  baseEnv?: NodeJS.ProcessEnv
}): {
  command: string
  argv: string[]
  env: NodeJS.ProcessEnv
} {
  const command = opts.gitBin || 'git'
  const argv: string[] = []
  if (opts.execPath) {
    argv.push(`--exec-path=${opts.execPath}`)
  }
  argv.push('--no-optional-locks')
  argv.push(...buildUntrustedGitFilterArgs(opts.repoConfigText))
  argv.push(opts.subcommand, ...(opts.args ?? []))

  const sourceEnv = opts.baseEnv ?? process.env
  const cleanEnv: NodeJS.ProcessEnv = {}
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (val === undefined) continue
    const upper = key.toUpperCase()
    // Strip all ambient GIT_* steering variables (GIT_DIR, GIT_CONFIG*, GIT_EXEC_PATH, GIT_SSH*, etc.)
    if (upper.startsWith('GIT_')) continue
    if (upper === 'PATH') continue
    cleanEnv[key] = val
  }

  const sanitizedPath = sanitizePathForUntrustedGit(
    sourceEnv.PATH ?? sourceEnv.Path,
  )
  if (sanitizedPath) {
    cleanEnv.PATH = sanitizedPath
  }

  // Explicitly set only clean, hardened GIT_* variables
  cleanEnv.GIT_TERMINAL_PROMPT = '0'
  cleanEnv.GIT_OPTIONAL_LOCKS = '0'
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1'
  cleanEnv.GIT_CONFIG_GLOBAL = '/dev/null'
  cleanEnv.GIT_CONFIG_COUNT = '0'
  cleanEnv.GIT_CONFIG_PARAMETERS = ''
  if (opts.ceilingDir) {
    cleanEnv.GIT_CEILING_DIRECTORIES = opts.ceilingDir
  }
  if (opts.execPath) {
    cleanEnv.GIT_EXEC_PATH = opts.execPath
  }

  return { command, argv, env: cleanEnv }
}
