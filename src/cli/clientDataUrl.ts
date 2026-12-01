/**
 * densable 2.1.283 gold `xso` — signed --client-data-url document.
 * SEA /tmp/official-283/package/claude (chunk-9kx8dy2e.js).
 *
 * Fetch + parse + sidecar + cover (`xso`/`Pso`) plus leftover edges:
 * Iso merge into bootstrap client_data, Hso /status, cet floor disk.
 * Does not land --cloud/--environment apply.
 */
import axios from 'axios'
import { createHash } from 'crypto'
import { mkdir, open } from 'fs/promises'
import { join, resolve } from 'path'
import { z } from 'zod/v4'
import {
  type ClientDataDocument,
  type ClientDataEntry,
  type ClientDataFailure,
  type ClientDataUrlHostState,
  clientDataForModel,
  coverClientDataDocument,
  describeLoadedClientDataStatus,
  getClientDataUrlHostState,
  getEffectiveLoadedClientDataDocument,
  getLoadedClientDataDocument,
  type HostedFetchFn,
  type HostedFetchResult,
  mergeLoadedClientDataInto,
  type PublishedCatalogFloorMark,
  readMergedClientData,
  resetClientDataUrlStateForTests,
  sessionModel,
  setClientDataHostedFetchForTests,
  setClientDataVersionFloorForTests,
  setLoadedClientDataDocumentForTests,
} from '../utils/clientDataUrlCore.js'
import { logForDebugging } from '../utils/debug.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { classifyAxiosError, isENOENT } from '../utils/errors.js'
import { safeParseJSON } from '../utils/json.js'
import { lazySchema } from '../utils/lazySchema.js'
import { logError } from '../utils/log.js'
import { type APIProvider, getAPIProvider } from '../utils/model/providers.js'
import {
  CLIENT_DATA_COMPILED_ROOTS,
  CLIENT_DATA_FETCH_TIMEOUT_MS,
  CLIENT_DATA_MAX_DOCUMENT_BYTES,
  CLIENT_DATA_MAX_SIDECAR_BYTES,
  fetchPublishedCatalog,
  isDownloadsClaudeAiHost,
  isPublishedCatalogEnvOff,
  loadAndVerifyPublishedCatalog,
  MODEL_CATALOG_DEFAULT_URL,
  MODEL_CATALOG_SIGNING_CONTEXT,
  type PublishedCatalogFetchResult,
  type PublishedCatalogLoadResult,
  type PublishedCatalogSource,
  type PublishedCatalogSourceKind,
  type PublishedCatalogTrust,
  pinDownloadsRedirect,
  resolvePublishedCatalogSource,
  sidecarUrlFor,
  toClientDataBytes,
  verifyClientDataSignature,
  verifyPublishedCatalogSignature,
} from '../utils/publishedCatalogLoader.js'
import {
  getActiveSessionFromAls,
  runWithSession,
} from '../utils/sessionHost.js'
import { jsonStringify } from '../utils/slowOperations.js'
import { atomicWriteFile } from '../utils/storageV5/atomicWrite.js'
import {
  CLIENT_DATA_URL_ERROR_PREFIX,
  CLIENT_DATA_URL_ERROR_SUFFIX,
} from './leftoverCliFlags.js'

export {
  CLIENT_DATA_COMPILED_ROOTS,
  type ClientDataDocument,
  type ClientDataEntry,
  type ClientDataFailure,
  clientDataForModel,
  coverClientDataDocument,
  describeLoadedClientDataStatus,
  fetchPublishedCatalog,
  getLoadedClientDataDocument,
  type HostedFetchFn,
  isDownloadsClaudeAiHost,
  isPublishedCatalogEnvOff,
  loadAndVerifyPublishedCatalog,
  MODEL_CATALOG_DEFAULT_URL,
  MODEL_CATALOG_SIGNING_CONTEXT,
  mergeLoadedClientDataInto,
  type PublishedCatalogFetchResult,
  type PublishedCatalogLoadResult,
  type PublishedCatalogSource,
  type PublishedCatalogSourceKind,
  type PublishedCatalogTrust,
  readMergedClientData,
  resetClientDataUrlStateForTests,
  resolvePublishedCatalogSource,
  setClientDataHostedFetchForTests,
  setClientDataVersionFloorForTests,
  setLoadedClientDataDocumentForTests,
  verifyClientDataSignature,
  verifyPublishedCatalogSignature,
}

