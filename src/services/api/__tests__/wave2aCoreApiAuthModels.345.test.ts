import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ACCOUNT_MISMATCH_BLOCKED_NOTICE,
  CHANGE_LOGIN_LABEL,
  doSessionOwnersMatch,
  evaluateSessionOwnerMismatch,
  formatContinueAsLabel,
  formatDontAskAgainLabel,
  formatForkCopyGuidance,
  formatPrintModeAccountSwitchGuidance,
  isAccountDialogDisabledByEnv,
  type SessionOwnerInfo,
} from '../../../utils/accountSwitch.js'
import {
  clearCustomHeadersHelperCache,
  createNoRedirectFetchForCustomHeadersHelper,
  CUSTOM_HEADERS_FORBIDDEN_ERROR,
  CUSTOM_HEADERS_INVALID_ERROR,
  CUSTOM_HEADERS_NO_REDIRECT_ERROR,
  isForbiddenCustomHeaderName,
  resolveCustomHeadersFromHelper,
  validateCustomHeadersRecord,
} from '../../../utils/auth/customHeadersHelper.js'
import {
  clearHybridOrganizationLock,
  isAnthropicCredentialSetAsideForHybrid,
  readHybridOrganizationLock,
  writeHybridOrganizationLock,
} from '../../../utils/auth/hybridOrgLock.js'
import {
  getAllowedGoogleCredentialHosts,
  GOOGLE_CREDENTIAL_HOST_ERROR_HINT,
  validateGoogleCredentialTokenUrl,
} from '../../../utils/auth/cloudCredentials.js'
import {
  getLockedEffortLevel,
  getSettingsMaxEffortLevel,
} from '../../../utils/model/effortCatalog.js'
import { modelSupportsAutoModeClassifier } from '../../../utils/model/modelFacts.js'
import {
  getKnownModelOption,
  isModelOptionEligibleForPicker,
} from '../../../utils/model/modelOptions.js'
import { resolveResumedSessionModelForGateway } from '../../../utils/model/model.js'
import {
  getInitialModelSettingLayer,
  replaceInitialModelSettingLayer,
} from '../../../utils/model/orgDefaultModel.js'
import {
  detectCloudModelConfigWarnings,
  isCustomAnthropicBaseUrlProxy,
} from '../../../utils/model/providers.js'
import {
  resolveUsable3PModelFallback,
  THIRD_PARTY_PROBE_ENV_KEYS,
} from '../../../utils/model/thirdPartyModelUpgrade.js'
import {
  buildEntraIdFoundryAuthUrl,
  buildWorkforceIdentityCallbackUri,
  clearEnterpriseAdminConsoleIdpSessions,
  ENTRA_BROKER_LABEL,
  exchangeWorkforceIdentityStsToken,
  formatWorkforceRedirectError,
  FOUNDRY_BASE_URL_LABEL,
  GATEWAY_IDP_CALLBACK_PATH,
  GATEWAY_IDP_REDIRECT_HINT,
  GCP_STS_TOKEN_EXCHANGE_FAILED_PREFIX,
  hasEnterpriseAdminConsole3PIdpSession,
  WORKFORCE_IDENTITY_AUDIENCE_LABEL,
  WORKFORCE_IDENTITY_IDP_LABEL,
} from '../../oauth/gatewayIdp.js'
import { awaitTelemetryFlushNonBlocking } from '../../analytics/datadog.js'
import {
  formatMediaStrippedSystemNotice,
  MEDIA_HIDDEN_IN_BAND_PLACEHOLDER,
  preserveValidImagesWhenStripping,
} from '../claude/apiErrorAdaptation.js'
import {
  PromptSubmissionDeduplicator,
  SESSION_TITLE_GOAL_PROMPT,
} from '../claude/requestPrep.js'
import {
  annotatePartialAssistantMessageKeepOnError,
  shouldKeepPartialAssistantReplyOnDisconnect,
} from '../claude/streamEventProcessor.js'
import {
  computeMidStreamServerErrorRetryDelayMs,
  shouldRetryVertexOrFoundryMidStreamServerError,
} from '../claude/streamResumption.js'
import {
  extractTeamEnterpriseOverageWarning,
  resolveCryptanalysisSafeguardFallback,
  SAFEGUARD_CYBER_SUPPORT_URL,
} from '../errors.js'

