import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as bootstrapState from '../../../bootstrap/state.js'
import { isEligibleBridgeMessage } from '../../../bridge/bridgeMessaging.js'
import { quoteGitRootForShell } from '../../../cli/handlers/pluginTag.js'
import {
  collectPluginDetailsComponents,
  serializeValidationReport,
} from '../../../cli/handlers/plugins.js'
import { getErrorGuidance } from '../../../commands/plugin/PluginErrors.js'
import { formatMcpSkillMenuName } from '../../../skills/mcpSkills.js'
import { loadSkillsFromSkillsDir } from '../../../skills/loadSkillsDir.js'
import {
  formatPluginNodePackageInstallFailure,
  checkClaudeAiHostedPluginUpdateAllowed,
} from '../../../services/plugins/pluginOperations.js'
import { isValidAttachmentPayload } from '../../conversationRecovery.js'
import {
  expandBracesBudgeted,
  parseFrontmatter,
} from '../../frontmatterParser.js'
import { groupHooksByEventAndMatcher } from '../../hooks/hooksConfigManager.js'
import { shouldIgnoreSkillWatchPath } from '../../skills/skillChangeDetector.js'
import { getToolSchemaCache } from '../../toolSchemaCache.js'
import { clearSessionCaches } from '../../../commands/clear/caches.js'
import { runPostCompactCleanup } from '../../../services/compact/postCompactCleanup.js'
import {
  getQualifiedOptionalDependencies,
  resolveOptionalDependencies,
} from '../dependencyResolver.js'
import {
  clearPluginSkillCollisionWarnings,
  getPluginSkillCollisionWarnings,
  loadSkillsFromDirectory,
} from '../loadPluginCommands.js'
import {
  copyDir,
  PLUGIN_COPY_BUDGET_DEFAULTS,
  PluginCopyBudgetExceededError,
} from '../loader/cachePaths.js'
import {
  formatSourceForDisplay,
  isClaudeAiHostedMarketplaceSource,
} from '../marketplaceHelpers.js'
import {
  BusyMarketplaceError,
  isWindowsTransientLockError,
  renameWithWindowsRetry,
  retryOnWindowsTransientLock,
  swapDirectoryWithRetry,
  withMarketplaceCacheLock,
} from '../marketplaceMoveRetry.js'
import {
  isModWatchedCodeOrJsonFile,
  leftoverModsWatchIgnored,
} from '../pluginDevMods.js'
import { analyzeModRegistrationsAndPromptEnter } from '../pluginHooksValidate.js'
import { substituteUserConfigInContent } from '../pluginOptionsStorage.js'
import {
  clearReservedSkillStartupNotices,
  getReservedSkillStartupNotices,
  isComputerUseSkillNameReserved,
  setComputerUseSkillReservationForTesting,
} from '../pluginReservedName.js'
import {
  hasMissingEnabledPluginFromMarketplace,
  reconcileMarketplaces,
} from '../reconciler.js'
import { PluginManifestSchema } from '../schemas.js'
import {
  collectPluginRunsSummary,
  formatPluginRunsLines,
} from '../validatePlugin.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'wave334-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Official 2.1.334 Wave 6B — Plugin CLI, Validate, Marketplace, Cache, Skills & Frontmatter', () => {
  beforeEach(() => {
    clearReservedSkillStartupNotices()
    clearPluginSkillCollisionWarnings()
    setComputerUseSkillReservationForTesting(undefined)
  })

  afterEach(() => {
    clearReservedSkillStartupNotices()
    clearPluginSkillCollisionWarnings()
    setComputerUseSkillReservationForTesting(undefined)
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#1: MCP skills format as server:skill for the / menu', () => {
    expect(formatMcpSkillMenuName('my-server', 'deploy')).toBe(
      'my-server:deploy',
    )
    expect(formatMcpSkillMenuName('My Server!', 'run')).toBe('My_Server_:run')
  })

  test('#43: sourceInstaller cleans up temp_* folders when post-download validation or move fails', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/utils/plugins/loader/sourceInstaller.ts'),
      'utf-8',
    )
    expect(src).toContain(
      'await rm(tempPath, { recursive: true, force: true })',
    )
    expect(src).toContain('rename(tempPath, finalPath)')
  })

  test('#49: plugin-cache-miss error guidance points to /reload-plugins', () => {
    const guidance = getErrorGuidance({
      type: 'plugin-cache-miss',
      source: 'demo@mkt',
      plugin: 'demo',
      installPath: '/tmp/demo',
    })
    expect(guidance).toContain('/reload-plugins')
    expect(guidance).not.toContain('Run /plugin')
  })

  test('#79, #220, #312, #476: Windows transient lock retry & concurrent marketplace lock serialize downloads', async () => {
    expect(isWindowsTransientLockError({ code: 'EPERM' }, 'win32')).toBe(true)
    expect(isWindowsTransientLockError({ code: 'EBUSY' }, 'win32')).toBe(true)
    expect(isWindowsTransientLockError({ code: 'EACCES' }, 'win32')).toBe(true)
    expect(isWindowsTransientLockError({ code: 'ENOENT' }, 'win32')).toBe(false)
    expect(isWindowsTransientLockError({ code: 'EBUSY' }, 'darwin')).toBe(false)

    let attempts = 0
    const res = await retryOnWindowsTransientLock(
      async () => {
        attempts++
        if (attempts < 3) {
          const err = new Error('busy') as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        return 'ok'
      },
      'rename marketplace',
      { platform: 'win32', retryDelaysMs: [1, 1, 1] },
    )
    expect(res).toBe('ok')
    expect(attempts).toBe(3)

    // Directory swap preserves integrity and replaces cleanly
    const dir = makeTempDir()
    const staging = join(dir, 'staging')
    const dest = join(dir, 'dest')
    mkdirSync(staging, { recursive: true })
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(staging, 'new.txt'), 'v2')
    writeFileSync(join(dest, 'old.txt'), 'v1')
    await swapDirectoryWithRetry({
      fetchedPath: staging,
      finalPath: dest,
      platform: 'darwin',
    })
    expect(existsSync(join(dest, 'new.txt'))).toBe(true)
    expect(existsSync(join(dest, 'old.txt'))).toBe(false)

    // Rename helper works
    const f1 = join(dir, 'a.txt')
    const f2 = join(dir, 'b.txt')
    writeFileSync(f1, 'hello')
    await renameWithWindowsRetry(f1, f2, { platform: 'darwin' })
    expect(readFileSync(f2, 'utf-8')).toBe('hello')

    // Concurrent lock serializes or raises BusyMarketplaceError on timeout
    const lockDir = join(dir, 'locks', 'mkt-a.lock')
    mkdirSync(join(dir, 'locks'), { recursive: true })
    await withMarketplaceCacheLock(
      lockDir,
      async () => {
        await expect(
          withMarketplaceCacheLock(lockDir, async () => 'second', {
            timeoutMs: 30,
            pollMs: 10,
          }),
        ).rejects.toBeInstanceOf(BusyMarketplaceError)
      },
      { timeoutMs: 200, pollMs: 10 },
    )
  })

  test('#105: computer-use reserved skill name is skipped and records rename startup notice', async () => {
    setComputerUseSkillReservationForTesting(true)
    expect(isComputerUseSkillNameReserved()).toBe(true)

    const dir = makeTempDir()
    const skillDir = join(dir, 'computer-use')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: computer-use\ndescription: User skill\n---\nBody\n',
    )
    const okSkillDir = join(dir, 'my-other-skill')
    mkdirSync(okSkillDir, { recursive: true })
    writeFileSync(
      join(okSkillDir, 'SKILL.md'),
      '---\nname: my-other-skill\ndescription: Other\n---\nBody\n',
    )

    const loaded = await loadSkillsFromSkillsDir(dir, 'userSettings')
    expect(loaded.map(s => s.skill.name)).toEqual(['my-other-skill'])
    const notices = getReservedSkillStartupNotices()
    expect(notices.length).toBeGreaterThanOrEqual(1)
    expect(notices[0]).toContain('computer-use')
    expect(notices[0]?.toLowerCase()).toContain('rename')
  })

  test('#157: claude plugin validate collects and formats Runs list for hooks, MCP/LSP servers, and headersHelper', async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    const manifestPath = join(dir, '.claude-plugin', 'plugin.json')
    writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'runner-plugin',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: './scripts/check.sh' }],
            },
          ],
        },
        mcpServers: {
          docs: { command: 'npx', args: ['-y', '@acme/docs-mcp'] },
          remote: { type: 'http', url: 'https://mcp.example.com/sse' },
        },
        lspServers: {
          ts: { command: 'typescript-language-server', args: ['--stdio'] },
        },
      }),
    )

    const runs = await collectPluginRunsSummary(manifestPath, 'plugin')
    expect(runs).toBeDefined()
    expect(runs!.hooks.some(h => h.command === './scripts/check.sh')).toBe(true)
    expect(runs!.mcpServers.some(s => s.name === 'docs')).toBe(true)
    expect(
      runs!.mcpServers.some(s =>
        s.target.includes('https://mcp.example.com/sse'),
      ),
    ).toBe(true)
    expect(runs!.lspServers.some(s => s.name === 'ts')).toBe(true)

    const lines = formatPluginRunsLines(runs!)
    expect(lines.some(l => l.includes('./scripts/check.sh'))).toBe(true)
    expect(lines.some(l => l.includes('docs'))).toBe(true)
  })

  test('#160, #315, #319, #321: validate extracts spelled register names, marks dynamic calls unread, and detects ui.key Enter', () => {
    const source = `
      export function register(on) {
        on('session.start', async ($, e, next) => {
          await $.command.register({ name: 'deploy', description: 'Deploy' });
          await $.tool.register({ name: 'DeployTool', description: 'Tool' });
          await $.agent.register({ name: 'reviewer', description: 'Agent' });
          const dynName = 'dynamic';
          await $.command.register({ name: dynName, description: 'Dyn' });
          return next(e);
        });
        on('ui.key', { key: 'enter' }, async ($, e, next) => next(e));
      }
    `
    const analysis = analyzeModRegistrationsAndPromptEnter(
      'hooks/register.ts',
      source,
    )
    expect(analysis.registers.command).toEqual(['deploy'])
    expect(analysis.registers.tool).toEqual(['DeployTool'])
    expect(analysis.registers.agent).toEqual(['reviewer'])
    expect(analysis.registers.unread).toContain('command')
    expect(analysis.mayTakePromptEnter).toBe(true)
    expect(analysis.notes.some(n => n.includes('deploy'))).toBe(true)
    expect(analysis.notes.some(n => n.includes('Enter'))).toBe(true)

    // Fast path for files with no .register or ui.key
    const fast = analyzeModRegistrationsAndPromptEnter(
      'hooks/empty.ts',
      'export const x = 1;',
    )
    expect(fast.mayTakePromptEnter).toBe(false)
    expect(fast.notes).toEqual([])

    const jsonReport = serializeValidationReport(
      [
        {
          success: true,
          errors: [],
          warnings: [],
          filePath: '/tmp/plugin.json',
          fileType: 'plugin',
          modules: [
            {
              module: 'hooks/register.ts',
              registers: analysis.registers,
              mayTakePromptEnter: analysis.mayTakePromptEnter,
            },
          ],
        },
      ],
      { success: true, strict: false },
    ) as {
      results?: Array<{
        modules?: Array<{
          module: string
          registers?: { command?: string[]; unread?: string[] }
          mayTakePromptEnter?: boolean
        }>
      }>
    }
    expect(jsonReport.results?.[0]?.modules?.[0]?.registers?.command).toEqual([
      'deploy',
    ])
    expect(jsonReport.results?.[0]?.modules?.[0]?.registers?.unread).toContain(
      'command',
    )
    expect(jsonReport.results?.[0]?.modules?.[0]?.mayTakePromptEnter).toBe(true)
  })

  test('#234: --plugin-dir watcher ignores non-code/non-JSON build files', () => {
    expect(isModWatchedCodeOrJsonFile('/repo/mod/hooks/register.ts')).toBe(true)
    expect(isModWatchedCodeOrJsonFile('/repo/mod/manifest.json')).toBe(true)
    expect(isModWatchedCodeOrJsonFile('/repo/mod/pkg.wasm')).toBe(true)
    expect(isModWatchedCodeOrJsonFile('/repo/mod/target/debug/app.o')).toBe(
      false,
    )
    expect(isModWatchedCodeOrJsonFile('/repo/mod/dist/bundle.map')).toBe(false)

    const ignoreFn = leftoverModsWatchIgnored('/repo/mod', '/repo/mod/.log')
    const fileStats = {
      isFile: () => true,
    } as unknown as import('node:fs').Stats
    const dirStats = {
      isFile: () => false,
    } as unknown as import('node:fs').Stats
    expect(ignoreFn('/repo/mod/target/app.o', fileStats)).toBe(true)
    expect(ignoreFn('/repo/mod/hooks/register.ts', fileStats)).toBe(false)
    expect(ignoreFn('/repo/mod/hooks', dirStats)).toBe(false)
  })

  test('#247 + #519: CRLF frontmatter with unquoted colon/glob parses cleanly and nested braces expand', () => {
    const crlfDoc =
      '---\r\nname: my-rule\r\ndescription: Handles foo: bar cases\r\npaths: src/{a,b/{c,d}}/*.ts\r\n---\r\nBody text\r\n'
    const parsed = parseFrontmatter(crlfDoc)
    expect(parsed.frontmatter.name).toBe('my-rule')
    expect(parsed.frontmatter.description).toBe('Handles foo: bar cases')
    expect(parsed.frontmatter.paths).toBe('src/{a,b/{c,d}}/*.ts')
    expect(parsed.content.trim()).toBe('Body text')

    expect(
      expandBracesBudgeted('src/{a,b/{c,d}}/*.ts', {
        results: 64,
        bytes: 4096,
      }),
    ).toEqual(['src/a/*.ts', 'src/b/c/*.ts', 'src/b/d/*.ts'])
  })

  test('#267: cloud session suppresses marketplace fetch warning when no enabled plugin from it is missing', () => {
    expect(
      hasMissingEnabledPluginFromMarketplace(
        'mkt-a',
        { 'p1@mkt-a': true },
        new Set(['p1@mkt-a']),
      ),
    ).toBe(false)
    expect(
      hasMissingEnabledPluginFromMarketplace(
        'mkt-a',
        { 'p1@mkt-a': true },
        new Set(),
      ),
    ).toBe(true)
    expect(
      hasMissingEnabledPluginFromMarketplace(
        'mkt-a',
        { 'p1@mkt-a': false, 'p2@other-mkt': true },
        new Set(),
      ),
    ).toBe(false)

    const reconcilerSrc = readFileSync(
      join(process.cwd(), 'src/utils/plugins/reconciler.ts'),
      'utf-8',
    )
    expect(reconcilerSrc).toContain(
      'suppressFailureWarningWhenNoEnabledPluginMissing',
    )
    expect(reconcilerSrc).toContain('suppressedFailures')
    expect(typeof reconcileMarketplaces).toBe('function')
  })

  test('#279: optionalDependencies schema & resolver resolves ALL optional dependencies', async () => {
    const manifest = PluginManifestSchema().parse({
      name: 'host-plugin',
      optionalDependencies: ['opt-a', 'opt-b@other-mkt'],
    })
    expect(manifest.optionalDependencies).toEqual(['opt-a', 'opt-b@other-mkt'])
    expect(
      getQualifiedOptionalDependencies('host-plugin@main-mkt', manifest),
    ).toEqual(['opt-a@main-mkt', 'opt-b@other-mkt'])

    const resolved = await resolveOptionalDependencies(
      ['host-plugin@main-mkt'],
      async id => {
        if (id === 'host-plugin@main-mkt') {
          return {
            dependencies: [],
            optionalDependencies: [
              'opt-a@main-mkt',
              'opt-b@main-mkt',
              'opt-missing@main-mkt',
            ],
          }
        }
        if (id === 'opt-a@main-mkt' || id === 'opt-b@main-mkt') {
          return { dependencies: [] }
        }
        return null
      },
      new Set(['host-plugin@main-mkt']),
    )
    expect(resolved.installable).toEqual(['opt-a@main-mkt', 'opt-b@main-mkt'])
    expect(resolved.skipped).toEqual([
      { dependency: 'opt-missing@main-mkt', reason: 'not-found' },
    ])
  })

  test('#280: duplicate plugin skill names pick deterministically and record warning naming both folders', async () => {
    const root = makeTempDir()
    const skillsDir = join(root, 'skills')
    mkdirSync(join(skillsDir, 'b-folder'), { recursive: true })
    mkdirSync(join(skillsDir, 'a-folder'), { recursive: true })
    writeFileSync(
      join(skillsDir, 'a-folder', 'SKILL.md'),
      '---\nname: dup-skill\ndescription: From A\n---\nFrom A\n',
    )
    writeFileSync(
      join(skillsDir, 'b-folder', 'SKILL.md'),
      '---\nname: dup-skill\ndescription: From B\n---\nFrom B\n',
    )

    const loaded = await loadSkillsFromDirectory(
      skillsDir,
      'my-plugin',
      'my-plugin@mkt',
      { name: 'my-plugin' },
      root,
      new Set(),
    )
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.description).toContain('From A')
    const warnings = getPluginSkillCollisionWarnings()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain('a-folder')
    expect(warnings[0]?.message).toContain('b-folder')
  })

  test('#281: tool schema cache refreshes on main-thread compact and /clear', async () => {
    const cache = getToolSchemaCache()
    const entry = {
      name: 'DemoTool',
      description: 'v1',
      input_schema: { type: 'object' as const },
    }
    cache.set('DemoTool', entry)
    expect(cache.get('DemoTool')).toBeDefined()

    // Subagent compact does NOT clear main-thread tool schema cache
    runPostCompactCleanup('agent:subagent')
    expect(cache.get('DemoTool')).toBeDefined()

    // Main-thread compact refreshes tool schema cache
    runPostCompactCleanup('repl_main_thread')
    expect(cache.get('DemoTool')).toBeUndefined()

    cache.set('DemoTool', entry)
    expect(cache.get('DemoTool')).toBeDefined()
    clearSessionCaches()
    expect(cache.get('DemoTool')).toBeUndefined()
  })

  test('#283: bridge messaging filters internal meta/transcript-only/turnCompanion user messages', () => {
    expect(
      isEligibleBridgeMessage({
        type: 'user',
        uuid: '00000000-0000-0000-0000-000000000001',
        isMeta: true,
        message: { role: 'user', content: 'internal skill expansion' },
      } as unknown as Parameters<typeof isEligibleBridgeMessage>[0]),
    ).toBe(false)

    expect(
      isEligibleBridgeMessage({
        type: 'user',
        uuid: '00000000-0000-0000-0000-000000000002',
        turnCompanion: true,
        message: { role: 'user', content: 'skill companion text' },
      } as unknown as Parameters<typeof isEligibleBridgeMessage>[0]),
    ).toBe(false)

    expect(
      isEligibleBridgeMessage({
        type: 'user',
        uuid: '00000000-0000-0000-0000-000000000003',
        message: { role: 'user', content: 'hello from user' },
      } as unknown as Parameters<typeof isEligibleBridgeMessage>[0]),
    ).toBe(true)
  })

  test('#446: plugin update reports npm/bun package install failure clearly', () => {
    const msg = formatPluginNodePackageInstallFailure(
      'my-plugin',
      'bun',
      'exit code 1',
    )
    expect(msg).toContain('my-plugin')
    expect(msg).toContain('bun')
    expect(msg).toContain('exit code 1')
  })

  test('#464: installedPluginsManager uses strict disk read and original cwd for project/local installs', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/utils/plugins/installedPluginsManager.ts'),
      'utf-8',
    )
    expect(src).toContain('loadInstalledPluginsFromDiskStrict')
    expect(src).toContain('projectPath = getOriginalCwd()')
  })

  test('#485: claude plugin tag quotes repository paths with spaces', () => {
    expect(quoteGitRootForShell('/tmp/simple')).toBe('/tmp/simple')
    expect(quoteGitRootForShell('/tmp/my repo/plugin')).toBe(
      "'/tmp/my repo/plugin'",
    )
  })

  test('#486: claude plugin details lists agents named by file in plugin.json', async () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'custom-agents'), { recursive: true })
    writeFileSync(join(dir, 'custom-agents', 'reviewer.md'), '# Reviewer')

    const components = await collectPluginDetailsComponents({
      manifest: {
        name: 'agent-plugin',
        agents: ['./custom-agents/reviewer.md'],
      },
      path: dir,
    })
    expect(components.agents).toContain('reviewer')
  })

  test('#495: matcherless registered/plugin hooks bucket under empty matcher key', () => {
    const regSpy = spyOn(bootstrapState, 'getRegisteredHooks').mockReturnValue({
      Stop: [
        {
          matcher: '*',
          pluginRoot: '/tmp/plugin',
          pluginName: 'demo-plugin',
          hooks: [{ type: 'command', command: 'echo done' }],
        },
      ],
    } as ReturnType<typeof bootstrapState.getRegisteredHooks>)
    try {
      const grouped = groupHooksByEventAndMatcher(
        { sessionHooks: new Map() } as unknown as Parameters<
          typeof groupHooksByEventAndMatcher
        >[0],
        ['Bash'],
      )
      expect(grouped.Stop?.['']?.length).toBeGreaterThanOrEqual(1)
      expect(grouped.Stop?.['*']).toBeUndefined()
    } finally {
      regSpy.mockRestore()
    }
  })

  test('#517: claude.ai hosted marketplace allows re-download in another project and blocks changed plugin identity', () => {
    const src = {
      source: 'claudeai' as const,
      marketplaceId: 'mkt_123',
      pluginId: 'plugin_abc',
    }
    expect(isClaudeAiHostedMarketplaceSource(src)).toBe(true)
    expect(
      formatSourceForDisplay(
        src as unknown as Parameters<typeof formatSourceForDisplay>[0],
      ),
    ).toBe('claude.ai marketplace')

    // Same claude.ai plugin in another project is allowed to re-download/update
    const allowedInOtherProject = checkClaudeAiHostedPluginUpdateAllowed({
      source: src,
      installedClaudeAiPluginId: 'plugin_abc',
      targetProjectPath: '/proj-b',
      existingInstallProjects: ['/proj-a'],
    })
    expect(allowedInOtherProject.allowed).toBe(true)

    // Different claude.ai plugin identity is rejected
    const identityChanged = checkClaudeAiHostedPluginUpdateAllowed({
      source: src,
      installedClaudeAiPluginId: 'plugin_old',
      targetProjectPath: '/proj-a',
      existingInstallProjects: ['/proj-a'],
    })
    expect(identityChanged.allowed).toBe(false)
    expect(identityChanged.reason).toBe('claudeai_identity_changed')
  })

  test('#522: userConfig substitution uses schema defaults for unset keys', () => {
    const out = substituteUserConfigInContent(
      'endpoint=${user_config.baseUrl} retries=${user_config.retries}',
      { retries: 5 },
      {
        baseUrl: {
          type: 'string',
          description: 'URL',
          default: 'https://api.example.com',
        },
        retries: { type: 'number', description: 'Retries', default: 2 },
      },
    )
    expect(out).toBe('endpoint=https://api.example.com retries=5')
  })

  test('#537: skill watcher ignores .git inside watched dir but does NOT ignore .git in ancestor path', () => {
    const watched = ['/tmp/repo/.git/worktrees/wt1/.claude/skills']
    expect(
      shouldIgnoreSkillWatchPath(
        '/tmp/repo/.git/worktrees/wt1/.claude/skills/my-skill/SKILL.md',
        undefined,
        '/tmp/user-skills',
        watched,
      ),
    ).toBe(false)
    expect(
      shouldIgnoreSkillWatchPath(
        '/tmp/repo/.git/worktrees/wt1/.claude/skills/.git/HEAD',
        undefined,
        '/tmp/user-skills',
        watched,
      ),
    ).toBe(true)
  })

  test('#541: skill_listing attachment accepts more than 4096 skill names', () => {
    const names = Array.from({ length: 5000 }, (_, i) => `skill-${i}`)
    expect(
      isValidAttachmentPayload({
        type: 'skill_listing',
        content: 'skills',
        skillCount: 5000,
        isInitial: true,
        skillNames: names,
      }),
    ).toBe(true)
  })

  test('#542: plugin copy budget enforces max entry count and max byte count', async () => {
    expect(PLUGIN_COPY_BUDGET_DEFAULTS).toEqual({
      entries: 20_000,
      bytes: 536_870_912,
    })
    const dir = makeTempDir()
    const srcDir = join(dir, 'src')
    const dstDir = join(dir, 'dst')
    mkdirSync(srcDir, { recursive: true })
    writeFileSync(join(srcDir, 'a.txt'), '1234567890')
    writeFileSync(join(srcDir, 'b.txt'), '1234567890')
    writeFileSync(join(srcDir, 'c.txt'), '1234567890')

    await expect(
      copyDir(srcDir, dstDir, { entries: 2, bytes: 1024 }),
    ).rejects.toBeInstanceOf(PluginCopyBudgetExceededError)

    await expect(
      copyDir(srcDir, join(dir, 'dst2'), { entries: 100, bytes: 15 }),
    ).rejects.toBeInstanceOf(PluginCopyBudgetExceededError)
  })
})
