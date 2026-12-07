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

export type GatewayIdpProviderKind = 'firstParty' | 'bedrock'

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
  provider: 'gateway' | 'firstParty' | 'bedrock'
  url: string
  oidc: GatewayIdpOidcConfig
  organizationUuid?: string
  fetchedAt?: number
}): GatewayIdpConnection {
  return {
    identityProviderSignIn: true,
    provider: opts.provider === 'bedrock' ? 'bedrock' : 'firstParty',
    authScheme: 'bearer',
    silentRefresh: true,
    url: opts.url,
    oidc: opts.oidc,
    fetchedAt: opts.fetchedAt ?? Date.now(),
    ...(opts.organizationUuid !== undefined && {
      organizationUuid: opts.organizationUuid,
    }),
    takesPastedAddress: true,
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
}

const SECURE_STORAGE_GATEWAY_IDP_KEY = 'hybridGatewayIdpSessions'

const gatewayIdpSessionSlot = new HostSlot<{
  byProvider: Map<GatewayIdpProviderKind, StoredGatewayIdpSession>
  loadedProviders: Set<GatewayIdpProviderKind>
  storageOverride: GatewayIdpSecureStore | undefined
}>(() => ({
  byProvider: new Map(),
  loadedProviders: new Set(),
  storageOverride: undefined,
}))

export function setGatewayIdpSecureStoreForTesting(
  store: GatewayIdpSecureStore | undefined,
): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.storageOverride = store
  slot.loadedProviders.clear()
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
  if (conn.provider !== 'firstParty' && conn.provider !== 'bedrock')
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
    const gatewayUrl =
      bedrockProxyUrl ||
      env.CLAUDE_CODE_ORGANIZATION_GATEWAY_IDP_URL?.trim() ||
      env.ANTHROPIC_GATEWAY_IDP_URL?.trim() ||
      policy?.forceLoginGatewayUrl?.trim()
    const clientId = env.CLAUDE_CODE_GATEWAY_IDP_CLIENT_ID?.trim()
    const issuer = env.CLAUDE_CODE_GATEWAY_IDP_ISSUER?.trim()
    const authorizationEndpoint =
      env.CLAUDE_CODE_GATEWAY_IDP_AUTH_ENDPOINT?.trim()
    const tokenEndpoint = env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_ENDPOINT?.trim()
    if (!gatewayUrl || !clientId || (!issuer && !authorizationEndpoint)) {
      return undefined
    }
    const bearerTokenType =
      env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_TYPE === 'id_token'
        ? 'id_token'
        : env.CLAUDE_CODE_GATEWAY_IDP_TOKEN_TYPE === 'access_token'
          ? 'access_token'
          : undefined
    return createGatewayIdpConnection({
      provider: bedrockProxyUrl ? 'bedrock' : 'firstParty',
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
    })
  } catch {
    return undefined
  }
}

async function discoverOidcEndpoints(oidc: GatewayIdpOidcConfig): Promise<{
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
    res = await fetch(wellKnownUrl, {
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
  const { authorizationEndpoint, tokenEndpoint } = await discoverOidcEndpoints(
    connection.oidc,
  )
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
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Sign-in failed: ${parsed.error}`)
      if (!settled) {
        settled = true
        closeServer()
        rejectCode(new GatewayIdpError('callback', parsed.error))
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
  const redirectUri = `http://127.0.0.1:${address.port}${GATEWAY_IDP_CALLBACK_PATH}`
  const authorizationUrl = buildGatewayIdpAuthorizationUrl({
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
    const expiresInSec =
      typeof payload.expires_in === 'number' && payload.expires_in > 0
        ? payload.expires_in
        : 3600
    return {
      accessToken: payload.access_token,
      ...(typeof payload.id_token === 'string' && {
        idToken: payload.id_token,
      }),
      ...(typeof payload.refresh_token === 'string' && {
        refreshToken: payload.refresh_token,
      }),
      expiresAtMs: Date.now() + expiresInSec * 1000,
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
  slot.loadedProviders.add(connection.provider)
}

export function getActiveGatewayIdpSession(
  provider: GatewayIdpProviderKind,
): StoredGatewayIdpSession | undefined {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  const cached = slot.byProvider.get(provider)
  if (cached) return cached
  if (!slot.loadedProviders.has(provider)) {
    slot.loadedProviders.add(provider)
    try {
      const store = getGatewayIdpSecureStore()
      const data = store.read()
      const rawMap = data?.[SECURE_STORAGE_GATEWAY_IDP_KEY]
      if (
        typeof rawMap === 'object' &&
        rawMap !== null &&
        !Array.isArray(rawMap)
      ) {
        const candidate = (rawMap as Record<string, unknown>)[provider]
        if (isStoredGatewayIdpSession(candidate)) {
          slot.byProvider.set(provider, candidate)
          return candidate
        }
      }
    } catch {
      // Ignore secure storage read errors
    }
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
  return session.connection.oidc.bearerTokenType === 'id_token' &&
    session.tokens.idToken
    ? session.tokens.idToken
    : session.tokens.accessToken
}

export function clearActiveGatewayIdpSessionsForTesting(): void {
  const slot = gatewayIdpSessionSlot.of(getBootstrapSessionHost())
  slot.byProvider.clear()
  slot.loadedProviders.clear()
}