const SIGNING_CONTEXT_PREFIX = 'claude-code-client-data-v1\0'
const PATHNAME_RE = /^\/[A-Za-z0-9_./-]{1,300}$/
const SCHEMA_VERSION = 1

export type ClientDataUrlSource = {
  url: string
  signingContext: string
  cacheKey: string
  roots: typeof CLIENT_DATA_COMPILED_ROOTS
}

export type ClientDataUrlResolution =
  | { kind: 'unset' }
  | { kind: 'invalid_url' }
  | { kind: 'ok'; source: ClientDataUrlSource }

const documentSchema = lazySchema(() =>
  z
    .object({
      schema_version: z.literal(SCHEMA_VERSION),
      version: z.number().int().nonnegative(),
      configs: z
        .array(
          z
            .object({
              model_pattern: z.string().min(1).max(200),
              client_data: z.record(z.string(), z.unknown()),
            })
            .passthrough(),
        )
        .max(50),
    })
    .passthrough(),
)

/** gold `Ydr` / chunk-2rcwkatq.js — session marks + disk floor. */
const PUBLISHED_FLOOR_FILE = 'published-floor.json'
const PUBLISHED_FLOOR_SCHEMA_VERSION = 1
const PUBLISHED_FLOOR_MAX_SOURCES = 32
const PUBLISHED_FLOOR_MAX_BYTES = 65536

// Process-global per-floor-file write queue so concurrent ALS hosts targeting
// the same published-floor.json serialize read-merge-write without losing marks.
const publishedCatalogFloorWritesByPath = new Map<string, Promise<void>>()

const publishedFloorFileSchema = lazySchema(() =>
  z.object({
    version: z.literal(PUBLISHED_FLOOR_SCHEMA_VERSION),
    sources: z.record(
      z.string().min(1).max(64),
      z.object({
        version: z.number().int().nonnegative(),
        issuedAt: z.string().max(64),
        recordedAt: z.number().int().nonnegative(),
      }),
    ),
  }),
)

/** gold `Tx()` + `Ydr` — `~/.claude/cache/model-catalog/published-floor.json`. */
export function getPublishedCatalogFloorPath(): string {
  return join(
    getClaudeConfigHomeDir(),
    'cache',
    'model-catalog',
    PUBLISHED_FLOOR_FILE,
  )
}

function mergePublishedCatalogFloorMarks(
  loaded: Map<string, PublishedCatalogFloorMark> | undefined,
  hostState: ClientDataUrlHostState = getClientDataUrlHostState(),
): void {
  if (loaded === undefined) return
  for (const [key, mark] of loaded) {
    const current = hostState.publishedCatalogFloorMarks.get(key)
    if (current === undefined || mark.version > current.version) {
      hostState.publishedCatalogFloorMarks.set(key, mark)
    }
  }
}

async function readPublishedCatalogFloorFile(): Promise<
  Map<string, PublishedCatalogFloorMark> | undefined
> {
  const path = getPublishedCatalogFloorPath()
  let bytes: Buffer
  try {
    const handle = await open(path, 'r')
    try {
      const buf = Buffer.alloc(PUBLISHED_FLOOR_MAX_BYTES + 1)
      const { bytesRead } = await handle.read(
        buf,
        0,
        PUBLISHED_FLOOR_MAX_BYTES + 1,
        0,
      )
      bytes = buf.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!isENOENT(error)) {
      logForDebugging(
        `[publishedCatalog] floor file read failed: ${error instanceof Error ? error.message : 'unknown'}; no persisted version marks this session`,
      )
    }
    return
  }
  const parsed =
    bytes.length > PUBLISHED_FLOOR_MAX_BYTES
      ? undefined
      : publishedFloorFileSchema().safeParse(
          safeParseJSON(bytes.toString('utf8'), false),
        )
  if (!parsed?.success) {
    logForDebugging(
      `[publishedCatalog] floor file ${parsed === undefined ? 'oversized' : 'invalid'}; no persisted version marks this session`,
    )
    return
  }
  return new Map(Object.entries(parsed.data.sources))
}

