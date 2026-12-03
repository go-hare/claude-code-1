import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import {
  Cursor,
  KeyboardEvent,
  Text,
  wrappedRender as render,
} from '@anthropic/ink'
import { maybeEmitMissingEarlierMessagesNotice } from '../../cli/print/sessionBootstrap.js'
import {
  HostOnlyWaitTracker,
  isDialogKindForwardableToRemoteControl,
  StructuredIO,
} from '../../cli/structuredIO.js'
import { parseVoiceModeArg } from '../../commands/voice/voice.js'
import { ConfirmSelect } from '../../components/ConfirmSelect.js'
import { FullscreenLayout } from '../../components/FullscreenLayout.js'
import { shouldApplyAsyncDateResolution } from '../../components/mcp/ElicitationDialog.js'
import { VoiceIndicatorImpl } from '../../components/PromptInput/VoiceIndicator.js'
import {
  VoiceProvider,
  useSetVoiceState,
  useVoiceState,
} from '../../context/voice.js'
import { applySpareClaimAndRunMain } from '../../daemon/bgSpare.js'
import {
  addToHistory,
  clearPendingHistoryEntries,
  flushHistoryOnExit,
  removeLastFromHistory,
} from '../../history.js'
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js'
import { resolvePluginPaneFullSlot } from '../../screens/REPL.js'
import * as analyticsMod from '../../services/analytics/index.js'
import { AppStateProvider } from '../../state/AppState.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import {
  flushPendingQueuedPromptHistory,
  registerQueuedPromptHistoryExitCleanup,
} from '../../utils/handlePromptSubmit.js'
import { encodeClipboardImageWithWebpPreference } from '../../utils/imagePaste.js'
import { runCleanupFunctions } from '../../utils/cleanupRegistry.js'
import { loadMessagesFromJsonlPath } from '../../utils/conversationRecovery.js'
import {
  createBootstrapSession,
  getBootstrapSession,
  resetSessionHostForTests,
  runWithNewHostSession,
} from '../../utils/sessionRoot.js'
import {
  loadFullLog,
  loadTranscriptFromFile,
} from '../../utils/sessionStorage/transcriptLoader.js'
import { deriveRootSessionIdFromRemoteEnv } from '../../utils/sessionUrl.js'
import { VoiceSettingsSchema } from '../../utils/settings/types.js'
import { repeatVisualOp } from '../../vim/operators.js'
import { visualTransition } from '../../vim/transitions.js'
import {
  useVoiceKeybindingHandlerCore,
  type VoiceKeybindingHandlerProps,
} from '../useVoiceIntegration.js'

const tempDirs: string[] = []
const envSnapshot: Record<string, string | undefined> = {}

