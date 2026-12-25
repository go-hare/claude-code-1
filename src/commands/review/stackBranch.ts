/**
 * Official 2.1.347 (#583): Detect whether the checked-out branch is a layer in
 * a Graphite or git-town stack so `/code-review` with no target reviews only
 * the current branch layer on top of its stacked parent.
 *
 * For the entire stack: `/code-review origin/main...HEAD plus uncommitted changes`
 * (or `/code-review --stack`).
 */

import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { getCwd } from '../../utils/cwd.js'
import { gitExe } from '../../utils/git.js'

export type StackedBranchTool = 'graphite' | 'git-town'

export type StackedBranchInfo = {
  tool: StackedBranchTool
  currentBranch: string
  parentBranch: string
  defaultBase: string
}

/**
 * Parse a Graphite `refs/branch-metadata/<branch>` JSON blob to extract its
 * parent branch name. Supports both `parentBranchName` and `options.parent` /
 * `parent` keys.
 */
export function parseGraphiteBranchMetadata(rawJson: string): string | null {
  const trimmed = rawJson.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as {
      parentBranchName?: unknown
      parent?: unknown
      options?: { parent?: unknown }
    }
    const candidate =
      typeof parsed.parentBranchName === 'string'
        ? parsed.parentBranchName
        : typeof parsed.options?.parent === 'string'
          ? parsed.options.parent
          : typeof parsed.parent === 'string'
            ? parsed.parent
            : null
    const clean = candidate?.trim()
    return clean ? clean : null
  } catch {
    return null
  }
}

/**
 * Parse a git-town parent config value (`git config --get git-town-branch.<branch>.parent`).
 */
export function parseGitTownParentConfig(raw: string): string | null {
  const clean = raw.trim()
  return clean ? clean : null
}

function isSameBranchAsDefaultBase(
  branch: string,
  defaultBase: string,
): boolean {
  const norm = (s: string) =>
    s.replace(/^refs\/(?:heads|remotes\/origin)\//, '').replace(/^origin\//, '')
  return norm(branch) === norm(defaultBase)
}

/**
 * Pure helper to determine whether a detected parent branch represents a
 * non-trunk stacked layer that `/code-review` should review on its own.
 */
export function resolveStackedBranchInfo(params: {
  currentBranch: string
  graphiteParent?: string | null
  gitTownParent?: string | null
  defaultBase?: string
}): StackedBranchInfo | null {
  const currentBranch = params.currentBranch.trim()
  if (!currentBranch || currentBranch === 'HEAD') {
    return null
  }
  const defaultBase =
    (params.defaultBase ?? 'origin/main').trim() || 'origin/main'
  if (isSameBranchAsDefaultBase(currentBranch, defaultBase)) {
    return null
  }

  const graphite = params.graphiteParent?.trim() || null
  if (graphite && graphite !== currentBranch) {
    return {
      tool: 'graphite',
      currentBranch,
      parentBranch: graphite,
      defaultBase,
    }
  }

  const gitTown = params.gitTownParent?.trim() || null
  if (gitTown && gitTown !== currentBranch) {
    return {
      tool: 'git-town',
      currentBranch,
      parentBranch: gitTown,
      defaultBase,
    }
  }

  return null
}

/**
 * Official 2.1.347 (#583) prompt guidance when reviewing a single layer of a
 * Graphite or git-town stack.
 */
export function formatStackedBranchReviewInstructions(
  info: StackedBranchInfo,
): string {
  const fullStackCmd = `/code-review ${info.defaultBase}...HEAD plus uncommitted changes`
  return [
    `The checked-out branch is one layer of a stack of branches (${info.tool}). Review this layer alone. Its diff is \`git diff ${info.parentBranch}...HEAD\` plus uncommitted changes.`,
    `This review covers only what \`${info.currentBranch}\` adds on top of \`${info.parentBranch}\`. \`${fullStackCmd}\` reviews it together with the branches beneath. Tell the user this in one short line.`,
    `The layers below this one are each reviewed on their own. Read their code for context, but report no problem on a line that they introduced, not even as pre-existing. This branch's own pull or merge request is still where \`--comment\` posts.`,
  ].join('\n')
}

/**
 * Detect whether `cwd` is on a stacked Graphite or git-town branch.
 * Best-effort: returns `null` outside git repos or when no stack metadata exists.
 */
export async function detectStackedBranchParent(
  cwd: string = getCwd(),
): Promise<StackedBranchInfo | null> {
  const git = gitExe()
  const branchRes = await execFileNoThrowWithCwd(
    git,
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    { cwd, timeout: 3000 },
  )
  if (branchRes.code !== 0) return null
  const currentBranch = branchRes.stdout.trim()
  if (!currentBranch || currentBranch === 'HEAD') return null

  const [graphiteRes, gitTownRes, defaultHeadRes] = await Promise.all([
    execFileNoThrowWithCwd(
      git,
      ['show', `refs/branch-metadata/${currentBranch}`],
      { cwd, timeout: 3000 },
    ),
    execFileNoThrowWithCwd(
      git,
      ['config', '--get', `git-town-branch.${currentBranch}.parent`],
      { cwd, timeout: 3000 },
    ),
    execFileNoThrowWithCwd(
      git,
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd, timeout: 3000 },
    ),
  ])

  const graphiteParent =
    graphiteRes.code === 0
      ? parseGraphiteBranchMetadata(graphiteRes.stdout)
      : null
  const gitTownParent =
    gitTownRes.code === 0 ? parseGitTownParentConfig(gitTownRes.stdout) : null
  const defaultBase =
    defaultHeadRes.code === 0 && defaultHeadRes.stdout.trim()
      ? defaultHeadRes.stdout.trim()
      : 'origin/main'

  return resolveStackedBranchInfo({
    currentBranch,
    graphiteParent,
    gitTownParent,
    defaultBase,
  })
}