function hydratePublishedCatalogFloor(): Promise<void> {
  const hostState = getClientDataUrlHostState()
  hostState.publishedCatalogFloorRead ??= readPublishedCatalogFloorFile().then(
    loaded => mergePublishedCatalogFloorMarks(loaded, hostState),
  )
  return hostState.publishedCatalogFloorRead
}

async function writePublishedCatalogFloorFile(
  hostState: ClientDataUrlHostState = getClientDataUrlHostState(),
): Promise<void> {
  try {
    mergePublishedCatalogFloorMarks(
      await readPublishedCatalogFloorFile(),
      hostState,
    )
    const sources = Object.fromEntries(
      [...hostState.publishedCatalogFloorMarks.entries()]
        .sort(([, a], [, b]) => b.recordedAt - a.recordedAt)
        .slice(0, PUBLISHED_FLOOR_MAX_SOURCES),
    )
    const dir = join(getClaudeConfigHomeDir(), 'cache', 'model-catalog')
    await mkdir(dir, { recursive: true })
    await atomicWriteFile(
      getPublishedCatalogFloorPath(),
      jsonStringify({
        version: PUBLISHED_FLOOR_SCHEMA_VERSION,
        sources,
      }),
      { mode: 384 },
    )
  } catch (error) {
    logForDebugging(
      `[publishedCatalog] floor file write failed: ${error instanceof Error ? error.message : 'unknown'}`,
    )
  }
}

function enqueuePublishedCatalogFloorWrite(): Promise<void> {
  const hostState = getClientDataUrlHostState()
  const floorKey = resolve(getPublishedCatalogFloorPath())
  const capturedSession = getActiveSessionFromAls()
  const write = () =>
    capturedSession !== undefined &&
    getActiveSessionFromAls() !== capturedSession
      ? runWithSession(capturedSession, () =>
          writePublishedCatalogFloorFile(hostState),
        )
      : writePublishedCatalogFloorFile(hostState)
  const prev =
    publishedCatalogFloorWritesByPath.get(floorKey) ?? Promise.resolve()
  const next = prev.then(write, write)
  const settled = next.catch(() => {})
  publishedCatalogFloorWritesByPath.set(floorKey, settled)
  void settled.finally(() => {
    if (publishedCatalogFloorWritesByPath.get(floorKey) === settled) {
      publishedCatalogFloorWritesByPath.delete(floorKey)
    }
  })
  return next
}

/** gold `Y5t` — highest accepted document version for this cacheKey. */
export async function getPublishedCatalogFloorVersion(
  cacheKey: string,
): Promise<number> {
  await hydratePublishedCatalogFloor()
  return (
    getClientDataUrlHostState().publishedCatalogFloorMarks.get(cacheKey)
      ?.version ?? 0
  )
}

/** gold `cet` — persist a higher version mark to session Map + disk. */
export async function persistPublishedCatalogFloor(
  cacheKey: string,
  document: { version: number; issued_at?: string },
  recordedAt = Date.now(),
): Promise<void> {
  await hydratePublishedCatalogFloor()
  const marks = getClientDataUrlHostState().publishedCatalogFloorMarks
  const current = marks.get(cacheKey)
  if (current !== undefined && current.version >= document.version) return
  marks.set(cacheKey, {
    version: document.version,
    issuedAt: (document.issued_at ?? '').slice(0, 64),
    recordedAt,
  })
  await enqueuePublishedCatalogFloorWrite()
}

function cacheKeyFor(pathname: string): string {
  return createHash('sha256').update(pathname).digest('hex').slice(0, 32)
}

function signingContextFor(pathname: string): string {
  return `${SIGNING_CONTEXT_PREFIX}${pathname}\0`
}

