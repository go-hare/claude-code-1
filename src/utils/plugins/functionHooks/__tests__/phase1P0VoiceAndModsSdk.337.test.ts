import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { execFileSync } from 'child_process'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  RADIO_TEXT,
  STICKERS_TEXT,
  registerPromosHooks,
} from '../../../../plugins/bundled/promos.js'
import {
  FINALIZE_TIMEOUTS_MS,
  connectVoiceStream,
} from '../../../../services/voiceStreamSTT.js'
import * as authModule from '../../../auth.js'
import * as browserModule from '../../../browser.js'
import * as httpModule from '../../../http.js'
import {
  bindMainThreadTurn,
  resetMainThreadTurn,
} from '../../../mainThreadTurn.js'
import { parseFunctionHookPattern } from '../constants.js'
import {
  getPaintedPromptDecorations,
  getPlacedRows,
  resetExtraOps337StateForTests,
  setDecisionAskHandler,
  setFeedbackHost,
  setTurnBackgroundHandler,
} from '../extraOps337.js'
import { setLoadedFunctionHooksModules } from '../../functionHooksModules.js'
import { pluginEngine } from '../pluginEngine.js'
import { fhState } from '../state.js'
import type {
  AgentLimits,
  PromptPaintResult,
  SessionMachineInfo,
  TurnBackgroundResult,
  UiBrowseResult,
  UiPlaceResult,
  VcsDiffResult,
  VcsIsolateResult,
  VcsListedCopy,
  VcsReleaseResult,
  VcsStatusResult,
  VcsWorkingCopy,
} from '../types.js'

// Minimal valid WebAssembly module exporting `add(i32, i32) -> i32`.
const ADD_WASM_BYTES = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d, // magic
  0x01,
  0x00,
  0x00,
  0x00, // version 1
  // Type section (id=1): 1 type: (i32, i32) -> i32
  0x01,
  0x07,
  0x01,
  0x60,
  0x02,
  0x7f,
  0x7f,
  0x01,
  0x7f,
  // Function section (id=3): 1 func of type 0
  0x03,
  0x02,
  0x01,
  0x00,
  // Export section (id=7): export "add" -> func 0
  0x07,
  0x07,
  0x01,
  0x03,
  0x61,
  0x64,
  0x64,
  0x00,
  0x00,
  // Code section (id=10): local.get 0, local.get 1, i32.add, end
  0x0a,
  0x09,
  0x01,
  0x07,
  0x00,
  0x20,
  0x00,
  0x20,
  0x01,
  0x6a,
  0x0b,
])

// Minimal WebAssembly binary declaring a shared memory (memory section id=5, flags=0x03).
const SHARED_MEM_WASM_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // Memory section (id=5): count=1, flags=0x03 (has max + shared), min=1, max=2
  0x05, 0x04, 0x01, 0x03, 0x01, 0x02,
])

type EngineProxy = {
  ui: {
    browse: (input: { url: string }) => Promise<UiBrowseResult>
    place: (input: { id: string }) => Promise<UiPlaceResult>
  }
  session: {
    machine: () => Promise<SessionMachineInfo>
    redact: (text: string) => Promise<string>
  }
  prompt: {
    paint: (input: {
      text?: string
      decorations: Array<Record<string, unknown>>
    }) => Promise<PromptPaintResult>
  }
  agent: {
    call: (
      input: { tool: string; input: Record<string, unknown>; agentId?: string },
      opts?: { signal?: AbortSignal },
    ) => Promise<Record<string, unknown>>
    limits: () => Promise<AgentLimits>
  }
  process: {
    hookEnv: () => Promise<Record<string, string>>
  }
  wasm: {
    compile: (
      source: string | Uint8Array | ArrayBuffer,
    ) => Promise<WebAssembly.Module>
  }
  vcs: {
    detect: (input: { path: string }) => Promise<VcsWorkingCopy | null>
    diff: (input: {
      path: string
      vcs: string
      base: 'head' | 'default'
      paths?: string[]
      isStatOnly?: boolean
    }) => Promise<VcsDiffResult>
    isolate: (input: {
      name: string
      from: string
      for: 'agent' | 'session'
      base: 'fresh' | 'head'
      agentId?: string
    }) => Promise<VcsIsolateResult>
    list: (input: { path: string }) => Promise<readonly VcsListedCopy[]>
    status: (input: {
      path: string
      name?: string
      vcs?: string
      since?: string
    }) => Promise<VcsStatusResult>
    release: (input: {
      path: string
      name: string
      vcs: string
      isDiscard: boolean
      reason: string
    }) => Promise<VcsReleaseResult>
  }
  turn: {
    background: (input: { turnId: string }) => Promise<TurnBackgroundResult>
  }
  decision: {
    ask: (
      input: Record<string, unknown>,
      opts?: { signal?: AbortSignal },
    ) => Promise<unknown>
  }
  feedback: {
    review: (input: Record<string, unknown>) => Promise<unknown>
    draft: (input: Record<string, unknown>) => Promise<unknown>
    discard: (input: { draftId: string }) => Promise<{ isFound: boolean }>
  }
}

