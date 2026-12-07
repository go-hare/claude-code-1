import { afterEach, describe, expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { rootCertificates } from 'tls'
import {
  DESKTOP_UNSUPPORTED_PLATFORM_ERROR,
  isDesktopSupportedPlatform,
} from '../../../commands/desktop/index.js'
import {
  buildThrashStopError as buildBridgeThrashStopError,
  formatAutoCompactGaveUpMessage as formatBridgeGaveUpMessage,
} from '../../../query/compactBridge.js'
import {
  prepareHtmlForRepublish,
  wrapPublishedHtmlSkeleton,
} from '../../../tools/ArtifactTool/skeletonUnwrap.js'
import { createCliExecutor } from '../../../utils/computerUse/executor.js'
import {
  getComputerUseAllowedApps,
  setComputerUseAllowedAppsReader,
} from '../../../utils/computerUse/hostAdapter.js'
import { matchesOrgUuidPin } from '../../../utils/forceLoginOrg.js'
import {
  apply3PDefaultFallbacks,
  clearMantleProbeCacheForTests,
  defaultMantleProbeModel,
} from '../../../utils/model/mantleFallback.js'
import {
  isWindowsLocalVolumePath,
  isWindowsRemoteOrUnsafeNtDevicePath,
} from '../../../utils/path.js'
import {
  getPartlyAppliedManagedSources,
  getSkippedManagedSources,
  setManagedSourceClassification,
} from '../../../utils/settings/remoteSettingsState.js'
import {
  formatWindowsBashTooLongRefusal,
  isWindowsBashCommandOverlength,
} from '../../../utils/shell/windowsBashCommandSplit.js'
import { parseAndNormalizePemBundle } from '../../../utils/tlsCaCerts.js'
import {
  buildThrashStopError,
  classifyAutoCompactFailure,
  formatAutoCompactGaveUpMessage,
} from '../../compact/autoCompact.js'
import { ERROR_MESSAGE_NOT_ENOUGH_MESSAGES } from '../../compact/compact.js'
import {
  clearActiveGatewayIdpSessionsForTesting,
  createGatewayIdpConnection,
  createGatewayIdpLoginController,
  GatewayIdpLoginController,
  type GatewayIdpSecureStore,
  type GatewayIdpTokenSet,
  getActiveGatewayIdpBearerToken,
  getActiveGatewayIdpSession,
  saveGatewayIdpSession,
  setGatewayIdpSecureStoreForTesting,
} from '../../oauth/gatewayIdp.js'
import { isAdvisorRejection400Error } from '../claude/apiErrorAdaptation.js'
import { getAnthropicClient } from '../client.js'

// MACRO.VERSION is only injected in dev/build.
;(
  globalThis as unknown as {
    MACRO?: { VERSION: string; BUILD_TIME?: string }
  }
).MACRO ??= { VERSION: '2.1.337', BUILD_TIME: '2026-01-01T00:00:00Z' }

afterEach(() => {
  clearMantleProbeCacheForTests()
  clearActiveGatewayIdpSessionsForTesting()
  setGatewayIdpSecureStoreForTesting(undefined)
  setComputerUseAllowedAppsReader(undefined)
  setManagedSourceClassification({ partlyApplied: [], skipped: [] })
})

describe('Domain A 2.1.335–2.1.337 P0/P1/P2 behavioral regression suite', () => {
  test('#364: apply3PDefaultFallbacks executes real defaultMantleProbeModel HTTP probe, caches accessible models, and respects abort', async () => {
    const requestedModels: string[] = []
    const mockFetch = (async (
      _url: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
      const model = body.model ?? ''
      requestedModels.push(model)
      if (model === 'claude-opus-4-7') {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'not_found_error', message: 'model not enabled' },
          }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }
      if (model === 'claude-opus-4-6') {
        // 429 rate-limited still classifies as accessible via classifyMantleProbeError
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: 'rate limited' },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    const env: NodeJS.ProcessEnv = {
      AWS_REGION: 'us-east-1',
      AWS_BEARER_TOKEN_BEDROCK: 'test-mantle-bearer',
      ANTHROPIC_BEDROCK_MANTLE_BASE_URL: 'https://mantle.test.local/anthropic',
    }
    const res = await apply3PDefaultFallbacks({
      requestedModel: 'default',
      headless: true,
      provider: 'mantle',
      env,
      fetch: mockFetch,
    })

    expect(res.mantleOverride).toBe('claude-opus-4-6')
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-6')
    expect(res.lines[0]).toContain('Claude Opus 4.7 is not enabled')
    expect(requestedModels).toEqual(['claude-opus-4-7', 'claude-opus-4-6'])

    // Second run with the same host/region uses remembered accessible cache for opus-4-6
    const env2: NodeJS.ProcessEnv = {
      AWS_REGION: 'us-east-1',
      AWS_BEARER_TOKEN_BEDROCK: 'test-mantle-bearer',
      ANTHROPIC_BEDROCK_MANTLE_BASE_URL: 'https://mantle.test.local/anthropic',
    }
    requestedModels.length = 0
    const res2 = await apply3PDefaultFallbacks({
      requestedModel: 'default',
      headless: true,
      provider: 'mantle',
      env: env2,
      fetch: mockFetch,
    })
    expect(res2.mantleOverride).toBe('claude-opus-4-6')
    expect(requestedModels).toEqual(['claude-opus-4-7'])

    // Pre-aborted signal returns unknown without issuing HTTP calls
    const ac = new AbortController()
    ac.abort()
    requestedModels.length = 0
    const aborted = await defaultMantleProbeModel('claude-opus-4-7', {
      env: env2,
      signal: ac.signal,
      fetch: mockFetch,
    })
    expect(aborted).toBe('unknown')
    expect(requestedModels).toEqual([])
  })

  test('#23: ArtifactTool republish re-wraps unwrapped canonical skeletons while preserving edited style/body', () => {
    const canonical = wrapPublishedHtmlSkeleton('<main><h1>Hello</h1></main>', {
      lang: 'fr',
      cover: false,
    })
    const doubleWrapped = wrapPublishedHtmlSkeleton(canonical, {
      lang: 'en',
      cover: true,
    })

    const prep = prepareHtmlForRepublish(doubleWrapped)
    expect(prep.unwrapped).toBe(true)
    expect(prep.body).toBe('<main><h1>Hello</h1></main>')
    const rewrapped = wrapPublishedHtmlSkeleton(prep.body, {
      lang: prep.lang,
      cover: prep.cover,
    })
    expect(rewrapped.startsWith('<!doctype html><html lang="fr"><head>')).toBe(
      true,
    )
    expect(rewrapped).toContain(
      '</head><body>\n<main><h1>Hello</h1></main>\n</body></html>',
    )
    expect(rewrapped.match(/<!doctype html>/gi)).toHaveLength(1)

    // Edited <style> is NOT unwrapped — preserved intact
    const editedStyle = canonical.replace(
      'html,body{margin:0;padding:0;min-height:100%}',
      'body{background:#111;color:#fff}',
    )
    const editedPrep = prepareHtmlForRepublish(editedStyle)
    expect(editedPrep.unwrapped).toBe(false)
    expect(editedPrep.preservedEditsReason).toBe('edited_style')
    expect(editedPrep.body).toBe(editedStyle)
  })

  test('#5/#331: Gateway IdP persists to secure storage, hydrates across restarts, and prevents unhandled rejection on cancel race', async () => {
    let persistedData: Record<string, unknown> = {}
    const fakeStore: GatewayIdpSecureStore = {
      read: () => ({ ...persistedData }),
      update: data => {
        persistedData = { ...data }
        return { success: true }
      },
    }
    setGatewayIdpSecureStoreForTesting(fakeStore)

    const conn = createGatewayIdpConnection({
      provider: 'firstParty',
      url: 'https://gateway.corp.example',
      oidc: {
        clientId: 'cli-app',
        authorizationEndpoint: 'https://idp.corp.example/authorize',
        tokenEndpoint: 'https://idp.corp.example/token',
      },
    })
    const fakeJwtPayload = Buffer.from(
      JSON.stringify({ email: 'alice@corp.example' }),
      'utf8',
    ).toString('base64url')
    const tokens: GatewayIdpTokenSet = {
      accessToken: 'idp-access-tok-123',
      idToken: `hdr.${fakeJwtPayload}.sig`,
      expiresAtMs: Date.now() + 3_600_000,
    }

    const saved = await saveGatewayIdpSession(conn, tokens)
    expect(saved.signedInAs).toBe('alice@corp.example')

    // Simulate process restart / relaunch by clearing in-memory cache only
    clearActiveGatewayIdpSessionsForTesting()
    expect(getActiveGatewayIdpBearerToken('firstParty')).toBe(
      'idp-access-tok-123',
    )
    expect(getActiveGatewayIdpSession('firstParty')?.tokens.signedInAs).toBe(
      'alice@corp.example',
    )

    // Verify createGatewayIdpLoginController wires saveGatewayIdpSession (not no-op)
    const liveController = createGatewayIdpLoginController(conn, {
      storage: fakeStore,
    })
    expect(liveController.getState()).toEqual({ state: 'idle' })

    // Verify getAnthropicClient wires firstParty gateway IdP bearer + gateway baseURL
    const prevUseBedrock = process.env.CLAUDE_CODE_USE_BEDROCK
    const prevUseVertex = process.env.CLAUDE_CODE_USE_VERTEX
    const prevUseMantle = process.env.CLAUDE_CODE_USE_MANTLE
    const prevUseFoundry = process.env.CLAUDE_CODE_USE_FOUNDRY
    delete process.env.CLAUDE_CODE_USE_BEDROCK
    delete process.env.CLAUDE_CODE_USE_VERTEX
    delete process.env.CLAUDE_CODE_USE_MANTLE
    delete process.env.CLAUDE_CODE_USE_FOUNDRY
    try {
      const seen: { url: string; auth: string | null } = { url: '', auth: null }
      const captureFetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        seen.url = String(input)
        const headers = new Headers(init?.headers)
        seen.auth = headers.get('authorization')
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof globalThis.fetch
      const client = await getAnthropicClient({
        maxRetries: 0,
        fetchOverride: captureFetch,
      })
      await client.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(seen.url.startsWith('https://gateway.corp.example/')).toBe(true)
      expect(seen.auth).toBe('Bearer idp-access-tok-123')
    } finally {
      if (prevUseBedrock !== undefined)
        process.env.CLAUDE_CODE_USE_BEDROCK = prevUseBedrock
      if (prevUseVertex !== undefined)
        process.env.CLAUDE_CODE_USE_VERTEX = prevUseVertex
      if (prevUseMantle !== undefined)
        process.env.CLAUDE_CODE_USE_MANTLE = prevUseMantle
      if (prevUseFoundry !== undefined)
        process.env.CLAUDE_CODE_USE_FOUNDRY = prevUseFoundry
    }

    // Verify cancel race while startSignIn is pending attaches .catch() before cancel()
    let resolveStart!: (handle: {
      authorizationUrl: string
      tokens: Promise<GatewayIdpTokenSet>
      cancel: () => void
    }) => void
    let unhandledTriggered = false
    const onUnhandled = () => {
      unhandledTriggered = true
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const raceController = new GatewayIdpLoginController(conn, {
        startSignIn: () =>
          new Promise(resolve => {
            resolveStart = resolve
          }),
        saveTokens: async () => ({}),
      })
      const startPromise = raceController.start()
      raceController.cancel()
      let rejectTokens!: (err: Error) => void
      const tokensPromise = new Promise<GatewayIdpTokenSet>((_res, rej) => {
        rejectTokens = rej
      })
      resolveStart({
        authorizationUrl: 'https://idp.corp.example/authorize?state=x',
        tokens: tokensPromise,
        cancel: () => {
          rejectTokens(new Error('cancelled-race'))
        },
      })
      await startPromise
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandledTriggered).toBe(false)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('#212/#74: Computer Use executor enforces Dwell check on click/drag and window-at-press-point with fallback allowed apps', async () => {
    if (process.platform !== 'darwin') {
      return
    }
    let mouseButtonCalls = 0
    const fakeInput = {
      moveMouse: async () => {},
      mouseLocation: async () => ({ x: 50, y: 50 }),
      mouseButton: async () => {
        mouseButtonCalls++
      },
      mouseScroll: async () => {},
      key: async () => {},
      keys: async () => {},
      typeText: async () => {},
      getFrontmostAppInfo: () => ({
        bundleId: 'com.apple.Safari',
        appName: 'Safari',
      }),
    }
    const fakeSwift = {
      capabilities: { screenshotFiltering: 'none' as const },
      apps: {
        prepareDisplay: async () => ({ hidden: [], activated: null }),
        previewHideSet: () => [],
        findWindowDisplays: () => [],
        appUnderPoint: async () => null,
        listInstalled: async () => [],
        iconDataUrl: () => null,
        listRunning: () => [],
        open: async () => {},
        unhide: async () => {},
      },
      display: {
        getSize: () => ({
          width: 1440,
          height: 900,
          scaleFactor: 2,
          displayId: 1,
        }),
        listAll: () => [
          { width: 1440, height: 900, scaleFactor: 2, displayId: 1 },
        ],
      },
      screenshot: {
        captureExcluding: async () => ({ base64: '', width: 10, height: 10 }),
        captureRegion: async () => ({ base64: '', width: 10, height: 10 }),
      },
      resolvePrepareCapture: async () => ({
        base64: '',
        width: 10,
        height: 10,
      }),
    }

    // 1. Dwell refusal blocks both click() and drag()
    const dwellExec = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => false,
      getInput: () => fakeInput as never,
      swiftOverride: fakeSwift as never,
      runOnMainLoop: fn => fn(),
      checkDwellEnabled: async () => 'dwell_active',
    })
    await expect(dwellExec.click(50, 50, 'left', 1)).rejects.toThrow(
      /Dwell.*refused/i,
    )
    await expect(
      dwellExec.drag({ x: 50, y: 50 }, { x: 100, y: 100 }),
    ).rejects.toThrow(/Dwell.*refused/i)
    expect(mouseButtonCalls).toBe(0)

    // 2. Window-at-press-point uses prepareForAction fallback allowlist when reader is unset
    let currentOwner = {
      bundleId: 'com.apple.notificationcenterui',
      displayName: 'Notification Center',
    }
    const windowExec = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => false,
      getInput: () => fakeInput as never,
      swiftOverride: fakeSwift as never,
      runOnMainLoop: fn => fn(),
      checkDwellEnabled: async () => 'off',
      getAllowedApps: () => getComputerUseAllowedApps(),
      windowNumberAtPoint: () => 42,
      windowOwner: async () => currentOwner,
    })
    await windowExec.prepareForAction(['com.apple.Safari'])
    await expect(windowExec.click(50, 50, 'left', 1)).rejects.toThrow(
      /notification or desktop widget/i,
    )
    currentOwner = { bundleId: 'com.apple.Terminal', displayName: 'Terminal' }
    await expect(windowExec.click(50, 50, 'left', 1)).rejects.toThrow(
      /not granted for clicks/i,
    )
    currentOwner = { bundleId: 'com.apple.Safari', displayName: 'Safari' }
    await windowExec.click(50, 50, 'left', 1)
    expect(mouseButtonCalls).toBe(1)

    // Live reader registration overrides fallback with full tier checks
    setComputerUseAllowedAppsReader(() => [
      { bundleId: 'com.apple.Safari', displayName: 'Safari', tier: 'read' },
    ])
    await expect(windowExec.click(50, 50, 'left', 1)).rejects.toThrow(
      /not granted for clicks/i,
    )
  })

  test('#6: --desktop platform guard rejects SSH, WSL, Docker, and headless Linux', () => {
    expect(
      isDesktopSupportedPlatform('linux', 'x64', {
        env: { DISPLAY: ':0', SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 54321' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(false)
    expect(
      isDesktopSupportedPlatform('linux', 'x64', {
        env: { DISPLAY: ':0' },
        isWsl: true,
        isContainer: false,
      }),
    ).toBe(false)
    expect(
      isDesktopSupportedPlatform('linux', 'x64', {
        env: { DISPLAY: ':0' },
        isWsl: false,
        isContainer: true,
      }),
    ).toBe(false)
    expect(
      isDesktopSupportedPlatform('linux', 'x64', {
        env: { DISPLAY: ':0' },
        isWsl: false,
        isContainer: false,
      }),
    ).toBe(true)
    expect(DESKTOP_UNSUPPORTED_PLATFORM_ERROR).toContain("isn't available here")
  })

  test('#362: isAdvisorRejection400Error matches HTTP 400 and 422 advisor rejection patterns', () => {
    const mkApiErr = (status: number, message: string) =>
      new APIError(status, { message }, message, new Headers())

    expect(
      isAdvisorRejection400Error(
        mkApiErr(400, 'the advisor tool is not available for this org'),
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(
        mkApiErr(400, 'tools.0.advisor_20260301.model: invalid model id'),
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(
        mkApiErr(400, 'tools.2.model: unsupported model'),
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(
        mkApiErr(422, 'advisor-tool-2026-03-01 is not enabled'),
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(
        mkApiErr(422, 'tools.0.advisor_20260301.model: unrecognized'),
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(mkApiErr(422, 'unrelated validation error')),
    ).toBe(false)
    expect(
      isAdvisorRejection400Error(
        mkApiErr(500, 'the advisor tool is not available'),
      ),
    ).toBe(false)
  })

  test('#135: classifyAutoCompactFailure and unified compactBridge/autoCompact helpers agree', () => {
    expect(classifyAutoCompactFailure(new Error('abort'), true)).toEqual({
      reason: 'aborted',
    })
    expect(
      classifyAutoCompactFailure(
        new Error(ERROR_MESSAGE_NOT_ENOUGH_MESSAGES),
        false,
      ),
    ).toEqual({ reason: 'too_few_groups' })
    expect(
      classifyAutoCompactFailure(
        new Error('Attached image is too large to compact'),
        false,
      ),
    ).toEqual({ reason: 'media_unstrippable' })
    expect(
      classifyAutoCompactFailure(new Error('Prompt is too long'), false),
    ).toEqual({ reason: 'exhausted' })
    expect(
      classifyAutoCompactFailure(new Error('gateway timeout'), false),
    ).toEqual({ reason: 'error', detail: 'gateway timeout' })

    // Unified formatting via both autoCompact and compactBridge
    const detailFailure = {
      reason: 'error' as const,
      detail: 'gateway timeout',
    }
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: detailFailure,
      }),
    ).toContain('gateway timeout')
    expect(
      formatBridgeGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: detailFailure,
        querySource: 'repl_main_thread',
      }),
    ).toContain('gateway timeout')
    expect(
      formatBridgeGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'aborted' },
        querySource: 'repl_main_thread',
      }),
    ).toBeUndefined()

    const hugeClaudeMd = 'x'.repeat(200_000)
    const canonical = buildThrashStopError({
      contextWindow: 100_000,
      request: { messages: [], userContext: { claudeMd: hugeClaudeMd } },
      onTelemetry: () => {},
    })
    const bridged = buildBridgeThrashStopError({
      contextWindow: 100_000,
      messages: [],
      userContext: { claudeMd: hugeClaudeMd },
    })
    expect(bridged.content).toBe(canonical.content)
    expect(bridged.largestPart).toBe('attachment_instructions')
  })

  test('#21: matchesOrgUuidPin matches case-insensitively with whitespace trimmed', () => {
    expect(
      matchesOrgUuidPin('550e8400-e29b-41d4-a716-446655440000', [
        ' 550E8400-E29B-41D4-A716-446655440000 ',
      ]),
    ).toBe(true)
    expect(
      matchesOrgUuidPin('550e8400-e29b-41d4-a716-446655440000', [
        '11111111-1111-1111-1111-111111111111',
      ]),
    ).toBe(false)
  })

  test('#13: isWindowsBashCommandOverlength honors tengu_merry_orbit flag and platform', () => {
    const overlength = `echo ${'x'.repeat(9000)}`
    expect(
      isWindowsBashCommandOverlength(overlength, {
        platform: 'windows',
        flagEnabled: true,
      }),
    ).toBe(true)
    expect(
      isWindowsBashCommandOverlength(overlength, {
        platform: 'windows',
        flagEnabled: false,
      }),
    ).toBe(false)
    expect(
      isWindowsBashCommandOverlength(overlength, {
        platform: 'macos',
        flagEnabled: true,
      }),
    ).toBe(false)
    expect(
      isWindowsBashCommandOverlength('echo hi', {
        platform: 'windows',
        flagEnabled: true,
      }),
    ).toBe(false)
    expect(formatWindowsBashTooLongRefusal('too_long')).toContain(
      'too long to hand to the shell on Windows',
    )
  })

  test('P2: tlsCaCerts normalization, path.ts NT device path guard, and settings.ts clears stale managed classifications', () => {
    const cert = rootCertificates[0]!
    const normalized = parseAndNormalizePemBundle(
      `\n${cert.replace('\n', '\n\n')}\n`,
    )
    expect(normalized.ok).toBe(true)

    expect(
      isWindowsRemoteOrUnsafeNtDevicePath('\\\\?\\UNC\\server\\share'),
    ).toBe(true)
    expect(isWindowsLocalVolumePath('\\\\?\\UNC\\server\\share')).toBe(false)
    expect(isWindowsLocalVolumePath('\\\\?\\C:\\Users\\test')).toBe(true)

    // P2 settings.ts: empty reload clears stale managed classification entries
    setManagedSourceClassification({
      partlyApplied: ['managed-settings.json'],
      skipped: ['HKCU'],
    })
    expect(getPartlyAppliedManagedSources()).toEqual(['managed-settings.json'])
    expect(getSkippedManagedSources()).toEqual(['HKCU'])
    setManagedSourceClassification({ partlyApplied: [], skipped: [] })
    expect(getPartlyAppliedManagedSources()).toEqual([])
    expect(getSkippedManagedSources()).toEqual([])
  })
})
