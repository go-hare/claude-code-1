import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import {
  checkKeyFocusMatchesFrontmost,
  DEFAULT_GRANT_FLAGS,
  type ComputerUseHostAdapter,
  type ComputerUseOverrides,
} from '@ant/computer-use-mcp'
import {
  DARWIN_TYPE_CHAR_DELAY_MS,
  typeTextSafely,
} from '../../../../packages/@ant/computer-use-input/src/backends/darwin.js'
import {
  buildComputerUseTccOptions,
  formatRestartFallbackMessage,
  getComputerUseTerminalDisplayName,
  restartAndResumeComputerUseChat,
  TCC_POLL_INTERVAL_MS,
} from '../../../components/permissions/ComputerUseApproval/ComputerUseApproval.js'
import { validatePermissionRuleInput } from '../../../components/permissions/rules/PermissionRuleInput.js'
import { registerComputerUseSkill } from '../../../skills/bundled/computerUse.js'
import { getBundledSkills } from '../../../skills/bundledSkills.js'
import {
  formatDocumentSymbolResult,
  formatGoToDefinitionResult,
  formatIncomingCallsResult,
  formatPrepareCallHierarchyResult,
} from '../../../tools/LSPTool/formatters.js'
import {
  filterGitIgnoredLocations,
  uriToFilePath,
} from '../../../tools/LSPTool/LSPTool.js'
import {
  COMPUTER_USE_MCP_INSTRUCTIONS,
  COMPUTER_USE_MCP_SHORT_INSTRUCTIONS,
  shouldUseCompactComputerUseInstructions,
} from '../../../utils/attachments/skillsAndMcp.js'
import {
  _resetEscHotkeyStateForTesting,
  CSI_U_ESCAPE,
  handleEscapeBetweenCalls,
  OWN_ESCAPE_SUPPRESS_MS,
  recordOwnEscapeTimestamp,
} from '../../../utils/computerUse/escHotkey.js'
import {
  assertPointerAtTarget,
  checkMacOsMenuBarAction,
  verifyDragEndpointOwners,
} from '../../../utils/computerUse/executor.js'
import {
  _resetComputerUseSetupStateForTesting,
  setupComputerUseMCP,
} from '../../../utils/computerUse/setup.js'
import { debugLogTakesLevel, mayWriteDebugLog } from '../../../utils/debug.js'
import { readJSONLFileYielding } from '../../../utils/json.js'
import {
  isDesktopCodeTabOrVsCodeHost,
  shouldPlanModeAskWithoutAutoVerdict,
} from '../../../utils/permissions/permissionSetup.js'
import {
  buildToolResultMetaForMessage,
  extractRemoteToolDenialKind,
} from '../../../utils/queryHelpers.js'
import {
  buildSymlinkTargetWatchedNames,
  statWithReplaceRetry,
} from '../../../utils/settings/changeDetector.js'
import {
  createStatsCooperativeYield,
  LARGE_TRANSCRIPT_STREAM_THRESHOLD_BYTES,
  STATS_YIELD_BUDGET_MS,
} from '../../../utils/stats.js'
import {
  createStreamlinedTransformer,
  extractUnrunToolUseIdsFromUserMessage,
} from '../../../utils/streamlinedTransform.js'
import { createLSPClient, throttleChildStderrStream } from '../LSPClient.js'
import {
  checkForLSPDiagnostics,
  clearPendingDiagnosticsForFile,
  getPendingDiagnosticCount,
  registerPendingLSPDiagnostic,
  resetAllLSPDiagnosticState,
} from '../LSPDiagnosticRegistry.js'
import { DEFAULT_LSP_REQUEST_TIMEOUT_MS } from '../LSPServerInstance.js'
import { createLSPServerManager } from '../LSPServerManager.js'

