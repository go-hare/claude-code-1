import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  COMPACT_DIAGNOSTICS_THRESHOLD,
  formatDiagnosticLine,
} from '../../components/DiagnosticsDisplay.js'
import {
  DiagnosticTrackingService,
  isValidIdeDiagnosticFile,
} from '../../services/diagnosticTracking.js'
import {
  SNAPSHOT_ORPHAN_KILL_SCRIPT,
  scheduleSnapshotOrphanWatchdog,
} from '../../utils/bash/ShellSnapshot.js'
import {
  CONFIG_PARSE_RETRY_DELAYS_MS,
  _getConfigForTesting,
} from '../../utils/config/storage.js'
import { shouldIgnoreStdinForBangCommand } from '../../utils/processUserInput/processBashCommand.js'
import { resolveShellSpawnStdin } from '../../utils/Shell.js'
import { isWatcherDeletedFolderError } from '../../utils/skills/skillChangeDetector.js'
import {
  normalizeLanguageForSTT,
  TAP_CONNECT_TIMEOUT_MS,
  TAP_MAX_DURATION_MS,
  TAP_SILENCE_TIMEOUT_MS,
  TAP_STOP_REASONS,
} from '../useVoice.js'
import {
  isOnlyStrayHoldKeyTail,
  RAPID_KEY_GAP_STALL_TAIL_MS,
  resolveVoiceTranscriptInsertion,
  scheduleStallResilientResetTimer,
  shouldAutoSubmitVoiceTranscript,
} from '../useVoiceIntegration.js'

const tempDirs: string[] = []
const envSnapshot: Record<string, string | undefined> = {}

function saveEnv(keys: string[]): void {
  for (const k of keys) {
    if (!(k in envSnapshot)) {
      envSnapshot[k] = process.env[k]
    }
  }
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
})

