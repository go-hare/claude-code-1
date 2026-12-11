import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios'
import { randomUUID } from 'crypto'
import { extractBridge403Resource } from 'src/bridge/codeSessionApi.js'
import { extractErrorDetail } from 'src/bridge/debugUtils.js'
import {
  getTrustedDeviceToken,
  isTrustedDeviceGateEnabled,
  recoverTrustedDeviceTokenAfterUntrusted,
} from 'src/bridge/trustedDevice.js'
import { getOauthConfig } from 'src/constants/oauth.js'
import { isViolinWoodEnabled } from '../violinWoodCore.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getOrganizationUUID } from 'src/services/oauth/client.js'
import z from 'zod/v4'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
} from '../auth.js'
import { getOAuthTokenFromFileDescriptor } from '../authFileDescriptor.js'
import { validateBridgeId } from '../bridgeId.js'
import { getGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { parseGitHubRepository } from '../detectRepository.js'
import { isEnvTruthy } from '../envUtils.js'
import { errorMessage, TeleportOperationError, toError } from '../errors.js'
import { lazySchema } from '../lazySchema.js'
import { logError } from '../log.js'
import { getAPIProvider } from '../model/providers.js'
import { sleep } from '../sleep.js'
import { jsonStringify } from '../slowOperations.js'
import {
  deriveSessionStartupFailure,
  type SessionStartupFailureSource,
} from './startupFailure.js'

// Retry configuration for teleport API requests
const TELEPORT_RETRY_DELAYS = [2000, 4000, 8000, 16000] // 4 retries with exponential backoff
const MAX_TELEPORT_RETRIES = TELEPORT_RETRY_DELAYS.length

export const CCR_BYOC_BETA = 'ccr-byoc-2025-07-29'

/**
 * Checks if an axios error is a transient network error that should be retried
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false
  }

  // Retry on network errors (no response received)
  if (!error.response) {
    return true
  }

  // Retry on server errors (5xx)
  if (error.response.status >= 500) {
    return true
  }

  // Don't retry on client errors (4xx) - they're not transient
  return false
}

/**
 * Makes an axios GET request with automatic retry for transient network errors
 * Uses exponential backoff: 2s, 4s, 8s, 16s (4 retries = 5 total attempts)
 */
export async function axiosGetWithRetry<T>(
  url: string,
  config?: AxiosRequestConfig,
): Promise<AxiosResponse<T>> {
  let lastError: unknown

  for (let attempt = 0; attempt <= MAX_TELEPORT_RETRIES; attempt++) {
    try {
      return await axios.get<T>(url, { maxRedirects: 0, ...config })
    } catch (error) {
      lastError = error

      // Don't retry if this isn't a transient error
      if (!isTransientNetworkError(error)) {
        throw error
      }

      // Don't retry if we've exhausted all retries
      if (attempt >= MAX_TELEPORT_RETRIES) {
        logForDebugging(
          `Teleport request failed after ${attempt + 1} attempts: ${errorMessage(error)}`,
        )
        throw error
      }

      const delay = TELEPORT_RETRY_DELAYS[attempt] ?? 2000
      logForDebugging(
        `Teleport request failed (attempt ${attempt + 1}/${MAX_TELEPORT_RETRIES + 1}), retrying in ${delay}ms: ${errorMessage(error)}`,
      )
      await sleep(delay)
    }
  }

  throw lastError
}

// Types matching the actual Sessions API response from api/schemas/sessions/sessions.py
export type SessionStatus = 'requires_action' | 'running' | 'idle' | 'archived'

export type GitSource = {
  type: 'git_repository'
  url: string
  revision?: string | null
  allow_unrestricted_git_push?: boolean
}

export type KnowledgeBaseSource = {
  type: 'knowledge_base'
  knowledge_base_id: string
}

export type SessionContextSource = GitSource | KnowledgeBaseSource

// Outcome types from api/schemas/sandbox.py
export type OutcomeGitInfo = {
  type: 'github'
  repo: string
  branches: string[]
}

export type GitRepositoryOutcome = {
  type: 'git_repository'
  git_info: OutcomeGitInfo
}

export type Outcome = GitRepositoryOutcome

export type SessionContext = {
  sources: SessionContextSource[]
  cwd: string
  outcomes: Outcome[] | null
  custom_system_prompt: string | null
  append_system_prompt: string | null
  model: string | null
  tags?: unknown
  // Seed filesystem with a git bundle on Files API
  seed_bundle_file_id?: string
  github_pr?: { owner: string; repo: string; number: number }
  reuse_outcome_branches?: boolean
}

export type SessionResource = {
  type: 'session'
  id: string
  title: string | null
  session_status: SessionStatus
  environment_id: string
  /** Official 2.1.337 (#351): `'bridge'` for Remote Control sessions. */
  environment_kind?: string | null
  created_at: string
  updated_at: string
  session_context: SessionContext
  /** densable Q_r `startup_failure` — j8(last_init_error) or provision failed. */
  startup_failure?: string
  /** densable Yo/EXn `bound_device_uuid` — kXn attach binding. */
  bound_device_uuid?: string
  /** densable Ztr @200266163 — `S(session.tags)`. */
  tags?: string[]
}

export type ListSessionsResponse = {
  data: SessionResource[]
  has_more: boolean
  first_id: string | null
  last_id: string | null
}

export const CodeSessionSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    status: z.enum([
      'idle',
      'working',
      'waiting',
      'completed',
      'archived',
      'cancelled',
      'rejected',
    ]),
    repo: z
      .object({
        name: z.string(),
        owner: z.object({
          login: z.string(),
        }),
        default_branch: z.string().optional(),
      })
      .nullable(),
    turns: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
  }),
)

