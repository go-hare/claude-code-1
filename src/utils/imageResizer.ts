import type {
  Base64ImageSource,
  ContentBlockParam,
  ImageBlockParam,
} from '@anthropic-ai/sdk/resources/messages.mjs'
import { join } from 'path'
import {
  API_IMAGE_MAX_BASE64_SIZE,
  IMAGE_MAX_HEIGHT,
  IMAGE_MAX_WIDTH,
  IMAGE_TARGET_RAW_SIZE,
} from '../constants/apiLimits.js'
import { logEvent } from '../services/analytics/index.js'
import {
  getImageProcessor,
  type SharpFunction,
  type SharpInstance,
} from 'src/tools/FileReadTool/imageProcessor.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage } from './errors.js'
import { formatFileSize } from './format.js'
import { logError } from './log.js'

type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

// Error type constants for analytics (numeric to comply with logEvent restrictions)
const ERROR_TYPE_MODULE_LOAD = 1
const ERROR_TYPE_PROCESSING = 2
const ERROR_TYPE_UNKNOWN = 3
const ERROR_TYPE_PIXEL_LIMIT = 4
const ERROR_TYPE_MEMORY = 5
const ERROR_TYPE_TIMEOUT = 6
const ERROR_TYPE_VIPS = 7
const ERROR_TYPE_PERMISSION = 8

export const LARGE_IMAGE_PIXEL_THRESHOLD = 32_000_000
export const LARGE_IMAGE_QUEUE_TIMEOUT_MS = 30_000

const largeImageDecodeQueue: { last: Promise<void> } = {
  last: Promise.resolve(),
}

function settleWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
    promise.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

/**
 * Gold 334 `we` (#256, `chunk-71k50qtx.js`): serialize `toBuffer()` decoding for
 * very large images (`width * height >= 32_000_000` pixels) through a single
 * FIFO queue (with a 30s timeout guard) so concurrent reads of giant images
 * never allocate multiple huge uncompressed pixel buffers simultaneously.
 */
export function wrapSharpWithLargeImageQueue(
  sharpFn: SharpFunction,
  queue: { last: Promise<void> } = largeImageDecodeQueue,
  pixelThreshold: number = LARGE_IMAGE_PIXEL_THRESHOLD,
  timeoutMs: number = LARGE_IMAGE_QUEUE_TIMEOUT_MS,
): SharpFunction {
  return (input: Buffer) => {
    const instance = sharpFn(input)
    const rawToBuffer = instance.toBuffer.bind(instance)
    const wrapped: SharpInstance = {
      metadata: () => instance.metadata(),
      resize: (...args) => {
        instance.resize(...args)
        return wrapped
      },
      jpeg: (...args) => {
        instance.jpeg(...args)
        return wrapped
      },
      png: (...args) => {
        instance.png(...args)
        return wrapped
      },
      webp: (...args) => {
        instance.webp(...args)
        return wrapped
      },
      toBuffer: async () => {
        const meta = await instance.metadata()
        const pixels = (meta.width ?? 0) * (meta.height ?? 0)
        if (pixels < pixelThreshold) {
          return rawToBuffer()
        }
        const run = queue.last.then(() => rawToBuffer())
        queue.last = queue.last.then(() =>
          settleWithTimeout(
            run.then(
              () => {},
              () => {},
            ),
            timeoutMs,
          ),
        )
        return run
      },
    }
    return wrapped
  }
}

async function getQueuedImageProcessor(): Promise<SharpFunction> {
  const sharp = await getImageProcessor()
  return wrapSharpWithLargeImageQueue(sharp)
}

/**
 * Error thrown when image resizing fails and the image exceeds the API limit.
 */
export class ImageResizeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageResizeError'
  }
}

/**
 * Classifies image processing errors for analytics.
 *
 * Uses error codes when available (Node.js module errors), falls back to
 * message matching for libraries like sharp that don't expose error codes.
 */
function classifyImageError(error: unknown): number {
  // Check for Node.js error codes first (more reliable than string matching)
  if (error instanceof Error) {
    const errorWithCode = error as Error & { code?: string }
    if (
      errorWithCode.code === 'MODULE_NOT_FOUND' ||
      errorWithCode.code === 'ERR_MODULE_NOT_FOUND' ||
      errorWithCode.code === 'ERR_DLOPEN_FAILED'
    ) {
      return ERROR_TYPE_MODULE_LOAD
    }
    if (errorWithCode.code === 'EACCES' || errorWithCode.code === 'EPERM') {
      return ERROR_TYPE_PERMISSION
    }
    if (errorWithCode.code === 'ENOMEM') {
      return ERROR_TYPE_MEMORY
    }
  }

  // Fall back to message matching for errors without codes
  // Note: sharp doesn't expose error codes, so we must match on messages
  const message = errorMessage(error)

  // Module loading errors from our native wrapper
  if (message.includes('Native image processor module not available')) {
    return ERROR_TYPE_MODULE_LOAD
  }

  // Sharp/vips processing errors (format detection, corrupt data, etc.)
  if (
    message.includes('unsupported image format') ||
    message.includes('Input buffer') ||
    message.includes('Input file is missing') ||
    message.includes('Input file has corrupt header') ||
    message.includes('corrupt header') ||
    message.includes('corrupt image') ||
    message.includes('premature end') ||
    message.includes('zlib: data error') ||
    message.includes('zero width') ||
    message.includes('zero height')
  ) {
    return ERROR_TYPE_PROCESSING
  }

  // Pixel/dimension limit errors from sharp/vips
  if (
    message.includes('pixel limit') ||
    message.includes('too many pixels') ||
    message.includes('exceeds pixel') ||
    message.includes('image dimensions')
  ) {
    return ERROR_TYPE_PIXEL_LIMIT
  }

  // Memory allocation failures
  if (
    message.includes('out of memory') ||
    message.includes('Cannot allocate') ||
    message.includes('memory allocation')
  ) {
    return ERROR_TYPE_MEMORY
  }

  // Timeout errors
  if (message.includes('timeout') || message.includes('timed out')) {
    return ERROR_TYPE_TIMEOUT
  }

  // Vips-specific errors (VipsJpeg, VipsPng, VipsWebp, etc.)
  if (message.includes('Vips')) {
    return ERROR_TYPE_VIPS
  }

  return ERROR_TYPE_UNKNOWN
}

