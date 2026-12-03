import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ToolPermissionContext } from 'src/Tool.js'
import { ripgrepCommand } from 'src/utils/ripgrep.js'
import {
  ASSET_SVG_UPLOAD_MAX_BYTES,
  ASSET_UPLOAD_MAX_BYTES,
  assetUploadByteLimit,
} from 'src/services/artifactAutoReact/assetRxl.js'
import {
  ALREADY_ANSWERED_QUESTIONS_CLAUSE,
  clipDesignSystemGuideReadme,
  pickDefaultDesignSystem,
  USER_NONE_DEFAULT_WHY,
} from 'src/tools/ArtifactTool/quickstart.js'
import {
  formatQuickstartResult,
  QUICKSTART_ASK_FIRST_NOTE,
} from 'src/tools/ArtifactTool/quickstartResult.js'
import { getSnippetForTwoFileDiff } from 'src/tools/FileEditTool/utils.js'
import {
  GrepTool,
  parseGrepJsonContentLines,
  splitGrepGlobPatterns,
} from 'src/tools/GrepTool/GrepTool.js'
import { NotebookEditTool } from 'src/tools/NotebookEditTool/NotebookEditTool.js'
import { formatWebFetchAxiosErrorMessage } from 'src/tools/WebFetchTool/utils.js'
import { makeToolSchema } from 'src/tools/WebSearchTool/adapters/apiAdapter.js'
import { coerceWebSearchInput } from 'src/tools/WebSearchTool/WebSearchTool.js'
import {
  detectBufferTextEncoding,
  formatNonTextFileRefusal,
  formatNonTextReadNotice,
} from 'src/utils/fileRead.js'
import { pathIsApproved } from 'src/utils/fileToolApprovedOpen.js'
import { isWindowsDriveRoot } from 'src/utils/fsOperations.js'
import {
  computeGlobWorkerConcurrency,
  GLOB_TIMED_OUT_NOTICE,
  shouldUseParallelWindowsGlobWalk,
} from 'src/utils/glob.js'
import {
  detectImageFormatFromBase64Strict,
  detectImageFormatFromBufferStrict,
} from 'src/utils/imageResizer.js'
import { readNotebook } from 'src/utils/notebook.js'
import { matchingRuleForInput } from 'src/utils/permissions/filesystem/pathRuleMatching.js'
import {
  filterReadDeniedPathsChunked,
  getMacosContainerExclusionGlobs,
  getRipgrepNoFollowAnyArgs,
  normalizeLeadingDotSlashGlob,
  pathNeedsReadDenyRecheck,
  readDenyPatternsNeedPerResultCheck,
} from 'src/utils/searchRootGuard.js'

const EMPTY_PERMS: ToolPermissionContext = {
  mode: 'default',
  additionalWorkingDirectories: new Map(),
  alwaysAllowRules: {},
  alwaysDenyRules: {},
  alwaysAskRules: {},
  isBypassPermissionsModeAvailable: false,
}

