import { homedir } from 'os'
import { basename, isAbsolute, sep } from 'path'
import { isBase64ImageBlockLocallyDamaged } from 'src/utils/imageResizer.js'
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
} from '@anthropic-ai/sdk'
import type {
  BetaMessage,
  BetaStopReason,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import {
  AFK_MODE_BETA_HEADER,
  CONTEXT_1M_BETA_HEADER,
  CONTEXT_MANAGEMENT_BETA_HEADER,
} from 'src/constants/betas.js'
import type { SDKAssistantMessageError } from 'src/entrypoints/agentSdkTypes.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from 'src/types/message.js'
import {
  detectActiveConsoleFallbackCredential,
  formatAntProfileFallbackWarning,
  getAnthropicApiKeyWithSource,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
  getSubscriptionType,
  isClaudeAISubscriber,
} from 'src/utils/auth.js'
import { stripGatewayUrlCredentials } from 'src/utils/gatewayLogin.js'
import {
  formatCyberSafeguardDefenseAccessNote,
  prependCyberVerificationNotice,
} from 'src/utils/refusalFallback.js'
import {
  createAssistantAPIErrorMessage,
  NO_RESPONSE_REQUESTED,
} from 'src/utils/messages.js'
import {
  getDefaultMainLoopModelSetting,
  isNonCustomOpusModel,
} from 'src/utils/model/model.js'
import { getModelStrings } from 'src/utils/model/modelStrings.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import { shouldBypassProxy } from 'src/utils/proxy.js'
import { getIsNonInteractiveSession } from 'src/bootstrap/state.js'
import {
  API_PDF_MAX_PAGES,
  PDF_TARGET_RAW_SIZE,
} from '../../constants/apiLimits.js'
import { getAWSRegion, isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { logForDebugging } from '../../utils/debug.js'
import { sanitizeInvisibleText } from '../../utils/plugins/escapeSafeText.js'
import { formatFileSize } from '../../utils/format.js'
import {
  formatAccountOnHoldUseMessage,
  getProfileAccountOnHold,
  isAccountOnHoldAppealLine,
  OAuthAccountOnHoldError,
  OAuthRefreshDeadError,
  OAuthRefreshLockTimeoutError,
} from '../../utils/accountOnHold.js'
import { parseEffortUnsupportedWhenThinkingDisabled } from '../../utils/effortThinkingGuard.js'
import { InvalidRequestHeaderValueError } from './invalidRequestHeader.js'
import {
  formatGenericRequestTooLargeMessage,
  formatStrippableMediaRequestTooLargeMessage,
  formatUnrecoverableRequestBodyErrorDetails,
  formatUnrecoverableRequestTooLargeMessage,
  tryClassifyRequestBodySize,
} from './requestBodySize.js'
import { ImageResizeError } from '../../utils/imageResizer.js'
import { ImageSizeError } from '../../utils/imageValidation.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  type ClaudeAILimits,
  getRateLimitErrorMessage,
  type OverageDisabledReason,
} from '../claudeAiLimits.js'
import { isCloudOrRemoteControlSession } from '../rateLimitMessages.js'
import { shouldProcessRateLimits } from '../rateLimitMocking.js' // Used for /mock-limits command
import {
  extractConnectionErrorDetails,
  formatAPIError,
  formatCertSignatureFailureCause,
  isCertSignatureFailureError,
} from './errorUtils.js'

import {
  isUseBedrockEnvEnabled,
  isAnthropicAwsProviderEnabled,
  isMantleProviderEnabled,
  isRemoteEnvEnabled,
} from '../../utils/residualFinalEnvGates.js'
export const API_ERROR_MESSAGE_PREFIX = 'API Error'

/** densable GKd / VKd / KKd / YKd — cloud provider auth fail prefixes */
export const AWS_CREDENTIALS_EXPIRED_MESSAGE =
  'AWS credentials expired or invalid'
export const AWS_AUTHENTICATION_FAILED_MESSAGE = 'AWS authentication failed'
export const GOOGLE_CLOUD_CREDENTIALS_EXPIRED_MESSAGE =
  'Google Cloud credentials expired or invalid'
export const GOOGLE_CLOUD_AUTHENTICATION_FAILED_MESSAGE =
  'Google Cloud authentication failed'

// ---------------------------------------------------------------------------
// #922: CLAUDE_BG_GATEWAY_WITHHELD (official HTr / bvn / jEs / WEs)
// ---------------------------------------------------------------------------

const BG_GATEWAY_WITHHELD_MAX_DIR_LEN = 1024
const BG_GATEWAY_WITHHELD_DIR_RE = /^[\p{L}\p{M}\p{N}/\\._~+@,:=-]+$/u
const BG_GATEWAY_WITHHELD_PREFIX =
  "No LLM gateway: a gateway set in your shell isn't passed to a session opened from another folder."

function contractHomePathForDisplay(p: string): string {
  const home = homedir()
  if (p === home) return '~'
  if (p.startsWith(home + sep)) return '~' + p.slice(home.length)
  return p
}

export function isBgGatewayWithheld(): boolean {
  return (
    process.env.CLAUDE_CODE_SESSION_KIND === 'bg' &&
    Boolean(process.env.CLAUDE_BG_GATEWAY_WITHHELD) &&
    !process.env.ANTHROPIC_BASE_URL
  )
}

function getBgGatewayWithheldDir(): string | undefined {
  const dir = process.env.CLAUDE_BG_GATEWAY_WITHHELD
  return dir &&
    dir.length <= BG_GATEWAY_WITHHELD_MAX_DIR_LEN &&
    isAbsolute(dir) &&
    BG_GATEWAY_WITHHELD_DIR_RE.test(dir)
    ? contractHomePathForDisplay(dir)
    : undefined
}

function formatBgRespawnCommand(): string {
  const id = process.env.CLAUDE_JOB_DIR && basename(process.env.CLAUDE_JOB_DIR)
  return id && /^[A-Za-z0-9_-]{1,64}$/.test(id)
    ? `\`claude respawn ${id}\``
    : '`claude respawn <id>` (the id is in the agents view)'
}

export function getBgGatewayWithheldMessage(): string {
  const dir = getBgGatewayWithheldDir() ?? "this session's own folder"
  return `${BG_GATEWAY_WITHHELD_PREFIX} To fix, run ${formatBgRespawnCommand()} from ${dir} in another terminal where your gateway is set, or set ANTHROPIC_BASE_URL and its API key or token in a settings file's env block.`
}

export function isBgGatewayWithheldMessage(message: string): boolean {
  return message.startsWith(`${BG_GATEWAY_WITHHELD_PREFIX} To fix, run `)
}

export function getBgGatewayWithheldShortMessage(): string {
  return `No LLM gateway: opened from another folder · respawn from ${getBgGatewayWithheldDir() ?? 'its own folder'}`
}

// ---------------------------------------------------------------------------
// #1100: Safe service error detail extraction (official JL / vz / n9n / e5t)
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI_SEQ_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences
  /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\]PX^_][^\x1b\x07]*(?:\x07|\x1b\\)/g
const INVISIBLE_CHARS =
  '\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\u2028\\u2029\\p{Default_Ignorable_Code_Point}\\u2800'
const NON_PLAIN_RE = new RegExp(`[^\\S ]|[${INVISIBLE_CHARS}]`, 'u')
const LEADING_JOINER_RE = /(?<![^\s\p{P}])\p{M}+/gu

function stripAnsiLimited(text: string): string {
  let out = text
  for (let i = 0; i < 4; i++) {
    const next = out.replace(ANSI_SEQ_RE, '')
    if (next === out) break
    out = next
  }
  return out
}