/**
 * Computes a simple numeric hash of a string for analytics grouping.
 * Uses djb2 algorithm, returning a 32-bit unsigned integer.
 */
function hashString(str: string): number {
  let hash = 5381
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0
  }
  return hash >>> 0
}

import type { ImageDimensions } from '../types/textInputTypes.js'
export type { ImageDimensions } from '../types/textInputTypes.js'

export interface ResizeResult {
  buffer: Buffer
  mediaType: string
  dimensions?: ImageDimensions
}

interface ImageCompressionContext {
  imageBuffer: Buffer
  metadata: { width?: number; height?: number; format?: string }
  format: string
  maxBytes: number
  originalSize: number
}

interface CompressedImageResult {
  base64: string
  mediaType: Base64ImageSource['media_type']
  originalSize: number
}

/**
 * Per-call image processing limits, overriding the module-level defaults.
 */
export interface ImageLimits {
  targetRawSize: number
  maxWidth: number
  maxHeight: number
  maxBase64Size: number
  maxImageTokens?: number
}

const IMAGE_TOKEN_PATCH_SIZE = 28

/**
 * #633 SEA 325 `voe`: estimate image token cost in 28x28 patches.
 */
export function estimateImageTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0
  return (
    Math.ceil(width / IMAGE_TOKEN_PATCH_SIZE) *
    Math.ceil(height / IMAGE_TOKEN_PATCH_SIZE)
  )
}

function roundHalfToEven(n: number): number {
  const floor = Math.floor(n)
  const frac = n - floor
  return frac > 0.5 || (frac === 0.5 && floor % 2 === 1) ? floor + 1 : floor
}

/**
 * #633 SEA 325 `tmn`: binary search with round-half-to-even so large
 * near-square images stay within both maxSide and maxImageTokens.
 */
export function fitImageToMaxTokens(
  width: number,
  height: number,
  maxSide = 1568,
  maxTokens = 1568,
): [number, number] {
  if (
    width <= maxSide &&
    height <= maxSide &&
    estimateImageTokens(width, height) <= maxTokens
  ) {
    return [width, height]
  }
  if (height > width) {
    const [h, w] = fitImageToMaxTokens(height, width, maxSide, maxTokens)
    return [w, h]
  }
  const aspect = width / height
  let lo = 1
  let hi = width
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const h = Math.max(roundHalfToEven(mid / aspect), 1)
    if (mid <= maxSide && estimateImageTokens(mid, h) <= maxTokens) {
      lo = mid
    } else {
      hi = mid
    }
  }
  return [lo, Math.max(roundHalfToEven(lo / aspect), 1)]
}

/**
 * #633 SEA 325 `j6n`: constrain by maxWidth/maxHeight, then maxImageTokens.
 */
export function computeTargetDimensions(
  width: number,
  height: number,
  limits: Pick<ImageLimits, 'maxWidth' | 'maxHeight' | 'maxImageTokens'>,
): [number, number] {
  let w = width
  let h = height
  if (w > limits.maxWidth) {
    h = Math.round((h * limits.maxWidth) / w)
    w = limits.maxWidth
  }
  if (h > limits.maxHeight) {
    w = Math.round((w * limits.maxHeight) / h)
    h = limits.maxHeight
  }
  return limits.maxImageTokens === undefined
    ? [w, h]
    : fitImageToMaxTokens(w, h, Infinity, limits.maxImageTokens)
}

const PNG_IHDR = 0x49484452 // 'IHDR'
const PNG_TRNS = 0x74524e53 // 'tRNS'
const PNG_IDAT = 0x49444154 // 'IDAT'
const PNG_IEND = 0x49454e44 // 'IEND'

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
])

const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function computePngCrc32(
  buf: Buffer,
  start: number,
  length: number,
): number {
  let crc = 0xffffffff
  const end = start + length
  for (let i = start; i < end; i++) {
    crc = PNG_CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function hasPngSignaturePrefix(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  )
}

function isKnownNonPngMagic(buf: Buffer): boolean {
  if (buf.length < 4) return false
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  // GIF: GIF8
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
    return true
  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true
  }
  return false
}

function isValidPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return (
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8 ||
        bitDepth === 16
      )
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16
    case 3:
      return (
        bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
      )
    default:
      return false
  }
}

export type PngValidationResult =
  | { valid: true }
  | { valid: false; reason: string }

/**
 * Official 2.1.354 (#64): validate PNG signature, IHDR fields, chunk bounds,
 * IEEE CRC-32 checksums on every chunk, presence of IDAT, and IEND terminator
 * locally before sending to the Claude API.
 */
