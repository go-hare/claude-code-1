import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { enforceSessionOwnerOnResume } from '../../../cli/main/resumeLaunch.js'
import {
  clearHybridOrganizationLock,
  readHybridOrganizationLock,
  writeHybridOrganizationLock,
} from '../../../utils/auth/hybridOrgLock.js'
import { performLogout } from '../../../utils/logoutCore.js'
import {
  hasThirdPartyLiveProbeCredentials,
  probeThirdPartyModelAvailability,
} from '../../../utils/model/thirdPartyModelUpgrade.js'
import {
  clearLoadedSessionOwnerForTests,
  loadTranscriptFromFile,
} from '../../../utils/sessionStorage/transcriptLoader.js'
import {
  clearActiveGatewayIdpSessionsForTesting,
  hasEnterpriseAdminConsole3PIdpSession,
  setActiveGatewayIdpSession,
} from '../../oauth/gatewayIdp.js'
import { getAnthropicClient } from '../client.js'

// MACRO.VERSION is only injected in dev/build.
;(
  globalThis as unknown as {
    MACRO?: { VERSION: string; BUILD_TIME?: string }
  }
).MACRO ??= { VERSION: '2.1.345', BUILD_TIME: '2026-01-01T00:00:00Z' }

const ENV_KEYS = [
  'CLAUDE_CODE_USE_FOUNDRY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'CLAUDE_CODE_USE_VERTEX',
  'CLOUD_ML_REGION',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG',
] as const

const savedEnv: Record<string, string | undefined> = {}
function saveEnv(): void {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
  }
}
function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = savedEnv[k]
    }
  }
}

