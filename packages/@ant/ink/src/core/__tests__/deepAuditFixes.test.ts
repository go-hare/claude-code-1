import { afterEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { PassThrough } from 'node:stream'
import StdinContext from '../../components/StdinContext.js'
import useInput from '../../hooks/use-input.js'
import {
  KeybindingSetup,
  type KeybindingSetupProps,
} from '../../keybindings/KeybindingSetup.js'
import { matchesKeystroke } from '../../keybindings/match.js'
import { parseKeystroke } from '../../keybindings/parser.js'
import { Dispatcher } from '../events/dispatcher.js'
import { EventEmitter } from '../events/emitter.js'
import { InputEvent } from '../events/input-event.js'
import { KeyboardEvent } from '../events/keyboard-event.js'
import { type EventTarget, TerminalEvent } from '../events/terminal-event.js'
import { WheelEvent } from '../events/wheel-event.js'
import Ink from '../ink.js'
import {
  bindInkSessionHost,
  resetInkSessionHostForTests,
} from '../instances.js'
import { createJediTermInputState } from '../jediTermInput.js'
import Output from '../output.js'
import {
  INITIAL_STATE,
  isEscPrefixedKey,
  type ParsedKey,
  parseMultipleKeypresses,
} from '../parse-keypress.js'
import {
  cellAt,
  CharPool,
  createScreen,
  HyperlinkPool,
  StylePool,
} from '../screen.js'
import {
  expandTabsForWrap,
  expandTabsJoin,
  isUnterminatedOrAbortedSequence,
} from '../tabstops.js'
import {
  resetTerminalProbeForTests,
  supportsExtendedKeys,
} from '../terminal.js'
import { Parser } from '../termio/parser.js'
import { createTokenizer, tokenizeForOutput } from '../termio/tokenize.js'
import Text from '../../components/Text.js'

const savedEnv = {
  WT_SESSION: process.env.WT_SESSION,
  TERM_PROGRAM: process.env.TERM_PROGRAM,
  TERM: process.env.TERM,
  TMUX: process.env.TMUX,
  STY: process.env.STY,
  CURSOR_TRACE_ID: process.env.CURSOR_TRACE_ID,
  VSCODE_GIT_ASKPASS_MAIN: process.env.VSCODE_GIT_ASKPASS_MAIN,
  __CFBundleIdentifier: process.env.__CFBundleIdentifier,
  TERMINAL_EMULATOR: process.env.TERMINAL_EMULATOR,
  CLAUDE_CODE_SESSION_KIND: process.env.CLAUDE_CODE_SESSION_KIND,
}

function restoreEnv(): void {
  for (const key of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function clearTerminalEnv(): void {
  for (const key of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
    delete process.env[key]
  }
}

function makeTtyStdout(columns = 40, rows = 10) {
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
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  return stdin
}

describe('ink-tui-deep-audit confirmed findings regressions', () => {
  afterEach(() => {
    restoreEnv()
    resetTerminalProbeForTests()
    resetInkSessionHostForTests()
  })

  // Finding 1: tab expansion preserves active SGR style & OSC 8 hyperlink
  test('tab expansion preserves active SGR background style and OSC 8 hyperlink', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const screen = createScreen(20, 3, stylePool, charPool, hyperlinkPool)
    const output = new Output({ width: 20, height: 3, stylePool, screen })

    // Row 0: active blue background across tab + text
    output.write(0, 0, '\x1b[44m\tfoo\x1b[49m')
    // Row 1: active hyperlink + background across tab + text
    output.write(
      0,
      1,
      '\x1b]8;;https://example.com\x07\x1b[42ma\tb\x1b[49m\x1b]8;;\x07',
    )
    // Row 2: unstyled tab still uses styleId 0 and no hyperlink
    output.write(0, 2, 'a\tb')

    const painted = output.get()

    const fooCell = cellAt(painted, 8, 0)!
    expect(fooCell.char).toBe('f')
    expect(fooCell.styleId).not.toBe(0)
    // All 8 tab-expanded spaces (cols 0..7) must carry the same active styleId
    for (let col = 0; col < 8; col++) {
      const cell = cellAt(painted, col, 0)!
      expect(cell.char).toBe(' ')
      expect(cell.styleId).toBe(fooCell.styleId)
    }

    // Row 1: 'a' at col 0, tab-expanded spaces at cols 1..7, 'b' at col 8
    const aCell = cellAt(painted, 0, 1)!
    expect(aCell.char).toBe('a')
    expect(aCell.hyperlink).toBe('https://example.com')
    expect(aCell.styleId).not.toBe(0)
    for (let col = 1; col < 8; col++) {
      const cell = cellAt(painted, col, 1)!
      expect(cell.char).toBe(' ')
      expect(cell.styleId).toBe(aCell.styleId)
      expect(cell.hyperlink).toBe('https://example.com')
    }
    expect(cellAt(painted, 8, 1)?.char).toBe('b')

    // Row 2: unstyled tab spaces keep styleId=0 and hyperlink=undefined
    for (let col = 1; col < 8; col++) {
      const cell = cellAt(painted, col, 2)!
      expect(cell.char).toBe(' ')
      expect(cell.styleId).toBe(0)
      expect(cell.hyperlink).toBeUndefined()
    }
  })

  // Finding 2: Ctrl+Space (\x00) in legacy control-byte path
  test('legacy Ctrl+Space (\\x00) parses as space with ctrl=true, not backtick', () => {
    const [items] = parseMultipleKeypresses(INITIAL_STATE, '\x00')
    expect(items).toHaveLength(1)
    const parsed = items[0] as ParsedKey
    expect(parsed.kind).toBe('key')
    expect(parsed.name).toBe('space')
    expect(parsed.ctrl).toBe(true)

    const kbEvent = new KeyboardEvent(parsed)
    expect(kbEvent.name).toBe('space')
    expect(kbEvent.ctrl).toBe(true)
    expect(kbEvent.shortcutKey).toBe(' ')
    expect(kbEvent.key).toBe('')

    const inputEvent = new InputEvent(parsed)
    expect(inputEvent.key.ctrl).toBe(true)
    expect(inputEvent.input).toBe(' ')

    const ctrlSpaceStroke = parseKeystroke('ctrl+space')
    const ctrlBacktickStroke = parseKeystroke('ctrl+`')
    expect(
      matchesKeystroke(inputEvent.input, inputEvent.key, ctrlSpaceStroke),
    ).toBe(true)
    expect(
      matchesKeystroke(inputEvent.input, inputEvent.key, ctrlBacktickStroke),
    ).toBe(false)

    // Neighboring C0 control bytes (\x01 = Ctrl+A, \x1a = Ctrl+Z) remain unchanged
    const [ctrlAItems] = parseMultipleKeypresses(INITIAL_STATE, '\x01')
    const ctrlA = ctrlAItems[0] as ParsedKey
    expect(ctrlA.name).toBe('a')
    expect(ctrlA.ctrl).toBe(true)

    const [ctrlZItems] = parseMultipleKeypresses(INITIAL_STATE, '\x1a')
    const ctrlZ = ctrlZItems[0] as ParsedKey
    expect(ctrlZ.name).toBe('z')
    expect(ctrlZ.ctrl).toBe(true)

    // Ctrl+Alt/Meta+Space (\x1b\x00) parses consistently with \x1b + space
    const [ctrlMetaItems] = parseMultipleKeypresses(INITIAL_STATE, '\x1b\x00')
    expect(ctrlMetaItems).toHaveLength(1)
    const ctrlMeta = ctrlMetaItems[0] as ParsedKey
    expect(ctrlMeta.kind).toBe('key')
    expect(ctrlMeta.name).toBe('space')
    expect(ctrlMeta.ctrl).toBe(true)
    expect(ctrlMeta.meta).toBe(true)

    const ctrlMetaKb = new KeyboardEvent(ctrlMeta)
    expect(ctrlMetaKb.name).toBe('space')
    expect(ctrlMetaKb.ctrl).toBe(true)
    expect(ctrlMetaKb.meta).toBe(true)
    expect(ctrlMetaKb.shortcutKey).toBe(' ')
    expect(ctrlMetaKb.key).toBe('')

    const ctrlMetaInput = new InputEvent(ctrlMeta)
    expect(ctrlMetaInput.key.ctrl).toBe(true)
    expect(ctrlMetaInput.key.meta).toBe(true)
    expect(ctrlMetaInput.input).toBe(' ')
    expect(
      matchesKeystroke(
        ctrlMetaInput.input,
        ctrlMetaInput.key,
        parseKeystroke('ctrl+meta+space'),
      ),
    ).toBe(true)
    expect(
      matchesKeystroke(ctrlMetaInput.input, ctrlMetaInput.key, ctrlSpaceStroke),
    ).toBe(false)
  })

  // Finding 3: supportsExtendedKeys() recognizes Windows Terminal via WT_SESSION
  test('supportsExtendedKeys() returns true for native Windows Terminal via WT_SESSION', () => {
    clearTerminalEnv()
    process.env.WT_SESSION = 'wt-guid-1234'
    const hostA = {}
    bindInkSessionHost(() => hostA)
    resetTerminalProbeForTests()
    expect(supportsExtendedKeys()).toBe(true)
    expect(supportsExtendedKeys('windows-terminal')).toBe(true)

    // VS Code integrated terminal still overrides WT_SESSION and is excluded
    process.env.TERM_PROGRAM = 'vscode'
    const hostB = {}
    bindInkSessionHost(() => hostB)
    resetTerminalProbeForTests()
    expect(supportsExtendedKeys()).toBe(false)
  })

  // Finding 4: tokenizer error fallback never leaks ESC into text tokens
  test('tokenizer error fallbacks emit aborted prefixes as sequence tokens without leaking ESC into text', () => {
    // 1. Malformed CSI (ESC [ followed by C0 SOH)
    const csiTokens = tokenizeForOutput('\x1b[\x01hi')
    expect(csiTokens).toEqual([
      { type: 'sequence', value: '\x1b[' },
      { type: 'text', value: '\x01hi' },
    ])

    // 2. Interrupted CSI followed by valid SGR
    const interruptedCsi = tokenizeForOutput('\x1b[31\x1b[32mgreen')
    expect(interruptedCsi).toEqual([
      { type: 'sequence', value: '\x1b[31' },
      { type: 'sequence', value: '\x1b[32m' },
      { type: 'text', value: 'green' },
    ])

    // 3. Malformed escapeIntermediate (ESC ( followed by C0 SOH)
    const interTokens = tokenizeForOutput('\x1b(\x01ok')
    expect(interTokens).toEqual([
      { type: 'sequence', value: '\x1b(' },
      { type: 'text', value: '\x01ok' },
    ])

    // 4. Malformed SS3 (ESC O followed by C0 SOH)
    const ss3Tokens = tokenizeForOutput('\x1bO\x01ok')
    expect(ss3Tokens).toEqual([
      { type: 'sequence', value: '\x1bO' },
      { type: 'text', value: '\x01ok' },
    ])

    // 5. Malformed escape in output mode: ESC + non-ASCII, ESC + C0, ESC + DEL
    const escNonAscii = tokenizeForOutput('\x1bé')
    expect(escNonAscii).toEqual([
      { type: 'sequence', value: '\x1b' },
      { type: 'text', value: 'é' },
    ])

    const escCjk = tokenizeForOutput('\x1b中')
    expect(escCjk).toEqual([
      { type: 'sequence', value: '\x1b' },
      { type: 'text', value: '中' },
    ])

    const escC0 = tokenizeForOutput('\x1b\x01ok')
    expect(escC0).toEqual([
      { type: 'sequence', value: '\x1b' },
      { type: 'text', value: '\x01ok' },
    ])

    const escDel = tokenizeForOutput('\x1b\x7fok')
    expect(escDel).toEqual([
      { type: 'sequence', value: '\x1b' },
      { type: 'text', value: '\x7f' },
      { type: 'text', value: 'ok' },
    ])

    // No text token in any malformed output input contains raw ESC (0x1b)
    for (const tokens of [
      csiTokens,
      interruptedCsi,
      interTokens,
      ss3Tokens,
      escNonAscii,
      escCjk,
      escC0,
      escDel,
    ]) {
      for (const tok of tokens) {
        if (tok.type === 'text') {
          expect(tok.value.includes('\x1b')).toBe(false)
        }
      }
    }

    // Input mode (x10Mouse: true) keeps ESC out of aborted CSI text, while
    // preserving Alt/Meta + non-ASCII, ESC+C0, and ESC+DEL as meta text tokens.
    const inputTok = createTokenizer({ x10Mouse: true })
    expect(inputTok.feed('\x1b[\x01')).toEqual([
      { type: 'sequence', value: '\x1b[' },
      { type: 'text', value: '\x01' },
    ])
    expect(inputTok.feed('\x1bé')).toEqual([{ type: 'text', value: '\x1bé' }])
    expect(inputTok.feed('\x1b中')).toEqual([{ type: 'text', value: '\x1b中' }])
    expect(inputTok.feed('\x1béx')).toEqual([
      { type: 'text', value: '\x1bé' },
      { type: 'text', value: 'x' },
    ])
    expect(inputTok.feed('\x1b\x7f')).toEqual([
      { type: 'text', value: '\x1b\x7f' },
    ])
    // Low #8: lone high surrogate after ESC must NOT swallow following ASCII char,
    // while valid surrogate pair after ESC stays grouped as a single Alt/Meta token.
    expect(inputTok.feed('\x1b\ud800a')).toEqual([
      { type: 'text', value: '\x1b\ud800' },
      { type: 'text', value: 'a' },
    ])
    expect(inputTok.feed('\x1b😀a')).toEqual([
      { type: 'text', value: '\x1b😀' },
      { type: 'text', value: 'a' },
    ])

    // Alt/Meta + non-ASCII parses as a single meta key, never a spurious Escape
    for (const raw of ['\x1bé', '\x1b中']) {
      const [items] = parseMultipleKeypresses(INITIAL_STATE, raw)
      expect(items).toHaveLength(1)
      const parsed = items[0] as ParsedKey
      expect(parsed.kind).toBe('key')
      expect(parsed.name).not.toBe('escape')
      expect(parsed.sequence).toBe(raw)
      expect(isEscPrefixedKey(parsed.sequence ?? '')).toBe(true)
      const kb = new KeyboardEvent(parsed)
      expect(kb.meta).toBe(true)
      expect(kb.name).not.toBe('escape')
    }

    // Meta+Backspace (\x1b\x7f) still works in input mode
    const [metaBsItems] = parseMultipleKeypresses(INITIAL_STATE, '\x1b\x7f')
    expect(metaBsItems).toHaveLength(1)
    expect((metaBsItems[0] as ParsedKey).name).toBe('backspace')
    expect((metaBsItems[0] as ParsedKey).meta).toBe(true)

    // Downstream Parser never renders ESC as a text grapheme for any malformed output
    for (const sample of ['\x1b[\x01ok', '\x1b\x01ok', '\x1b\x7fok', '\x1bé']) {
      const parser = new Parser()
      const actions = parser.feed(sample)
      const textGraphemes = actions
        .filter(a => a.type === 'text')
        .flatMap(a => a.graphemes.map(g => g.value))
      expect(textGraphemes).not.toContain('\x1b')
      expect(textGraphemes).not.toContain('[')
    }
  })

  test('tabstops and render-node-to-output sanitize aborted/unterminated escape sequences without swallowing text', async () => {
    // Aborted/unterminated sequence tokens are detected and sanitized (\x1b -> \x18)
    expect(isUnterminatedOrAbortedSequence('\x1b')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b[')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b[31')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1bO')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b(')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b]8;;https://example.com')).toBe(
      true,
    )
    // M1: CAN (0x18) / SUB (0x1a) aborted string sequences MUST be sanitized so
    // JsCellSegmenter.extractSpans() cannot swallow subsequent visible text.
    expect(
      isUnterminatedOrAbortedSequence('\x1b]8;;https://evil.com\x18'),
    ).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1bPfoo\x18')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b_foo\x1a')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1b^foo\x18')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1bXfoo\x1a')).toBe(true)
    expect(isUnterminatedOrAbortedSequence('\x1bkfoo\x18')).toBe(true)

    // Valid complete sequences are preserved untouched
    expect(isUnterminatedOrAbortedSequence('\x1b[32m')).toBe(false)
    expect(isUnterminatedOrAbortedSequence('\x1bOP')).toBe(false)
    expect(isUnterminatedOrAbortedSequence('\x1b(B')).toBe(false)
    expect(isUnterminatedOrAbortedSequence('\x1b7')).toBe(false)
    expect(
      isUnterminatedOrAbortedSequence('\x1b]8;;https://example.com\x07'),
    ).toBe(false)
    expect(
      isUnterminatedOrAbortedSequence('\x1b]8;;https://example.com\x1b\\'),
    ).toBe(false)

    // expandTabsForWrap / expandTabsJoin sanitize aborted prefixes while preserving valid ANSI
    expect(expandTabsForWrap('\x1b[\x01hi')).toBe('\x18[\x01hi')
    expect(expandTabsForWrap('\x1b[31\x1b[32mgreen')).toBe(
      '\x18[31\x1b[32mgreen',
    )
    expect(expandTabsForWrap('\x1b(\x01ok')).toBe('\x18(\x01ok')
    expect(expandTabsForWrap('\x1bO\x01ok')).toBe('\x18O\x01ok')
    expect(expandTabsForWrap('\x1bé')).toBe('\x18é')
    expect(expandTabsForWrap('\x1b\x01ok')).toBe('\x18\x01ok')
    expect(expandTabsForWrap('\x1b\x7fok')).toBe('\x18\x7fok')
    expect(expandTabsForWrap('\x1b]8;;https://evil.com\x18visible')).toBe(
      '\x18]8;;https://evil.com\x18visible',
    )
    expect(expandTabsForWrap('\x1bPfoo\x18visible')).toBe('\x18Pfoo\x18visible')
    expect(expandTabsForWrap('\x1b_foo\x1avisible')).toBe('\x18_foo\x1avisible')
    expect(expandTabsJoin(['\x1b[32mgreen\x1b[0m'])).toBe(
      '\x1b[32mgreen\x1b[0m',
    )
    expect(
      expandTabsForWrap('\x1b]8;;https://example.com\x07link\x1b]8;;\x07'),
    ).toBe('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')

    // Feeding sanitized output to Output/JsCellSegmenter does not swallow following text
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const screen = createScreen(40, 4, stylePool, charPool, hyperlinkPool)
    const output = new Output({ width: 40, height: 4, stylePool, screen })
    output.write(0, 0, expandTabsForWrap('\x1b[\x01hi'))
    output.write(0, 1, expandTabsForWrap('\x1b[31\x1b[32mgreen'))
    output.write(0, 2, expandTabsForWrap('\x1b]8;;https://evil.com\x18visible'))
    output.write(0, 3, expandTabsForWrap('\x1bPfoo\x18dcs_ok'))
    const painted = output.get()
    const rowText = (y: number, len = 40) =>
      Array.from(
        { length: len },
        (_, col) => cellAt(painted, col, y)?.char ?? '',
      ).join('')
    expect(rowText(0, 10)).toContain('hi')
    expect(rowText(1, 12)).toContain('green')
    expect(rowText(2, 40)).toContain('visible')
    expect(rowText(3, 40)).toContain('dcs_ok')

    // End-to-end Ink render path (render-node-to-output.ts tabExpandableText)
    const stdout = makeTtyStdout(40, 4)
    const chunks: string[] = []
    stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk.toString('utf8'))
    })
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: makeTtyStdout() as unknown as NodeJS.WriteStream,
      stdin: makeTtyStdin() as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    try {
      ink.render(
        React.createElement(
          Text,
          null,
          '\x1b[\x01hi ',
          '\x1bO\x01ok ',
          '\x1b]8;;https://evil.com\x18vis',
        ),
      )
      await new Promise(resolve => setTimeout(resolve, 40))
      const rendered = chunks.join('')
      expect(rendered).toContain('hi')
      expect(rendered).toContain('ok')
      expect(rendered).toContain('vis')
      expect(rendered).not.toContain('\x1b[\x01')
      expect(rendered).not.toContain('\x1bO\x01')
      expect(rendered).not.toContain('\x1b]8;;https://evil.com')
    } finally {
      ink.unmount()
    }
  })

  // Finding 5: ChordInterceptor stops propagation on chord match even with no handler
  test('ChordInterceptor stops immediate propagation when a chord completes with no registered handler', async () => {
    const stdout = makeTtyStdout()
    const stdin = makeTtyStdin()
    const emitter = new EventEmitter()
    const leakedKeys: string[] = []

    function DownstreamListener(): null {
      useInput((input, _key) => {
        leakedKeys.push(input)
      })
      return null
    }

    const chordBindings = {
      bindings: [
        {
          chord: [parseKeystroke('ctrl+x'), parseKeystroke('r')],
          action: 'custom:unmountedAction',
          context: 'Global' as const,
        },
      ],
      warnings: [],
    }

    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: makeTtyStdout() as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })

    try {
      ink.render(
        React.createElement(
          StdinContext.Provider,
          {
            value: {
              stdin: stdin as unknown as NodeJS.ReadStream,
              setRawMode: () => {},
              isRawModeSupported: true,
              internal_eventEmitter: emitter,
              internal_querier: null,
              internal_jediTermInput: createJediTermInputState(),
            },
          },
          React.createElement(
            KeybindingSetup as React.ComponentType<
              Omit<KeybindingSetupProps, 'children'>
            >,
            {
              loadBindings: () => chordBindings,
              subscribeToChanges: () => () => {},
            },
            React.createElement(DownstreamListener),
          ),
        ),
      )

      // Allow React effects (useInput registration) to flush
      await new Promise(resolve => setTimeout(resolve, 20))

      // Step 1: emit ctrl+x (starts chord)
      const firstEvent = new InputEvent({
        kind: 'key',
        name: 'x',
        ctrl: true,
        meta: false,
        shift: false,
        option: false,
        super: false,
        fn: false,
        sequence: '\x18',
        raw: '\x18',
      })
      emitter.emit('input', firstEvent)
      expect(firstEvent.didStopImmediatePropagation()).toBe(true)

      // Step 2: emit 'r' (completes chord whose action has NO registered handler)
      const secondEvent = new InputEvent({
        kind: 'key',
        name: 'r',
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        super: false,
        fn: false,
        sequence: 'r',
        raw: 'r',
      })
      emitter.emit('input', secondEvent)
      expect(secondEvent.didStopImmediatePropagation()).toBe(true)
      expect(leakedKeys).toEqual([])
    } finally {
      ink.unmount()
    }
  })

  // Finding 6: dispatchContinuous is wired (used by WheelEvent) and restores priority
  test('Dispatcher.dispatchContinuous runs handler under continuous priority and restores prior priority', () => {
    const dispatcher = new Dispatcher()
    const observedPriorities: number[] = []
    const beforePriority = dispatcher.currentUpdatePriority

    const target = {
      _eventHandlers: {
        onWheel: () => {
          observedPriorities.push(dispatcher.currentUpdatePriority)
        },
      },
    }

    const wheelEvent = new WheelEvent(1, {})
    const notCancelled = dispatcher.dispatchContinuous(
      target as unknown as EventTarget,
      wheelEvent as unknown as TerminalEvent,
    )
    expect(notCancelled).toBe(true)
    expect(observedPriorities).toHaveLength(1)
    expect(observedPriorities[0]).not.toBe(beforePriority)
    expect(dispatcher.currentUpdatePriority).toBe(beforePriority)
  })
})
