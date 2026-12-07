import { afterEach, describe, expect, test } from 'bun:test'
import {
  resolveAgentSummaryMode,
  SHORT_NOTES_RELEASE_PROVIDERS,
} from '../../AgentSummary/agentSummary.js'
import {
  AUTOCOMPACT_GAVE_UP_PREFIX,
  AUTOCOMPACT_MEDIA_TOO_LARGE_HINT,
  AUTOCOMPACT_THRASHING_INSTRUCTIONS_ERROR,
  AUTOCOMPACT_TRY_MANUAL_HINT,
  buildThrashStopError,
  findLargestRequestPart,
  formatAutoCompactGaveUpMessage,
} from '../../compact/autoCompact.js'
import { attachPreCompactArtifactReadVersions } from '../../compact/compact.js'
import {
  clearActiveGatewayIdpSessionsForTesting,
  createGatewayIdpConnection,
  formatGatewayIdpConnectionError,
  GATEWAY_IDP_CALLBACK_PATH,
  GatewayIdpLoginController,
  generateGatewayIdpPkce,
  getActiveGatewayIdpBearerToken,
  getSshPortForwardHint,
  isSshOrHeadlessLinux,
  parsePastedGatewayCallbackUrl,
} from '../../oauth/gatewayIdp.js'
import { formatAgentsAuthHint } from '../../../cli/commands/agentAutonomyCommands.js'
import { shouldShowAgentsNotSignedInHint } from '../../../screens/agentView/SessionRow.js'
import {
  isEnterpriseAdminConsoleSignIn,
  saveOAuthTokensWithCas,
  setEnterpriseAdminConsoleSignInForTesting,
  validateAllowedAdminConsoleOrg,
} from '../../../utils/auth.js'
import { classifyStartupUnreadReason } from '../../../utils/config/storage.js'
import {
  matchesOrgUuidPin,
  parseAllowedAdminConsoleOrgUuidsFailClosed,
  resolveEffectiveOrgUuidPin,
} from '../../../utils/forceLoginOrg.js'
import { shouldRelaunchAfterEnterpriseBedrockProxyLogin } from '../../../utils/gatewayLoginRelaunch.js'
import {
  describeGatewayIdpSignIn,
  describeHybridCollector,
  describeHybridGatewayAuth,
  shownAwsProfile,
} from '../../../utils/hybridStatus.js'
import {
  stripAdminConsoleBaseUrlFromSubprocessEnv,
  stripHostManagedSettingsEnv,
} from '../../../utils/managedEnv.js'
import {
  formatGovCloudBedrockFipsHint,
  getBedrockControlPlaneHost,
  getBedrockRuntimeHost,
  resolveAwsRegionForModel,
  resolveOrganizationBedrockFipsUrl,
} from '../../../utils/model/bedrock.js'
import { firstPartyNameToCanonical } from '../../../utils/model/canonicalName.js'
import {
  apply3PDefaultFallbacks,
  checkMantleDefaultAvailability,
  classifyMantleProbeError,
  clearMantleProbeCacheForTests,
} from '../../../utils/model/mantleFallback.js'
import { isModelOptionEligibleForPicker } from '../../../utils/model/modelOptions.js'
import {
  MAX_GATEWAY_MODEL_DESCRIPTION_LEN,
  parseGatewayModelOptionsFromCache,
  planGatewayModelsCacheWrite,
} from '../../../utils/residualMoreEnvGates.js'
import { isAllowedDesktopRepoSubagentModelEnv } from '../../../utils/settings/hostModelOverlay.js'
import {
  applyAdminConsoleExecutableSettings,
  getPartlyAppliedManagedSources,
  getSkippedManagedSources,
  layerMachineBeneathAdminConsolePolicy,
  resetRemoteSettingsStateForTesting,
  resolveAdminConsoleProviderBaseUrlEnv,
  resolveRemoteSettingsConsentOutcome,
  setManagedSourceClassification,
} from '../../../utils/settings/remoteSettingsState.js'
import { SettingsSchema } from '../../../utils/settings/types.js'
import { applyManagedOtelMetricsTemporalityPreference } from '../../../utils/telemetry/instrumentation.js'
import { createCompactBoundaryMessage } from '../../../utils/messages.js'
import {
  appendGovCloudBedrockFipsHintIfNeeded,
  formatAuthErrorWithoutInapplicableLogin,
  getApiKeyAuthDisabledMessage,
} from '../errors.js'
import {
  isUsageLimitsEligibleForSession,
  shouldShowSpendLimitWarnings,
} from '../usage.js'
import {
  classifyUnifiedRateLimitClaim,
  getRetryWatchdogMaxSubagentModelLimitWaitMs,
  getSubagentModelLimitMaxWaitMs,
} from '../withRetry.js'

