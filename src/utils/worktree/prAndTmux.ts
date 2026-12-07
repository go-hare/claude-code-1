import { basename } from 'path'
import { execFileNoThrow, execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { gitExe } from '../git.js'
import { getPlatform } from '../platform.js'
import { gitWorktreeEnv } from './constantsAndState.js'

/**
 * densable 2.1.233 `tVo` / `rVo` / `Npb` — PR/MR URL parse for --worktree.
 *
 * Accepts:
 * - GitHub / GHE: `…/owner/repo/pull/123`
 * - GitLab: `…/group/project/-/merge_requests/123` (nested groups ok)
 * - Bitbucket: `…/owner/repo/pull-requests/123`
 * - `#N` / `!N` short forms
 */
type CodeChangeProvider =
  | 'github'
  | 'github-enterprise'
  | 'gitlab'
  | 'bitbucket'

type ParsedCodeChangeRef = {
  prNumber: number
  prUrl: string
  prRepository: string
  provider: CodeChangeProvider
}

/** densable tVo — capture repo path + number from PR/MR URLs */
const CODE_CHANGE_URL_RE =
  /https?:\/\/[^/\s"]+\/([^\s"]+?)\/(?:pull|pull-requests|-\/merge_requests)\/(\d+)/i

/** densable Npb */
export function codeChangeProviderFromUrl(url: string): CodeChangeProvider {
  if (url.includes('/-/merge_requests/')) return 'gitlab'
  if (url.includes('/pull-requests/')) return 'bitbucket'
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'github.com' || host === 'www.github.com') return 'github'
  } catch {
    return 'github-enterprise'
  }
  return 'github-enterprise'
}

/**
 * densable Hod — extract hostname from a git remote URL (https or scp-like).
 * Returns null for file:// / invalid.
 */
export function gitRemoteHostname(remoteUrl: string): string | null {
  const t = remoteUrl.trim()
  if (!t || t.startsWith('file:')) return null
  if (t.includes('://')) {
    try {
      return new URL(t).hostname || null
    } catch {
      return null
    }
  }
  // scp-like: git@host:owner/repo
  const m = /^(?:[^@:/]+@)?([^:/]+):/.exec(t)
  return m?.[1] ?? null
}

/**
 * densable Oxr / dm — forge kind from hostname (not full URL path).
 * github.com (+ www.) → github; gitlab.com → gitlab; bitbucket.org → bitbucket.
 */
export function codeChangeProviderFromHostname(
  hostname: string | null | undefined,
): 'github' | 'gitlab' | 'bitbucket' | 'other' {
  if (!hostname) return 'other'
  let t = hostname.toLowerCase()
  while (t.startsWith('www.')) t = t.slice(4)
  // densable X3 / 2.1.335 (#81) — canonicalize SSH alias hosts alongside primary forge hosts.
  if (t === 'github.com' || t === 'ssh.github.com') return 'github'
  if (t === 'gitlab.com' || t === 'altssh.gitlab.com') return 'gitlab'
  if (
    t === 'bitbucket.org' ||
    t === 'ssh.bitbucket.org' ||
    t === 'altssh.bitbucket.org'
  ) {
    return 'bitbucket'
  }
  // many self-hosted still use github-style pull/ refs; densable "other" tries both
  return 'other'
}

/**
 * densable worktree PR fetch ref list:
 *   gitlab → [merge-requests/N/head]
 *   github → [pull/N/head]
 *   other  → [pull/N/head, merge-requests/N/head]
 *
 * densable does not try bitbucket pull-requests/from in this path.
 */
export function prFetchSpecsForProvider(
  provider: 'github' | 'gitlab' | 'bitbucket' | 'other',
  prNumber: number,
): string[] {
  const pull = `pull/${prNumber}/head`
  const mr = `merge-requests/${prNumber}/head`
  if (provider === 'gitlab') return [mr]
  if (provider === 'github') return [pull]
  // other (and bitbucket in densable) try github then gitlab shapes
  return [pull, mr]
}

/**
 * densable NEr + Oxr — resolve origin URL at repoRoot and pick fetch specs.
 */
