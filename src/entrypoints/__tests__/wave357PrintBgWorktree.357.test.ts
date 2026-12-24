import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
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
import {
  attachEarlierResultsToJsonResult,
  classifyManagedHookFailureReason,
  countsAsHeadlessLastMessage,
  extractEarlierResultAnswer,
  formatManagedHookFailureWarning,
  PrintManagedHookWarningWriter,
  resolveBuiltInCommandErrorResult,
  shouldWarnManagedHookFailureOnStderr,
} from 'src/cli/print/outputFormatting.js'
import {
  InterruptedResultWait,
  shouldHoldShutdownForPrintSignal,
} from 'src/cli/print/wave337PrintRuntime.js'
import {
  collectPendingPrintBgTasks,
  findStaleFallbackWakeupIds,
  isPrintBgTaskStillPending,
  isPrintBgWaitForeverTask,
  nextPrintBgWaitGate,
  PRINT_BG_WAIT_CEILING_MS_DEFAULT,
  shouldApplyPrintBgWaitCeiling,
} from 'src/cli/printBgWait.js'
import { rmHandler, stopBgJobHandler } from 'src/daemon/bgHandlers.js'
import {
  deleteJob,
  findSiblingSettledWorktreeRecord,
  FULL_SESSION_UUID_RE,
  resolveJobShortByPrefix,
} from 'src/daemon/deleteJob.js'
import { SDKResultSuccessSchema } from 'src/entrypoints/sdk/coreSchemas.js'
import { emitLocalCommandResult } from 'src/queryEngine/localCommandOutput.js'
import {
  isContentFilterAssistantMessage,
  isContentFilterStopReason,
  resolveQueryEngineResultVerdict,
} from 'src/queryEngine/resultVerdict.js'
import type { Tool } from 'src/Tool.js'
import {
  isAgentUsageLimitStop,
  isSubagentSafeguardsRefusal,
  resolveAgentTools,
  runAsyncAgentLifecycle,
  type WorktreeCleanupOptions,
} from 'src/tools/AgentTool/agentToolUtils.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js'
import type { Message } from 'src/types/message.js'
import { EMPTY_USAGE } from '@ant/model-provider'

