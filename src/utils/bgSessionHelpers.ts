import { readdir, readFile, unlink } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { isProcessRunning } from './genericProcessUtils.js'
import { jsonParse } from './slowOperations.js'

export interface SessionEntry {
  pid: number
  sessionId: string
  cwd: string
  startedAt: number
  kind: string
  name?: string
  logPath?: string
  entrypoint?: string
  status?: string
  waitingFor?: string
  updatedAt?: number
  bridgeSessionId?: string
  agent?: string
  tmuxSessionName?: string
  engine?: 'tmux' | 'detached'
  pinned?: boolean
  gitBranch?: string
  prNumber?: number
  prRepository?: string
  /** PR review state — set when session has open PR needing review */
  prReviewState?: 'pending' | 'changes_requested' | 'approved' | 'draft'
  /** First PR child href (for artifact column / PrBadge). */
  prUrl?: string
  /** Non-frame PR children count (official zhO multi-PR label). */
  prCount?: number
  /**
   * Daemon job short id (`~/.claude/jobs/<short>/`). Prefer over sessionId
   * prefix when attaching (official attach short).
   */
  short?: string
  messagingSocketPath?: string
  lastMessage?: string
  /** Custom FleetView group label (job.state.group) */
  group?: string
  /** Soft-archived — hidden from main list unless Earlier expanded */
  archived?: boolean
  /** Manual sort order override (lower = higher) */
  sortOrder?: number
  /** densable V0n — state-mode unpinned order (not directory pOs). */
  stateSortOrder?: number
  /** densable firstTerminalAt — V0n fallback when group==="done". */
  firstTerminalAt?: number
  /** densable job.state.backend — RqA only swaps daemon rows. */
  backend?: 'daemon' | 'peer' | 'remote'
  /** densable resumeSessionId — terminalHolderOf key + dead-epoch R. */
  resumeSessionId?: string
  /** densable 2.1.248 #17 deadEpochReapedAt */
  deadEpochReapedAt?: string
  /** densable job.state.template — sS exec gate. */
  template?: string
  /** densable job.state.respawnFlags — sS exec gate. */
  respawnFlags?: string[]
  /** densable job.state.tempo — Di with state. */
  tempo?: 'active' | 'idle' | 'blocked'
  /** densable job.state.state — Di / Nw (not the mapped status). */
  daemonState?: string
  /** densable job.state.children — official Oo / zhO. */
  children?: Array<{ id?: string; href: string; kind?: string }> | null
}

export function getSessionsDir(): string {
  return join(getClaudeConfigHomeDir(), 'sessions')
}

export async function listLiveSessions(): Promise<SessionEntry[]> {
  const dir = getSessionsDir()
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return []
  }

  const sessions: SessionEntry[] = []
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue
    const pid = parseInt(file.slice(0, -5), 10)

    if (!isProcessRunning(pid)) {
      void unlink(join(dir, file)).catch(() => {})
      continue
    }

    try {
      const raw = await readFile(join(dir, file), 'utf-8')
      const entry = jsonParse(raw) as SessionEntry
      sessions.push(entry)
    } catch {
      // Corrupt file — skip
    }
  }

  return sessions
}

/** Minimal message shape for official p1t / deriveBackgroundSeed. */
export type BackgroundSeedMessage = {
  type: string
  isMeta?: boolean
  message?: { content?: unknown }
}

export type BackgroundSeedNameSource = 'user' | 'auto' | 'collision'

export type BackgroundSeed = {
  intent: string
  name?: string
  nameSource?: BackgroundSeedNameSource
  color?: string
  detail?: string
}

function textFromContent(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: string }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text)
    }
  }
  const joined = parts.join('\n').trim()
  return joined || null
}

function isToolResultUserMessage(msg: BackgroundSeedMessage): boolean {
  if (msg.type !== 'user') return false
  const content = msg.message?.content
  if (typeof content === 'string' || !Array.isArray(content)) return false
  return content.some(
    b =>
      b &&
      typeof b === 'object' &&
      (b as { type?: string }).type === 'tool_result',
  )
}

/** Default: treat angle-bracket system tags as non-intent user content. */
export function isSystemishUserText(text: string): boolean {
  return (
    text.startsWith('<command-') ||
    text.startsWith('<local-command-') ||
    text.startsWith('<ide_') ||
    text.startsWith('<system-') ||
    text.startsWith('<tick>') ||
    text.startsWith('<')
  )
}

/**
 * Official p1t / deriveBackgroundSeed — walk messages reverse for latest
 * non-meta user intent + latest assistant detail; attach session name/color.
 */
export function deriveBackgroundSeed(
  messages: readonly BackgroundSeedMessage[],
  fallbackIntent: string,
  options?: {
    sessionTitle?: string | null
    sessionAiTitle?: string | null
    agentColor?: string
    isSystemish?: (text: string) => boolean
  },
): BackgroundSeed | null {
  const isSystemish = options?.isSystemish ?? isSystemishUserText
  let intent = fallbackIntent
  let sawUser = false
  let detail: string | undefined

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.type === 'assistant' && detail === undefined) {
      const text = textFromContent(msg.message?.content)
      if (text) {
        detail = text.replace(/\s+/g, ' ').trim().slice(0, 120)
      }
    }
    if (msg.type === 'user' && !msg.isMeta && !isToolResultUserMessage(msg)) {
      const text = textFromContent(msg.message?.content)?.trim()
      if (text && isSystemish(text)) {
        // Official: system-tag user content still marks sawUser when tagged
        // with the tick/command envelope, but does not become intent.
        sawUser = true
        continue
      }
      sawUser = true
      if (!intent && text) intent = text
    }
    if (sawUser && intent && detail !== undefined) break
  }

  if (!sawUser && !fallbackIntent) return null

  const userTitle = options?.sessionTitle ?? undefined
  const aiTitle = options?.sessionAiTitle ?? undefined
  const name = userTitle ?? aiTitle
  const color = options?.agentColor

  return {
    intent: (intent || '(backgrounded)').slice(0, 200),
    name: name || undefined,
    nameSource: userTitle ? 'user' : aiTitle ? 'auto' : undefined,
    color: color || undefined,
    detail,
  }
}

/**
 * Official Vdt / formatBgHints — post-spawn usage lines for bg sessions.
 */
export function formatBgHints(
  shortId: string,
  idleHint?: string,
  nameOrIntent?: string,
): string {
  const line = (cmd: string, desc: string) => `  ${cmd.padEnd(26)}${desc}`
  const header = [
    `backgrounded · ${shortId}`,
    nameOrIntent ? ` · ${nameOrIntent}` : '',
    idleHint ? ` ${idleHint}` : '',
  ].join('')
  return [
    header,
    line('claude agents', 'list sessions'),
    line(`claude attach ${shortId}`, 'open in this terminal'),
    line(`claude logs ${shortId}`, 'show recent output'),
    line(`claude stop ${shortId}`, 'stop this session'),
  ].join('\n')
}

/**
 * Official mOo / canBackgroundSession — pure gate over feature flags + seed.
 */
export function canBackgroundSession(
  messages: readonly BackgroundSeedMessage[],
  gates: {
    featureEnabled: boolean
    isBgSession: boolean
    skipHistory: boolean
    adoptDisabled: boolean
  },
  fallbackIntent = '',
  seedOptions?: Parameters<typeof deriveBackgroundSeed>[2],
): boolean {
  return (
    gates.featureEnabled &&
    !gates.isBgSession &&
    !gates.skipHistory &&
    !gates.adoptDisabled &&
    deriveBackgroundSeed(messages, fallbackIntent, seedOptions) !== null
  )
}
