import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import {
  Box,
  type Clock,
  ClockContext,
  type DOMElement,
  Ink,
  Text,
  ThemeProvider,
} from '@anthropic/ink'
import reconciler from '../../../packages/@ant/ink/src/core/reconciler.js'
import { resetInkSessionHostForTests } from '../../../packages/@ant/ink/src/core/instances.js'
import { resetNonBlockingStdoutRemoteFlagForTests } from '../../../packages/@ant/ink/src/core/nonBlockingStdout.js'
import { resetTerminalProbeForTests } from '../../../packages/@ant/ink/src/core/terminal.js'
import type { Message } from '../../types/message.js'
import {
  appendTranscriptMessage,
  createTaskRegistry,
  MAX_TASK_TRANSCRIPT_MESSAGES,
  mergeDiskAndLiveTranscriptMessages,
} from '../../utils/taskRegistry.js'
import { ModalScroller } from '../ModalScroller.js'
import { readPromptInputSourceTree } from '../PromptInput/__tests__/readPromptInputSourceTree.js'

const REPO_ROOT = join(import.meta.dir, '../../..')

function makeTtyStdout(columns = 80, rows = 24) {
  const chunks: string[] = []
  const stdout = new PassThrough() as PassThrough & {
    columns: number
    rows: number
    isTTY: boolean
    chunks: string[]
  }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = true
  stdout.chunks = chunks
  const origWrite = stdout.write.bind(stdout)
  stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
    )
    return origWrite(chunk)
  }) as typeof stdout.write
  stdout.resume()
  return stdout
}

function makeTtyStdin() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    isRaw: boolean
    rawModeCalls: boolean[]
    setRawMode: (raw: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.isRaw = true
  stdin.rawModeCalls = []
  stdin.setRawMode = (raw: boolean) => {
    stdin.rawModeCalls.push(raw)
    stdin.isRaw = raw
  }
  stdin.ref = () => {}
  stdin.unref = () => {}
  return stdin
}

function withChild<P extends { children: React.ReactNode }>(
  Comp: React.ComponentType<P>,
  props: Omit<P, 'children'>,
  child: React.ReactNode,
): React.ReactElement {
  return React.createElement(
    Comp as React.ComponentType<Omit<P, 'children'>>,
    props,
    child,
  )
}

function makeFakeMessage(id: string): Message {
  return {
    type: 'user',
    uuid: id,
    message: { role: 'user', content: id },
  } as unknown as Message
}

