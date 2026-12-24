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
