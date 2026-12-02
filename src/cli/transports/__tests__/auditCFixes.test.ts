import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { CcrWorkerStateUploader } from '../ccrClient.js'
import { SSETransport } from '../SSETransport.js'

describe('Auditor C fixes — SSETransport & CCRClient lifecycle/security', () => {
  test('C-H8 & C-H5: SSETransport.close() transitions to closed, blocks reopenAtOnce resurrection, and uses redirect: error + maxRedirects: 0', () => {
    const transport = new SSETransport(
      new URL(
        'https://api.example.test/v2/session_ingress/session/s1/events/stream',
      ),
      { Authorization: 'Bearer tok' },
    )
    expect(transport.isClosedStatus()).toBe(false)
    transport.close()
    expect(transport.isClosedStatus()).toBe(true)

    // Calling reopenAtOnce on a closed transport must NOT resurrect it
    transport.reopenAtOnce('renewal')
    expect(transport.isClosedStatus()).toBe(true)

    const src = readFileSync(
      join(import.meta.dir, '../SSETransport.ts'),
      'utf8',
    )
    expect(src).toContain("redirect: 'error'")
    expect(src).toContain('getProxyFetchOptions')
    expect(src).toContain('CONNECT_TIMEOUT_MS')
    expect(src).toContain('POST_TIMEOUT_MS')
    expect(src).toContain('maxRedirects: 0')
    expect(src).toContain('this.cleanupTimersAndMonitors()')
    expect(src).toContain('this.reconnectTimer.unref?.()')
    expect(src).toContain('this.livenessTimer.unref?.()')
  })

  test('C-H8: CcrWorkerStateUploader.close() aborts retry sleep immediately and does not start new drain', async () => {
    let sendCalls = 0
    const uploader = new CcrWorkerStateUploader({
      send: async () => {
        sendCalls++
        return false
      },
      baseDelayMs: 30_000,
      maxDelayMs: 30_000,
      jitterMs: 0,
    })

    uploader.enqueue({ worker_status: 'running' })
    await new Promise(r => setTimeout(r, 20))
    expect(sendCalls).toBe(1)

    const t0 = Date.now()
    uploader.close()
    // flush() must resolve immediately after close() instead of waiting 30s
    const flushed = await uploader.flush()
    expect(flushed).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(sendCalls).toBe(1)

    const ccrSrc = readFileSync(
      join(import.meta.dir, '../ccrClient.ts'),
      'utf8',
    )
    expect(ccrSrc).toContain('maxRedirects: 0')
  })
})
