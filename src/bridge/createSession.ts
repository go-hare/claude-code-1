import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import { validateBridgeId } from '../utils/bridgeId.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import {
  capSessionTitleCodePoints,
  SESSION_TITLE_MAX_CODE_POINTS,
  sanitizeSessionTitle,
} from '../utils/sessionTitleSanitize.js'
import { createTlsHandshakeTimeoutTransport } from './bridgeApi.js'
import { extractErrorDetail } from './debugUtils.js'
import { toCompatSessionId } from './sessionIdCompat.js'

const FORK_GLYPH = '\u2442'
const FORK_GLYPH_SUFFIX = ` ${FORK_GLYPH}`

/**
 * Official `iir` (#1601 / #1686) — format a forked session title, preserving
 * the `(fork)` / `(fork N)` suffix on truncation and incrementing `(fork N)`
 * when forking a terminal fork without an explicit title (`"Name (fork 2)"`).
 */
export function formatForkSessionTitle(rawTitle: string): string {
  const normalized = sanitizeSessionTitle(rawTitle).replace(/\s+/g, ' ')
  if (!normalized) return ''
  let count = 1
  let base = normalized
  while (base.endsWith(FORK_GLYPH_SUFFIX)) {
    base = base.slice(0, -FORK_GLYPH_SUFFIX.length)
    count++
  }
  if (!base.replaceAll(FORK_GLYPH, '').trim()) {
    base = normalized
    count = 1
  }
  const match = base.match(/^(.*) \(fork(?: (\d{1,15}))?\)$/)
  const prevNum = match ? Number(match[2] ?? 1) : 0
  const suffix = match || count > 1 ? ` (fork ${prevNum + count})` : ' (fork)'
  const stem = match?.[1] ?? base
  const maxStem = Math.max(0, SESSION_TITLE_MAX_CODE_POINTS - suffix.length)
  return `${capSessionTitleCodePoints(stem, maxStem).trimEnd()}${suffix}`
}

/**
 * Official `IYo` / `WUs` (#1601 / #1686) — resolve the title for a forked
 * session: explicit title wins; otherwise format `parentTitle` with
 * `formatForkSessionTitle`; otherwise use `fallbackTitle` if provided.
 */
export function resolveForkSessionTitle(opts: {
  explicitTitle?: string
  parentTitle?: string
  fallbackTitle?: string
}): string | undefined {
  const explicit =
    opts.explicitTitle !== undefined
      ? sanitizeSessionTitle(opts.explicitTitle).replace(/\s+/g, ' ').trim()
      : ''
  if (explicit) return explicit
  if (opts.parentTitle !== undefined) {
    const formatted = formatForkSessionTitle(opts.parentTitle)
    if (formatted) return formatted
  }
  if (opts.fallbackTitle !== undefined) {
    const fallback = sanitizeSessionTitle(opts.fallbackTitle)
      .replace(/\s+/g, ' ')
      .trim()
    if (fallback) return fallback
  }
  return undefined
}

type GitSource = {
  type: 'git_repository'
  url: string
  revision?: string
}

type GitOutcome = {
  type: 'git_repository'
  git_info: { type: 'github'; repo: string; branches: string[] }
}

type SessionEvent = {
  type: 'event'
  data: SDKMessage
}

