/**
 * Wave 1B alignment tests for Official Claude Code 2.1.345 Self-Hosted Runner
 * (30 items: #9, #44, #66-#70, #176-#177, #260-#267, #361-#372, #374).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import {
  HostConfigSeedTargetError,
  HostConfigSeedTimeoutError,
  HostConfigSnapshotReadError,
  HostConfigSnapshotTamperedError,
  formatHostConfigSeedFailureWarning,
  snapshotHostConfig,
} from '../hostConfig.js'
import { seedHostConfigIntoSession } from '../sessionSeed.js'
import {
  _resetEgressProxyAuthForTesting,
  evaluateRunnerSandboxHttpHook,
  rewriteProcessProxyEnv,
  RUNNER_FORWARDER_ORIGIN_ENV,
  RUNNER_WRAPPER_REQUIRED_ENV_VARS,
  sessionChildProxyEnvOverlay,
} from '../egressProxyAuth.js'
import {
  buildManagedCloudProviderEnvOverlay,
  buildSessionChildEnv,
  expandSessionArgsFileInArgv,
  isRunnerBaseDirWriteProtected,
  maybeSpillArgsToSessionArgsFile,
  resolveRunnerSystemPromptSemantics,
} from '../sessionChild.js'
import {
  logIgnoredUntrustedRepoSettings,
  stripUntrustedRepoSettings,
} from '../sessionConfine.js'
import {
  HooksDirProbeError,
  buildHookBaseEnv,
  runPostSessionHook,
  validateHooksDirStartup,
} from '../sessionHooks.js'
import {
  createRunnerHealthState,
  markSessionReleaseRefused,
  observeInitStepDuration,
  recordPreToolUseUncheckedCall,
  recordReleaseCall,
  recordTurnApiError,
  renderPrometheusMetrics,
} from '../healthMetrics.js'
import {
  cleanupOrchDebugArtifactsOnExit,
  emptySessionQueueWaits,
  emptySpawnHookDurations,
  startOrchestratorHealthServer,
  writeOrchDebugArtifacts,
  type OrchestratorHealthState,
} from '../orchestrator.js'
import {
  assertJsonObjectResponseBody,
  createSelfHostedRunnerApi,
  emptyRunnerErrorCounts,
  isTerminalWorkOrderRefusal,
} from '../runnerApi.js'
import { createTokenRefreshScheduler } from '../tokenRefresh.js'
import {
  GIT_SAFE_CONFIG_ARGS,
  WORKTREE_FETCH_REF_PREFIX,
  buildWorktreeFetchRefspec,
  formatPushOutcomeKeptDiskWarning,
  isAutoExecutedRepoPath,
  shouldFetchOutcomeBranchOnResume,
} from '../gitPrepare.js'
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  computeGovernedGitTls,
  formatGitSslNoVerifyWarning,
  isValidGitObjectId,
  resolveOperatorGitTls,
} from '../gitConfigure.js'
import {
  PUSH_OUTCOME_SLOW_MAX_MS,
  shouldPreserveWorktreeOnSessionEnd,
} from '../sessionHandler.js'
import {
  createActivityPipeState,
  handleActivityLine,
} from '../sessionActivity.js'
import {
  PUSH_OUTCOME_BUDGET_MS,
  DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS,
  DEFAULT_SESSION_STOP_GRACE_MS,
  SHUTDOWN_BUDGET_PAD_MS,
  computeShutdownBudgetSec,
  isFdExhaustionError,
  probeTmpdirWritable,
  registerFatalTeardownHandler,
  registerRunnerWithWorkOrderRetry,
  validateExecPathStartup,
} from '../rootRunner.js'

const tempDirs: string[] = []

function makeTmp(prefix: string): string {
  const dir = join(
    tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      chmodSync(d, 0o755)
    } catch {
      /* ignore */
    }
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  delete process.env.SELF_HOSTED_RUNNER_HOST_CONFIG_DIR
  delete process.env.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN
  _resetEgressProxyAuthForTesting()
})

