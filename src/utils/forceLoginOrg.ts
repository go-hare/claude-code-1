/**
 * densable 2.1.247 J$ & 2.1.335 (#21 `wws`) / 2.1.336 (#139 `bws`) pin helpers
 * for `forceLoginOrgUUID` and `allowedAdminConsoleOrgUUIDs`.
 *
 * Schema is `string | string[]`. Validation (`validateForceLoginOrg`) accepts
 * any listed org case-insensitively with whitespace trimmed.
 */

export function normalizeOrgUuid(uuid: string): string {
  return uuid.trim().toLowerCase()
}

/**
 * densable J$ — `typeof n === "string" ? [n] : n`.
 * `undefined` is the only unset. An empty array is a deny-all pin.
 */
export function normalizeForceLoginOrgUuids(pin: undefined): undefined
export function normalizeForceLoginOrgUuids(pin: string | string[]): string[]
export function normalizeForceLoginOrgUuids(
  pin: string | string[] | undefined,
): string[] | undefined
export function normalizeForceLoginOrgUuids(
  pin: string | string[] | undefined,
): string[] | undefined {
  if (pin === undefined) {
    return undefined
  }
  return typeof pin === 'string' ? [pin] : pin
}

/**
 * Official 2.1.335 (#21 `wws(e)`): case-insensitive trimmed UUID matching so
 * `forceLoginOrgUUID` written in capital letters still matches the user's org.
 */
export function matchesOrgUuidPin(
  tokenOrgUuid: string | undefined | null,
  permittedOrgUuids: readonly string[] | undefined,
): boolean {
  if (!tokenOrgUuid || !permittedOrgUuids || permittedOrgUuids.length === 0) {
    return false
  }
  const normalizedToken = normalizeOrgUuid(tokenOrgUuid)
  if (!normalizedToken) return false
  return permittedOrgUuids.some(
    allowed => normalizeOrgUuid(allowed) === normalizedToken,
  )
}

/**
 * Official 2.1.336 (#139 `bws()` `chunk-ff2rzxq8.js@437`):
 * Resolve the active org UUID pin for Enterprise Admin Console trust.
 * `forceLoginOrgUUID` takes precedence; `allowedAdminConsoleOrgUUIDs` applies
 * only when `forceLoginOrgUUID` is unset (and fail-closes on `[]`).
 */
export function resolveEffectiveOrgUuidPin(
  policy:
    | {
        forceLoginOrgUUID?: string | string[]
        allowedAdminConsoleOrgUUIDs?: string | string[]
      }
    | null
    | undefined,
):
  | { name: 'forceLoginOrgUUID'; orgs: string[] | undefined }
  | { name: 'allowedAdminConsoleOrgUUIDs'; orgs: string[] } {
  const forcePin = policy?.forceLoginOrgUUID
  if (forcePin !== undefined) {
    return {
      name: 'forceLoginOrgUUID',
      orgs: normalizeForceLoginOrgUuids(forcePin),
    }
  }
  const adminConsolePin = policy?.allowedAdminConsoleOrgUUIDs
  if (adminConsolePin !== undefined) {
    return {
      name: 'allowedAdminConsoleOrgUUIDs',
      orgs: normalizeForceLoginOrgUuids(adminConsolePin),
    }
  }
  return { name: 'forceLoginOrgUUID', orgs: undefined }
}

/**
 * Parse a raw `allowedAdminConsoleOrgUUIDs` managed setting value fail-closed:
 * invalid non-string / non-string-array values degrade to `[]` (deny all).
 */
export function parseAllowedAdminConsoleOrgUuidsFailClosed(
  raw: unknown,
): string[] | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'string') {
    return raw.trim() ? [raw] : []
  }
  if (Array.isArray(raw) && raw.every(item => typeof item === 'string')) {
    return raw
  }
  return []
}

/**
 * OAuth authorize URL takes one `orgUUID`. densable login sites only pass a
 * string pin (`typeof === "string"`); an array is left unhinted and J$ checks
 * after login.
 *
 * A 1-element array is the same pin as a string (`["uuid"]` vs `"uuid"`), so
 * we hint that UUID. Two or more stay unhinted: picking [0] would pre-select
 * one org when any listed org is permitted.
 */
export function oauthLoginOrgUUIDHint(
  pin: string | string[] | undefined,
  methodMismatch: boolean,
): string | undefined {
  if (methodMismatch) {
    return undefined
  }
  const permitted = normalizeForceLoginOrgUuids(pin)
  if (permitted === undefined || permitted.length !== 1) {
    return undefined
  }
  return permitted[0]
}