export function validatePngBuffer(buf: Buffer): PngValidationResult {
  if (buf.length < 33) {
    return { valid: false, reason: 'PNG file is truncated (too short)' }
  }
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      return { valid: false, reason: 'invalid PNG signature' }
    }
  }

  let offset = 8
  let chunkIndex = 0
  let sawIdat = false
  let sawIend = false
  const MAX_CHUNKS = 100_000

  while (offset < buf.length && chunkIndex < MAX_CHUNKS) {
    if (offset + 12 > buf.length) {
      return { valid: false, reason: 'truncated PNG chunk header' }
    }
    const chunkLength = buf.readUInt32BE(offset)
    if (chunkLength > 0x7fffffff || offset + 12 + chunkLength > buf.length) {
      return { valid: false, reason: 'truncated PNG chunk data' }
    }
    const chunkType = buf.readUInt32BE(offset + 4)
    for (let i = 0; i < 4; i++) {
      const ch = buf[offset + 4 + i]!
      const isAsciiLetter = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)
      if (!isAsciiLetter) {
        return { valid: false, reason: 'invalid PNG chunk type' }
      }
    }
    const typeName = buf.toString('ascii', offset + 4, offset + 8)
    const expectedCrc = buf.readUInt32BE(offset + 8 + chunkLength)
    const actualCrc = computePngCrc32(buf, offset + 4, 4 + chunkLength)
    if (actualCrc !== expectedCrc) {
      return { valid: false, reason: `corrupted CRC in ${typeName} chunk` }
    }

    if (chunkIndex === 0) {
      if (chunkType !== PNG_IHDR || chunkLength !== 13) {
        return { valid: false, reason: 'missing or malformed IHDR chunk' }
      }
      const width = buf.readUInt32BE(offset + 8)
      const height = buf.readUInt32BE(offset + 12)
      const bitDepth = buf[offset + 16]!
      const colorType = buf[offset + 17]!
      const compression = buf[offset + 18]!
      const filter = buf[offset + 19]!
      const interlace = buf[offset + 20]!
      if (width === 0 || height === 0) {
        return { valid: false, reason: 'invalid IHDR dimensions (0px)' }
      }
      if (!isValidPngBitDepth(colorType, bitDepth)) {
        return {
          valid: false,
          reason: `invalid IHDR colorType/bitDepth (${colorType}/${bitDepth})`,
        }
      }
      if (
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return {
          valid: false,
          reason: 'invalid IHDR compression/filter/interlace',
        }
      }
    }

    if (chunkType === PNG_IDAT) {
      sawIdat = true
    } else if (chunkType === PNG_IEND) {
      if (chunkLength !== 0) {
        return { valid: false, reason: 'invalid non-empty IEND chunk' }
      }
      sawIend = true
      break
    }

    offset += 12 + chunkLength
    chunkIndex++
  }

  if (!sawIdat) {
    return { valid: false, reason: 'missing IDAT image data chunk' }
  }
  if (!sawIend) {
    return { valid: false, reason: 'missing IEND terminator chunk' }
  }
  return { valid: true }
}

/**
 * Official 2.1.354 (#64): inspect a serialized API content block and return
 * `true` if it is a base64 image block that is empty or a locally damaged PNG.
 */
export function isBase64ImageBlockLocallyDamaged(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const b = block as {
    type?: unknown
    source?: { type?: unknown; media_type?: unknown; data?: unknown }
  }
  if (b.type !== 'image' || !b.source || b.source.type !== 'base64') {
    return false
  }
  if (typeof b.source.data !== 'string' || b.source.data.trim().length === 0) {
    return true
  }
  const buf = Buffer.from(b.source.data, 'base64')
  if (buf.length === 0) return true
  const isDeclaredPng = b.source.media_type === 'image/png'
  if (
    hasPngSignaturePrefix(buf) ||
    (isDeclaredPng && !isKnownNonPngMagic(buf))
  ) {
    return !validatePngBuffer(buf).valid
  }
  return false
}

/**
 * Official 2.1.327 #491 (`aor`): inspect PNG IHDR color type + tRNS chunk to
 * determine whether the PNG may have transparency. Returns `false` when the
 * PNG is definitely opaque (color type 0/2/3 with no `tRNS` chunk before `IDAT`).
 */
export function pngMayHaveTransparency(buf: Buffer): boolean {
  if (
    detectImageFormatFromBuffer(buf) !== 'image/png' ||
    buf.length < 26 ||
    buf.readUInt32BE(8) !== 13 ||
    buf.readUInt32BE(12) !== PNG_IHDR
  ) {
    return true
  }
  const colorType = buf[25]
  if (colorType !== 0 && colorType !== 2 && colorType !== 3) {
    return true
  }
  let offset = 8
  for (let i = 0; i < 1000 && offset + 8 <= buf.length; i++) {
    const chunkType = buf.readUInt32BE(offset + 4)
    if (chunkType === PNG_TRNS) return true
    if (chunkType === PNG_IDAT) return false
    offset += 12 + buf.readUInt32BE(offset)
  }
  return true
}

/**
 * Official 2.1.327 #491 (`ge`): probe a 256×256 palette PNG thumbnail so opaque
 * or non-transparent large PNGs skip slow full-res palette quantization and go
 * straight to fast binary-search JPEG encoding.
 */
async function shouldTryPngPaletteCompression(
  sharp: SharpFunction,
  originalBuffer: Buffer,
  candidateBuffer: Buffer,
): Promise<boolean> {
  if (!pngMayHaveTransparency(originalBuffer)) {
    return false
  }
  try {
    const probe = await sharp(candidateBuffer)
      .resize(256, 256, { fit: 'inside', withoutEnlargement: true })
      .png({ palette: true })
      .toBuffer()
    return pngMayHaveTransparency(probe)
  } catch {
    return true
  }
}

