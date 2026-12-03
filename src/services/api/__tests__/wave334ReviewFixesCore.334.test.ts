import { APIError } from '@anthropic-ai/sdk/error'
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  clearPendingDiagnosticsForFile,
  getPendingDiagnosticCount,
  registerPendingLSPDiagnostic,
  resetAllLSPDiagnosticState,
} from 'src/services/lsp/LSPDiagnosticRegistry.js'
import { registerLSPNotificationHandlers } from 'src/services/lsp/passiveFeedback.js'
import {
  createSimpleLinuxDirWatcher,
  disposeBashEditDiffSnapshot,
  reattachRecreatedLinuxDirWatch,
} from 'src/tools/BashTool/bashEditDiff.js'
import { probeNonTextReadNotice } from 'src/tools/FileReadTool/FileReadTool.js'
import {
  checkMacOsMenuBarAction,
  createCliExecutor,
  isFrontmostAppFullTier,
  parseMacOsMenuBarProbeWord,
  resolveMacOsMenuBarOwnerPid,
  SYSTEM_MENU_BAR_BUNDLE_ID,
} from 'src/utils/computerUse/executor.js'
import {
  applySafeConfigEnvironmentVariablesForAcpSession,
  clearFrozenStartupEnvForTests,
  getFilteredSettingsEnv,
} from 'src/utils/managedEnv.js'
import { runWithNewHostSession } from 'src/utils/sessionHost.js'
import {
  LinuxSandboxPidTracker,
  runSandboxedPostCommandCleanup,
} from 'src/utils/sandbox/adapter/gitDirGuard.js'
import {
  setPendingThinkingStripped,
  takePendingThinkingStripped,
  thinkingStrippedAttachment,
} from 'src/utils/thinking.js'
import {
  clearRejectedMediaBlocksForTests,
  createApiErrorAdapter,
  isRejectedMediaBlock,
} from '../claude/apiErrorAdaptation.js'
import type {
  ApiRequestAdaptationState,
  NormalizedApiMessage,
  Options,
} from '../claude/types.js'
import {
  clearReplayedThinkingAcceptedByHost,
  ReplayedThinkingProbe,
} from '../withRetry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeApiError(
  status: number,
  message: string,
  errorBody?: Record<string, unknown>,
): APIError {
  const err = new APIError(
    status,
    errorBody ?? {
      type: 'error',
      error: { type: 'invalid_request_error', message },
    },
    message,
    new Headers(),
  )
  return err
}

function makeBaseAdapterState(
  messagesForAPI: NormalizedApiMessage[],
): ApiRequestAdaptationState {
  return {
    betas: [],
    messagesForAPI,
    midConvFallback: null,
    system: [],
    effort: undefined,
    effortLevelForTranscript: undefined,
    lastRequestBetas: [],
    lastRequestBedrockBetas: [],
    strippedBedrockBetas: new Set<string>(),
    lastSentThinkingDisplay: undefined,
    lastSentBindingControls: false,
    lastSentTokenCount: false,
    lastBindingControlsOnThirdParty: false,
    prefixLockStripAttempt: 0,
    lastSentClearToolUses: false,
    clearToolUsesDisabledForRequest: false,
    pendingMediaCap: undefined,
    context1mBetaRetryPhase: 'idle',
    toolSchemaResolver: {
      resolve: () => undefined,
    } as unknown as ApiRequestAdaptationState['toolSchemaResolver'],
    lastSentToolSchemas: undefined,
    targetedMediaStripCounts: new Map(),
    loggedEffortClamp: false,
    serverClassifierRequest: undefined,
  }
}

function makeAdapterOptions(overrides: Partial<Options> = {}): Options {
  return {
    model: 'claude-sonnet-4-6',
    querySource: 'repl_main_thread',
    ...overrides,
  } as Options
}

const savedEnvKeys = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_IS_COWORK',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
] as const

let envSnapshot: Record<string, string | undefined> = {}

function saveEnv(): void {
  envSnapshot = {}
  for (const key of savedEnvKeys) {
    envSnapshot[key] = process.env[key]
  }
}

