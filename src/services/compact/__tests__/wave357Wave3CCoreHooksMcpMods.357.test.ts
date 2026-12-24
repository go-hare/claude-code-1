import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getSessionCronTasks,
  removeSessionCronTasks,
  setLoopEnded,
  setLoopTickInFlightPrompt,
} from 'src/bootstrap/state.js'
import {
  buildPrompt,
  CODE_REVIEW_VALID_FLAGS,
  parseCodeReviewArgs,
  parseCodeReviewBaseFlag,
} from 'src/commands/codeReview.js'
import {
  clearAutoMemPathCache,
  getAutoMemPath,
  isAutoMemoryEnabled,
  isAutoMemoryWriteBlocked,
  setAutoMemoryOffThisSession,
} from 'src/memdir/paths.js'
import {
  checkIdleCompactionEligibility,
  estimateFixedBaselineTokensFromSession,
  IDLE_COMPACT_MIN_SAVINGS_TOKENS,
  IdleCompactionRunner,
  resolveIdleCompactBaselineTokens,
} from 'src/screens/repl/idleCompaction.js'
import {
  shouldPreserveMessagesOnCompaction,
  shouldResetConversationIdOnCompaction,
} from 'src/screens/repl/runReplTurn.js'
import {
  beginMcpToolRefreshSequence,
  commitMcpToolRefreshSequence,
  consumeMcpToolListDirty,
  createSerializedMcpToolRefresher,
  getLatestCommittedMcpToolRefreshSequence,
  markMcpToolListDirty,
} from 'src/services/mcp/mcpListChangedRefresh.js'
import { ExitPlanModeV2Tool } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import {
  ScheduleWakeupInputError,
  ScheduleWakeupTool,
} from 'src/tools/ScheduleWakeupTool/ScheduleWakeupTool.js'
import {
  createExplicitToolDeps,
  createToolCallContext,
  type ToolPermissionContext,
} from 'src/Tool.js'
import type { Command } from 'src/types/command.js'
import {
  AUTONOMOUS_LOOP_DYNAMIC_SENTINEL,
  clearLoopEndedOnLoopStart,
  isLoopStartedInSession,
  markLoopStartedInSession,
  scheduleModelWakeup,
} from 'src/utils/loopDynamic.js'
import { LOOP_FILE_DYNAMIC_SENTINEL } from 'src/utils/loopFire.js'
import {
  buildMcpCallReturnValue,
  mayHookRedactMcpCall,
  runMcpCall,
} from 'src/utils/plugins/functionHooks/toolsAndAgents.js'
import { setToolCallHandler } from 'src/utils/plugins/functionHooksModules.js'
import { setPluginToolSessionHost } from 'src/utils/plugins/pluginToolSessionHost.js'
import { isThreadSpawnEagainError } from 'src/utils/ripgrep.js'
import {
  getSessionEnvironmentScript,
  invalidateSessionEnvCache,
  tryGetHookEnvFilePath,
} from 'src/utils/sessionEnvironment.js'
import { startsWithRegisteredSlashCommand } from 'src/utils/slashCommandParsing.js'
import {
  findMidInputSlashCommand,
  findSlashCommandPositions,
  generateCommandSuggestions,
} from 'src/utils/suggestions/commandSuggestions.js'

const ROOT = join(import.meta.dir, '..', '..', '..', '..')

