import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { setupAxiosMock } from '../../../../tests/mocks/axios.js'
import { postSessionDeviceBind } from '../authAndServeLink.js'
import {
  notePendingDirSyncSeed,
  waitDirSyncSeedAtExit,
} from '../dirSyncAndBridge.js'
import {
  hostHeadlessCloudSession,
  isPermanentPollError,
} from '../headlessHost.js'
import {
  HeadlessCloudAgentRequests,
  HeadlessCloudFeatureHandles,
  HeadlessCloudFrames,
  HeadlessCloudHostRequests,
  HeadlessCloudOutbound,
  MAX_AGENT_REQUEST_TRACKED_IDS,
  WORKER_HELD_FOR_INIT_CAP,
} from '../protocolQueues.js'

const axiosHandle = setupAxiosMock()

beforeAll(() => {
  axiosHandle.useStubs = true
})

afterAll(() => {
  axiosHandle.useStubs = false
})

async function* neverEndingInput(): AsyncGenerator<string> {
  await new Promise<void>(() => {})
  yield ''
}

async function* finiteInput(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) {
    yield line
  }
}

describe('Auditor C & Red-Team 3 fixes — CloudSession hardening', () => {
  test('C-H15: postSessionDeviceBind validates sessionId and sets maxRedirects: 0', async () => {
    const bad = await postSessionDeviceBind(
      '../../admin',
      {
        deviceUUID: 'dev-1',
        kid: 'k1',
        signature: 'sig',
        issuedAt: '2026-01-01T00:00:00Z',
      },
      { accessToken: 'tok' },
    )
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.error).toContain('Invalid sessionId')
    }

    let capturedConfig: Record<string, unknown> | undefined
    axiosHandle.stubs.post = async (
      _url: string,
      _body: unknown,
      config?: Record<string, unknown>,
    ) => {
      capturedConfig = config
      return {
        status: 200,
        data: {},
        headers: {},
        statusText: 'OK',
        config: {},
      }
    }
    const ok = await postSessionDeviceBind(
      'cse_valid_123',
      {
        deviceUUID: 'dev-1',
        kid: 'k1',
        signature: 'sig',
        issuedAt: '2026-01-01T00:00:00Z',
      },
      { accessToken: 'tok' },
    )
    expect(ok.ok).toBe(true)
    expect(capturedConfig?.maxRedirects).toBe(0)
  })

  test('R3-H9: isPermanentPollError requires real HTTP status codes (not "timed out after 404 ms")', () => {
    expect(isPermanentPollError({ status: 401 })).toBe(true)
    expect(isPermanentPollError({ response: { status: 403 } })).toBe(true)
    expect(isPermanentPollError({ status: 404 })).toBe(true)
    const untrusted = new Error('device not trusted')
    untrusted.name = 'UntrustedDeviceError'
    expect(isPermanentPollError(untrusted)).toBe(true)
    expect(isPermanentPollError(new Error('HTTP 404 Not Found'))).toBe(true)
    expect(isPermanentPollError(new Error('HTTP/1.1 401 Unauthorized'))).toBe(
      true,
    )
    expect(
      isPermanentPollError(new Error('Request failed with status code 403')),
    ).toBe(true)

    // Transient errors mentioning 401/403/404 as durations/counts must NOT be treated as permanent
    expect(isPermanentPollError(new Error('timed out after 404 ms'))).toBe(
      false,
    )
    expect(isPermanentPollError(new Error('retrying in 401ms'))).toBe(false)
    expect(
      isPermanentPollError(new Error('received 403 bytes before reset')),
    ).toBe(false)
    expect(isPermanentPollError({ status: 500 })).toBe(false)
  })

  test('R3-H9: hostHeadlessCloudSession adopts/disposes passed features, terminates immediately on permanent poll error, and cancels seedAbort at exit', async () => {
    const lifecycleEvents: string[] = []
    const features = new HeadlessCloudFeatureHandles()
    features.adopt([
      {
        feature: 'test-pack',
        onWorkerInit: () => lifecycleEvents.push('init'),
        onWorkerLive: () => lifecycleEvents.push('live'),
        afterFirstReply: () => lifecycleEvents.push('reply'),
        onTurnEnded: () => lifecycleEvents.push('turn_ended'),
        dispose: () => {
          lifecycleEvents.push('disposed')
        },
      },
    ])

    const seedAbort = new AbortController()
    let seedCancelCalled = false
    const seedInternalAbort = new AbortController()
    const seedCompletion = new Promise<void>(resolve => {
      seedAbort.signal.addEventListener('abort', () => resolve(), {
        once: true,
      })
    })
    notePendingDirSyncSeed('cse_perm_err', {
      state: () => 'arming',
      completion: seedCompletion,
      abort: seedInternalAbort,
      cancel: () => {
        seedCancelCalled = true
      },
    })

    let pollCount = 0
    const res = await hostHeadlessCloudSession({
      input: neverEndingInput(),
      sessionId: 'cse_perm_err',
      notices: [],
      notApplied: [],
      serveOnly: false,
      entry: 'create',
      features,
      seedAbort,
      pollEvents: async () => {
        pollCount++
        if (pollCount === 1) {
          return {
            lastEventId: 'e1',
            newEvents: [
              { type: 'system', subtype: 'init', uuid: 'u1' } as never,
              { type: 'result', uuid: 'u2' } as never,
            ],
          } as never
        }
        throw Object.assign(new Error('HTTP 403 Forbidden'), { status: 403 })
      },
    })

    // Terminated with exitCode 1 instead of hanging on open stdin
    expect(res.exitCode).toBe(1)
    expect(res.message).toContain('HTTP 403 Forbidden')
    // Adopted features received full lifecycle events and were disposed
    expect(lifecycleEvents).toEqual([
      'init',
      'live',
      'reply',
      'turn_ended',
      'disposed',
    ])
    expect(features.attached).toHaveLength(0)
    // Both passed seedAbort AND pending seed abort/cancel were triggered at exit
    expect(seedAbort.signal.aborted).toBe(true)
    expect(seedInternalAbort.signal.aborted).toBe(true)
    expect(seedCancelCalled).toBe(true)
  })

  test('R3-H9: waitDirSyncSeedAtExit cancels seed handle when pending seed times out', async () => {
    const passedAbort = new AbortController()
    const seedAbort = new AbortController()
    let cancelled = false
    const notice = await waitDirSyncSeedAtExit(
      'cse_wait_cancel',
      passedAbort,
      20,
      {
        takePendingSeed: () => ({
          state: () => 'started',
          completion: new Promise(() => {}),
          abort: seedAbort,
          cancel: () => {
            cancelled = true
          },
        }),
      },
    )
    expect(notice?.level).toBe('warning')
    expect(passedAbort.signal.aborted).toBe(true)
    expect(seedAbort.signal.aborted).toBe(true)
    expect(cancelled).toBe(true)
  })

  test('R3-M13 & C-M20: HeadlessCloudFrames preserves held frames on attach, does not increment turnCount on cap drop, and HeadlessCloudOutbound.close() abandons postsInFlight', async () => {
    // 1. Attach mode must NOT silently discard held host frames when first worker frame arrives
    const attachFrames = new HeadlessCloudFrames({
      entry: 'attach',
      sessionId: 'cse_attach_held',
    })
    expect(
      attachFrames.handle({ type: 'system', subtype: 'notice' }, 'host'),
    ).toBe('hold')
    expect(attachFrames.heldForInit).toHaveLength(1)
    expect(attachFrames.handle({ type: 'assistant' }, 'worker')).toBe('emit')
    // Held host frame is still available to be drained via releaseHeld()
    expect(attachFrames.heldForInit).toHaveLength(1)
    expect(attachFrames.releaseHeld()).toHaveLength(1)
    expect(attachFrames.heldForInit).toHaveLength(0)

    // 2. Cap drop on 513th frame ({ type: 'result' }) must NOT increment turnCount
    const createFrames = new HeadlessCloudFrames({
      entry: 'create',
      sessionId: 'cse_cap',
    })
    for (let i = 0; i < WORKER_HELD_FOR_INIT_CAP; i++) {
      expect(createFrames.handle({ type: 'assistant' }, 'worker')).toBe('hold')
    }
    expect(createFrames.handle({ type: 'result' }, 'worker')).toBe('drop')
    expect(createFrames.turnCount).toBe(0)
    expect(createFrames.heldForInit.length).toBe(WORKER_HELD_FOR_INIT_CAP)

    // After init + releaseHeld, emitted result increments turnCount
    expect(
      createFrames.handle({ type: 'system', subtype: 'init' }, 'worker'),
    ).toBe('init')
    createFrames.releaseHeld()
    expect(createFrames.handle({ type: 'result' }, 'worker')).toBe('emit')
    expect(createFrames.turnCount).toBe(1)

    // 3. HeadlessCloudOutbound.close() must call abandonPostsInFlight(why)
    const outbound = new HeadlessCloudOutbound(8)
    expect(
      outbound.submit({ kind: 'message', uuid: 'u-inflight', content: 'hi' }),
    ).toBe('new')
    const shifted = outbound.shift()
    expect(shifted?.uuid).toBe('u-inflight')
    expect(outbound.postsInFlight.size).toBe(1)
    expect(outbound.ledger.phaseOf('u-inflight')).toBe('posting')
    outbound.close('session_ended')
    expect(outbound.postsInFlight.size).toBe(0)
    expect(outbound.ledger.phaseOf('u-inflight')).toBe('failed')

    // 4. hostHeadlessCloudSession returns error message without writing directly to stderr
    //    (preventing double-printing in runHeadlessCloudHost)
    const stderrChunks: string[] = []
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      const openingFail = await hostHeadlessCloudSession({
        input: finiteInput([]),
        sessionId: 'bad/id',
        notices: [],
        notApplied: [],
        serveOnly: false,
        entry: 'create',
        openingRequests: [
          {
            request: { subtype: 'set_permission_mode', mode: 'plan' },
            required: true,
            describe: 'permission mode',
          },
        ],
        pollEvents: async () => ({ lastEventId: null, newEvents: [] }),
      })
      expect(openingFail.exitCode).toBe(1)
      expect(openingFail.message).toContain('failed to apply permission mode')
      expect(stderrChunks).toHaveLength(0)
    } finally {
      process.stderr.write = origStderrWrite
    }

    // 5. HeadlessCloudAgentRequests / HeadlessCloudHostRequests sets remain bounded
    const agentReqs = new HeadlessCloudAgentRequests()
    for (let i = 0; i < MAX_AGENT_REQUEST_TRACKED_IDS + 20; i++) {
      agentReqs.cancel(`req_${i}`)
      agentReqs.markAskedOfHost(`ask_${i}`)
      agentReqs.markDerivedId(`drv_${i}`)
    }
    expect(agentReqs.retiredIds.size).toBe(MAX_AGENT_REQUEST_TRACKED_IDS)
    expect(agentReqs.askedOfHost.size).toBe(MAX_AGENT_REQUEST_TRACKED_IDS)
    expect(agentReqs.derivedIds.size).toBe(MAX_AGENT_REQUEST_TRACKED_IDS)

    const hostReqs = new HeadlessCloudHostRequests()
    for (let i = 0; i < MAX_AGENT_REQUEST_TRACKED_IDS + 20; i++) {
      hostReqs.markAnnouncedCancelled(`c_${i}`)
    }
    expect(hostReqs.announcedCancelled.size).toBe(MAX_AGENT_REQUEST_TRACKED_IDS)
  })
})