export function isPlainSingleLineDetail(text: string, maxLen: number): boolean {
  if (text.length > maxLen || NON_PLAIN_RE.test(text)) return false
  const cleaned = sanitizeInvisibleText(
    stripAnsiLimited(text.slice(0, maxLen)),
    ' ',
    { keepEmojiJoiners: true },
  )
    .replace(/ {2,}/g, ' ')
    .trim()
    .normalize('NFC')
    .replace(/[`\uff40\u02cb\u1fef\u2035]/g, "'")
    .replace(LEADING_JOINER_RE, '')
  return cleaned === text.replaceAll('`', "'")
}

export function extractServiceErrorMessage(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  if ('message' in data && typeof data.message === 'string') {
    return data.message
  }
  if (
    'error' in data &&
    data.error !== null &&
    typeof data.error === 'object' &&
    'message' in data.error &&
    typeof data.error.message === 'string'
  ) {
    return data.error.message
  }
  return undefined
}

export function sanitizeServiceErrorDetail(
  text: string,
  source: string,
): string | undefined {
  if (isPlainSingleLineDetail(text, 1024)) return text
  logForDebugging(
    `[error-detail] left the service's text (${source}) out of the error shown: it has ${text.length} UTF-16 units and is not one plain line of at most 1,024 units`,
  )
  logEvent('tengu_service_error_detail_not_plain', {
    length: text.length,
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return undefined
}

export function extractSafeServiceErrorDetail(
  data: unknown,
): string | undefined {
  const msg = extractServiceErrorMessage(data)
  return msg ? sanitizeServiceErrorDetail(msg, 'error_message') : undefined
}

/**
 * densable Cre — permanent auth-failure prefixes that should not be long-retried
 * by compact / reactive paths (startsWith KKd/YKd/GKd/VKd or API Error).
 */
export function startsWithApiErrorPrefix(text: string): boolean {
  return (
    text.startsWith(API_ERROR_MESSAGE_PREFIX) ||
    text.startsWith(`Please run /login · ${API_ERROR_MESSAGE_PREFIX}`) ||
    text.startsWith(AWS_CREDENTIALS_EXPIRED_MESSAGE) ||
    text.startsWith(AWS_AUTHENTICATION_FAILED_MESSAGE) ||
    text.startsWith(GOOGLE_CLOUD_CREDENTIALS_EXPIRED_MESSAGE) ||
    text.startsWith(GOOGLE_CLOUD_AUTHENTICATION_FAILED_MESSAGE)
  )
}
export const PROMPT_TOO_LONG_ERROR_MESSAGE = 'Prompt is too long'

export function isPromptTooLongMessage(msg: AssistantMessage): boolean {
  if (!msg.isApiErrorMessage) {
    return false
  }
  const content = msg.message!.content
  if (!Array.isArray(content)) {
    return false
  }
  return content.some(
    block =>
      block.type === 'text' &&
      block.text.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE),
  )
}

/**
 * True when a raw API/SDK error string is a context-window / prompt-length
 * overflow (Anthropic, Vertex, OpenAI, Grok, etc.).
 *
 * Anthropic/Vertex: "prompt is too long: N tokens > M maximum"
 * OpenAI/Grok-style: "This model's maximum prompt length is M but the request contains N tokens."
 *
 * Used by getAssistantMessageFromError so reactive compact can withhold + n8o
 * instead of surfacing a raw API Error 400 that the user retries with 「继续」.
 */
const PROMPT_TOO_LONG_EXCLUSIONS = [
  'policy_blocked',
  'dlp_request_denied',
  'string too long. expected a string with maximum length',
  'expected maxlength',
]

/**
 * Official 2.1.325 #2265 (`RR` / `AOs`) — third-party gateway and Azure
 * Foundry context-length error phrases that should normalize to
 * `PROMPT_TOO_LONG_ERROR_MESSAGE` so reactive compaction triggers instead of
 * failing every turn with a raw 400.
 */
const GATEWAY_CONTEXT_LENGTH_PHRASES = [
  'maximum context length',
  'max context length',
  'context_length_exceeded',
  'exceeds the context window',
  'contextwindowexceedederror',
  'longer than the maximum model length',
  "longer than the model's context length",
  'exceeds the available context size',
  'exceeds the maximum number of tokens allowed',
  'exceeded model token limit',
  'input token length too long',
  'input tokens exceed the configured limit',
  'maximum context limit',
  'maximum prompt length',
  'max prompt length',
  'prompt exceeds max length',
  'tokens in request more than max tokens allowed',
  'range of input length should be',
  'context window exceeds limit',
  'but model only supports up to',
  'reduce the length of the messages',
  '`inputs` tokens + `max_new_tokens` must be',
  'context exceeds your deployment',
]

const MEDIA_OR_FILTER_EXCLUSIONS = [
  'output blocked by content filtering policy',
  'could not process image',
  'image exceeds',
  'image dimensions exceed',
  'could not process pdf',
  'pdf pages',
]

const PROMPT_TOO_LONG_ERROR_STATUSES: ReadonlySet<number | undefined> = new Set(
  [undefined, 400, 413, 422],
)

function hasCapabilityRejectedToken(raw: string, token: string): boolean {
  const prefix = `capability_rejected: ${token}`
  let pos = 0
  for (;;) {
    const idx = raw.indexOf(prefix, pos)
    if (idx === -1) return false
    const next = raw[idx + prefix.length]
    if (next === undefined || !/[A-Za-z0-9_:.-]/.test(next)) return true
    pos = idx + 1
  }
}

function isDirectPromptTooLongMessage(lower: string): boolean {
  return (
    lower.includes('prompt is too long') ||
    lower.includes('input is too long for requested model')
  )
}

/**
 * densable 2.1.314 jOr — Bedrock "400 Input is too long." (or JSON {"message":"Input is too long."})
 * without policy_blocked.
 */
export function isBedrockInputTooLongMessage(raw: string): boolean {
  const trimmed = raw.trim().replace(/^400 /, '')
  if (trimmed.startsWith('{')) {
    return (
      /"message":\s*"input is too long\.?"/i.test(trimmed) &&
      !trimmed.includes('"policy_blocked"')
    )
  }
  return /^input is too long\.?$/i.test(trimmed)
}

/**
 * Official 2.1.326 (#50) `F4r` / `M7s` / `yBe`: Vertex AI 30MB HTTP 400 size
 * limit errors ("The request size (X bytes) exceeds 30MB limit." — plain,
 * JSON-wrapped, or double-escaped Vertex FAILED_PRECONDITION JSON).
 */
const VERTEX_REQUEST_SIZE_LIMIT_BODY =
  'the (?:request|message) size \\(\\d+ bytes\\) exceeds [\\d.]+ ?MB limit\\.?'
const VERTEX_REQUEST_SIZE_LIMIT_PLAIN_OR_JSON_RE = new RegExp(
  `^(?:400\\s+)?(?:${VERTEX_REQUEST_SIZE_LIMIT_BODY}\\s*$|\\[?\\{[^{}]*"error":\\{[^{}]*"message":"${VERTEX_REQUEST_SIZE_LIMIT_BODY})`,
  'i',
)
const VERTEX_REQUEST_SIZE_LIMIT_ESCAPED_RE = new RegExp(
  `"status"\\s*:\\s*"FAILED_PRECONDITION"[\\s\\S]*?${VERTEX_REQUEST_SIZE_LIMIT_BODY}|${VERTEX_REQUEST_SIZE_LIMIT_BODY}[\\s\\S]*?"status"\\s*:\\s*"FAILED_PRECONDITION"`,
  'i',
)

export function isVertexRequestSizeLimitMessage(raw: string): boolean {
  if (raw.includes('policy_blocked') || raw.includes('dlp_request_denied')) {
    return false
  }
  const trimmed = raw.trim()
  if (VERTEX_REQUEST_SIZE_LIMIT_PLAIN_OR_JSON_RE.test(trimmed)) {
    return true
  }
  const unescaped = trimmed.replace(/\\"/g, '"')
  if (
    VERTEX_REQUEST_SIZE_LIMIT_PLAIN_OR_JSON_RE.test(unescaped) ||
    VERTEX_REQUEST_SIZE_LIMIT_ESCAPED_RE.test(unescaped)
  ) {
    return true
  }
  return false
}

export function isVertexRequestSizeLimitError(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  if (error.status !== 400) return false
  return isVertexRequestSizeLimitMessage(error.message)
}

function messagesContainMediaBlocks(
  messages?: readonly { type: string; message?: unknown }[],
): boolean {
  if (!messages) return false
  for (const msg of messages) {
    if (msg.type !== 'user') continue
    const content = (msg.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<{
      type?: unknown
      content?: unknown
    }>) {
      if (block.type === 'image' || block.type === 'document') return true
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const sub of block.content as Array<{ type?: unknown }>) {
          if (sub.type === 'image' || sub.type === 'document') return true
        }
      }
    }
  }
  return false
}

/**
 * Official 2.1.326 (#47) `F7s` / `qir` / `c9t`: parse exact message, content,
 * and nested tool_result content index from a 400 media/PDF rejection so batch
 * PDF calls drop ONLY the failing PDF rather than every PDF in the batch.
 */
export type MediaErrorLocation = {
  messageIdx?: number
  contentIdx?: number
  nestedContentIdx?: number
  kind: 'image' | 'document'
}

const IMAGE_REJECTION_HINTS = [
  'could not process image',
  'image exceeds',
  'image dimensions exceed',
]

const DOCUMENT_REJECTION_HINTS = [
  'could not process pdf',
  'the pdf specified was not valid',
  'pdf is password protected',
  'pdf pages',
  'maximum of',
]

/**
 * Official 2.1.333 (#269 `xMe`): sanitize and cap an API 400 error reason
 * before embedding it into a media-removal placeholder.
 *
 * Uses a line-anchored regex (`/^.../m`), linear trailing `"}` stripping (no
 * backtracking `/["}]+\s*$/`), and a 200-char cap so a gateway 400 error that
 * quotes an entire multi-MB image/PDF request body never freezes the event loop
 * or bloats the conversation.
 */
export function formatMediaRemovedReasonText(reasonText: string): string {
  // Scan only a bounded prefix for the path prefix and reason snippet so a
  // multi-MB gateway error quoting the whole base64 payload cannot stall.
  const bounded =
    reasonText.length > 8192 ? reasonText.slice(0, 8192) : reasonText
  const strippedPrefix = bounded.replace(
    /^.*messages[.[]\d+[\].]+content[.[]\d+[\].]+\S*:?\s*/m,
    '',
  )
  let end = strippedPrefix.trimEnd().length
  while (
    end > 0 &&
    (strippedPrefix[end - 1] === '"' || strippedPrefix[end - 1] === '}')
  ) {
    end--
  }
  const normalized = strippedPrefix.slice(0, end).replace(/\s+/g, ' ').trim()
  return normalized.length > 200
    ? `${normalized.slice(0, 199)}\u2026`
    : normalized
}

export function parseMediaErrorLocation(
  errorMessage: string,
): MediaErrorLocation | undefined {
  // Official 2.1.333 (#269): bound error.message scanning so a gateway 400
  // error quoting an entire multi-MB image/PDF request back does not freeze
  // regex/toLowerCase processing.
  const bounded =
    errorMessage.length > 16_384 ? errorMessage.slice(0, 16_384) : errorMessage
  const match = bounded.match(
    /messages[.[](\d+)[\].]+content[.[](\d+)[\].]+(?:tool_result[.[]content[.[](\d+)[\].]+)?(image|document|pdf)/i,
  )
  if (match) {
    return {
      messageIdx: Number(match[1]),
      contentIdx: Number(match[2]),
      ...(match[3] !== undefined && { nestedContentIdx: Number(match[3]) }),
      kind: match[4]!.toLowerCase() === 'image' ? 'image' : 'document',
    }
  }
  const lower = bounded.toLowerCase()
  if (IMAGE_REJECTION_HINTS.some(h => lower.includes(h))) {
    return { kind: 'image' }
  }
  if (DOCUMENT_REJECTION_HINTS.some(h => lower.includes(h))) {
    return { kind: 'document' }
  }
  return undefined
}

export function stripTargetedMediaBlock<T extends Message>(
  messages: readonly T[],
  loc: Required<Pick<MediaErrorLocation, 'messageIdx' | 'contentIdx'>> &
    Pick<MediaErrorLocation, 'nestedContentIdx' | 'kind'>,
  reasonText?: string,
): { messages: T[]; removed: boolean; toolUseId?: string } {
  const targetMsg = messages[loc.messageIdx]
  if (!targetMsg || targetMsg.type !== 'user' || !targetMsg.message) {
    return { messages: [...messages], removed: false }
  }
  const targetMessageBody = targetMsg.message
  const contentArr = targetMessageBody.content
  if (!Array.isArray(contentArr)) {
    return { messages: [...messages], removed: false }
  }
  const block = contentArr[loc.contentIdx]
  if (!block || typeof block !== 'object') {
    return { messages: [...messages], removed: false }
  }

  const label = loc.kind === 'document' ? 'PDF document' : 'image'
  const sanitizedReason = reasonText
    ? formatMediaRemovedReasonText(reasonText)
    : ''
  const replacementText = sanitizedReason
    ? `[${label} removed because the API rejected it: ${sanitizedReason}]`
    : `[${label} removed because the API rejected it]`
  const replacement = { type: 'text' as const, text: replacementText }

  let nextBlock: unknown = block
  let removed = false
  let toolUseId: string | undefined

  if (block.type === loc.kind) {
    nextBlock = replacement
    removed = true
  } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
    if (loc.nestedContentIdx !== undefined) {
      const nested = block.content[loc.nestedContentIdx]
      if (nested && typeof nested === 'object' && nested.type === loc.kind) {
        const nextNested = block.content.map((item, idx) =>
          idx === loc.nestedContentIdx ? replacement : item,
        )
        nextBlock = { ...block, content: nextNested }
        removed = true
        const docCount = block.content.filter(
          i => typeof i === 'object' && i !== null && i.type === loc.kind,
        ).length
        if (docCount === 1) {
          toolUseId = block.tool_use_id
        }
      }
    } else {
      // Official 2.1.354 (#64): when a tool_result holds multiple images and
      // the API didn't pinpoint `nestedContentIdx`, strip ONLY locally damaged
      // image(s) if any are detected so valid sibling images are kept.
      const hasLocallyDamagedImage =
        loc.kind === 'image' &&
        block.content.some(
          item =>
            typeof item === 'object' &&
            item !== null &&
            item.type === 'image' &&
            isBase64ImageBlockLocallyDamaged(item),
        )
      let changed = false
      const nextNested = block.content.map(item => {
        if (
          typeof item === 'object' &&
          item !== null &&
          item.type === loc.kind &&
          (!hasLocallyDamagedImage || isBase64ImageBlockLocallyDamaged(item))
        ) {
          changed = true
          return replacement
        }
        return item
      })
      if (changed) {
        nextBlock = { ...block, content: nextNested }
        removed = true
        if (!hasLocallyDamagedImage) {
          toolUseId = block.tool_use_id
        }
      }
    }
  }

  if (!removed) {
    return { messages: [...messages], removed: false }
  }

  const nextMsg = {
    ...targetMsg,
    message: {
      ...targetMessageBody,
      content: contentArr.map((b, idx) =>
        idx === loc.contentIdx ? nextBlock : b,
      ),
    },
  } as T

  return {
    messages: messages.map((m, idx) => (idx === loc.messageIdx ? nextMsg : m)),
    removed: true,
    toolUseId,
  }
}

/**
 * Official 2.1.326 (#63) `tye` / `vas`: detect non-origin Cloudflare HTTP 403
 * block pages (no valid Anthropic `request-id`, with `cf-ray` or Cloudflare
 * `server` header, and non-JSON `{ type: "error" }` body) so startup / API
 * paths do not falsely tell users to sign in again.
 */
export const NETWORK_EDGE_BLOCKED_MESSAGE =
  "Request was blocked before it reached Anthropic's API, so signing in to Claude again won't help. A VPN, proxy or firewall, a network or region limit, or a problem at Anthropic may be the cause. Check your VPN or network, try again in a few minutes, or contact your administrator."

export function classifyNonOriginBlockHeaders(
  getHeader: (name: string) => string | null | undefined,
): 'nonorigin_cf' | null {
  const reqId = (
    getHeader('request-id') ??
    getHeader('x-request-id') ??
    ''
  ).trim()
  if (reqId.length > 0 && /^req_[A-Za-z0-9]+/.test(reqId)) {
    return null
  }
  const cfRay = (getHeader('cf-ray') ?? '').trim()
  const server = (getHeader('server') ?? '').trim()
  if (cfRay.length > 0 || /cloudflare/i.test(server)) {
    return 'nonorigin_cf'
  }
  return null
}

export function isNonOriginCloudflare403Error(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status =
    error instanceof APIError
      ? error.status
      : ((error as { status?: number; response?: { status?: number } })
          .status ??
        (error as { response?: { status?: number } }).response?.status)
  if (status !== 403) return false

  const body =
    error instanceof APIError
      ? error.error
      : (error as { response?: { data?: unknown } }).response?.data
  if (
    body &&
    typeof body === 'object' &&
    (body as { type?: unknown }).type === 'error'
  ) {
    return false
  }

  const headers =
    error instanceof APIError
      ? error.headers
      : ((error as { headers?: unknown; response?: { headers?: unknown } })
          .headers ??
        (error as { response?: { headers?: unknown } }).response?.headers)
  if (!headers || typeof headers !== 'object') {
    return false
  }
  const getHeader = (name: string): string | null | undefined => {
    if (
      'get' in headers &&
      typeof (headers as { get?: unknown }).get === 'function'
    ) {
      return (headers as { get(k: string): string | null }).get(name)
    }
    const rec = headers as Record<string, unknown>
    const direct = rec[name] ?? rec[name.toLowerCase()]
    return typeof direct === 'string' ? direct : undefined
  }
  return classifyNonOriginBlockHeaders(getHeader) === 'nonorigin_cf'
}

/**
 * Official 2.1.326 (#265) `gds` / `hds`: Console sign-in refused because the
 * org disabled API key authentication. Tell the user to run `/login` (CLI)
 * or sign in again with claude.ai (Desktop), not an admin setting.
 */
export function isApiKeyAuthDisabledManagedKeyError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 403) return false
  if (
    !error.message.toLowerCase().includes('api key authentication is disabled')
  ) {
    return false
  }
  try {
    return getAnthropicApiKeyWithSource().source === '/login managed key'
  } catch {
    return false
  }
}

export function getApiKeyAuthDisabledMessage(
  isDesktop = process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
    process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop-3p',
): string {
  // Official 2.1.336 (#154): do not suggest `/login` to claude.ai when signed
  // into an Enterprise Admin Console org.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isEnterpriseAdminConsoleSignIn } =
      require('../../utils/auth.js') as typeof import('../../utils/auth.js')
    if (isEnterpriseAdminConsoleSignIn()) {
      return 'Your organization has disabled API key authentication · Contact your administrator to check your Enterprise Admin Console sign-in settings'
    }
  } catch {
    // Optional auth lookup
  }
  return isDesktop
    ? 'Your organization has disabled API key authentication · Sign in again with your claude.ai account'
    : 'Your organization has disabled API key authentication · Run /login to sign in with your claude.ai account'
}

/**
 * Official 2.1.336 (#154 `iCe()`): format an authentication failure message,
 * suppressing the `/login` prompt suggestion when signed into an Enterprise
 * Admin Console organization.
 */
export function formatAuthErrorWithoutInapplicableLogin(
  safeAuthMessage: string,
  opts?: { isNonInteractive?: boolean; isEnterpriseAdminConsole?: boolean },
): string {
  const nonInteractive = opts?.isNonInteractive ?? getIsNonInteractiveSession()
  let isAdminConsole = opts?.isEnterpriseAdminConsole
  if (isAdminConsole === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isEnterpriseAdminConsoleSignIn } =
        require('../../utils/auth.js') as typeof import('../../utils/auth.js')
      isAdminConsole = isEnterpriseAdminConsoleSignIn()
    } catch {
      isAdminConsole = false
    }
  }
  if (isAdminConsole) {
    return `Authentication failed for your organization sign-in · ${API_ERROR_MESSAGE_PREFIX}: ${safeAuthMessage}`
  }
  return nonInteractive
    ? `Failed to authenticate. ${API_ERROR_MESSAGE_PREFIX}: ${safeAuthMessage}`
    : `Please run /login · ${API_ERROR_MESSAGE_PREFIX}: ${safeAuthMessage}`
}

/**
 * Official 2.1.336 (#213): append AWS GovCloud FIPS Bedrock network guidance
 * when running Bedrock in `us-gov-*` without a custom base URL.
 */
export function appendGovCloudBedrockFipsHintIfNeeded(
  message: string,
  region: string | undefined | null,
  explicitBaseUrl?: string | null,
): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { formatGovCloudBedrockFipsHint, resolveOrganizationBedrockFipsUrl } =
    require('../../utils/model/bedrock.js') as typeof import('../../utils/model/bedrock.js')
  if (!region || !resolveOrganizationBedrockFipsUrl(region, explicitBaseUrl)) {
    return message
  }
  return `${message}${formatGovCloudBedrockFipsHint(region)}`
}

export function isPromptTooLongErrorMessage(raw: string): boolean {
  const lower = raw.toLowerCase()
  if (isDirectPromptTooLongMessage(lower)) return true
  if (hasCapabilityRejectedToken(raw, 'prompt_too_long')) return true
  if (isBedrockInputTooLongMessage(raw)) return true
  if (PROMPT_TOO_LONG_EXCLUSIONS.some(ex => lower.includes(ex))) return false
  if (MEDIA_OR_FILTER_EXCLUSIONS.some(ex => lower.includes(ex))) return false
  // densable z$r: "input length and `max_tokens` exceed context limit"
  if (
    lower.includes('input length and') &&
    lower.includes('exceed context limit')
  ) {
    return true
  }
  // Gemini / Vertex AI:
  // - "The input token count exceeds the maximum number of tokens allowed 1048576."
  // - "The input token count (1052341) exceeds the maximum number of tokens allowed (1048576)"
  if (
    (lower.includes('input token count') && lower.includes('exceed')) ||
    lower.includes('exceeds the maximum number of tokens')
  ) {
    return true
  }
  // Official 2.1.325 #2265 (`RR` / `AOs`): OpenAI / Azure Foundry / LiteLLM /
  // Bedrock gateways / vLLM / TGI / xAI / DeepSeek context-length overflow errors
  if (GATEWAY_CONTEXT_LENGTH_PHRASES.some(phrase => lower.includes(phrase))) {
    return true
  }
  // "request contains N tokens" near context/prompt length wording
  if (
    lower.includes('request contains') &&
    lower.includes('token') &&
    (lower.includes('prompt') || lower.includes('context'))
  ) {
    return true
  }
  return false
}

/**
 * Parse actual/limit token counts from a raw prompt-too-long API error
 * message like "prompt is too long: 137500 tokens > 135000 maximum" or
 * "maximum prompt length is 500000 but the request contains 500193 tokens".
 * The raw string may be wrapped in SDK prefixes or JSON envelopes, or
 * have different casing (Vertex), so this is intentionally lenient.
 */
export function parsePromptTooLongTokenCounts(rawMessage: string): {
  actualTokens: number | undefined
  limitTokens: number | undefined
} {
  // Anthropic / Vertex
  let match = rawMessage.match(
    /prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i,
  )
  if (match) {
    return {
      actualTokens: parseInt(match[1]!, 10),
      limitTokens: parseInt(match[2]!, 10),
    }
  }
  // Gemini with both counts: "The input token count (1052341) exceeds the maximum number of tokens allowed (1048576)"
  match = rawMessage.match(
    /input token count[^\d]*(\d+)[\s\S]*?exceeds[^\d]*(\d+)/i,
  )
  if (match) {
    return {
      actualTokens: parseInt(match[1]!, 10),
      limitTokens: parseInt(match[2]!, 10),
    }
  }
  // OpenAI / Grok: maximum prompt/context length is LIMIT … request contains / resulted in / requested ACTUAL
  match = rawMessage.match(
    /maximum (?:prompt|context) length is\s*(\d+)[\s\S]*?(?:request contains|resulted in|requested)\s*(\d+)\s*tokens?/i,
  )
  if (match) {
    return {
      limitTokens: parseInt(match[1]!, 10),
      actualTokens: parseInt(match[2]!, 10),
    }
  }
  // Alternate order: request contains N … maximum … M
  match = rawMessage.match(
    /request contains\s*(\d+)\s*tokens?[\s\S]*?maximum[^\d]*(\d+)/i,
  )
  if (match) {
    return {
      actualTokens: parseInt(match[1]!, 10),
      limitTokens: parseInt(match[2]!, 10),
    }
  }
  // Gemini limit-only form: "The input token count exceeds the maximum number of tokens allowed 1048576."
  match = rawMessage.match(
    /exceeds the maximum number of tokens allowed[^\d]*(\d+)/i,
  )
  if (match) {
    return {
      actualTokens: undefined,
      limitTokens: parseInt(match[1]!, 10),
    }
  }
  return {
    actualTokens: undefined,
    limitTokens: undefined,
  }
}

