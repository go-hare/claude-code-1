/**
 * Official 2.1.335 (#5) & 2.1.336 (#128, #164) `chunk-jgy1ecx2.js` + `chunk-2x6n93pb.js`:
 * Organization gateway & Amazon Bedrock proxy OIDC PKCE Identity Provider sign-in,
 * `/gateway-sign-in/callback`, SSH/headless Linux port-forward hint, pasted callback
 * URL redemption (`takesPastedAddress`/`submit`), and TLS certificate error reporting.
 */

import { createHash, randomBytes } from 'crypto'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { getBootstrapSessionHost, HostSlot } from '../../utils/sessionHost.js'

export const GATEWAY_IDP_CALLBACK_PATH = '/gateway-sign-in/callback'

export const DEFAULT_GATEWAY_IDP_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
] as const

export const GATEWAY_IDP_REDIRECT_HINT = `If the sign-in page says the redirect address isn't registered, ask your administrator to add the address ending in ${GATEWAY_IDP_CALLBACK_PATH} at your organization's identity provider.`

export const GATEWAY_IDP_PASTE_PROMPT =
  "If a page won't load after sign-in, paste its address here and nowhere else."

export const GATEWAY_IDP_TLS_CERT_CODES = new Set<string>([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_UNTRUSTED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

export type GatewayIdpFailureKind =
  | 'discovery'
  | 'callback'
  | 'token_exchange'
  | 'cancelled'
  | 'unknown'

export class GatewayIdpError extends Error {
  readonly failure: GatewayIdpFailureKind

  constructor(failure: GatewayIdpFailureKind, message: string) {
    super(message)
    this.name = 'GatewayIdpError'
    this.failure = failure
  }
}

export type GatewayIdpProviderKind =
  | 'firstParty'
  | 'bedrock'
  | 'vertex'
  | 'foundry'

export type GatewayIdpOidcConfig = {
  issuer?: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  clientId: string
  scopes?: string
  bearerTokenType?: 'id_token' | 'access_token'
  appendOfflineAccess?: boolean
  audience?: string
}

export type GatewayIdpConnection = {
  identityProviderSignIn: true
  provider: GatewayIdpProviderKind
  authScheme: 'bearer'
  silentRefresh: boolean
  url: string
  oidc: GatewayIdpOidcConfig
  fetchedAt: number
  organizationUuid?: string
  takesPastedAddress: boolean
  wif?: WorkforceIdentityEnvQuad
  entra?: EntraIdFoundrySignInConfig
}

export type GatewayIdpTokenSet = {
  accessToken: string
  idToken?: string
  refreshToken?: string
  expiresAtMs: number
  scope?: string
  signedInAs?: string
}

/**
 * Official `I()` (`chunk-jgy1ecx2.js@1450`): true when running over SSH or on
 * headless Linux without DISPLAY / WAYLAND_DISPLAY.
 */
export function isSshOrHeadlessLinux(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    Boolean(env.SSH_CONNECTION) ||
    (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)
  )
}

/**
 * Official `Lro(url)` (`chunk-jgy1ecx2.js@1200`): SSH tunnel hint when
 * browser cannot directly reach the loopback `/gateway-sign-in/callback` port.
 */
export function getSshPortForwardHint(
  authorizationUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!isSshOrHeadlessLinux(env, platform)) {
    return undefined
  }
  try {
    const redirectUri = new URL(authorizationUrl).searchParams.get(
      'redirect_uri',
    )
    if (redirectUri === null) return undefined
    const parsed = new URL(redirectUri)
    const host = parsed.hostname
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    return `The page after sign-in loads only if your browser can reach port ${port} on this computer. To load it over SSH, first run this where your browser is: ssh -N -L ${port}:${host}:${port} <this computer>`
  } catch {
    return undefined
  }
}

function extractTlsErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const direct = (err as { code?: unknown }).code
  if (typeof direct === 'string' && direct.length > 0) {
    return direct
  }
  const cause = (err as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code
    if (typeof nested === 'string' && nested.length > 0) {
      return nested
    }
  }
  return undefined
}

/**
 * Official 2.1.336 (#164 `chunk-jgy1ecx2.js@7543` `x(e)`):
 * Report TLS certificate verification failures during org IdP sign-in as
 * explicit certificate errors rather than a generic network problem.
 */
export function formatGatewayIdpConnectionError(err: unknown): string {
  const code = extractTlsErrorCode(err)
  if (code === undefined || !GATEWAY_IDP_TLS_CERT_CODES.has(code)) {
    return "Claude Code could not connect to your organization's identity provider. Check your network. Then try again."
  }
  const base = `Claude Code could not verify the certificate of your organization's identity provider (${code}).`
  if (code === 'UNABLE_TO_GET_ISSUER_CERT') {
    return `${base} A CA certificate that this computer trusts is missing its issuer. This often happens after a CA certificate is renewed. Add the issuer to the system certificate store or the NODE_EXTRA_CA_CERTS file, or remove that CA certificate. If you can't, ask your IT administrator. Then start Claude Code again.`
  }
  if (
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
  ) {
    return `${base} The certificates that Claude Code received don't lead to an authority that it trusts. Ask your IT administrator which cause applies. A proxy that inspects TLS traffic, or a private authority, may have signed them. If so, set NODE_EXTRA_CA_CERTS to a file that holds that authority's certificate.`
  }
  return `${base} Check your system certificate store or NODE_EXTRA_CA_CERTS, or ask your IT administrator.`
}

/**
 * Official `b(oidc)` (`chunk-jgy1ecx2.js@3400`): resolve OIDC scopes.
 */
export function resolveGatewayIdpScopes(oidc: GatewayIdpOidcConfig): string[] {
  const custom = oidc.scopes?.split(/\s+/).filter(Boolean) ?? []
  if (custom.length === 0) {
    return [...DEFAULT_GATEWAY_IDP_SCOPES]
  }
  if (oidc.bearerTokenType === 'access_token') {
    return oidc.appendOfflineAccess !== false &&
      !custom.includes('offline_access')
      ? [...custom, 'offline_access']
      : custom
  }
  return custom.includes('openid') ? custom : ['openid', ...custom]
}

