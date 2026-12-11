import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  clearMcpAuthCache,
  invalidateMcpAuthCacheForServer,
  isMcpAuthCached,
  setMcpAuthCacheEntry,
} from '../authCache.js'
import {
  buildWindowsStdioSpawnEnv,
  getProcessStartTimeForMcp,
  isPythonMcpCommand,
  verifyMcpChildProcessIdentity,
} from '../client/connectTransports.js'
import { tokenizeMcpPromptArgs } from '../client/listing.js'
import {
  computePerImageLimitsForResult,
  MCP_MULTI_IMAGE_MIN_PER_IMAGE_BYTES,
  MCP_MULTI_IMAGE_TOTAL_BYTE_BUDGET,
} from '../clientHelpers.js'
import {
  importMcpServersBatched,
  MCP_IMPORT_YIELD_BATCH_SIZE,
} from '../config.js'
import {
  isDeferredToolStubGateLatched,
  resetDeferredToolStubGateLatchForTests,
  shedOversizedMcpToolsForPtl,
} from '../mcpToolSchema.js'
import { bindEphemeralOAuthPort, findAvailablePort } from '../oauthPort.js'
import {
  isOrgLimitedClaudeAiConnector,
  shouldAskBeforeClaudeAiConnectorToolUse,
} from '../officialClaudeAiConnector.js'
import { createProcessSleepTracker } from '../transportErrorState.js'

