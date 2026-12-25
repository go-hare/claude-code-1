/**
 * Official 2.1.353 (#166): Half-close / FIN propagation for sandbox HTTP/HTTPS
 * CONNECT proxy tunnel sockets so commands (e.g. Python's `urllib`) do not lose
 * the tail of an HTTPS download when the upstream server closes the connection
 * first.
 *
 * Root cause in `@anthropic-ai/sandbox-runtime@0.0.73`:
 * `http-proxy.js` sets `socket.allowHalfOpen = true` on the client socket but
 * leaves `upstream.allowHalfOpen = false` and registers
 * `upstream.on('close', () => socket.destroy())`. When the server closes first,
 * `upstream` emits `close` as soon as FIN arrives and immediately destroys the
 * client socket before buffered trailing bytes finish flushing to the client.
 */

import type { Duplex } from 'stream'

export type TunnelSocket = Duplex & {
  allowHalfOpen?: boolean
  writableEnded?: boolean
  writableFinished?: boolean
  destroyed?: boolean
  destroy(error?: Error): unknown
}

/**
 * Wire bidirectional CONNECT tunnel forwarding with full TCP half-close
 * semantics:
 * - Both `clientSocket` and `upstreamSocket` enable `allowHalfOpen = true`.
 * - Each direction pipes with `{ end: true }` so an upstream FIN flushes all
 *   buffered bytes and sends FIN (`socket.end()`) rather than TCP RST
 *   (`socket.destroy()`).
 * - Immediate `.destroy()` of the peer happens ONLY on `'error'` or on
 *   `'close'` with `hadError === true`. On clean close (`hadError === false`),
 *   the peer is half-closed with `.end()` if not already ended.
 */
export function bridgeTunnelSocketsWithHalfClose(
  clientSocket: TunnelSocket,
  upstreamSocket: TunnelSocket,
): () => void {
  try {
    clientSocket.allowHalfOpen = true
  } catch {
    // Non-writable on custom Duplex implementations; continue safely.
  }
  try {
    upstreamSocket.allowHalfOpen = true
  } catch {
    // Non-writable on custom Duplex implementations; continue safely.
  }

  const endPeerSafely = (peer: TunnelSocket): void => {
    if (!peer.destroyed && !peer.writableEnded) {
      peer.end()
    }
  }

  const destroyPeerSafely = (peer: TunnelSocket): void => {
    if (!peer.destroyed) {
      peer.destroy()
    }
  }

  const onUpstreamError = (): void => {
    destroyPeerSafely(clientSocket)
  }
  const onClientError = (): void => {
    destroyPeerSafely(upstreamSocket)
  }
  const onUpstreamClose = (hadError?: boolean): void => {
    if (hadError) {
      destroyPeerSafely(clientSocket)
    } else {
      endPeerSafely(clientSocket)
    }
  }
  const onClientClose = (hadError?: boolean): void => {
    if (hadError) {
      destroyPeerSafely(upstreamSocket)
    } else {
      endPeerSafely(upstreamSocket)
    }
  }

  upstreamSocket.pipe(clientSocket, { end: true })
  clientSocket.pipe(upstreamSocket, { end: true })

  upstreamSocket.on('error', onUpstreamError)
  clientSocket.on('error', onClientError)
  upstreamSocket.on('close', onUpstreamClose)
  clientSocket.on('close', onClientClose)

  return () => {
    upstreamSocket.off('error', onUpstreamError)
    clientSocket.off('error', onClientError)
    upstreamSocket.off('close', onUpstreamClose)
    clientSocket.off('close', onClientClose)
  }
}

/**
 * Mark an HTTP proxy server so incoming client sockets preserve half-open
 * semantics (`allowHalfOpen = true`) during CONNECT tunnels.
 */
export function enableHalfOpenOnProxyServer(server: {
  on(event: 'connection', listener: (socket: TunnelSocket) => void): unknown
}): void {
  const onConnection = (socket: TunnelSocket): void => {
    try {
      socket.allowHalfOpen = true
    } catch {
      // Ignore read-only socket mocks
    }
  }
  server.on('connection', onConnection)
}