/**
 * Generate PKCE verifier + S256 challenge + state for OIDC gateway IdP sign-in.
 */
export function generateGatewayIdpPkce(): {
  codeVerifier: string
  codeChallenge: string
  state: string
} {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url')
  const state = randomBytes(24).toString('base64url')
  return { codeVerifier, codeChallenge, state }
}

/**
 * Build OIDC authorization URL for loopback `/gateway-sign-in/callback`.
 */
export function buildGatewayIdpAuthorizationUrl(opts: {
  authorizationEndpoint: string
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string
  scopes: readonly string[]
  audience?: string
}): string {
  const url = new URL(opts.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', opts.clientId)
  url.searchParams.set('redirect_uri', opts.redirectUri)
  url.searchParams.set('scope', opts.scopes.join(' '))
  url.searchParams.set('code_challenge', opts.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', opts.state)
  if (opts.audience) {
    url.searchParams.set('audience', opts.audience)
  }
  return url.toString()
}

/**
 * Official `chunk-xr6w049x.js@7965` & `chunk-rxvreb7g.js@7147` (`iMi`):
 * Construct a normalized GatewayIdpConnection supporting both Claude gateway
 * (`firstParty`) and Amazon Bedrock proxy (`bedrock`).
 */
export function createGatewayIdpConnection(opts: {
  provider: 'gateway' | 'firstParty' | 'bedrock' | 'vertex' | 'foundry'
  url: string
  oidc: GatewayIdpOidcConfig
  organizationUuid?: string
  fetchedAt?: number
  wif?: WorkforceIdentityEnvQuad
  entra?: EntraIdFoundrySignInConfig
}): GatewayIdpConnection {
  const normalizedProvider: GatewayIdpProviderKind =
    opts.provider === 'gateway' ? 'firstParty' : opts.provider
  return {
    identityProviderSignIn: true,
    provider: normalizedProvider,
    authScheme: 'bearer',
    silentRefresh: true,
    url: opts.url,
    oidc: opts.oidc,
    fetchedAt: opts.fetchedAt ?? Date.now(),
    ...(opts.organizationUuid !== undefined && {
      organizationUuid: opts.organizationUuid,
    }),
    takesPastedAddress: true,
    ...(opts.wif !== undefined && { wif: opts.wif }),
    ...(opts.entra !== undefined && { entra: opts.entra }),
  }
}

/**
 * Parse a user-pasted `/gateway-sign-in/callback?code=...&state=...` URL
 * (for SSH / headless Linux manual paste sign-in).
 */
export function parsePastedGatewayCallbackUrl(
  rawInput: string,
  expectedState: string,
): { code: string; state: string; iss?: string } | { error: string } | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.pathname !== GATEWAY_IDP_CALLBACK_PATH) {
    return null
  }
  const errParam = parsed.searchParams.get('error')
  if (errParam) {
    const desc = parsed.searchParams.get('error_description')
    return { error: desc ? `${errParam}: ${desc}` : errParam }
  }
  const code = parsed.searchParams.get('code')
  const state = parsed.searchParams.get('state')
  if (!code || !state || state !== expectedState) {
    return null
  }
  const iss = parsed.searchParams.get('iss') ?? undefined
  return { code, state, ...(iss !== undefined && { iss }) }
}

export type GatewayIdpLoginState =
  | { state: 'idle' }
  | {
      state: 'waiting'
      authorizationUrl: string
      takesPastedAddress: boolean
      sshHint?: string
    }
  | { state: 'redeeming' }
  | { state: 'saving' }
  | { state: 'done'; signedInAs?: string }
  | { state: 'cancelled' }
  | { state: 'error'; message: string }

export type GatewayIdpSignInHandle = {
  authorizationUrl: string
  tokens: Promise<GatewayIdpTokenSet>
  cancel: () => void
  submit?: (pastedUrl: string) => boolean
}

/**
 * Official 2.1.335 (#5) `CXn` (`chunk-2x6n93pb.js@1475`):
 * State machine driving `/login` & CLI gateway IdP sign-in with pasted-address
 * submission (`waiting` -> `redeeming` -> `saving` -> `done`).
 */
export class GatewayIdpLoginController {
  private currentState: GatewayIdpLoginState = { state: 'idle' }
  private generation = 0
  private handle: GatewayIdpSignInHandle | undefined
  private readonly listeners = new Set<(state: GatewayIdpLoginState) => void>()

  constructor(
    private readonly connection: GatewayIdpConnection,
    private readonly deps: {
      startSignIn: (
        connection: GatewayIdpConnection,
      ) => Promise<GatewayIdpSignInHandle>
      saveTokens: (
        connection: GatewayIdpConnection,
        tokens: GatewayIdpTokenSet,
      ) => Promise<{ signedInAs?: string }>
      openPage?: (url: string) => void
    },
  ) {}

  getState(): GatewayIdpLoginState {
    return this.currentState
  }