/**
 * Returns how many tokens over the limit a prompt-too-long error reports,
 * or undefined if the message isn't PTL or its errorDetails are unparseable.
 * Reactive compact uses this gap to jump past multiple groups in one retry
 * instead of peeling one-at-a-time.
 */
export function getPromptTooLongTokenGap(
  msg: AssistantMessage,
): number | undefined {
  if (!isPromptTooLongMessage(msg) || !msg.errorDetails) {
    return undefined
  }
  const { actualTokens, limitTokens } = parsePromptTooLongTokenCounts(
    msg.errorDetails as string,
  )
  if (actualTokens === undefined || limitTokens === undefined) {
    return undefined
  }
  const gap = actualTokens - limitTokens
  return gap > 0 ? gap : undefined
}

/**
 * densable Gvg / l8o — media / request-body size rejections. densable recovery
 * withholds via r8o then n8o (full tryReactiveCompact), not a separate
 * query-level stripImagesFromMessages path (stripImages is compact hygiene).
 *
 * Patterns MUST stay in sync with getAssistantMessageFromError branches that
 * populate errorDetails (PDF / image / many-image / densable 413 X8i
 * `request_too_large: …`). Closed loop: errorDetails is only set after those
 * branches matched; API wording drift degrades gracefully (undefined details).
 */
function isMediaSizeError(raw: string): boolean {
  return (
    raw.includes('request_too_large') ||
    (raw.includes('image exceeds') && raw.includes('maximum')) ||
    (raw.includes('image dimensions exceed') && raw.includes('many-image')) ||
    /maximum of \d+ PDF pages/.test(raw)
  )
}

/**
 * Message-level predicate: is this assistant message a media-size rejection?
 * Parallel to isPromptTooLongMessage. Checks errorDetails (the raw API error
 * string populated by the getAssistantMessageFromError branches at ~L523/560/573)
 * rather than content text, since media errors have per-variant content strings.
 */
export function isMediaSizeErrorMessage(msg: AssistantMessage): boolean {
  return (
    msg.isApiErrorMessage === true &&
    msg.errorDetails !== undefined &&
    isMediaSizeError(msg.errorDetails as string)
  )
}
export const CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE = 'Credit balance is too low'
export const INVALID_API_KEY_ERROR_MESSAGE = 'Not logged in · Please run /login'
export const INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL =
  'Invalid API key · Fix external API key'
/** densable `P0n` — official `lb` default when the bad header is an auth token. */
export const INVALID_AUTH_TOKEN_ERROR_MESSAGE =
  'Invalid auth token · Fix external auth token'
/** densable `x0n` — official `lb` when `source==="ANTHROPIC_CUSTOM_HEADERS"`. */
export const INVALID_CUSTOM_HEADERS_ERROR_MESSAGE =
  'Invalid ANTHROPIC_CUSTOM_HEADERS · Fix the environment variable'
/** densable `I0n` — official `lb` when `header==="other"`. */
export const INVALID_REQUEST_HEADER_ERROR_MESSAGE =
  'Invalid request header from the environment · Fix the environment variable'

/**
 * densable 2.1.243 `J$a` — Gx `Ox` (red line, before `Kx`).
 * Official `lb` builds `${base} · ${error.message}`, so the match is
 * `startsWith(`${base} · `)` (base already contains a middot).
 */
export function isInvalidExternalCredentialSuffix(text: string): boolean {
  return [
    INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL,
    INVALID_AUTH_TOKEN_ERROR_MESSAGE,
    INVALID_CUSTOM_HEADERS_ERROR_MESSAGE,
    INVALID_REQUEST_HEADER_ERROR_MESSAGE,
  ].some(base => text.startsWith(`${base} · `))
}

/**
 * densable 2.1.243 Gx: `Rle || Lx(text) || wx(text)` → `Kx`.
 * Import map: `Ox=J$a`, `Lx=NR`, `wx=he`.
 */
export function shouldRenderClientGeneratedErrorLine(
  isApiError: boolean,
  text: string,
): boolean {
  return (
    isApiError ||
    startsWithApiErrorPrefix(text) ||
    isAccountOnHoldAppealLine(text)
  )
}
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH =
  'Your ANTHROPIC_API_KEY belongs to a disabled organization · Unset the environment variable to use your subscription instead'
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY =
  'Your ANTHROPIC_API_KEY belongs to a disabled organization · Update or unset the environment variable'
export const TOKEN_REVOKED_ERROR_MESSAGE =
  'OAuth token revoked · Please run /login'
/** densable 2.1.248 `h5t` — interactive Zye copy. */
export const OAUTH_REFRESH_LOCK_TIMEOUT_MESSAGE =
  'Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh) · Try again in a minute; if it keeps happening, close other Claude Code windows or sign in again with /login'
/** densable 2.1.248 non-interactive Zye copy (`De()` true). */
export const OAUTH_REFRESH_LOCK_TIMEOUT_API_MESSAGE =
  'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again'
/** leftover 239 IbE / densable 2.1.234 cbS */
export const PROFILE_LOGIN_EXPIRED_MESSAGE =
  'Anthropic profile login expired · Re-authenticate your Anthropic profile'
/** leftover 239 HbE / densable 2.1.234 ubS — implicit user_oauth (hNn/Swn) */
export const PROFILE_LOGIN_EXPIRED_IMPLICIT_MESSAGE =
  'Anthropic profile login expired · Run /login to use your claude.ai account instead, or re-authenticate the profile'
export const CCR_AUTH_ERROR_MESSAGE =
  'Authentication error · This may be a temporary network issue, please try again'
export const REPEATED_529_ERROR_MESSAGE = 'Repeated 529 Overloaded errors'
export const CUSTOM_OFF_SWITCH_MESSAGE =
  'Opus is experiencing high load, please use /model to switch to Sonnet'
export const API_TIMEOUT_ERROR_MESSAGE = 'Request timed out'
export function getPdfTooLargeErrorMessage(): string {
  const limits = `max ${API_PDF_MAX_PAGES} pages, ${formatFileSize(PDF_TARGET_RAW_SIZE)}`
  return getIsNonInteractiveSession()
    ? `PDF too large (${limits}). Try reading the file a different way (e.g., extract text with pdftotext).`
    : `PDF too large (${limits}). Double press esc to go back and try again, or use pdftotext to convert to text first.`
}
export function getPdfPasswordProtectedErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'PDF is password protected. Try using a CLI tool to extract or convert the PDF.'
    : 'PDF is password protected. Please double press esc to edit your message and try again.'
}
export function getPdfInvalidErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'The PDF file was not valid. Try converting it to text first (e.g., pdftotext).'
    : 'The PDF file was not valid. Double press esc to go back and try again with a different file.'
}
export function getImageTooLargeErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Image was too large. Try resizing the image or using a different approach.'
    : 'Image was too large. Double press esc to go back and try again with a smaller image.'
}

/**
 * Gold 334 `_Md` (#311, `chunk-7e5qp57w.js`): structured details returned by
 * the API when specific image blocks exceed the max side length.
 */
export type ImageDimensionsTooLargeDetails = {
  error_code: 'image_dimensions_too_large'
  paths: string[]
  max_side_length_pixels: number
}

export type ReplacedImagesRecord = {
  sources: string[]
  placeholder: string
}

export function parseImageDimensionsTooLargeError(
  error: unknown,
): ImageDimensionsTooLargeDetails | undefined {
  if (!(error instanceof APIError) || error.status !== 400) return undefined
  const body = error.error
  if (typeof body !== 'object' || body === null) return undefined
  const inner = (body as { error?: unknown }).error
  if (typeof inner !== 'object' || inner === null) return undefined
  const details = (inner as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const rec = details as Record<string, unknown>
  const paths = rec.paths
  const maxSide = rec.max_side_length_pixels
  if (
    rec.error_code !== 'image_dimensions_too_large' ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every((p): p is string => typeof p === 'string') ||
    typeof maxSide !== 'number'
  ) {
    return undefined
  }
  return {
    error_code: 'image_dimensions_too_large',
    paths,
    max_side_length_pixels: maxSide,
  }
}

/**
 * Gold 334 `xMe` (#311, `chunk-gd6s5pqh.js`): placeholder text inserted in
 * place of a rejected image or document block.
 */
export function formatRemovedMediaPlaceholder(
  kind: 'image' | 'document',
  detail: string,
): string {
  const label = kind === 'document' ? 'Document' : 'Image'
  const stripped = detail
    .replace(/^.*messages[.[]\d+[\].]+content[.[]\d+[\].]+\S*:?\s*/m, '')
    .trimEnd()
    .replace(/["}]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  const suffix = stripped.length > 0 ? ` (${stripped})` : ''
  return `[${label} removed: the API could not process this ${kind}${suffix}. The file may be unsupported or corrupt; do not retry reading it. If you need to inspect it, use a shell command instead.]`
}
/**
 * densable X8i / xYo — 413 request body over R5i (32MB). Multi-image
 * conversations commonly hit this via accumulated attachments.
 * densable 2.1.229 #20: when messages alone exceed the limit, callers use
 * formatUnrecoverableRequestTooLargeMessage instead (fail once, clear copy).
 */
export function getRequestTooLargeErrorMessage(): string {
  return formatGenericRequestTooLargeMessage(getIsNonInteractiveSession())
}
export const OAUTH_SUBSCRIPTION_BILLING_ERROR_MESSAGE =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead"

export const OAUTH_ORG_NOT_ALLOWED_ERROR_MESSAGE =
  'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access'

export function getTokenRevokedErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Your account does not have access to Claude. Please login again or contact your administrator.'
    : TOKEN_REVOKED_ERROR_MESSAGE
}

export const OAUTH_CONSOLE_SAVED_SIGN_IN_ERROR_MESSAGE =
  'Claude Code can\'t use the Anthropic Console sign-in saved on this computer, usually because it isn\'t for a Console account · Run /login and select "Claude account with subscription", or set up a Console account at https://platform.claude.com and run /login again, or use an Anthropic API key instead'

export const OAUTH_CONSOLE_SAVED_SIGN_IN_FORCED_CONSOLE_ERROR_MESSAGE =
  "Claude Code can't use the Anthropic Console sign-in saved on this computer, usually because it isn't for a Console account · Run /login and sign in with a Console account · To get one, go to https://platform.claude.com or ask your administrator"

export function getOauthOrgNotAllowedErrorMessage(): string {
  // Official 2.1.327 (#472, SEA `$ds`): when an implicit user_oauth profile
  // (saved Console sign-in) hits org-not-allowed, use the Console saved
  // sign-in copy and never point to "Claude account with subscription" when
  // `forceLoginMethod` resolves to `'console'`.
  try {
    const { isProfileAuthActive, isProfileImplicitUserOauth } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/anthropicProfile.js') as typeof import('../../utils/anthropicProfile.js')
    if (
      isProfileAuthActive({
        storedClaudeAiLogin: Boolean(getClaudeAIOAuthTokens()?.accessToken),
      }) &&
      isProfileImplicitUserOauth()
    ) {
      const { resolveEffectiveForceLoginMethod } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/forceLoginMethod.js') as typeof import('../../utils/forceLoginMethod.js')
      return resolveEffectiveForceLoginMethod() === 'console'
        ? OAUTH_CONSOLE_SAVED_SIGN_IN_FORCED_CONSOLE_ERROR_MESSAGE
        : OAUTH_CONSOLE_SAVED_SIGN_IN_ERROR_MESSAGE
    }
  } catch {
    // Fall through to subscription/org error message
  }
  const subscriptionType = getSubscriptionType()
  if (subscriptionType === 'pro' || subscriptionType === 'max') {
    return OAUTH_SUBSCRIPTION_BILLING_ERROR_MESSAGE
  }
  return OAUTH_ORG_NOT_ALLOWED_ERROR_MESSAGE
}

/**
 * Check if we're in CCR (Claude Code Remote) mode.
 * In CCR mode, auth is handled via JWTs provided by the infrastructure,
 * not via /login. Transient auth errors should suggest retrying, not logging in.
 */
function isCCRMode(): boolean {
  // Official REMOTE densable.
  return isRemoteEnvEnabled()
}

/**
 * densable 2.1.228 #14 Vertex auth message (KKd / YKd + gcloud hint).
 * 401 → "Google Cloud credentials expired or invalid"; other → authentication failed.
 */
function formatVertexAuthErrorMessage(error: APIError): string {
  const skipAuth =
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH) ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH)

  let refreshCmd: string | undefined
  if (!skipAuth && !getIsNonInteractiveSession()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const settingsMod = require('../../utils/settings/settings.js') as {
        getInitialSettings?: () => { gcpAuthRefresh?: string } | null
        getSettings_DEPRECATED?: () => { gcpAuthRefresh?: string } | null
      }
      const settings =
        settingsMod.getInitialSettings?.() ??
        settingsMod.getSettings_DEPRECATED?.() ??
        null
      const configured = settings?.gcpAuthRefresh
      if (configured) {
        // densable wwn||J1e: project/local-sourced refresh needs trust
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const authMod = require('../../utils/auth.js') as {
          isGcpAuthRefreshFromProjectSettings?: () => boolean
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const trustMod = require('../../utils/config.js') as {
          checkHasTrustDialogAccepted?: () => boolean
        }
        const fromProject =
          authMod.isGcpAuthRefreshFromProjectSettings?.() ?? false
        const trusted = trustMod.checkHasTrustDialogAccepted?.() ?? true
        if (!fromProject || trusted) {
          refreshCmd = configured
        }
      }
      refreshCmd ??= 'gcloud auth application-default login'
    } catch {
      refreshCmd = 'gcloud auth application-default login'
    }
  }

  const isExpired = error.status === 401
  const prefix = isExpired
    ? GOOGLE_CLOUD_CREDENTIALS_EXPIRED_MESSAGE
    : GOOGLE_CLOUD_AUTHENTICATION_FAILED_MESSAGE

  let hint: string
  if (refreshCmd) {
    hint = ` · run \`${refreshCmd}\` and retry`
  } else if (skipAuth) {
    hint =
      ' · refresh the gateway token provided via ANTHROPIC_AUTH_TOKEN/ANTHROPIC_CUSTOM_HEADERS and retry'
  } else {
    hint =
      ' · credentials are managed by this environment — retry, or contact your administrator'
  }

  const iamHint = isExpired
    ? ''
    : ' · if credentials are current, check GCP IAM permissions and workspace access'

  return `${prefix}${hint}${iamHint} · ${API_ERROR_MESSAGE_PREFIX}: ${sanitizeGatewayErrorText(error.message)}`
}

/**
 * densable GKd / VKd — AWS / Bedrock / anthropicAws / mantle auth fail copy.
 * Mirrors formatVertexAuthErrorMessage; constants already exported for Cre().
 *
 * Expired (GKd):
 * - CredentialsProviderError (SDK rejects before HTTP when .aws holds past Expiration)
 * - APIError 401
 * - APIError 403 whose message is the densable Bedrock expired-token shape
 *   ("security token" / "expired") — withRetry isBedrockAuthError comments this
 *
 * Other auth failures → VKd + IAM/Bedrock model-access hint.
 * Refresh: settings awsAuthRefresh only (no invent default `aws sso login`).
 */
