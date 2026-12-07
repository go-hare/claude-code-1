import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { ACCESS_COMMAND_FLAG } from 'src/commands/access/index.js'
import {
  getLifeSciencesProgramSection,
  parseMemberProgramsResponse,
} from 'src/commands/access/access.js'
import {
  DESKTOP_UNSUPPORTED_PLATFORM_ERROR,
  isDesktopSupportedPlatform,
  isLinuxDesktopEnvironment,
} from 'src/commands/desktop/index.js'
import {
  appendToClaudeMd,
  isValidUtf8Buffer,
} from 'src/commands/import/scanner.js'
import { pathToSafeFileUrl } from 'src/commands/insights.js'
import { expandHomePath } from 'src/commands/setup-vertex/vertexVerify.js'
import { setProgramUseCaseChoices } from 'src/commands/use-case/useCaseStore.js'
import {
  DESKTOP_TRANSCRIPT_SAVING_OFF_ERROR,
  formatDesktopHandoffFinalMessage,
  formatDesktopSignInError,
} from 'src/components/DesktopHandoff.js'
import {
  EXTERNAL_ORG_DB_UNREACHABLE_SUFFIX,
  formatArtifactDbError,
} from 'src/services/artifactAutoReact/artifactDb.js'
import {
  describeArtifactAudience,
  formatArtifactLoginError,
  formatArtifactPublishConfirmation,
} from 'src/services/artifactAutoReact/artifactPolicyMessages.js'
import {
  reconstructArtifactStateFromTranscript,
  restoreArtifactStateOnResume,
  serializeArtifactReadVersionsForCompact,
  serializePathPinsForCompact,
} from 'src/services/artifactAutoReact/conversationBoundary.js'
import {
  encodeReadDbDocPath,
  hasLeadingDashCollectionSegment,
  READ_DB_DASH_COLLECTION_ERROR,
  saveReadDbDocumentsToOutDir,
} from 'src/services/artifactAutoReact/dbSave.js'
import { un } from 'src/services/artifactAutoReact/store.js'
import {
  reconcilePassesLastSeenByOrg,
  toSafeNonNegativeInt,
} from 'src/services/api/referral.js'
import { formatArtifactPublishVisibilityNote } from 'src/tools/ArtifactTool/mapToolResultSentences.js'
import {
  DEFAULT_BUILTIN_ARTIFACT_STYLE,
  prepareHtmlForRepublish,
  unwrapPublishedHtmlSkeleton,
  wrapPublishedHtmlSkeleton,
} from 'src/tools/ArtifactTool/skeletonUnwrap.js'
import { TaskUpdateTool } from 'src/tools/TaskUpdateTool/TaskUpdateTool.js'
import {
  checkDomainSafety,
  DEFAULT_WEBFETCH_SILENCE_MS,
  getWebFetchSilenceMs,
} from 'src/tools/WebFetchTool/utils.js'
import { formatChromeNativeHostWrapperScript } from 'src/utils/claudeInChrome/setup.js'
import { recheckAccessibilityWithRunLoopDrain } from 'src/utils/computerUse/drainRunLoop.js'
import {
  formatDwellRefusalMessage,
  NOTIFICATION_CENTER_BUNDLE_ID,
  remapShortcutChordWithLayout,
  verifyWindowAtPressPoint,
} from 'src/utils/computerUse/macosSafety.js'
import {
  buildLinuxDesktopEnv,
  getDeepLinkLaunchSpec,
  getDesktopIgnoredLaunchFlags,
  LINUX_DESKTOP_EXTRA_PATH,
} from 'src/utils/desktopDeepLink.js'
import { asImageFilePath } from 'src/utils/imagePaste.js'
import { createTask, resetTaskList } from 'src/utils/tasks.js'
import { Cursor } from '@anthropic/ink'
import {
  executeOperatorTextObj,
  type OperatorContext,
} from 'src/vim/operators.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
  delete process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS
  setProgramUseCaseChoices([])
})

