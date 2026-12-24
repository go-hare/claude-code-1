/**
 * Pure logout & auth-cache invalidation core extracted from
 * `src/commands/logout/logout.tsx` so `src/utils/` and `src/cli/` can invoke
 * logout without creating upward edges into `src/commands/`.
 */
import { clearTrustedDeviceTokenCache } from '../bridge/trustedDevice.js'
import { refreshGrowthBookAfterAuthChange } from '../services/analytics/growthbook.js'
import {
  getGroveNoticeConfig,
  getGroveSettings,
} from '../services/api/grove.js'
import { removeChatGPTAuth } from '../services/api/openai/chatgptAuth.js'
import { revokeOAuthRefreshTokenWithRetry } from '../services/oauth/designOauthCore.js'
import { removeApiKey } from './auth/apiKey.js'
import { getClaudeAIOAuthTokens } from './auth/oauthTokens.js'
import { clearBetasCaches } from './betas.js'
import { saveGlobalConfig } from './config.js'
import { getAPIProvider } from './model/providers.js'
import { getSecureStorage } from './secureStorage/index.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from './settings/settings.js'
import { clearToolSchemaCache } from './toolSchemaCache.js'
import { resetUserCache } from './user.js'

export type PerformLogoutOutcome = 'revoke_unconfirmed' | undefined

export type PerformLogoutDetails = {
  outcome: PerformLogoutOutcome
  unrevokedMcpServers: string[]
  mcpCredentialsUnreadable: boolean
  mcpWarning?: string
}

function clearChatGPTSettingsAuthMode(): void {
  delete process.env.OPENAI_AUTH_MODE
  const userSettings = getSettingsForSource('userSettings') ?? {}
  const env = userSettings.env ?? {}
  const hasOpenAICompatibleConfig =
    Boolean(env.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY) &&
    Boolean(env.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL)
  const settingsUpdate: Parameters<typeof updateSettingsForSource>[1] = {
    ...(userSettings.modelType === 'openai' && !hasOpenAICompatibleConfig
      ? { modelType: undefined }
      : {}),
    env: {
      OPENAI_AUTH_MODE: undefined,
    } as unknown as Record<string, string>,
  }
  updateSettingsForSource('userSettings', settingsUpdate)
}

export async function performLogout({
  clearOnboarding = false,
}: {
  clearOnboarding?: boolean
}): Promise<PerformLogoutOutcome> {
  const details = await performLogoutWithDetails({ clearOnboarding })
  return details.outcome
}

