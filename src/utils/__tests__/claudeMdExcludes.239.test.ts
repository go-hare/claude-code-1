/**
 * densable 2.1.239 #38 — OLp/b4v already in tip (realpath prefix on
 * absolute claudeMdExcludes). Changelog restatement; lock the gold.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('densable 2.1.239 #38 claudeMdExcludes symlink (OLp/b4v)', () => {
  test('claudemd.ts has official OLp type gate + b4v realpath expand', () => {
    const src = readFileSync(join(import.meta.dir, '../claudemd.ts'), 'utf8')
    expect(src).toContain(
      "type !== 'User' && type !== 'Project' && type !== 'Local'",
    )
    // Official 2.1.326 (#122): per-pattern safe-glob loop over expandedPatterns
    expect(src).toContain(
      'const expandedPatterns = resolveExcludePatterns(patterns)',
    )
    expect(src).toContain('for (const pat of expandedPatterns)')
    expect(src).toContain('picomatch.isMatch(normalizedPath, pat, matchOpts)')
    // Official 2.1.290: hardened realpath resolution via safeResolvePath + unresolved-symlink guard
    expect(src).toContain('const resolved = safeResolvePath(fs, dirToResolve)')
    expect(src).toContain('isUnresolvedSymlink(resolved)')
    expect(src).toContain('normalized.search(/[*?{[]/)')
  })
})
