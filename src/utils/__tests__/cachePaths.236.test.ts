/**
 * densable 2.1.236 #4 — IHn: cache paths fall back to $n() when cwd() throws.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import {
  CACHE_PATHS,
  ensureCacheProjectDirSync,
  getCachePathCwd,
  tryProcessCwd,
} from '../cachePaths.js'
import {
  ECRYPTFS_MAX_FILENAME_BYTES,
  ensureProjectDirSync,
  getProjectsDir,
  resetEncryptedHomeFallbackForTests,
  shortenProjectDirPathOnENAMETOOLONG,
} from '../sessionStoragePortable.js'
import {
  getFsImplementation,
  setFsImplementation,
  setOriginalFsImplementation,
} from '../fsOperations.js'

afterEach(() => {
  setOriginalFsImplementation()
})

describe('densable IHn cache-path cwd (236 #4)', () => {
  test('getCachePathCwd returns live fs cwd when it works', () => {
    expect(getCachePathCwd()).toBe(getFsImplementation().cwd())
  })

  test('getCachePathCwd falls back to getOriginalCwd when cwd() throws', () => {
    const real = getFsImplementation()
    setFsImplementation({
      ...real,
      cwd() {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      },
    })
    expect(getCachePathCwd()).toBe(getOriginalCwd())
  })

  test('CACHE_PATHS.errors/mcpLogs do not throw when cwd() throws', () => {
    const real = getFsImplementation()
    setFsImplementation({
      ...real,
      cwd() {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      },
    })
    expect(() => CACHE_PATHS.errors()).not.toThrow()
    expect(() => CACHE_PATHS.mcpLogs('stdio-server')).not.toThrow()
    expect(CACHE_PATHS.errors()).toContain('errors')
    expect(CACHE_PATHS.mcpLogs('stdio-server')).toContain('mcp-logs-')
  })

  test('tryProcessCwd returns live process.cwd when it works', () => {
    expect(tryProcessCwd()).toBe(process.cwd())
  })

  test('clipboard/bg spawn sites use tryProcessCwd not bare process.cwd', () => {
    const files = [
      join(import.meta.dir, '../execFileNoThrow.ts'),
      join(import.meta.dir, '../../daemon/bgHandlers.ts'),
      join(import.meta.dir, '../../daemon/xSeSpawn.ts'),
      join(import.meta.dir, '../../daemon/daemonLock.ts'),
      join(import.meta.dir, '../../daemon/main.ts'),
      join(import.meta.dir, '../../daemon/ptyHost.ts'),
      join(import.meta.dir, '../bgCheckpoint.ts'),
    ]
    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      expect(src).toContain('tryProcessCwd')
    }
  })

  test('#16 shortenProjectDirPathOnENAMETOOLONG shortens nested subagents/ project segments and sessionStoragePortable has zero bare require()', () => {
    resetEncryptedHomeFallbackForTests()
    const portableSrc = readFileSync(
      join(import.meta.dir, '../sessionStoragePortable.ts'),
      'utf8',
    )
    expect(portableSrc).not.toMatch(/\brequire\s*\(/)

    const longProj = `-home-user-projects-${'very-long-segment-'.repeat(10)}repo`
    const nestedSubagents = join(
      getProjectsDir(),
      longProj,
      '11111111-2222-3333-4444-555555555555',
      'subagents',
    )
    const shortenedPath = shortenProjectDirPathOnENAMETOOLONG(nestedSubagents)
    expect(shortenedPath).not.toBeNull()
    expect(
      shortenedPath!.endsWith(
        join('11111111-2222-3333-4444-555555555555', 'subagents'),
      ),
    ).toBe(true)
    for (const seg of shortenedPath!.split(/[\\/]+/).filter(Boolean)) {
      expect(Buffer.byteLength(seg, 'utf8')).toBeLessThanOrEqual(
        ECRYPTFS_MAX_FILENAME_BYTES,
      )
    }

    const attempted: string[] = []
    const actual = ensureProjectDirSync(
      nestedSubagents,
      { recursive: true, mode: 0o700 },
      p => {
        attempted.push(p)
        if (p === nestedSubagents) {
          throw Object.assign(new Error('name too long'), {
            code: 'ENAMETOOLONG',
          })
        }
      },
    )
    expect(attempted).toHaveLength(2)
    expect(actual).toBe(shortenedPath!)
    resetEncryptedHomeFallbackForTests()
  })

  test('#16 ensureCacheProjectDirSync falls back to <=143-byte dir on ENAMETOOLONG', () => {
    const longCwd = `/home/user/encrypted/${'deep-nested-workspace-'.repeat(10)}app`
    const created: string[] = []
    const resolved = ensureCacheProjectDirSync(
      longCwd,
      '/tmp/claude-cache-test',
      ((p: string) => {
        created.push(p)
        if (created.length === 1) {
          throw Object.assign(new Error('name too long'), {
            code: 'ENAMETOOLONG',
          })
        }
        return undefined
      }) as typeof import('fs').mkdirSync,
    )
    expect(created).toHaveLength(2)
    const dirName = resolved.slice('/tmp/claude-cache-test/'.length)
    expect(Buffer.byteLength(dirName, 'utf8')).toBeLessThanOrEqual(
      ECRYPTFS_MAX_FILENAME_BYTES,
    )
  })
})
