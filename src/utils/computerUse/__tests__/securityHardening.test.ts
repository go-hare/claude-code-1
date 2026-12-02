import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DEFAULT_GRANT_FLAGS,
  handleToolCall,
  type ComputerUseHostAdapter,
  type ComputerUseOverrides,
} from '@ant/computer-use-mcp'
import {
  ComputerUseAPI,
  getSwiftScreenshotFiltering,
} from '@ant/computer-use-swift'
import {
  apps as darwinApps,
  screenshot as darwinScreenshot,
} from '../../../../packages/@ant/computer-use-swift/src/backends/darwin.js'
import {
  apps as linuxApps,
  screenshot as linuxScreenshot,
} from '../../../../packages/@ant/computer-use-swift/src/backends/linux.js'
import {
  apps as win32Apps,
  screenshot as win32Screenshot,
} from '../../../../packages/@ant/computer-use-swift/src/backends/win32.js'
import { CLI_CU_CAPABILITIES } from '../common.js'
import { createCliExecutor } from '../executor.js'
import {
  assertSafeKeyChord,
  isControlOrOptionWithSpace,
  isSystemKeyCombo,
} from '../keyChordSafety.js'
import { _test as win32PlatformTest } from '../platforms/win32.js'
import {
  readCell as excelReadCell,
  readRange as excelReadRange,
  setFormula as excelSetFormula,
  writeCell as excelWriteCell,
  writeRange as excelWriteRange,
} from '../win32/comExcel.js'
import { _test as comWordTest } from '../win32/comWord.js'
import {
  assertNoControlChars,
  escapePowerShellSingleQuoted,
  psUtf8StringExpr,
} from '../win32/shared.js'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')

describe('E-C5: PowerShell Unicode smart-quote & control-char injection hardening', () => {
  const SMART_QUOTES = [
    "'",
    '\u2018', // left single quotation mark
    '\u2019', // right single quotation mark
    '\u201a', // single low-9 quotation mark
    '\u201b', // single high-reversed-9 quotation mark
  ]

  test('escapePowerShellSingleQuoted escapes ASCII and all Unicode single-quote delimiters', () => {
    for (const q of SMART_QUOTES) {
      const payload = `foo${q}; Start-Process calc; #`
      const escaped = escapePowerShellSingleQuoted(payload)
      expect(escaped).toBe(`foo${q}${q}; Start-Process calc; #`)
    }
  })

  test('assertNoControlChars rejects CR, LF, NUL, and C0 control chars', () => {
    for (const bad of ['foo\nbar', 'foo\rbar', 'foo\x00bar', 'foo\x1bbar']) {
      expect(() => assertNoControlChars(bad, 'test')).toThrow()
    }
    expect(assertNoControlChars('C:\\Users\\Alice\\doc.docx', 'test')).toBe(
      'C:\\Users\\Alice\\doc.docx',
    )
  })

  test('psUtf8StringExpr encodes arbitrary payloads via UTF-8 Base64 without raw quote interpolation', () => {
    for (const q of SMART_QUOTES) {
      const payload = `C:\\docs\\report${q}; Start-Process calc; #.docx`
      const expr = psUtf8StringExpr(payload)
      expect(expr).toContain('FromBase64String(')
      expect(expr).not.toContain('Start-Process')
      if (q !== "'") expect(expr).not.toContain(q)
      const b64 = expr.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1]
      expect(b64).toBeDefined()
      expect(Buffer.from(b64!, 'base64').toString('utf8')).toBe(payload)
    }
  })

  test('win32 buildOpenAppPsScript never interpolates smart quotes or raw payload text', () => {
    for (const q of SMART_QUOTES) {
      const payload = `notepad${q}; Start-Process calc; #`
      const script = win32PlatformTest.buildOpenAppPsScript(payload)
      expect(script).toContain('FromBase64String(')
      expect(script).not.toContain('Start-Process calc')
      if (q !== "'") expect(script).not.toContain(q)
    }
    expect(() =>
      win32PlatformTest.buildOpenAppPsScript('notepad\nStart-Process calc'),
    ).toThrow()
  })

  test('comWord script builders encode file paths and text via UTF-8 Base64 (immune to ASCII & Unicode smart quotes)', () => {
    for (const q of SMART_QUOTES) {
      const maliciousPath = `C:\\temp\\doc${q}; Start-Process calc; #.docx`
      const maliciousText = `Hello ${q}; Start-Process calc; #`

      const scripts = [
        comWordTest.wrapWordScript('Write-Output "ok"', maliciousPath),
        comWordTest.wrapWordScriptWithSave('$doc.Save()', maliciousPath),
        comWordTest.buildAppendTextScript(maliciousPath, maliciousText, {
          fontName: `Arial${q}; Start-Process calc`,
        }),
        comWordTest.buildInsertTextScript(maliciousPath, 1, maliciousText),
        comWordTest.buildFindReplaceScript(
          maliciousPath,
          `find${q}; calc`,
          `rep${q}; calc`,
          true,
        ),
        comWordTest.buildInsertTableScript(maliciousPath, 1, 1, [
          [`cell${q}; Start-Process calc`],
        ]),
        comWordTest.buildSaveWordScript(maliciousPath, maliciousPath),
        comWordTest.buildSaveAsPdfScript(
          maliciousPath,
          `C:\\temp\\out${q}; calc.pdf`,
        ),
        comWordTest.buildCreateWordScript(maliciousPath),
      ]

      for (const script of scripts) {
        expect(script).not.toContain('Start-Process calc')
        if (q !== "'") expect(script).not.toContain(q)
        expect(script).toContain('FromBase64String(')
      }
    }

    // Control characters in paths are rejected outright
    expect(() =>
      comWordTest.wrapWordScript('', 'C:\\temp\\bad\npath.docx'),
    ).toThrow()
    expect(() =>
      comWordTest.buildCreateWordScript('C:\\temp\\bad\x00.docx'),
    ).toThrow()
  })

  test('windowCapture.ts uses -EncodedCommand and UTF-8 Base64 for title matching', () => {
    const src = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/@ant/computer-use-swift/src/backends/win32/windowCapture.ts',
      ),
      'utf8',
    )
    expect(src).toContain("'-EncodedCommand'")
    expect(src).toContain('FromBase64String(')
    expect(src).not.toContain("title.replace(/'/g")
  })
})