function formatBedrockAuthErrorMessage(error: Error): string {
  const skipAuth =
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH) ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH) ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_MANTLE_AUTH)

  let refreshCmd: string | undefined
  if (!skipAuth && !getIsNonInteractiveSession()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const settingsMod = require('../../utils/settings/settings.js') as {
        getInitialSettings?: () => { awsAuthRefresh?: string } | null
        getSettings_DEPRECATED?: () => { awsAuthRefresh?: string } | null
      }
      const settings =
        settingsMod.getInitialSettings?.() ??
        settingsMod.getSettings_DEPRECATED?.() ??
        null
      const configured = settings?.awsAuthRefresh
      if (configured) {
        // densable: project/local-sourced awsAuthRefresh needs trust (same as GCP)
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const authMod = require('../../utils/auth.js') as {
          isAwsAuthRefreshFromProjectSettings?: () => boolean
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const trustMod = require('../../utils/config.js') as {
          checkHasTrustDialogAccepted?: () => boolean
        }
        const fromProject =
          authMod.isAwsAuthRefreshFromProjectSettings?.() ?? false
        const trusted = trustMod.checkHasTrustDialogAccepted?.() ?? true
        if (!fromProject || trusted) {
          refreshCmd = configured
        }
      }
      // No default `aws sso login` without profile — densable uses configured only.
    } catch {
      // leave refreshCmd unset → managed-env hint
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isAwsCredentialsProviderError } = require('../../utils/aws.js') as {
    isAwsCredentialsProviderError: (err: unknown) => boolean
  }
  const msg = error.message ?? ''
  const isExpired =
    isAwsCredentialsProviderError(error) ||
    (error instanceof APIError && error.status === 401) ||
    (error instanceof APIError &&
      error.status === 403 &&
      (/expired/i.test(msg) || /security token/i.test(msg)))

  const prefix = isExpired
    ? AWS_CREDENTIALS_EXPIRED_MESSAGE
    : AWS_AUTHENTICATION_FAILED_MESSAGE

  let hint: string
  if (refreshCmd) {
    hint = ` · run \`${refreshCmd}\` and retry`
  } else if (skipAuth) {
    hint =
      ' · refresh the gateway token provided via ANTHROPIC_AUTH_TOKEN/ANTHROPIC_CUSTOM_HEADERS and retry'
  } else {
    hint =
      ' · credentials are managed by this environment — retry, or contact your administrator'
  }

  const iamHint = isExpired
    ? ''
    : ' · if credentials are current, check AWS IAM permissions and Bedrock model access'

  return `${prefix}${hint}${iamHint} · ${API_ERROR_MESSAGE_PREFIX}: ${sanitizeGatewayErrorText(msg)}`
}

/**
 * Official 2.1.323 (#1997): When a claude.ai login has expired and Claude Code
 * fell back to a saved Console API key or `ant auth login` profile without
 * credit, identify the fallback source so we tell the user their claude.ai
 * login expired instead of showing bare "Credit balance is too low".
 */
export function getExpiredClaudeAiCreditFallbackLabel(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const authMod =
      require('../../utils/auth.js') as typeof import('../../utils/auth.js')
    const oauthTokens = authMod.getClaudeAIOAuthTokens()
    if (!oauthTokens?.accessToken) {
      return null
    }
    // Only applies when the stored claude.ai OAuth token is expired.
    const isExpired =
      oauthTokens.expiresAt !== null &&
      oauthTokens.expiresAt !== undefined &&
      Date.now() >= oauthTokens.expiresAt
    if (!isExpired) {
      return null
    }
    const { key, source } = authMod.getAnthropicApiKeyWithSource()
    if (key && source === '/login managed key') {
      return 'your saved Claude Console API key'
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const profileMod =
      require('../../utils/anthropicProfile.js') as typeof import('../../utils/anthropicProfile.js')
    if (profileMod.hasAnthropicProfileAuth()) {
      const info = profileMod.getAnthropicProfileAccountInfo()
      const orgName =
        typeof info?.organizationName === 'string' && info.organizationName
          ? info.organizationName
          : 'your Anthropic profile'
      return orgName
    }
  } catch {
    // optional modules
  }
  return null
}

/**
 * Official 2.1.323 (#2006) `qlt` + `Htt('bedrock', e) === 'refused'`:
 * Detect Amazon Bedrock model-access refusals so we tell the user to enable
 * the model in the Amazon Bedrock console instead of refreshing AWS credentials.
 */
const BEDROCK_MODEL_NOT_AVAILABLE_RE =
  /\banthropic\.\S+ is not available for this account/i

export function isBedrockModelAccessRefusalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const provider = getAPIProvider()
  let isBedrock = provider === 'bedrock'
  if (!isBedrock) {
    isBedrock = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
  }
  if (!isBedrock) return false
  const msg = error.message.toLowerCase()
  const status = error instanceof APIError ? error.status : undefined
  if (
    msg.includes(
      "you don't have access to the model with the specified model id",
    ) ||
    BEDROCK_MODEL_NOT_AVAILABLE_RE.test(msg) ||
    msg.includes('marketplace subscription for this model cannot be completed')
  ) {
    return true
  }
  if (
    status === 400 &&
    msg.includes('the provided model identifier is invalid') &&
    !msg.includes('on-demand throughput')
  ) {
    return true
  }
  return false
}

/**
 * Official 2.1.332 #83 / 2.1.334 `mpi`: response decompression / HTTP framing
 * error codes that should present a plain-language message instead of raw
 * `ZlibError fetching ...` text.
 */
export const DECOMPRESSION_ERROR_CODES = new Set([
  'ZlibError',
  'BrotliDecompressionError',
  'ZstdDecompressionError',
  'InvalidHTTPResponse',
])

function stripHtmlErrorToTitle(text: string): string {
  if (/<!DOCTYPE html|<html\b/i.test(text)) {
    const m = text.match(/<title>([^<]+)<\/title>/i)
    if (m?.[1]) return m[1].trim()
    return ''
  }
  return text
}

/**
 * Official 2.1.333 #212 / 2.1.334 `Jmo`: detect an HTTP 400 client-certificate
 * error page returned by a server/reverse-proxy (e.g. nginx
 * "400 No required SSL certificate was sent" or "400 The SSL certificate error").
 */
export function isClientCertificate400Error(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  if (error.status !== 400 || error.error !== undefined) return false
  return /^(?:400 )?(?:No required SSL certificate was sent|The SSL certificate error)$/i.test(
    stripHtmlErrorToTitle(error.message ?? ''),
  )
}

/**
 * Official 2.1.334 #427 `Ite` / `via`: detect HTTP 400 rejecting
 * `thinking: { type: 'disabled' }` on models that do not accept turning thinking off.
 */
export function isThinkingDisabledRefusedError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 400) return false
  const msg = error.message ?? ''
  return (
    /thinking\.type\.disabled[^a-z]{0,4}is not supported for this model/i.test(
      msg,
    ) ||
    /turn thinking off on this model, send[\s\S]{0,80}between_tools[\s\S]{0,80}disabled/i.test(
      msg,
    ) ||
    hasCapabilityRejectedToken(msg, 'thinking_disabled_unsupported')
  )
}

/**
 * Official 2.1.333 #314 `hPe` / `mcs` / `gcs`: extract a Bedrock inference
 * profile region prefix (e.g. `eu`, `us`, `ap`, `global`, `us-gov`, `au`, `ca`, `jp`)
 * and build an actionable hint when Bedrock reports "model identifier is invalid".
 */
const BEDROCK_REGION_PREFIX_RE = /^(global|us-gov|us|eu|ap|au|ca|jp)\./i

export function extractBedrockRegionPrefix(
  modelId: string,
): string | undefined {
  const m = BEDROCK_REGION_PREFIX_RE.exec(modelId)
  return m?.[1]?.toLowerCase()
}

export function replaceBedrockRegionPrefix(
  modelId: string,
  newPrefix: string,
): string {
  const existing = extractBedrockRegionPrefix(modelId)
  if (!existing) return modelId
  return `${newPrefix}.${modelId.slice(existing.length + 1)}`
}

export type BedrockRegionPrefixDiagnosis = {
  prefix: string
  listedAs?: string
  notListed?: boolean
}

export function diagnoseBedrockRegionPrefixMismatch(
  modelId: string,
  listedProfiles?: readonly string[],
): BedrockRegionPrefixDiagnosis | undefined {
  const prefix = extractBedrockRegionPrefix(modelId)
  if (
    !prefix ||
    modelId.startsWith('arn:') ||
    listedProfiles?.includes(modelId)
  ) {
    return undefined
  }
  if (listedProfiles && listedProfiles.length > 0) {
    const bare = modelId.slice(prefix.length + 1).replace(/-v\d+(:\d+)?$/, '')
    const match = listedProfiles.find(p => p.includes(bare))
    return match ? { prefix, listedAs: match } : { prefix, notListed: true }
  }
  return prefix === 'us' ? undefined : { prefix }
}

export function formatBedrockRegionPrefixHint(opts: {
  diagnosis: BedrockRegionPrefixDiagnosis
  modelId: string
  rawModel: string
  fallbackSuggestionLine: string
  isSessionModel: boolean
  listedProfiles?: readonly string[]
  env?: NodeJS.ProcessEnv
}): string {
  const {
    diagnosis,
    modelId,
    rawModel,
    fallbackSuggestionLine,
    isSessionModel,
    listedProfiles,
    env = process.env,
  } = opts
  const suffix = rawModel.slice(modelId.length)
  const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
  const formatPick = (target: string): string =>
    !isSessionModel
      ? `put ${target} wherever this model is set`
      : switchCmd
        ? `run ${switchCmd} ${target}`
        : `set the model to ${target}`

  if (diagnosis.listedAs) {
    return `Your Bedrock inference profiles list this model as ${diagnosis.listedAs}${suffix}. To use it, ${formatPick(diagnosis.listedAs + suffix)}.`
  }
  if (diagnosis.notListed) {
    return `Your Bedrock inference profiles for this region don't include this model.${isSessionModel ? fallbackSuggestionLine : ' Choose a different model.'}`
  }

  const canSuggestGlobal =
    diagnosis.prefix !== 'global' && diagnosis.prefix !== 'us-gov'
  const showPrefixEnvHint =
    isSessionModel && env.ANTHROPIC_BEDROCK_REGION_PREFIX !== 'global'
  const globalHint = canSuggestGlobal
    ? ` If it has global.* profiles, ${formatPick(replaceBedrockRegionPrefix(modelId, 'global') + suffix)}${
        showPrefixEnvHint
          ? ', or set ANTHROPIC_BEDROCK_REGION_PREFIX=global and start a new session (this skips IDs you set yourself, including with /model)'
          : ''
      }.`
    : ''
  const permissionHint =
    listedProfiles === undefined &&
    !env.ANTHROPIC_BEDROCK_BASE_URL &&
    !env.AWS_ENDPOINT_URL &&
    !env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME &&
    !isEnvTruthy(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)
      ? ` ${canSuggestGlobal ? 'Otherwise allow' : 'Allow'} bedrock:ListInferenceProfiles so a new session can check this ID.`
      : ''
  return `Claude Code couldn't confirm that your account has this ${diagnosis.prefix}.* profile.${globalHint}${permissionHint}${
    isSessionModel
      ? fallbackSuggestionLine
      : ` ${globalHint || permissionHint ? 'Or choose' : 'Choose'} a different model.`
  }`
}

/**
 * Official 2.1.323 (#2072) `Xw` — certificate name-constraint error codes that
 * must fail fast with actionable guidance instead of retrying for minutes.
 */
export const NAME_CONSTRAINT_CERT_ERROR_CODES = new Set([
  'PERMITTED_VIOLATION',
  'EXCLUDED_VIOLATION',
  'NAME_CONSTRAINTS_WITHOUT_SANS',
  'UNSUPPORTED_CONSTRAINT_TYPE',
])

/**
 * Official 2.1.323 (#2072) `ek(code)` — user-facing explanation & fix guidance
 * for certificate name-constraint verification failures.
 */
export function formatNameConstraintCertErrorMessage(code: string): string {
  switch (code) {
    case 'NAME_CONSTRAINTS_WITHOUT_SANS':
      return "A certificate authority in the server's chain limits the names that it may certify (a name constraint), and under such an authority this client needs the server's certificate to list its names as subject alternative names, and it lists none. Whoever runs the server, proxy or gateway can fix this with a new certificate that lists them."
    case 'UNSUPPORTED_CONSTRAINT_TYPE':
      return "A certificate authority in the server's chain limits the names that it may certify (a name constraint), and the limit covers a kind of name that this client can't check, usually IP addresses. This client refuses any certificate under such an authority that lists a name of that kind, whether or not the name fits. Whoever runs the server, proxy or gateway can fix this with a new certificate whose chain, including the trusted root, has no such limit, or with one that lists only DNS names that every authority in the chain allows, which clients must then use to reach the server."
    default:
      return "A certificate authority in the server's chain limits the names that it may certify (a name constraint), and a name in the server's certificate breaks that limit. If the certificate has no DNS subject alternative name, its common name can be checked as a DNS name, even if it's an address. Whoever runs the server, proxy or gateway can fix this with a new certificate whose names all fit the limit, or one whose chain, including the trusted root, has no such limit."
  }
}

/**
 * densable isBedrockAuthError provider gate (USE_BEDROCK / anthropicAws / mantle).
 * Used only for GKd/VKd copy routing in getAssistantMessageFromError.
 */
function isBedrockishAuthProvider(): boolean {
  if (getAPIProvider() === 'bedrock') return true
  let useBedrock = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
  if (isUseBedrockEnvEnabled) useBedrock = isUseBedrockEnvEnabled()
  if (useBedrock) return true
  if (isAnthropicAwsProviderEnabled?.()) return true
  if (isMantleProviderEnabled?.()) return true
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS) ||
    isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
  )
}

// Temp helper to log tool_use/tool_result mismatch errors
function logToolUseToolResultMismatch(
  toolUseId: string,
  messages: Message[],
  messagesForAPI: Array<
    UserMessage | AssistantMessage | { type: string; message?: unknown }
  >,
): void {
  try {
    // Find tool_use in normalized messages
    let normalizedIndex = -1
    for (let i = 0; i < messagesForAPI.length; i++) {
      const msg = messagesForAPI[i]
      if (!msg || msg.type === 'api_system') continue
      const content = (msg as UserMessage | AssistantMessage).message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            typeof block === 'object' &&
            block &&
            'type' in block &&
            block.type === 'tool_use' &&
            'id' in block &&
            block.id === toolUseId
          ) {
            normalizedIndex = i
            break
          }
        }
      }
      if (normalizedIndex !== -1) break
    }

    // Find tool_use in original messages
    let originalIndex = -1
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (!msg) continue
      if (msg.type === 'assistant' && 'message' in msg) {
        const content = msg.message!.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block.type === 'tool_use' &&
              'id' in block &&
              block.id === toolUseId
            ) {
              originalIndex = i
              break
            }
          }
        }
      }
      if (originalIndex !== -1) break
    }

    // Build normalized sequence
    const normalizedSeq: string[] = []
    for (let i = normalizedIndex + 1; i < messagesForAPI.length; i++) {
      const msg = messagesForAPI[i]
      if (!msg || msg.type === 'api_system') continue
      const m = msg as UserMessage | AssistantMessage
      const content = m.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block !== 'object' || !block || !('type' in block))
            continue
          const role = m.message!.role
          if (block.type === 'tool_use' && 'id' in block) {
            normalizedSeq.push(
              `${role}:tool_use:${(block as { id: string }).id}`,
            )
          } else if (block.type === 'tool_result' && 'tool_use_id' in block) {
            normalizedSeq.push(
              `${role}:tool_result:${(block as { tool_use_id: string }).tool_use_id}`,
            )
          } else if (block.type === 'text') {
            normalizedSeq.push(`${role}:text`)
          } else if (block.type === 'thinking') {
            normalizedSeq.push(`${role}:thinking`)
          } else if (block.type === 'image') {
            normalizedSeq.push(`${role}:image`)
          } else {
            normalizedSeq.push(`${role}:${block.type}`)
          }
        }
      } else if (typeof content === 'string') {
        normalizedSeq.push(`${m.message!.role}:string_content`)
      }
    }

    // Build pre-normalized sequence
    const preNormalizedSeq: string[] = []
    for (let i = originalIndex + 1; i < messages.length; i++) {
      const msg = messages[i]
      if (!msg) continue

      switch (msg.type) {
        case 'user':
        case 'assistant': {
          if ('message' in msg) {
            const content = msg.message!.content
            if (Array.isArray(content)) {
              for (const block of content) {
                const role = msg.message!.role
                if (block.type === 'tool_use' && 'id' in block) {
                  preNormalizedSeq.push(`${role}:tool_use:${block.id}`)
                } else if (
                  block.type === 'tool_result' &&
                  'tool_use_id' in block
                ) {
                  preNormalizedSeq.push(
                    `${role}:tool_result:${block.tool_use_id}`,
                  )
                } else if (block.type === 'text') {
                  preNormalizedSeq.push(`${role}:text`)
                } else if (block.type === 'thinking') {
                  preNormalizedSeq.push(`${role}:thinking`)
                } else if (block.type === 'image') {
                  preNormalizedSeq.push(`${role}:image`)
                } else {
                  preNormalizedSeq.push(`${role}:${block.type}`)
                }
              }
            } else if (typeof content === 'string') {
              preNormalizedSeq.push(`${msg.message!.role}:string_content`)
            }
          }
          break
        }
        case 'attachment':
          if ('attachment' in msg) {
            preNormalizedSeq.push(`attachment:${msg.attachment!.type}`)
          }
          break
        case 'system':
          if ('subtype' in msg) {
            preNormalizedSeq.push(`system:${msg.subtype}`)
          }
          break
        case 'progress':
          if (
            'progress' in msg &&
            msg.progress &&
            typeof msg.progress === 'object' &&
            'type' in msg.progress
          ) {
            preNormalizedSeq.push(`progress:${msg.progress.type ?? 'unknown'}`)
          } else {
            preNormalizedSeq.push('progress:unknown')
          }
          break
      }
    }

    // Log to Statsig
    logEvent('tengu_tool_use_tool_result_mismatch_error', {
      toolUseId:
        toolUseId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      normalizedSequence: normalizedSeq.join(
        ', ',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      preNormalizedSequence: preNormalizedSeq.join(
        ', ',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      normalizedMessageCount: messagesForAPI.length,
      originalMessageCount: messages.length,
      normalizedToolUseIndex: normalizedIndex,
      originalToolUseIndex: originalIndex,
    })
  } catch (_) {
    // Ignore errors in debug logging
  }
}

