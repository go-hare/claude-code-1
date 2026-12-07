/**
 * Official 2.1.336 (#148) `Yn` / `xn` / `In` (`chunk-s60hwyz7.js@59400`):
 * Non-blocking batched document-to-file saver for `read_db` with `out_dir`,
 * yielding to the event loop between batches so saving hundreds of database
 * documents never freezes the CLI.
 */
import { join } from 'path'

export const READ_DB_DASH_COLLECTION_RE = /(?:^|\/)-/

export const READ_DB_DASH_COLLECTION_ERROR =
  'read_db does not save this collection under out_dir: a part of its path starts with "-", and shell commands would read a folder with that name as an option. Read it without out_dir.'

const DEFAULT_YIELD_BATCH_SIZE = 16

export function hasLeadingDashCollectionSegment(
  collectionPath: string | undefined,
): boolean {
  if (!collectionPath) return false
  return READ_DB_DASH_COLLECTION_RE.test(collectionPath)
}

/**
 * Official `Yn(outDir, docId)`: encode a document ID into a safe `<id>.json`
 * path under `outDir`, escaping leading `-` (`%2D`) and `+` (`%2B`) so shell
 * commands never misread filenames as options.
 */
export function encodeReadDbDocPath(outDir: string, docId: string): string {
  const safe = encodeURIComponent(docId)
    .replace(/^-/, '%2D')
    .replace(/^\+/, '%2B')
  return join(outDir, `${safe}.json`)
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    setImmediate(resolve)
  })
}

export type SaveReadDbDocItem = {
  id: string
  content: string
}

export type SaveReadDbDocsResult = {
  savedFiles: string[]
  skippedFiles: Array<{ filePath: string; reason: string }>
  yields: number
}

/**
 * Save a batch of `read_db` documents asynchronously under `outDir`, yielding
 * to the event loop every `yieldEvery` writes (default 16) so saving hundreds
 * of documents never blocks rendering or input handling.
 */
export async function saveReadDbDocumentsToOutDir(opts: {
  outDir: string
  docs: readonly SaveReadDbDocItem[]
  writeOne: (
    outDir: string,
    fileName: string,
    content: string,
  ) => Promise<
    | { status: 'written'; filePath: string }
    | {
        status: 'skipped' | 'skipped_existing_unmarked'
        filePath: string
        reason: string
      }
  >
  yieldEvery?: number
  signal?: AbortSignal
}): Promise<SaveReadDbDocsResult> {
  const yieldEvery = Math.max(1, opts.yieldEvery ?? DEFAULT_YIELD_BATCH_SIZE)
  const savedFiles: string[] = []
  const skippedFiles: Array<{ filePath: string; reason: string }> = []
  let yields = 0

  for (let i = 0; i < opts.docs.length; i++) {
    if (opts.signal?.aborted) break
    const doc = opts.docs[i]!
    const encoded = encodeURIComponent(doc.id)
      .replace(/^-/, '%2D')
      .replace(/^\+/, '%2B')
    const res = await opts.writeOne(opts.outDir, `${encoded}.json`, doc.content)
    if (res.status === 'written') {
      savedFiles.push(res.filePath)
    } else {
      skippedFiles.push({ filePath: res.filePath, reason: res.reason })
    }
    if ((i + 1) % yieldEvery === 0 && i + 1 < opts.docs.length) {
      yields++
      await yieldToEventLoop()
    }
  }

  return { savedFiles, skippedFiles, yields }
}
