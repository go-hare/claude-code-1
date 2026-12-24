/**
 * Shared SSRF-bound HTTP/HTTPS fetch and OIDC discovery utilities for MCP OAuth.
 * Extracted from the removed experimental XAA module so standard OAuth discovery,
 * token exchange, and revocation retain single-lookup DNS pinning and redirect guards.
 */

import type {
  FetchLike,
  OpenIdProviderDiscoveryMetadata,
} from '@modelcontextprotocol/client'
import { request as httpRequest } from 'http'
import { request as httpsRequest } from 'https'
import type { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import type * as undici from 'undici'
import { toError } from '../../../utils/errors.js'
import {
  createSsrfGuardedLookup,
  isBlockedHostnameOrIp,
  ssrfGuardedLookup,
} from '../../../utils/hooks/ssrfGuard.js'

const IDP_REQUEST_TIMEOUT_MS = 30000
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function isLoopbackHttpUrl(u: URL | string): boolean {
  let parsed: URL
  if (typeof u === 'string') {
    try {
      parsed = new URL(u)
    } catch {
      return false
    }
  } else {
    parsed = u
  }
  return (
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  )
}

export function issuerKey(issuer: string): string {
  try {
    const u = new URL(issuer)
    u.pathname = u.pathname.replace(/\/+$/, '')
    u.host = u.host.toLowerCase()
    return u.toString()
  } catch {
    return issuer.replace(/\/+$/, '')
  }
}

function parseOpenIdProviderDiscoveryMetadata(
  value: unknown,
): OpenIdProviderDiscoveryMetadata {
  if (!value || typeof value !== 'object') {
    throw new Error('OIDC: invalid OIDC metadata: not an object')
  }
  const v = value as Record<string, unknown>
  if (typeof v.token_endpoint !== 'string' || v.token_endpoint.length === 0) {
    throw new Error('OIDC: invalid OIDC metadata: missing token_endpoint')
  }
  return value as OpenIdProviderDiscoveryMetadata
}

const MAX_OIDC_REDIRECTS = 5
export const MAX_OIDC_RESPONSE_BYTES = 4 * 1024 * 1024 // 4 MiB
const OIDC_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const strictSsrfGuardedLookup = createSsrfGuardedLookup({
  allowLoopback: false,
})

export const CROSS_ORIGIN_SENSITIVE_HEADERS = [
  'authorization',
  'cookie',
  'proxy-authorization',
] as const

export const REDIRECT_POST_TO_GET_STRIP_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
] as const

export function stripCrossOriginCredentialHeaders(
  headersInit: RequestInit['headers'],
): Headers {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const headers = new Headers(headersInit)
  for (const name of CROSS_ORIGIN_SENSITIVE_HEADERS) {
    headers.delete(name)
  }
  return headers
}

type RequestInitWithDispatcher = RequestInit & {
  dispatcher?: undici.Dispatcher
}

const ssrfDispatcherCache = new WeakMap<
  typeof ssrfGuardedLookup,
  undici.Dispatcher
>()

export function createSsrfGuardedUndiciDispatcher(
  lookup: typeof ssrfGuardedLookup = ssrfGuardedLookup,
): undici.Dispatcher | undefined {
  const cached = ssrfDispatcherCache.get(lookup)
  if (cached) return cached
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const undiciMod = require('undici') as typeof undici
    if (typeof undiciMod.Agent !== 'function') return undefined
    const agent = new undiciMod.Agent({
      connect: {
        lookup: (hostname, options, callback) => {
          lookup(hostname, options, (err, address, family) => {
            if (err) {
              callback(err, '', 0)
              return
            }
            if (!address) {
              callback(
                new Error(`DNS lookup returned no address for ${hostname}`),
                '',
                0,
              )
              return
            }
            if (Array.isArray(address)) {
              const normalized = address.map(entry =>
                typeof entry === 'string'
                  ? { address: entry, family: entry.includes(':') ? 6 : 4 }
                  : {
                      address: entry.address,
                      family:
                        entry.family ?? (entry.address.includes(':') ? 6 : 4),
                    },
              )
              callback(null, normalized)
            } else if (typeof address === 'string') {
              callback(null, address, family)
            } else {
              callback(null, address.address, address.family)
            }
          })
        },
      },
    })
    ssrfDispatcherCache.set(lookup, agent)
    return agent
  } catch {
    return undefined
  }
}

function isRunningOnBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
}

async function serializeRequestBody(
  body: RequestInit['body'],
): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8')
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer())
  }
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const buf = await new Response(body).arrayBuffer()
  return Buffer.from(buf)
}

