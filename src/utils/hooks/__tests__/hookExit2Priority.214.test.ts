/**
 * densable 2.1.214 #40 — exit 2 still blocks when stdout JSON schema fails.
 * Exercises the live `runSingleMatchedHook` path in `hookEntryExecutor.ts`.
 */
import { describe, expect, test } from 'bun:test'
import type { HookInput } from 'src/entrypoints/agentSdkTypes.js'
import { runSingleMatchedHook } from '../hookEntryExecutor.js'

async function runCommandHook(command: string) {
  const hook = { type: 'command' as const, command }
  const hookInput: HookInput = {
    session_id: 'test-session',
    transcript_path: '/tmp/test-transcript.jsonl',
    cwd: process.cwd(),
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo hi' },
    tool_use_id: 'tu-1',
  }
  const results = []
  for await (const res of runSingleMatchedHook({
    matchedHook: { hook },
    hookIndex: 0,
    hookInput,
    hookEvent: 'PreToolUse',
    hookName: 'PreToolUse:Bash',
    toolUseID: 'tu-1',
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    forceSyncExecution: true,
    getJsonInput: () => ({
      ok: true as const,
      value: JSON.stringify(hookInput),
    }),
  })) {
    results.push(res)
  }
  return results
}

describe('hookEntryExecutor exit 2 priority (densable 2.1.214 #40)', () => {
  test('schema failure with exit 2 still blocks using stderr instead of non-blocking schema error', async () => {
    const results = await runCommandHook(
      `printf '%s' '{"continue":"not-a-boolean"}'; echo 'denied by exit 2' >&2; exit 2`,
    )
    expect(results).toHaveLength(1)
    expect(results[0]?.outcome).toBe('blocking')
    expect(results[0]?.blockingError?.blockingError).toContain(
      'denied by exit 2',
    )
  })

  test('schema failure with exit 0 yields non_blocking_error', async () => {
    const results = await runCommandHook(
      `printf '%s' '{"continue":"not-a-boolean"}'; exit 0`,
    )
    expect(results).toHaveLength(1)
    expect(results[0]?.outcome).toBe('non_blocking_error')
  })

  test('valid JSON without blockingError on exit 2 still synthesizes stderr blockingError', async () => {
    const results = await runCommandHook(
      `printf '%s' '{"suppressOutput":true}'; echo 'exit 2 stderr fallback' >&2; exit 2`,
    )
    expect(results).toHaveLength(1)
    expect(results[0]?.outcome).toBe('blocking')
    expect(results[0]?.blockingError?.blockingError).toContain(
      'exit 2 stderr fallback',
    )
  })
})