// Export the inferred type from the Zod schema
export type CodeSession = z.infer<ReturnType<typeof CodeSessionSchema>>

/**
 * L2 fix (codecov-100 audit #12): predicate for "was the workspace API key
 * explicitly cleared" vs "was it never set". Treats workspaceApiKey
 * present-but-falsy (null, '', whitespace) as cleared, and absent
 * (undefined, missing field) as never-set. The TypeScript type is
 * `string | undefined` but the JSON file can legally hold null if a user
 * manually edited it, so we handle null defensively via runtime check.
 *
 * Other types (number, boolean, object, etc.) conservatively fall through
 * to "not cleared" — the underlying state is corrupt, and the standard
 * "required" message is less misleading than claiming the user cleared a
 * value they never set.
 *
 * Exported so unit tests can pin the predicate directly without needing
 * to bypass the process-wide mock.module() registrations on
 * `src/utils/teleport/api.js` from sibling test files.
 */
export function isWorkspaceKeyCleared(rawValue: unknown): boolean {
  return (
    rawValue === null ||
    (typeof rawValue === 'string' && rawValue.trim() === '')
  )
}

/**
 * Validates and prepares for workspace API key requests (agents, vaults, memory_stores, skills).
 *
 * Reads the workspace API key from two sources in priority order:
 *   1. ANTHROPIC_API_KEY environment variable (takes precedence)
 *   2. workspaceApiKey field in ~/.claude.json (set via /login UI, no restart needed)
 *
 * Validates the sk-ant-api03-* prefix and returns the key for use in `x-api-key` headers.
 * Configuration errors (missing or wrong-prefix key) are surfaced as thrown errors so
 * callers can convert them to 501.
 *
 * @throws {Error} when no workspace key is found in env or settings, or the key does not
 *                 start with sk-ant-api03-
 */
export async function prepareWorkspaceApiRequest(): Promise<{
  apiKey: string
}> {
  // Dual-source: env var takes precedence, then settings (saved via /login UI)
  const config = getGlobalConfig()
  const apiKey =
    process.env['ANTHROPIC_API_KEY']?.trim() || config.workspaceApiKey?.trim()

  if (!apiKey) {
    // L2 fix (codecov-100 audit #12): when the user previously had a
    // workspace key and explicitly cleared it (set to null/empty), the
    // generic "required" error doesn't tell them what changed. Detect
    // the cleared-vs-never-set distinction so the prompt is actionable.
    const rawValue = (config as { workspaceApiKey?: string | null })
      .workspaceApiKey
    const wasCleared = isWorkspaceKeyCleared(rawValue)
    const preface = wasCleared
      ? 'Your workspace API key was cleared. '
      : 'A workspace API key (sk-ant-api03-*) is required to use workspace endpoints ' +
        '(/v1/agents, /v1/vaults, /v1/memory_stores, /v1/skills). '
    throw new Error(
      preface +
        'Press W in /login to save your key directly (no restart needed), or ' +
        'set ANTHROPIC_API_KEY=<key> and restart. ' +
        'Obtain a key from https://console.anthropic.com/settings/keys. ' +
        'Subscription OAuth (claude.ai login) cannot reach these endpoints.',
    )
  }
  if (!apiKey.startsWith('sk-ant-api03-')) {
    // D5: expose at most first 4 chars to avoid leaking high-entropy secret bits into error logs/reports
    throw new Error(
      `Workspace API key must start with sk-ant-api03-, got prefix "${apiKey.slice(0, 4)}...". ` +
        'Obtain a workspace API key from https://console.anthropic.com/settings/keys. ' +
        'Press W in /login to save your key, or set ANTHROPIC_API_KEY.',
    )
  }
  return { apiKey }
}

