import { isAbsolute, join, relative, resolve, sep } from 'path'

export type CombinedPublishFileEntry = {
  path: string
  localPath: string
  contentType?: string
}

export type CombinedPublishFilesPlan =
  | {
      ok: true
      indexFilePath: string | undefined
      auxiliaryWrites: CombinedPublishFileEntry[]
      deletions: string[]
    }
  | {
      ok: false
      error: string
    }

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

export function normalizeArtifactPublishedPath(raw: string): string {
  return raw.normalize('NFC').replace(/^\.\//, '')
}

export function validateArtifactPublishedPath(
  rawPath: string,
  rootDir?: string,
): { ok: true; pubPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, error: 'files entry has an empty published path' }
  }
  if (
    trimmed.includes('\0') ||
    WINDOWS_DRIVE_PREFIX_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)
  ) {
    return {
      ok: false,
      error: `Invalid published path "${rawPath}": must be a relative path without NUL bytes, Windows drive prefix, leading "/", backslashes, or ".." segments.`,
    }
  }
  const pubPath = normalizeArtifactPublishedPath(trimmed)
  if (
    !pubPath ||
    pubPath.includes('\0') ||
    WINDOWS_DRIVE_PREFIX_RE.test(pubPath) ||
    pubPath.startsWith('/') ||
    pubPath.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(pubPath)
  ) {
    return {
      ok: false,
      error: `Invalid published path "${rawPath}": must be a relative path without NUL bytes, Windows drive prefix, leading "/", backslashes, or ".." segments.`,
    }
  }
  if (rootDir !== undefined) {
    const resolvedRoot = resolve(rootDir)
    const resolvedCandidate = resolve(resolvedRoot, pubPath)
    const rel = relative(resolvedRoot, resolvedCandidate)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      return {
        ok: false,
        error: `Invalid published path "${rawPath}": resolves outside root directory.`,
      }
    }
  }
  return { ok: true, pubPath }
}

/**
 * Official 2.1.339 (#32): normalize combined `edits` + `files` / `root` publish
 * inputs. Supports both array form (`Array<{ path, file_path?, contentType? }>`)
 * and `Record<string, unknown>` map form (including `null` deletion entries),
 * validates `null` deletions against new vs existing artifacts, and rejects
 * combining inline `edits` with deleting the edited target page.
 */