describe('Wave 2A (2.1.332–2.1.334): Notebook, FileRead, FileEdit, UTF-16LE', () => {
  test('#53 & #520: NotebookEdit refuses markdown->code with attachments, keeps valid schema on type change, and reports markdown cell_type', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nb-wave334-'))
    try {
      const nbPath = join(dir, 'sample.ipynb')
      const notebook = {
        cells: [
          {
            id: 'c-attach',
            cell_type: 'markdown',
            metadata: {},
            source: ['![img](attachment:pic.png)'],
            attachments: { 'pic.png': { 'image/png': 'iVBORw0=' } },
          },
          {
            id: 'c-md',
            cell_type: 'markdown',
            metadata: {},
            source: ['# Title'],
          },
          {
            id: 'c-code',
            cell_type: 'code',
            metadata: {},
            execution_count: 3,
            outputs: [{ output_type: 'stream', name: 'stdout', text: ['ok'] }],
            source: ['print(1)'],
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }
      writeFileSync(nbPath, JSON.stringify(notebook, null, 2))
      const nbMtime = statSync(nbPath).mtimeMs
      const readFileState = new Map([
        [
          nbPath,
          {
            content: JSON.stringify(notebook, null, 2),
            timestamp: nbMtime + 1000,
            offset: undefined,
            limit: undefined,
          },
        ],
      ])
      const nbCtx = {
        readFileState,
        getAppState: () => ({ toolPermissionContext: EMPTY_PERMS }),
      } as never

      // #53: turning a cell with attachments into code is refused without changing disk
      const beforeRefuse = await Bun.file(nbPath).text()
      await expect(
        NotebookEditTool.call(
          {
            notebook_path: nbPath,
            cell_id: 'c-attach',
            cell_type: 'code',
            new_source: 'x = 1',
            edit_mode: 'replace',
          },
          nbCtx,
        ),
      ).rejects.toThrow(/attachments/)
      expect(await Bun.file(nbPath).text()).toBe(beforeRefuse)

      // #520: editing a markdown cell without specifying cell_type reports 'markdown' (not 'code')
      const editMd = await NotebookEditTool.call(
        {
          notebook_path: nbPath,
          cell_id: 'c-md',
          new_source: '# Updated Title',
          edit_mode: 'replace',
        },
        nbCtx,
      )
      expect(editMd.data.cell_type).toBe('markdown')
      expect(editMd.data.old_cell_type).toBe('markdown')

      // #53: changing code -> markdown deletes execution_count & outputs
      await NotebookEditTool.call(
        {
          notebook_path: nbPath,
          cell_id: 'c-code',
          cell_type: 'markdown',
          new_source: 'now prose',
          edit_mode: 'replace',
        },
        nbCtx,
      )
      const afterToMd = JSON.parse(await Bun.file(nbPath).text()) as {
        cells: Array<Record<string, unknown>>
      }
      expect(afterToMd.cells[2]?.cell_type).toBe('markdown')
      expect('execution_count' in (afterToMd.cells[2] ?? {})).toBe(false)
      expect('outputs' in (afterToMd.cells[2] ?? {})).toBe(false)

      // #53: changing markdown -> code adds execution_count: null and outputs: []
      await NotebookEditTool.call(
        {
          notebook_path: nbPath,
          cell_id: 'c-code',
          cell_type: 'code',
          new_source: 'print(2)',
          edit_mode: 'replace',
        },
        nbCtx,
      )
      const afterToCode = JSON.parse(await Bun.file(nbPath).text()) as {
        cells: Array<Record<string, unknown>>
      }
      expect(afterToCode.cells[2]?.cell_type).toBe('code')
      expect(afterToCode.cells[2]?.execution_count).toBeNull()
      expect(afterToCode.cells[2]?.outputs).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#521: Notebook output image format is detected from magic bytes, dropping invalid payloads', async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ])
    const jpegBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ])
    const bogusBytes = Buffer.from('not-an-image-at-all')

    expect(detectImageFormatFromBufferStrict(pngBytes)).toBe('image/png')
    expect(detectImageFormatFromBufferStrict(jpegBytes)).toBe('image/jpeg')
    expect(detectImageFormatFromBufferStrict(bogusBytes)).toBeNull()
    expect(
      detectImageFormatFromBase64Strict(jpegBytes.toString('base64')),
    ).toBe('image/jpeg')

    // Saved as image/png in notebook JSON, but actual bytes are JPEG -> corrected to image/jpeg
    const nb = {
      cells: [
        {
          cell_type: 'code',
          execution_count: 1,
          metadata: {},
          source: ['plot()'],
          outputs: [
            {
              output_type: 'display_data',
              data: {
                'image/png': jpegBytes.toString('base64'),
              },
              metadata: {},
            },
            {
              output_type: 'display_data',
              data: {
                'image/png': bogusBytes.toString('base64'),
              },
              metadata: {},
            },
          ],
        },
      ],
      metadata: { language_info: { name: 'python' } },
      nbformat: 4,
      nbformat_minor: 5,
    }
    const dir = mkdtempSync(join(tmpdir(), 'nb-img-334-'))
    try {
      const nbPath = join(dir, 'img.ipynb')
      writeFileSync(nbPath, JSON.stringify(nb))
      const parsed = await readNotebook(nbPath)
      const firstOut = parsed[0]?.outputs?.[0]
      const secondOut = parsed[0]?.outputs?.[1]
      expect(
        firstOut && 'image' in firstOut
          ? firstOut.image?.media_type
          : undefined,
      ).toBe('image/jpeg')
      expect(
        secondOut && 'image' in secondOut ? secondOut.image : undefined,
      ).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#248: UTF-16LE file with odd byte count is rejected with utf16le_odd_length', () => {
    // UTF-16LE BOM (FF FE) + 'A' (41 00) + trailing stray byte (42) => 5 bytes (odd)
    const oddUtf16 = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42])
    const evenUtf16 = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])

    expect(detectBufferTextEncoding(oddUtf16)).toEqual({
      encoding: 'utf16le',
      notText: 'utf16le_odd_length',
    })
    expect(detectBufferTextEncoding(evenUtf16)).toEqual({
      encoding: 'utf16le',
    })
    expect(formatNonTextFileRefusal('utf16le_odd_length')).toContain(
      'odd number of bytes',
    )
    expect(formatNonTextReadNotice('utf16le_odd_length')).toContain(
      'odd number of bytes',
    )
  })

  test('#512: FileReadTool clamps offset 0 to startLine 1', async () => {
    const src = await Bun.file('src/tools/FileReadTool/FileReadTool.ts').text()
    expect(src).toContain('Math.max(1, offset)')
    const uiSrc = await Bun.file('src/tools/FileReadTool/UI.tsx').text()
    expect(uiSrc).toContain('Math.max(1, offset ?? 1)')
  })

  test('#515: getSnippetForTwoFileDiff uses newStart for line numbers after the first hunk', () => {
    const oldLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const newLines = [
      'line 1',
      'inserted A',
      'inserted B',
      'inserted C',
      ...oldLines.slice(1, 20),
      'modified line 21',
      ...oldLines.slice(21),
    ]
    const snippet = getSnippetForTwoFileDiff(
      oldLines.join('\n'),
      newLines.join('\n'),
    )
    // Second hunk modifies what was old line 21 -> now new line 24 (shifted by +3 inserted lines)
    expect(snippet).toContain('24\tmodified line 21')
  })
})

