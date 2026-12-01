import { stripVTControlCharacters } from 'util'
import {
  getBootstrapSessionHost,
  hasActiveSessionAls,
  HostSlot,
  ofDefaultHost,
} from './sessionHost.js'

export type ClientDataFailure =
  | 'invalid_url'
  | 'remote_session'
  | 'third_party_provider'
  | 'policy_denied'
  | 'not_found'
  | 'http_status'
  | 'timeout'
  | 'network'
  | 'read_failed'
  | 'too_large'
  | 'unsigned'
  | 'sidecar_invalid'
  | 'bad_signature'
  | 'parse_failed'
  | 'unknown_key'
  | 'key_unusable'
  | 'unsupported_schema'
  | 'replayed_version'
  | 'exception'

export type ClientDataEntry = {
  pattern: RegExp
  clientData: Record<string, unknown>
}

export type ClientDataDocument = {
  version: number
  entries: ClientDataEntry[]
  /** gold cet `r.issued_at` — optional on the signed JSON. */
  issued_at?: string
}

export type HostedFetchResult =
  | {
      status: 'ok'
      documentBytes: Uint8Array
      sidecar: unknown
      hasSidecar: boolean
      sidecarHttpStatus: number | undefined
      httpStatus: number | undefined
    }
  | {
      status: 'error'
      reason: ClientDataFailure
      httpStatus?: number
    }

export type HostedFetchFn = (args: {
  url: string
  sidecarUrl: string
}) => Promise<HostedFetchResult>

export type PublishedCatalogFloorMark = {
  version: number
  issuedAt: string
  recordedAt: number
}

export type ClientDataUrlHostState = {
  /** `undefined` = inherit process-default host; `null` = explicitly cleared in isolated host */
  loadedDocument: ClientDataDocument | null | undefined
  hostedFetchOverride: HostedFetchFn | undefined
  publishedCatalogFloorMarks: Map<string, PublishedCatalogFloorMark>
  publishedCatalogFloorRead: Promise<void> | undefined
}

const clientDataUrlHostSlot = new HostSlot<ClientDataUrlHostState>(() => ({
  loadedDocument: undefined,
  hostedFetchOverride: undefined,
  publishedCatalogFloorMarks: new Map(),
  publishedCatalogFloorRead: undefined,
}))

export function getClientDataUrlHostState(): ClientDataUrlHostState {
  return clientDataUrlHostSlot.of(getBootstrapSessionHost())
}

export function getEffectiveLoadedClientDataDocument():
  | ClientDataDocument
  | undefined {
  const local = clientDataUrlHostSlot.peek(getBootstrapSessionHost())
  if (local !== undefined && local.loadedDocument !== undefined) {
    return local.loadedDocument ?? undefined
  }
  return ofDefaultHost(clientDataUrlHostSlot).loadedDocument ?? undefined
}

export function resetClientDataUrlStateForTests(): void {
  const hostState = getClientDataUrlHostState()
  hostState.loadedDocument = hasActiveSessionAls() ? null : undefined
  hostState.hostedFetchOverride = undefined
  hostState.publishedCatalogFloorMarks.clear()
  hostState.publishedCatalogFloorRead = undefined
}

export function setClientDataHostedFetchForTests(
  fetchFn: HostedFetchFn | undefined,
): void {
  getClientDataUrlHostState().hostedFetchOverride = fetchFn
}

export function getLoadedClientDataDocument(): ClientDataDocument | undefined {
  return getEffectiveLoadedClientDataDocument()
}

export function setLoadedClientDataDocumentForTests(
  document: ClientDataDocument | undefined,
): void {
  getClientDataUrlHostState().loadedDocument =
    document ?? (hasActiveSessionAls() ? null : undefined)
}

export function setClientDataVersionFloorForTests(
  cacheKey: string,
  version: number,
): void {
  getClientDataUrlHostState().publishedCatalogFloorMarks.set(cacheKey, {
    version,
    issuedAt: '',
    recordedAt: 0,
  })
}

const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu

function sanitizeClientDataText(value: string): string {
  // gold `An` @175826587: replace Cc/Cf/LS/PS with space
  return stripVTControlCharacters(value).replace(CONTROL_OR_FORMAT_RE, ' ')
}

export function clientDataForModel(
  document: ClientDataDocument,
  model: string,
): Record<string, unknown> | null {
  return (
    document.entries.find(entry => entry.pattern.test(model))?.clientData ??
    null
  )
}

function coveredPatternsLabel(document: ClientDataDocument): string {
  return sanitizeClientDataText(
    document.entries.map(entry => entry.pattern.source).join(', '),
  )
}

export function sessionModel(): string {
  const { getMainLoopModel } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./model/model.js') as typeof import('./model/model.js')
  return getMainLoopModel()
}

export function coverClientDataDocument(
  document: ClientDataDocument,
  model: string,
): string | undefined {
  if (clientDataForModel(document, model) !== null) return
  const patterns = coveredPatternsLabel(document)
  if (patterns === '') {
    return 'the document covers no models; it has been switched off'
  }
  return `the document covers models matching ${patterns}, and this session runs ${sanitizeClientDataText(model)}; pass the matching --model`
}

/**
 * gold `Iso` @190505174 — merge signed document client_data for this model
 * over bootstrap/settings client_data. Returns `base` unchanged when the
 * document is missing or does not cover the model.
 */
export function mergeLoadedClientDataInto(
  base: Record<string, unknown> | null | undefined,
  model: string = sessionModel(),
): Record<string, unknown> | null | undefined {
  const loadedDocument = getEffectiveLoadedClientDataDocument()
  if (loadedDocument === undefined) return base
  const extra = clientDataForModel(loadedDocument, model)
  if (extra === null) return base
  return { ...(base ?? {}), ...extra }
}

/** gold `t$r` after QFr — bootstrap cache merged with Iso document. */
export function readMergedClientData(
  model: string = sessionModel(),
): Record<string, unknown> | null | undefined {
  let base: Record<string, unknown> | null | undefined
  try {
    const { getGlobalConfig } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./config.js') as typeof import('./config.js')
    const cache = getGlobalConfig().clientDataCache
    base =
      cache && typeof cache === 'object'
        ? (cache as Record<string, unknown>)
        : cache
  } catch {
    base = null
  }
  return mergeLoadedClientDataInto(base, model)
}

/**
 * gold `Hso` @190505288 — `/status` "Client data" value, or undefined
 * when no document is loaded.
 */
export function describeLoadedClientDataStatus(
  model: string = sessionModel(),
): string | undefined {
  const loadedDocument = getEffectiveLoadedClientDataDocument()
  if (loadedDocument === undefined) return
  return clientDataForModel(loadedDocument, model) !== null
    ? `applied to ${sanitizeClientDataText(model)} (document v${loadedDocument.version})`
    : `loaded, not applied to ${sanitizeClientDataText(model)}: it covers models matching ${coveredPatternsLabel(loadedDocument)}`
}