export function formatClientDataUrlError(detail: string): string {
  return `${CLIENT_DATA_URL_ERROR_PREFIX}${detail}${CLIENT_DATA_URL_ERROR_SUFFIX}`
}

export function describeClientDataUrlFailure(
  failure: ClientDataFailure,
  httpStatus?: number,
): string {
  switch (failure) {
    case 'invalid_url':
      return 'the URL must be the https://downloads.claude.ai/ address Anthropic gave you, exactly as given'
    case 'remote_session':
      return 'it cannot be used in a cloud, remote-environment or ssh session, which runs Claude Code on another machine'
    case 'third_party_provider':
      return 'it only works when Claude Code talks to the Anthropic API directly, not through a cloud provider such as Bedrock, Vertex or Foundry, or a cloud gateway'
    case 'policy_denied':
      return "your organization's policy does not allow it"
    case 'not_found':
      return 'there is nothing at that URL; it may have been withdrawn, so ask Anthropic for a new one'
    case 'http_status':
    case 'timeout':
    case 'network':
    case 'read_failed':
      return `Claude Code could not fetch the document from downloads.claude.ai (${failure === 'http_status' ? `HTTP ${httpStatus ?? 'error'}` : failure}); check that your network or proxy allows https://downloads.claude.ai`
    case 'too_large':
      return 'the server returned something too large to be a configuration document; try again, and if it keeps happening ask Anthropic'
    case 'unsigned':
    case 'sidecar_invalid':
    case 'bad_signature':
    case 'parse_failed':
      return `the document or its signature is not valid (${failure}); ask Anthropic for a new URL`
    case 'unknown_key':
    case 'key_unusable':
    case 'unsupported_schema':
      return `this version of Claude Code cannot read the document (${failure}); update Claude Code`
    case 'replayed_version':
      return 'the server returned an older document than one already accepted on this machine; a proxy on your network may be serving an old copy; if not, ask Anthropic for a new URL'
    case 'exception':
      return 'Claude Code hit an internal error loading it; run with --debug for details'
  }
}

export function resolveClientDataUrlSource(
  raw = process.env.CLAUDE_CODE_CLIENT_DATA_URL,
): ClientDataUrlResolution {
  const value = raw?.trim()
  if (!value) return { kind: 'unset' }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { kind: 'invalid_url' }
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    !isDownloadsClaudeAiHost(parsed.hostname) ||
    /[?#]/.test(value) ||
    !PATHNAME_RE.test(parsed.pathname)
  ) {
    return { kind: 'invalid_url' }
  }
  return {
    kind: 'ok',
    source: {
      url: parsed.toString(),
      signingContext: signingContextFor(parsed.pathname),
      cacheKey: cacheKeyFor(parsed.pathname),
      roots: CLIENT_DATA_COMPILED_ROOTS,
    },
  }
}

export function parseClientDataDocument(
  bytes: Uint8Array,
):
  | { ok: true; document: ClientDataDocument }
  | { ok: false; reason: 'parse_failed' | 'unsupported_schema' } {
  const parsed = safeParseJSON(Buffer.from(bytes).toString('utf8'), false)
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    !('schema_version' in parsed)
  ) {
    return { ok: false, reason: 'parse_failed' }
  }
  const schemaVersion = (parsed as { schema_version: unknown }).schema_version
  if (schemaVersion !== SCHEMA_VERSION) {
    return {
      ok: false,
      reason:
        typeof schemaVersion === 'number'
          ? 'unsupported_schema'
          : 'parse_failed',
    }
  }
  const result = documentSchema().safeParse(parsed)
  if (!result.success) return { ok: false, reason: 'parse_failed' }
  const entries: ClientDataEntry[] = []
  for (const config of result.data.configs) {
    try {
      entries.push({
        pattern: new RegExp(config.model_pattern),
        clientData: config.client_data,
      })
    } catch {
      return { ok: false, reason: 'parse_failed' }
    }
  }
  const issuedAt = (parsed as { issued_at?: unknown }).issued_at
  return {
    ok: true,
    document: {
      version: result.data.version,
      entries,
      ...(typeof issuedAt === 'string' ? { issued_at: issuedAt } : {}),
    },
  }
}

