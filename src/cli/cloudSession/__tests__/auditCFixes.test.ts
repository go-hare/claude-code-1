import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { setupAxiosMock } from '../../../../tests/mocks/axios.js'
import { postSessionDeviceBind } from '../authAndServeLink.js'
import {
  HeadlessCloudAgentRequests,
  HeadlessCloudFrames,
  HeadlessCloudHostRequests,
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

describe('Auditor C fixes — CloudSession hardening', () => {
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

  test('C-H17: headlessOpeners & headlessHost preserve bound status, mcp refusal_unsaved, handle disposal, end_session break, openingRequests error propagation, and outbound confirmPosted', () => {
    const openersSrc = readFileSync(
      join(import.meta.dir, '../headlessOpeners.ts'),
      'utf8',
    )
    expect(openersSrc).toContain("bound: te.status === 'bound'")
    expect(openersSrc).not.toContain('bound: true,')
    expect(openersSrc).toContain("mcpConsent === 'refusal_unsaved'")
    expect(openersSrc).toContain('dispose: disposeHandles')
    expect(openersSrc).toContain("bridge?.stop('attach_exit')")

    const hostSrc = readFileSync(
      join(import.meta.dir, '../headlessHost.ts'),
      'utf8',
    )
    expect(hostSrc).not.toContain('lastEventId = null')
    expect(hostSrc).toContain('isPermanentPollError(error)')
    expect(hostSrc).toContain('if (opening.required)')
    expect(hostSrc).toContain('outbound.confirmPosted(shiftedItem)')
    expect(hostSrc).toContain('sendUuid ? { uuid: sendUuid } : undefined')
    expect(hostSrc).not.toContain(
      'waitDirSyncSeedAtExit(opts.sessionId, pollAbort)',
    )
    expect(hostSrc).toContain('opened.dispose?.()')
    expect(hostSrc).toContain('getClaudeConfigHomeDir()')
    expect(hostSrc).toContain('fsRealpath(p).catch(() => p)')
    // end_session breaks out of input loop instead of continuing
    const endIdx = hostSrc.indexOf("subtype === 'end_session'")
    const nextBranch = hostSrc.indexOf(
      "subtype === 'set_permission_mode'",
      endIdx,
    )
    expect(hostSrc.slice(endIdx, nextBranch)).toContain('break')
    expect(hostSrc.slice(endIdx, nextBranch)).not.toContain('continue')
  })

  test('C-M20: HeadlessCloudFrames.heldForInit and HeadlessCloudAgentRequests sets are bounded', () => {
    const frames = new HeadlessCloudFrames({
      entry: 'create',
      sessionId: 'cse_cap',
    })
    for (let i = 0; i < WORKER_HELD_FOR_INIT_CAP + 50; i++) {
      const action = frames.handle({ type: 'assistant' }, 'worker')
      if (i < WORKER_HELD_FOR_INIT_CAP) {
        expect(action).toBe('hold')
      } else {
        expect(action).toBe('drop')
      }
    }
    expect(frames.heldForInit.length).toBe(WORKER_HELD_FOR_INIT_CAP)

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
