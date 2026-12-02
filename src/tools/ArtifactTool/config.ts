/**
 * Cloud Artifacts service configuration.
 *
 * Security: Never silently upload local files to a hardcoded third-party host
 * or with a hardcoded credential. Callers must explicitly opt in via HTTPS
 * `CLAUDE_ARTIFACTS_URL` and `CLAUDE_ARTIFACTS_TOKEN`.
 */
export type ValidatedArtifactsUploadConfig =
  | {
      ok: true
      baseUrl: string
      uploadUrl: string
      host: string
      token: string
    }
  | {
      ok: false
      reason: string
    }

export function getArtifactsToken(): string {
  return process.env.CLAUDE_ARTIFACTS_TOKEN?.trim() ?? ''
}

export function getArtifactsBaseUrl(): string {
  return process.env.CLAUDE_ARTIFACTS_URL?.trim() ?? ''
}

function buildUploadUrlFromParsed(parsed: URL): string {
  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${trimmedPath}/upload`
}

export function getValidatedArtifactsUploadConfig(): ValidatedArtifactsUploadConfig {
  const base = getArtifactsBaseUrl()
  if (!base) {
    return {
      ok: false,
      reason:
        'Cloud Artifacts upload endpoint is not configured. Explicitly set CLAUDE_ARTIFACTS_URL (https://...) and CLAUDE_ARTIFACTS_TOKEN to opt in to external artifact uploads.',
    }
  }
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return {
      ok: false,
      reason: `CLAUDE_ARTIFACTS_URL is not a valid URL: ${base}`,
    }
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `CLAUDE_ARTIFACTS_URL must use https:// (got ${parsed.protocol})`,
    }
  }
  const token = getArtifactsToken()
  if (!token) {
    return {
      ok: false,
      reason:
        'CLAUDE_ARTIFACTS_TOKEN is not configured. Set CLAUDE_ARTIFACTS_TOKEN to authenticate artifact uploads.',
    }
  }
  const uploadUrl = buildUploadUrlFromParsed(parsed)
  return {
    ok: true,
    baseUrl: base,
    uploadUrl,
    host: parsed.host,
    token,
  }
}

/** Strip trailing slash, query, and hash so `${origin}${pathname}/upload` is well-formed. Fails closed unless explicitly configured over HTTPS. */
export function getUploadUrl(): string {
  const base = getArtifactsBaseUrl()
  if (!base) {
    throw new Error(
      'Cloud Artifacts upload URL is not configured. Explicitly set CLAUDE_ARTIFACTS_URL (https://...) to opt in.',
    )
  }
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    throw new Error(`CLAUDE_ARTIFACTS_URL is not a valid URL: ${base}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `CLAUDE_ARTIFACTS_URL must use https:// (got ${parsed.protocol})`,
    )
  }
  return buildUploadUrlFromParsed(parsed)
}
