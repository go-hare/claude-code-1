/**
 * Official 2.1.335 (#60) `chunk-vjd1vqsz.js@10265,14378` (`a_c` / `BHc`):
 * Snapshot a parent conversation transcript for `/background` fork handoff,
 * slicing out the `/background` slash-command row and appending an explicit
 * `{ type: 'last-prompt', sessionId, leafUuid, explicit: true }` trailer so
 * the forked background session continues cleanly from before `/background`.
 */
import { appendFile, copyFile, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getJobDirPath } from './jobState.js'

export const PARENT_SNAPSHOT_REL_PATH = ['parent-snapshot.jsonl'] as const

export type TranscriptMessageLike = {
  uuid?: string
  type?: string
  [key: string]: unknown
}

export type ExplicitLastPromptEntry = {
  type: 'last-prompt'
  sessionId: string
  leafUuid: string
  explicit: true
}

/**
 * Slice parent conversation messages up to and including `leafUuid` (the last
 * message *before* the `/background` command), leaving out the `/background`
 * local-command entry itself.
 */
export function sliceParentMessagesBeforeBackground<
  T extends TranscriptMessageLike,
>(messages: readonly T[], leafUuid: string | undefined): T[] {
  if (leafUuid === undefined) {
    return [...messages]
  }
  const idx = messages.findIndex(m => m.uuid === leafUuid)
  if (idx === -1) {
    return [...messages]
  }
  return messages.slice(0, idx + 1)
}

/**
 * Build the required explicit `last-prompt` transcript trailer pointing the
 * forked background session to `leafUuid` (pre-`/background`).
 */
export function buildExplicitLastPromptEntry(
  sessionId: string,
  leafUuid: string,
): ExplicitLastPromptEntry | undefined {
  const trimmedSessionId = sessionId.trim()
  const trimmedLeaf = leafUuid.trim()
  if (!trimmedSessionId || !trimmedLeaf) return undefined
  return {
    type: 'last-prompt',
    sessionId: trimmedSessionId,
    leafUuid: trimmedLeaf,
    explicit: true,
  }
}

export type SnapshotParentTranscriptOpts = {
  /** Absolute path to the parent session JSONL transcript file. */
  sourcePath: string
  /** Target background job short ID (8-hex). */
  targetJobId: string
  /** Optional explicit destination path (overrides `<jobDir>/parent-snapshot.jsonl`). */
  destPath?: string
  /** Required trailer rows (e.g. explicit `last-prompt` leaf entry). Failure throws. */
  required?: readonly Record<string, unknown>[]
  /** Optional trailer rows (e.g. `fork_briefing`). Failure logs a warning only. */
  optional?: readonly Record<string, unknown>[]
  onWarn?: (msg: string) => void
}

function serializeJsonlBlock(
  entries: readonly Record<string, unknown>[],
): string {
  return `\n${entries.map(e => JSON.stringify(e)).join('\n')}\n`
}

/**
 * Official `a_c` (`chunk-vjd1vqsz.js@14378`) — copy the parent transcript to
 * the background job directory and append required (`last-prompt`) + optional
 * (`fork_briefing`) JSONL trailer rows.
 */
export async function snapshotParentTranscript(
  opts: SnapshotParentTranscriptOpts,
): Promise<string> {
  const dest =
    opts.destPath ??
    join(getJobDirPath(opts.targetJobId), ...PARENT_SNAPSHOT_REL_PATH)
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
  await copyFile(opts.sourcePath, dest)

  const required = opts.required ?? []
  if (required.length > 0) {
    try {
      await appendFile(dest, serializeJsonlBlock(required), { mode: 0o600 })
    } catch (err) {
      throw new Error(
        `the fork point could not be written to the snapshot: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const optional = opts.optional ?? []
  if (optional.length > 0) {
    try {
      await appendFile(dest, serializeJsonlBlock(optional), { mode: 0o600 })
    } catch (err) {
      opts.onWarn?.(
        `[bg] fork briefing not written to snapshot: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return dest
}

/** Clean up a failed snapshot directory (`b0l`). */
export async function cleanupFailedParentSnapshot(
  targetJobId: string,
): Promise<void> {
  await rm(getJobDirPath(targetJobId), { recursive: true, force: true }).catch(
    () => {},
  )
}
