// biome-ignore-all assist/source/organizeImports: keep clientAttach before bgHandlers so bgWorker initializes before Tool.ts circular graph
/**
 * Phase 1 P0 regression tests (2.1.337 alignment):
 *   - P0-8: `claude attach <id|name>` / `claude daemon attach <id>` resolves
 *           daemon bg jobs first (by ID prefix or name, own-session guard,
 *           transient-restart retry, ENOJOB wake fallback, reconnect loop,
 *           APC detach → AgentsView) and falls back to legacy sessions only
 *           when no daemon bg job matches.
 *   - P0-9: `isEnvLessBridgeEnabled()` / `tengu_bridge_repl_v2` defaults to
 *           `true` (matching official 2.1.337 env-less default while still
 *           honoring explicit `false` opt-out), and `initReplBridge` runs
 *           the `hostTargetOwner` fresh-disk account recheck on BOTH v2 and
 *           explicit-v1 branches with zero security divergence.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'fs'
import { createServer } from 'net'
import { join } from 'path'
import { PassThrough } from 'stream'
import { attachToSession } from '../../daemon/clientAttach.js'
import {
  attachHandler,
  type AttachHandlerDeps,
  isOwnDaemonJob,
} from '../../daemon/bgHandlers.js'
import type { BgJobState } from '../../daemon/jobState.js'
import type { SessionEntry } from '../../utils/bgSessionHelpers.js'
import { HOST_ACCOUNT_CHANGED_HINT } from '../hostSignedOut.js'
import { verifyHostTargetOwnerBeforeConnect } from '../initReplBridge.js'

function makeJobState(overrides: Partial<BgJobState> = {}): BgJobState {
  return {
    state: 'working',
    detail: 'working',
    tempo: 'active',
    intent: 'fix auth bug',
    name: 'fix-login',
    sessionId: '11111111-1111-4111-8111-111111111111',
    cwd: '/tmp/project',
    template: 'bg',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    firstTerminalAt: null,
    output: null,
    children: null,
    respawnFlags: [],
    ...overrides,
  }
}

function makeBaseDeps(overrides: Partial<AttachHandlerDeps> = {}): {
  deps: AttachHandlerDeps
  stdout: string[]
  stderr: string[]
} {
  const stdout: string[] = []
  const stderr: string[] = []
  const deps: AttachHandlerDeps = {
    resolvePrefix: async () => ({ ok: false, kind: 'none', matches: [] }),
    listAllJobs: async () => [],
    readBgJobState: () => null,
    ensureDaemon: async () => ({ ok: true }),
    probeJobAlive: async () => ({ alive: true, present: true, daemonUp: true }),
    attachToSession: async () => ({ outcome: 'detached' }),
    wakeJob: async short => ({ ok: true, short }),
    listLegacySessions: async () => [],
    attachLegacySession: async () => ({ outcome: 'detached' }),
    openAgentsView: async () => {},
    writeStdout: s => {
      stdout.push(s)
    },
    writeStderr: s => {
      stderr.push(s)
    },
    sleepMs: async () => {},
    maxTransientWaitMs: 5000,
    env: {},
    stdinIsTTY: true,
    stdoutIsTTY: true,
    stderrIsTTY: false,
    ...overrides,
  }
  return { deps, stdout, stderr }
}

describe('P0-8: attachHandler daemon bg job resolution & lifecycle (2.1.337)', () => {
  const savedExitCode = process.exitCode
  const savedAgentsSelect = process.env.CLAUDE_AGENTS_SELECT

  afterEach(() => {
    process.exitCode = savedExitCode ?? 0
    if (savedAgentsSelect === undefined) {
      delete process.env.CLAUDE_AGENTS_SELECT
    } else {
      process.env.CLAUDE_AGENTS_SELECT = savedAgentsSelect
    }
  })

  test('attaches to daemon bg job by ID prefix without falling back to legacy sessions', async () => {
    const attachMock = mock(async (_short: string) => ({
      outcome: 'detached' as const,
    }))
    const legacyListMock = mock(async (): Promise<SessionEntry[]> => [])
    const { deps, stderr } = makeBaseDeps({
      resolvePrefix: async p =>
        p === 'abcd'
          ? { ok: true, short: 'abcd1234' }
          : { ok: false, kind: 'none', matches: [] },
      attachToSession: attachMock,
      listLegacySessions: legacyListMock,
    })

    await attachHandler('abcd', deps)

    expect(attachMock).toHaveBeenCalledTimes(1)
    expect(attachMock).toHaveBeenCalledWith('abcd1234')
    expect(legacyListMock).not.toHaveBeenCalled()
    expect(stderr.join('')).toBe('')
    expect(process.exitCode).toBe(0)
  })

  test('attaches to daemon bg job by session name', async () => {
    const attachMock = mock(async (_short: string) => ({
      outcome: 'detached' as const,
    }))
    const legacyListMock = mock(async (): Promise<SessionEntry[]> => [])
    const { deps, stderr } = makeBaseDeps({
      listAllJobs: async () => [
        { short: '1234abcd', state: makeJobState({ name: 'fix-login' }) },
      ],
      attachToSession: attachMock,
      listLegacySessions: legacyListMock,
    })

    await attachHandler('fix-login', deps)

    expect(attachMock).toHaveBeenCalledTimes(1)
    expect(attachMock).toHaveBeenCalledWith('1234abcd')
    expect(legacyListMock).not.toHaveBeenCalled()
    expect(stderr.join('')).toContain('Session 1234abcd \u00b7 fix-login')
    expect(process.exitCode).toBe(0)
  })

  test('own-session guard blocks non-TTY child command from attaching to itself', async () => {
    expect(
      isOwnDaemonJob(
        'abcd1234',
        {
          CLAUDE_CODE_CHILD_SESSION: '1',
          CLAUDE_JOB_DIR: '/Users/test/.claude/jobs/abcd1234',
        },
        false,
      ),
    ).toBe(true)
    expect(
      isOwnDaemonJob(
        'abcd1234',
        {
          CLAUDE_CODE_CHILD_SESSION: '1',
          CLAUDE_JOB_DIR: '/Users/test/.claude/jobs/abcd1234',
        },
        true,
      ),
    ).toBe(false)

    const ensureDaemonMock = mock(async () => ({ ok: true }))
    const attachMock = mock(async () => ({ outcome: 'detached' as const }))
    const { deps, stderr } = makeBaseDeps({
      resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
      ensureDaemon: ensureDaemonMock,
      attachToSession: attachMock,
      stdinIsTTY: false,
      env: {
        CLAUDECODE: '1',
        CLAUDE_JOB_DIR: '/tmp/.claude/jobs/abcd1234',
      },
    })

    await attachHandler('abcd1234', deps)

    expect(ensureDaemonMock).not.toHaveBeenCalled()
    expect(attachMock).not.toHaveBeenCalled()
    expect(stderr.join('')).toContain(
      "Session abcd1234 can't be opened from one of its own commands.",
    )
    expect(process.exitCode).toBe(1)
  })

  test('retries transient ERESPAWNING and socket ENOENT errors before succeeding', async () => {
    let calls = 0
    const ensureDaemonMock = mock(async () => ({ ok: true }))
    const attachMock = mock(async (_short: string) => {
      calls++
      if (calls === 1) {
        return {
          outcome: 'error' as const,
          msg: 'ERESPAWNING: updated Claude Code',
        }
      }
      if (calls === 2) {
        return {
          outcome: 'error' as const,
          msg: 'connect ENOENT /tmp/control.sock',
        }
      }
      return { outcome: 'detached' as const }
    })
    const { deps, stderr } = makeBaseDeps({
      resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
      ensureDaemon: ensureDaemonMock,
      attachToSession: attachMock,
    })

    await attachHandler('abcd1234', deps)

    expect(attachMock).toHaveBeenCalledTimes(3)
    // Once at startup + once on socket ENOENT transient retry
    expect(ensureDaemonMock).toHaveBeenCalledTimes(2)
    expect(stderr.join('')).toContain(
      'Agent is updating to the new Claude Code',
    )
    expect(process.exitCode).toBe(0)
  })

  test('wakes exited daemon bg job on ENOJOB when resolved by ID (and follows moved ID)', async () => {
    const wakeMock = mock(async (_short: string) => ({
      ok: true as const,
      short: 'ef567890',
    }))
    const attachMock = mock(async (_short: string) => ({
      outcome: 'detached' as const,
    }))
    const { deps, stderr } = makeBaseDeps({
      resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
      probeJobAlive: async () => ({
        alive: false,
        present: false,
        daemonUp: true,
      }),
      readBgJobState: () => makeJobState({ state: 'done', tempo: 'idle' }),
      wakeJob: wakeMock,
      attachToSession: attachMock,
    })

    await attachHandler('abcd1234', deps)

    expect(wakeMock).toHaveBeenCalledWith('abcd1234')
    expect(attachMock).toHaveBeenCalledWith('ef567890')
    expect(stderr.join('')).toContain('Waking session abcd1234')
    expect(stderr.join('')).toContain('Session moved to ef567890')
    expect(process.exitCode).toBe(0)
  })

  test('refuses to wake exited daemon bg job when resolved by name (requires ID)', async () => {
    const wakeMock = mock(async (short: string) => ({
      ok: true as const,
      short,
    }))
    const { deps, stderr } = makeBaseDeps({
      listAllJobs: async () => [
        {
          short: '1234abcd',
          state: makeJobState({
            name: 'fix-login',
            state: 'done',
            tempo: 'idle',
          }),
        },
      ],
      probeJobAlive: async () => ({
        alive: false,
        present: false,
        daemonUp: true,
      }),
      readBgJobState: () => makeJobState({ state: 'done', tempo: 'idle' }),
      wakeJob: wakeMock,
    })

    await attachHandler('fix-login', deps)

    expect(wakeMock).not.toHaveBeenCalled()
    expect(stderr.join('')).toContain(
      'A name opens only a running session. Use the id: `claude attach 1234abcd`',
    )
    expect(process.exitCode).toBe(1)
  })

  test('refuses to wake job in unrecoverable failed crash-loop state', async () => {
    const wakeMock = mock(async (short: string) => ({
      ok: true as const,
      short,
    }))
    const { deps, stderr } = makeBaseDeps({
      resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
      probeJobAlive: async () => ({
        alive: false,
        present: false,
        daemonUp: true,
      }),
      readBgJobState: () =>
        makeJobState({ state: 'failed', detail: 'exited with status 1' }),
      wakeJob: wakeMock,
    })

    await attachHandler('abcd1234', deps)

    expect(wakeMock).not.toHaveBeenCalled()
    expect(stderr.join('')).toContain(
      "Session abcd1234 can't start \u2014 exited with status 1",
    )
    expect(process.exitCode).toBe(1)
  })

  test('opens AgentsView with CLAUDE_AGENTS_SELECT on APC detach in TTY', async () => {
    const openAgentsMock = mock(async () => {})
    const { deps } = makeBaseDeps({
      resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
      attachToSession: async () => ({ outcome: 'detached', viaApc: true }),
      openAgentsView: openAgentsMock,
      stdinIsTTY: true,
      stdoutIsTTY: true,
    })

    await attachHandler('abcd1234', deps)

    expect(openAgentsMock).toHaveBeenCalledTimes(1)
    expect(process.env.CLAUDE_AGENTS_SELECT).toBe('abcd1234')
    expect(process.exitCode).toBe(0)
  })

  test('auto-attaches single live daemon bg job when no target is provided', async () => {
    const attachMock = mock(async (_short: string) => ({
      outcome: 'detached' as const,
    }))
    const { deps } = makeBaseDeps({
      listAllJobs: async () => [
        { short: 'abcd1234', state: makeJobState({ state: 'working' }) },
        { short: 'deadbeef', state: makeJobState({ state: 'done' }) },
      ],
      attachToSession: attachMock,
    })

    await attachHandler(undefined, deps)

    expect(attachMock).toHaveBeenCalledTimes(1)
    expect(attachMock).toHaveBeenCalledWith('abcd1234')
    expect(process.exitCode).toBe(0)
  })

  test('falls back to legacy tmux/detached sessions only when no daemon bg job matches', async () => {
    const legacySession: SessionEntry = {
      pid: 4242,
      sessionId: 'legacy-tmux-1',
      cwd: '/tmp/legacy',
      startedAt: Date.now(),
      kind: 'bg',
      engine: 'tmux',
      tmuxSessionName: 'claude-bg-legacy',
      name: 'legacy-worker',
    }
    const attachLegacyMock = mock(async (_session: SessionEntry) => ({
      outcome: 'detached',
    }))
    const attachDaemonMock = mock(async (_short: string) => ({
      outcome: 'detached' as const,
    }))
    const { deps } = makeBaseDeps({
      listLegacySessions: async () => [legacySession],
      attachLegacySession: attachLegacyMock,
      attachToSession: attachDaemonMock,
    })

    await attachHandler('legacy-tmux-1', deps)

    expect(attachDaemonMock).not.toHaveBeenCalled()
    expect(attachLegacyMock).toHaveBeenCalledTimes(1)
    expect(attachLegacyMock).toHaveBeenCalledWith(legacySession)
  })

  test('reports no matching session when neither daemon bg jobs nor legacy sessions match', async () => {
    const { deps, stderr } = makeBaseDeps()
    await attachHandler('nonexistent', deps)

    expect(stderr.join('')).toContain("No session matching 'nonexistent'")
    expect(process.exitCode).toBe(1)
  })

  test('clientAttach sets viaApc=true when detached via APC detach sequence', async () => {
    const { mkdirSync, rmSync } = await import('fs')
    const { dirname } = await import('path')
    // Keep Unix domain socket path well under macOS 104-byte sun_path limit.
    const sockDir = join('/tmp', `cc-apc-${process.pid}-${Date.now()}`)
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = sockDir

    const { getControlSocketPath } = await import(
      '../../daemon/controlSocket.js'
    )
    const sockPath = getControlSocketPath()
    mkdirSync(dirname(sockPath), { recursive: true })

    const server = createServer(socket => {
      socket.once('data', () => {
        socket.write(
          JSON.stringify({ ok: true, op: 'attach', decModes: [] }) +
            '\nhello\x1B_cc-daemon-detach\x1B\\',
        )
      })
    })
    await new Promise<void>(resolve => server.listen(sockPath, resolve))

    try {
      const stdin = new PassThrough()
      const stdout = new PassThrough() as PassThrough & {
        columns?: number
        rows?: number
      }
      stdout.columns = 80
      stdout.rows = 24

      const result = await attachToSession('abcd1234', { stdin, stdout })
      expect(result.outcome).toBe('detached')
      expect(result.viaApc).toBe(true)
    } finally {
      server.close()
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
      rmSync(sockDir, { recursive: true, force: true })
    }
  })
})

describe('P0-9: REPL bridge v2 default & v1/v2 hostTargetOwner recheck parity (2.1.337)', () => {
  test('isEnvLessBridgeEnabled defaults tengu_bridge_repl_v2 to true and honors explicit false opt-out at runtime', async () => {
    const src = readFileSync(
      join(import.meta.dir, '../bridgeEnabled.ts'),
      'utf8',
    )
    const fnStart = src.indexOf('export function isEnvLessBridgeEnabled')
    const fnEnd = src.indexOf('export function isCseShimEnabled', fnStart)
    const fnSlice = src.slice(fnStart, fnEnd)
    expect(fnSlice).toContain(
      "getFeatureValue_CACHED_MAY_BE_STALE('tengu_bridge_repl_v2', true)",
    )
    expect(fnSlice).not.toContain(
      "getFeatureValue_CACHED_MAY_BE_STALE('tengu_bridge_repl_v2', false)",
    )

    // Runtime verification with BRIDGE_MODE feature enabled in an isolated subprocess:
    // default (no override) → true; explicit CLAUDE_INTERNAL_FC_OVERRIDES opt-out → false.
    const runProbe = (fcOverrides?: string) =>
      Bun.spawnSync(
        [
          process.execPath,
          '--feature=BRIDGE_MODE',
          '-e',
          "import { isEnvLessBridgeEnabled } from './src/bridge/bridgeEnabled.ts'; console.log(JSON.stringify(isEnvLessBridgeEnabled()))",
        ],
        {
          cwd: join(import.meta.dir, '../../..'),
          env: {
            ...process.env,
            CLAUDE_INTERNAL_FC_OVERRIDES: fcOverrides ?? '',
            NO_PROXY: '127.0.0.1,localhost',
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            ALL_PROXY: '',
            http_proxy: '',
            https_proxy: '',
            all_proxy: '',
          },
        },
      )

    const defRes = runProbe()
    expect(defRes.exitCode).toBe(0)
    expect(defRes.stdout.toString().trim().split('\n').pop()).toBe('true')

    const optOutRes = runProbe(JSON.stringify({ tengu_bridge_repl_v2: false }))
    expect(optOutRes.exitCode).toBe(0)
    expect(optOutRes.stdout.toString().trim().split('\n').pop()).toBe('false')
  })

  test('verifyHostTargetOwnerBeforeConnect passes when hostTargetOwner is absent or matches fresh disk login', () => {
    const onStateChange = mock(() => {})

    expect(
      verifyHostTargetOwnerBeforeConnect({
        hostTargetOwner: undefined,
        readDiskAccount: () => undefined,
        onStateChange,
      }),
    ).toBe(true)

    expect(
      verifyHostTargetOwnerBeforeConnect({
        hostTargetOwner: {
          accountUuid: 'acct-1',
          organizationUuid: 'org-1',
        },
        readDiskAccount: () => ({
          accountUuid: 'acct-1',
          organizationUuid: 'org-1',
          emailAddress: 'a@example.com',
        }),
        onStateChange,
      }),
    ).toBe(true)

    expect(onStateChange).not.toHaveBeenCalled()
  })

  test('verifyHostTargetOwnerBeforeConnect rejects account switch or unreadable disk login', () => {
    const onStateChangeSwitched = mock(() => {})
    const switchedOk = verifyHostTargetOwnerBeforeConnect({
      hostTargetOwner: {
        accountUuid: 'acct-1',
        organizationUuid: 'org-1',
      },
      readDiskAccount: () => ({
        accountUuid: 'acct-2',
        organizationUuid: 'org-1',
        emailAddress: 'b@example.com',
      }),
      onStateChange: onStateChangeSwitched,
    })
    expect(switchedOk).toBe(false)
    expect(onStateChangeSwitched).toHaveBeenCalledWith(
      'failed',
      HOST_ACCOUNT_CHANGED_HINT,
    )

    const onStateChangeMissing = mock(() => {})
    const missingOk = verifyHostTargetOwnerBeforeConnect({
      hostTargetOwner: {
        accountUuid: 'acct-1',
        organizationUuid: 'org-1',
      },
      readDiskAccount: () => undefined,
      onStateChange: onStateChangeMissing,
    })
    expect(missingOk).toBe(false)
    expect(onStateChangeMissing).toHaveBeenCalledWith(
      'failed',
      HOST_ACCOUNT_CHANGED_HINT,
    )
  })

  test('initReplBridge invokes verifyHostTargetOwnerBeforeConnect on BOTH v2 and explicit-v1 branches', () => {
    const src = readFileSync(
      join(import.meta.dir, '../initReplBridge.ts'),
      'utf8',
    )
    const v2BranchStart = src.indexOf(
      'if ((isEnvLessBridgeEnabled() || forceEnvLessReattach) && !perpetual)',
    )
    const v1BranchStart = src.indexOf(
      '// ── v1 path: env-based (register/poll/ack/heartbeat)',
      v2BranchStart,
    )
    const v1BranchEnd = src.indexOf('const TITLE_MAX_LEN', v1BranchStart)

    expect(v2BranchStart).toBeGreaterThan(0)
    expect(v1BranchStart).toBeGreaterThan(v2BranchStart)
    expect(v1BranchEnd).toBeGreaterThan(v1BranchStart)

    const v2Slice = src.slice(v2BranchStart, v1BranchStart)
    const v1Slice = src.slice(v1BranchStart, v1BranchEnd)

    // Both v2 and explicit-v1 run the exact same hostTargetOwner recheck before connecting.
    expect(v2Slice).toContain('verifyHostTargetOwnerBeforeConnect({')
    expect(
      v2Slice.indexOf('verifyHostTargetOwnerBeforeConnect({'),
    ).toBeLessThan(v2Slice.indexOf('initEnvLessBridgeCore({'))
    expect(v1Slice).toContain('verifyHostTargetOwnerBeforeConnect({')
    expect(
      v1Slice.indexOf('verifyHostTargetOwnerBeforeConnect({'),
    ).toBeLessThan(v1Slice.indexOf('initBridgeCore({'))

    // Default v2 branch wires onTransportPersistenceReady, getInitializeCommands, tags, and backgroundHold.
    expect(v2Slice).toContain('onTransportPersistenceReady:')
    expect(v2Slice).toContain('getInitializeCommands,')
    expect(v2Slice).toContain('tags,')
    expect(v2Slice).toContain('backgroundHold: options?.backgroundHold,')
  })
})