/**
 * Official 2.1.327 #491 (`Nsi`): compress an image buffer to fit within
 * `maxBytes` using JPEG binary search starting at quality 90 (up to 5 search
 * steps in [1, 89]), preserving much higher quality than the old 80/60/40/20
 * ladder while remaining fast.
 */
export async function compressImageToByteBudget(
  imageBuffer: Buffer,
  maxBytes: number,
  mediaType: string,
  encodeJpeg?: (quality: number) => Promise<Buffer>,
): Promise<Buffer> {
  const encode =
    encodeJpeg ??
    (async (quality: number) => {
      const sharp = await getQueuedImageProcessor()
      return sharp(imageBuffer).jpeg({ quality }).toBuffer()
    })
  let smallest = imageBuffer
  let high = 90
  if (!/jpe?g/i.test(mediaType)) {
    const q90 = await encode(90)
    if (q90.length < smallest.length) smallest = q90
    if (q90.length <= maxBytes) return q90
    high = 89
  }
  let low = 1
  let bestUnder: Buffer | undefined
  for (let i = 0; i < 5; i++) {
    const mid = Math.floor((low + high) / 2)
    const encoded = await encode(mid)
    if (encoded.length < smallest.length) smallest = encoded
    if (encoded.length <= maxBytes) {
      bestUnder = encoded
      low = mid + 1
    } else {
      high = mid - 1
    }
    if (low > high) break
  }
  return bestUnder ?? smallest
}

/**
 * Extracted from FileReadTool's readImage function
 * Resizes image buffer to meet size and dimension constraints
 */
