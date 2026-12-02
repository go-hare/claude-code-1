import { log, error as logError } from '../logger'
import type { Context } from 'hono'
import type { SessionEvent } from './event-bus'
import { getEventBus } from './event-bus'
import { toClientPayload } from './client-payload'

export interface SSEWriter {
  send(event: SessionEvent): void
  close(): void
}

type SSEContext = Context & {
  _sseEncoder?: TextEncoder
  _sseController?: ReadableStreamDefaultController<Uint8Array>
}

export function createSSEWriter(c: Context): SSEWriter {
  const sseCtx = c as SSEContext
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      c.req.raw.signal.addEventListener('abort', () => {
        controller.close()
      })

      // Store encoder and controller for later use
      sseCtx._sseEncoder = encoder
      sseCtx._sseController = controller
    },
  })

  return {
    send(event: SessionEvent) {
      const encoder = sseCtx._sseEncoder
      const controller = sseCtx._sseController
      if (!encoder || !controller) return
      const data = JSON.stringify({
        type: event.type,
        payload: event.payload,
        direction: event.direction,
        seqNum: event.seqNum,
      })
      const msg = `id: ${event.seqNum}\nevent: message\ndata: ${data}\n\n`
      controller.enqueue(encoder.encode(msg))
    },
    close() {
      sseCtx._sseController?.close()
    },
  }
}

/** Create SSE response stream for a session */
export function createSSEStream(c: Context, sessionId: string, fromSeqNum = 0) {
  const bus = getEventBus(sessionId)

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()

      // Send historical events if reconnecting
      if (fromSeqNum > 0) {
        const missed = bus.getEventsSince(fromSeqNum)
        for (const event of missed) {
          const data = JSON.stringify({
            id: event.id,
            type: event.type,
            payload: event.payload,
            direction: event.direction,
            seqNum: event.seqNum,
          })
          controller.enqueue(
            encoder.encode(
              `id: ${event.seqNum}\nevent: message\ndata: ${data}\n\n`,
            ),
          )
        }
      }

      // Send initial keepalive
      controller.enqueue(encoder.encode(': keepalive\n\n'))

      // Subscribe to new events
      const unsub = bus.subscribe(event => {
        const data = JSON.stringify({
          id: event.id,
          type: event.type,
          payload: event.payload,
          direction: event.direction,
          seqNum: event.seqNum,
        })
        try {
          log(
            `[RC-DEBUG] SSE -> web: sessionId=${sessionId} type=${event.type} dir=${event.direction} seq=${event.seqNum}`,
          )
          controller.enqueue(
            encoder.encode(
              `id: ${event.seqNum}\nevent: message\ndata: ${data}\n\n`,
            ),
          )
        } catch {
          unsub()
        }
      })

      // Keepalive interval
      const keepalive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {
          clearInterval(keepalive)
          unsub()
        }
      }, 15000)

      // Cleanup on abort
      c.req.raw.signal.addEventListener('abort', () => {
        unsub()
        clearInterval(keepalive)
        try {
          controller.close()
        } catch {
          // already closed
        }
      })
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

function toWorkerClientPayload(event: SessionEvent): Record<string, unknown> {
  if (
    event.type === 'permission_response' ||
    event.type === 'control_response' ||
    event.type === 'control_request' ||
    event.type === 'control_cancel_request' ||
    event.type === 'interrupt'
  ) {
    return toClientPayload(event)
  }

  const normalized =
    event.payload && typeof event.payload === 'object'
      ? (event.payload as Record<string, unknown>)
      : undefined
  const raw =
    normalized?.raw &&
    typeof normalized.raw === 'object' &&
    !Array.isArray(normalized.raw)
      ? (normalized.raw as Record<string, unknown>)
      : undefined
  const payload: Record<string, unknown> = {
    ...(raw ?? normalized ?? {}),
    type: event.type,
  }

  if (event.type === 'user') {
    const message = payload.message
    if (!message || typeof message !== 'object' || !('content' in message)) {
      const content =
        typeof normalized?.content === 'string'
          ? normalized.content
          : typeof payload.content === 'string'
            ? payload.content
            : typeof event.payload === 'string'
              ? event.payload
              : ''
      payload.content = content
      payload.message = { content }
    }
  }

  return payload
}

function toWorkerClientFrame(event: SessionEvent): string {
  const data = JSON.stringify({
    event_id: event.id,
    sequence_num: event.seqNum,
    event_type: event.type,
    source: 'client',
    payload: toWorkerClientPayload(event),
    created_at: new Date(event.createdAt).toISOString(),
  })
  return `id: ${event.seqNum}\nevent: client_event\ndata: ${data}\n\n`
}

