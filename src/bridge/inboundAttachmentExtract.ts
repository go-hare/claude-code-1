import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'

export const inboundAttachmentSchema = lazySchema(() =>
  z.object({
    file_uuid: z.string(),
    file_name: z.string(),
    is_image: z.boolean().nullish(),
    // densable: sha256 nullish().catch(null) — bad values become null (no integrity).
    sha256: z.string().nullish().catch(null),
    file_size: z.number().nullish().catch(undefined),
  }),
)

export type InboundAttachment = z.infer<
  ReturnType<typeof inboundAttachmentSchema>
>

const MAX_RAW_ATTACHMENTS = 256

export function parseRawAttachments(raw: unknown): InboundAttachment[] {
  if (!Array.isArray(raw)) return []
  const schema = inboundAttachmentSchema()
  return raw.slice(0, MAX_RAW_ATTACHMENTS).flatMap(item => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
}

/** densable DDt / $0 — pull file_attachments off a loosely-typed inbound message. */
export function extractInboundAttachments(msg: unknown): InboundAttachment[] {
  if (typeof msg !== 'object' || msg === null || !('file_attachments' in msg)) {
    return []
  }
  return parseRawAttachments(
    (msg as { file_attachments: unknown }).file_attachments,
  )
}

/**
 * Official 2.1.334 #540 (`Bat`): when a cloud session moves to a new container
 * mid-turn and silently resends the in-flight user message, non-image attached
 * files arrive in `silent_resend_files` (without `file_attachments`). Extract
 * non-sha256 entries so those files are re-downloaded into the new container's
 * uploads folder instead of going missing.
 */
export function extractSilentResendAttachments(
  msg: unknown,
): InboundAttachment[] {
  if (typeof msg !== 'object' || msg === null) return []
  const rec = msg as Record<string, unknown>
  if (
    typeof rec.silent_resend_of !== 'string' ||
    rec.silent_resend_of === '' ||
    !('silent_resend_files' in rec) ||
    'file_attachments' in rec ||
    rec.shouldQuery === false
  ) {
    return []
  }
  return parseRawAttachments(rec.silent_resend_files).filter(
    att => att.sha256 === undefined,
  )
}