export async function createBridgeSession(params: {
  environmentId: string
  title?: string
  /** Optional parent session title when creating a forked bridge session (#1601 / #1686). */
  forkFromTitle?: string
  events: SessionEvent[]
  gitRepoUrl: string | null
  branch: string
  signal: AbortSignal
  baseUrl?: string
  getAccessToken?: () => string | undefined
  permissionMode?: string
}): Promise<string | null> {
  const { getClaudeAIOAuthTokens } = await import('../utils/auth.js')
  const { getOrganizationUUID } = await import('../services/oauth/client.js')
  const { getOauthConfig } = await import('../constants/oauth.js')
  const { getOAuthHeaders } = await import('../utils/teleport/api.js')
  const { parseGitHubRepository } = await import('../utils/detectRepository.js')
  const { getDefaultBranch } = await import('../utils/git.js')
  const { getMainLoopModel } = await import('../utils/model/model.js')
  const { default: axios } = await import('axios')
  const { isSelfHostedBridge } = await import('./bridgeConfig.js')

  const accessToken =
    params.getAccessToken?.() ?? getClaudeAIOAuthTokens()?.accessToken
  if (!accessToken) {
    logForDebugging('[bridge] No access token for session creation')
    return null
  }

  const orgUUID = isSelfHostedBridge()
    ? 'self-hosted'
    : await getOrganizationUUID()
  if (!orgUUID) {
    logForDebugging('[bridge] No org UUID for session creation')
    return null
  }

  let gitSource: GitSource | null = null
  let gitOutcome: GitOutcome | null = null
  const branch = params.branch === 'HEAD' ? '' : params.branch

  if (params.gitRepoUrl) {
    const { parseGitRemote } = await import('../utils/detectRepository.js')
    const parsed = parseGitRemote(params.gitRepoUrl)
    if (parsed) {
      const { host, owner, name } = parsed
      const revision = branch || (await getDefaultBranch()) || undefined
      gitSource = {
        type: 'git_repository',
        url: `https://${host}/${owner}/${name}`,
        revision,
      }
      gitOutcome = {
        type: 'git_repository',
        git_info: {
          type: 'github',
          repo: `${owner}/${name}`,
          branches: [`claude/${branch || 'task'}`],
        },
      }
    } else {
      const ownerRepo = parseGitHubRepository(params.gitRepoUrl)
      if (ownerRepo) {
        const [owner, name] = ownerRepo.split('/')
        if (owner && name) {
          const revision = branch || (await getDefaultBranch()) || undefined
          gitSource = {
            type: 'git_repository',
            url: `https://github.com/${owner}/${name}`,
            revision,
          }
          gitOutcome = {
            type: 'git_repository',
            git_info: {
              type: 'github',
              repo: `${owner}/${name}`,
              branches: [`claude/${branch || 'task'}`],
            },
          }
        }
      }
    }
  }

  const resolvedTitle =
    params.forkFromTitle !== undefined
      ? resolveForkSessionTitle({
          explicitTitle: params.title,
          parentTitle: params.forkFromTitle,
        })
      : params.title

  const requestBody = {
    ...(resolvedTitle !== undefined && { title: resolvedTitle }),
    events: params.events,
    session_context: {
      sources: gitSource ? [gitSource] : [],
      outcomes: gitOutcome ? [gitOutcome] : [],
      model: getMainLoopModel(),
    },
    environment_id: params.environmentId,
    source: 'remote-control',
    ...(params.permissionMode && { permission_mode: params.permissionMode }),
  }

  const headers = {
    ...getOAuthHeaders(accessToken),
    'anthropic-beta': 'ccr-byoc-2025-07-29',
    'x-organization-uuid': orgUUID,
  }

  const url = `${params.baseUrl ?? getOauthConfig().BASE_API_URL}/v1/sessions`
  let response
  try {
    response = await axios.post(url, requestBody, {
      headers,
      timeout: 15_000,
      maxRedirects: 0,
      ...(url.startsWith('https:') && {
        transport: createTlsHandshakeTimeoutTransport(15_000),
      }),
      signal: params.signal,
      validateStatus: s => s < 500,
    })
  } catch (err: unknown) {
    logForDebugging(
      `[bridge] Session creation request failed: ${errorMessage(err)}`,
    )
    return null
  }
  const isSuccess = response.status === 200 || response.status === 201

  if (!isSuccess) {
    const detail = extractErrorDetail(response.data)
    logForDebugging(
      `[bridge] Session creation failed with status ${response.status}${detail ? `: ${detail}` : ''}`,
    )
    return null
  }

  const sessionData: unknown = response.data
  if (
    !sessionData ||
    typeof sessionData !== 'object' ||
    !('id' in sessionData) ||
    typeof sessionData.id !== 'string'
  ) {
    logForDebugging('[bridge] No session ID in response')
    return null
  }

  return sessionData.id
}

