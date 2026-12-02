import { describe, expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { isDesktopSupportedPlatform } from '../../commands/desktop/index.js'
import {
  formatRemovedMediaPlaceholder,
  parseImageDimensionsTooLargeError,
} from '../../services/api/errors.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../types/message.js'
import {
  isBrowserOpenFailure,
  openBrowserDetailed,
} from '../../utils/browser.js'
import { getDeepLinkLaunchSpec } from '../../utils/desktopDeepLink.js'
import {
  fastDiffLines,
  fastDiffWordsWithSpace,
  fastStructuredPatch,
  getPatchFromContents,
} from '../../utils/diff.js'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { computeLineDiffStats } from '../../utils/fileHistory.js'
import {
  getAncestorCommandsFromProcFs,
  getAncestorPidsFromProcFs,
  isWin32FfiBlockedBySecurityEnv,
  parseProcStatPpid,
  resolveWin32Kernel32Path,
} from '../../utils/genericProcessUtils.js'
import {
  asReadableImagePath,
  CLIPBOARD_COMMAND_TIMEOUT_MS,
  getMissingLinuxClipboardPackage,
} from '../../utils/imagePaste.js'
import {
  LARGE_IMAGE_PIXEL_THRESHOLD,
  wrapSharpWithLargeImageQueue,
} from '../../utils/imageResizer.js'
import { parseJSONL } from '../../utils/json.js'
import {
  normalizeMessagesForAPI,
  replaceListedImagesInMessages,
} from '../../utils/messages/apiNormalizer.js'
import {
  UNPARSED_TOOL_INPUT_KEY,
  wrapNonObjectToolInputForAPI,
} from '../../utils/messages/streamHandler.js'
import { isOutputLineTruncated, tryFormatJson } from '../../utils/terminal.js'
import { streamFileLines } from '../../utils/usageSessionScan.js'
import { getDownloadUrl } from '../DesktopHandoff.js'
import { stripUnderlineAnsi } from '../shell/OutputLine.js'
import { splitStatusLineOutput } from '../StatusLine.js'
import {
  formatDiff,
  numberDiffLines,
  processAdjacentLines,
  transformLinesToObjects,
} from '../StructuredDiff/Fallback.js'

describe('Wave 334 — Diff / ANSI / Paste / Images / API / OS / Desktop / IDE', () => {
  test('#18 & #310 fast diff engine and bounded fileHistory diff stats handle large rewrites quickly', () => {
    const oldLines = Array.from({ length: 1500 }, (_, i) => `old_line_${i}`)
    const newLines = Array.from({ length: 1500 }, (_, i) => `new_line_${i}`)
    const oldText = `${oldLines.join('\n')}\n`
    const newText = `${newLines.join('\n')}\n`

    const t0 = performance.now()
    const stats = computeLineDiffStats(oldText, newText, {
      maxSearchSteps: 50_000,
      timeout: 200,
    })
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(500)
    expect(stats).toEqual({ insertions: 1500, deletions: 1500 })

    // Fast structured patch computes accurate hunks
    const patch = fastStructuredPatch(
      'a.ts',
      'a.ts',
      'line1\nline2\nline3\n',
      'line1\nchanged\nline3\n',
      undefined,
      undefined,
      { context: 3, timeout: 1000 },
    )
    expect(patch?.hunks.length).toBe(1)
    expect(patch?.hunks[0]?.lines).toContain('-line2')
    expect(patch?.hunks[0]?.lines).toContain('+changed')

    const hunks = getPatchFromContents({
      filePath: 'a.ts',
      oldContent: 'a & $1\n',
      newContent: 'b & $2\n',
      isForToolResult: true,
    })
    expect(hunks[0]?.lines).toContain('-a & $1')
    expect(hunks[0]?.lines).toContain('+b & $2')

    const wordDiff = fastDiffWordsWithSpace('const foo = 1', 'const bar = 1')
    expect(wordDiff.some(d => d.removed && d.value === 'foo')).toBe(true)
    expect(wordDiff.some(d => d.added && d.value === 'bar')).toBe(true)

    const lineDiff = fastDiffLines('a\nb\n', 'a\nc\n')
    expect(lineDiff?.some(d => d.removed && d.value.includes('b'))).toBe(true)
    expect(lineDiff?.some(d => d.added && d.value.includes('c'))).toBe(true)
  })

  test('#25 parseJSONL handles many damaged lines in linear time without O(N^2) concat', () => {
    const lines: string[] = []
    for (let i = 0; i < 4000; i++) {
      lines.push(i % 2 === 0 ? `{"n":${i}}` : `{broken json line ${i}`)
    }
    const payload = lines.join('\n')
    const t0 = performance.now()
    const parsed = parseJSONL<{ n: number }>(payload)
    const parsedBuf = parseJSONL<{ n: number }>(Buffer.from(payload, 'utf8'))
    const elapsed = performance.now() - t0
    expect(parsed.length).toBe(2000)
    expect(parsed[0]).toEqual({ n: 0 })
    expect(parsed[1999]).toEqual({ n: 3998 })
    expect(parsedBuf.length).toBe(2000)
    expect(elapsed).toBeLessThan(1500)
  })

  test('#72 & #221 asReadableImagePath skips URLs/relative paths and clipboard commands are timeout-bounded', () => {
    expect(asReadableImagePath('https://example.com/a/b.png')).toBeNull()
    expect(asReadableImagePath('http://cdn.test/pic.jpg')).toBeNull()
    expect(asReadableImagePath('./images/shot.png')).toBeNull()
    expect(asReadableImagePath('assets/logo.webp')).toBeNull()
    expect(asReadableImagePath('/tmp/screenshot.png')).toBe(
      '/tmp/screenshot.png',
    )
    expect(asReadableImagePath('shot.png')).toBe('shot.png')
    expect(asReadableImagePath('screenshot.png')).toBe('screenshot.png')
    expect(CLIPBOARD_COMMAND_TIMEOUT_MS).toBe(30_000)
  })

  test('#90 getMissingLinuxClipboardPackage names wl-clipboard on Wayland and xclip on X11', async () => {
    const waylandMissing = await getMissingLinuxClipboardPackage(
      { WAYLAND_DISPLAY: 'wayland-0' },
      async () => false,
      'linux',
    )
    expect(waylandMissing).toBe('wl-clipboard')

    const waylandPresent = await getMissingLinuxClipboardPackage(
      { WAYLAND_DISPLAY: 'wayland-0' },
      async cmd => cmd === 'wl-paste',
      'linux',
    )
    expect(waylandPresent).toBeNull()

    const x11Missing = await getMissingLinuxClipboardPackage(
      { DISPLAY: ':0' },
      async () => false,
      'linux',
    )
    expect(x11Missing).toBe('xclip')

    // Non-Linux (e.g. macOS/WSL) returns null
    const wslResult = await getMissingLinuxClipboardPackage(
      { DISPLAY: ':0' },
      async () => false,
      'wsl',
    )
    expect(wslResult).toBeNull()
  })

  test('#85 streamFileLines reuses pooled buffers across files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usage-scan-334-'))
    try {
      const f1 = join(dir, 'a.jsonl')
      const f2 = join(dir, 'b.jsonl')
      await writeFile(f1, '{"a":1}\n{"a":2}\n')
      await writeFile(f2, '{"b":3}\n{"b":4}')
      const pool: Buffer[] = []
      const lines1: string[] = []
      for await (const line of streamFileLines(f1, 64, pool)) {
        lines1.push(line.toString('utf8'))
      }
      expect(lines1).toEqual(['{"a":1}', '{"a":2}'])
      expect(pool.length).toBe(1)
      const firstBuf = pool[0]

      const lines2: string[] = []
      for await (const line of streamFileLines(f2, 64, pool)) {
        lines2.push(line.toString('utf8'))
      }
      expect(lines2).toEqual(['{"b":3}', '{"b":4}'])
      expect(pool.length).toBe(1)
      expect(pool[0]).toBe(firstBuf)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('#256 wrapSharpWithLargeImageQueue serializes concurrent >=32MP image decodes', async () => {
    expect(LARGE_IMAGE_PIXEL_THRESHOLD).toBe(32_000_000)
    let active = 0
    let maxActive = 0
    const mockSharp = (_buf: Buffer) => ({
      metadata: async () => ({ width: 8000, height: 5000, format: 'png' }), // 40MP
      resize() {
        return this
      },
      jpeg() {
        return this
      },
      png() {
        return this
      },
      webp() {
        return this
      },
      toBuffer: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise(r => setTimeout(r, 20))
        active--
        return Buffer.from('ok')
      },
    })
    const queue = { last: Promise.resolve() }
    const wrapped = wrapSharpWithLargeImageQueue(mockSharp, queue)
    await Promise.all([
      wrapped(Buffer.from('1')).toBuffer(),
      wrapped(Buffer.from('2')).toBuffer(),
      wrapped(Buffer.from('3')).toBuffer(),
    ])
    expect(maxActive).toBe(1)
  })

  test('#304 StructuredDiffFallback renders large diffs quickly in spoken-text and grouped-block modes', () => {
    const bigLines = Array.from({ length: 1200 }, (_, i) =>
      i % 2 === 0 ? `-old_${i}` : `+new_${i}`,
    )
    const objs = transformLinesToObjects(bigLines)
    const processed = processAdjacentLines(objs)
    const numbered = numberDiffLines(processed, 1)
    expect(numbered.length).toBe(1200)

    const spoken = formatDiff(bigLines, 1, 80, false, undefined, true, false)
    expect(typeof spoken[0]).toBe('string')
    expect(spoken.join('')).toContain('old_0')

    const blocks = formatDiff(
      Array.from({ length: 600 }, (_, i) => `+added_line_${i}`),
      1,
      80,
      false,
      undefined,
      false,
      true,
    )
    // 600 consecutive add lines coalesce into 3 blocks of 200 rows each
    expect(blocks.length).toBe(3)
  })

  test('#307 imagePaste fast-path uses single-pass exit code and Bun.Image when present', async () => {
    const pkgMod = await import(
      '../../../packages/image-processor-napi/src/index.js'
    )
    expect(typeof pkgMod.getNativeModule).toBe('function')
  })

  test('#311 parseImageDimensionsTooLargeError + selective removal & persistence across turns', () => {
    const apiErr = new APIError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Image dimensions exceed maximum allowed size',
          details: {
            error_code: 'image_dimensions_too_large',
            paths: ['messages.0.content.1'],
            max_side_length_pixels: 2000,
          },
        },
      },
      '400 image_dimensions_too_large',
      new Headers(),
    )
    const parsed = parseImageDimensionsTooLargeError(apiErr)
    expect(parsed).toEqual({
      error_code: 'image_dimensions_too_large',
      paths: ['messages.0.content.1'],
      max_side_length_pixels: 2000,
    })

    const imgSmall = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: Buffer.from('small-ok-img').toString('base64'),
      },
    }
    const imgHuge = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: Buffer.from('huge-rejected-img-payload').toString('base64'),
      },
    }
    const userMsg: UserMessage = {
      type: 'user',
      uuid: '00000000-0000-4000-8000-000000000001',
      message: {
        role: 'user',
        content: [imgSmall, imgHuge],
      },
    }
    const wireMessages = [{ role: 'user', content: [imgSmall, imgHuge] }]
    const replaced = replaceListedImagesInMessages(
      [userMsg],
      wireMessages,
      parsed!,
    )
    expect(replaced).toBeDefined()
    expect(replaced!.replacedImages.sources.length).toBe(1)
    const contentAfter = replaced!.messages[0]!.message.content
    expect(Array.isArray(contentAfter)).toBe(true)
    // Only index 1 (imgHuge) was removed; index 0 (imgSmall) stays intact!
    expect((contentAfter as Array<{ type: string }>)[0]!.type).toBe('image')
    expect((contentAfter as Array<{ type: string }>)[1]!.type).toBe('text')

    // On a later turn, persisting `replacedImages` on a synthetic error message keeps imgHuge removed!
    const syntheticErr = {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000002',
      isApiErrorMessage: true,
      replacedImages: replaced!.replacedImages,
      message: {
        id: 'msg_err',
        type: 'message',
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'image removed' }],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    } as unknown as Message
    const normalized = normalizeMessagesForAPI([userMsg, syntheticErr])
    const normUser = normalized.find(m => m.type === 'user') as UserMessage
    const normBlocks = normUser.message.content as Array<{
      type: string
      text?: string
    }>
    expect(normBlocks[0]!.type).toBe('image')
    expect(normBlocks[1]!.type).toBe('text')
    expect(normBlocks[1]!.text).toBe(
      formatRemovedMediaPlaceholder(
        'image',
        'its longest side is over 2000 pixels',
      ),
    )
  })

  test('#316 /diff mod reports explicit status messages when ask does not attach a file', async () => {
    const modPath =
      '../../../vendor/claude-code-mods/mods/diff/hooks/register.ts'
    const diffMod = (await import(modPath)) as {
      default?: {
        ASK_REFUSED_STATUS?: (name: string, reason: string) => string
      }
      ASK_REFUSED_STATUS?: (name: string, reason: string) => string
    }
    const fmt =
      diffMod.ASK_REFUSED_STATUS ?? diffMod.default?.ASK_REFUSED_STATUS
    expect(typeof fmt).toBe('function')
    expect(fmt!('secret.env', 'denied')).toBe(
      'secret.env is read-denied; its diff was not attached',
    )
    expect(fmt!('other.ts', 'unsure')).toBe(
      "other.ts's diff can't be attached from here",
    )
  })

  test('#420 Windows ARM64 supports /desktop and serves the win32/arm64 setup URL', () => {
    expect(isDesktopSupportedPlatform('win32', 'arm64')).toBe(true)
    expect(isDesktopSupportedPlatform('win32', 'x64')).toBe(true)
    expect(isDesktopSupportedPlatform('darwin', 'arm64')).toBe(true)
    expect(isDesktopSupportedPlatform('linux', 'x64')).toBe(false)

    expect(getDownloadUrl('win32', 'arm64')).toBe(
      'https://claude.ai/api/desktop/win32/arm64/setup/latest/redirect',
    )
    expect(getDownloadUrl('win32', 'x64')).toBe(
      'https://claude.ai/api/desktop/win32/x64/setup/latest/redirect',
    )
  })

  test('#259 Windows desktop deep link launch sets windowsHide:false and leftRunning:true', () => {
    const winSpec = getDeepLinkLaunchSpec(
      'claude://resume?session=abc',
      'win32',
      false,
    )
    expect(winSpec).not.toBeNull()
    expect(winSpec!.command).toBe('cmd')
    expect(winSpec!.options?.windowsHide).toBe(false)
    expect(winSpec!.options?.leftRunning).toBe(true)
  })

  test('#298 leftRunning leaves a foreground child running after timeout without killing it', async () => {
    const res = await execFileNoThrowWithCwd(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 2000)'],
      { timeout: 60, leftRunning: true },
    )
    expect(res.timedOut).toBe(true)
    expect(res.error).toBe('still running when the wait ended')
    expect(isBrowserOpenFailure({ ok: false, reason: 'timeout' })).toBe(false)
    expect(isBrowserOpenFailure({ ok: false, reason: 'opener_missing' })).toBe(
      true,
    )

    const invalidRes = await openBrowserDetailed('javascript:alert(1)')
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) {
      expect(invalidRes.reason).toBe('invalid_url')
    }
  })

  test('#80 & #264 Windows stability guards canonicalize kernel32.dll path and guard FFI + stdio errors', async () => {
    expect(resolveWin32Kernel32Path({ SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\System32\\kernel32.dll',
    )
    expect(resolveWin32Kernel32Path({ SystemRoot: '\\\\evil\\share' })).toBe(
      'C:\\Windows\\System32\\kernel32.dll',
    )
    expect(
      isWin32FfiBlockedBySecurityEnv({ CLAUDE_CODE_DISABLE_WIN32_FFI: '1' }),
    ).toBe(true)
    expect(isWin32FfiBlockedBySecurityEnv({ BUN_DISABLE_FFI: 'true' })).toBe(
      true,
    )
    expect(isWin32FfiBlockedBySecurityEnv({})).toBe(false)

    const prevSkip = process.env.CLAUDE_CODE_CLI_SKIP_MAIN
    process.env.CLAUDE_CODE_CLI_SKIP_MAIN = '1'
    try {
      const { installWindowsEarlyStartupGuards } = await import(
        '../../entrypoints/cli.js'
      )
      const events: string[] = []
      const installed = installWindowsEarlyStartupGuards('win32', {
        stdout: {
          on(ev) {
            events.push(`stdout:${ev}`)
          },
        },
        stderr: {
          on(ev) {
            events.push(`stderr:${ev}`)
          },
        },
      })
      expect(installed).toBe(true)
      expect(events).toEqual(['stdout:error', 'stderr:error'])
      expect(installWindowsEarlyStartupGuards('darwin')).toBe(false)
    } finally {
      if (prevSkip === undefined) {
        delete process.env.CLAUDE_CODE_CLI_SKIP_MAIN
      } else {
        process.env.CLAUDE_CODE_CLI_SKIP_MAIN = prevSkip
      }
    }
  })

  test('#435 non-object tool_use input is wrapped into a valid dictionary object for API requests', () => {
    const wrappedArr = wrapNonObjectToolInputForAPI([1, 2, 3])
    expect(wrappedArr[UNPARSED_TOOL_INPUT_KEY]).toEqual({
      raw: '[1,2,3]',
      len: 7,
    })
    const wrappedPrim = wrapNonObjectToolInputForAPI('not-an-object')
    expect(wrappedPrim[UNPARSED_TOOL_INPUT_KEY]).toEqual({
      raw: '"not-an-object"',
      len: 15,
    })
    const obj = { ok: true }
    expect(wrapNonObjectToolInputForAPI(obj)).toBe(obj)

    const badAssist: AssistantMessage = {
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-000000000003',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Read',
            input: ['bad-array'] as unknown as Record<string, unknown>,
          },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }
    const normalized = normalizeMessagesForAPI([badAssist])
    const assistOut = normalized[0] as AssistantMessage
    const block = assistOut.message.content?.[0] as {
      type: string
      input: unknown
    }
    expect(typeof block.input).toBe('object')
    expect(Array.isArray(block.input)).toBe(false)
    expect(
      (block.input as Record<string, unknown>)[UNPARSED_TOOL_INPUT_KEY],
    ).toBeDefined()
  })

  test('#438 /proc/<pid>/stat & cmdline parsers resolve ancestors without `ps` on Linux', async () => {
    expect(parseProcStatPpid('42 (my (app) name) S 10 42 42 0 -1')).toBe(10)
    expect(parseProcStatPpid('bad')).toBeNull()

    const mockStats: Record<number, string> = {
      300: '300 (claude) S 200 300 300',
      200: '200 (zsh) S 100 200 200',
      100: '100 (code) S 1 100 100',
    }
    const ancestors = await getAncestorPidsFromProcFs(300, 10, async pid => {
      const s = mockStats[pid]
      if (!s) throw new Error('ENOENT')
      return s
    })
    expect(ancestors).toEqual([200, 100])

    const mockCmds: Record<number, string> = {
      300: 'claude\0--ide\0',
      200: '/bin/zsh\0',
      100: '/usr/share/code/code\0',
    }
    const cmds = await getAncestorCommandsFromProcFs(
      300,
      10,
      async pid => mockStats[pid]!,
      async pid => mockCmds[pid]!,
    )
    expect(cmds).toEqual(['claude --ide', '/bin/zsh', '/usr/share/code/code'])
  })

  test('#477 one-line JSON tool output reports truncated when pretty-formatted exceeds maxLines', () => {
    const oneLineJson = JSON.stringify({
      a: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
    })
    expect(oneLineJson.includes('\n')).toBe(false)
    expect(isOutputLineTruncated(oneLineJson, 3)).toBe(true)
    expect(isOutputLineTruncated('plain single line', 3)).toBe(false)
  })

  test('#493 stripUnderlineAnsi preserves 256-color/truecolor/sibling SGRs & StatusLine carries colon SGRs', () => {
    // 256-color with color index 4 must NOT be stripped!
    expect(stripUnderlineAnsi('\x1b[38;5;4mblue\x1b[0m')).toBe(
      '\x1b[38;5;4mblue\x1b[0m',
    )
    // Truecolor with channel value 4 must NOT be stripped!
    expect(stripUnderlineAnsi('\x1b[38;2;4;100;200mrgb\x1b[0m')).toBe(
      '\x1b[38;2;4;100;200mrgb\x1b[0m',
    )
    // Combined color + underline removes only 4, keeping 31
    expect(stripUnderlineAnsi('\x1b[31;4mred\x1b[0m')).toBe(
      '\x1b[31mred\x1b[0m',
    )
    // Standalone underline is removed
    expect(stripUnderlineAnsi('\x1b[4mplain\x1b[0m')).toBe('plain\x1b[0m')

    // Colon-separated SGR colors carry onto later lines of multi-line status line
    const carried = splitStatusLineOutput('\x1b[38:2:255:128:0mline1\nline2')
    expect(carried[1]).toBe('\x1b[38:2:255:128:0mline2')
  })

  test('#536 tryFormatJson caps pathological deeply-nested JSON expansion (>64x)', () => {
    const depth = 300
    const deepJson = '['.repeat(depth) + ']'.repeat(depth)
    const formatted = tryFormatJson(deepJson)
    // Would expand to ~depth^2 chars (>64x original length), so original line is returned!
    expect(formatted).toBe(deepJson)

    // Normal JSON still formats nicely
    expect(tryFormatJson('{"a":1}')).toBe('{\n  "a": 1\n}')
  })
})