export async function maybeResizeAndDownsampleImageBuffer(
  imageBuffer: Buffer,
  originalSize: number,
  ext: string,
  limits?: ImageLimits,
): Promise<ResizeResult> {
  const targetRawSize = limits?.targetRawSize ?? IMAGE_TARGET_RAW_SIZE
  const maxWidth = limits?.maxWidth ?? IMAGE_MAX_WIDTH
  const maxHeight = limits?.maxHeight ?? IMAGE_MAX_HEIGHT
  const maxBase64Size = limits?.maxBase64Size ?? API_IMAGE_MAX_BASE64_SIZE

  if (imageBuffer.length === 0) {
    // Empty buffer would fall through the catch block below (sharp throws
    // "Unable to determine image format"), and the fallback's size check
    // `0 ≤ 5MB` would pass it through, yielding an empty base64 string
    // that the API rejects with `image cannot be empty`.
    throw new ImageResizeError('Image file is empty (0 bytes)')
  }
  // Official 2.1.354 (#64): validate PNG chunk structure, IHDR, CRC-32, IDAT,
  // and IEND locally BEFORE sharp metadata/fallback so a damaged PNG is never
  // passed through uncompressed to trigger an API 400 error.
  if (
    hasPngSignaturePrefix(imageBuffer) ||
    (ext.toLowerCase() === 'png' && !isKnownNonPngMagic(imageBuffer))
  ) {
    const pngCheck = validatePngBuffer(imageBuffer)
    if (!pngCheck.valid) {
      throw new ImageResizeError(
        `Damaged or invalid PNG image: ${pngCheck.reason}`,
      )
    }
  }
  try {
    const sharp = await getQueuedImageProcessor()
    const image = sharp(imageBuffer)
    const metadata = await image.metadata()

    const mediaType = metadata.format ?? ext
    // Normalize "jpg" to "jpeg" for media type compatibility
    const normalizedMediaType = mediaType === 'jpg' ? 'jpeg' : mediaType

    // If dimensions aren't available from metadata
    if (!metadata.width || !metadata.height) {
      if (originalSize > targetRawSize) {
        // Create fresh sharp instance for compression
        const compressedBuffer = await sharp(imageBuffer)
          .jpeg({ quality: 80 })
          .toBuffer()
        return { buffer: compressedBuffer, mediaType: 'jpeg' }
      }
      // Return without dimensions if we can't determine them
      return { buffer: imageBuffer, mediaType: normalizedMediaType }
    }

    // Store original dimensions (guaranteed to be defined here)
    const originalWidth = metadata.width
    const originalHeight = metadata.height

    // Calculate target dimensions using SEA 325 j6n/tmn (#633)
    const [targetWidth, targetHeight] = computeTargetDimensions(
      originalWidth,
      originalHeight,
      { maxWidth, maxHeight, maxImageTokens: limits?.maxImageTokens },
    )
    let width = targetWidth
    let height = targetHeight
    const needsDimensionResize =
      width !== originalWidth || height !== originalHeight

    // Check if the original file just works
    if (originalSize <= targetRawSize && !needsDimensionResize) {
      return {
        buffer: imageBuffer,
        mediaType: normalizedMediaType,
        dimensions: {
          originalWidth,
          originalHeight,
          displayWidth: width,
          displayHeight: height,
        },
      }
    }

    const isPng = normalizedMediaType === 'png'

    // If dimensions are within limits but file is too large, try compression first
    // This preserves full resolution when possible
    if (!needsDimensionResize && originalSize > targetRawSize) {
      // Official 2.1.327 #491: only run slow palette PNG compression when the
      // PNG actually has transparency; opaque large PNGs go straight to
      // binary-search JPEG starting at quality 90.
      if (
        isPng &&
        (await shouldTryPngPaletteCompression(sharp, imageBuffer, imageBuffer))
      ) {
        const pngCompressed = await sharp(imageBuffer)
          .png({ compressionLevel: 9, palette: true })
          .toBuffer()
        if (pngCompressed.length <= targetRawSize) {
          return {
            buffer: pngCompressed,
            mediaType: 'png',
            dimensions: {
              originalWidth,
              originalHeight,
              displayWidth: width,
              displayHeight: height,
            },
          }
        }
      }
      // Binary-search JPEG compression starting at quality 90 (#491 `Nsi`)
      const jpegCompressed = await compressImageToByteBudget(
        imageBuffer,
        targetRawSize,
        normalizedMediaType,
        quality => sharp(imageBuffer).jpeg({ quality }).toBuffer(),
      )
      if (jpegCompressed.length <= targetRawSize) {
        return {
          buffer: jpegCompressed,
          mediaType: 'jpeg',
          dimensions: {
            originalWidth,
            originalHeight,
            displayWidth: width,
            displayHeight: height,
          },
        }
      }
      // Quality reduction alone wasn't enough, fall through to resize
    }

    // Dimensions already constrained by computeTargetDimensions above
    // IMPORTANT: Always create fresh sharp(imageBuffer) instances for each operation.
    // The native image-processor-napi module doesn't properly apply format conversions
    // when reusing a sharp instance after calling toBuffer(). This caused a bug where
    // all compression attempts (PNG, JPEG at various qualities) returned identical sizes.
    logForDebugging(`Resizing to ${width}x${height}`)
    const resizedImageBuffer = await sharp(imageBuffer)
      .resize(width, height, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .toBuffer()

    // If still too large after resize, try compression
    if (resizedImageBuffer.length > targetRawSize) {
      // Official 2.1.327 #491: skip expensive palette PNG re-encode for opaque PNGs
      if (
        isPng &&
        (await shouldTryPngPaletteCompression(
          sharp,
          imageBuffer,
          resizedImageBuffer,
        ))
      ) {
        const pngCompressed = await sharp(imageBuffer)
          .resize(width, height, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .png({ compressionLevel: 9, palette: true })
          .toBuffer()
        if (pngCompressed.length <= targetRawSize) {
          return {
            buffer: pngCompressed,
            mediaType: 'png',
            dimensions: {
              originalWidth,
              originalHeight,
              displayWidth: width,
              displayHeight: height,
            },
          }
        }
      }

      // Binary-search JPEG starting at quality 90 (#491 `Nsi`)
      const jpegCompressed = await compressImageToByteBudget(
        resizedImageBuffer,
        targetRawSize,
        normalizedMediaType,
        quality =>
          sharp(imageBuffer)
            .resize(width, height, {
              fit: 'inside',
              withoutEnlargement: true,
            })
            .jpeg({ quality })
            .toBuffer(),
      )
      if (jpegCompressed.length <= targetRawSize) {
        return {
          buffer: jpegCompressed,
          mediaType: 'jpeg',
          dimensions: {
            originalWidth,
            originalHeight,
            displayWidth: width,
            displayHeight: height,
          },
        }
      }
      // If still too large, resize smaller and compress aggressively
      const smallerWidth = Math.min(width, 1000)
      const smallerHeight = Math.round(
        (height * smallerWidth) / Math.max(width, 1),
      )
      logForDebugging('Still too large, compressing with JPEG')
      const compressedBuffer = await sharp(imageBuffer)
        .resize(smallerWidth, smallerHeight, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: 20 })
        .toBuffer()
      logForDebugging(`JPEG compressed buffer size: ${compressedBuffer.length}`)
      return {
        buffer: compressedBuffer,
        mediaType: 'jpeg',
        dimensions: {
          originalWidth,
          originalHeight,
          displayWidth: smallerWidth,
          displayHeight: smallerHeight,
        },
      }
    }

    return {
      buffer: resizedImageBuffer,
      mediaType: normalizedMediaType,
      dimensions: {
        originalWidth,
        originalHeight,
        displayWidth: width,
        displayHeight: height,
      },
    }
  } catch (error) {
    if (error instanceof ImageResizeError) {
      throw error
    }
    // Log the error and emit analytics event
    logError(error as Error)
    const errorType = classifyImageError(error)
    const errorMsg = errorMessage(error)
    logEvent('tengu_image_resize_failed', {
      original_size_bytes: originalSize,
      error_type: errorType,
      error_message_hash: hashString(errorMsg),
    })

    // Official 2.1.354 (#64): NEVER pass a corrupt/damaged image through the
    // uncompressed fallback when image decoding failed with a vips/corrupt
    // error or PNG validation fails.
    if (
      errorType === ERROR_TYPE_VIPS ||
      /corrupt|damaged|invalid|truncated|eof|bad|premature end|zlib:\s*data error/i.test(
        errorMsg,
      )
    ) {
      throw new ImageResizeError(
        `Unable to process image because it appears damaged or invalid (${errorMsg}).`,
      )
    }

    // Detect actual format from magic bytes instead of trusting extension
    const detected = detectImageFormatFromBuffer(imageBuffer)
    const normalizedExt = detected.slice(6) // Remove 'image/' prefix

    // Calculate the base64 size (API limit is on base64-encoded length)
    const base64Size = Math.ceil((originalSize * 4) / 3)

    // Size-under-5MB does not imply dimensions-under-cap. Don't return the
    // raw buffer if the PNG header says it's oversized — fall through to
    // ImageResizeError instead. PNG sig is 8 bytes, IHDR dims at 16-24.
    const overDim =
      imageBuffer.length >= 24 &&
      imageBuffer[0] === 0x89 &&
      imageBuffer[1] === 0x50 &&
      imageBuffer[2] === 0x4e &&
      imageBuffer[3] === 0x47 &&
      (imageBuffer.readUInt32BE(16) > maxWidth ||
        imageBuffer.readUInt32BE(20) > maxHeight)

    // If original image's base64 encoding is within API limit, allow it through uncompressed
    if (base64Size <= maxBase64Size && !overDim) {
      logEvent('tengu_image_resize_fallback', {
        original_size_bytes: originalSize,
        base64_size_bytes: base64Size,
        error_type: errorType,
      })
      return { buffer: imageBuffer, mediaType: normalizedExt }
    }

    // Image is too large and we failed to compress it - fail with user-friendly error
    throw new ImageResizeError(
      overDim
        ? `Unable to resize image — dimensions exceed the ${maxWidth}x${maxHeight}px limit and image processing failed. ` +
            `Please resize the image to reduce its pixel dimensions.`
        : `Unable to resize image (${formatFileSize(originalSize)} raw, ${formatFileSize(base64Size)} base64). ` +
            `The image exceeds the 5MB API limit and compression failed. ` +
            `Please resize the image manually or use a smaller image.`,
    )
  }
}

export interface ImageBlockWithDimensions {
  /**
   * densable I3: on ImageResizeError this is a text placeholder so the turn
   * still submits (text+image must not vanish after the prompt was cleared).
   */
  block: ContentBlockParam
  dimensions?: ImageDimensions
}

/**
 * Resizes an image content block if needed
 * Takes an image ImageBlockParam and returns a resized version if necessary
 * Also returns dimension information for coordinate mapping
 *
 * densable I3: ImageResizeError becomes a text block
 * `[Image could not be processed: …]` (tengu_image_resize_degraded) instead of
 * aborting the whole submit — matches official paste/submit resilience.
 */
export async function maybeResizeAndDownsampleImageBlock(
  imageBlock: ImageBlockParam,
): Promise<ImageBlockWithDimensions> {
  // Only process base64 images
  if (imageBlock.source.type !== 'base64') {
    return { block: imageBlock }
  }

  // Decode base64 to buffer
  const imageBuffer = Buffer.from(imageBlock.source.data, 'base64')
  const originalSize = imageBuffer.length

  // Extract extension from media type
  const mediaType = imageBlock.source.media_type
  const ext = mediaType?.split('/')[1] || 'png'

  try {
    // Resize if needed
    const resized = await maybeResizeAndDownsampleImageBuffer(
      imageBuffer,
      originalSize,
      ext,
    )

    // Return resized image block with dimension info
    return {
      block: {
        type: 'image',
        source: {
          type: 'base64',
          media_type:
            `image/${resized.mediaType}` as Base64ImageSource['media_type'],
          data: resized.buffer.toString('base64'),
        },
      },
      dimensions: resized.dimensions,
    }
  } catch (error) {
    // densable I3: ImageResizeError → text placeholder (do not abort submit)
    if (error instanceof ImageResizeError) {
      logEvent('tengu_image_resize_degraded', {})
      return {
        block: {
          type: 'text',
          text: `[Image could not be processed: ${error.message}]`,
        },
      }
    }
    throw error
  }
}

/**
 * Compresses an image buffer to fit within a maximum byte size.
 *
 * Uses a multi-strategy fallback approach because simple compression often fails for
 * large screenshots, high-resolution photos, or images with complex gradients. Each
 * strategy is progressively more aggressive to handle edge cases where earlier
 * strategies produce files still exceeding the size limit.
 *
 * Strategy (from FileReadTool):
 * 1. Try to preserve original format (PNG, JPEG, WebP) with progressive resizing
 * 2. For PNG: Use palette optimization and color reduction if needed
 * 3. Last resort: Convert to JPEG with aggressive compression
 *
 * This ensures images fit within context windows while maintaining format when possible.
 */
export async function compressImageBuffer(
  imageBuffer: Buffer,
  maxBytes: number = IMAGE_TARGET_RAW_SIZE,
  originalMediaType?: string,
): Promise<CompressedImageResult> {
  // Extract format from originalMediaType if provided (e.g., "image/png" -> "png")
  const fallbackFormat = originalMediaType?.split('/')[1] || 'jpeg'
  const normalizedFallback = fallbackFormat === 'jpg' ? 'jpeg' : fallbackFormat

  try {
    const sharp = await getQueuedImageProcessor()
    const metadata = await sharp(imageBuffer).metadata()
    const format = metadata.format || normalizedFallback
    const originalSize = imageBuffer.length

    const context: ImageCompressionContext = {
      imageBuffer,
      metadata,
      format,
      maxBytes,
      originalSize,
    }

    // If image is already within size limit, return as-is without processing
    if (originalSize <= maxBytes) {
      return createCompressedImageResult(imageBuffer, format, originalSize)
    }

    // Try progressive resizing with format preservation
    const resizedResult = await tryProgressiveResizing(context, sharp)
    if (resizedResult) {
      return resizedResult
    }

    // For PNG, try palette optimization
    if (format === 'png') {
      const palettizedResult = await tryPalettePNG(context, sharp)
      if (palettizedResult) {
        return palettizedResult
      }
    }

    // Try JPEG conversion with moderate compression
    const jpegResult = await tryJPEGConversion(context, 50, sharp)
    if (jpegResult) {
      return jpegResult
    }

    // Last resort: ultra-compressed JPEG
    return await createUltraCompressedJPEG(context, sharp)
  } catch (error) {
    // Log the error and emit analytics event
    logError(error as Error)
    const errorType = classifyImageError(error)
    const errorMsg = errorMessage(error)
    logEvent('tengu_image_compress_failed', {
      original_size_bytes: imageBuffer.length,
      max_bytes: maxBytes,
      error_type: errorType,
      error_message_hash: hashString(errorMsg),
    })

    // If original image is within the requested limit, allow it through
    if (imageBuffer.length <= maxBytes) {
      // Detect actual format from magic bytes instead of trusting the provided media type
      const detected = detectImageFormatFromBuffer(imageBuffer)
      return {
        base64: imageBuffer.toString('base64'),
        mediaType: detected,
        originalSize: imageBuffer.length,
      }
    }

    // Image is too large and compression failed - throw error
    throw new ImageResizeError(
      `Unable to compress image (${formatFileSize(imageBuffer.length)}) to fit within ${formatFileSize(maxBytes)}. ` +
        `Please use a smaller image.`,
    )
  }
}

/**
 * Compresses an image buffer to fit within a token limit.
 * Converts tokens to bytes using the formula: maxBytes = (maxTokens / 0.125) * 0.75
 */
export async function compressImageBufferWithTokenLimit(
  imageBuffer: Buffer,
  maxTokens: number,
  originalMediaType?: string,
): Promise<CompressedImageResult> {
  // Convert token limit to byte limit
  // base64 uses about 4/3 the original size, so we reverse this
  const maxBase64Chars = Math.floor(maxTokens / 0.125)
  const maxBytes = Math.floor(maxBase64Chars * 0.75)

  return compressImageBuffer(imageBuffer, maxBytes, originalMediaType)
}

/**
 * Compresses an image block to fit within a maximum byte size.
 * Wrapper around compressImageBuffer for ImageBlockParam.
 */
export async function compressImageBlock(
  imageBlock: ImageBlockParam,
  maxBytes: number = IMAGE_TARGET_RAW_SIZE,
): Promise<ImageBlockParam> {
  // Only process base64 images
  if (imageBlock.source.type !== 'base64') {
    return imageBlock
  }

  // Decode base64 to buffer
  const imageBuffer = Buffer.from(imageBlock.source.data, 'base64')

  // Check if already within size limit
  if (imageBuffer.length <= maxBytes) {
    return imageBlock
  }

  // Compress the image
  const compressed = await compressImageBuffer(imageBuffer, maxBytes)

  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: compressed.mediaType,
      data: compressed.base64,
    },
  }
}