function enforceFetchResponseSizeCap(
  res: Response,
  maxBytes: number,
  errorPrefix: string,
): Response {
  const clHeader = res.headers.get('content-length')
  if (clHeader !== null) {
    const cl = Number(clHeader)
    if (Number.isFinite(cl) && cl > maxBytes) {
      void res.body?.cancel().catch(() => {})
      throw new Error(
        `${errorPrefix}: response body exceeded maximum size of ${maxBytes} bytes`,
      )
    }
  }
  if (!res.body || NULL_BODY_STATUSES.has(res.status)) {
    return res
  }
  const source = res.body
  let totalBytes = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const boundedStream = new ReadableStream<Uint8Array>({
    start() {
      reader = source.getReader()
    },
    async pull(controller) {
      if (!reader) {
        controller.close()
        return
      }
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        const err = new Error(
          `${errorPrefix}: response body exceeded maximum size of ${maxBytes} bytes`,
        )
        void reader.cancel(err).catch(() => {})
        controller.error(err)
        return
      }
      controller.enqueue(value)
    },
    cancel(reason) {
      return reader?.cancel(reason)
    },
  })
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  return new Response(boundedStream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

async function nodeHttpFetchWithLookup(
  targetUrl: URL,
  init: RequestInit | undefined,
  lookup: typeof ssrfGuardedLookup,
  maxResponseBytes: number = MAX_OIDC_RESPONSE_BYTES,
  errorPrefix = 'MCP OAuth',
): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase()
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const reqHeaders = new Headers(init?.headers)
  if (!reqHeaders.has('accept-encoding')) {
    reqHeaders.set('accept-encoding', 'identity')
  }
  const bodyBuf = await serializeRequestBody(init?.body)
  if (bodyBuf && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(bodyBuf.byteLength))
  }
  const plainHeaders: Record<string, string> = {}
  reqHeaders.forEach((value, key) => {
    plainHeaders[key] = value
  })

  const signal = init?.signal ?? undefined
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('The operation was aborted')
  }

  return await new Promise<Response>((resolve, reject) => {
    const requestFn =
      targetUrl.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    let cleanupActiveStreams: ((err: Error) => void) | undefined
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanupActiveStreams = undefined
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const req = requestFn(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
        port: targetUrl.port || undefined,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers: plainHeaders,
        lookup: (hostname, options, callback) => {
          lookup(hostname, options, (err, address, family) => {
            if (err) {
              callback(err, '', 0)
              return
            }
            if (!address) {
              callback(
                new Error(`DNS lookup returned no address for ${hostname}`),
                '',
                0,
              )
              return
            }
            if (Array.isArray(address)) {
              const normalized = address.map(entry =>
                typeof entry === 'string'
                  ? { address: entry, family: entry.includes(':') ? 6 : 4 }
                  : {
                      address: entry.address,
                      family:
                        entry.family ?? (entry.address.includes(':') ? 6 : 4),
                    },
              )
              callback(null, normalized)
            } else if (typeof address === 'string') {
              callback(null, address, family)
            } else {
              callback(null, address.address, address.family)
            }
          })
        },
      },
      res => {
        const clRaw = res.headers['content-length']
        if (clRaw !== undefined) {
          const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw)
          if (Number.isFinite(cl) && cl > maxResponseBytes) {
            const err = new Error(
              `${errorPrefix}: response body exceeded maximum size of ${maxResponseBytes} bytes`,
            )
            res.destroy(err)
            req.destroy(err)
            finish(() => reject(err))
            return
          }
        }
        const status = res.statusCode ?? 200
        const hasNullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status)
        const ceRaw = res.headers['content-encoding']
        const ceList =
          hasNullBody || ceRaw === undefined
            ? []
            : (Array.isArray(ceRaw) ? ceRaw.join(',') : ceRaw)
                .split(',')
                .map(e => e.trim().toLowerCase())
                .filter(e => e.length > 0 && e !== 'identity')

        if (ceList.length > 3) {
          const err = new Error(
            `${errorPrefix}: unsupported Content-Encoding chain (${ceList.length} layers)`,
          )
          res.destroy(err)
          req.destroy(err)
          finish(() => reject(err))
          return
        }

        let outputStream: Readable = res
        const decoders: Readable[] = []
        let decompressed = false
        if (
          ceList.length > 0 &&
          ceList.every(
            enc =>
              enc === 'gzip' ||
              enc === 'x-gzip' ||
              enc === 'deflate' ||
              enc === 'br',
          )
        ) {
          decompressed = true
          const zlibOpts = { maxOutputLength: maxResponseBytes + 1 }
          for (let i = ceList.length - 1; i >= 0; i--) {
            const enc = ceList[i]
            const decoder =
              enc === 'gzip' || enc === 'x-gzip'
                ? createGunzip(zlibOpts)
                : enc === 'deflate'
                  ? createInflate(zlibOpts)
                  : createBrotliDecompress(zlibOpts)
            decoders.push(decoder)
            outputStream = outputStream.pipe(decoder)
          }
        }

        const destroyAll = (err: Error) => {
          for (const d of decoders) {
            d.destroy(err)
          }
          res.destroy(err)
          req.destroy(err)
        }
        cleanupActiveStreams = destroyAll

        for (let i = 0; i < decoders.length - 1; i++) {
          let layerBytes = 0
          decoders[i]!.on('data', (chunk: Buffer | string) => {
            layerBytes +=
              typeof chunk === 'string'
                ? Buffer.byteLength(chunk, 'utf8')
                : chunk.byteLength
            if (layerBytes > maxResponseBytes) {
              const err = new Error(
                `${errorPrefix}: response body exceeded maximum size of ${maxResponseBytes} bytes`,
              )
              destroyAll(err)
              finish(() => reject(err))
            }
          })
        }

        if (decompressed) {
          let rawWireBytes = 0
          res.on('data', (chunk: Buffer | string) => {
            rawWireBytes +=
              typeof chunk === 'string'
                ? Buffer.byteLength(chunk, 'utf8')
                : chunk.byteLength
            if (rawWireBytes > maxResponseBytes) {
              const err = new Error(
                `${errorPrefix}: response body exceeded maximum size of ${maxResponseBytes} bytes`,
              )
              destroyAll(err)
              finish(() => reject(err))
            }
          })
        }

        const chunks: Buffer[] = []
        let totalBytes = 0
        outputStream.on('data', (chunk: Buffer | string) => {
          const buf =
            typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          totalBytes += buf.byteLength
          if (totalBytes > maxResponseBytes) {
            const err = new Error(
              `${errorPrefix}: response body exceeded maximum size of ${maxResponseBytes} bytes`,
            )
            destroyAll(err)
            finish(() => reject(err))
            return
          }
          chunks.push(buf)
        })
        res.on('error', err => {
          destroyAll(toError(err))
          finish(() => reject(err))
        })
        for (const d of decoders) {
          d.on('error', err => {
            const normalized =
              err &&
              typeof err === 'object' &&
              (err as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE'
                ? new Error(
                    `${errorPrefix}: response body exceeded maximum size of ${maxResponseBytes} bytes`,
                  )
                : toError(err)
            destroyAll(normalized)
            finish(() => reject(normalized))
          })
        }
        outputStream.on('end', () => {
          finish(() => {
            // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
            const responseHeaders = new Headers()
            for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
              const name = res.rawHeaders[i]
              const val = res.rawHeaders[i + 1]
              if (name !== undefined && val !== undefined) {
                responseHeaders.append(name, val)
              }
            }
            if (decompressed) {
              responseHeaders.delete('content-encoding')
              responseHeaders.delete('content-length')
            }
            const bodyPayload = hasNullBody
              ? null
              : new Uint8Array(Buffer.concat(chunks, totalBytes))
            // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
            resolve(
              new Response(bodyPayload, {
                status,
                statusText: res.statusMessage ?? '',
                headers: responseHeaders,
              }),
            )
          })
        })
      },
    )

    const onAbort = () => {
      const reason =
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('The operation was aborted')
      if (cleanupActiveStreams) {
        cleanupActiveStreams(reason)
      } else {
        req.destroy(reason)
      }
      finish(() => reject(reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', err => {
      finish(() => reject(err))
    })

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.end(bodyBuf)
    } else {
      req.end()
    }
  })
}