describe('Wave 2A (2.1.332–2.1.334): Grep, Glob, SearchRootGuard, Windows Drives, macOS Containers', () => {
  test('#67: parseGrepJsonContentLines handles -o empty EOF match without trailing NL, multiline -o, and non-UTF-8 bytes', () => {
    // 1. Empty match at EOF without trailing newline
    const eofEmptyJson = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'a.txt' },
        lines: { text: 'hello' },
        line_number: 1,
        submatches: [{ match: { text: '' }, start: 5, end: 5 }],
      },
    })
    expect(
      parseGrepJsonContentLines([eofEmptyJson], {
        contextBreaks: false,
        onlyMatching: true,
      }),
    ).toEqual(['a.txt\x001:'])

    // 2. Multiline -o match with trailing newline does NOT emit a spurious extra blank line
    const multiJson = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'b.txt' },
        lines: { text: 'foo\nbar\n' },
        line_number: 10,
        submatches: [{ match: { text: 'foo\nbar\n' }, start: 0, end: 8 }],
      },
    })
    expect(
      parseGrepJsonContentLines([multiJson], {
        contextBreaks: false,
        onlyMatching: true,
      }),
    ).toEqual(['b.txt\x0010:foo', 'b.txt\x0011:bar'])

    // 3. Non-UTF-8 bytes base64 payload counts newlines at exact byte offsets
    const rawLine = Buffer.from([0xff, 0x61, 0x0a, 0x62, 0x63, 0x0a]).toString(
      'base64',
    )
    const rawMatch = Buffer.from('bc').toString('base64')
    const nonUtf8Json = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'latin.txt' },
        lines: { bytes: rawLine },
        line_number: 5,
        submatches: [{ match: { bytes: rawMatch }, start: 3, end: 5 }],
      },
    })
    expect(
      parseGrepJsonContentLines([nonUtf8Json], {
        contextBreaks: false,
        onlyMatching: true,
      }),
    ).toEqual(['latin.txt\x006:bc'])
  })

  test('#489: Grep input schema references glob, not nonexistent include', () => {
    const shape = (
      GrepTool.inputSchema as unknown as {
        shape: Record<string, { description?: string }>
      }
    ).shape
    const typeDesc = shape.type?.description ?? ''
    expect(typeDesc).toContain('More efficient than glob')
    expect(typeDesc).not.toContain('More efficient than include')
  })

  test('#514: leading ./ glob normalization and brace-aware comma splitting', () => {
    const dirRoot = {
      isDirectory: true,
      relativeOutput: true,
      spawnCwd: '/repo',
      canonical: '/repo',
      target: '.',
    }
    expect(normalizeLeadingDotSlashGlob('./**/*.ts', dirRoot)).toBe('/**/*.ts')
    expect(normalizeLeadingDotSlashGlob('././src/*.js', dirRoot)).toBe(
      '/src/*.js',
    )
    expect(normalizeLeadingDotSlashGlob('!./dist/**', dirRoot)).toBe(
      '!/dist/**',
    )
    expect(normalizeLeadingDotSlashGlob('**/*.ts', dirRoot)).toBe('**/*.ts')

    expect(splitGrepGlobPatterns('*.{ts,tsx},*.js')).toEqual([
      '*.{ts,tsx}',
      '*.js',
    ])
    expect(splitGrepGlobPatterns('./*.{ts,tsx}, ./src/*.mjs')).toEqual([
      './*.{ts,tsx}',
      './src/*.mjs',
    ])
  })

  test('#549: getRipgrepNoFollowAnyArgs emits --no-follow-any when embedded rg searches "."', () => {
    const expectedForDot =
      ripgrepCommand().mode === 'embedded' ? ['--no-follow-any'] : []
    expect(getRipgrepNoFollowAnyArgs({ target: '.' })).toEqual(expectedForDot)
    expect(getRipgrepNoFollowAnyArgs({ target: '/tmp/project' })).toEqual([])
  })

  test('#331: macOS container exclusions skip Containers on Desktop Code tab when searching above home, bypassed when explicitly requested or outside Desktop Code tab', () => {
    const home = '/Users/tester'
    // Outside Desktop Code tab (e.g. CLI), Grep/Glob does not skip Containers
    expect(
      getMacosContainerExclusionGlobs(home, home, [], 'macos', home, false),
    ).toEqual([])

    const fromHome = getMacosContainerExclusionGlobs(
      home,
      home,
      [],
      'macos',
      home,
      true,
    )
    expect(fromHome).toEqual([
      '!/Library/Containers',
      '!/Library/Group Containers',
    ])

    const fromLib = getMacosContainerExclusionGlobs(
      `${home}/Library`,
      `${home}/Library`,
      [],
      'macos',
      home,
      true,
    )
    expect(fromLib).toEqual(['!/Containers', '!/Group Containers'])

    // Explicit user glob targeting Containers bypasses exclusion
    expect(
      getMacosContainerExclusionGlobs(
        home,
        home,
        ['Library/Containers/**'],
        'macos',
        home,
        true,
      ),
    ).toEqual([])
    expect(
      getMacosContainerExclusionGlobs(
        home,
        home,
        ['**/Containers/*.plist'],
        'macos',
        home,
        true,
      ),
    ).toEqual([])
  })

  test('#92: Windows parallel glob walk concurrency and timeout notice', () => {
    expect(computeGlobWorkerConcurrency(6)).toBe(4)
    expect(computeGlobWorkerConcurrency(8)).toBe(6)
    expect(computeGlobWorkerConcurrency(4)).toBe(3)
    const winRoot = {
      isDirectory: true,
      lexical: 'C:\\project',
      canonical: 'C:\\project',
    }
    expect(
      shouldUseParallelWindowsGlobWalk(
        winRoot,
        computeGlobWorkerConcurrency(6),
        'windows',
      ),
    ).toBe(true)
    expect(
      shouldUseParallelWindowsGlobWalk(
        winRoot,
        computeGlobWorkerConcurrency(4),
        'windows',
      ),
    ).toBe(false)
    expect(
      shouldUseParallelWindowsGlobWalk(
        winRoot,
        computeGlobWorkerConcurrency(12),
        'macos',
      ),
    ).toBe(false)
    expect(GLOB_TIMED_OUT_NOTICE).toContain('time limit')
  })

  test('#223: Windows drive root detection and approved-open matching', () => {
    expect(isWindowsDriveRoot('Z:\\', 'windows')).toBe(true)
    expect(isWindowsDriveRoot('Z:/', 'windows')).toBe(true)
    expect(isWindowsDriveRoot('c:\\', 'windows')).toBe(true)
    expect(isWindowsDriveRoot('Z:\\sub', 'windows')).toBe(false)
    expect(isWindowsDriveRoot('/', 'windows')).toBe(false)

    expect(pathIsApproved(new Set(['Z:\\']), 'Z:/', 'windows')).toBe(true)
    expect(pathIsApproved(new Set(['Z:/']), 'Z:\\', 'windows')).toBe(true)
  })

  test('#268: chunked Read-deny filtering and compiled rule cache handle many files without stalling', async () => {
    const perms: ToolPermissionContext = {
      ...EMPTY_PERMS,
      alwaysDenyRules: {
        userSettings: ['Read(//tmp/secret/**)'],
      },
    }
    expect(
      readDenyPatternsNeedPerResultCheck(new Map([[null, ['secret/**']]])),
    ).toBe(false)
    expect(
      readDenyPatternsNeedPerResultCheck(
        new Map([[null, ['secret/[a-z]/**']]]),
      ),
    ).toBe(true)
    expect(pathNeedsReadDenyRecheck('/tmp/a/b.ts')).toBe(false)

    // Repeated matchingRuleForInput calls reuse cached compiled rule index
    const hit1 = matchingRuleForInput(
      '/tmp/secret/a.txt',
      perms,
      'read',
      'deny',
    )
    const hit2 = matchingRuleForInput(
      '/tmp/secret/b.txt',
      perms,
      'read',
      'deny',
    )
    const miss = matchingRuleForInput(
      '/tmp/public/c.txt',
      perms,
      'read',
      'deny',
    )
    expect(hit1?.ruleValue.toolName).toBe('Read')
    expect(hit2?.ruleValue.toolName).toBe('Read')
    expect(miss).toBeNull()

    // Chunked filter identifies denied paths across >1 batch without blocking
    const paths = [
      ...Array.from({ length: 150 }, (_, i) => `/tmp/public/file-${i}.ts`),
      '/tmp/secret/token.txt',
      '/tmp/secret/nested/key.pem',
    ]
    const denied = await filterReadDeniedPathsChunked(paths, perms, true)
    expect(denied.size).toBe(2)
    expect(denied.has('/tmp/secret/token.txt')).toBe(true)
    expect(denied.has('/tmp/secret/nested/key.pem')).toBe(true)
  })
})