/**
 * Type guard to check if a value is a valid Message response from the API
 */
export function isValidAPIMessage(value: unknown): value is BetaMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'content' in value &&
    'model' in value &&
    'usage' in value &&
    Array.isArray((value as BetaMessage).content) &&
    typeof (value as BetaMessage).model === 'string' &&
    typeof (value as BetaMessage).usage === 'object'
  )
}

/** Lower-level error that AWS can return. */
type AmazonError = {
  Output?: {
    __type?: string
  }
  Version?: string
}

/**
 * Given a response that doesn't look quite right, see if it contains any known error types we can extract.
 */
export function extractUnknownErrorFormat(value: unknown): string | undefined {
  // Check if value is a valid object first
  if (!value || typeof value !== 'object') {
    return undefined
  }

  // Amazon Bedrock routing errors
  if ((value as AmazonError).Output?.__type) {
    return (value as AmazonError).Output!.__type
  }

  return undefined
}

/**
 * Official 2.1.325 #2260: detect organization-policy / DLP request denial
 * errors so the generated `AssistantMessage` carries `apiError: 'dlp_request_denied'`
 * and `AssistantTextMessage.tsx` renders the dim `/rewind` + `/clear` guidance line.
 */
export function isDlpRequestDeniedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const body =
    error instanceof APIError && error.error && typeof error.error === 'object'
      ? (error.error as {
          type?: unknown
          code?: unknown
          error?: { type?: unknown; code?: unknown; message?: unknown }
        })
      : undefined
  const bodyCodes = [
    body?.type,
    body?.code,
    body?.error?.type,
    body?.error?.code,
  ]
  if (
    bodyCodes.some(c => c === 'dlp_request_denied' || c === 'policy_blocked')
  ) {
    return true
  }
  const msg = error.message.toLowerCase()
  return (
    msg.includes('dlp_request_denied') ||
    msg.includes('"policy_blocked"') ||
    msg.includes('policy_blocked')
  )
}

/**
 * Official 2.1.328 `pB` / `R0n` (#564): detect `extra_usage_out_of_credits`
 * error code (which can arrive mid-stream without an HTTP status).
 */
export const EXTRA_USAGE_OUT_OF_CREDITS_CODE = 'extra_usage_out_of_credits'

export function isExtraUsageOutOfCreditsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (
    error instanceof APIError &&
    error.error &&
    typeof error.error === 'object'
  ) {
    const body = error.error as {
      code?: unknown
      error?: { code?: unknown; type?: unknown }
    }
    if (
      body.code === EXTRA_USAGE_OUT_OF_CREDITS_CODE ||
      body.error?.code === EXTRA_USAGE_OUT_OF_CREDITS_CODE
    ) {
      return true
    }
  }
  const code = (error as { code?: unknown }).code
  if (code === EXTRA_USAGE_OUT_OF_CREDITS_CODE) {
    return true
  }
  return error.message.includes(EXTRA_USAGE_OUT_OF_CREDITS_CODE)
}

function attachApiErrorFields(
  message: AssistantMessage,
  error: unknown,
): AssistantMessage {
  // densable 2.1.247 bBe — stamp HTTP status + request id for tss().
  if (error instanceof APIError) {
    if (error.status !== undefined) {
      message.apiErrorStatus = error.status
    }
    const requestId =
      error.requestID ||
      (error.error &&
      typeof error.error === 'object' &&
      'request_id' in error.error
        ? String((error.error as { request_id?: unknown }).request_id ?? '') ||
          undefined
        : undefined)
    if (requestId) {
      message.requestId = requestId
    }
  } else if (error instanceof Error && error.cause instanceof APIError) {
    if (error.cause.status !== undefined) {
      message.apiErrorStatus = error.cause.status
    }
    const requestId = error.cause.requestID
    if (requestId) {
      message.requestId = requestId
    }
  }
  // Official 2.1.325 #2260: guarantee `apiError: 'dlp_request_denied'` on any
  // AssistantMessage generated from an organization policy / DLP denial.
  if (!message.apiError && isDlpRequestDeniedError(error)) {
    message.apiError = 'dlp_request_denied'
  }
  return message
}

export function getAssistantMessageFromError(
  error: unknown,
  model: string,
  options?: {
    messages?: Message[]
    messagesForAPI?: Array<
      UserMessage | AssistantMessage | { type: string; message?: unknown }
    >
  },
): AssistantMessage {
  return attachApiErrorFields(
    buildAssistantMessageFromError(error, model, options),
    error,
  )
}