describe('Wave 1D: Standalone Tools & Commands (2.1.335–2.1.337)', () => {
  test('#6 & #350 Linux desktop support, xdg-open + snap/Nix PATH, ignored flags & transcript-off copy', () => {
    expect(
      isLinuxDesktopEnvironment({
        env: { DISPLAY: ':0' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(true)
    expect(
      isLinuxDesktopEnvironment({
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(true)
    // Rejects WSL, Docker/container, SSH, and headless Linux
    expect(
      isLinuxDesktopEnvironment({
        env: { DISPLAY: ':0', WSL_DISTRO_NAME: 'Ubuntu' },
        isWsl: true,
        isContainer: false,
      }),
    ).toBe(false)
    expect(
      isLinuxDesktopEnvironment({
        env: { DISPLAY: ':0' },
        isWsl: false,
        isContainer: true,
      }),
    ).toBe(false)
    expect(
      isLinuxDesktopEnvironment({
        env: { DISPLAY: ':0', SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(false)
    expect(
      isLinuxDesktopEnvironment({
        env: {},
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(false)

    expect(
      isDesktopSupportedPlatform('linux', 'x64', {
        env: { DISPLAY: ':0' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(true)
    expect(DESKTOP_UNSUPPORTED_PLATFORM_ERROR).toContain(
      'Linux desktop (not WSL, Docker, or SSH)',
    )

    const linuxEnv = buildLinuxDesktopEnv({ PATH: '/usr/bin' })
    expect(linuxEnv.PATH).toContain('/snap/bin')
    expect(linuxEnv.PATH).toContain('/run/current-system/sw/bin')
    expect(LINUX_DESKTOP_EXTRA_PATH).toContain(
      '/run/current-system/profile/bin',
    )

    const spec = getDeepLinkLaunchSpec(
      'claude://resume?session=abc',
      'linux',
      false,
    )
    expect(spec?.command).toBe('xdg-open')
    expect(spec?.args).toEqual(['claude://resume?session=abc'])

    const ignored = getDesktopIgnoredLaunchFlags([
      '--effort=high',
      '--add-dir',
      '/tmp',
      '--bare',
      '--effort',
      'low',
      '--unknown-flag',
    ])
    expect(ignored).toEqual(['--effort', '--add-dir', '--bare'])
    expect(DESKTOP_TRANSCRIPT_SAVING_OFF_ERROR).toBe(
      'Transcript saving is off, so this session stays here. Run /export to keep a copy.',
    )
    expect(
      formatDesktopHandoffFinalMessage(
        'Opening this session in Claude Desktop',
        ignored,
      ),
    ).toContain(
      "Claude Desktop won't use these launch flags: --effort, --add-dir, --bare",
    )
  })

  test('#12 /access uses tengu_rustling_rainbow, validates ?programs=1 payload, and renders Life Sciences section', () => {
    expect(ACCESS_COMMAND_FLAG).toBe('tengu_rustling_rainbow')
    const valid = parseMemberProgramsResponse({
      member_programs: [
        {
          name: 'Cyber Verification Program',
          lines: [
            { text: 'Active\nmembership', variant: 'neutral' },
            { text: 'Details', variant: 'unknown_variant' },
          ],
        },
      ],
    })
    expect(valid).toEqual([
      {
        name: 'Cyber Verification Program',
        lines: [
          { text: 'Active membership', variant: 'neutral' },
          { text: 'Details', variant: 'neutral' },
        ],
      },
    ])
    // Rejects >4 sections
    expect(
      parseMemberProgramsResponse({
        member_programs: Array.from({ length: 5 }, (_, i) => ({
          name: `P${i}`,
          lines: [{ text: 'ok', variant: 'neutral' }],
        })),
      }),
    ).toBeNull()

    setProgramUseCaseChoices(
      [
        { id: 'genomics', name: 'Genomics' },
        { id: 'proteomics', name: 'Proteomics' },
      ],
      'per_grant',
    )
    const ls = getLifeSciencesProgramSection()
    expect(ls?.name).toBe('Life Sciences Verification Program')
    expect(ls?.lines[0]?.text).toBe('Use cases apply automatically')
  })

  test('#19 TaskUpdateTool reports missing dependency peer without pushing blocks/blockedBy', async () => {
    const listId = `wave337-task-${Date.now()}`
    await resetTaskList(listId)
    const prevEnv = process.env.CLAUDE_CODE_TASK_LIST_ID
    process.env.CLAUDE_CODE_TASK_LIST_ID = listId
    try {
      const t1 = await createTask(listId, {
        subject: 'Task 1',
        description: 'first',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      })
      const t2 = await createTask(listId, {
        subject: 'Task 2',
        description: 'second',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      })

      const resMissing = await TaskUpdateTool.call(
        { taskId: t1, addBlocks: ['99999'] },
        {} as never,
      )
      expect(resMissing.data.success).toBe(true)
      expect(resMissing.data.updatedFields).not.toContain('blocks')
      expect(resMissing.data.error).toContain('#99999')
      expect(resMissing.data.error).toContain('one of the tasks is missing')

      const mapped = TaskUpdateTool.mapToolResultToToolResultBlockParam(
        resMissing.data,
        'tu-1',
      )
      expect(String(mapped.content)).toContain(`Updated task #${t1}`)
      expect(String(mapped.content)).toContain(
        `No dependency added between #${t1} and #99999`,
      )

      const resValid = await TaskUpdateTool.call(
        { taskId: t1, addBlocks: [t2] },
        {} as never,
      )
      expect(resValid.data.updatedFields).toContain('blocks')
      expect(resValid.data.error).toBeUndefined()
    } finally {
      if (prevEnv === undefined) delete process.env.CLAUDE_CODE_TASK_LIST_ID
      else process.env.CLAUDE_CODE_TASK_LIST_ID = prevEnv
    }
  })

  test('#28 Chrome native host .bat emits chcp.com 65001 only for non-ASCII Windows paths', () => {
    const ascii = formatChromeNativeHostWrapperScript(
      ['C:\\Users\\Alice\\claude.exe', '--chrome-native-host'],
      'windows',
    )
    expect(ascii).not.toContain('chcp.com')
    expect(ascii).toStartWith('@echo off\n')

    const nonAscii = formatChromeNativeHostWrapperScript(
      ['C:\\Users\\用户\\claude.exe', '--chrome-native-host'],
      'windows',
    )
    expect(nonAscii).toContain(
      '@echo off\r\n"%SystemRoot%\\System32\\chcp.com" 65001 <nul >nul\r\n',
    )
  })

  test('#29 /insights pathToSafeFileUrl handles spaces, Windows drive letters, and rejects UNC', () => {
    expect(pathToSafeFileUrl('/tmp/My Reports/insights report.html')).toBe(
      'file:///tmp/My%20Reports/insights%20report.html',
    )
    expect(pathToSafeFileUrl('C:\\Users\\My User\\report.html')).toBe(
      'file:///C:/Users/My%20User/report.html',
    )
    expect(pathToSafeFileUrl('\\\\server\\share\\report.html')).toBeNull()
    expect(pathToSafeFileUrl('//evil.com/report.html')).toBeNull()
  })

  test('#30 /setup-vertex expandHomePath expands ~\\ on Windows', () => {
    expect(expandHomePath('~\\keys\\key.json', 'win32')).toBe(
      join(homedir(), 'keys\\key.json'),
    )
    expect(expandHomePath('~/keys/key.json', 'darwin')).toBe(
      join(homedir(), 'keys/key.json'),
    )
    expect(expandHomePath('~')).toBe(homedir())
  })

  test('#32 /import preserves non-UTF-8 CLAUDE.md and guards with imported-from marker', async () => {
    const dir = makeTempDir('import-utf8-')
    const claudeMd = join(dir, 'CLAUDE.md')
    const sourceMd = join(dir, 'AGENTS.md')
    writeFileSync(sourceMd, '# Imported rules\n', 'utf8')

    // UTF-16 LE BOM file must NOT be overwritten or destroyed
    const utf16Bytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Hello UTF16', 'utf16le'),
    ])
    writeFileSync(claudeMd, utf16Bytes)
    expect(isValidUtf8Buffer(utf16Bytes)).toBe(false)

    const nonUtf8Res = await appendToClaudeMd({
      sourcePath: sourceMd,
      target: claudeMd,
      root: dir,
      sourceMarker: 'codex:AGENTS.md',
      content: '# Imported rules',
      dryRun: false,
    })
    expect(nonUtf8Res).toEqual({
      skipped:
        'CLAUDE.md: not saved as UTF-8, so it was left unchanged — save it as UTF-8 and import again',
    })
    expect(Buffer.compare(readFileSync(claudeMd), utf16Bytes)).toBe(0)

    // Valid UTF-8 file appends once and skips on repeat because of marker
    writeFileSync(claudeMd, '# Existing\n', 'utf8')
    const first = await appendToClaudeMd({
      sourcePath: sourceMd,
      target: claudeMd,
      root: dir,
      sourceMarker: 'codex:AGENTS.md',
      content: '# Imported rules',
      dryRun: false,
    })
    expect(typeof first).toBe('string')
    const after = readFileSync(claudeMd, 'utf8')
    expect(after).toContain('# Existing')
    expect(after).toContain('<!-- imported-from: codex:AGENTS.md -->')
    expect(after).toContain('# Imported rules')

    const second = await appendToClaudeMd({
      sourcePath: sourceMd,
      target: claudeMd,
      root: dir,
      sourceMarker: 'codex:AGENTS.md',
      content: '# Imported rules',
      dryRun: false,
    })
    expect(second).toEqual({
      skipped: 'CLAUDE.md: already imported (marker present; not re-synced)',
    })
  })

  test("#33 imagePaste unescapes POSIX single-quoted apostrophes ('\\'' and '\"'\"')", () => {
    expect(asImageFilePath("'/tmp/Bob'\\''s screenshot.png'")).toBe(
      "/tmp/Bob's screenshot.png",
    )
    expect(asImageFilePath("'/tmp/Bob'\"'\"'s photo.jpg'")).toBe(
      "/tmp/Bob's photo.jpg",
    )
  })

  test('#174 vim ciw/ciW on empty prompt enters insert at 0 and records dot-repeat', () => {
    let insertedAt: number | null = null
    let recorded: unknown = null
    const readInsertedAt = (): number | null => insertedAt
    const makeCtx = (text: string): OperatorContext => ({
      text,
      cursor: Cursor.fromText(text, 80, 0),
      setText: () => {},
      setOffset: () => {},
      getRegister: () => '',
      getRegisterIsLinewise: () => false,
      setRegister: () => {},
      enterInsert: offset => {
        insertedAt = offset
      },
      recordChange: change => {
        recorded = change
      },
      getLastFind: () => null,
      setLastFind: () => {},
    })

    executeOperatorTextObj('change', 'inner', 'w', 1, makeCtx(''))
    expect(readInsertedAt()).toBe(0)
    expect(recorded).toEqual({
      type: 'operatorTextObj',
      op: 'change',
      objType: 'w',
      scope: 'inner',
      count: 1,
    })

    // diw / c2iw stay no-op on empty text
    insertedAt = null
    recorded = null
    executeOperatorTextObj('delete', 'inner', 'w', 1, makeCtx(''))
    expect(insertedAt).toBeNull()
    executeOperatorTextObj('change', 'inner', 'w', 2, makeCtx(''))
    expect(insertedAt).toBeNull()
  })

  test('#183 referral passesLastSeenByOrg reconciliation resets only on refresh', () => {
    expect(toSafeNonNegativeInt(3)).toBe(3)
    expect(toSafeNonNegativeInt(0)).toBe(0)
    expect(toSafeNonNegativeInt(-1)).toBeNull()
    expect(toSafeNonNegativeInt(1.5)).toBeNull()

    const initial = {
      passesUpsellSeenCount: 3,
      hasVisitedPasses: true,
      passesLastSeenRemaining: 0,
      passesEligibilityCache: {
        'org-1': {
          eligible: true,
          remaining_passes: 0,
          limit: 3,
          timestamp: 1,
        },
      },
      passesLastSeenByOrg: {
        'org-1': { remaining: 0, limit: 3 },
      },
    } as never
    // No change -> returns exact same reference
    expect(reconcilePassesLastSeenByOrg(initial, 'org-1')).toBe(initial)

    // Refreshed to 5 passes -> resets seen count & hasVisitedPasses
    const refreshed = reconcilePassesLastSeenByOrg(
      {
        ...(initial as Record<string, unknown>),
        passesEligibilityCache: {
          'org-1': {
            eligible: true,
            remaining_passes: 5,
            limit: 5,
            timestamp: 2,
          },
        },
      } as never,
      'org-1',
    ) as Record<string, unknown>
    expect(refreshed.passesUpsellSeenCount).toBe(0)
    expect(refreshed.hasVisitedPasses).toBe(false)
    expect(refreshed.passesLastSeenByOrg).toEqual({
      'org-1': { remaining: 5, limit: 5 },
    })
  })

  test('#210 & #147 WebFetch silence defaults to 30_000 (0 disables, negative -> 30_000) and domain safety rejects proxy HTML', async () => {
    delete process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS
    expect(getWebFetchSilenceMs()).toBe(DEFAULT_WEBFETCH_SILENCE_MS)
    expect(DEFAULT_WEBFETCH_SILENCE_MS).toBe(30_000)

    process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '0'
    expect(getWebFetchSilenceMs()).toBe(0)

    process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '-500'
    expect(getWebFetchSilenceMs()).toBe(30_000)

    process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = 'abc'
    expect(getWebFetchSilenceMs()).toBe(30_000)

    process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '200'
    expect(getWebFetchSilenceMs()).toBe(1000)

    // #147 cache hit returns allowed immediately
    const cache = new Map<string, boolean>([['cached.example.com', true]])
    const cachedRes = await checkDomainSafety(
      'cached.example.com',
      cache,
      new AbortController().signal,
    )
    expect(cachedRes).toEqual({ status: 'allowed' })
  })
})

describe('Wave 1D: ArtifactTool & artifactAutoReact (2.1.335–2.1.337)', () => {
  test('#22 external-org shared artifact DB not_found/whoami_not_found appends product-design explanation', () => {
    const msg = formatArtifactDbError('not_found', 'read', {
      path: 'items',
      external: true,
      serverReason: 'whoami_not_found',
    })
    expect(msg).toContain(EXTERNAL_ORG_DB_UNREACHABLE_SUFFIX)
    expect(msg).toContain('belongs to another organization')

    const ownOrg = formatArtifactDbError('not_found', 'read', {
      path: 'items',
      external: false,
    })
    expect(ownOrg).not.toContain('belongs to another organization')
  })

  test('#23 skeletonUnwrap unwraps unmodified built-in wrapper but preserves edited <style> or <body> attributes', () => {
    const wrapped = wrapPublishedHtmlSkeleton('<main>Hello</main>', {
      lang: 'en',
      cover: true,
    })
    const unwrapped = unwrapPublishedHtmlSkeleton(wrapped)
    expect(unwrapped.unwrapped).toBe(true)
    expect(unwrapped.body).toBe('<main>Hello</main>')
    expect(unwrapped.lang).toBe('en')
    expect(unwrapped.cover).toBe(true)

    // Edited <style> MUST NOT be unwrapped/dropped
    const editedStyle = wrapped.replace(
      DEFAULT_BUILTIN_ARTIFACT_STYLE,
      `${DEFAULT_BUILTIN_ARTIFACT_STYLE} body{background:#111}`,
    )
    const styleRes = prepareHtmlForRepublish(editedStyle)
    expect(styleRes.unwrapped).toBe(false)
    expect(styleRes.preservedEditsReason).toBe('edited_style')
    expect(styleRes.body).toContain('background:#111')

    // Edited <body> attributes MUST NOT be unwrapped/dropped
    const editedBody = wrapped.replace('<body>', '<body class="dark-theme">')
    const bodyRes = prepareHtmlForRepublish(editedBody)
    expect(bodyRes.unwrapped).toBe(false)
    expect(bodyRes.preservedEditsReason).toBe('edited_body_attrs')
    expect(bodyRes.body).toContain('class="dark-theme"')
  })

  test('#51 compaction carry + post-compaction resume reconstruction preserves artifactReadVersions and pathPins', () => {
    const sha = 'a'.repeat(64)
    const store = un()
    store.pathPins.clear()
    store.pathPins.set(
      'design-sys-1',
      new Map([
        ['index.html', { sha256: sha, ver: 'v3', seq: 7, via: 'read' }],
      ]),
    )

    const carriedVersions = serializeArtifactReadVersionsForCompact({
      artifactReadVersions: { 'design-sys-1': 'v3', unobserved: 'v1' },
      artifactReadObservers: { 'design-sys-1': { main: '' } },
    })
    expect(carriedVersions).toEqual([{ slug: 'design-sys-1', ver: 'v3' }])

    const carriedHashes = serializePathPinsForCompact(store.pathPins)
    expect(carriedHashes).toEqual([
      { slug: 'design-sys-1', ver: 'v3', files: { 'index.html': sha } },
    ])

    const transcript = [
      {
        type: 'system',
        subtype: 'compact_boundary',
        compactMetadata: {
          preCompactArtifactReadVersions: carriedVersions,
          preCompactArtifactPathHashes: carriedHashes,
        },
      },
      {
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'Summary' },
      },
    ]

    const reconstructed = reconstructArtifactStateFromTranscript(transcript)
    expect(reconstructed.artifactReadVersions['design-sys-1']).toBe('v3')
    expect(
      reconstructed.pathPins.get('design-sys-1')?.get('index.html')?.sha256,
    ).toBe(sha)

    const restored = restoreArtifactStateOnResume(transcript)
    expect(restored.artifactReadVersions['design-sys-1']).toBe('v3')
    expect(restored.artifactReadObservers['design-sys-1']).toEqual({ main: '' })
    expect(un().pathPins.get('design-sys-1')?.get('index.html')?.sha256).toBe(
      sha,
    )
  })

  test('#148 read_db out_dir encodes -/+ doc IDs, refuses leading-dash collections, and yields across batches', async () => {
    expect(hasLeadingDashCollectionSegment('-secrets')).toBe(true)
    expect(hasLeadingDashCollectionSegment('org/-hidden')).toBe(true)
    expect(hasLeadingDashCollectionSegment('org/items')).toBe(false)
    expect(READ_DB_DASH_COLLECTION_ERROR).toContain('starts with "-"')
    expect(encodeReadDbDocPath('/tmp/out', '-flag')).toEndWith('%2Dflag.json')
    expect(encodeReadDbDocPath('/tmp/out', '+plus')).toEndWith('%2Bplus.json')

    const docs = Array.from({ length: 40 }, (_, i) => ({
      id: `doc-${i}`,
      content: `{"i":${i}}`,
    }))
    const res = await saveReadDbDocumentsToOutDir({
      outDir: '/tmp/out',
      docs,
      yieldEvery: 16,
      writeOne: async (outDir, fileName) => ({
        status: 'written',
        filePath: join(outDir, fileName),
      }),
    })
    expect(res.savedFiles).toHaveLength(40)
    expect(res.yields).toBe(2)
  })

  test('#313 & #357 shared_live visibility never claims private and gateway login error never advises unsetting gateway token', () => {
    expect(
      describeArtifactAudience({ mode: 'owner', isSharedLive: true }),
    ).not.toContain('private')
    expect(
      formatArtifactPublishVisibilityNote('owner', undefined, {
        isSharedLive: true,
      }),
    ).toContain('do not call it private')

    const confirmShared = formatArtifactPublishConfirmation({
      isUpdate: true,
      title: 'Team Roadmap',
      share: { mode: 'org', isSharedLive: true, title: 'Team Roadmap' },
    })
    expect(confirmShared.isPrivate).toBe(false)
    expect(confirmShared.audienceNote).toBe('shared with your organization')

    const gwErr = formatArtifactLoginError({
      provider: 'gateway',
      env: {
        ANTHROPIC_AUTH_TOKEN: 'gw-secret',
        ANTHROPIC_API_KEY: 'gw-key',
      },
    })
    expect(gwErr).toContain('Do not unset your gateway credentials')
    expect(gwErr).not.toContain('unset it')

    const desktopGwErr = formatDesktopSignInError({
      provider: 'firstParty',
      env: {
        CLAUDE_CODE_USE_GATEWAY: '1',
        ANTHROPIC_AUTH_TOKEN: 'gw-secret',
      },
    })
    expect(desktopGwErr).not.toContain('ANTHROPIC_AUTH_TOKEN is set')
    expect(desktopGwErr).toContain('Cloud gateway')
  })
})

describe('Wave 1D: macOS Computer Use Helpers (#58, #74, #212, #358)', () => {
  test('#58 recheckAccessibilityWithRunLoopDrain drains CFRunLoop until AXIsProcessTrusted flips true', () => {
    let drains = 0
    const ok = recheckAccessibilityWithRunLoopDrain(10, {
      tcc: {
        checkAccessibility: () => drains >= 3,
      },
      _drainMainRunLoop: () => {
        drains++
      },
    })
    expect(ok).toBe(true)
    expect(drains).toBe(3)
  })

  test('#74 & #212 Dwell refusal copy and windowNumberAtPoint notificationcenterui / waiting-session guards', async () => {
    expect(formatDwellRefusalMessage('dwell_active')).toContain(
      'Always Dwell in panels',
    )
    expect(formatDwellRefusalMessage('timeout')).toContain(
      'macOS did not say whether Dwell',
    )

    const notifDecision = await verifyWindowAtPressPoint(
      { x: 100, y: 20 },
      {
        windowNumberAtPoint: () => 42,
        windowOwner: async () => ({
          bundleId: NOTIFICATION_CENTER_BUNDLE_ID,
          displayName: 'Notification Center',
        }),
        getAllowedApps: () => [],
      },
    )
    expect(notifDecision.allowed).toBe(false)
    if (!notifDecision.allowed) {
      expect(notifDecision.telemetryReason).toBe('refused_notification')
    }

    const waitingDecision = await verifyWindowAtPressPoint(
      { x: 200, y: 200 },
      {
        windowNumberAtPoint: () => 77,
        windowOwner: async () => ({
          bundleId: 'com.apple.Terminal',
          displayName: 'Terminal',
        }),
        getAllowedApps: () => [
          {
            bundleId: 'com.apple.Terminal',
            displayName: 'Terminal',
            tier: 'click',
          },
        ],
        findWaitingSession: async () => ({
          pid: 1234,
          status: 'waiting',
          name: 'my-session',
        }),
      },
    )
    expect(waitingDecision.allowed).toBe(false)
    if (!waitingDecision.allowed) {
      expect(waitingDecision.telemetryReason).toBe('refused_session_waits')
      expect(waitingDecision.message).toContain(
        'The Claude Code session "my-session" on this computer is waiting',
      )
    }
  })

  test('#358 remapShortcutChordWithLayout maps Command+V on Cyrillic layout to physical key instead of keycode 0', () => {
    const alone = new Array<number>(128).fill(0)
    const withShift = new Array<number>(128).fill(0)
    const withCommand = new Array<number>(128).fill(0)
    // Simulate Russian layout: physical key 9 produces Cyrillic 'м' (0x043c) alone,
    // and ASCII 'v' (0x76) when Command is held.
    alone[9] = 0x043c
    withCommand[9] = 'v'.charCodeAt(0)

    const remapped = remapShortcutChordWithLayout(['command', 'v'], {
      alone,
      withShift,
      withCommand,
    })
    expect(remapped).toEqual(['command', 'м'])

    expect(() =>
      remapShortcutChordWithLayout(['command', 'z'], {
        alone,
        withShift,
        withCommand,
      }),
    ).toThrow('this keyboard layout has no key for "z" in a shortcut.')
  })
})