export function resolveCombinedPublishFiles(opts: {
  filePath?: string
  files?:
    | Array<{
        path: string
        contentType?: string
        file_path?: string | null
      }>
    | Record<string, unknown>
  root?: string
  targetPath: string
  isExistingArtifact: boolean
  hasEdits: boolean
}): CombinedPublishFilesPlan {
  const rootDir =
    typeof opts.root === 'string' && opts.root.trim() !== ''
      ? opts.root
      : undefined
  const validatedTarget = validateArtifactPublishedPath(
    opts.targetPath,
    rootDir,
  )
  if (!validatedTarget.ok) {
    return validatedTarget
  }
  const normalizedTarget = validatedTarget.pubPath
  let indexFilePath =
    typeof opts.filePath === 'string' && opts.filePath !== ''
      ? opts.filePath
      : undefined
  const auxiliaryWrites: CombinedPublishFileEntry[] = []
  const deletions: string[] = []

  const resolveLocalPath = (
    publishedPath: string,
    explicitLocal?: string,
  ): string | undefined => {
    if (typeof explicitLocal === 'string' && explicitLocal.trim() !== '') {
      if (
        rootDir !== undefined &&
        !explicitLocal.startsWith('/') &&
        !WINDOWS_DRIVE_PREFIX_RE.test(explicitLocal)
      ) {
        return join(rootDir, explicitLocal)
      }
      return explicitLocal
    }
    if (rootDir !== undefined) {
      return join(rootDir, publishedPath)
    }
    return undefined
  }

  const recordEntry = (
    rawPath: string,
    value: unknown,
  ): { ok: true } | { ok: false; error: string } => {
    const validatedPath = validateArtifactPublishedPath(rawPath, rootDir)
    if (!validatedPath.ok) {
      return validatedPath
    }
    const pubPath = validatedPath.pubPath
    if (value === null) {
      if (!opts.isExistingArtifact) {
        return {
          ok: false,
          error: `Cannot delete "${pubPath}" with null when publishing a new artifact; null file deletions are only valid when updating an existing artifact.`,
        }
      }
      if (opts.hasEdits && pubPath === normalizedTarget) {
        return {
          ok: false,
          error: `Cannot combine inline edits with deleting "${pubPath}".`,
        }
      }
      deletions.push(pubPath)
      return { ok: true }
    }
    let explicitFilePath: string | undefined
    let contentType: string | undefined
    if (typeof value === 'string') {
      explicitFilePath = value
    } else if (value !== null && typeof value === 'object') {
      const rec = value as Record<string, unknown>
      if (rec.file_path === null) {
        return recordEntry(rawPath, null)
      }
      if (typeof rec.file_path === 'string') {
        explicitFilePath = rec.file_path
      }
      if (typeof rec.contentType === 'string') {
        contentType = rec.contentType
      }
    } else if (value !== undefined) {
      return {
        ok: false,
        error: `Invalid files entry for "${pubPath}": expected a local file path, object, or null.`,
      }
    }
    const resolvedLocal = resolveLocalPath(pubPath, explicitFilePath)
    if (!resolvedLocal) {
      return {
        ok: false,
        error: `files entry "${pubPath}" requires file_path or root to locate the local file.`,
      }
    }
    if (pubPath === normalizedTarget) {
      indexFilePath ??= resolvedLocal
    } else {
      auxiliaryWrites.push({
        path: pubPath,
        localPath: resolvedLocal,
        ...(contentType !== undefined ? { contentType } : {}),
      })
    }
    return { ok: true }
  }

  if (Array.isArray(opts.files)) {
    for (const item of opts.files) {
      const res = recordEntry(item.path, item)
      if (!res.ok) return res
    }
  } else if (
    opts.files !== undefined &&
    opts.files !== null &&
    typeof opts.files === 'object'
  ) {
    for (const [pubPath, val] of Object.entries(opts.files)) {
      const res = recordEntry(pubPath, val)
      if (!res.ok) return res
    }
  }

  if (indexFilePath === undefined && rootDir !== undefined) {
    indexFilePath = join(rootDir, normalizedTarget)
  }

  return {
    ok: true,
    indexFilePath,
    auxiliaryWrites,
    deletions,
  }
}

const DEFAULT_MAX_ASSET_LIST_PAGES = 100

/**
 * Paginate through `listArtifactAssets` (bounded loop) and build a `sha256 -> id[]`
 * index while propagating `{ kind: 'error' }` failures instead of swallowing them.
 */
export async function collectArtifactAssetsBySha256(opts: {
  slug: string
  signal?: AbortSignal
  listAssets: (input: {
    slug: string
    after?: string
    signal?: AbortSignal
  }) => Promise<
    | {
        kind: 'ok'
        assets: ReadonlyArray<{ id: string; sha256?: string }>
        next?: string
      }
    | { kind: 'error'; message: string }
  >
  maxPages?: number
}): Promise<
  | { kind: 'ok'; bySha256: Map<string, string[]> }
  | { kind: 'error'; message: string }
> {
  const bySha256 = new Map<string, string[]>()
  const maxPages = Math.max(1, opts.maxPages ?? DEFAULT_MAX_ASSET_LIST_PAGES)
  const seenCursors = new Set<string>()
  let after: string | undefined

  for (let page = 0; page < maxPages; page++) {
    const listed = await opts.listAssets({
      slug: opts.slug,
      ...(after !== undefined ? { after } : {}),
      signal: opts.signal,
    })
    if (listed.kind === 'error') {
      return { kind: 'error', message: listed.message }
    }
    for (const asset of listed.assets) {
      if (asset.sha256) {
        const ids = bySha256.get(asset.sha256) ?? []
        if (!ids.includes(asset.id)) {
          ids.push(asset.id)
          bySha256.set(asset.sha256, ids)
        }
      }
    }
    if (!listed.next || seenCursors.has(listed.next)) {
      break
    }
    seenCursors.add(listed.next)
    after = listed.next
  }

  return { kind: 'ok', bySha256 }
}