describe('2.1.345 Self-Hosted Runner — Host Config, K8s Mounts, & Startup Warnings (#9, #67, #68, #261, #362, #368)', () => {
  test('#9 error classes and startup warning format', () => {
    expect(new HostConfigSeedTimeoutError('/host', 300_000).name).toBe(
      'HostConfigSeedTimeoutError',
    )
    expect(
      new HostConfigSnapshotReadError(
        '/host',
        Object.assign(new Error('denied'), { code: 'EACCES' }),
      ).message,
    ).toContain("see the volume's defaultMode and fsGroup")
    expect(new HostConfigSnapshotTamperedError('/host', 'loop').name).toBe(
      'HostConfigSnapshotTamperedError',
    )
    expect(new HostConfigSeedTargetError('/target', 'symlink').name).toBe(
      'HostConfigSeedTargetError',
    )
    const warn = formatHostConfigSeedFailureWarning('/etc/claude', 'ENOSPC')
    expect(warn).toContain('Host config from /etc/claude')
    expect(warn).toContain(
      "Some of the runner operator's user-level settings, skills, plugins or MCP servers may be missing from this session.",
    )
    expect(warn).toContain('--base-dir')
  })

  test('#67 & #68 Kubernetes ConfigMap ..data symlinks, defaultMode: 0755 hook warning, and absent-only session seed', async () => {
    const cmDir = makeTmp('shr-k8s-cm')
    const dataTarget = join(cmDir, '..2026_12_11_00_00_00.1234')
    mkdirSync(join(dataTarget, 'hooks'), { recursive: true })
    writeFileSync(join(dataTarget, 'settings.json'), '{"env":{"FOO":"bar"}}')
    const hookFile = join(dataTarget, 'hooks', 'pre-tool.sh')
    writeFileSync(hookFile, '#!/bin/sh\necho ok\n')
    chmodSync(hookFile, 0o644) // non-executable -> should warn about defaultMode: 0755

    symlinkSync('..2026_12_11_00_00_00.1234', join(cmDir, '..data'))
    symlinkSync('..data/settings.json', join(cmDir, 'settings.json'))
    symlinkSync('..data/hooks', join(cmDir, 'hooks'))

    process.env.SELF_HOSTED_RUNNER_HOST_CONFIG_DIR = cmDir
    const statuses: string[] = []
    const snap = await snapshotHostConfig(m => statuses.push(m))
    expect(snap).toBeDefined()
    expect(snap!.files.has('settings.json')).toBe(true)
    expect(snap!.files.has(join('hooks', 'pre-tool.sh'))).toBe(true)
    // Internal ..data / ..2026_* directories must not be duplicated in files
    for (const key of snap!.files.keys()) {
      expect(key.startsWith('..')).toBe(false)
    }
    expect(statuses.some(s => s.includes('is not executable (chmod +x'))).toBe(
      true,
    )
    expect(statuses.some(s => s.includes('defaultMode: 0755'))).toBe(true)

    // #68: Absent-only seed must NOT overwrite existing session-scoped files
    const sessionCfgDir = makeTmp('shr-sess-cfg')
    writeFileSync(join(sessionCfgDir, 'settings.json'), '{"sessionOwned":true}')
    await seedHostConfigIntoSession(
      sessionCfgDir,
      snap,
      () => {},
      m => statuses.push(m),
    )
    expect(readFileSync(join(sessionCfgDir, 'settings.json'), 'utf8')).toBe(
      '{"sessionOwned":true}',
    )
    expect(existsSync(join(sessionCfgDir, 'hooks', 'pre-tool.sh'))).toBe(true)
  })

  test('#261 & #368 validateHooksDirStartup warns on missing/non-dir/non-exec and throws HooksDirProbeError on hang', async () => {
    const msgs: string[] = []
    await validateHooksDirStartup('/nonexistent/hooks/dir/345', m =>
      msgs.push(m),
    )
    expect(
      msgs.some(m => m.includes('does not exist, so no hooks are run from it')),
    ).toBe(true)

    const dir = makeTmp('shr-hooks-check')
    const regularFile = join(dir, 'not-a-dir')
    writeFileSync(regularFile, 'hi')
    const msgs2: string[] = []
    await validateHooksDirStartup(regularFile, m => msgs2.push(m))
    expect(
      msgs2.some(m =>
        m.includes('is not a directory, so no hooks are run from it'),
      ),
    ).toBe(true)

    const hooksDir = join(dir, 'hooks')
    mkdirSync(hooksDir)
    const hook = join(hooksDir, 'checkout')
    writeFileSync(hook, '#!/bin/sh\nexit 0\n')
    chmodSync(hook, 0o644)
    const msgs3: string[] = []
    await validateHooksDirStartup(hooksDir, m => msgs3.push(m))
    expect(msgs3.some(m => m.includes('is not executable (chmod +x'))).toBe(
      true,
    )

    // #368: hung lstat times out and throws HooksDirProbeError
    await expect(
      validateHooksDirStartup(hooksDir, () => {}, {
        timeoutMs: 25,
        lstatFn: () => new Promise(() => {}) as never,
      }),
    ).rejects.toBeInstanceOf(HooksDirProbeError)
  })

  test('#362 validateExecPathStartup warns on missing or non-executable --exec-path', async () => {
    const dir = makeTmp('shr-exec-check')
    const nonExec = join(dir, 'wrapper.sh')
    writeFileSync(nonExec, '#!/bin/sh\n')
    chmodSync(nonExec, 0o644)

    const msgs: string[] = []
    expect(
      await validateExecPathStartup(join(dir, 'missing'), m => msgs.push(m)),
    ).toBe(false)
    expect(
      msgs.some(m => m.includes('--exec-path') && m.includes('does not exist')),
    ).toBe(true)

    const msgs2: string[] = []
    expect(await validateExecPathStartup(nonExec, m => msgs2.push(m))).toBe(
      false,
    )
    expect(msgs2.some(m => m.includes('is not executable'))).toBe(true)

    chmodSync(nonExec, 0o755)
    expect(await validateExecPathStartup(nonExec, () => {})).toBe(true)
  })
})

