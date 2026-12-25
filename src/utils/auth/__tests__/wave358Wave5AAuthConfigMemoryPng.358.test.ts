import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { deflateSync } from 'zlib'
import {
  buildPurgePlanForProject,
  purgeProjectHandler,
} from '../../../cli/handlers/purgeProject.js'
import { collectConfigExitSummaryLines } from '../../../components/Settings/config/exitSummaryAndRevert.js'
import { getAutoMemEntrypoint, getAutoMemPath } from '../../../memdir/paths.js'
import {
  clearRejectedMediaBlocksForTests,
  stripLatestRejectedMediaBlock,
} from '../../../services/api/claude/apiErrorAdaptation.js'
import type { NormalizedApiMessage } from '../../../services/api/claude/types.js'
import { stripTargetedMediaBlock } from '../../../services/api/errors.js'
import { FILE_READ_TOOL_NAME } from '../../../tools/FileReadTool/constants.js'
import { FileWriteTool } from '../../../tools/FileWriteTool/FileWriteTool.js'
import { NotebookEditTool } from '../../../tools/NotebookEditTool/NotebookEditTool.js'
import {
  shouldSkipEditUnreadGate,
  shouldSkipWriteUnreadGate,
} from '../../../tools/shared/fileEditReadGate.js'
import type {
  Tool,
  ToolPermissionContext,
  ToolUseContext,
} from '../../../Tool.js'
import type { Message } from '../../../types/message.js'
import { preserveReadFileStateAfterPartialAtMention } from '../../attachments/fileAttachments.js'
import { saveConfig } from '../../config/storage.js'
import { getClaudeConfigHomeDir } from '../../envUtils.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../../file.js'
import { FileStateCache } from '../../fileStateCache.js'
import {
  acquireOAuthRefreshHold,
  claimShutdown,
  getHeldOAuthRefreshTimeoutMs,
  OAUTH_REFRESH_WAIT_MS,
  releaseShutdownClaim,
  waitForHeldOAuthRefresh,
} from '../../gracefulShutdown.js'
import {
  computePngCrc32,
  ImageResizeError,
  isBase64ImageBlockLocallyDamaged,
  maybeResizeAndDownsampleImageBlock,
  maybeResizeAndDownsampleImageBuffer,
  validatePngBuffer,
} from '../../imageResizer.js'
import {
  _resetKeychainPrefetchForTesting,
  getLegacyApiKeyPrefetchResult,
  invalidateKeychainPrefetchForConfigDirChange,
} from '../../secureStorage/keychainPrefetch.js'
import {
  CREDENTIALS_SERVICE_SUFFIX,
  clearKeychainCache,
  getMacOsKeychainStorageServiceName,
  keychainCacheState,
  primeKeychainCacheFromPrefetch,
} from '../../secureStorage/macOsKeychainHelpers.js'
import {
  resetTranscriptWriteFailureWarningForTests,
  warnTranscriptWriteFailureInPrint,
} from '../../sessionStorage/transcriptWriter.js'
import {
  formatTranscriptWriterDegradedNotificationText,
  getTranscriptWriterDegraded,
  isImmediateTranscriptDegradeCode,
  recordTranscriptWriteFailure,
  resetTranscriptWriterHealthForTest,
} from '../../transcriptWriterHealth.js'
import {
  beginOAuthRefreshPost,
  checkAndRefreshOAuthTokenIfNeeded,
  detectRecentSystemSleep,
  detectWallClockJump,
  isOAuthRefreshPostInFlight,
  isOAuthRefreshShuttingDown,
  isTransientOrAbortedOAuthRefreshError,
  resetOAuthRefreshHoldForTesting,
  setOAuthRefreshShuttingDown,
  shouldMarkOAuthRefreshTokenDead,
} from '../oauthRefresh.js'
import { saveOAuthTokensWithCas } from '../oauthTokens.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(computePngCrc32(body, 0, body.length), 0)
  return Buffer.concat([len, body, crc])
}