describe('E-H6: keyChordSafety alias normalization & injection validation', () => {
  test('blocks left/right Alt, Ctrl, Cmd, Win, Esc, Del, Menu aliases across platforms', () => {
    const winCombos = [
      'lalt+f4',
      'ralt+f4',
      'alt_l+tab',
      'alt_r+escape',
      'menu+f4',
      'lctrl+lalt+del',
      'rctrl+ralt+delete',
      'lctrl+esc',
      'lctrl+lshift+esc',
      'lwin+l',
      'rwin+d',
      'rwin+tab',
    ]
    for (const combo of winCombos) {
      expect(isSystemKeyCombo(combo, 'win32')).toBe(true)
      expect(isSystemKeyCombo(combo, 'linux')).toBe(true)
    }

    const macCombos = [
      'lcmd+q',
      'rcmd+tab',
      'lcmd+ ',
      'lcmd+lopt+esc',
      'rcmd+ralt+escape',
      'lcmd+h',
      'lctrl+lcmd+q',
    ]
    for (const combo of macCombos) {
      expect(isSystemKeyCombo(combo, 'darwin')).toBe(true)
    }
  })

  test('isControlOrOptionWithSpace catches lctrl/rctrl/lalt/ralt/option + space aliases', () => {
    expect(isControlOrOptionWithSpace(['lctrl', 'space'])).toBe(true)
    expect(isControlOrOptionWithSpace(['rctrl', ' '])).toBe(true)
    expect(isControlOrOptionWithSpace(['lalt', 'spacebar'])).toBe(true)
    expect(isControlOrOptionWithSpace(['ralt', 'space'])).toBe(true)
    expect(isControlOrOptionWithSpace(['option', 'space'])).toBe(true)
    expect(isControlOrOptionWithSpace(['lshift', 'space'])).toBe(false)
  })

  test('assertSafeKeyChord rejects system alias combos and AppleScript injection payloads', () => {
    expect(() =>
      assertSafeKeyChord(['lalt', 'f4'], 'Key chord', {
        platform: 'win32',
        allowSystemKeyCombos: false,
      }),
    ).toThrow()
    expect(() =>
      assertSafeKeyChord(['lcmd', 'lopt', 'esc'], 'Key chord', {
        platform: 'darwin',
        allowSystemKeyCombos: false,
      }),
    ).toThrow()
    expect(() =>
      assertSafeKeyChord(['" & do shell script "id" & "'], 'Key chord', {
        platform: 'darwin',
        allowSystemKeyCombos: true,
      }),
    ).toThrow()
  })
})