// Helper functions for compression pipeline

function createCompressedImageResult(
  buffer: Buffer,
  mediaType: string,
  originalSize: number,
): CompressedImageResult {
  const normalizedMediaType = mediaType === 'jpg' ? 'jpeg' : mediaType
  return {
    base64: buffer.toString('base64'),
    mediaType:
      `image/${normalizedMediaType}` as Base64ImageSource['media_type'],
    originalSize,
  }
}

async function tryProgressiveResizing(
  context: ImageCompressionContext,
  sharp: SharpFunction,
): Promise<CompressedImageResult | null> {
  const scalingFactors = [1.0, 0.75, 0.5, 0.25]

  for (const scalingFactor of scalingFactors) {
    const newWidth = Math.round(
      (context.metadata.width || 2000) * scalingFactor,
    )
    const newHeight = Math.round(
      (context.metadata.height || 2000) * scalingFactor,
    )

    let resizedImage = sharp(context.imageBuffer).resize(newWidth, newHeight, {
      fit: 'inside',
      withoutEnlargement: true,
    })

    // Apply format-specific optimizations
    resizedImage = applyFormatOptimizations(resizedImage, context.format)

    const resizedBuffer = await resizedImage.toBuffer()

    if (resizedBuffer.length <= context.maxBytes) {
      return createCompressedImageResult(
        resizedBuffer,
        context.format,
        context.originalSize,
      )
    }
  }

  return null
}

