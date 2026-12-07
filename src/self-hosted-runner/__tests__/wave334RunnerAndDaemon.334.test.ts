/**
 * Wave 4A (2.1.331 → 2.1.334) regression tests:
 * Self-Hosted Runner (#50, #56, #108, #109, #285, #422, #443)
 * and Background Daemon (#294, #308, #528).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import type { AxiosInstance } from 'axios'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { computeBgSessionCredentialAnchor } from '../../daemon/bgSessionCredential.js'
import {
  formatDaemonSettleLogLine,
  formatMacOsPreInitPrivacyHint,
  MACOS_SPARE_EPERM_RE,
} from '../../daemon/bgWorker.js'
import {
  type BgJobState,
  patchBgJobStateLocked,
  readBgJobState,
  updateJobCwdLocked,
  updateJobInFlightLocked,
  updateJobResumeSessionIdLocked,
  withOwnJobStateLock,
  writeBgJobState,
} from '../../daemon/jobState.js'
import {
  getWebFetchSilenceMs,
  WebFetchSilenceWatchdog,
} from '../../tools/WebFetchTool/utils.js'
import {
  buildRelaunchProcessEnv,
  consumeGcTimerForThisProcessEnv,
  updateBgRespawnFlag,
} from '../../utils/cliRelaunch.js'
import {
  clearHookEventState,
  emitHookProgress,
  emitHookResponse,
  emitHookStarted,
  enableStopHookEventsFromEnv,
  type HookExecutionEvent,
  registerHookEventHandler,
} from '../../utils/hooks/hookEvents.js'
import {
  isProjectScopeBlockedEnvVar,
  PROJECT_SCOPE_BLOCKED_ENV_VARS,
} from '../../utils/managedEnvConstants.js'
import {
  getPowerShellParseScriptBody,
  isPowerShellLibraryLoadGuardEnabled,
  POWERSHELL_LIBRARY_LOAD_GUARD_PREAMBLE,
} from '../../utils/powershell/parser.js'
import {
  drainSdkEvents,
  resetSdkEventQueueForTests,
} from '../../utils/sdkEventQueue.js'
import {
  notifySessionStateChanged,
  resetSessionStateForTests,
} from '../../utils/sessionState.js'
import {
  getBgInFlightRegistry,
  setBgInFlightRegistry,
  snapshotInFlightForTurnEnd,
} from '../../utils/bgNeedsInputBridge.js'
import {
  buildJFaInFlightSnapshot,
  hasRunningSubagentShell,
} from '../../utils/task/jfaInFlightStamp.js'
import { GH_STANDIN_REQUEST_TIMEOUT_MS } from '../ghStandin.js'
import {
  buildSessionTokenFileReloadSnippet,
  checkGitForSigning,
  GIT_PROXY_CRED_HELPER_CONTENT,
  GitVersionTimeoutError,
  readGitVersion,
} from '../gitConfigure.js'
import {
  ensureCloneOriginUrl,
  GIT_NO_HOST_CONFIG_ENV,
  mountCredHelperSnippet,
  proxyTokenCredHelperSnippet,
  type GitRepoCtx,
} from '../gitPrepare.js'
import {
  emptySessionQueueWaits,
  emptySpawnHookDurations,
  formatOrchestratorHelp,
  type OrchestratorHealthState,
  parseOrchestratorArgs,
  startOrchestratorHealthServer,
} from '../orchestrator.js'
import {
  createCallTimedSignal,
  createSelfHostedRunnerApi,
  DEFAULT_RUNNER_API_CALL_LIMIT_MS,
  emptyRunnerErrorCounts,
} from '../runnerApi.js'
import { redactLogText } from '../runnerUtils.js'
import { writeSessionIngressToken } from '../sessionSeed.js'
import {
  buildDoctorSystemPrompt,
  buildSetupDoctorChildArgs,
  buildSetupSystemPrompt,
  formatSetupHelp,
  promptForSetupEnvironmentKey,
  saveSetupEnvironmentKey,
  SETUP_FIRST_MESSAGE_WITH_KEY,
  validateEnvironmentKeyForSetup,
} from '../setupDoctor.js'
import {
  createTokenRefreshScheduler,
  decodeJwtPayload,
  decodeRunnerTokenExpirySeconds,
  isAnthropicOAuthToken,
} from '../tokenRefresh.js'
import {
  DRAIN_RESPONSE_MAX_BYTES,
  DRAIN_RESPONSE_TIMEOUT_MS,
  drainResponseBody,
} from '../workHintsSse.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeJwt(
  payload: Record<string, unknown>,
  prefix = 'sk-ant-si-',
): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${prefix}${hdr}.${body}.sig`
}

describe('Wave 4A (2.1.332–2.1.334): Self-Hosted Runner', () => {
  test('#50: ensureCloneOriginUrl handles missing .git with host includeIf gitdir:/onbranch: cleanly', async () => {
    const repoDir = makeTempDir('shr-50-repo-')
    const calls: Array<{
      cwd: string
      args: string[]
      env?: NodeJS.ProcessEnv
    }> = []
    const fakeRunGit = (async (
      _ctx: GitRepoCtx,
      cwd: string,
      args: string[],
      extraEnv?: NodeJS.ProcessEnv,
      _hardCapMs?: number,
      exitInfo?: { exitCode?: number | null; wroteStderr?: boolean },
    ): Promise<string> => {
      calls.push({ cwd, args, env: extraEnv })
      if (args.includes('rev-parse')) {
        if (args.includes('--git-dir')) {
          throw new Error(
            `git rev-parse failed: fatal: not a git repository: '${join(repoDir, '.git')}'`,
          )
        }
        throw new Error(
          'git rev-parse failed: fatal: not a git repository (or any of the parent directories): .git',
        )
      }
      // Missing remote.origin.* exits 1 without stderr
      if (exitInfo) {
        exitInfo.exitCode = 1
        exitInfo.wroteStderr = false
      }
      throw new Error('git config exited with code 1')
    }) as unknown as typeof import('../gitPrepare.js').runGitPrepare

    const existed = await ensureCloneOriginUrl(
      {
        repoPath: repoDir,
        gitURL: 'https://github.com/org/repo.git',
        authURL: 'https://github.com/org/repo.git',
        originURL: 'https://github.com/org/repo.git',
        onDebug: () => {},
      },
      fakeRunGit,
    )
    expect(existed).toBe(false)
    // Config check when repoMissing runs without --git-dir from root and then probes with GIT_NO_HOST_CONFIG_ENV
    expect(GIT_NO_HOST_CONFIG_ENV.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(GIT_NO_HOST_CONFIG_ENV.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(calls.some(c => c.env?.GIT_CONFIG_NOSYSTEM === '1')).toBe(true)
  })

  test('#56: hung git --version reports timeout reason instead of missing git on PATH', async () => {
    await expect(
      readGitVersion(30, async () => {
        await new Promise(r => setTimeout(r, 200))
        return { stdout: '', stderr: '', code: null, timedOut: true }
      }),
    ).rejects.toBeInstanceOf(GitVersionTimeoutError)

    const timeoutMsg = await checkGitForSigning(
      () => {},
      15_000,
      async ms => {
        throw new GitVersionTimeoutError('git --version', ms)
      },
    )
    expect(timeoutMsg).toBe(
      '`git --version` did not answer within 15 s. Check for a git wrapper that waits, or a mount that hangs',
    )
    expect(timeoutMsg).not.toContain('PATH')

    const tooOldMsg = await checkGitForSigning(
      () => {},
      15_000,
      async () => 'git version 2.33.1\n',
    )
    expect(tooOldMsg).toContain('requires git >= 2.34')

    const okMsg = await checkGitForSigning(
      () => {},
      15_000,
      async () => 'git version 2.45.0\n',
    )
    expect(okMsg).toBeUndefined()
  })

  test('#108: oat02- prefix supported identically to oat01- and whole token value masked in logs', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const oat01 = makeFakeJwt({ exp, sub: 'u1' }, 'sk-ant-oat01-')
    const oat02 = makeFakeJwt({ exp, sub: 'u2' }, 'sk-ant-oat02-')

    expect(isAnthropicOAuthToken(oat01)).toBe(true)
    expect(isAnthropicOAuthToken(oat02)).toBe(true)
    expect(isAnthropicOAuthToken('sk-ant-api03-abc')).toBe(false)

    expect(decodeJwtPayload(oat01)?.sub).toBe('u1')
    expect(decodeJwtPayload(oat02)?.sub).toBe('u2')
    expect(decodeRunnerTokenExpirySeconds(oat01)).toBe(exp)
    expect(decodeRunnerTokenExpirySeconds(oat02)).toBe(exp)

    // redactLogText masks the entire sk-ant-oat02-... value (no prefix leak!)
    const scrubbed = redactLogText(
      `Authorization failed for ${oat02} and ${oat01}`,
    )
    expect(scrubbed).not.toContain('sk-ant-oat02')
    expect(scrubbed).not.toContain('sk-ant-oat01')
    expect(scrubbed).toContain('[REDACTED]')

    // tokenRefresh scheduler logs must not leak any prefix characters
    const logs: string[] = []
    const scheduler = createTokenRefreshScheduler({
      label: 'runner',
      getAccessToken: async () => oat02,
      onRefresh: () => {},
      onLog: msg => logs.push(msg),
    })
    scheduler.schedule('sess_1', 'sk-ant-oat02-not-a-jwt-secret')
    scheduler.cancelAll()
    expect(logs.some(l => l.includes('sk-ant-oat02'))).toBe(false)
    expect(logs.some(l => l.includes('[REDACTED]'))).toBe(true)

    // bgSessionCredential treats oat02 identically to oat01
    const anchor = computeBgSessionCredentialAnchor({
      CLAUDE_CODE_OAUTH_TOKEN: oat02,
    })
    expect(anchor.isOauthTokenEnv).toBe(true)
    expect(anchor.usesShellSecret).toBe(true)
  })

  test('#109: setup validates, hides, and saves environment key to ~/claude-runner-<last6>.key', async () => {
    expect(formatSetupHelp()).toContain(
      'With no args, on macOS and Linux, it first asks for the environment key, hides it,',
    )

    const validKey = makeFakeJwt(
      { 'ccr:role': 'pool_member', 'ccr:pool_id': 'ccpool_abcdef123456' },
      'sk-ant-si-',
    )
    expect(validateEnvironmentKeyForSetup(validKey)).toBe('ccpool_abcdef123456')
    expect(validateEnvironmentKeyForSetup('not-a-key')).toBeNull()

    const fakeHome = makeTempDir('shr-setup-home-')
    const saved = await saveSetupEnvironmentKey(validKey, fakeHome)
    expect(typeof saved).toBe('object')
    if (typeof saved === 'object') {
      expect(saved.environmentId).toBe('ccpool_abcdef123456')
      expect(saved.file).toBe('~/claude-runner-123456.key')
      const fullPath = join(fakeHome, 'claude-runner-123456.key')
      expect(existsSync(fullPath)).toBe(true)
      expect(readFileSync(fullPath, 'utf8').trim()).toBe(validKey)
      if (process.platform !== 'win32') {
        expect(statSync(fullPath).mode & 0o077).toBe(0)
      }
    }

    // Re-pasting the same key succeeds cleanly; a different key for same suffix fails
    const reSaved = await saveSetupEnvironmentKey(validKey, fakeHome)
    expect(typeof reSaved).toBe('object')

    // Interactive prompt on macOS/Linux reads from input stream, hides output, and saves
    const input = new PassThrough()
    const outLines: string[] = []
    const promptPromise = promptForSetupEnvironmentKey(
      'https://claude.ai',
      line => outLines.push(line),
      {
        platform: 'linux',
        isTtyFn: () => true,
        input,
        homeDir: makeTempDir('shr-setup-prompt-'),
      },
    )
    input.write(`${validKey}\n`)
    input.end()
    const prompted = await promptPromise
    expect(prompted).toEqual({
      environmentId: 'ccpool_abcdef123456',
      file: '~/claude-runner-123456.key',
    })
    expect(outLines.some(l => l.includes('Nothing shows as you paste'))).toBe(
      true,
    )

    // System prompt and child args switch to saved-key Phase 1 step 2 + key read deny rules
    const promptText = buildSetupSystemPrompt('https://claude.ai', {
      environmentId: 'ccpool_abcdef123456',
      file: '~/claude-runner-123456.key',
    })
    expect(promptText).toContain('The environment exists.')
    expect(promptText).toContain('ccpool_abcdef123456')

    const childArgs = buildSetupDoctorChildArgs({
      kind: 'setup',
      argv: [],
      execArgs: [],
      savedKey: {
        environmentId: 'ccpool_abcdef123456',
        file: '~/claude-runner-123456.key',
      },
    })
    expect(childArgs).toContain(SETUP_FIRST_MESSAGE_WITH_KEY)
    expect(
      childArgs.some(a =>
        a.includes('--disallowedTools=Read(~/claude-runner-*.key)'),
      ),
    ).toBe(true)
  })

  test('#285: git credential helpers reload $CLAUDE_SESSION_INGRESS_TOKEN_FILE & writes are atomic', async () => {
    const snippet = buildSessionTokenFileReloadSnippet()
    expect(snippet).toContain('CLAUDE_SESSION_INGRESS_TOKEN_FILE')
    expect(snippet).toContain('CLAUDE_CODE_SESSION_ACCESS_TOKEN')
    expect(GIT_PROXY_CRED_HELPER_CONTENT).toContain(snippet)
    expect(
      proxyTokenCredHelperSnippet('CLAUDE_CODE_SESSION_ACCESS_TOKEN'),
    ).toContain('CLAUDE_SESSION_INGRESS_TOKEN_FILE')
    expect(mountCredHelperSnippet()).toContain('username=x-access-token')
    expect(mountCredHelperSnippet()).toContain(
      'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
    )

    const tokenDir = makeTempDir('shr-token-dir-')
    const tokenPath = join(tokenDir, 'session_ingress_token')
    expect(await writeSessionIngressToken(tokenPath, 'tok_v1', () => {})).toBe(
      true,
    )
    expect(readFileSync(tokenPath, 'utf8')).toBe('tok_v1')
    expect(await writeSessionIngressToken(tokenPath, 'tok_v2', () => {})).toBe(
      true,
    )
    expect(readFileSync(tokenPath, 'utf8')).toBe('tok_v2')
  })

  test('#422: orchestrator accepts --health-host 127.0.0.1, rejects other values, and binds loopback', async () => {
    const parsed = parseOrchestratorArgs([
      '--hooks-dir',
      '/tmp/hooks',
      '--health-host',
      '127.0.0.1',
    ])
    expect(parsed.healthHost).toBe('127.0.0.1')
    expect(() =>
      parseOrchestratorArgs([
        '--hooks-dir',
        '/tmp/hooks',
        '--health-host',
        '0.0.0.0',
      ]),
    ).toThrow(/--health-host must be 127\.0\.0\.1/)

    expect(formatOrchestratorHelp()).toContain('--health-host 127.0.0.1')
    expect(buildDoctorSystemPrompt()).toContain('--health-host 127.0.0.1')

    const logs: string[] = []
    const state: OrchestratorHealthState = {
      orchestratorUuid: 'orch-1',
      hostname: 'host-1',
      version: '2.1.334',
      pool_id: 'ccpool_1',
      connected: true,
      last_poll_at: 0,
      last_hint_at: 0,
      last_hook_ok_at: 0,
      last_warm_hook_ok_at: 0,
      last_error: null,
      clock_skew_ms: null,
      queue_counts: null,
      pool_pending_session_count: null,
      pool_active_session_count: null,
      warm_hints_dispatched: 0,
      spawnHooks: { ok: 0, retryable: 0, nonRetryable: 0 },
      pollErrors: emptyRunnerErrorCounts(),
      spawnHookDurations: emptySpawnHookDurations(),
      sessionQueueWaits: emptySessionQueueWaits(),
      scm_connector: null,
    }
    const server = startOrchestratorHealthServer(
      0,
      state,
      msg => logs.push(msg),
      '127.0.0.1',
    )
    await new Promise<void>(resolve => server.once('listening', resolve))
    const addr = server.address()
    expect(typeof addr === 'object' && addr !== null).toBe(true)
    if (typeof addr === 'object' && addr !== null) {
      expect(addr.address).toBe('127.0.0.1')
      expect(logs.some(l => l.includes('listening on 127.0.0.1:'))).toBe(true)
    }
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  test('#443: runnerApi defaults to 60s call ceiling, enforces timeout, and drainResponseBody cancels stalled error bodies', async () => {
    expect(DEFAULT_RUNNER_API_CALL_LIMIT_MS).toBe(60_000)
    expect(GH_STANDIN_REQUEST_TIMEOUT_MS).toBe(300_000)
    expect(DRAIN_RESPONSE_MAX_BYTES).toBe(65_536)
    expect(DRAIN_RESPONSE_TIMEOUT_MS).toBe(3_000)

    const timed = createCallTimedSignal(undefined, {
      timeoutMs: 30,
      refTimer: false,
    })
    await new Promise(r => setTimeout(r, 60))
    expect(timed.signal.aborted).toBe(true)
    timed.cleanup()

    const hangingHttp = {
      post: () => new Promise(() => {}),
      get: () => new Promise(() => {}),
      put: () => new Promise(() => {}),
    } as unknown as AxiosInstance
    const api = createSelfHostedRunnerApi({
      baseUrl: 'https://api.example.test',
      poolSecret: 'secret',
      http: hangingHttp,
      callLimitMs: 40,
    })
    await expect(api.registerRunner()).rejects.toThrow(
      /no whole answer within 0\.04 seconds/,
    )

    // drainResponseBody stops cleanly on timeout even when stream never closes
    let canceled = false
    const stalledStream = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true
      },
    })
    await drainResponseBody(
      { body: stalledStream },
      { maxBytes: 1024, timeoutMs: 25 },
    )
    expect(canceled).toBe(true)
  })
})

describe('Wave 4A (2.1.333–2.1.334): Background Daemon', () => {
  test('#294: turn-end inFlight snapshot clears queued=0 when no queued commands and no subagent shells', () => {
    const prev = getBgInFlightRegistry()
    try {
      setBgInFlightRegistry({
        tasks: 0,
        queued: 1,
        kinds: [],
        hasQueued: () => false,
        hasSubagentShell: false,
      })
      const snap = snapshotInFlightForTurnEnd()
      expect(snap.queued).toBe(0)

      setBgInFlightRegistry({
        tasks: 0,
        queued: 1,
        kinds: [],
        hasQueued: () => false,
        hasSubagentShell: true,
      })
      const withShell = snapshotInFlightForTurnEnd()
      expect(withShell.queued).toBe(1)

      const fakeTasks = {
        sh1: {
          id: 'sh1',
          type: 'local_bash',
          status: 'running',
          isBackgrounded: true,
          shellCommand: null,
          description: 'subagent cmd',
          command: 'sleep 10',
          startTime: Date.now(),
          outputFile: '/tmp/out',
          outputOffset: 0,
          notified: false,
          toolUseId: 'tu_1',
          agentId: 'agent_child',
        },
      } as unknown as Parameters<typeof hasRunningSubagentShell>[0]
      expect(hasRunningSubagentShell(fakeTasks)).toBe(true)

      const jfaSnap = buildJFaInFlightSnapshot({
        tasks: fakeTasks,
        queued: 0,
      })
      expect(jfaSnap.hasSubagentShell).toBe(true)
    } finally {
      setBgInFlightRegistry(prev)
    }
  })

  test('#308: daemon startup failure log line & macOS Privacy & Security EPERM hint', () => {
    const sampleErr =
      "[bg-spare] post-claim init failed: EPERM: operation not permitted, chdir '/Users/me/Desktop'"
    expect(MACOS_SPARE_EPERM_RE.test(sampleErr)).toBe(true)
    const hint = formatMacOsPreInitPrivacyHint({
      exitCause: 'spare_postclaim:EPERM',
      preInitOutputText: sampleErr,
      cwd: '/Users/me/Desktop',
      platform: 'darwin',
    })
    expect(hint).toContain('Privacy & Security')
    expect(hint).toContain('/Users/me/Desktop')

    const line = formatDaemonSettleLogLine({
      short: 'job12345',
      outcome: 'crashed',
      detail: 'exited with code 1',
      preInitOutput: 'Error: EACCES permission denied on /Users/me/Desktop',
    })
    expect(line).toContain('job12345')
    expect(line).toContain('EACCES permission denied')
  })

  test('#528: atomic locked field updates for /cd and /clear preserve concurrent status changes', async () => {
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const dir = makeTempDir('daemon-528-')
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const short = 'j528test'
      const now = new Date().toISOString()
      const initial: BgJobState = {
        state: 'working',
        detail: 'running',
        tempo: 'idle',
        intent: 'test job',
        sessionId: 'sess_init_1',
        cwd: '/tmp/orig',
        template: 'default',
        inFlight: { tasks: 1, queued: 1, kinds: ['bash'] },
        createdAt: now,
        updatedAt: now,
        firstTerminalAt: null,
        output: null,
        children: null,
        respawnFlags: [],
      }
      writeBgJobState(short, initial)

      // Concurrent status transition to blocked
      const patched = await patchBgJobStateLocked(short, {
        state: 'blocked',
        needs: 'approval needed',
      })
      expect(patched?.state).toBe('blocked')

      // /cd updates ONLY cwd without clobbering state='blocked'
      const afterCd = await updateJobCwdLocked(short, '/tmp/new-dir')
      expect(afterCd?.cwd).toBe('/tmp/new-dir')
      expect(afterCd?.state).toBe('blocked')
      expect(afterCd?.needs).toBe('approval needed')

      // /clear updates ONLY resumeSessionId without clobbering state='blocked' or cwd
      const afterClear = await updateJobResumeSessionIdLocked(
        short,
        'sess_fresh_1',
      )
      expect(afterClear?.resumeSessionId).toBe('sess_fresh_1')
      expect(afterClear?.cwd).toBe('/tmp/new-dir')
      expect(afterClear?.state).toBe('blocked')

      // updateJobInFlightLocked updates inFlight cleanly (even when settled if includeSettled: true)
      const afterInFlight = await updateJobInFlightLocked(
        short,
        { count: 0, kinds: [], queued: 0 },
        { includeSettled: true },
      )
      expect(afterInFlight?.inFlight?.queued).toBe(0)
      expect(afterInFlight?.inFlight?.tasks).toBe(0)
      expect(readBgJobState(short)?.cwd).toBe('/tmp/new-dir')
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    }
  })

  test('withOwnJobStateLock: zero unhandledRejection on sync/async failure and serializes synchronous re-entrant calls', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(
        withOwnJobStateLock('rej-key', () => {
          throw new Error('sync boom')
        }),
      ).rejects.toThrow('sync boom')

      await expect(
        withOwnJobStateLock('rej-key', async () => {
          await Promise.resolve()
          throw new Error('async boom')
        }),
      ).rejects.toThrow('async boom')

      // Flush macrotask turn to ensure no stray unhandledRejection fires
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])

      // Synchronous re-entrancy: calling withOwnJobStateLock inside an
      // uncontended fn must queue behind the active lock rather than running
      // concurrently or clobbering the queue map.
      const order: string[] = []
      let innerPromise: Promise<void> | undefined
      const outerPromise = withOwnJobStateLock('reentrant-key', () => {
        order.push('outer:start')
        innerPromise = withOwnJobStateLock('reentrant-key', async () => {
          order.push('inner:start')
          await Promise.resolve()
          order.push('inner:end')
        })
        order.push('outer:end')
      })
      const thirdPromise = withOwnJobStateLock('reentrant-key', () => {
        order.push('third')
      })
      await Promise.all([outerPromise, innerPromise, thirdPromise])
      expect(order).toEqual([
        'outer:start',
        'outer:end',
        'inner:start',
        'inner:end',
        'third',
      ])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('updateBgRespawnFlag: reports expected change when lock is contended and applies patch after lock releases', async () => {
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const dir = makeTempDir('daemon-respawn-contended-')
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const short = 'jcontended'
      const now = new Date().toISOString()
      writeBgJobState(short, {
        state: 'working',
        detail: 'running',
        tempo: 'active',
        intent: 'test',
        sessionId: 'sess_contended',
        cwd: dir,
        template: 'default',
        createdAt: now,
        updatedAt: now,
        firstTerminalAt: null,
        output: null,
        children: null,
        respawnFlags: ['--verbose', '--permission-mode', 'default'],
      })

      let releaseHolder!: () => void
      const holderReady = new Promise<void>(resolve => {
        releaseHolder = resolve
      })
      const holderPromise = withOwnJobStateLock(short, async () => {
        await holderReady
        const cur = readBgJobState(short)
        if (cur) {
          writeBgJobState(short, { ...cur, detail: 'holder-updated' })
        }
      })

      // While holder owns the lock, updateBgRespawnFlag queues its patch and
      // still returns true (expected change) instead of falsely returning false.
      const changed = updateBgRespawnFlag(
        '--permission-mode',
        [],
        'acceptEdits',
        {
          CLAUDE_JOB_DIR: join(dir, 'jobs', short),
          CLAUDE_CODE_SESSION_KIND: 'bg',
        },
      )
      expect(changed).toBe(true)

      releaseHolder()
      await holderPromise
      // Drain the queued respawn-flag update
      await withOwnJobStateLock(short, () => {})

      const finalState = readBgJobState(short)
      expect(finalState?.detail).toBe('holder-updated')
      expect(finalState?.respawnFlags).toEqual([
        '--verbose',
        '--permission-mode',
        'acceptEdits',
      ])
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    }
  })

  test('#66: notifySessionStateChanged emits hostState.currentState on SDK stream when preservePendingAction keeps requires_action', () => {
    const prevEmit = process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS
    process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1'
    resetSessionStateForTests()
    resetSdkEventQueueForTests()
    try {
      notifySessionStateChanged('requires_action', {
        tool_name: 'AskUserQuestion',
        action_description: 'Need approval',
        tool_use_id: 'tu_66',
        request_id: 'req_66',
      })
      // Clear initial event, then transition to idle with preservePendingAction: true
      drainSdkEvents()
      notifySessionStateChanged('idle', undefined, {
        preservePendingAction: true,
      })
      const events = drainSdkEvents()
      const stateEvent = events.find(
        e => e.type === 'system' && e.subtype === 'session_state_changed',
      ) as { state?: string } | undefined
      expect(stateEvent?.state).toBe('requires_action')
    } finally {
      if (prevEmit === undefined) {
        delete process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS
      } else {
        process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = prevEmit
      }
      resetSessionStateForTests()
      resetSdkEventQueueForTests()
    }
  })

  test('2.1.334 CLI env vars: WebFetch silence watchdog, PowerShell library load guard, Stop hook events, GC timer & relaunch seat launch', async () => {
    // 1. CLAUDE_CODE_WEBFETCH_SILENCE_MS
    const prevSilence = process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS
    try {
      delete process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS
      // Updated in 2.1.336 (#210): default silence timeout is 30_000ms; '0' disables it.
      expect(getWebFetchSilenceMs()).toBe(30_000)
      process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '0'
      expect(getWebFetchSilenceMs()).toBe(0)
      process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '250'
      expect(getWebFetchSilenceMs()).toBe(1000)
      process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = '4500'
      expect(getWebFetchSilenceMs()).toBe(4500)

      const wd = new WebFetchSilenceWatchdog(25)
      try {
        expect(wd.signal.aborted).toBe(false)
        await new Promise(resolve => setTimeout(resolve, 45))
        expect(wd.signal.aborted).toBe(true)
        expect(wd.timings().timeout_ms).toBe(25)
      } finally {
        wd.stop()
      }
    } finally {
      if (prevSilence === undefined) {
        delete process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS
      } else {
        process.env.CLAUDE_CODE_WEBFETCH_SILENCE_MS = prevSilence
      }
    }

    // 2. CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD
    const prevPsGuard =
      process.env.CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD
    try {
      delete process.env.CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD
      expect(isPowerShellLibraryLoadGuardEnabled()).toBe(true)
      expect(getPowerShellParseScriptBody()).toContain(
        POWERSHELL_LIBRARY_LOAD_GUARD_PREAMBLE,
      )
      process.env.CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD = '1'
      expect(isPowerShellLibraryLoadGuardEnabled()).toBe(false)
      expect(getPowerShellParseScriptBody()).not.toContain(
        POWERSHELL_LIBRARY_LOAD_GUARD_PREAMBLE,
      )
    } finally {
      if (prevPsGuard === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD
      } else {
        process.env.CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD =
          prevPsGuard
      }
    }

    // 3. CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS
    const prevStopHooks = process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS
    clearHookEventState()
    try {
      const seen: HookExecutionEvent[] = []
      registerHookEventHandler(ev => seen.push(ev))
      process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS = '1'
      enableStopHookEventsFromEnv()
      expect(process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS).toBeUndefined()

      emitHookStarted('h1', 'stop-hook', 'Stop')
      emitHookProgress({
        hookId: 'h1',
        hookName: 'stop-hook',
        hookEvent: 'Stop',
        stdout: 'chunk',
        stderr: '',
        output: 'chunk',
      })
      emitHookResponse({
        hookId: 'h1',
        hookName: 'stop-hook',
        hookEvent: 'Stop',
        output: 'done',
        stdout: 'done',
        stderr: '',
        outcome: 'success',
      })
      emitHookStarted('h2', 'other-hook', 'PreToolUse')
      expect(seen.map(e => `${e.hookEvent}:${e.type}`)).toEqual([
        'Stop:started',
        'Stop:response',
      ])
    } finally {
      clearHookEventState()
      if (prevStopHooks === undefined) {
        delete process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS
      } else {
        process.env.CLAUDE_CODE_EMIT_STOP_HOOK_EVENTS = prevStopHooks
      }
    }

    // 4. CLAUDE_CODE_GC_TIMER_FOR_THIS_PROCESS
    const fakeEnv: NodeJS.ProcessEnv = {
      BUN_GC_TIMER_INTERVAL: '5000',
      CLAUDE_CODE_GC_TIMER_FOR_THIS_PROCESS: '1',
      KEEP_ME: 'yes',
    }
    expect(consumeGcTimerForThisProcessEnv(fakeEnv)).toBe(true)
    expect(fakeEnv.BUN_GC_TIMER_INTERVAL).toBeUndefined()
    expect(fakeEnv.CLAUDE_CODE_GC_TIMER_FOR_THIS_PROCESS).toBeUndefined()
    expect(fakeEnv.KEEP_ME).toBe('yes')
    expect(consumeGcTimerForThisProcessEnv(fakeEnv)).toBe(false)

    // 5. CLAUDE_CODE_RELAUNCH_SEAT_LAUNCH & managedEnvConstants
    const relaunched = buildRelaunchProcessEnv({
      processEnv: {
        CLAUDE_CODE_RELAUNCH_SEAT_LAUNCH: '{"handed":true}',
        OTHER_VAR: 'keep',
      },
    })
    expect(relaunched.CLAUDE_CODE_RELAUNCH_SEAT_LAUNCH).toBeUndefined()
    expect(relaunched.OTHER_VAR).toBe('keep')

    expect(
      PROJECT_SCOPE_BLOCKED_ENV_VARS.has(
        'CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD',
      ),
    ).toBe(true)
    expect(
      isProjectScopeBlockedEnvVar(
        'CLAUDE_CODE_DISABLE_POWERSHELL_LIBRARY_LOAD_GUARD',
        '1',
      ),
    ).toBe(true)
    expect(
      isProjectScopeBlockedEnvVar('CLAUDE_CODE_RELAUNCH_SEAT_LAUNCH', '1'),
    ).toBe(true)
    expect(
      isProjectScopeBlockedEnvVar('CLAUDE_CODE_DISABLE_SUBAGENT_NAMES', '1'),
    ).toBe(false)
    expect(
      isProjectScopeBlockedEnvVar('CLAUDE_CODE_DISABLE_SUBAGENT_NAMES', '0'),
    ).toBe(true)
    expect(
      isProjectScopeBlockedEnvVar('CLAUDE_CODE_DISABLE_IN_PLACE_DELTAS', '1'),
    ).toBe(false)
    expect(
      isProjectScopeBlockedEnvVar('CLAUDE_CODE_DISABLE_IN_PLACE_DELTAS', '0'),
    ).toBe(true)
  })
})
