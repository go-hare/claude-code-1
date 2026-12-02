import { createHash } from 'crypto'

/**
 * Official 2.1.334 (#470): leaf registry tracking media blocks (images/PDFs)
 * rejected by the API (including those inside Code Mode `REPL` `tool_result`
 * blocks) so they are stripped on retry AND never re-sent on subsequent turns.
 *
 * Kept in a zero-internal-import leaf module so `codeMode` and `api` share it
 * without introducing a static import cycle into the global SCC.
 */
const rejectedMediaFingerprints = new Set<string>()
const MAX_REJECTED_MEDIA_FINGERPRINTS = 512

export function computeMediaBlockFingerprint(
  block: unknown,
): string | undefined {
  if (!block || typeof block !== 'object') return undefined
  const rec = block as {
    type?: unknown
    source?: { type?: unknown; media_type?: unknown; data?: unknown }
  }
  if (rec.type !== 'image' && rec.type !== 'document') return undefined
  if (
    rec.source?.type === 'base64' &&
    typeof rec.source.data === 'string' &&
    rec.source.data.length > 0
  ) {
    const hash = createHash('sha256')
      .update(rec.source.data)
      .digest('hex')
      .slice(0, 24)
    return `${rec.type}:${String(rec.source.media_type ?? '')}:${hash}`
  }
  return undefined
}

export function recordRejectedMediaBlock(block: unknown): void {
  const fp = computeMediaBlockFingerprint(block)
  if (!fp) return
  if (rejectedMediaFingerprints.size >= MAX_REJECTED_MEDIA_FINGERPRINTS) {
    const first = rejectedMediaFingerprints.values().next().value
    if (first !== undefined) rejectedMediaFingerprints.delete(first)
  }
  rejectedMediaFingerprints.add(fp)
}

export function isRejectedMediaBlock(block: unknown): boolean {
  const fp = computeMediaBlockFingerprint(block)
  return fp !== undefined && rejectedMediaFingerprints.has(fp)
}

export function clearRejectedMediaBlocksForTests(): void {
  rejectedMediaFingerprints.clear()
}