/**
 * densable tP() — anthropic-client-platform header value from CLAUDE_CODE_ENTRYPOINT.
 */
export function getAnthropicClientPlatform(): string {
  switch (process.env.CLAUDE_CODE_ENTRYPOINT) {
    case 'claude-vscode':
      return 'claude_code_vscode'
    case 'remote':
    case 'remote_baku':
    case 'remote_cowork':
    case 'remote_desktop':
    case 'remote_mobile':
      return 'claude_code_remote'
    case 'claude-in-teams':
      return 'claude_code_remote'
    case 'sdk-cli':
    case 'sdk-ts':
    case 'sdk-py':
      return 'claude_code_sdk'
    case 'mcp':
      return 'claude_code_mcp'
    case 'claude-code-github-action':
      return 'claude_code_github_action'
    case 'local-agent':
      return 'claude_code_local_agent'
    case 'claude_in_slack':
      return 'claude_in_slack'
    case 'claude-in-slack':
      return 'claude-in-slack'
    case 'cli':
    default:
      return 'claude_code_cli'
  }
}

/**
 * densable o9t / getAccessTokenWithCcrFallback —
 * keychain OAuth first; when CLAUDE_CODE_REMOTE, fall back to
 * CLAUDE_CODE_OAUTH_TOKEN env or FD/well-known file token.
 */
export function getAccessTokenWithCcrFallback(): string | undefined {
  const fromKeychain = getClaudeAIOAuthTokens()?.accessToken
  if (fromKeychain) return fromKeychain
  if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    return (
      process.env.CLAUDE_CODE_OAUTH_TOKEN ||
      getOAuthTokenFromFileDescriptor() ||
      undefined
    )
  }
  return undefined
}

/**
 * OAuth access token + org UUID for Anthropic first-party APIs.
 *
 * densable J7 also gates `ou()` (first-party only), but that J7 is the
 * **teleport/code-sessions** helper. Locally this function is shared by
 * non-session callers (usageCredits, referral, adminRequests, schedule, …),
 * so the first-party gate stays on session APIs (fetchSession / poll / send /
 * list / archive / interrupt) — not here.
 */
/**
 * Official 2.1.341 (#226): Extract a Claude Code session ID (`session_...`,
 * `cse_...`, or UUID) from either a raw session ID or a full claude.ai session
 * link such as `https://claude.ai/code/session_01ABC...`.
 */
export function extractTeleportSessionId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Match full URLs like https://claude.ai/code/session_01... or /sessions/...
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const segments = parsed.pathname
        .split('/')
        .map(s => s.trim())
        .filter(Boolean)
      const last = segments.at(-1)
      if (last) {
        return decodeURIComponent(last)
      }
    } catch {
      // Fall through to regex extraction
    }
  }
  const urlMatch = trimmed.match(
    /(?:claude\.ai\/(?:code|sessions?)\/|\/sessions?\/)((?:session_|cse_)[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f-]{27,})/i,
  )
  if (urlMatch?.[1]) {
    return urlMatch[1]
  }
  return trimmed
}

export async function prepareApiRequest(): Promise<{
  accessToken: string
  orgUUID: string
}> {
  // Official 2.1.341 (#226): reuse valid cached OAuth credentials without
  // forcing unnecessary re-login when cached tokens are still valid.
  const cached = getClaudeAIOAuthTokens()
  const hasValidCachedToken =
    typeof cached?.accessToken === 'string' &&
    cached.accessToken.length > 0 &&
    (cached.expiresAt === undefined || Date.now() + 60_000 < cached.expiresAt)
  if (!hasValidCachedToken) {
    try {
      await checkAndRefreshOAuthTokenIfNeeded()
    } catch (refreshErr) {
      if (!cached?.accessToken) {
        throw refreshErr
      }
    }
  }
  const accessToken =
    getClaudeAIOAuthTokens()?.accessToken ?? cached?.accessToken
  if (accessToken === undefined) {
    throw new Error(
      'Claude Code web sessions require authentication with a Claude.ai account. API key authentication is not sufficient. Please run /login to authenticate, or check your authentication status with /status.',
    )
  }

  const orgUUID = await getOrganizationUUID()
  if (!orgUUID) {
    throw new Error('Unable to get organization UUID')
  }

  return { accessToken, orgUUID }
}

/**
 * densable zLc / ccrSessionToResource — map code-session API shape → SessionResource.
 */