  subscribe(listener: (state: GatewayIdpLoginState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(next: GatewayIdpLoginState): void {
    this.currentState = next
    for (const listener of this.listeners) {
      listener(next)
    }
  }

  async start(): Promise<void> {
    const gen = ++this.generation
    try {
      const handle = await this.deps.startSignIn(this.connection)
      if (gen !== this.generation) {
        handle.tokens.catch(() => {})
        handle.cancel()
        return
      }
      this.handle = handle
      const sshHint = getSshPortForwardHint(handle.authorizationUrl)
      this.setState({
        state: 'waiting',
        authorizationUrl: handle.authorizationUrl,
        takesPastedAddress: Boolean(
          this.connection.takesPastedAddress && handle.submit !== undefined,
        ),
        ...(sshHint !== undefined && { sshHint }),
      })
      this.deps.openPage?.(handle.authorizationUrl)
      const tokens = await handle.tokens
      if (gen !== this.generation) return
      this.setState({ state: 'saving' })
      const { signedInAs } = await this.deps.saveTokens(this.connection, tokens)
      if (gen !== this.generation) return
      this.generation += 1
      setActiveGatewayIdpSession(this.connection, tokens)
      this.setState({ state: 'done', signedInAs })
    } catch (err) {
      this.fail(gen, err)
    }
  }

  submit(pastedUrl: string): boolean {
    if (this.currentState.state !== 'waiting') return true
    if (
      !this.currentState.takesPastedAddress ||
      !this.handle?.submit?.(pastedUrl)
    ) {
      return false
    }
    this.setState({ state: 'redeeming' })
    return true
  }

  cancel(): void {
    const s = this.currentState.state
    if (s === 'saving' || s === 'done' || s === 'cancelled') return
    this.generation += 1
    this.handle?.cancel()
    this.setState({ state: 'cancelled' })
  }

  private fail(gen: number, err: unknown): void {
    if (gen !== this.generation) return
    const message =
      err instanceof GatewayIdpError
        ? err.message
        : "Claude Code could not sign in to your organization's gateway. Try again."
    this.setState({ state: 'error', message })
  }
}

type StoredGatewayIdpSession = {
  connection: GatewayIdpConnection
  tokens: GatewayIdpTokenSet
}

export type GatewayIdpSecureStore = {
  read: () => Record<string, unknown> | null | undefined
  update: (data: Record<string, unknown>) => {
    success: boolean
    warning?: string
  }
  invalidateCache?: () => void
}

const SECURE_STORAGE_GATEWAY_IDP_KEY = 'hybridGatewayIdpSessions'

/** Official 2.1.337 (`chunk-az2bdnmg.js` `q = 120000`): proactive refresh window (2 min). */
export const GATEWAY_IDP_REFRESH_LEEWAY_MS = 120_000

/** Official 2.1.337 (`chunk-az2bdnmg.js` `F = 10000`): minimum remaining TTL to reuse existing token. */
const GATEWAY_IDP_MIN_USABLE_TTL_MS = 10_000

export type GatewayIdpRefreshFailureReason =
  | 'not_signed_in'
  | 'sign_in_again'
  | 'refused'
  | 'renewal_refused'
  | 'refresh_failed'

export type GatewayIdpRefreshResult =
  | { ok: true; bearer: string; expiresAtMs: number }
  | { ok: false; reason: GatewayIdpRefreshFailureReason }

const gatewayIdpSessionSlot = new HostSlot<{
  byProvider: Map<GatewayIdpProviderKind, StoredGatewayIdpSession>
  inFlightRefresh: Map<GatewayIdpProviderKind, Promise<GatewayIdpRefreshResult>>
  storageOverride: GatewayIdpSecureStore | undefined
}>(() => ({
  byProvider: new Map(),
  inFlightRefresh: new Map(),
  storageOverride: undefined,
}))

export function setGatewayIdpSecureStoreForTesting(
  store: GatewayIdpSecureStore | undefined,
): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.storageOverride = store
  slot.byProvider.clear()
  slot.inFlightRefresh.clear()
}

function getGatewayIdpSecureStore(): GatewayIdpSecureStore {
  const override = gatewayIdpSessionSlot.of(
    getBootstrapSessionHost(),
  ).storageOverride
  if (override) return override
  const secureStorage = getSecureStorage()
  return {
    read: () =>
      (secureStorage.read() as Record<string, unknown> | null | undefined) ??
      null,
    update: data => secureStorage.update(data),
    invalidateCache: () => secureStorage.invalidateCache?.(),
  }
}

function isStoredGatewayIdpSession(
  value: unknown,
): value is StoredGatewayIdpSession {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  const conn = rec.connection as Record<string, unknown> | undefined
  const tokens = rec.tokens as Record<string, unknown> | undefined
  if (
    !conn ||
    typeof conn !== 'object' ||
    !tokens ||
    typeof tokens !== 'object'
  )
    return false
  if (conn.identityProviderSignIn !== true) return false
  if (
    conn.provider !== 'firstParty' &&
    conn.provider !== 'bedrock' &&
    conn.provider !== 'vertex' &&
    conn.provider !== 'foundry'
  )
    return false
  if (typeof conn.url !== 'string' || !conn.url) return false
  if (typeof tokens.accessToken !== 'string' || !tokens.accessToken)
    return false
  if (
    typeof tokens.expiresAtMs !== 'number' ||
    !Number.isFinite(tokens.expiresAtMs)
  )
    return false
  return true
}

function extractJwtExpMs(token: string | undefined): number | undefined {
  if (!token) return undefined
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) return undefined
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const claims = JSON.parse(json) as Record<string, unknown>
    if (
      typeof claims.exp === 'number' &&
      Number.isFinite(claims.exp) &&
      claims.exp > 0
    ) {
      return claims.exp * 1000
    }
  } catch {
    // Non-JWT or malformed token
  }
  return undefined
}

function resolveGatewayIdpTokenExpiryMs(
  oidc: GatewayIdpOidcConfig,
  payload: {
    access_token?: unknown
    id_token?: unknown
    expires_in?: unknown
  },
  nowMs: number,
): number {
  const idToken =
    typeof payload.id_token === 'string' ? payload.id_token : undefined
  const accessToken =
    typeof payload.access_token === 'string' ? payload.access_token : undefined
  if (oidc.bearerTokenType === 'id_token') {
    const idExpMs = extractJwtExpMs(idToken)
    if (idExpMs !== undefined) {
      return idExpMs
    }
  }
  if (
    typeof payload.expires_in === 'number' &&
    Number.isFinite(payload.expires_in) &&
    payload.expires_in > 0
  ) {
    return nowMs + payload.expires_in * 1000
  }
  const accessExpMs = extractJwtExpMs(accessToken)
  if (accessExpMs !== undefined) {
    return accessExpMs
  }
  return nowMs + 3600 * 1000
}

