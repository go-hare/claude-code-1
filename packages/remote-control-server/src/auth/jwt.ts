import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Lightweight JWT implementation using HMAC-SHA256.
 * No external dependencies — uses Node.js crypto.
 *
 * Token format: base64url(header).base64url(payload).base64url(signature)
 * Used for V2 worker authentication (session ingress / SSE / CCR).
 */

interface JwtPayload {
  session_id: string
  role: string
  iat: number
  exp: number
}

function base64url(data: string | Buffer): string {
  return Buffer.from(data as unknown as ArrayLike<number>)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function base64urlDecode(str: string): string {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(padded, 'base64').toString('utf-8')
}

function getSigningKeys(): string[] {
  return (process.env.RCS_API_KEYS ?? '')
    .split(',')
    .map(key => key.trim())
    .filter(Boolean)
}

function getSigningKeyOptional(): string | null {
  return getSigningKeys()[0] ?? null
}

export function hasJwtSigningKey(): boolean {
  return getSigningKeyOptional() !== null
}

function getSigningKey(): string {
  const key = getSigningKeyOptional()
  if (!key) throw new Error('No API key configured for JWT signing')
  return key
}

/** Generate a JWT for worker authentication. */
export function generateWorkerJwt(
  sessionId: string,
  expiresInSeconds: number,
): string {
  const header = { alg: 'HS256', typ: 'JWT' }
  const payload: JwtPayload = {
    session_id: sessionId,
    role: 'worker',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
  }

  const headerB64 = base64url(JSON.stringify(header))
  const payloadB64 = base64url(JSON.stringify(payload))
  const signingInput = `${headerB64}.${payloadB64}`

  const signature = createHmac('sha256', getSigningKey())
    .update(signingInput)
    .digest()

  return `${signingInput}.${base64url(signature)}`
}

/**
 * Verify a JWT and return its payload, or null if invalid/expired.
 * Uses timing-safe comparison to prevent timing attacks.
 */
export function verifyWorkerJwt(token: string): JwtPayload | null {
  const signingKeys = getSigningKeys()
  if (signingKeys.length === 0) return null

  const parts = token.split('.')
  if (parts.length !== 3) return null

  const [headerB64, payloadB64, signatureB64] = parts

  // Validate JWT header explicitly requires HS256 before trusting the token
  let header: unknown
  try {
    header = JSON.parse(base64urlDecode(headerB64))
  } catch {
    return null
  }
  if (
    !header ||
    typeof header !== 'object' ||
    (header as { alg?: unknown }).alg !== 'HS256'
  ) {
    return null
  }

  // Verify signature against ALL configured RCS_API_KEYS to support key rotation
  const signingInput = `${headerB64}.${payloadB64}`
  const actualSig = Buffer.from(
    signatureB64.replace(/-/g, '+').replace(/_/g, '/'),
    'base64',
  )
  let signatureMatches = false
  for (const key of signingKeys) {
    const expectedSig = createHmac('sha256', key).update(signingInput).digest()
    if (
      expectedSig.length === actualSig.length &&
      timingSafeEqual(expectedSig, actualSig)
    ) {
      signatureMatches = true
      break
    }
  }
  if (!signatureMatches) return null

  // Decode & validate payload (including mandatory `role === 'worker'`)
  try {
    const parsed: unknown = JSON.parse(base64urlDecode(payloadB64))
    if (!parsed || typeof parsed !== 'object') return null
    const payload = parsed as Partial<JwtPayload>
    if (
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      typeof payload.session_id !== 'string' ||
      payload.session_id.length === 0 ||
      payload.role !== 'worker'
    ) {
      return null
    }
    if (payload.exp < Math.floor(Date.now() / 1000)) return null
    return payload as JwtPayload
  } catch {
    return null
  }
}
