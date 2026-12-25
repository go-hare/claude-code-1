/**
 * densable 2.1.214 #42 — MCP prompts/resources list_changed keep-previous.
 *
 * Transient list refresh failures must not wipe slash commands / resources.
 * densable copy:
 *   prompts:  "…prompts/list_changed refresh failed (…); keeping previous commands"
 *   resources: "…resources/list_changed refresh partial failure (…); keeping previous for failed fields"
 */

export type SettledField<T> =
  | { ok: true; value: T }
  | { ok: false; error: string }

/**
 * densable prompts list_changed: all-or-nothing. On any failure, keep previous.
 */
export function resolvePromptsListChangedRefresh<T>(
  previous: T,
  result: SettledField<T>,
): { next: T; keptPrevious: boolean } {
  if (result.ok) {
    return { next: result.value, keptPrevious: false }
  }
  return { next: previous, keptPrevious: true }
}

/**
 * densable resources list_changed with optional skill/command fields:
 * apply each successful field; keep previous for failed fields.
 */
export function resolveResourcesListChangedRefresh<TResources, TCommands>(
  previous: { resources: TResources; commands: TCommands },
  next: {
    resources: SettledField<TResources>
    commands?: SettledField<TCommands>
  },
): {
  resources: TResources
  commands: TCommands
  failedFields: string[]
  appliedAny: boolean
} {
  const failedFields: string[] = []
  let appliedAny = false

  let resources = previous.resources
  if (next.resources.ok) {
    resources = next.resources.value
    appliedAny = true
  } else {
    failedFields.push('resources')
  }

  let commands = previous.commands
  if (next.commands) {
    if (next.commands.ok) {
      commands = next.commands.value
      appliedAny = true
    } else {
      failedFields.push('commands')
    }
  }

  return { resources, commands, failedFields, appliedAny }
}

export function formatListChangedRefreshFailed(
  serverName: string,
  kind: 'prompts' | 'resources',
  err: string,
  mode: 'full' | 'partial',
): string {
  if (kind === 'prompts') {
    return `[mcp] ${serverName}: prompts/list_changed refresh failed (${err}); keeping previous commands`
  }
  if (mode === 'partial') {
    return `[mcp] ${serverName}: resources/list_changed refresh partial failure (${err}); keeping previous for failed fields`
  }
  return `[mcp] ${serverName}: resources/list_changed refresh failed (${err}); keeping previous for failed fields`
}

/**
 * Official 325 `toolRefreshSequences` (#1893) + 2.1.353 (#191) — per-connection
 * monotonic refresh counter, early-notification dirty latch, and serialized
 * pending re-fetch loop so:
 * 1) `notifications/tools/list_changed` arriving during initial connect, a
 *    just-started tool call, or an in-flight refresh is never missed.
 * 2) An older in-flight `tools/list` response arriving late is discarded
 *    instead of overwriting/removing newer tools.
 */
export type ToolRefreshSequenceState = {
  started: number
  applied: number
  initialConnectSeq: number
  dirty: boolean
  pendingRefetch: boolean
  inFlight: Promise<void> | null
}

const toolRefreshSequences = new WeakMap<object, ToolRefreshSequenceState>()

function getOrCreateToolRefreshState(
  connection: object,
): ToolRefreshSequenceState {
  let state = toolRefreshSequences.get(connection)
  if (!state) {
    state = {
      started: 0,
      applied: 0,
      initialConnectSeq: 0,
      dirty: false,
      pendingRefetch: false,
      inFlight: null,
    }
    toolRefreshSequences.set(connection, state)
  }
  return state
}

export function beginMcpToolRefreshSequence(connection: object): number {
  const state = getOrCreateToolRefreshState(connection)
  state.started += 1
  return state.started
}

/**
 * Official 2.1.353 (#191): allocate and record the sequence owned by the
 * initial connection listing so `onConnectionAttempt` only treats commits
 * strictly newer than the initial connect sequence as superseding refreshes.
 */
export function beginInitialMcpToolRefreshSequence(connection: object): number {
  const state = getOrCreateToolRefreshState(connection)
  state.started += 1
  state.initialConnectSeq = state.started
  return state.started
}

export function getInitialMcpToolRefreshSequence(connection: object): number {
  return toolRefreshSequences.get(connection)?.initialConnectSeq ?? 0
}

export function isMcpToolRefreshSuperseded(
  connection: object,
  seq: number,
): boolean {
  const state = toolRefreshSequences.get(connection)
  return state !== undefined && state.applied > seq
}

export function getLatestCommittedMcpToolRefreshSequence(
  connection: object,
): number {
  return toolRefreshSequences.get(connection)?.applied ?? 0
}

export function commitMcpToolRefreshSequence(
  connection: object,
  seq: number,
): boolean {
  const state = getOrCreateToolRefreshState(connection)
  if (state.started < seq) {
    state.started = seq
  }
  if (state.applied > seq) {
    return false
  }
  state.applied = seq
  return true
}

/**
 * Official 2.1.353 (#191): latch an early `notifications/tools/list_changed`
 * received right after connect (before the live refresh handler is wired) so
 * wiring immediately triggers a follow-up refresh.
 */
export function markMcpToolListDirty(connection: object): void {
  const state = getOrCreateToolRefreshState(connection)
  state.dirty = true
}

export function consumeMcpToolListDirty(connection: object): boolean {
  const state = toolRefreshSequences.get(connection)
  if (!state || !state.dirty) {
    return false
  }
  state.dirty = false
  return true
}

/**
 * Official 2.1.353 (#191): serialize `tools/list_changed` refreshes per
 * connection with a coalesced `pendingRefetch` loop so notifications arriving
 * while a refresh (or an early tool call) is already running are re-fetched
 * immediately after the current pass instead of being dropped or racing
 * out-of-order.
 */
export function createSerializedMcpToolRefresher(
  connection: object,
  runPass: (seq: number) => Promise<void>,
): () => Promise<void> {
  return () => {
    const state = getOrCreateToolRefreshState(connection)
    state.dirty = false
    if (state.inFlight !== null) {
      state.pendingRefetch = true
      return state.inFlight
    }
    let loop: Promise<void> | null = null
    loop = (async () => {
      try {
        do {
          state.pendingRefetch = false
          const seq = beginMcpToolRefreshSequence(connection)
          await runPass(seq)
        } while (state.pendingRefetch)
      } finally {
        if (state.inFlight === loop) {
          state.inFlight = null
        }
      }
    })()
    state.inFlight = loop
    return loop
  }
}
