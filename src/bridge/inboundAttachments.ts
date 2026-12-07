/**
 * Resolve file_uuid attachments on inbound bridge user messages.
 *
 * densable 2.1.225: photos (is_image && no sha256) are inlined as image content
 * blocks for the model; everything else still lands as @path refs after download
 * to ~/.claude/uploads/{sessionId}/. Peer SendFile (sha256 present) stays path-
 * only and reports integrity failures instead of silent drop.
 */

import type {
  Base64ImageSource,
  ContentBlockParam,
  ImageBlockParam,
} from '@anthropic-ai/sdk/resources/messages.mjs'
import axios from 'axios'
import { createHash, randomUUID } from 'crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'fs/promises'
import { basename, join } from 'path'
import { z } from 'zod/v4'
import { getSessionId } from '../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { registerChromeUploadAttachmentDigest } from '../utils/claudeInChrome/fileUpload.js'
import { CROSS_SESSION_MESSAGE_TAG } from '../constants/xml.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { getErrnoCode } from '../utils/errors.js'
import {
  type ImageLimits,
  maybeResizeAndDownsampleImageBuffer,
} from '../utils/imageResizer.js'
import { lazySchema } from '../utils/lazySchema.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  clearOAuthTokenCache,
} from '../utils/auth.js'
import {
  getBridgeAccessToken,
  getBridgeBaseUrl,
  getBridgeTokenOverride,
} from './bridgeConfig.js'

/** densable qpe / Dre — 30 MiB transfer cap (sha256-verified). */
export const INBOUND_ATTACHMENT_MAX_BYTES = 31_457_280
/** densable jhs — 35 MiB transfer cap for non-sha256 attachments (#695). */
export const INBOUND_ATTACHMENT_UNVERIFIED_MAX_BYTES = 36_700_160
/** densable Uee — max SendFile (sha256) attachments materialized per message. */
export const INBOUND_ATTACHMENT_MAX_COUNT = 16
/** densable Bn — max Remote Control / cloud attachments per message (#1242). */
export const INBOUND_ATTACHMENT_CLOUD_MAX_COUNT = 20
export const DISK_FULL_ATTACHMENT_NOTICE =
  'A file could not be saved: no space left on device'

export function attachmentCapForMessage(
  attachments: readonly { sha256?: unknown }[],
): number {
  return attachments.every(a => a.sha256 === undefined)
    ? INBOUND_ATTACHMENT_CLOUD_MAX_COUNT
    : INBOUND_ATTACHMENT_MAX_COUNT
}

function attachmentsMissingNotice(missing: number, total: number): string {
  if (total === 1) return '[attachment did not arrive]'
  if (missing === total) return `[${total} attachments did not arrive]`
  return `[${missing} of ${total} attachments did not arrive]`
}

const DOWNLOAD_TIMEOUT_MS = 30_000
const DOWNLOAD_MAX_ATTEMPTS = 3
const DOWNLOAD_RETRY_BASE_MS = 500

/** densable e8 — image inline resize limits. */
const INLINE_IMAGE_LIMITS: ImageLimits = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBase64Size: 5_242_880,
  targetRawSize: 3_932_160,
}

/**
 * densable RYd — open tag for DEe (`cross-session-message`), not command-name.
 * SEA: `RYd=new RegExp(\`^<${DEe}(?:[ \\t][^>\\r\\n\\v\\f\\u0085\\u2028\\u2029]*)?>\`)`
 */
const CROSS_SESSION_MESSAGE_OPEN_RE = new RegExp(
  `^<${CROSS_SESSION_MESSAGE_TAG}(?:[ \\t][^>\\r\\n\\v\\f\\u0085\\u2028\\u2029]*)?>`,
)

/**
 * densable `_je` prefixes before the cross-session-message tag (each ends with `\n`).
 * SEA: `[`${RQs}\n`,`${kQs}\n`,`${yZy}\n`]` where
 *   RQs = "Another Claude session sent a message while you were working:"
 *   kQs = "Another Claude session sent a message:"
 *   yZy = "A peer session sent a message while you were working:"
 */
const CROSS_SESSION_INLINE_DISABLE_PREFIXES = [
  'Another Claude session sent a message while you were working:\n',
  'Another Claude session sent a message:\n',
  'A peer session sent a message while you were working:\n',
] as const

function debug(msg: string): void {
  logForDebugging(`[bridge:inbound-attach] ${msg}`)
}

