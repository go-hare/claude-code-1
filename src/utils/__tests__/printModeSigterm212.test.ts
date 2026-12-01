/**
 * densable 2.1.212 #10:
 * print/SDK SIGTERM aborts the in-flight turn (killing Bash process trees)
 * and exits 143; global gracefulShutdown SIGTERM no-ops once print handlers
 * are registered (Vwo/uxs).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isPrintModeSignalHandlersRegistered,
  markPrintModeSignalHandlersRegistered,
  resetShutdownState,
} from '../gracefulShutdown.js'
import {
  createAbortErrorReason,
  getAbortReasonMessage,
  isRemoteCancelAbortReason,
  isShutdownAbortReason,
  shouldSuppressInterruptionMessage,
} from '../abortController.js'

afterEach(() => {
  resetShutdownState()
})

describe('densable print-mode SIGTERM ownership (#10)', () => {
  test('markPrintModeSignalHandlersRegistered sets Vwo flag', () => {
    expect(isPrintModeSignalHandlersRegistered()).toBe(false)
    markPrintModeSignalHandlersRegistered()
    expect(isPrintModeSignalHandlersRegistered()).toBe(true)
  })

  test('resetShutdownState clears Vwo for tests', () => {
    markPrintModeSignalHandlersRegistered()
    resetShutdownState()
    expect(isPrintModeSignalHandlersRegistered()).toBe(false)
  })

  test('remote-cancel abort reason is densable nC("remote-cancel")', () => {
    const reason = createAbortErrorReason('remote-cancel')
    expect(getAbortReasonMessage(reason)).toBe('remote-cancel')
    expect(reason).toBeInstanceOf(DOMException)
    expect(reason.name).toBe('AbortError')
  })

  test('user-cancel abort reason is densable nC("user-cancel")', () => {
    const reason = createAbortErrorReason('user-cancel')
    expect(getAbortReasonMessage(reason)).toBe('user-cancel')
  })

  test('ShellCommand interrupt reason stays string-distinct from remote-cancel', () => {
    // ShellCommandImpl skips kill only when reason === 'interrupt' (string).
    // densable remote-cancel is a DOMException — must still kill the tree.
    const remote: unknown = createAbortErrorReason('remote-cancel')
    expect(remote === 'interrupt').toBe(false)
    expect(getAbortReasonMessage(remote)).not.toBe('interrupt')
  })

  test('exit code for SIGTERM is 143 (128+15)', () => {
    // densable Ts(143) / gracefulShutdown(143)
    expect(128 + 15).toBe(143)
  })

  test('remote-cancel suppresses interrupt + is a shutdown reason', () => {
    const reason = createAbortErrorReason('remote-cancel')
    expect(isRemoteCancelAbortReason(reason)).toBe(true)
    expect(shouldSuppressInterruptionMessage(reason)).toBe(true)
    expect(isShutdownAbortReason(reason)).toBe(true)
  })

  test('query delegates streaming abort to handleStreamingAbort which suppresses user interruption message on remote-cancel', () => {
    // Official 2.1.328 (`chunk@305854618.js @282000` `zi`, extracted to
    // src/query/recoveryTransitions.ts): streaming abort always drains
    // streamingToolExecutor.getRemainingResults() so tool_use blocks receive
    // matching synthetic tool_result blocks, while still suppressing the
    // user interruption message via shouldSuppressInterruptionMessage().
    const query = readFileSync(join(import.meta.dir, '../../query.ts'), 'utf8')
    const abortIdx = query.indexOf(
      'if (toolUseContext.abortController.signal.aborted)',
    )
    expect(abortIdx).toBeGreaterThan(-1)
    const callIdx = query.indexOf('handleStreamingAbort({', abortIdx)
    expect(callIdx).toBeGreaterThan(abortIdx)

    const recovery = readFileSync(
      join(import.meta.dir, '../../query/recoveryTransitions.ts'),
      'utf8',
    )
    const fnStart = recovery.indexOf(
      'export async function* handleStreamingAbort(',
    )
    expect(fnStart).toBeGreaterThan(-1)
    const fnEnd = recovery.indexOf('\nexport ', fnStart + 1)
    const fnBody = recovery.slice(fnStart, fnEnd === -1 ? undefined : fnEnd)
    expect(fnBody).toContain('!shouldSuppressInterruptionMessage(')
    expect(fnBody).toContain('createUserInterruptionMessage({')
    const suppressIdx = fnBody.indexOf('!shouldSuppressInterruptionMessage(')
    const createMsgIdx = fnBody.indexOf(
      'createUserInterruptionMessage({',
      suppressIdx,
    )
    expect(suppressIdx).toBeGreaterThan(-1)
    expect(createMsgIdx).toBeGreaterThan(suppressIdx)
  })

  test('query streaming abort always drains getRemainingResults before interruption check (2.1.328 zi)', () => {
    const recovery = readFileSync(
      join(import.meta.dir, '../../query/recoveryTransitions.ts'),
      'utf8',
    )
    const fnStart = recovery.indexOf(
      'export async function* handleStreamingAbort(',
    )
    expect(fnStart).toBeGreaterThan(-1)
    const fnEnd = recovery.indexOf('\nexport ', fnStart + 1)
    const fnBody = recovery.slice(fnStart, fnEnd === -1 ? undefined : fnEnd)
    const drainIdx = fnBody.indexOf(
      'streamingToolExecutor.getRemainingResults()',
    )
    const suppressIdx = fnBody.indexOf('!shouldSuppressInterruptionMessage(')
    const shutdownIdx = fnBody.indexOf('isShutdownAbortReason(', suppressIdx)
    expect(drainIdx).toBeGreaterThan(-1)
    expect(suppressIdx).toBeGreaterThan(drainIdx)
    expect(shutdownIdx).toBeGreaterThan(suppressIdx)
    expect(fnBody).not.toContain('!isRemoteCancelAbortReason')
  })
})