function applyFormatOptimizations(
  image: SharpInstance,
  format: string,
): SharpInstance {
  switch (format) {
    case 'png':
      return image.png({
        compressionLevel: 9,
        palette: true,
      })
    case 'jpeg':
    case 'jpg':
      return image.jpeg({ quality: 80 })
    case 'webp':
      return image.webp({ quality: 80 })
    default:
      return image
  }
}

async function tryPalettePNG(
  context: ImageCompressionContext,
  sharp: SharpFunction,
): Promise<CompressedImageResult | null> {
  const palettePng = await sharp(context.imageBuffer)
    .resize(800, 800, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png({
      compressionLevel: 9,
      palette: true,
      colors: 64, // Reduce colors to 64 for better compression
    })
    .toBuffer()

  if (palettePng.length <= context.maxBytes) {
    return createCompressedImageResult(palettePng, 'png', context.originalSize)
  }

  return null
}

async function tryJPEGConversion(
  context: ImageCompressionContext,
  quality: number,
  sharp: SharpFunction,
): Promise<CompressedImageResult | null> {
  const jpegBuffer = await sharp(context.imageBuffer)
    .resize(600, 600, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality })
    .toBuffer()

  if (jpegBuffer.length <= context.maxBytes) {
    return createCompressedImageResult(jpegBuffer, 'jpeg', context.originalSize)
  }

  return null
}

async function createUltraCompressedJPEG(
  context: ImageCompressionContext,
  sharp: SharpFunction,
): Promise<CompressedImageResult> {
  const ultraCompressedBuffer = await sharp(context.imageBuffer)
    .resize(400, 400, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 20 })
    .toBuffer()

  return createCompressedImageResult(
    ultraCompressedBuffer,
    'jpeg',
    context.originalSize,
  )
}

/**
 * Detect image format from a buffer using magic bytes.
 * Returns null if the bytes do not match a known image format (gold `ob`).
 */