describe('Lane R1 post-review fixes — Foundry/Vertex client, Resume owner & Logout (2.1.339–2.1.345)', () => {
  afterEach(() => {
    clearActiveGatewayIdpSessionsForTesting()
    clearLoadedSessionOwnerForTests()
    restoreEnv()
  })

  test('#125/#293 P0: Foundry IdP session does not crash with mutually exclusive baseURL when ANTHROPIC_FOUNDRY_RESOURCE is set', async () => {
    saveEnv()
    delete process.env.ANTHROPIC_FOUNDRY_BASE_URL
    delete process.env.ANTHROPIC_FOUNDRY_API_KEY
    delete process.env.CLAUDE_CODE_USE_VERTEX
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1'
    process.env.ANTHROPIC_FOUNDRY_RESOURCE = 'contoso-foundry'

    setActiveGatewayIdpSession(
      {
        identityProviderSignIn: true,
        provider: 'foundry',
        authScheme: 'bearer',
        silentRefresh: false,
        fetchedAt: Date.now(),
        takesPastedAddress: false,
        url: 'https://contoso-foundry.services.ai.azure.com',
        entra: {
          tenantId: 'tenant-1',
          clientId: 'client-1',
          foundryBaseUrl: 'https://contoso-foundry.services.ai.azure.com',
        },
        oidc: {
          issuer: 'https://login.microsoftonline.com/tenant-1/v2.0',
          authorizationEndpoint:
            'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/authorize',
          tokenEndpoint:
            'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token',
          clientId: 'client-1',
          scopes: 'openid',
          bearerTokenType: 'access_token',
        },
      },
      {
        accessToken: 'entra-bearer-token',
        expiresAtMs: Date.now() + 3600_000,
      },
    )

    const client = await getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      source: 'test_foundry_idp',
    })
    expect(client).toBeDefined()
    expect(client.baseURL).toContain('contoso-foundry')
  })

  test('#125/#293 P0: Vertex IdP session exposes projectId on mock googleAuth client and vertexArgs so buildRequest never throws No projectId', async () => {
    saveEnv()
    delete process.env.CLAUDE_CODE_USE_FOUNDRY
    delete process.env.ANTHROPIC_VERTEX_PROJECT_ID
    delete process.env.GOOGLE_CLOUD_PROJECT
    delete process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH
    process.env.CLAUDE_CODE_USE_VERTEX = '1'
    process.env.CLOUD_ML_REGION = 'us-east5'
    process.env.GCLOUD_PROJECT = 'gcp-proj-from-env'

    setActiveGatewayIdpSession(
      {
        identityProviderSignIn: true,
        provider: 'vertex',
        authScheme: 'bearer',
        silentRefresh: false,
        fetchedAt: Date.now(),
        takesPastedAddress: false,
        url: 'https://us-east5-aiplatform.googleapis.com',
        wif: {
          audience:
            '//iam.googleapis.com/locations/global/workforcePools/p/providers/idp',
          projectNumber: '987654321',
        },
        oidc: {
          issuer: 'https://idp.example.com',
          authorizationEndpoint: 'https://idp.example.com/authorize',
          tokenEndpoint: 'https://idp.example.com/token',
          clientId: 'vertex-client',
          scopes: 'openid',
          bearerTokenType: 'access_token',
        },
      },
      {
        accessToken: 'vertex-idp-token',
        expiresAtMs: Date.now() + 3600_000,
      },
    )

    const clientWithEnv = (await getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      source: 'test_vertex_idp_env',
    })) as unknown as {
      projectId: string | null
      _auth: {
        getClient: () => Promise<{
          projectId?: string
          getRequestHeaders: () => Promise<Record<string, string>>
        }>
      }
      buildRequest: (
        opts: {
          path: string
          method: string
          body: Record<string, unknown>
        },
        extra?: Record<string, unknown>,
      ) => Promise<{ url: string }>
    }
    expect(clientWithEnv.projectId).toBe('gcp-proj-from-env')
    const authClient1 = await clientWithEnv._auth.getClient()
    expect(authClient1.projectId).toBe('gcp-proj-from-env')
    const req1 = await clientWithEnv.buildRequest({
      path: '/v1/messages',
      method: 'post',
      body: { model: 'claude-sonnet-4-6', messages: [] },
    })
    expect(req1.url).toContain('/projects/gcp-proj-from-env/')

    // Now unset GCLOUD_PROJECT so projectId falls back to wif.projectNumber
    delete process.env.GCLOUD_PROJECT
    const clientWithWif = (await getAnthropicClient({
      maxRetries: 0,
      model: 'claude-sonnet-4-6',
      source: 'test_vertex_idp_wif',
    })) as unknown as typeof clientWithEnv
    expect(clientWithWif.projectId).toBe('987654321')
    const authClient2 = await clientWithWif._auth.getClient()
    expect(authClient2.projectId).toBe('987654321')
    const req2 = await clientWithWif.buildRequest({
      path: '/v1/messages',
      method: 'post',
      body: { model: 'claude-sonnet-4-6', messages: [] },
    })
    expect(req2.url).toContain('/projects/987654321/')
  })

  test('#2/#3/#251 P0: enforceSessionOwnerOnResume falls back to getLoadedSessionOwner(fullPath/sessionId) and resolveCurrentSessionOwner()', async () => {
    saveEnv()
    delete process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG
    const tmp = mkdtempSync(join(tmpdir(), 'resume-owner-test-'))
    try {
      const sid = '11111111-2222-4333-8444-555555555555'
      const transcriptPath = join(tmp, `${sid}.jsonl`)
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            type: 'session-owner',
            sessionId: sid,
            sessionOwner: {
              authKind: 'claudeai',
              accountUuid: 'acct-other',
              accountEmail: 'other@example.com',
              organizationUuid: 'org-other',
            },
          }),
          JSON.stringify({
            type: 'user',
            uuid: 'u-1',
            sessionId: sid,
            timestamp: new Date().toISOString(),
            message: { role: 'user', content: 'hello' },
          }),
        ].join('\n') + '\n',
      )

      // Loading transcript populates loadedSessionOwnerSlot
      await loadTranscriptFromFile(transcriptPath)

      // Simulate current session authenticated with API key (different from claudeai owner)
      process.env.CLAUDE_CONFIG_DIR = tmp
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key'

      const notifications: Array<{ key: string; text: string }> = []
      const fakeRoot = {} as unknown as Parameters<
        typeof enforceSessionOwnerOnResume
      >[0]['root']

      // Result has NO inline sessionOwner — must fall back to getLoadedSessionOwner!
      const allowed = await enforceSessionOwnerOnResume({
        root: fakeRoot,
        result: { fullPath: transcriptPath },
        sessionId: sid,
        options: {} as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['options'],
        isNonInteractiveSession: false,
        initialNotifications: notifications as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['initialNotifications'],
      })
      expect(allowed).toBe(true)
      expect(notifications.some(n => n.key === 'session-owner-mismatch')).toBe(
        true,
      )

      // With allowAccountSwitch: true, mismatch is bypassed (no notification)
      const bypassedNotifs: Array<{ key: string; text: string }> = []
      await enforceSessionOwnerOnResume({
        root: fakeRoot,
        result: { fullPath: transcriptPath },
        sessionId: sid,
        options: { allowAccountSwitch: true } as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['options'],
        isNonInteractiveSession: false,
        initialNotifications: bypassedNotifs as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['initialNotifications'],
      })
      expect(bypassedNotifs).toHaveLength(0)

      // With forkSession: true, owner check is skipped (no notification)
      const forkedNotifs: Array<{ key: string; text: string }> = []
      await enforceSessionOwnerOnResume({
        root: fakeRoot,
        result: { fullPath: transcriptPath },
        sessionId: sid,
        options: { forkSession: true } as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['options'],
        isNonInteractiveSession: false,
        initialNotifications: forkedNotifs as Parameters<
          typeof enforceSessionOwnerOnResume
        >[0]['initialNotifications'],
      })
      expect(forkedNotifs).toHaveLength(0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('#251 P0: headlessLaunch removes duplicate pre-load transcript check and forwards allowAccountSwitch to runHeadless', async () => {
    const src = await Bun.file(
      join(import.meta.dir, '../../../cli/main/headlessLaunch.ts'),
    ).text()
    expect(src).not.toContain('CLAUDE_CODE_RESUME_SESSION_OWNER_JSON')
    expect(src).toContain(
      'allowAccountSwitch: Boolean(options.allowAccountSwitch)',
    )
  })

  test('#2/#3/#308 P0: ResumeConversation mounts AccountSwitchDialog before switchSession and preserves gateway model', async () => {
    const src = await Bun.file(
      join(import.meta.dir, '../../../screens/ResumeConversation.tsx'),
    ).text()
    const evalIdx = src.indexOf('evaluateSessionOwnerMismatch')
    const switchIdx = src.indexOf('switchSession(')
    expect(evalIdx).toBeGreaterThan(-1)
    expect(switchIdx).toBeGreaterThan(evalIdx)
    expect(src).toContain('<AccountSwitchDialog')
    expect(src).toContain('getLoadedSessionOwner(')
    expect(src).toContain('resolveResumedSessionModelForGateway(')
  })

  test('#306 P1: hasThirdPartyLiveProbeCredentials gates live probes and probeThirdPartyModelAvailability stays bounded', async () => {
    expect(hasThirdPartyLiveProbeCredentials('bedrock', {})).toBe(false)
    expect(
      hasThirdPartyLiveProbeCredentials('bedrock', {
        AWS_ACCESS_KEY_ID: 'AKIA...',
      }),
    ).toBe(true)
    expect(
      hasThirdPartyLiveProbeCredentials('bedrock', {
        AWS_ACCESS_KEY_ID: 'AKIA...',
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      }),
    ).toBe(false)
    expect(hasThirdPartyLiveProbeCredentials('vertex', {})).toBe(false)
    expect(
      hasThirdPartyLiveProbeCredentials('vertex', {
        GCLOUD_PROJECT: 'proj-1',
      }),
    ).toBe(true)
    expect(hasThirdPartyLiveProbeCredentials('foundry', {})).toBe(false)
    expect(
      hasThirdPartyLiveProbeCredentials('foundry', {
        ANTHROPIC_FOUNDRY_RESOURCE: 'res-1',
      }),
    ).toBe(true)

    const ok = await probeThirdPartyModelAvailability(
      'foundry',
      'claude-sonnet-4-6',
      { liveProbe: true, timeoutMs: 50, env: {} },
    )
    expect(ok).toBe(true)
  })

  test('#153/#168 P1: performLogout clears Enterprise Admin Console IdP sessions and hybrid organization lock', async () => {
    saveEnv()
    const tmp = mkdtempSync(join(tmpdir(), 'logout-core-r1-'))
    try {
      process.env.CLAUDE_CONFIG_DIR = tmp
      writeHybridOrganizationLock(
        {
          organizationUuid: 'org-1',
          organizationName: 'Test Org',
          subscriptionType: 'enterprise',
          lockedAtMs: Date.now(),
        },
        tmp,
      )
      setActiveGatewayIdpSession(
        {
          identityProviderSignIn: true,
          provider: 'foundry',
          authScheme: 'bearer',
          silentRefresh: false,
          fetchedAt: Date.now(),
          takesPastedAddress: false,
          url: 'https://foundry.example.com',
          oidc: {
            issuer: 'https://idp.example.com',
            authorizationEndpoint: 'https://idp.example.com/authorize',
            tokenEndpoint: 'https://idp.example.com/token',
            clientId: 'cid',
            scopes: 'openid',
            bearerTokenType: 'access_token',
          },
        },
        {
          accessToken: 'tok',
          expiresAtMs: Date.now() + 60_000,
        },
      )
      expect(readHybridOrganizationLock(tmp)).not.toBeNull()
      expect(hasEnterpriseAdminConsole3PIdpSession()).toBe(true)

      await performLogout({ clearOnboarding: false })

      expect(readHybridOrganizationLock(tmp)).toBeNull()
      expect(hasEnterpriseAdminConsole3PIdpSession()).toBe(false)
    } finally {
      clearHybridOrganizationLock(tmp)
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