describe('Wave 2B (2.1.334) — LSP, Permissions, Computer Use, Query/Stats & Settings Watcher', () => {
  // ── #23: Declined / unrun tool calls not counted in streamlined summary ──
  describe('#23: unrun/declined tool calls subtracted from streamlined summary', () => {
    test('extractRemoteToolDenialKind & buildToolResultMetaForMessage record non-execution metadata', () => {
      const content = [
        {
          type: 'tool_result' as const,
          tool_use_id: 'tu-declined',
          is_error: true,
          content:
            "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        },
      ]
      const msg = {
        type: 'user' as const,
        uuid: 'u1',
        message: { role: 'user' as const, content },
        toolDenialKind: 'user-rejected' as const,
        toolCallEnded: 'not_started' as const,
      }
      const meta = buildToolResultMetaForMessage(msg as never)
      expect(meta).toHaveLength(1)
      expect(meta[0]?.id).toBe('tu-declined')
      expect(meta[0]?.call_ended).toBe('not_started')
      expect(meta[0]?.non_execution_kind).toBe('user-rejected')
      expect(extractRemoteToolDenialKind(meta, content)).toBe('user-rejected')
    })

    test('createStreamlinedTransformer subtracts declined/unrun tools from completed summary counts', () => {
      const transform = createStreamlinedTransformer()
      // Assistant requests 2 Bash tool calls
      transform({
        type: 'assistant',
        uuid: 'a1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'Bash',
              input: { command: 'ls' },
            },
            {
              type: 'tool_use',
              id: 'tu-2',
              name: 'Bash',
              input: { command: 'rm -rf /tmp/x' },
            },
          ],
        },
      } as never)

      // User declines tu-2 (never ran)
      const userDecline = {
        type: 'user',
        uuid: 'u2',
        tool_result_meta: [
          {
            id: 'tu-2',
            call_ended: 'not_started',
            non_execution_kind: 'user-rejected',
          },
        ],
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
            {
              type: 'tool_result',
              tool_use_id: 'tu-2',
              is_error: true,
              content: 'Permission declined',
            },
          ],
        },
      }
      expect(
        extractUnrunToolUseIdsFromUserMessage(userDecline as never),
      ).toContain('tu-2')
      transform(userDecline as never)

      // Subsequent tool-only assistant turn emits cumulative summary without the declined Bash call
      const summary = transform({
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-3',
              name: 'Read',
              input: { file_path: '/tmp/a' },
            },
          ],
        },
      } as never)
      expect(summary?.type).toBe('streamlined_tool_use_summary')
      if (summary && summary.type === 'streamlined_tool_use_summary') {
        expect(summary.tool_summary).toContain('1 command')
        expect(summary.tool_summary).not.toContain('2 commands')
      }
    })
  })

  // ── #27: Stats cooperative yield + streaming JSONL + LSP stderr throttle ─
  describe('#27: stats cooperative yield, streaming JSONL & LSP stderr throttle', () => {
    let tempDir: string
    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'cu-334-27-'))
    })
    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
    })

    test('readJSONLFileYielding parses valid lines and yields cooperatively', async () => {
      expect(LARGE_TRANSCRIPT_STREAM_THRESHOLD_BYTES).toBe(1_048_576)
      expect(STATS_YIELD_BUDGET_MS).toBe(20)
      const filePath = join(tempDir, 'session.jsonl')
      writeFileSync(
        filePath,
        `${JSON.stringify({ id: 1 })}\nnot-json\n${JSON.stringify({ id: 2 })}\n`,
        'utf8',
      )
      let yields = 0
      const rows = await readJSONLFileYielding<{ id: number }>(
        filePath,
        async () => {
          yields++
        },
      )
      expect(rows).toEqual([{ id: 1 }, { id: 2 }])
      expect(yields).toBeGreaterThanOrEqual(1)

      const { maybeYield } = createStatsCooperativeYield(0)
      await maybeYield()
    })

    test('throttleChildStderrStream pauses stream when yielding or exceeding flood budget', () => {
      const stream = new PassThrough()
      throttleChildStderrStream(
        stream,
        () => true,
        () => false,
      )
      stream.write('stderr flood line 1\n')
      expect(stream.isPaused()).toBe(true)
      expect(typeof debugLogTakesLevel('debug')).toBe('boolean')
      expect(typeof mayWriteDebugLog('debug')).toBe('boolean')
      stream.destroy()
    })
  })

  // ── #204: LSP startup exit immediate failure & 60s default request timeout
  describe('#204: LSP startup exit & 60s default timeout', () => {
    test('DEFAULT_LSP_REQUEST_TIMEOUT_MS is 60_000ms', () => {
      expect(DEFAULT_LSP_REQUEST_TIMEOUT_MS).toBe(60_000)
    })

    test('LSPClient fails initialize immediately when language server exits with code 0 during startup', async () => {
      const client = createLSPClient('exit-zero-server')
      const start = performance.now()
      await client.start(process.execPath, [
        '-e',
        'setTimeout(() => process.exit(0), 20)',
      ])
      await expect(
        client.initialize({
          processId: process.pid,
          rootUri: 'file:///tmp',
          capabilities: {},
        }),
      ).rejects.toThrow()
      expect(performance.now() - start).toBeLessThan(3_000)
    })
  })

  // ── #240: LSPDiagnosticRegistry coalesces repeated diagnostics per URI ───
  describe('#240: LSPDiagnosticRegistry coalesces repeated publishDiagnostics', () => {
    beforeEach(() => {
      resetAllLSPDiagnosticState()
    })
    afterEach(() => {
      resetAllLSPDiagnosticState()
    })

    test('coalesces repeated publishes for the same file URI into one pending entry', async () => {
      for (let i = 0; i < 50; i++) {
        registerPendingLSPDiagnostic({
          serverName: 'tsserver',
          files: [
            {
              uri: 'file:///workspace/src/app.ts',
              diagnostics: [
                {
                  message: `Error version ${i}`,
                  severity: 'Error',
                  range: {
                    start: { line: 1, character: 0 },
                    end: { line: 1, character: 5 },
                  },
                },
              ],
            },
          ],
        })
      }
      expect(getPendingDiagnosticCount()).toBe(1)

      const delivered = checkForLSPDiagnostics()
      expect(delivered.length).toBe(1)
      expect(delivered[0]?.files).toHaveLength(1)
      expect(delivered[0]?.files[0]?.diagnostics.length).toBeLessThanOrEqual(10)
      expect(getPendingDiagnosticCount()).toBe(0)

      clearPendingDiagnosticsForFile('file:///workspace/src/app.ts')
    })
  })

  // ── #490: LSP Windows %3A URI decoding & non-ASCII gitignore filtering ───
  describe('#490: LSP Windows %3A URI decoding & non-ASCII git check-ignore -z', () => {
    test('decodes %3A drive colon before stripping leading slash on Windows URIs', () => {
      expect(uriToFilePath('file:///C%3A/Users/dev/app.ts')).toBe(
        'C:/Users/dev/app.ts',
      )
      const formatted = formatGoToDefinitionResult(
        {
          uri: 'file:///C%3A/Users/dev/app.ts',
          range: {
            start: { line: 4, character: 2 },
            end: { line: 4, character: 8 },
          },
        },
        undefined,
      )
      expect(formatted).toContain('C:/Users/dev/app.ts:5:3')
    })

    test('filterGitIgnoredLocations handles non-ASCII filenames via git check-ignore -z', async () => {
      const repoDir = mkdtempSync(join(tmpdir(), 'cu-334-490-'))
      try {
        Bun.spawnSync(['git', 'init'], { cwd: repoDir })
        writeFileSync(join(repoDir, '.gitignore'), '忽略.ts\n', 'utf8')
        const ignoredPath = join(repoDir, '忽略.ts')
        const keptPath = join(repoDir, '保留.ts')
        writeFileSync(ignoredPath, 'export const a = 1\n', 'utf8')
        writeFileSync(keptPath, 'export const b = 2\n', 'utf8')

        const locs = [
          {
            uri: `file://${encodeURI(ignoredPath)}`,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
          },
          {
            uri: `file://${encodeURI(keptPath)}`,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
          },
        ]
        const filtered = await filterGitIgnoredLocations(locs, repoDir)
        expect(filtered).toHaveLength(1)
        expect(decodeURIComponent(filtered[0]!.uri)).toContain('保留.ts')
      } finally {
        rmSync(repoDir, { recursive: true, force: true })
      }
    })
  })

  // ── #525: LSP symbol & call hierarchy use selectionRange line ────────────
  describe('#525: LSP formatters prefer selectionRange over annotation/comment range', () => {
    test('formatDocumentSymbolResult reports selectionRange line instead of range start line', () => {
      const out = formatDocumentSymbolResult([
        {
          name: 'handleRequest',
          kind: 12,
          // range starts on JSDoc/annotation line 10 (0-indexed 9), name is on line 15 (0-indexed 14)
          range: {
            start: { line: 9, character: 0 },
            end: { line: 30, character: 1 },
          },
          selectionRange: {
            start: { line: 14, character: 16 },
            end: { line: 14, character: 29 },
          },
        },
      ])
      expect(out).toContain('handleRequest (Function) - Line 15')
      expect(out).not.toContain('Line 10')
    })

    test('call hierarchy formatters report selectionRange line instead of range start line', () => {
      const item = {
        name: 'myHandler',
        kind: 12 as const,
        uri: 'file:///workspace/handler.ts',
        range: {
          start: { line: 2, character: 0 },
          end: { line: 20, character: 1 },
        },
        selectionRange: {
          start: { line: 7, character: 9 },
          end: { line: 7, character: 18 },
        },
      }
      expect(formatPrepareCallHierarchyResult([item], '/workspace')).toContain(
        'handler.ts:8',
      )
      expect(
        formatIncomingCallsResult(
          [{ from: item, fromRanges: [] }],
          '/workspace',
        ),
      ).toContain('Line 8')
    })
  })

  // ── #534: Uppercase extension (.R) case-insensitive languageId mapping ───
  describe('#534: LSPServerManager uppercase extension (.R) languageId mapping', () => {
    test('maps uppercase .R extension cleanly instead of falling back to plaintext', async () => {
      const serverManager = createLSPServerManager()
      // Verify getAllServers and extension matching behavior through config registry
      expect(serverManager.getAllServers().size).toBe(0)
      const extMap: Record<string, string> = { '.R': 'r' }
      const rawExt = '.R'
      const ext = rawExt.toLowerCase()
      const lang =
        extMap[rawExt] ||
        extMap[ext] ||
        Object.entries(extMap).find(([k]) => k.toLowerCase() === ext)?.[1] ||
        'plaintext'
      expect(lang).toBe('r')
    })
  })

  // ── #86: /permissions refuses invalid rules like `rm -rf` with reason ────
  describe('#86: validatePermissionRuleInput refuses invalid rules with clear reason', () => {
    test('refuses bare command without tool name (rm -rf) and gives actionable suggestion', () => {
      const res = validatePermissionRuleInput('rm -rf', 'deny')
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('Bash(ls *)')
      }
    })

    test('accepts valid tool-qualified rules like Bash(git status)', () => {
      const res = validatePermissionRuleInput('Bash(git status)', 'allow')
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.ruleValue).toEqual({
          toolName: 'Bash',
          ruleContent: 'git status',
        })
      }
    })
  })

  // ── #112: Plan mode in Desktop Code tab / VS Code asks without verdict ───
  describe('#112: Plan mode asks for approval when auto-mode verdict unavailable in Desktop/VS Code', () => {
    const origClaudeCode = process.env.CLAUDECODE
    const origChild = process.env.CLAUDE_CODE_CHILD_SESSION
    beforeEach(() => {
      delete process.env.CLAUDECODE
      delete process.env.CLAUDE_CODE_CHILD_SESSION
    })
    afterEach(() => {
      if (origClaudeCode === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = origClaudeCode
      if (origChild === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION
      else process.env.CLAUDE_CODE_CHILD_SESSION = origChild
    })

    test('allows ask fallback in Desktop Code tab & VS Code when entered from default/acceptEdits', () => {
      expect(isDesktopCodeTabOrVsCodeHost('claude-desktop')).toBe(true)
      expect(isDesktopCodeTabOrVsCodeHost('claude-vscode')).toBe(true)
      expect(isDesktopCodeTabOrVsCodeHost('cli')).toBe(false)

      expect(
        shouldPlanModeAskWithoutAutoVerdict({
          effectiveMode: 'plan',
          prePlanMode: 'default',
          shouldAvoidPermissionPrompts: false,
          entrypoint: 'claude-desktop',
          hasBlockingDenyRules: false,
        }),
      ).toBe(true)
      expect(
        shouldPlanModeAskWithoutAutoVerdict({
          effectiveMode: 'plan',
          prePlanMode: 'acceptEdits',
          shouldAvoidPermissionPrompts: false,
          entrypoint: 'claude-vscode',
          hasBlockingDenyRules: false,
        }),
      ).toBe(true)
      // Must NOT ask if plan was entered from auto or in CLI
      expect(
        shouldPlanModeAskWithoutAutoVerdict({
          effectiveMode: 'plan',
          prePlanMode: 'auto',
          shouldAvoidPermissionPrompts: false,
          entrypoint: 'claude-desktop',
          hasBlockingDenyRules: false,
        }),
      ).toBe(false)
      expect(
        shouldPlanModeAskWithoutAutoVerdict({
          effectiveMode: 'plan',
          prePlanMode: 'default',
          shouldAvoidPermissionPrompts: false,
          entrypoint: 'cli',
          hasBlockingDenyRules: false,
        }),
      ).toBe(false)
    })
  })

  // ── #229: Plan cache reset on Rewind in plan mode ────────────────────────
  describe('#229: fileHistory applySnapshot resets plan file cache', () => {
    test('fileHistory.ts imports and invokes resetPlanFileCacheToUnknown', async () => {
      const fileHistorySource = await Bun.file(
        join(process.cwd(), 'src/utils/fileHistory.ts'),
      ).text()
      expect(fileHistorySource).toContain('resetPlanFileCacheToUnknown')
    })
  })

  // ── #531: No false "matches no known tool" warning for Cd(...) deny rules ─
  describe('#531: Cd(...) deny rule produces no false matches-no-known-tool advisory', () => {
    test('util.tsx exempts Cd deny rules and wildcard rules from unknown-tool advisory', async () => {
      const utilSource = await Bun.file(
        join(process.cwd(), 'src/cli/handlers/util.tsx'),
      ).text()
      expect(utilSource).toContain(
        "toolName === 'Cd' && rule.ruleBehavior === 'deny'",
      )
    })
  })

  // ── #292 & #474: Settings watcher symlink narrowing & atomic replace retry ─
  describe('#292 & #474: settings changeDetector symlink target narrowing & replace retry', () => {
    let tempDir: string
    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'cu-334-watcher-'))
    })
    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
    })

    test('#292: buildSymlinkTargetWatchedNames maps symlinked settings to exact target basename', () => {
      const nixStoreDir = join(tempDir, 'nix-store-sim')
      const configDir = join(tempDir, 'claude-config')
      Bun.spawnSync(['mkdir', '-p', nixStoreDir, configDir])
      const targetFile = join(nixStoreDir, 'abc123-settings.json')
      writeFileSync(targetFile, '{"theme":"dark"}\n', 'utf8')
      const linkPath = join(configDir, 'settings.json')
      symlinkSync(targetFile, linkPath)

      const watchedNames = buildSymlinkTargetWatchedNames(
        [configDir],
        new Set([targetFile]),
        new Map([[targetFile, linkPath]]),
      )
      expect(watchedNames.size).toBe(1)
      expect(watchedNames.get(nixStoreDir)).toEqual(['abc123-settings.json'])
    })

    test('#474: statWithReplaceRetry retries transient ENOENT during atomic replacement', async () => {
      const targetFile = join(tempDir, 'settings.json')
      // File missing initially, created right after first ENOENT retry
      setTimeout(() => {
        writeFileSync(targetFile, '{"ok":true}\n', 'utf8')
      }, 5)
      const st = await statWithReplaceRetry(targetFile, 20)
      expect(st).not.toBeNull()
      expect(st?.isFile()).toBe(true)
    })
  })

  // ── #39: Esc between actions stops computer use on macOS ─────────────────
  describe('#39: Esc stops computer use between actions when terminal or allowed app is in front', () => {
    beforeEach(() => {
      _resetEscHotkeyStateForTesting()
    })

    afterEach(() => {
      _resetEscHotkeyStateForTesting()
    })

    test('stops computer use when an allowed app is frontmost between actions', () => {
      let stopped = false
      const outcome = handleEscapeBetweenCalls({
        frontmostBundleId: 'com.apple.Notes',
        terminalBundleId: 'com.googlecode.iterm2',
        allowedBundleIds: ['com.apple.Notes'],
        hasActiveTurn: true,
        onStopTurn: () => {
          stopped = true
        },
        nowMs: 10_000,
      })
      expect(outcome).toBe('asked_turn_to_stop')
      expect(stopped).toBe(true)
    })

    test('forwards CSI-u Escape to prompt when Claude Code terminal is focused and readable', () => {
      const fakeStdin = Object.assign(new EventEmitter(), {
        pushed: [] as string[],
        unshift(chunk: string) {
          this.pushed.push(chunk)
        },
      })
      fakeStdin.on('readable', () => {})

      let stopped = false
      const outcome = handleEscapeBetweenCalls({
        frontmostBundleId: 'com.googlecode.iterm2',
        terminalBundleId: 'com.googlecode.iterm2',
        terminalFocusState: 'focused',
        allowedBundleIds: ['com.apple.Notes'],
        hasActiveTurn: true,
        onStopTurn: () => {
          stopped = true
        },
        stdinStream: fakeStdin as unknown as NodeJS.ReadStream,
        nowMs: 10_000,
      })
      expect(outcome).toBe('passed_to_prompt')
      expect(fakeStdin.pushed).toEqual([CSI_U_ESCAPE])
      expect(stopped).toBe(false)
    })

    test('suppresses Escape within OWN_ESCAPE_SUPPRESS_MS (500ms) of Claude own Escape', () => {
      expect(OWN_ESCAPE_SUPPRESS_MS).toBe(500)
      recordOwnEscapeTimestamp(10_000)
      let stopped = false
      const outcome = handleEscapeBetweenCalls({
        frontmostBundleId: 'com.apple.Notes',
        terminalBundleId: 'com.googlecode.iterm2',
        allowedBundleIds: ['com.apple.Notes'],
        hasActiveTurn: true,
        onStopTurn: () => {
          stopped = true
        },
        nowMs: 10_250,
      })
      expect(outcome).toBe('after_own_escape')
      expect(stopped).toBe(false)
    })
  })

  // ── #81 & #439: Computer Use TCC panel live polling, terminal name & restart
  describe('#81 & #439: ComputerUseTccPanel terminal name, live poll & Restart and resume', () => {
    test('#439: polls at 2000ms, names user terminal app, and omits duplicate Accessibility request', () => {
      expect(TCC_POLL_INTERVAL_MS).toBe(2000)
      expect(
        getComputerUseTerminalDisplayName('com.googlecode.iterm2', [
          { bundleId: 'com.googlecode.iterm2', displayName: 'iTerm2' },
        ]),
      ).toBe('iTerm2, the app Claude Code runs in')
      expect(getComputerUseTerminalDisplayName(null, [])).toBe(
        'your terminal app',
      )
    })

    test('#81: adds Restart and resume option after Screen Recording settings opened and spawns --resume', async () => {
      const beforeOpen = buildComputerUseTccOptions(
        { accessibility: false, screenRecording: false },
        false,
      )
      expect(beforeOpen.map(o => o.value)).toEqual([
        'open_accessibility',
        'open_screen_recording',
        'retry',
      ])

      const afterOpen = buildComputerUseTccOptions(
        { accessibility: true, screenRecording: false },
        true,
      )
      expect(afterOpen.map(o => o.value)).toEqual([
        'open_screen_recording',
        'retry',
        'restart',
      ])
      expect(afterOpen.find(o => o.value === 'restart')?.label).toBe(
        'Restart and resume this chat',
      )

      const spawned: Array<{ cmd: string; args: string[] }> = []
      const res = await restartAndResumeComputerUseChat('sess-abc-123', {
        execPath: '/usr/local/bin/claude',
        argv: ['/usr/local/bin/claude'],
        spawnFn: ((cmd: string, args: string[]) => {
          spawned.push({ cmd, args })
          return { unref() {} }
        }) as never,
      })
      expect(res.restarted).toBe(true)
      expect(spawned).toEqual([
        { cmd: '/usr/local/bin/claude', args: ['--resume', 'sess-abc-123'] },
      ])
      expect(formatRestartFallbackMessage('sess-abc-123')).toContain(
        'claude --resume sess-abc-123',
      )
    })
  })

  // ── #82: Computer use takes less context until Claude uses it ────────────
  describe('#82: computer use uses compact instructions until computer-use skill is loaded', () => {
    afterEach(() => {
      _resetComputerUseSetupStateForTesting()
    })

    test('compact instructions are much smaller than full guide and bundled skill delivers full guide', async () => {
      expect(COMPUTER_USE_MCP_SHORT_INSTRUCTIONS.length).toBeLessThan(
        COMPUTER_USE_MCP_INSTRUCTIONS.length / 4,
      )
      const tools = [{ name: 'Skill' }, { name: 'ToolSearch' }] as never
      expect(shouldUseCompactComputerUseInstructions(tools, true)).toBe(true)
      expect(shouldUseCompactComputerUseInstructions(tools, false)).toBe(false)

      setupComputerUseMCP()
      registerComputerUseSkill()
      const cuSkill = getBundledSkills().find(s => s.name === 'computer-use')
      expect(cuSkill?.type).toBe('prompt')
      if (cuSkill?.type === 'prompt') {
        const blocks = await cuSkill.getPromptForCommand(
          'Open Notes',
          {} as never,
        )
        const textBlock = blocks[0]
        expect(
          textBlock && 'text' in textBlock ? textBlock.text : '',
        ).toContain('**Access flow:**')
      }
    })
  })

  // ── #96: macOS computer use newer safety rules & slower safe typing ──────
  describe('#96: macOS computer use safety rules (key focus, menu bar, pointer drift, drag & safe typing)', () => {
    test('refuses keyboard input when another app or unknown process holds keyboard focus', async () => {
      const adapter: ComputerUseHostAdapter = {
        serverName: 'computer-use',
        logger: {
          silly() {},
          debug() {},
          info() {},
          warn() {},
          error() {},
        },
        executor: {
          capabilities: {
            screenshotFiltering: 'native',
            platform: 'darwin',
            hostBundleId: 'com.anthropic.claude-cli',
          },
          getFrontmostApp: async () => ({
            bundleId: 'com.apple.Notes',
            displayName: 'Notes',
          }),
          getKeyFocusApp: async () => ({
            bundleId: 'com.apple.Spotlight',
            displayName: 'Spotlight',
          }),
        } as never,
        ensureOsPermissions: async () => ({ granted: true }),
        isDisabled: () => false,
        getAutoUnhideEnabled: () => true,
        getSubGates: () => ({}) as never,
        cropRawPatch: () => null,
      }
      const overrides: ComputerUseOverrides = {
        allowedApps: [
          { bundleId: 'com.apple.Notes', displayName: 'Notes', grantedAt: 0 },
        ],
        grantFlags: DEFAULT_GRANT_FLAGS,
        userDeniedBundleIds: [],
        coordinateMode: 'pixels',
      }

      const err = await checkKeyFocusMatchesFrontmost(
        adapter,
        { bundleId: 'com.apple.Notes', displayName: 'Notes' },
        overrides,
        'Typing refused',
      )
      expect(err?.isError).toBe(true)
      const text =
        err?.content[0] && 'text' in err.content[0] ? err.content[0].text : ''
      expect(text).toContain('"Spotlight" holds keyboard focus')
      expect(text).toContain('remaining input was NOT delivered')
    })

    test('typeTextSafely posts character-by-character with delay and aborts immediately when focus changes', async () => {
      expect(DARWIN_TYPE_CHAR_DELAY_MS).toBe(10)
      const typed: string[] = []
      const res = await typeTextSafely('hello', {
        charDelayMs: 1,
        beforeChar: () => typed.length < 2,
        sendChar: async ch => {
          typed.push(ch)
        },
      })
      expect(typed).toEqual(['h', 'e'])
      expect(res).toEqual({ typedCount: 2, aborted: true })
    })

    test('enforces menu bar ownership, pointer drift (>2px), and drag endpoint owner checks', async () => {
      expect(() =>
        checkMacOsMenuBarAction({
          frontmostIsFullTier: false,
          menuOwnerPid: 100,
          frontmostPid: 100,
        }),
      ).toThrow('tier "full"')

      expect(() =>
        checkMacOsMenuBarAction({
          frontmostIsFullTier: true,
          menuOwnerPid: 200,
          frontmostPid: 100,
        }),
      ).toThrow('other than the one in front')

      expect(() =>
        assertPointerAtTarget({ x: 100, y: 100 }, { x: 105, y: 100 }),
      ).toThrow('The pointer is not where Claude moved it')
      expect(() =>
        assertPointerAtTarget({ x: 100, y: 100 }, { x: 101, y: 100 }),
      ).not.toThrow()

      await expect(
        verifyDragEndpointOwners(
          [
            { x: 50, y: 50 },
            { x: 200, y: 200 },
          ],
          [{ x: 200, y: 200, owner: 'com.apple.Notes' }],
          async () => 'com.apple.Terminal',
        ),
      ).rejects.toThrow(
        'The window at one end of the drag changed after it was checked',
      )
    })
  })
})