function makeValid1x1Png(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(1, 0) // width = 1
  ihdrData.writeUInt32BE(1, 4) // height = 1
  ihdrData[8] = 8 // bitDepth
  ihdrData[9] = 2 // colorType RGB
  ihdrData[10] = 0 // compression
  ihdrData[11] = 0 // filter
  ihdrData[12] = 0 // interlace
  const rawScanline = Buffer.from([0x00, 0xff, 0x00, 0x00]) // filter=0 + 1 RGB pixel
  const idatData = deflateSync(rawScanline)
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('IDAT', idatData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makePermissionContext(): ToolPermissionContext {
  return {
    mode: 'bypassPermissions',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: true,
  }
}

function makeToolUseContext(
  readFileState: FileStateCache,
  model = 'claude-sonnet-4-6',
): ToolUseContext {
  const readToolStub = {
    name: FILE_READ_TOOL_NAME,
    mcpInfo: undefined,
  } as Tool
  const permCtx = makePermissionContext()
  return {
    readFileState,
    options: {
      mainLoopModel: model,
      tools: [readToolStub],
    },
    getAppState: () => ({
      toolPermissionContext: permCtx,
    }),
  } as unknown as ToolUseContext
}

afterEach(() => {
  resetOAuthRefreshHoldForTesting()
  releaseShutdownClaim()
  clearKeychainCache()
  _resetKeychainPrefetchForTesting()
  resetTranscriptWriterHealthForTest()
  resetTranscriptWriteFailureWarningForTests()
  clearRejectedMediaBlocksForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      chmodSync(dir, 0o755)
    } catch {
      // ignore
    }
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('Wave 5A: Auth/Logout race, Config/Settings, Purge, Memory/Notebook & PNG fixes', () => {
  test('#87: detects sleep/clock-jump and transient network errors and never clears credentials', () => {
    const normal = detectWallClockJump(1_000_000, 500, 1_001_500, 2_000)
    expect(normal.jumped).toBe(false)

    // Laptop slept 60s: wall clock jumped 60s while monotonic advanced 500ms
    const slept = detectWallClockJump(1_000_000, 500, 1_060_500, 1_000)
    expect(slept.jumped).toBe(true)
    expect(slept.driftMs).toBeGreaterThanOrEqual(59_000)

    const baseWall = Date.now()
    const baseMono = performance.now()
    const sleepCheck1 = detectRecentSystemSleep(baseWall + 500, baseMono + 500)
    expect(sleepCheck1.sleepDetected).toBe(false)
    const sleepCheck2 = detectRecentSystemSleep(
      baseWall + 30_500,
      baseMono + 700,
    )
    expect(sleepCheck2.sleepDetected).toBe(true)

    const invalidGrantErr = Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { status: 400, data: { error: 'invalid_grant' } },
    })
    const networkErr = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
    })
    const abortErr = Object.assign(new Error('Aborted'), {
      name: 'AbortError',
      code: 'ERR_CANCELED',
    })

    expect(isTransientOrAbortedOAuthRefreshError(networkErr)).toBe(true)
    expect(isTransientOrAbortedOAuthRefreshError(abortErr)).toBe(true)
    expect(isTransientOrAbortedOAuthRefreshError(invalidGrantErr)).toBe(false)

    // Clock jump suppresses marking dead
    expect(
      shouldMarkOAuthRefreshTokenDead({
        error: invalidGrantErr,
        wallStartMs: 1_000_000,
        monoStartMs: 500,
        wallEndMs: 1_060_000,
        monoEndMs: 800,
      }),
    ).toBe(false)

    // Genuine invalid_grant without jump/abort/shutdown marks dead
    expect(
      shouldMarkOAuthRefreshTokenDead({
        error: invalidGrantErr,
        wallStartMs: 1_000_000,
        monoStartMs: 500,
        wallEndMs: 1_000_300,
        monoEndMs: 800,
      }),
    ).toBe(true)
  })

  test('#197: guards SIGINT/abort during OAuth refresh so aborted refresh never clears tokens', async () => {
    const releaseHold = acquireOAuthRefreshHold()
    const releasePost = beginOAuthRefreshPost()
    expect(isOAuthRefreshPostInFlight()).toBe(true)
    expect(getHeldOAuthRefreshTimeoutMs()).toBeGreaterThanOrEqual(
      OAUTH_REFRESH_WAIT_MS,
    )

    // waitForHeldOAuthRefresh on SIGINT (130) waits for release
    let resolved = false
    const waitPromise = waitForHeldOAuthRefresh(130).then(ok => {
      resolved = ok
      return ok
    })
    await Bun.sleep(15)
    expect(resolved).toBe(false)
    releasePost()
    releaseHold()
    await expect(waitPromise).resolves.toBe(true)
    expect(isOAuthRefreshPostInFlight()).toBe(false)

    // Aborted signal prevents starting refresh and suppresses dead-token clear
    const ac = new AbortController()
    ac.abort()
    await expect(
      checkAndRefreshOAuthTokenIfNeeded(0, true, undefined, undefined, {
        signal: ac.signal,
      }),
    ).resolves.toBe(false)

    const invalidGrantErr = Object.assign(new Error('invalid_grant'), {
      isAxiosError: true,
      response: { status: 400, data: { error: 'invalid_grant' } },
    })
    expect(
      shouldMarkOAuthRefreshTokenDead({
        error: invalidGrantErr,
        wallStartMs: 1_000,
        monoStartMs: 10,
        wallEndMs: 1_100,
        monoEndMs: 110,
        aborted: true,
      }),
    ).toBe(false)
  })

  test('#291: protects credential writes and skips/waits cleanly on shutdown (SIGTERM 143)', async () => {
    claimShutdown()
    expect(isOAuthRefreshShuttingDown()).toBe(true)

    // Never starts a new refresh POST once shutting down
    await expect(checkAndRefreshOAuthTokenIfNeeded(0, true)).resolves.toBe(
      false,
    )

    // Never marks token dead during shutdown
    const invalidGrantErr = Object.assign(new Error('invalid_grant'), {
      isAxiosError: true,
      response: { status: 400, data: { error: 'invalid_grant' } },
    })
    expect(
      shouldMarkOAuthRefreshTokenDead({
        error: invalidGrantErr,
        wallStartMs: 1_000,
        monoStartMs: 10,
        wallEndMs: 1_100,
        monoEndMs: 110,
        shuttingDown: true,
      }),
    ).toBe(false)

    // CAS save never overwrites stored credentials with empty accessToken
    let wrote = false
    const casOutcome = saveOAuthTokensWithCas({
      isCompromised: false,
      postedRefreshToken: 'rt-1',
      refreshedTokens: {
        accessToken: '',
        refreshToken: 'rt-2',
        expiresAt: Date.now() + 60_000,
        scopes: ['user:inference'],
        subscriptionType: null,
        rateLimitTier: null,
      },
      readStored: () => ({
        claudeAiOauth: { accessToken: 'at-1', refreshToken: 'rt-1' },
      }),
      writeStored: () => {
        wrote = true
        return { success: true }
      },
    })
    expect(casOutcome).toBe('save_failed')
    expect(wrote).toBe(false)

    // SIGTERM (143) waits for held OAuth refresh
    setOAuthRefreshShuttingDown(false)
    const releaseHold = acquireOAuthRefreshHold()
    const releasePost = beginOAuthRefreshPost()
    setTimeout(() => {
      releasePost()
      releaseHold()
    }, 20)
    await expect(waitForHeldOAuthRefresh(143)).resolves.toBe(true)
  })

  test('#198: CLAUDE_CONFIG_DIR change invalidates startup macOS keychain prefetch cache', () => {
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    try {
      delete process.env.CLAUDE_CONFIG_DIR
      getClaudeConfigHomeDir.cache?.clear?.()
      clearKeychainCache()

      const defaultSvc = getMacOsKeychainStorageServiceName(
        CREDENTIALS_SERVICE_SUFFIX,
      )
      const gen = keychainCacheState.generation

      // Simulate settings.env applying CLAUDE_CONFIG_DIR while startup prefetch
      // for the default dir was still in flight
      const customDir = makeTempDir('claude-custom-cfg-')
      process.env.CLAUDE_CONFIG_DIR = customDir
      getClaudeConfigHomeDir.cache?.clear?.()
      const customSvc = getMacOsKeychainStorageServiceName(
        CREDENTIALS_SERVICE_SUFFIX,
      )
      expect(customSvc).not.toBe(defaultSvc)

      // Stale prefetch result for defaultSvc must NOT poison the cache
      primeKeychainCacheFromPrefetch(null, gen, defaultSvc)
      expect(keychainCacheState.cache.cachedAt).toBe(0)

      // Matching prefetch for customSvc primes cleanly
      primeKeychainCacheFromPrefetch(
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'at-custom',
            refreshToken: 'rt-custom',
          },
        }),
        gen,
        customSvc,
      )
      expect(keychainCacheState.cache.data?.claudeAiOauth?.accessToken).toBe(
        'at-custom',
      )
      expect(keychainCacheState.cache.serviceName).toBe(customSvc)

      invalidateKeychainPrefetchForConfigDirChange()
      expect(getLegacyApiKeyPrefetchResult()).toBeNull()
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      getClaudeConfigHomeDir.cache?.clear?.()
    }
  })

  test('#485: falls back to direct in-place write when file is writable inside read-only parent folder', () => {
    const roDir = makeTempDir('claude-ro-parent-')
    const configFile = join(roDir, '.claude.json')
    writeFileSync(configFile, JSON.stringify({ numStartups: 0 }), {
      mode: 0o600,
    })

    // Make parent directory read-only (blocks temp file creation) while file stays writable
    chmodSync(roDir, 0o555)
    try {
      // Skip assertion only when running as root (uid 0 bypasses POSIX dir perms)
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        return
      }
      writeFileSyncAndFlush_DEPRECATED(
        configFile,
        JSON.stringify({ numStartups: 1, hasCompletedOnboarding: true }),
        { encoding: 'utf-8', mode: 0o600 },
      )
      const saved1 = JSON.parse(readFileSync(configFile, 'utf-8')) as {
        numStartups: number
        hasCompletedOnboarding: boolean
      }
      expect(saved1.numStartups).toBe(1)
      expect(saved1.hasCompletedOnboarding).toBe(true)

      saveConfig(
        configFile,
        { numStartups: 2, hasCompletedOnboarding: true },
        { numStartups: 0, hasCompletedOnboarding: false },
      )
      const saved2 = JSON.parse(readFileSync(configFile, 'utf-8')) as {
        numStartups: number
      }
      expect(saved2.numStartups).toBe(2)
    } finally {
      chmodSync(roDir, 0o755)
    }
  })

  test('#475: /config and /permissions surface write errors instead of claiming success', () => {
    const emptyConfig = {} as Parameters<
      typeof collectConfigExitSummaryLines
    >[0]['globalConfig']
    const lines = collectConfigExitSummaryLines({
      changes: { 'Fast mode': 'true' },
      globalConfig: emptyConfig,
      initialConfig: emptyConfig,
      settingsData: { autoUpdatesChannel: 'rc' },
      initialSettingsData: {},
      themeSetting: 'dark',
      initialThemeSetting: 'dark',
      currentOutputStyle: 'default',
      initialOutputStyle: 'default',
      currentLanguage: undefined,
      initialLanguage: undefined,
      touchedSettings: [
        { id: 'autoUpdatesChannel', asked: 'rc', before: 'latest' },
      ],
      settingsItems: [],
      mapleSundial: false,
      failedSettingIds: new Set(['autoUpdatesChannel', 'Fast mode']),
      saveFailedError: 'EACCES: permission denied',
    })
    expect(lines).toEqual(["Couldn't save settings: EACCES: permission denied"])
    expect(lines.join('\n')).not.toContain('Set auto-update channel')
    expect(lines.join('\n')).not.toContain('Set Fast mode')

    // Verify /permissions checks persistResult.persisted before emitting success lines
    const addRulesSrc = readFileSync(
      join(
        process.cwd(),
        'src/components/permissions/rules/AddPermissionRules.tsx',
      ),
      'utf-8',
    )
    const ruleListSrc = readFileSync(
      join(
        process.cwd(),
        'src/components/permissions/rules/PermissionRuleList.tsx',
      ),
      'utf-8',
    )
    expect(addRulesSrc).toContain('persistResult.persisted')
    expect(ruleListSrc).toContain('if (persisted)')
    expect(ruleListSrc).toContain('if (!remember || persisted)')
  })

  test('#32: broken symlink or file in ~/.claude/projects warns on FIRST failed save and names folder', () => {
    expect(isImmediateTranscriptDegradeCode('ENOTDIR')).toBe(true)
    expect(isImmediateTranscriptDegradeCode('EEXIST')).toBe(true)
    expect(isImmediateTranscriptDegradeCode('ELOOP')).toBe(true)
    expect(isImmediateTranscriptDegradeCode('ENOENT')).toBe(true)

    const targetFolder = '/home/alice/.claude/projects/my-proj'
    const targetFile = `${targetFolder}/session-123.jsonl`
    recordTranscriptWriteFailure(
      'append',
      Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' }),
      targetFile,
    )

    const degraded = getTranscriptWriterDegraded()
    expect(degraded).not.toBeNull()
    expect(degraded!.code).toBe('ENOTDIR')
    expect(degraded!.filePath).toBe(targetFile)

    const text = formatTranscriptWriterDegradedNotificationText(degraded!)
    expect(text).toContain(targetFolder)
    expect(text).toContain('ENOTDIR')

    let stderrOut = ''
    const emitted = warnTranscriptWriteFailureInPrint(
      'recordTranscript',
      Object.assign(new Error('ENOENT: broken symlink'), { code: 'ENOENT' }),
      {
        filePath: targetFile,
        isPrintMode: true,
        writeStderr: s => {
          stderrOut += s
        },
        forceEmit: true,
      },
    )
    expect(emitted).toBe(true)
    expect(stderrOut).toContain(targetFolder)
  })

  test('#631: claude purge lists unreadable transcript folder and exits with status 1', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return
    }
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const prevExitCode = process.exitCode
    const configDir = makeTempDir('claude-purge-cfg-')
    const projectPath = makeTempDir('claude-purge-proj-')
    process.env.CLAUDE_CONFIG_DIR = configDir
    getClaudeConfigHomeDir.cache?.clear?.()

    const projectsRoot = join(configDir, 'projects')
    const slug = projectPath.replace(/[^a-zA-Z0-9]/g, '-')
    const projTranscriptDir = join(projectsRoot, slug)
    mkdirSync(projTranscriptDir, { recursive: true })
    writeFileSync(
      join(projTranscriptDir, 'sess1.jsonl'),
      JSON.stringify({ cwd: projectPath }) + '\n',
    )
    chmodSync(projTranscriptDir, 0o000)

    const stderrChunks: string[] = []
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      )
      return true
    }) as typeof process.stderr.write

    try {
      const plan = await buildPurgePlanForProject(projectPath)
      expect(plan.unreadableDirs?.length).toBeGreaterThanOrEqual(1)
      expect(plan.unreadableDirs?.some(u => u.path === projTranscriptDir)).toBe(
        true,
      )

      process.exitCode = 0
      await purgeProjectHandler({ yes: true }, projectPath)
      expect(process.exitCode).toBe(1)
      expect(stderrChunks.join('')).toContain(projTranscriptDir)
    } finally {
      process.stderr.write = origStderrWrite
      process.exitCode = prevExitCode ?? 0
      chmodSync(projTranscriptDir, 0o755)
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      getClaudeConfigHomeDir.cache?.clear?.()
    }
  })

  test('#164: partial @-mention does not overwrite prior full-file mtime, and NotebookEdit blocks partial/stale notebooks', async () => {
    const dir = makeTempDir('claude-164-')
    const smallFile = join(dir, 'small.ts')
    writeFileSync(smallFile, 'line1\nline2\nline3\nline4\nline5\n')
    const t0 = Math.floor(statSync(smallFile).mtimeMs) - 5_000

    const cache = new FileStateCache(50, 1024 * 1024)
    const priorFull = {
      content: 'line1\nline2\nline3\nline4\nline5\n',
      timestamp: t0,
      offset: 1,
      limit: undefined,
    }
    cache.set(smallFile, priorFull)

    // Simulate user saving edits to line 1 at T1, then @-mentioning lines 4-5
    cache.set(smallFile, {
      content: 'line4\nline5\n',
      timestamp: t0 + 5_000,
      offset: 4,
      limit: 2,
    })
    preserveReadFileStateAfterPartialAtMention(
      cache,
      smallFile,
      priorFull,
      { type: 'text', file: { startLine: 4, numLines: 2, totalLines: 5 } },
      { offset: 4, limit: 2 },
    )
    // Prior full read's older timestamp is preserved so stale-mtime check catches user's edit
    expect(cache.get(smallFile)?.timestamp).toBe(t0)

    // Without prior full read, partial @-mention marks isPartialView: true
    const unreadFile = join(dir, 'unread.ts')
    cache.set(unreadFile, {
      content: 'line4\nline5\n',
      timestamp: t0 + 5_000,
      offset: 4,
      limit: 2,
    })
    preserveReadFileStateAfterPartialAtMention(
      cache,
      unreadFile,
      undefined,
      { type: 'text', file: { startLine: 4, numLines: 2, totalLines: 5 } },
      { offset: 4, limit: 2 },
    )
    expect(cache.get(unreadFile)?.isPartialView).toBe(true)

    // Notebook saved while Claude was reading it: partial or stale read is rejected
    const nbPath = join(dir, 'demo.ipynb')
    writeFileSync(
      nbPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: 'c1',
            cell_type: 'code',
            source: ['x = 1'],
            metadata: {},
            outputs: [],
            execution_count: null,
          },
        ],
      }),
    )
    const nbMtime = Math.floor(statSync(nbPath).mtimeMs)
    // Simulate concurrent save during read → recorded timestamp is nbMtime - 1
    cache.set(nbPath, {
      content: '[]',
      timestamp: nbMtime - 1,
      offset: undefined,
      limit: undefined,
    })
    const staleRes = await NotebookEditTool.validateInput(
      { notebook_path: nbPath, cell_id: 'c1', new_source: 'x = 2' },
      makeToolUseContext(cache),
    )
    expect(staleRes.result).toBe(false)
    expect('message' in staleRes && staleRes.message).toContain(
      'File has been modified since read',
    )

    // Partial view on notebook is also rejected
    cache.set(nbPath, {
      content: '[]',
      timestamp: nbMtime + 10_000,
      offset: undefined,
      limit: undefined,
      isPartialView: true,
    })
    const partialRes = await NotebookEditTool.validateInput(
      { notebook_path: nbPath, cell_id: 'c1', new_source: 'x = 2' },
      makeToolUseContext(cache),
    )
    expect(partialRes.result).toBe(false)
    expect('message' in partialRes && partialRes.message).toContain(
      'File has not been read yet',
    )
  })

  test('#535: requires read-before-edit and detects concurrent MEMORY.md changes even at same mtime', async () => {
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const configDir = makeTempDir('claude-mem-535-')
    process.env.CLAUDE_CONFIG_DIR = configDir
    getClaudeConfigHomeDir.cache?.clear?.()
    getAutoMemPath.cache.clear()

    try {
      const memDir = getAutoMemPath()
      const memEntrypoint = getAutoMemEntrypoint()
      const memNote = join(memDir, 'prefs.md')
      mkdirSync(memDir, { recursive: true })
      writeFileSync(memEntrypoint, '# Memory\n- existing note\n')
      writeFileSync(memNote, 'secret preference\n')

      const cache = new FileStateCache(50, 1024 * 1024)
      const ctx = makeToolUseContext(cache, 'claude-sonnet-4-6')

      // Even for non-legacy models with Read auto-allowed, auto-memory files NEVER skip unread gate
      expect(shouldSkipWriteUnreadGate(memEntrypoint, ctx, false, false)).toBe(
        false,
      )
      expect(shouldSkipEditUnreadGate(memEntrypoint, ctx)).toBe(false)
      expect(shouldSkipWriteUnreadGate(memNote, ctx, false, false)).toBe(false)
      expect(shouldSkipEditUnreadGate(memNote, ctx)).toBe(false)

      // Unread Write to MEMORY.md is rejected with errorCode 2
      const unreadWrite = await FileWriteTool.validateInput(
        { file_path: memEntrypoint, content: '# Overwritten\n' },
        ctx,
      )
      expect(unreadWrite.result).toBe(false)
      expect('errorCode' in unreadWrite && unreadWrite.errorCode).toBe(2)

      // Now mark MEMORY.md as read at exact mtime, then another session appends a line
      // and restores the exact same mtime (same-ms conflict)
      const origStat = statSync(memEntrypoint)
      cache.set(memEntrypoint, {
        content: '# Memory\n- existing note\n',
        timestamp: Math.floor(origStat.mtimeMs),
        offset: 1,
        limit: undefined,
      })
      writeFileSync(
        memEntrypoint,
        '# Memory\n- existing note\n- added by other session\n',
      )
      utimesSync(memEntrypoint, origStat.atime, origStat.mtime)

      const conflictWrite = await FileWriteTool.validateInput(
        { file_path: memEntrypoint, content: '# Memory\n- my edit\n' },
        ctx,
      )
      expect(conflictWrite.result).toBe(false)
      expect('errorCode' in conflictWrite && conflictWrite.errorCode).toBe(3)
      expect('message' in conflictWrite && conflictWrite.message).toContain(
        'File has been modified since read',
      )
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      getClaudeConfigHomeDir.cache?.clear?.()
      getAutoMemPath.cache.clear()
    }
  })

  test('#64: validates PNG integrity locally and strips ONLY damaged PNGs while keeping valid sibling images', async () => {
    const validPng = makeValid1x1Png()
    expect(validatePngBuffer(validPng)).toEqual({ valid: true })

    // Corrupted CRC in IDAT
    const badCrcPng = Buffer.from(validPng)
    badCrcPng[badCrcPng.length - 14]! ^= 0xff
    const badCrcRes = validatePngBuffer(badCrcPng)
    expect(badCrcRes.valid).toBe(false)

    // Missing IEND (truncated)
    const truncatedPng = validPng.subarray(0, validPng.length - 12)
    const truncRes = validatePngBuffer(truncatedPng)
    expect(truncRes.valid).toBe(false)

    // Damaged PNG throws ImageResizeError in maybeResizeAndDownsampleImageBuffer
    await expect(
      maybeResizeAndDownsampleImageBuffer(badCrcPng, badCrcPng.length, 'png'),
    ).rejects.toThrow(ImageResizeError)

    // Damaged PNG degrades cleanly to a text placeholder in maybeResizeAndDownsampleImageBlock
    const degradedBlock = await maybeResizeAndDownsampleImageBlock({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: badCrcPng.toString('base64'),
      },
    })
    expect(degradedBlock.block.type).toBe('text')

    const goodBlock = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: validPng.toString('base64'),
      },
    }
    const badBlock = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: badCrcPng.toString('base64'),
      },
    }

    expect(isBase64ImageBlockLocallyDamaged(goodBlock)).toBe(false)
    expect(isBase64ImageBlockLocallyDamaged(badBlock)).toBe(true)

    // Top-level message with [badPng, goodPng]: stripLatestRejectedMediaBlock strips ONLY badPng
    const msgs = [
      {
        type: 'user',
        message: {
          role: 'user',
          content: [badBlock, goodBlock],
        },
      },
    ] as unknown as NormalizedApiMessage[]
    const stripped = stripLatestRejectedMediaBlock(msgs, 'image')
    expect(stripped.removed).toBe(true)
    const nextContent = (
      stripped.messages[0] as unknown as {
        message: {
          content: Array<{ type: string; source?: { data?: string } }>
        }
      }
    ).message.content
    expect(nextContent[0]!.type).toBe('text')
    expect(nextContent[1]!.type).toBe('image')
    expect(nextContent[1]!.source?.data).toBe(validPng.toString('base64'))

    // tool_result with [badPng, goodPng] and no nestedContentIdx: stripTargetedMediaBlock keeps goodPng
    const toolMsgs = [
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              content: [badBlock, goodBlock],
            },
          ],
        },
      },
    ] as unknown as Message[]
    const targeted = stripTargetedMediaBlock(
      toolMsgs,
      { messageIdx: 0, contentIdx: 0, kind: 'image' },
      'Could not process image',
    )
    expect(targeted.removed).toBe(true)
    const trContent = (
      targeted.messages[0] as unknown as {
        message: {
          content: Array<{
            content: Array<{ type: string; source?: { data?: string } }>
          }>
        }
      }
    ).message.content[0]!.content
    expect(trContent[0]!.type).toBe('text')
    expect(trContent[1]!.type).toBe('image')
    expect(trContent[1]!.source?.data).toBe(validPng.toString('base64'))
  })
})