export type ShallowCloneBranchIssue = {
  isShallow: boolean
  hasMergeBase: boolean
  baseRef: string
  targetRef: string
}

/**
 * Pure helper for official 2.1.346 (#624): classify whether reviewing a branch
 * in a shallow clone lacks a common merge-base (which would otherwise cause a
 * two-dot diff or empty-tree fallback to report unrelated commits that the
 * branch never made).
 */
export function resolveShallowCloneBranchIssue(params: {
  isShallow: boolean
  hasMergeBase: boolean
  baseRef: string
  targetRef: string
}): ShallowCloneBranchIssue | null {
  if (!params.isShallow || params.hasMergeBase) {
    return null
  }
  return {
    isShallow: true,
    hasMergeBase: false,
    baseRef: params.baseRef,
    targetRef: params.targetRef,
  }
}

/**
 * Official 2.1.346 (#624): prompt instructions when `/code-review` targets a
 * branch in a shallow clone whose merge-base with the base branch is missing.
 */
export function formatShallowCloneReviewInstructions(
  issue: ShallowCloneBranchIssue,
): string {
  return [
    `This repository is a shallow clone and \`git merge-base ${issue.baseRef} ${issue.targetRef}\` found no common ancestor.`,
    `Do NOT fall back to a two-dot diff (\`git diff ${issue.baseRef} ${issue.targetRef}\`) or diff against the empty tree — that includes commits on \`${issue.baseRef}\` and unrelated history that \`${issue.targetRef}\` never made.`,
    `Instead, inspect only the commits introduced on \`${issue.targetRef}\` itself (e.g. \`git log --first-parent --no-merges ${issue.targetRef}\` up to the shallow boundary plus any uncommitted changes via \`git diff HEAD\`), and note in one short line that this is a shallow clone without a shared merge-base (suggesting \`git fetch --unshallow\` or \`git fetch --deepen=50\` for a full branch comparison).`,
  ].join('\n')
}

/**
 * Official 2.1.346 (#624): detect when `/code-review` is reviewing a branch
 * in a shallow git clone without a merge-base against the base ref.
 */
export async function detectShallowCloneBranchIssue(
  params: {
    target?: string
    base?: string
    stackedParent?: string
    cwd?: string
  } = {},
): Promise<ShallowCloneBranchIssue | null> {
  const cwd = params.cwd ?? getCwd()
  const git = gitExe()
  const shallowRes = await execFileNoThrowWithCwd(
    git,
    ['rev-parse', '--is-shallow-repository'],
    { cwd, timeout: 3000 },
  )
  if (shallowRes.code !== 0 || shallowRes.stdout.trim() !== 'true') {
    return null
  }

  let baseRef = params.base?.trim() || params.stackedParent?.trim()
  let targetRef = 'HEAD'
  const rawTarget = params.target?.trim() ?? ''

  if (rawTarget) {
    // Skip URLs, PR numbers, or obvious file paths
    if (
      /^https?:\/\//i.test(rawTarget) ||
      /^#?\d+$/.test(rawTarget) ||
      /^!\d+$/.test(rawTarget)
    ) {
      return null
    }
    const threeDot = rawTarget.split('...')
    if (threeDot.length === 2 && threeDot[0] && threeDot[1]) {
      baseRef = threeDot[0].trim()
      targetRef = threeDot[1].trim()
    } else if (!rawTarget.includes(' ')) {
      // Check if rawTarget is a branch/ref rather than a file path
      const refCheck = await execFileNoThrowWithCwd(
        git,
        ['rev-parse', '--verify', '--quiet', `${rawTarget}^{commit}`],
        { cwd, timeout: 3000 },
      )
      if (refCheck.code !== 0) {
        return null
      }
      targetRef = rawTarget
    } else {
      return null
    }
  }

  if (!baseRef) {
    const defaultHeadRes = await execFileNoThrowWithCwd(
      git,
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd, timeout: 3000 },
    )
    baseRef =
      defaultHeadRes.code === 0 && defaultHeadRes.stdout.trim()
        ? defaultHeadRes.stdout.trim()
        : 'origin/main'
  }

  const baseExists = await execFileNoThrowWithCwd(
    git,
    ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`],
    { cwd, timeout: 3000 },
  )
  if (baseExists.code !== 0) {
    return resolveShallowCloneBranchIssue({
      isShallow: true,
      hasMergeBase: false,
      baseRef,
      targetRef,
    })
  }

  const mergeBaseRes = await execFileNoThrowWithCwd(
    git,
    ['merge-base', baseRef, targetRef],
    { cwd, timeout: 3000 },
  )
  return resolveShallowCloneBranchIssue({
    isShallow: true,
    hasMergeBase: mergeBaseRes.code === 0 && mergeBaseRes.stdout.trim() !== '',
    baseRef,
    targetRef,
  })
}