export function ccrSessionToResource(
  raw: {
    id: string
    title?: string | null
    status?: string
    worker_status?: string | null
    environment_id?: string
    environment_kind?: string | null
    created_at: string
    updated_at?: string
    last_event_at?: string
    bound_device_uuid?: string
    config?: {
      sources?: SessionContextSource[]
      outcomes?: Outcome[] | null
      model?: string | null
    }
    external_metadata?: SessionStartupFailureSource['external_metadata']
  },
  opts?: { serverNow?: number },
): SessionResource {
  const sessionStatus =
    raw.status === 'archived'
      ? 'archived'
      : ((raw.worker_status ?? 'idle') as SessionStatus)
  return {
    type: 'session',
    id: raw.id,
    title: raw.title || null,
    session_status: sessionStatus,
    environment_id: raw.environment_id ?? '',
    created_at: raw.created_at,
    updated_at:
      'updated_at' in raw && raw.updated_at
        ? raw.updated_at
        : (raw.last_event_at ?? raw.created_at),
    session_context: {
      sources: raw.config?.sources ?? [],
      outcomes: raw.config?.outcomes ?? null,
      model: raw.config?.model ?? null,
      cwd: '',
      custom_system_prompt: null,
      append_system_prompt: null,
    },
    startup_failure: deriveSessionStartupFailure(
      {
        environment_kind: raw.environment_kind,
        worker_status: raw.worker_status,
        status: raw.status,
        external_metadata: raw.external_metadata,
      },
      opts?.serverNow ?? Date.now(),
    ),
    ...(raw.bound_device_uuid && { bound_device_uuid: raw.bound_device_uuid }),
    ...(raw.environment_kind !== undefined && {
      environment_kind: raw.environment_kind,
    }),
  }
}

/**
 * densable $Ni — list sessions via GET /v1/code/sessions (OAuth headers only).
 */
export async function fetchCodeSessionsFromSessionsAPI(): Promise<
  CodeSession[]
> {
  // densable J7 first-party gate (session list only)
  if (getAPIProvider() !== 'firstParty') {
    throw new Error(
      'Cloud sessions are only available on the first-party Anthropic API provider.',
    )
  }
  const { accessToken } = await prepareApiRequest()

  const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions`

  try {
    // densable: headers Px(token) only — no beta / org uuid on code/sessions list
    const headers = getOAuthHeaders(accessToken)

    type CodeListItem = {
      id: string
      title?: string | null
      status?: string
      worker_status?: string | null
      created_at: string
      last_event_at?: string
      config?: {
        sources?: Array<{
          type: string
          url?: string
          revision?: string | null
        }>
      }
    }
    type CodeListResponse = { data: CodeListItem[] }

    const response = await axiosGetWithRetry<CodeListResponse>(url, {
      headers,
    })

    if (response.status !== 200) {
      throw new Error(`Failed to fetch code sessions: ${response.statusText}`)
    }

    const sessions: CodeSession[] = (response.data.data ?? []).map(session => {
      const gitSource = session.config?.sources?.find(
        (
          source,
        ): source is {
          type: 'git_repository'
          url?: string
          revision?: string | null
        } => source.type === 'git_repository',
      )

      let repo: CodeSession['repo'] = null
      if (gitSource?.url) {
        const repoPath = parseGitHubRepository(gitSource.url)
        if (repoPath) {
          const [owner, name] = repoPath.split('/')
          if (owner && name) {
            repo = {
              name,
              owner: { login: owner },
              default_branch: gitSource.revision || undefined,
            }
          }
        }
      }

      return {
        id: session.id,
        title: session.title || 'Untitled',
        description: '',
        // densable: status==="archived"?"archived":worker_status??"idle"
        status: (session.status === 'archived'
          ? 'archived'
          : (session.worker_status ?? 'idle')) as CodeSession['status'],
        repo,
        turns: [],
        created_at: session.created_at,
        updated_at: session.last_event_at ?? session.created_at,
      }
    })

    return sessions
  } catch (error) {
    const err = toError(error)
    if (isTransientNetworkError(error)) {
      logForDebugging(`Failed to fetch code sessions: ${err.message}`, {
        level: 'error',
      })
    } else {
      logError(err)
    }
    throw error
  }
}

/**
 * densable Px getOAuthHeaders — Authorization + Content-Type + anthropic-version
 * + anthropic-client-platform. No beta / org uuid (those are call-site specific).
 */
export function getOAuthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-client-platform': getAnthropicClientPlatform(),
  }
}

/**
 * Official 2.1.337 (#351, `chunk-872997pb.js`):
 * Exact user-facing error when teleporting an empty Remote Control (`bridge`) session.
 */
export const EMPTY_BRIDGE_TELEPORT_ERROR =
  "Can't teleport this Remote Control session because there's nothing to copy from the cloud. Continue it on the computer that runs it, or in the Claude app."

/**
 * Official 2.1.337 (#351): reject teleporting an empty Remote Control session
 * instead of opening a blank local session.
 */
export function assertNonEmptyBridgeTeleport(
  environmentKind: string | null | undefined,
  logLength: number,
): void {
  if (environmentKind === 'bridge' && logLength === 0) {
    throw new TeleportOperationError(
      EMPTY_BRIDGE_TELEPORT_ERROR,
      EMPTY_BRIDGE_TELEPORT_ERROR,
    )
  }
}

/**
 * densable l3e fetchSession — GET /v1/code/sessions/{id}, first-party only.
 * Optional accessToken avoids a second prepareApiRequest when caller already has one.
 */
export async function fetchSession(
  rawSessionId: string,
  opts?: { accessToken?: string },
): Promise<SessionResource> {
  if (getAPIProvider() !== 'firstParty') {
    throw new TeleportOperationError(
      'Cloud sessions are only available on the first-party Anthropic API provider.',
      'Cloud sessions are only available on the first-party Anthropic API provider.',
    )
  }
  // Official 2.1.341 (#226): accept full https://claude.ai/code/session_... links.
  const sessionId = extractTeleportSessionId(rawSessionId)
  validateBridgeId(sessionId, 'sessionId')
  const accessToken =
    opts?.accessToken ?? (await prepareApiRequest()).accessToken

  const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}`
  const headers = getOAuthHeaders(accessToken)

  const response = await axios.get<{
    response_shape?: Parameters<typeof ccrSessionToResource>[0]
    session?: Parameters<typeof ccrSessionToResource>[0]
    error?: { message?: string }
  }>(url, {
    headers,
    timeout: 15000,
    maxRedirects: 0,
    validateStatus: status => status < 500,
  })

  if (response.status !== 200) {
    const apiMessage = response.data?.error?.message

    if (response.status === 404) {
      const a = `Session not found: ${sessionId}`
      throw new TeleportOperationError(a, a)
    }

    if (response.status === 401) {
      throw new TeleportOperationError(
        'Session expired. Please run /login to sign in again.',
        'Session expired. Please run /login to sign in again.',
      )
    }

    if (
      response.status === 400 &&
      typeof apiMessage === 'string' &&
      apiMessage.startsWith('invalid session ID')
    ) {
      throw new TeleportOperationError(apiMessage, apiMessage)
    }

    throw new Error(
      apiMessage ||
        `Failed to fetch session: ${response.status} ${response.statusText}`,
    )
  }

  // densable: response_shape ?? session
  const raw = response.data.response_shape ?? response.data.session
  if (!raw?.id) {
    throw new Error(`Session not found: ${sessionId}`)
  }
  // densable A2: Date header → Q_r serverNow
  const serverNow = Date.parse(String(response.headers?.date ?? ''))
  return ccrSessionToResource(raw, {
    serverNow: Number.isFinite(serverNow) ? serverNow : undefined,
  })
}