function selectSessionBearer(session: StoredGatewayIdpSession): string {
  return session.connection.oidc.bearerTokenType === 'id_token' &&
    session.tokens.idToken
    ? session.tokens.idToken
    : session.tokens.accessToken
}

function extractSignedInAsFromIdToken(
  idToken: string | undefined,
): string | undefined {
  if (!idToken) return undefined
  const parts = idToken.split('.')
  if (parts.length < 2 || !parts[1]) return undefined
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const claims = JSON.parse(json) as Record<string, unknown>
    for (const key of ['email', 'preferred_username', 'upn', 'unique_name']) {
      const val = claims[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim()
      }
    }
  } catch {
    // Non-JWT or malformed id_token
  }
  return undefined
}

/**
 * Resolve an Enterprise Admin Console / managed-settings configured organization
 * gateway or Amazon Bedrock proxy OIDC IdP connection, if present.
 */
export function resolveConfiguredGatewayIdpConnection():
  | GatewayIdpConnection
  | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSettingsForSource } =
      require('../../utils/settings/settings.js') as typeof import('../../utils/settings/settings.js')
    const policy = getSettingsForSource('policySettings')
    const env = (policy?.env ?? {}) as Record<string, string | undefined>
    const bedrockProxyUrl = env.ANTHROPIC_BEDROCK_PROXY_IDP_URL?.trim()
    const foundryBaseUrl = env.ANTHROPIC_FOUNDRY_BASE_URL?.trim()
    const entraTenantId = env.CLAUDE_CODE_ENTRA_TENANT_ID?.trim()
    const wifAudience =
      env.CLAUDE_CODE_WORKFORCE_IDENTITY_AUDIENCE?.trim() ||
      env.ANTHROPIC_VERTEX_WORKFORCE_AUDIENCE?.trim()
    const gatewayUrl =
      bedrockProxyUrl ||
      (entraTenantId && foundryBaseUrl ? foundryBaseUrl : undefined) ||
      env.CLAUDE_CODE_ORGANIZATION_GATEWAY_IDP_URL?.trim() ||
      env.ANTHROPIC_GATEWAY_IDP_URL?.trim() ||
      policy?.forceLoginGatewayUrl?.trim()
    const clientId = env.CLAUDE_CODE_GATEWAY_IDP_CLIENT_ID?.trim()
    const issuer = env.CLAUDE_CODE_GATEWAY_IDP_ISSUER?.trim()
    const authorizationEndpoint =
      env.CLAUDE_CODE_GATEWAY_IDP_AUTH_ENDPOINT?.trim()
    const tokenEndpoint = env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_ENDPOINT?.trim()
    if (
      !gatewayUrl ||
      !clientId ||
      (!issuer && !authorizationEndpoint && !entraTenantId)
    ) {
      return undefined
    }
    const bearerTokenType =
      env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_TYPE === 'id_token'
        ? 'id_token'
        : env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_TYPE === 'access_token'
          ? 'access_token'
          : undefined
    const resolvedProvider: GatewayIdpProviderKind = bedrockProxyUrl
      ? 'bedrock'
      : entraTenantId && foundryBaseUrl
        ? 'foundry'
        : wifAudience
          ? 'vertex'
          : 'firstParty'
    return createGatewayIdpConnection({
      provider: resolvedProvider,
      url: gatewayUrl,
      oidc: {
        clientId,
        ...(issuer ? { issuer } : {}),
        ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
        ...(tokenEndpoint ? { tokenEndpoint } : {}),
        ...(env.CLAUDE_CODE_GATEWAY_IDP_SCOPES
          ? { scopes: env.CLAUDE_CODE_GATEWAY_IDP_SCOPES }
          : {}),
        ...(bearerTokenType ? { bearerTokenType } : {}),
        ...(env.CLAUDE_CODE_GATEWAY_IDP_AUDIENCE
          ? { audience: env.CLAUDE_CODE_GATEWAY_IDP_AUDIENCE }
          : {}),
      },
      ...(wifAudience
        ? {
            wif: {
              audience: wifAudience,
              stsEndpoint: env.CLAUDE_CODE_WORKFORCE_STS_ENDPOINT?.trim(),
            },
          }
        : {}),
      ...(entraTenantId && foundryBaseUrl
        ? {
            entra: {
              tenantId: entraTenantId,
              clientId,
              foundryBaseUrl,
              scope: env.CLAUDE_CODE_GATEWAY_IDP_SCOPES?.trim(),
            },
          }
        : {}),
    })
  } catch {
    return undefined
  }
}

async function discoverOidcEndpoints(
  oidc: GatewayIdpOidcConfig,
  fetchImpl: typeof globalThis.fetch = fetch,
): Promise<{
  authorizationEndpoint: string
  tokenEndpoint: string
}> {
  if (oidc.authorizationEndpoint && oidc.tokenEndpoint) {
    return {
      authorizationEndpoint: oidc.authorizationEndpoint,
      tokenEndpoint: oidc.tokenEndpoint,
    }
  }
  if (!oidc.issuer) {
    throw new GatewayIdpError(
      'discovery',
      "Your organization's gateway identity provider configuration is missing an issuer URL.",
    )
  }
  const wellKnownUrl = `${oidc.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
  let res: Response
  try {
    res = await fetchImpl(wellKnownUrl, {
      headers: { Accept: 'application/json' },
    })
  } catch (err) {
    throw new GatewayIdpError('discovery', formatGatewayIdpConnectionError(err))
  }
  if (!res.ok) {
    throw new GatewayIdpError(
      'discovery',
      `Could not load OpenID configuration from your organization's identity provider (HTTP ${res.status}).`,
    )
  }
  const doc = (await res.json()) as {
    authorization_endpoint?: unknown
    token_endpoint?: unknown
  }
  const authorizationEndpoint =
    oidc.authorizationEndpoint ??
    (typeof doc.authorization_endpoint === 'string'
      ? doc.authorization_endpoint
      : undefined)
  const tokenEndpoint =
    oidc.tokenEndpoint ??
    (typeof doc.token_endpoint === 'string' ? doc.token_endpoint : undefined)
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new GatewayIdpError(
      'discovery',
      "Your organization's identity provider did not advertise authorization and token endpoints.",
    )
  }
  return { authorizationEndpoint, tokenEndpoint }
}