async function defaultHostedFetch(args: {
  url: string
  sidecarUrl: string
}): Promise<HostedFetchResult> {
  const beforeRedirect = pinDownloadsRedirect(args.url)
  const noCache = {
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
  }
  try {
    const documentResponse = await axios.get<ArrayBuffer>(args.url, {
      responseType: 'arraybuffer',
      timeout: CLIENT_DATA_FETCH_TIMEOUT_MS,
      maxContentLength: CLIENT_DATA_MAX_DOCUMENT_BYTES,
      maxBodyLength: CLIENT_DATA_MAX_DOCUMENT_BYTES,
      validateStatus: () => true,
      beforeRedirect,
      headers: noCache,
    })
    const httpStatus = documentResponse.status
    if (httpStatus < 200 || httpStatus >= 300) {
      logForDebugging(`[publishedCatalog] fetch: HTTP ${httpStatus}`)
      return {
        status: 'error',
        reason: 'http_status',
        httpStatus,
      }
    }
    const documentBytes = toClientDataBytes(documentResponse.data)
    if (documentBytes.length > CLIENT_DATA_MAX_DOCUMENT_BYTES) {
      return { status: 'error', reason: 'too_large', httpStatus }
    }
    const sidecarResponse = await axios.get<ArrayBuffer>(args.sidecarUrl, {
      responseType: 'arraybuffer',
      timeout: CLIENT_DATA_FETCH_TIMEOUT_MS,
      maxContentLength: CLIENT_DATA_MAX_SIDECAR_BYTES,
      maxBodyLength: CLIENT_DATA_MAX_SIDECAR_BYTES,
      validateStatus: () => true,
      beforeRedirect,
      headers: noCache,
    })
    let sidecar: unknown
    let hasSidecar = false
    if (sidecarResponse.status >= 200 && sidecarResponse.status < 300) {
      const sidecarBytes = toClientDataBytes(sidecarResponse.data)
      if (sidecarBytes.length <= CLIENT_DATA_MAX_SIDECAR_BYTES) {
        hasSidecar = true
        sidecar = safeParseJSON(
          Buffer.from(sidecarBytes).toString('utf8'),
          false,
        )
      }
    } else {
      logForDebugging(
        `[publishedCatalog] sidecar fetch: HTTP ${sidecarResponse.status}`,
      )
    }
    logForDebugging(
      `[publishedCatalog] fetch ok: ${documentBytes.length} bytes${hasSidecar ? ', sidecar present' : ', no sidecar'}`,
    )
    return {
      status: 'ok',
      documentBytes,
      sidecar,
      hasSidecar,
      sidecarHttpStatus: sidecarResponse.status,
      httpStatus,
    }
  } catch (error) {
    const { kind, status } = classifyAxiosError(error)
    logForDebugging(
      `[publishedCatalog] fetch failed: ${kind}${status !== undefined ? ` ${status}` : ''}`,
    )
    switch (kind) {
      case 'timeout':
        return { status: 'error', reason: 'timeout' }
      case 'network':
        return { status: 'error', reason: 'network' }
      case 'auth':
      case 'http':
        if (status === undefined) {
          const code =
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            typeof error.code === 'string'
              ? error.code
              : undefined
          return {
            status: 'error',
            reason:
              code === 'ERR_FR_MAX_BODY_LENGTH_EXCEEDED' ||
              code === 'ERR_BAD_RESPONSE'
                ? 'too_large'
                : 'network',
          }
        }
        return {
          status: 'error',
          reason: 'http_status',
          httpStatus: status,
        }
      default:
        return { status: 'error', reason: 'exception' }
    }
  }
}

async function loadDocument(
  resolution: Extract<ClientDataUrlResolution, { kind: 'ok' | 'invalid_url' }>,
  runsOnAnotherMachine: boolean,
  deps: {
    getProvider: () => APIProvider
    isCatalogAllowed: (policy: string) => boolean
    fetchHosted: HostedFetchFn
  },
): Promise<
  | { document: ClientDataDocument }
  | { failure: ClientDataFailure; httpStatus?: number }
