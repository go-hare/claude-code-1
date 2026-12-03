import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { createHash, X509Certificate } from 'crypto'
import {
  constants as fsConstants,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { APIError, APIUserAbortError } from '@anthropic-ai/sdk'
import {
  normalizeGatewayTelemetryDestinations,
  startGatewayServer,
  parseGatewayConfig,
} from 'src/cli/handlers/gatewayServer.js'
import { resolveDefaultPickerModelPick } from 'src/components/ModelPicker.js'
import {
  ADMIN_LIMIT_OVERAGE_REASONS,
  isSpendLimitOrOutOfCreditsError,
  probeUnrecognizedGatewayModelRefusalFallback,
  resolveAccessFallbackModel,
  resolveUnrecognizedGatewayModelRefusalFallback,
} from 'src/services/api/withRetry.js'
import {
  COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT,
  extractCompactSummaryMessage,
  isSplitClosingSummaryContinuation,
} from 'src/services/compact/compact.js'
import {
  attachLinuxDirWatchTree,
  createSimpleLinuxDirWatcher,
  diffBashEditDiffSnapshot,
  disposeBashEditDiffSnapshot,
  takeBashEditDiffSnapshot,
} from 'src/tools/BashTool/bashEditDiff.js'
import {
  hasDesignSyncRepoArtifactJson,
  resolveDesignSyncRoadForSession,
} from 'src/tools/DesignSyncTool/DesignSyncTool.js'
import { readFileInRangeFromHandle } from 'src/tools/FileReadTool/FileReadTool.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from 'src/types/message.js'
import { getQueuedCommandAttachments } from 'src/utils/attachments/tasksTeamsHooks.js'
import { withoutBlockedCerts } from 'src/utils/caCerts.js'
import { readTextFileWithFifoTimeout } from 'src/utils/file.js'
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  mergeFileStateCaches,
} from 'src/utils/fileStateCache.js'
import {
  approvedPathSetFor,
  openReadBoundToApproval,
  readOpenFlags,
} from 'src/utils/fileToolApprovedOpen.js'
import {
  clearSessionModelProgramBadges,
  getModelProgramBadge,
  getSessionModelProgramBadgesVersion,
  persistSessionModelProgramBadges,
  rehydrateSessionModelProgramBadges,
  subscribeSessionModelProgramBadges,
} from 'src/utils/logoV2Utils.js'
import { normalizeAttachmentForAPI } from 'src/utils/messages/attachmentNormalizer.js'
import { NamedPipeTimeoutError } from 'src/utils/readFileInRange.js'
import { getCachedMacOsSandboxCommandCaFile } from 'src/utils/sandbox/adapter/wrapCommands.js'
import {
  getMacosContainerDirs,
  getMacosContainerExclusionGlobs,
  getMacosContainersDescriptionNote,
  isDesktopCodeTabForMacosContainerSkip,
} from 'src/utils/searchRootGuard.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key]
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  clearSessionModelProgramBadges()
})

const TEST_CORP_CA_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBfjCCASWgAwIBAgIUAoR681k5lFL6zGnPRFMQyjcPq+YwCgYIKoZIzj0EAwIw',
  'FTETMBEGA1UEAwwKVGVzdENvcnBDQTAeFw0yNjEyMDMwMjE3MTVaFw0zNjExMzAw',
  'MjE3MTVaMBUxEzARBgNVBAMMClRlc3RDb3JwQ0EwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAATQdaSMOfNDVGm1cmC0x/IMoul5OPfIIV4v9p5dwqIy23zNjorPog9A',
  '9NVnvYmmM1s6gbGjh/hd2dEn5pj47F9go1MwUTAdBgNVHQ4EFgQUzgQ3pOKfbmUx',
  'oxdiQjMu5AxN9tUwHwYDVR0jBBgwFoAUzgQ3pOKfbmUxoxdiQjMu5AxN9tUwDwYD',
  'VR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiAuldH+4tjgT2mFyScBPAqv',
  'dl5oS3UBjrYQRS5Alg+z6wIgfSvhWBETfQSWY+xX988/7rveBuhsqtmPqY7YKvvN',
  'llQ=',
  '-----END CERTIFICATE-----',
].join('\n')