describe('Wave 5B — Voice Dictation (#37, #115, #116, #242, #243, #465, #502)', () => {
  test('#115: tap-mode timeout constants raised to 60s silence / 10min max / 20s connect', () => {
    expect(TAP_SILENCE_TIMEOUT_MS).toBe(60_000)
    expect(TAP_MAX_DURATION_MS).toBe(600_000)
    expect(TAP_CONNECT_TIMEOUT_MS).toBe(20_000)
  })

  test('#116: tap-mode stop reasons cover edit, panel, connection loss, microphone loss, silence, max duration', () => {
    expect(TAP_STOP_REASONS.promptLostFocus.notice).toContain('focus')
    expect(TAP_STOP_REASONS.connectionLost.notice).toContain('connection')
    expect(TAP_STOP_REASONS.microphoneLost.notice).toContain('microphone')
    expect(TAP_STOP_REASONS.silence.notice).toContain('1m')
    expect(TAP_STOP_REASONS.maxDuration.notice).toContain('10m')
    expect(TAP_STOP_REASONS.promptSubmitted.notice).toBeNull()
  })

  test('#502: Norwegian Bokmål and Nynorsk normalize to "no" instead of falling back to English', () => {
    expect(normalizeLanguageForSTT('nb')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('nn')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('nb-NO')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('nn_NO')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('Norwegian Bokmål')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('Norwegian Bokma\u030Al')).toEqual({
      code: 'no',
    })
    expect(normalizeLanguageForSTT('Norwegian Nynorsk')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('bokmal')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('nynorsk')).toEqual({ code: 'no' })
    expect(normalizeLanguageForSTT('Klingon')).toEqual({
      code: 'en',
      fellBackFrom: 'Klingon',
    })
  })

  test('#243: tap-mode and auto-submit voice dictation never auto-submits in `!` bash mode', () => {
    expect(
      shouldAutoSubmitVoiceTranscript({
        promptMode: 'bash',
        voiceMode: 'tap',
        autoSubmit: true,
        keptUnsent: false,
        transcript: 'run build now',
      }),
    ).toBe(false)
    expect(
      shouldAutoSubmitVoiceTranscript({
        promptMode: 'bash',
        voiceMode: 'hold',
        autoSubmit: true,
        keptUnsent: false,
        transcript: 'run build now',
      }),
    ).toBe(false)
    expect(
      shouldAutoSubmitVoiceTranscript({
        promptMode: 'prompt',
        voiceMode: 'tap',
        autoSubmit: false,
        keptUnsent: false,
        transcript: 'fix the failing test',
      }),
    ).toBe(true)
    expect(
      shouldAutoSubmitVoiceTranscript({
        promptMode: 'prompt',
        voiceMode: 'tap',
        autoSubmit: false,
        keptUnsent: true,
        transcript: 'fix the failing test',
      }),
    ).toBe(false)
    expect(
      shouldAutoSubmitVoiceTranscript({
        promptMode: 'prompt',
        voiceMode: 'hold',
        autoSubmit: true,
        keptUnsent: false,
        transcript: 'fix the failing test',
      }),
    ).toBe(true)
  })

  test('#242 & #465: Space pressed/held during "Transcribing…" preserves final words and strips stray hold key tail', () => {
    expect(isOnlyStrayHoldKeyTail('   ', ' ')).toBe(true)
    expect(isOnlyStrayHoldKeyTail('   hello', ' ')).toBe(false)
    expect(isOnlyStrayHoldKeyTail('', ' ')).toBe(false)

    // Hold-to-talk: user pressed/held Space again while final words were transcribing
    const resolved = resolveVoiceTranscriptInsertion({
      currentInput: 'hello world   ',
      lastSetInput: 'hello world',
      prefix: 'hello world',
      suffix: '',
      text: 'final words',
      strayKey: ' ',
    })
    expect(resolved).not.toBeNull()
    expect(resolved!.newInput).toBe('hello world final words   ')
    expect(resolved!.nextPrefix).toBe('hello world final words')
    expect(resolved!.strayTail).toBe('   ')

    // Real user edit past the anchor returns null (diverged)
    const edited = resolveVoiceTranscriptInsertion({
      currentInput: 'hello world and my manual edit',
      lastSetInput: 'hello world',
      prefix: 'hello world',
      suffix: '',
      text: 'final words',
      strayKey: ' ',
    })
    expect(edited).toBeNull()
  })

  test('#242: two-stage stall-resilient release timer fires after primary + tail delay and supports cancel', async () => {
    expect(RAPID_KEY_GAP_STALL_TAIL_MS).toBe(20)
    let fired = 0
    const cancel = scheduleStallResilientResetTimer(
      () => {
        fired++
      },
      25,
      10,
    )
    cancel()
    await Bun.sleep(50)
    expect(fired).toBe(0)

    const cancel2 = scheduleStallResilientResetTimer(
      () => {
        fired++
      },
      25,
      10,
    )
    await Bun.sleep(60)
    expect(fired).toBe(1)
    cancel2()
  })

  test('#37: prompt draft dictation past 10,000 characters keeps full text (insert path)', () => {
    const longDictation = 'word '.repeat(2500) // 12,500 chars > 10,000 threshold
    const resolved = resolveVoiceTranscriptInsertion({
      currentInput: '',
      lastSetInput: '',
      prefix: '',
      suffix: '',
      text: longDictation,
      strayKey: null,
    })
    expect(resolved).not.toBeNull()
    expect(resolved!.newInput.length).toBe(12_500)
    expect(resolved!.cursorPos).toBe(12_500)
  })
})