export type BridgeSessionInfo = {
  environment_id?: string
  title?: string
  /** densable XBo / #28 placeholder sweep — untouched iff equal to updated_at. */
  created_at?: string
  updated_at?: string
  /**
   * densable session origin tags (`kLe`/`abr` / `t3e`). Present when the
   * sessions API returns a `tags` array (rc-child / hearth-rc-child / …).
   */
  tags?: string[]
}

export async function getBridgeSession(
  sessionId: string,
  opts?: { baseUrl?: string; getAccessToken?: () => string | undefined },
): Promise<BridgeSessionInfo | null> {
  const result = await getBridgeSessionWithNotFound(sessionId, opts)
  return result.session
}

/**
 * densable XBo — GET /v1/sessions/{id} with notFound for 404.
 * Used by #28 placeholder sweep (RLb) to decide archive vs drop-map-only.
 */
export async function getBridgeSessionWithNotFound(
  sessionId: string,
  opts?: { baseUrl?: string; getAccessToken?: () => string | undefined },
): Promise<{ session: BridgeSessionInfo | null; notFound: boolean }> {
  const { getClaudeAIOAuthTokens } = await import('../utils/auth.js')
  const { getOrganizationUUID } = await import('../services/oauth/client.js')
  const { getOauthConfig } = await import('../constants/oauth.js')
  const { getOAuthHeaders } = await import('../utils/teleport/api.js')
  const { default: axios } = await import('axios')
  const { isSelfHostedBridge } = await import('./bridgeConfig.js')

  const accessToken =
    opts?.getAccessToken?.() ?? getClaudeAIOAuthTokens()?.accessToken
  if (!accessToken) {
    logForDebugging('[bridge] No access token for session fetch')
    return { session: null, notFound: false }
  }

  const orgUUID = isSelfHostedBridge()
    ? 'self-hosted'
    : await getOrganizationUUID()
  if (!orgUUID) {
    logForDebugging('[bridge] No org UUID for session fetch')
    return { session: null, notFound: false }
  }

  const headers = {
    ...getOAuthHeaders(accessToken),
    'anthropic-beta': 'ccr-byoc-2025-07-29',
    'x-organization-uuid': orgUUID,
  }

  // densable uses getCodeSession with useV2 gate; compat path matches archive.
  const compatId = validateBridgeId(
    toCompatSessionId(sessionId) || sessionId,
    'sessionId',
  )
  const url = `${opts?.baseUrl ?? getOauthConfig().BASE_API_URL}/v1/sessions/${compatId}`
  logForDebugging(`[bridge] Fetching session ${compatId}`)

  let response
  try {
    response = await axios.get<BridgeSessionInfo>(url, {
      headers,
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    })
  } catch (err: unknown) {
    logForDebugging(
      `[bridge] Session fetch request failed: ${errorMessage(err)}`,
    )
    return { session: null, notFound: false }
  }

  if (response.status === 404) {
    return { session: null, notFound: true }
  }

  if (response.status !== 200) {
    const detail = extractErrorDetail(response.data)
    logForDebugging(
      `[bridge] Session fetch failed with status ${response.status}${detail ? `: ${detail}` : ''}`,
    )
    return { session: null, notFound: false }
  }

  // densable abr — only keep a real tags array; drop malformed payloads.
  const raw = response.data ?? {}
  const session: BridgeSessionInfo = { ...raw }
  if (Array.isArray(raw.tags)) {
    session.tags = raw.tags.filter((t): t is string => typeof t === 'string')
  } else {
    delete session.tags
  }
  return { session, notFound: false }
}