/**
 * Start a live OIDC PKCE loopback `/gateway-sign-in/callback` listener +
 * pasted-address redemption handle for `GatewayIdpLoginController`.
 */
export async function startGatewayIdpLoopbackSignIn(
  connection: GatewayIdpConnection,
): Promise<GatewayIdpSignInHandle> {
  const { authorizationEndpoint, tokenEndpoint } =
    connection.provider === 'foundry' && connection.entra
      ? {
          authorizationEndpoint: `https://login.microsoftonline.com/${encodeURIComponent(connection.entra.tenantId)}/oauth2/v2.0/authorize`,
          tokenEndpoint:
            connection.oidc.tokenEndpoint ??
            `https://login.microsoftonline.com/${encodeURIComponent(connection.entra.tenantId)}/oauth2/v2.0/token`,
        }
      : await discoverOidcEndpoints(connection.oidc)
  const pkce = generateGatewayIdpPkce()
  const scopes = resolveGatewayIdpScopes(connection.oidc)

  let server: Server | undefined
  let settled = false
  let resolveCode!: (code: string) => void
  let rejectCode!: (err: Error) => void
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })

  const closeServer = (): void => {
    try {
      server?.close()
    } catch {
      // ignore close errors
    }
    server = undefined
  }

  server = createServer((req, res) => {
    const reqUrl = new URL(
      req.url ?? '/',
      `http://${req.headers.host ?? '127.0.0.1'}`,
    )
    if (reqUrl.pathname !== GATEWAY_IDP_CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
    const parsed = parsePastedGatewayCallbackUrl(reqUrl.toString(), pkce.state)
    if (!parsed) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Invalid or mismatched sign-in callback.')
      return
    }
    if ('error' in parsed) {
      const formattedError =
        connection.provider === 'vertex' ||
        connection.provider === 'foundry' ||
        parsed.error.toLowerCase().includes('redirect')
          ? formatWorkforceRedirectError(parsed.error)
          : parsed.error
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Sign-in failed: ${formattedError}`)
      if (!settled) {
        settled = true
        closeServer()
        rejectCode(new GatewayIdpError('callback', formattedError))
      }
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(
      '<html><body><p>Sign-in complete. You can close this tab and return to Claude Code.</p></body></html>',
    )
    if (!settled) {
      settled = true
      closeServer()
      resolveCode(parsed.code)
    }
  })

  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject)
    server!.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  const redirectUri = buildWorkforceIdentityCallbackUri(address.port)
  const authorizationUrl =
    connection.provider === 'foundry' && connection.entra
      ? buildEntraIdFoundryAuthUrl({
          config: connection.entra,
          port: address.port,
          state: pkce.state,
          codeChallenge: pkce.codeChallenge,
        })
      : buildGatewayIdpAuthorizationUrl({
          authorizationEndpoint,
          clientId: connection.oidc.clientId,
          redirectUri,
          codeChallenge: pkce.codeChallenge,
          state: pkce.state,
          scopes,
          audience: connection.oidc.audience,
        })

  const tokens = codePromise.then(async code => {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: connection.oidc.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: pkce.codeVerifier,
    })
    let tokenRes: Response
    try {
      tokenRes = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      })
    } catch (err) {
      throw new GatewayIdpError(
        'token_exchange',
        formatGatewayIdpConnectionError(err),
      )
    }
    if (!tokenRes.ok) {
      throw new GatewayIdpError(
        'token_exchange',
        `Token exchange with your organization's identity provider failed (HTTP ${tokenRes.status}).`,
      )
    }
    const payload = (await tokenRes.json()) as {
      access_token?: unknown
      id_token?: unknown
      refresh_token?: unknown
      expires_in?: unknown
      scope?: unknown
    }
    if (typeof payload.access_token !== 'string' || !payload.access_token) {
      throw new GatewayIdpError(
        'token_exchange',
        "Your organization's identity provider did not return an access token.",
      )
    }
    const nowMs = Date.now()
    if (connection.provider === 'vertex' && connection.wif) {
      const subjectToken =
        typeof payload.id_token === 'string' && payload.id_token
          ? payload.id_token
          : payload.access_token
      const sts = await exchangeWorkforceIdentityStsToken({
        subjectToken,
        subjectTokenType:
          typeof payload.id_token === 'string' && payload.id_token
            ? 'urn:ietf:params:oauth:token-type:id_token'
            : 'urn:ietf:params:oauth:token-type:access_token',
        wif: connection.wif,
      })
      return {
        accessToken: sts.accessToken,
        ...(typeof payload.id_token === 'string' && {
          idToken: payload.id_token,
        }),
        ...(typeof payload.refresh_token === 'string' && {
          refreshToken: payload.refresh_token,
        }),
        expiresAtMs: nowMs + sts.expiresInSec * 1000,
        ...(typeof payload.scope === 'string' && { scope: payload.scope }),
      } satisfies GatewayIdpTokenSet
    }
    const expiresAtMs = resolveGatewayIdpTokenExpiryMs(
      connection.oidc,
      payload,
      nowMs,
    )
    return {
      accessToken: payload.access_token,
      ...(typeof payload.id_token === 'string' && {
        idToken: payload.id_token,
      }),
      ...(typeof payload.refresh_token === 'string' && {
        refreshToken: payload.refresh_token,
      }),
      expiresAtMs,
      ...(typeof payload.scope === 'string' && { scope: payload.scope }),
    } satisfies GatewayIdpTokenSet
  })

  return {
    authorizationUrl,
    tokens,
    cancel: () => {
      if (!settled) {
        settled = true
        closeServer()
        rejectCode(new GatewayIdpError('cancelled', 'Sign-in cancelled.'))
      }
    },
    submit: (pastedUrl: string): boolean => {
      const parsed = parsePastedGatewayCallbackUrl(pastedUrl, pkce.state)
      if (!parsed) return false
      if (!settled) {
        settled = true
        closeServer()
        if ('error' in parsed) {
          rejectCode(new GatewayIdpError('callback', parsed.error))
        } else {
          resolveCode(parsed.code)
        }
      }
      return true
    },
  }
}