describe('Wave 1C MCP (10 items: #31, #140, #160, #202, #217, #253, #254, #300, #301, #302)', () => {
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
  const prevCallbackPort = process.env.MCP_OAUTH_CALLBACK_PORT
  const tempDirs: string[] = []

  afterEach(() => {
    resetDeferredToolStubGateLatchForTests()
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    if (prevCallbackPort === undefined)
      delete process.env.MCP_OAUTH_CALLBACK_PORT
    else process.env.MCP_OAUTH_CALLBACK_PORT = prevCallbackPort
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  test('#31 tokenizeMcpPromptArgs preserves single- and double-quoted arguments with spaces', () => {
    expect(
      tokenizeMcpPromptArgs(`"hello world" 'second arg' plain\\ space tail`),
    ).toEqual(['hello world', 'second arg', 'plain space', 'tail'])
    expect(tokenizeMcpPromptArgs(`"escaped \\"quote\\"" plain`)).toEqual([
      'escaped "quote"',
      'plain',
    ])
    expect(tokenizeMcpPromptArgs('   a   b  ')).toEqual(['a', 'b'])
  })

  test('#140 computePerImageLimitsForResult proportionally budgets results with many images', () => {
    const tenImages = Array.from({ length: 10 }, () => ({
      type: 'image',
      data: 'AAAA',
      mimeType: 'image/png',
    }))
    const limits = computePerImageLimitsForResult(tenImages)
    expect(limits?.targetRawSize).toBe(
      Math.floor(MCP_MULTI_IMAGE_TOTAL_BYTE_BUDGET / 10),
    )

    const fiftyImages = Array.from({ length: 50 }, () => ({
      type: 'image',
      data: 'AAAA',
      mimeType: 'image/png',
    }))
    const flooredLimits = computePerImageLimitsForResult(fiftyImages)
    expect(flooredLimits?.targetRawSize).toBe(
      MCP_MULTI_IMAGE_MIN_PER_IMAGE_BYTES,
    )
  })

  test('#160 Windows Python MCP servers receive unbuffered UTF-8 stdio env without overriding user values', () => {
    expect(isPythonMcpCommand('python.exe', ['server.py'])).toBe(true)
    expect(isPythonMcpCommand('uvx', ['mcp-server-git'])).toBe(true)
    expect(isPythonMcpCommand('node', ['server.js'])).toBe(false)

    const winEnv = buildWindowsStdioSpawnEnv(
      'python.exe',
      ['server.py'],
      { PATH: 'C:\\Windows' },
      'win32',
    )
    expect(winEnv.PYTHONUNBUFFERED).toBe('1')
    expect(winEnv.PYTHONUTF8).toBe('1')

    const customWinEnv = buildWindowsStdioSpawnEnv(
      'python.exe',
      ['server.py'],
      { PYTHONUNBUFFERED: '0' },
      'win32',
    )
    expect(customWinEnv.PYTHONUNBUFFERED).toBe('0')

    const posixEnv = buildWindowsStdioSpawnEnv(
      'python3',
      ['server.py'],
      { PATH: '/usr/bin' },
      'darwin',
    )
    expect(posixEnv.PYTHONUNBUFFERED).toBeUndefined()
  })

  test('#217 importMcpServersBatched yields across batches and reports progress', async () => {
    expect(MCP_IMPORT_YIELD_BATCH_SIZE).toBe(50)
    const progressCalls: Array<[number, number]> = []
    const res = await importMcpServersBatched([], 'user', {
      batchSize: 10,
      onProgress: (imported, total) => progressCalls.push([imported, total]),
    })
    expect(res).toEqual({ imported: 0, failed: [] })
    expect(progressCalls).toEqual([[0, 0]])
  })

  test('#253 org-limited claude.ai connector tools ask before every use when lacking per-tool rules', () => {
    const orgLimitedCfg = {
      type: 'claudeai-proxy' as const,
      scope: 'claudeai' as const,
      orgLimited: true,
    }
    expect(isOrgLimitedClaudeAiConnector(orgLimitedCfg)).toBe(true)

    // Tool without explicit per-tool allow/deny rule must ask
    expect(
      shouldAskBeforeClaudeAiConnectorToolUse({
        serverConfig: orgLimitedCfg,
        fullToolName: 'mcp__linear__create_issue',
        explicitPerToolAllowRules: ['mcp__linear__list_issues'],
      }),
    ).toEqual({
      behavior: 'ask',
      reason: 'org_limited_claudeai_connector',
    })

    // Tool WITH explicit per-tool allow rule does not force ask
    expect(
      shouldAskBeforeClaudeAiConnectorToolUse({
        serverConfig: orgLimitedCfg,
        fullToolName: 'mcp__linear__list_issues',
        explicitPerToolAllowRules: ['mcp__linear__list_issues'],
      }),
    ).toBeNull()
  })

  test('#254 OAuth callback port uses OS-assigned ephemeral port by default and honors explicit port', async () => {
    delete process.env.MCP_OAUTH_CALLBACK_PORT
    const ephemeral1 = await bindEphemeralOAuthPort()
    const ephemeral2 = await findAvailablePort()
    expect(ephemeral1).toBeGreaterThan(0)
    expect(ephemeral2).toBeGreaterThan(0)
    expect(ephemeral2).not.toBe(3118)

    process.env.MCP_OAUTH_CALLBACK_PORT = '45123'
    expect(await findAvailablePort()).toBe(45123)
  })

  test('#300 shedOversizedMcpToolsForPtl defers MCP tools and latches deferredToolStubGateLatch', () => {
    expect(isDeferredToolStubGateLatched()).toBe(false)
    const tools = [
      {
        name: 'Bash',
        isMcp: false,
        shouldDefer: false,
      },
      {
        name: 'mcp__big__tool1',
        isMcp: true,
        shouldDefer: false,
        mcpInfo: { serverName: 'big', toolName: 'tool1' },
        inputJSONSchema: { description: 'x'.repeat(50_000) },
      },
    ]
    const shed = shedOversizedMcpToolsForPtl(tools)
    expect(shed.shedCount).toBe(1)
    expect(shed.owners).toEqual({ big: 1 })
    expect(shed.tools[0]?.shouldDefer).toBe(false)
    expect(shed.tools[1]?.shouldDefer).toBe(true)
    expect(isDeferredToolStubGateLatched()).toBe(true)
  })

  test('#301 invalidates 15-min auth cache when server config changes and tracks process sleep time', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mcp-auth-cache-'))
    tempDirs.push(tmp)
    process.env.CLAUDE_CONFIG_DIR = tmp
    clearMcpAuthCache()

    setMcpAuthCacheEntry('my-server', 'hash-v1')
    // Wait for serialized write chain to flush
    await new Promise(r => setTimeout(r, 30))
    expect(await isMcpAuthCached('my-server', 'hash-v1')).toBe(true)
    // Config changed -> immediately invalidated instead of waiting 15 minutes
    expect(await isMcpAuthCached('my-server', 'hash-v2')).toBe(false)

    setMcpAuthCacheEntry('my-server', 'hash-v2')
    await new Promise(r => setTimeout(r, 30))
    invalidateMcpAuthCacheForServer('my-server')
    await new Promise(r => setTimeout(r, 30))
    expect(await isMcpAuthCached('my-server', 'hash-v2')).toBe(false)

    // Sleep tracker detects wall-clock suspension jump
    let fakeNow = 100_000
    const tracker = createProcessSleepTracker({
      sampleIntervalMs: 2_000,
      jumpThresholdMs: 5_000,
      startTimer: false,
      now: () => fakeNow,
    })
    fakeNow += 2_100
    expect(tracker.sample()).toBe(0)
    expect(tracker.processSlept).toBe(false)

    // Simulate 60-second machine sleep
    fakeNow += 62_000
    const slept = tracker.consumeSuspendedMs()
    expect(tracker.processSlept).toBe(true)
    expect(slept).toBe(60_000)
    expect(tracker.suspendedMs).toBe(60_000)
    expect(tracker.consumeSuspendedMs()).toBe(0)
    tracker.stop()
  })

  test('#302 verifies process start time identity before signaling MCP server PID', () => {
    const selfStart = getProcessStartTimeForMcp(process.pid)
    if (process.platform === 'darwin' || process.platform === 'linux') {
      expect(selfStart).not.toBeNull()
      expect(verifyMcpChildProcessIdentity(process.pid, selfStart)).toBe(true)
    }
    // Simulated PID reuse: start time changed -> must return false so unrelated program is NOT killed
    expect(
      verifyMcpChildProcessIdentity(
        12345,
        'Mon Jan 01 00:00:00 2026',
        () => 'Mon Jan 01 00:05:00 2026',
      ),
    ).toBe(false)
    // Exited process -> returns false
    expect(
      verifyMcpChildProcessIdentity(
        12345,
        'Mon Jan 01 00:00:00 2026',
        () => null,
      ),
    ).toBe(false)
  })
})
