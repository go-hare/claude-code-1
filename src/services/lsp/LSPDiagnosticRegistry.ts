import { randomUUID } from 'crypto'
import { fileURLToPath } from 'url'
import { LRUCache } from 'lru-cache'
import { logForDebugging } from '../../utils/debug.js'
import { toError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import {
  getBootstrapSession,
  RootSessionSlot,
} from '../../utils/sessionHost.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { DiagnosticFile } from '../diagnosticTracking.js'

/**
 * Pending LSP diagnostic notification
 */
export type PendingLSPDiagnostic = {
  /** Server that sent the diagnostic */
  serverName: string
  /** Diagnostic files */
  files: DiagnosticFile[]
  /** When diagnostic was received */
  timestamp: number
  /** Whether attachment was already sent to conversation */
  attachmentSent: boolean
}

/**
 * LSP Diagnostic Registry
 *
 * Stores LSP diagnostics received asynchronously from LSP servers via
 * textDocument/publishDiagnostics notifications. Follows the same pattern
 * as AsyncHookRegistry for consistent async attachment delivery.
 *
 * Pattern:
 * 1. LSP server sends publishDiagnostics notification
 * 2. registerPendingLSPDiagnostic() stores diagnostic
 * 3. checkForLSPDiagnostics() retrieves pending diagnostics
 * 4. getLSPDiagnosticAttachments() converts to Attachment[]
 * 5. getAttachments() delivers to conversation automatically
 *
 * Similar to AsyncHookRegistry but simpler since diagnostics arrive
 * synchronously (no need to accumulate output over time).
 */

// Volume limiting constants
const MAX_DIAGNOSTICS_PER_FILE = 10
const MAX_TOTAL_DIAGNOSTICS = 30

// Max files to track for deduplication - prevents unbounded memory growth
const MAX_DELIVERED_FILES = 500

type FirstPendingEntry = {
  file: DiagnosticFile
  publishers: Set<string>
}

type LspDiagnosticSessionState = {
  pendingDiagnostics: Map<string, PendingLSPDiagnostic>
  // Gold 334 UZn.firstPending (#240): coalesce repeated publishDiagnostics for
  // the same file URI while idle or during long commands so pending memory
  // stays bounded and the next turn does not freeze deduplicating thousands of
  // duplicate entries.
  firstPending: Map<string, FirstPendingEntry>
  // Cross-turn deduplication: tracks diagnostics that have been delivered
  // Maps file URI to a set of diagnostic keys (hash of message+severity+range)
  // Using LRUCache to prevent unbounded growth in long sessions
  deliveredDiagnostics: LRUCache<string, Set<string>>
}

const lspDiagnosticStateSlot = new RootSessionSlot<LspDiagnosticSessionState>(
  () => ({
    pendingDiagnostics: new Map<string, PendingLSPDiagnostic>(),
    firstPending: new Map<string, FirstPendingEntry>(),
    deliveredDiagnostics: new LRUCache<string, Set<string>>({
      max: MAX_DELIVERED_FILES,
    }),
  }),
)

function getLspDiagnosticState(): LspDiagnosticSessionState {
  return lspDiagnosticStateSlot.of(getBootstrapSession())
}

/**
 * Register LSP diagnostics received from a server.
 * These will be delivered as attachments in the next query.
 *
 * @param serverName - Name of LSP server that sent diagnostics
 * @param files - Diagnostic files to deliver
 */
export function registerPendingLSPDiagnostic({
  serverName,
  plugin,
  files,
}: {
  serverName: string
  plugin?: string
  files: DiagnosticFile[]
}): void {
  // Use UUID for guaranteed uniqueness (handles rapid registrations)
  const diagnosticId = randomUUID()

  logForDebugging(
    `LSP Diagnostics: Registering ${files.length} diagnostic file(s) from ${serverName} (ID: ${diagnosticId})`,
  )

  const { pendingDiagnostics, firstPending, deliveredDiagnostics } =
    getLspDiagnosticState()
  const publisherKey = jsonStringify([serverName, plugin])
  const keptFiles = files.flatMap(file => {
    const existing = firstPending.get(file.uri)
    if (!existing) {
      const copy: DiagnosticFile = {
        ...file,
        diagnostics: [...file.diagnostics],
      }
      firstPending.set(file.uri, {
        file: copy,
        publishers: new Set([publisherKey]),
      })
      return [copy]
    }
    try {
      existing.file.diagnostics =
        deliverableFiles([existing.file, file], deliveredDiagnostics, 'peek')[0]
          ?.diagnostics ?? []
    } catch {
      return [file]
    }
    if (existing.publishers.has(publisherKey)) {
      return []
    }
    existing.publishers.add(publisherKey)
    return [{ uri: file.uri, diagnostics: [] }]
  })

  if (keptFiles.length > 0 || files.length === 0) {
    pendingDiagnostics.set(diagnosticId, {
      serverName,
      files: keptFiles,
      timestamp: Date.now(),
      attachmentSent: false,
    })
  }
}

/**
 * Maps severity string to numeric value for sorting.
 * Error=1, Warning=2, Info=3, Hint=4
 */
function severityToNumber(severity: string | undefined): number {
  switch (severity) {
    case 'Error':
      return 1
    case 'Warning':
      return 2
    case 'Info':
      return 3
    case 'Hint':
      return 4
    default:
      return 4
  }
}

/**
 * Creates a unique key for a diagnostic based on its content.
 * Used for both within-batch and cross-turn deduplication.
 */
function createDiagnosticKey(diag: {
  message: string
  severity?: string
  range?: unknown
  source?: string
  code?: unknown
}): string {
  return jsonStringify({
    message: diag.message,
    severity: diag.severity,
    range: diag.range,
    source: diag.source || null,
    code: diag.code || null,
  })
}

/**
 * Deduplicates and caps diagnostics by file URI and diagnostic content.
 * Matches gold 334 `UZn.deliverableFiles(files, cacheMethod)`.
 */
function deliverableFiles(
  allFiles: DiagnosticFile[],
  deliveredDiagnostics: LRUCache<string, Set<string>>,
  cacheMethod: 'get' | 'peek',
): DiagnosticFile[] {
  const byUri = new Map<
    string,
    {
      published: DiagnosticFile[]
      previouslyDelivered: Set<string> | undefined
    }
  >()
  for (const file of allFiles) {
    const existing = byUri.get(file.uri)
    if (existing) {
      existing.published.push(file)
    } else {
      byUri.set(file.uri, {
        published: [file],
        previouslyDelivered: deliveredDiagnostics[cacheMethod](file.uri),
      })
    }
  }

  const dedupedFiles: DiagnosticFile[] = []
  let remainingTotal = MAX_TOTAL_DIAGNOSTICS
  for (const [uri, { published, previouslyDelivered }] of byUri) {
    if (remainingTotal === 0) break
    const seen = new Set<string>()
    const kept: DiagnosticFile['diagnostics'] = []
    const sorted = published
      .flatMap(f => f.diagnostics)
      .sort(
        (a, b) => severityToNumber(a.severity) - severityToNumber(b.severity),
      )
    for (const diag of sorted) {
      if (kept.length === MAX_DIAGNOSTICS_PER_FILE || remainingTotal === 0) {
        break
      }
      try {
        const key = createDiagnosticKey(diag)
        if (seen.has(key) || previouslyDelivered?.has(key)) {
          continue
        }
        seen.add(key)
      } catch (error: unknown) {
        const err = toError(error)
        const truncatedMessage =
          diag.message?.substring(0, 100) || '<no message>'
        logError(
          new Error(
            `Failed to deduplicate diagnostic in ${uri}: ${err.message}. ` +
              `Diagnostic message: ${truncatedMessage}`,
          ),
        )
      }
      kept.push(diag)
      remainingTotal--
    }
    if (kept.length > 0) {
      dedupedFiles.push({ uri, diagnostics: kept })
    }
  }

  return dedupedFiles
}

/**
 * Get all pending LSP diagnostics that haven't been delivered yet.
 * Deduplicates diagnostics to prevent sending the same diagnostic multiple times.
 * Marks diagnostics as sent to prevent duplicate delivery.
 *
 * @returns Array of pending diagnostics ready for delivery (deduplicated)
 */
export function checkForLSPDiagnostics(): Array<{
  serverName: string
  files: DiagnosticFile[]
}> {
  const { pendingDiagnostics, firstPending, deliveredDiagnostics } =
    getLspDiagnosticState()
  logForDebugging(
    `LSP Diagnostics: Checking registry - ${pendingDiagnostics.size} pending`,
  )

  // Collect all diagnostic files from all pending notifications
  const allFiles: DiagnosticFile[] = []
  const serverNames = new Set<string>()
  const diagnosticsToMark: PendingLSPDiagnostic[] = []

  for (const diagnostic of pendingDiagnostics.values()) {
    if (!diagnostic.attachmentSent) {
      allFiles.push(...diagnostic.files)
      serverNames.add(diagnostic.serverName)
      diagnosticsToMark.push(diagnostic)
    }
  }

  if (allFiles.length === 0) {
    return []
  }

  // Deduplicate diagnostics across all files
  let dedupedFiles: DiagnosticFile[]
  try {
    dedupedFiles = deliverableFiles(allFiles, deliveredDiagnostics, 'get')
  } catch (error: unknown) {
    const err = toError(error)
    logError(new Error(`Failed to deduplicate LSP diagnostics: ${err.message}`))
    // Fall back to undedup'd files to avoid losing diagnostics
    dedupedFiles = allFiles
  }

  // Only mark as sent AFTER successful deduplication, then clear pending maps.
  for (const diagnostic of diagnosticsToMark) {
    diagnostic.attachmentSent = true
  }
  pendingDiagnostics.clear()
  firstPending.clear()

  const originalCount = allFiles.reduce(
    (sum, f) => sum + f.diagnostics.length,
    0,
  )
  const dedupedCount = dedupedFiles.reduce(
    (sum, f) => sum + f.diagnostics.length,
    0,
  )

  if (originalCount > dedupedCount) {
    logForDebugging(
      `LSP Diagnostics: Deduplication removed ${originalCount - dedupedCount} duplicate diagnostic(s)`,
    )
  }

  // Apply volume limiting: cap per file and total
  let totalDiagnostics = 0
  let truncatedCount = 0
  for (const file of dedupedFiles) {
    // Sort by severity (Error=1 < Warning=2 < Info=3 < Hint=4) to prioritize errors
    file.diagnostics.sort(
      (a, b) => severityToNumber(a.severity) - severityToNumber(b.severity),
    )

    // Cap per file
    if (file.diagnostics.length > MAX_DIAGNOSTICS_PER_FILE) {
      truncatedCount += file.diagnostics.length - MAX_DIAGNOSTICS_PER_FILE
      file.diagnostics = file.diagnostics.slice(0, MAX_DIAGNOSTICS_PER_FILE)
    }

    // Cap total
    const remainingCapacity = MAX_TOTAL_DIAGNOSTICS - totalDiagnostics
    if (file.diagnostics.length > remainingCapacity) {
      truncatedCount += file.diagnostics.length - remainingCapacity
      file.diagnostics = file.diagnostics.slice(0, remainingCapacity)
    }

    totalDiagnostics += file.diagnostics.length
  }

  // Filter out files that ended up with no diagnostics after limiting
  dedupedFiles = dedupedFiles.filter(f => f.diagnostics.length > 0)

  if (truncatedCount > 0) {
    logForDebugging(
      `LSP Diagnostics: Volume limiting removed ${truncatedCount} diagnostic(s) (max ${MAX_DIAGNOSTICS_PER_FILE}/file, ${MAX_TOTAL_DIAGNOSTICS} total)`,
    )
  }

  // Track delivered diagnostics for cross-turn deduplication
  for (const file of dedupedFiles) {
    if (!deliveredDiagnostics.has(file.uri)) {
      deliveredDiagnostics.set(file.uri, new Set())
    }
    const delivered = deliveredDiagnostics.get(file.uri)!
    for (const diag of file.diagnostics) {
      try {
        delivered.add(createDiagnosticKey(diag))
      } catch (error: unknown) {
        // Log but continue - failure to track shouldn't prevent delivery
        const err = toError(error)
        const truncatedMessage =
          diag.message?.substring(0, 100) || '<no message>'
        logError(
          new Error(
            `Failed to track delivered diagnostic in ${file.uri}: ${err.message}. ` +
              `Diagnostic message: ${truncatedMessage}`,
          ),
        )
      }
    }
  }

  const finalCount = dedupedFiles.reduce(
    (sum, f) => sum + f.diagnostics.length,
    0,
  )

  // Return empty if no diagnostics to deliver (all filtered by deduplication)
  if (finalCount === 0) {
    logForDebugging(
      `LSP Diagnostics: No new diagnostics to deliver (all filtered by deduplication)`,
    )
    return []
  }

  logForDebugging(
    `LSP Diagnostics: Delivering ${dedupedFiles.length} file(s) with ${finalCount} diagnostic(s) from ${serverNames.size} server(s)`,
  )

  // Return single result with all deduplicated diagnostics
  return [
    {
      serverName: Array.from(serverNames).join(', '),
      files: dedupedFiles,
    },
  ]
}

/**
 * Clear all pending diagnostics.
 * Used during cleanup/shutdown or for testing.
 * Note: Does NOT clear deliveredDiagnostics - that's for cross-turn deduplication
 * and should only be cleared when files are edited or on session reset.
 */
export function clearAllLSPDiagnostics(): void {
  const { pendingDiagnostics, firstPending } = getLspDiagnosticState()
  logForDebugging(
    `LSP Diagnostics: Clearing ${pendingDiagnostics.size} pending diagnostic(s)`,
  )
  pendingDiagnostics.clear()
  firstPending.clear()
}

/**
 * Reset all diagnostic state including cross-turn tracking.
 * Used on session reset or for testing.
 */
export function resetAllLSPDiagnosticState(): void {
  const { pendingDiagnostics, firstPending, deliveredDiagnostics } =
    getLspDiagnosticState()
  logForDebugging(
    `LSP Diagnostics: Resetting all state (${pendingDiagnostics.size} pending, ${deliveredDiagnostics.size} files tracked)`,
  )
  pendingDiagnostics.clear()
  firstPending.clear()
  deliveredDiagnostics.clear()
}

function normalizeDiagnosticFileUri(fileUri: string): string {
  if (!fileUri.startsWith('file://')) return fileUri
  try {
    return fileURLToPath(fileUri)
  } catch {
    return fileUri
  }
}

/**
 * Clear pending diagnostics referencing a specific file URI (#240, gold `qZn`).
 */
export function clearPendingDiagnosticsForFile(fileUri: string): void {
  const normalized = normalizeDiagnosticFileUri(fileUri)
  const { pendingDiagnostics, firstPending } = getLspDiagnosticState()
  firstPending.delete(fileUri)
  if (normalized !== fileUri) {
    firstPending.delete(normalized)
  }
  let purged = 0
  for (const [id, entry] of pendingDiagnostics) {
    const remaining = entry.files.filter(f => {
      if (f.uri === fileUri || f.uri === normalized) return false
      return normalizeDiagnosticFileUri(f.uri) !== normalized
    })
    if (remaining.length === entry.files.length) continue
    if (remaining.length === 0) {
      pendingDiagnostics.delete(id)
    } else {
      entry.files = remaining
    }
    purged++
  }
  if (purged > 0) {
    logForDebugging(
      `LSP Diagnostics: Purged ${purged} pending entry(ies) referencing ${normalized}`,
    )
  }
}

/**
 * Returns the number of pending diagnostic batches in the registry.
 */
export function getPendingDiagnosticCount(): number {
  return getLspDiagnosticState().pendingDiagnostics.size
}

/**
 * Clear delivered diagnostics for a specific file.
 * Should be called when a file is edited so that new diagnostics for that file
 * will be shown even if they match previously delivered ones.
 *
 * @param fileUri - URI of the file that was edited
 */
export function clearDeliveredDiagnosticsForFile(fileUri: string): void {
  const { deliveredDiagnostics } = getLspDiagnosticState()
  if (deliveredDiagnostics.has(fileUri)) {
    logForDebugging(
      `LSP Diagnostics: Clearing delivered diagnostics for ${fileUri}`,
    )
    deliveredDiagnostics.delete(fileUri)
  }
}