/**
 * Official 2.1.335 (#5 `Qfa` in `chunk-az2bdnmg.js@3135`):
 * Persist a gateway IdP session into secure storage so tokens survive
 * `claude auth login --organization-gateway` exit and `#331` relaunch.
 */
export async function saveGatewayIdpSession(
  connection: GatewayIdpConnection,
  tokens: GatewayIdpTokenSet,
  storage?: GatewayIdpSecureStore,
): Promise<{ signedInAs?: string }> {
  const signedInAs =
    tokens.signedInAs ?? extractSignedInAsFromIdToken(tokens.idToken)
  const storedTokens: GatewayIdpTokenSet =
    signedInAs !== undefined ? { ...tokens, signedInAs } : tokens
  const store = storage ?? getGatewayIdpSecureStore()
  let saved = false
  let warning: string | undefined
  try {
    store.invalidateCache?.()
    const existing = store.read() ?? {}
    const prevRaw = existing[SECURE_STORAGE_GATEWAY_IDP_KEY]
    const prevSessions =
      typeof prevRaw === 'object' && prevRaw !== null && !Array.isArray(prevRaw)
        ? (prevRaw as Record<string, unknown>)
        : {}
    const nextData: Record<string, unknown> = {
      ...existing,
      [SECURE_STORAGE_GATEWAY_IDP_KEY]: {
        ...prevSessions,
        [connection.provider]: {
          connection,
          tokens: storedTokens,
        } satisfies StoredGatewayIdpSession,
      },
    }
    const res = store.update(nextData)
    saved = res.success
    warning = res.warning
  } catch (err) {
    warning = err instanceof Error ? err.message : String(err)
  }
  if (!saved) {
    throw new GatewayIdpError(
      'unknown',
      warning ||
        'Your sign-in could not be saved in secure storage. Try again.',
    )
  }
  setActiveGatewayIdpSession(connection, storedTokens)
  return { signedInAs }
}

export function createGatewayIdpLoginController(
  connection: GatewayIdpConnection,
  opts?: {
    openPage?: (url: string) => void
    storage?: GatewayIdpSecureStore
  },
): GatewayIdpLoginController {
  return new GatewayIdpLoginController(connection, {
    startSignIn: startGatewayIdpLoopbackSignIn,
    saveTokens: (conn, tokens) =>
      saveGatewayIdpSession(conn, tokens, opts?.storage),
    openPage: opts?.openPage,
  })
}

export function setActiveGatewayIdpSession(
  connection: GatewayIdpConnection,
  tokens: GatewayIdpTokenSet,
): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.byProvider.set(connection.provider, { connection, tokens })
}

function readStoredGatewayIdpSession(
  provider: GatewayIdpProviderKind,
  opts?: { invalidate?: boolean; storage?: GatewayIdpSecureStore },
): StoredGatewayIdpSession | undefined {
  try {
    const store = opts?.storage ?? getGatewayIdpSecureStore()
    if (opts?.invalidate) {
      store.invalidateCache?.()
    }
    const data = store.read()
    const rawMap = data?.[SECURE_STORAGE_GATEWAY_IDP_KEY]
    if (
      typeof rawMap === 'object' &&
      rawMap !== null &&
      !Array.isArray(rawMap)
    ) {
      const candidate = (rawMap as Record<string, unknown>)[provider]
      if (isStoredGatewayIdpSession(candidate)) {
        return candidate
      }
    }
  } catch {
    // Ignore secure storage read errors
  }
  return undefined
}

export function getActiveGatewayIdpSession(
  provider: GatewayIdpProviderKind,
): StoredGatewayIdpSession | undefined {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  const cached = slot.byProvider.get(provider)
  if (cached) return cached
  const stored = readStoredGatewayIdpSession(provider)
  if (stored) {
    slot.byProvider.set(provider, stored)
    return stored
  }
  return undefined
}

export function getActiveGatewayIdpBearerToken(
  provider: GatewayIdpProviderKind,
  nowMs: number = Date.now(),
): string | undefined {
  const session = getActiveGatewayIdpSession(provider)
  if (!session) return undefined
  if (session.tokens.expiresAtMs <= nowMs) return undefined
  return selectSessionBearer(session)
}

function fallbackUsableResult(
  session: StoredGatewayIdpSession | undefined,
  refusedToken: string | undefined,
  nowMs: number,
): GatewayIdpRefreshResult {
  if (!session) {
    return { ok: false, reason: 'not_signed_in' }
  }
  const bearer = selectSessionBearer(session)
  if (
    bearer !== refusedToken &&
    session.tokens.expiresAtMs - nowMs > GATEWAY_IDP_MIN_USABLE_TTL_MS
  ) {
    return { ok: true, bearer, expiresAtMs: session.tokens.expiresAtMs }
  }
  return { ok: false, reason: 'refresh_failed' }
}

/**
 * Official 2.1.337 (`chunk-az2bdnmg.js` `CZl`/`re`):
 * Refresh an active Gateway IdP session via OIDC `refresh_token` grant with
 * per-provider single-flight deduplication and cross-process storage reload.
 */
