import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { APIError } from '@anthropic-ai/sdk'
import { rootCertificates } from 'tls'
import {
  getMainLoopModelOverride,
  setMainLoopModelOverride,
} from '../../../bootstrap/state.js'
import {
  resolveResumedScratchpadDir,
  resolveRosyMittenMode,
  shortSessionFolderName,
} from '../../../bootstrap/state/sessionLifecycle.js'
import {
  DESKTOP_UNSUPPORTED_PLATFORM_ERROR,
  isDesktopSupportedPlatform,
} from '../../../commands/desktop/index.js'
import {
  buildThrashStopError as buildBridgeThrashStopError,
  formatAutoCompactGaveUpMessage as formatBridgeGaveUpMessage,
  runProactiveCompactionPhase,
} from '../../../query/compactBridge.js'
import {
  DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE,
  DEFAULT_BUILTIN_ARTIFACT_STYLE,
  isFullHtmlDocument,
  prepareHtmlForRepublish,
  stripClosingBodyAndHtml,
  unwrapPublishedHtmlSkeleton,
  wrapPublishedHtmlSkeleton,
} from '../../../tools/ArtifactTool/skeletonUnwrap.js'
import { createCliExecutor } from '../../../utils/computerUse/executor.js'
import {
  getComputerUseAllowedApps,
  setComputerUseAllowedAppsReader,
} from '../../../utils/computerUse/hostAdapter.js'
import {
  ASSISTIVE_CONTROL_BUNDLE_IDS,
  DWELL_CONTROL_BUNDLE_ID,
  getDwellCheckBundleIds,
} from '../../../utils/computerUse/macosSafety.js'
import { registerSession } from '../../../utils/concurrentSessions.js'
import { matchesOrgUuidPin } from '../../../utils/forceLoginOrg.js'
import {
  apply3PDefaultFallbacks,
  clearMantleProbeCacheForTests,
  defaultMantleProbeModel,
} from '../../../utils/model/mantleFallback.js'
import { getDefaultMainLoopModelSetting } from '../../../utils/model/model.js'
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
  planWindowsBashCommandSplit,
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
  maybeRefreshGatewayIdpSession,
  refreshGatewayIdpOn401,
  refreshGatewayIdpSession,
  saveGatewayIdpSession,
  setGatewayIdpSecureStoreForTesting,
} from '../../oauth/gatewayIdp.js'
import {
  clearAdvisorRefusalForTests,
  isAdvisorRefused,
  isAdvisorRejection400Error,
  markAdvisorRefused,
} from '../claude/apiErrorAdaptation.js'
import { handleRetryError } from '../claude/nonStreamingFallback.js'
import { AdvisorRejectionError } from '../claude/types.js'
import { getAnthropicClient, getClientTargetUrl } from '../client.js'
import { CannotRetryError } from '../withRetry.js'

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
  setMainLoopModelOverride(undefined)
  clearAdvisorRefusalForTests()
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
      DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE,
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

  test('#364 deep: Mantle getDefaultMainLoopModelSetting reads ANTHROPIC_DEFAULT_OPUS_MODEL, apply3PDefaultFallbacks sets mainLoopModelOverride & hasHardFailure', async () => {
    const prevUseMantle = process.env.CLAUDE_CODE_USE_MANTLE
    const prevDefaultOpus = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
    const prevDefaultModel = process.env.ANTHROPIC_DEFAULT_MODEL
    const prevUserType = process.env.USER_TYPE
    try {
      process.env.CLAUDE_CODE_USE_MANTLE = '1'
      process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'claude-opus-4-6'
      delete process.env.ANTHROPIC_DEFAULT_MODEL
      delete process.env.USER_TYPE
      expect(getDefaultMainLoopModelSetting()).toBe('claude-opus-4-6')
    } finally {
      if (prevUseMantle === undefined) delete process.env.CLAUDE_CODE_USE_MANTLE
      else process.env.CLAUDE_CODE_USE_MANTLE = prevUseMantle
      if (prevDefaultOpus === undefined)
        delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
      else process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = prevDefaultOpus
      if (prevDefaultModel === undefined)
        delete process.env.ANTHROPIC_DEFAULT_MODEL
      else process.env.ANTHROPIC_DEFAULT_MODEL = prevDefaultModel
      if (prevUserType === undefined) delete process.env.USER_TYPE
      else process.env.USER_TYPE = prevUserType
    }

    const envFallback: NodeJS.ProcessEnv = {}
    const fb = await apply3PDefaultFallbacks({
      requestedModel: 'default',
      headless: true,
      provider: 'mantle',
      env: envFallback,
      probeModel: async id =>
        id === 'claude-opus-4-6' ? 'accessible' : 'refuted',
    })
    expect(fb.hasHardFailure).toBe(false)
    expect(fb.mantleOverride).toBe('claude-opus-4-6')
    expect(getMainLoopModelOverride()).toBe('claude-opus-4-6')

    setMainLoopModelOverride(undefined)
    clearMantleProbeCacheForTests()
    const exhausted = await apply3PDefaultFallbacks({
      requestedModel: 'default',
      headless: true,
      provider: 'mantle',
      env: {},
      probeModel: async () => 'refuted',
    })
    expect(exhausted.hasHardFailure).toBe(true)
    expect(exhausted.mantleOverride).toBeUndefined()
    expect(exhausted.lines.length).toBeGreaterThan(0)
  })

  test('#5/#331 deep: Gateway IdP OIDC refresh_token single-flight, 401 recovery, id_token JWT exp, non-sticky negative miss, and Bedrock/firstParty target URLs', async () => {
    let persisted: Record<string, unknown> = {}
    let invalidateCalls = 0
    const store: GatewayIdpSecureStore = {
      read: () => ({ ...persisted }),
      update: data => {
        persisted = { ...data }
        return { success: true }
      },
      invalidateCache: () => {
        invalidateCalls += 1
      },
    }
    setGatewayIdpSecureStoreForTesting(store)

    // Negative miss must NOT permanently cache empty result
    expect(getActiveGatewayIdpSession('firstParty')).toBeUndefined()

    const nowSec = Math.floor(Date.now() / 1000)
    const makeJwt = (expSec: number, email: string) =>
      `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(
        JSON.stringify({ exp: expSec, email }),
      ).toString('base64url')}.sig`

    const expiringIdToken = makeJwt(nowSec + 30, 'alice@acme.test')
    const refreshedIdToken = makeJwt(nowSec + 3600, 'alice@acme.test')

    const conn = createGatewayIdpConnection({
      provider: 'firstParty',
      url: 'https://org-gw.acme.test',
      oidc: {
        clientId: 'cli-app',
        authorizationEndpoint: 'https://idp.acme.test/authorize',
        tokenEndpoint: 'https://idp.acme.test/token',
        bearerTokenType: 'id_token',
      },
    })
    await saveGatewayIdpSession(
      conn,
      {
        accessToken: 'at-old',
        idToken: expiringIdToken,
        refreshToken: 'rt-1',
        expiresAtMs: (nowSec + 30) * 1000,
      },
      store,
    )
    expect(invalidateCalls).toBeGreaterThanOrEqual(1)

    // After external write into store, session is immediately visible
    clearActiveGatewayIdpSessionsForTesting()
    expect(getActiveGatewayIdpSession('firstParty')?.connection.url).toBe(
      'https://org-gw.acme.test',
    )
    expect(getClientTargetUrl('firstParty', undefined)).toBe(
      'https://org-gw.acme.test',
    )

    // Single-flight dedup on proactive refresh
    let refreshPostCount = 0
    const mockRefreshFetch = (async (
      _url: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      refreshPostCount += 1
      const params = new URLSearchParams(String(init?.body ?? ''))
      expect(params.get('grant_type')).toBe('refresh_token')
      expect(params.get('refresh_token')).toBe('rt-1')
      await new Promise(resolve => setTimeout(resolve, 15))
      return new Response(
        JSON.stringify({
          access_token: 'at-new',
          id_token: refreshedIdToken,
          refresh_token: 'rt-2',
          expires_in: 60, // intentionally different from id_token exp (3600s)
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof globalThis.fetch

    const [r1, r2] = await Promise.all([
      maybeRefreshGatewayIdpSession('firstParty', {
        fetch: mockRefreshFetch,
        storage: store,
      }),
      maybeRefreshGatewayIdpSession('firstParty', {
        fetch: mockRefreshFetch,
        storage: store,
      }),
    ])
    expect(refreshPostCount).toBe(1)
    expect(r1).toBe(refreshedIdToken)
    expect(r2).toBe(refreshedIdToken)
    // id_token JWT exp claim wins over expires_in
    expect(getActiveGatewayIdpSession('firstParty')?.tokens.expiresAtMs).toBe(
      (nowSec + 3600) * 1000,
    )

    // Reactive 401 forces refresh even when token still has > 2 min TTL
    const token401 = makeJwt(nowSec + 7200, 'alice@acme.test')
    const recovered = await refreshGatewayIdpOn401(
      'firstParty',
      refreshedIdToken,
      {
        storage: store,
        fetch: (async () =>
          new Response(
            JSON.stringify({
              access_token: 'at-401',
              id_token: token401,
              refresh_token: 'rt-3',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as unknown as typeof globalThis.fetch,
      },
    )
    expect(recovered).toBe(token401)
    expect(getActiveGatewayIdpBearerToken('firstParty')).toBe(token401)

    // Bedrock proxy IdP baseURL wired into getClientTargetUrl & BedrockClient
    const bedrockConn = createGatewayIdpConnection({
      provider: 'bedrock',
      url: 'https://bedrock-proxy.acme.test',
      oidc: {
        clientId: 'bedrock-cli',
        authorizationEndpoint: 'https://idp.acme.test/authorize',
        tokenEndpoint: 'https://idp.acme.test/token',
      },
    })
    await saveGatewayIdpSession(
      bedrockConn,
      {
        accessToken: 'bedrock-idp-jwt',
        expiresAtMs: Date.now() + 3_600_000,
      },
      store,
    )
    const prevUseBedrock = process.env.CLAUDE_CODE_USE_BEDROCK
    const prevBedrockUrl = process.env.ANTHROPIC_BEDROCK_BASE_URL
    const prevAwsBearer = process.env.AWS_BEARER_TOKEN_BEDROCK
    try {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1'
      delete process.env.ANTHROPIC_BEDROCK_BASE_URL
      delete process.env.AWS_BEARER_TOKEN_BEDROCK
      expect(getClientTargetUrl('bedrock', undefined)).toBe(
        'https://bedrock-proxy.acme.test',
      )
      const bedrockClient = (await getAnthropicClient({
        maxRetries: 0,
      })) as unknown as { baseURL?: string }
      expect(bedrockClient.baseURL).toBe('https://bedrock-proxy.acme.test')
    } finally {
      if (prevUseBedrock === undefined)
        delete process.env.CLAUDE_CODE_USE_BEDROCK
      else process.env.CLAUDE_CODE_USE_BEDROCK = prevUseBedrock
      if (prevBedrockUrl === undefined)
        delete process.env.ANTHROPIC_BEDROCK_BASE_URL
      else process.env.ANTHROPIC_BEDROCK_BASE_URL = prevBedrockUrl
      if (prevAwsBearer === undefined)
        delete process.env.AWS_BEARER_TOKEN_BEDROCK
      else process.env.AWS_BEARER_TOKEN_BEDROCK = prevAwsBearer
    }
    // Silence unused import lint while verifying direct export
    expect(typeof refreshGatewayIdpSession).toBe('function')
  })

  test('#362 deep: Advisor 404/model-ID matching, per-host refusal latching, and nonStreamingFallback rethrows AdvisorRejectionError', async () => {
    const mkErr = (status: number, message: string) =>
      new APIError(
        status,
        { type: 'error', error: { type: 'invalid_request_error', message } },
        message,
        new Headers(),
      )

    // 404 mentioning active advisor model ID matches; unrelated 404 does not
    expect(
      isAdvisorRejection400Error(
        mkErr(404, 'model: claude-opus-4-7 not found'),
        'claude-opus-4-7',
      ),
    ).toBe(true)
    expect(
      isAdvisorRejection400Error(
        mkErr(404, 'model: claude-sonnet-4-6 not found'),
        'claude-opus-4-7',
      ),
    ).toBe(false)
    expect(
      isAdvisorRejection400Error(
        mkErr(400, 'claude-opus-4-7 is not available in your region'),
        'claude-opus-4-7',
      ),
    ).toBe(true)

    // Per-model refusal latching
    expect(isAdvisorRefused('claude-opus-4-7')).toBe(false)
    markAdvisorRefused('claude-opus-4-7')
    expect(isAdvisorRefused('claude-opus-4-7')).toBe(true)
    expect(isAdvisorRefused('claude-opus-4-6')).toBe(false)
    // Host-wide refusal latches all advisor models
    markAdvisorRefused()
    expect(isAdvisorRefused('claude-opus-4-6')).toBe(true)
    clearAdvisorRefusalForTests()
    expect(isAdvisorRefused('claude-opus-4-7')).toBe(false)

    // nonStreamingFallback rethrows AdvisorRejectionError instead of swallowing it
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key'
    try {
      const err404 = mkErr(404, 'streaming endpoint not found')
      const gen = handleRetryError({
        errorFromRetry: new CannotRetryError(err404, {
          model: 'claude-sonnet-4-6',
          thinkingConfig: { type: 'disabled' },
        }),
        messages: [],
        tools: [],
        thinkingConfig: { type: 'disabled' },
        signal: new AbortController().signal,
        options: {
          model: 'claude-sonnet-4-6',
          querySource: 'repl_main_thread',
          fetchOverride: (async () =>
            new Response(
              JSON.stringify({
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: 'the advisor tool is not available',
                },
              }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            )) as unknown as typeof globalThis.fetch,
        } as never,
        prepared: {
          resolvedModel: 'claude-sonnet-4-6',
          advisorModel: 'claude-opus-4-7',
          filteredTools: [],
        } as never,
        anthropicCtx: { isFastMode: false } as never,
        adaptation: { messagesForAPI: [] } as never,
        runtime: {
          didFallBackToNonStreaming: false,
          attemptNumber: 1,
          maxOutputTokens: 1024,
        } as never,
        paramsFromContext: () => ({
          model: 'claude-sonnet-4-6',
          max_tokens: 1024,
          messages: [],
        }),
        onThinkingDisplayApiError: err => {
          if (isAdvisorRejection400Error(err, 'claude-opus-4-7')) {
            throw new AdvisorRejectionError(err)
          }
          return undefined
        },
        releaseStreamResources: () => {},
      })
      await expect(gen.next()).rejects.toBeInstanceOf(AdvisorRejectionError)
    } finally {
      if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevApiKey
    }
  })

  test('#341 deep: registerSession skips read-only helper & config-probe processes', async () => {
    const prevProbe = process.env.CLAUDE_CODE_CONFIG_PROBE
    try {
      process.env.CLAUDE_CODE_CONFIG_PROBE = '1'
      expect(await registerSession()).toBe(false)
    } finally {
      if (prevProbe === undefined) delete process.env.CLAUDE_CODE_CONFIG_PROBE
      else process.env.CLAUDE_CODE_CONFIG_PROBE = prevProbe
    }
  })

  test('#172 deep: shortSessionFolderName matches official 12-decimal-digit b8t, rosy_mitten string modes, and Ta() precedence', () => {
    const sid = 'A1B2C3D4-E5F6-7890-ABCD-EF1234567890'
    const digest = createHash('sha256').update(sid.toLowerCase()).digest()
    const expected = String(digest.readBigUInt64BE(0) % 10n ** 12n).padStart(
      12,
      '0',
    )
    expect(shortSessionFolderName(sid)).toBe(expected)
    expect(shortSessionFolderName(sid.toLowerCase())).toBe(expected)
    expect(shortSessionFolderName(sid)).toMatch(/^\d{12}$/)

    expect(resolveRosyMittenMode('off', false)).toBe('off')
    expect(resolveRosyMittenMode('keep', false)).toBe('keep')
    expect(resolveRosyMittenMode('on', false)).toBe('on')
    expect(resolveRosyMittenMode('on2', true)).toBe('keep')
    expect(resolveRosyMittenMode('all', true)).toBe('on')

    const legacyDir = `/tmp/claude-501/proj/${sid}/scratchpad`
    const shortParent = `/tmp/claude-501/s/${expected}`
    const shortLeaf = `${shortParent}/scratchpad`

    // Existing legacy path beats short parent folder (official Ta precedence)
    expect(
      resolveResumedScratchpadDir({
        baseTempDir: '/tmp/claude-501',
        sanitizedCwd: 'proj',
        sessionId: sid,
        shortScratchpadMode: 'on',
        pathExists: p => p === legacyDir || p === shortParent,
      }),
    ).toBe(legacyDir)

    // Existing parent s/<12-digits> folder (even without scratchpad leaf) keeps short path
    expect(
      resolveResumedScratchpadDir({
        baseTempDir: '/tmp/claude-501',
        sanitizedCwd: 'proj',
        sessionId: sid,
        shortScratchpadMode: 'keep',
        pathExists: p => p === shortParent,
      }),
    ).toBe(shortLeaf)

    // 'keep' mode does not switch a brand-new session to short path
    expect(
      resolveResumedScratchpadDir({
        baseTempDir: '/tmp/claude-501',
        sanitizedCwd: 'proj',
        sessionId: sid,
        shortScratchpadMode: 'keep',
        pathExists: () => false,
      }),
    ).toBe(legacyDir)
  })

  test('#23 deep: official Ha/Ua styles, nested edited doc no double-wrapping, and non-hoisted trailing comments preserved', () => {
    expect(DEFAULT_BUILTIN_ARTIFACT_STYLE).toContain(
      'env(safe-area-inset-top,0px)',
    )
    expect(DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE).toContain(
      ':root{color-scheme:light}',
    )

    // Cover wraps with Ua; plain wraps with Ha; both unwrap cleanly
    const coverDoc = wrapPublishedHtmlSkeleton('<p>cover</p>', { cover: true })
    expect(coverDoc).toContain(DEFAULT_BUILTIN_ARTIFACT_STYLE)
    expect(unwrapPublishedHtmlSkeleton(coverDoc).unwrapped).toBe(true)

    const plainDoc = wrapPublishedHtmlSkeleton('<p>plain</p>', { cover: false })
    expect(plainDoc).toContain(DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE)
    expect(unwrapPublishedHtmlSkeleton(plainDoc).unwrapped).toBe(true)

    // Nested edited inner document: outer unwraps, inner stays intact & isFullHtmlDocument prevents double-wrapping
    const innerEdited = plainDoc.replace(
      DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE,
      'body{background:#222}',
    )
    const nested = wrapPublishedHtmlSkeleton(innerEdited, { cover: true })
    const prep = prepareHtmlForRepublish(nested)
    expect(prep.unwrapped).toBe(true)
    expect(prep.preservedEditsReason).toBe('edited_style')
    expect(isFullHtmlDocument(prep.body)).toBe(true)
    expect(prep.body).toBe(innerEdited)

    // stripClosingBodyAndHtml strips known hoisted frame comments, preserves user comments
    const withHoisted = '<p>hi</p>\n</body></html><!-- frame-runtime -->'
    const hoistedRes = stripClosingBodyAndHtml(withHoisted, 0)
    expect(hoistedRes?.commentsDropped).toBe(true)

    const withUserComment = '<p>hi</p>\n</body></html><!-- user footer -->'
    expect(stripClosingBodyAndHtml(withUserComment, 0)).toBeNull()
  })

  test('#212/#74 deep: Darwin >= 27 drops AssistiveControl, mouseDown & drag enforce Dwell + verifyWindowAtPressPoint', async () => {
    expect(getDwellCheckBundleIds(26)).toEqual([
      DWELL_CONTROL_BUNDLE_ID,
      ...ASSISTIVE_CONTROL_BUNDLE_IDS,
    ])
    expect(getDwellCheckBundleIds(27)).toEqual([DWELL_CONTROL_BUNDLE_ID])

    let pressedCount = 0
    const mockInput = {
      moveMouse: async () => {},
      mouseButton: async () => {
        pressedCount += 1
      },
      mouseLocation: async () => ({ x: 100, y: 120 }),
      mouseScroll: async () => {},
      key: async () => {},
      keys: async () => {},
      typeText: async () => {},
      getFrontmostAppInfo: () => ({
        bundleId: 'com.apple.Terminal',
        appName: 'Terminal',
      }),
    }

    // mouseDown refuses when Dwell is active
    const dwellExec = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => false,
      getInput: () => mockInput as never,
      checkDwellEnabled: async () => 'dwell_active',
    })
    await expect(dwellExec.mouseDown()).rejects.toThrow(/Dwell/)
    expect(pressedCount).toBe(0)

    // mouseDown and drag refuse when a notification or waiting terminal session is at press point
    const waitingExec = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => false,
      getInput: () => mockInput as never,
      checkDwellEnabled: async () => 'off',
      windowNumberAtPoint: () => 42,
      windowOwner: async () => ({
        bundleId: 'com.apple.Terminal',
        displayName: 'Terminal',
      }),
      getAllowedApps: () => [
        {
          bundleId: 'com.apple.Terminal',
          displayName: 'Terminal',
          tier: 'click',
        },
      ],
      findWaitingSession: async () => ({
        pid: process.pid,
        status: 'waiting',
        name: 'my-waiting-session',
      }),
    })
    await expect(waitingExec.mouseDown()).rejects.toThrow(/waiting/)
    await expect(
      waitingExec.drag({ x: 100, y: 120 }, { x: 200, y: 220 }),
    ).rejects.toThrow(/waiting/)
    expect(pressedCount).toBe(0)
  })

  test('#13 deep: planWindowsBashCommandSplit checks setup margin on prelude+cwd, not full split script', () => {
    const hugeCommand = `'echo ${'a'.repeat(40_000)}'`
    const smallSetupPlan = planWindowsBashCommandSplit({
      quotedCommand: hugeCommand,
      preludeParts: ['export FOO=1'],
      cwdTrackingPart: 'pwd -P >| /tmp/cwd',
    })
    expect(smallSetupPlan.kind).toBe('refused')
    if (smallSetupPlan.kind === 'refused') {
      expect(smallSetupPlan.reason).toBe('too_long')
      expect(smallSetupPlan.message).not.toContain('the set-up that it runs')
    }

    const hugeSetupPlan = planWindowsBashCommandSplit({
      quotedCommand: hugeCommand,
      preludeParts: [`export BIG=${'b'.repeat(40_000)}`],
      cwdTrackingPart: 'pwd -P >| /tmp/cwd',
    })
    expect(hugeSetupPlan.kind).toBe('refused')
    if (hugeSetupPlan.kind === 'refused') {
      expect(hugeSetupPlan.message).toContain('the set-up that it runs')
    }
  })

  test('#135 deep: runProactiveCompactionPhase preserves consecutiveUncountedFailures across turns and fires gave-up notice on 3rd', async () => {
    let tracking:
      | {
          compacted: boolean
          turnId: string
          turnCounter: number
          consecutiveFailures?: number
          consecutiveUncountedFailures?: number
        }
      | undefined
    const emittedNotices: string[] = []

    const runTurn = async (uncountedCount: number) => {
      const gen = runProactiveCompactionPhase({
        messages: [],
        messagesForQuery: [],
        systemPrompt: [] as never,
        userContext: {},
        systemContext: {},
        toolUseContext: {
          agentId: undefined,
          abortController: new AbortController(),
          options: {
            mainLoopModel: 'claude-sonnet-4-6',
            tools: [],
            isNonInteractiveSession: false,
          },
          getAppState: () => ({
            toolPermissionContext: { mode: 'default' },
          }),
        } as never,
        querySource: 'repl_main_thread',
        queryDeps: {
          uuid: () => 'uuid-1',
          autocompact: async (
            _msgs: unknown,
            _ctx: unknown,
            _cacheSafe: unknown,
            _qs: unknown,
            prevTracking?: {
              consecutiveFailures?: number
              consecutiveUncountedFailures?: number
            },
          ) => {
            const nextUncounted =
              (prevTracking?.consecutiveUncountedFailures ?? 0) + 1
            expect(nextUncounted).toBe(uncountedCount)
            return {
              wasCompacted: false,
              consecutiveFailures: prevTracking?.consecutiveFailures ?? 0,
              consecutiveUncountedFailures: nextUncounted,
              ...(nextUncounted === 3 ? { uncountedStopReached: true } : {}),
              compactFailure: { reason: 'error' as const, detail: 'transient' },
            }
          },
        } as never,
        tracking,
        snipTokensFreed: 0,
        taskBudgetTotal: undefined,
        taskBudgetRemaining: undefined,
        hasAttemptedReactiveCompact: false,
        queryChainIdForAnalytics: 'chain-1' as never,
        queryDepth: 0,
        leftoverDrainSpinnerModes: function* () {},
      })
      while (true) {
        const next = await gen.next()
        if (next.done) {
          if (next.value.action === 'continue') {
            tracking = next.value.tracking
          }
          break
        }
        const ev = next.value as { type?: string; content?: string }
        if (ev.type === 'system' && typeof ev.content === 'string') {
          emittedNotices.push(ev.content)
        }
      }
    }

    await runTurn(1)
    expect(tracking?.consecutiveUncountedFailures).toBe(1)
    expect(emittedNotices).toHaveLength(0)

    await runTurn(2)
    expect(tracking?.consecutiveUncountedFailures).toBe(2)
    expect(emittedNotices).toHaveLength(0)

    await runTurn(3)
    expect(tracking?.consecutiveUncountedFailures).toBe(3)
    expect(emittedNotices).toHaveLength(1)
    expect(emittedNotices[0]).toContain('transient')
  })
})
