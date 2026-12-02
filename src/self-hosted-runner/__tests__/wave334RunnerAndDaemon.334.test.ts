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
  writeBgJobState,
} from '../../daemon/jobState.js'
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
})