/**
 * Extracts the first branch name from a session's git repository outcomes
 * densable oqn
 */
export function getBranchFromSession(
  session: SessionResource,
): string | undefined {
  const gitOutcome = session.session_context.outcomes?.find(
    (outcome): outcome is GitRepositoryOutcome =>
      outcome.type === 'git_repository',
  )
  return gitOutcome?.git_info?.branches[0]
}

/**
 * Content for a remote session message.
 * Accepts a plain string or an array of content blocks (text, image, etc.)
 * following the Anthropic API messages spec.
 */
export type RemoteMessageContent =
  | string
  | Array<{ type: string; [key: string]: unknown }>

/** densable KLc / $Ur result shape */
export type SendRemoteEventResult = { ok: true } | { ok: false; reason: string }

/**
 * densable KLc — POST /v1/code/sessions/{id}/events with payload-wrapped event.
 * first-party only. Returns {ok, reason?}.
 */
export async function sendPayloadToRemoteSession(
  sessionId: string,
  payload: Record<string, unknown>,
  logPrefix: string,
): Promise<SendRemoteEventResult> {
  if (getAPIProvider() !== 'firstParty') {
    return {
      ok: false,
      reason:
        'Cloud sessions are only available on the first-party Anthropic API provider.',
    }
  }
  try {
    validateBridgeId(sessionId, 'sessionId')
    const { accessToken } = await prepareApiRequest()
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/events`
    const headers = getOAuthHeaders(accessToken)
    logForDebugging(`${logPrefix} Sending event to session ${sessionId}`)
    const response = await axios.post(
      url,
      { events: [{ payload }] },
      {
        headers,
        validateStatus: status => status < 500,
        timeout: 30000,
        maxRedirects: 0,
      },
    )
    if (response.status === 200 || response.status === 201) {
      logForDebugging(
        `${logPrefix} Successfully sent event to session ${sessionId}`,
      )
      return { ok: true }
    }
    logForDebugging(
      `${logPrefix} Failed with status ${response.status}: ${jsonStringify(response.data)}`,
    )
    const apiMessage = (
      response.data as { error?: { message?: string } } | undefined
    )?.error?.message
    return {
      ok: false,
      reason:
        typeof apiMessage === 'string'
          ? `${apiMessage} (HTTP ${response.status})`
          : `HTTP ${response.status}`,
    }
  } catch (error) {
    logForDebugging(`${logPrefix} Error: ${errorMessage(error)}`)
    return { ok: false, reason: errorMessage(error) }
  }
}

/**
 * densable $Ur sendEventToRemoteSession — user message via KLc payload path.
 */
export async function sendEventToRemoteSession(
  sessionId: string,
  messageContent: RemoteMessageContent,
  opts?: { uuid?: string },
): Promise<SendRemoteEventResult> {
  return sendPayloadToRemoteSession(
    sessionId,
    {
      uuid: opts?.uuid ?? randomUUID(),
      session_id: sessionId,
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: messageContent,
      },
    },
    '[sendEventToRemoteSession]',
  )
}

/**
 * densable FNi sendBashCommandToRemoteSession.
 */
export async function sendBashCommandToRemoteSession(
  sessionId: string,
  command: { command: string; cwd?: string },
  opts?: { uuid?: string },
): Promise<SendRemoteEventResult> {
  return sendPayloadToRemoteSession(
    sessionId,
    {
      uuid: opts?.uuid ?? randomUUID(),
      session_id: sessionId,
      type: 'bash_command',
      command: command.command,
      ...(command.cwd !== undefined && { cwd: command.cwd }),
    },
    '[sendBashCommandToRemoteSession]',
  )
}

/**
 * densable UNi updateSessionTitle — PUT /v1/code/sessions/{id} (not PATCH /v1/sessions).
 */
export async function updateSessionTitle(
  sessionId: string,
  title: string,
): Promise<boolean> {
  try {
    // densable UNi uses J7 (first-party); soft-fail boolean like densable
    if (getAPIProvider() !== 'firstParty') return false
    validateBridgeId(sessionId, 'sessionId')
    const { accessToken } = await prepareApiRequest()

    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}`
    const headers = getOAuthHeaders(accessToken)

    logForDebugging(
      `[updateSessionTitle] Updating title for session ${sessionId}: "${title}"`,
    )
    const response = await axios.put(
      url,
      { title },
      {
        headers,
        timeout: 15000,
        maxRedirects: 0,
        validateStatus: status => status < 500,
      },
    )

    if (response.status === 200) {
      logForDebugging(
        `[updateSessionTitle] Successfully updated title for session ${sessionId}`,
      )
      return true
    }

    logForDebugging(
      `[updateSessionTitle] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
    )
    return false
  } catch (error) {
    logForDebugging(`[updateSessionTitle] Error: ${errorMessage(error)}`)
    return false
  }
}

/**
 * densable BNi markSessionRead — POST /v1/code/sessions/{id}/mark_read
 */
export async function markSessionRead(
  sessionId: string,
  eventId?: string,
): Promise<void> {
  try {
    if (getAPIProvider() !== 'firstParty') return
    validateBridgeId(sessionId, 'sessionId')
    const { accessToken } = await prepareApiRequest()
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/mark_read`
    const response = await axios.post(
      url,
      eventId ? { event_id: eventId } : {},
      {
        headers: getOAuthHeaders(accessToken),
        timeout: 10_000,
        maxRedirects: 0,
        validateStatus: s => s < 500,
      },
    )
    if (response.status !== 200) {
      logForDebugging(
        `[markSessionRead] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
      )
    }
  } catch (error) {
    logForDebugging(`[markSessionRead] Error: ${errorMessage(error)}`)
  }
}

/**
 * densable FUr reportClientPresence — POST /v1/code/sessions/{id}/client/presence
 * Returns refresh_after_seconds or null.
 */
export async function reportClientPresence(
  sessionId: string,
  clientId: string,
  clear = false,
): Promise<number | null> {
  try {
    if (getAPIProvider() !== 'firstParty') return null
    validateBridgeId(sessionId, 'sessionId')
    const { accessToken } = await prepareApiRequest()
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/client/presence`
    const response = await axios.post(
      url,
      { client_id: clientId, clear },
      {
        headers: getOAuthHeaders(accessToken),
        timeout: 10_000,
        maxRedirects: 0,
        validateStatus: s => s < 500,
      },
    )
    if (response.status !== 200) {
      logForDebugging(
        `[reportClientPresence] Failed with status ${response.status}: ${jsonStringify(response.data)}`,
      )
      return null
    }
    const refresh = (response.data as { refresh_after_seconds?: number })
      ?.refresh_after_seconds
    return refresh ?? null
  } catch (error) {
    logForDebugging(`[reportClientPresence] Error: ${errorMessage(error)}`)
    return null
  }
}

/** densable `Ve` — header name only; token comes from existing `getTrustedDeviceToken`. */
export const TRUSTED_DEVICE_TOKEN_HEADER = 'X-Trusted-Device-Token'

/** densable `nht` — default `/events` page size for hPe/pBe. */
export const LATEST_CLOUD_EVENTS_PAGE = 5

/**
 * densable `MWt`. 403 `untrusted_device` after optional device-token renew.
 * No Far/device-key store — wrap existing OAuth + trusted-device header host.
 */
export class UntrustedDeviceError extends Error {
  constructor(
    message = 'the service does not accept a trusted-device token from this computer',
  ) {
    super(message)
    this.name = 'UntrustedDeviceError'
  }
}

export type CloudEventsSession = {
  sessionUrl: string
  headers: Record<string, string>
  headersForRenewedDeviceToken?: (
    token: string,
  ) => Promise<Record<string, string>>
}

export type CloudSessionEventRow = {
  payload: unknown
  createdAt: unknown
  source: unknown
  sequenceNum: number | undefined
}

export type CloudSessionEventsPage = {
  events: CloudSessionEventRow[]
  firstId: string | null
  hasMore: boolean
  droppedRows: number
  newestSequenceNum: number | undefined
}

type CloudEventsHttpRow = {
  payload?: unknown
  created_at?: unknown
  source?: unknown
  sequence_num?: unknown
}

type CloudEventsHttpBody = {
  data?: CloudEventsHttpRow[]
  next_cursor?: string | null
}

/** densable `ESn`. */
function eventSequenceNum(
  row: CloudEventsHttpRow | undefined,
): number | undefined {
  const n =
    row?.sequence_num === undefined
      ? undefined
      : parseInt(String(row.sequence_num), 10)
  return n !== undefined && !Number.isNaN(n) ? n : undefined
}

/** densable `O5e` / `DV` — OAuth headers plus existing trusted-device token. */
async function oauthHeadersWithTrustedDevice(
  accessToken: string,
): Promise<Record<string, string>> {
  const headers = { ...getOAuthHeaders(accessToken) }
  const token = getTrustedDeviceToken()
  if (token) {
    headers[TRUSTED_DEVICE_TOKEN_HEADER] = token
  }
  return headers
}

/**
 * densable `PJ` @202122311 — session URL + OAuth headers for GET `/events`.
 * `recoverDeviceProof` only attaches a header-rewriter; no device-key store.
 */
export async function openCloudEventsSession(
  sessionId: string,
  _credentials?: unknown,
  { recoverDeviceProof = false }: { recoverDeviceProof?: boolean } = {},
): Promise<CloudEventsSession> {
  if (getAPIProvider() !== 'firstParty') {
    throw new Error(
      'Cloud sessions are only available on the first-party Anthropic API provider.',
    )
  }
  validateBridgeId(sessionId, 'sessionId')
  const { accessToken } = await prepareApiRequest()
  const sessionUrl = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}`
  const headers = await oauthHeadersWithTrustedDevice(accessToken)
  if (!recoverDeviceProof) {
    return { sessionUrl, headers }
  }
  return {
    sessionUrl,
    headers,
    headersForRenewedDeviceToken: async token => ({
      ...getOAuthHeaders((await prepareApiRequest()).accessToken),
      [TRUSTED_DEVICE_TOKEN_HEADER]: token,
    }),
  }
}

const DEFAULT_CLOUD_EVENTS_MAX_CONTENT_LENGTH = 32 * 1024 * 1024

/**
 * densable `Le` — GET `${sessionUrl}/events` (15s, never-throw status, catch→null).
 */
export function getCloudSessionEventsPage(
  sessionUrl: string,
  headers: Record<string, string>,
  params: Record<string, unknown>,
  maxContentLength?: number,
): Promise<AxiosResponse<CloudEventsHttpBody> | null> {
  const effectiveMaxContentLength =
    typeof maxContentLength === 'number' &&
    Number.isFinite(maxContentLength) &&
    maxContentLength > 0
      ? maxContentLength
      : DEFAULT_CLOUD_EVENTS_MAX_CONTENT_LENGTH
  return axios
    .get<CloudEventsHttpBody>(`${sessionUrl}/events`, {
      headers,
      params,
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: () => true,
      maxContentLength: effectiveMaxContentLength,
    })
    .catch(err => {
      logForDebugging(
        `[getCloudSessionEventsPage] request error: ${errorMessage(err)}`,
      )
      return null
    })
}

/**
 * densable `ypn` wrap — retry 403 `untrusted_device` via leftover `Xle`
 * (`recoverTrustedDeviceTokenAfterUntrusted`). No Far key store.
 */
async function renewCloudEventsAfter403(
  response: AxiosResponse<CloudEventsHttpBody>,
  currentToken: string | undefined,
  retry: (token: string) => Promise<AxiosResponse<CloudEventsHttpBody> | null>,
): Promise<AxiosResponse<CloudEventsHttpBody>> {
  if (response.status !== 403) return response
  if (!(await isViolinWoodEnabled().catch(() => false))) return response
  const reason = extractBridge403Resource(
    response.data,
    extractErrorDetail(response.data),
  )
  if (reason !== 'untrusted_device') return response
  const renewed = await recoverTrustedDeviceTokenAfterUntrusted(currentToken)
  if (!renewed) return response
  const retried = await retry(renewed).catch(() => undefined)
  return retried ?? response
}

/**
 * densable `We` — GET events, optional 403 device-token renew, reverse `data`.
 */
export async function loadCloudSessionEvents(
  session: CloudEventsSession,
  params: Record<string, unknown>,
  label: string,
  maxContentLength?: number,
): Promise<CloudSessionEventsPage | null> {
  let response = await getCloudSessionEventsPage(
    session.sessionUrl,
    session.headers,
    params,
    maxContentLength,
  )
  const renew = session.headersForRenewedDeviceToken
  if (response?.status === 403 && renew !== undefined) {
    let noAnswer = false
    const retried = await renewCloudEventsAfter403(
      response,
      session.headers[TRUSTED_DEVICE_TOKEN_HEADER],
      async token => {
        const next = await renew(token).then(
          headers =>
            getCloudSessionEventsPage(
              session.sessionUrl,
              headers,
              params,
              maxContentLength,
            ),
          () => null,
        )
        if (next === null) {
          noAnswer = true
          throw new Error('no answer')
        }
        return next
      },
    )
    if (noAnswer) {
      logForDebugging(`[${label}] no answer after renewing the device token`)
      return null
    }
    const untrusted = extractBridge403Resource(
      retried.data,
      extractErrorDetail(retried.data),
    )
    if (
      retried.status === 403 &&
      isTrustedDeviceGateEnabled() &&
      untrusted === 'untrusted_device'
    ) {
      logForDebugging(`[${label}] HTTP 403 untrusted_device`)
      throw new UntrustedDeviceError()
    }
    response = retried
  }
  if (!response || response.status !== 200) {
    logForDebugging(`[${label}] HTTP ${response?.status ?? 'error'}`)
    return null
  }
  if (response.data === null || typeof response.data !== 'object') {
    logForDebugging(`[${label}] non-object 200 body`)
    return null
  }
  const rows = Array.isArray(response.data.data) ? response.data.data : []
  const events: CloudSessionEventRow[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row?.payload) {
      events.push({
        payload: row.payload,
        createdAt: row.created_at,
        source: row.source,
        sequenceNum: eventSequenceNum(row),
      })
    }
  }
  const firstId = response.data.next_cursor ?? null
  return {
    events,
    firstId,
    hasMore: firstId !== null,
    droppedRows: rows.length - events.length,
    newestSequenceNum: eventSequenceNum(rows[0]),
  }
}

/**
 * densable `hPe` @202123784 — We `{limit, sort_order:"desc"}` + assistant_history_load.
 * Accepts a PJ handle or session id (cloudSession `fetchLatestCloudEvents` host).
 */
export async function fetchLatestCloudEvents(
  session: CloudEventsSession | string,
  limit = LATEST_CLOUD_EVENTS_PAGE,
  opts?: { reportFeatureHealth?: boolean; recoverDeviceProof?: boolean },
): Promise<CloudSessionEventsPage | null> {
  const handle =
    typeof session === 'string'
      ? await openCloudEventsSession(session, undefined, {
          recoverDeviceProof: opts?.recoverDeviceProof,
        })
      : session
  const page = await loadCloudSessionEvents(
    handle,
    { limit, sort_order: 'desc' },
    'fetchLatestEvents',
  )
  if (opts?.reportFeatureHealth !== false) {
    if (page === null) {
      logEvent('tengu_feature_bad', {
        feature_name:
          'assistant_history_load' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'http_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    } else {
      logEvent('tengu_feature_ok', {
        feature_name:
          'assistant_history_load' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
  }
  return page
}

/** densable `pBe` — We cursor fetchOlderEvents. */
export async function fetchOlderCloudEvents(
  session: CloudEventsSession,
  cursor: string,
  limit = LATEST_CLOUD_EVENTS_PAGE,
  maxContentLength?: number,
): Promise<CloudSessionEventsPage | null> {
  return loadCloudSessionEvents(
    session,
    { limit, sort_order: 'desc', cursor },
    'fetchOlderEvents',
    maxContentLength,
  )
}