function buildAssistantMessageFromError(
  error: unknown,
  model: string,
  options?: {
    messages?: Message[]
    messagesForAPI?: Array<
      UserMessage | AssistantMessage | { type: string; message?: unknown }
    >
  },
): AssistantMessage {
  // Check for SDK timeout errors
  if (
    error instanceof APIConnectionTimeoutError ||
    (error instanceof APIConnectionError &&
      error.message.toLowerCase().includes('timeout'))
  ) {
    return createAssistantAPIErrorMessage({
      content: API_TIMEOUT_ERROR_MESSAGE,
      error: 'unknown',
    })
  }

  // Check for image size/resize errors (thrown before API call during validation)
  // Use getImageTooLargeErrorMessage() to show "esc esc" hint for CLI users
  // but a generic message for SDK users (non-interactive mode)
  if (error instanceof ImageSizeError || error instanceof ImageResizeError) {
    return createAssistantAPIErrorMessage({
      content: getImageTooLargeErrorMessage(),
    })
  }

  // Official 2.1.328 (#564) `R0n(e) && e.status === void 0`:
  // When usage credits run out mid-response, the SSE error arrives without an
  // HTTP status (`status === undefined`). Show the dedicated usage-credits
  // message instead of falling through to a rate limit error.
  if (
    isExtraUsageOutOfCreditsError(error) &&
    !(error instanceof APIError && error.status !== undefined)
  ) {
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: Usage credits ran out before the response was finished.`,
      error: 'unknown',
    })
  }

  // Check for emergency capacity off switch for Opus PAYG users
  if (
    error instanceof Error &&
    error.message.includes(CUSTOM_OFF_SWITCH_MESSAGE)
  ) {
    return createAssistantAPIErrorMessage({
      content: CUSTOM_OFF_SWITCH_MESSAGE,
      error: 'rate_limit',
    })
  }

  if (
    error instanceof APIError &&
    error.status === 429 &&
    shouldProcessRateLimits(isClaudeAISubscriber())
  ) {
    // densable p7u: only treat as structured quota when claim OR overage-status
    // is present. Gateway spend-cap 429s set unified-status + overage-disabled-
    // reason (org_spend_cap_reached) but not claim/overage-status — those fall
    // through to the body message (cap/period/reset + operator blocked_message).
    const rateLimitType = error.headers?.get?.(
      'anthropic-ratelimit-unified-representative-claim',
    ) as 'five_hour' | 'seven_day' | 'seven_day_opus' | null

    const overageStatus = error.headers?.get?.(
      'anthropic-ratelimit-unified-overage-status',
    ) as 'allowed' | 'allowed_warning' | 'rejected' | null

    // If we have the new headers, use the new message generation
    if (rateLimitType || overageStatus) {
      // Build limits object from error headers to determine the appropriate message
      const limits: ClaudeAILimits = {
        status: 'rejected',
        unifiedRateLimitFallbackAvailable: false,
        isUsingOverage: false,
      }

      // Extract rate limit information from headers
      const resetHeader = error.headers?.get?.(
        'anthropic-ratelimit-unified-reset',
      )
      if (resetHeader) {
        limits.resetsAt = Number(resetHeader)
      }

      if (rateLimitType) {
        limits.rateLimitType = rateLimitType
      }

      if (overageStatus) {
        limits.overageStatus = overageStatus
      }

      const overageResetHeader = error.headers?.get?.(
        'anthropic-ratelimit-unified-overage-reset',
      )
      if (overageResetHeader) {
        limits.overageResetsAt = Number(overageResetHeader)
      }

      const overageDisabledReason = error.headers?.get?.(
        'anthropic-ratelimit-unified-overage-disabled-reason',
      ) as OverageDisabledReason | null
      if (overageDisabledReason) {
        limits.overageDisabledReason = overageDisabledReason
      }

      // Official 2.1.339 (#25): Surface Team/Enterprise terminal warning when
      // usage credits will not cover overage (out_of_credits / disabled overage).
      const teamEnterpriseWarning = extractTeamEnterpriseOverageWarning(
        error.headers,
        getSubscriptionType(),
      )
      if (teamEnterpriseWarning) {
        return createAssistantAPIErrorMessage({
          content: `${API_ERROR_MESSAGE_PREFIX}: ${teamEnterpriseWarning.message}`,
          error: 'rate_limit',
        })
      }

      // Use the new message format for all new API rate limits
      const specificErrorMessage = getRateLimitErrorMessage(limits, model)
      if (specificErrorMessage) {
        return createAssistantAPIErrorMessage({
          content: specificErrorMessage,
          error: 'rate_limit',
        })
      }

      // If getRateLimitErrorMessage returned null, it means the fallback mechanism
      // will handle this silently (e.g., Opus -> Sonnet fallback for eligible users).
      // Return NO_RESPONSE_REQUESTED so no error is shown to the user, but the
      // message is still recorded in conversation history for Claude to see.
      return createAssistantAPIErrorMessage({
        content: NO_RESPONSE_REQUESTED,
        error: 'rate_limit',
      })
    }

    // No quota headers — this is NOT a quota limit. Surface what the API actually
    // said instead of a generic "Rate limit reached". Entitlement rejections
    // (e.g. 1M context without Extra Usage) and infra capacity 429s land here.
    if (error.message.includes('Extra usage is required for long context')) {
      const omitUrl = isCloudOrRemoteControlSession()
      const hint = omitUrl
        ? getIsNonInteractiveSession()
          ? 'enable extra usage, or use --model to switch to standard context'
          : 'run /extra-usage to enable, or /model to switch to standard context'
        : getIsNonInteractiveSession()
          ? 'enable extra usage at claude.ai/settings/usage, or use --model to switch to standard context'
          : 'run /extra-usage to enable, or /model to switch to standard context'
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: Extra usage is required for 1M context · ${hint}`,
        error: 'rate_limit',
      })
    }
    // SDK's APIError.makeMessage prepends "429 " and JSON-stringifies the body
    // when there's no top-level .message — extract the inner error.message.
    const stripped = error.message.replace(/^429\s+/, '')
    let detail: string | undefined
    try {
      const parsed = JSON.parse(stripped) as {
        error?: { message?: string }
        message?: string
      }
      const nested = parsed?.error?.message ?? parsed?.message
      if (typeof nested === 'string') detail = nested
    } catch {
      const m = stripped.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1]
      if (m) {
        try {
          detail = JSON.parse(`"${m}"`) as string
        } catch {
          detail = m
        }
      }
    }
    if (!detail) detail = stripped

    // densable 2.1.225 gateway spend precheck: body already carries
    // `spend limit reached (period; resets … UTC) — {operator message}` and
    // headers set overage-disabled-reason=org_spend_cap_reached without claim/
    // overage-status. Prefer the raw body so cap/reset/operator text is shown.
    if (
      error.headers?.get?.(
        'anthropic-ratelimit-unified-overage-disabled-reason',
      )
    ) {
      return createAssistantAPIErrorMessage({
        content: detail,
        error: 'rate_limit',
      })
    }

    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: Request rejected (429) · ${detail || 'this may be a temporary capacity issue — check status.anthropic.com'}`,
      error: 'rate_limit',
    })
  }

  // Handle prompt too long / max prompt length errors.
  // Anthropic/Vertex: "prompt is too long" (400/413).
  // OpenAI/Grok: "maximum prompt length is N but the request contains M tokens"
  // (often nested in JSON). Must normalize to PROMPT_TOO_LONG so query.ts
  // reactive compact (cup/n8o) can withhold and recover — otherwise the UI
  // shows raw API Error 400 and 「继续」only grows the context.
  if (
    error instanceof Error &&
    (isDirectPromptTooLongMessage(error.message.toLowerCase()) ||
      (PROMPT_TOO_LONG_ERROR_STATUSES.has(
        error instanceof APIError ? error.status : undefined,
      ) &&
        isPromptTooLongErrorMessage(error.message)))
  ) {
    // Content stays generic (UI matches on exact string). The raw error with
    // token counts goes into errorDetails — reactive compact's retry loop
    // parses the gap from there via getPromptTooLongTokenGap.
    return createAssistantAPIErrorMessage({
      content: PROMPT_TOO_LONG_ERROR_MESSAGE,
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for PDF page limit errors
  if (
    error instanceof Error &&
    /maximum of \d+ PDF pages/.test(error.message)
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfTooLargeErrorMessage(),
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for password-protected PDF errors
  if (
    error instanceof Error &&
    error.message.includes('The PDF specified is password protected')
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfPasswordProtectedErrorMessage(),
      error: 'invalid_request',
    })
  }

  // Check for invalid PDF errors (e.g., HTML file renamed to .pdf)
  // Without this handler, invalid PDF document blocks persist in conversation
  // context and cause every subsequent API call to fail with 400.
  if (
    error instanceof Error &&
    error.message.includes('The PDF specified was not valid')
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfInvalidErrorMessage(),
      error: 'invalid_request',
    })
  }

  // Check for image size errors (e.g., "image exceeds 5 MB maximum: 5316852 bytes > 5242880 bytes")
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image exceeds') &&
    error.message.includes('maximum')
  ) {
    return createAssistantAPIErrorMessage({
      content: getImageTooLargeErrorMessage(),
      errorDetails: error.message,
    })
  }

  // Check for many-image dimension errors (API enforces stricter limit for many-image requests)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image dimensions exceed') &&
    error.message.includes('many-image')
  ) {
    const pxMatch = /many-image requests: (\d+) pixels/.exec(error.message)?.[1]
    const base = `An image in the conversation exceeds the dimension limit for many-image requests${pxMatch ? ` (${pxMatch}px)` : ''}.`
    return createAssistantAPIErrorMessage({
      content:
        !getIsNonInteractiveSession() &&
        !isEnvTruthy(process.env.DISABLE_COMPACT)
          ? `${base} Run /compact to remove old images from context, or start a new session.`
          : `${base} Start a new session with fewer images.`,
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Server rejected the afk-mode beta header (plan does not include auto
  // mode). AFK_MODE_BETA_HEADER is '' in non-TRANSCRIPT_CLASSIFIER builds,
  // so the truthy guard keeps this inert there.
  if (
    AFK_MODE_BETA_HEADER &&
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(AFK_MODE_BETA_HEADER) &&
    error.message.includes('anthropic-beta')
  ) {
    return createAssistantAPIErrorMessage({
      content: 'Auto mode is unavailable for your plan',
      error: 'invalid_request',
    })
  }

  // Official 2.1.326 (#50) `yBe` / `F4r` / `M7s`: Vertex AI 30MB HTTP 400 size
  // limit error -> route to reactive compaction (`PROMPT_TOO_LONG_ERROR_MESSAGE`
  // when no media is present, or `request_too_large` when media is present).
  if (isVertexRequestSizeLimitError(error) && error instanceof APIError) {
    if (!messagesContainMediaBlocks(options?.messagesForAPI)) {
      return createAssistantAPIErrorMessage({
        content: PROMPT_TOO_LONG_ERROR_MESSAGE,
        error: 'invalid_request',
        errorDetails: error.message,
      })
    }
    return createAssistantAPIErrorMessage({
      content: getRequestTooLargeErrorMessage(),
      error: 'invalid_request',
      errorDetails: `request_too_large: ${error.message}`,
    })
  }

  // densable 413: context-window phrasing → prompt_too_long (W3); else X8i
  // request_too_large with errorDetails for Gvg/isMediaSizeError (#33).
  // densable 2.1.229 #20: when messages alone exceed the body limit, fail once
  // with hwp + request_body_over_limit (NOT request_too_large → no strip/compact
  // retry loop).
  if (error instanceof APIError && error.status === 413) {
    if (error.message.toLowerCase().includes('context window')) {
      return createAssistantAPIErrorMessage({
        content: PROMPT_TOO_LONG_ERROR_MESSAGE,
        error: 'invalid_request',
        errorDetails: error.message,
      })
    }
    if (options?.messagesForAPI) {
      const measure = tryClassifyRequestBodySize(options.messagesForAPI)
      if (measure?.kind === 'unrecoverable') {
        return createAssistantAPIErrorMessage({
          content: formatUnrecoverableRequestTooLargeMessage(
            measure,
            getIsNonInteractiveSession(),
          ),
          error: 'invalid_request',
          errorDetails: formatUnrecoverableRequestBodyErrorDetails(measure),
        })
      }
      if (measure?.kind === 'strippable_media') {
        return createAssistantAPIErrorMessage({
          content: formatStrippableMediaRequestTooLargeMessage(
            measure,
            getIsNonInteractiveSession(),
          ),
          error: 'invalid_request',
          errorDetails: `request_too_large: ${error.message}`,
        })
      }
    }
    return createAssistantAPIErrorMessage({
      content: getRequestTooLargeErrorMessage(),
      error: 'invalid_request',
      errorDetails: `request_too_large: ${error.message}`,
    })
  }

  // Check for tool_use/tool_result concurrency error
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(
      '`tool_use` ids were found without `tool_result` blocks immediately after',
    )
  ) {
    // Log to Statsig if we have the message context
    if (options?.messages && options?.messagesForAPI) {
      const toolUseIdMatch = error.message.match(/toolu_[a-zA-Z0-9]+/)
      const toolUseId = toolUseIdMatch ? toolUseIdMatch[0] : null
      if (toolUseId) {
        logToolUseToolResultMismatch(
          toolUseId,
          options.messages,
          options.messagesForAPI,
        )
      }
    }

    if (process.env.USER_TYPE === 'ant') {
      const baseMessage = `API Error: 400 ${error.message}\n\nRun /share and post the JSON file to ${MACRO.FEEDBACK_CHANNEL}.`
      const rewindInstruction = getIsNonInteractiveSession()
        ? ''
        : ' Then, use /rewind to recover the conversation.'
      return createAssistantAPIErrorMessage({
        content: baseMessage + rewindInstruction,
        error: 'invalid_request',
      })
    } else {
      const baseMessage = 'API Error: 400 due to tool use concurrency issues.'
      const rewindInstruction = getIsNonInteractiveSession()
        ? ''
        : ' Run /rewind to recover the conversation.'
      return createAssistantAPIErrorMessage({
        content: baseMessage + rewindInstruction,
        error: 'invalid_request',
      })
    }
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('unexpected `tool_use_id` found in `tool_result`')
  ) {
    logEvent('tengu_unexpected_tool_result', {})
  }

  // Duplicate tool_use IDs (CC-1212). ensureToolResultPairing strips these
  // before send, so hitting this means a new corruption path slipped through.
  // Log for root-causing, and give users a recovery path instead of deadlock.
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('`tool_use` ids must be unique')
  ) {
    logEvent('tengu_duplicate_tool_use_id', {})
    const rewindInstruction = getIsNonInteractiveSession()
      ? ''
      : ' Run /rewind to recover the conversation.'
    return createAssistantAPIErrorMessage({
      content: `API Error: 400 duplicate tool_use ID in conversation history.${rewindInstruction}`,
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for invalid model name error for subscription users trying to use Opus
  if (
    isClaudeAISubscriber() &&
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('invalid model name') &&
    (isNonCustomOpusModel(model) || model === 'opus')
  ) {
    return createAssistantAPIErrorMessage({
      content:
        'Claude Opus is not available with the Claude Pro plan. If you have updated your subscription plan recently, run /logout and /login for the plan to take effect.',
      error: 'invalid_request',
    })
  }

  // Check for invalid model name error for Ant users. Claude Code may be
  // defaulting to a custom internal-only model for Ants, and there might be
  // Ants using new or unknown org IDs that haven't been gated in.
  if (
    process.env.USER_TYPE === 'ant' &&
    !process.env.ANTHROPIC_MODEL &&
    error instanceof Error &&
    error.message.toLowerCase().includes('invalid model name')
  ) {
    // Get organization ID from config - only use OAuth account data when actively using OAuth
    const orgId = getOauthAccountInfo()?.organizationUuid
    const baseMsg = `[ANT-ONLY] Your org isn't gated into the \`${model}\` model. Either run \`claude\` with \`ANTHROPIC_MODEL=${getDefaultMainLoopModelSetting()}\``
    const msg = orgId
      ? `${baseMsg} or share your orgId (${orgId}) in ${MACRO.FEEDBACK_CHANNEL} for help getting access.`
      : `${baseMsg} or reach out in ${MACRO.FEEDBACK_CHANNEL} for help getting access.`

    return createAssistantAPIErrorMessage({
      content: msg,
      error: 'invalid_request',
    })
  }

  if (
    error instanceof Error &&
    error.message.includes('Your credit balance is too low')
  ) {
    // Official 2.1.323 (#1997): When a claude.ai login expired and Claude Code
    // fell back to a saved Console API key or `ant auth login` profile without
    // credit, explain that the claude.ai login expired instead of showing bare
    // "Credit balance is too low".
    const expiredFallbackLabel = getExpiredClaudeAiCreditFallbackLabel()
    if (expiredFallbackLabel !== null) {
      const billingUrl = 'https://platform.claude.com/settings/billing'
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: getIsNonInteractiveSession()
          ? `Failed to authenticate: your claude.ai login expired. Claude Code tried ${expiredFallbackLabel} instead, but it doesn't have enough credit. Run \`claude auth login\` to sign in again, or add funds: ${billingUrl}`
          : `OAuth token expired · Please run /login · Claude Code tried ${expiredFallbackLabel} instead, but it doesn't have enough credit · Or add funds: ${billingUrl}`,
      })
    }
    return createAssistantAPIErrorMessage({
      content: CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE,
      error: 'billing_error',
    })
  }
  // "Organization has been disabled" — commonly a stale ANTHROPIC_API_KEY
  // from a previous employer/project overriding subscription auth. Only handle
  // the env-var case; apiKeyHelper and /login-managed keys mean the active
  // auth's org is genuinely disabled with no dormant fallback to point at.
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('organization has been disabled')
  ) {
    const { source } = getAnthropicApiKeyWithSource()
    // getAnthropicApiKeyWithSource conflates the env var with FD-passed keys
    // under the same source value, and in CCR mode OAuth stays active despite
    // the env var. The three guards ensure we only blame the env var when it's
    // actually set and actually on the wire.
    if (
      source === 'ANTHROPIC_API_KEY' &&
      process.env.ANTHROPIC_API_KEY &&
      !isClaudeAISubscriber()
    ) {
      const hasStoredOAuth = getClaudeAIOAuthTokens()?.accessToken != null
      // Not 'authentication_failed' — that triggers VS Code's showLogin(), but
      // login can't fix this (approved env var keeps overriding OAuth). The fix
      // is configuration-based (unset the var), so invalid_request is correct.
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: hasStoredOAuth
          ? ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH
          : ORG_DISABLED_ERROR_MESSAGE_ENV_KEY,
      })
    }
  }

  // densable 2.1.243 `lb` — invalid header rejected before send.
  if (error instanceof InvalidRequestHeaderValueError) {
    if (error.source === '/login managed key' || error.source === 'claude.ai') {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: INVALID_API_KEY_ERROR_MESSAGE,
      })
    }
    let base = INVALID_AUTH_TOKEN_ERROR_MESSAGE
    if (error.source === 'ANTHROPIC_CUSTOM_HEADERS') {
      base = INVALID_CUSTOM_HEADERS_ERROR_MESSAGE
    } else if (!error.isUserSupplied) {
      base = API_ERROR_MESSAGE_PREFIX
    } else if (error.header === 'other') {
      base = INVALID_REQUEST_HEADER_ERROR_MESSAGE
    } else if (error.header === 'X-Api-Key') {
      base = INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL
    }
    return createAssistantAPIErrorMessage({
      error: 'invalid_request',
      content: `${base} · ${error.message}`,
    })
  }

  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('x-api-key')
  ) {
    // In CCR mode, auth is via JWTs - this is likely a transient network issue
    if (isCCRMode()) {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: CCR_AUTH_ERROR_MESSAGE,
      })
    }

    if (isBgGatewayWithheld()) {
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: getBgGatewayWithheldMessage(),
      })
    }

    // Check if the API key is from an external source
    const { source } = getAnthropicApiKeyWithSource()
    const isExternalSource =
      source === 'ANTHROPIC_API_KEY' || source === 'apiKeyHelper'

    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: isExternalSource
        ? INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL
        : INVALID_API_KEY_ERROR_MESSAGE,
    })
  }

  // Official yEt — OAuthRefreshDeadError (including reachedTimeLimit)
  if (error instanceof OAuthRefreshDeadError) {
    const reachedTimeLimit =
      'reachedTimeLimit' in error && error.reachedTimeLimit === true
    const headlessTimeLimit =
      'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs'
    const headlessExpired =
      'Failed to authenticate: OAuth session expired' +
      ' and could not be refreshed'
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: getIsNonInteractiveSession()
        ? reachedTimeLimit
          ? headlessTimeLimit
          : headlessExpired
        : reachedTimeLimit
          ? 'Login reached its time limit · Please run /login'
          : 'Login expired · Please run /login',
    })
  }

  // densable 2.1.248: if (e instanceof Zye) return Ho({error:"server_error", content: De()?API:h5t})
  if (error instanceof OAuthRefreshLockTimeoutError) {
    return createAssistantAPIErrorMessage({
      error: 'server_error',
      content: getIsNonInteractiveSession()
        ? OAUTH_REFRESH_LOCK_TIMEOUT_API_MESSAGE
        : OAUTH_REFRESH_LOCK_TIMEOUT_MESSAGE,
    })
  }

  // densable `let r = e instanceof yz ? e : Upe(e); if (r) oo({error:"account_on_hold", content: YOn(r.url)})`
  {
    const hold =
      error instanceof OAuthAccountOnHoldError
        ? error
        : getProfileAccountOnHold(error)
    if (hold) {
      return createAssistantAPIErrorMessage({
        error: 'account_on_hold',
        content: formatAccountOnHoldUseMessage(hold.url),
      })
    }
  }

  // leftover 239 DUr / densable oRr — expired profile credentials, no refresh.
  // Gold: if(DUr(e)) return Xd({error:"invalid_request",content:hNn()?HbE:IbE})
  {
    const {
      isAnthropicProfileOauthExpiredError,
      isProfileImplicitUserOauth,
      clearAnthropicProfileCaches,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/anthropicProfile.js') as typeof import('../../utils/anthropicProfile.js')
    if (isAnthropicProfileOauthExpiredError(error)) {
      clearAnthropicProfileCaches()
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: isProfileImplicitUserOauth()
          ? PROFILE_LOGIN_EXPIRED_IMPLICIT_MESSAGE
          : PROFILE_LOGIN_EXPIRED_MESSAGE,
      })
    }
  }

  // Official 2.1.325 #2260: organization policy / DLP request denial carries
  // `apiError: 'dlp_request_denied'` (must precede generic 400/403 handlers so
  // a 403 policy block is not misclassified as authentication_failed).
  if (isDlpRequestDeniedError(error) && error instanceof Error) {
    const rawDetail =
      error instanceof APIError &&
      error.error &&
      typeof error.error === 'object' &&
      typeof (error.error as { error?: { message?: unknown } }).error
        ?.message === 'string'
        ? (error.error as { error: { message: string } }).error.message
        : error.message
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: ${sanitizeGatewayErrorText(rawDetail)}`,
      error: 'invalid_request',
      apiError: 'dlp_request_denied',
    })
  }

  // Official 2.1.326 (#63) `vas` / `tye`: non-origin Cloudflare 403 block page
  // must precede generic 401/403 auth handling so Claude does not falsely tell
  // users to sign in again when a proxy/VPN/firewall/CDN blocked the request.
  if (isNonOriginCloudflare403Error(error)) {
    return createAssistantAPIErrorMessage({
      content: NETWORK_EDGE_BLOCKED_MESSAGE,
      error: 'unknown',
      apiError: 'network_edge_blocked',
    })
  }

  // Official 2.1.326 (#265) `gds` / `hds`: Console sign-in refused because the
  // organization disabled API key authentication -> guide user to `/login`.
  if (isApiKeyAuthDisabledManagedKeyError(error)) {
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      apiError: 'api_key_auth_disabled',
      content: getApiKeyAuthDisabledMessage(),
    })
  }

  // Check for OAuth token revocation error
  if (
    error instanceof APIError &&
    error.status === 403 &&
    error.message.includes('OAuth token has been revoked')
  ) {
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: getTokenRevokedErrorMessage(),
    })
  }

  // Check for OAuth organization not allowed error
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403) &&
    error.message.includes(
      'OAuth authentication is currently not allowed for this organization',
    )
  ) {
    // densable 2.1.234: errorKind oauth_org_not_allowed (LMv auth clear)
    return createAssistantAPIErrorMessage({
      error: 'oauth_org_not_allowed',
      content: getOauthOrgNotAllowedErrorMessage(),
    })
  }

  // Generic handler for other 401/403 authentication errors
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403)
  ) {
    // In CCR mode, auth is via JWTs - this is likely a transient network issue
    if (isCCRMode()) {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: CCR_AUTH_ERROR_MESSAGE,
      })
    }

    // densable 2.1.228 #14 GCP auth copy (KKd/YKd):
    // - densable `Vn()==="anthropicGoogleCloud"` (USE_ANTHROPIC_GOOGLE_CLOUD) → KKd/YKd
    // - densable pure `vertex` falls through to /login; local also stamps KKd for
    //   provider==='vertex' so Cre() short-circuits after the auth cap (ugi).
    // Gate must cover both paths that isVertexAuthError (ugi) treats as GCP.
    const provider = getAPIProvider()
    const vertexish =
      provider === 'vertex' ||
      provider === 'anthropicGoogleCloud' ||
      isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD)
    if (vertexish) {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: formatVertexAuthErrorMessage(error),
      })
    }

    // densable GKd/VKd — Bedrock / AWS / mantle (constants were Cre-only until wired).
    // Align gate with withRetry isBedrockAuthError provider set.
    // Official 2.1.323 (#2006): when Amazon Bedrock refuses the account a model
    // (403 model access refusal), tell the user to enable the model in the
    // Amazon Bedrock console rather than refreshing AWS credentials.
    if (isBedrockishAuthProvider()) {
      if (isBedrockModelAccessRefusalError(error)) {
        const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
        const safeMsg = sanitizeGatewayErrorText(error.message)
        return createAssistantAPIErrorMessage({
          error: 'authentication_failed',
          content: `Model access error · enable this model for your account and region in the Amazon Bedrock console, or run ${switchCmd} to pick another model · ${API_ERROR_MESSAGE_PREFIX}: ${safeMsg}`,
        })
      }
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: formatBedrockAuthErrorMessage(error),
      })
    }

    const safeAuthMessage = sanitizeGatewayErrorText(error.message)
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: formatAuthErrorWithoutInapplicableLogin(safeAuthMessage),
    })
  }

  // densable GKd: CredentialsProviderError is not APIError — still auth-fail
  // for Bedrockish providers (SDK rejects before HTTP when .aws Expiration past).
  if (
    error instanceof Error &&
    isBedrockishAuthProvider() &&
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (
      require('../../utils/aws.js') as {
        isAwsCredentialsProviderError: (err: unknown) => boolean
      }
    ).isAwsCredentialsProviderError(error)
  ) {
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: formatBedrockAuthErrorMessage(error),
    })
  }

  // Official VX(e) — cloud_credential_error for Foundry/Azure credential failures
  {
    const cloudProvider = getCloudCredentialProvider(error)
    if (cloudProvider !== null) {
      const detail = (error instanceof Error ? error.message : String(error))
        .trimEnd()
        .replace(/[.,!?…]+$/, '')
      return createAssistantAPIErrorMessage({
        error: 'cloud_credential_error' as SDKAssistantMessageError,
        content: `${API_ERROR_MESSAGE_PREFIX}: Could not load ${cloudProvider} credentials · ${detail}. Check or refresh your ${cloudProvider} credentials and try again.`,
      })
    }
  }

  // Bedrock errors like "403 You don't have access to the model with the specified model ID."
  // don't contain the actual model ID
  // Official USE_BEDROCK densable.
  let useBedrockErr = isUseBedrockEnvEnabled()
  if (
    useBedrockErr &&
    error instanceof Error &&
    (error.message.toLowerCase().includes('model id') ||
      isBedrockModelAccessRefusalError(error))
  ) {
    const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
    const fallbackSuggestion = get3PModelFallbackSuggestion(model)
    const cleanErrMsg = error.message.replace(/[.!?…]+$/, '')
    const fallbackLine = fallbackSuggestion
      ? ` Try ${switchCmd} to switch to ${fallbackSuggestion}.`
      : ` Run ${switchCmd} to pick a different model.`

    // Official 2.1.333 #314 (`mcs`/`gcs`): when Bedrock returns 400 "model
    // identifier is invalid" for a region-prefixed model (e.g. `eu.*`), explain
    // that Claude Code couldn't confirm the prefix and how to fix it.
    if (
      error instanceof APIError &&
      error.status === 400 &&
      isBedrockModelAccessRefusalError(error)
    ) {
      const baseModelId = model.replace(/\[[^\]]+\]$/, '')
      const diagnosis = diagnoseBedrockRegionPrefixMismatch(baseModelId)
      if (diagnosis) {
        const hint = formatBedrockRegionPrefixHint({
          diagnosis,
          modelId: baseModelId,
          rawModel: model,
          fallbackSuggestionLine: fallbackLine || ' Choose a different model.',
          isSessionModel: true,
        })
        return createAssistantAPIErrorMessage({
          content: `${API_ERROR_MESSAGE_PREFIX} (${baseModelId}): ${cleanErrMsg}. ${hint}`,
          error: 'model_not_found',
        })
      }
    }

    // densable 2.1.234: errorKind model_not_found (LMv model_unavailable clear)
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX} (${model}): ${cleanErrMsg}.${fallbackLine}`,
      error: 'model_not_found',
    })
  }

  // 404 Not Found — usually means the selected model doesn't exist or isn't
  // available. Guide the user to /model so they can pick a valid one.
  // For 3P users, suggest a specific fallback model they can try.
  if (error instanceof APIError && error.status === 404) {
    const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
    const fallbackSuggestion = get3PModelFallbackSuggestion(model)
    // densable 2.1.234: errorKind model_not_found (LMv model_unavailable clear)
    return createAssistantAPIErrorMessage({
      content: fallbackSuggestion
        ? `The model ${model} is not available on your ${getAPIProvider()} deployment. Try ${switchCmd} to switch to ${fallbackSuggestion}, or ask your admin to enable this model.`
        : `There's an issue with the selected model (${model}). It may not exist or you may not have access to it. Run ${switchCmd} to pick a different model.`,
      error: 'model_not_found',
    })
  }

  // Connection errors (non-timeout) — use formatAPIError for detailed messages
  if (error instanceof APIConnectionError) {
    const rawFormatted = formatAPIError(error)
    const formatted = sanitizeGatewayErrorText(rawFormatted)
    const code = extractConnectionErrorDetails(error)?.code
    // Official 2.1.326 (#174 & #263) `p0n` / `ptn`: classify
    // CERT_SIGNATURE_FAILURE as `tls_cert_signature_failure` (never
    // `connection_failed`) with the CA-renewal explanation and IT guidance.
    if (isCertSignatureFailureError(error)) {
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: SSL certificate verification failed (CERT_SIGNATURE_FAILURE). ${formatCertSignatureFailureCause()}`,
        error: 'unknown',
        apiError: 'tls_cert_signature_failure',
      })
    }
    // Official 2.1.323 (#2072) `Xw` / `ek`: certificate name-constraint errors
    // fail fast with an actionable explanation of how to fix the certificate.
    if (code !== undefined && NAME_CONSTRAINT_CERT_ERROR_CODES.has(code)) {
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: ${formatNameConstraintCertErrorMessage(code)} (${code})`,
        error: 'unknown',
      })
    }
    if (code !== undefined && DECOMPRESSION_ERROR_CODES.has(code)) {
      const proxyHint =
        isCCRMode() || getIsNonInteractiveSession()
          ? ''
          : ' If it keeps happening, check any proxy or gateway between Claude Code and the API.'
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: The response could not be read (${code}). Try again.${proxyHint}`,
        error: 'unknown',
      })
    }
    let hint = ''
    if (
      code !== undefined &&
      rawFormatted === `Connection dropped (${code})` &&
      !isCCRMode() &&
      getAPIProvider() === 'firstParty' &&
      process.env.ANTHROPIC_UNIX_SOCKET === undefined
    ) {
      const proxySource = [
        'https_proxy',
        'HTTPS_PROXY',
        'http_proxy',
        'HTTP_PROXY',
      ].find(key => Boolean(process.env[key]))
      const baseUrl =
        process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
      const hasCustomGateway =
        Boolean(process.env.ANTHROPIC_BASE_URL) &&
        !isFirstPartyAnthropicBaseUrl()
      const checkTargets = [
        ...(proxySource && !shouldBypassProxy(baseUrl)
          ? [`the proxy set in ${proxySource}`]
          : []),
        ...(hasCustomGateway ? ['the gateway set in ANTHROPIC_BASE_URL'] : []),
      ]
      hint =
        checkTargets.length > 0
          ? `. Check ${checkTargets.join(' and ')}, then try again.`
          : '. A VPN, firewall, or security software can cause this. Check those or switch networks, then try again.'
    }
    const baseContent = `${API_ERROR_MESSAGE_PREFIX}: ${formatted}${hint}`
    const content =
      getAPIProvider() === 'bedrock'
        ? appendGovCloudBedrockFipsHintIfNeeded(
            baseContent,
            getAWSRegion(),
            process.env.ANTHROPIC_BEDROCK_BASE_URL,
          )
        : baseContent
    return createAssistantAPIErrorMessage({
      content,
      error: 'unknown',
    })
  }

  // Official 2.1.333 #212 (`Jmo`): HTTP 400 client certificate error page.
  if (isClientCertificate400Error(error)) {
    const formatted = sanitizeGatewayErrorText(
      error instanceof APIError ? formatAPIError(error) : errorMessage(error),
    )
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: ${formatted}. ${
        process.env.CLAUDE_CODE_CLIENT_CERT
          ? "The server didn't get a valid client certificate. Check that the files in CLAUDE_CODE_CLIENT_CERT and CLAUDE_CODE_CLIENT_KEY exist and the certificate hasn't expired, then try again or start a new session. If that doesn't help, ask your IT team."
          : "The server needs a valid client certificate, and CLAUDE_CODE_CLIENT_CERT isn't set. If a proxy supplies it, check the proxy. Otherwise, ask your IT team."
      }`,
      error: 'unknown',
      apiError: 'client_certificate',
    })
  }

  // Official 2.1.332 #83 (`mpi`): plain-language message for compressed
  // response decode errors (ZlibError, BrotliDecompressionError, etc.).
  {
    const conn = extractConnectionErrorDetails(error)
    const decodeCode =
      conn && DECOMPRESSION_ERROR_CODES.has(conn.code)
        ? conn.code
        : error instanceof Error && DECOMPRESSION_ERROR_CODES.has(error.name)
          ? error.name
          : undefined
    if (decodeCode !== undefined) {
      const proxyHint =
        isCCRMode() || getIsNonInteractiveSession()
          ? ''
          : ' If it keeps happening, check any proxy or gateway between Claude Code and the API.'
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: The response could not be read (${decodeCode}). Try again.${proxyHint}`,
        error: 'unknown',
      })
    }
  }

  if (error instanceof Error) {
    const gatewayUrl =
      'gatewayUrl' in error &&
      typeof (error as { gatewayUrl?: unknown }).gatewayUrl === 'string'
        ? (error as { gatewayUrl: string }).gatewayUrl
        : undefined
    const detail = gatewayUrl
      ? formatGatewayErrorMessage(gatewayUrl, error.message)
      : sanitizeGatewayErrorText(error.message)
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: ${detail}`,
      error: 'unknown',
    })
  }
  return createAssistantAPIErrorMessage({
    content: API_ERROR_MESSAGE_PREFIX,
    error: 'unknown',
  })
}