describe('Wave 2A — Models, Effort, Auth, Account-Switch & API (2.1.339–2.1.345)', () => {
  afterEach(() => {
    clearCustomHeadersHelperCache()
    replaceInitialModelSettingLayer(null)
    clearEnterpriseAdminConsoleIdpSessions()
  })

  test('#1 & #334: known model options support opusplan / opusplan[1m] and Haiku 5.5', () => {
    const opusplan = getKnownModelOption('opusplan')
    expect(opusplan?.value).toBe('opusplan')
    const opusplan1m = getKnownModelOption('opusplan[1m]')
    expect(opusplan1m?.value).toBe('opusplan[1m]')
    expect(opusplan1m?.label).toContain('1M')
    expect(isModelOptionEligibleForPicker('opusplan')).toBe(true)
    expect(isModelOptionEligibleForPicker('opusplan[1m]')).toBe(true)
    expect(modelSupportsAutoModeClassifier('claude-haiku-5-5')).toBe(true)
    expect(modelSupportsAutoModeClassifier('claude-sonnet-5-5')).toBe(true)
  })

  test('#2, #3, #251: account-switch evaluation, exact copy, env bypass, flag bypass & remembered moves', () => {
    const ownerA: SessionOwnerInfo = {
      authKind: 'claudeai',
      accountUuid: 'acct-a',
      accountEmail: 'a@example.com',
      organizationUuid: 'org-a',
    }
    const ownerB: SessionOwnerInfo = {
      authKind: 'claudeai',
      accountUuid: 'acct-b',
      accountEmail: 'b@example.com',
      organizationUuid: 'org-b',
    }
    expect(doSessionOwnersMatch(ownerA, ownerA)).toBe(true)
    expect(doSessionOwnersMatch(ownerA, ownerB)).toBe(false)

    const blocked = evaluateSessionOwnerMismatch({
      sessionId: 'sess-123',
      sessionOwner: ownerA,
      currentOwner: ownerB,
      allowAccountSwitch: false,
      env: {},
      config: {},
    })
    expect(blocked.mismatch).toBe(true)
    if (blocked.mismatch) {
      expect(blocked.bypassed).toBe(false)
      expect(blocked.interactiveNotice).toBe(ACCOUNT_MISMATCH_BLOCKED_NOTICE)
      expect(blocked.printGuidance).toBe(formatPrintModeAccountSwitchGuidance())
      expect(blocked.forkGuidance).toBe(formatForkCopyGuidance('sess-123'))
    }

    const envBypassed = evaluateSessionOwnerMismatch({
      sessionId: 'sess-123',
      sessionOwner: ownerA,
      currentOwner: ownerB,
      env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' },
      config: {},
    })
    expect(
      isAccountDialogDisabledByEnv({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' }),
    ).toBe(true)
    expect(
      envBypassed.mismatch && envBypassed.bypassed && envBypassed.bypassReason,
    ).toBe('env')

    const flagBypassed = evaluateSessionOwnerMismatch({
      sessionId: 'sess-123',
      sessionOwner: ownerA,
      currentOwner: ownerB,
      allowAccountSwitch: true,
      env: {},
      config: {},
    })
    expect(
      flagBypassed.mismatch &&
        flagBypassed.bypassed &&
        flagBypassed.bypassReason,
    ).toBe('flag')

    const remembered = evaluateSessionOwnerMismatch({
      sessionId: 'sess-123',
      sessionOwner: ownerA,
      currentOwner: ownerB,
      env: {},
      config: {
        approvedAccountMoves: {
          'claudeai:acct-a:org-a': ['claudeai:acct-b:org-b'],
        },
      },
    })
    expect(
      remembered.mismatch && remembered.bypassed && remembered.bypassReason,
    ).toBe('remembered')
    expect(formatContinueAsLabel('b@example.com')).toBe(
      'Continue this session as b@example.com',
    )
    expect(formatDontAskAgainLabel('b@example.com')).toBe(
      "Continue, and don't ask again for b@example.com",
    )
    expect(CHANGE_LOGIN_LABEL).toBe('Change login')
  })

  test('#12: partial assistant reply marked keepOnError when stream disconnects after text shown', () => {
    expect(
      shouldKeepPartialAssistantReplyOnDisconnect({
        hasShownText: true,
        streamCompleted: false,
      }),
    ).toBe(true)
    expect(
      shouldKeepPartialAssistantReplyOnDisconnect({
        hasShownText: false,
        streamCompleted: false,
      }),
    ).toBe(false)
    const msg = annotatePartialAssistantMessageKeepOnError(
      {
        type: 'assistant',
        uuid: 'u1',
        message: { content: [] },
      } as unknown as import('../../../types/message.js').AssistantMessage,
      true,
    )
    expect(msg.keepOnError).toBe(true)
    expect(msg.text_shown).toBe(true)
  })

  test('#13 & #344: prompt submission deduplicator drops duplicate submitUuid & goal-oriented title prompt', () => {
    const dedup = new PromptSubmissionDeduplicator()
    expect(dedup.tryClaim('uuid-1').allowed).toBe(true)
    expect(dedup.tryClaim('uuid-1').allowed).toBe(false)
    expect(dedup.droppedPromptUuids.has('uuid-1')).toBe(true)
    expect(SESSION_TITLE_GOAL_PROMPT.toLowerCase()).toContain('goal')
  })

  test('#25: Team & Enterprise overage headers surface usage-credits terminal warning', () => {
    const headers = new Headers({
      'anthropic-ratelimit-unified-overage-period': 'monthly',
      'anthropic-ratelimit-unified-overage-disabled-reason': 'out_of_credits',
      'anthropic-ratelimit-unified-overage-scope': 'organization',
    })
    const warn = extractTeamEnterpriseOverageWarning(headers, 'enterprise')
    expect(warn).not.toBeNull()
    expect(warn?.usageCreditsRequired).toBe(true)
    expect(warn?.period).toBe('monthly')
    expect(warn?.scope).toBe('organization')
    expect(warn?.message).toContain('out_of_credits')
    expect(extractTeamEnterpriseOverageWarning(headers, 'pro')).toBeNull()
  })

  test('#50: Vertex & Foundry mid-stream server error retries with exponential backoff', () => {
    expect(
      shouldRetryVertexOrFoundryMidStreamServerError({
        provider: 'vertex',
        isNonInteractiveOrSubagent: true,
        attempt: 0,
        status: 503,
      }),
    ).toBe(true)
    expect(
      shouldRetryVertexOrFoundryMidStreamServerError({
        provider: 'foundry',
        isNonInteractiveOrSubagent: true,
        attempt: 2,
        isServerErrorEvent: true,
      }),
    ).toBe(true)
    expect(
      shouldRetryVertexOrFoundryMidStreamServerError({
        provider: 'vertex',
        isNonInteractiveOrSubagent: true,
        attempt: 3,
        status: 503,
      }),
    ).toBe(false)
    expect(computeMidStreamServerErrorRetryDelayMs(0)).toBe(500)
    expect(computeMidStreamServerErrorRetryDelayMs(1)).toBe(1000)
    expect(computeMidStreamServerErrorRetryDelayMs(2)).toBe(2000)
  })

  test('#124: lockedEffortLevel reads managed policy lock cleanly', () => {
    expect(getLockedEffortLevel('claude-sonnet-5')).toBeNull()
    expect(getSettingsMaxEffortLevel('claude-sonnet-5')).toBeNull()
  })

  test('#125, #153, #293, #358: Workforce Identity (Vertex) & Entra ID (Foundry) sign-in + /gateway-sign-in/callback', async () => {
    expect(WORKFORCE_IDENTITY_IDP_LABEL).toBe('Workforce Identity IdP (OIDC)')
    expect(WORKFORCE_IDENTITY_AUDIENCE_LABEL).toBe(
      'Workforce Identity audience',
    )
    expect(FOUNDRY_BASE_URL_LABEL).toBe('Azure AI Foundry base URL')
    expect(ENTRA_BROKER_LABEL).toContain('Microsoft Entra broker')
    expect(buildWorkforceIdentityCallbackUri(4321)).toBe(
      `http://127.0.0.1:4321${GATEWAY_IDP_CALLBACK_PATH}`,
    )
    expect(formatWorkforceRedirectError('redirect_uri_mismatch')).toContain(
      GATEWAY_IDP_REDIRECT_HINT,
    )

    const entraUrl = buildEntraIdFoundryAuthUrl({
      config: {
        tenantId: 'tenant-1',
        clientId: 'client-1',
        foundryBaseUrl: 'https://my-foundry.services.ai.azure.com',
      },
      port: 5555,
      state: 'st1',
      codeChallenge: 'cc1',
    })
    expect(entraUrl).toContain('login.microsoftonline.com/tenant-1')
    expect(entraUrl).toContain(encodeURIComponent('/gateway-sign-in/callback'))

    const sts = await exchangeWorkforceIdentityStsToken({
      subjectToken: 'id-tok',
      wif: {
        audience:
          '//iam.googleapis.com/locations/global/workforcePools/p/providers/idp',
      },
      fetch: (async () =>
        new Response(
          JSON.stringify({ access_token: 'gcp-tok', expires_in: 1800 }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        )) as unknown as typeof fetch,
    })
    expect(sts.accessToken).toBe('gcp-tok')
    expect(sts.expiresInSec).toBe(1800)

    await expect(
      exchangeWorkforceIdentityStsToken({
        subjectToken: 'bad',
        wif: { audience: 'aud' },
        fetch: (async () =>
          new Response('denied', { status: 403 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(GCP_STS_TOKEN_EXCHANGE_FAILED_PREFIX)
    expect(hasEnterpriseAdminConsole3PIdpSession()).toBe(false)
  })

  test('#138: telemetry flush does not block when telemetry is disabled', async () => {
    const neverResolves = new Promise<void>(() => {})
    const start = Date.now()
    await awaitTelemetryFlushNonBlocking(neverResolves, 30)
    expect(Date.now() - start).toBeLessThan(150)
  })

  test('#168: hybrid-organization-lock.json sets aside Console credentials on expired Team/Enterprise OAuth', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hybrid-lock-test-'))
    try {
      writeHybridOrganizationLock(
        {
          organizationUuid: 'org-ent-1',
          organizationName: 'Acme Corp',
          subscriptionType: 'enterprise',
          lockedAtMs: Date.now(),
        },
        tmp,
      )
      expect(readHybridOrganizationLock(tmp)?.organizationName).toBe(
        'Acme Corp',
      )
      const setAside = isAnthropicCredentialSetAsideForHybrid({
        oauthValid: false,
        hasConsoleFallbackCredential: true,
        configDir: tmp,
      })
      expect(setAside.setAside).toBe(true)
      expect(setAside.message).toContain('Acme Corp')

      const okWhenOauthValid = isAnthropicCredentialSetAsideForHybrid({
        oauthValid: true,
        hasConsoleFallbackCredential: true,
        configDir: tmp,
      })
      expect(okWhenOauthValid.setAside).toBe(false)

      clearHybridOrganizationLock(tmp)
      expect(readHybridOrganizationLock(tmp)).toBeNull()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('#199: customHeadersHelper validates headers, rejects forbidden headers, caches by TTL, and disables redirects', async () => {
    expect(isForbiddenCustomHeaderName('Authorization')).toBe(true)
    expect(isForbiddenCustomHeaderName('Host')).toBe(true)
    expect(isForbiddenCustomHeaderName('x-api-key')).toBe(true)
    expect(isForbiddenCustomHeaderName('If-None-Match')).toBe(true)
    expect(isForbiddenCustomHeaderName('anthropic-beta')).toBe(true)
    expect(isForbiddenCustomHeaderName('X-Gateway-Token')).toBe(false)

    expect(() =>
      validateCustomHeadersRecord({ Authorization: 'Bearer x' }),
    ).toThrow(CUSTOM_HEADERS_FORBIDDEN_ERROR)
    expect(() => validateCustomHeadersRecord({ 'Bad Header': 'v' })).toThrow(
      CUSTOM_HEADERS_INVALID_ERROR,
    )

    let execCount = 0
    const h1 = resolveCustomHeadersFromHelper({
      command: 'echo-headers',
      nowMs: 1000,
      env: { CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS: '60000' },
      execFn: () => {
        execCount++
        return JSON.stringify({ 'X-Short-Token': `tok-${execCount}` })
      },
    })
    const h2 = resolveCustomHeadersFromHelper({
      command: 'echo-headers',
      nowMs: 2000,
      env: { CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS: '60000' },
      execFn: () => {
        execCount++
        return JSON.stringify({ 'X-Short-Token': `tok-${execCount}` })
      },
    })
    expect(h1).toEqual({ 'X-Short-Token': 'tok-1' })
    expect(h2).toEqual({ 'X-Short-Token': 'tok-1' })
    expect(execCount).toBe(1)

    const noRedirectFetch = createNoRedirectFetchForCustomHeadersHelper(
      (async () =>
        new Response('', {
          status: 302,
          headers: { location: 'https://evil.example/' },
        })) as unknown as typeof fetch,
    )
    await expect(
      noRedirectFetch('https://gateway.example/v1/messages'),
    ).rejects.toThrow(CUSTOM_HEADERS_NO_REDIRECT_ERROR)
  })

  test('#203 & #310: rejected images replaced with explicit placeholder and visible notice while valid images stay', () => {
    const blocks = [
      { type: 'image', source: { id: 'valid-1' } },
      { type: 'image', source: { id: 'bad-2' } },
      { type: 'text', text: 'hello' },
    ]
    const next = preserveValidImagesWhenStripping(blocks, new Set([1]))
    expect(next[0]).toEqual(blocks[0])
    expect(next[1]).toEqual({
      type: 'text',
      text: MEDIA_HIDDEN_IN_BAND_PLACEHOLDER,
    })
    expect(next[2]).toEqual(blocks[2])
    const notice = formatMediaStrippedSystemNotice({
      refusedImages: 1,
      withdrawnImages: 0,
      refusedDocuments: 1,
    })
    expect(notice).toContain('1 image')
    expect(notice).toContain('1 document')
  })

  test('#224: CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS allows custom STS token hosts alongside googleapis.com', () => {
    expect(
      validateGoogleCredentialTokenUrl(
        'https://sts.googleapis.com/v1/token',
        {},
      ).allowed,
    ).toBe(true)
    const denied = validateGoogleCredentialTokenUrl(
      'https://sts.custom.corp/v1/token',
      {},
    )
    expect(denied.allowed).toBe(false)
    expect(denied.error).toContain(GOOGLE_CREDENTIAL_HOST_ERROR_HINT)

    const env = {
      CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS: 'sts.custom.corp, auth.internal',
    }
    expect(getAllowedGoogleCredentialHosts(env).has('sts.custom.corp')).toBe(
      true,
    )
    expect(
      validateGoogleCredentialTokenUrl('https://sts.custom.corp/v1/token', env)
        .allowed,
    ).toBe(true)
  })

  test('#292: cryptanalysis safeguard fallback switches Fable 5.2 -> 5.1 and Opus 5.5 -> Opus 5 preserving [1m]', () => {
    const f = resolveCryptanalysisSafeguardFallback(
      'claude-fable-5-2[1m]',
      'cryptanalysis',
    )
    expect(f?.targetModel).toBe('claude-fable-5-1[1m]')
    expect(f?.notice).toContain(SAFEGUARD_CYBER_SUPPORT_URL)

    const o = resolveCryptanalysisSafeguardFallback(
      'claude-opus-5-5',
      'cryptanalysis',
    )
    expect(o?.targetModel).toBe('claude-opus-5')

    expect(
      resolveCryptanalysisSafeguardFallback('claude-opus-5-5', 'other'),
    ).toBeNull()
  })

  test('#298, #306, #307, #308, #345: Bedrock/Vertex warnings, 3P probe fallback, org default layer & custom gateway proxy preservation', async () => {
    const warnings = detectCloudModelConfigWarnings({
      provider: 'bedrock',
      configuredModel: 'eu.anthropic.claude-sonnet-5-5',
      env: {
        AWS_REGION: 'us-east-1',
        ANTHROPIC_MODEL: 'eu.anthropic.claude-sonnet-5-5[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'us.anthropic.claude-haiku-5-5',
      },
    })
    expect(warnings.some(w => w.code === 'bedrock_region_mismatch')).toBe(true)
    expect(warnings.some(w => w.code === 'partial_1m_config')).toBe(true)

    expect(THIRD_PARTY_PROBE_ENV_KEYS.probeWroteHaiku).toBe(
      'CLAUDE_CODE_3P_PROBE_WROTE_HAIKU_DEFAULT',
    )
    const probed = await resolveUsable3PModelFallback({
      candidates: ['us.anthropic.unusable', 'us.anthropic.claude-sonnet-5-5'],
      probeModel: async id => id === 'us.anthropic.claude-sonnet-5-5',
    })
    expect(probed.modelId).toBe('us.anthropic.claude-sonnet-5-5')
    expect(probed.steppedDown).toBe(true)
    expect(probed.probeRefutedDocumentDefaults).toBe(true)

    replaceInitialModelSettingLayer('userSettings')
    expect(getInitialModelSettingLayer()).toBe('userSettings')

    expect(
      isCustomAnthropicBaseUrlProxy({
        ANTHROPIC_BASE_URL: 'https://proxy.corp.local/v1',
      }),
    ).toBe(true)
    expect(
      isCustomAnthropicBaseUrlProxy({
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      }),
    ).toBe(false)
    expect(
      resolveResumedSessionModelForGateway('corp/custom-claude-gateway-id', {
        ANTHROPIC_BASE_URL: 'https://proxy.corp.local/v1',
      }),
    ).toBe('corp/custom-claude-gateway-id')
  })
})