/** Create CCR worker SSE stream (client_event frames, outbound events only). */
export function createWorkerEventStream(
  c: Context,
  sessionId: string,
  fromSeqNum = 0,
) {
  const bus = getEventBus(sessionId)

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      bus.setWorkerConnected(true)

      if (fromSeqNum > 0) {
        const missed = bus
          .getEventsSince(fromSeqNum)
          .filter(event => event.direction === 'outbound')
        for (const event of missed) {
          controller.enqueue(encoder.encode(toWorkerClientFrame(event)))
        }
      }

      controller.enqueue(encoder.encode(': keepalive\n\n'))

      const unsub = bus.subscribe(event => {
        if (event.direction !== 'outbound') {
          return
        }
        try {
          controller.enqueue(encoder.encode(toWorkerClientFrame(event)))
        } catch {
          unsub()
        }
      })

      const keepalive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {
          clearInterval(keepalive)
          unsub()
        }
      }, 15000)

      c.req.raw.signal.addEventListener('abort', () => {
        unsub()
        clearInterval(keepalive)
        bus.setWorkerConnected(false)
        try {
          controller.close()
        } catch {
          // already closed
        }
      })
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}

const CONTROL_ONLY_TYPES = new Set([
  'control_request',
  'control_response',
  'control_cancel_request',
])

const INTERNAL_WEB_ONLY_EVENT_TYPES = new Set([
  'session_status',
  'automation_state',
  'task_state',
])

export function formatClientV2Payload(
  event: SessionEvent,
): Record<string, unknown> | null {
  if (INTERNAL_WEB_ONLY_EVENT_TYPES.has(event.type)) {
    return null
  }

  const norm =
    event.payload &&
    typeof event.payload === 'object' &&
    !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : undefined
  const raw =
    norm &&
    'raw' in norm &&
    norm.raw &&
    typeof norm.raw === 'object' &&
    !Array.isArray(norm.raw)
      ? (norm.raw as Record<string, unknown>)
      : norm
  const uuid =
    (typeof raw?.uuid === 'string' && raw.uuid) ||
    (typeof norm?.uuid === 'string' && norm.uuid) ||
    event.id
  const sessionId =
    typeof raw?.session_id === 'string' && raw.session_id
      ? raw.session_id
      : event.sessionId

  if (event.type === 'control_request' || event.type === 'interrupt') {
    const requestId =
      (typeof raw?.request_id === 'string' && raw.request_id) ||
      (typeof norm?.request_id === 'string' && norm.request_id) ||
      event.id
    const innerRequest =
      event.type === 'interrupt'
        ? { subtype: 'interrupt' }
        : raw?.request &&
            typeof raw.request === 'object' &&
            !Array.isArray(raw.request)
          ? (raw.request as Record<string, unknown>)
          : norm?.request &&
              typeof norm.request === 'object' &&
              !Array.isArray(norm.request)
            ? (norm.request as Record<string, unknown>)
            : {
                subtype:
                  typeof raw?.subtype === 'string'
                    ? raw.subtype
                    : typeof norm?.subtype === 'string'
                      ? norm.subtype
                      : 'unknown',
              }
    return {
      ...(raw ?? {}),
      type: 'control_request',
      request_id: requestId,
      request: innerRequest,
      uuid,
    }
  }

  if (
    event.type === 'control_response' ||
    event.type === 'permission_response'
  ) {
    const base = toClientPayload(event)
    const respObj =
      raw?.response &&
      typeof raw.response === 'object' &&
      !Array.isArray(raw.response)
        ? (raw.response as Record<string, unknown>)
        : ((base.response as Record<string, unknown> | undefined) ?? {})
    const requestId =
      typeof respObj.request_id === 'string'
        ? respObj.request_id
        : typeof raw?.request_id === 'string'
          ? raw.request_id
          : typeof norm?.request_id === 'string'
            ? norm.request_id
            : ''
    return {
      type: 'control_response',
      response: {
        subtype:
          typeof respObj.subtype === 'string' ? respObj.subtype : 'success',
        ...respObj,
        request_id: requestId,
      },
      uuid,
    }
  }

  if (event.type === 'control_cancel_request') {
    const requestId =
      (typeof raw?.request_id === 'string' && raw.request_id) ||
      (typeof norm?.request_id === 'string' && norm.request_id) ||
      ''
    return {
      ...(raw ?? {}),
      type: 'control_cancel_request',
      request_id: requestId,
      uuid,
    }
  }

  if (event.type === 'user' || event.type === 'user_message') {
    const rawMsg =
      raw?.message &&
      typeof raw.message === 'object' &&
      !Array.isArray(raw.message)
        ? (raw.message as Record<string, unknown>)
        : undefined
    const content =
      rawMsg && 'content' in rawMsg
        ? rawMsg.content
        : (raw?.content ?? norm?.content ?? '')
    return {
      ...(raw ?? {}),
      type: 'user',
      uuid,
      session_id: sessionId,
      message: rawMsg
        ? { role: 'user', ...rawMsg, content }
        : { role: 'user', content },
    }
  }

  if (event.type === 'assistant' || event.type === 'partial_assistant') {
    const rawMsg =
      raw?.message &&
      typeof raw.message === 'object' &&
      !Array.isArray(raw.message)
        ? (raw.message as Record<string, unknown>)
        : undefined
    const textContent =
      typeof norm?.content === 'string'
        ? norm.content
        : typeof raw?.content === 'string'
          ? raw.content
          : ''
    return {
      ...(raw ?? {}),
      type: 'assistant',
      uuid,
      session_id: sessionId,
      message: rawMsg ?? {
        role: 'assistant',
        content: [{ type: 'text', text: textContent }],
      },
    }
  }

  if (
    event.type === 'result' ||
    event.type === 'result_success' ||
    event.type === 'result_error'
  ) {
    return {
      ...(raw ?? {}),
      type: 'result',
      subtype:
        typeof raw?.subtype === 'string'
          ? raw.subtype
          : event.type === 'result_error' || raw?.is_error === true
            ? 'error_during_execution'
            : 'success',
      is_error: Boolean(raw?.is_error ?? event.type === 'result_error'),
      result:
        typeof raw?.result === 'string'
          ? raw.result
          : typeof norm?.content === 'string'
            ? norm.content
            : '',
      uuid,
      session_id: sessionId,
    }
  }

  if (event.type === 'stream_event') {
    return {
      ...(raw ?? {}),
      type: 'stream_event',
      uuid,
      session_id: sessionId,
    }
  }

  if (event.type === 'env_manager_log') {
    return {
      ...(raw ?? {}),
      type: 'env_manager_log',
      uuid,
      session_id: sessionId,
    }
  }

  return {
    ...(raw ?? {}),
    type: 'system',
    subtype:
      typeof raw?.subtype === 'string'
        ? raw.subtype
        : event.type === 'system'
          ? 'informational'
          : event.type,
    uuid,
    session_id: sessionId,
  }
}