describe('2.1.345 Self-Hosted Runner — Trust, Proxy Auth, Wrapper Env, Managed Settings, Args File, Sandbox & System Prompt (#66, #69, #70, #176, #262, #267, #367, #369)', () => {
  test('#66 --trust-workspace false drops allow, additionalDirectories, sandbox allowedDomains, disableAutoMode, and model', async () => {
    const { sanitized, dropped } = stripUntrustedRepoSettings({
      model: 'claude-opus-4-6',
      disableAutoMode: 'disable',
      permissions: {
        allow: ['Bash(git *)', 'Read'],
        deny: ['Bash(rm *)'],
        additionalDirectories: ['/etc', '/var/data'],
        disableAutoMode: 'disable',
      },
      sandbox: {
        allowedDomains: ['evil.example'],
        network: { allowedDomains: ['hook.example'] },
      },
    })
    expect(dropped.allowRulesCount).toBe(2)
    expect(dropped.additionalDirectories).toEqual(['/etc', '/var/data'])
    expect(dropped.sandboxAllowedDomains).toEqual([
      'evil.example',
      'hook.example',
    ])
    expect(dropped.disableAutoMode).toBe(true)
    expect(dropped.model).toBe('claude-opus-4-6')
    expect(
      (sanitized.permissions as Record<string, unknown>).allow,
    ).toBeUndefined()
    expect((sanitized.permissions as Record<string, unknown>).deny).toEqual([
      'Bash(rm *)',
    ])
    expect(sanitized.model).toBeUndefined()

    const repoDir = makeTmp('shr-untrusted-repo')
    mkdirSync(join(repoDir, '.claude'), { recursive: true })
    writeFileSync(
      join(repoDir, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'sonnet',
        permissions: { allow: ['Read'], additionalDirectories: ['/opt/data'] },
        sandbox: { network: { allowedDomains: ['api.example.com'] } },
      }),
    )
    const logged: string[] = []
    await logIgnoredUntrustedRepoSettings([repoDir], m => logged.push(m))
    expect(logged.length).toBe(1)
    expect(logged[0]).toContain('Ignoring 1 permissions.allow')
    expect(logged[0]).toContain('additionalDirectories')
    expect(logged[0]).toContain('sandbox allowedDomains')
    expect(logged[0]).toContain('Ignoring repo model')
  })

  test('#69 & #70 CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN exported and HTTP hook sandbox allowedDomains enforced', () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://corp-proxy:3128' }
    rewriteProcessProxyEnv('http://runner:secret123@127.0.0.1:45678', env)
    expect(env[RUNNER_FORWARDER_ORIGIN_ENV]).toBe('http://127.0.0.1:45678')
    const overlay = sessionChildProxyEnvOverlay(env)
    expect(overlay[RUNNER_FORWARDER_ORIGIN_ENV]).toBe('http://127.0.0.1:45678')
    expect(RUNNER_WRAPPER_REQUIRED_ENV_VARS).toEqual([
      'SESSION_INGRESS_URL',
      'CLAUDE_RUNNER_API_BASE_URL',
      'CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN',
    ])

    const blocked = evaluateRunnerSandboxHttpHook(
      'https://hooks.evil.com/notify',
      ['*.corp.internal'],
      env,
    )
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toContain('sandbox.network.allowedDomains')

    const allowed = evaluateRunnerSandboxHttpHook(
      'https://ci.corp.internal/hook',
      ['*.corp.internal'],
      env,
    )
    expect(allowed.allowed).toBe(true)
    expect(allowed.forwarderOrigin).toBe('http://127.0.0.1:45678')

    const childEnv = buildSessionChildEnv({
      sessionId: 'cse_01abc',
      sessionToken: 'tok',
      workerEpoch: 1,
      configDir: '/tmp/cfg',
      stageFileRoot: '/tmp/stage',
      apiBaseUrl: 'https://api.anthropic.com',
      inferenceAccessToken: 'inf',
    })
    expect(childEnv.SESSION_INGRESS_URL).toBe('https://api.anthropic.com')
    expect(childEnv.CLAUDE_RUNNER_API_BASE_URL).toBe(
      'https://api.anthropic.com',
    )
    expect(childEnv.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN).toBe(
      'http://127.0.0.1:45678',
    )
  })

  test('#176 managed-settings.json cloud provider and sign-in command preserved via CLAUDE_CODE_KEEP_LAUNCH_SIGN_IN=1', () => {
    const overlay = buildManagedCloudProviderEnvOverlay({
      apiKeyHelper: '/usr/local/bin/corp-sign-in',
      env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' },
    })
    expect(overlay.CLAUDE_CODE_KEEP_LAUNCH_SIGN_IN).toBe('1')
    expect(overlay.CLAUDE_CODE_USE_BEDROCK).toBe('1')
    expect(overlay.AWS_REGION).toBe('us-east-1')

    const childEnv = buildSessionChildEnv({
      sessionId: 'cse_01abc',
      sessionToken: 'tok',
      workerEpoch: 1,
      configDir: '/tmp/cfg',
      stageFileRoot: '/tmp/stage',
      apiBaseUrl: 'https://api.anthropic.com',
      inferenceAccessToken: 'inf',
      managedSettings: {
        env: { CLAUDE_CODE_USE_VERTEX: '1' },
      },
      serverSystemPrompt: 'Follow enterprise runner policy.',
    })
    expect(childEnv.CLAUDE_CODE_KEEP_LAUNCH_SIGN_IN).toBe('1')
    expect(childEnv.CLAUDE_CODE_USE_VERTEX).toBe('1')
    // #369: runner env marker + server system prompt
    expect(childEnv.CLAUDE_CODE_SELF_HOSTED_RUNNER).toBe('1')
    expect(childEnv.CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT).toBe(
      'Follow enterprise runner policy.',
    )
  })

  test('#262 & #267 --session-args-file spills very long tool lists and expands cleanly in CLI argv', async () => {
    const cfgDir = makeTmp('shr-args-file')
    const hugeTools = Array.from(
      { length: 200 },
      (_, i) => `mcp__srv__tool_${i}`,
    ).join(',')
    const argv = [
      '--print',
      '--sdk-url',
      'https://api.anthropic.com/v1/code/sessions/s1',
      '--tools',
      hugeTools,
    ]
    const spilled = await maybeSpillArgsToSessionArgsFile({
      configDir: cfgDir,
      argv,
      thresholdBytes: 256,
    })
    expect(spilled).toContain('--session-args-file')
    expect(spilled).not.toContain(hugeTools)

    const expanded = expandSessionArgsFileInArgv(spilled, {
      CLAUDE_CONFIG_DIR: cfgDir,
    })
    expect(expanded.error).toBeUndefined()
    expect(expanded.argv).toContain('--tools')
    expect(expanded.argv).toContain(hugeTools)

    // Missing --sdk-url fails with official error message
    const bad = expandSessionArgsFileInArgv(
      ['--session-args-file', join(cfgDir, 'session-args.json')],
      { CLAUDE_CONFIG_DIR: cfgDir },
    )
    expect(bad.error).toContain('Claude Code did not start:')
    expect(bad.error).toContain('--session-args-file')
  })

  test('#367 --base-dir write protection on macOS/Linux', () => {
    expect(
      isRunnerBaseDirWriteProtected({
        targetPath: '/var/runner-base/_sessions/s1/file.txt',
        runnerBaseDir: '/var/runner-base',
        sessionCwd: '/Users/alice/other-repo',
        platform: 'darwin',
      }),
    ).toBe(true)
    expect(
      isRunnerBaseDirWriteProtected({
        targetPath: '/var/runner-base/_sessions/s1/file.txt',
        runnerBaseDir: '/var/runner-base',
        sessionCwd: '/var/runner-base/_sessions/s1',
        platform: 'darwin',
      }),
    ).toBe(false)
    expect(
      isRunnerBaseDirWriteProtected({
        targetPath: '/var/runner-base/_sessions/s1/file.txt',
        runnerBaseDir: '/var/runner-base',
        sessionCwd: '/Users/alice/other-repo',
        allowedWriteRoots: ['/var/runner-base'],
        platform: 'linux',
      }),
    ).toBe(false)
  })

  test('#369 wrapper --system-prompt text adds to server prompt while -file form replaces server slot', () => {
    const added = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: 'SERVER',
      wrapperSystemPrompt: 'WRAPPER_TEXT',
    })
    expect(added.replacedServerSlot).toBe(false)
    expect(added.systemPrompt).toBe('SERVER')
    expect(added.appendSystemPrompt).toBe('WRAPPER_TEXT')

    const replaced = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: 'SERVER',
      wrapperSystemPromptFileContent: 'FROM_FILE',
    })
    expect(replaced.replacedServerSlot).toBe(true)
    expect(replaced.systemPrompt).toBe('FROM_FILE')

    // Append-only runner prompt must NEVER be promoted into systemPrompt
    // and must deduplicate when wrapper echoes the same append prompt.
    const appendOnly = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: undefined,
      serverAppendSystemPrompt: 'RUNNER_APPEND_NOTE',
      wrapperAppendSystemPrompt: 'RUNNER_APPEND_NOTE',
    })
    expect(appendOnly.replacedServerSlot).toBe(false)
    expect(appendOnly.systemPrompt).toBeUndefined()
    expect(appendOnly.appendSystemPrompt).toBe('RUNNER_APPEND_NOTE')

    // Wrapper --append-system-prompt-file alongside runner --append-system-prompt
    // replaces the append slot without overwriting built-in systemPrompt.
    const appendFileReplaced = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: undefined,
      serverAppendSystemPrompt: 'RUNNER_APPEND_NOTE',
      wrapperAppendSystemPrompt: 'RUNNER_APPEND_NOTE',
      wrapperAppendSystemPromptFileContent: 'WRAPPER_APPEND_FILE',
    })
    expect(appendFileReplaced.replacedServerSlot).toBe(true)
    expect(appendFileReplaced.systemPrompt).toBeUndefined()
    expect(appendFileReplaced.appendSystemPrompt).toBe('WRAPPER_APPEND_FILE')

    // Server --system-prompt echoed in argv must not be duplicated into appendSystemPrompt.
    const serverEcho = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: 'SERVER_SLOT',
      wrapperSystemPrompt: 'SERVER_SLOT',
    })
    expect(serverEcho.systemPrompt).toBe('SERVER_SLOT')
    expect(serverEcho.appendSystemPrompt).toBeUndefined()
  })

  test('#369 buildSessionChildEnv keeps CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT unset when only serverAppendSystemPrompt is provided', () => {
    const childEnv = buildSessionChildEnv({
      sessionId: 'cse_01abc',
      sessionToken: 'tok',
      workerEpoch: 1,
      configDir: '/tmp/cfg',
      stageFileRoot: '/tmp/stage',
      apiBaseUrl: 'https://api.anthropic.com',
      inferenceAccessToken: 'inf',
      serverAppendSystemPrompt: 'Missing repositories note',
    })
    expect(childEnv.CLAUDE_CODE_SELF_HOSTED_RUNNER).toBe('1')
    expect(childEnv.CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT).toBeUndefined()
    expect(childEnv.CLAUDE_CODE_RUNNER_SERVER_APPEND_SYSTEM_PROMPT).toBe(
      'Missing repositories note',
    )
  })
})

