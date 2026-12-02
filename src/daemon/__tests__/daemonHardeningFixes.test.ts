import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BgWorker,
  connectRendezvous,
  getPtyAuthStorePath,
  getRosterPath,
  getSpareDir,
  killPtyHost,
  PersistentPtyAuthMap,
  readRoster,
  updateRoster,
  type DispatchRequest,
  type PtyConnection,
} from '../bgWorker.js'
import { clientBgReapAll } from '../clientBgReap.js'
import {
  getUnixPeerUid,
  startControlSocket,
  validatePeerUid,
} from '../controlSocket.js'
import {
  encodeCtrlFrame,
  mintPtyAuthToken,
  startPtyHostServer,
} from '../ptyHost.js'
import {
  startRendezvousServer,
  stopRendezvousServer,
} from '../rendezvousServer.js'
import {
  getCommandQueue,
  resetCommandQueue,
} from '../../utils/messageQueueManager.js'

const g = globalThis as { MACRO?: { VERSION: string } }
if (!g.MACRO) {
  g.MACRO = { VERSION: '0.0.0-test' }
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeDispatch(short: string, cwd: string): DispatchRequest {
  return {
    short,
    sessionId: `sess-${short}`,
    intent: 'test',
    createdAt: Date.now(),
    source: 'fleet',
    cwd,
    launch: { mode: 'prompt', args: [] },
    env: {},
    isolation: 'none',
    respawnFlags: [],
  }
}

describe('Daemon hardening fixes (S7 + M1 + M2 + L2)', () => {
  const origConfigDir = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    resetCommandQueue()
  })

  afterEach(() => {
    stopRendezvousServer()
    resetCommandQueue()
    if (origConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = origConfigDir
    }
    delete process.env.CLAUDE_BG_RENDEZVOUS_SOCK
    delete process.env.CLAUDE_BG_RV_AUTH
    delete process.env.CLAUDE_BG_SOCKET_TOKENS_PATH
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ptyHost: chmod 0600 on Unix socket and preserves SIGQUIT in handleCtrl', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('pty-sigquit-')
    const sockPath = join(dir, 'p.sock')
    const secret = mintPtyAuthToken()
    const receivedKills: string[] = []

    const host = await startPtyHostServer({
      sockPath,
      replPid: process.pid,
      ptyAuthToken: secret,
      enableWatchdogs: false,
      onWrite: () => {},
      onKill: sig => receivedKills.push(sig),
    })

    try {
      expect(statSync(sockPath).mode & 0o777).toBe(0o600)

      await new Promise<void>(resolve => {
        const s = new Socket()
        s.once('connect', () => {
          s.write(encodeCtrlFrame({ t: 'auth', token: secret }))
          s.write(encodeCtrlFrame({ t: 'kill', sig: 'SIGQUIT' }))
          setTimeout(() => {
            s.destroy()
            resolve()
          }, 50)
        })
        s.connect(sockPath)
      })
      expect(receivedKills).toEqual(['SIGQUIT'])
    } finally {
      await host.close()
    }
  })

  test('killPtyHost & clientBgReapAll authenticate spare PTY hosts via persisted token store', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('reap-auth-')
    process.env.CLAUDE_CONFIG_DIR = dir
    const spareDir = getSpareDir()
    mkdirSync(spareDir, { recursive: true, mode: 0o700 })
    const spareSock = join(spareDir, 'sp1.pty.sock')
    const secret = mintPtyAuthToken()

    const authStore = new PersistentPtyAuthMap(getPtyAuthStorePath())
    authStore.set(spareSock, secret)

    let killReceived = false
    let hostHandle: Awaited<ReturnType<typeof startPtyHostServer>> | undefined
    hostHandle = await startPtyHostServer({
      sockPath: spareSock,
      replPid: process.pid,
      ptyAuthToken: secret,
      enableWatchdogs: false,
      onWrite: () => {},
      onKill: () => {
        killReceived = true
        void hostHandle?.close()
      },
    })

    try {
      const result = await clientBgReapAll()
      expect(killReceived).toBe(true)
      expect(result.reaped).toBe(1)
    } finally {
      await hostHandle.close().catch(() => {})
    }

    // Direct killPtyHost with explicit token also authenticates
    const directSock = join(dir, 'direct.sock')
    const directSecret = mintPtyAuthToken()
    let directKilled = false
    let directHost: Awaited<ReturnType<typeof startPtyHostServer>> | undefined
    directHost = await startPtyHostServer({
      sockPath: directSock,
      replPid: process.pid,
      ptyAuthToken: directSecret,
      enableWatchdogs: false,
      onWrite: () => {},
      onKill: () => {
        directKilled = true
        void directHost?.close()
      },
    })
    try {
      const killed = await killPtyHost(directSock, directSecret)
      expect(killed).toBe(true)
      expect(directKilled).toBe(true)
    } finally {
      await directHost.close().catch(() => {})
    }
  })

  test('updateRoster writes atomically and refuses to overwrite corrupt roster.json when parseFailed', async () => {
    const dir = makeTempDir('roster-atomic-')
    process.env.CLAUDE_CONFIG_DIR = dir
    const rosterPath = getRosterPath()
    mkdirSync(join(dir, 'daemon'), { recursive: true })

    // Corrupt roster.json -> readRoster reports parseFailed and updateRoster refuses to clobber it
    const corruptRaw = '{"proto":1,"workers":{"abc":BROKEN'
    writeFileSync(rosterPath, corruptRaw, 'utf8')
    const parsed = await readRoster({ silent: true })
    expect(parsed.parseFailed).toBe(true)

    await updateRoster(r => {
      r.workers = {}
    })
    expect(readFileSync(rosterPath, 'utf8')).toBe(corruptRaw)

    // Valid roster.json -> atomic temp-file + rename leaves no stray .tmp files
    writeFileSync(
      rosterPath,
      JSON.stringify({ proto: 1, supervisorPid: 1, updatedAt: 1, workers: {} }),
      'utf8',
    )
    await updateRoster(r => {
      r.supervisorPid = 42
    })
    const after = await readRoster({ silent: true })
    expect(after.parseFailed).toBeUndefined()
    const files = readdirSync(join(dir, 'daemon'))
    expect(files.filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  test('BgWorker.reply isolates synchronous pty.write throws without poisoning replyChain', async () => {
    const dir = makeTempDir('reply-chain-')
    const writes: string[] = []
    let failNext = true
    const fakePty: PtyConnection = {
      pid: process.pid,
      replPid: () => process.pid,
      replVersion: () => '0.0.0-test',
      onResume: () => {},
      write(data: string) {
        if (failNext) {
          failNext = false
          throw new Error('EPIPE simulated')
        }
        writes.push(data)
      },
      resize() {},
      kill() {},
      dispose() {},
      onData: () => ({ dispose() {} }),
      onExit: () => ({ dispose() {} }),
    }
    const worker = BgWorker.spawn(makeDispatch('rply1', dir), () => fakePty)
    try {
      for (let i = 0; i < 40 && !worker.pty; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      expect(worker.pty).toBeDefined()
      expect(await worker.reply('first-throws')).toBe(true)
      expect(await worker.reply('second-succeeds')).toBe(true)
      await new Promise(r => setTimeout(r, 60))
      expect(writes.some(w => w.includes('second-succeeds'))).toBe(true)
    } finally {
      worker.stop()
    }
  })

  test('rendezvousServer enforces 0600 perms and per-session CLAUDE_BG_RV_AUTH before displacing client or accepting reply', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('rv-auth-')
    const rvSock = join(dir, 'rv.sock')
    const rvToken = mintPtyAuthToken()
    process.env.CLAUDE_BG_RENDEZVOUS_SOCK = rvSock
    process.env.CLAUDE_BG_RV_AUTH = rvToken

    await startRendezvousServer()
    // Env scrubbed & socket mode 0600
    expect(process.env.CLAUDE_BG_RV_AUTH).toBeUndefined()
    expect(statSync(rvSock).mode & 0o777).toBe(0o600)

    // 1. Authenticated supervisor connects via connectRendezvous
    let ready = false
    let disconnected = false
    const rv = connectRendezvous(
      rvSock,
      () => {},
      () => {
        disconnected = true
      },
      () => {
        ready = true
      },
      rvToken,
    )
    try {
      for (let i = 0; i < 40 && !ready; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      expect(ready).toBe(true)

      // 2. Unauthenticated attacker sends !bash reply — must be rejected AND must not displace supervisor
      const attackerClosed = await new Promise<boolean>(resolve => {
        const s = new Socket()
        s.once('connect', () => {
          s.write(`${JSON.stringify({ type: 'reply', text: '!evil' })}\n`)
        })
        s.once('close', () => resolve(true))
        s.connect(rvSock)
      })
      expect(attackerClosed).toBe(true)
      await new Promise(r => setTimeout(r, 40))
      expect(disconnected).toBe(false)
      expect(getCommandQueue()).toHaveLength(0)

      // 3. Authenticated supervisor reply succeeds
      expect(rv.send({ type: 'reply', text: 'legit-msg' })).toBe(true)
      for (let i = 0; i < 40 && getCommandQueue().length === 0; i++) {
        await new Promise(r => setTimeout(r, 15))
      }
      expect(getCommandQueue()).toHaveLength(1)
      expect(getCommandQueue()[0]?.value).toBe('legit-msg')
    } finally {
      rv.close()
      stopRendezvousServer()
    }
  })

  test('controlSocket enforces 0600 perms and real Unix peer-UID check', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('ctrl-uid-')
    process.env.CLAUDE_CONFIG_DIR = dir
    const sockPath = join(dir, 'peer.sock')

    // Direct peer-UID verification on a live AF_UNIX socket
    const observed: { peerUid: number | null; mismatchErr: string | null } = {
      peerUid: null,
      mismatchErr: null,
    }
    const server = createServer(sock => {
      observed.peerUid = getUnixPeerUid(sock)
      observed.mismatchErr = validatePeerUid(
        sock,
        () => (process.getuid?.() ?? 0) + 1,
      )
      sock.end()
    })
    await new Promise<void>(r => server.listen(sockPath, r))
    try {
      await new Promise<void>(resolve => {
        const client = new Socket()
        client.once('close', () => resolve())
        client.connect(sockPath)
      })
      expect(observed.peerUid).toBe(process.getuid?.() ?? null)
      expect(observed.mismatchErr).toContain('does not match daemon uid')
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }

    // Verify startControlSocket applies 0o600
    const ctrl = await startControlSocket(async () => ({ ok: true }))
    try {
      const { getControlSocketPath } = await import('../bgWorker.js')
      expect(statSync(getControlSocketPath()).mode & 0o777).toBe(0o600)
    } finally {
      await ctrl.close()
    }
  })

  test('runPtyHost fails closed with breadcrumb when CLAUDE_BG_SOCKET_TOKENS_PATH is unreadable', () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('pty-failclosed-')
    const sockPath = join(dir, 'fc.sock')
    const missingTokensPath = join(dir, 'does-not-exist.tokens.json')

    const res = spawnSync(
      process.execPath,
      [
        '-e',
        `import { runPtyHost } from './src/daemon/ptyHost.ts'; await runPtyHost([${JSON.stringify(sockPath)}, '80', '24', '--', ${JSON.stringify(process.execPath)}, '-e', 'setTimeout(() => {}, 5000)']);`,
      ],
      {
        env: {
          ...process.env,
          CLAUDE_BG_SOCKET_TOKENS_PATH: missingTokensPath,
        },
        timeout: 5000,
      },
    )
    expect(res.status).toBe(1)
    const errContent = readFileSync(`${sockPath}.err`, 'utf8')
    expect(errContent).toContain('refusing to start unauthenticated')
  })

  test('A-M6: rendezvousServer fails closed on unreadable/missing-rvAuth tokens file, scrubs & unlinks tokens file, and caps pre-auth buffer', async () => {
    if (process.platform === 'win32') return
    const dir = makeTempDir('rv-m6-')

    // 1. Missing tokens file -> fails CLOSED (no socket created) and scrubs env
    const sock1 = join(dir, 'rv1.sock')
    process.env.CLAUDE_BG_RENDEZVOUS_SOCK = sock1
    process.env.CLAUDE_BG_SOCKET_TOKENS_PATH = join(dir, 'missing.tokens.json')
    await startRendezvousServer()
    expect(process.env.CLAUDE_BG_SOCKET_TOKENS_PATH).toBeUndefined()
    expect(existsSync(sock1)).toBe(false)
    stopRendezvousServer()

    // 2. Tokens file without rvAuth -> fails CLOSED, scrubs env, and unlinks tokens file
    const sock2 = join(dir, 'rv2.sock')
    const partialTokens = join(dir, 'partial.tokens.json')
    writeFileSync(
      partialTokens,
      JSON.stringify({ ptyAuth: 'only-pty' }),
      'utf8',
    )
    process.env.CLAUDE_BG_RENDEZVOUS_SOCK = sock2
    process.env.CLAUDE_BG_SOCKET_TOKENS_PATH = partialTokens
    await startRendezvousServer()
    expect(process.env.CLAUDE_BG_SOCKET_TOKENS_PATH).toBeUndefined()
    expect(existsSync(partialTokens)).toBe(false)
    expect(existsSync(sock2)).toBe(false)
    stopRendezvousServer()

    // 3. Valid tokens file -> unlinks tokens file, scrubs env, enforces rvAuth,
    //    and disconnects unauthenticated clients flooding >64 KiB without newline
    const sock3 = join(dir, 'rv3.sock')
    const validTokens = join(dir, 'valid.tokens.json')
    const rvSecret = mintPtyAuthToken()
    writeFileSync(
      validTokens,
      JSON.stringify({ ptyAuth: 'pty-tok', rvAuth: rvSecret }),
      'utf8',
    )
    process.env.CLAUDE_BG_RENDEZVOUS_SOCK = sock3
    process.env.CLAUDE_BG_SOCKET_TOKENS_PATH = validTokens
    await startRendezvousServer()
    expect(process.env.CLAUDE_BG_SOCKET_TOKENS_PATH).toBeUndefined()
    expect(existsSync(validTokens)).toBe(false)
    expect(existsSync(sock3)).toBe(true)

    try {
      const floodDisconnected = await new Promise<boolean>(resolve => {
        const s = new Socket()
        s.once('connect', () => {
          s.write('A'.repeat(70 * 1024))
        })
        s.once('close', () => resolve(true))
        s.once('error', () => resolve(true))
        s.connect(sock3)
      })
      expect(floodDisconnected).toBe(true)

      // Authenticated supervisor still connects cleanly with rvSecret
      let ready = false
      const rv = connectRendezvous(
        sock3,
        () => {},
        () => {},
        () => {
          ready = true
        },
        rvSecret,
      )
      try {
        for (let i = 0; i < 40 && !ready; i++) {
          await new Promise(r => setTimeout(r, 15))
        }
        expect(ready).toBe(true)
      } finally {
        rv.close()
      }
    } finally {
      stopRendezvousServer()
    }
  })
})