const TEST_SYSTEM_CA_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBhzCCAS2gAwIBAgIUMUcAqyQFeLAmfYRTBSyqVKtIkQwwCgYIKoZIzj0EAwIw',
  'GTEXMBUGA1UEAwwOVGVzdFN5c3RlbVJvb3QwHhcNMjYxMjAzMDIxNzE1WhcNMzYx',
  'MTMwMDIxNzE1WjAZMRcwFQYDVQQDDA5UZXN0U3lzdGVtUm9vdDBZMBMGByqGSM49',
  'AgEGCCqGSM49AwEHA0IABLiXaNhyR7D+mJ/W3tYKTFoW7yysgfH1KMX0OtIFOc0F',
  '6jM/cL0PBOAritrHFBz3w996ao6yl28j2uD/UiE3arujUzBRMB0GA1UdDgQWBBTK',
  'qm3Ho+HQunVfOg/B3mkTC5hmQzAfBgNVHSMEGDAWgBTKqm3Ho+HQunVfOg/B3mkT',
  'C5hmQzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIGCDxfgTH8xr',
  '/oNUdWEuHpW6biHY5r4Yydlp1TuuZ1SwAiEA54rHPlJrvkQpOy+H9FMwdcsNuYyt',
  '6/WdnZz6RhOipGE=',
  '-----END CERTIFICATE-----',
  '',
].join('\n')

function makeAssistantMessage(
  text: string,
  opts?: { isApiErrorMessage?: boolean },
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: '00000000-0000-0000-0000-000000000001' as AssistantMessage['uuid'],
    timestamp: new Date().toISOString(),
    isApiErrorMessage: opts?.isApiErrorMessage,
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-4-8',
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: 'text', text }],
    },
  } as unknown as AssistantMessage
}

function makeUserTextMessage(text: string): UserMessage {
  return {
    type: 'user',
    uuid: '00000000-0000-0000-0000-000000000002' as UserMessage['uuid'],
    timestamp: new Date().toISOString(),
    message: {
      role: 'user',
      content: text,
    },
  } as unknown as UserMessage
}

function makeApiError(
  status: number,
  message: string,
  headers?: Record<string, string>,
): APIError {
  return new APIError(
    status,
    { type: 'error', error: { type: 'api_error', message } },
    message,
    new Headers(headers),
  )
}