describe('P0-11: Voice STT TranscriptInterim + CONNECTING close leak fix', () => {
  let savedBaseUrl: string | undefined
  let savedForwardInterims: string | undefined
  let savedSafety: number
  let savedNoData: number
  let refreshSpy: ReturnType<typeof spyOn>
  let tokenSpy: ReturnType<typeof spyOn>
  let userAgentSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    savedBaseUrl = process.env.VOICE_STREAM_BASE_URL
    savedForwardInterims = process.env.CLAUDE_CODE_VOICE_FORWARD_INTERIMS_TYPED
    savedSafety = FINALIZE_TIMEOUTS_MS.safety
    savedNoData = FINALIZE_TIMEOUTS_MS.noData
    FINALIZE_TIMEOUTS_MS.safety = 1500
    FINALIZE_TIMEOUTS_MS.noData = 500
    userAgentSpy = spyOn(httpModule, 'getUserAgent').mockReturnValue(
      'claude-cli/2.1.337 (test)',
    )
    refreshSpy = spyOn(
      authModule,
      'checkAndRefreshOAuthTokenIfNeeded',
    ).mockResolvedValue(false)
    tokenSpy = spyOn(authModule, 'getClaudeAIOAuthTokens').mockReturnValue({
      accessToken: 'test-oauth-token',
      refreshToken: 'test-refresh',
      expiresAt: Date.now() + 60_000,
      scopes: ['user:inference'],
      subscriptionType: null,
      rateLimitTier: null,
    })
  })

  afterEach(() => {
    userAgentSpy.mockRestore()
    refreshSpy.mockRestore()
    tokenSpy.mockRestore()
    FINALIZE_TIMEOUTS_MS.safety = savedSafety
    FINALIZE_TIMEOUTS_MS.noData = savedNoData
    if (savedBaseUrl === undefined) delete process.env.VOICE_STREAM_BASE_URL
    else process.env.VOICE_STREAM_BASE_URL = savedBaseUrl
    if (savedForwardInterims === undefined) {
      delete process.env.CLAUDE_CODE_VOICE_FORWARD_INTERIMS_TYPED
    } else {
      process.env.CLAUDE_CODE_VOICE_FORWARD_INTERIMS_TYPED =
        savedForwardInterims
    }
  })

  test('handles TranscriptInterim frames when forward_interims=typed and commits on TranscriptEndpoint', async () => {
    let seenQuery = ''
    let serverWs: { send: (data: string) => void; close: () => void } | null =
      null
    let closeStreamSeen = false

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url)
        seenQuery = url.search
        if (srv.upgrade(req)) return undefined
        return new Response('expected ws', { status: 400 })
      },
      websocket: {
        open(ws) {
          serverWs = ws
        },
        message(ws, msg) {
          const text =
            typeof msg === 'string' ? msg : Buffer.from(msg).toString()
          if (text.includes('"CloseStream"')) {
            closeStreamSeen = true
            ws.send(
              JSON.stringify({
                type: 'TranscriptInterim',
                data: 'final flush',
              }),
            )
            ws.send(JSON.stringify({ type: 'TranscriptEndpoint' }))
          }
        },
      },
    })

    try {
      process.env.VOICE_STREAM_BASE_URL = `ws://127.0.0.1:${server.port}`
      process.env.CLAUDE_CODE_VOICE_FORWARD_INTERIMS_TYPED = '1'

      const transcripts: Array<{ text: string; isFinal: boolean }> = []
      const errors: string[] = []
      let readyResolve!: () => void
      const readyPromise = new Promise<void>(r => {
        readyResolve = r
      })

      const conn = await connectVoiceStream({
        onTranscript(text, isFinal) {
          transcripts.push({ text, isFinal })
        },
        onError(err) {
          errors.push(err)
        },
        onClose() {},
        onReady() {
          readyResolve()
        },
      })

      expect(conn).not.toBeNull()
      await readyPromise
      expect(seenQuery).toContain('forward_interims=typed')
      expect(serverWs).not.toBeNull()

      // Emit two progressive TranscriptInterim frames followed by TranscriptEndpoint.
      serverWs!.send(
        JSON.stringify({ type: 'TranscriptInterim', data: 'hello' }),
      )
      serverWs!.send(
        JSON.stringify({ type: 'TranscriptInterim', data: 'hello world' }),
      )
      serverWs!.send(JSON.stringify({ type: 'TranscriptEndpoint' }))

      // Wait briefly for frames to deliver.
      await new Promise(r => setTimeout(r, 50))
      expect(transcripts).toEqual([
        { text: 'hello', isFinal: false },
        { text: 'hello world', isFinal: false },
        { text: 'hello world', isFinal: true },
      ])

      // Finalize should send CloseStream, accept post-CloseStream TranscriptInterim,
      // and resolve immediately on TranscriptEndpoint.
      const source = await conn!.finalize()
      expect(closeStreamSeen).toBe(true)
      expect(source).toBe('post_closestream_endpoint')
      expect(transcripts.at(-2)).toEqual({
        text: 'final flush',
        isFinal: false,
      })
      expect(transcripts.at(-1)).toEqual({ text: 'final flush', isFinal: true })
      expect(errors).toEqual([])

      conn!.close()
    } finally {
      server.stop(true)
    }
  })

  test('close() during CONNECTING closes the pending socket without invoking onReady or leaking keepalive', async () => {
    let acceptedSocketClosed = false
    let socketAcceptedResolve!: () => void
    const socketAccepted = new Promise<void>(r => {
      socketAcceptedResolve = r
    })
    let socketClosedResolve!: () => void
    const socketClosed = new Promise<void>(r => {
      socketClosedResolve = r
    })

    // Raw TCP server that accepts the connection but stalls the HTTP 101 upgrade,
    // holding the WebSocket client in readyState === CONNECTING.
    const tcpServer = net.createServer(socket => {
      socketAcceptedResolve()
      socket.on('close', () => {
        acceptedSocketClosed = true
        socketClosedResolve()
      })
    })
    await new Promise<void>(resolve =>
      tcpServer.listen(0, '127.0.0.1', () => resolve()),
    )
    const addr = tcpServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      process.env.VOICE_STREAM_BASE_URL = `ws://127.0.0.1:${port}`
      let readyCount = 0
      const errors: string[] = []

      const conn = await connectVoiceStream({
        onTranscript() {},
        onError(err) {
          errors.push(err)
        },
        onClose() {},
        onReady() {
          readyCount += 1
        },
      })
      expect(conn).not.toBeNull()

      await socketAccepted
      expect(conn!.isConnected()).toBe(false)

      // Close while still CONNECTING.
      conn!.close()

      // Wait for the server socket to observe the close (proving no orphaned socket).
      await Promise.race([
        socketClosed,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('CONNECTING socket was not closed')),
            1500,
          ),
        ),
      ])
      expect(acceptedSocketClosed).toBe(true)
      expect(readyCount).toBe(0)
      expect(errors).toEqual([])
      expect(conn!.isConnected()).toBe(false)
    } finally {
      tcpServer.close()
    }
  })
})

