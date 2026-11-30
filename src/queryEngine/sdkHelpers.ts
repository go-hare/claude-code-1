import { feature } from 'bun:bundle'
import type { ToolUseContext } from '../Tool.js'
import {
  credentialsStoreFor,
  getPinnedCredentials,
} from '../utils/storageV5/credentialsStore.js'
import { getPinnedStorageV5 } from '../utils/storageV5/index.js'
import { asSystemPrompt, type SystemPrompt } from '../utils/systemPromptType.js'

/**
 * Official 2.1.328 (#647): avoid retaining high-volume ephemeral `progress`
 * messages (such as `bash_progress`, `tool_progress`, `agent_progress`,
 * `mcp_progress`, `hook_progress`) inside `QueryEngine.mutableMessages`,
 * preventing unbounded memory growth and O(N) scan slowdowns in long SDK /
 * Desktop sessions running slow commands or tools.
 */
export function shouldRetainProgressInMutableMessages(msg: {
  type?: string
  data?: { type?: string }
}): boolean {
  if (msg.type !== 'progress') return true
  const progressType = msg.data?.type
  if (
    progressType === 'bash_progress' ||
    progressType === 'tool_progress' ||
    progressType === 'agent_progress' ||
    progressType === 'mcp_progress' ||
    progressType === 'hook_progress' ||
    progressType === 'waiting_for_task' ||
    progressType === undefined
  ) {
    return false
  }
  return true
}

// Lazy: MessageSelector.tsx pulls React/ink; only needed for message filtering at query time
/* eslint-disable @typescript-eslint/no-require-imports */
export const messageSelector = ():
  | typeof import('src/components/MessageSelector.js')
  | null => {
  try {
    return require('src/components/MessageSelector.js')
  } catch {
    return null
  }
}
/* eslint-enable @typescript-eslint/no-require-imports */

// Dead code elimination: conditional import for coordinator mode.
// Lazy require — top-level `.prop` on require() can hang under Bun incomplete
// ESM namespace (42120cd7); print imports QueryEngine at startup.
export function getCoordinatorUserContext(
  mcpClients: ReadonlyArray<{ name: string }>,
  scratchpadDir?: string,
  tools?: ReadonlyArray<{ name: string; searchHint?: string }>,
): { [k: string]: string } {
  if (!feature('COORDINATOR_MODE')) return {}
  /* eslint-disable @typescript-eslint/no-require-imports */
  const mod =
    require('../coordinator/coordinatorMode.js') as typeof import('../coordinator/coordinatorMode.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  if (typeof mod?.getCoordinatorUserContext !== 'function') return {}
  return mod.getCoordinatorUserContext(mcpClients, scratchpadDir, tools)
}

/**
 * #1734: Normalize an informational system message's `content` so SDK clients
 * never lose text (whether stored as a plain string or an array of text blocks).
 */
export function normalizeInformationalContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block
        if (
          block !== null &&
          typeof block === 'object' &&
          'text' in block &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          return (block as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return content == null ? '' : String(content)
}

/**
 * #1864 / official `hs = 600_000` (`zln` / `zDr` / `VDr`) — in non-interactive
 * `-p` mode, background commands default to the 10-minute (600,000 ms) cap
 * (never telling Claude 30 minutes when stopped at 10 minutes), bounded by
 * the maximum timeout cap.
 */
export const NON_INTERACTIVE_BG_TIMEOUT_CAP_MS = 600_000
export const DEFAULT_BG_TIMEOUT_MAX_MS = 1_800_000

export function resolveNonInteractiveBgTimeoutMs(opts?: {
  isNonInteractive?: boolean
  configuredDefaultMs?: number
  configuredMaxMs?: number
  minFloorMs?: number
}): number {
  const maxMs = opts?.configuredMaxMs ?? DEFAULT_BG_TIMEOUT_MAX_MS
  if (opts?.isNonInteractive !== false) {
    const base = Math.max(
      NON_INTERACTIVE_BG_TIMEOUT_CAP_MS,
      opts?.minFloorMs ?? 0,
    )
    return Math.min(base, maxMs)
  }
  return Math.min(opts?.configuredDefaultMs ?? DEFAULT_BG_TIMEOUT_MAX_MS, maxMs)
}

export function formatNonInteractiveBgTimeoutToolDescription(opts?: {
  isNonInteractive?: boolean
  defaultMs?: number
  maxMs?: number
}): string {
  const defaultMs =
    opts?.defaultMs ??
    resolveNonInteractiveBgTimeoutMs({
      isNonInteractive: opts?.isNonInteractive ?? true,
      configuredMaxMs: opts?.maxMs,
    })
  const maxMs = opts?.maxMs ?? DEFAULT_BG_TIMEOUT_MAX_MS
  return `Set to true to run this command in the background. With it, \`timeout\` limits how long the command may run in the background before it is stopped (default ${defaultMs} ms, max ${maxMs} ms).`
}

export function formatNonInteractiveBgTimeoutGuidance(opts?: {
  isNonInteractive?: boolean
  defaultMs?: number
  maxMs?: number
}): string {
  const defaultMs =
    opts?.defaultMs ??
    resolveNonInteractiveBgTimeoutMs({
      isNonInteractive: opts?.isNonInteractive ?? true,
      configuredMaxMs: opts?.maxMs,
    })
  const maxMs = opts?.maxMs ?? DEFAULT_BG_TIMEOUT_MAX_MS
  const maxLabel =
    maxMs < 3_600_000
      ? `${Math.round(maxMs / 60_000)} minutes`
      : `${Math.round(maxMs / 3_600_000)} hours`
  return ` With \`run_in_background\` the timeout is instead how long the command may run in the background (default ${defaultMs}ms / ${Math.round(defaultMs / 60_000)} minutes, max ${maxMs}ms / ${maxLabel}); at that limit it is stopped.`
}

/**
 * Headless tool context credentials. Explicit config wins, then the startup
 * pin, then the store for pinned storageV5 (densable `D.credentials`).
 */
export function headlessCredentials(
  explicit: ToolUseContext['credentials'],
): ToolUseContext['credentials'] {
  if (explicit !== undefined) return explicit
  return getPinnedCredentials() ?? credentialsStoreFor(getPinnedStorageV5())
}

export function leftoverIhrSdkRetry(
  status: import('../utils/advisorNetworkStall.js').RetryStatus | null,
): void {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { leftoverIhr } =
      require('../utils/collapseReadSearch.js') as typeof import('../utils/collapseReadSearch.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    leftoverIhr.main.setRetryStatus(status)
  } catch {
    // isolation — optional
  }
}

export function leftoverIhrSdkMode(
  mode: import('../components/Spinner/index.js').SpinnerMode,
): void {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { leftoverIhr } =
      require('../utils/collapseReadSearch.js') as typeof import('../utils/collapseReadSearch.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    leftoverIhr.main.setMode(mode)
  } catch {
    // isolation — optional
  }
}

export function composeSystemPrompt(
  customPrompt: string | undefined,
  defaultParts: string[],
  memoryMechanicsPrompt: string | null,
  chromeResolvedAppend: string | undefined,
): SystemPrompt {
  return asSystemPrompt([
    ...(customPrompt !== undefined ? [customPrompt] : defaultParts),
    ...(memoryMechanicsPrompt ? [memoryMechanicsPrompt] : []),
    ...(chromeResolvedAppend ? [chromeResolvedAppend] : []),
  ])
}