const tempDirs: string[] = []
const origConfigDir = process.env.CLAUDE_CONFIG_DIR

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  if (origConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = origConfigDir
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 2B (2.1.346–2.1.357): print mode, background tasks, worktree safety, and CLI session IDs', () => {
  // -------------------------------------------------------------------------
  // 1. #148: earlier_results in claude -p --output-format json
  // -------------------------------------------------------------------------
  describe('#148: earlier_results in claude -p --output-format json', () => {
    test('extracts non-empty earlier turn answers and skips blank/non-result frames', () => {
      expect(
        extractEarlierResultAnswer({
          type: 'result',
          subtype: 'success',
          result: 'Starting background build...',
        }),
      ).toBe('Starting background build...')
      expect(
        extractEarlierResultAnswer({
          type: 'result',
          subtype: 'success',
          result: '   \n  ',
        }),
      ).toBeUndefined()
      expect(
        extractEarlierResultAnswer({
          type: 'assistant',
          result: 'ignored',
        }),
      ).toBeUndefined()
    })

    test('omits earlier_results on single-turn JSON output and attaches it on multi-turn runs', () => {
      const base = {
        type: 'result' as const,
        subtype: 'success' as const,
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: false,
        num_turns: 1,
        result: 'Final answer after background task.',
        stop_reason: 'end_turn',
        total_cost_usd: 0.01,
        usage: EMPTY_USAGE,
        modelUsage: {},
        permission_denials: [],
        uuid: '00000000-0000-4000-8000-000000000001' as const,
        session_id: 'sess-148',
      }
      const single = attachEarlierResultsToJsonResult(base, [])
      expect('earlier_results' in single).toBe(false)

      const multi = attachEarlierResultsToJsonResult(base, [
        'Launched background test suite.',
        'Waiting on shard 2.',
      ])
      expect(multi.earlier_results).toEqual([
        'Launched background test suite.',
        'Waiting on shard 2.',
      ])
      const parsed = SDKResultSuccessSchema().safeParse(multi)
      expect(parsed.success).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // 2. #652: claude -p exits 1 when skill or custom command can't build prompt
  // -------------------------------------------------------------------------
  describe('#652: claude -p exits 1 when skill/custom command prompt build fails', () => {
    test('emitLocalCommandResult sets is_error: true for string and array <local-command-stderr> and error system messages', async () => {
      const dummyState = {
        totalUsage: EMPTY_USAGE,
        permissionDenials: [],
      } as unknown as Parameters<typeof emitLocalCommandResult>[0]['state']

      async function collectResult(messagesFromUserInput: Message[]) {
        const gen = emitLocalCommandResult({
          state: dummyState,
          messagesFromUserInput,
          messages: messagesFromUserInput,
          persistSession: false,
          startTime: Date.now(),
          resultText: undefined,
          mainLoopModel: 'claude-sonnet-4-6',
          initialAppStateFastMode: false,
        })
        let resultFrame: Record<string, unknown> | undefined
        for await (const msg of gen) {
          if (msg.type === 'result') {
            resultFrame = msg as unknown as Record<string, unknown>
          }
        }
        return resultFrame
      }

      // Array content block carrying <local-command-stderr> (e.g. skill shell command failure with preceding blocks)
      const arrayErrResult = await collectResult([
        {
          type: 'user',
          uuid: '00000000-0000-4000-8000-000000000010',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'prefix' },
              {
                type: 'text',
                text: '<local-command-stderr>Bash command failed: exit code 127</local-command-stderr>',
              },
            ],
          },
        } as unknown as Message,
      ])
      expect(arrayErrResult?.is_error).toBe(true)
      expect(arrayErrResult?.result).toBe('Bash command failed: exit code 127')

      // Error-level system message from failed prompt build
      const sysErrResult = await collectResult([
        {
          type: 'system',
          subtype: 'informational',
          level: 'error',
          content: 'Skill /deploy failed to build prompt: shell exited 1',
          uuid: '00000000-0000-4000-8000-000000000011',
        } as unknown as Message,
      ])
      expect(sysErrResult?.is_error).toBe(true)
      expect(sysErrResult?.result).toBe(
        'Skill /deploy failed to build prompt: shell exited 1',
      )

      // resolveBuiltInCommandErrorResult also enforces is_error: true for text & json
      const normalized = resolveBuiltInCommandErrorResult(
        {
          type: 'result',
          subtype: 'success',
          is_error: false as boolean,
          result: '',
        },
        'Command failed: exit 1',
      )
      expect(normalized.is_error).toBe(true)
      expect(normalized.result).toBe('Command failed: exit 1')
    })

    test('processSlashCommand tags MalformedCommandError with <local-command-stderr>', () => {
      const src = readFileSync(
        join(
          process.cwd(),
          'src/utils/processUserInput/processSlashCommand.tsx',
        ),
        'utf8',
      )
      expect(src).toContain(
        'inputString: `<local-command-stderr>${e.message}</local-command-stderr>`',
      )
    })
  })

  // -------------------------------------------------------------------------
  // 3. #429: stderr warning when managed hook fails non-blockingly in claude -p
  // -------------------------------------------------------------------------
  describe('#429: managed hook failure stderr warning in claude -p', () => {
    test('platform/format/TTY gating: always on POSIX, Windows only for text output in terminal', () => {
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'darwin',
          outputFormat: 'json',
          stderrIsTerminal: false,
        }),
      ).toBe(true)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'linux',
          outputFormat: 'stream-json',
          stderrIsTerminal: false,
        }),
      ).toBe(true)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'win32',
          outputFormat: 'text',
          stderrIsTerminal: true,
        }),
      ).toBe(true)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'win32',
          outputFormat: undefined,
          stderrIsTerminal: true,
        }),
      ).toBe(true)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'win32',
          outputFormat: 'text',
          stderrIsTerminal: false,
        }),
      ).toBe(false)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'win32',
          outputFormat: 'json',
          stderrIsTerminal: true,
        }),
      ).toBe(false)
      expect(
        shouldWarnManagedHookFailureOnStderr({
          platform: 'win32',
          outputFormat: 'stream-json',
          stderrIsTerminal: true,
        }),
      ).toBe(false)
    })

    test('classifies failed_to_run, timed_out, invalid_json and ignores success/blocking', () => {
      expect(
        classifyManagedHookFailureReason({
          outcome: 'error',
          exitCode: 1,
          stderr: 'spawn ENOENT',
        }),
      ).toBe('failed_to_run')
      expect(
        classifyManagedHookFailureReason({
          outcome: 'cancelled',
          stderr: 'Hook timed out after 5000ms',
          stoppedAfterItsTimeout: true,
        }),
      ).toBe('timed_out')
      expect(
        classifyManagedHookFailureReason({
          outcome: 'error',
          exitCode: 1,
          stderr: 'JSON validation failed: invalid JSON syntax',
        }),
      ).toBe('invalid_json')
      expect(
        classifyManagedHookFailureReason({ outcome: 'success', exitCode: 0 }),
      ).toBeUndefined()
      expect(
        classifyManagedHookFailureReason({ outcome: 'error', exitCode: 2 }),
      ).toBeUndefined()
    })

    test('PrintManagedHookWarningWriter writes stderr warning once per managed hook failure and skips non-managed hooks', () => {
      const lines: string[] = []
      const writer = new PrintManagedHookWarningWriter('json', {
        platform: 'linux',
        stderrIsTerminal: false,
        writeStderr: s => lines.push(s),
      })

      writer.observe({
        hookId: 'h1',
        hookEvent: 'PreToolUse',
        hookName: 'corp-audit',
        outcome: 'error',
        exitCode: 1,
        stderr: 'command not found',
        isManagedHook: true,
      })
      // Duplicate hookId is deduplicated
      writer.observe({
        hookId: 'h1',
        hookEvent: 'PreToolUse',
        hookName: 'corp-audit',
        outcome: 'error',
        exitCode: 1,
        stderr: 'command not found',
        isManagedHook: true,
      })
      // Non-managed hook produces no warning
      writer.observe({
        hookId: 'h2',
        hookEvent: 'PreToolUse',
        hookName: 'user-hook',
        outcome: 'error',
        exitCode: 1,
        stderr: 'boom',
        isManagedHook: false,
      })
      // Managed invalid JSON via stream message
      writer.observeStreamMessage({
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'h3',
        hook_event: 'SessionStart',
        hook_name: 'corp-init',
        outcome: 'error',
        exit_code: 1,
        stderr: 'Not a valid hook output',
        hookSource: 'policySettings',
      })
      // Managed timeout
      writer.observe({
        hookId: 'h4',
        hookEvent: 'Stop',
        hookName: 'corp-stop',
        outcome: 'error',
        stderr: 'timed out after 10000ms',
        isManagedHook: true,
      })

      expect(lines).toEqual([
        `${formatManagedHookFailureWarning({ hookEvent: 'PreToolUse', hookName: 'corp-audit', reason: 'failed_to_run' })}\n`,
        `${formatManagedHookFailureWarning({ hookEvent: 'SessionStart', hookName: 'corp-init', reason: 'invalid_json' })}\n`,
        `${formatManagedHookFailureWarning({ hookEvent: 'Stop', hookName: 'corp-stop', reason: 'timed_out' })}\n`,
      ])

      // Windows + json suppresses warning
      const winLines: string[] = []
      const winWriter = new PrintManagedHookWarningWriter('json', {
        platform: 'win32',
        stderrIsTerminal: true,
        writeStderr: s => winLines.push(s),
      })
      winWriter.observe({
        hookId: 'h5',
        hookEvent: 'PreToolUse',
        hookName: 'corp-audit',
        outcome: 'error',
        exitCode: 1,
        isManagedHook: true,
      })
      expect(winLines).toEqual([])
    })
  })

  // -------------------------------------------------------------------------
  // 4. #24: --json-schema and workflow agents with schema fail on content filter
  // -------------------------------------------------------------------------
  describe('#24: --json-schema and workflow agents fail on content filter refusal', () => {
    test('resolveQueryEngineResultVerdict marks error and drops structured output on refusal or content_filter', () => {
      expect(isContentFilterStopReason('refusal')).toBe(true)
      expect(isContentFilterStopReason('content_filter')).toBe(true)
      expect(isContentFilterStopReason('end_turn')).toBe(false)

      const refusalMsg = {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'content_filter',
          content: [{ type: 'text', text: '{"ok":true}' }],
        },
      } as unknown as Message
      expect(isContentFilterAssistantMessage(refusalMsg)).toBe(true)

      // Even when structuredOutput was NOT captured yet (survivingStructuredOutputs=0),
      // content_filter/refusal with hasJsonSchema: true MUST NOT report success!
      for (const stopReason of ['refusal', 'content_filter'] as const) {
        const verdict = resolveQueryEngineResultVerdict({
          result: refusalMsg,
          lastStopReason: stopReason,
          deferredThisTurn: false,
          isApiErrorLatched: false,
          apiErrorStatus: null,
          apiErrorText: '',
          lastTurnAssistantText: 'Blocked by filter',
          structuredOutput: { ok: true },
          refusalDroppedStructuredOutput: false,
          hasJsonSchema: true,
          stoppedByPermissionCheck: false,
        })
        expect(verdict.subtype).toBe('success')
        expect(verdict.isError).toBe(true)
        if (verdict.subtype === 'success') {
          expect(verdict.structuredOutput).toBeUndefined()
        }
      }
    })

    test('isSubagentSafeguardsRefusal detects both refusal and content_filter for workflow agents', () => {
      const contentFilterAssistant = {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'content_filter',
          content: [{ type: 'text', text: '{"status":"ok"}' }],
        },
      } as unknown as Message
      const refusalAssistant = {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'refusal',
          content: [],
        },
      } as unknown as Message
      const normalAssistant = {
        type: 'assistant',
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"status":"ok"}' }],
        },
      } as unknown as Message

      expect(isSubagentSafeguardsRefusal(contentFilterAssistant)).toBe(true)
      expect(isSubagentSafeguardsRefusal(refusalAssistant)).toBe(true)
      expect(isSubagentSafeguardsRefusal(normalAssistant)).toBe(false)
    })
  })

  // -------------------------------------------------------------------------
  // 5. #39: --json-schema preserves StructuredOutput when --agent has tools list
  // -------------------------------------------------------------------------
  describe('#39: StructuredOutput survives --agent with explicit tools list', () => {
    const makeStubTool = (name: string): Tool => ({ name }) as unknown as Tool

    test('resolveAgentTools keeps StructuredOutput on main thread even when agent tools/disallowedTools omit it', () => {
      const readTool = makeStubTool('Read')
      const grepTool = makeStubTool('Grep')
      const bashTool = makeStubTool('Bash')
      const structuredTool = makeStubTool(SYNTHETIC_OUTPUT_TOOL_NAME)

      const resolved = resolveAgentTools(
        {
          tools: ['Read', 'Grep'],
          disallowedTools: [SYNTHETIC_OUTPUT_TOOL_NAME],
          source: 'userSettings',
        },
        [readTool, grepTool, bashTool, structuredTool],
        false,
        true,
      )
      const names = resolved.resolvedTools.map(t => t.name)
      expect(names).toContain('Read')
      expect(names).toContain('Grep')
      expect(names).toContain(SYNTHETIC_OUTPUT_TOOL_NAME)
      expect(names).not.toContain('Bash')
    })

    test('subagent resolveAgentTools (isMainThread=false) still respects explicit tools list', () => {
      const readTool = makeStubTool('Read')
      const structuredTool = makeStubTool(SYNTHETIC_OUTPUT_TOOL_NAME)
      const resolved = resolveAgentTools(
        { tools: ['Read'], source: 'userSettings' },
        [readTool, structuredTool],
        false,
        false,
      )
      expect(resolved.resolvedTools.map(t => t.name)).toEqual(['Read'])
    })
  })

  // -------------------------------------------------------------------------
  // 6. #28: deleting bg session keeps worktree with another stopped session's uncommitted changes
  // -------------------------------------------------------------------------
  describe('#28: deleteJob preserves worktree containing uncommitted changes of another stopped session', () => {
    test('keeps worktree (even under force:true) when another stopped session started inside it has uncommitted changes', async () => {
      const configDir = makeTempDir('claude-cfg-28-')
      const repoDir = makeTempDir('claude-repo-28-')
      const wtDir = join(repoDir, '.claude', 'worktrees', 'bg-outer-11112222')
      process.env.CLAUDE_CONFIG_DIR = configDir

      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repoDir,
      })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
      writeFileSync(join(repoDir, 'README.md'), 'init\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
      mkdirSync(join(repoDir, '.claude', 'worktrees'), { recursive: true })
      execFileSync(
        'git',
        ['worktree', 'add', '-b', 'worktree-bg-outer', wtDir],
        { cwd: repoDir },
      )

      // Uncommitted change created by stopped inner session B inside wtDir
      const innerFile = join(wtDir, 'inner-session-work.txt')
      writeFileSync(innerFile, 'important uncommitted work\n')

      const jobsDir = join(configDir, 'jobs')
      const shortA = 'aaaa1111'
      const shortB = 'bbbb2222'
      mkdirSync(join(jobsDir, shortA), { recursive: true })
      mkdirSync(join(jobsDir, shortB), { recursive: true })

      writeFileSync(
        join(jobsDir, shortA, 'state.json'),
        JSON.stringify({
          id: shortA,
          sessionId: `${shortA}-0000-4000-8000-000000000001`,
          state: 'stopped',
          cwd: wtDir,
          originCwd: repoDir,
          worktreePath: wtDir,
          worktreeBranch: 'worktree-bg-outer',
          intent: 'outer bg session',
          respawnFlags: [],
        }),
      )
      writeFileSync(
        join(jobsDir, shortB, 'state.json'),
        JSON.stringify({
          id: shortB,
          sessionId: `${shortB}-0000-4000-8000-000000000002`,
          state: 'stopped',
          cwd: wtDir,
          intent: 'stopped session started inside worktree',
          respawnFlags: [],
        }),
      )

      const sibling = await findSiblingSettledWorktreeRecord(
        shortA,
        wtDir,
        wtDir,
      )
      expect(sibling).toEqual({
        kind: 'claimed',
        siblingShort: shortB,
        siblingCwd: wtDir,
      })

      const delResult = await deleteJob(shortA, {
        force: true,
        knownGone: true,
      })
      expect(delResult.removed).toBe(false)
      expect(delResult.keptReason).toBe('shared_record')
      expect(delResult.keptWorktree).toBe(wtDir)
      expect(existsSync(innerFile)).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // 7. #29: background subagent keeps unchanged worktree on usage/turn limit
  // -------------------------------------------------------------------------
  describe('#29: background subagent keeps worktree on usage limit or turn limit', () => {
    test('isAgentUsageLimitStop detects usage-limit / 429 errors', () => {
      expect(
        isAgentUsageLimitStop([], new Error('Usage limit reached (429)')),
      ).toBe(true)
      expect(
        isAgentUsageLimitStop([
          {
            type: 'assistant',
            error: 'rate_limit',
            isApiErrorMessage: true,
            message: { role: 'assistant', content: [] },
          } as unknown as Message,
        ]),
      ).toBe(true)
      expect(isAgentUsageLimitStop([], new Error('normal syntax error'))).toBe(
        false,
      )
    })

    test('runAsyncAgentLifecycle requests keepIfUnchanged on max_turns and usage_limit, not on normal completion', async () => {
      const captured: Array<WorktreeCleanupOptions | undefined> = []

      const makeCtx = () => {
        const state: Record<string, unknown> = {
          tasks: {
            'agent-29': {
              id: 'agent-29',
              type: 'local_agent',
              status: 'running',
              description: 'worker',
              startTime: Date.now(),
              outputFile: '',
              outputOffset: 0,
              notified: false,
              isBackgrounded: true,
            },
          },
          transcripts: {},
          toolPermissionContext: { mode: 'default' },
        }
        return {
          toolUseId: 'tu-29',
          options: { tools: [], mainLoopModel: 'claude-sonnet-4-6' },
          getAppState: () => state as never,
          setAppState: (updater: (prev: never) => never) => {
            Object.assign(state, updater(state as never))
          },
        }
      }

      // Case 1: max_turns_reached
      {
        const ctx = makeCtx()
        await runAsyncAgentLifecycle({
          taskId: 'agent-29',
          abortController: new AbortController(),
          makeStream: async function* () {
            yield {
              type: 'assistant',
              uuid: 'u1',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'partial progress' }],
              },
            } as unknown as Message
            yield {
              type: 'attachment',
              uuid: 'u2',
              attachment: {
                type: 'max_turns_reached',
                turnCount: 5,
                maxTurns: 5,
              },
            } as unknown as Message
          },
          metadata: {
            prompt: 'do work',
            resolvedAgentModel: 'claude-sonnet-4-6',
            isBuiltInAgent: false,
            startTime: Date.now(),
            agentType: 'worker',
            isAsync: true,
          },
          description: 'worker',
          toolUseContext: ctx as never,
          rootSetAppState: ctx.setAppState as never,
          agentIdForCleanup: 'agent-29',
          enableSummarization: false,
          getWorktreeResult: async opts => {
            captured.push(opts)
            return { worktreePath: '/tmp/wt-kept', worktreeBranch: 'wt-b' }
          },
        })
      }

      // Case 2: usage limit throw
      {
        const ctx = makeCtx()
        await runAsyncAgentLifecycle({
          taskId: 'agent-29',
          abortController: new AbortController(),
          makeStream: async function* () {
            yield* []
            throw new Error('HTTP 429 usage limit exceeded')
          },
          metadata: {
            prompt: 'do work',
            resolvedAgentModel: 'claude-sonnet-4-6',
            isBuiltInAgent: false,
            startTime: Date.now(),
            agentType: 'worker',
            isAsync: true,
          },
          description: 'worker',
          toolUseContext: ctx as never,
          rootSetAppState: ctx.setAppState as never,
          agentIdForCleanup: 'agent-29',
          enableSummarization: false,
          getWorktreeResult: async opts => {
            captured.push(opts)
            return { worktreePath: '/tmp/wt-kept', worktreeBranch: 'wt-b' }
          },
        })
      }

      // Case 3: normal completion (no max_turns, no usage limit)
      {
        const ctx = makeCtx()
        await runAsyncAgentLifecycle({
          taskId: 'agent-29',
          abortController: new AbortController(),
          makeStream: async function* () {
            yield {
              type: 'assistant',
              uuid: 'u3',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'all done' }],
              },
            } as unknown as Message
          },
          metadata: {
            prompt: 'do work',
            resolvedAgentModel: 'claude-sonnet-4-6',
            isBuiltInAgent: false,
            startTime: Date.now(),
            agentType: 'worker',
            isAsync: true,
          },
          description: 'worker',
          toolUseContext: ctx as never,
          rootSetAppState: ctx.setAppState as never,
          agentIdForCleanup: 'agent-29',
          enableSummarization: false,
          getWorktreeResult: async opts => {
            captured.push(opts)
            return {}
          },
        })
      }

      expect(captured).toEqual([
        { keepIfUnchanged: true, reason: 'max_turns' },
        { keepIfUnchanged: true, reason: 'usage_limit' },
        undefined,
      ])
    })

    test('resumeAgent does not silently fall back to main checkout when worktree is missing', () => {
      const src = readFileSync(
        join(process.cwd(), 'src/tools/AgentTool/resumeAgent.ts'),
        'utf8',
      )
      expect(src).not.toContain('falling back to parent cwd')
      expect(src).toContain('Refusing to run in the main checkout')
    })
  })

  // -------------------------------------------------------------------------
  // 8. #34: claude -p waits for background subagent on Monitor/bash/message race
  // -------------------------------------------------------------------------
  describe('#34: claude -p waits for background subagent finishing alongside Monitor/bash/message', () => {
    test('collectPendingPrintBgTasks keeps waiting on unnotified, keepalive, pendingMessage, queued command, or resuming subagents', () => {
      const tasks = [
        // Mid-completion before enqueueAgentNotification
        {
          id: 'a-unnotified',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: false,
        },
        // Parked on Monitor keepalive
        {
          id: 'a-monitor',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
          keepaliveReasons: new Set(['monitor:m1']),
        },
        // Parked on background bash keepalive
        {
          id: 'a-bash',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
          keepaliveReasons: new Set(['bash:b1']),
        },
        // Got an inbound message just as it finished
        {
          id: 'a-msg',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
          pendingMessages: ['check this too'],
        },
        // Has a queued Monitor/bash/message command targeting it
        {
          id: 'a-queued',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
        },
        // Actively resuming
        {
          id: 'a-resuming',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
          isResuming: true,
        },
        // Fully done & notified with nothing pending
        {
          id: 'a-done',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
        },
      ]

      const pending = collectPendingPrintBgTasks(tasks, {
        queuedCommands: [{ agentId: 'a-queued' }],
      })
      expect(pending.map(t => t.id)).toEqual([
        'a-unnotified',
        'a-monitor',
        'a-bash',
        'a-msg',
        'a-queued',
        'a-resuming',
      ])
      expect(
        isPrintBgTaskStillPending({
          id: 'a-done',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          notified: true,
        }),
      ).toBe(false)
    })
  })

  // -------------------------------------------------------------------------
  // 9. #35: claude -p does not stop bg subagents/workflows after 10m while wakeup open
  // -------------------------------------------------------------------------
  describe('#35: 10-minute ceiling does not stop subagents/workflows while scheduled wakeup keeps run open', () => {
    test('shouldApplyPrintBgWaitCeiling suppresses ceiling while hasPendingScheduledWakeup is true', () => {
      expect(
        shouldApplyPrintBgWaitCeiling({
          ceilingMs: PRINT_BG_WAIT_CEILING_MS_DEFAULT,
          elapsedMs: PRINT_BG_WAIT_CEILING_MS_DEFAULT + 60_000,
          hasPendingScheduledWakeup: true,
        }),
      ).toBe(false)
      expect(
        shouldApplyPrintBgWaitCeiling({
          ceilingMs: PRINT_BG_WAIT_CEILING_MS_DEFAULT,
          elapsedMs: PRINT_BG_WAIT_CEILING_MS_DEFAULT + 1,
          hasPendingScheduledWakeup: false,
        }),
      ).toBe(true)
    })

    test('nextPrintBgWaitGate does not sweep local_agent or local_workflow when scheduled wakeup is pending', () => {
      expect(isPrintBgWaitForeverTask({ type: 'local_agent' })).toBe(true)
      expect(isPrintBgWaitForeverTask({ type: 'local_workflow' })).toBe(true)

      const gate = nextPrintBgWaitGate({
        runningBackgroundTasks: [
          { id: 'a1', type: 'local_agent' },
          { id: 'w1', type: 'local_workflow' },
        ],
        inputClosed: true,
        hasMainThreadQueued: false,
        hasActiveTeammates: false,
        hasPendingNotification: false,
        ceilingExceeded: true,
        hasPendingScheduledWakeup: true,
        deadline: null,
        swept: false,
        now: 2_000_000,
      })
      expect(gate.shouldSweep).toBe(false)
      expect(gate.deadline).toBeNull()
    })
  })

  // -------------------------------------------------------------------------
  // 10. #36: cancel stale fallback ScheduleWakeup timer after bg work finishes
  // -------------------------------------------------------------------------
  describe('#36: stale fallback timer cancelled once background work finishes', () => {
    test('identifies fallback timer created before task-woken turn, preserves newly armed or non-task wakeups', () => {
      const wokenAt = 2_000_000
      const staleIds = findStaleFallbackWakeupIds({
        inputClosed: true,
        wasWokenByBackgroundTask: true,
        hasRunningBgTasks: false,
        hasMainThreadQueued: false,
        detachedOwes: false,
        wokenTurnStartedAt: wokenAt,
        cronTasks: [
          { id: 'fallback-old', kind: 'loop', createdAt: wokenAt - 30_000 },
          { id: 'cron-regular', kind: 'cron', createdAt: wokenAt - 30_000 },
        ],
      })
      expect(staleIds).toEqual(['fallback-old'])

      // Newly scheduled wakeup during the woken turn is kept
      expect(
        findStaleFallbackWakeupIds({
          inputClosed: true,
          wasWokenByBackgroundTask: true,
          hasRunningBgTasks: false,
          hasMainThreadQueued: false,
          detachedOwes: false,
          wokenTurnStartedAt: wokenAt,
          cronTasks: [
            { id: 'rearmed', kind: 'loop', createdAt: wokenAt + 500 },
          ],
        }),
      ).toEqual([])

      // Turn NOT woken by background task (explicit /loop) keeps its timer
      expect(
        findStaleFallbackWakeupIds({
          inputClosed: true,
          wasWokenByBackgroundTask: false,
          hasRunningBgTasks: false,
          hasMainThreadQueued: false,
          detachedOwes: false,
          wokenTurnStartedAt: wokenAt,
          cronTasks: [
            { id: 'explicit-loop', kind: 'loop', createdAt: wokenAt - 10_000 },
          ],
        }),
      ).toEqual([])

      // While bg work is still running, keep the fallback timer
      expect(
        findStaleFallbackWakeupIds({
          inputClosed: true,
          wasWokenByBackgroundTask: true,
          hasRunningBgTasks: true,
          hasMainThreadQueued: false,
          detachedOwes: false,
          wokenTurnStartedAt: wokenAt,
          cronTasks: [
            { id: 'fallback-old', kind: 'loop', createdAt: wokenAt - 30_000 },
          ],
        }),
      ).toEqual([])
    })
  })

  // -------------------------------------------------------------------------
  // 11. #37: SIGTERM / Ctrl+C while waiting for bg work still prints reply
  // -------------------------------------------------------------------------
  describe('#37: SIGTERM / SIGINT while waiting for background work flushes reply', () => {
    test('shouldHoldShutdownForPrintSignal holds when waiting_for_agents or heldBackResult exists even without active abortController', () => {
      expect(
        shouldHoldShutdownForPrintSignal({
          running: false,
          hasActiveAbortController: false,
          hasHeldBackResult: true,
          runPhase: 'waiting_for_agents',
        }),
      ).toBe(true)
      expect(
        shouldHoldShutdownForPrintSignal({
          running: false,
          hasActiveAbortController: false,
          hasHeldBackResult: false,
          runPhase: 'waiting_for_agents',
        }),
      ).toBe(true)
      expect(
        shouldHoldShutdownForPrintSignal({
          running: false,
          hasActiveAbortController: false,
          hasHeldBackResult: false,
          runPhase: undefined,
        }),
      ).toBe(false)
    })

    test('InterruptedResultWait holds shutdown until stdout flush calls end()', async () => {
      const wait = new InterruptedResultWait()
      wait.hold('output_end')
      expect(wait.isHolding).toBe(true)
      expect(wait.waitsForOutputEnd).toBe(true)

      let drained = false
      const drainPromise = wait
        .waitForShutdownDrain(async () => {}, {
          resultBudgetMs: 1_000,
          flushBudgetMs: 500,
        })
        .then(() => {
          drained = true
        })

      // noteResultWritten does NOT end output_end prematurely before stdout writes
      wait.noteResultWritten()
      await Promise.resolve()
      expect(drained).toBe(false)

      // Once print.ts writes stdout and calls end(), shutdown drain finishes
      wait.end()
      await drainPromise
      expect(drained).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // 12. #38: late rate_limit_event after result does not cause "No messages returned"
  // -------------------------------------------------------------------------
  describe('#38: late usage-limit update after result does not overwrite lastMessage', () => {
    test('countsAsHeadlessLastMessage skips rate_limit_event and auth_status while keeping result', () => {
      expect(countsAsHeadlessLastMessage({ type: 'rate_limit_event' })).toBe(
        false,
      )
      expect(countsAsHeadlessLastMessage({ type: 'auth_status' })).toBe(false)
      expect(
        countsAsHeadlessLastMessage({ type: 'result', subtype: 'success' }),
      ).toBe(true)
    })
  })

  // -------------------------------------------------------------------------
  // 13. #46: stop, attach, logs, respawn, rm accept full session ID from /status
  // -------------------------------------------------------------------------
  describe('#46: CLI bg commands accept full session UUID shown by /status', () => {
    test('resolveJobShortByPrefix resolves full UUID (case-insensitively) and rejects mismatched UUID with same 8-hex prefix', async () => {
      const configDir = makeTempDir('claude-cfg-46-')
      process.env.CLAUDE_CONFIG_DIR = configDir
      const jobsDir = join(configDir, 'jobs')
      const fullUuid = 'deadbeef-1234-4567-89ab-cdef01234567'
      const short = 'deadbeef'
      mkdirSync(join(jobsDir, short), { recursive: true })
      writeFileSync(
        join(jobsDir, short, 'state.json'),
        JSON.stringify({
          id: short,
          sessionId: fullUuid,
          state: 'running',
          cwd: configDir,
          intent: 'demo',
          respawnFlags: [],
        }),
      )

      expect(FULL_SESSION_UUID_RE.test(fullUuid)).toBe(true)
      expect(await resolveJobShortByPrefix(fullUuid)).toEqual({
        ok: true,
        short,
      })
      expect(await resolveJobShortByPrefix(fullUuid.toUpperCase())).toEqual({
        ok: true,
        short,
      })
      // Different full UUID sharing the first 8 hex chars must NOT falsely match
      expect(
        await resolveJobShortByPrefix('deadbeef-9999-4567-89ab-cdef01234567'),
      ).toEqual({
        ok: false,
        kind: 'none',
        matches: [],
      })

      // Also verify stopBgJobHandler & rmHandler work end-to-end with the full UUID
      const stopOut: string[] = []
      let stoppedShort: string | undefined
      await stopBgJobHandler(fullUuid, {
        killJob: async s => {
          stoppedShort = s
          return { confirmed: true }
        },
        readState: () => ({ state: 'stopped' }),
        writeStdout: s => stopOut.push(s),
        writeStderr: () => {},
      })
      expect(stoppedShort).toBe(short)
      expect(stopOut.join('')).toContain(`stopped ${short}`)

      const rmOut: string[] = []
      let deletedShort: string | undefined
      await rmHandler(fullUuid, [], {
        readState: () => ({}),
        deleteJob: async s => {
          deletedShort = s
          return { removed: true }
        },
        writeStdout: s => rmOut.push(s),
        writeStderr: () => {},
      })
      expect(deletedShort).toBe(short)
      expect(rmOut.join('')).toContain(`removed ${short}`)
    })
  })
})