function restoreEnv(): void {
  for (const key of savedEnvKeys) {
    if (envSnapshot[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = envSnapshot[key]
    }
  }
  clearFrozenStartupEnvForTests()
}

afterEach(() => {
  restoreEnv()
  clearRejectedMediaBlocksForTests()
  clearReplayedThinkingAcceptedByHost()
  takePendingThinkingStripped()
  resetAllLSPDiagnosticState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 334 Review Fixes Core (7 P1 + 2 P2)', () => {
  // ── P1 #1: macOS Computer Use menu bar check ──────────────────────────────
  describe('P1 #1: macOS Computer Use menu bar check', () => {
    test('parses AX probe words and resolves multi-display menu bar owner PID', () => {
      expect(parseMacOsMenuBarProbeWord('icon')).toBe('icon')
      expect(parseMacOsMenuBarProbeWord('-')).toBeNull()
      expect(parseMacOsMenuBarProbeWord('title:4242')).toEqual({
        kind: 'title',
        pid: 4242,
      })
      expect(parseMacOsMenuBarProbeWord('bar:100')).toEqual({
        kind: 'bar',
        pid: 100,
      })
      expect(parseMacOsMenuBarProbeWord('garbage')).toBeUndefined()

      // Direct title hit on target display
      expect(resolveMacOsMenuBarOwnerPid(['title:501', 'icon'], 1)).toBe(501)
      // Bar hit on target display corroborated by title on another display
      expect(
        resolveMacOsMenuBarOwnerPid(['icon', 'bar:777', 'title:777', '-'], 2),
      ).toBe(777)
      // Bar hit without matching title on another display returns null
      expect(
        resolveMacOsMenuBarOwnerPid(['icon', 'bar:777', 'title:888', '-'], 2),
      ).toBeNull()
      // Word count mismatch returns null
      expect(resolveMacOsMenuBarOwnerPid(['title:501'], 1)).toBeNull()
    })

    test('computes frontmostIsFullTier from session granted apps', () => {
      const grants = [
        {
          bundleId: 'com.apple.Notes',
          displayName: 'Notes',
          tier: 'full' as const,
        },
        {
          bundleId: 'com.apple.Terminal',
          displayName: 'Terminal',
          tier: 'click' as const,
        },
        {
          bundleId: 'com.apple.Safari',
          displayName: 'Safari',
          tier: 'read' as const,
        },
      ]
      expect(
        isFrontmostAppFullTier(
          { bundleId: 'com.apple.Notes', appName: 'Notes' },
          grants,
        ),
      ).toBe(true)
      expect(
        isFrontmostAppFullTier(
          { bundleId: 'com.apple.Terminal', appName: 'Terminal' },
          grants,
        ),
      ).toBe(false)
      expect(
        isFrontmostAppFullTier(
          { bundleId: 'com.apple.Safari', appName: 'Safari' },
          grants,
        ),
      ).toBe(false)
      expect(
        isFrontmostAppFullTier(
          { bundleId: 'com.ungranted.App', appName: 'Other' },
          grants,
        ),
      ).toBe(false)
      expect(isFrontmostAppFullTier(null, grants)).toBe(false)
    })

    test('checkMacOsMenuBarAction supports graceful owner-check fallback while still enforcing full tier', () => {
      expect(() =>
        checkMacOsMenuBarAction({
          frontmostIsFullTier: false,
          menuOwnerPid: null,
          frontmostPid: null,
          enforceOwnerCheck: false,
        }),
      ).toThrow('tier "full"')

      expect(() =>
        checkMacOsMenuBarAction({
          frontmostIsFullTier: true,
          menuOwnerPid: null,
          frontmostPid: null,
          enforceOwnerCheck: false,
        }),
      ).not.toThrow()
    })

    test('createCliExecutor menu bar click enforces full-tier and owner PID match, and falls back when PID is unavailable', async () => {
      if (process.platform !== 'darwin') return
      const clicks: Array<{ x: number; y: number }> = []
      let currentFront = { bundleId: 'com.apple.Notes', appName: 'Notes' }
      const makeInput = () =>
        ({
          moveMouse: async (x: number, y: number) => {
            clicks.push({ x, y })
          },
          mouseButton: async () => {},
          mouseLocation: async () => ({ x: 50, y: 10 }),
          getFrontmostAppInfo: () => currentFront,
          keys: async () => {},
          key: async () => {},
          typeText: async () => {},
          mouseScroll: async () => {},
        }) as unknown as Parameters<
          typeof createCliExecutor
        >[0]['getInput'] extends (() => infer T) | undefined
          ? T
          : never

      const swiftStub = {
        display: {
          listAll: () => [
            {
              width: 1440,
              height: 900,
              scaleFactor: 2,
              displayId: 1,
              originX: 0,
              originY: 0,
            },
          ],
          getSize: () => ({
            width: 1440,
            height: 900,
            scaleFactor: 2,
            displayId: 1,
          }),
        },
        apps: {
          appUnderPoint: async () => ({
            bundleId: SYSTEM_MENU_BAR_BUNDLE_ID,
            displayName: 'Menu Bar',
          }),
          listRunning: () => [
            { bundleId: 'com.apple.Notes', displayName: 'Notes', pid: 400 },
          ],
          listInstalled: async () => [],
          iconDataUrl: () => null,
          open: async () => {},
          unhide: async () => {},
          prepareDisplay: async () => ({ activated: null, hidden: [] }),
          previewHideSet: () => [],
          resolvePrepareCapture: async () => ({}),
        },
        screenshot: {
          captureExcluding: async () => ({ base64: '', width: 1, height: 1 }),
          captureRegion: async () => ({ base64: '', width: 1, height: 1 }),
        },
      } as unknown as NonNullable<
        Parameters<typeof createCliExecutor>[0]['swiftOverride']
      >

      const grants = [
        {
          bundleId: 'com.apple.Notes',
          displayName: 'Notes',
          tier: 'full' as const,
        },
        {
          bundleId: 'com.apple.Terminal',
          displayName: 'Terminal',
          tier: 'click' as const,
        },
      ]

      // 1) Matching owner PID + full tier -> allowed
      const execMatch = createCliExecutor({
        getMouseAnimationEnabled: () => false,
        getHideBeforeActionEnabled: () => false,
        getAllowedApps: () => grants,
        getInput: makeInput,
        swiftOverride: swiftStub,
        runOnMainLoop: fn => fn(),
        queryFrontmostPid: async () => 400,
        queryMenuBarOwnerPid: async () => 400,
      })
      await execMatch.appUnderPoint(50, 10)
      await expect(execMatch.click(50, 10, 'left', 1)).resolves.toBeUndefined()

      // 2) Mismatched owner PID -> refused
      const execMismatch = createCliExecutor({
        getMouseAnimationEnabled: () => false,
        getHideBeforeActionEnabled: () => false,
        getAllowedApps: () => grants,
        getInput: makeInput,
        swiftOverride: swiftStub,
        runOnMainLoop: fn => fn(),
        queryFrontmostPid: async () => 400,
        queryMenuBarOwnerPid: async () => 999,
      })
      await execMismatch.appUnderPoint(50, 10)
      await expect(execMismatch.click(50, 10, 'left', 1)).rejects.toThrow(
        'other than the one in front',
      )

      // 3) Unknown owner PID when frontmost PID is known -> refused
      const execUnknownOwner = createCliExecutor({
        getMouseAnimationEnabled: () => false,
        getHideBeforeActionEnabled: () => false,
        getAllowedApps: () => grants,
        getInput: makeInput,
        swiftOverride: swiftStub,
        runOnMainLoop: fn => fn(),
        queryFrontmostPid: async () => 400,
        queryMenuBarOwnerPid: async () => null,
      })
      await execUnknownOwner.appUnderPoint(50, 10)
      await expect(execUnknownOwner.click(50, 10, 'left', 1)).rejects.toThrow(
        'did not say whose menus',
      )

      // 4) Non-full-tier frontmost app -> refused even without PID hooks
      currentFront = { bundleId: 'com.apple.Terminal', appName: 'Terminal' }
      const execClickTier = createCliExecutor({
        getMouseAnimationEnabled: () => false,
        getHideBeforeActionEnabled: () => false,
        getAllowedApps: () => grants,
        getInput: makeInput,
        swiftOverride: swiftStub,
        runOnMainLoop: fn => fn(),
      })
      await execClickTier.appUnderPoint(50, 10)
      await expect(execClickTier.click(50, 10, 'left', 1)).rejects.toThrow(
        'tier "full"',
      )

      // 5) Full-tier frontmost app with no PID hooks (graceful fallback) -> allowed
      currentFront = { bundleId: 'com.apple.Notes', appName: 'Notes' }
      const execNoPid = createCliExecutor({
        getMouseAnimationEnabled: () => false,
        getHideBeforeActionEnabled: () => false,
        getAllowedApps: () => grants,
        getInput: makeInput,
        swiftOverride: swiftStub,
        runOnMainLoop: fn => fn(),
      })
      await execNoPid.appUnderPoint(50, 10)
      await expect(execNoPid.click(50, 10, 'left', 1)).resolves.toBeUndefined()
    })
  })

  // ── P1 #2: ReplayedThinkingProbe empty content & Turn 2 wedge ─────────────
  describe('P1 #2: #433 ReplayedThinkingProbe placeholder, pending strip, and restore', () => {
    test('strips thinking-only assistant message with placeholder, sets pending strip, and restores both on refused_too', () => {
      saveEnv()
      process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test'

      const thinkingOnlyMsg = {
        type: 'assistant',
        uuid: 'asst-1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'internal', signature: 'sig-1' },
          ],
        },
      } as unknown as NormalizedApiMessage

      const state = makeBaseAdapterState([thinkingOnlyMsg])
      const adapt = createApiErrorAdapter({
        options: makeAdapterOptions(),
        resolvedModel: 'claude-sonnet-4-6',
        sessionIdForMediaCap: 'sess-thinking-probe',
        mediaTakenOut: undefined,
        useSearchExtraTools: false,
        filteredTools: [],
        buildSystem: () => [],
        state,
      })

      // Seed a prior partial pending attachment to verify snapshot/restore
      const priorAttachment = thinkingStrippedAttachment('partial', {
        messageId: 'prev-msg',
        thinkingIndex: 0,
      })
      setPendingThinkingStripped(priorAttachment)

      const gateway400 = makeApiError(400, 'Gateway rejected request')
      expect(adapt(gateway400)).toBe('retry:replayed-thinking-probe-repeat')
      expect(state.messagesForAPI[0]).toBe(thinkingOnlyMsg)

      // Step 2: strip — thinking-only message MUST get placeholder (not content: [])
      expect(adapt(gateway400)).toBe('retry:replayed-thinking-probe')
      const strippedContent = (
        state.messagesForAPI[0] as {
          message: { content: Array<{ type: string; text?: string }> }
        }
      ).message.content
      expect(strippedContent).toHaveLength(1)
      expect(strippedContent[0]?.type).toBe('text')
      expect(strippedContent[0]?.text).toBe('[Thinking removed]')

      // Pending thinking_stripped('all') was set so Turn 2 won't wedge;
      // re-set it after peeking so we can test restoration on refused_too.
      const stashed = takePendingThinkingStripped()
      expect(stashed).toEqual({ type: 'thinking_stripped', scope: 'all' })
      setPendingThinkingStripped(stashed!)

      // If the stripped retry is also refused with 400, restore messages AND prior pending state
      const gateway400Second = makeApiError(
        400,
        'Gateway still rejected request',
      )
      expect(adapt(gateway400Second)).toBeUndefined()
      expect(state.messagesForAPI[0]).toBe(thinkingOnlyMsg)
      expect(takePendingThinkingStripped()).toEqual(priorAttachment)
    })

    test('ReplayedThinkingProbe.onReplyBegun skips acceptedBy on direct first-party without unix socket', () => {
      const messagesWithThinking = [
        { content: [{ type: 'thinking', thinking: 't', signature: 's' }] },
      ]
      const directAccepted = new Set<string>()
      const directProbe = new ReplayedThinkingProbe(
        directAccepted,
        'claude-sonnet-4-6',
        undefined,
        { isFirstPartyDirect: () => true, env: {} },
      )
      directProbe.onReplyBegun(messagesWithThinking)
      expect(directAccepted.has('claude-sonnet-4-6')).toBe(false)

      const gatewayAccepted = new Set<string>()
      const gatewayProbe = new ReplayedThinkingProbe(
        gatewayAccepted,
        'claude-sonnet-4-6',
        undefined,
        { isFirstPartyDirect: () => false, env: {} },
      )
      gatewayProbe.onReplyBegun(messagesWithThinking)
      expect(gatewayAccepted.has('claude-sonnet-4-6')).toBe(true)
    })
  })

  // ── P1 #3: image_dimensions_too_large 3-strip cap fallthrough ─────────────
  describe('P1 #3: #311 image_dimensions_too_large 3-strip cap does not fall through', () => {
    test('returns undefined on 4th rejection instead of falling through to targeted/blind media stripping', () => {
      const userMsg = {
        type: 'user',
        uuid: 'u-img-1',
        message: {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'QUFBQQ==',
              },
            },
          ],
        },
      } as unknown as NormalizedApiMessage

      const state = makeBaseAdapterState([userMsg])
      state.replacedImagesStripCount = 3 // already hit the 3-strip cap
      const adapt = createApiErrorAdapter({
        options: makeAdapterOptions(),
        resolvedModel: 'claude-sonnet-4-6',
        sessionIdForMediaCap: 'sess-img-cap',
        mediaTakenOut: undefined,
        useSearchExtraTools: false,
        filteredTools: [],
        buildSystem: () => [],
        state,
      })

      // Error carries BOTH structured image_dimensions_too_large AND a message
      // that parseMediaErrorLocation would otherwise match!
      const err = makeApiError(
        400,
        'messages.0.content.0: Could not process image — dimensions exceed 8000 pixels',
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message:
              'messages.0.content.0: Could not process image — dimensions exceed 8000 pixels',
            details: {
              error_code: 'image_dimensions_too_large',
              paths: ['messages.0.content.0'],
              max_side_length_pixels: 8000,
            },
          },
        },
      )

      expect(adapt(err)).toBeUndefined()
      // Image must NOT have been stripped by fallthrough
      const content = (
        state.messagesForAPI[0] as {
          message: { content: Array<{ type: string }> }
        }
      ).message.content
      expect(content[0]?.type).toBe('image')
    })
  })

  // ── P1 #4: Linux sandbox PID tracker hasEnded() ───────────────────────────
  describe('P1 #4: #278 LinuxSandboxPidTracker synchronous alreadyEnded & spawn-time startTime', () => {
    test('hasEnded() returns true synchronously when alreadyEnded: true and avoids scrubAfterCommand', async () => {
      const tracker = new LinuxSandboxPidTracker({
        pid: 99999,
        alreadyEnded: true,
        ended: Promise.resolve(),
      })
      // Synchronous check BEFORE any microtask yield
      expect(tracker.hasEnded()).toBe(true)

      let cleanups = 0
      let scrubs = 0
      const res = await runSandboxedPostCommandCleanup({
        childExited: true,
        tracker,
        cleanupAfterCommand: () => {
          cleanups++
        },
        scrubAfterCommand: () => {
          scrubs++
        },
      })
      expect(res).toEqual({ scrubCalls: 0, cleanupCalls: 1 })
      expect(cleanups).toBe(1)
      expect(scrubs).toBe(0)
    })

    test('polls /proc/<pid>/stat using spawn-captured startTime when not alreadyEnded', () => {
      let statReads = 0
      const tracker = new LinuxSandboxPidTracker({
        pid: 4242,
        startTime: '987654',
        alreadyEnded: false,
        ended: new Promise<void>(() => {}),
        ops: {
          statSync: () => {
            statReads++
            // First poll running, second poll gone (ENOENT)
            return statReads === 1
              ? '4242 (bwrap) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0'
              : undefined
          },
          exists: () => false,
          sleepSync: () => {},
        },
      })
      expect(tracker.hasEnded()).toBe(true)
      expect(statReads).toBe(2)
    })
  })

  // ── P1 #5: Linux FSWatcher inotify FD & temp gitDirectory leak ────────────
  describe('P1 #5: disposeBashEditDiffSnapshot prevents FSWatcher & gitDirectory leaks', () => {
    test('marks watcher failed, closes active watchers, removes gitDirectory, and blocks late re-attach', async () => {
      const workDir = makeTempDir('bash-edit-diff-work-')
      const subDir = join(workDir, 'sub')
      mkdirSync(subDir, { recursive: true })
      const gitDir = makeTempDir('bash-edit-diff-git-')
      writeFileSync(join(gitDir, 'index'), 'fake-index')

      const watcher = createSimpleLinuxDirWatcher(workDir, workDir, () => {})
      expect(watcher.attachWatch(workDir)).toBe(true)
      expect(watcher.watchers.size).toBe(1)

      await disposeBashEditDiffSnapshot({
        repoRoot: workDir,
        gitDirectory: gitDir,
        tree: 'deadbeef',
        linuxWatcher: watcher,
      })

      expect(watcher.failed).toBe(true)
      expect(watcher.watchers.size).toBe(0)
      expect(existsSync(gitDir)).toBe(false)

      // Late attach / async reattach after disposal MUST be blocked
      expect(watcher.attachWatch(subDir)).toBe(false)
      await reattachRecreatedLinuxDirWatch(watcher, subDir, 1)
      expect(watcher.watchers.size).toBe(0)
    })
  })

  // ── P1 #6: LSP empty diagnostics file:// URI mismatch ─────────────────────
  describe('P1 #6: LSP empty diagnostics clears pending diagnostics across file:// and path URIs', () => {
    test('clearPendingDiagnosticsForFile normalizes file:// URIs to match stored path URIs', () => {
      registerPendingLSPDiagnostic({
        serverName: 'tsserver',
        files: [
          {
            uri: '/tmp/lsp-test/foo.ts',
            diagnostics: [
              {
                message: 'Type error',
                severity: 'Error',
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 5 },
                },
              },
            ],
          },
        ],
      })
      expect(getPendingDiagnosticCount()).toBe(1)

      clearPendingDiagnosticsForFile('file:///tmp/lsp-test/foo.ts')
      expect(getPendingDiagnosticCount()).toBe(0)
    })

    test('passiveFeedback handler clears pending diagnostics on empty publishDiagnostics notification', () => {
      const handlers = new Map<string, (params: unknown) => void>()
      const fakeManager = {
        getAllServers: () =>
          new Map([
            [
              'pyright',
              {
                config: { diagnostics: true },
                onNotification: (
                  method: string,
                  cb: (params: unknown) => void,
                ) => {
                  handlers.set(method, cb)
                },
              },
            ],
          ]),
      } as unknown as Parameters<typeof registerLSPNotificationHandlers>[0]

      registerLSPNotificationHandlers(fakeManager)
      const publish = handlers.get('textDocument/publishDiagnostics')
      expect(publish).toBeDefined()

      publish!({
        uri: 'file:///tmp/lsp-test/bar.py',
        diagnostics: [
          {
            message: 'Undefined variable',
            severity: 1,
            range: {
              start: { line: 1, character: 0 },
              end: { line: 1, character: 3 },
            },
          },
        ],
      })
      expect(getPendingDiagnosticCount()).toBe(1)

      // Empty diagnostics notification with file:// URI must purge the pending entry
      publish!({
        uri: 'file:///tmp/lsp-test/bar.py',
        diagnostics: [],
      })
      expect(getPendingDiagnosticCount()).toBe(0)
    })
  })

  // ── P1 #7: FileReadTool blocking open() on FIFO ───────────────────────────
  describe('P1 #7: FileReadTool probeNonTextReadNotice does not hang on FIFOs', () => {
    test('detects odd-length UTF-16LE on regular files and returns promptly on a named pipe (FIFO)', async () => {
      const dir = makeTempDir('file-read-fifo-')
      const utf16OddPath = join(dir, 'odd.txt')
      // UTF-16LE BOM (FF FE) + 3 bytes -> total 5 bytes (odd)
      writeFileSync(utf16OddPath, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]))
      expect(await probeNonTextReadNotice(utf16OddPath, 5)).toBe(
        'utf16le_odd_length',
      )

      if (process.platform !== 'win32') {
        const fifoPath = join(dir, 'test.fifo')
        execFileSync('mkfifo', [fifoPath])
        const started = Date.now()
        const notice = await Promise.race([
          probeNonTextReadNotice(fifoPath, 100),
          new Promise<'TIMEOUT'>(resolve =>
            setTimeout(() => resolve('TIMEOUT'), 1500),
          ),
        ])
        expect(notice).toBeUndefined()
        expect(Date.now() - started).toBeLessThan(1500)
      }
    })
  })

  // ── P2 #1: #470 nested tool_result media fingerprinting ───────────────────
  describe('P2 #1: #470 nested tool_result media fingerprinting', () => {
    test('fingerprints child media blocks inside tool_result when stripped without nestedContentIdx', () => {
      const imgBlock1 = {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'bmVzdGVkLWltYWdlLTE=',
        },
      }
      const imgBlock2 = {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: 'bmVzdGVkLWltYWdlLTI=',
        },
      }
      const userMsg = {
        type: 'user',
        uuid: 'u-tr-1',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-1',
              content: [
                { type: 'text', text: 'screenshot output' },
                imgBlock1,
                imgBlock2,
              ],
            },
          ],
        },
      } as unknown as NormalizedApiMessage

      const state = makeBaseAdapterState([userMsg])
      const adapt = createApiErrorAdapter({
        options: makeAdapterOptions(),
        resolvedModel: 'claude-sonnet-4-6',
        sessionIdForMediaCap: 'sess-tr-fp',
        mediaTakenOut: undefined,
        useSearchExtraTools: false,
        filteredTools: [],
        buildSystem: () => [],
        state,
      })

      // Error targets messages.0.content.0 (the tool_result) without a nested index
      const err = makeApiError(
        400,
        'messages.0.content.0.image: Could not process image',
      )
      expect(adapt(err)).toBe('retry:targeted-media:0.0')
      expect(isRejectedMediaBlock(imgBlock1)).toBe(true)
      expect(isRejectedMediaBlock(imgBlock2)).toBe(true)
    })
  })

  // ── P2 #2: #110/#111 activeProviderIsGateway in filterSettingsEnv ─────────
  describe('P2 #2: #110/#111 filterSettingsEnv passes activeProviderIsGateway', () => {
    test('preserves non-Claude models and small auto-compact window when CLAUDE_CODE_USE_GATEWAY=1', () => {
      saveEnv()
      clearFrozenStartupEnvForTests()
      process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'
      process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
      delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
      delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      delete process.env.CLAUDE_CODE_REMOTE
      delete process.env.CLAUDE_CODE_IS_COWORK
      delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST

      const settingsEnv = {
        ANTHROPIC_BASE_URL: 'https://my-gateway.internal',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'custom-gateway-model',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000',
      }

      // Run inside isolated SessionHosts so ccdSpawnEnvKeys latches cleanly
      // with ANTHROPIC_BASE_URL without mutating the default boot host.
      delete process.env.CLAUDE_CODE_USE_GATEWAY
      const filteredFirstParty = runWithNewHostSession({}, () => {
        const restore = applySafeConfigEnvironmentVariablesForAcpSession({})
        try {
          return getFilteredSettingsEnv(settingsEnv, 'userSettings')
        } finally {
          restore()
        }
      })
      expect(filteredFirstParty.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined()
      expect(filteredFirstParty.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()

      // With CLAUDE_CODE_USE_GATEWAY=1: activeProviderIsGateway=true -> preserved
      process.env.CLAUDE_CODE_USE_GATEWAY = '1'
      const filteredGateway = runWithNewHostSession({}, () => {
        const restore = applySafeConfigEnvironmentVariablesForAcpSession({})
        try {
          return getFilteredSettingsEnv(settingsEnv, 'userSettings')
        } finally {
          restore()
        }
      })
      expect(filteredGateway.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(
        'custom-gateway-model',
      )
      expect(filteredGateway.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('100000')
    })
  })
})