export async function performLogoutWithDetails({
  clearOnboarding = false,
}: {
  clearOnboarding?: boolean
}): Promise<PerformLogoutDetails> {
  // Flush telemetry BEFORE clearing credentials to prevent org data leakage
  const { flushTelemetry } = await import('./telemetry/instrumentation.js')
  await flushTelemetry()

  // Official 2.1.326 #238 (`$Ye`): revoke OAuth refresh tokens on firstParty before
  // wiping local secure storage, retrying once on transient failures.
  // Official 2.1.347 #525/#582: also attempt best-effort server-side revocation
  // of recently used MCP OAuth logins before clearing storage, and track any
  // servers that could not be revoked so callers warn the user.
  const secureStorage = getSecureStorage()
  let revokeUnconfirmed = false
  let unrevokedMcpServers: string[] = []
  let mcpCredentialsUnreadable = false
  let mcpWarning: string | undefined

  secureStorage.invalidateCache?.()
  const stored = await secureStorage.readAsync()
  if (stored === null && secureStorage.readAsyncStrict) {
    try {
      const { SECURE_STORAGE_READ_FAILED } = await import(
        './secureStorage/types.js'
      )
      const strict = await secureStorage.readAsyncStrict(undefined, {
        inaccessibleAs: 'failure',
      })
      if (strict === SECURE_STORAGE_READ_FAILED) {
        mcpCredentialsUnreadable = true
      }
    } catch {
      // ignore strict-read probe failures
    }
  }

  if (getAPIProvider() === 'firstParty') {
    const mainOauth = stored?.claudeAiOauth as
      | { refreshToken?: string; clientId?: string }
      | undefined
    if (mainOauth?.refreshToken) {
      const outcome = await revokeOAuthRefreshTokenWithRetry(
        mainOauth.refreshToken,
        mainOauth.clientId,
      )
      if (outcome !== 'acknowledged') {
        revokeUnconfirmed = true
      }
    }
    const designOauth = stored?.designOauth as
      | { refreshToken?: string; clientId?: string }
      | undefined
    if (designOauth?.refreshToken) {
      await revokeOAuthRefreshTokenWithRetry(
        designOauth.refreshToken,
        designOauth.clientId,
      )
    }
    const cloudSessionsOauth = stored?.cloudSessionsOauth as
      | { refreshToken?: string; clientId?: string }
      | undefined
    if (cloudSessionsOauth?.refreshToken) {
      await revokeOAuthRefreshTokenWithRetry(
        cloudSessionsOauth.refreshToken,
        cloudSessionsOauth.clientId,
      )
    }
  }

  try {
    const {
      formatUnrevokedMcpLoginsWarning,
      revokeRecentMcpOAuthLoginsForLogout,
    } = await import('../services/mcp/auth/revocation.js')
    if (mcpCredentialsUnreadable) {
      mcpWarning = formatUnrevokedMcpLoginsWarning([], {
        unreadableCredentials: true,
      })
    } else if (stored?.mcpOAuth && Object.keys(stored.mcpOAuth).length > 0) {
      const mcpSummary = await revokeRecentMcpOAuthLoginsForLogout(
        stored.mcpOAuth,
      )
      unrevokedMcpServers = mcpSummary.unrevokedServers
      mcpWarning = formatUnrevokedMcpLoginsWarning(unrevokedMcpServers)
    }
  } catch {
    // MCP revocation helper optional in isolation
  }

  // Official 2.1.323 Tze (#2206): clear in-process OAuth token env var and
  // wipe secure storage (including stored MCP OAuth logins and plugin secrets)
  // so every session on the machine is signed out cleanly.
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  await removeApiKey()
  await removeChatGPTAuth()
  clearChatGPTSettingsAuthMode()

  // Clear in-memory MCP auth caches so stale tokens cannot survive logout.
  try {
    const { clearMcpAuthCache } = await import(
      '../services/mcp/connectionHelpers.js'
    )
    clearMcpAuthCache()
  } catch {
    // mcp connectionHelpers optional in isolation
  }

  // Wipe all secure storage data on logout (OAuth, MCP logins, plugin secrets)
  secureStorage.delete()

  // Drop in-memory gateway session + secure-storage restore negative cache.
  // Disk wipe alone is not enough — getAPIProvider() ranks gatewayAuth first.
  try {
    const { clearGatewayAuth } = await import('./gatewayEnv.js')
    clearGatewayAuth()
  } catch {
    // gatewayEnv optional in isolation
  }

  // Official 2.1.340 (#153, #168): Clear Enterprise Admin Console IdP sessions
  // and hybrid organization lock on every logout path (`claude /logout`,
  // `claude auth logout`, and fleet logout).
  try {
    const { clearEnterpriseAdminConsoleIdpSessions } = await import(
      '../services/oauth/gatewayIdp.js'
    )
    clearEnterpriseAdminConsoleIdpSessions()
  } catch {
    // gatewayIdp optional in isolation
  }
  try {
    const { clearHybridOrganizationLock } = await import(
      './auth/hybridOrgLock.js'
    )
    clearHybridOrganizationLock()
  } catch {
    // hybridOrgLock optional in isolation
  }

  await clearAuthRelatedCaches()
  saveGlobalConfig(current => {
    const updated = { ...current }
    if (clearOnboarding) {
      updated.hasCompletedOnboarding = false
      updated.subscriptionNoticeCount = 0
      updated.hasAvailableSubscription = false
      if (updated.customApiKeyResponses?.approved) {
        updated.customApiKeyResponses = {
          ...updated.customApiKeyResponses,
          approved: [],
        }
      }
    }
    updated.oauthAccount = undefined
    // Official: clear org-default bootstrap cache on logout.
    updated.orgModelDefaultCache = undefined
    updated.lastSeenOrgDefaultUpdatedAt = undefined
    updated.additionalModelOptionsCache = undefined
    updated.clientDataCache = undefined
    updated.clientDataCacheSlots = undefined
    return updated
  })
  // Drop session-level org default + Fable key-less consent latch so the next
  // account cannot inherit prior process-local auth state.
  try {
    const { setResolvedOrgDefault, setFableSessionFallbackConsented } =
      await import('../bootstrap/state.js')
    setResolvedOrgDefault(undefined)
    setFableSessionFallbackConsented(false)
  } catch {
    // bootstrap isolation — optional
  }
  // densable TZt → Rzo("signed_out"): bump artifact accountEpoch + clear probeBoots.
  try {
    const { noteArtifactAccountChanged } = await import(
      '../services/artifactAutoReact/accountBoundary.js'
    )
    noteArtifactAccountChanged('signed_out')
  } catch {
    // artifactAutoReact optional in isolation
  }
  return {
    outcome: revokeUnconfirmed ? 'revoke_unconfirmed' : undefined,
    unrevokedMcpServers,
    mcpCredentialsUnreadable,
    mcpWarning,
  }
}

// clearing anything memoized that must be invalidated when user/session/auth changes
export async function clearAuthRelatedCaches(): Promise<void> {
  // Clear the OAuth token cache
  getClaudeAIOAuthTokens.cache?.clear?.()
  clearTrustedDeviceTokenCache()
  clearBetasCaches()
  clearToolSchemaCache()

  // Clear user data cache BEFORE GrowthBook refresh so it picks up fresh credentials
  resetUserCache()
  refreshGrowthBookAfterAuthChange()

  // Clear Grove config cache
  getGroveNoticeConfig.cache?.clear?.()
  getGroveSettings.cache?.clear?.()

  try {
    const { clearClientDataFetches } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./collapseReadSearch.js') as typeof import('./collapseReadSearch.js')
    clearClientDataFetches()
  } catch {
    // isolation — optional
  }
}