export async function archiveBridgeSession(
  sessionId: string,
  opts?: {
    baseUrl?: string
    getAccessToken?: () => string | undefined
    timeoutMs?: number
  },
): Promise<boolean> {
  const { getClaudeAIOAuthTokens } = await import('../utils/auth.js')
  const { getOrganizationUUID } = await import('../services/oauth/client.js')
  const { getOauthConfig } = await import('../constants/oauth.js')
  const { getOAuthHeaders } = await import('../utils/teleport/api.js')
  const { default: axios } = await import('axios')
  const { isSelfHostedBridge } = await import('./bridgeConfig.js')

  const accessToken =
    opts?.getAccessToken?.() ?? getClaudeAIOAuthTokens()?.accessToken
  if (!accessToken) {
    logForDebugging('[bridge] No access token for session archive')
    return false
  }

  const orgUUID = isSelfHostedBridge()
    ? 'self-hosted'
    : await getOrganizationUUID()
  if (!orgUUID) {
    logForDebugging('[bridge] No org UUID for session archive')
    return false
  }

  const headers = {
    ...getOAuthHeaders(accessToken),
    'anthropic-beta': 'ccr-byoc-2025-07-29',
    'x-organization-uuid': orgUUID,
  }

  const compatId = validateBridgeId(toCompatSessionId(sessionId), 'sessionId')
  const url = `${opts?.baseUrl ?? getOauthConfig().BASE_API_URL}/v1/sessions/${compatId}/archive`
  try {
    const response = await axios.post(
      url,
      {},
      {
        headers,
        timeout: opts?.timeoutMs ?? 10_000,
        maxRedirects: 0,
        validateStatus: s => s < 500,
      },
    )
    return response.status === 200 || response.status === 204
  } catch (err: unknown) {
    logForDebugging(
      `[bridge] Session archive request failed: ${errorMessage(err)}`,
    )
    return false
  }
}

export async function updateBridgeSessionTitle(
  sessionId: string,
  title: string,
  opts?: {
    baseUrl?: string
    getAccessToken?: () => string | undefined
    timeoutMs?: number
  },
): Promise<boolean> {
  const { getClaudeAIOAuthTokens } = await import('../utils/auth.js')
  const { getOrganizationUUID } = await import('../services/oauth/client.js')
  const { getOauthConfig } = await import('../constants/oauth.js')
  const { getOAuthHeaders } = await import('../utils/teleport/api.js')
  const { default: axios } = await import('axios')
  const { isSelfHostedBridge } = await import('./bridgeConfig.js')

  const accessToken =
    opts?.getAccessToken?.() ?? getClaudeAIOAuthTokens()?.accessToken
  if (!accessToken) {
    logForDebugging('[bridge] No access token for session title update')
    return false
  }

  const orgUUID = isSelfHostedBridge()
    ? 'self-hosted'
    : await getOrganizationUUID()
  if (!orgUUID) {
    logForDebugging('[bridge] No org UUID for session title update')
    return false
  }

  const headers = {
    ...getOAuthHeaders(accessToken),
    'anthropic-beta': 'ccr-byoc-2025-07-29',
    'x-organization-uuid': orgUUID,
  }

  const compatId = validateBridgeId(toCompatSessionId(sessionId), 'sessionId')
  const url = `${opts?.baseUrl ?? getOauthConfig().BASE_API_URL}/v1/sessions/${compatId}`
  try {
    const response = await axios.patch(
      url,
      { title },
      {
        headers,
        timeout: opts?.timeoutMs ?? 10_000,
        maxRedirects: 0,
        validateStatus: s => s < 500,
      },
    )
    return response.status === 200
  } catch (err: unknown) {
    logForDebugging(
      `[bridge] Session title update failed: ${errorMessage(err)}`,
    )
    return false
  }
}
