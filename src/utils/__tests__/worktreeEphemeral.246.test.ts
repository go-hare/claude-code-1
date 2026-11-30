/**
 * densable 2.1.246 #16 — official FMs ephemeral slug list.
 *
 * Official:
 *   FMs=[/^agent-a[0-9a-f]{16}$/, /^agent-a[0-9a-f]{7}$/,
 *        /^wf_[0-9a-f]{8}-[0-9a-f]{3}-\d+$/, /^wf-\d+$/,
 *        /^bridge-[A-Za-z0-9_]+(-[A-Za-z0-9_]+)*$/,
 *        /^job-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
 *        /^bg-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/]
 *
 * User-named EnterWorktree slugs (wf-myfeature, feature) still miss.
 *
 * Slu / vjr / xMs / $jr / zr: reapJobWorktree.246.test.ts.
 * Do not wire Slu into cleanupStaleAgentWorktrees.
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const utilsDir = join(import.meta.dir, '..')
const src = [
  readFileSync(join(utilsDir, 'worktree.ts'), 'utf8'),
  ...readdirSync(join(utilsDir, 'worktree'))
    .filter(f => f.endsWith('.ts'))
    .sort()
    .map(f => readFileSync(join(utilsDir, 'worktree', f), 'utf8')),
].join('\n')

const cleanupAndReapingSrc = readFileSync(
  join(utilsDir, 'worktree', 'cleanupAndReaping.ts'),
  'utf8',
)

const FMs = [
  /^agent-a[0-9a-f]{16}$/,
  /^agent-a[0-9a-f]{7}$/,
  /^wf_[0-9a-f]{8}-[0-9a-f]{3}-\d+$/,
  /^wf-\d+$/,
  /^bridge-[A-Za-z0-9_]+(-[A-Za-z0-9_]+)*$/,
  /^job-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
  /^bg-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
]

function isEphemeral(slug: string): boolean {
  return FMs.some(p => p.test(slug))
}

describe('worktree ephemeral slugs (2.1.246 FMs)', () => {
  test('source-locks official FMs extras', () => {
    expect(src).toContain('/^agent-a[0-9a-f]{16}$/')
    expect(src).toContain('/^agent-a[0-9a-f]{7}$/')
    expect(src).toContain('/^bg-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/')
    expect(src).toContain('cleanupStaleAgentWorktrees')
    expect(src).toContain('reapJobWorktreeIfSafe')
    expect(src).toContain('resetResumedWorktreeIfFullyUpstream')
    expect(src).toContain('CLAUDE_BASE')
    const blu = cleanupAndReapingSrc.indexOf(
      'export async function cleanupStaleAgentWorktrees(',
    )
    expect(blu).toBeGreaterThan(-1)
    const bluSlice = cleanupAndReapingSrc.slice(blu)
    expect(bluSlice).not.toContain('reapJobWorktreeIfSafe(')
    expect(bluSlice).toContain('isJobWorktreeSafeToReap(')
    expect(bluSlice).toContain('releaseStaleClaudeWorktreeLocks(')
    expect(bluSlice).toContain('restoreWorktreeConfigExtension(')
    expect(bluSlice).toContain("'stale_cleanup'")
    expect(src).toContain('removeAgentWorktreeWithoutGitRoot(')
    expect(src).toContain('isWorktreePathRemovable(')
    expect(src).toContain('findWorktreePathSymlinkComponent(')
    expect(src).toContain('executeWorktreeRemoveHook(')
    const hooksSrc = [
      '../hooks.ts',
      '../hooks/hookCore.ts',
      '../hooks/hookShellRunner.ts',
      '../hooks/hookOutputProcessor.ts',
      '../hooks/hookConfigRegistry.ts',
      '../hooks/hookModelSlotPool.ts',
      '../hooks/hookEngine.ts',
      '../hooks/hookEntryExecutor.ts',
      '../hooks/hookOutsideReplEngine.ts',
      '../hooks/hookToolEvents.ts',
      '../hooks/hookSessionAndPromptEvents.ts',
      '../hooks/hookLifecycleEvents.ts',
    ]
      .map(rel => readFileSync(join(import.meta.dir, rel), 'utf8'))
      .join('\n')
    expect(hooksSrc).toContain('hasWorktreeRemoveHook()')
    expect(src).toContain('async function deleteWorktreeBranch(')
    expect(src).toContain('teardownFailedWorktreeCreate(')
    expect(src).toContain('isProcessGone(')
  })

  test('official ephemeral slugs match; user EnterWorktree slugs do not', () => {
    expect(isEphemeral(`agent-a${'a'.repeat(16)}`)).toBe(true)
    expect(isEphemeral('agent-a1b2c3d4')).toBe(true)
    expect(isEphemeral('wf_deadbeef-abc-1')).toBe(true)
    expect(isEphemeral('wf-3')).toBe(true)
    expect(isEphemeral('bridge-session_id')).toBe(true)
    expect(isEphemeral('job-template.v1-abcd1234')).toBe(true)
    expect(isEphemeral('bg-my-session-abcd1234')).toBe(true)
    expect(isEphemeral('wf-myfeature')).toBe(false)
    expect(isEphemeral('feature')).toBe(false)
    expect(isEphemeral('my-worktree')).toBe(false)
  })
})