/**
 * For 3P users, suggest a fallback model when the selected model is unavailable.
 * Returns a model name suggestion, or undefined if no suggestion is applicable.
 */
function get3PModelFallbackSuggestion(model: string): string | undefined {
  if (getAPIProvider() === 'firstParty') {
    return undefined
  }
  // @[MODEL LAUNCH]: Add a fallback suggestion chain for the new model → previous version for 3P
  const m = model.toLowerCase()
  // If the failing model looks like an Opus 4.6 variant, suggest the default Opus (4.1 for 3P)
  if (m.includes('opus-4-7') || m.includes('opus_4_7')) {
    return getModelStrings().opus46
  }
  if (m.includes('opus-4-6') || m.includes('opus_4_6')) {
    return getModelStrings().opus41
  }
  // If the failing model looks like a Sonnet 4.6 variant, suggest Sonnet 4.5
  if (m.includes('sonnet-4-6') || m.includes('sonnet_4_6')) {
    return getModelStrings().sonnet45
  }
  // If the failing model looks like a Sonnet 4.5 variant, suggest Sonnet 4
  if (m.includes('sonnet-4-5') || m.includes('sonnet_4_5')) {
    return getModelStrings().sonnet40
  }
  return undefined
}

/**
 * Classifies an API error into a specific error type for analytics tracking.
 * Returns a standardized error type string suitable for Datadog tagging.
 */
export function classifyAPIError(error: unknown): string {
  // Aborted requests
  if (error instanceof Error && error.message === 'Request was aborted.') {
    return 'aborted'
  }

  // densable 2.1.243 `zz`: user-supplied `lb` before timeout.
  if (error instanceof InvalidRequestHeaderValueError && error.isUserSupplied) {
    return error.header === 'other'
      ? 'invalid_request_header'
      : 'invalid_api_key'
  }

  // Timeout errors — densable YLr/P5p:
  //   P5p(e) || Error.message.startsWith("Stream idle timeout") → api_timeout
  // P5p ≈ APIConnectionTimeoutError | APIConnectionError+timeout |
  // BodyIdleTimeoutError (byte-stream idle, recoverable for 3P providers).
  if (
    error instanceof APIConnectionTimeoutError ||
    (error instanceof APIConnectionError &&
      error.message.toLowerCase().includes('timeout')) ||
    (error instanceof Error &&
      error.message.startsWith('Stream idle timeout')) ||
    (error instanceof Error && error.name === 'BodyIdleTimeoutError')
  ) {
    return 'api_timeout'
  }

  // Check for repeated 529 errors
  if (
    error instanceof Error &&
    error.message.includes(REPEATED_529_ERROR_MESSAGE)
  ) {
    return 'repeated_529'
  }

  // Check for emergency capacity off switch
  if (
    error instanceof Error &&
    error.message.includes(CUSTOM_OFF_SWITCH_MESSAGE)
  ) {
    return 'capacity_off_switch'
  }

  // Rate limiting
  if (error instanceof APIError && error.status === 429) {
    return 'rate_limit'
  }

  // Server overload (529)
  if (
    error instanceof APIError &&
    (error.status === 529 ||
      error.message?.includes('"type":"overloaded_error"'))
  ) {
    return 'server_overload'
  }

  // Prompt/content size errors
  if (
    error instanceof Error &&
    (error.message
      .toLowerCase()
      .includes(PROMPT_TOO_LONG_ERROR_MESSAGE.toLowerCase()) ||
      isBedrockInputTooLongMessage(error.message))
  ) {
    return 'prompt_too_long'
  }

  // PDF errors
  if (
    error instanceof Error &&
    /maximum of \d+ PDF pages/.test(error.message)
  ) {
    return 'pdf_too_large'
  }

  if (
    error instanceof Error &&
    error.message.includes('The PDF specified is password protected')
  ) {
    return 'pdf_password_protected'
  }

  // Image size errors
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image exceeds') &&
    error.message.includes('maximum')
  ) {
    return 'image_too_large'
  }

  // Many-image dimension errors
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image dimensions exceed') &&
    error.message.includes('many-image')
  ) {
    return 'image_too_large'
  }

  // Official 2.1.299 (#630): unprocessable image block
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('Could not process image')
  ) {
    return 'image_unprocessable'
  }

  // Tool use errors (400)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(
      '`tool_use` ids were found without `tool_result` blocks immediately after',
    )
  ) {
    return 'tool_use_mismatch'
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('unexpected `tool_use_id` found in `tool_result`')
  ) {
    return 'unexpected_tool_result'
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('`tool_use` ids must be unique')
  ) {
    return 'duplicate_tool_use_id'
  }

  // densable 2.1.251 d6e — parse only; gold does not throw.
  if (parseEffortUnsupportedWhenThinkingDisabled(error) !== null) {
    return 'effort_thinking_disabled'
  }

  // densable 2.1.251 `pte` — 400 empty text content block wording.
  if (
    error instanceof APIError &&
    error.status === 400 &&
    (error.message.includes('text content blocks must be non-empty') ||
      error.message.includes(
        'text content blocks must contain non-whitespace text',
      ))
  ) {
    return 'empty_text_block'
  }

  // Invalid model errors (400)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('invalid model name')
  ) {
    return 'invalid_model'
  }

  // Credit/billing errors
  if (
    error instanceof Error &&
    error.message
      .toLowerCase()
      .includes(CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE.toLowerCase())
  ) {
    return 'credit_balance_low'
  }

  // Authentication errors
  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('x-api-key')
  ) {
    return 'invalid_api_key'
  }

  if (isNonOriginCloudflare403Error(error)) {
    return 'network_edge_blocked'
  }

  if (isApiKeyAuthDisabledManagedKeyError(error)) {
    return 'api_key_auth_disabled'
  }

  if (isVertexRequestSizeLimitError(error)) {
    return 'request_too_large'
  }

  if (
    error instanceof APIError &&
    error.status === 403 &&
    error.message.includes('OAuth token has been revoked')
  ) {
    return 'token_revoked'
  }

  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403) &&
    error.message.includes(
      'OAuth authentication is currently not allowed for this organization',
    )
  ) {
    return 'oauth_org_not_allowed'
  }

  // Official yEt — OAuthRefreshDeadError
  if (error instanceof OAuthRefreshDeadError) {
    return 'auth_error'
  }

  // densable `e instanceof N8 || e instanceof yz` → auth_error. N8 is not local.
  if (error instanceof OAuthAccountOnHoldError) {
    return 'auth_error'
  }

  // densable 2.1.248: if (e instanceof Zye) return "oauth_refresh_lock_timeout"
  if (error instanceof OAuthRefreshLockTimeoutError) {
    return 'oauth_refresh_lock_timeout'
  }

  if (getCloudCredentialProvider(error) !== null) {
    return 'cloud_credential_error'
  }

  // Official 2.1.323 (#2006): Bedrock 403 model-access refusals classify as
  // bedrock_model_access rather than generic auth_error.
  if (isBedrockModelAccessRefusalError(error)) {
    return 'bedrock_model_access'
  }

  // Generic auth errors
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403)
  ) {
    return 'auth_error'
  }

  // Bedrock-specific errors
  // Official USE_BEDROCK densable.
  let useBedrockClass = isUseBedrockEnvEnabled()
  if (
    useBedrockClass &&
    error instanceof Error &&
    error.message.toLowerCase().includes('model id')
  ) {
    return 'bedrock_model_access'
  }

  // Status code based fallbacks
  if (error instanceof APIError) {
    const status = error.status
    if (status >= 500) return 'server_error'
    if (status >= 400) return 'client_error'
  }

  // Connection errors - check for SSL/TLS issues first
  if (error instanceof APIConnectionError) {
    if (isCertSignatureFailureError(error)) {
      return 'tls_cert_signature_failure'
    }
    const connectionDetails = extractConnectionErrorDetails(error)
    if (connectionDetails?.isSSLError) {
      return 'ssl_cert_error'
    }
    return 'connection_error'
  }

  return 'unknown'
}