function isProxyActiveForOidcUrl(href: string): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getProxyUrl, shouldBypassProxy } =
      require('../../../utils/proxy.js') as typeof import('../../../utils/proxy.js')
    return Boolean(getProxyUrl()) && !shouldBypassProxy(href)
  } catch {
    return false
  }
}

export async function executeSsrfBoundFetchHop(
  targetUrl: URL,
  init: RequestInit | undefined,
  options?: {
    fetchFn?: FetchLike
    lookup?: typeof ssrfGuardedLookup
    errorPrefix?: string
    allowLoopback?: boolean
    maxResponseBytes?: number
  },
): Promise<Response> {
  const prefix = options?.errorPrefix ?? 'MCP OAuth'
  const allowLoopback = options?.allowLoopback ?? isLoopbackHttpUrl(targetUrl)
  const maxResponseBytes = options?.maxResponseBytes ?? MAX_OIDC_RESPONSE_BYTES
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
    throw new Error(
      `${prefix}: disallowed URL scheme ${targetUrl.protocol} for ${targetUrl.href}`,
    )
  }
  if (isBlockedHostnameOrIp(targetUrl.hostname, { allowLoopback })) {
    throw new Error(`${prefix}: blocked SSRF target ${targetUrl.origin}`)
  }

  const customLookup = options?.lookup
  const useProxy =
    customLookup === undefined && isProxyActiveForOidcUrl(targetUrl.href)
  const effectiveLookup =
    customLookup ??
    (allowLoopback ? ssrfGuardedLookup : strictSsrfGuardedLookup)

  if (options?.fetchFn) {
    if (!useProxy) {
      await new Promise<void>((resolve, reject) => {
        effectiveLookup(targetUrl.hostname, { all: true }, err => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })
    }
    const reqInit: RequestInitWithDispatcher = { ...(init ?? {}) }
    if (!useProxy && reqInit.dispatcher === undefined) {
      const dispatcher = createSsrfGuardedUndiciDispatcher(effectiveLookup)
      if (dispatcher) {
        reqInit.dispatcher = dispatcher
      }
    }
    const res = await options.fetchFn(targetUrl, reqInit)
    return enforceFetchResponseSizeCap(res, maxResponseBytes, prefix)
  }

  if (useProxy) {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const res = await fetch(targetUrl, init)
    return enforceFetchResponseSizeCap(res, maxResponseBytes, prefix)
  }

  if (!isRunningOnBun()) {
    const dispatcher = createSsrfGuardedUndiciDispatcher(effectiveLookup)
    if (dispatcher) {
      const reqInit: RequestInitWithDispatcher = {
        ...(init ?? {}),
        dispatcher,
      }
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const res = await fetch(targetUrl, reqInit)
      return enforceFetchResponseSizeCap(res, maxResponseBytes, prefix)
    }
  }

  return nodeHttpFetchWithLookup(
    targetUrl,
    init,
    effectiveLookup,
    maxResponseBytes,
    prefix,
  )
}