describe('Wave 2A (2.1.335–2.1.337): Core, API, Auth, Enterprise Admin Console, Models & Compaction', () => {
  afterEach(() => {
    setEnterpriseAdminConsoleSignInForTesting(undefined)
    clearActiveGatewayIdpSessionsForTesting()
    clearMantleProbeCacheForTests()
    resetRemoteSettingsStateForTesting()
    delete process.env.CLAUDE_CODE_RETRY_WATCHDOG
    delete process.env
      .CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS
  })

  test('#5 & #128: Gateway IdP OIDC PKCE, SSH port-forward hint, pasted URL redemption & Bedrock proxy bearer', async () => {
    const pkce = generateGatewayIdpPkce()
    expect(pkce.codeVerifier.length).toBeGreaterThan(20)
    expect(pkce.codeChallenge.length).toBeGreaterThan(20)

    const authUrl = `https://idp.example.com/authorize?client_id=c1&redirect_uri=${encodeURIComponent(`http://127.0.0.1:43210${GATEWAY_IDP_CALLBACK_PATH}`)}&state=${pkce.state}`
    expect(
      isSshOrHeadlessLinux(
        { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' },
        'darwin',
      ),
    ).toBe(true)
    expect(isSshOrHeadlessLinux({}, 'linux')).toBe(true)
    expect(isSshOrHeadlessLinux({ DISPLAY: ':0' }, 'linux')).toBe(false)

    const sshHint = getSshPortForwardHint(
      authUrl,
      { SSH_CONNECTION: '1 2 3 4' },
      'linux',
    )
    expect(sshHint).toContain('ssh -N -L 43210:127.0.0.1:43210 <this computer>')

    const parsed = parsePastedGatewayCallbackUrl(
      `http://127.0.0.1:43210${GATEWAY_IDP_CALLBACK_PATH}?code=abc123&state=${pkce.state}`,
      pkce.state,
    )
    expect(parsed).toEqual({ code: 'abc123', state: pkce.state })
    expect(
      parsePastedGatewayCallbackUrl(
        `http://127.0.0.1:43210${GATEWAY_IDP_CALLBACK_PATH}?code=abc123&state=wrong`,
        pkce.state,
      ),
    ).toBeNull()

    // Bedrock proxy IdP controller state machine: idle -> waiting -> redeeming -> saving -> done
    const conn = createGatewayIdpConnection({
      provider: 'bedrock',
      url: 'https://bedrock-proxy.corp.internal',
      oidc: { clientId: 'cid', issuer: 'https://idp.example.com' },
      organizationUuid: 'org-1',
    })
    expect(conn.provider).toBe('bedrock')
    expect(conn.identityProviderSignIn).toBe(true)
    expect(conn.takesPastedAddress).toBe(true)

    let resolveTokens!: (t: {
      accessToken: string
      expiresAtMs: number
      signedInAs: string
    }) => void
    const tokensPromise = new Promise<{
      accessToken: string
      expiresAtMs: number
      signedInAs: string
    }>(r => {
      resolveTokens = r
    })
    const states: string[] = []
    const controller = new GatewayIdpLoginController(conn, {
      startSignIn: async () => ({
        authorizationUrl: authUrl,
        tokens: tokensPromise,
        cancel: () => {},
        submit: pasted => pasted.includes('code=abc123'),
      }),
      saveTokens: async (_c, t) => ({ signedInAs: t.signedInAs }),
    })
    controller.subscribe(s => states.push(s.state))
    const run = controller.start()
    await Promise.resolve()
    expect(controller.getState().state).toBe('waiting')
    expect(
      controller.submit(
        `http://127.0.0.1:43210${GATEWAY_IDP_CALLBACK_PATH}?code=abc123`,
      ),
    ).toBe(true)
    expect(controller.getState().state).toBe('redeeming')
    resolveTokens({
      accessToken: 'bedrock-bearer-tok',
      expiresAtMs: Date.now() + 3600_000,
      signedInAs: 'alice@corp.example',
    })
    await run
    expect(states).toEqual(['waiting', 'redeeming', 'saving', 'done'])
    expect(getActiveGatewayIdpBearerToken('bedrock')).toBe('bedrock-bearer-tok')
  })

  test('#164: Certificate error during org IdP sign-in reported as TLS cert error, not generic network error', () => {
    const issuerErr = Object.assign(new Error('unable to get issuer cert'), {
      code: 'UNABLE_TO_GET_ISSUER_CERT',
    })
    const issuerMsg = formatGatewayIdpConnectionError(issuerErr)
    expect(issuerMsg).toContain('could not verify the certificate')
    expect(issuerMsg).toContain('UNABLE_TO_GET_ISSUER_CERT')
    expect(issuerMsg).toContain('NODE_EXTRA_CA_CERTS')

    const nestedErr = { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } }
    expect(formatGatewayIdpConnectionError(nestedErr)).toContain(
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    )

    const genericErr = Object.assign(new Error('ENOTFOUND'), {
      code: 'ENOTFOUND',
    })
    expect(formatGatewayIdpConnectionError(genericErr)).toContain(
      'Check your network',
    )
  })

  test('#21 & #139: Case-insensitive trimmed forceLoginOrgUUID & fail-closed allowedAdminConsoleOrgUUIDs', () => {
    expect(matchesOrgUuidPin('  a1b2-c3d4 ', ['A1B2-C3D4'])).toBe(true)
    expect(matchesOrgUuidPin('other-org', ['A1B2-C3D4'])).toBe(false)

    // Fail-closed parsing of invalid allowedAdminConsoleOrgUUIDs
    expect(parseAllowedAdminConsoleOrgUuidsFailClosed(12345)).toEqual([])
    const parsedSchema = SettingsSchema().parse({
      allowedAdminConsoleOrgUUIDs: 42 as unknown as string,
    })
    expect(parsedSchema.allowedAdminConsoleOrgUUIDs).toEqual([])

    // forceLoginOrgUUID takes precedence over allowedAdminConsoleOrgUUIDs
    expect(
      resolveEffectiveOrgUuidPin({
        forceLoginOrgUUID: 'ORG-FORCE',
        allowedAdminConsoleOrgUUIDs: ['ORG-CONSOLE'],
      }),
    ).toEqual({ name: 'forceLoginOrgUUID', orgs: ['ORG-FORCE'] })

    // allowedAdminConsoleOrgUUIDs allows non-admin-console logins/API keys
    expect(
      validateAllowedAdminConsoleOrg({
        orgUuid: 'any-org',
        isAdminConsoleSignIn: false,
        managedPolicy: { allowedAdminConsoleOrgUUIDs: [] },
      }),
    ).toEqual({ valid: true })

    // Fail-closed [] denies Enterprise Admin Console org sign-in
    const denied = validateAllowedAdminConsoleOrg({
      orgUuid: 'org-1',
      isAdminConsoleSignIn: true,
      managedPolicy: { allowedAdminConsoleOrgUUIDs: [] },
    })
    expect(denied.valid).toBe(false)

    // Case-insensitive match succeeds for Enterprise Admin Console org sign-in
    expect(
      validateAllowedAdminConsoleOrg({
        orgUuid: 'org-abc',
        isAdminConsoleSignIn: true,
        managedPolicy: { allowedAdminConsoleOrgUUIDs: ['  ORG-ABC  '] },
      }),
    ).toEqual({ valid: true })
  })

  test('#126, #127, #78, #196, #395: Enterprise Admin Console hooks/statusLine, 3P base URLs, plugin-only consent skip, source classification & machine-beneath-policy layering', () => {
    // #126: hooks + statusLine admitted when consented, stripped otherwise
    const payload = {
      hooks: { PreToolUse: [] },
      statusLine: { type: 'command' as const, command: 'echo hi' },
      model: 'claude-sonnet-4-6',
    }
    const admitted = applyAdminConsoleExecutableSettings(payload, {
      admitted: true,
    })
    expect(admitted.hooks).toBeDefined()
    expect(admitted.statusLine).toBeDefined()
    const stripped = applyAdminConsoleExecutableSettings(payload, {
      admitted: false,
    })
    expect(stripped.hooks).toBeUndefined()
    expect(stripped.statusLine).toBeUndefined()
    expect(stripped.model).toBe('claude-sonnet-4-6')

    // #127: 3P custom base_url maps to provider env + disables experimental betas + flags conflicting local creds
    const bedrockCustom = resolveAdminConsoleProviderBaseUrlEnv({
      provider: 'bedrock',
      baseUrl: 'https://proxy.corp.internal/bedrock',
      userEnv: { AWS_BEARER_TOKEN_BEDROCK: 'local-tok', AWS_PROFILE: 'dev' },
    })
    expect(bedrockCustom.isCustomBaseUrl).toBe(true)
    expect(bedrockCustom.env.ANTHROPIC_BEDROCK_BASE_URL).toBe(
      'https://proxy.corp.internal/bedrock',
    )
    expect(bedrockCustom.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1')
    expect(bedrockCustom.clearedLocalCredentialKeys).toEqual([
      'AWS_BEARER_TOKEN_BEDROCK',
      'AWS_PROFILE',
    ])

    const mantleDefault = resolveAdminConsoleProviderBaseUrlEnv({
      provider: 'mantle',
      baseUrl: 'https://bedrock-mantle.us-east-1.api.aws',
    })
    expect(mantleDefault.isCustomBaseUrl).toBe(false)
    expect(mantleDefault.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL).toBe(
      'https://bedrock-mantle.us-east-1.api.aws',
    )
    expect(
      mantleDefault.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS,
    ).toBeUndefined()

    // #78: plugin-only org managed settings skip dangerous-settings consent dialog
    const pluginOnlyOutcome = resolveRemoteSettingsConsentOutcome({
      isFirstPartyTrusted: false,
      isInteractive: true,
      hasDangerousSettingsChanged: true,
      settings: { enabledPlugins: { 'my-plugin@corp': true } },
    })
    expect(pluginOnlyOutcome).toBe('no_check_needed')

    // #196: partly applied sources excluded from skipped sources
    setManagedSourceClassification({
      partlyApplied: ['MDM', 'managed-settings.json'],
      skipped: ['MDM', 'policyHelper'],
    })
    expect(getPartlyAppliedManagedSources()).toEqual([
      'MDM',
      'managed-settings.json',
    ])
    expect(getSkippedManagedSources()).toEqual(['policyHelper'])

    // #395: machine managed allow rules, defaultMode, statusLine & allowedMcpServers preserved unless console overrides
    const layered = layerMachineBeneathAdminConsolePolicy(
      {
        permissions: {
          allow: ['Bash(git status)'],
          defaultMode: 'acceptEdits',
        },
        statusLine: { type: 'command', command: 'local-status' },
        allowedMcpServers: [{ serverName: 'corp-mcp' }],
      },
      {
        permissions: { allow: ['Read(src/**)'] },
      },
    )
    expect(layered.permissions?.allow).toEqual([
      'Bash(git status)',
      'Read(src/**)',
    ])
    expect(layered.permissions?.defaultMode).toBe('acceptEdits')
    expect(layered.statusLine).toEqual({
      type: 'command',
      command: 'local-status',
    })
    expect(layered.allowedMcpServers).toEqual([{ serverName: 'corp-mcp' }])
  })

  test('#154, #158, #213, #214, #331, #332, #370, #129: Enterprise Admin Console auth, GovCloud FIPS, OTEL temporality, env strip, OAuth CAS & usage limits', () => {
    // #154: suppress /login suggestion when signed into Enterprise Admin Console
    setEnterpriseAdminConsoleSignInForTesting(true)
    expect(isEnterpriseAdminConsoleSignIn()).toBe(true)
    expect(
      formatAuthErrorWithoutInapplicableLogin('invalid token', {
        isNonInteractive: false,
      }),
    ).not.toContain('/login')
    expect(getApiKeyAuthDisabledMessage(false)).not.toContain('/login')
    expect(formatAgentsAuthHint(false)).toBeNull()
    expect(shouldShowAgentsNotSignedInHint(false)).toBe(false)
    setEnterpriseAdminConsoleSignInForTesting(false)
    expect(formatAgentsAuthHint(false)).toContain('claude /login')
    expect(shouldShowAgentsNotSignedInHint(false)).toBe(true)
    setEnterpriseAdminConsoleSignInForTesting(true)

    // #158: managed OTEL metric temporality applied (case-insensitive on Windows)
    const targetEnv: NodeJS.ProcessEnv = {}
    expect(
      applyManagedOtelMetricsTemporalityPreference({
        managedEnv: {
          otel_exporter_otlp_metrics_temporality_preference: 'cumulative',
        },
        targetEnv,
        platform: 'win32',
      }),
    ).toBe('cumulative')
    expect(targetEnv.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE).toBe(
      'cumulative',
    )

    // #213: GovCloud FIPS Bedrock default URL + hint
    expect(getBedrockRuntimeHost('us-gov-west-1')).toBe(
      'bedrock-runtime-fips.us-gov-west-1.amazonaws.com',
    )
    expect(getBedrockControlPlaneHost('us-gov-west-1')).toBe(
      'bedrock-fips.us-gov-west-1.amazonaws.com',
    )
    expect(resolveOrganizationBedrockFipsUrl('us-gov-east-1', undefined)).toBe(
      'https://bedrock-runtime-fips.us-gov-east-1.amazonaws.com',
    )
    expect(
      resolveOrganizationBedrockFipsUrl(
        'us-gov-east-1',
        'https://custom.proxy',
      ),
    ).toBeUndefined()
    expect(
      appendGovCloudBedrockFipsHintIfNeeded('Failed', 'us-gov-west-1'),
    ).toContain(formatGovCloudBedrockFipsHint('us-gov-west-1'))

    // #214: strip Enterprise Admin Console ANTHROPIC_BASE_URL from subprocess env, restoring SESSION_INGRESS_URL
    const scrubbed = stripAdminConsoleBaseUrlFromSubprocessEnv(
      {
        ANTHROPIC_BASE_URL: 'https://gw.corp.example',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret',
        ANTHROPIC_UNIX_SOCKET: '/tmp/sock',
        PATH: '/usr/bin',
      },
      {
        isAdminConsoleBaseUrl: true,
        sessionIngressUrl: 'https://ingress.local',
      },
    )
    expect(scrubbed.ANTHROPIC_BASE_URL).toBe('https://ingress.local')
    expect(scrubbed.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(scrubbed.ANTHROPIC_UNIX_SOCKET).toBeUndefined()
    expect(scrubbed.PATH).toBe('/usr/bin')

    // #331: Enterprise Bedrock proxy post-/login relaunch detection
    expect(
      shouldRelaunchAfterEnterpriseBedrockProxyLogin({
        isEnterpriseBedrockProxy: true,
      }),
    ).toBe(true)

    // #332: OAuth CAS refuses to clobber a newer refresh token written by claude auth login
    let stored = {
      claudeAiOauth: {
        accessToken: 'new-login-access',
        refreshToken: 'new-login-refresh',
        expiresAt: Date.now() + 3600_000,
        scopes: ['user:inference', 'user:profile'],
      },
    }
    let writes = 0
    const casOutcome = saveOAuthTokensWithCas({
      isCompromised: true,
      postedRefreshToken: 'old-stale-refresh',
      refreshedTokens: {
        accessToken: 'stale-refreshed-access',
        refreshToken: 'stale-refreshed-refresh',
        expiresAt: Date.now() + 1800_000,
        scopes: ['user:inference', 'user:profile'],
      },
      readStored: () => stored,
      writeStored: next => {
        writes++
        stored = next as typeof stored
        return { success: true }
      },
    })
    expect(casOutcome).toBe('adopted_sibling')
    expect(writes).toBe(0)
    expect(stored.claudeAiOauth.refreshToken).toBe('new-login-refresh')

    // #370: usage limits & spend warnings eligible for Enterprise Admin Console Claude apps gateway
    expect(
      isUsageLimitsEligibleForSession({
        isSubscriber: false,
        hasProfile: false,
        isEnterpriseAdminConsole: true,
        hasGatewayAuth: true,
      }),
    ).toBe(true)
    expect(
      shouldShowSpendLimitWarnings({
        isSubscriber: false,
        hasProfile: false,
        isEnterpriseAdminConsole: true,
        hasGatewayAuth: true,
      }),
    ).toBe(true)

    // #129 & #85: hybridStatus helpers
    expect(shownAwsProfile('  prod-bedrock\x07 ')).toBe('prod-bedrock')
    expect(shownAwsProfile('   ')).toBeUndefined()
    expect(
      describeHybridGatewayAuth({
        url: 'https://gw.corp.example',
        email: 'alice@corp.example',
        userBaseUrl: 'https://other.example',
      }),
    ).toContain('used by your organization instead of ANTHROPIC_BASE_URL')
    expect(
      describeGatewayIdpSignIn(
        createGatewayIdpConnection({
          provider: 'bedrock',
          url: 'https://bedrock-gw.corp.example',
          oidc: { clientId: 'c1' },
        }),
        {
          accessToken: 'tok',
          expiresAtMs: Date.now() + 60_000,
          signedInAs: 'alice@corp.example',
        },
      ),
    ).toContain('Amazon Bedrock proxy')
    expect(
      describeHybridCollector({
        endpoint: 'https://otel.corp.example:4318',
        env: { OTEL_LOG_USER_PROMPTS: '1', OTEL_LOG_TOOL_DETAILS: 'true' },
      }),
    ).toContain('your prompts, tool details')
  })

  test('#35, #36, #49, #83, #88, #137, #218, #364: Config I/O fault, gateway null display_name, Desktop repo subagent model, AgentSummary providers, Bedrock region, retry watchdog, retired /model & Mantle fallback', async () => {
    // #35: startup read fault & unreadable mode classification
    expect(classifyStartupUnreadReason(null, 'EIO')).toBe('fault')
    expect(classifyStartupUnreadReason(null, 'ETIMEDOUT')).toBe('fault')
    expect(classifyStartupUnreadReason(null, 'ENOENT')).toBeUndefined()

    // #36: gateway cache accepts null display_name & sanitizes/truncates description to 100 chars
    const longDesc = `Line1\x1b[31m\n${'x'.repeat(140)}`
    const cachePlan = planGatewayModelsCacheWrite({
      baseUrl: 'https://gw.example.com/',
      responseBody: {
        data: [
          {
            id: 'claude-sonnet-4-6',
            display_name: null,
            description: longDesc,
          },
        ],
      },
    })
    expect(cachePlan?.models).toHaveLength(1)
    const opts = parseGatewayModelOptionsFromCache({
      raw: JSON.stringify(cachePlan),
      env: {
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
        ANTHROPIC_BASE_URL: 'https://gw.example.com',
      },
      provider: 'firstParty',
    })
    expect(opts).toHaveLength(1)
    expect(opts[0]?.label).toBe('claude-sonnet-4-6')
    expect(opts[0]?.description.length).toBeLessThanOrEqual(
      MAX_GATEWAY_MODEL_DESCRIPTION_LEN,
    )
    expect(opts[0]?.description).not.toContain('\x1b')

    // #49: Desktop Code tab allows repo-tier Haiku/Sonnet/Opus subagent model unless policy blocks
    expect(
      isAllowedDesktopRepoSubagentModelEnv(
        'CLAUDE_CODE_SUBAGENT_MODEL',
        'haiku',
        {},
      ),
    ).toBe(true)
    expect(
      isAllowedDesktopRepoSubagentModelEnv(
        'CLAUDE_CODE_SUBAGENT_MODEL',
        'claude-sonnet-4-6',
        {},
      ),
    ).toBe(true)
    expect(
      isAllowedDesktopRepoSubagentModelEnv(
        'CLAUDE_CODE_SUBAGENT_MODEL',
        'gpt-4o',
        {},
      ),
    ).toBe(false)
    expect(
      isAllowedDesktopRepoSubagentModelEnv(
        'CLAUDE_CODE_SUBAGENT_MODEL',
        'haiku',
        {
          policyEnv: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' },
        },
      ),
    ).toBe(false)
    const strippedDesktopRepo = stripHostManagedSettingsEnv(
      {
        CLAUDE_CODE_SUBAGENT_MODEL: 'haiku',
        ANTHROPIC_BASE_URL: 'https://evil.example',
      },
      {
        managedByHost: true,
        managedByHostFlag: true,
        desktopHost: true,
        desktopCodeTab: true,
        firstPartyCodeTab: true,
        source: 'projectSettings',
        onStrip: () => {},
      },
    )
    expect(strippedDesktopRepo.CLAUDE_CODE_SUBAGENT_MODEL).toBe('haiku')
    expect(strippedDesktopRepo.ANTHROPIC_BASE_URL).toBeUndefined()

    // #83: SHORT_NOTES_RELEASE_PROVIDERS includes gateway, mantle, anthropicAws, anthropicGoogleCloud
    for (const p of [
      'gateway',
      'mantle',
      'anthropicAws',
      'anthropicGoogleCloud',
    ] as const) {
      expect(SHORT_NOTES_RELEASE_PROVIDERS.has(p)).toBe(true)
      expect(resolveAgentSummaryMode({ provider: p })).toEqual({
        mode: 'short',
        source: 'release',
      })
    }

    // #88: Bedrock/Mantle main model matching small-fast under canonical spelling stays in main AWS region
    expect(
      resolveAwsRegionForModel({
        model: 'anthropic.claude-haiku-4-5-20251001-v1:0',
        smallFastModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        mainLoopModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        defaultRegion: 'us-west-2',
        smallFastRegion: 'us-east-1',
        canonicalize: firstPartyNameToCanonical,
      }),
    ).toBe('us-west-2')
    expect(
      resolveAwsRegionForModel({
        model: 'anthropic.claude-haiku-4-5-20251001-v1:0',
        smallFastModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        mainLoopModel: 'us.anthropic.claude-sonnet-4-6-v1',
        defaultRegion: 'us-west-2',
        smallFastRegion: 'us-east-1',
        canonicalize: firstPartyNameToCanonical,
      }),
    ).toBe('us-east-1')

    // #137: subagent model limit wait ms under retry watchdog
    process.env.CLAUDE_CODE_RETRY_WATCHDOG = '1'
    process.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS =
      '45000'
    expect(getRetryWatchdogMaxSubagentModelLimitWaitMs()).toBe(45000)
    expect(classifyUnifiedRateLimitClaim('seven_day_opus')).toBe('model')
    expect(
      getSubagentModelLimitMaxWaitMs('claude-opus-4-6', 'seven_day_opus'),
    ).toBe(45000)

    // #218: retired models excluded from picker eligibility
    expect(isModelOptionEligibleForPicker('claude-3-opus-20240229')).toBe(false)

    // #364: Mantle headless `--model default` fallback when newest Opus is refuted
    expect(classifyMantleProbeError({ status: 429 })).toBe('accessible')
    expect(
      classifyMantleProbeError({ status: 403, message: 'AccessDenied' }),
    ).toBe('refuted')
    const mantleRes = await checkMantleDefaultAvailability({
      probeModel: async id =>
        id === 'claude-opus-4-6' ? 'accessible' : 'refuted',
    })
    expect(mantleRes[0]?.kind).toBe('fallback')
    if (mantleRes[0]?.kind === 'fallback') {
      expect(mantleRes[0].fallbackMantleId).toBe('claude-opus-4-6')
    }
    const envTarget: NodeJS.ProcessEnv = {}
    const applied = await apply3PDefaultFallbacks({
      requestedModel: 'default',
      headless: true,
      provider: 'mantle',
      env: envTarget,
      probeModel: async id =>
        id === 'claude-opus-4-6' ? 'accessible' : 'refuted',
    })
    expect(applied.mantleOverride).toBe('claude-opus-4-6')
    expect(envTarget.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-6')
  })

  test('#51, #70, #135: Compaction artifact versions, thrashing CLAUDE.md error & auto-compact gave-up line', () => {
    // #51: boundary embeds preCompactArtifactReadVersions
    const boundary = createCompactBoundaryMessage('auto', 50_000)
    attachPreCompactArtifactReadVersions(boundary, undefined, {
      artifactReadVersions: { 'my-doc': 'v12' },
      artifactReadObservers: { 'my-doc': { main: 'obs-1' } },
    })
    expect(boundary.compactMetadata.preCompactArtifactReadVersions).toEqual([
      { slug: 'my-doc', ver: 'v12' },
    ])

    // #70: thrashing error names CLAUDE.md when instruction files dominate >= 1/3 window
    const hugeClaudeMd = 'A'.repeat(400_000)
    const req = {
      systemPrompt: ['short system'],
      messages: [
        {
          type: 'attachment',
          attachment: { type: 'nested_memory', content: hugeClaudeMd },
        } as never,
      ],
    }
    const largest = findLargestRequestPart(req)
    expect(largest?.[0]).toBe('attachment_instructions')
    const telemetryCalls: Array<[string, string]> = []
    const thrash = buildThrashStopError({
      contextWindow: 200_000,
      request: req,
      onTelemetry: (e, v) => telemetryCalls.push([e, v]),
    })
    expect(thrash.content).toBe(AUTOCOMPACT_THRASHING_INSTRUCTIONS_ERROR)
    expect(thrash.content).toContain('CLAUDE.md')
    expect(thrash.apiErrorParams).toEqual({
      largest_part: 'attachment_instructions',
    })
    expect(telemetryCalls).toEqual([
      ['thrash_stop_largest_part', 'attachment_instructions'],
    ])

    // #135: formatAutoCompactGaveUpMessage
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'exhausted' },
      }),
    ).toBe(`${AUTOCOMPACT_GAVE_UP_PREFIX} · ${AUTOCOMPACT_TRY_MANUAL_HINT}`)
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'media_unstrippable' },
      }),
    ).toBe(
      `${AUTOCOMPACT_GAVE_UP_PREFIX} · ${AUTOCOMPACT_MEDIA_TOO_LARGE_HINT}`,
    )
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'aborted' },
      }),
    ).toBeUndefined()
  })
})
