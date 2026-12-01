import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

describe('setup 2.1.300 alignment (#778)', () => {
  test('setup.ts resolves --plugin-dir paths and calls loadPluginHooks() before worktree creation', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'setup.ts'), 'utf8')
    // 2.1.325 #2299 extracted loadPluginHooks() into registerWorktreeHooksAhead()
    const helperIdx = src.indexOf('async function registerWorktreeHooksAhead(')
    const helperLoadHooksIdx = src.indexOf('await loadPluginHooks()', helperIdx)
    const worktreeIdx = src.indexOf('if (worktreeEnabled)')
    const resolveInlineIdx = src.indexOf('setInlinePlugins(', worktreeIdx)
    const registerAheadIdx = src.indexOf(
      'await registerWorktreeHooksAhead()',
      worktreeIdx,
    )
    const hasHookIdx = src.indexOf('hasWorktreeCreateHook()', worktreeIdx)

    expect(helperIdx).toBeGreaterThan(-1)
    expect(helperLoadHooksIdx).toBeGreaterThan(helperIdx)
    expect(worktreeIdx).toBeGreaterThan(-1)
    expect(resolveInlineIdx).toBeGreaterThan(worktreeIdx)
    expect(registerAheadIdx).toBeGreaterThan(resolveInlineIdx)
    expect(hasHookIdx).toBeGreaterThan(registerAheadIdx)
  })
})