export async function ssrfGuardedOidcFetch(
  input: string | URL,
  init: RequestInit | undefined,
  options?: {
    fetchFn?: FetchLike
    lookup?: typeof ssrfGuardedLookup
    forbidCrossOriginRedirects?: boolean
    allowLoopback?: boolean
    maxResponseBytes?: number
    errorPrefix?: string
  },
): Promise<Response> {
  const prefix = options?.errorPrefix ?? 'MCP OAuth'
  let currentUrl = new URL(String(input))
  const allowLoopback = options?.allowLoopback ?? isLoopbackHttpUrl(currentUrl)
  let currentInit: RequestInit = { ...(init ?? {}), redirect: 'manual' }
  let currentMethod = (currentInit.method ?? 'GET').toUpperCase()

  for (let hop = 0; ; hop++) {
    const res = await executeSsrfBoundFetchHop(currentUrl, currentInit, {
      fetchFn: options?.fetchFn,
      lookup: options?.lookup,
      errorPrefix: prefix,
      allowLoopback,
      maxResponseBytes: options?.maxResponseBytes,
    })
    const location = OIDC_REDIRECT_STATUSES.has(res.status)
      ? res.headers.get('location')
      : null
    if (!location) {
      return res
    }
    void res.body?.cancel().catch(() => {})
    let nextUrl: URL
    try {
      nextUrl = new URL(location, currentUrl)
    } catch {
      throw new Error(
        `${prefix}: invalid redirect location "${location}" from ${currentUrl.origin}`,
      )
    }
    if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
      throw new Error(
        `${prefix}: refusing redirect to disallowed scheme ${nextUrl.protocol}`,
      )
    }
    if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
      throw new Error(
        `${prefix}: refusing HTTPS to HTTP redirect downgrade from ${currentUrl.origin} to ${nextUrl.origin}`,
      )
    }
    if (
      options?.forbidCrossOriginRedirects &&
      nextUrl.origin !== currentUrl.origin
    ) {
      throw new Error(
        `${prefix}: refusing cross-origin redirect from ${currentUrl.origin} to ${nextUrl.origin}`,
      )
    }
    if (hop >= MAX_OIDC_REDIRECTS) {
      throw new Error(
        `${prefix}: too many redirects (>${MAX_OIDC_REDIRECTS}) at ${currentUrl.origin}`,
      )
    }

    let nextInit: RequestInit = currentInit
    if (nextUrl.origin !== currentUrl.origin) {
      nextInit = {
        ...nextInit,
        headers: stripCrossOriginCredentialHeaders(nextInit.headers),
      }
    }
    const isReadOnly = currentMethod === 'GET' || currentMethod === 'HEAD'
    if (
      !isReadOnly &&
      (res.status === 301 || res.status === 302 || res.status === 303)
    ) {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const headers = new Headers(nextInit.headers)
      for (const h of REDIRECT_POST_TO_GET_STRIP_HEADERS) {
        headers.delete(h)
      }
      currentMethod = 'GET'
      nextInit = {
        ...nextInit,
        redirect: 'manual',
        method: 'GET',
        body: undefined,
        headers,
      }
    }

    currentInit = nextInit
    currentUrl = nextUrl
  }
}

