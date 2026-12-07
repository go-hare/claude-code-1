/**
 * Official 2.1.335 #11 (`chunk-8z456yd7.js`): Interrupt hook abort reason
 * tagging and classification (`qI`, `lqe`, `iYo`, `jve`, `nLa`, `Q0n`, `ket`).
 */

export const NO_INTERRUPT_SENTINEL = 'no_interrupt' as const

export type InterruptHookSource = 'user' | 'session' | 'system'
export type InterruptHookReason =
  | 'stop'
  | 'permission_denied'
  | 'rewind'
  | 'other'
export type InterruptHookVia = 'terminal' | 'client'

export type InterruptDescriptor = {
  source: InterruptHookSource
  reason: InterruptHookReason
  via?: InterruptHookVia
}

type InterruptLabel = InterruptDescriptor | typeof NO_INTERRUPT_SENTINEL

type InternedInterruptEntry = {
  reason: DOMException
  label: InterruptLabel
}

const internedReasons = new Map<string, InternedInterruptEntry>()

function extractAbortReasonText(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason
  if (reason instanceof Error) return reason.message
  if (
    typeof reason === 'object' &&
    reason !== null &&
    'message' in reason &&
    typeof (reason as { message: unknown }).message === 'string'
  ) {
    return (reason as { message: string }).message
  }
  return undefined
}

let cachedDefaultAbortReasonMessage: string | undefined

function getDefaultAbortReasonMessage(): string {
  if (cachedDefaultAbortReasonMessage === undefined) {
    cachedDefaultAbortReasonMessage = String(
      extractAbortReasonText(AbortSignal.abort().reason),
    )
  }
  return cachedDefaultAbortReasonMessage
}

/**
 * Gold `qI(name, label)` — intern a tagged AbortError DOMException for a given
 * `(name, label)` tuple so `classifyInterruptAbortSignal` can recover structured
 * `{ source, reason, via }` metadata (or suppress firing via `no_interrupt`).
 */
export function createInterruptAbortReason(
  name: string | undefined,
  label: InterruptLabel,
): DOMException {
  const message = name ?? getDefaultAbortReasonMessage()
  const key =
    label === NO_INTERRUPT_SENTINEL
      ? `${message}|${label}`
      : `${message}|${label.source}|${label.reason}|${label.via}`
  let entry = internedReasons.get(key)
  if (entry === undefined) {
    entry = {
      reason: new DOMException(message, 'AbortError'),
      label,
    }
    internedReasons.set(key, entry)
  }
  return entry.reason
}

/** Gold `lqe(via)` — user-initiated permission denial label. */
export function permissionDeniedInterruptLabel(
  via?: InterruptHookVia,
): InterruptDescriptor {
  return via !== undefined
    ? { source: 'user', reason: 'permission_denied', via }
    : { source: 'user', reason: 'permission_denied' }
}

/** Gold `iYo({ source, isSendNow })` — client interrupt label (Send Now suppresses hook). */
export function clientInterruptLabel({
  source,
  isSendNow,
}: {
  source: InterruptHookSource
  isSendNow?: boolean
}): InterruptLabel {
  return isSendNow
    ? NO_INTERRUPT_SENTINEL
    : { source, reason: 'stop', via: 'client' }
}

/** Gold `jve()` / `chunk-hjx212th.js@36154` — system permission-denied abort reason. */
export function systemPermissionDeniedAbortReason(
  via?: InterruptHookVia,
): DOMException {
  return createInterruptAbortReason(
    undefined,
    via !== undefined
      ? { source: 'system', reason: 'permission_denied', via }
      : { source: 'system', reason: 'permission_denied' },
  )
}

/** User-initiated permission-denied abort reason with optional `via: 'terminal' | 'client'`. */
export function userPermissionDeniedAbortReason(
  via?: InterruptHookVia,
): DOMException {
  return createInterruptAbortReason(
    undefined,
    permissionDeniedInterruptLabel(via),
  )
}

/** Gold `nLa()` — client-initiated rewind abort reason. */
export function remoteRewindAbortReason(): DOMException {
  return createInterruptAbortReason('remote-cancel', {
    source: 'user',
    reason: 'rewind',
    via: 'client',
  })
}

/** Gold `Q0n(source)` — client-initiated stop abort reason with explicit source. */
export function remoteCancelAbortReason(
  source: InterruptHookSource,
): DOMException {
  return createInterruptAbortReason('remote-cancel', {
    source,
    reason: 'stop',
    via: 'client',
  })
}

/**
 * Gold `ket(signal)` — map an aborted `AbortSignal` to structured Interrupt hook
 * metadata, or `undefined` when the abort should not fire `Interrupt` hooks
 * (not aborted, `no_interrupt`, `shutdown`, `background`, `interrupt`).
 */
export function classifyInterruptAbortSignal(
  signal: AbortSignal,
): InterruptDescriptor | undefined {
  if (!signal.aborted) return undefined
  for (const { reason, label } of internedReasons.values()) {
    if (reason === signal.reason) {
      return label === NO_INTERRUPT_SENTINEL ? undefined : label
    }
  }
  switch (extractAbortReasonText(signal.reason)) {
    case 'shutdown':
    case 'background':
    case 'interrupt':
      return undefined
    case 'user-cancel':
      return { source: 'user', reason: 'stop', via: 'terminal' }
    case 'remote-cancel':
      return { source: 'user', reason: 'stop', via: 'client' }
    case 'refusal-fallback-edit':
      return { source: 'user', reason: 'rewind' }
    case 'permission-stop':
      return { source: 'system', reason: 'permission_denied' }
    case getDefaultAbortReasonMessage():
      return { source: 'user', reason: 'stop' }
    default:
      return { source: 'system', reason: 'other' }
  }
}