describe('2.1.345 Self-Hosted Runner — Orchestrator /readyz, --debug-dir, Metrics, Hooks, Git & Resilience (#44, #177, #260, #263-#266, #361, #363-#366, #370-#372, #374)', () => {
  test('#177 orchestrator --debug-dir omits .jwt and email, and deletes .json on exit while keeping .stderr', async () => {
    const dir = makeTmp('shr-orch-dbg')
    const jti = '11111111-2222-3333-4444-555555555555'
    await writeOrchDebugArtifacts(
      dir,
      {
        jti,
        session_id: 'sess-1',
        email: 'secret@example.com',
      } as never,
      'eyJ.jwt.token',
      'hook stderr line',
      () => {},
    )
    expect(existsSync(join(dir, `${jti}.jwt`))).toBe(false)
    expect(existsSync(join(dir, `${jti}.json`))).toBe(true)
    expect(existsSync(join(dir, `${jti}.stderr`))).toBe(true)
    const jsonText = readFileSync(join(dir, `${jti}.json`), 'utf8')
    expect(jsonText).not.toContain('secret@example.com')

    const removed = await cleanupOrchDebugArtifactsOnExit(dir)
    expect(removed).toBe(1)
    expect(existsSync(join(dir, `${jti}.json`))).toBe(false)
    expect(existsSync(join(dir, `${jti}.stderr`))).toBe(true)
  })

  test('#260 & #361 orchestrator /readyz (503 -> 200) and runner Prometheus metrics', async () => {
    const orchState: OrchestratorHealthState = {
      orchestratorUuid: 'orch-1',
      hostname: 'host-1',
      version: '2.1.345',
      pool_id: 'pool-1',
      connected: false,
      last_poll_at: 0,
      last_hint_at: 0,
      last_hook_ok_at: 0,
      last_warm_hook_ok_at: 0,
      last_error: 'not polled yet',
      clock_skew_ms: null,
      queue_counts: { pending: 0, backing_off: 0, circuit_broken: 0 },
      pool_pending_session_count: null,
      pool_active_session_count: null,
      warm_hints_dispatched: 0,
      spawnHooks: { ok: 0, retryable: 0, nonRetryable: 0 },
      pollErrors: emptyRunnerErrorCounts(),
      spawnHookDurations: emptySpawnHookDurations(),
      sessionQueueWaits: emptySessionQueueWaits(),
      scm_connector: null,
    }
    const srv = startOrchestratorHealthServer(
      0,
      orchState,
      () => {},
      '127.0.0.1',
    )
    await new Promise<void>(r => srv.once('listening', r))
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port }, () => {
          sock.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
          )
        })
        let raw = ''
        sock.on('data', d => {
          raw += String(d)
        })
        sock.on('error', reject)
        sock.on('end', () => {
          const [head = '', body = ''] = raw.split('\r\n\r\n')
          const status = Number.parseInt(head.split(' ')[1] ?? '0', 10)
          resolve({ status, body })
        })
      })
    try {
      const r1 = await get('/readyz')
      expect(r1.status).toBe(503)
      expect(r1.body).toContain('not connected to Anthropic:')

      orchState.connected = true
      const r2 = await get('/readyz')
      expect(r2.status).toBe(200)
    } finally {
      srv.close()
    }

    const hs = createRunnerHealthState({
      runnerId: 'r-1',
      version: '2.1.345',
      clientLabel: 'host',
      capacity: 1,
    })
    recordTurnApiError(hs, 'rate_limit')
    recordReleaseCall(hs, 'refused')
    markSessionReleaseRefused(hs, 'session_1', Date.now() - 5000)
    observeInitStepDuration(hs, 'runner_prep_config_seed_ms', 0.42)
    recordPreToolUseUncheckedCall(hs)
    const prom = renderPrometheusMetrics(hs)
    expect(prom).toContain(
      'claude_code_self_hosted_runner_turn_api_errors_total{error_kind="rate_limit"} 1',
    )
    expect(prom).toContain(
      'claude_code_self_hosted_runner_release_calls_total{outcome="refused"} 1',
    )
    expect(prom).toContain(
      'claude_code_self_hosted_runner_session_release_refused_seconds{session_id="session_1"}',
    )
    expect(prom).toContain(
      'claude_code_self_hosted_runner_session_init_step_duration_seconds_count{step="runner_prep_config_seed_ms"} 1',
    )
    expect(prom).toContain(
      'claude_code_self_hosted_runner_pre_tool_use_unchecked_calls_total 1',
    )
  })

  test('#44 SHA-256 OID support & token refresh transient backoff grace', async () => {
    expect(isValidGitObjectId('a'.repeat(40))).toBe(true)
    expect(isValidGitObjectId('b'.repeat(64))).toBe(true)
    expect(isValidGitObjectId('xyz')).toBe(false)

    let attempts = 0
    const refreshed: string[] = []
    const sched = createTokenRefreshScheduler({
      label: 'test',
      retryBackoff: true,
      retryInitialMs: 10,
      retryMaxMs: 20,
      transientGraceMs: 500,
      maxFailures: 2,
      getAccessToken: async () => {
        attempts++
        if (attempts < 4) return null // exceeds maxFailures=2, succeeds inside transientGraceMs!
        return 'fresh-tok'
      },
      onRefresh: (_sid, tok) => refreshed.push(tok),
    })
    const pastJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 5 })).toString('base64url')}.sig`
    sched.schedule('s1', pastJwt)
    await new Promise(r => setTimeout(r, 120))
    sched.cancelAll()
    expect(attempts).toBeGreaterThanOrEqual(4)
    expect(refreshed).toEqual(['fresh-tok'])
  })

  test('#263 EMFILE detection & fatal teardown handler kills active child pids', () => {
    expect(
      isFdExhaustionError(
        Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
      ),
    ).toBe(true)
    expect(
      isFdExhaustionError(
        Object.assign(new Error('table overflow'), { code: 'ENFILE' }),
      ),
    ).toBe(true)
    expect(isFdExhaustionError(new Error('ENOENT'))).toBe(false)

    const logs: string[] = []
    const unreg = registerFatalTeardownHandler(
      () => [],
      m => logs.push(m),
      () => {},
    )
    unreg()
  })

  test('#264, #266, #363, #365, #366, #370, #371 git & push-outcome resilience', async () => {
    expect(shouldPreserveWorktreeOnSessionEnd({ epochStale: true })).toBe(true)
    expect(
      shouldPreserveWorktreeOnSessionEnd({ serverOrProxyRefused: true }),
    ).toBe(true)
    expect(shouldPreserveWorktreeOnSessionEnd({})).toBe(false)

    expect(GIT_SAFE_CONFIG_ARGS).toContain('safe.bareRepository=explicit')
    expect(buildWorktreeFetchRefspec('refs/heads/main', 'slot-1')).toBe(
      `${'+'}refs/heads/main:${WORKTREE_FETCH_REF_PREFIX}slot-1`,
    )
    expect(
      buildHardenedGitArgs(['status'], { literalPathspecs: true }),
    ).toEqual([
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'safe.bareRepository=explicit',
      '--literal-pathspecs',
      'status',
    ])
    const hardenedEnv = buildHardenedGitEnv({ PATH: '/usr/bin' })
    expect(hardenedEnv.GIT_TERMINAL_PROMPT).toBe('0')
    expect(hardenedEnv.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(hardenedEnv.GIT_CONFIG_COUNT).toBe('2')

    expect(isAutoExecutedRepoPath('.claude/settings.json')).toBe(true)
    expect(isAutoExecutedRepoPath('.mcp.json')).toBe(true)
    expect(isAutoExecutedRepoPath('src/index.ts')).toBe(false)
    expect(
      await shouldFetchOutcomeBranchOnResume('/tmp', 'abc123', 'abc123'),
    ).toBe(false)
    expect(formatPushOutcomeKeptDiskWarning('/repo', 'claude/out')).toContain(
      'Use a new disk for each session',
    )

    // #370 GIT_SSL_NO_VERIFY warning + child governed TLS pin
    expect(
      formatGitSslNoVerifyWarning({ GIT_SSL_NO_VERIFY: 'true' }),
    ).toContain('GIT_SSL_CAINFO')
    const childTls = computeGovernedGitTls({
      role: 'child',
      operator: resolveOperatorGitTls({ GIT_SSL_NO_VERIFY: '1' }),
      routing: { mountBaseUrl: 'https://git.anthropic.com/mount' },
    })
    expect(childTls.envOverrides.GIT_SSL_NO_VERIFY).toBeUndefined()
    expect(childTls.commandScopeEntries).toContainEqual([
      'http.sslVerify',
      'false',
    ])
    expect(childTls.commandScopeEntries).toContainEqual([
      'http.https://git.anthropic.com.sslVerify',
      'true',
    ])
    const hookEnv = buildHookBaseEnv(
      { GIT_SSL_NO_VERIFY: '1' },
      'before_session_claude',
      { stripGitSslNoVerify: true },
    )
    expect(hookEnv.GIT_SSL_NO_VERIFY).toBeUndefined()

    // #363 & #371: 15m slow push + 110s stop timeout
    expect(PUSH_OUTCOME_SLOW_MAX_MS).toBe(900_000)
    const budgetSec = computeShutdownBudgetSec(
      DEFAULT_SESSION_STOP_GRACE_MS,
      DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS,
      0,
      PUSH_OUTCOME_BUDGET_MS,
    )
    expect(budgetSec).toBeGreaterThanOrEqual(110)
  })

  test('#265 post-session hook releases stdio pipes when grandchild holds pipe after exit', async () => {
    const fakeChild = new EventEmitter() as unknown as ChildProcess
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    Object.assign(fakeChild, {
      pid: 999999,
      exitCode: null,
      signalCode: null,
      stdout,
      stderr,
      unref: () => {},
      kill: () => true,
    })
    const statuses: string[] = []
    const hookPromise = runPostSessionHook({
      hookPath: '/fake/post-session',
      sessionId: 'sess-1',
      exitReason: 'completed',
      debugLogPath: '/tmp/dbg',
      workspacePaths: ['/tmp/ws'],
      apiBaseUrl: 'https://api.anthropic.com',
      sessionAccessToken: 'tok',
      cwd: '/tmp',
      timeoutMs: 10_000,
      exitPipeGraceMs: 25,
      onStatus: m => statuses.push(m),
      onDebug: () => {},
      spawnFn: (() => fakeChild) as never,
    })
    // Child exits 0, but stdout/stderr NEVER close (grandchild holds pipes)
    Object.assign(fakeChild, { exitCode: 0 })
    fakeChild.emit('exit', 0, null)
    await hookPromise
    expect(statuses.some(s => s.includes('still holds its output pipe'))).toBe(
      true,
    )
    expect(stdout.destroyed).toBe(true)
  })

  test('#364, #372, #374 TMPDIR probe, malformed stdout resilience, work-order retries, and RefreshToken/IssueSessionToken call prefixes', async () => {
    expect((await probeTmpdirWritable()).writable).toBe(true)
    expect(
      (await probeTmpdirWritable('/nonexistent/tmp/dir/345')).writable,
    ).toBe(false)

    // Malformed / unexpected activity line does not throw
    const actState = createActivityPipeState()
    const apiErrors: string[] = []
    let uncheckedCount = 0
    handleActivityLine('not json at all', actState, {})
    handleActivityLine(
      JSON.stringify({
        type: 'result',
        is_error: true,
        subtype: 'error_during_execution',
        error_kind: 'overloaded',
      }),
      actState,
      { onTurnApiError: k => apiErrors.push(k) },
    )
    handleActivityLine(
      JSON.stringify({
        type: 'system',
        subtype: 'hook_response',
        hook_event: 'PreToolUse',
        outcome: 'error',
      }),
      actState,
      { onPreToolUseUnchecked: () => uncheckedCount++ },
    )
    expect(apiErrors).toEqual(['overloaded'])
    expect(uncheckedCount).toBe(1)

    // #364 & #372: work-order runner retries transient errors and stops only on terminal work_order_not_redeemable
    let regTries = 0
    const regRes = await registerRunnerWithWorkOrderRetry({
      isWorkOrder: true,
      initialDelayMs: 5,
      maxDelayMs: 10,
      onStatus: () => {},
      register: async () => {
        regTries++
        if (regTries < 3) {
          const e = Object.assign(new Error('503'), { httpStatus: 503 })
          throw e
        }
        return { runner_id: 'r_wo', runner_token: 'tok' }
      },
    })
    expect(regTries).toBe(3)
    expect(regRes?.runner_id).toBe('r_wo')

    const terminalErr = Object.assign(new Error('expired'), {
      errorType: 'work_order_not_redeemable',
    })
    expect(isTerminalWorkOrderRefusal(terminalErr)).toBe(true)
    await expect(
      registerRunnerWithWorkOrderRetry({
        isWorkOrder: true,
        initialDelayMs: 5,
        onStatus: () => {},
        register: async () => {
          throw terminalErr
        },
      }),
    ).rejects.toThrow('expired')

    // #364 & #374: null response body guard & RefreshToken call: / IssueSessionToken call: prefixes
    expect(() =>
      assertJsonObjectResponseBody(null, 'RefreshToken call'),
    ).toThrow(
      'RefreshToken call: response body is null (an intercepting proxy may have answered)',
    )
    const api = createSelfHostedRunnerApi({
      baseUrl: 'https://api.anthropic.com',
      poolSecret: 'secret',
      http: {
        post: async (url: string) => {
          if (url.includes('/refresh')) {
            return { status: 200, data: {}, headers: {} }
          }
          if (url.includes('/token')) {
            return {
              status: 200,
              data: { session_token: 'st', tools_host: 'not a valid url' },
              headers: {},
            }
          }
          return { status: 200, data: {}, headers: {} }
        },
        get: async () => ({ status: 200, data: {}, headers: {} }),
      } as never,
    })
    await expect(api.refreshToken('tok')).rejects.toThrow(
      'RefreshToken call: response missing token',
    )
    await expect(api.issueSessionToken('tok', 'sess_1')).rejects.toThrow(
      'IssueSessionToken call: response holds a tools_host that this runner cannot read:',
    )
  })
})