export async function discoverOidc(
  idpIssuer: string,
  options?: {
    fetchFn?: FetchLike
    lookup?: typeof ssrfGuardedLookup
  },
): Promise<OpenIdProviderDiscoveryMetadata> {
  const base = idpIssuer.endsWith('/') ? idpIssuer : idpIssuer + '/'
  const issuerUrl = new URL(base)
  if (issuerUrl.protocol !== 'https:' && !isLoopbackHttpUrl(issuerUrl)) {
    throw new Error(`OIDC: refusing non-HTTPS issuer URL: ${idpIssuer}`)
  }
  const url = new URL('.well-known/openid-configuration', base)
  if (
    process.env.CLAUDE_GATEWAY_IDP_CONNECT_BY_HOSTNAME &&
    /^(?:1|true|yes|on)$/i.test(
      process.env.CLAUDE_GATEWAY_IDP_CONNECT_BY_HOSTNAME.trim(),
    )
  ) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { assertSafeIdpProxyTarget, getProxyUrl, shouldBypassProxy } =
      require('../../../utils/proxy.js') as typeof import('../../../utils/proxy.js')
    if (getProxyUrl() && !shouldBypassProxy(url.href)) {
      assertSafeIdpProxyTarget(url, { connectByHostname: true })
    }
  }
  const res = await ssrfGuardedOidcFetch(
    url,
    {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(IDP_REQUEST_TIMEOUT_MS),
    },
    options,
  )
  if (!res.ok) {
    throw new Error(`OIDC: OIDC discovery failed: HTTP ${res.status} at ${url}`)
  }
  let body: unknown
  try {
    body = await res.json()
  } catch {
    throw new Error(
      `OIDC: OIDC discovery returned non-JSON at ${url} (captive portal or proxy?)`,
    )
  }
  const parsed = parseOpenIdProviderDiscoveryMetadata(body)

  if (typeof parsed.issuer !== 'string' || parsed.issuer.length === 0) {
    throw new Error('OIDC: invalid OIDC metadata: missing issuer')
  }
  if (issuerKey(parsed.issuer) !== issuerKey(idpIssuer)) {
    throw new Error(
      `OIDC: OIDC metadata issuer "${parsed.issuer}" does not match configured issuer "${idpIssuer}" (RFC 8414 §3.3)`,
    )
  }

  if (
    typeof parsed.authorization_endpoint !== 'string' ||
    parsed.authorization_endpoint.length === 0
  ) {
    throw new Error(
      'OIDC: invalid OIDC metadata: missing authorization_endpoint',
    )
  }
  let authEndpointUrl: URL
  try {
    authEndpointUrl = new URL(parsed.authorization_endpoint)
  } catch {
    throw new Error(
      `OIDC: invalid authorization endpoint URL: ${parsed.authorization_endpoint}`,
    )
  }
  const allowLoopbackAuthEndpoint =
    isLoopbackHttpUrl(issuerUrl) && isLoopbackHttpUrl(authEndpointUrl)
  if (authEndpointUrl.protocol !== 'https:' && !allowLoopbackAuthEndpoint) {
    throw new Error(
      `OIDC: refusing non-HTTPS authorization endpoint: ${parsed.authorization_endpoint}`,
    )
  }

  let tokenEndpointUrl: URL
  try {
    tokenEndpointUrl = new URL(parsed.token_endpoint)
  } catch {
    throw new Error(
      `OIDC: invalid token endpoint URL: ${parsed.token_endpoint}`,
    )
  }
  const allowLoopbackTokenEndpoint =
    isLoopbackHttpUrl(issuerUrl) && isLoopbackHttpUrl(tokenEndpointUrl)
  if (tokenEndpointUrl.protocol !== 'https:' && !allowLoopbackTokenEndpoint) {
    throw new Error(
      `OIDC: refusing non-HTTPS token endpoint: ${parsed.token_endpoint}`,
    )
  }
  return parsed
}