export function detectImageFormatFromBufferStrict(
  buffer: Buffer,
): ImageMediaType | null {
  if (buffer.length < 4) return null

  // PNG: 89 50 4E 47
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png'
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }

  // GIF: GIF87a or GIF89a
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

  // WebP: RIFF....WEBP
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

  return null
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_HEADER_CHARS = 16

/**
 * Official 2.1.334 `oYs` (#521): validate base64 syntax and sniff image format
 * from the leading decoded magic bytes. Returns null for invalid base64 or
 * unrecognized image bytes.
 */
export function detectImageFormatFromBase64Strict(
  base64Data: string,
): ImageMediaType | null {
  if (
    !(base64Data.endsWith('=')
      ? base64Data.length % 4 === 0
      : base64Data.length % 4 !== 1) ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(base64Data)
  ) {
    return null
  }
  const bytes: number[] = []
  let acc = 0
  let bits = 0
  for (const ch of base64Data.slice(0, BASE64_HEADER_CHARS).replace(/=/g, '')) {
    acc = ((acc << 6) | BASE64_ALPHABET.indexOf(ch)) & 4095
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 255)
    }
  }
  return detectImageFormatFromBufferStrict(Buffer.from(bytes))
}

/**
 * Detect image format from a buffer using magic bytes
 * @param buffer Buffer containing image data
 * @returns Media type string (e.g., 'image/png', 'image/jpeg') or 'image/png' as default
 */
export function detectImageFormatFromBuffer(buffer: Buffer): ImageMediaType {
  return detectImageFormatFromBufferStrict(buffer) ?? 'image/png'
}

/**
 * Detect image format from base64 data using magic bytes
 * @param base64Data Base64 encoded image data
 * @returns Media type string (e.g., 'image/png', 'image/jpeg') or 'image/png' as default
 */
export function detectImageFormatFromBase64(
  base64Data: string,
): ImageMediaType {
  try {
    const buffer = Buffer.from(base64Data, 'base64')
    return detectImageFormatFromBuffer(buffer)
  } catch {
    // Default to PNG on any error
    return 'image/png'
  }
}

/**
 * Creates a text description of image metadata including dimensions and source path.
 * Returns null if no useful metadata is available.
 */
export function createImageMetadataText(
  dims: ImageDimensions,
  sourcePath?: string,
): string | null {
  const { originalWidth, originalHeight, displayWidth, displayHeight } = dims
  // Skip if dimensions are not available or invalid
  // Note: checks for undefined/null and zero to prevent division by zero
  if (
    !originalWidth ||
    !originalHeight ||
    !displayWidth ||
    !displayHeight ||
    displayWidth <= 0 ||
    displayHeight <= 0
  ) {
    // If we have a source path but no valid dimensions, still return source info
    if (sourcePath) {
      return `[Image source: ${sourcePath}]`
    }
    return null
  }
  // Check if image was resized
  const wasResized =
    originalWidth !== displayWidth || originalHeight !== displayHeight

  // Only include metadata if there's useful info (resized or has source path)
  if (!wasResized && !sourcePath) {
    return null
  }

  // Build metadata parts
  const parts: string[] = []

  if (sourcePath) {
    parts.push(`source: ${sourcePath}`)
  }

  if (wasResized) {
    const scaleFactor = originalWidth / displayWidth
    parts.push(
      `original ${originalWidth}x${originalHeight}, displayed at ${displayWidth}x${displayHeight}. Multiply coordinates by ${scaleFactor.toFixed(2)} to map to original image.`,
    )
  }

  return `[Image: ${parts.join(', ')}]`
}

/**
 * Official 2.1.328 #606 (`$si` / `A7r`): marker used when an image is stored in
 * the image cache for a background agent instead of inline image blocks.
 */
export const IMAGE_NOT_SHOWN_PREFIX = '[Image not shown, read it from '

export function formatImageNotShown(cachePath: string): string {
  return `${IMAGE_NOT_SHOWN_PREFIX}${cachePath}]`
}

const IMAGE_CACHE_REDACT_EXTS = 'png|jpe?g|gif|webp'

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Official 2.1.328 #606 (`uRr`): redact cached image path notes like
 * `[Image not shown, read it from <cache>/image-<64hex>.png]` back to `[Image]`
 * in user-facing transcript displays so messages sent to a background agent do
 * not show a long filesystem path in place of a pasted image.
 */
export function redactImageNotShownForDisplay(
  text: string,
  imageCacheDir?: string | null,
): string {
  if (!text.includes(IMAGE_NOT_SHOWN_PREFIX)) {
    return text
  }
  const cacheDir =
    imageCacheDir !== undefined
      ? imageCacheDir
      : join(getClaudeConfigHomeDir(), 'image-cache')
  if (cacheDir === null || cacheDir === '') {
    return text
  }
  const escapedFlatPrefix = escapeRegExpLiteral(
    `${IMAGE_NOT_SHOWN_PREFIX}${join(cacheDir, 'image-')}`,
  )
  let result = text.replace(
    new RegExp(
      `${escapedFlatPrefix}[0-9a-f]{64}\\.(?:${IMAGE_CACHE_REDACT_EXTS})\\]`,
      'g',
    ),
    '[Image]',
  )
  // Also support session-scoped image-cache/<sessionId>/<file>.<ext> paths.
  const escapedDirPrefix = escapeRegExpLiteral(
    `${IMAGE_NOT_SHOWN_PREFIX}${cacheDir}`,
  )
  result = result.replace(
    new RegExp(
      `${escapedDirPrefix}[/\\\\][^\\]]*?(?:image-[0-9a-f]{64}|\\d+)\\.(?:${IMAGE_CACHE_REDACT_EXTS})\\]`,
      'g',
    ),
    '[Image]',
  )
  return result
}
