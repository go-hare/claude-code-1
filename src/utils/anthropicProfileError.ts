/**
 * densable z_ / leftover 239 Cb — local credentials-file OAuth error.
 * oRr/DUr requires instanceof + statusCode === null.
 *
 * Extracted into a pure leaf module to break the
 * `anthropicProfile.ts ↔ wifCredentialRace.ts` cycle.
 */
export class AnthropicProfileOauthError extends Error {
  statusCode: number | null
  body: unknown
  requestId: string | null
  constructor(
    message: string,
    statusCode: number | null = null,
    body: unknown = null,
    requestId: string | null = null,
  ) {
    super(message)
    this.name = 'AnthropicProfileOauthError'
    this.statusCode = statusCode
    this.body = body
    this.requestId = requestId
  }
}