describe('Engine 2 Host UI Hardening (2.1.331)', () => {
  afterEach(() => {
    resetInkSessionHostForTests()
    resetNonBlockingStdoutRemoteFlagForTests()
    resetTerminalProbeForTests()
  })

  test('ModalScroller with visible={false} neither steals focus nor arms 50ms interval; visible={true} reclaims focus', async () => {
    const stdout = makeTtyStdout(60, 20)
    const stdin = makeTtyStdin()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })

    let scheduledTimeouts = 0
    const pendingTimers: Array<() => void> = []
    const fakeClock: Clock = {
      now: () => 1000,
      setTimeout: (cb: () => void, _ms: number) => {
        scheduledTimeouts++
        pendingTimers.push(cb)
        return () => {
          const idx = pendingTimers.indexOf(cb)
          if (idx !== -1) pendingTimers.splice(idx, 1)
        }
      },
      subscribeFollower: () => () => {},
      subscribeKeepAlive: () => () => {},
      setTickInterval: () => {},
    }

    const promptRef: { current: DOMElement | null } = { current: null }

    function Harness({ modalVisible }: { modalVisible: boolean }) {
      const tree = React.createElement(
        ClockContext.Provider,
        { value: fakeClock },
        React.createElement(
          Box,
          { flexDirection: 'column' },
          React.createElement(
            Box,
            {
              ref: (el: DOMElement | null) => {
                promptRef.current = el
              },
            },
            React.createElement(Text, null, 'Prompt'),
          ),
          React.createElement(
            Box,
            { display: modalVisible ? 'flex' : 'none' },
            withChild(
              ModalScroller,
              { maxRows: 10, visible: modalVisible },
              React.createElement(Text, null, 'Modal body'),
            ),
          ),
        ),
      )
      return withChild(ThemeProvider, { initialState: 'dark' }, tree)
    }

    const flush = async () => {
      reconciler.flushSyncWork()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    try {
      ink.render(React.createElement(Harness, { modalVisible: false }))
      await flush()
      const fm = (ink as unknown as { rootNode: DOMElement }).rootNode
        .focusManager!
      expect(promptRef.current).not.toBeNull()
      fm.focus(promptRef.current!)
      expect(fm.activeElement).toBe(promptRef.current)

      expect(scheduledTimeouts).toBe(0)
      expect(pendingTimers).toHaveLength(0)

      ink.render(React.createElement(Harness, { modalVisible: false }))
      await flush()
      expect(fm.activeElement).toBe(promptRef.current)
      expect(scheduledTimeouts).toBe(0)

      ink.render(React.createElement(Harness, { modalVisible: true }))
      await flush()
      expect(scheduledTimeouts).toBeGreaterThan(0)
      expect(fm.activeElement).not.toBe(promptRef.current)
      expect(fm.activeElement).not.toBeNull()
    } finally {
      ink.unmount()
    }
  })

  test('ModalScroller blurs active focus inside wrapRef when visible transitions true -> false without display:none', async () => {
    const stdout = makeTtyStdout(60, 20)
    const stdin = makeTtyStdin()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })

    const fakeClock: Clock = {
      now: () => 1000,
      setTimeout: () => () => {},
      subscribeFollower: () => () => {},
      subscribeKeepAlive: () => () => {},
      setTickInterval: () => {},
    }

    const outsideRef: { current: DOMElement | null } = { current: null }

    function Harness({ visible }: { visible: boolean }) {
      return withChild(
        ThemeProvider,
        { initialState: 'dark' },
        React.createElement(
          ClockContext.Provider,
          { value: fakeClock },
          React.createElement(
            Box,
            { flexDirection: 'column' },
            React.createElement(
              Box,
              {
                ref: (el: DOMElement | null) => {
                  outsideRef.current = el
                },
              },
              React.createElement(Text, null, 'Outside'),
            ),
            withChild(
              ModalScroller,
              { maxRows: 10, visible },
              React.createElement(Text, null, 'Modal body'),
            ),
          ),
        ),
      )
    }

    const flush = async () => {
      reconciler.flushSyncWork()
      await new Promise(resolve => setTimeout(resolve, 15))
    }

    try {
      ink.render(React.createElement(Harness, { visible: true }))
      await flush()
      const fm = (ink as unknown as { rootNode: DOMElement }).rootNode
        .focusManager!
      expect(fm.activeElement).not.toBeNull()
      expect(fm.activeElement).not.toBe(outsideRef.current)

      ink.render(React.createElement(Harness, { visible: false }))
      await flush()
      expect(fm.activeElement).toBeNull()

      ink.render(React.createElement(Harness, { visible: true }))
      await flush()
      fm.focus(outsideRef.current!)
      expect(fm.activeElement).toBe(outsideRef.current)
      ink.render(React.createElement(Harness, { visible: false }))
      await flush()
      expect(fm.activeElement).toBe(outsideRef.current)
    } finally {
      ink.unmount()
    }
  })

  test('FullscreenLayout passes visible={modalVisible} to ModalScroller', () => {
    const src = readFileSync(
      join(REPO_ROOT, 'src/components/FullscreenLayout.tsx'),
      'utf8',
    )
    expect(src).toContain('visible={modalVisible}')
  })

  test('taskRegistry caps per-task transcript messages at MAX_TASK_TRANSCRIPT_MESSAGES keeping latest', () => {
    const total = MAX_TASK_TRANSCRIPT_MESSAGES + 50
    let msgs: Message[] = []
    for (let i = 0; i < total; i++) {
      msgs = appendTranscriptMessage(msgs, makeFakeMessage(`m-${i}`))
    }
    const uuidOf = (m: Message | undefined): string | undefined =>
      (m as { uuid?: string } | undefined)?.uuid
    expect(msgs.length).toBe(MAX_TASK_TRANSCRIPT_MESSAGES)
    expect(uuidOf(msgs[0])).toBe('m-50')
    expect(uuidOf(msgs.at(-1))).toBe(`m-${total - 1}`)

    const disk = Array.from({ length: 1500 }, (_, i) =>
      makeFakeMessage(`d-${i}`),
    )
    const live = Array.from({ length: 1000 }, (_, i) =>
      makeFakeMessage(`l-${i}`),
    )
    const merged = mergeDiskAndLiveTranscriptMessages(disk, live)
    expect(merged.length).toBe(MAX_TASK_TRANSCRIPT_MESSAGES)
    expect(uuidOf(merged[0])).toBe('d-500')
    expect(uuidOf(merged.at(-1))).toBe('l-999')

    let state = { tasks: {}, transcripts: {} } as unknown as Parameters<
      Parameters<typeof createTaskRegistry>[1]
    >[0] extends (prev: infer S) => infer S
      ? S
      : never
    const registry = createTaskRegistry(
      () => state,
      updater => {
        state = updater(state)
      },
    )
    registry.updateTranscript('task-cap', prev => ({
      ...prev,
      messages: Array.from(
        { length: MAX_TASK_TRANSCRIPT_MESSAGES + 25 },
        (_, i) => makeFakeMessage(`u-${i}`),
      ),
    }))
    const stored = registry.getTranscript('task-cap')
    expect(stored?.messages.length).toBe(MAX_TASK_TRANSCRIPT_MESSAGES)
    expect(uuidOf(stored?.messages[0])).toBe('u-25')
  })

  test('PromptInput & REPL render-body side effects and transcript cleanup invariants', () => {
    const promptSrc = readPromptInputSourceTree()
    expect(promptSrc).toContain('const MAX_REMOVED_PASTED_CONTENTS = 10')
    expect(promptSrc).toContain('removedPastedContentsOrderRef')
    expect(promptSrc).toContain('const onImagePaste = useCallback(')
    expect(promptSrc).toContain(
      '}, [mode, captureImagePasteAnchor, addNotification, onImagePaste])',
    )
    expect(promptSrc).toMatch(
      /useLayoutEffect\(\(\) => \{\s*const ext = pendingExternalChangeRef\.current;/,
    )

    const replSandboxSrc = readFileSync(
      join(REPO_ROOT, 'src/screens/repl/useReplSandboxAndPermissions.tsx'),
      'utf8',
    )
    expect(replSandboxSrc).toMatch(
      /useEffect\(\(\) => \{\s*if \(SandboxManager\.isSandboxingEnabled\(\)\)/,
    )
    const replBgAdoptSrc = readFileSync(
      join(REPO_ROOT, 'src/screens/repl/useReplBgAdopt.ts'),
      'utf8',
    )
    expect(replBgAdoptSrc).toContain(
      'const { [taskId]: _removedTranscript, ...restTranscripts } =\n',
    )
  })
})
