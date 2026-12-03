import { createHash, randomUUID, type UUID } from 'crypto'
import { validateUuid } from './uuid.js'

function isEnvTruthyLocal(envVar: string | boolean | undefined): boolean {
  if (!envVar) return false
  if (typeof envVar === 'boolean') return envVar
  const normalizedValue = envVar.toLowerCase().trim()
  return ['1', 'true', 'yes', 'on'].includes(normalizedValue)
}

/**
 * Official 2.1.334 (`chunk-9ty2jdw4.js` `r`): fixed UUIDv5 namespace for
 * deterministic session ID derivation from `CLAUDE_CODE_REMOTE_SESSION_ID`
 * and ingress URLs (#46).
 */
export const REMOTE_SESSION_UUID_NAMESPACE =
  '3ab19d7e-9f35-45c2-926e-75e271cc60b3'

/**
 * RFC 4122 UUIDv5 (SHA-1) matching official `EE(name, namespace)`.
 */
export function uuidv5(name: string, namespace: string): UUID {
  const nsHex = namespace.replace(/-/g, '')
  const nsBytes = Buffer.from(nsHex, 'hex')
  const nameBytes = Buffer.from(name, 'utf8')
  const hash = createHash('sha1').update(nsBytes).update(nameBytes).digest()
  // Version 5 (0101)
  hash[6] = (hash[6]! & 0x0f) | 0x50
  // RFC 4122 variant (10xx)
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as UUID
}

/** Official `zwe(s)` — deterministic UUIDv5 from arbitrary string. */
export function deriveDeterministicSessionUuid(seed: string): UUID {
  return uuidv5(seed.trim(), REMOTE_SESSION_UUID_NAMESPACE)
}

/**
 * Official `h2n()` — derive deterministic session UUID from
 * `CLAUDE_CODE_REMOTE_SESSION_ID` so local MCP servers see the same session ID
 * across Remote Control restarts (#46).
 */
export function deriveRemoteSessionUuid(
  env: NodeJS.ProcessEnv = process.env,
): UUID | null {
  const remoteId = env.CLAUDE_CODE_REMOTE_SESSION_ID?.trim()
  return remoteId ? uuidv5(remoteId, REMOTE_SESSION_UUID_NAMESPACE) : null
}

/**
 * Official `xEi()` — true when running as a nested child session without its
 * own `--sdk-url` (and not `claude mcp serve`).
 */
export function isNestedChildSession(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv ?? [],
): boolean {
  if (!isEnvTruthyLocal(env.CLAUDE_CODE_CHILD_SESSION)) return false
  if (deriveRemoteSessionUuid(env) === null) return false
  const dd = argv.indexOf('--')
  const head = argv.slice(0, dd === -1 ? undefined : dd)
  const hasSdkUrl = head.some((arg, i) =>
    arg === '--sdk-url'
      ? Boolean(head[i + 1])
      : arg.startsWith('--sdk-url=') && arg !== '--sdk-url=',
  )
  return !hasSdkUrl && !(argv[2] === 'mcp' && argv[3] === 'serve')
}

/**
 * Official `Fcr()` — root session ID derived from `CLAUDE_CODE_REMOTE_SESSION_ID`
 * unless this is a nested child session (or nested session IDs are disabled).
 */
export function deriveRootSessionIdFromRemoteEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv ?? [],
): UUID | null {
  if (
    isNestedChildSession(env, argv) &&
    !isEnvTruthyLocal(env.CLAUDE_CODE_DISABLE_NESTED_SESSION_ID)
  ) {
    return null
  }
  return deriveRemoteSessionUuid(env)
}

export type ParsedSessionUrl = {
  sessionId: UUID
  ingressUrl: string | null
  isUrl: boolean
  jsonlFile: string | null
  isJsonlFile: boolean
}

/**
 * Parses a session resume identifier which can be either:
 * - A URL containing session ID (e.g., https://api.example.com/v1/session_ingress/session/550e8400-e29b-41d4-a716-446655440000)
 * - A plain session ID (UUID)
 *
 * @param resumeIdentifier - The URL or session ID to parse
 * @returns Parsed session information or null if invalid
 */
export function parseSessionIdentifier(
  resumeIdentifier: string,
): ParsedSessionUrl | null {
  // Check for JSONL file path before URL parsing, since Windows absolute
  // paths (e.g., C:\path\file.jsonl) are parsed as valid URLs with C: as protocol
  if (resumeIdentifier.toLowerCase().endsWith('.jsonl')) {
    return {
      sessionId: randomUUID() as UUID,
      ingressUrl: null,
      isUrl: false,
      jsonlFile: resumeIdentifier,
      isJsonlFile: true,
    }
  }

  // Check if it's a plain UUID
  if (validateUuid(resumeIdentifier)) {
    return {
      sessionId: resumeIdentifier as UUID,
      ingressUrl: null,
      isUrl: false,
      jsonlFile: null,
      isJsonlFile: false,
    }
  }

  // Check if it's a URL
  try {
    const url = new URL(resumeIdentifier)
    // Official 2.1.334 (#455): a session title containing a colon (e.g.
    // "feat: add foo") parses as a schemed URI with an empty host. Reject
    // hostless URLs so `--resume` falls through to title resolution.
    if (url.host === '') {
      return null
    }

    // Official 2.1.334 (#46 `Sbo`): deterministic sessionId from
    // CLAUDE_CODE_REMOTE_SESSION_ID or the ingress URL via UUIDv5.
    return {
      sessionId:
        deriveRemoteSessionUuid() ??
        uuidv5(url.href, REMOTE_SESSION_UUID_NAMESPACE),
      ingressUrl: url.href,
      isUrl: true,
      jsonlFile: null,
      isJsonlFile: false,
    }
  } catch {
    // Not a valid URL
  }

  return null
}
