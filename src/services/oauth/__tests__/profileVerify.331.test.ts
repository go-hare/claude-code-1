import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { setupAxiosMock } from '../../../../tests/mocks/axios.js'

const axiosHandle = setupAxiosMock()

const { fetchProfileInfo, refreshOAuthToken } = await import('../client.js')
const clientMod = await import('../client.js')
const { OAuthService } = await import('../index.js')

describe('R1-H3: OAuth profile verification strictly requires rawProfile', () => {
  beforeAll(() => {
    axiosHandle.useStubs = true
  })

  afterAll(() => {
    axiosHandle.useStubs = false
  })

  afterEach(() => {
    axiosHandle.stubs = {}
  })

  test('refreshOAuthToken does NOT set subscriptionTypeSource="profile" or subscriptionTypeVerifiedAt when /api/oauth/profile fails', async () => {
    axiosHandle.stubs.post = async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
      data: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
        scope: 'user:profile user:inference',
      },
    })
    // Simulate /api/oauth/profile returning 503 -> getOauthProfileFromOauthToken catches and returns undefined
    axiosHandle.stubs.get = async () => {
      throw new Error('503 Service Unavailable')
    }

    const failedProfile = await fetchProfileInfo('new-access-token')
    expect(failedProfile.rawProfile).toBeUndefined()

    const refreshed = await refreshOAuthToken('old-refresh-token')
    expect(refreshed.profile).toBeUndefined()
    expect(refreshed.subscriptionTypeSource).not.toBe('profile')
    expect(refreshed.subscriptionTypeVerifiedAt).toBeUndefined()
  })

  test('refreshOAuthToken sets subscriptionTypeSource="profile" and subscriptionTypeVerifiedAt when /api/oauth/profile succeeds', async () => {
    const rawProfile = {
      account: {
        uuid: 'acc-1',
        email: 'user@example.com',
        full_name: 'Test User',
        display_name: 'Test',
        has_claude_max: true,
        has_claude_pro: false,
      },
      organization: {
        uuid: 'org-1',
        name: 'Org',
        organization_type: 'claude_max',
        billing_type: 'stripe_subscription',
        rate_limit_tier: 'default_claude_max_5x',
      },
    }
    axiosHandle.stubs.post = async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
      data: {
        access_token: 'ok-access-token',
        refresh_token: 'ok-refresh-token',
        expires_in: 3600,
        scope: 'user:profile user:inference',
      },
    })
    axiosHandle.stubs.get = async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
      data: rawProfile,
    })

    const before = Date.now()
    const refreshed = await refreshOAuthToken('old-refresh-token')
    expect(refreshed.profile).toEqual(rawProfile)
    expect(refreshed.subscriptionType).toBe('max')
    expect(refreshed.subscriptionTypeSource).toBe('profile')
    expect(refreshed.subscriptionTypeVerifiedAt).toBeGreaterThanOrEqual(before)
  })

  test('OAuthService.startOAuthFlow does NOT stamp subscriptionTypeSource="profile" when fetchProfileInfo returns rawProfile: undefined', async () => {
    const svc = new OAuthService()
    const exchangeSpy = spyOn(
      clientMod,
      'exchangeCodeForTokens',
    ).mockResolvedValue({
      access_token: 'flow-access-token',
      refresh_token: 'flow-refresh-token',
      expires_in: 3600,
      scope: 'user:profile user:inference',
    } as Awaited<ReturnType<typeof clientMod.exchangeCodeForTokens>>)
    const profileSpy = spyOn(clientMod, 'fetchProfileInfo').mockResolvedValue({
      subscriptionType: null,
      rateLimitTier: null,
      hasExtraUsageEnabled: null,
      billingType: null,
      rawProfile: undefined,
    })
    // Drive the manual authorization path synchronously so no local server port is needed
    const waitSpy = spyOn(
      svc as unknown as {
        waitForAuthorizationCode: (
          state: string,
          onReady: () => Promise<void>,
        ) => Promise<string>
      },
      'waitForAuthorizationCode',
    ).mockResolvedValue('auth-code-123')
    try {
      const tokens = await svc.startOAuthFlow(async () => {})
      expect(tokens.profile).toBeUndefined()
      expect(tokens.subscriptionTypeSource).toBeUndefined()
      expect(tokens.subscriptionTypeVerifiedAt).toBeUndefined()
    } finally {
      exchangeSpy.mockRestore()
      profileSpy.mockRestore()
      waitSpy.mockRestore()
      svc.cleanup()
    }
  })
})