export async function refreshGatewayIdpSession(
  provider: GatewayIdpProviderKind,
  opts: {
    refusedToken?: string
    nowMs?: number
    fetch?: typeof globalThis.fetch
    storage?: GatewayIdpSecureStore
  } = {},
): Promise<GatewayIdpRefreshResult> {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  const existingInFlight = slot.inFlightRefresh.get(provider)
  if (existingInFlight) {
    return existingInFlight
  }

  const run = (async (): Promise<GatewayIdpRefreshResult> => {
    const nowMs = opts.nowMs ?? Date.now()
    const stored = readStoredGatewayIdpSession(provider, {
      invalidate: true,
      storage: opts.storage,
    })
    const session = stored ?? slot.byProvider.get(provider)
    if (!session) {
      return { ok: false, reason: 'not_signed_in' }
    }
    if (stored) {
      slot.byProvider.set(provider, stored)
    }

    const currentBearer = selectSessionBearer(session)
    if (
      currentBearer !== opts.refusedToken &&
      session.tokens.expiresAtMs - nowMs > GATEWAY_IDP_REFRESH_LEEWAY_MS
    ) {
      return {
        ok: true,
        bearer: currentBearer,
        expiresAtMs: session.tokens.expiresAtMs,
      }
    }

    const refreshToken = session.tokens.refreshToken
    if (!refreshToken) {
      const usable = fallbackUsableResult(session, undefined, nowMs)
      if (!usable.ok) {
        return { ok: false, reason: 'sign_in_again' }
      }
      if (opts.refusedToken && currentBearer === opts.refusedToken) {
        return { ok: false, reason: 'refused' }
      }
      return usable
    }

    const fetchImpl = opts.fetch ?? fetch
    let tokenEndpoint: string
    try {
      if (session.connection.oidc.tokenEndpoint) {
        tokenEndpoint = session.connection.oidc.tokenEndpoint
      } else {
        const discovered = await discoverOidcEndpoints(
          session.connection.oidc,
          fetchImpl,
        )
        tokenEndpoint = discovered.tokenEndpoint
      }
    } catch {
      return fallbackUsableResult(session, opts.refusedToken, nowMs)
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: session.connection.oidc.clientId,
      refresh_token: refreshToken,
    })
    const scopes = resolveGatewayIdpScopes(session.connection.oidc)
    if (scopes.length > 0) {
      body.set('scope', scopes.join(' '))
    }

    let tokenRes: Response
    try {
      tokenRes = await fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      })
    } catch {
      return fallbackUsableResult(session, opts.refusedToken, nowMs)
    }

    if (!tokenRes.ok) {
      let errorCode: string | undefined
      try {
        const errPayload = (await tokenRes.json()) as { error?: unknown }
        if (typeof errPayload.error === 'string') {
          errorCode = errPayload.error
        }
      } catch {
        // Non-JSON error body
      }
      if (errorCode === 'invalid_grant') {
        return { ok: false, reason: 'sign_in_again' }
      }
      const fallback = fallbackUsableResult(session, opts.refusedToken, nowMs)
      if (!fallback.ok && tokenRes.status >= 400 && tokenRes.status < 500) {
        return { ok: false, reason: 'renewal_refused' }
      }
      return fallback
    }

    let payload: {
      access_token?: unknown
      id_token?: unknown
      refresh_token?: unknown
      expires_in?: unknown
      scope?: unknown
    }
    try {
      payload = (await tokenRes.json()) as typeof payload
    } catch {
      return fallbackUsableResult(session, opts.refusedToken, nowMs)
    }

    const nextAccessToken =
      typeof payload.access_token === 'string' && payload.access_token
        ? payload.access_token
        : session.tokens.accessToken
    const nextIdToken =
      typeof payload.id_token === 'string' && payload.id_token
        ? payload.id_token
        : session.tokens.idToken
    if (
      session.connection.oidc.bearerTokenType === 'id_token' &&
      !nextIdToken
    ) {
      const fallback = fallbackUsableResult(session, opts.refusedToken, nowMs)
      return fallback.ok ? fallback : { ok: false, reason: 'sign_in_again' }
    }

    const refreshedNowMs = opts.nowMs ?? Date.now()
    const nextExpiresAtMs = resolveGatewayIdpTokenExpiryMs(
      session.connection.oidc,
      {
        access_token: nextAccessToken,
        id_token: nextIdToken,
        expires_in: payload.expires_in,
      },
      refreshedNowMs,
    )
    const nextTokens: GatewayIdpTokenSet = {
      ...session.tokens,
      accessToken: nextAccessToken,
      ...(nextIdToken !== undefined ? { idToken: nextIdToken } : {}),
      refreshToken:
        typeof payload.refresh_token === 'string' && payload.refresh_token
          ? payload.refresh_token
          : refreshToken,
      expiresAtMs: nextExpiresAtMs,
      ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
    }

    const nextSession: StoredGatewayIdpSession = {
      connection: session.connection,
      tokens: nextTokens,
    }
    const nextBearer = selectSessionBearer(nextSession)
    try {
      await saveGatewayIdpSession(session.connection, nextTokens, opts.storage)
    } catch {
      // Even if secure storage save fails transiently, keep refreshed token in memory
      setActiveGatewayIdpSession(session.connection, nextTokens)
    }
    return {
      ok: true,
      bearer: nextBearer,
      expiresAtMs: nextExpiresAtMs,
    }
  })()

  slot.inFlightRefresh.set(provider, run)
  try {
    return await run
  } finally {
    if (slot.inFlightRefresh.get(provider) === run) {
      slot.inFlightRefresh.delete(provider)
    }
  }
}

/**
 * Proactive pre-expiry refresh for Gateway IdP sessions (`client.ts` entry).
 */