describe('E-H7: Win32 x64 INPUT struct alignment, fail-closed isolation stubs, real appUnderPoint, private temp screenshots', () => {
  test('Win32 x64 INPUT struct uses Sequential layout + INPUTUNION (40 bytes, offset 8 on x64) with zero [FieldOffset(4)]', () => {
    expect(win32PlatformTest.WIN32_TYPES).toContain('struct INPUTUNION')
    expect(win32PlatformTest.WIN32_TYPES).toContain(
      '[StructLayout(LayoutKind.Sequential)] public struct INPUT',
    )
    expect(win32PlatformTest.WIN32_TYPES).not.toMatch(/\[FieldOffset\(4\)\]/)

    const crossPlatformSrc = readFileSync(
      resolve(REPO_ROOT, 'src/utils/computerUse/executorCrossPlatform.ts'),
      'utf8',
    )
    expect(crossPlatformSrc).toContain('struct INPUTUNION')
    expect(crossPlatformSrc).not.toMatch(/\[FieldOffset\(4\)\]/)
  })

  test('computer-use-swift backends fail closed when non-empty exclusion/isolation is requested', async () => {
    // Empty allowlist preserves backward-compatible no-op behavior
    expect(await darwinApps.prepareDisplay([], '', 1)).toEqual({
      activated: '',
      hidden: [],
    })
    expect(await linuxApps.prepareDisplay([], '', 0)).toEqual({
      activated: '',
      hidden: [],
    })
    expect(await win32Apps.prepareDisplay([], '', 0)).toEqual({
      activated: '',
      hidden: [],
    })

    // Non-empty allowlist / exclusion MUST fail closed (reject) instead of silently no-oping
    await expect(
      darwinApps.prepareDisplay(['com.apple.TextEdit'], 'com.host.app', 1),
    ).rejects.toThrow(/isolation/i)
    await expect(
      linuxApps.prepareDisplay(['org.gnome.gedit'], 'com.host.app', 0),
    ).rejects.toThrow(/isolation/i)
    await expect(
      win32Apps.prepareDisplay(['notepad.exe'], 'com.host.app', 0),
    ).rejects.toThrow(/isolation/i)

    await expect(
      darwinScreenshot.captureExcluding(
        ['com.apple.TextEdit'],
        0.8,
        1280,
        720,
        1,
      ),
    ).rejects.toThrow(/filtered|isolation|filtering/i)
    await expect(
      linuxScreenshot.captureExcluding(['org.gnome.gedit'], 0.8, 1280, 720, 0),
    ).rejects.toThrow(/filtered|isolation|filtering/i)
    await expect(
      win32Screenshot.captureExcluding(['notepad.exe'], 0.8, 1280, 720, 0),
    ).rejects.toThrow(/filtered|isolation|filtering/i)

    await expect(
      darwinScreenshot.captureRegion(
        ['com.apple.TextEdit'],
        0,
        0,
        100,
        100,
        100,
        100,
        0.8,
        1,
      ),
    ).rejects.toThrow(/filtered|isolation|filtering/i)
    await expect(
      linuxScreenshot.captureRegion(
        ['org.gnome.gedit'],
        0,
        0,
        100,
        100,
        100,
        100,
        0.8,
        0,
      ),
    ).rejects.toThrow(/filtered|isolation|filtering/i)
    await expect(
      win32Screenshot.captureRegion(
        ['notepad.exe'],
        0,
        0,
        100,
        100,
        100,
        100,
        0.8,
        0,
      ),
    ).rejects.toThrow(/filtered|isolation|filtering/i)
  })

  test('darwin appUnderPoint performs real coordinate hit-testing rather than returning frontmostApplication', async () => {
    if (process.platform !== 'darwin') return
    // Far off-screen coordinates must NOT match any window (proves (x, y) are actually used)
    const offscreen = await darwinApps.appUnderPoint(-99999, -99999)
    expect(offscreen).toBeNull()
    // Non-finite coordinates fail safely to null
    expect(await darwinApps.appUnderPoint(Number.NaN, 100)).toBeNull()
  })

  test('no hardcoded /tmp/cu-screenshot* world-readable temp files remain; private 0o700/0o600 cleanup is used', () => {
    const files = [
      'packages/@ant/computer-use-swift/src/backends/darwin.ts',
      'packages/@ant/computer-use-swift/src/backends/linux.ts',
      'src/utils/computerUse/platforms/linux.ts',
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
      expect(src).not.toContain('/tmp/cu-screenshot')
      expect(src).not.toContain('/tmp/cu-window-capture')
      expect(src).toContain('mkdtemp')
      expect(src).toContain('0o700')
      expect(src).toContain('0o600')
      expect(src).toContain('finally')
    }
  })

  test('R5-C1: fallback darwin backend reports screenshotFiltering=none and macOS executor + MCP screenshot/zoom/prepareCapture work end-to-end when apps are granted', async () => {
    expect(getSwiftScreenshotFiltering()).toBe('none')
    expect(new ComputerUseAPI().capabilities.screenshotFiltering).toBe('none')
    expect(CLI_CU_CAPABILITIES.screenshotFiltering).toBe('none')

    if (process.platform !== 'darwin') return

    const captureCalls: Array<{
      method: 'captureExcluding' | 'captureRegion'
      allowed: string[]
    }> = []
    const fakePngBase64 = Buffer.alloc(6000, 0x41).toString('base64')
    const mockSwift = {
      capabilities: { screenshotFiltering: 'none' as const },
      apps: {
        prepareDisplay: darwinApps.prepareDisplay,
        previewHideSet: darwinApps.previewHideSet,
        findWindowDisplays: async (ids: string[]) =>
          ids.map(bundleId => ({ bundleId, displayIds: [1] })),
        appUnderPoint: async () => ({
          bundleId: 'com.apple.Safari',
          displayName: 'Safari',
        }),
        listInstalled: async () => [],
        iconDataUrl: () => null,
        listRunning: () => [],
        open: async () => {},
        unhide: async () => {},
      },
      display: {
        getSize: () => ({
          width: 1440,
          height: 900,
          scaleFactor: 2,
          displayId: 1,
        }),
        listAll: () => [
          { width: 1440, height: 900, scaleFactor: 2, displayId: 1 },
        ],
      },
      screenshot: {
        captureExcluding: async (allowed: string[]) => {
          captureCalls.push({ method: 'captureExcluding', allowed })
          if (allowed.length > 0) {
            throw new Error(
              'Window-filtered screenshot capture is not supported by fallback darwin backend',
            )
          }
          return { base64: fakePngBase64, width: 2880, height: 1800 }
        },
        captureRegion: async (allowed: string[]) => {
          captureCalls.push({ method: 'captureRegion', allowed })
          if (allowed.length > 0) {
            throw new Error(
              'Window-filtered screenshot capture is not supported by fallback darwin backend',
            )
          }
          return { base64: fakePngBase64, width: 400, height: 300 }
        },
        captureWindowTarget: () => null,
      },
      resolvePrepareCapture: async (allowed: string[]) => {
        if (allowed.length > 0) {
          throw new Error(
            'Window-filtered screenshot capture is not supported by fallback darwin backend',
          )
        }
        return { base64: fakePngBase64, width: 2880, height: 1800 }
      },
    }

    const executor = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => true,
      swiftOverride: mockSwift as never,
      runOnMainLoop: fn => fn(),
      getInput: () =>
        ({
          getFrontmostAppInfo: () => ({
            bundleId: 'com.apple.Safari',
            appName: 'Safari',
          }),
          moveMouse: async () => {},
          mouseButton: async () => {},
          mouseLocation: async () => ({ x: 100, y: 100 }),
          key: async () => {},
          keys: async () => {},
          typeText: async () => {},
          mouseScroll: async () => {},
        }) as never,
    })

    expect(executor.capabilities.screenshotFiltering).toBe('none')
    expect(await executor.prepareForAction(['com.apple.Safari'], 1)).toEqual([])
    expect(await executor.previewHideSet(['com.apple.Safari'], 1)).toEqual([])

    const adapter: ComputerUseHostAdapter = {
      serverName: 'computer-use-test',
      logger: {
        info: () => {},
        error: () => {},
        warn: () => {},
        debug: () => {},
        silly: () => {},
      },
      executor,
      ensureOsPermissions: async () => ({ granted: true }),
      isDisabled: () => false,
      getAutoUnhideEnabled: () => false,
      getSubGates: () => ({
        pixelValidation: false,
        clipboardPasteMultiline: false,
        mouseAnimation: false,
        hideBeforeAction: true,
        autoTargetDisplay: true,
        clipboardGuard: false,
      }),
      cropRawPatch: () => null,
    }

    const overrides: ComputerUseOverrides = {
      allowedApps: [
        {
          bundleId: 'com.apple.Safari',
          displayName: 'Safari',
          tier: 'full',
          grantedAt: 1,
        },
      ],
      grantFlags: { ...DEFAULT_GRANT_FLAGS },
      coordinateMode: 'pixels',
      userDeniedBundleIds: [],
    }

    // 1. Atomic resolvePrepareCapture screenshot path works cleanly with granted app
    const shotRes = await handleToolCall(adapter, 'screenshot', {}, overrides)
    expect(shotRes.isError).toBeUndefined()
    expect(shotRes.screenshot?.displayWidth).toBe(1440)
    expect(shotRes.screenshot?.displayHeight).toBe(900)

    // 2. Non-atomic screenshot path also works cleanly
    const nonAtomicAdapter: ComputerUseHostAdapter = {
      ...adapter,
      getSubGates: () => ({
        ...adapter.getSubGates(),
        autoTargetDisplay: false,
      }),
    }
    const shotRes2 = await handleToolCall(
      nonAtomicAdapter,
      'screenshot',
      {},
      overrides,
    )
    expect(shotRes2.isError).toBeUndefined()
    expect(shotRes2.screenshot?.displayWidth).toBe(1440)

    // 3. Zoom works using logical ratio from previous screenshot
    const zoomRes = await handleToolCall(
      adapter,
      'zoom',
      { region: [10, 10, 200, 150] },
      { ...overrides, lastScreenshot: shotRes.screenshot },
    )
    expect(zoomRes.isError).toBeUndefined()
    expect(captureCalls.map(c => c.method)).toEqual([
      'captureExcluding',
      'captureExcluding',
      'captureRegion',
    ])
    for (const c of captureCalls) {
      expect(c.allowed).toEqual([])
    }

    // 4. Direct call to fallback darwin captureExcluding with non-empty allowedBundleIds STILL fails closed
    await expect(
      new ComputerUseAPI().resolvePrepareCapture(
        ['com.apple.Safari'],
        '',
        0.75,
        1024,
        768,
      ),
    ).rejects.toThrow(/not supported/i)
  })

  test('R5-L4: comExcel validates finite integer indices and swift win32 backend uses FromBase64String', () => {
    expect(() => excelReadCell('a.xlsx', 1.5, 1, 1)).toThrow(/finite integer/i)
    expect(() => excelReadCell('a.xlsx', 1, Number.NaN, 1)).toThrow(
      /finite integer/i,
    )
    expect(() =>
      excelReadRange('a.xlsx', 'Sheet1', 1, 1, Number.POSITIVE_INFINITY, 2),
    ).toThrow(/finite integer/i)
    expect(() => excelWriteCell('a.xlsx', 1, 1, 2.2, 'x')).toThrow(
      /finite integer/i,
    )
    expect(() => excelWriteRange('a.xlsx', 1, Number.NaN, 1, [['a']])).toThrow(
      /finite integer/i,
    )
    expect(() => excelSetFormula('a.xlsx', 1, 1, 1.1, '=SUM(A1:A2)')).toThrow(
      /finite integer/i,
    )

    const win32SwiftSrc = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/@ant/computer-use-swift/src/backends/win32.ts',
      ),
      'utf8',
    )
    expect(win32SwiftSrc).toContain('FromBase64String')
    expect(win32SwiftSrc).not.toContain('escapePowerShellSingleQuoted')
  })
})
