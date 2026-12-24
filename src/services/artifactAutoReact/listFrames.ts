/**
 * densable Fgl — list frames (2.1.239).
 * GET `/api/frame/frames?limit=…` via DL.get (o$i / boot family).
 */
import { artifactViewerUrlFor } from '../../utils/artifactUrl.js'
import { DL } from './frameDl.js'
import { frameControlPlaneHeaders } from './mint.js'

/** densable D1w / uem default list limit. */
export const ARTIFACT_LIST_DEFAULT_LIMIT = 50

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

export type ListedArtifactRow = {
  title: string
  url: string
  updatedAt?: string
  lastViewedAt?: string
  rel?: string
}

export type ListFramesResult =
  | {
      err: null
      rows: ListedArtifactRow[]
      truncated?: boolean
      search?: { text?: string; foreign?: true }
    }
  | { err: string; reason: string }

/**
 * Official 2.1.347 (#523): split `search` into non-empty words and keep rows
 * whose `title` contains every word (case-insensitive).
 */
export function filterArtifactsByTitleSearch(
  rows: readonly ListedArtifactRow[],
  search: string,
): ListedArtifactRow[] {
  const words = search
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 0)
  if (words.length === 0) return [...rows]
  return rows.filter(row => {
    const titleLower = row.title.toLowerCase()
    return words.every(word => titleLower.includes(word))
  })
}

/**
 * densable Fgl portable — scope tip defaults to mine (or 'all' when searching).
 */
export async function listArtifactFrames(input: {
  limit?: number
  scope?: 'mine' | 'shared' | 'all'
  search?: string
  pageToken?: string
  signal?: AbortSignal
}): Promise<ListFramesResult> {
  const limit = Math.min(
    Math.max(1, input.limit ?? ARTIFACT_LIST_DEFAULT_LIMIT),
    200,
  )
  const trimmedSearch = input.search?.trim() || undefined
  const effectiveScope = input.scope ?? (trimmedSearch ? 'all' : 'mine')
  try {
    const params = new URLSearchParams()
    params.set('rel', effectiveScope === 'mine' ? 'shared' : effectiveScope)
    params.set('limit', String(limit))
    if (trimmedSearch) {
      params.set('search', trimmedSearch)
    }
    if (input.pageToken) {
      params.set('page_token', input.pageToken)
    }
    const res = await DL.get(`/api/frame/frames?${params.toString()}`, {
      signal: input.signal,
      timeoutMs: 15_000,
      headers: frameControlPlaneHeaders(),
    })
    if (!res.ok) {
      return {
        err:
          res.reason === 'no-auth'
            ? 'artifact listing unavailable: no-auth'
            : `artifact listing failed (${res.reason})`,
        reason: res.reason === 'no-auth' ? 'not_ok' : 'request_error',
      }
    }
    if (!res.fromFrame || res.status < 200 || res.status >= 300) {
      return {
        err: `artifact listing failed (HTTP ${res.status})`,
        reason: res.status >= 500 ? 'http_5xx' : 'http_4xx',
      }
    }
    const data = (res.data ?? {}) as {
      frames?: unknown
      artifacts?: unknown
      truncated?: unknown
    }
    const raw = Array.isArray(data.frames)
      ? data.frames
      : Array.isArray(data.artifacts)
        ? data.artifacts
        : []
    const rows: ListedArtifactRow[] = []
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const slug = typeof r.slug === 'string' ? r.slug : undefined
      const title =
        typeof r.title === 'string'
          ? r.title
          : typeof r.name === 'string'
            ? r.name
            : (slug ?? 'untitled')
      const urlField =
        typeof r.url === 'string'
          ? r.url
          : slug
            ? artifactViewerUrlFor({ slug, env: 'prod' })
            : undefined
      if (!urlField) continue
      const rawLastViewed =
        typeof r.last_viewed_at === 'string'
          ? r.last_viewed_at
          : typeof r.lastViewedAt === 'string'
            ? r.lastViewedAt
            : undefined
      const lastViewedAt =
        rawLastViewed && ISO_DATE_RE.test(rawLastViewed)
          ? rawLastViewed
          : undefined
      rows.push({
        title,
        url: urlField,
        ...(typeof r.updatedAt === 'string'
          ? { updatedAt: r.updatedAt }
          : typeof r.updated_at === 'string'
            ? { updatedAt: r.updated_at }
            : {}),
        ...(lastViewedAt !== undefined ? { lastViewedAt } : {}),
        ...(typeof r.rel === 'string' ? { rel: r.rel } : {}),
      })
    }
    const filteredRows = trimmedSearch
      ? filterArtifactsByTitleSearch(rows, trimmedSearch)
      : rows
    return {
      err: null,
      rows: filteredRows,
      ...(data.truncated === true ? { truncated: true } : {}),
      ...(trimmedSearch ? { search: { text: trimmedSearch } } : {}),
    }
  } catch {
    if (input.signal?.aborted) {
      return { err: 'artifact listing failed: aborted', reason: 'aborted' }
    }
    return {
      err: 'artifact listing failed: network error',
      reason: 'request_error',
    }
  }
}