describe('Wave D1 Deep Alignment Remediation (2.1.334)', () => {
  test('#8 Cyber Verification Program badge persists .badges.json, rehydrates only when newer, and notifies external store subscribers', async () => {
    const dir = makeTempDir('badges-334-')
    const cachePath = join(dir, 'org-123.badges.json')
    let notifications = 0
    const unsub = subscribeSessionModelProgramBadges(() => {
      notifications++
    })
    try {
      const v0 = getSessionModelProgramBadgesVersion()
      await persistSessionModelProgramBadges(
        {
          'claude-opus-4-8': {
            message: 'Cyber Verification Program · Tier 1',
            variant: 'warning',
          },
        },
        { fetchedAt: 2000, cachePath },
      )
      expect(getSessionModelProgramBadgesVersion()).toBeGreaterThan(v0)
      expect(notifications).toBe(1)
      expect(
        getModelProgramBadge('claude-opus-4-8', {
          provider: 'firstParty',
          isSubscriber: true,
        }),
      ).toEqual({
        text: 'Cyber Verification Program · Tier 1',
        isWarning: true,
      })
      // Non-firstParty or non-subscriber never shows the badge
      expect(
        getModelProgramBadge('claude-opus-4-8', {
          provider: 'bedrock',
          isSubscriber: true,
        }),
      ).toBeUndefined()
      expect(
        getModelProgramBadge('claude-opus-4-8', {
          provider: 'firstParty',
          isSubscriber: false,
        }),
      ).toBeUndefined()

      // Stale disk cache (fetchedAt <= current) does not overwrite
      expect(await rehydrateSessionModelProgramBadges({ cachePath })).toBe(
        false,
      )

      // Clear in-memory store, then rehydrate from `.badges.json`
      clearSessionModelProgramBadges()
      expect(
        getModelProgramBadge('claude-opus-4-8', {
          provider: 'firstParty',
          isSubscriber: true,
        }),
      ).toBeUndefined()
      const hydrated = await rehydrateSessionModelProgramBadges({ cachePath })
      expect(hydrated).toBe(true)
      expect(
        getModelProgramBadge('claude-opus-4-8', {
          provider: 'firstParty',
          isSubscriber: true,
        }),
      ).toEqual({
        text: 'Cyber Verification Program · Tier 1',
        isWarning: true,
      })
      expect(notifications).toBe(3)
    } finally {
      unsub()
    }
  })

  test('#24/#275/#301 bashEditDiff compares symlink link targets (never dereferenced readFileState), consumes observedPaths, and recursively attaches Linux watch tree with overflow cap', async () => {
    const repo = makeTempDir('bash-diff-334-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    writeFileSync(join(repo, 'a.txt'), 'secret target A content\n')
    writeFileSync(join(repo, 'b.txt'), 'target B content\n')
    writeFileSync(join(repo, 'regular.txt'), 'line 1\nline 2\n')
    symlinkSync('a.txt', join(repo, 'link.txt'))
    mkdirSync(join(repo, 'nested', 'deep'), { recursive: true })
    writeFileSync(join(repo, 'nested', 'deep', 'f.txt'), 'hello\n')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })

    // 1. Recursive Linux dir watch tree attaches to nested subdirs, skips .git, respects maxWatches
    const watched: string[] = []
    const watchState = createSimpleLinuxDirWatcher(repo, repo, () => {})
    watchState.attachWatch = (dirPath: string) => {
      watched.push(dirPath)
      watchState.watchers.set(dirPath, {
        close() {},
      } as unknown as ReturnType<typeof import('fs').watch>)
      return true
    }
    await attachLinuxDirWatchTree(watchState, repo)
    expect(watched).toContain(repo)
    expect(watched).toContain(join(repo, 'nested'))
    expect(watched).toContain(join(repo, 'nested', 'deep'))
    expect(watched.some(p => p.includes('.git'))).toBe(false)
    expect(watchState.failed).toBe(false)

    // Overflow cap marks watcher failed
    const cappedState = createSimpleLinuxDirWatcher(repo, repo, () => {})
    cappedState.maxWatches = 1
    cappedState.attachWatch = (dirPath: string) => {
      cappedState.watchers.set(dirPath, {
        close() {},
      } as unknown as ReturnType<typeof import('fs').watch>)
      return true
    }
    await attachLinuxDirWatchTree(cappedState, repo)
    expect(cappedState.failed).toBe(true)

    // 2. Direct observedPaths diff with FileStateCache containing dereferenced symlink content
    const snap = await takeBashEditDiffSnapshot(repo)
    expect(snap).not.toBeNull()
    expect(snap).not.toBe('unavailable')
    if (!snap || snap === 'unavailable') throw new Error('expected snapshot')

    const readFileState = createFileStateCacheWithSizeLimit(50)
    // Simulate prior Read through symlink storing dereferenced target content!
    readFileState.set(join(repo, 'link.txt'), {
      content: 'secret target A content\n',
      timestamp: (snap.commandStartedAt ?? Date.now()) - 1000,
      offset: undefined,
      limit: undefined,
    })
    readFileState.set(join(repo, 'regular.txt'), {
      content: 'line 1\nline 2\n',
      timestamp: (snap.commandStartedAt ?? Date.now()) - 1000,
      offset: undefined,
      limit: undefined,
    })

    // Repoint symlink a.txt -> b.txt and edit regular.txt
    unlinkSync(join(repo, 'link.txt'))
    symlinkSync('b.txt', join(repo, 'link.txt'))
    writeFileSync(join(repo, 'regular.txt'), 'line 1\nline 2 edited\n')

    // Supply observedPaths (simulating complete Linux inotify observation)
    snap.observedPaths = new Set([
      join(repo, 'link.txt'),
      join(repo, 'regular.txt'),
    ])
    const diff = await diffBashEditDiffSnapshot(snap, undefined, {
      readFileState,
    })
    const linkDiff = diff.files.find(f => f.filePath.endsWith('link.txt'))
    expect(linkDiff).toBeDefined()
    const linkLines = linkDiff!.hunks.flatMap(h => h.lines).join('\n')
    expect(linkLines).toContain('-a.txt')
    expect(linkLines).toContain('+b.txt')
    expect(linkLines).not.toContain('secret target A content')

    const regDiff = diff.files.find(f => f.filePath.endsWith('regular.txt'))
    expect(regDiff).toBeDefined()
    expect(regDiff!.hunks.flatMap(h => h.lines).join('\n')).toContain(
      '+line 2 edited',
    )
    await disposeBashEditDiffSnapshot(snap)
  })

  test('#10 Named pipe (FIFO) non-blocking open flags + approved-handle 20s timeout & delayed writer delivery', async () => {
    if (process.platform === 'win32') return
    // POSIX readOpenFlags must include O_NONBLOCK | O_NOCTTY | O_NOFOLLOW
    const flags = readOpenFlags('macos')
    expect((flags & (fsConstants.O_NONBLOCK ?? 0)) !== 0).toBe(true)
    expect((flags & (fsConstants.O_NOCTTY ?? 0)) !== 0).toBe(true)
    expect((flags & (fsConstants.O_NOFOLLOW ?? 0)) !== 0).toBe(true)

    const dir = makeTempDir('fifo-334-')
    const fifoPath = join(dir, '.env')
    execFileSync('mkfifo', [fifoPath])

    // 1. Approved-handle open on unserved FIFO does NOT block, and readFileInRangeFromHandle times out cleanly
    const approved = approvedPathSetFor(fifoPath)
    const opened = await openReadBoundToApproval(fifoPath, approved)
    try {
      expect(opened.polledPipe).toBe(true)
      await expect(
        readFileInRangeFromHandle(
          opened.handle,
          fifoPath,
          0,
          undefined,
          undefined,
          undefined,
          { writerWaitMs: 60 },
        ),
      ).rejects.toThrow(NamedPipeTimeoutError)
    } finally {
      await opened.close()
    }

    // 2. When a writer connects after a short delay, readFileInRangeFromHandle delivers the content
    const opened2 = await openReadBoundToApproval(fifoPath, approved)
    try {
      const writeTimer = setTimeout(() => {
        writeFileSync(fifoPath, 'API_KEY=secret-from-pipe\n')
      }, 25)
      try {
        const res = await readFileInRangeFromHandle(
          opened2.handle,
          fifoPath,
          0,
          undefined,
          undefined,
          undefined,
          { writerWaitMs: 2000 },
        )
        expect(res.content).toContain('API_KEY=secret-from-pipe')
      } finally {
        clearTimeout(writeTimer)
      }
    } finally {
      await opened2.close()
    }

    // 3. readTextFileWithFifoTimeout times out cleanly on an unserved FIFO
    await expect(
      readTextFileWithFifoTimeout(fifoPath, { writerWaitMs: 60 }),
    ).rejects.toThrow(NamedPipeTimeoutError)
  })

  test('#441 macOS sandbox CA builder filters blocked certs, uses 0o600 mode, caches in HostSlot, and rebuilds if temp file deleted', async () => {
    const dir = makeTempDir('ca-334-')
    const sysCaPath = join(dir, 'sys.pem')
    writeFileSync(sysCaPath, TEST_SYSTEM_CA_PEM)

    // Blocked cert hash is stripped by withoutBlockedCerts
    const corpX509 = new X509Certificate(TEST_CORP_CA_PEM)
    const corpHash = createHash('sha256').update(corpX509.raw).digest('hex')
    const verified = new Set<string>()
    expect(
      withoutBlockedCerts(TEST_CORP_CA_PEM, 'test', verified, {
        certificates: new Set([corpHash]),
      }),
    ).toBeUndefined()
    expect(verified.size).toBe(0)

    const certsRef = [TEST_CORP_CA_PEM]
    const first = await getCachedMacOsSandboxCommandCaFile({
      platform: 'macos',
      systemCaPath: sysCaPath,
      systemGitConfigPath: join(dir, 'no-gitconfig'),
      outputDir: dir,
      getCerts: () => certsRef,
    })
    expect(first).toBeDefined()
    if (process.platform !== 'win32') {
      expect(statSync(first!.path).mode & 0o777).toBe(0o600)
      expect(statSync(first!.gitConfigPath).mode & 0o777).toBe(0o600)
    }

    // Second call with same certsRef hits cache without error
    const second = await getCachedMacOsSandboxCommandCaFile({
      platform: 'macos',
      systemCaPath: sysCaPath,
      systemGitConfigPath: join(dir, 'no-gitconfig'),
      outputDir: dir,
      getCerts: () => certsRef,
    })
    expect(second).toBe(first)

    // Delete cached temp file -> lstat check detects missing file and rebuilds
    unlinkSync(first!.path)
    const rebuilt = await getCachedMacOsSandboxCommandCaFile({
      platform: 'macos',
      systemCaPath: sysCaPath,
      systemGitConfigPath: join(dir, 'no-gitconfig'),
      outputDir: dir,
      getCerts: () => certsRef,
    })
    expect(rebuilt).toBeDefined()
    expect(statSync(rebuilt!.path).isFile()).toBe(true)
  })

  test('#553 /design-sync road resolution inspects .design-sync/artifact.json and returns nowhere/artifact/standalone', async () => {
    const repo = makeTempDir('design-sync-334-')
    expect(await hasDesignSyncRepoArtifactJson([repo])).toBe(false)

    // Without .design-sync/artifact.json and no artifact tool -> standalone
    const standalone = await resolveDesignSyncRoadForSession({
      tools: [],
      mcpClients: [],
      cwd: repo,
      gitRoot: repo,
      env: {},
    })
    expect(standalone.to).toBe('standalone')

    // With .design-sync/artifact.json and no artifact tool -> nowhere with plain explanation
    mkdirSync(join(repo, '.design-sync'), { recursive: true })
    writeFileSync(join(repo, '.design-sync', 'artifact.json'), '{}')
    expect(await hasDesignSyncRepoArtifactJson([repo])).toBe(true)
    const nowhere = await resolveDesignSyncRoadForSession({
      tools: [],
      mcpClients: [],
      cwd: repo,
      gitRoot: repo,
      env: {},
    })
    expect(nowhere.to).toBe('nowhere')
    if (nowhere.to === 'nowhere') {
      expect(nowhere.prompt).toContain('.design-sync/artifact.json')
    }

    // With builtin Artifact tool -> artifact road
    const artifact = await resolveDesignSyncRoadForSession({
      tools: [{ name: 'Artifact', isMcp: false } as never],
      mcpClients: [],
      cwd: repo,
      gitRoot: repo,
      env: {},
    })
    expect(artifact).toEqual({ to: 'artifact', toolSet: 'builtin' })
  })

  test('#28/#29/#101/#30 3P access fallback auto-mode guard, availableModels, and unrecognized 4xx probe (IOt/_Cs/iYl)', async () => {
    // #101: auto-mode guard blocks fallback model not supported by auto mode (unless toolFreeHelper)
    expect(
      resolveAccessFallbackModel({
        model: 'claude-opus-4-8',
        accessFallbackModel: 'claude-opus-4-5',
        provider: 'bedrock',
        isAutoMode: true,
        isAutoModeSupported: m => m.includes('4-6'),
      }),
    ).toBeUndefined()
    expect(
      resolveAccessFallbackModel({
        model: 'claude-opus-4-8',
        accessFallbackModel: 'claude-opus-4-5',
        provider: 'bedrock',
        isAutoMode: true,
        isAutoModeSupported: () => false,
        toolFreeHelper: true,
      }),
    ).toBe('claude-opus-4-5')

    // #101: ModelPicker default step-down respects auto-mode guard
    const stepped = resolveDefaultPickerModelPick('claude-opus-4-7', {
      isAllowed: m => m.includes('opus-4-6'),
      isAutoMode: true,
      isAutoModeSupported: m => m.includes('opus-4-6'),
    })
    expect(stepped).toContain('opus-4-6')
    const blockedByAuto = resolveDefaultPickerModelPick('claude-opus-4-7', {
      isAllowed: m => m.includes('opus-4-6'),
      isAutoMode: true,
      isAutoModeSupported: () => false,
    })
    expect(blockedByAuto).toBeNull()

    // #30 IOt: 403 where original model probes 'accessible' (_Cs) must NOT fall back
    const err403 = makeApiError(403, 'Custom gateway policy block on model')
    expect(
      await probeUnrecognizedGatewayModelRefusalFallback(
        {
          model: 'us.anthropic.claude-opus-4-7',
          accessFallbackModel: 'us.anthropic.claude-opus-4-6',
          provider: 'bedrock',
          probeModelAccess: async m =>
            m === 'us.anthropic.claude-opus-4-7' ? 'accessible' : 'accessible',
        },
        err403,
      ),
    ).toBeUndefined()

    // #30 IOt: original refused, all candidates refused (iYl) -> undefined
    expect(
      await probeUnrecognizedGatewayModelRefusalFallback(
        {
          model: 'us.anthropic.claude-opus-4-7',
          accessFallbackModel: 'us.anthropic.claude-opus-4-6',
          provider: 'bedrock',
          probeModelAccess: async () => 'refused',
        },
        err403,
      ),
    ).toBeUndefined()

    // #30 IOt: original refused, candidate accessible -> returns fallback candidate
    expect(
      await probeUnrecognizedGatewayModelRefusalFallback(
        {
          model: 'us.anthropic.claude-opus-4-7',
          accessFallbackModel: 'us.anthropic.claude-opus-4-6',
          provider: 'bedrock',
          probeModelAccess: async m =>
            m === 'us.anthropic.claude-opus-4-6' ? 'accessible' : 'refused',
        },
        err403,
      ),
    ).toBe('us.anthropic.claude-opus-4-6')

    // #30 IOt: aborted signal throws APIUserAbortError
    const ac = new AbortController()
    ac.abort()
    await expect(
      probeUnrecognizedGatewayModelRefusalFallback(
        {
          model: 'us.anthropic.claude-opus-4-7',
          accessFallbackModel: 'us.anthropic.claude-opus-4-6',
          provider: 'bedrock',
          signal: ac.signal,
          probeModelAccess: async () => 'accessible',
        },
        err403,
      ),
    ).rejects.toThrow(APIUserAbortError)

    // #28/#29: resolveUnrecognizedGatewayModelRefusalFallback honors availableModels overrides
    expect(
      resolveUnrecognizedGatewayModelRefusalFallback(
        {
          model: 'us.anthropic.claude-opus-4-7',
          accessFallbackModel: 'us.anthropic.claude-opus-4-6',
          provider: 'bedrock',
          availableModels: ['us.anthropic.claude-opus-4-7'],
          isAvailableModelsEnforced: true,
        },
        err403,
      ),
    ).toBeUndefined()
  })

  test('CLAUDE_CODE_RETRY_WATCHDOG_END_AT_ADMIN_LIMIT stops watchdog on all 8 gold RCs admin-limit overage reasons', () => {
    expect(ADMIN_LIMIT_OVERAGE_REASONS.size).toBe(8)
    setEnv('CLAUDE_CODE_RETRY_WATCHDOG', '1')
    setEnv('CLAUDE_CODE_RETRY_WATCHDOG_END_AT_ADMIN_LIMIT', '1')

    for (const reason of ADMIN_LIMIT_OVERAGE_REASONS) {
      const err = makeApiError(429, 'rate limited', {
        'anthropic-ratelimit-unified-overage-disabled-reason': reason,
        'anthropic-ratelimit-unified-representative-claim': 'overage',
        'anthropic-ratelimit-unified-status': 'rejected',
      })
      expect(isSpendLimitOrOutOfCreditsError(err)).toBe(true)
    }

    // Not triggered when claim is five_hour (non-overage)
    const fiveHourErr = makeApiError(429, 'rate limited', {
      'anthropic-ratelimit-unified-overage-disabled-reason':
        'member_zero_credit_limit',
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-status': 'rejected',
    })
    expect(isSpendLimitOrOutOfCreditsError(fiveHourErr)).toBe(false)

    // Not triggered when env flag is off
    setEnv('CLAUDE_CODE_RETRY_WATCHDOG_END_AT_ADMIN_LIMIT', '0')
    const offErr = makeApiError(429, 'rate limited', {
      'anthropic-ratelimit-unified-overage-disabled-reason':
        'overage_not_provisioned',
      'anthropic-ratelimit-unified-representative-claim': 'overage',
      'anthropic-ratelimit-unified-status': 'rejected',
    })
    expect(isSpendLimitOrOutOfCreditsError(offErr)).toBe(false)
  })

  test('#12 Cto/pG cache-shared compact summary extraction handles qmo retries, split continuations, and API error messages', () => {
    const firstAttempt = makeAssistantMessage('<summary>truncated part 1')
    const retryPrompt = makeUserTextMessage(
      COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT,
    )
    const freshSummary = makeAssistantMessage(
      '<summary>complete retry</summary>',
    )
    const trailingChatter = makeAssistantMessage('Done!')
    const apiErr = makeAssistantMessage('<summary>bad</summary>', {
      isApiErrorMessage: true,
    })

    // Fresh summary after qmo slices past retry prompt, ignores api error, prefers <summary> over trailing chatter
    const picked = extractCompactSummaryMessage([
      firstAttempt,
      retryPrompt,
      freshSummary,
      trailingChatter,
      apiErr,
    ] as Message[])
    expect(picked).toBe(freshSummary)

    // Split closing continuation after qmo (`</summary>` without `<summary>`) keeps the message containing `<summary>`
    const splitTail = makeAssistantMessage('...rest of summary</summary>')
    expect(isSplitClosingSummaryContinuation([splitTail])).toBe(true)
    const splitPicked = extractCompactSummaryMessage([
      firstAttempt,
      retryPrompt,
      splitTail,
    ] as Message[])
    expect(splitPicked).toBe(firstAttempt)
  })

  test('#473 FileStateCache compare-only baselines & namedByCompaction survive clearForCompaction and clone/merge', () => {
    const cache = createFileStateCacheWithSizeLimit(50)
    cache.set('/tmp/alpha.ts', {
      content: 'const x = 1\n',
      timestamp: 1000,
      offset: undefined,
      limit: undefined,
    })
    cache.clearForCompaction()
    cache.markReadBeforeCompactionToCompareOnly('/tmp/alpha.ts')
    cache.markNamedByCompaction('/tmp/alpha.ts')

    expect(cache.readBeforeCompaction('/tmp/alpha.ts')).toBeUndefined()
    expect(
      cache.readBeforeCompactionToCompare('/tmp/alpha.ts')?.timestamp,
    ).toBe(1000)
    expect(cache.namedByCompaction('/tmp/alpha.ts')).toBe(true)

    // Survives a second compaction
    cache.clearForCompaction()
    expect(cache.readBeforeCompaction('/tmp/alpha.ts')).toBeUndefined()
    expect(
      cache.readBeforeCompactionToCompare('/tmp/alpha.ts')?.timestamp,
    ).toBe(1000)
    expect(cache.namedByCompaction('/tmp/alpha.ts')).toBe(true)

    // Survives clone and merge
    const cloned = cloneFileStateCache(cache)
    expect(cloned.readBeforeCompaction('/tmp/alpha.ts')).toBeUndefined()
    expect(
      cloned.readBeforeCompactionToCompare('/tmp/alpha.ts')?.timestamp,
    ).toBe(1000)
    expect(cloned.namedByCompaction('/tmp/alpha.ts')).toBe(true)

    const other = createFileStateCacheWithSizeLimit(50)
    other.markNamedByCompaction('/tmp/beta.ts')
    const merged = mergeFileStateCaches(cache, other)
    expect(merged.namedByCompaction('/tmp/alpha.ts')).toBe(true)
    expect(merged.namedByCompaction('/tmp/beta.ts')).toBe(true)
  })

  test('#104 isDeepTwilightEnabled & modelSupportsMidTurnUserAsHuman wired into getQueuedCommandAttachments and attachmentNormalizer', async () => {
    setEnv('CLAUDE_CODE_DEEP_TWILIGHT', '1')
    const attachmentsOn = await getQueuedCommandAttachments([
      {
        value: 'Mid-turn user instruction',
        mode: 'prompt',
      },
    ])
    const queuedOn = attachmentsOn.find(a => a.type === 'queued_command')
    expect(queuedOn?.type === 'queued_command' && queuedOn.hostsOwnTurn).toBe(
      true,
    )

    // On Opus 4.8+ -> hostsOwnTurn stays visible as human (non-meta)
    setEnv('ANTHROPIC_MODEL', 'claude-opus-4-8')
    const normalizedOpus48 = normalizeAttachmentForAPI(queuedOn!)
    expect(normalizedOpus48[0]?.isMeta).toBeUndefined()

    // On pre-Opus 4.8 (e.g. claude-sonnet-4-5) -> hostsOwnTurn is marked isMeta: true
    setEnv('ANTHROPIC_MODEL', 'claude-sonnet-4-5')
    const normalizedSonnet45 = normalizeAttachmentForAPI(queuedOn!)
    expect(normalizedSonnet45[0]?.isMeta).toBe(true)

    // When CLAUDE_CODE_DEEP_TWILIGHT=0 -> hostsOwnTurn is not set
    setEnv('CLAUDE_CODE_DEEP_TWILIGHT', '0')
    const attachmentsOff = await getQueuedCommandAttachments([
      {
        value: 'Mid-turn user instruction',
        mode: 'prompt',
      },
    ])
    const queuedOff = attachmentsOff.find(a => a.type === 'queued_command')
    expect(
      queuedOff?.type === 'queued_command' && queuedOff.hostsOwnTurn,
    ).toBeUndefined()
  })

  test('#331 & #445 Desktop Code tab gate for macOS container skip and single-string telemetry.forward_to fanout', async () => {
    // #331
    expect(
      isDesktopCodeTabForMacosContainerSkip({
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      }),
    ).toBe(true)
    expect(
      isDesktopCodeTabForMacosContainerSkip({
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
        CLAUDECODE: '1',
      }),
    ).toBe(false)
    expect(
      isDesktopCodeTabForMacosContainerSkip({
        CLAUDE_CODE_ENTRYPOINT: 'cli',
      }),
    ).toBe(false)
    // Underlying macOS container dir list still exists on macOS for find/grep
    expect(
      getMacosContainerDirs('macos', '/Users/alice').length,
    ).toBeGreaterThan(0)
    // Grep/Glob note & globs gated by Desktop Code tab
    expect(getMacosContainersDescriptionNote('macos', false)).toBe('')
    expect(getMacosContainersDescriptionNote('macos', true)).toContain(
      '~/Library/Containers',
    )
    expect(
      getMacosContainerExclusionGlobs(
        '/Users/alice',
        '/Users/alice',
        [],
        'macos',
        '/Users/alice',
        false,
      ),
    ).toEqual([])

    // #445
    const normalized = normalizeGatewayTelemetryDestinations({
      forward_to: 'http://127.0.0.1:4318',
      headers: { 'x-tenant': 'acme' },
      timeout_ms: 5000,
    })
    expect(normalized).toEqual([
      {
        url: 'http://127.0.0.1:4318',
        headers: { 'x-tenant': 'acme' },
        metrics: true,
        logs: true,
        traces: true,
      },
    ])

    const seen: string[] = []
    const gw = await startGatewayServer(
      parseGatewayConfig(`
listen:
  host: 127.0.0.1
  port: 0
telemetry:
  forward_to: http://127.0.0.1:4318
  headers:
    x-tenant: acme
`),
      {
        fetchImpl: async url => {
          seen.push(String(url))
          return new Response('{}', { status: 200 })
        },
      },
    )
    try {
      const res = await fetch(`${gw.url}/v1/metrics`, {
        method: 'POST',
        body: '{}',
      })
      expect(res.status).toBe(200)
      for (let i = 0; i < 20 && seen.length < 1; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      expect(seen).toEqual(['http://127.0.0.1:4318/v1/metrics'])
    } finally {
      await gw.close()
    }
  })

  test('permissions_external.txt matches official 2.1.334 structure', () => {
    const txt = readFileSync(
      join(
        import.meta.dir,
        '../permissions/yolo-classifier-prompts/permissions_external.txt',
      ),
      'utf8',
    )
    expect(txt.startsWith('## Environment')).toBe(true)
    expect(txt).toContain('## Definitions')
    expect(txt).toContain('## HARD BLOCK')
    expect(txt).toContain('## SOFT BLOCK')
    expect(txt).toContain('## ALLOW (exceptions)')
  })
})