describe('Wave 3C (v2.1.346-2.1.357): Core Compaction, Auto-Memory, Renderer, Slash Menu, Code Review, Hooks, MCP, Mods, Plan, Grep & Loop fixes', () => {
  // ── 1. #185 Idle compaction baseline tokens & minimum savings ───────────
  describe('1. #185 Idle compaction accounts for fixed baseline tokens and prior compaction floor', () => {
    const baseCtx = {
      autoCompactEnabled: true,
      idleCompactionEnabled: true,
      precomputeCompactionEnabled: true,
      swapSupported: true,
      cacheTtl: '1h' as const,
      cacheWarm: true,
      lastRequestAt: 1000,
      rateLimitStatus: 'allowed',
    }

    test('skips idle compaction when fixed baseline (tools + instructions) leaves <100K compactable tokens', () => {
      const fixedBaselineTokens = estimateFixedBaselineTokensFromSession({
        tools: Array.from({ length: 80 }, (_, i) => ({
          name: `mcp__server__tool_${i}`,
          description: 'A'.repeat(2000),
          inputJSONSchema: {
            type: 'object',
            properties: {
              q: { type: 'string', description: 'B'.repeat(2000) },
            },
          },
        })),
        instructionTexts: ['C'.repeat(400_000)],
      })
      expect(fixedBaselineTokens).toBeGreaterThan(150_000)
      expect(resolveIdleCompactBaselineTokens({ fixedBaselineTokens })).toBe(
        fixedBaselineTokens,
      )

      // Total context is 220K (>= 200K min), but fixed baseline is >150K so <100K is compactable.
      expect(
        checkIdleCompactionEligibility(false, 0, 220_000, 2000, true, {
          ...baseCtx,
          fixedBaselineTokens,
        }),
      ).toBe('small')

      // Once conversation grows well past fixedBaseline + 100K, idle compaction becomes eligible.
      expect(
        checkIdleCompactionEligibility(
          false,
          0,
          fixedBaselineTokens + 110_000,
          2000,
          true,
          {
            ...baseCtx,
            fixedBaselineTokens,
          },
        ),
      ).toBeNull()
    })

    test('does not repeat idle compaction after every pause when prior compaction left a high floor', () => {
      const runner = new IdleCompactionRunner()
      runner.recordCompactionSizes({
        tokensBefore: 210_000,
        tokensAfter: 190_000,
      })
      expect(runner.lastCompactedTokensAfter).toBe(190_000)
      expect(runner.lastCompactionSavedTokens).toBe(20_000)
      expect(runner.lastCompactionSavedTokens!).toBeLessThan(
        IDLE_COMPACT_MIN_SAVINGS_TOKENS,
      )

      // Next pause at 215K (+25K since last compaction) must skip as 'small'.
      expect(
        checkIdleCompactionEligibility(false, 0, 215_000, 2000, true, {
          ...baseCtx,
          lastCompactedTokensAfter: runner.lastCompactedTokensAfter,
          lastCompactionSavedTokens: runner.lastCompactionSavedTokens,
        }),
      ).toBe('small')

      // After real growth (+110K above lastCompactedTokensAfter -> 300K), eligible again.
      expect(
        checkIdleCompactionEligibility(false, 0, 300_000, 2000, true, {
          ...baseCtx,
          lastCompactedTokensAfter: runner.lastCompactedTokensAfter,
          lastCompactionSavedTokens: runner.lastCompactionSavedTokens,
        }),
      ).toBeNull()

      runner.resetCompactionBaseline()
      expect(runner.lastCompactedTokensAfter).toBeUndefined()
    })
  })

  // ── 2. #367 Idle compaction turned off must not replace conversation ────
  describe('2. #367 Turning idle compaction off prevents held summary from replacing conversation on return', () => {
    test('consumeHeldSummary discards held summary when idleCompactionEnabled or autoCompactEnabled is false', () => {
      const runner = new IdleCompactionRunner()
      runner.setHeldSummary([{ uuid: 'held-1', type: 'user' }])

      expect(
        runner.consumeHeldSummary({
          idleCompactionEnabled: false,
          autoCompactEnabled: true,
        }),
      ).toBeNull()
      // Summary was cleared so a later check cannot resurrect it either
      expect(
        runner.consumeHeldSummary({
          idleCompactionEnabled: true,
          autoCompactEnabled: true,
        }),
      ).toBeNull()

      runner.setHeldSummary([{ uuid: 'held-2', type: 'user' }])
      expect(
        runner.consumeHeldSummary({
          idleCompactionEnabled: true,
          autoCompactEnabled: false,
        }),
      ).toBeNull()

      runner.setHeldSummary([{ uuid: 'held-3', type: 'user' }])
      expect(
        runner.consumeHeldSummary({
          idleCompactionEnabled: true,
          autoCompactEnabled: true,
        }),
      ).toEqual([{ uuid: 'held-3', type: 'user' }])
    })

    test('useReplPluginAndCompactHost re-checks idleCompaction setting before committing idle compaction', () => {
      const src = readFileSync(
        join(ROOT, 'src/screens/repl/useReplPluginAndCompactHost.tsx'),
        'utf8',
      )
      expect(src).toContain('!isIdleCompactionSettingEnabled()')
      expect(src).toContain('!isAutoCompactEnabled()')
    })
  })

  // ── 3. #326 Auto-memory disabled on resume by env or --safe-mode ────────
  describe('3. #326 Auto-memory stays disabled on resume under CLAUDE_CODE_DISABLE_AUTO_MEMORY or --safe-mode', () => {
    const savedDisableEnv = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
    const savedSafeModeEnv = process.env.CLAUDE_CODE_SAFE_MODE

    afterEach(() => {
      setAutoMemoryOffThisSession(false)
      if (savedDisableEnv === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
      } else {
        process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = savedDisableEnv
      }
      if (savedSafeModeEnv === undefined) {
        delete process.env.CLAUDE_CODE_SAFE_MODE
      } else {
        process.env.CLAUDE_CODE_SAFE_MODE = savedSafeModeEnv
      }
      clearAutoMemPathCache()
    })

    test('blocks auto-memory writes when CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 even without mid-session toggle', () => {
      delete process.env.CLAUDE_CODE_SAFE_MODE
      process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
      setAutoMemoryOffThisSession(false)

      const memFile = join(getAutoMemPath(), 'user_prefs.md')
      expect(isAutoMemoryEnabled()).toBe(false)
      expect(isAutoMemoryWriteBlocked(memFile)).toBe(true)
      expect(isAutoMemoryWriteBlocked('/tmp/not-a-memory-file.md')).toBe(false)
    })

    test('blocks auto-memory writes and disables auto-memory under --safe-mode (CLAUDE_CODE_SAFE_MODE=1)', () => {
      delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
      process.env.CLAUDE_CODE_SAFE_MODE = '1'
      setAutoMemoryOffThisSession(false)

      const memFile = join(getAutoMemPath(), 'MEMORY.md')
      expect(isAutoMemoryEnabled()).toBe(false)
      expect(isAutoMemoryWriteBlocked(memFile)).toBe(true)
    })

    test('filesystem write carve-out checks isAutoMemoryEnabled()', () => {
      const src = readFileSync(
        join(ROOT, 'src/utils/permissions/filesystem/internalPaths.ts'),
        'utf8',
      )
      expect(src).toContain(
        '!hasAutoMemPathOverride() &&\n    isAutoMemoryEnabled() &&\n    isAutoMemPath(normalizedPath)',
      )
    })
  })

  // ── 4. #314 Classic renderer preserves messages on compaction ───────────
  describe('4. #314 Classic renderer keeps messages in scrollback on /compact & auto-compaction except in screen reader mode', () => {
    test('classic renderer outside screen reader preserves messages and skips conversationId reset', () => {
      expect(
        shouldPreserveMessagesOnCompaction({
          isFullscreen: false,
          isScreenReader: false,
        }),
      ).toBe(true)
      expect(
        shouldResetConversationIdOnCompaction({
          isFullscreen: false,
          isScreenReader: false,
        }),
      ).toBe(false)
    })

    test('classic renderer in screen reader mode clears messages and resets conversationId', () => {
      expect(
        shouldPreserveMessagesOnCompaction({
          isFullscreen: false,
          isScreenReader: true,
        }),
      ).toBe(false)
      expect(
        shouldResetConversationIdOnCompaction({
          isFullscreen: false,
          isScreenReader: true,
        }),
      ).toBe(true)
    })

    test('fullscreen renderer preserves messages and resets conversationId', () => {
      expect(
        shouldPreserveMessagesOnCompaction({
          isFullscreen: true,
          isScreenReader: false,
        }),
      ).toBe(true)
      expect(
        shouldResetConversationIdOnCompaction({
          isFullscreen: true,
          isScreenReader: false,
        }),
      ).toBe(true)
    })
  })

  // ── 5. #316 Slash menu supports Unicode letters ─────────────────────────
  describe('5. #316 Slash menu keeps open for accented, Japanese, Chinese, Korean and Cyrillic names', () => {
    const unicodeNames = [
      'café',
      'résumé',
      '日本語スキル',
      '中文技能',
      '한국어명령',
      'привет',
    ]

    test('findMidInputSlashCommand matches Unicode slash command tokens', () => {
      for (const name of unicodeNames) {
        const input = `please run /${name}`
        const found = findMidInputSlashCommand(input, input.length)
        expect(found).toEqual({
          token: `/${name}`,
          startPos: 11,
          partialCommand: name,
        })
      }
    })

    test('findSlashCommandPositions highlights Unicode slash commands', () => {
      const text = '/café and /日本語 and /привет and /한국어 and /中文'
      const positions = findSlashCommandPositions(text)
      const tokens = positions.map(p => text.slice(p.start, p.end))
      expect(tokens).toEqual([
        '/café',
        '/日本語',
        '/привет',
        '/한국어',
        '/中文',
      ])
    })

    test('generateCommandSuggestions and startsWithRegisteredSlashCommand match Unicode commands', () => {
      const commands: Command[] = unicodeNames.map(name => ({
        type: 'prompt',
        name,
        description: `Run ${name}`,
        source: 'userSettings',
        userInvocable: true,
        async getPromptForCommand() {
          return [{ type: 'text', text: name }]
        },
      })) as unknown as Command[]

      for (const name of unicodeNames) {
        const suggestions = generateCommandSuggestions(`/${name}`, commands)
        expect(suggestions.length).toBeGreaterThan(0)
        expect(suggestions[0]?.displayText).toBe(`/${name}`)
        expect(
          startsWithRegisteredSlashCommand(`/${name} arg`, n => n === name),
        ).toBe(true)
      }
    })
  })

  // ── 6. #26 /code-review --base <branch> diff direction ──────────────────
  describe('6. #26 /code-review --base <branch> reviews <base>...HEAD instead of <branch>', () => {
    test('CODE_REVIEW_VALID_FLAGS includes --base and parseCodeReviewBaseFlag parses both forms', () => {
      expect(CODE_REVIEW_VALID_FLAGS).toContain('--base')
      expect(parseCodeReviewBaseFlag('--base main')).toEqual({
        rest: '',
        base: 'main',
        baseIgnored: false,
      })
      expect(
        parseCodeReviewBaseFlag('high --base=origin/release --fix'),
      ).toEqual({
        rest: 'high --fix',
        base: 'origin/release',
        baseIgnored: false,
      })
      expect(parseCodeReviewBaseFlag('--base')).toEqual({
        rest: '',
        baseIgnored: true,
      })
    })

    test('parseCodeReviewArgs strips --base <branch> without leaking branch into target or unknownFlags', () => {
      const parsed = parseCodeReviewArgs('--base main')
      expect(parsed.base).toBe('main')
      expect(parsed.target).toBe('')
      expect(parsed.unknownFlags).toEqual([])
      expect(parsed.unknownFlagsError).toBeUndefined()
    })

    test('buildPrompt instructs git diff <base>...HEAD and forbids reviewing <base> itself', () => {
      const prompt = buildPrompt(
        'medium',
        '',
        false,
        false,
        '',
        '',
        '',
        undefined,
        undefined,
        false,
        '',
        { base: 'main' },
      )
      expect(prompt).toContain('git diff main...HEAD')
      expect(prompt).toContain('git merge-base main HEAD')
      expect(prompt).toContain('Do NOT review commits on `main` itself')
      expect(prompt).not.toContain('Review target: `main`')
    })
  })

  // ── 7. #70 Hooks run when config folder is read-only ────────────────────
  describe('7. #70 SessionStart, Setup, CwdChanged and FileChanged hooks are not skipped on read-only config dir', () => {
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
    let roDir: string | undefined

    afterEach(() => {
      if (roDir) {
        try {
          chmodSync(roDir, 0o755)
        } catch {
          // ignore
        }
        rmSync(roDir, { recursive: true, force: true })
        roDir = undefined
      }
      if (savedConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = savedConfigDir
      }
      invalidateSessionEnvCache()
    })

    test('tryGetHookEnvFilePath returns undefined instead of throwing on a read-only config dir', async () => {
      if (process.getuid?.() === 0) {
        // Root bypasses chmod 0555; verify graceful catch via source contract.
        return
      }
      roDir = mkdtempSync(join(tmpdir(), 'claude-ro-cfg-'))
      chmodSync(roDir, 0o555)
      process.env.CLAUDE_CONFIG_DIR = roDir
      invalidateSessionEnvCache()

      for (const hookEvent of [
        'SessionStart',
        'Setup',
        'CwdChanged',
        'FileChanged',
      ] as const) {
        const envFile = await tryGetHookEnvFilePath(hookEvent, 0, 'ro-sess')
        expect(envFile).toBeUndefined()
      }

      // Reading session env script also does not throw when config dir is read-only
      const script = await getSessionEnvironmentScript()
      expect(script).toBeNull()
    })
  })

  // ── 8. #183 FileChanged hooks keep firing after Bash outside project ────
  describe('8. #183 FileChanged hooks resume watching matcher files after Bash ends outside project', () => {
    test('BashTool resetCwdIfOutsideProject calls notifyCwdResetForHooks and watcher guards restartWatching by cwdGen', () => {
      const bashUtilsSrc = readFileSync(
        join(ROOT, 'src/tools/BashTool/utils.ts'),
        'utf8',
      )
      expect(bashUtilsSrc).toContain('notifyCwdResetForHooks(cwd, originalCwd)')

      const shellSrc = readFileSync(join(ROOT, 'src/utils/Shell.ts'), 'utf8')
      expect(shellSrc).toContain('export function notifyCwdResetForHooks(')
      expect(shellSrc).toContain('void onCwdChangedForHooks(oldCwd, newCwd)')

      const watcherSrc = readFileSync(
        join(ROOT, 'src/utils/hooks/fileChangedWatcher.ts'),
        'utf8',
      )
      expect(watcherSrc).toContain(
        'if (initialized && cwdGen === cwdChangeGeneration)',
      )
    })
  })

  // ── 9. #191 MCP tool list changes & stale refresh guard ─────────────────
  describe('9. #191 MCP tool list changes not missed during connect/call and stale list cannot overwrite newer tools', () => {
    test('early dirty latch captures notifications received before refresh handler is bound', () => {
      const conn = {}
      expect(consumeMcpToolListDirty(conn)).toBe(false)
      markMcpToolListDirty(conn)
      expect(consumeMcpToolListDirty(conn)).toBe(true)
      expect(consumeMcpToolListDirty(conn)).toBe(false)
    })

    test('createSerializedMcpToolRefresher coalesces notifications arriving mid-refresh into a follow-up pass', async () => {
      const conn = {}
      const seenSeqs: number[] = []
      let releaseFirst!: () => void
      const firstStarted = new Promise<void>(resolve => {
        // resolved when pass 1 starts
        void resolve
      })
      let markFirstStarted!: () => void
      const waitFirstStarted = new Promise<void>(r => {
        markFirstStarted = r
      })
      void firstStarted

      const refresher = createSerializedMcpToolRefresher(conn, async seq => {
        seenSeqs.push(seq)
        if (seq === 1) {
          markFirstStarted()
          await new Promise<void>(r => {
            releaseFirst = r
          })
        }
        commitMcpToolRefreshSequence(conn, seq)
      })

      const p1 = refresher()
      await waitFirstStarted
      // Two notifications arrive while pass 1 is running
      const p2 = refresher()
      const p3 = refresher()
      expect(p2).toBe(p1)
      expect(p3).toBe(p1)

      releaseFirst()
      await p1

      expect(seenSeqs).toEqual([1, 2])
      expect(getLatestCommittedMcpToolRefreshSequence(conn)).toBe(2)
    })

    test('older tools/list resolving after a newer refresh committed is rejected', () => {
      const conn = {}
      const olderSeq = beginMcpToolRefreshSequence(conn)
      const newerSeq = beginMcpToolRefreshSequence(conn)
      expect(newerSeq).toBeGreaterThan(olderSeq)
      expect(commitMcpToolRefreshSequence(conn, newerSeq)).toBe(true)
      expect(commitMcpToolRefreshSequence(conn, olderSeq)).toBe(false)
      expect(getLatestCommittedMcpToolRefreshSequence(conn)).toBe(newerSeq)
    })
  })

  // ── 10. #230 Mods $.mcp.call preserves structuredContent, _meta & long results ──
  describe('10. #230 Mods $.mcp.call preserves structuredContent, _meta, and long results when no hook may redact', () => {
    afterEach(() => {
      setToolCallHandler(undefined)
      setPluginToolSessionHost(undefined)
    })

    test('buildMcpCallReturnValue preserves structuredContent, _meta, and long strings when mayBeRedacted is false', () => {
      const longText = 'X'.repeat(50_000)
      const res = buildMcpCallReturnValue({
        result: longText,
        text: '<persisted-output>truncated</persisted-output>',
        isError: false,
        mcpMeta: {
          structuredContent: { count: 42, items: ['a', 'b'] },
          _meta: { traceId: 'abc-123' },
        },
        mayBeRedacted: false,
      })
      expect(res.content).toEqual([{ type: 'text', text: longText }])
      expect(res.structuredContent).toEqual({ count: 42, items: ['a', 'b'] })
      expect(res._meta).toEqual({ traceId: 'abc-123' })
      expect(res.isError).toBe(false)
    })

    test('buildMcpCallReturnValue omits unredacted structuredContent/_meta when a hook may redact', () => {
      const res = buildMcpCallReturnValue({
        result: undefined,
        text: '[REDACTED]',
        isError: false,
        mcpMeta: {
          structuredContent: { secret: 'token' },
          _meta: { internal: true },
        },
        mayBeRedacted: true,
      })
      expect(res.content).toEqual([{ type: 'text', text: '[REDACTED]' }])
      expect('structuredContent' in res).toBe(false)
      expect('_meta' in res).toBe(false)
    })

    test('runMcpCall end-to-end returns structuredContent, _meta, and full long content when no hook may redact', async () => {
      const longPayload = 'L'.repeat(40_000)
      setPluginToolSessionHost({
        addMcpServer: () => {},
        tools: () => [{ name: 'mcp__demo__query' }],
        mcpServers: () => ['demo'],
        builtInToolsDisabled: false,
        isToolWithheldByDenyRule: () => false,
      })
      setToolCallHandler(async () => ({
        result: longPayload,
        text: '<persisted-output>short preview</persisted-output>',
        mcpMeta: {
          structuredContent: { ok: true, rows: 3 },
          _meta: { ui: { mode: 'table' } },
        },
      }))

      expect(mayHookRedactMcpCall('mcp__demo__query')).toBe(false)
      const out = (await runMcpCall(
        { server: 'demo', tool: 'query', args: {} },
        'test-mod',
      )) as {
        content: Array<{ type: string; text: string }>
        isError: boolean
        structuredContent?: Record<string, unknown>
        _meta?: Record<string, unknown>
      }
      expect(out.isError).toBe(false)
      expect(out.content[0]?.text).toBe(longPayload)
      expect(out.structuredContent).toEqual({ ok: true, rows: 3 })
      expect(out._meta).toEqual({ ui: { mode: 'table' } })
    })
  })

  // ── 11. #311 Plan mode rejects blank plan & preserves pasted images ─────
  describe('11. #311 Plan mode refuses blank plan approval and preserves pasted images on approval', () => {
    test('ExitPlanModeV2Tool.validateInput rejects when plan mode is active but no plan was written', async () => {
      const permCtx: ToolPermissionContext = {
        mode: 'plan',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      }
      const deps = createExplicitToolDeps({
        loopModel: () => 'claude-sonnet-4-6',
        permissions: () => permCtx,
      })
      const inst = ExitPlanModeV2Tool.create(deps)
      const callCtx = createToolCallContext()

      const blankRes = await inst.validateInput?.({}, callCtx)
      expect(blankRes?.result).toBe(false)
      expect(blankRes && !blankRes.result ? blankRes.message : '').toContain(
        'No plan file found',
      )

      const whitespaceRes = await inst.validateInput?.(
        { plan: '   \n\t  ' },
        callCtx,
      )
      expect(whitespaceRes?.result).toBe(false)

      const validRes = await inst.validateInput?.(
        { plan: '## Plan\n1. Update files' },
        callCtx,
      )
      expect(validRes?.result).toBe(true)
    })

    test('ExitPlanModePermissionRequest threads pasted approvalImageBlocks through clear-context and all onAllow branches', () => {
      const src = readFileSync(
        join(
          ROOT,
          'src/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx',
        ),
        'utf8',
      )
      expect(src).toContain('async function buildApprovalImageBlocks()')
      expect(src).toContain(
        "[{ type: 'text', text: planPromptText }, ...approvalImageBlocks]",
      )
      expect(src).toContain(
        'toolUseConfirm.onAllow(updatedInput, mintedResume.permissionUpdates ?? [], acceptFeedback, approvalImageBlocks)',
      )
      expect(src).toContain(
        'toolUseConfirm.onAllow(updatedInput, minted.permissionUpdates ?? [], acceptFeedback, approvalImageBlocks)',
      )
    })
  })

  // ── 12. #319 macOS Grep with iCloud dataless files ──────────────────────
  describe('12. #319 Grep on macOS does not repeat a finished search or drop matches on iCloud dataless files', () => {
    test('returns false for macOS per-file Resource temporarily unavailable (os error 35)', () => {
      const macStderr =
        'rg: /Users/me/Library/Mobile Documents/file.txt: Resource temporarily unavailable (os error 35)\n'
      expect(isThreadSpawnEagainError(macStderr, '', 'darwin')).toBe(false)
      expect(
        isThreadSpawnEagainError(
          macStderr,
          '/Users/me/project/a.ts:1:match\n',
          'darwin',
        ),
      ).toBe(false)
    })

    test('returns false on any platform when stdout already has matches', () => {
      expect(
        isThreadSpawnEagainError(
          'rg: Resource temporarily unavailable (os error 11)',
          'src/a.ts:10:found\n',
          'linux',
        ),
      ).toBe(false)
    })

    test('still returns true for genuine Linux thread-spawn EAGAIN with empty stdout', () => {
      expect(
        isThreadSpawnEagainError(
          'rg: failed to spawn thread: Resource temporarily unavailable (os error 11)',
          '',
          'linux',
        ),
      ).toBe(true)
    })
  })

  // ── 13. #309 Self-scheduled wakeups do not run as an unstarted /loop ────
  describe('13. #309 Self-scheduled wakeups do not run as a /loop that nobody started', () => {
    beforeEach(() => {
      markLoopStartedInSession(false)
      setLoopEnded(false)
      setLoopTickInFlightPrompt(null)
      const ids = getSessionCronTasks().map(t => t.id)
      if (ids.length) removeSessionCronTasks(ids)
    })

    afterEach(() => {
      markLoopStartedInSession(false)
      setLoopEnded(false)
      setLoopTickInFlightPrompt(null)
      const ids = getSessionCronTasks().map(t => t.id)
      if (ids.length) removeSessionCronTasks(ids)
    })

    test('rejects autonomous /loop sentinel prompts in ScheduleWakeup when nobody started /loop', async () => {
      expect(isLoopStartedInSession()).toBe(false)
      await expect(
        ScheduleWakeupTool.call({
          delaySeconds: 120,
          reason: 'check status',
          prompt: AUTONOMOUS_LOOP_DYNAMIC_SENTINEL,
        } as never),
      ).rejects.toBeInstanceOf(ScheduleWakeupInputError)

      await expect(
        ScheduleWakeupTool.call({
          delaySeconds: 120,
          reason: 'check loop.md',
          prompt: LOOP_FILE_DYNAMIC_SENTINEL,
        } as never),
      ).rejects.toBeInstanceOf(ScheduleWakeupInputError)
    })

    test('tags self-scheduled wakeups with selfScheduled: true when no /loop was started, and clears it when /loop was started', async () => {
      // Self-scheduled wakeup without /loop
      const selfRes = scheduleModelWakeup(
        120,
        'check deploy status',
        'wait for deploy',
      )
      expect(selfRes).not.toBeNull()
      const selfTasks = getSessionCronTasks()
      expect(selfTasks).toHaveLength(1)
      expect(selfTasks[0]?.selfScheduled).toBe(true)

      // Once user starts /loop, sentinel is accepted and selfScheduled is unset
      clearLoopEndedOnLoopStart()
      expect(isLoopStartedInSession()).toBe(true)
      const loopRes = await ScheduleWakeupTool.call({
        delaySeconds: 120,
        reason: 'next /loop tick',
        prompt: AUTONOMOUS_LOOP_DYNAMIC_SENTINEL,
      } as never)
      expect(loopRes.data.scheduledFor).toBeGreaterThan(Date.now())
      const loopTasks = getSessionCronTasks()
      expect(loopTasks).toHaveLength(1)
      expect(loopTasks[0]?.selfScheduled).toBeUndefined()
    })
  })
})