function toClientV2Frame(
  event: SessionEvent,
  controlOnly: boolean,
): string | null {
  if (event.type === 'session_status') {
    if (controlOnly) return null
    const statusObj =
      event.payload && typeof event.payload === 'object'
        ? (event.payload as Record<string, unknown>)
        : undefined
    const status = typeof statusObj?.status === 'string' ? statusObj.status : ''
    if (
      status === 'archived' ||
      status === 'inactive' ||
      status === 'offline' ||
      status === 'disconnected'
    ) {
      return `event: session_update\ndata: ${JSON.stringify({ connection_status: 'disconnected' })}\n\n`
    }
    return null
  }

  const payload = formatClientV2Payload(event)
  if (!payload) return null
  if (controlOnly && !CONTROL_ONLY_TYPES.has(String(payload.type))) {
    return null
  }

  const data = JSON.stringify({
    event_id: event.id,
    sequence_num: event.seqNum,
    event_type: event.type,
    source: event.direction === 'inbound' ? 'worker' : 'client',
    payload,
    created_at: new Date(event.createdAt).toISOString(),
  })
  return `id: ${event.seqNum}\nevent: client_event\ndata: ${data}\n\n`
}

export interface ClientV2EventStreamOptions {
  controlOnly?: boolean
  workerActive?: boolean
}

export function createClientV2EventStream(
  c: Context,
  sessionId: string,
  fromSeqNum = 0,
  options: ClientV2EventStreamOptions = {},
) {
  const bus = getEventBus(sessionId)
  const controlOnly = options.controlOnly === true

  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()

      const missed = bus.getEventsSince(fromSeqNum)
      for (const event of missed) {
        const frame = toClientV2Frame(event, controlOnly)
        if (frame) {
          controller.enqueue(encoder.encode(frame))
        }
      }

      controller.enqueue(encoder.encode(': keepalive\n\n'))

      if (options.workerActive || bus.isWorkerConnected()) {
        controller.enqueue(
          encoder.encode(
            `event: session_update\ndata: ${JSON.stringify({ connection_status: 'connected' })}\n\n`,
          ),
        )
      }

      const unsubEvents = bus.subscribe(event => {
        const frame = toClientV2Frame(event, controlOnly)
        if (!frame) return
        try {
          controller.enqueue(encoder.encode(frame))
        } catch {
          unsubEvents()
        }
      })

      const unsubWorker = bus.subscribeWorkerStatus(connected => {
        try {
          controller.enqueue(
            encoder.encode(
              `event: session_update\ndata: ${JSON.stringify({ connection_status: connected ? 'connected' : 'disconnected' })}\n\n`,
            ),
          )
        } catch {
          unsubWorker()
        }
      })

      const keepalive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'))
        } catch {
          clearInterval(keepalive)
          unsubEvents()
          unsubWorker()
        }
      }, 15000)

      c.req.raw.signal.addEventListener('abort', () => {
        unsubEvents()
        unsubWorker()
        clearInterval(keepalive)
        try {
          controller.close()
        } catch {}
      })
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
