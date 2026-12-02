import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import type { ToolPermissionContext } from 'src/Tool.js'
import {
  findReviewMd,
  isValidGitDiffRange,
  reviewMdSection,
} from 'src/commands/review/reviewMd.js'
import type { MCPServerConnection } from 'src/services/mcp/types.js'
import {
  CLAUDE_ARTIFACTS_MCP_SERVER_NAME,
  DESIGN_SYNC_CONNECT_MAX_WAIT_MS,
  DESIGN_SYNC_STILL_CONNECTING_PROMPT,
  DESIGN_SYSTEM_PUBLISH_LIMITS,
  getDesignSyncConnectWaitMs,
  sessionOnceArtifactsServerSettles,
} from 'src/skills/bundled/design-sync/designSyncRoad.js'
import { DESIGN_SYNC_FILES } from 'src/skills/bundled/goldSkillMarkdown.js'
import { AbortError } from 'src/utils/errors.js'

const EMPTY_PERMS: ToolPermissionContext = {
  mode: 'default',
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: false,
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

function createRepoWithOriginHead(setup: (dir: string) => void): {
  root: string
  repo: string
  defaultCommit: string
} {
  const root = mkdtempSync(join(tmpdir(), 'review-md-334-'))
  const bare = join(root, 'origin.git')
  const repo = join(root, 'work')
  mkdirSync(bare, { recursive: true })
  mkdirSync(repo, { recursive: true })
  runGitSync(bare, ['init', '--bare', '--initial-branch=main'])
  runGitSync(repo, ['init', '--initial-branch=main'])
  runGitSync(repo, ['remote', 'add', 'origin', bare])
  setup(repo)
  runGitSync(repo, ['add', '-A'])
  runGitSync(repo, ['commit', '-m', 'initial'])
  runGitSync(repo, ['push', '-u', 'origin', 'main'])
  runGitSync(repo, ['remote', 'set-head', 'origin', 'main'])
  const defaultCommit = runGitSync(repo, ['rev-parse', 'HEAD'])
  return { root, repo, defaultCommit }
}

describe('Wave 2A (2.1.333–2.1.334): /code-review REVIEW.md (#151, #425)', () => {
  test('#151: discovers root REVIEW.md and @-referenced sibling file on origin default branch', async () => {
    const { root, repo, defaultCommit } = createRepoWithOriginHead(dir => {
      writeFileSync(
        join(dir, 'REVIEW.md'),
        '# Review rules\n\n@security-rules.md\nCheck all error paths.\n',
      )
      writeFileSync(join(dir, 'security-rules.md'), 'Never log credentials.\n')
    })
    try {
      const found = await findReviewMd('', EMPTY_PERMS, {
        cwd: repo,
        originalCwd: repo,
        timeOrigin: Date.now() + 60_000,
        isUntrusted: false,
        claudeMdDisabled: false,
        projectSettingsEnabled: true,
      })
      expect(found).toBeDefined()
      expect(found && 'commit' in found).toBe(true)
      if (found && 'commit' in found) {
        expect(found.commit).toBe(defaultCommit)
        expect(found.files.map(f => f.name)).toEqual([
          'REVIEW.md',
          'security-rules.md',
        ])
        expect(found.mayLower).toBe(true)

        const section = reviewMdSection(found, true, false)
        expect(section).toContain('## REVIEW.md')
        expect(section).toContain(`git show ${defaultCommit}:REVIEW.md`)
        expect(section).toContain(`git show ${defaultCommit}:security-rules.md`)
        expect(section).toContain(
          `Followed REVIEW.md from the default branch at ${defaultCommit.slice(0, 12)}`,
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('#151: refuses REVIEW.md when Read deny rule covers it', async () => {
    const { root, repo } = createRepoWithOriginHead(dir => {
      writeFileSync(join(dir, 'REVIEW.md'), 'Always flag TODOs.\n')
    })
    try {
      const deniedPerms: ToolPermissionContext = {
        ...EMPTY_PERMS,
        alwaysDenyRules: {
          userSettings: [`Read(//${repo.replace(/^\/+/, '')}/REVIEW.md)`],
        },
      }
      const found = await findReviewMd('', deniedPerms, {
        cwd: repo,
        originalCwd: repo,
        timeOrigin: Date.now() + 60_000,
        isUntrusted: false,
        claudeMdDisabled: false,
        projectSettingsEnabled: true,
      })
      expect(found).toEqual({
        whyNotFollowed: 'a Read deny rule covers it',
      })
      if (found) {
        const section = reviewMdSection(found, true, false)
        expect(section).toContain(
          "REVIEW.md wasn't followed: a Read deny rule covers it.",
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('#425: discovers folder-level REVIEW.md above committed changes and ignores vendor/', async () => {
    const { root, repo, defaultCommit } = createRepoWithOriginHead(dir => {
      mkdirSync(join(dir, 'packages/auth'), { recursive: true })
      mkdirSync(join(dir, 'packages/billing'), { recursive: true })
      mkdirSync(join(dir, 'vendor/lib'), { recursive: true })
      writeFileSync(
        join(dir, 'packages/auth/REVIEW.md'),
        'Verify constant-time token comparison.\n',
      )
      writeFileSync(
        join(dir, 'packages/billing/REVIEW.md'),
        'Check currency rounding.\n',
      )
      writeFileSync(
        join(dir, 'vendor/lib/REVIEW.md'),
        'Ignored vendor rules.\n',
      )
      writeFileSync(join(dir, 'packages/auth/login.ts'), 'export const v = 1\n')
      writeFileSync(join(dir, 'vendor/lib/dep.ts'), 'export const d = 1\n')
    })
    try {
      // Commit a change under packages/auth/ and vendor/lib/ on a branch
      runGitSync(repo, ['checkout', '-b', 'feat'])
      writeFileSync(
        join(repo, 'packages/auth/login.ts'),
        'export const v = 2\n',
      )
      writeFileSync(join(repo, 'vendor/lib/dep.ts'), 'export const d = 2\n')
      runGitSync(repo, ['add', '-A'])
      runGitSync(repo, ['commit', '-m', 'update auth and vendor'])

      const found = await findReviewMd('origin/HEAD...HEAD', EMPTY_PERMS, {
        cwd: repo,
        originalCwd: repo,
        timeOrigin: Date.now() + 60_000,
        isUntrusted: false,
        claudeMdDisabled: false,
        projectSettingsEnabled: true,
      })
      expect(found).toBeDefined()
      expect(found && 'commit' in found).toBe(true)
      if (found && 'commit' in found) {
        expect(found.files).toEqual([])
        // Only packages/auth/REVIEW.md applies (billing has no changed files; vendor/ is ignored)
        expect(found.folderFiles.map(f => f.name)).toEqual([
          'packages/auth/REVIEW.md',
        ])
        expect(found.mayLower).toBe(false)

        const section = reviewMdSection(found, true, false)
        expect(section).toContain(
          `git show ${defaultCommit}:packages/auth/REVIEW.md`,
        )
        expect(section).toContain('the REVIEW.md of 1 folder')
        expect(section).toContain("No folder's REVIEW.md lowers a severity")
      }

      // Non-range target (diffRange === undefined) explains folder REVIEW.md files were not read
      const nonRange = await findReviewMd(undefined, EMPTY_PERMS, {
        cwd: repo,
        originalCwd: repo,
        timeOrigin: Date.now() + 60_000,
        isUntrusted: false,
        claudeMdDisabled: false,
        projectSettingsEnabled: true,
      })
      expect(nonRange && 'whyNotFollowed' in nonRange).toBe(true)
      if (nonRange && 'whyNotFollowed' in nonRange) {
        expect(nonRange.whyNotFollowed).toContain(
          'for a target other than a range',
        )
      }

      expect(isValidGitDiffRange('origin/HEAD...HEAD')).toBe(
        'origin/HEAD...HEAD',
      )
      expect(isValidGitDiffRange('123')).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Wave 2A (2.1.334): /design-sync CSF factories (#448), connection wait (#466), 4,080 file limit (#467)', () => {
  test('#448: bundled story-imports.mjs supports CSF factories (definePreview / preview.meta / meta.story) and #.storybook/preview', () => {
    const storyImports = DESIGN_SYNC_FILES['lib/story-imports.mjs']
    expect(storyImports).toBeDefined()
    expect(storyImports).toContain('definePreview')
    expect(storyImports).toContain('FACTORY_STUB')
    expect(storyImports).toContain('namesDefinePreview')
    expect(storyImports).toContain("a.path.startsWith('#')")

    // Execute the exact INERT_STUB + FACTORY_STUB snippet to prove CSF factory composition works
    const inertMatch =
      /const INERT_STUB =([\s\S]*?);[\r\n]+\/\/ CSF factories/.exec(
        storyImports!,
      )
    const factoryMatch =
      /const FACTORY_STUB =([\s\S]*?);[\r\n]+\/\/ Only a file/.exec(
        storyImports!,
      )
    expect(inertMatch).not.toBeNull()
    expect(factoryMatch).not.toBeNull()

    const stubCode =
      // eslint-disable-next-line no-new-func
      new Function(
        `return (${inertMatch![1]}) + "\\n" + (${factoryMatch![1]})`,
      )() as string
    const mod = { exports: {} as Record<string, unknown> }
    // eslint-disable-next-line no-new-func
    new Function('module', stubCode)(mod)
    const definePreview = (
      mod.exports as {
        definePreview: (input: Record<string, unknown>) => {
          meta: (m: Record<string, unknown>) => {
            story: (s: Record<string, unknown>) => {
              args: Record<string, unknown>
              decorators: unknown[]
              extend: (more: Record<string, unknown>) => {
                args: Record<string, unknown>
              }
            }
          }
        }
      }
    ).definePreview

    const preview = definePreview({ args: { theme: 'light' } })
    const meta = preview.meta({
      args: { size: 'md' },
      decorators: [() => null],
    })
    const primary = meta.story({ args: { label: 'Save' } })
    expect(primary.args).toEqual({
      theme: 'light',
      size: 'md',
      label: 'Save',
    })
    expect(primary.decorators).toHaveLength(1)
    const extended = primary.extend({ args: { size: 'lg' } })
    expect(extended.args).toEqual({
      theme: 'light',
      size: 'lg',
      label: 'Save',
    })
  })

  test('#466: /design-sync waits up to 10s for pending claude-artifacts MCP server before giving up', async () => {
    expect(DESIGN_SYNC_CONNECT_MAX_WAIT_MS).toBe(10_000)
    const prev = process.env.MCP_TIMEOUT
    try {
      delete process.env.MCP_TIMEOUT
      expect(getDesignSyncConnectWaitMs()).toBe(10_000)
      process.env.MCP_TIMEOUT = '4000'
      expect(getDesignSyncConnectWaitMs()).toBe(4_000)
      process.env.MCP_TIMEOUT = '60000'
      expect(getDesignSyncConnectWaitMs()).toBe(10_000)
    } finally {
      if (prev === undefined) delete process.env.MCP_TIMEOUT
      else process.env.MCP_TIMEOUT = prev
    }

    // Pending -> transitions to connected after 2 polls => succeeds without "still connecting"
    let polls = 0
    const makeClient = (type: 'pending' | 'connected'): MCPServerConnection =>
      ({
        name: CLAUDE_ARTIFACTS_MCP_SERVER_NAME,
        type,
        config: { type: 'http', url: 'https://claude.ai/api/artifacts/mcp' },
      }) as unknown as MCPServerConnection

    const settled = await sessionOnceArtifactsServerSettles(
      {
        abortController: new AbortController(),
        options: {
          tools: [],
          mcpClients: [makeClient('pending')],
          refreshTools: () => [],
          refreshMcpClients: () => {
            polls++
            return [makeClient(polls >= 3 ? 'connected' : 'pending')]
          },
        },
      },
      { maxWaitMs: 1000, pollIntervalMs: 10 },
    )
    expect(settled.isConnecting).toBe(false)
    expect(polls).toBeGreaterThanOrEqual(3)

    // Still pending after maxWaitMs => reports isConnecting: true (triggers DESIGN_SYNC_STILL_CONNECTING_PROMPT)
    const timedOut = await sessionOnceArtifactsServerSettles(
      {
        abortController: new AbortController(),
        options: {
          tools: [],
          mcpClients: [makeClient('pending')],
          refreshTools: () => [],
          refreshMcpClients: () => [makeClient('pending')],
        },
      },
      { maxWaitMs: 35, pollIntervalMs: 10 },
    )
    expect(timedOut.isConnecting).toBe(true)
    expect(DESIGN_SYNC_STILL_CONNECTING_PROMPT).toContain('still connecting')

    // Aborted while waiting => throws AbortError
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    await expect(
      sessionOnceArtifactsServerSettles(
        {
          abortController: ac,
          options: {
            tools: [],
            mcpClients: [makeClient('pending')],
            refreshTools: () => [],
            refreshMcpClients: () => [makeClient('pending')],
          },
        },
        { maxWaitMs: 2000, pollIntervalMs: 10 },
      ),
    ).rejects.toBeInstanceOf(AbortError)
  })

  test('#467: /design-sync layout-preflight allows up to 4,080 files (up from 1,024)', async () => {
    expect(DESIGN_SYSTEM_PUBLISH_LIMITS.files).toBe(4080)
    expect(DESIGN_SYSTEM_PUBLISH_LIMITS.filesEditable).toBe(1008)

    const preflightSrc = DESIGN_SYNC_FILES['lib/layout-preflight.mjs']
    const cssSrc = DESIGN_SYNC_FILES['lib/layout-css.mjs']
    expect(preflightSrc).toBeDefined()
    expect(cssSrc).toBeDefined()

    const dir = mkdtempSync(join(tmpdir(), 'ds-preflight-334-'))
    try {
      writeFileSync(join(dir, 'layout-css.mjs'), cssSrc!)
      writeFileSync(join(dir, 'layout-preflight.mjs'), preflightSrc!)
      const mod = (await import(
        pathToFileURL(join(dir, 'layout-preflight.mjs')).href
      )) as {
        LIMITS: { files: number; filesEditable: number }
        preflight: (files: Map<string, Buffer>) => {
          errors: string[]
          warnings: string[]
        }
      }
      expect(mod.LIMITS.files).toBe(4080)
      expect(mod.LIMITS.filesEditable).toBe(1008)

      const okBuf = Buffer.from('ok\n', 'utf8')
      const makeFiles = (count: number) => {
        const map = new Map<string, Buffer>()
        for (let i = 0; i < count; i++) {
          map.set(`components/c${i}.txt`, okBuf)
        }
        return map
      }

      // 1,500 files (above old 1,024 cap): accepted with [MANY_FILES] warning, 0 errors
      const res1500 = mod.preflight(makeFiles(1500))
      expect(res1500.errors).toEqual([])
      expect(res1500.warnings.some(w => w.includes('[MANY_FILES]'))).toBe(true)

      // 4,080 files (exact cap): accepted with 0 errors
      const res4080 = mod.preflight(makeFiles(4080))
      expect(res4080.errors).toEqual([])

      // 4,081 files (over cap): rejected with [TOO_MANY_FILES]
      const res4081 = mod.preflight(makeFiles(4081))
      expect(res4081.errors.some(e => e.includes('[TOO_MANY_FILES]'))).toBe(
        true,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