const AZURE_CREDENTIAL_ERROR_NAMES = new Set([
  'CredentialUnavailableError',
  'AuthenticationError',
  'AggregateAuthenticationError',
  'AuthenticationRequiredError',
])

function findErrorInCauseChain(
  error: unknown,
  predicate: (err: Error) => boolean,
): Error | undefined {
  let current: unknown = error
  const seen = new Set<unknown>()
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (current instanceof Error && predicate(current)) {
      return current
    }
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/**
 * Official VX — identifies cloud credential loading errors (e.g. Azure on Foundry).
 */
export function getCloudCredentialProvider(error: unknown): 'Azure' | null {
  if (error instanceof APIError && error.status !== undefined) {
    return null
  }
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY) &&
    findErrorInCauseChain(error, err =>
      AZURE_CREDENTIAL_ERROR_NAMES.has(err.name),
    ) !== undefined
  ) {
    return 'Azure'
  }
  return null
}

export function categorizeRetryableAPIError(
  error: APIError,
): SDKAssistantMessageError {
  if (
    error.status === 529 ||
    error.message?.includes('"type":"overloaded_error"')
  ) {
    return 'rate_limit'
  }
  if (error.status === 429) {
    return 'rate_limit'
  }
  if (error.status === 401 || error.status === 403) {
    return 'authentication_failed'
  }
  if (error.status !== undefined && error.status >= 408) {
    return 'server_error'
  }
  return 'unknown'
}

/**
 * Official 2.1.345 (#292): Real-time cyber safeguards support article URL and
 * automatic model switching table for messages flagged as `cryptanalysis`:
 * - `claude-fable-5-2` -> `claude-fable-5-1`
 * - `claude-opus-5-5` -> `claude-opus-5`
 * Preserves `[1m]` suffix when present.
 */
export const SAFEGUARD_CYBER_SUPPORT_URL =
  'https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude'

export function resolveCryptanalysisSafeguardFallback(
  model: string,
  apiRefusalCategory: unknown,
): { targetModel: string; notice: string } | null {
  if (apiRefusalCategory !== 'cryptanalysis') {
    return null
  }
  const has1m = /\[1m\]$/i.test(model.trim())
  const base = model.trim().replace(/\[1m\]$/i, '')
  const lower = base.toLowerCase()
  let targetBase: string | null = null
  if (lower.includes('fable-5-2')) {
    targetBase = base.replace(/fable-5-2/i, 'fable-5-1')
  } else if (lower.includes('opus-5-5')) {
    targetBase = base.replace(/opus-5-5/i, 'opus-5')
  }
  if (!targetBase) {
    return null
  }
  const targetModel = has1m ? `${targetBase}[1m]` : targetBase
  return {
    targetModel,
    notice: `Switching from ${model} to ${targetModel} after a cryptanalysis safeguard flag (${SAFEGUARD_CYBER_SUPPORT_URL}).`,
  }
}

export function isModelDoesNotSupportImageInputError(error: unknown): boolean {
  if (!(error instanceof APIError)) {
    return false
  }
  if (error.status !== 400 && error.status !== 422) {
    return false
  }
  const msg = (error.message ?? '').toLowerCase()
  return (
    msg.includes('does not support image input') ||
    msg.includes('does not support images') ||
    msg.includes('image input is not supported') ||
    msg.includes('vision is not supported')
  )
}

export function isSchemaEnforcementFailedStopReason(
  stopReason: string | null | undefined,
): boolean {
  return stopReason === 'schema_enforcement_failed'
}

export function getErrorMessageIfSchemaEnforcementFailed(
  stopReason: string | null | undefined,
): AssistantMessage | undefined {
  if (!isSchemaEnforcementFailedStopReason(stopReason)) {
    return undefined
  }
  logEvent('tengu_schema_enforcement_failed', {})
  return createAssistantAPIErrorMessage({
    content: `${API_ERROR_MESSAGE_PREFIX}: The model stopped because its output could not satisfy the required schema (schema_enforcement_failed).`,
    error: 'invalid_request',
  })
}

export function getErrorMessageIfRefusal(
  stopReason: BetaStopReason | null,
  model: string,
  stopDetails?: { category?: unknown; cyber_verification?: unknown } | null,
): AssistantMessage | undefined {
  if (stopReason !== 'refusal') {
    return
  }

  logEvent('tengu_refusal_api_response', {})

  const cryptanalysisFallback = resolveCryptanalysisSafeguardFallback(
    model,
    stopDetails?.category,
  )

  const baseMessage = getIsNonInteractiveSession()
    ? `${API_ERROR_MESSAGE_PREFIX}: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). Try rephrasing the request or attempting a different approach.`
    : `${API_ERROR_MESSAGE_PREFIX}: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). Please double press esc to edit your last message or start a new session for Claude Code to assist with a different task.`

  const modelSuggestion = cryptanalysisFallback
    ? ` ${cryptanalysisFallback.notice}`
    : model !== 'claude-sonnet-4-20250514'
      ? ' If you are seeing this refusal repeatedly, try running /model claude-sonnet-4-20250514 to switch models.'
      : ''

  // Official 2.1.321 (#1953): wire CYBER_VERIFICATION_NOTICE / Defense Access
  // copy into production refusal formatting when stop_details is cyber.
  const defenseAccessNote = formatCyberSafeguardDefenseAccessNote(stopDetails)
  const content = prependCyberVerificationNotice(
    baseMessage + modelSuggestion + defenseAccessNote,
    stopDetails,
  )

  return createAssistantAPIErrorMessage({
    content,
    error: 'invalid_request',
  })
}

const CREDENTIALED_URL_RE = /(?:https?|wss?):\/\/[^/\s"'<>()@]+@[^\s"'<>()]+/gi

/**
 * Official 2.1.321 #1932: strip embedded `username:password` credentials from
 * any gateway/proxy URL appearing inside error text.
 */
export function sanitizeGatewayErrorText(text: string): string {
  return text.replace(CREDENTIALED_URL_RE, match => {
    const trailingMatch = /[.,;:!?]+$/.exec(match)
    const trailing = trailingMatch ? trailingMatch[0] : ''
    const urlPart = trailing ? match.slice(0, -trailing.length) : match
    return `${stripGatewayUrlCredentials(urlPart)}${trailing}`
  })
}

/**
 * Official 2.1.321 `ELt` (#1932): format a gateway error referencing `rawUrl`
 * with any embedded `username:password` stripped.
 */
export function formatGatewayErrorMessage(
  rawUrl: string,
  detail: string,
): string {
  const safeUrl = stripGatewayUrlCredentials(rawUrl)
  return `Gateway error (${safeUrl}): ${sanitizeGatewayErrorText(detail)}`
}

/**
 * Official 2.1.319 (#1712 & #1713): when a `claude.ai` session ends and falls
 * back to an `ant auth login` profile, return a warning naming the billed
 * `<org> (Claude Console)` organization, or null if not in that state.
 */
export function getExpiredClaudeAiAntProfileWarning(): string | null {
  const active = detectActiveConsoleFallbackCredential()
  if (active?.kind !== 'ant_profile') {
    return null
  }
  return formatAntProfileFallbackWarning(active.organization)
}

export type TeamEnterpriseOverageWarning = {
  period: string | null
  disabledReason: string
  scope: string | null
  usageCreditsRequired: boolean
  overageConsentRequired: boolean
  message: string
}

/**
 * Official 2.1.339 (#25): Parse `anthropic-ratelimit-unified-overage-period`,
 * `anthropic-ratelimit-unified-overage-disabled-reason`, and
 * `anthropic-ratelimit-unified-overage-scope` for Team/Enterprise members
 * whose usage credits will not cover overage.
 */
export function extractTeamEnterpriseOverageWarning(
  headers: { get?: (name: string) => string | null } | null | undefined,
  subscriptionType: string | null | undefined,
): TeamEnterpriseOverageWarning | null {
  if (subscriptionType !== 'team' && subscriptionType !== 'enterprise') {
    return null
  }
  const disabledReason = headers?.get?.(
    'anthropic-ratelimit-unified-overage-disabled-reason',
  )
  if (!disabledReason) return null
  const period =
    headers?.get?.('anthropic-ratelimit-unified-overage-period') ?? null
  const scope =
    headers?.get?.('anthropic-ratelimit-unified-overage-scope') ?? null
  const usageCreditsRequired =
    disabledReason === 'out_of_credits' ||
    disabledReason === 'usage_credits_required' ||
    disabledReason === 'org_spend_cap_reached'
  const overageConsentRequired =
    disabledReason === 'overage_consent_required' ||
    disabledReason === 'not_enabled'
  if (!usageCreditsRequired && !overageConsentRequired) {
    return null
  }
  const periodPart = period ? ` (${period})` : ''
  const message = usageCreditsRequired
    ? `You've reached your usage limit${periodPart} and your organization's usage credits won't cover extra usage (${disabledReason}). Ask your admin to add credits or raise the limit.`
    : `You've reached your usage limit${periodPart} and extra usage is not enabled for your organization (${disabledReason}).`
  return {
    period,
    disabledReason,
    scope,
    usageCreditsRequired,
    overageConsentRequired,
    message,
  }
}

/** Official sjr / VO(e) — output blocked by content filtering policy (#14). */
export const OUTPUT_CONTENT_FILTERED_MESSAGE =
  'Output blocked by content filtering policy'

export function isOutputBlockedByContentFilterError(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    !error.message.includes(OUTPUT_CONTENT_FILTERED_MESSAGE)
  ) {
    return false
  }
  const orig =
    'originalError' in error && error.originalError instanceof Error
      ? error.originalError
      : error
  const status = orig instanceof APIError ? orig.status : undefined
  return status === undefined || status === 400
}

/** Official ijr / qvn(e) — unprocessable media item limit error (#13). */
export const UNPROCESSABLE_MEDIA_ERROR_MESSAGE =
  'Request rejected as unprocessable by the model (too many or oversized images, or unsupported parameters)'

function getApiErrorFirstLine(err: APIError): string {
  const inner = (err.error as { error?: { message?: unknown } } | undefined)
    ?.error?.message
  const raw =
    typeof inner === 'string' ? inner : err.message.replace(/^\d{3} /, '')
  const nl = raw.indexOf('\n')
  return nl === -1 ? raw : raw.slice(0, nl)
}

export function isUnprocessableMediaError(error: unknown): boolean {
  if (!(error instanceof APIError)) {
    return false
  }
  const status = error.status
  return (
    (status === undefined || status === 400) &&
    getApiErrorFirstLine(error).includes(UNPROCESSABLE_MEDIA_ERROR_MESSAGE)
  )
}

const UNEXPECTED_BETA_VALUES_RE =
  /Unexpected value\(s\) ((?:`[^`]+`(?:, )?)+) for the `anthropic[-_]beta`/

export type RejectedBetaMatch = {
  header: string
  exactMatch: boolean
  onlyMentioned: boolean
}

/**
 * Official rdt(e, sentBetas) + WB(e, beta) + fDe(e, beta) (#12) —
 * identify all rejected beta headers from an APIError (including non-400
 * statuses such as 422) so the caller can strip them in a single retry.
 */
export function findRejectedBetaHeaders(
  error: unknown,
  sentBetas: readonly string[],
): RejectedBetaMatch[] {
  if (!(error instanceof APIError)) {
    return []
  }
  const firstLine = getApiErrorFirstLine(error)
  const headerListMatch = UNEXPECTED_BETA_VALUES_RE.exec(firstLine)
  const msgListMatch = UNEXPECTED_BETA_VALUES_RE.exec(error.message)
  const results: RejectedBetaMatch[] = []
  const seen = new Set<string>()
  for (const header of sentBetas) {
    if (!header || seen.has(header)) {
      continue
    }
    const exactByUnexpected =
      headerListMatch?.index === 0 &&
      headerListMatch[1]?.includes(`\`${header}\``) === true
    const exactByTag = error.message.includes(`beta_header:${header}`)
    const exactByContextManagementExtra =
      header === CONTEXT_MANAGEMENT_BETA_HEADER &&
      error.message.includes(
        'context_management: Extra inputs are not permitted',
      )
    const exactMatch =
      exactByUnexpected || exactByTag || exactByContextManagementExtra
    const mentionedIn400 =
      error.status === 400 &&
      error.message.includes(header) &&
      msgListMatch?.[1]?.includes(`\`${header}\``) === true
    if (exactMatch || mentionedIn400) {
      seen.add(header)
      results.push({
        header,
        exactMatch,
        onlyMentioned: !exactMatch && !mentionedIn400,
      })
    }
  }
  return results
}

/**
 * Official Jz(e) (2.1.295 #358) — HTTP 400 with vague "invalid beta flag".
 */
export function isInvalidBetaFlagError(error: unknown): boolean {
  return (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('invalid beta flag')
  )
}

/**
 * Official cDe(e) (2.1.295 #358) — HTTP 400 naming context-1m beta or
 * "long context beta".
 */
export function isContext1mBetaRejectedError(error: unknown): boolean {
  return (
    error instanceof APIError &&
    error.status === 400 &&
    (error.message.includes(CONTEXT_1M_BETA_HEADER) ||
      error.message.includes('long context beta'))
  )
}

export type Context1mBetaRetryPhase =
  | 'idle'
  | 'retrying'
  | 'guessing'
  | 'spent'
  | 'unproven'

/**
 * Official I0o(eo) (2.1.295 #358) — decide whether an HTTP 400 on a [1m]
 * request should resend once without context-1m-2025-08-07.
 */
export function decideContext1mBetaRetry(params: {
  error: unknown
  phase: Context1mBetaRetryPhase
  context1mBetaSent: boolean
  isDirectAnthropicProvider?: boolean
  isFirstParty?: boolean
}): {
  action: 'retry:context-1m-beta' | null
  nextPhase: Context1mBetaRetryPhase
} {
  const {
    error,
    phase,
    context1mBetaSent,
    isDirectAnthropicProvider = false,
    isFirstParty = false,
  } = params
  if (!(error instanceof APIError) || error.status !== 400) {
    return { action: null, nextPhase: phase }
  }
  const explicit = isContext1mBetaRejectedError(error)
  const vague = !explicit && isInvalidBetaFlagError(error)
  if (phase === 'spent') {
    return { action: null, nextPhase: 'spent' }
  }
  if (phase !== 'idle') {
    const nextPhase: Context1mBetaRetryPhase =
      phase === 'guessing' && vague ? 'spent' : 'unproven'
    return { action: null, nextPhase }
  }
  if (
    !context1mBetaSent ||
    isDirectAnthropicProvider ||
    !(explicit || (vague && !isFirstParty))
  ) {
    return { action: null, nextPhase: phase }
  }
  return {
    action: 'retry:context-1m-beta',
    nextPhase: explicit ? 'retrying' : 'guessing',
  }
}