export async function resolvePrFetchSpecs(
  repoRoot: string,
  prNumber: number,
): Promise<string[]> {
  const { code, stdout } = await execFileNoThrowWithCwd(
    gitExe(),
    ['remote', 'get-url', '--', 'origin'],
    { cwd: repoRoot, preserveOutputOnError: false, env: gitWorktreeEnv() },
  )
  let remoteUrl: string | null =
    code === 0 && stdout.trim() ? stdout.trim() : null
  if (!remoteUrl) {
    // densable NEr: fall back to first named remote
    const listed = await execFileNoThrowWithCwd(gitExe(), ['remote'], {
      cwd: repoRoot,
      preserveOutputOnError: false,
      env: gitWorktreeEnv(),
    })
    const first =
      listed.code === 0
        ? listed.stdout
            .trim()
            .split(/\r?\n/)
            .map(s => s.trim())
            .find(s => s.length > 0 && !s.startsWith('-'))
        : undefined
    if (first) {
      const u = await execFileNoThrowWithCwd(
        gitExe(),
        ['remote', 'get-url', '--', first],
        { cwd: repoRoot, preserveOutputOnError: false, env: gitWorktreeEnv() },
      )
      if (u.code === 0 && u.stdout.trim()) remoteUrl = u.stdout.trim()
    }
  }
  const host = remoteUrl ? gitRemoteHostname(remoteUrl) : null
  const provider = codeChangeProviderFromHostname(host)
  return prFetchSpecsForProvider(provider, prNumber)
}

/** densable rVo — full parse from a URL string */
export function parseCodeChangeUrl(input: string): ParsedCodeChangeRef | null {
  const t = input.match(CODE_CHANGE_URL_RE)
  if (t?.[1] && t?.[2]) {
    return {
      prNumber: parseInt(t[2], 10),
      prUrl: t[0],
      prRepository: t[1],
      provider: codeChangeProviderFromUrl(t[0]),
    }
  }
  return null
}

/**
 * Parses a PR/MR reference from a string for --worktree.
 * Returns the PR/MR number or null if the string is not a recognized reference.
 */
export function parsePRReference(input: string): number | null {
  const fromUrl = parseCodeChangeUrl(input.trim())
  if (fromUrl) return fromUrl.prNumber

  // GitHub-style PR URL (strict path: owner/repo/pull/N only)
  const urlMatch = input.match(
    /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)\/?(?:[?#].*)?$/i,
  )
  if (urlMatch?.[1]) {
    return parseInt(urlMatch[1], 10)
  }

  // #N (GitHub) or !N (GitLab MR shorthand)
  const shortMatch = input.match(/^[#!](\d+)$/)
  if (shortMatch?.[1]) {
    return parseInt(shortMatch[1], 10)
  }

  return null
}

/** densable identifier prefix for agents display: GitLab uses !N, else #N */
export function codeChangeNumberPrefix(
  provider: CodeChangeProvider,
): '!' | '#' {
  return provider === 'gitlab' ? '!' : '#'
}

export function generateTmuxSessionName(
  repoPath: string,
  branch: string,
): string {
  const repoName = basename(repoPath)
  const combined = `${repoName}_${branch}`
  const sanitized = combined.replace(/[/.]/g, '_')
  // Prevent `-`-prefixed repo directories from injecting tmux options when
  // passed to `tmux new-session -s` / `has-session -t` / `kill-session -t`.
  return sanitized.startsWith('-') ? `_${sanitized}` : sanitized
}

function isSafeTmuxArg(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !value.includes('\0')
}

export async function isTmuxAvailable(): Promise<boolean> {
  const { code } = await execFileNoThrow('tmux', ['-V'])
  return code === 0
}

export function getTmuxInstallInstructions(): string {
  const platform = getPlatform()
  switch (platform) {
    case 'macos':
      return 'Install tmux with: brew install tmux'
    case 'linux':
    case 'wsl':
      return 'Install tmux with: sudo apt install tmux (Debian/Ubuntu) or sudo dnf install tmux (Fedora/RHEL)'
    case 'windows':
      return 'tmux is not natively available on Windows. Consider using WSL or Cygwin.'
    default:
      return 'Install tmux using your system package manager.'
  }
}

export async function createTmuxSessionForWorktree(
  sessionName: string,
  worktreePath: string,
): Promise<{ created: boolean; error?: string }> {
  if (!isSafeTmuxArg(sessionName) || !isSafeTmuxArg(worktreePath)) {
    return {
      created: false,
      error: 'Invalid tmux session name or worktree path',
    }
  }
  const { code, stderr } = await execFileNoThrow('tmux', [
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-c',
    worktreePath,
  ])

  if (code !== 0) {
    return { created: false, error: stderr }
  }

  return { created: true }
}

export async function killTmuxSession(sessionName: string): Promise<boolean> {
  if (!isSafeTmuxArg(sessionName)) {
    return false
  }
  const { code } = await execFileNoThrow('tmux', [
    'kill-session',
    '-t',
    sessionName,
  ])
  return code === 0
}
