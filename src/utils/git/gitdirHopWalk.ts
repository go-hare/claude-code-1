import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'fs'
import { basename, dirname, join, resolve, sep } from 'path'
import { getErrnoCode } from '../errors.js'
import { isWorktreePathNetworkRelativeToCwd } from '../worktree.js'

/**
 * densable 2.1.247 `_752` hop-walk used by WZ `Vm`/`ne` and `Qi`/`xe`.
 * Gold: gold-11-ne-win.txt / gold-11-ae-regexes.txt / gold-11-WZ-helpers-lock.txt
 *
 * `J` in ae is `_841` `$o` (Pxd). `$o` starts with 1-arg `J(){return!1}`,
 * so the volume arm never fires. `Do`/`F` is `ko` (same as WZ `Ji`).
 */

const HOP_SPLIT = /[/\\]+/
const TRAILING_SEP = /[\\/]$/
const ABS_PREFIX = /^(?:[/\\]|[A-Za-z]:[/\\])/
const ROOT_PREFIX =
  /^(?:[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?|[A-Za-z]:[/\\]|[/\\])/

/** densable `$o` / hop-walk `J`. Official inner `J(t){return!1}`. */
function volumeHopRejects(_path: string, _base: string): boolean {
  return false
}

/** densable `Dr` */
function hopKind(
  path: string,
): 'symlink' | 'file' | 'dir' | 'absent' | 'other' {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return 'symlink'
    if (st.isFile()) return 'file'
    if (st.isDirectory()) return 'dir'
    return 'other'
  } catch (err) {
    const code = getErrnoCode(err)
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'other'
  }
}

/** densable `Ve` — readlink as utf-8 bytes; NUL / non-utf8 → null. */
function readlinkUtf8(path: string): string | null {
  try {
    const raw = readlinkSync(path, { encoding: 'buffer' })
    const text = raw.toString('utf-8')
    if (text.includes('\0') || !Buffer.from(text, 'utf-8').equals(raw)) {
      return null
    }
    return text
  } catch {
    return null
  }
}

/**
 * densable `ae(e,t,r=40,n=t)`. true = walk completed without a bad hop.
 */
export function gitdirHopWalkOk(
  path: string,
  _base: string,
  depth = 40,
  jBase?: string,
): boolean {
  if (depth <= 0) return false
  const prefixMatch = ROOT_PREFIX.exec(path)
  let cur = prefixMatch ? prefixMatch[0] : ''
  const parts = path.slice(cur.length).split(HOP_SPLIT)
  const volumeBase = jBase ?? _base
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === '' || part === '.') continue
    if (part === '..') {
      cur = dirname(cur)
      continue
    }
    cur = join(cur, part)
    // official J(i,n) = $o; _841 J(t){return!1} → always false
    if (volumeHopRejects(cur, volumeBase)) return false
    const kind = hopKind(cur)
    if (kind === 'other') return false
    if (kind === 'symlink') {
      const target = readlinkUtf8(cur)
      if (target === null) return false
      if (isWorktreePathNetworkRelativeToCwd(target, dirname(cur))) {
        return false
      }
      const abs = ABS_PREFIX.test(target) ? target : dirname(cur) + sep + target
      const rest = parts.slice(i + 1).join(sep)
      const next = rest
        ? TRAILING_SEP.test(abs)
          ? abs + rest
          : abs + sep + rest
        : abs
      return gitdirHopWalkOk(next, _base, depth - 1, volumeBase)
    }
  }
  return true
}

/** densable `ne` hop-walk arm: `!ae(path, base)`. */
export function gitAdminHopUnsafe(path: string, base: string): boolean {
  return !gitdirHopWalkOk(path, base)
}

/**
 * densable `xe` / WZ `Qi`. true = reject the pointer.
 * `jBase` is xe's 3rd arg; unused while `$o` is a stub.
 */
export function gitdirPointerHopUnsafe(
  pointer: string,
  base: string,
  jBase: string = base,
): boolean {
  const first = ABS_PREFIX.test(pointer) ? pointer : base + sep + pointer
  if (!gitdirHopWalkOk(first, base, 40, jBase)) return true
  return !gitdirHopWalkOk(resolve(base, pointer), base, 40, jBase)
}

/**
 * Official 2.1.345 (#250) — prompt displayed when a `.git` file or symlink
 * redirects to an untrusted repository/worktree/submodule target.
 */
export const UNTRUSTED_WORKTREE_GITDIR_PROMPT =
  'The .git file or symlink here redirects to a location that cannot be verified as safe (it may have been planted by an untrusted archive). Git commands need approval.'

export type WorktreeBacklinkTrustResult =
  | {
      safe: true
      requiresApproval: false
      targetRepoRoot?: string
    }
  | {
      safe: false
      requiresApproval: true
      reason:
        | 'backlink_names_elsewhere'
        | 'untrusted_checkout'
        | 'unsafe_hop'
        | 'conditional_include'
      telemetryEvent:
        | 'tengu_sandbox_worktree_backlink_names_elsewhere'
        | 'tengu_bash_git_untrusted_checkout'
        | 'tengu_powershell_git_untrusted_checkout'
        | 'git_worktree_create_conditional_include'
      targetRepoRoot?: string
      prompt: string
    }

function normalizePathKey(p: string): string {
  const resolved = resolve(p).normalize('NFC')
  return process.platform === 'win32'
    ? resolved.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : resolved.replace(/\/+$/, '')
}

