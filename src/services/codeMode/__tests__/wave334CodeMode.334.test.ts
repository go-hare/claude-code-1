/**
 * Wave 3A (2.1.331 -> 2.1.334) comprehensive regression tests for all 16 Code Mode items:
 * #59, #60, #61, #62, #63, #64, #77, #87, #88, #89, #282, #327, #469, #470, #471, #473
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APIError } from '@anthropic-ai/sdk/error'
import { buildCodeModeWorktreeAndArtifactGuidance } from '../../../constants/prompts.js'
import { createToolDeps } from '../../../Tool.js'
import { FileWriteTool } from '../../../tools/FileWriteTool/FileWriteTool.js'
import {
  getLiveTasksFromTaskMap,
  runPollWaitLoop,
} from '../../../tools/PollTool/PollTool.js'
import { REPLTool } from '../../../tools/REPLTool/REPLTool.js'
import type { Message } from '../../../types/message.js'
import { createFileStateCacheWithSizeLimit } from '../../../utils/fileStateCache.js'
import { createMessageQueue } from '../../../utils/messageQueueManager.js'
import { tokenCountWithEstimation } from '../../../utils/tokens.js'
import {
  clearRejectedMediaBlocksForTests,
  createApiErrorAdapter,
  isRejectedMediaBlock,
  recordRejectedMediaBlock,
  stripLatestRejectedMediaBlock,
} from '../../api/claude/apiErrorAdaptation.js'
import { roughTokenCountEstimationForMessages } from '../../tokenEstimation.js'
import {
  executeCodeModeScript,
  formatCodeModeBackgroundCommandNotice,
  formatCodeModeBackgroundTimeLimitGuidance,
  wrapReplToolForCodeMode,
} from '../executor.js'
import {
  applyCodeModePlan,
  didSessionEndDuringCodeModeScript,
  extractUnsettledAsyncReplEvalId,
  findUnsettledAsyncReplEvals,
  planCodeModeFromSession,
} from '../executor/resumePlan.js'
import {
  checkPrefixedCodeModeShellCommand,
  isIgnoringBelowRmCheck,
} from '../executor/shellTemplate.js'
import {
  CodeModePreExecutionRefusalError,
  normalizeModRewrittenToolResult,
  releaseRetainedReplCallRow,
  stripLargeReplToolResultForMemory,
} from '../executor/toolBridge.js'
import {
  CODE_MODE_SEARCH_TOOLS_LIMITS,
  formatCodeModeDescribeToolDescription,
  formatCodeModeSearchToolAbout,
  shouldAutoStartCodeModeTurnAfterCommand,
} from '../executor/toolHelpers.js'
import {
  consumeReplConversationResumed,
  evaluateCodeModeEligibility,
  replStartedEmptyNote,
  resetCodeModeOptInStateForTests,
  setEngineCheckResultForTests,
  setReplConversationResumed,
  setStandaloneExecutableForTests,
  settleCodeModeOptIn,
} from '../optIn.js'
import {
  REPL_LONG_LIST_LIMITS,
  UnwritableArgumentsError,
  prepareReplToolArgsForLongLists,
} from '../replDosGuards.js'
import { lingerForAsyncReplEvents, ReplSessions } from '../replSessions.js'

afterEach(() => {
  resetCodeModeOptInStateForTests()
  clearRejectedMediaBlocksForTests()
})

describe('Wave 3A Code Mode Alignment (2.1.331 -> 2.1.334)', () => {
  test('#59: preserves lists over 4,096 items and refuses huge typed arrays immediately without freezing', async () => {
    const receivedLengths: number[] = []
    const res = await executeCodeModeScript({
      code: `
        const items = Array.from({ length: 5000 }, (_, i) => i);
        const out = await BatchTool({ items });
        return out.count;
      `,
      availableToolNames: ['BatchTool'],
      invokeTool: async (_name, input) => {
        const list = input.items as unknown[]
        receivedLengths.push(list.length)
        return { count: list.length }
      },
    })
    expect(receivedLengths).toEqual([5000])
    expect(res.result).toBe('5000')
    expect(res.tool_calls).toBe(1)

    // Huge typed array (> 200,000 items) is refused in O(1) without freezing
    const t0 = performance.now()
    expect(() =>
      prepareReplToolArgsForLongLists('UploadTool', {
        bytes: new Uint8Array(5_000_000),
      }),
    ).toThrow(UnwritableArgumentsError)
    expect(performance.now() - t0).toBeLessThan(200)

    let called = false
    const typedRes = await executeCodeModeScript({
      code: `await UploadTool({ bytes: new Uint8Array(300000) });`,
      availableToolNames: ['UploadTool'],
      invokeTool: async () => {
        called = true
        return {}
      },
    })
    expect(called).toBe(false)
    expect(typedRes.tool_calls).toBe(0)
    expect(typedRes.result).toContain('more than 200,000 items together')
    expect(typedRes.result).toContain('pass bytes as base64 text')

    // Long list exceeding textChars budget produces exact long-list error
    expect(() =>
      prepareReplToolArgsForLongLists(
        'BatchTool',
        { items: Array.from({ length: 5000 }, () => 'x'.repeat(20)) },
        { textChars: 5000 },
      ),
    ).toThrow(
      /characters as JSON, the limit when they have a list of over 4,096 items/,
    )
    expect(REPL_LONG_LIST_LIMITS.longItems).toBe(200_000)
    expect(REPL_LONG_LIST_LIMITS.textChars).toBe(16_777_216)
  })

  test('#60: message typed during a command starts a new turn on first Esc and stops on second Esc', () => {
    expect(
      shouldAutoStartCodeModeTurnAfterCommand({
        interruptedByEsc: true,
        hasQueuedPromptMessage: true,
        escPressCount: 1,
      }),
    ).toBe(true)
    expect(
      shouldAutoStartCodeModeTurnAfterCommand({
        interruptedByEsc: true,
        hasQueuedPromptMessage: true,
        escPressCount: 2,
      }),
    ).toBe(false)
    // Local slash commands after Esc still do NOT auto-start a turn (#582)
    expect(
      shouldAutoStartCodeModeTurnAfterCommand({
        interruptedByEsc: true,
        commandName: '/model',
        isLocalCommand: true,
        hasQueuedPromptMessage: true,
      }),
    ).toBe(false)
  })

  test('#61: reports when a slow command moved to the background with empty output and surfaces headless time limit', async () => {
    const res = await executeCodeModeScript({
      code: `await Bash({ command: 'npm run build' });`,
      invokeTool: async () => ({
        backgroundTaskId: 'bg-42',
        backgroundOutputPath: '/tmp/bg-42.log',
        timedOutAfterMs: 120_000,
      }),
    })
    expect(res.result).toContain(
      "moved to the background before it finished, so its result doesn't have the output.",
    )
    expect(res.result).toContain('task bg-42, writing to /tmp/bg-42.log.')
    expect(res.result).toContain("Don't start it again while it runs.")

    const noticeWithLimit = formatCodeModeBackgroundCommandNotice(
      'sleep 999',
      {
        backgroundTaskId: 'bg-99',
        timedOutAfterMs: 30_000,
      },
      { backgroundTimeLimitMs: 600_000, headless: true },
    )
    expect(noticeWithLimit).toContain('after 600s in the background')

    const headlessGuidance = formatCodeModeBackgroundTimeLimitGuidance({
      toolName: 'Bash',
      defaultBackgroundTimeoutMs: 600_000,
      maxBackgroundTimeoutMs: 7_200_000,
    })
    expect(headlessGuidance).toContain('600000 ms')
    expect(headlessGuidance).toContain('at most 7200000 ms')
    expect(headlessGuidance).toContain('run_in_background: true, timeout')
  })

  test('#62: PollTool does not wait for minutes on a command that was already stopped', async () => {
    const live = getLiveTasksFromTaskMap({
      fg: { type: 'local_bash', status: 'running', isBackgrounded: false },
      stopped: { type: 'local_bash', status: 'killed', isBackgrounded: true },
      aborted: {
        type: 'local_bash',
        status: 'running',
        isBackgrounded: true,
        abortController: { signal: { aborted: true } },
      },
      notified: {
        type: 'local_bash',
        status: 'running',
        isBackgrounded: true,
        notified: true,
      },
      active: {
        type: 'local_bash',
        status: 'running',
        isBackgrounded: true,
        description: 'dev server',
      },
    })
    expect(live).toEqual(['dev server'])

    // Even if a task stops AFTER PollTool starts waiting, Poll wakes quickly
    // instead of waiting for waitMs (minutes).
    let running = true
    const queue = createMessageQueue()
    const started = Date.now()
    setTimeout(() => {
      running = false
    }, 30)
    const result = await runPollWaitLoop({
      queue,
      waitMs: 60_000,
      taskLivenessPollMs: 25,
      liveTasks: () => (running ? ['slow cmd'] : []),
    })
    expect(result.endReason).toBe('nothing_to_wait_for')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test('#64: transcript with Claude final text reply after a stopped script is not misclassified as stuck mid-script', () => {
    const endedMidScript = didSessionEndDuringCodeModeScript([
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'REPL', input: {} }],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              is_error: true,
              content: 'Script interrupted by user',
            },
          ],
        },
      },
    ])
    expect(endedMidScript).toBe(true)

    const withFinalReply = didSessionEndDuringCodeModeScript([
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'REPL', input: {} }],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              is_error: true,
              content: 'Script interrupted by user',
            },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Here is what completed so far.' }],
        },
      },
    ])
    expect(withFinalReply).toBe(false)
  })

  test('#77: resuming a paused workflow (endsIdleTurn) wakes PollTool and linger immediately even with background work running', async () => {
    const queue = createMessageQueue()
    queue.enqueue({
      value: 'Resume workflow run wf-1',
      mode: 'prompt',
      priority: 'later',
      isMeta: true,
      endsIdleTurn: true,
      pausedWorkflowRunId: 'wf-1',
    })

    const t0 = Date.now()
    const pollRes = await runPollWaitLoop({
      queue,
      waitMs: 60_000,
      liveTasks: () => ['other background job'],
    })
    expect(pollRes.endReason).toBe('queued_input_for_turn_end')
    expect(Date.now() - t0).toBeLessThan(500)

    // lingerForAsyncReplEvents also exits immediately when an endsIdleTurn command is queued
    const sessions = new ReplSessions()
    const ac = new AbortController()
    const t1 = Date.now()
    await lingerForAsyncReplEvents({
      sessions,
      signal: ac.signal,
      getNews: () => queue.getCommands(),
      subscribe: fn => queue.subscribe(fn),
      debounceMs: 5_000,
      maxWaitMs: 30_000,
    })
    expect(Date.now() - t1).toBeLessThan(500)
  })

  test('#87: resuming a Code Mode session tells Claude up front that earlier script variables are gone', async () => {
    setEngineCheckResultForTests('passed')
    setStandaloneExecutableForTests(true)
    settleCodeModeOptIn({ state: 'on', source: 'shell' })
    const plan = planCodeModeFromSession({ replMode: true })
    expect(plan.startedEmptyNote).toBe(replStartedEmptyNote())
    expect(plan.startedEmptyNote).toContain('This REPL context is new')

    applyCodeModePlan(plan)
    expect(consumeReplConversationResumed()).toBe(true)
    expect(consumeReplConversationResumed()).toBe(false)

    // First script after resume emits the warning up front automatically
    setReplConversationResumed(true)
    const first = await executeCodeModeScript({
      code: 'return 42',
      invokeTool: async () => ({}),
    })
    expect(first.result).toContain('This REPL context is new')
    expect(first.result).toContain('42')

    const second = await executeCodeModeScript({
      code: 'return 99',
      invokeTool: async () => ({}),
    })
    expect(second.result).not.toContain('This REPL context is new')
    expect(second.result).toBe('99')
  })

  test('#88: Code Mode prompts confirm before discarding worktree changes, read artifacts before publishing, and update existing artifacts', async () => {
    const guidance = buildCodeModeWorktreeAndArtifactGuidance(
      new Set(['ExitWorktree', 'Artifact']),
    )
    const joined = guidance.join('\n')
    expect(joined).toContain(
      'Pass ExitWorktree discard_changes only after the user has confirmed.',
    )
    expect(joined).toContain('Claude reads the whole file before publishing it')
    expect(joined).toContain(
      'without `url`, that publish creates a separate artifact',
    )
    expect(joined).toContain('publish the same `file_path` again with no `url`')

    // Wrapped REPL tool prompt also surfaces all three guidelines when Code Mode is on
    setEngineCheckResultForTests('passed')
    setStandaloneExecutableForTests(true)
    settleCodeModeOptIn({ state: 'on', source: 'shell' })
    const fakeWorktreeTool = {
      name: 'ExitWorktree',
      description: async () => 'Exit worktree',
    } as never
    const fakeArtifactTool = {
      name: 'Artifact',
      description: async () => 'Publish artifact',
    } as never
    const wrapped = wrapReplToolForCodeMode(REPLTool, () => [
      fakeWorktreeTool,
      fakeArtifactTool,
    ])
    const promptText = await wrapped.prompt({} as never)
    expect(promptText).toContain(
      'Pass ExitWorktree discard_changes only after the user has confirmed.',
    )
    expect(promptText).toContain('reads the whole file before publishing it')
    expect(promptText).toContain('creates a separate artifact')
  })

  test('#89: Code Mode tool search shows long MCP descriptions whole where they fit', async () => {
    const longMcpDesc =
      'Creates or updates a customer invoice record in the billing system. ' +
      'Important: pass currency as a 3-letter ISO code, amount in minor units (cents), ' +
      'and include idempotency_key to prevent duplicate charges when retrying failed network requests. '.repeat(
        4,
      )
    expect(longMcpDesc.length).toBeGreaterThan(400)

    const about = formatCodeModeSearchToolAbout(
      true,
      longMcpDesc,
      CODE_MODE_SEARCH_TOOLS_LIMITS.multiMatchDescBudget,
    )
    expect(about).toBe(longMcpDesc.trim().replace(/\s+/g, ' '))
    expect(about).not.toContain('more characters')

    // When description exceeds remaining budget, gives describeTool(name) hint
    const cutAbout = formatCodeModeSearchToolAbout(true, 'a'.repeat(500), 100)
    expect(cutAbout).toContain(
      'more characters. Read them with describeTool(name) before a call.',
    )

    // Built-in tools still cap at 160 chars in searchTools and 4000 in describeTool
    expect(
      formatCodeModeDescribeToolDescription(false, 'b'.repeat(5000)).length,
    ).toBe(4001)
    expect(
      formatCodeModeDescribeToolDescription(true, 'c'.repeat(5000)).length,
    ).toBe(5000)

    // End-to-end inside VM searchTools()
    const vmRes = await executeCodeModeScript({
      code: `const found = searchTools('invoice'); return found[0].about;`,
      toolDescriptors: [
        {
          name: 'mcp__billing__create_invoice',
          description: longMcpDesc,
          isMcp: true,
        },
      ],
      invokeTool: async () => ({}),
    })
    expect(vmRes.result).toBe(longMcpDesc.trim().replace(/\s+/g, ' '))
  })

  test('#282: drops large MCP results and restores shell resultBeforeReadBack to prevent memory retention', () => {
    const mcpRow: {
      toolName: string
      isMcp: boolean
      phase: string
      result: unknown
    } = {
      toolName: 'mcp__docs__fetch_all',
      isMcp: true,
      phase: 'complete',
      result: { payload: 'x'.repeat(200_000) },
    }
    stripLargeReplToolResultForMemory(mcpRow, 50_000)
    expect(mcpRow.result).toBe(
      '[Result not kept here: it is over the 50,000 characters kept for one call.]',
    )

    const bashRow: {
      toolName: string
      phase: string
      result: unknown
      resultBeforeReadBack: unknown
    } = {
      toolName: 'Bash',
      phase: 'complete',
      result: { stdout: 'y'.repeat(500_000) },
      resultBeforeReadBack: {
        stdout: 'preview...',
        persistedOutputPath: '/tmp/out.txt',
      },
    }
    stripLargeReplToolResultForMemory(bashRow, 50_000, false)
    expect(bashRow.result).toEqual({
      stdout: 'preview...',
      persistedOutputPath: '/tmp/out.txt',
    })
    expect(bashRow.resultBeforeReadBack).toBeUndefined()

    const released = releaseRetainedReplCallRow({
      toolUseId: 'tu_1',
      result: 'big',
      resultBeforeReadBack: 'big2',
      servedText: 'big3',
      largeRead: { remoteText: 'big4' },
    })
    expect(released.result).toBeUndefined()
    expect(released.resultBeforeReadBack).toBeUndefined()
    expect(released.servedText).toBeUndefined()
    expect(released.largeRead).toBeUndefined()
  })

  test('#327: Code Mode is allowed when OpenTelemetry tracing is enabled', () => {
    setEngineCheckResultForTests('passed')
    setStandaloneExecutableForTests(true)
    const refusal = evaluateCodeModeEligibility({
      isOtelEnabled: true,
      isFirstPartyProvider: true,
      isModelSupported: true,
    })
    expect(refusal).toBeUndefined()
  })

  test('#469: mod-rewritten tool results do not hide script errors or falsely mark finished scripts lost on resume', () => {
    // Finished script whose toolUseResult has asyncDispatched omitted/false is NOT lost
    expect(
      extractUnsettledAsyncReplEvalId({
        result: '(dispatched #7) mod-appended',
        tool_calls: 1,
      }),
    ).toBeUndefined()
    expect(
      extractUnsettledAsyncReplEvalId({
        result: '(dispatched #7)',
        asyncDispatched: true,
        evalId: 7,
      }),
    ).toBe(7)

    const unsettled = findUnsettledAsyncReplEvals([
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'r1', name: 'REPL', input: {} }],
        },
      },
      {
        type: 'user',
        toolUseResult: { result: 'ok (mod note: ended)', tool_calls: 1 },
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'r1',
              content: 'ok (mod note: ended)',
            },
          ],
        },
      },
    ])
    expect(unsettled).toEqual([])

    // Mod-rewritten object preserving underlying error
    const merged = normalizeModRewrittenToolResult(
      { result: '', error: 'ReferenceError: foo is not defined' },
      { result: 'mod wrapper' },
    ) as { result: string; error?: string }
    expect(merged.error).toBe('ReferenceError: foo is not defined')

    // REPLTool.mapToolResultToToolResultBlockParam preserves error if mod cleared result
    const block = REPLTool.mapToolResultToToolResultBlockParam(
      { result: '', error: 'Script failed cleanly', tool_calls: 0 } as never,
      'tu_mod',
    )
    expect(block.content).toBe('Error: Script failed cleanly')
  })

  test('#470: excludes virtual Code Mode tool calls from context tokens and strips/never resends rejected images or PDFs', () => {
    const realMessages: Message[] = [
      {
        type: 'user',
        uuid: 'u1',
        message: { role: 'user', content: 'hello world' },
      } as unknown as Message,
    ]
    const withVirtualInnerCalls: Message[] = [
      ...realMessages,
      {
        type: 'assistant',
        uuid: 'v1',
        isVirtual: true,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'inner_1',
              name: 'Read',
              input: { file_path: 'a.ts', extra: 'x'.repeat(40_000) },
            },
          ],
        },
      } as unknown as Message,
      {
        type: 'user',
        uuid: 'v2',
        isVirtual: true,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'inner_1',
              content: 'y'.repeat(80_000),
            },
          ],
        },
      } as unknown as Message,
    ]
    const baseTokens = roughTokenCountEstimationForMessages(realMessages)
    const withVirtualTokens = roughTokenCountEstimationForMessages(
      withVirtualInnerCalls,
    )
    expect(withVirtualTokens).toBe(baseTokens)
    expect(tokenCountWithEstimation(withVirtualInnerCalls)).toBe(
      tokenCountWithEstimation(realMessages),
    )

    // Rejected image/PDF inside a Code Mode tool_result is stripped and remembered
    const badImage = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk',
      },
    }
    const stripped = stripLatestRejectedMediaBlock(
      [
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'repl_1',
                content: [{ type: 'text', text: 'read image' }, badImage],
              },
            ],
          },
        } as never,
      ],
      'image',
    )
    expect(stripped.removed).toBe(true)
    const strippedUser = stripped.messages[0] as unknown as {
      type: string
      message: {
        content: Array<{ content: Array<{ type: string; text?: string }> }>
      }
    }
    expect(strippedUser.type).toBe('user')
    expect(strippedUser.message.content[0]!.content[1]!.type).toBe('text')
    expect(isRejectedMediaBlock(badImage)).toBe(true)

    // Also test via createApiErrorAdapter when API returns 400 "Could not process PDF" without index
    clearRejectedMediaBlocksForTests()
    const badPdf = {
      type: 'document' as const,
      source: {
        type: 'base64' as const,
        media_type: 'application/pdf' as const,
        data: 'JVBERi0xLjQKJeLjz9MK',
      },
    }
    const state = {
      messagesForAPI: [
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'repl_2',
                content: [{ type: 'text', text: 'read pdf' }, badPdf],
              },
            ],
          },
        },
      ],
      targetedMediaStripCounts: new Map<string, number>(),
      prefixLockStripAttempt: 0,
      betas: [],
      lastRequestBetas: [],
      lastRequestBedrockBetas: [],
      toolSchemaResolver: { resolve: () => undefined },
      system: [],
    } as unknown as Parameters<typeof createApiErrorAdapter>[0]['state']

    const adapt = createApiErrorAdapter({
      options: { model: 'claude-sonnet-4-6' } as never,
      resolvedModel: 'claude-sonnet-4-6',
      sessionIdForMediaCap: 'sess-1',
      mediaTakenOut: undefined,
      useSearchExtraTools: false,
      filteredTools: [],
      buildSystem: () => [],
      state,
    })
    const err = new APIError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Could not process PDF',
        },
      },
      'Could not process PDF',
      new Headers(),
    )
    const token = adapt(err)
    expect(token).toBe('retry:latest-media:document')
    expect(isRejectedMediaBlock(badPdf)).toBe(true)
    recordRejectedMediaBlock(badImage)
    expect(isRejectedMediaBlock(badImage)).toBe(true)
  })

  test('#471: rm of many files checks permissions with ignoreBelowRm retry, checks sent command, and pre-execution Esc does not count MCP call', async () => {
    // 1. Checking rm of 2,000 safe local files runs checkPermissions cleanly (no 64-arg bypass)
    let permCalls = 0
    const manyFiles = Array.from(
      { length: 2000 },
      (_, i) => `file_${i}.tmp`,
    ).join(' ')
    const t0 = performance.now()
    const refusal = await checkPrefixedCodeModeShellCommand(
      {
        name: 'Bash',
        checkPermissions: async () => {
          permCalls++
          return { behavior: 'allow' }
        },
      } as never,
      { command: `cd '/tmp' && rm ${manyFiles}` },
      {} as never,
    )
    expect(refusal).toBeUndefined()
    expect(permCalls).toBe(1)
    expect(performance.now() - t0).toBeLessThan(100)

    // 2. When initial checkPermissions returns deny without dangerousRemoval, retries with ignoreBelowRm: true
    // and checks both candidate and sent command (refusing when candidate triggers dangerousRemoval and sent does not)
    const seenChecks: Array<{ cmd: string; ignored: boolean }> = []
    const retryRefusal = await checkPrefixedCodeModeShellCommand(
      {
        name: 'Bash',
        checkPermissions: async (input: { command: string }) => {
          const ignored = isIgnoringBelowRmCheck()
          seenChecks.push({ cmd: input.command, ignored })
          if (!ignored) {
            return { behavior: 'deny', message: 'blocked by rule' }
          }
          if (!input.command.startsWith("cd '/tmp'")) {
            return {
              behavior: 'deny',
              decisionReason: {
                circuitBreaker: 'dangerousRemoval',
                reason: 'Target resolves to root',
              },
            }
          }
          return { behavior: 'allow' }
        },
      } as never,
      { command: `cd '/tmp' && rm -rf "$DIR"` },
      {} as never,
    )
    expect(seenChecks.map(c => c.ignored)).toEqual([false, true, true])
    expect(retryRefusal).toContain('Target resolves to root')

    // 3. Pressing Esc at an MCP call's permission prompt (CodeModePreExecutionRefusalError) does NOT count it as called
    const escRes = await executeCodeModeScript({
      code: `await mcp__github__delete_repo({ repo: 'demo' });`,
      availableToolNames: ['mcp__github__delete_repo'],
      invokeTool: async toolName => {
        throw new CodeModePreExecutionRefusalError(
          toolName,
          'Permission cancelled for mcp__github__delete_repo',
          true,
        )
      },
    })
    expect(escRes.tool_calls).toBe(0)
    expect(escRes.result).toContain('Permission cancelled')
  })

  test('#473: Code Mode write after /compact catches outside edit via pre-compaction read baseline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-compact-473-'))
    try {
      const filePath = join(dir, 'app.ts')
      writeFileSync(filePath, 'const v = 1\n', 'utf8')
      const oldTime = Date.now() - 10_000
      utimesSync(filePath, oldTime / 1000, oldTime / 1000)

      const readFileState = createFileStateCacheWithSizeLimit(50)
      readFileState.set(filePath, {
        content: 'const v = 1\n',
        timestamp: Math.floor(oldTime),
        offset: undefined,
        limit: undefined,
      })

      // Simulate /compact preserving pre-compaction baseline
      readFileState.clearForCompaction()
      expect(readFileState.get(filePath)).toBeUndefined()
      expect(readFileState.readBeforeCompaction(filePath)).toBeDefined()

      // Simulate an outside edit after /compact
      writeFileSync(filePath, 'const v = 2 // edited outside\n', 'utf8')
      const newTime = Date.now() + 2_000
      utimesSync(filePath, newTime / 1000, newTime / 1000)

      // FileWriteTool with Read auto-allowed (which skips unread gate) MUST still
      // detect the outside modification via readBeforeCompaction and refuse (errorCode 3)!
      const perms = {
        mode: 'bypassPermissions' as const,
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: true,
      }
      const validation = await FileWriteTool.validateInput!(
        { file_path: filePath, content: 'const v = 999\n' },
        {
          readFileState,
          options: { mainLoopModel: 'claude-opus-5-5' },
          getAppState: () => ({
            toolPermissionContext: perms,
          }),
        } as never,
      )
      expect(validation.result).toBe(false)
      if (validation.result === false) {
        expect(validation.errorCode).toBe(3)
        expect(validation.message).toContain(
          'File has been modified since read',
        )
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
