import axios from 'axios'
import isEqual from 'lodash-es/isEqual.js'
import {
  getAnthropicApiKey,
  getClaudeAIOAuthTokens,
  hasProfileScope,
} from 'src/utils/auth.js'
import { z } from 'zod'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import { logEvent } from '../analytics/index.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { withOAuth401Retry } from '../../utils/http.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import { filterAnthropicSendableApiKey } from '../policyLimits/index.js'

const bootstrapResponseSchema = lazySchema(() =>
  z.object({
    client_data: z.record(z.string(), z.unknown()).nullish(),
    additional_model_options: z
      .array(
        z
          .object({
            model: z.string(),
            name: z.string(),
            description: z.string(),
          })
          .transform(({ model, name, description }) => ({
            value: model,
            label: name,
            description,
          })),
      )
      .nullish(),
    // Official 2.1.196 org default model (org console).
    org_model_default: z
      .object({
        name: z.string(),
        updated_at: z.string(),
        data_source: z.string(),
        override_user_selection: z.boolean(),
        default_effort_level: z.string().nullish(),
        override_user_effort: z.boolean().nullish(),
      })
      .nullish(),
    // densable model_access → modelAccessCache (S8t maxEffortLevel) +
    // Official 2.1.332 #8 program_badge for Cyber Verification Program header.
    model_access: z
      .array(
        z
          .object({
            api_name: z.string(),
            entitled: z.boolean(),
            max_effort_level: z.string().nullish(),
            program_badge: z
              .object({
                message: z.string(),
                variant: z.string().optional(),
              })
              .nullish(),
          })
          .transform(
            ({ api_name, entitled, max_effort_level, program_badge }) => ({
              apiName: api_name,
              entitled,
              ...(max_effort_level != null
                ? { maxEffortLevel: max_effort_level }
                : {}),
              ...(program_badge != null ? { program_badge } : {}),
            }),
          ),
      )
      .nullish(),
    program_badges: z
      .record(
        z.string(),
        z.object({
          message: z.string(),
          variant: z.string().optional(),
        }),
      )
      .nullish(),
    oauth_account: z
      .object({
        account_uuid: z.string().nullish(),
        organization_uuid: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  }),
)

type BootstrapResponse = z.infer<ReturnType<typeof bootstrapResponseSchema>>

async function fetchBootstrapAPI(): Promise<BootstrapResponse | null> {
  if (isEssentialTrafficOnly()) {
    logForDebugging('[Bootstrap] Skipped: Nonessential traffic disabled')
    return null
  }

  if (getAPIProvider() !== 'firstParty') {
    logForDebugging('[Bootstrap] Skipped: 3P provider')
    return null
  }

  // OAuth preferred (requires user:profile scope — service-key OAuth tokens
  // lack it and would 403). Fall back to API key auth for console users,
  // filtering out third-party gateway keys under custom ANTHROPIC_BASE_URL (2.1.299 #634).
  const apiKey = filterAnthropicSendableApiKey(getAnthropicApiKey())
  const hasUsableOAuth =
    getClaudeAIOAuthTokens()?.accessToken && hasProfileScope()
  if (!hasUsableOAuth && !apiKey) {
    logForDebugging('[Bootstrap] Skipped: no usable OAuth or API key')
    return null
  }

  // densable — `claude ssh` remote. The credentials visible here are the
  // launcher's placeholders; the real ones live behind the local auth proxy, and
  // this request goes out over axios straight to BASE_API_URL rather than through
  // the ANTHROPIC_UNIX_SOCKET tunnel, so it can only 401. Upstream instruments
  // this skip specifically (the ones above are debug-only).
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    logForDebugging('[Bootstrap] Skipped: unix-socket-proxied session')
    logEvent('tengu_api_bootstrap_fetch', {
      reason: 'unix_socket_skip' as never,
    })
    return null
  }

  const endpoint = `${getOauthConfig().BASE_API_URL}/api/claude_cli/bootstrap`

  // withOAuth401Retry handles the refresh-and-retry. API key users fail
  // through on 401 (no refresh mechanism — no OAuth token to pass).
  try {
    return await withOAuth401Retry(async () => {
      // Re-read OAuth each call so the retry picks up the refreshed token.
      const token = getClaudeAIOAuthTokens()?.accessToken
      let authHeaders: Record<string, string>
      if (token && hasProfileScope()) {
        authHeaders = {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': OAUTH_BETA_HEADER,
        }
      } else if (apiKey) {
        authHeaders = { 'x-api-key': apiKey }
      } else {
        logForDebugging('[Bootstrap] No auth available on retry, aborting')
        return null
      }

      logForDebugging('[Bootstrap] Fetching')
      const response = await axios.get<unknown>(endpoint, {
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': getClaudeCodeUserAgent(),
          ...authHeaders,
        },
        timeout: 5000,
      })
      const parsed = bootstrapResponseSchema().safeParse(response.data)
      if (!parsed.success) {
        logForDebugging(
          `[Bootstrap] Response failed validation: ${parsed.error.message}`,
        )
        return null
      }
      logForDebugging('[Bootstrap] Fetch ok')
      return parsed.data
    })
  } catch (error) {
    logForDebugging(
      `[Bootstrap] Fetch failed: ${axios.isAxiosError(error) ? (error.response?.status ?? error.code) : 'unknown'}`,
    )
    throw error
  }
}