function isPathUnderAnyRoot(target: string, roots: readonly string[]): boolean {
  const normTarget = normalizePathKey(target)
  const sepChar = process.platform === 'win32' ? '\\' : '/'
  for (const r of roots) {
    let resolvedRoot = r
    try {
      resolvedRoot = realpathSync(r)
    } catch {
      /* keep raw */
    }
    const normRoot = normalizePathKey(resolvedRoot)
    if (
      normTarget === normRoot ||
      normTarget.startsWith(`${normRoot}${sepChar}`)
    ) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.345 (#250) — inspect a directory's `.git` file or symlink
 * (e.g. a linked worktree or submodule checkout) to determine whether it
 * redirects to another repository that the user has not trusted, has a
 * mismatched backlink (`tengu_sandbox_worktree_backlink_names_elsewhere`), or
 * contains conditional git config includes (`git_worktree_create_conditional_include`).
 */
export function inspectWorktreeBacklinkTrust(opts: {
  dirPath: string
  trustedRoots: readonly string[]
  shellKind?: 'bash' | 'powershell'
}): WorktreeBacklinkTrustResult {
  const { dirPath, trustedRoots, shellKind = 'bash' } = opts
  const dotGitPath = join(dirPath, '.git')
  const untrustedEvent =
    shellKind === 'powershell'
      ? 'tengu_powershell_git_untrusted_checkout'
      : 'tengu_bash_git_untrusted_checkout'
  let st
  try {
    st = lstatSync(dotGitPath)
  } catch {
    return { safe: true, requiresApproval: false }
  }
  if (st.isDirectory()) {
    return { safe: true, requiresApproval: false, targetRepoRoot: dirPath }
  }
  let gitDirResolved: string
  if (st.isSymbolicLink()) {
    const linkTarget = readlinkUtf8(dotGitPath)
    if (!linkTarget || gitdirPointerHopUnsafe(linkTarget, dirPath)) {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'unsafe_hop',
        telemetryEvent: untrustedEvent,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
    try {
      gitDirResolved = realpathSync(resolve(dirPath, linkTarget))
    } catch {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'unsafe_hop',
        telemetryEvent: untrustedEvent,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
  } else if (st.isFile()) {
    let raw: string
    try {
      raw = readFileSync(dotGitPath, 'utf8').trim()
    } catch {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'unsafe_hop',
        telemetryEvent: untrustedEvent,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
    if (!raw.startsWith('gitdir:')) {
      return { safe: true, requiresApproval: false }
    }
    const pointer = raw.slice('gitdir:'.length).trim()
    if (!pointer || gitdirPointerHopUnsafe(pointer, dirPath)) {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'unsafe_hop',
        telemetryEvent: untrustedEvent,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
    try {
      gitDirResolved = realpathSync(resolve(dirPath, pointer))
    } catch {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'unsafe_hop',
        telemetryEvent: untrustedEvent,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
  } else {
    return { safe: true, requiresApproval: false }
  }

  // Check backlink consistency when `<gitdir>/gitdir` exists (linked worktree)
  try {
    const backlinkRaw = readFileSync(
      join(gitDirResolved, 'gitdir'),
      'utf8',
    ).trim()
    if (backlinkRaw) {
      const backlinkAbs = realpathSync(resolve(gitDirResolved, backlinkRaw))
      const expectedDotGit = join(realpathSync(dirPath), '.git')
      if (normalizePathKey(backlinkAbs) !== normalizePathKey(expectedDotGit)) {
        return {
          safe: false,
          requiresApproval: true,
          reason: 'backlink_names_elsewhere',
          telemetryEvent: 'tengu_sandbox_worktree_backlink_names_elsewhere',
          targetRepoRoot: dirname(gitDirResolved),
          prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
        }
      }
    }
  } catch {
    // Submodules may not have a backlink gitdir file — continue to repo root trust check
  }

  // Resolve target repository root via commondir if present, else parent of gitDirResolved
  let targetRepoRoot = dirname(gitDirResolved)
  try {
    const commonRaw = readFileSync(
      join(gitDirResolved, 'commondir'),
      'utf8',
    ).trim()
    if (commonRaw) {
      const commonAbs = realpathSync(resolve(gitDirResolved, commonRaw))
      targetRepoRoot =
        basename(commonAbs).toLowerCase() === '.git'
          ? dirname(commonAbs)
          : commonAbs
    }
  } catch {
    // Submodules typically point into `<superproject>/.git/modules/<name>`
    const normalized = gitDirResolved.replace(/\\/g, '/')
    const modulesIdx = normalized.lastIndexOf('/.git/modules/')
    if (modulesIdx > 0) {
      targetRepoRoot = gitDirResolved.slice(0, modulesIdx)
    }
  }

  // Detect conditional includeIf directives in the target git config
  try {
    const configPath = join(gitDirResolved, 'config')
    const cfg = readFileSync(configPath, 'utf8')
    if (/^\s*\[includeIf\s+/im.test(cfg)) {
      return {
        safe: false,
        requiresApproval: true,
        reason: 'conditional_include',
        telemetryEvent: 'git_worktree_create_conditional_include',
        targetRepoRoot,
        prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
      }
    }
  } catch {
    /* ignore missing worktree-local config */
  }

  if (!isPathUnderAnyRoot(targetRepoRoot, trustedRoots)) {
    return {
      safe: false,
      requiresApproval: true,
      reason: 'untrusted_checkout',
      telemetryEvent: untrustedEvent,
      targetRepoRoot,
      prompt: UNTRUSTED_WORKTREE_GITDIR_PROMPT,
    }
  }

  return { safe: true, requiresApproval: false, targetRepoRoot }
}