function featureOk(name: string): void {
  logEvent('tengu_feature_ok', {
    feature_name:
      name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

function featureSad(name: string, errorCode: string): void {
  logEvent('tengu_feature_sad', {
    feature_name:
      name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

function featureBad(name: string, errorCode: string): void {
  logEvent('tengu_feature_bad', {
    feature_name:
      name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

import {
  extractInboundAttachments,
  extractSilentResendAttachments,
  type InboundAttachment,
  inboundAttachmentSchema,
} from './inboundAttachmentExtract.js'
export {
  extractInboundAttachments,
  extractSilentResendAttachments,
  type InboundAttachment,
} from './inboundAttachmentExtract.js'

const attachmentsArraySchema = lazySchema(() =>
  z.array(inboundAttachmentSchema()),
)

type ResolveFailure = 'download' | 'digest_mismatch' | 'write'

type ResolveOneResult =
  | {
      imageBlock: ImageBlockParam
      path?: string
      fileName?: string
      plainName?: string
    }
  | { path: string; plainName?: string; inlineFellBack?: boolean }
  | { failure: ResolveFailure; writeErrorCode?: string }

const FAILURE_REASONS: Record<ResolveFailure, string> = {
  download: 'it could not be downloaded',
  digest_mismatch: 'it failed integrity verification',
  write: 'it could not be written to the uploads directory',
}

/**
 * Official 2.1.337 (#339, `chunk-wn5ptqt7.js@10024`, `chunk-872997pb.js@261799`):
 * Preserve Unicode NFC `plainName` (e.g. `報告.txt`) alongside the sanitized
 * ASCII disk filename so cloud sessions recognize attached files by their
 * non-English name in user prompts and across compaction.
 */
export function normalizeAttachmentPlainName(rawName: string): string {
  const base = basename(rawName).normalize('NFC').trim()
  return base || 'attachment'
}

/**
 * Official 2.1.336 (#160, `chunk-rgt3mgsc.js` `$Il`):
 * Returns true if the existing local file at a staged attachment destination
 * was created or modified at or after `sinceMs`.
 */
export function localOutputIsNewer(
  fileStat: { isFile(): boolean; mtimeMs: number; ctimeMs: number } | null,
  sinceMs: number,
): boolean {
  return (
    fileStat !== null &&
    fileStat.isFile() &&
    (fileStat.mtimeMs >= sinceMs || fileStat.ctimeMs >= sinceMs)
  )
}

/**
 * Official 2.1.336 (#160, `chunk-p731kpp0.js` `stageSyncedFile` / `ZRc`):
 * Before overwriting an existing staged attachment destination, check whether
 * Claude edited the local copy (via `localOutputIsNewer` or SHA-256 mismatch
 * against `expectedLocalSha256` and incoming `contentSha256`). If a local edit
 * would be clobbered, return a non-clobbering sibling path instead.
 */
export async function resolveNonClobberingAttachmentPath(
  destPath: string,
  incomingBuf: Buffer,
  options?: {
    sinceMs?: number
    expectedLocalSha256?: string
  },
): Promise<{ targetPath: string; conflictAvoided: boolean }> {
  let existingStat: Awaited<ReturnType<typeof stat>> | null = null
  try {
    existingStat = await stat(destPath)
  } catch {
    return { targetPath: destPath, conflictAvoided: false }
  }
  if (!existingStat.isFile()) {
    return { targetPath: destPath, conflictAvoided: false }
  }

  let existingSha256: string | undefined
  try {
    const existingBuf = await readFile(destPath)
    existingSha256 = sha256Hex(existingBuf)
  } catch {
    // Fall through to stat-based check
  }

  const incomingSha256 = sha256Hex(incomingBuf)
  if (existingSha256 === incomingSha256) {
    // Identical content — safe to keep as-is
    return { targetPath: destPath, conflictAvoided: false }
  }

  const editedBySha =
    options?.expectedLocalSha256 !== undefined
      ? existingSha256 !== undefined &&
        existingSha256 !== options.expectedLocalSha256
      : existingSha256 !== undefined
  const editedByTime =
    options?.sinceMs !== undefined &&
    localOutputIsNewer(existingStat, options.sinceMs)

  if (editedBySha || editedByTime) {
    const lastDot = destPath.lastIndexOf('.')
    const hasExt =
      lastDot > destPath.lastIndexOf('/') && destPath.length - lastDot <= 16
    const stem = hasExt ? destPath.slice(0, lastDot) : destPath
    const ext = hasExt ? destPath.slice(lastDot) : ''
    const nonClobberPath = `${stem}-${randomUUID().slice(0, 8)}${ext}`
    return { targetPath: nonClobberPath, conflictAvoided: true }
  }

  return { targetPath: destPath, conflictAvoided: false }
}

/**
 * densable DDr — strip path components and keep only filename-safe chars.
 * file_name comes from the network (web composer), so treat it as untrusted.
 */
function sanitizeFileName(name: string): string {
  const base = basename(name).replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment'
  const lastDot = base.lastIndexOf('.')
  const ext =
    lastDot > 0 && base.length - lastDot <= 16 ? base.slice(lastDot) : ''
  const stem = ext ? base.slice(0, lastDot) : base
  const maxStem = 200 - ext.length
  return (stem.length > maxStem ? stem.slice(0, maxStem) : stem) + ext
}

function uploadsDir(): string {
  return join(getClaudeConfigHomeDir(), 'uploads', getSessionId())
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** densable Woi — size + sha256 integrity check. */
function verifyIntegrity(
  buf: Buffer,
  att: Pick<InboundAttachment, 'sha256' | 'file_size'>,
): boolean {
  if (typeof att.file_size === 'number' && buf.length !== att.file_size) {
    return false
  }
  return sha256Hex(buf) === att.sha256
}

/** densable RIn. */
function undeliveredNotice(fileName: string, reason: string): string {
  return `[SendFile: "${sanitizeFileName(fileName)}" was not delivered — ${reason}]`
}

/** densable kIn. */
function droppedNotice(count: number): string {
  return `[SendFile: ${count} additional attachment(s) were dropped — max ${INBOUND_ATTACHMENT_MAX_COUNT} per message]`
}

/**
 * densable Voi — insert path-ref prefix after a leading cross-session wrapper
 * when present; otherwise plain prepend.
 */
function insertPrefixAfterCrossSessionWrapper(
  text: string,
  prefix: string,
): string {
  if (!prefix) return text
  const re = new RegExp(`^<${CROSS_SESSION_MESSAGE_TAG}\\b[^>]*>\\n?`)
  const m = re.exec(text)
  return m ? m[0] + prefix + text.slice(m[0].length) : prefix + text
}

/**
 * densable `qvt` — true when content is a peer/cross-session wrap that starts
 * with `<cross-session-message…>` (optionally after densable `_je` prefixes).
 *
 * Used by `resolveAndPrepend` / WLi to **disable image inline** so peer
 * attachments stay @path refs. Historical export name kept; this is **not**
 * slash `command-name` detection (SEA RYd uses DEe = cross-session-message).
 */
export function looksLikeSlashCommandContent(content: string): boolean {
  if (CROSS_SESSION_MESSAGE_OPEN_RE.test(content)) return true
  const prefix = CROSS_SESSION_INLINE_DISABLE_PREFIXES.find(p =>
    content.startsWith(p),
  )
  return (
    prefix !== undefined &&
    CROSS_SESSION_MESSAGE_OPEN_RE.test(content.slice(prefix.length))
  )
}

/** densable zue — magic-byte image detect; null if not a known image. */
function detectKnownImageMediaType(
  buffer: Buffer,
): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (buffer.length < 4) return null
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png'
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer.length >= 12 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp'
  }
  // densable returns null for unknown — do not default to png for inline.
  return null
}

/** densable XKu — buffer → image content block, or null on failure. */
async function bufferToInlineImageBlock(
  buffer: Buffer,
): Promise<ImageBlockParam | null> {
  const mediaType = detectKnownImageMediaType(buffer)
  if (mediaType === null) return null
  try {
    const ext = mediaType.split('/')[1] || 'png'
    const resized = await maybeResizeAndDownsampleImageBuffer(
      buffer,
      buffer.length,
      ext,
      INLINE_IMAGE_LIMITS,
    )
    const normalized = resized.mediaType === 'jpg' ? 'jpeg' : resized.mediaType
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: `image/${normalized}` as Base64ImageSource['media_type'],
        data: resized.buffer.toString('base64'),
      },
    }
  } catch {
    return null
  }
}

/** densable VI — simple concurrency gate. */
function createConcurrencyGate(limit: number) {
  let active = 0
  const waiters: Array<() => void> = []
  async function acquire(): Promise<void> {
    if (active < limit) {
      active++
      return
    }
    await new Promise<void>(resolve => {
      waiters.push(resolve)
    })
    active++
  }
  function release(): void {
    const next = waiters.shift()
    if (next) next()
    else active--
  }
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    await acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

function isRetryableDownloadStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429
}

function isRetryableDownloadError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (
    code === 'ERR_BAD_RESPONSE' ||
    code === 'ERR_BAD_REQUEST' ||
    code === 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED' ||
    code === 'ERR_FR_TOO_MANY_REDIRECTS'
  ) {
    return false
  }
  const msg = (err as { message?: unknown }).message
  if (
    typeof msg === 'string' &&
    /maxContentLength|maxBodyLength|size of .* exceeded|maximum redirects/i.test(
      msg,
    )
  ) {
    return false
  }
  if (
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ERR_NETWORK' ||
    code === 'EPIPE' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EHOSTUNREACH'
  ) {
    return true
  }
  if (typeof msg === 'string' && /timeout|stall|socket|network/i.test(msg)) {
    return true
  }
  return false
}

function sleepBackoff(attempt: number): Promise<void> {
  const ms = DOWNLOAD_RETRY_BASE_MS * 2 ** attempt
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

/**
 * densable Acv — fetch + write one attachment; optionally inline as image.
 * @param registerChromeDigest densable `t` — register digest for Chrome upload allowlist
 * @param allowInline densable `r` — try image content block when
 *   `is_image===true && sha256===undefined` (SEA exact; null after catch does not inline)
 */
async function resolveOne(
  att: InboundAttachment,
  registerChromeDigest: boolean,
  allowInline: boolean,
): Promise<ResolveOneResult> {
  // 2.1.299 #694: refresh OAuth token before downloading in long-running sessions.
  if (!getBridgeTokenOverride()) {
    await checkAndRefreshOAuthTokenIfNeeded().catch(() => {})
  }

  let token = getBridgeAccessToken()
  if (!token) {
    debug('skip: no oauth token')
    return { failure: 'download' }
  }

  // 2.1.299 #695: 35 MiB cap for non-sha256 attachments, 30 MiB for sha256-verified.
  const maxBytes =
    att.sha256 === undefined
      ? INBOUND_ATTACHMENT_UNVERIFIED_MAX_BYTES
      : INBOUND_ATTACHMENT_MAX_BYTES

  let data: Buffer | undefined
  try {
    if (typeof att.file_size === 'number' && att.file_size > maxBytes) {
      return { failure: 'download' }
    }
    // getOauthConfig() (via getBridgeBaseUrl) throws on a non-allowlisted
    // CLAUDE_CODE_CUSTOM_OAUTH_URL — keep it inside the try so a bad
    // FedStart URL degrades to "no @path" instead of crashing print.ts's
    // reader loop (which has no catch around the await).
    const url = `${getBridgeBaseUrl()}/api/oauth/files/${encodeURIComponent(att.file_uuid)}/content`
    let retried401 = false
    for (let attempt = 0; attempt < DOWNLOAD_MAX_ATTEMPTS; attempt++) {
      try {
        const response = await axios.get(url, {
          headers: { Authorization: `Bearer ${token}` },
          responseType: 'arraybuffer',
          timeout: DOWNLOAD_TIMEOUT_MS,
          maxRedirects: 0,
          maxContentLength: maxBytes,
          maxBodyLength: maxBytes,
          validateStatus: () => true,
        })
        if (response.status === 200) {
          const buf = Buffer.from(response.data)
          if (buf.length > maxBytes) {
            debug(`fetch ${att.file_uuid} over size cap (${buf.length} bytes)`)
            return { failure: 'download' }
          }
          data = buf
          break
        }
        if (
          response.status === 401 &&
          !retried401 &&
          !getBridgeTokenOverride()
        ) {
          retried401 = true
          clearOAuthTokenCache()
          await checkAndRefreshOAuthTokenIfNeeded().catch(() => {})
          const refreshed = getBridgeAccessToken()
          if (refreshed) {
            token = refreshed
            attempt--
            continue
          }
        }
        debug(`fetch ${att.file_uuid} failed: status=${response.status}`)
        if (
          isRetryableDownloadStatus(response.status) &&
          attempt + 1 < DOWNLOAD_MAX_ATTEMPTS
        ) {
          await sleepBackoff(attempt)
          continue
        }
        return { failure: 'download' }
      } catch (err) {
        debug(`fetch ${att.file_uuid} attempt ${attempt + 1} threw: ${err}`)
        if (
          isRetryableDownloadError(err) &&
          attempt + 1 < DOWNLOAD_MAX_ATTEMPTS
        ) {
          await sleepBackoff(attempt)
          continue
        }
        return { failure: 'download' }
      }
    }
    if (!data) {
      return { failure: 'download' }
    }
  } catch (e) {
    debug(`fetch ${att.file_uuid} threw: ${e}`)
    return { failure: 'download' }
  }

  if (typeof att.sha256 === 'string' && !verifyIntegrity(data, att)) {
    debug(`fetch ${att.file_uuid} failed integrity verification`)
    return { failure: 'digest_mismatch' }
  }

  const plainName = normalizeAttachmentPlainName(att.file_name)
  const safeName = sanitizeFileName(att.file_name)
  const prefix = (
    att.file_uuid.slice(0, 8) || randomUUID().slice(0, 8)
  ).replace(/[^a-zA-Z0-9_-]/g, '_')
  const dir = uploadsDir()
  const candidateOutPath = join(dir, `${prefix}-${safeName}`)
  // Official 2.1.336 (#160): protect a locally edited copy from being clobbered
  // when the same file is re-attached in Remote Control or a cloud session.
  const { targetPath: outPath, conflictAvoided } =
    await resolveNonClobberingAttachmentPath(candidateOutPath, data)
  if (conflictAvoided) {
    debug(
      `avoided clobbering locally edited attachment ${candidateOutPath} → ${outPath}`,
    )
  }

  let wroteFile = false
  let writeErrorCode: string | undefined
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(outPath, data, { mode: 0o600 })
    wroteFile = true
  } catch (e) {
    writeErrorCode = getErrnoCode(e)
    debug(`write ${outPath} failed: ${e}`)
  }

  // densable SEA: chrome digest only when sha256 === void 0 (not null / not string).
  if (wroteFile && registerChromeDigest && att.sha256 === undefined) {
    try {
      const real = await realpath(outPath)
      registerChromeUploadAttachmentDigest(real, sha256Hex(data))
    } catch {
      debug(`registration skipped for ${outPath}`)
    }
  }

  if (wroteFile) {
    debug(
      `resolved ${att.file_uuid} (${plainName}) → ${outPath} (${data.length} bytes)`,
    )
  }

  // densable SEA exact: r&&e.is_image===!0&&e.sha256===void 0
  // Schema catch(null) on bad sha → null → does NOT inline (not truthiness).
  // 2.1.299 #693: still inline image from downloaded buffer even when disk write failed.
  if (allowInline && att.is_image === true && att.sha256 === undefined) {
    const imageBlock = await bufferToInlineImageBlock(data).catch(e => {
      debug(`inline ${att.file_uuid} threw: ${e}`)
      return null
    })
    if (imageBlock) {
      debug(`inlined ${att.file_uuid} (${data.length} bytes)`)
      return {
        imageBlock,
        ...(wroteFile ? { path: outPath, fileName: plainName } : {}),
      }
    }
    if (!wroteFile) {
      return { failure: 'write', writeErrorCode }
    }
    debug(`inline ${att.file_uuid} fell back to @path ref`)
    return { path: outPath, plainName, inlineFellBack: true }
  }

  if (!wroteFile) {
    return { failure: 'write', writeErrorCode }
  }

  return { path: outPath, plainName }
}

/** densable Goi — peer file receive telemetry. */
function logPeerFileReceive(
  transport: string,
  fileCount: number,
  verifiedCount: number,
): void {
  logEvent('tengu_send_file_received', {
    transport:
      transport as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    file_count: fileCount,
    verified_count: verifiedCount,
  })
  if (verifiedCount === fileCount) featureOk('peer_file_receive')
  else if (verifiedCount > 0) featureSad('peer_file_receive', 'partial_failed')
  else featureBad('peer_file_receive', 'all_failed')
}

export type MissingInboundAttachment = {
  file_uuid: string
  reason: 'download' | 'write' | 'no_token' | 'count_cap'
}

export type InlinedImagePathInfo = {
  fileName: string
  path: string
}

export type AttachedFilePlainNameEntry = {
  plainName: string
  path: string
}

/**
 * Official 2.1.337 (#339, `mOn`): match a user prompt reference against both
 * NFC-normalized `plainName` (e.g. `報告.txt`) and the materialized disk path.
 */
export function matchesAttachedFileName(
  promptText: string,
  entry: AttachedFilePlainNameEntry,
): boolean {
  const normalizedPrompt = promptText.normalize('NFC')
  const normalizedPlain = entry.plainName.normalize('NFC')
  return (
    normalizedPrompt.includes(normalizedPlain) ||
    normalizedPrompt.includes(entry.path) ||
    normalizedPrompt.includes(basename(entry.path))
  )
}

export type ResolvedInboundAttachments = {
  prefix: string
  imageBlocks: ImageBlockParam[]
  /** Official 2.1.323 #2143: disk paths of inlined images so messages naming the file can locate it. */
  inlinedImagePaths?: InlinedImagePathInfo[]
  /** Official 2.1.337 (#339): NFC plainName ↔ disk path entries for non-ASCII filenames. */
  attachedFiles?: AttachedFilePlainNameEntry[]
  missingFiles?: MissingInboundAttachment[]
}

/**
 * densable fVm — resolve attachments to @path prefix + optional image blocks.
 *
 * @param allowChromeRegistration densable `t` — register digests when writing photos
 * @param allowInline densable `r` — attempt image content blocks
 */
export async function resolveInboundAttachments(
  attachments: InboundAttachment[],
  allowChromeRegistration = true,
  allowInline = true,
): Promise<ResolvedInboundAttachments> {
  if (attachments.length === 0) return { prefix: '', imageBlocks: [] }
  debug(`resolving ${attachments.length} attachment(s)`)

  const integrityAttachments = attachments.filter(
    a => typeof a.sha256 === 'string',
  )
  const cap = attachmentCapForMessage(attachments)

  if (!getBridgeAccessToken()) {
    debug('skip: no oauth token')
    featureSad('bridge_attachment_resolve', 'no_token')
    const missingNoToken: MissingInboundAttachment[] = attachments
      .filter(a => typeof a.sha256 !== 'string')
      .map(a => ({ file_uuid: a.file_uuid, reason: 'no_token' }))
    if (integrityAttachments.length > 0) {
      const over = integrityAttachments.length - INBOUND_ATTACHMENT_MAX_COUNT
      const slice =
        over > 0
          ? integrityAttachments.slice(0, INBOUND_ATTACHMENT_MAX_COUNT)
          : integrityAttachments
      logPeerFileReceive('bridge', slice.length, 0)
      const drop = over > 0 ? ` ${droppedNotice(over)}` : ''
      const missingNotice =
        missingNoToken.length > 0
          ? ` ${attachmentsMissingNotice(missingNoToken.length, missingNoToken.length)}`
          : ''
      return {
        prefix:
          slice
            .map(a =>
              undeliveredNotice(
                a.file_name,
                'it could not be downloaded (not signed in)',
              ),
            )
            .join(' ') +
          drop +
          missingNotice +
          ' ',
        imageBlocks: [],
        ...(missingNoToken.length > 0 ? { missingFiles: missingNoToken } : {}),
      }
    }
    return {
      prefix:
        missingNoToken.length > 0
          ? `${attachmentsMissingNotice(missingNoToken.length, missingNoToken.length)} `
          : '',
      imageBlocks: [],
      ...(missingNoToken.length > 0 ? { missingFiles: missingNoToken } : {}),
    }
  }

  const notices: string[] = []
  let list = attachments
  const overCap = list.length > cap
  if (overCap) {
    debug(`dropping ${list.length - cap} attachment(s) over the ${cap} cap`)
    if (integrityAttachments.length > 0) {
      notices.push(droppedNotice(list.length - cap))
    }
    list = list.slice(0, cap)
  }

  const tryInline = allowChromeRegistration && allowInline
  const gate = createConcurrencyGate(4)
  const results = await Promise.all(
    list.map(att =>
      gate(() => resolveOne(att, allowChromeRegistration, tryInline)),
    ),
  )

  const pathRefs: string[] = []
  const imageBlocks: ImageBlockParam[] = []
  const inlinedImagePaths: InlinedImagePathInfo[] = []
  const attachedFiles: AttachedFilePlainNameEntry[] = []
  let inlineFellBack = 0
  let integrityTotal = 0
  let integrityOk = 0
  let hadDigestMismatch = false
  const missingFiles: MissingInboundAttachment[] = []
  let sawDiskFull = false

  results.forEach((result, idx) => {
    const att = list[idx]!
    const isIntegrity = typeof att.sha256 === 'string'
    if (isIntegrity) integrityTotal++

    if ('imageBlock' in result) {
      imageBlocks.push(result.imageBlock)
      if (result.path && result.fileName) {
        inlinedImagePaths.push({
          fileName: result.fileName,
          path: result.path,
        })
        attachedFiles.push({
          plainName: result.plainName ?? result.fileName,
          path: result.path,
        })
      }
      return
    }
    if ('path' in result) {
      pathRefs.push(`@"${result.path}"`)
      attachedFiles.push({
        plainName:
          result.plainName ?? normalizeAttachmentPlainName(att.file_name),
        path: result.path,
      })
      if (result.inlineFellBack) inlineFellBack++
      if (isIntegrity) integrityOk++
      return
    }
    if (result.failure === 'digest_mismatch') hadDigestMismatch = true
    if (isIntegrity) {
      notices.push(
        undeliveredNotice(att.file_name, FAILURE_REASONS[result.failure]),
      )
    } else {
      missingFiles.push({
        file_uuid: att.file_uuid,
        reason: result.failure === 'write' ? 'write' : 'download',
      })
      if (result.writeErrorCode === 'ENOSPC') sawDiskFull = true
    }
  })

  const droppedNonIntegrity =
    integrityAttachments.length === 0 ? attachments.slice(cap) : []
  if (missingFiles.length > 0 || droppedNonIntegrity.length > 0) {
    for (const d of droppedNonIntegrity) {
      missingFiles.push({ file_uuid: d.file_uuid, reason: 'count_cap' })
    }
    notices.push(
      attachmentsMissingNotice(
        missingFiles.length,
        list.length - integrityTotal + droppedNonIntegrity.length,
      ),
    )
  }
  if (droppedNonIntegrity.length > 0) {
    notices.push(`[a message takes at most ${cap} attachments]`)
  }
  if (sawDiskFull && missingFiles.some(m => m.reason === 'write')) {
    notices.push(`[${DISK_FULL_ATTACHMENT_NOTICE}]`)
  }

  if (integrityTotal > 0) {
    logPeerFileReceive('bridge', integrityTotal, integrityOk)
  }

  const resolved = pathRefs.length + imageBlocks.length
  if (resolved === 0) {
    featureBad(
      'bridge_attachment_resolve',
      hadDigestMismatch ? 'digest_mismatch' : 'all_failed',
    )
  } else if (resolved < list.length) {
    featureSad(
      'bridge_attachment_resolve',
      hadDigestMismatch ? 'digest_mismatch' : 'partial_failed',
    )
  } else if (overCap) {
    featureSad('bridge_attachment_resolve', 'over_count_cap')
  } else {
    featureOk('bridge_attachment_resolve')
  }

  if (inlineFellBack > 0) {
    featureSad('bridge_attachment_inline_image', 'fallback_path_ref')
  } else if (imageBlocks.length > 0) {
    featureOk('bridge_attachment_inline_image')
  }

  const prefixParts = [...pathRefs, ...notices]
  return {
    prefix: prefixParts.length > 0 ? prefixParts.join(' ') + ' ' : '',
    imageBlocks,
    ...(inlinedImagePaths.length > 0 ? { inlinedImagePaths } : {}),
    ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
    ...(missingFiles.length > 0 ? { missingFiles } : {}),
  }
}

/**
 * Official 2.1.323 #2143 & 2.1.337 #339: when a user message in a cloud session
 * names an attached file (including non-English NFC names like `報告.txt`),
 * inject its saved upload path so Claude does not report it as missing.
 */
export function buildNamedInlinedImagePathRefs(
  content: string | Array<ContentBlockParam>,
  inlinedImagePaths: readonly InlinedImagePathInfo[] | undefined,
): string {
  if (!inlinedImagePaths || inlinedImagePaths.length === 0) return ''
  const combinedText =
    typeof content === 'string'
      ? content
      : content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
  if (!combinedText) return ''
  const lower = combinedText.normalize('NFC').toLowerCase()
  const refs: string[] = []
  for (const { fileName, path } of inlinedImagePaths) {
    const base = basename(fileName).toLowerCase()
    if (
      (fileName && lower.includes(fileName.toLowerCase())) ||
      (base && lower.includes(base))
    ) {
      refs.push(`@"${path}"`)
    }
  }
  return refs.length > 0 ? refs.join(' ') + ' ' : ''
}

/**
 * densable mVm — prepend @path refs to content, targeting the LAST text block.
 */
export function prependPathRefs(
  content: string | Array<ContentBlockParam>,
  prefix: string,
): string | Array<ContentBlockParam> {
  if (!prefix) return content
  if (typeof content === 'string') {
    return insertPrefixAfterCrossSessionWrapper(content, prefix)
  }
  const i = content.findLastIndex(b => b.type === 'text')
  if (i !== -1) {
    const b = content[i]!
    if (b.type === 'text') {
      return [
        ...content.slice(0, i),
        {
          ...b,
          text: insertPrefixAfterCrossSessionWrapper(b.text, prefix),
        },
        ...content.slice(i + 1),
      ]
    }
  }
  return [...content, { type: 'text', text: prefix.trimEnd() }]
}

/** densable GNl — drop empty text blocks before prepending images. */
function stripEmptyTextBlocks(
  blocks: ContentBlockParam[],
): ContentBlockParam[] {
  if (!blocks.some(b => b.type === 'text' && (!b.text || !b.text.trim()))) {
    return blocks
  }
  return blocks.filter(b => !(b.type === 'text' && (!b.text || !b.text.trim())))
}

/**
 * densable hVm — put image blocks first so the model sees photos without Read.
 */
export function prependImageBlocks(
  content: string | Array<ContentBlockParam>,
  imageBlocks: ImageBlockParam[],
): string | Array<ContentBlockParam> {
  if (imageBlocks.length === 0) return content
  const rest: ContentBlockParam[] =
    typeof content === 'string'
      ? content.trim() === ''
        ? []
        : [{ type: 'text', text: content }]
      : stripEmptyTextBlocks(content)
  return [...imageBlocks, ...rest]
}

/**
 * densable WLi — extract + resolve + prepend.
 *
 * @param allowInline densable third arg — human RC origins pass true; densable
 *   `qvt` peer/cross-session wraps disable image inline. Defaults true.
 */
export async function resolveAndPrepend(
  msg: unknown,
  content: string | Array<ContentBlockParam>,
  allowInline = true,
): Promise<string | Array<ContentBlockParam>> {
  const base = content ?? ''
  const directAttachments = extractInboundAttachments(msg)
  const inboundOrigin =
    typeof msg === 'object' && msg !== null && 'inbound_origin' in msg
      ? (msg as { inbound_origin?: unknown }).inbound_origin
      : undefined
  // Official 2.1.334 #540 (`wMo`): fall back to `silent_resend_files` when a
  // cloud session migrated containers mid-turn and resent the message without
  // `file_attachments`.
  const silentResendAttachments =
    directAttachments.length === 0 &&
    allowInline &&
    (inboundOrigin === undefined || inboundOrigin === null)
      ? extractSilentResendAttachments(msg)
      : []
  const attachments =
    directAttachments.length > 0 ? directAttachments : silentResendAttachments
  if (attachments.length === 0) return base

  // densable WLi: i=r&&!(typeof n==="string"&&qvt(n))
  const tryInline =
    allowInline &&
    !(typeof base === 'string' && looksLikeSlashCommandContent(base))

  const { prefix, imageBlocks, inlinedImagePaths, attachedFiles } =
    await resolveInboundAttachments(attachments, allowInline, tryInline)

  const namedImagePrefix = buildNamedInlinedImagePathRefs(
    base,
    inlinedImagePaths,
  )
  // Official 2.1.337 (#339): expose NFC plainName ↔ disk path mapping when
  // non-ASCII filenames (e.g. `報告.txt`) were sanitized on disk.
  const combinedPromptText =
    typeof base === 'string'
      ? base
      : base.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
  const plainNameMappings: string[] = []
  for (const entry of attachedFiles ?? []) {
    const diskBase = basename(entry.path)
    const normalizedPlain = entry.plainName.normalize('NFC')
    const plainDiffersFromDisk = !diskBase.endsWith(normalizedPlain)
    if (
      plainDiffersFromDisk ||
      (combinedPromptText &&
        matchesAttachedFileName(combinedPromptText, entry) &&
        !prefix.includes(entry.path) &&
        !namedImagePrefix.includes(entry.path))
    ) {
      plainNameMappings.push(
        `[attached file "${normalizedPlain}" saved at @"${entry.path}"]`,
      )
    }
  }
  const plainNamePrefix =
    plainNameMappings.length > 0 ? `${plainNameMappings.join(' ')} ` : ''
  const effectivePrefix = prefix + namedImagePrefix + plainNamePrefix

  const isEmpty = typeof base === 'string' ? base === '' : base.length === 0
  if (imageBlocks.length === 0 && !effectivePrefix && isEmpty) {
    return typeof base === 'string'
      ? '[attachment could not be downloaded]'
      : [{ type: 'text', text: '[attachment could not be downloaded]' }]
  }

  return prependImageBlocks(prependPathRefs(base, effectivePrefix), imageBlocks)
}