/**
 * Fetch bootstrap data from the API and persist to disk cache.
 */
export function fetchBootstrapData(): Promise<void> {
  const run = fetchBootstrapDataBody()
  try {
    const { trackClientDataFetch } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/collapseReadSearch.js') as typeof import('../../utils/collapseReadSearch.js')
    trackClientDataFetch(run)
  } catch {
    // isolation — optional
  }
  return run
}

async function fetchBootstrapDataBody(): Promise<void> {
  try {
    const response = await fetchBootstrapAPI()
    if (!response) return

    // gold Iso @190505174 via QFr setClientDataOverride — merge signed
    // --client-data-url document over bootstrap client_data for this model.
    // Absent / null client_data must not clobber the disk hydrate.
    let clientData: Record<string, unknown> | null | undefined =
      response.client_data
    try {
      const { mergeLoadedClientDataInto } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/clientDataUrlCore.js') as typeof import('../../utils/clientDataUrlCore.js')
      clientData = mergeLoadedClientDataInto(clientData)
    } catch {
      // isolation — optional
    }
    const clientDataUpdate =
      clientData !== null &&
      clientData !== undefined &&
      typeof clientData === 'object' &&
      !Array.isArray(clientData)
        ? clientData
        : undefined
    try {
      const {
        leftoverD2HydrateFromDisk,
        leftoverD2SetClientData,
        leftoverQrrInstallCacheKey,
        leftoverQrrInstallClientData,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/collapseReadSearch.js') as typeof import('../../utils/collapseReadSearch.js')
      leftoverQrrInstallCacheKey()
      leftoverQrrInstallClientData()
      leftoverD2HydrateFromDisk(getGlobalConfig().clientDataCache)
      if (clientDataUpdate) {
        leftoverD2SetClientData(clientDataUpdate)
      }
    } catch {
      // isolation — optional
    }
    const additionalModelOptions = response.additional_model_options ?? []
    // densable model_access → modelAccessCache (S8t). Absent field leaves
    // prior cache; null/[] clears. Validate maxEffortLevel against EffortLevel.
    type EffortLevelStr = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    const asEffortLevel = (
      level: string | undefined,
    ): EffortLevelStr | undefined =>
      level === 'low' ||
      level === 'medium' ||
      level === 'high' ||
      level === 'xhigh' ||
      level === 'max'
        ? level
        : undefined
    const modelAccessUpdate:
      | Array<{
          apiName: string
          entitled: boolean
          maxEffortLevel?: EffortLevelStr
        }>
      | undefined =
      response.model_access === undefined
        ? undefined
        : (response.model_access ?? []).map(row => {
            const maxEffortLevel = asEffortLevel(row.maxEffortLevel)
            return {
              apiName: row.apiName,
              entitled: row.entitled,
              ...(maxEffortLevel !== undefined ? { maxEffortLevel } : {}),
            }
          })
    const orgUuid =
      response.oauth_account?.organization_uuid ??
      getGlobalConfig().oauthAccount?.organizationUuid
    // Only update org default when the field is present. Omitting it on a
    // partial bootstrap response must not wipe a previously good disk cache.
    const orgModelDefaultUpdate =
      response.org_model_default != null
        ? {
            ...response.org_model_default,
            ...(orgUuid ? { orgUuid } : {}),
          }
        : response.org_model_default === null
          ? null
          : undefined

    // Official 2.1.332 #8 (`WXt` / `IWr` in `chunk-cbejg3nd.js`): populate and
    // persist `.badges.json` when OAuth bootstrap metadata carries program badges.
    try {
      const {
        extractProgramBadgesFromRows,
        persistSessionModelProgramBadges,
        rehydrateSessionModelProgramBadges,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/logoV2Utils.js') as typeof import('../../utils/logoV2Utils.js')
      const fromModelAccess = response.model_access
        ? extractProgramBadgesFromRows(response.model_access)
        : {}
      const mergedBadges = {
        ...fromModelAccess,
        ...(response.program_badges ?? {}),
      }
      if (Object.keys(mergedBadges).length > 0) {
        await persistSessionModelProgramBadges(mergedBadges, {
          scopeKey: orgUuid ?? undefined,
        })
      } else {
        await rehydrateSessionModelProgramBadges({
          scopeKey: orgUuid ?? undefined,
        })
      }
    } catch {
      // isolation — optional
    }

    // Only persist if data actually changed — avoids a config write on every startup.
    const config = getGlobalConfig()
    if (
      (clientDataUpdate === undefined ||
        isEqual(config.clientDataCache, clientDataUpdate)) &&
      isEqual(config.additionalModelOptionsCache, additionalModelOptions) &&
      (modelAccessUpdate === undefined ||
        isEqual(config.modelAccessCache ?? [], modelAccessUpdate)) &&
      (orgModelDefaultUpdate === undefined ||
        isEqual(config.orgModelDefaultCache ?? null, orgModelDefaultUpdate))
    ) {
      logForDebugging('[Bootstrap] Cache unchanged, skipping write')
      return
    }

    logForDebugging('[Bootstrap] Cache updated, persisting to disk')
    saveGlobalConfig(current => ({
      ...current,
      ...(clientDataUpdate !== undefined
        ? { clientDataCache: clientDataUpdate }
        : {}),
      additionalModelOptionsCache: additionalModelOptions,
      ...(modelAccessUpdate !== undefined
        ? { modelAccessCache: modelAccessUpdate }
        : {}),
      ...(orgModelDefaultUpdate !== undefined
        ? { orgModelDefaultCache: orgModelDefaultUpdate }
        : {}),
    }))
    // Invalidate session-level org default so the next resolve re-reads cache.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { setResolvedOrgDefault } =
        require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js')
      setResolvedOrgDefault(undefined)
    } catch {
      // bootstrap isolation — optional
    }
  } catch (error) {
    logError(error)
  }

  // Official q5l densable — gateway /v1/models → gateway-models.json when $5l.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { fetchAndCacheGatewayModels } =
      require('../../utils/residualMoreEnvGates.js') as typeof import('../../utils/residualMoreEnvGates.js')
    const result = await fetchAndCacheGatewayModels()
    if (result.ok) {
      logForDebugging(
        `[Bootstrap] Gateway models cached (${result.modelCount}) → ${result.path}`,
      )
    } else {
      logForDebugging(`[Bootstrap] Gateway models skip: ${result.reason}`)
    }
  } catch {
    // densable optional
  }
}