> {
  if (resolution.kind === 'invalid_url') {
    return { failure: 'invalid_url' }
  }
  if (runsOnAnotherMachine) return { failure: 'remote_session' }
  if (deps.getProvider() !== 'firstParty') {
    return { failure: 'third_party_provider' }
  }
  if (!deps.isCatalogAllowed('allow_model_catalog')) {
    return { failure: 'policy_denied' }
  }
  const { source } = resolution
  const fetched = await deps.fetchHosted({
    url: source.url,
    sidecarUrl: sidecarUrlFor(source.url),
  })
  if (fetched.status !== 'ok') {
    const { httpStatus } = fetched
    if (httpStatus === 404 || httpStatus === 410) {
      return { failure: 'not_found' }
    }
    return {
      failure: fetched.reason,
      httpStatus,
    }
  }
  if (!fetched.hasSidecar) {
    const sidecarHttpStatus = fetched.sidecarHttpStatus
    if (
      sidecarHttpStatus === undefined ||
      sidecarHttpStatus === 404 ||
      sidecarHttpStatus === 410
    ) {
      return { failure: 'unsigned' }
    }
    return sidecarHttpStatus >= 200 && sidecarHttpStatus < 300
      ? { failure: 'too_large' }
      : { failure: 'http_status', httpStatus: sidecarHttpStatus }
  }
  const verified = await verifyClientDataSignature({
    documentBytes: fetched.documentBytes,
    sidecar: fetched.sidecar,
    roots: source.roots,
    context: source.signingContext,
  })
  if (!verified.ok) return { failure: verified.reason }
  const parsed = parseClientDataDocument(fetched.documentBytes)
  if (!parsed.ok) return { failure: parsed.reason }
  const { document } = parsed
  if (
    document.version < (await getPublishedCatalogFloorVersion(source.cacheKey))
  ) {
    return { failure: 'replayed_version' }
  }
  await persistPublishedCatalogFloor(source.cacheKey, document)
  return { document }
}

/**
 * gold `xso`. Returns an Error: --client-data-url: … string to print+exit,
 * or undefined on success / unset.
 */
export async function loadClientDataUrl(
  { runsOnAnotherMachine = false }: { runsOnAnotherMachine?: boolean } = {},
  deps?: {
    getProvider?: () => APIProvider
    isCatalogAllowed?: (policy: string) => boolean
    fetchHosted?: HostedFetchFn
  },
): Promise<string | undefined> {
  try {
    const resolution = resolveClientDataUrlSource()
    if (resolution.kind === 'unset') return
    const hostState = getClientDataUrlHostState()
    const result = await loadDocument(resolution, runsOnAnotherMachine, {
      getProvider: deps?.getProvider ?? getAPIProvider,
      isCatalogAllowed: deps?.isCatalogAllowed ?? (() => true),
      fetchHosted:
        deps?.fetchHosted ??
        hostState.hostedFetchOverride ??
        defaultHostedFetch,
    })
    if ('failure' in result) {
      return formatClientDataUrlError(
        describeClientDataUrlFailure(result.failure, result.httpStatus),
      )
    }
    hostState.loadedDocument = result.document
    logForDebugging(
      `[clientDataUrl] loaded document v${result.document.version} covering ${result.document.entries.length} model pattern(s)`,
    )
    return
  } catch (error) {
    logError(error)
    return formatClientDataUrlError(describeClientDataUrlFailure('exception'))
  }
}

/** gold `Pso` — cover check after the session model is resolved. */
export function coverLoadedClientDataDocument(
  model: string = sessionModel(),
): string | undefined {
  const loadedDocument = getEffectiveLoadedClientDataDocument()
  if (loadedDocument === undefined) return
  const detail = coverClientDataDocument(loadedDocument, model)
  return detail === undefined ? undefined : formatClientDataUrlError(detail)
}
