import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  buildKeyOsascript,
  buildKeysOsascript,
  buildTypeTextOsascript,
  key,
  keys,
} from '../backends/darwin.js'
import {
  buildTypeTextPsScript,
  escapePowerShellSingleQuoted,
  escapeSendKeysText,
} from '../backends/win32.js'

const APPLESCRIPT_INJECTION = '" & do shell script "id" & "'

describe('E-C4: darwin osascript injection hardening', () => {
  test('buildKeyOsascript rejects AppleScript injection payloads and multi-char tokens', () => {
    for (const payload of [
      APPLESCRIPT_INJECTION,
      'a" & do shell script "touch /tmp/pwn" & "',
      'a\nb',
      'a\rb',
      '\x00',
      '\x1b',
      '\\"',
      'unknown_multi_char',
      '',
    ]) {
      expect(() => buildKeyOsascript(payload)).toThrow()
    }
  })

  test('buildKeysOsascript rejects AppleScript injection payloads in key or modifier positions', () => {
    expect(() => buildKeysOsascript([APPLESCRIPT_INJECTION])).toThrow()
    expect(() =>
      buildKeysOsascript(['command', APPLESCRIPT_INJECTION]),
    ).toThrow()
    expect(() => buildKeysOsascript([APPLESCRIPT_INJECTION, 'c'])).toThrow()
    expect(() =>
      buildKeysOsascript(['ctrl', 'a\ndo shell script "id"']),
    ).toThrow()
  })

  test('key() and keys() reject injection payloads before invoking osascript', async () => {
    await expect(key(APPLESCRIPT_INJECTION, 'press')).rejects.toThrow()
    await expect(keys(['command', APPLESCRIPT_INJECTION])).rejects.toThrow()
  })

  test('single-char special keys (quote, backslash) pass strictly via argv and never interpolate into script', () => {
    for (const ch of ['"', '\\', "'", 'a']) {
      const single = buildKeyOsascript(ch)
      expect(single.script).toContain('on run argv')
      expect(single.script).toContain('item 1 of argv')
      expect(single.script).not.toContain(`"${ch}"`)
      expect(single.args).toEqual([ch])

      const combo = buildKeysOsascript(['command', ch])
      expect(combo).not.toBeNull()
      if (!combo) throw new Error('expected OsascriptInvocation')
      expect(combo.script).toContain('on run argv')
      expect(combo.script).toContain('item 1 of argv')
      expect(combo.script).not.toContain(`"${ch}"`)
      expect(combo.args).toEqual([ch])
    }
  })

  test('known keycodes use static numeric key code scripts with zero interpolation', () => {
    const ret = buildKeyOsascript('Return')
    expect(ret.script).toContain('key code 36')
    expect(ret.args).toEqual([])

    const combo = buildKeysOsascript(['lcmd', 'ralt', 'esc'])
    expect(combo).not.toBeNull()
    if (!combo) throw new Error('expected OsascriptInvocation')
    expect(combo.script).toContain('key code 53')
    expect(combo.script).toContain('command down')
    expect(combo.script).toContain('option down')
    expect(combo.args).toEqual([])
  })

  test('buildTypeTextOsascript passes arbitrary text via argv without interpolation', () => {
    const payload =
      'hello "world" \\ " & do shell script "id" & "\nline2\rline3'
    const inv = buildTypeTextOsascript(payload)
    expect(inv).not.toBeNull()
    if (!inv) throw new Error('expected OsascriptInvocation')
    expect(inv.script).toContain('on run argv')
    expect(inv.script).toContain('item 1 of argv')
    expect(inv.script).not.toContain('do shell script')
    expect(inv.script).not.toContain('hello')
    expect(inv.args).toEqual([payload])
  })

  test('buildTypeTextOsascript rejects NUL bytes', () => {
    expect(() => buildTypeTextOsascript('abc\x00def')).toThrow()
  })

  test('macOS osascript on run argv treats injection string strictly as literal data', () => {
    if (process.platform !== 'darwin') return
    const out = execFileSync(
      'osascript',
      [
        '-e',
        'on run argv\nreturn item 1 of argv\nend run',
        '--',
        APPLESCRIPT_INJECTION,
      ],
      { encoding: 'utf8', timeout: 5000 },
    ).trim()
    expect(out).toBe(APPLESCRIPT_INJECTION)
  })
})

describe('E-H6: Windows SendKeys metacharacter escaping & PowerShell safety', () => {
  test('escapeSendKeysText escapes every SendKeys metacharacter in a single pass', () => {
    expect(escapeSendKeysText('+')).toBe('{+}')
    expect(escapeSendKeysText('^')).toBe('{^}')
    expect(escapeSendKeysText('%')).toBe('{%}')
    expect(escapeSendKeysText('~')).toBe('{~}')
    expect(escapeSendKeysText('(')).toBe('{(}')
    expect(escapeSendKeysText(')')).toBe('{)}')
    expect(escapeSendKeysText('{')).toBe('{{}')
    expect(escapeSendKeysText('}')).toBe('{}}')
    expect(escapeSendKeysText('[')).toBe('{[}')
    expect(escapeSendKeysText(']')).toBe('{]}')
  })

  test('escapeSendKeysText neutralizes hotkey payloads like %{F4}, ^+%{ESC}, +(abc)', () => {
    expect(escapeSendKeysText('%{F4}')).toBe(
      '{%}{{}{F4}{}}'.replace('{F4}', 'F4'),
    )
    expect(escapeSendKeysText('%{F4}')).toBe('{%}{{}F4{}}')
    expect(escapeSendKeysText('^+%{ESC}')).toBe('{^}{+}{%}{{}ESC{}}')
    expect(escapeSendKeysText('+(abc)')).toBe('{+}{(}abc{)}')
    expect(escapeSendKeysText('a+b^c%d~e(f)[g]{h}')).toBe(
      'a{+}b{^}c{%}d{~}e{(}f{)}{[}g{]}{{}h{}}',
    )
  })

  test('escapeSendKeysText rejects NUL bytes', () => {
    expect(() => escapeSendKeysText('safe\x00text')).toThrow()
  })

  test('buildTypeTextPsScript encodes escaped SendKeys text via UTF-8 Base64 (immune to quotes & smart quotes)', () => {
    const payload = "foo\u2019; Start-Process calc; # %{F4} 'quote'"
    const script = buildTypeTextPsScript(payload)
    expect(script).toContain('FromBase64String(')
    expect(script).not.toContain('Start-Process')
    expect(script).not.toContain('\u2019')
    // Verify decoded Base64 equals escaped SendKeys text
    const match = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)
    expect(match).not.toBeNull()
    const decoded = Buffer.from(match![1], 'base64').toString('utf8')
    expect(decoded).toBe(escapeSendKeysText(payload))
  })

  test('escapePowerShellSingleQuoted doubles ASCII and Unicode smart single quotes', () => {
    for (const q of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) {
      expect(escapePowerShellSingleQuoted(`a${q}b`)).toBe(`a${q}${q}b`)
    }
  })
})
