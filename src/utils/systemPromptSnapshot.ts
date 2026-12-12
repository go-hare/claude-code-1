/**
 * Official 2.1.337 (`chunk-2wxxezyv.js@5938` `jDe`/`Yb`/`bis`):
 * Host/session-scoped system-prompt snapshot store for `--system-prompt-snapshot <on|off>`.
 *
 * When enabled, the rendered static + dynamic system prompt blocks are
 * snapshotted on a conversation's first request and replayed verbatim across
 * subsequent turns until the conversation is compacted, reset, or disabled.
 */
import type { BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { createHash } from 'crypto'
import { isEnvTruthy } from './envUtils.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

type SystemPromptSnapshotHostState = {
  /** Explicit CLI override: `true` for `on`, `false` for `off`, `undefined` for default. */
  configured: boolean | undefined
  /** Verbatim snapshotted blocks keyed by conversation/session key. */
  snapshots: Map<string, BetaTextBlockParam[]>
  /** SHA-256 hashes of snapshotted blocks keyed by conversation/session key. */
  hashes: Map<string, string>
}

const snapshotHostSlot = new HostSlot<SystemPromptSnapshotHostState>(() => ({
  configured: undefined,
  snapshots: new Map<string, BetaTextBlockParam[]>(),
  hashes: new Map<string, string>(),
}))

function getHostState(): SystemPromptSnapshotHostState {
  return snapshotHostSlot.of(getBootstrapSessionHost())
}

function cloneSystemBlocks(
  blocks: readonly BetaTextBlockParam[],
): BetaTextBlockParam[] {
  return blocks.map(block => ({
    ...block,
    ...(block.cache_control !== undefined &&
    block.cache_control !== null &&
    typeof block.cache_control === 'object'
      ? { cache_control: { ...block.cache_control } }
      : {}),
  }))
}

/** Official `bis`: deterministic digest over system prompt block texts. */
export function hashSystemPromptBlocks(
  blocks: readonly { text: string }[],
): string {
  return createHash('sha256')
    .update(blocks.map(b => b.text).join('\x00'))
    .digest('hex')
}

/**
 * Configure `--system-prompt-snapshot <on|off>` for the current session host.
 * Disabling (`false`) immediately invalidates any stored snapshots.
 */
export function setSystemPromptSnapshotOption(
  enabled: boolean | undefined,
): void {
  const state = getHostState()
  state.configured = enabled
  if (enabled === false) {
    state.snapshots.clear()
    state.hashes.clear()
  }
}

export function getSystemPromptSnapshotOption(): boolean | undefined {
  return getHostState().configured
}

/**
 * Official 2.1.337 `jDe(e)`:
 * - `false` -> always off
 * - `true` -> always on
 * - `undefined` -> on unless running under `--bare` (`CLAUDE_CODE_SIMPLE`)
 *   outside background (`CLAUDE_CODE_SESSION_KIND=bg`) and cloud/remote
 *   (`CLAUDE_CODE_REMOTE`) sessions.
 */
export function isSystemPromptSnapshotEnabled(opts?: {
  systemPromptSnapshot?: boolean
  isBareMode?: boolean
}): boolean {
  const explicit = opts?.systemPromptSnapshot ?? getHostState().configured
  if (explicit === false) {
    return false
  }
  if (explicit === true) {
    return true
  }
  if (
    process.env.CLAUDE_CODE_SESSION_KIND === 'bg' ||
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  ) {
    return true
  }
  const bare = opts?.isBareMode ?? isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)
  return !bare
}

type MessageLike = {
  type?: string
  subtype?: string
  uuid?: string
}

/**
 * Derive a conversation-scoped snapshot key from `(sessionId, messages)`.
 * Includes the first message UUID (if present) and the count of
 * `compact_boundary` markers so compaction or a fresh conversation naturally
 * invalidates any earlier snapshot.
 *
 * When `explicitEnabled` is `false` (default mode without explicit `--system-prompt-snapshot on`)
 * and `messages` has no UUID anchor, returns `null` so synthetic one-off calls
 * without conversation messages do not collide across unrelated turns.
 */
export function buildSystemPromptSnapshotKey(
  sessionId: string,
  messages: readonly MessageLike[] | undefined,
  explicitEnabled: boolean,
): string | null {
  let firstAnchorUuid: string | undefined
  let compactBoundaries = 0
  if (messages) {
    for (const msg of messages) {
      if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        compactBoundaries++
        continue
      }
      if (
        firstAnchorUuid === undefined &&
        typeof msg.uuid === 'string' &&
        msg.uuid.length > 0
      ) {
        firstAnchorUuid = msg.uuid
      }
    }
  }
  if (!explicitEnabled && firstAnchorUuid === undefined) {
    return null
  }
  return `${sessionId}::${firstAnchorUuid ?? 'session'}::cb=${compactBoundaries}`
}

/**
 * Record the rendered system prompt blocks on the first turn for `key`, and
 * replay them verbatim on subsequent turns when snapshotting is enabled.
 */
export function recordOrReplaySystemPromptSnapshot(
  key: string | null,
  renderedBlocks: BetaTextBlockParam[],
  opts?: {
    systemPromptSnapshot?: boolean
    isBareMode?: boolean
  },
): BetaTextBlockParam[] {
  if (
    key === null ||
    renderedBlocks.length === 0 ||
    !isSystemPromptSnapshotEnabled(opts)
  ) {
    return renderedBlocks
  }
  const state = getHostState()
  const existing = state.snapshots.get(key)
  if (existing !== undefined) {
    return cloneSystemBlocks(existing)
  }
  const cloned = cloneSystemBlocks(renderedBlocks)
  state.snapshots.set(key, cloned)
  state.hashes.set(key, hashSystemPromptBlocks(cloned))
  return cloneSystemBlocks(cloned)
}

export function getSystemPromptSnapshot(
  key: string,
): readonly BetaTextBlockParam[] | undefined {
  const existing = getHostState().snapshots.get(key)
  return existing ? cloneSystemBlocks(existing) : undefined
}

export function getSystemPromptSnapshotHash(key: string): string | undefined {
  return getHostState().hashes.get(key)
}

/**
 * Clear stored system prompt snapshot(s) for the current session host
 * (e.g., on session reset, `/clear`, or compaction).
 */
export function invalidateSystemPromptSnapshot(key?: string): void {
  const state = getHostState()
  if (key !== undefined) {
    state.snapshots.delete(key)
    state.hashes.delete(key)
    return
  }
  state.snapshots.clear()
  state.hashes.clear()
}
