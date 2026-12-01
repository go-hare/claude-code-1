/**
 * densable 2.1.236 #4 — deleted-cwd recovery: fe>0 fail+reissue, fe===0 continue.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shellCwdRecoveredReissueMessage } from '../Shell.js'

describe('densable shell cwd recovery copy (236 #4)', () => {
  test('fe>0 user copy matches official gold', () => {
    expect(
      shellCwdRecoveredReissueMessage('/tmp/gone-session', '/home/u'),
    ).toBe(
      'Working directory "/tmp/gone-session" was deleted; shell cwd recovered to "/home/u". Re-issue your command (it will run from the recovered directory).',
    )
  })

  test('Shell.ts fails with reissue copy after deleted-cwd recovery (2.1.325 #2267 supersedes recoveredIdx > 0)', () => {
    const src = readFileSync(join(import.meta.dir, '../Shell.ts'), 'utf8')
    expect(src).toContain('if (agentWorktree && recoveredIdx === 0)')
    expect(src).toContain('setScopedCwd(recovered)')
    expect(src).toContain(
      'return createFailedCommand(shellCwdRecoveredReissueMessage(cwd, recovered))',
    )
    const setIdx = src.indexOf('setScopedCwd(recovered)')
    const msg = src.indexOf('shellCwdRecoveredReissueMessage', setIdx)
    expect(setIdx).toBeGreaterThan(-1)
    expect(msg).toBeGreaterThan(setIdx)
  })
})