export async function maybeRefreshGatewayIdpSession(
  provider: GatewayIdpProviderKind,
  opts: {
    nowMs?: number
    fetch?: typeof globalThis.fetch
    storage?: GatewayIdpSecureStore
  } = {},
): Promise<string | undefined> {
  const nowMs = opts.nowMs ?? Date.now()
  const session = getActiveGatewayIdpSession(provider)
  if (!session) return undefined
  if (session.tokens.expiresAtMs - nowMs > GATEWAY_IDP_REFRESH_LEEWAY_MS) {
    return selectSessionBearer(session)
  }
  const res = await refreshGatewayIdpSession(provider, opts)
  if (res.ok) {
    return res.bearer
  }
  return getActiveGatewayIdpBearerToken(provider, nowMs)
}

/**
 * Official 2.1.337 (`chunk-az2bdnmg.js` `gPc`):
 * Reactive 401 refresh forcing renewal when the gateway rejected `failedToken`.
 */
export async function refreshGatewayIdpOn401(
  provider: GatewayIdpProviderKind,
  failedToken: string,
  opts: {
    nowMs?: number
    fetch?: typeof globalThis.fetch
    storage?: GatewayIdpSecureStore
  } = {},
): Promise<string | undefined> {
  const res = await refreshGatewayIdpSession(provider, {
    ...opts,
    refusedToken: failedToken,
  })
  if (res.ok && res.bearer !== failedToken) {
    return res.bearer
  }
  return undefined
}

export function clearActiveGatewayIdpSessionsForTesting(): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.byProvider.clear()
  slot.inFlightRefresh.clear()
}

// ---------------------------------------------------------------------------
// Official 2.1.340 (#125) + 2.1.345 (#293, #358, #153):
// Enterprise Admin Console Google / Workforce Identity Federation (Vertex AI)
// and Microsoft Entra ID (Foundry) sign-in + `/gateway-sign-in/callback`
// redirect URI enforcement and `/logout` support on Bedrock/Vertex/Foundry.
// ---------------------------------------------------------------------------

export const WORKFORCE_IDENTITY_IDP_LABEL = 'Workforce Identity IdP (OIDC)'
export const WORKFORCE_IDENTITY_AUDIENCE_LABEL = 'Workforce Identity audience'
export const GCP_STS_TOKEN_EXCHANGE_FAILED_PREFIX =
  'GCP STS token exchange failed:'
export const FOUNDRY_BASE_URL_LABEL = 'Azure AI Foundry base URL'
export const ENTRA_BROKER_LABEL =
  'system browser (default) or the OS Microsoft Entra broker'

export type WorkforceIdentityEnvQuad = {
  audience: string
  projectNumber?: string
  poolId?: string
  providerId?: string
  stsEndpoint?: string
}

export function buildWorkforceIdentityCallbackUri(port: number): string {
  return `http://127.0.0.1:${port}${GATEWAY_IDP_CALLBACK_PATH}`
}

export function formatWorkforceRedirectError(detail: string): string {
  return `${detail}\n${GATEWAY_IDP_REDIRECT_HINT}`
}

export async function exchangeWorkforceIdentityStsToken(opts: {
  subjectToken: string
  subjectTokenType?: string
  wif: WorkforceIdentityEnvQuad
  fetch?: typeof globalThis.fetch
}): Promise<{ accessToken: string; expiresInSec: number }> {
  const fetchFn = opts.fetch ?? globalThis.fetch
  const endpoint = opts.wif.stsEndpoint ?? 'https://sts.googleapis.com/v1/token'
  const body = JSON.stringify({
    grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience: opts.wif.audience,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
    subjectToken: opts.subjectToken,
    subjectTokenType:
      opts.subjectTokenType ?? 'urn:ietf:params:oauth:token-type:id_token',
  })
  const resp = await fetchFn(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  if (!resp.ok) {
    const text = await resp.text().catch(() => resp.statusText)
    throw new GatewayIdpError(
      'token_exchange',
      `${GCP_STS_TOKEN_EXCHANGE_FAILED_PREFIX} HTTP ${resp.status} ${text}`,
    )
  }
  const data = (await resp.json()) as {
    access_token?: string
    expires_in?: number
  }
  if (!data.access_token) {
    throw new GatewayIdpError(
      'token_exchange',
      `${GCP_STS_TOKEN_EXCHANGE_FAILED_PREFIX} missing access_token in response`,
    )
  }
  return {
    accessToken: data.access_token,
    expiresInSec:
      typeof data.expires_in === 'number' && data.expires_in > 0
        ? data.expires_in
        : 3600,
  }
}

export type EntraIdFoundrySignInConfig = {
  tenantId: string
  clientId: string
  foundryBaseUrl: string
  scope?: string
  useOsBroker?: boolean
}

export function buildEntraIdFoundryAuthUrl(opts: {
  config: EntraIdFoundrySignInConfig
  port: number
  state: string
  codeChallenge: string
}): string {
  const redirectUri = buildWorkforceIdentityCallbackUri(opts.port)
  const scope =
    opts.config.scope ??
    'https://cognitiveservices.azure.com/.default openid profile offline_access'
  const url = new URL(
    `https://login.microsoftonline.com/${encodeURIComponent(opts.config.tenantId)}/oauth2/v2.0/authorize`,
  )
  url.searchParams.set('client_id', opts.config.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('response_mode', 'query')
  url.searchParams.set('scope', scope)
  url.searchParams.set('state', opts.state)
  url.searchParams.set('code_challenge', opts.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/**
 * Official 2.1.340 (#153): Returns true when an Enterprise Admin Console
 * gateway/IdP sign-in session is active for Bedrock, Vertex, or Foundry, so
 * `/logout` is enabled on 3P cloud providers and clears org IdP credentials.
 */
export function hasEnterpriseAdminConsole3PIdpSession(): boolean {
  const providers: readonly GatewayIdpProviderKind[] = [
    'bedrock',
    'vertex',
    'foundry',
  ]
  return providers.some(p => getActiveGatewayIdpSession(p) !== undefined)
}

export function clearEnterpriseAdminConsoleIdpSessions(): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.byProvider.clear()
  slot.inFlightRefresh.clear()
}