describe('Wave 5B — Watchers, Shell Stdin, Snapshot Watchdog, Config Retry, Diagnostics (#75, #202, #205, #222, #241, #277, #293, #532)', () => {
  test('#202, #222, #277: deleted-folder watcher error detector classifies ENOENT/EPERM/ENOTDIR', () => {
    expect(isWatcherDeletedFolderError({ code: 'ENOENT' })).toBe(true)
    expect(isWatcherDeletedFolderError({ code: 'EPERM' })).toBe(true)
    expect(isWatcherDeletedFolderError({ code: 'ENOTDIR' })).toBe(true)
    expect(isWatcherDeletedFolderError({ code: 'ENOSPC' })).toBe(false)
    expect(isWatcherDeletedFolderError(null)).toBe(false)
    expect(isWatcherDeletedFolderError('ENOENT')).toBe(false)
  })

  test('#205: `!` commands in cloud and headless sessions ignore stdin instead of hanging', () => {
    saveEnv([
      'CLAUDE_CODE_REMOTE',
      'CLAUDE_CODE_REMOTE_SESSION_ID',
      'CLAUDE_CODE_SESSION_KIND',
    ])
    delete process.env.CLAUDE_CODE_REMOTE
    delete process.env.CLAUDE_CODE_REMOTE_SESSION_ID
    delete process.env.CLAUDE_CODE_SESSION_KIND

    expect(resolveShellSpawnStdin(undefined)).toBe('pipe')
    expect(resolveShellSpawnStdin('ignore')).toBe('ignore')
    expect(shouldIgnoreStdinForBangCommand(true)).toBe(true)
    expect(shouldIgnoreStdinForBangCommand(false)).toBe(false)

    process.env.CLAUDE_CODE_REMOTE = '1'
    expect(resolveShellSpawnStdin(undefined)).toBe('ignore')
    expect(shouldIgnoreStdinForBangCommand(false)).toBe(true)
  })

  test('#293: ShellSnapshot orphan watchdog script and safe invalid-pid guard', () => {
    expect(SNAPSHOT_ORPHAN_KILL_SCRIPT).toContain('ps -o lstart= -p')
    expect(SNAPSHOT_ORPHAN_KILL_SCRIPT).toContain('kill "$1"')

    // Invalid pid is safely ignored without throwing
    expect(() =>
      scheduleSnapshotOrphanWatchdog(undefined, Date.now() + 5000),
    ).not.toThrow()
  })

  test('#75: config storage retries transient parse errors before reporting corruption', () => {
    expect(CONFIG_PARSE_RETRY_DELAYS_MS).toEqual([50, 150, 450])

    const dir = mkdtempSync(join(tmpdir(), 'cc-cfg-retry-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'claude.json')
    writeFileSync(filePath, JSON.stringify({ ok: true, count: 42 }), 'utf8')

    const parsed = _getConfigForTesting(filePath, () => ({
      ok: false,
      count: 0,
    }))
    expect(parsed).toEqual({ ok: true, count: 42 })
  })

  test('#241: compact diagnostics threshold and single-line formatter collapse thousands of diagnostics', () => {
    expect(COMPACT_DIAGNOSTICS_THRESHOLD).toBe(100)
    expect(
      formatDiagnosticLine({
        message: 'Unexpected token',
        severity: 'Error',
        range: {
          start: { line: 9, character: 3 },
          end: { line: 9, character: 8 },
        },
        source: 'ts',
        code: '1005',
      }),
    ).toContain('[Line 10:4] Unexpected token [1005] (ts)')
  })

  test('#532: IDE diagnostics parser filters malformed entries while preserving valid diagnostics and empty clears', () => {
    expect(
      isValidIdeDiagnosticFile({ uri: 'file:///a.ts', diagnostics: [] }),
    ).toBe(true)
    expect(
      isValidIdeDiagnosticFile({ uri: 'file:///a.ts', diagnostics: 'bad' }),
    ).toBe(false)
    expect(isValidIdeDiagnosticFile({ uri: 123, diagnostics: [] })).toBe(false)
    expect(isValidIdeDiagnosticFile(null)).toBe(false)

    const tracker = new DiagnosticTrackingService()
    const parse = (
      tracker as unknown as {
        parseDiagnosticResult: (
          res: unknown,
        ) => Array<{ uri: string; diagnostics: unknown[] }>
      }
    ).parseDiagnosticResult.bind(tracker)

    const parsed = parse([
      {
        type: 'text',
        text: JSON.stringify([
          null,
          { uri: 'file:///bad.ts', diagnostics: 'not-an-array' },
          { uri: 'file:///cleared.ts', diagnostics: [] },
          {
            uri: 'file:///ok.ts',
            diagnostics: [
              {
                message: 'Type mismatch',
                severity: 'Error',
                range: {
                  start: { line: 1, character: 0 },
                  end: { line: 1, character: 5 },
                },
              },
            ],
          },
        ]),
      },
    ])
    expect(parsed.map(f => f.uri)).toEqual([
      'file:///cleared.ts',
      'file:///ok.ts',
    ])
    expect(parsed[0]!.diagnostics).toEqual([])
    expect(parsed[1]!.diagnostics).toHaveLength(1)
  })
})