describe('Wave 2A (2.1.332–2.1.334): WebSearch, WebFetch, Artifact Quickstart & Asset Upload', () => {
  test('#76: WebSearch strips empty domain arrays and deduplicates repeated domains', () => {
    expect(
      coerceWebSearchInput({
        query: 'bun test',
        allowed_domains: [],
      }),
    ).toEqual({
      input: { query: 'bun test' },
      shapeClass: 'allowed_domains_empty',
    })

    expect(
      coerceWebSearchInput({
        query: 'bun test',
        blocked_domains: ['a.com', 'b.com', 'a.com'],
      }),
    ).toEqual({
      input: { query: 'bun test', blocked_domains: ['a.com', 'b.com'] },
      shapeClass: 'blocked_domains_repeated',
    })

    expect(
      coerceWebSearchInput({
        query: 'bun test',
        allowed_domains: ['docs.bun.sh'],
      }),
    ).toBeNull()

    const schemaEmpty = makeToolSchema({
      allowedDomains: [],
      blockedDomains: [],
    })
    expect('allowed_domains' in schemaEmpty).toBe(false)
    expect('blocked_domains' in schemaEmpty).toBe(false)

    const schemaDedup = makeToolSchema({
      allowedDomains: ['example.com', 'example.com', 'anthropic.com'],
    })
    expect(schemaDedup.allowed_domains).toEqual([
      'example.com',
      'anthropic.com',
    ])
  })

  test('#505: WebFetch unwraps AggregateError messages and handles uppercase TEXT/HTML', async () => {
    const agg = new AggregateError(
      [
        new Error('connect ECONNREFUSED ::1:443'),
        new Error('connect ECONNREFUSED 127.0.0.1:443'),
      ],
      '',
    )
    expect(
      formatWebFetchAxiosErrorMessage({
        message: '',
        cause: agg,
        code: 'ECONNREFUSED',
      }),
    ).toBe('connect ECONNREFUSED ::1:443; connect ECONNREFUSED 127.0.0.1:443')

    expect(
      formatWebFetchAxiosErrorMessage({
        message: '',
        code: 'ETIMEDOUT',
      }),
    ).toBe('ETIMEDOUT')

    expect(formatWebFetchAxiosErrorMessage({ message: '' })).toBe(
      'Connection failed',
    )

    const utilsSrc = await Bun.file('src/tools/WebFetchTool/utils.ts').text()
    expect(utilsSrc).toContain(
      "contentType.toLowerCase().includes('text/html')",
    )
  })

  test('#54: Long moved/migrated design-system README preserves its list of files to load', () => {
    const longProse = 'Design rationale paragraph.\n'.repeat(600) // >16,000 chars
    const movedSection = [
      '## Moved to Claude',
      'This system was migrated from standalone Claude Design.',
      '- **Design canvas:** load `tokens.json`, `styles.css`, `components/Button/README.md`',
      '- **Slides deck:** load `tokens.json`, `slides-theme.css`',
      '- For each component, read its README before using it.',
      '- The map of every file is in `manifest.json`.',
    ].join('\n')
    const fullReadme = `# Acme DS\n\n${longProse}\n${movedSection}\n`

    const clipped = clipDesignSystemGuideReadme(fullReadme, 'project/README.md')
    expect(clipped.clipped).toBe(true)
    expect(clipped.text.length).toBeLessThanOrEqual(12_000)
    expect(clipped.text).toContain('## Moved to Claude')
    expect(clipped.text).toContain('- **Design canvas:**')
    expect(clipped.text).toContain('- **Slides deck:**')
    expect(clipped.text).toContain('- For each component, ')
    expect(clipped.text).toContain('- The map of every file')
  })

  test('#266 & #440: Quickstart stops re-asking after user answered or turned off org default design system', () => {
    const rows = [
      {
        title: 'Org DS',
        url: 'https://claude.ai/code/artifact/11111111-1111-1111-1111-111111111111',
        rel: 'shared',
      },
    ]

    // #266: no default set -> includes ALREADY_ANSWERED_QUESTIONS_CLAUSE
    const noDefault = pickDefaultDesignSystem(rows, false, false)
    expect(noDefault.url).toBeUndefined()
    if (noDefault.url === undefined) {
      expect(noDefault.why).toContain(ALREADY_ANSWERED_QUESTIONS_CLAUSE)
    }

    // #440: user_none === true -> USER_NONE_DEFAULT_WHY (do not ask which DS to use)
    const userNone = pickDefaultDesignSystem(rows, false, true)
    expect(userNone.url).toBeUndefined()
    if (userNone.url === undefined) {
      expect(userNone.why).toBe(USER_NONE_DEFAULT_WHY)
    }

    // Quickstart result renders both ask_first note (#266), user_none (#440), and unavailable reason
    const rendered = formatQuickstartResult({
      quickstart: {
        intent: 'slides',
        ask_first: true,
        match: {
          title: 'Slides',
          type_url:
            'https://claude.ai/code/artifact/22222222-2222-2222-2222-222222222222',
          tier: 'core',
        },
        design_systems: {
          type: 'Design System',
          scope: 'all',
          user_none: true,
          instances: rows,
        },
        design_system: {
          unavailable: USER_NONE_DEFAULT_WHY,
        },
      },
    })
    expect(rendered).toContain(QUICKSTART_ASK_FIRST_NOTE)
    expect(rendered).toContain(
      'This user has chosen to have no default for this type.',
    )
    expect(rendered).toContain(USER_NONE_DEFAULT_WHY)
  })

  test('#313: Artifact asset upload limit is raised to 32 MiB (SVG stays 2 MiB)', () => {
    expect(ASSET_UPLOAD_MAX_BYTES).toBe(32 * 1024 * 1024)
    expect(ASSET_SVG_UPLOAD_MAX_BYTES).toBe(2 * 1024 * 1024)
    expect(assetUploadByteLimit('image/png')).toBe(33_554_432)
    expect(assetUploadByteLimit('application/pdf')).toBe(33_554_432)
    expect(assetUploadByteLimit('image/svg+xml')).toBe(2_097_152)
  })
})