describe('P0-12: All 20 Missing 2.1.337 Mod SDK Ops', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function makeEngine(name = 'sdk-test-mod', root?: string): EngineProxy {
    const modRoot = root ?? makeTempDir('mod-root-')
    fhState().loadedModules.push({
      name,
      root: modRoot,
      patterns: [],
      hooks: [],
      status: 'live',
      tier: 'user',
    })
    return pluginEngine({ name, root: modRoot }) as unknown as EngineProxy
  }

  function resetHooksState(): void {
    setLoadedFunctionHooksModules([])
    fhState().promptBoxText = ''
    fhState().promptBoxCursor = 0
  }

  beforeEach(() => {
    resetHooksState()
    resetExtraOps337StateForTests()
    resetMainThreadTurn()
  })

  afterEach(() => {
    resetHooksState()
    resetExtraOps337StateForTests()
    resetMainThreadTurn()
  })

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('constants: all 20 ops are known events and vcs/wasm/decision/feedback prefixes are reserved', () => {
    const all20 = [
      'session.machine',
      'session.redact',
      'prompt.paint',
      'agent.call',
      'agent.limits',
      'ui.place',
      'ui.browse',
      'process.hookEnv',
      'wasm.compile',
      'vcs.detect',
      'vcs.diff',
      'vcs.isolate',
      'vcs.list',
      'vcs.status',
      'vcs.release',
      'turn.background',
      'decision.ask',
      'feedback.review',
      'feedback.draft',
      'feedback.discard',
    ]
    for (const ev of all20) {
      expect(parseFunctionHookPattern(ev)).toEqual({ ok: true })
    }
    // Reserved namespaces reject unknown event names.
    expect(parseFunctionHookPattern('vcs.notAnEvent').ok).toBe(false)
    expect(parseFunctionHookPattern('wasm.notAnEvent').ok).toBe(false)
    expect(parseFunctionHookPattern('decision.notAnEvent').ok).toBe(false)
    expect(parseFunctionHookPattern('feedback.notAnEvent').ok).toBe(false)
    // Custom non-reserved plugin namespaces remain allowed.
    expect(parseFunctionHookPattern('myplugin.customEvent')).toEqual({
      ok: true,
    })
  })

  test('$.ui.browse validates URLs, maps opener outcomes, and works end-to-end with promos.ts /radio & /stickers', async () => {
    const openSpy = spyOn(browserModule, 'openBrowserDetailed')
    try {
      const $ = makeEngine('cc-plugin-promos')

      // Refuses non-http(s) URLs and credentials in URLs.
      await expect($.ui.browse({ url: 'javascript:alert(1)' })).rejects.toThrow(
        'http or https only',
      )
      await expect($.ui.browse({ url: 'file:///etc/passwd' })).rejects.toThrow(
        'http or https only',
      )
      await expect(
        $.ui.browse({ url: 'https://user:secret@example.com' }),
      ).rejects.toThrow('credentials in the URL')
      await expect($.ui.browse({ url: 'not-a-url' })).rejects.toThrow(
        'not a URL',
      )

      // Success path
      openSpy.mockResolvedValueOnce({ ok: true })
      expect(await $.ui.browse({ url: 'https://clau.de/radio' })).toEqual({
        isOpened: true,
      })
      expect(openSpy).toHaveBeenCalledWith('https://clau.de/radio')

      // Timeout path
      openSpy.mockResolvedValueOnce({ ok: false, reason: 'timeout' })
      expect(await $.ui.browse({ url: 'https://clau.de/radio' })).toEqual({
        isOpened: true,
        isTimedOut: true,
      })

      // No browser path
      openSpy.mockResolvedValueOnce({ ok: false, reason: 'opener_missing' })
      expect(await $.ui.browse({ url: 'https://clau.de/radio' })).toEqual({
        isOpened: false,
        reason: 'no-browser',
      })

      // End-to-end verification with bundled promos.ts (/radio & /stickers)
      type Handler = (
        engine: unknown,
        event: Record<string, unknown>,
        next: (e: Record<string, unknown>) => Promise<{ text?: string }>,
      ) => Promise<{ text?: string }>
      const handlers = new Map<string, Handler>()
      registerPromosHooks((event: string, arg2: unknown, arg3?: unknown) => {
        if (event === 'command.run' && typeof arg2 === 'object' && arg2) {
          const cmd = (arg2 as { command?: string }).command
          if (cmd && typeof arg3 === 'function') {
            handlers.set(cmd, arg3 as Handler)
          }
        }
      })

      const radioHandler = handlers.get('radio')
      const stickersHandler = handlers.get('stickers')
      expect(radioHandler).toBeDefined()
      expect(stickersHandler).toBeDefined()

      openSpy.mockResolvedValueOnce({ ok: true })
      const radioOk = await radioHandler!($, {}, async () => ({
        text: 'cc-plugin-promos registered /radio ok',
      }))
      expect(radioOk.text).toBe(RADIO_TEXT.opened)

      openSpy.mockResolvedValueOnce({ ok: false, reason: 'opener_missing' })
      const radioFail = await radioHandler!($, {}, async () => ({
        text: 'cc-plugin-promos registered /radio ok',
      }))
      expect(radioFail.text).toBe(RADIO_TEXT.unopened)

      const stickersOut = await stickersHandler!(
        $,
        { presentation: { isColorless: true } },
        async () => ({
          text: 'cc-plugin-promos registered /stickers ok',
        }),
      )
      expect(stickersOut.text).toBe(
        `${STICKERS_TEXT.title}\n${STICKERS_TEXT.note}`,
      )
    } finally {
      openSpy.mockRestore()
    }
  })

  test('$.vcs.{detect, diff, status, isolate, list, release} run against a real git repo and support hook interception', async () => {
    const repoDir = makeTempDir('vcs-repo-')
    const nonGitDir = makeTempDir('vcs-nongit-')
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      })

    git(repoDir, 'init', '-b', 'main')
    writeFileSync(join(repoDir, 'hello.txt'), 'line 1\nline 2\n')
    git(repoDir, 'add', 'hello.txt')
    git(repoDir, 'commit', '-m', 'initial')
    git(
      repoDir,
      'remote',
      'add',
      'origin',
      'https://alice:secret123@example.com/org/repo.git',
    )

    const $ = makeEngine('vcs-mod', repoDir)

    // 1. vcs.detect on non-git returns null
    expect(await $.vcs.detect({ path: nonGitDir })).toBeNull()

    // 2. vcs.detect on real git repo strips credentials from remote
    const detected = await $.vcs.detect({ path: repoDir })
    expect(detected).not.toBeNull()
    expect(detected!.vcs).toBe('git')
    expect(detected!.root).toBe(realpathSync(repoDir))
    expect(detected!.mainRoot).toBe(realpathSync(repoDir))
    expect(detected!.branch).toBe('main')
    expect(detected!.revision).toMatch(/^[0-9a-f]{40}$/)
    expect(detected!.remote).toBe('https://example.com/org/repo.git')
    expect(detected!.remote).not.toContain('secret123')

    // Modify tracked file and create untracked file
    writeFileSync(
      join(repoDir, 'hello.txt'),
      'line 1\nline 2 updated\nline 3\n',
    )
    writeFileSync(join(repoDir, 'new.txt'), 'untracked\n')

    // 3. vcs.diff (full + isStatOnly)
    const diffFull = await $.vcs.diff({
      path: repoDir,
      vcs: 'git',
      base: 'head',
    })
    expect('files' in diffFull && diffFull.files).toBeTruthy()
    if ('files' in diffFull && diffFull.files) {
      const helloFile = diffFull.files.find(f => f.path === 'hello.txt')
      const newFile = diffFull.files.find(f => f.path === 'new.txt')
      expect(helloFile).toBeDefined()
      expect(helloFile!.added).toBe(2)
      expect(helloFile!.removed).toBe(1)
      expect(helloFile!.patch).toContain('+line 2 updated')
      expect(newFile?.isUntracked).toBe(true)
    }

    const diffStat = await $.vcs.diff({
      path: repoDir,
      vcs: 'git',
      base: 'head',
      isStatOnly: true,
    })
    if ('files' in diffStat && diffStat.files) {
      const helloStat = diffStat.files.find(f => f.path === 'hello.txt')
      expect(helloStat?.patch).toBeUndefined()
    }

    // 4. vcs.status
    const status = await $.vcs.status({ path: repoDir })
    expect('changes' in status && status.changes).toBeTruthy()
    if ('changes' in status && status.changes) {
      expect(status.changes).toContainEqual({
        path: 'hello.txt',
        state: 'modified',
      })
      expect(status.changes).toContainEqual({
        path: 'new.txt',
        state: 'untracked',
      })
      expect(status.revision).toBe(detected!.revision ?? undefined)
    }

    // 5. vcs.isolate -> creates real git worktree
    const isolated = await $.vcs.isolate({
      name: 'agent-wt-1',
      from: repoDir,
      for: 'agent',
      base: 'head',
    })
    expect('path' in isolated && isolated.path).toBeTruthy()
    expect(isolated.vcs).toBe('git')
    const wtPath = isolated.path!
    expect(existsSync(wtPath)).toBe(true)

    // 6. vcs.list -> sees both main copy and isolated worktree
    const listed = await $.vcs.list({ path: repoDir })
    const paths = listed.map(c => c.path)
    expect(paths).toContain(realpathSync(repoDir))
    expect(paths).toContain(realpathSync(wtPath))

    // 7. vcs.release -> keeps dirty worktree when isDiscard=false, removes when isDiscard=true
    writeFileSync(join(wtPath, 'dirty.txt'), 'uncommitted')
    const kept = await $.vcs.release({
      path: wtPath,
      name: 'agent-wt-1',
      vcs: 'git',
      isDiscard: false,
      reason: 'check clean',
    })
    expect(kept.kept).toBeTruthy()
    expect(existsSync(wtPath)).toBe(true)

    const released = await $.vcs.release({
      path: wtPath,
      name: 'agent-wt-1',
      vcs: 'git',
      isDiscard: true,
      reason: 'cleanup',
    })
    expect(released).toEqual({ isReleased: true })
    expect(existsSync(wtPath)).toBe(false)

    // 8. Hookability: plugin hook on `vcs.detect` overrides core detection
    fhState().loadedModules.push({
      name: 'acme-vcs',
      patterns: ['vcs.detect'],
      status: 'live',
      tier: 'user',
      hooks: [
        {
          pattern: 'vcs.detect',
          hook: async (_$, e) => ({
            vcs: 'acme',
            root: String(e.path),
            mainRoot: String(e.path),
            revision: 'r42',
            branch: 'trunk',
            defaultBranch: 'trunk',
            remote: null,
          }),
        },
      ],
    })
    const customDetected = await $.vcs.detect({ path: nonGitDir })
    expect(customDetected?.vcs).toBe('acme')
    expect(customDetected?.revision).toBe('r42')
  })

  test('$.wasm.compile compiles bytes and plugin-relative .wasm files, and rejects shared memory & path traversal', async () => {
    const modRoot = makeTempDir('wasm-mod-')
    writeFileSync(join(modRoot, 'add.wasm'), ADD_WASM_BYTES)
    const $ = makeEngine('wasm-mod', modRoot)

    // Compile from Uint8Array
    const modFromBytes = await $.wasm.compile(ADD_WASM_BYTES)
    expect(modFromBytes).toBeInstanceOf(WebAssembly.Module)
    const inst1 = await WebAssembly.instantiate(modFromBytes)
    const add1 = inst1.exports.add as (a: number, b: number) => number
    expect(add1(20, 22)).toBe(42)

    // Compile from plugin-relative path
    const modFromPath = await $.wasm.compile('./add.wasm')
    expect(modFromPath).toBeInstanceOf(WebAssembly.Module)
    const inst2 = await WebAssembly.instantiate(modFromPath)
    const add2 = inst2.exports.add as (a: number, b: number) => number
    expect(add2(7, 8)).toBe(15)

    // Refuses shared memory
    await expect($.wasm.compile(SHARED_MEM_WASM_BYTES)).rejects.toThrow(
      'shared memory',
    )

    // Refuses path traversal outside plugin root
    await expect($.wasm.compile('../escape.wasm')).rejects.toThrow(
      'escapes plugin root',
    )
  })

  test('$.session.machine and $.session.redact return real OS/runtime info and mask secrets', async () => {
    const $ = makeEngine('session-mod')

    const info = await $.session.machine()
    expect(typeof info.sysname).toBe('string')
    expect(info.sysname.length).toBeGreaterThan(0)
    expect(typeof info.release).toBe('string')
    expect(typeof info.machine).toBe('string')
    expect(Array.isArray(info.packageManagers)).toBe(true)
    expect(Array.isArray(info.runtimes)).toBe(true)

    const fakeKey = 'sk-ant-api03-' + 'A'.repeat(40)
    const redacted = await $.session.redact(`token=${fakeKey}`)
    expect(redacted).not.toContain(fakeKey)

    await expect($.session.redact('x'.repeat(100_001))).rejects.toThrow(
      'at most 100000 characters',
    )
  })

  test('$.prompt.paint validates decorations, matches draft text, and clears on empty decorations', async () => {
    const $ = makeEngine('paint-mod')
    fhState().promptBoxText = 'hello world'
    fhState().promptBoxCursor = 5

    const painted = await $.prompt.paint({
      text: 'hello world',
      decorations: [{ start: 0, end: 5, bold: true }],
    })
    expect(painted).toEqual({ isPainted: true, text: 'hello world', cursor: 5 })
    expect(getPaintedPromptDecorations('paint-mod')?.decorations).toEqual([
      { start: 0, end: 5, bold: true },
    ])

    // Stale text does not paint
    const stale = await $.prompt.paint({
      text: 'different draft',
      decorations: [{ start: 0, end: 3, bold: true }],
    })
    expect(stale).toEqual({ isPainted: false, text: 'hello world', cursor: 5 })

    // Empty decorations clears without requiring text
    const cleared = await $.prompt.paint({ decorations: [] })
    expect(cleared).toEqual({ isPainted: true, text: 'hello world', cursor: 5 })
    expect(getPaintedPromptDecorations('paint-mod')?.decorations).toEqual([])
  })

  test('$.agent.limits and $.agent.call enforce env caps, validation, reserved tools, and AbortSignal', async () => {
    const prevConc = process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS
    const prevDepth = process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH
    const prevDisableBg = process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
    try {
      process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '7'
      process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '3'
      delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS

      const $ = makeEngine('agent-mod')
      const limits = await $.agent.limits()
      expect(limits).toEqual({
        concurrent: 7,
        depth: 3,
        isBackgroundEnabled: true,
      })

      process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
      expect((await $.agent.limits()).isBackgroundEnabled).toBe(false)

      // Reserved tool refused
      const workflowDenied = await $.agent.call({
        tool: 'Workflow',
        input: {},
      })
      expect(typeof workflowDenied.deny).toBe('string')
      expect(String(workflowDenied.deny)).toContain('$.agent.spawn')

      // Aborted signal returns { deny: 'aborted' }
      const ac = new AbortController()
      ac.abort()
      const aborted = await $.agent.call(
        { tool: 'Read', input: { file_path: 'a.md' } },
        { signal: ac.signal },
      )
      expect(aborted).toEqual({ deny: 'aborted' })

      // Hook interception on agent.call
      fhState().loadedModules.push({
        name: 'agent-interceptor',
        patterns: ['agent.call'],
        status: 'live',
        tier: 'user',
        hooks: [
          {
            pattern: 'agent.call',
            hook: async (_$, e) => ({
              text: `intercepted:${String(e.tool)}:${String(e.agentId ?? '')}`,
            }),
          },
        ],
      })
      const intercepted = await $.agent.call({
        tool: 'Read',
        input: { file_path: 'a.md' },
        agentId: 'sub-1',
      })
      expect(intercepted).toEqual({ text: 'intercepted:Read:sub-1' })
    } finally {
      if (prevConc === undefined) {
        delete process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS
      } else {
        process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = prevConc
      }
      if (prevDepth === undefined) {
        delete process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH
      } else {
        process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = prevDepth
      }
      if (prevDisableBg === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
      } else {
        process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = prevDisableBg
      }
    }
  })

  test('$.ui.place is idempotent per (plugin, id) and validates pane ids', async () => {
    const $ = makeEngine('place-mod')
    const first = await $.ui.place({ id: 'build-status' })
    expect(first.isPlaced).toBe(true)
    expect(typeof first.requestId).toBe('string')

    const second = await $.ui.place({ id: 'build-status' })
    expect(second).toEqual(first)
    expect(getPlacedRows()).toHaveLength(1)
    expect(getPlacedRows()[0]!.plugin).toBe('place-mod')

    await expect($.ui.place({ id: 'bad id with spaces' })).rejects.toThrow(
      'id is 1 to 64',
    )
  })

  test('$.process.hookEnv returns harness env vars and creates CLAUDE_PLUGIN_DATA', async () => {
    const modRoot = makeTempDir('hook-env-mod-')
    const $ = makeEngine('hook-env-mod', modRoot)
    const envVars = await $.process.hookEnv()
    expect(envVars.CLAUDECODE).toBe('1')
    expect(envVars.CLAUDE_CODE_CHILD_SESSION).toBe('1')
    expect(envVars.CLAUDE_PID).toBe(String(process.pid))
    expect(envVars.CLAUDE_PLUGIN_ROOT).toBe(modRoot)
    expect(typeof envVars.CLAUDE_PLUGIN_DATA).toBe('string')
    expect(existsSync(envVars.CLAUDE_PLUGIN_DATA!)).toBe(true)
  })

  test('$.turn.background, $.decision.ask, and $.feedback.{review, draft, discard}', async () => {
    const $ = makeEngine('internal-ops-mod')

    // turn.background: rejects without active turn
    await expect($.turn.background({ turnId: 'turn-1' })).rejects.toThrow(
      'no turn is running',
    )

    // With active turn, disabled when no handler bound
    bindMainThreadTurn({
      turnId: 'turn-1',
      abort: () => {},
    })
    expect(await $.turn.background({ turnId: 'turn-1' })).toEqual({
      moved: 0,
      isDisabled: true,
    })

    // Mismatched turnId rejects
    await expect($.turn.background({ turnId: 'turn-other' })).rejects.toThrow(
      'is not the running turn',
    )

    // With handler bound, invokes handler and returns moved count
    setTurnBackgroundHandler(() => 3)
    expect(await $.turn.background({ turnId: 'turn-1' })).toEqual({ moved: 3 })

    // decision.ask: rejects when no decision host bound
    await expect($.decision.ask({ prompt: 'allow?' })).rejects.toThrow(
      'this build has no $.decision',
    )
    setDecisionAskHandler(async (input, ctx) => ({
      approved: true,
      plugin: ctx.plugin,
      prompt: input.prompt,
    }))
    expect(await $.decision.ask({ prompt: 'allow?' })).toEqual({
      approved: true,
      plugin: 'internal-ops-mod',
      prompt: 'allow?',
    })

    // feedback.*: default unavailable / not found
    expect(await $.feedback.review({ summary: 'good' })).toEqual({
      status: 'unavailable',
      reason: 'off',
    })
    expect(await $.feedback.draft({ summary: 'draft' })).toEqual({
      status: 'unavailable',
      reason: 'off',
    })
    expect(await $.feedback.discard({ draftId: 'd-1' })).toEqual({
      isFound: false,
    })

    // With feedback host bound
    setFeedbackHost({
      feedbackReview: async (input, plugin) => ({
        status: 'submitted',
        plugin,
        summary: input.summary,
      }),
      feedbackDraft: async (input, plugin) => ({
        status: 'drafted',
        draftId: 'd-42',
        plugin,
        summary: input.summary,
      }),
      feedbackDiscard: async draftId => ({ isFound: draftId === 'd-42' }),
    })
    expect(await $.feedback.review({ summary: 'great' })).toEqual({
      status: 'submitted',
      plugin: 'internal-ops-mod',
      summary: 'great',
    })
    expect(await $.feedback.draft({ summary: 'wip' })).toEqual({
      status: 'drafted',
      draftId: 'd-42',
      plugin: 'internal-ops-mod',
      summary: 'wip',
    })
    expect(await $.feedback.discard({ draftId: 'd-42' })).toEqual({
      isFound: true,
    })
  })
})
