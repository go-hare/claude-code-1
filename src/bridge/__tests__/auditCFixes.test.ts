import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { mkdtemp, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { gitExe } from '../../utils/git.js'
import {
  attachBridgeProxyConnectTimeout,
  buildBridgeProxyAxiosOptions,
  clearBridgeProxyAgentCacheForTests,
} from '../bridgeApi.js'
import {
  listIntentToAddFiles,
  readWorktreeFile,
} from '../buildWorkspaceDiffResponse.js'
import {
  debugTruncate,
  isInsecureNonLocalhostHttpUrl,
  isLocalhostUrl,
  redactSecrets,
} from '../debugUtils.js'
import { createBridgeSessionsWatch } from '../main/sessionsWatch.js'
import { buildCCRv2SdkUrl, buildSdkUrl } from '../workSecret.js'

afterEach(() => {
  clearBridgeProxyAgentCacheForTests()
})

describe('Auditor C fixes — Bridge security, lifecycle & pooling', () => {
  test('C-H3: redactSecrets & debugTruncate redact CLAUDE_CODE_SESSION_ACCESS_TOKEN and sessionRunner/sessionLifecycle/interactiveMain sanitize secrets', () => {
    const envMsg = JSON.stringify({
      type: 'update_environment_variables',
      variables: {
        CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'sk-ant-secret-token-value-123456',
      },
    })
    const redacted = redactSecrets(envMsg)
    expect(redacted).not.toContain('sk-ant-secret')
    expect(redacted).toContain('[REDACTED]')
    expect(debugTruncate(envMsg)).not.toContain('sk-ant-secret')

    const runnerSrc = readFileSync(
      join(import.meta.dir, '../sessionRunner.ts'),
      'utf8',
    )
    expect(runnerSrc).toContain('update_environment_variables')
    expect(runnerSrc).toContain('[REDACTED]')

    const interactiveSrc = readFileSync(
      join(import.meta.dir, '../main/interactiveMain.ts'),
      'utf8',
    )
    expect(interactiveSrc).toContain('stripGitUrlCredentials(gitRepoUrl)')

    const lifecycleSrc = readFileSync(
      join(import.meta.dir, '../main/sessionLifecycle.ts'),
      'utf8',
    )
    expect(lifecycleSrc).not.toContain('session_ingress_token.slice(0, 8)')
    expect(lifecycleSrc).toContain('[REDACTED]')

    const rcLogSrc = readFileSync(
      join(import.meta.dir, '../rcDebugLog.ts'),
      'utf8',
    )
    expect(rcLogSrc).toContain('0o600')
    expect(rcLogSrc).toContain('isSymlinkPath')
  })

  test('C-H4 & C-H5: strict URL hostname localhost check blocks substring bypasses; workSecret validates sessionId', () => {
    expect(isLocalhostUrl('http://localhost:8211')).toBe(true)
    expect(isLocalhostUrl('http://127.0.0.1:8211')).toBe(true)
    expect(isLocalhostUrl('http://[::1]:8211')).toBe(true)
    expect(isLocalhostUrl('http://localhost.example.com')).toBe(false)
    expect(isLocalhostUrl('http://example.com/localhost')).toBe(false)
    expect(isLocalhostUrl('http://example.com/?x=127.0.0.1')).toBe(false)

    expect(isInsecureNonLocalhostHttpUrl('http://localhost:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('http://127.0.0.1:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('http://[::1]:8211')).toBe(false)
    expect(isInsecureNonLocalhostHttpUrl('https://api.anthropic.com')).toBe(
      false,
    )
    expect(isInsecureNonLocalhostHttpUrl('http://localhost.example.com')).toBe(
      true,
    )
    expect(isInsecureNonLocalhostHttpUrl('http://example.com/localhost')).toBe(
      true,
    )

    expect(buildSdkUrl('http://localhost.example.com', 'sess_1')).toBe(
      'ws://localhost.example.com/v1/session_ingress/ws/sess_1',
    )
    expect(buildSdkUrl('http://localhost:8211', 'sess_1')).toBe(
      'ws://localhost:8211/v2/session_ingress/ws/sess_1',
    )
    expect(() =>
      buildSdkUrl('https://api.anthropic.com', '../../admin'),
    ).toThrow(/Invalid sessionId/)
    expect(() =>
      buildCCRv2SdkUrl('https://api.anthropic.com', '../escape'),
    ).toThrow(/Invalid sessionId/)
  })

  test('C-H6: listIntentToAddFiles skips rename/copy source token and readWorktreeFile uses O_NOFOLLOW + (dev, ino) check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-diff-audit-'))
    try {
      const git = async (args: string[]) =>
        execFileNoThrowWithCwd(gitExe(), args, { cwd: dir })
      expect((await git(['init'])).code).toBe(0)
      await writeFile(join(dir, ' A fake.txt'), 'original\n')
      expect((await git(['add', ' A fake.txt'])).code).toBe(0)
      expect(
        (
          await git([
            '-c',
            'user.email=t@t',
            '-c',
            'user.name=t',
            'commit',
            '-m',
            'init',
          ])
        ).code,
      ).toBe(0)
      // Rename " A fake.txt" -> "renamed.txt" so porcelain -z emits:
      // "R  renamed.txt\0 A fake.txt\0"
      expect((await git(['mv', ' A fake.txt', 'renamed.txt'])).code).toBe(0)
      // Also create a real intent-to-add file
      await writeFile(join(dir, 'real-ita.txt'), 'new\n')
      expect((await git(['add', '-N', 'real-ita.txt'])).code).toBe(0)

      const ita = await listIntentToAddFiles(dir)
      expect(ita).toEqual(['real-ita.txt'])

      // Runtime test: readWorktreeFile refuses symlinks (O_NOFOLLOW) while allowing plain files
      const outside = await mkdtemp(join(tmpdir(), 'ws-diff-outside-'))
      try {
        const secretPath = join(outside, 'secret.txt')
        await writeFile(secretPath, 'top-secret\n')
        const linkPath = join(dir, 'link-to-secret.txt')
        await symlink(secretPath, linkPath)
        const permCtx = {
          mode: 'default',
          additionalWorkingDirectories: new Map([
            [dir, { path: dir, source: 'session' }],
          ]),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        } as unknown as Parameters<typeof readWorktreeFile>[1]
        const symRes = await readWorktreeFile(linkPath, permCtx)
        expect(symRes.kind).toBe('restricted')
        const plainRes = await readWorktreeFile(
          join(dir, 'real-ita.txt'),
          permCtx,
        )
        expect(plainRes).toEqual({ kind: 'ok', content: 'new\n' })
      } finally {
        await rm(outside, { recursive: true, force: true })
      }

      const diffSrc = readFileSync(
        join(import.meta.dir, '../buildWorkspaceDiffResponse.ts'),
        'utf8',
      )
      expect(diffSrc).toContain('O_NOFOLLOW')
      expect(diffSrc).toContain('resolvedStat.dev !== stat.dev')
      expect(diffSrc).toContain('resolvedStat.ino !== stat.ino')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('C-M20: buildBridgeProxyAxiosOptions pools HttpsProxyAgent and attachBridgeProxyConnectTimeout does not poison shared connectOpts.signal', async () => {
    const opts1 = buildBridgeProxyAxiosOptions('https://api.anthropic.com/v1', {
      HTTPS_PROXY: 'http://127.0.0.1:8888',
    })
    const opts2 = buildBridgeProxyAxiosOptions('https://api.anthropic.com/v2', {
      HTTPS_PROXY: 'http://127.0.0.1:8888',
    })
    expect(opts1.httpsAgent).toBe(opts2.httpsAgent)

    const agent = new HttpsProxyAgent('http://127.0.0.1:8888')
    const baseOpts = (
      agent as unknown as { connectOpts: Record<string, unknown> }
    ).connectOpts
    expect(baseOpts.signal).toBeUndefined()

    const seenSignals: AbortSignal[] = []
    ;(
      agent as unknown as {
        connect: (
          this: { connectOpts?: { signal?: AbortSignal } },
          req: unknown,
          opts: unknown,
        ) => Promise<unknown>
      }
    ).connect = async function () {
      if (this.connectOpts?.signal) {
        seenSignals.push(this.connectOpts.signal)
      }
      throw new Error('synthetic')
    }
    attachBridgeProxyConnectTimeout(agent, 50)
    await expect(
      agent.connect({} as never, { host: 'example.com', port: 443 } as never),
    ).rejects.toThrow('synthetic')
    // Shared agent.connectOpts must remain completely unmutated!
    expect(baseOpts.signal).toBeUndefined()
    expect(seenSignals).toHaveLength(1)
  })

  test('C-M20: sessionsWatch refreshes OAuth token on 401 instead of parking 15m', async () => {
    let currentToken = 'stale-tok'
    let refreshCount = 0
    let mintCalls = 0
    let openCalls = 0
    const states: Array<{ state: string; reason?: string }> = []

    const watch = createBridgeSessionsWatch({
      getAccessToken: () => currentToken,
      onAuth401: async stale => {
        expect(stale).toBe('stale-tok')
        refreshCount++
        currentToken = 'fresh-tok'
        return true
      },
      onFrame: () => {},
      onStateChange: (state, reason) => states.push({ state, reason }),
      api: {
        async mintResumeToken(tok) {
          mintCalls++
          if (tok === 'stale-tok') return { status: 401 }
          return { status: 200, resumeToken: 'rt_fresh_1' }
        },
        async open(tok) {
          openCalls++
          expect(tok).toBe('fresh-tok')
          return { status: 404 } // end cleanly after verifying retry
        },
      },
    })

    watch.start()
    await new Promise(r => setTimeout(r, 50))
    watch.stop()

    expect(refreshCount).toBe(1)
    expect(mintCalls).toBe(2)
    expect(openCalls).toBe(1)
    expect(states.some(s => s.reason === 'auth')).toBe(false)
  })

  test('C-H8, C-M20 & C-L22: replBridgeTransport, inboundAttachments, trustedDevice, bridgeLoop, loopShutdown hardening checks', () => {
    const replSrc = readFileSync(
      join(import.meta.dir, '../replBridgeTransport.ts'),
      'utf8',
    )
    expect(replSrc).toContain('if (closed) return')
    expect(replSrc).toContain('sse.close()')

    const attSrc = readFileSync(
      join(import.meta.dir, '../inboundAttachments.ts'),
      'utf8',
    )
    expect(attSrc).toContain('maxRedirects: 0')
    expect(attSrc).toContain('maxContentLength|maxBodyLength')

    const tdSrc = readFileSync(
      join(import.meta.dir, '../trustedDevice.ts'),
      'utf8',
    )
    expect(tdSrc).toContain(
      "trigger !== 'server_denied' && isProactiveEnrollmentDisabled()",
    )
    expect(tdSrc).toContain('maxRedirects: 0')

    const loopSrc = readFileSync(
      join(import.meta.dir, '../main/bridgeLoop.ts'),
      'utf8',
    )
    expect(loopSrc).toContain(
      "signal.removeEventListener('abort', onExternalAbort)",
    )
    expect(loopSrc).toContain('new BoundedSet<string>')
    expect(loopSrc).toContain('new BoundedMap<string, Set<string>>')

    const shutSrc = readFileSync(
      join(import.meta.dir, '../main/loopShutdown.ts'),
      'utf8',
    )
    expect(shutSrc).toContain('clearTimeout(timeoutId)')
    expect(shutSrc).toContain('timeoutId.unref?.()')
  })
})