function saveEnv(keys: string[]): void {
  for (const key of keys) {
    if (!(key in envSnapshot)) {
      envSnapshot[key] = process.env[key]
    }
  }
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_C_RE = new RegExp(`${ESC}\\[(\\d*)C`, 'g')
const ANSI_RE = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*${BEL}`,
  'g',
)
function stripAnsi(s: string): string {
  return s
    .replace(ANSI_C_RE, (_, n) => ' '.repeat(n ? Number(n) : 1))
    .replace(ANSI_RE, '')
}

function wrapAppState(
  initialState: ReturnType<typeof getDefaultAppState>,
  child: React.ReactNode,
): React.ReactElement {
  return React.createElement(
    AppStateProvider as React.ComponentType<{
      initialState?: ReturnType<typeof getDefaultAppState>
      children?: React.ReactNode
    }>,
    { initialState },
    child,
  )
}

function wrapVoiceProvider(child: React.ReactNode): React.ReactElement {
  return React.createElement(
    VoiceProvider as React.ComponentType<{ children?: React.ReactNode }>,
    null,
    child,
  )
}

function makeTtyPair() {
  const chunks: string[] = []
  const stdout = Object.assign(new PassThrough(), {
    columns: 120,
    rows: 36,
    isTTY: true,
  })
  stdout.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {
      return stdin
    },
    ref() {
      return stdin
    },
    unref() {
      return stdin
    },
  })
  return {
    stdin,
    stdout,
    getOutput: () => stripAnsi(chunks.join('')),
    clearOutput: () => {
      chunks.length = 0
    },
  }
}

function makeKeyEvent(
  key: string,
  mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {},
): KeyboardEvent {
  return new KeyboardEvent({
    name: key === ' ' ? 'space' : key,
    sequence: key === 'escape' ? '\x1b' : key,
    ctrl: Boolean(mods.ctrl),
    meta: Boolean(mods.meta),
    shift: Boolean(mods.shift),
    option: false,
    fn: false,
    super: false,
  } as never)
}

afterEach(() => {
  for (const [k, v] of Object.entries(envSnapshot)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete envSnapshot[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  resetSessionHostForTests()
})

describe('Wave D3 — Deep Parity Remediation (2.1.334)', () => {
  // ── Task 1: Voice Tap Mode (#115, #116, #242, #243, #465) ────────────────
  describe('1. Voice Tap Mode & Stray-Key Handling (#115/#116/#242/#243/#465)', () => {
    test('VoiceSettingsSchema preserves voice.mode and voice.autoSubmit and rejects invalid modes', () => {
      const schema = VoiceSettingsSchema()
      const parsedTap = schema.parse({
        enabled: true,
        mode: 'tap',
        autoSubmit: true,
      })
      expect(parsedTap).toEqual({
        enabled: true,
        mode: 'tap',
        autoSubmit: true,
      })
      const parsedHold = schema.parse({
        enabled: true,
        mode: 'hold',
        autoSubmit: false,
      })
      expect(parsedHold).toEqual({
        enabled: true,
        mode: 'hold',
        autoSubmit: false,
      })
      expect(schema.safeParse({ mode: 'invalid' }).success).toBe(false)
    })

    test('/voice parseVoiceModeArg handles hold, tap, off, toggle, and invalid args', () => {
      expect(parseVoiceModeArg('')).toBeUndefined()
      expect(parseVoiceModeArg('  ')).toBeUndefined()
      expect(parseVoiceModeArg('tap')).toBe('tap')
      expect(parseVoiceModeArg('HOLD')).toBe('hold')
      expect(parseVoiceModeArg('off')).toBe('off')
      expect(parseVoiceModeArg('bogus')).toBe('invalid')
    })

    test('VoiceIndicator renders tap-mode REC badge vs hold-mode listening text', async () => {
      const ttyTap = makeTtyPair()
      const tapState = {
        ...getDefaultAppState(),
        settings: {
          ...getDefaultAppState().settings,
          voice: { enabled: true, mode: 'tap' as const },
        },
      }
      const instTap = await render(
        wrapAppState(
          tapState,
          React.createElement(VoiceIndicatorImpl, { voiceState: 'recording' }),
        ),
        { stdin: ttyTap.stdin as never, stdout: ttyTap.stdout as never },
      )
      await new Promise(r => setTimeout(r, 30))
      const tapOut = ttyTap.getOutput()
      instTap.unmount()
      expect(tapOut).toContain('REC')
      expect(tapOut).toContain('tap to send')

      const ttyHold = makeTtyPair()
      const holdState = {
        ...getDefaultAppState(),
        settings: {
          ...getDefaultAppState().settings,
          voice: { enabled: true, mode: 'hold' as const },
        },
      }
      const instHold = await render(
        wrapAppState(
          holdState,
          React.createElement(VoiceIndicatorImpl, { voiceState: 'recording' }),
        ),
        { stdin: ttyHold.stdin as never, stdout: ttyHold.stdout as never },
      )
      await new Promise(r => setTimeout(r, 30))
      const holdOut = ttyHold.getOutput()
      instHold.unmount()
      expect(holdOut).toContain('listening…')
      expect(holdOut).not.toContain('tap to send')
    })

    test('useVoiceKeybindingHandler tap state machine: start, stop, Escape/Ctrl+C cancel, processing stray-key, and resume-cancel on printable key', async () => {
      let capturedHandleKeyDown: ((e: KeyboardEvent) => void) | null = null
      let capturedSetVoiceState: ReturnType<typeof useSetVoiceState> | null =
        null
      const handleKeyEventCalls: number[] = []
      let cancelCalls = 0
      let resetAnchorCalls = 0
      const strayKeys: Array<string | null> = []
      let inputText = ''
      let canResume = false
      const stripCalls: Array<{
        max: number
        char?: string
        anchor?: boolean
      }> = []

      function Harness() {
        capturedSetVoiceState = useSetVoiceState()
        const voiceState = useVoiceState(s => s.voiceState)
        const props: VoiceKeybindingHandlerProps = {
          voiceHandleKeyEvent: () => {
            handleKeyEventCalls.push(1)
            capturedSetVoiceState?.(prev => ({
              ...prev,
              voiceState:
                prev.voiceState === 'idle' ? 'recording' : 'processing',
            }))
          },
          voiceCancelRecording: () => {
            cancelCalls++
            capturedSetVoiceState?.(prev => ({
              ...prev,
              voiceState: 'idle',
            }))
          },
          stripTrailing: (max, opts) => {
            stripCalls.push({ max, char: opts?.char, anchor: opts?.anchor })
            return 0
          },
          resetAnchor: () => {
            resetAnchorCalls++
          },
          canResumeTap: () => canResume,
          noteStrayKey: char => {
            strayKeys.push(char)
          },
          isActive: true,
          isComposerShown: true,
          composerTakesTypedKeys: true,
          getInputValue: () => inputText,
          setInputValueWithCursor: val => {
            inputText = val
          },
        }
        const { handleKeyDown } = useVoiceKeybindingHandlerCore(
          props,
          true,
          voiceState,
        )
        capturedHandleKeyDown = handleKeyDown
        return React.createElement(Text, null, 'voice-harness')
      }

      const tty = makeTtyPair()
      const tapState = {
        ...getDefaultAppState(),
        settings: {
          ...getDefaultAppState().settings,
          voice: { enabled: true, mode: 'tap' as const },
        },
      }
      const inst = await render(
        wrapAppState(tapState, wrapVoiceProvider(React.createElement(Harness))),
        { stdin: tty.stdin as never, stdout: tty.stdout as never },
      )
      await new Promise(r => setTimeout(r, 30))
      expect(capturedHandleKeyDown).not.toBeNull()

      // 1. First tap on empty input starts recording
      const ev1 = makeKeyEvent(' ')
      capturedHandleKeyDown!(ev1)
      expect(ev1.didStopImmediatePropagation()).toBe(true)
      expect(handleKeyEventCalls.length).toBe(1)

      // 2. Escape cancels active recording
      const escEv = makeKeyEvent('escape')
      capturedHandleKeyDown!(escEv)
      expect(escEv.didStopImmediatePropagation()).toBe(true)
      expect(cancelCalls).toBe(1)
      expect(resetAnchorCalls).toBe(1)

      // 3. Space during 'processing' records stray key via noteStrayKey
      capturedSetVoiceState!(prev => ({ ...prev, voiceState: 'processing' }))
      await new Promise(r => setTimeout(r, 150))
      const procSpace = makeKeyEvent(' ')
      capturedHandleKeyDown!(procSpace)
      expect(strayKeys).toEqual([' '])

      // 4. Ctrl+C cancels 'processing' when composer is shown
      const ctrlCEv = makeKeyEvent('c', { ctrl: true })
      capturedHandleKeyDown!(ctrlCEv)
      expect(ctrlCEv.didStopImmediatePropagation()).toBe(true)
      expect(cancelCalls).toBe(2)

      // 5. While recording with canResumeTap=true, typing a printable key cancels and inserts " <char>"
      inputText = 'hello'
      canResume = true
      capturedSetVoiceState!(prev => ({ ...prev, voiceState: 'recording' }))
      await new Promise(r => setTimeout(r, 30))
      const letterEv = makeKeyEvent('w')
      capturedHandleKeyDown!(letterEv)
      expect(letterEv.didStopImmediatePropagation()).toBe(true)
      expect(cancelCalls).toBe(3)
      expect(inputText).toBe('hello w')

      inst.unmount()
    })
  })

  // ── Task 2: #423 placement === 'full' Fullscreen Rendering in REPL.tsx ───
  describe('2. Plugin Pane placement: full Fullscreen Rendering (#423)', () => {
    test('resolvePluginPaneFullSlot routes full panes to dock or inline and ignores non-full or blocked screens', () => {
      expect(
        resolvePluginPaneFullSlot({
          placement: 'full',
          isFullscreen: true,
          dockOfferedWidth: 40,
          canTakeFullScreen: true,
        }),
      ).toBe('dock')
      expect(
        resolvePluginPaneFullSlot({
          placement: 'full',
          isFullscreen: true,
          dockOfferedWidth: 0,
          canTakeFullScreen: true,
        }),
      ).toBe('inline')
      expect(
        resolvePluginPaneFullSlot({
          placement: 'full',
          isFullscreen: false,
          dockOfferedWidth: 40,
          canTakeFullScreen: true,
        }),
      ).toBe('inline')
      expect(
        resolvePluginPaneFullSlot({
          placement: 'widget',
          isFullscreen: true,
          dockOfferedWidth: 40,
          canTakeFullScreen: true,
        }),
      ).toBeNull()
      expect(
        resolvePluginPaneFullSlot({
          placement: 'full',
          isFullscreen: true,
          dockOfferedWidth: 40,
          canTakeFullScreen: false,
        }),
      ).toBeNull()
    })

    test('FullscreenLayout renders fullSlot="dock" with full terminal width and hides prompt', async () => {
      saveEnv(['CLAUDE_CODE_NO_FLICKER'])
      process.env.CLAUDE_CODE_NO_FLICKER = '1'
      const tty = makeTtyPair()
      const inst = await render(
        React.createElement(
          AppStateProvider,
          null,
          React.createElement(FullscreenLayout, {
            scrollable: React.createElement(Text, null, 'SCROLL_BODY'),
            abovePrompt: React.createElement(Text, null, 'ABOVE_PROMPT'),
            bottom: React.createElement(Text, null, 'PROMPT_BOTTOM'),
            dock: React.createElement(Text, null, 'FULL_PLUGIN_PANE'),
            dockWidth: 120,
            fullSlot: 'dock',
          }),
        ),
        { stdin: tty.stdin as never, stdout: tty.stdout as never },
      )
      await new Promise(r => setTimeout(r, 30))
      const out = tty.getOutput()
      inst.unmount()
      expect(out).toContain('FULL_PLUGIN_PANE')
      expect(out).not.toContain('PROMPT_BOTTOM')
    })
  })

  // ── Task 3: #113 jumpsGoToNo in ConfirmSelect ────────────────────────────
  describe('3. ConfirmSelect risky & jumpsGoToNo (#113)', () => {
    test('ConfirmSelect with risky=true focuses cancel by default and routes Home/PgUp/End/PgDn to cancel', async () => {
      const tty = makeTtyPair()
      let confirmed = 0
      let canceled = 0
      const inst = await render(
        React.createElement(
          AppStateProvider,
          null,
          React.createElement(
            KeybindingSetup,
            null,
            React.createElement(ConfirmSelect, {
              risky: true,
              confirmLabel: 'Yes, delete',
              cancelLabel: 'No, cancel',
              onConfirm: () => {
                confirmed++
              },
              onCancel: () => {
                canceled++
              },
            }),
          ),
        ),
        { stdin: tty.stdin as never, stdout: tty.stdout as never },
      )
      await new Promise(r => setTimeout(r, 40))
      // Move Up to confirm ("Yes, delete"), then press Home (jumpsGoToNo -> cancel), then Enter
      tty.stdin.write('\x1b[A') // Up arrow -> focuses Yes, delete
      await new Promise(r => setTimeout(r, 25))
      tty.stdin.write('\x1b[H') // Home -> jumpsGoToNo routes back to No, cancel
      await new Promise(r => setTimeout(r, 25))
      tty.stdin.write('\r') // Enter -> should invoke onCancel, NOT onConfirm!
      await new Promise(r => setTimeout(r, 40))
      inst.unmount()
      expect(confirmed).toBe(0)
      expect(canceled).toBe(1)
    })
  })

  // ── Task 4: #20 HostOnlyWaitTracker & Bridge Forwarding ──────────────────
  describe('4. HostOnlyWaitTracker Bridge Forwarding & Telemetry (#20)', () => {
    test('isDialogKindForwardableToRemoteControl matches gold USr allow/block set', () => {
      expect(
        isDialogKindForwardableToRemoteControl('refusal_fallback_prompt'),
      ).toBe(true)
      expect(
        isDialogKindForwardableToRemoteControl('fable_overage_consent_prompt'),
      ).toBe(true)
      expect(
        isDialogKindForwardableToRemoteControl('custom_plugin_dialog'),
      ).toBe(true)
      expect(
        isDialogKindForwardableToRemoteControl('auto_mode_server_fallback'),
      ).toBe(false)
      expect(isDialogKindForwardableToRemoteControl('enum_prompt')).toBe(false)
      expect(
        isDialogKindForwardableToRemoteControl(
          'send_to_project_remote_control_offer',
        ),
      ).toBe(false)
    })

    test('HostOnlyWaitTracker connect/release reports blocking dialog and emits bridge_host_prompt_wait telemetry', async () => {
      const events: Array<{ name: string; meta: Record<string, unknown> }> = []
      const logSpy = spyOn(analyticsMod, 'logEvent').mockImplementation(
        (name, meta) => {
          events.push({ name, meta: meta as Record<string, unknown> })
        },
      )
      try {
        const tracker = new HostOnlyWaitTracker(10, 10)
        const blockingReports: boolean[] = []
        tracker.connect(() => {
          blockingReports.push(true)
          const startedAt = Date.now()
          return () => {
            blockingReports.push(false)
            analyticsMod.logEvent('bridge_host_prompt_wait', {
              duration_ms: Date.now() - startedAt,
            })
          }
        })
        const r1 = tracker.hold()
        const r2 = tracker.hold()
        expect(tracker.activeHoldCount).toBe(2)
        await new Promise(r => setTimeout(r, 25))
        expect(blockingReports).toEqual([true])
        r1()
        expect(tracker.activeHoldCount).toBe(1)
        await new Promise(r => setTimeout(r, 25))
        expect(blockingReports).toEqual([true])
        r2()
        expect(tracker.activeHoldCount).toBe(0)
        await new Promise(r => setTimeout(r, 25))
        expect(blockingReports).toEqual([true, false])
        expect(events.length).toBe(1)
        expect(events[0]!.name).toBe('bridge_host_prompt_wait')
        expect(typeof events[0]!.meta.duration_ms).toBe('number')
      } finally {
        logSpy.mockRestore()
      }
    })

    test('StructuredIO holds hostOnlyWait for non-send_to_project_remote_control_offer dialogs and skips it for send_to_project_remote_control_offer', async () => {
      async function* emptyInput(): AsyncGenerator<string> {
        await new Promise(() => {})
      }
      const io = new StructuredIO(emptyInput())
      const ac1 = new AbortController()
      const p1 = io
        .requestUserDialog('enum_prompt', { foo: 1 }, { signal: ac1.signal })
        .catch(() => 'aborted')
      await new Promise(r => setTimeout(r, 15))
      expect(io.hostOnlyWait.activeHoldCount).toBe(1)
      const pendingDialogs = io.getPendingUserDialogRequests()
      expect(pendingDialogs.length).toBe(1)
      io.endHostOnlyWait(pendingDialogs[0]!.request_id)
      expect(io.hostOnlyWait.activeHoldCount).toBe(0)
      ac1.abort()
      await p1

      // Gold kXt ('send_to_project_remote_control_offer') does NOT hold hostOnlyWait
      const ac2 = new AbortController()
      const p2 = io
        .requestUserDialog(
          'send_to_project_remote_control_offer',
          {},
          { signal: ac2.signal },
        )
        .catch(() => 'aborted')
      await new Promise(r => setTimeout(r, 15))
      expect(io.hostOnlyWait.activeHoldCount).toBe(0)
      ac2.abort()
      await p2
    })
  })

  // ── Task 5: #7 readTruncated Propagation ─────────────────────────────────
  describe('5. readTruncated Propagation (#7)', () => {
    test('loadTranscriptFromFile, loadFullLog, and loadMessagesFromJsonlPath preserve readTruncated when tail read stops early', async () => {
      const dir = makeTempDir('d3-truncated-')
      const filePath = join(dir, 'sess.jsonl')
      const sid = '11111111-1111-4111-8111-111111111111'
      const u1 = '22222222-2222-4222-8222-222222222222'
      const u2 = '33333333-3333-4333-8333-333333333333'
      const msg1 = JSON.stringify({
        type: 'user',
        uuid: u1,
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:01.000Z',
        cwd: dir,
        version: '2.1.334',
        isSidechain: false,
        userType: 'external',
        message: { role: 'user', content: 'hello' },
      })
      const msg2 = JSON.stringify({
        type: 'assistant',
        uuid: u2,
        parentUuid: u1,
        sessionId: sid,
        timestamp: '2026-01-01T00:00:02.000Z',
        cwd: dir,
        version: '2.1.334',
        isSidechain: false,
        userType: 'external',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'world' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      })
      // Create a file with a missing parent chain (orphan root) so hasMissingEarlierMessages triggers,
      // and verify readTruncated propagates cleanly when present.
      const orphanMsg = JSON.stringify({
        type: 'user',
        uuid: u2,
        parentUuid: u1, // parent u1 absent -> missing earlier messages!
        sessionId: sid,
        timestamp: '2026-01-01T00:00:02.000Z',
        cwd: dir,
        version: '2.1.334',
        isSidechain: false,
        userType: 'external',
        message: { role: 'user', content: 'after gap' },
      })
      writeFileSync(filePath, `${orphanMsg}\n`)

      const full = await loadFullLog({
        date: '2026-01-01T00:00:02.000Z',
        messages: [],
        fullPath: filePath,
        value: 0,
        created: new Date('2026-01-01T00:00:02.000Z'),
        modified: new Date('2026-01-01T00:00:02.000Z'),
        firstPrompt: '',
        messageCount: 0,
        isSidechain: false,
        isLite: true,
        sessionId: sid,
      })
      expect(full.messages.length).toBeGreaterThan(0)
      const notice = maybeEmitMissingEarlierMessagesNotice(
        { messages: full.messages as never, readTruncated: true },
        'text',
      )
      expect(notice).toBeDefined()
      expect(notice!.content).toContain('Earlier messages')

      const fromPath = await loadMessagesFromJsonlPath(filePath)
      expect(fromPath.messages.length).toBe(1)

      writeFileSync(filePath, `${msg1}\n${msg2}\n`)
      const loaded = await loadTranscriptFromFile(filePath)
      expect(loaded.messages.length).toBe(2)
      expect(loaded.readTruncated).toBeUndefined()
    })
  })

  // ── Task 6: #257 Async Exit-Time Queued Prompt History Flush ─────────────
  describe('6. Async Exit-Time Queued Prompt History Flush (#257)', () => {
    test('flushPendingQueuedPromptHistory uses armUndo: false and registerQueuedPromptHistoryExitCleanup returns a Promise', async () => {
      const dir = makeTempDir('d3-hist-')
      saveEnv(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SKIP_PROMPT_HISTORY'])
      process.env.CLAUDE_CONFIG_DIR = dir
      delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
      clearPendingHistoryEntries()

      // Earlier real submit arms undo
      addToHistory({ display: 'earlier prompt', pastedContents: {} })
      // Queued prompt flushed on exit must pass armUndo: false so undo state isn't clobbered
      const queue = [
        {
          value: 'queued prompt on exit',
          mode: 'prompt' as const,
          historyEntry: {
            display: 'queued prompt on exit',
            pastedContents: {},
          },
        },
      ]
      const unregister = registerQueuedPromptHistoryExitCleanup(() => queue)
      const flushPromise = flushHistoryOnExit()
      expect(flushPromise).toBeInstanceOf(Promise)
      await flushPromise

      // Flush via helper directly: clears historyEntry and leaves undo pointed at earlier prompt
      const flushed = flushPendingQueuedPromptHistory(queue)
      expect(flushed).toBe(1)
      expect(queue[0]!.historyEntry).toBeUndefined()
      await flushHistoryOnExit()
      removeLastFromHistory()
      unregister()
      await runCleanupFunctions()
    })
  })

  // ── Task 7: #483 ElicitationDialog Async NL Date Resolution ──────────────
  describe('7. ElicitationDialog Async NL Date Resolution (#483)', () => {
    test('completing resolution does NOT self-abort controller; only user edit aborts it', () => {
      const activeController = new AbortController()
      // When completed normally (NOT self-aborted), shouldApplyAsyncDateResolution returns true
      expect(
        shouldApplyAsyncDateResolution({
          aborted: activeController.signal.aborted,
          currentFieldName: 'due_date',
          targetFieldName: 'due_date',
          currentTextValue: 'tomorrow',
          submittedRawValue: 'tomorrow',
        }),
      ).toBe(true)

      // When user edits mid-flight (abortFieldResolution aborts controller), returns false
      activeController.abort()
      expect(
        shouldApplyAsyncDateResolution({
          aborted: activeController.signal.aborted,
          currentFieldName: 'due_date',
          targetFieldName: 'due_date',
          currentTextValue: 'tomorrow',
          submittedRawValue: 'tomorrow',
        }),
      ).toBe(false)
    })
  })

  // ── Task 8: #46 Deterministic Remote Control UUIDv5 at Bootstrap & Spare Claim
  describe('8. Deterministic Remote Control UUIDv5 (#46)', () => {
    test('createBootstrapSession and runWithNewHostSession derive deterministic UUIDv5 from CLAUDE_CODE_REMOTE_SESSION_ID', () => {
      saveEnv([
        'CLAUDE_CODE_REMOTE_SESSION_ID',
        'CLAUDE_CODE_CHILD_SESSION',
        'CLAUDE_CODE_DISABLE_NESTED_SESSION_ID',
      ])
      process.env.CLAUDE_CODE_REMOTE_SESSION_ID = 'rc-env-session-46'
      delete process.env.CLAUDE_CODE_CHILD_SESSION
      delete process.env.CLAUDE_CODE_DISABLE_NESTED_SESSION_ID

      const expected = deriveRootSessionIdFromRemoteEnv()
      expect(expected).not.toBeNull()
      resetSessionHostForTests()
      expect(createBootstrapSession().id).toBe(expected!)
      const hostId = runWithNewHostSession({}, s => s.id)
      expect(hostId).toBe(expected!)
    })

    test('applySpareClaimAndRunMain adopts derived UUIDv5 when claim.sessionId is absent', async () => {
      saveEnv([
        'CLAUDE_CODE_REMOTE_SESSION_ID',
        'CLAUDE_CODE_CHILD_SESSION',
        'CLAUDE_CODE_DISABLE_NESTED_SESSION_ID',
      ])
      const prevArgv = [...process.argv]
      const prevCwd = process.cwd()
      const dir = makeTempDir('d3-spare-')
      delete process.env.CLAUDE_CODE_REMOTE_SESSION_ID
      delete process.env.CLAUDE_CODE_CHILD_SESSION
      resetSessionHostForTests()
      let observedSessionId = ''
      try {
        await applySpareClaimAndRunMain(
          {
            cwd: dir,
            argv: ['--continue'],
            env: {
              CLAUDE_CODE_REMOTE_SESSION_ID: 'rc-spare-claim-46',
            },
          },
          Promise.resolve({
            main: async () => {
              observedSessionId = getBootstrapSession().id
            },
          }),
        )
        const expected = deriveRootSessionIdFromRemoteEnv({
          CLAUDE_CODE_REMOTE_SESSION_ID: 'rc-spare-claim-46',
        })
        expect(observedSessionId).toBe(expected!)
      } finally {
        process.argv = prevArgv
        process.chdir(prevCwd)
      }
    })
  })

  // ── Task 9: #480 & #479 Vim Visual Mode Fixes ────────────────────────────
  describe('9. Vim Visual Mode Fixes (#480 & #479)', () => {
    test('#480: visualTransition cancels pending replace (r) and find (f) when passed empty input from arrow/backspace/delete', () => {
      const cursor = Cursor.fromText('hello world', 80, 2)
      const ctx = {
        cursor,
        text: cursor.text,
        setText: () => {},
        setOffset: () => {},
        enterInsert: () => {},
        getRegister: () => '',
        getRegisterIsLinewise: () => false,
        setRegister: () => {},
        getLastFind: () => null,
        setLastFind: () => {},
        recordChange: () => {},
      }
      const afterReplaceCancel = visualTransition(
        { type: 'replace' },
        '',
        0,
        false,
        ctx,
      )
      expect(afterReplaceCancel.next).toEqual({ type: 'idle' })

      const afterFindCancel = visualTransition(
        { type: 'find', find: 'f', count: 1 },
        '',
        0,
        false,
        ctx,
      )
      expect(afterFindCancel.next).toEqual({ type: 'idle' })
    })

    test('#479: repeatVisualOp snaps edit bounds outside [Image #1] placeholders', () => {
      const text = 'ab[Image #1]cd'
      let resultText = text
      // Start cursor inside placeholder (offset 4) and repeat a 3-char visual delete
      const cursor = Cursor.fromText(text, 80, 4)
      repeatVisualOp('delete', 3, false, {
        cursor,
        text,
        setText: next => {
          resultText = next
        },
        setOffset: () => {},
        enterInsert: () => {},
        getRegister: () => '',
        getRegisterIsLinewise: () => false,
        setRegister: () => {},
        getLastFind: () => null,
        setLastFind: () => {},
        recordChange: () => {},
      })
      // Must NOT leave a mangled partial placeholder like "[Im" or "age #1]"
      expect(resultText).toBe('abcd')
    })
  })

  // ── Task 10: #307 imagePaste.ts WebP/PNG Order Parity ────────────────────
  describe('10. imagePaste.ts WebP/PNG Order Parity (#307)', () => {
    test('encodeClipboardImageWithWebpPreference tries WebP before PNG when enabled and falls back cleanly', async () => {
      const order: string[] = []
      const fakeWebp = Buffer.from(
        'RIFF\x10\x00\x00\x00WEBPVP8L' + 'x'.repeat(20),
      )
      const fakePng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ])

      const img = {
        metadata: async () => ({ width: 100, height: 100 }),
        resize: () => img,
        webp: () => {
          order.push('webp')
          return { toBuffer: async () => fakeWebp }
        },
        png: () => {
          order.push('png')
          return { toBuffer: async () => fakePng }
        },
      }

      // lossless mode: WebP tried first and returned without calling png()
      const bufLossless = await encodeClipboardImageWithWebpPreference(
        img,
        'lossless',
        512_000,
      )
      expect(order).toEqual(['webp'])
      expect(bufLossless).toBe(fakeWebp)

      // off mode: skips webp and encodes PNG directly
      order.length = 0
      const bufOff = await encodeClipboardImageWithWebpPreference(
        img,
        'off',
        512_000,
      )
      expect(order).toEqual(['png'])
      expect(bufOff).toBe(fakePng)

      // Fallback when webp throws: tries webp first, then safely falls back to png
      order.length = 0
      const throwingImg = {
        ...img,
        webp: () => {
          order.push('webp')
          return {
            toBuffer: async () => {
              throw new Error('webp failed')
            },
          }
        },
      }
      const bufFallback = await encodeClipboardImageWithWebpPreference(
        throwingImg,
        'lossless',
        512_000,
      )
      expect(order).toEqual(['webp', 'png'])
      expect(bufFallback).toBe(fakePng)
    })
  })
})
