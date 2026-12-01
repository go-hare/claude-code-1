/**
 * Regression tests for M4:
 * - `detachForShutdown()` clears SR timers, calls `unsubscribeExit()`,
 *   `cancelFinePointerSettle?.()`, and `restoreConsolePatches()`.
 * - `syncMousePixels()` generation token prevents stale async `flush().then()`
 *   from overwriting a newer synchronous disable.
 * - `renderToBytes()` clears `needsEraseBeforePaint = false` in alt-screen mode.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import Ink from '../ink.js'
import {
  resetTerminalProbeForTests,
  setCellPixels,
  setMousePixelsSupported,
} from '../terminal.js'

function makeTtyStdout(columns = 80, rows = 24) {
  const stdout = new PassThrough() as PassThrough & {
    columns: number
    rows: number
    isTTY: boolean
  }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = true
  stdout.resume()
  return stdout
}

function makeTtyStdin() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    isRaw: boolean
    setRawMode: (raw: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.isRaw = true
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw
  }
  stdin.ref = () => {}
  stdin.unref = () => {}
  return stdin
}

afterEach(() => {
  resetTerminalProbeForTests()
})

describe('M4: Ink detachForShutdown leaks, syncMousePixels race, and needsEraseBeforePaint', () => {
  test('detachForShutdown clears SR timers and invokes unsubscribeExit, cancelFinePointerSettle, and restoreConsolePatches', () => {
    const stdout = makeTtyStdout()
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    const internal = ink as unknown as {
      srStartupQuietTimer: ReturnType<typeof setTimeout> | null
      srPreParkTimer: ReturnType<typeof setTimeout> | null
      srAnnouncementHoldTimer: ReturnType<typeof setTimeout> | null
      unsubscribeExit: () => void
      cancelFinePointerSettle?: () => void
      restoreConsole?: () => void
      restoreStderr?: () => void
    }

    let fired = false
    internal.srStartupQuietTimer = setTimeout(() => {
      fired = true
    }, 60_000)
    internal.srPreParkTimer = setTimeout(() => {
      fired = true
    }, 60_000)
    internal.srAnnouncementHoldTimer = setTimeout(() => {
      fired = true
    }, 60_000)

    let unsubExitCalled = 0
    let cancelFineCalled = 0
    let restoreConsoleCalled = 0
    let restoreStderrCalled = 0
    internal.unsubscribeExit = () => {
      unsubExitCalled++
    }
    internal.cancelFinePointerSettle = () => {
      cancelFineCalled++
    }
    internal.restoreConsole = () => {
      restoreConsoleCalled++
    }
    internal.restoreStderr = () => {
      restoreStderrCalled++
    }

    ink.detachForShutdown()

    expect(fired).toBe(false)
    expect(internal.srStartupQuietTimer).toBeNull()
    expect(internal.srPreParkTimer).toBeNull()
    expect(internal.srAnnouncementHoldTimer).toBeNull()
    expect(unsubExitCalled).toBe(1)
    expect(cancelFineCalled).toBe(1)
    expect(internal.cancelFinePointerSettle).toBeUndefined()
    expect(restoreConsoleCalled).toBe(1)
    expect(restoreStderrCalled).toBe(1)
    expect(internal.restoreConsole).toBeUndefined()
    expect(internal.restoreStderr).toBeUndefined()
  })

  test('syncMousePixels stale flush().then() cannot overwrite a newer synchronous disable', async () => {
    setMousePixelsSupported(true)
    setCellPixels({ width: 10, height: 20 })

    const stdout = makeTtyStdout()
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    let resolveFlush: (() => void) | undefined
    const flushPromise = new Promise<void>(resolve => {
      resolveFlush = resolve
    })

    const internal = ink as unknown as {
      altScreenActive: boolean
      altScreenMouseTracking: string
      finePointerHolds: number
      appRef: {
        current: {
          rawModeEnabledCount: number
          querier: {
            flush: () => Promise<void>
            owed: () => number
            resync: () => void
          }
        } | null
      }
    }
    internal.altScreenActive = true
    internal.altScreenMouseTracking = 'full'
    internal.finePointerHolds = 1
    internal.appRef.current = {
      rawModeEnabledCount: 1,
      querier: {
        flush: () => flushPromise,
        owed: () => 0,
        resync: () => {},
      },
    }

    // 1. Async enable kicks off flush().then(() => pixelReportsLive = true)
    ink.syncMousePixels()
    expect(ink.pixelReportsLive).toBe(false)

    // 2. Synchronous disable occurs BEFORE flush() resolves (e.g. rawMode dropped)
    internal.finePointerHolds = 0
    internal.appRef.current.rawModeEnabledCount = 0
    ink.syncMousePixels()
    expect(ink.pixelReportsLive).toBe(false)

    // 3. Stale flush() resolves — must NOT overwrite pixelReportsLive back to true!
    resolveFlush?.()
    await flushPromise
    await Promise.resolve()

    expect(ink.pixelReportsLive).toBe(false)
    ink.detachForShutdown()
  })

  test('renderToBytes clears needsEraseBeforePaint when rendering in alt-screen mode', () => {
    const stdout = makeTtyStdout()
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    const internal = ink as unknown as {
      altScreenActive: boolean
      needsEraseBeforePaint: boolean
      frontFrame: unknown
      renderToBytes: (
        frame: unknown,
        width: number,
        height: number,
        renderers: unknown,
      ) => unknown
    }
    internal.altScreenActive = true
    internal.needsEraseBeforePaint = true

    const fakeRenderers = {
      encoder: { isCursorVisible: false },
      fullscreen: {
        render: () => ({
          bytes: '',
          hasChanges: false,
          mayTear: false,
          cleared: undefined,
          changedRow: undefined,
        }),
      },
      covering: {
        render: () => {
          throw new Error('should not call covering in altScreenActive')
        },
      },
      rows: {
        withoutWrittenCells: () => undefined,
      },
    }

    internal.renderToBytes(internal.frontFrame, 80, 24, fakeRenderers)
    expect(internal.needsEraseBeforePaint).toBe(false)
    ink.detachForShutdown()
  })
})
