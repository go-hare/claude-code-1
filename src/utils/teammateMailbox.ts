/**
 * Teammate Mailbox - File-based messaging system for agent swarms
 *
 * Each teammate has an inbox file at .claude/teams/{team_name}/inboxes/{agent_name}.json
 * Other teammates can write messages to it, and the recipient sees them as attachments.
 *
 * Note: Inboxes are keyed by agent name within a team.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import { z } from 'zod/v4'
import { TEAMMATE_MESSAGE_TAG } from '../constants/xml.js'
import { PermissionModeSchema } from '../entrypoints/sdk/coreSchemas.js'
import { SEND_MESSAGE_TOOL_NAME } from 'src/tools/SendMessageTool/constants.js'
import type { Message } from '../types/message.js'
import { generateRequestId } from './agentId.js'
import { count } from './array.js'
import { logForDebugging } from './debug.js'
import { getTeamsDir } from './envUtils.js'
import { getErrnoCode } from './errors.js'
import { lazySchema } from './lazySchema.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { getBootstrapSessionHost, sessionContextAls } from './sessionHost.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import type { BackendType } from './swarm/backends/types.js'
import { TEAM_LEAD_NAME } from './swarm/constants.js'
import { sanitizePathComponent } from './tasks.js'
import { scrubRelayEnvelopeBody } from './confusableTagScrub.js'
import { escapeXmlAttr } from './xml.js'
import {
  getAgentName,
  getDynamicTeamContext,
  getTeammateColor,
  getTeamName,
} from './teammate.js'

// Lock options: retry with backoff so concurrent callers (multiple Claudes
// in a swarm) wait for the lock instead of failing immediately. The sync
// lockSync API blocked the event loop; the async API needs explicit retries
// to achieve the same serialization semantics.
const LOCK_OPTIONS = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
  },
}

/**
 * Process-global in-process mutex map keyed by normalized inbox path so
 * concurrent hosts/sessions targeting the same inbox file serialize cleanly
 * before acquiring the filesystem lockfile (`ELOCKED` / critical-section overlap).
 */
const inProcessMailboxQueues = new Map<string, Promise<void>>()

function safeGetMailboxAlsStore() {
  try {
    return sessionContextAls?.getStore?.()
  } catch {
    return undefined
  }
}

/**
 * Official 2.1.328 (#656): serialize in-process mailbox operations targeting the
 * same inbox path BEFORE acquiring the filesystem lockfile so starting several
 * in-process teammates at once does not contend on `ELOCKED` ("Lock file is
 * already being held").
 */
export async function withInProcessMailboxLock<T>(
  inboxPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(inboxPath)
  const prev = inProcessMailboxQueues.get(key) ?? Promise.resolve()
  let releaseQueue: () => void = () => {}
  const gate = new Promise<void>(resolveGate => {
    releaseQueue = resolveGate
  })
  const tail = prev.then(() => gate)
  inProcessMailboxQueues.set(key, tail)

  const callerStore = safeGetMailboxAlsStore()
  await prev
  try {
    const currentStore = safeGetMailboxAlsStore()
    if (currentStore !== callerStore && sessionContextAls) {
      if (callerStore !== undefined) {
        return await sessionContextAls.run(callerStore, fn)
      }
      return await sessionContextAls.exit(fn)
    }
    return await fn()
  } finally {
    releaseQueue()
    if (inProcessMailboxQueues.get(key) === tail) {
      inProcessMailboxQueues.delete(key)
    }
  }
}

export const MAX_MAILBOX_MESSAGES = 1_000
export const MAX_READ_MAILBOX_MESSAGES = 200
export const MAX_UNREAD_PROTOCOL_MAILBOX_MESSAGES = 2_000
export const MAX_MAILBOX_MESSAGE_TEXT_BYTES = 64 * 1024
export const MAX_MAILBOX_RETAINED_BYTES = 2 * 1024 * 1024
export const MAX_MAILBOX_FILE_BYTES = 4 * 1024 * 1024

export type TeammateMessage = {
  from: string
  text: string
  timestamp: string
  read: boolean
  color?: string // Sender's assigned color (e.g., 'red', 'blue', 'green')
  summary?: string // 5-10 word summary shown as preview in the UI
  /** densable rjt — frame version stamped on successful writes. */
  msgV?: number
  /** densable aqy — UUID assigned on successful writeToMailbox. */
  msg_id?: string
  /** Official 2.1.328 — base64url Ed25519 signature written by the team lead. */
  lead_sig?: string
  /** Optional plugin identifier included in the canonical lead signing payload. */
  from_plugin?: string
  /** Runtime-only trust classification stamped on read when verification is active. */
  provenance?: MailboxEntryTrust
}

/** densable sqy — mailbox message frame version. */
const MAILBOX_MSG_V = 1

/** densable rjt — stamp msg_id + msgV on a successful write. */
function newMailboxMessageIds(): { msgV: number; msg_id: string } {
  return { msgV: MAILBOX_MSG_V, msg_id: randomUUID() }
}

function isJsonLikeMessage(text: string): boolean {
  const trimmed = text.trimStart()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

function shouldRetainUnreadAsProtocolMessage(
  message: TeammateMessage,
): boolean {
  if (message.read) return false
  if (isStructuredProtocolMessage(message.text)) return true
  if (!isJsonLikeMessage(message.text)) return false

  try {
    const parsed = jsonParse(message.text)
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        'type' in (parsed as Record<string, unknown>),
    )
  } catch {
    return false
  }
}

function sameMailboxMessage(a: TeammateMessage, b: TeammateMessage): boolean {
  return a.from === b.from && a.timestamp === b.timestamp && a.text === b.text
}

function mailboxMessageStorageBytes(message: TeammateMessage): number {
  return Buffer.byteLength(jsonStringify(message), 'utf8')
}

function assertMailboxMessageSize(message: TeammateMessage): void {
  const textBytes = Buffer.byteLength(message.text, 'utf8')
  if (textBytes > MAX_MAILBOX_MESSAGE_TEXT_BYTES) {
    throw new Error(
      `Mailbox message text exceeds ${MAX_MAILBOX_MESSAGE_TEXT_BYTES} bytes`,
    )
  }
}

function toMailboxMessage(value: unknown): TeammateMessage {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid mailbox message: expected object')
  }
  const record = value as Record<string, unknown>
  if (
    typeof record.from !== 'string' ||
    typeof record.text !== 'string' ||
    typeof record.timestamp !== 'string' ||
    typeof record.read !== 'boolean'
  ) {
    throw new Error('Invalid mailbox message shape')
  }
  const message: TeammateMessage = {
    from: record.from,
    text: record.text,
    timestamp: record.timestamp,
    read: record.read,
    ...(typeof record.color === 'string' ? { color: record.color } : {}),
    ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
    ...(typeof record.msgV === 'number' ? { msgV: record.msgV } : {}),
    ...(typeof record.msg_id === 'string' ? { msg_id: record.msg_id } : {}),
    ...(typeof record.lead_sig === 'string'
      ? { lead_sig: record.lead_sig }
      : {}),
    ...(typeof record.from_plugin === 'string'
      ? { from_plugin: record.from_plugin }
      : {}),
  }
  assertMailboxMessageSize(message)
  return message
}

function parseMailboxMessages(content: string): TeammateMessage[] {
  const parsed = jsonParse(content)
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid mailbox file: expected message array')
  }
  return parsed.map(toMailboxMessage)
}

async function readMailboxFile(inboxPath: string): Promise<string> {
  const info = await stat(inboxPath)
  if (info.size > MAX_MAILBOX_FILE_BYTES) {
    throw new Error(
      `Mailbox file exceeds ${MAX_MAILBOX_FILE_BYTES} bytes: ${inboxPath}`,
    )
  }
  return readFile(inboxPath, 'utf-8')
}

/** Official 2.1.334 `bat` (#236): max consecutive mark-as-read failures before unmarked delivery. */
export const MAILBOX_MARK_RETRY_LIMIT = 5

/** Official 2.1.334 `dz` (#236): stable identity key for deduplicating unread mailbox entries. */
export function mailboxMessageIdentityKey(
  message: Pick<TeammateMessage, 'from' | 'timestamp' | 'text'>,
): string {
  return `${message.from}|${message.timestamp}|${message.text}`
}

async function readMailboxForMutation(
  agentName: string,
  teamName?: string,
): Promise<TeammateMessage[]> {
  const inboxPath = getInboxPath(agentName, teamName)
  try {
    return parseMailboxMessages(await readMailboxFile(inboxPath))
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return []
    }
    // Official 2.1.334 `throwOnUnknownReadError: true` (#236): never clobber an
    // unreadable or corrupt inbox with an empty/partial write.
    throw error
  }
}

async function writeMailboxAtomic(
  inboxPath: string,
  content: string,
): Promise<void> {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_MAILBOX_FILE_BYTES) {
    throw new Error(
      `Compacted mailbox still exceeds ${MAX_MAILBOX_FILE_BYTES} bytes`,
    )
  }
  const tempPath = `${inboxPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, 'utf-8')
    await rename(tempPath, inboxPath)
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export function compactMailboxMessages(
  messages: TeammateMessage[],
  limits: {
    maxMessages?: number
    maxReadMessages?: number
    maxUnreadProtocolMessages?: number
    maxRetainedBytes?: number
  } = {},
): TeammateMessage[] {
  const maxMessages = limits.maxMessages ?? MAX_MAILBOX_MESSAGES
  const maxReadMessages = limits.maxReadMessages ?? MAX_READ_MAILBOX_MESSAGES
  const maxUnreadProtocolMessages =
    limits.maxUnreadProtocolMessages ?? MAX_UNREAD_PROTOCOL_MAILBOX_MESSAGES
  const maxRetainedBytes = limits.maxRetainedBytes ?? MAX_MAILBOX_RETAINED_BYTES

  if (
    maxRetainedBytes <= 0 ||
    (maxMessages <= 0 && maxUnreadProtocolMessages <= 0)
  ) {
    return []
  }

  const keepIndexes = new Set<number>()
  let retainedBytes = 0
  let keptUnreadProtocolMessages = 0
  const tryKeep = (index: number): boolean => {
    if (keepIndexes.has(index)) return true
    const message = messages[index]
    if (!message) return false
    const bytes = mailboxMessageStorageBytes(message)
    if (bytes > maxRetainedBytes || retainedBytes + bytes > maxRetainedBytes) {
      return false
    }
    keepIndexes.add(index)
    retainedBytes += bytes
    return true
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || !shouldRetainUnreadAsProtocolMessage(message)) continue
    if (keptUnreadProtocolMessages >= maxUnreadProtocolMessages) continue
    if (tryKeep(i)) keptUnreadProtocolMessages++
  }

  let keptNonProtocolMessages = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (keptNonProtocolMessages >= maxMessages) break
    const message = messages[i]
    if (
      message &&
      !message.read &&
      !shouldRetainUnreadAsProtocolMessage(message)
    ) {
      if (tryKeep(i)) keptNonProtocolMessages++
    }
  }

  let keptReadMessages = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (keptNonProtocolMessages >= maxMessages) break
    if (keptReadMessages >= maxReadMessages) break
    const message = messages[i]
    if (message?.read) {
      if (tryKeep(i)) {
        keptReadMessages++
        keptNonProtocolMessages++
      }
    }
  }

  return messages.filter((_message, index) => keepIndexes.has(index))
}

function logUnreadMailboxEvictions(
  original: TeammateMessage[],
  compacted: TeammateMessage[],
  context: string,
): void {
  const kept = new Set(compacted)
  const unreadEvicted = original.filter(message => {
    return !message.read && !kept.has(message)
  })
  if (unreadEvicted.length === 0) return

  const protocolEvicted = count(unreadEvicted, message =>
    shouldRetainUnreadAsProtocolMessage(message),
  )
  logError(
    new Error(
      `[TeammateMailbox] Compacted ${unreadEvicted.length} unread message(s) in ${context}; protocol_or_unknown=${protocolEvicted}`,
    ),
  )
}

async function writeCompactedMailbox(
  inboxPath: string,
  messages: TeammateMessage[],
  context: string,
): Promise<void> {
  const compacted = compactMailboxMessages(messages)
  logUnreadMailboxEvictions(messages, compacted, context)
  await writeMailboxAtomic(inboxPath, jsonStringify(compacted, null, 2))
}

/**
 * Get the path to a teammate's inbox file
 * Structure: ~/.claude/teams/{team_name}/inboxes/{agent_name}.json
 */
export function getInboxPath(agentName: string, teamName?: string): string {
  const team = teamName || getTeamName() || 'default'
  const safeTeam = sanitizePathComponent(team)
  const safeAgentName = sanitizePathComponent(agentName)
  const inboxDir = join(getTeamsDir(), safeTeam, 'inboxes')
  const fullPath = join(inboxDir, `${safeAgentName}.json`)
  logForDebugging(
    `[TeammateMailbox] getInboxPath: agent=${agentName}, team=${team}, fullPath=${fullPath}`,
  )
  return fullPath
}

/**
 * Ensure the inbox directory exists for a team
 */
async function ensureInboxDir(teamName?: string): Promise<void> {
  const team = teamName || getTeamName() || 'default'
  const safeTeam = sanitizePathComponent(team)
  const inboxDir = join(getTeamsDir(), safeTeam, 'inboxes')
  await mkdir(inboxDir, { recursive: true })
  logForDebugging(`[TeammateMailbox] Ensured inbox directory: ${inboxDir}`)
}

/**
 * Read all messages from a teammate's inbox
 * @param agentName - The agent name (not UUID) to read inbox for
 * @param teamName - Optional team name (defaults to CLAUDE_CODE_TEAM_NAME env var or 'default')
 */
export async function readMailbox(
  agentName: string,
  teamName?: string,
  verifyContext?: TeamLeadVerifyContext,
): Promise<TeammateMessage[]> {
  const inboxPath = getInboxPath(agentName, teamName)
  logForDebugging(`[TeammateMailbox] readMailbox: path=${inboxPath}`)

  try {
    const messages = parseMailboxMessages(await readMailboxFile(inboxPath))
    logForDebugging(
      `[TeammateMailbox] readMailbox: read ${messages.length} message(s)`,
    )
    const activeKey = verifyContext?.leadVerifyKey ?? getActiveLeadVerifyKey()
    if (activeKey !== undefined) {
      const ctx: TeamLeadVerifyContext = {
        leadAlive: true,
        ...verifyContext,
        leadVerifyKey: activeKey,
        inboxPath,
      }
      const unread = messages.filter(m => !m.read)
      if (unread.length > 0) {
        const classified = classifyTeammateMailboxEntries(unread, ctx)
        for (const msg of unread) {
          const trust = classified.get(msg)
          if (trust !== undefined) {
            msg.provenance = trust
            if (trust === 'verified') {
              const shutdownReq = isShutdownRequest(msg.text)
              if (shutdownReq) {
                recordPendingShutdownRequest(
                  shutdownReq.requestId,
                  agentName,
                  true,
                )
              }
            }
          }
        }
      }
    }
    return messages
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') {
      logForDebugging(`[TeammateMailbox] readMailbox: file does not exist`)
      return []
    }
    logForDebugging(`Failed to read inbox for ${agentName}: ${error}`)
    logError(error)
    throw error
  }
}

/**
 * Read only unread messages from a teammate's inbox
 * @param agentName - The agent name (not UUID) to read inbox for
 * @param teamName - Optional team name
 */
export async function readUnreadMessages(
  agentName: string,
  teamName?: string,
  verifyContext?: TeamLeadVerifyContext,
): Promise<TeammateMessage[]> {
  const messages = await readMailbox(agentName, teamName, verifyContext)
  const unread = messages.filter(m => !m.read)
  logForDebugging(
    `[TeammateMailbox] readUnreadMessages: ${unread.length} unread of ${messages.length} total`,
  )
  return unread
}

type PendingShutdownRequestEntry = {
  addressee: string
  byLead: boolean
  used: boolean
}

export type PendingPlanApprovalEntry = {
  requestId: string
  answered: boolean
  planDigest?: string
}

type HostMailboxState = {
  pendingShutdownRequests: Map<string, PendingShutdownRequestEntry>
  shownPlanDigests: Map<string, string | null>
  pendingPlanApproval: PendingPlanApprovalEntry | null
  pendingPlanApprovalsByTaskId: Map<string, PendingPlanApprovalEntry>
  spentLeadMessageIds: Set<string>
  leadSessionEpochStartMs: number
  leadEntryKeys: Map<string, KeyObject>
  processMailboxWriteLedger: Map<string, Map<string, string>>
  activeLeadVerifyKeyOverride: string | undefined
}

const fallbackMailboxHost: object = {}
const mailboxStateByHost = new WeakMap<object, HostMailboxState>()

function getHostMailboxState(): HostMailboxState {
  let host: object = fallbackMailboxHost
  try {
    const active = getBootstrapSessionHost()
    if (active) host = active
  } catch {
    // Fall back when sessionHost is mocked
  }
  let state = mailboxStateByHost.get(host)
  if (!state) {
    state = {
      pendingShutdownRequests: new Map(),
      shownPlanDigests: new Map(),
      pendingPlanApproval: null,
      pendingPlanApprovalsByTaskId: new Map(),
      spentLeadMessageIds: new Set(),
      leadSessionEpochStartMs: Date.now(),
      leadEntryKeys: new Map(),
      processMailboxWriteLedger: new Map(),
      activeLeadVerifyKeyOverride: undefined,
    }
    mailboxStateByHost.set(host, state)
  }
  return state
}

const MAX_PENDING_SHUTDOWN_REQUESTS = 200

/**
 * Official `YLr` / `d7r` (#1556) — record an outbound `shutdown_request` so a
 * subsequent `shutdown_approved` can be verified against `requestId` and
 * `!entry.used` (preventing replay/forged removal).
 */
export function recordPendingShutdownRequest(
  requestId: string,
  addressee: string,
  byLead = true,
): void {
  const { pendingShutdownRequests } = getHostMailboxState()
  pendingShutdownRequests.set(requestId, { addressee, byLead, used: false })
  if (pendingShutdownRequests.size > MAX_PENDING_SHUTDOWN_REQUESTS) {
    const entries = [...pendingShutdownRequests]
    const evict =
      entries.find(([, v]) => v.used) ??
      entries.find(([, v]) => !v.byLead) ??
      entries[0]
    if (evict) pendingShutdownRequests.delete(evict[0])
  }
}

/** Official `cUa` — roll back a recorded shutdown request if mailbox write fails. */
export function removePendingShutdownRequest(requestId: string): void {
  getHostMailboxState().pendingShutdownRequests.delete(requestId)
}

/** Official `g9o` — clear pending shutdown requests for a freshly spawned teammate. */
export function clearPendingShutdownRequestsForAddressee(
  addressee: string,
): void {
  const { pendingShutdownRequests } = getHostMailboxState()
  for (const [id, entry] of pendingShutdownRequests) {
    if (entry.addressee === addressee) {
      pendingShutdownRequests.delete(id)
    }
  }
}

/** Official `uUa` — check whether an unused shutdown request for addressee exists. */
export function hasPendingShutdownRequestForAddressee(
  requestId: string,
  addressee: string,
): boolean {
  const entry = getHostMailboxState().pendingShutdownRequests.get(requestId)
  return entry !== undefined && entry.addressee === addressee && !entry.used
}

/**
 * Official `S2t` / `sYt` (#1556 / 2.1.328) — validate and mark a
 * `shutdown_approved` requestId as used before removing the teammate. Accepts
 * either a recorded unused lead shutdown request OR a cryptographically
 * `verified` provenance.
 */
export function consumePendingShutdownRequest(
  requestId: string,
  addressee: string,
  provenance?: MailboxEntryTrust,
): boolean {
  const entry = getHostMailboxState().pendingShutdownRequests.get(requestId)
  const matchesUnused =
    entry !== undefined && entry.addressee === addressee && !entry.used
  const allowed =
    (matchesUnused && entry.byLead === true) || provenance === 'verified'
  if (entry && matchesUnused && allowed) {
    entry.used = true
  }
  return allowed
}

export function resetPendingShutdownRequestsForTesting(): void {
  getHostMailboxState().pendingShutdownRequests.clear()
}

const SESSION_TEAM_NAME_RE = /^session-[a-z0-9-]+$/

/**
 * Official 2.1.331 `Mt(e)` — returns true only for session-derived teams
 * (`session-*`) whose sanitized `config.json` is missing (ENOENT), meaning the
 * session team was cleaned up and late messages must not recreate its inbox.
 * Non-session teams return `false` immediately.
 */
async function isTeamDeleted(teamName?: string): Promise<boolean> {
  const resolved = teamName || getTeamName() || ''
  if (!resolved.startsWith('session-')) {
    return false
  }
  const sanitized = resolved.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()
  if (!SESSION_TEAM_NAME_RE.test(sanitized)) {
    return false
  }
  try {
    await stat(join(getTeamsDir(), sanitized, 'config.json'))
    return false
  } catch (err) {
    return getErrnoCode(err) === 'ENOENT'
  }
}

/**
 * densable dO / writeToMailbox (2.1.224 #9).
 *
 * Soft-fail: returns `msg_id` on success, `undefined` on any refusal/IO failure
 * (does **not** throw). Callers must check the return before reporting success —
 * densable SendMessage only emits `Message sent to … inbox` when dO returns a
 * msg_id; otherwise `{success:false, errorClass:"mailbox_write_failed"}`.
 *
 * Uses file locking to prevent race conditions when multiple agents write concurrently.
 * @param recipientName - The recipient's agent name (not UUID)
 * @param message - The message to write
 * @param teamName - Optional team name
 * @returns msg_id string on success; undefined when nothing was written
 */
export async function writeToMailbox(
  recipientName: string,
  message: Omit<TeammateMessage, 'read'>,
  teamName?: string,
): Promise<string | undefined> {
  // densable: refuse non-string text / schema-invalid payloads before any I/O;
  // log + return undefined (no throw) so tool paths can surface mailbox_write_failed.
  if (typeof message.text !== 'string') {
    const err = new Error(
      'TeammateMailbox: refused mailbox write with non-string text',
    )
    logForDebugging(
      `[TeammateMailbox] writeToMailbox: refusing schema-invalid message for ${recipientName} (non-string text)`,
    )
    logError(err)
    return undefined
  }
  try {
    toMailboxMessage({ ...message, read: false })
  } catch (validationError) {
    const detail =
      validationError instanceof Error
        ? validationError.message
        : String(validationError)
    logForDebugging(
      `[TeammateMailbox] writeToMailbox: refusing schema-invalid message for ${recipientName} (${detail})`,
    )
    // densable wraps as refused…; size-limit keeps original message for logs.
    if (
      validationError instanceof Error &&
      validationError.message.includes('exceeds')
    ) {
      logError(validationError)
    } else {
      logError(
        new Error(
          'TeammateMailbox: refused mailbox write failing schema validation',
        ),
      )
    }
    return undefined
  }

  if (await isTeamDeleted(teamName)) {
    logForDebugging(
      `[TeammateMailbox] writeToMailbox: nothing written to "${recipientName}": team "${teamName || getTeamName()}" was deleted (its config.json is gone)`,
    )
    return undefined
  }

  try {
    await ensureInboxDir(teamName)
  } catch (error) {
    logForDebugging(
      `[TeammateMailbox] writeToMailbox: failed to ensure inbox dir: ${error}`,
    )
    return undefined
  }

  const inboxPath = getInboxPath(recipientName, teamName)
  const lockFilePath = `${inboxPath}.lock`

  logForDebugging(
    `[TeammateMailbox] writeToMailbox: recipient=${recipientName}, from=${message.from}, path=${inboxPath}`,
  )

  // Ensure the inbox file exists before locking (proper-lockfile requires the file to exist)
  return withInProcessMailboxLock(inboxPath, async () => {
    try {
      await writeFile(inboxPath, '[]', { encoding: 'utf-8', flag: 'wx' })
      logForDebugging(
        `[TeammateMailbox] writeToMailbox: created new inbox file`,
      )
    } catch (error) {
      const code = getErrnoCode(error)
      if (code !== 'EEXIST') {
        logForDebugging(
          `[TeammateMailbox] writeToMailbox: failed to create inbox file: ${error}`,
        )
        // densable: only logError when not a "known" soft fs condition; still soft-fail.
        logError(error)
        return undefined
      }
    }

    let release: (() => Promise<void>) | undefined
    try {
      release = await lockfile.lock(inboxPath, {
        lockfilePath: lockFilePath,
        ...LOCK_OPTIONS,
      })

      // Re-read messages after acquiring lock to get the latest state
      const messages = await readMailboxForMutation(recipientName, teamName)

      const ids = newMailboxMessageIds()
      const draftMessage = toMailboxMessage({
        ...message,
        ...ids,
        read: false,
      })
      const leadSig = signLeadEntryForInbox(inboxPath, {
        ...draftMessage,
        msg_id: ids.msg_id,
      })
      const newMessage: TeammateMessage =
        leadSig !== undefined
          ? { ...draftMessage, lead_sig: leadSig }
          : draftMessage

      messages.push(newMessage)
      recordProcessMailboxWrite(inboxPath, newMessage)

      try {
        await writeCompactedMailbox(inboxPath, messages, 'writeToMailbox')
      } catch (writeError) {
        retireProcessMailboxWrite(inboxPath, ids.msg_id)
        throw writeError
      }
      logForDebugging(
        `[TeammateMailbox] Wrote message to ${recipientName}'s inbox from ${message.from}`,
      )
      if (await isTeamDeleted(teamName)) {
        logForDebugging(
          `[TeammateMailbox] writeToMailbox: removing ${inboxPath}: its team was deleted during this write`,
        )
        await unlink(inboxPath).catch(err => {
          if (getErrnoCode(err) !== 'ENOENT') {
            logForDebugging(
              `[TeammateMailbox] writeToMailbox: could not remove ${inboxPath}: ${err}`,
            )
          }
        })
        return undefined
      }
      const shutdownReq = isShutdownRequest(message.text)
      if (shutdownReq) {
        recordPendingShutdownRequest(
          shutdownReq.requestId,
          recipientName,
          message.from === TEAM_LEAD_NAME,
        )
      }
      return ids.msg_id
    } catch (error) {
      logForDebugging(`Failed to write to inbox for ${recipientName}: ${error}`)
      logError(error)
      return undefined
    } finally {
      if (release) {
        await release()
      }
    }
  })
}

/**
 * Mark a specific message in a teammate's inbox as read by index
 * Uses file locking to prevent race conditions
 * @param agentName - The agent name to mark message as read for
 * @param teamName - Optional team name
 * @param messageIndex - Index of the message to mark as read
 */
export async function markMessageAsReadByIndex(
  agentName: string,
  teamName: string | undefined,
  messageIndex: number,
): Promise<void> {
  const inboxPath = getInboxPath(agentName, teamName)
  logForDebugging(
    `[TeammateMailbox] markMessageAsReadByIndex called: agentName=${agentName}, teamName=${teamName}, index=${messageIndex}, path=${inboxPath}`,
  )

  const lockFilePath = `${inboxPath}.lock`

  return withInProcessMailboxLock(inboxPath, async () => {
    let release: (() => Promise<void>) | undefined
    try {
      logForDebugging(
        `[TeammateMailbox] markMessageAsReadByIndex: acquiring lock...`,
      )
      release = await lockfile.lock(inboxPath, {
        lockfilePath: lockFilePath,
        ...LOCK_OPTIONS,
      })
      logForDebugging(
        `[TeammateMailbox] markMessageAsReadByIndex: lock acquired`,
      )

      // Re-read messages after acquiring lock to get the latest state
      const messages = await readMailboxForMutation(agentName, teamName)
      logForDebugging(
        `[TeammateMailbox] markMessageAsReadByIndex: read ${messages.length} messages after lock`,
      )

      if (messageIndex < 0 || messageIndex >= messages.length) {
        logForDebugging(
          `[TeammateMailbox] markMessageAsReadByIndex: index ${messageIndex} out of bounds (${messages.length} messages)`,
        )
        return
      }

      const message = messages[messageIndex]
      if (!message || message.read) {
        logForDebugging(
          `[TeammateMailbox] markMessageAsReadByIndex: message already read or missing`,
        )
        return
      }

      messages[messageIndex] = { ...message, read: true }

      await writeCompactedMailbox(
        inboxPath,
        messages,
        'markMessageAsReadByIndex',
      )
      logForDebugging(
        `[TeammateMailbox] markMessageAsReadByIndex: marked message at index ${messageIndex} as read`,
      )
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        logForDebugging(
          `[TeammateMailbox] markMessageAsReadByIndex: file does not exist at ${inboxPath}`,
        )
        return
      }
      logForDebugging(
        `[TeammateMailbox] markMessageAsReadByIndex FAILED for ${agentName}: ${error}`,
      )
      logError(error)
    } finally {
      if (release) {
        await release()
        logForDebugging(
          `[TeammateMailbox] markMessageAsReadByIndex: lock released`,
        )
      }
    }
  })
}

export async function markMessageAsReadByIdentity(
  agentName: string,
  teamName: string | undefined,
  expectedMessage: TeammateMessage,
): Promise<boolean> {
  const inboxPath = getInboxPath(agentName, teamName)
  const lockFilePath = `${inboxPath}.lock`

  return withInProcessMailboxLock(inboxPath, async () => {
    let release: (() => Promise<void>) | undefined
    try {
      release = await lockfile.lock(inboxPath, {
        lockfilePath: lockFilePath,
        ...LOCK_OPTIONS,
      })

      const messages = await readMailboxForMutation(agentName, teamName)
      const messageIndex = messages.findIndex(message => {
        return !message.read && sameMailboxMessage(message, expectedMessage)
      })
      if (messageIndex < 0) return false

      messages[messageIndex] = { ...messages[messageIndex]!, read: true }
      await writeCompactedMailbox(
        inboxPath,
        messages,
        'markMessageAsReadByIdentity',
      )
      return true
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') return false
      logError(error)
      return false
    } finally {
      if (release) {
        await release()
      }
    }
  })
}

/**
 * Mark all messages in a teammate's inbox as read
 * Uses file locking to prevent race conditions
 * @param agentName - The agent name to mark messages as read for
 * @param teamName - Optional team name
 */
export async function markMessagesAsRead(
  agentName: string,
  teamName?: string,
  targetMessages?: readonly TeammateMessage[],
): Promise<boolean> {
  const inboxPath = getInboxPath(agentName, teamName)
  logForDebugging(
    `[TeammateMailbox] markMessagesAsRead called: agentName=${agentName}, teamName=${teamName}, path=${inboxPath}`,
  )

  const lockFilePath = `${inboxPath}.lock`

  return withInProcessMailboxLock(inboxPath, async () => {
    let release: (() => Promise<void>) | undefined
    try {
      logForDebugging(`[TeammateMailbox] markMessagesAsRead: acquiring lock...`)
      release = await lockfile.lock(inboxPath, {
        lockfilePath: lockFilePath,
        ...LOCK_OPTIONS,
      })
      logForDebugging(`[TeammateMailbox] markMessagesAsRead: lock acquired`)

      // Re-read messages after acquiring lock to get the latest state
      const messages = await readMailboxForMutation(agentName, teamName)
      logForDebugging(
        `[TeammateMailbox] markMessagesAsRead: read ${messages.length} messages after lock`,
      )

      if (messages.length === 0) {
        logForDebugging(
          `[TeammateMailbox] markMessagesAsRead: no messages to mark`,
        )
        return true
      }

      const unreadCount = count(messages, m => !m.read)
      logForDebugging(
        `[TeammateMailbox] markMessagesAsRead: ${unreadCount} unread of ${messages.length} total`,
      )

      const targetKeys =
        targetMessages === undefined
          ? null
          : new Set(targetMessages.map(mailboxMessageIdentityKey))
      // messages comes from jsonParse — fresh, unshared objects safe to mutate
      for (const m of messages) {
        if (
          targetKeys === null ||
          targetKeys.has(mailboxMessageIdentityKey(m))
        ) {
          m.read = true
        }
      }

      await writeCompactedMailbox(inboxPath, messages, 'markMessagesAsRead')
      const remainingUnreadIds = messages
        .filter(m => !m.read && m.msg_id !== undefined)
        .map(m => m.msg_id!)
      retainProcessMailboxWrites(inboxPath, remainingUnreadIds)
      logForDebugging(
        `[TeammateMailbox] markMessagesAsRead: WROTE ${unreadCount} message(s) as read to ${inboxPath}`,
      )
      return true
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        forgetProcessMailboxWrites(inboxPath)
        logForDebugging(
          `[TeammateMailbox] markMessagesAsRead: file does not exist at ${inboxPath}`,
        )
        return true
      }
      logForDebugging(
        `[TeammateMailbox] markMessagesAsRead FAILED for ${agentName}: ${error}`,
      )
      logError(error)
      return false
    } finally {
      if (release) {
        await release()
        logForDebugging(`[TeammateMailbox] markMessagesAsRead: lock released`)
      }
    }
  })
}

/**
 * Clear a teammate's inbox (delete all messages)
 * @param agentName - The agent name to clear inbox for
 * @param teamName - Optional team name
 */
export async function clearMailbox(
  agentName: string,
  teamName?: string,
): Promise<void> {
  const inboxPath = getInboxPath(agentName, teamName)

  try {
    // flag 'r+' throws ENOENT if the file doesn't exist, so we don't
    // accidentally create an inbox file that wasn't there.
    await writeFile(inboxPath, '[]', { encoding: 'utf-8', flag: 'r+' })
    forgetProcessMailboxWrites(inboxPath)
    logForDebugging(`[TeammateMailbox] Cleared inbox for ${agentName}`)
  } catch (error) {
    const code = getErrnoCode(error)
    if (code === 'ENOENT') {
      return
    }
    logForDebugging(`Failed to clear inbox for ${agentName}: ${error}`)
    logError(error)
  }
}

const ALLOWED_TEAMMATE_COLORS = new Set([
  'red',
  'blue',
  'green',
  'yellow',
  'purple',
  'orange',
  'pink',
  'cyan',
])

const MAILBOX_UNSAFE_CHARS_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional C0/C1 strip
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]|(?!(?:\u200C|\u200D|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]))[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu
const MAILBOX_COMBINING_JOINERS_RE =
  /(?:\u200C|\u200D|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])/gu
const MAILBOX_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC strip
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g

const MAILBOX_SUMMARY_CAP = 200
const MAILBOX_LINE_CAP = MAILBOX_SUMMARY_CAP * 2 + 16
const MAILBOX_ID_CAP = 256
const MAILBOX_KEY_CAP = 256
const MAILBOX_BODY_CAP = 4_000
const MAILBOX_PLAN_CAP = 40_000
const MAILBOX_DRAIN_IDLE_BUDGET = 16_000
const MAILBOX_EXTRA_JSON_CAP = 2_048
const MAILBOX_GENERIC_OBJ_CAP = 1_024
const UNKNOWN_MAILBOX_SENDER = '[unknown sender]'
const INVALID_MAILBOX_ID = '[invalid id]'
const INVALID_MAILBOX_TS = '[invalid timestamp]'
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const PERM_REQUEST_ID_RE = /^perm-[0-9]{1,20}-[0-9a-z]{1,12}$/
const PROTOCOL_REQUEST_ID_RE =
  /^(?:shutdown|plan_approval)-[0-9]{1,20}@[^@\n]{1,300}(?:@[^@\n]{1,300})?$/u
const PANE_ID_RE =
  /^(%[0-9]{1,20}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$/
const ALLOWED_BACKEND_TYPES: Record<string, true> = {
  tmux: true,
  iterm2: true,
  'in-process': true,
}

function sliceSurrogateSafe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (value.length <= maxUnits) return value
  const code = value.charCodeAt(maxUnits - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? maxUnits - 1 : maxUnits
  return value.slice(0, end)
}

/** densable `Kt` + `UH` @186789800 — strip unsafe controls/Cf and bound joiner/VS runs. */
function scrubMailboxControls(value: string): string {
  const withoutControls = value.replace(MAILBOX_UNSAFE_CHARS_RE, '')
  const joinerMatches =
    withoutControls.match(MAILBOX_COMBINING_JOINERS_RE)?.length ?? 0
  if (joinerMatches === 0) return withoutControls
  const visibleCount = [...withoutControls].length - joinerMatches
  let totalBudget = Math.max(16, Math.ceil(visibleCount / 4))
  return withoutControls
    .split('\n')
    .map(line => {
      const lineJoiners = line.match(MAILBOX_COMBINING_JOINERS_RE)?.length ?? 0
      if (lineJoiners === 0) return line
      const lineBudget = Math.max(
        8,
        Math.ceil(([...line].length - lineJoiners) / 7),
      )
      let used = 0
      return line.replace(MAILBOX_COMBINING_JOINERS_RE, ch =>
        used++ < lineBudget && totalBudget-- > 0 ? ch : '',
      )
    })
    .join('\n')
}

function boundMailboxString(value: string, maxUnits: number): string {
  const cleaned = scrubMailboxControls(value)
  const sliced = sliceSurrogateSafe(cleaned, maxUnits)
  return sliced.length >= cleaned.length ? sliced : scrubMailboxControls(sliced)
}

/** densable `fm` @186789800 */
function sanitizeMailboxLine(value: string, maxUnits: number): string {
  return boundMailboxString(value, maxUnits).replace(/\s+/g, ' ').trim()
}

/** densable `EQ` @186780900 */
function sanitizeMailboxSummary(summary: string | undefined): string {
  if (!summary) return ''
  const singleLine = summary
    .replace(MAILBOX_ANSI_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return boundMailboxString(singleLine, MAILBOX_SUMMARY_CAP)
}

function isAllowedTeammateColor(color: string | undefined): color is string {
  return typeof color === 'string' && ALLOWED_TEAMMATE_COLORS.has(color)
}

function sanitizeMailboxBody(value: string, maxUnits: number): string {
  const cleaned = scrubMailboxControls(value)
  const sliced = sliceSurrogateSafe(cleaned, maxUnits)
  if (sliced.length >= cleaned.length) return cleaned
  return `${scrubMailboxControls(sliced)}\n[truncated]`
}

function sanitizeGenericJsonValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string')
    return boundMailboxString(value, MAILBOX_KEY_CAP)
  if (value === null || typeof value !== 'object') return value
  if (depth <= 0) return null
  if (Array.isArray(value)) {
    return value.map(item => sanitizeGenericJsonValue(item, depth - 1))
  }
  const entries: Array<[string, unknown]> = []
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    entries.push([
      boundMailboxString(k, MAILBOX_KEY_CAP),
      sanitizeGenericJsonValue(v, depth - 1),
    ])
  }
  return Object.fromEntries(entries)
}

type MailboxFieldSpec =
  | { kind: 'envelope-pinned-id' }
  | { kind: 'id' }
  | { kind: 'request-id' }
  | { kind: 'pane-id' }
  | { kind: 'backend-type' }
  | { kind: 'timestamp' }
  | { kind: 'line' }
  | { kind: 'body'; bound: number }
  | { kind: 'generic' }

const MAILBOX_PROTOCOL_SCHEMAS = new Map<
  string,
  Record<string, MailboxFieldSpec>
>([
  [
    'plan_approval_request',
    {
      from: { kind: 'envelope-pinned-id' },
      timestamp: { kind: 'timestamp' },
      planFilePath: { kind: 'id' },
      planContent: { kind: 'body', bound: MAILBOX_PLAN_CAP },
      requestId: { kind: 'request-id' },
    },
  ],
  [
    'plan_approval_response',
    {
      requestId: { kind: 'request-id' },
      approved: { kind: 'generic' },
      feedback: { kind: 'body', bound: MAILBOX_BODY_CAP },
      timestamp: { kind: 'timestamp' },
      permissionMode: { kind: 'generic' },
    },
  ],
  [
    'shutdown_request',
    {
      requestId: { kind: 'request-id' },
      from: { kind: 'envelope-pinned-id' },
      reason: { kind: 'body', bound: MAILBOX_LINE_CAP },
      timestamp: { kind: 'timestamp' },
    },
  ],
  [
    'shutdown_approved',
    {
      requestId: { kind: 'request-id' },
      from: { kind: 'envelope-pinned-id' },
      timestamp: { kind: 'timestamp' },
      paneId: { kind: 'pane-id' },
      backendType: { kind: 'backend-type' },
    },
  ],
  [
    'shutdown_rejected',
    {
      requestId: { kind: 'request-id' },
      from: { kind: 'envelope-pinned-id' },
      reason: { kind: 'body', bound: MAILBOX_LINE_CAP },
      timestamp: { kind: 'timestamp' },
    },
  ],
  [
    'task_assignment',
    {
      taskId: { kind: 'id' },
      subject: { kind: 'line' },
      description: { kind: 'body', bound: MAILBOX_BODY_CAP },
      assignedBy: { kind: 'envelope-pinned-id' },
      timestamp: { kind: 'timestamp' },
    },
  ],
  [
    'task_completed',
    {
      from: { kind: 'envelope-pinned-id' },
      taskId: { kind: 'id' },
      taskSubject: { kind: 'line' },
      timestamp: { kind: 'timestamp' },
    },
  ],
  [
    'teammate_terminated',
    {
      message: { kind: 'body', bound: MAILBOX_BODY_CAP },
    },
  ],
  [
    'idle_notification',
    {
      from: { kind: 'envelope-pinned-id' },
      timestamp: { kind: 'timestamp' },
      idleReason: { kind: 'generic' },
      summary: { kind: 'line' },
      completedTaskId: { kind: 'id' },
      completedStatus: { kind: 'generic' },
      failureReason: { kind: 'body', bound: MAILBOX_SUMMARY_CAP },
      result: { kind: 'body', bound: MAILBOX_BODY_CAP },
    },
  ],
])

function sanitizeMailboxField(
  spec: MailboxFieldSpec,
  value: unknown,
  envelopeFrom: string | undefined,
): unknown {
  if (spec.kind === 'generic') {
    const out =
      typeof value === 'string'
        ? boundMailboxString(value, MAILBOX_KEY_CAP)
        : sanitizeGenericJsonValue(value, 4)
    if (
      out !== null &&
      typeof out === 'object' &&
      jsonStringify(out).length > MAILBOX_GENERIC_OBJ_CAP
    ) {
      return null
    }
    return out
  }
  if (typeof value !== 'string') {
    switch (spec.kind) {
      case 'envelope-pinned-id':
        return (
          (typeof envelopeFrom === 'string'
            ? sanitizeMailboxLine(envelopeFrom, MAILBOX_ID_CAP) ||
              UNKNOWN_MAILBOX_SENDER
            : undefined) ?? INVALID_MAILBOX_ID
        )
      case 'id':
      case 'request-id':
      case 'pane-id':
      case 'backend-type':
        return INVALID_MAILBOX_ID
      case 'timestamp':
        return INVALID_MAILBOX_TS
      case 'line':
      case 'body':
        return ''
    }
  }
  switch (spec.kind) {
    case 'id':
      return sanitizeMailboxLine(value, MAILBOX_ID_CAP)
    case 'request-id':
      return !value.includes('\n') &&
        !value.includes('\r') &&
        scrubMailboxControls(value) === value &&
        [...value].length <= 320 &&
        (PERM_REQUEST_ID_RE.test(value) || PROTOCOL_REQUEST_ID_RE.test(value))
        ? value
        : INVALID_MAILBOX_ID
    case 'pane-id':
      return PANE_ID_RE.test(value) ? value : INVALID_MAILBOX_ID
    case 'backend-type':
      return Object.hasOwn(ALLOWED_BACKEND_TYPES, value)
        ? value
        : INVALID_MAILBOX_ID
    case 'envelope-pinned-id': {
      const id = sanitizeMailboxLine(value, MAILBOX_ID_CAP)
      const pinned =
        typeof envelopeFrom === 'string'
          ? sanitizeMailboxLine(envelopeFrom, MAILBOX_ID_CAP) ||
            UNKNOWN_MAILBOX_SENDER
          : undefined
      return pinned !== undefined && id !== pinned ? pinned : id
    }
    case 'timestamp':
      return ISO_TIMESTAMP_RE.test(value) ? value : INVALID_MAILBOX_TS
    case 'line':
      return sanitizeMailboxLine(value, MAILBOX_LINE_CAP)
    case 'body':
      return sanitizeMailboxBody(value, spec.bound)
  }
}

/** densable `Zhn` / `B3` @186785000–@186790250 — canonicalize structured protocol frames & pin `from`. */
function canonicalizeMailboxProtocolFrame(
  text: string,
  envelopeFrom: string | undefined,
): string | null {
  if (!/^\s*\{/.test(text)) return null
  let parsed: unknown
  try {
    parsed = jsonParse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  const record = parsed as Record<string, unknown>
  const frameType = record.type
  const schema =
    typeof frameType === 'string'
      ? MAILBOX_PROTOCOL_SCHEMAS.get(frameType)
      : undefined
  if (!schema) return null
  const knownKeys = new Set(Object.keys(schema))
  const entries: Array<[string, unknown]> = []
  let extraBudget = 0
  for (const [key, rawVal] of Object.entries(record)) {
    if (key === 'type') {
      entries.push([key, frameType])
      continue
    }
    if (knownKeys.has(key)) {
      entries.push([
        key,
        sanitizeMailboxField(schema[key]!, rawVal, envelopeFrom),
      ])
      continue
    }
    const cleanKey = boundMailboxString(key, MAILBOX_KEY_CAP)
    if (cleanKey === 'type' || knownKeys.has(cleanKey)) continue
    const cleanVal = sanitizeGenericJsonValue(rawVal, 4)
    const cost = jsonStringify(cleanVal).length + cleanKey.length
    if (extraBudget + cost > MAILBOX_EXTRA_JSON_CAP) continue
    extraBudget += cost
    entries.push([cleanKey, cleanVal])
  }
  const serialized = jsonStringify(Object.fromEntries(entries))
  return serialized === text ? null : serialized
}

function canonicalizeMailboxBatch<
  T extends { from: string; text: string; provenance?: string },
>(messages: readonly T[]): T[] {
  const out = messages.slice()
  const idleEntries: Array<{
    index: number
    recency: number
    parsed: Record<string, unknown>
  }> = []
  const now = Date.now()
  for (let i = 0; i < out.length; i++) {
    const entry = out[i]!
    const rewritten = canonicalizeMailboxProtocolFrame(entry.text, entry.from)
    const nextText = rewritten ?? entry.text
    if (nextText !== entry.text) {
      out[i] = { ...entry, text: nextText }
    }
    if (/^\s*\{/.test(nextText)) {
      try {
        const parsed = jsonParse(nextText)
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).type === 'idle_notification' &&
          typeof (parsed as Record<string, unknown>).result === 'string' &&
          Boolean((parsed as Record<string, unknown>).result)
        ) {
          const ts = Date.parse(
            String((parsed as Record<string, unknown>).timestamp ?? ''),
          )
          idleEntries.push({
            index: i,
            recency: Number.isNaN(ts)
              ? Number.NEGATIVE_INFINITY
              : Math.min(ts, now),
            parsed: parsed as Record<string, unknown>,
          })
        }
      } catch {
        // ignore
      }
    }
  }
  idleEntries.sort((a, b) => b.recency - a.recency || b.index - a.index)
  let budget = MAILBOX_DRAIN_IDLE_BUDGET
  for (const { index, parsed } of idleEntries) {
    const current = out[index]!
    if (current.text.length <= budget) {
      budget -= current.text.length
      continue
    }
    const base = { ...parsed, result: '[result truncated]' }
    const truncated = jsonStringify(base)
    if (truncated.length < current.text.length) {
      budget = Math.max(0, budget - truncated.length)
      out[index] = { ...current, text: truncated }
    } else {
      budget = Math.max(0, budget - current.text.length)
    }
  }
  return out
}

/**
 * densable iBt / cZt @186780699 — single teammate-message envelope (`eet` body
 * scrub + up to 4 rounds of `B3` protocol-frame re-canonicalization).
 */
export function formatTeammateMessage(entry: {
  from: string
  text: string
  color?: string
  summary?: string
  isVerified?: boolean
  provenance?: string
}): string {
  const colorAttr = isAllowedTeammateColor(entry.color)
    ? ` color="${entry.color}"`
    : ''
  const cleanSummary = sanitizeMailboxSummary(entry.summary)
  const summaryAttr = cleanSummary
    ? ` summary="${escapeXmlAttr(cleanSummary)}"`
    : ''
  const senderId =
    sanitizeMailboxLine(entry.from, MAILBOX_ID_CAP) || UNKNOWN_MAILBOX_SENDER
  const verifiedAttr =
    entry.isVerified === false || entry.provenance === 'forged'
      ? ' verified="false"'
      : ''
  let text = scrubRelayEnvelopeBody(entry.text)
  if (text !== entry.text) {
    for (let round = 0; round < 4; round++) {
      const recanon = canonicalizeMailboxProtocolFrame(text, entry.from) ?? text
      const next = scrubRelayEnvelopeBody(recanon)
      if (next === text) break
      text = next
    }
  }
  return `<${TEAMMATE_MESSAGE_TAG} teammate_id="${escapeXmlAttr(senderId)}"${colorAttr}${summaryAttr}${verifiedAttr}>\n${text}\n</${TEAMMATE_MESSAGE_TAG}>`
}

/**
 * densable Gxe / cZt + jot @186780852 — canonicalize protocol frames (`Xis`),
 * format teammate messages as XML, and when recipient is the team lead
 * (`recipientIsLead`), wrap with peer `midTurn:false` laundering note.
 */
export function formatTeammateMessages(
  messages: Array<{
    from: string
    text: string
    timestamp: string
    color?: string
    summary?: string
    isVerified?: boolean
    provenance?: string
  }>,
  opts?: { recipientIsLead?: boolean },
): string {
  const canonicalized = canonicalizeMailboxBatch(messages)
  const body = canonicalized.map(formatTeammateMessage).join('\n\n')
  if (!opts?.recipientIsLead || !body) {
    return body
  }
  // Lazy require avoids cycle with messages.ts → getTeammateMailbox().
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { wrapPeerOriginText } =
    require('./messages.js') as typeof import('./messages.js')
  return wrapPeerOriginText(body, {
    midTurn: false,
    lineage: 'descendant',
  })
}

/**
 * Structured message sent when a teammate becomes idle (via Stop hook)
 */
export type IdleNotificationMessage = {
  type: 'idle_notification'
  from: string
  timestamp: string
  /** Why the agent went idle */
  idleReason?: 'available' | 'interrupted' | 'failed'
  /** Brief summary of the last DM sent this turn (if any) */
  summary?: string
  /** Final assistant text from the turn that just ended. densable `IMe` `result`. */
  result?: string
  completedTaskId?: string
  completedStatus?: 'resolved' | 'blocked' | 'failed'
  failureReason?: string
}

/** densable `RP` — UTF-16 unit cap used by `lyr` → `ce(s, RP)`. */
export const IDLE_RESULT_CHAR_CAP = 4000

/**
 * densable `lt` / `pt`.
 * `pt = new RegExp(lt.source, "gu")`. Keeps ZWNJ/ZWJ/VS (those go to `yt`).
 */
const IDLE_RESULT_INVISIBLE_UNIT =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: official lt @181667150
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: official lt keeps ZWNJ/ZWJ/VS for yt
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]|(?![\u200C\u200D\uFE00-\uFE0F\u{E0100}-\u{E01EF}])[\p{Cf}\p{Default_Ignorable_Code_Point}]/u
const IDLE_RESULT_INVISIBLE = new RegExp(
  IDLE_RESULT_INVISIBLE_UNIT.source,
  'gu',
)

/** densable `Z` — joiners / variation selectors budgeted by `yt`. */
const IDLE_RESULT_JOINER_OR_VS =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: official Z @181667305 includes ZWJ
  /[\u200C\u200D\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu

/** densable `ct` / `mt` / `ft` / `gt` */
const IDLE_RESULT_JOINER_LINE_CAP = 8
const IDLE_RESULT_JOINER_PER = 7
const IDLE_RESULT_JOINER_MIN = 16
const IDLE_RESULT_JOINER_DIV = 4

/** densable `f` — UTF-16le round-trip after a mid-pair slice. */
function roundtripIdleResultUtf16(text: string): string {
  return Buffer.from(text, 'utf16le').toString('utf16le')
}

/**
 * densable `yt`.
 * Caps ZWNJ/ZWJ/VS: global `max(16, ceil(other/4))`, per line
 * `max(8, ceil(other/7))`.
 */
function capIdleResultJoiners(text: string): string {
  const joinerCount = (text.match(IDLE_RESULT_JOINER_OR_VS) ?? []).length
  const otherCount = [...text].length - joinerCount
  let budget = Math.max(
    IDLE_RESULT_JOINER_MIN,
    Math.ceil(otherCount / IDLE_RESULT_JOINER_DIV),
  )
  return text
    .split('\n')
    .map(line => {
      const lineJoiners = (line.match(IDLE_RESULT_JOINER_OR_VS) ?? []).length
      const lineOther = [...line].length - lineJoiners
      const lineCap = Math.max(
        IDLE_RESULT_JOINER_LINE_CAP,
        Math.ceil(lineOther / IDLE_RESULT_JOINER_PER),
      )
      let kept = 0
      return line.replace(IDLE_RESULT_JOINER_OR_VS, joiner =>
        kept++ < lineCap && budget-- > 0 ? joiner : '',
      )
    })
    .join('\n')
}

/** densable `xP` */
export function sanitizeIdleResultText(text: string): string {
  return capIdleResultJoiners(text.replace(IDLE_RESULT_INVISIBLE, ''))
}

/** densable `$e` */
export function trimSanitizeIdleResult(text: string): string {
  return sanitizeIdleResultText(text.trim())
}

/** densable `ce` */
export function sliceIdleResultUtf16(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  const sliced = text.slice(0, max)
  const last = sliced.charCodeAt(max - 1)
  return roundtripIdleResultUtf16(
    last >= 55296 && last <= 56319 ? sliced.slice(0, -1) : sliced,
  )
}

/**
 * densable `lyr`. Empty after `$e` is `""` (IMe then `|| void 0`).
 * `senderReachable` default matches `lyr(e, t=!0)`.
 */
export function formatIdleNotificationResult(
  result: string | undefined,
  senderReachable = true,
): string {
  const sanitized = result ? trimSanitizeIdleResult(result) : ''
  if (!sanitized) return ''
  const sliced = sliceIdleResultUtf16(sanitized, IDLE_RESULT_CHAR_CAP)
  if (sliced.length >= sanitized.length) return sliced
  const visible = sanitizeIdleResultText(sliced)
  return senderReachable
    ? `${visible}\n[result truncated \u2014 ask the agent for the rest via ${SEND_MESSAGE_TOOL_NAME}]`
    : `${visible}\n[result truncated]`
}

/**
 * Creates an idle notification message to send to the team leader.
 * densable `IMe`: `result` is `lyr(...) || void 0`.
 * `summary` is `t?.summary ? xP(t.summary) : void 0`.
 * `failureReason` stays unwrapped: gold `e5e(...)` body was not extracted.
 */
export function createIdleNotification(
  agentId: string,
  options?: {
    idleReason?: IdleNotificationMessage['idleReason']
    summary?: string
    result?: string
    completedTaskId?: string
    completedStatus?: 'resolved' | 'blocked' | 'failed'
    failureReason?: string
    /** densable `IMe` `senderReachable`; not a mailbox field. */
    senderReachable?: boolean
  },
): IdleNotificationMessage {
  const senderReachable =
    options?.senderReachable ?? options?.idleReason !== 'failed'
  const result =
    formatIdleNotificationResult(options?.result, senderReachable) || undefined
  return {
    type: 'idle_notification',
    from: agentId,
    timestamp: new Date().toISOString(),
    idleReason: options?.idleReason,
    summary: options?.summary
      ? sanitizeIdleResultText(options.summary)
      : undefined,
    result,
    completedTaskId: options?.completedTaskId,
    completedStatus: options?.completedStatus,
    failureReason: options?.failureReason,
  }
}

/**
 * Checks if a message text contains an idle notification
 */
export function isIdleNotification(
  messageText: string,
): IdleNotificationMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'idle_notification') {
      return parsed as IdleNotificationMessage
    }
  } catch {
    // Not JSON or not a valid idle notification
  }
  return null
}

/**
 * Permission request message sent from worker to leader via mailbox.
 * Field names align with SDK `can_use_tool` (snake_case).
 */
export type PermissionRequestMessage = {
  type: 'permission_request'
  request_id: string
  agent_id: string
  tool_name: string
  tool_use_id: string
  description: string
  input: Record<string, unknown>
  permission_suggestions: unknown[]
}

/**
 * Permission response message sent from leader to worker via mailbox.
 * Shape mirrors SDK ControlResponseSchema / ControlErrorResponseSchema.
 */
export type PermissionResponseMessage =
  | {
      type: 'permission_response'
      request_id: string
      subtype: 'success'
      response?: {
        updated_input?: Record<string, unknown>
        permission_updates?: unknown[]
      }
    }
  | {
      type: 'permission_response'
      request_id: string
      subtype: 'error'
      error: string
    }

/**
 * Creates a permission request message to send to the team leader
 */
export function createPermissionRequestMessage(params: {
  request_id: string
  agent_id: string
  tool_name: string
  tool_use_id: string
  description: string
  input: Record<string, unknown>
  permission_suggestions?: unknown[]
}): PermissionRequestMessage {
  return {
    type: 'permission_request',
    request_id: params.request_id,
    agent_id: params.agent_id,
    tool_name: params.tool_name,
    tool_use_id: params.tool_use_id,
    description: params.description,
    input: params.input,
    permission_suggestions: params.permission_suggestions || [],
  }
}

/**
 * Creates a permission response message to send back to a worker
 */
export function createPermissionResponseMessage(params: {
  request_id: string
  subtype: 'success' | 'error'
  error?: string
  updated_input?: Record<string, unknown>
  permission_updates?: unknown[]
}): PermissionResponseMessage {
  if (params.subtype === 'error') {
    return {
      type: 'permission_response',
      request_id: params.request_id,
      subtype: 'error',
      error: params.error || 'Permission denied',
    }
  }
  return {
    type: 'permission_response',
    request_id: params.request_id,
    subtype: 'success',
    response: {
      updated_input: params.updated_input,
      permission_updates: params.permission_updates,
    },
  }
}

/**
 * Checks if a message text contains a permission request
 */
export function isPermissionRequest(
  messageText: string,
): PermissionRequestMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'permission_request') {
      return parsed as PermissionRequestMessage
    }
  } catch {
    // Not JSON or not a valid permission request
  }
  return null
}

/**
 * Checks if a message text contains a permission response
 */
export function isPermissionResponse(
  messageText: string,
): PermissionResponseMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'permission_response') {
      return parsed as PermissionResponseMessage
    }
  } catch {
    // Not JSON or not a valid permission response
  }
  return null
}

/**
 * Sandbox permission request message sent from worker to leader via mailbox
 * This is triggered when sandbox runtime detects a network access to a non-allowed host
 */
export type SandboxPermissionRequestMessage = {
  type: 'sandbox_permission_request'
  /** Unique identifier for this request */
  requestId: string
  /** Worker's CLAUDE_CODE_AGENT_ID */
  workerId: string
  /** Worker's CLAUDE_CODE_AGENT_NAME */
  workerName: string
  /** Worker's CLAUDE_CODE_AGENT_COLOR */
  workerColor?: string
  /** The host pattern requesting network access */
  hostPattern: {
    host: string
  }
  /** Timestamp when request was created */
  createdAt: number
}

/**
 * Sandbox permission response message sent from leader to worker via mailbox
 */
export type SandboxPermissionResponseMessage = {
  type: 'sandbox_permission_response'
  /** ID of the request this responds to */
  requestId: string
  /** The host that was approved/denied */
  host: string
  /** Whether the connection is allowed */
  allow: boolean
  /** Timestamp when response was created */
  timestamp: string
}

/**
 * Creates a sandbox permission request message to send to the team leader
 */
export function createSandboxPermissionRequestMessage(params: {
  requestId: string
  workerId: string
  workerName: string
  workerColor?: string
  host: string
}): SandboxPermissionRequestMessage {
  return {
    type: 'sandbox_permission_request',
    requestId: params.requestId,
    workerId: params.workerId,
    workerName: params.workerName,
    workerColor: params.workerColor,
    hostPattern: { host: params.host },
    createdAt: Date.now(),
  }
}

/**
 * Creates a sandbox permission response message to send back to a worker
 */
export function createSandboxPermissionResponseMessage(params: {
  requestId: string
  host: string
  allow: boolean
}): SandboxPermissionResponseMessage {
  return {
    type: 'sandbox_permission_response',
    requestId: params.requestId,
    host: params.host,
    allow: params.allow,
    timestamp: new Date().toISOString(),
  }
}

/**
 * Checks if a message text contains a sandbox permission request
 */
export function isSandboxPermissionRequest(
  messageText: string,
): SandboxPermissionRequestMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'sandbox_permission_request') {
      return parsed as SandboxPermissionRequestMessage
    }
  } catch {
    // Not JSON or not a valid sandbox permission request
  }
  return null
}

/**
 * Checks if a message text contains a sandbox permission response
 */
export function isSandboxPermissionResponse(
  messageText: string,
): SandboxPermissionResponseMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'sandbox_permission_response') {
      return parsed as SandboxPermissionResponseMessage
    }
  } catch {
    // Not JSON or not a valid sandbox permission response
  }
  return null
}

/**
 * Message sent when a teammate requests plan approval from the team leader
 */
export const PlanApprovalRequestMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('plan_approval_request'),
    from: z.string(),
    timestamp: z.string(),
    planFilePath: z.string(),
    planContent: z.string(),
    requestId: z.string(),
  }),
)

export type PlanApprovalRequestMessage = z.infer<
  ReturnType<typeof PlanApprovalRequestMessageSchema>
>

/**
 * Message sent by the team leader in response to a plan approval request
 */
export const PlanApprovalResponseMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('plan_approval_response'),
    requestId: z.string(),
    approved: z.boolean(),
    feedback: z.string().optional(),
    timestamp: z.string(),
    permissionMode: PermissionModeSchema().optional(),
    planDigest: z.string().optional(),
  }),
)

export type PlanApprovalResponseMessage = z.infer<
  ReturnType<typeof PlanApprovalResponseMessageSchema>
>

const MAX_SHOWN_PLAN_DIGESTS = 1024

/** Official 2.1.331 `Dgo` — SHA-256 hex digest of a plan's content. */
export function computePlanDigest(planContent: string): string {
  return createHash('sha256').update(planContent).digest('hex')
}

/**
 * Official 2.1.331 `ydr` — record the digest of a plan shown to the lead for
 * `requestId`. If a second plan arrives under the same `requestId` with a
 * different digest, mark the slot `null` so approval is refused.
 */
export function recordShownPlanDigest(
  requestId: string,
  planContent: string,
): void {
  const { shownPlanDigests } = getHostMailboxState()
  const digest = computePlanDigest(planContent)
  const existing = shownPlanDigests.get(requestId)
  if (existing === undefined) {
    if (shownPlanDigests.size < MAX_SHOWN_PLAN_DIGESTS) {
      shownPlanDigests.set(requestId, digest)
    } else {
      logForDebugging(
        '[planDigest] The record of shown plans is full, so an approval of a new plan request will be refused until the conversation is cleared',
        { level: 'warn' },
      )
    }
  } else if (existing !== digest) {
    shownPlanDigests.set(requestId, null)
  }
}

/** Official 2.1.331 `fnl` — look up the unambiguous plan digest for `requestId`. */
export function getShownPlanDigest(requestId: string): string | undefined {
  return getHostMailboxState().shownPlanDigests.get(requestId) ?? undefined
}

/** Official 2.1.331 `pnl` — invalidate all recorded plan digests without evicting keys. */
export function invalidateAllShownPlanDigests(): void {
  const { shownPlanDigests } = getHostMailboxState()
  for (const key of shownPlanDigests.keys()) {
    shownPlanDigests.set(key, null)
  }
}

/** Official 2.1.331 `Sdr` — clear all recorded plan digests (e.g. on `/clear` or in tests). */
export function clearShownPlanDigests(): void {
  getHostMailboxState().shownPlanDigests.clear()
}

/**
 * Official 2.1.337 (`Do().teamPermissions.pendingPlanApproval` / in-process
 * task binding): read the active pending plan approval binding entry.
 */
export function getPendingPlanApproval(
  taskId?: string,
): PendingPlanApprovalEntry | undefined {
  const state = getHostMailboxState()
  if (taskId !== undefined) {
    return state.pendingPlanApprovalsByTaskId.get(taskId)
  }
  return state.pendingPlanApproval ?? undefined
}

/**
 * Record or clear the active pending plan approval request binding (requestId
 * and optional SHA-256 planDigest) for a pane or in-process teammate.
 */
export function setPendingPlanApproval(
  entry: PendingPlanApprovalEntry | null,
  taskId?: string,
): void {
  const state = getHostMailboxState()
  if (taskId !== undefined) {
    if (entry === null) {
      state.pendingPlanApprovalsByTaskId.delete(taskId)
    } else {
      state.pendingPlanApprovalsByTaskId.set(taskId, { ...entry })
    }
    return
  }
  state.pendingPlanApproval = entry ? { ...entry } : null
}

/** Mark the active pending plan approval entry as answered to block replay. */
export function markPendingPlanApprovalAnswered(taskId?: string): void {
  const state = getHostMailboxState()
  if (taskId !== undefined) {
    const existing = state.pendingPlanApprovalsByTaskId.get(taskId)
    if (existing) {
      state.pendingPlanApprovalsByTaskId.set(taskId, {
        ...existing,
        answered: true,
      })
    }
    return
  }
  if (state.pendingPlanApproval) {
    state.pendingPlanApproval = {
      ...state.pendingPlanApproval,
      answered: true,
    }
  }
}

export type PlanApprovalBindingResult =
  | 'bound'
  | 'unbound'
  | 'already_answered'
  | 'mismatch'
  | 'plan_digest_mismatch'

/**
 * Official 2.1.331 `CEo` — verify that an inbound `plan_approval_response`
 * matches the teammate's pending plan approval request and (when required) its
 * SHA-256 `planDigest`.
 */
export function verifyPlanApprovalBinding(
  pending:
    | {
        requestId: string
        answered: boolean
        planDigest?: string
      }
    | undefined,
  response: Pick<
    PlanApprovalResponseMessage,
    'requestId' | 'approved' | 'planDigest'
  >,
  requireDigest = false,
): PlanApprovalBindingResult {
  if (!pending) return 'unbound'
  if (pending.answered) return 'already_answered'
  if (pending.requestId !== response.requestId) return 'mismatch'
  const digestMatches =
    response.planDigest !== undefined &&
    response.planDigest === pending.planDigest
  return requireDigest && response.approved && !digestMatches
    ? 'plan_digest_mismatch'
    : 'bound'
}

/**
 * Shutdown request message sent from leader to teammate via mailbox
 */
export const ShutdownRequestMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('shutdown_request'),
    requestId: z.string(),
    from: z.string(),
    reason: z.string().optional(),
    timestamp: z.string(),
  }),
)

export type ShutdownRequestMessage = z.infer<
  ReturnType<typeof ShutdownRequestMessageSchema>
>

/**
 * Shutdown approved message sent from teammate to leader via mailbox
 */
export const ShutdownApprovedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('shutdown_approved'),
    requestId: z.string(),
    from: z.string(),
    timestamp: z.string(),
    paneId: z.string().optional(),
    backendType: z.string().optional(),
  }),
)

export type ShutdownApprovedMessage = z.infer<
  ReturnType<typeof ShutdownApprovedMessageSchema>
>

/**
 * Shutdown rejected message sent from teammate to leader via mailbox
 */
export const ShutdownRejectedMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('shutdown_rejected'),
    requestId: z.string(),
    from: z.string(),
    reason: z.string(),
    timestamp: z.string(),
  }),
)

export type ShutdownRejectedMessage = z.infer<
  ReturnType<typeof ShutdownRejectedMessageSchema>
>

/**
 * Creates a shutdown request message to send to a teammate
 */
export function createShutdownRequestMessage(params: {
  requestId: string
  from: string
  reason?: string
}): ShutdownRequestMessage {
  return {
    type: 'shutdown_request',
    requestId: params.requestId,
    from: params.from,
    reason: params.reason,
    timestamp: new Date().toISOString(),
  }
}

/**
 * Creates a shutdown approved message to send to the team leader
 */
export function createShutdownApprovedMessage(params: {
  requestId: string
  from: string
  paneId?: string
  backendType?: BackendType
}): ShutdownApprovedMessage {
  return {
    type: 'shutdown_approved',
    requestId: params.requestId,
    from: params.from,
    timestamp: new Date().toISOString(),
    paneId: params.paneId,
    backendType: params.backendType,
  }
}

/**
 * Creates a shutdown rejected message to send to the team leader
 */
export function createShutdownRejectedMessage(params: {
  requestId: string
  from: string
  reason: string
}): ShutdownRejectedMessage {
  return {
    type: 'shutdown_rejected',
    requestId: params.requestId,
    from: params.from,
    reason: params.reason,
    timestamp: new Date().toISOString(),
  }
}

/**
 * Sends a shutdown request to a teammate's mailbox.
 * This is the core logic extracted for reuse by both the tool and UI components.
 *
 * @param targetName - Name of the teammate to send shutdown request to
 * @param teamName - Optional team name (defaults to CLAUDE_CODE_TEAM_NAME env var)
 * @param reason - Optional reason for the shutdown request
 * @returns The request ID and target name
 */
export async function sendShutdownRequestToMailbox(
  targetName: string,
  teamName?: string,
  reason?: string,
): Promise<{ requestId: string; target: string }> {
  const resolvedTeamName = teamName || getTeamName()

  // Get sender name (supports in-process teammates via AsyncLocalStorage)
  const senderName = getAgentName() || TEAM_LEAD_NAME

  // Generate a deterministic request ID for this shutdown request
  const requestId = generateRequestId('shutdown', targetName)
  recordPendingShutdownRequest(
    requestId,
    targetName,
    senderName === TEAM_LEAD_NAME,
  )

  // Create and send the shutdown request message
  const shutdownMessage = createShutdownRequestMessage({
    requestId,
    from: senderName,
    reason,
  })

  // densable dO soft-fail — still return requestId for UI correlation; caller
  // may not observe write failure. Prefer SendMessageTool which checks msg_id.
  const msgId = await writeToMailbox(
    targetName,
    {
      from: senderName,
      text: jsonStringify(shutdownMessage),
      timestamp: new Date().toISOString(),
      color: getTeammateColor(),
    },
    resolvedTeamName,
  )
  if (msgId === undefined) {
    logForDebugging(
      `[TeammateMailbox] sendShutdownRequestToMailbox FAILED for ${targetName} requestId=${requestId}`,
    )
  }

  return { requestId, target: targetName }
}

/**
 * Checks if a message text contains a shutdown request
 */
export function isShutdownRequest(
  messageText: string,
): ShutdownRequestMessage | null {
  try {
    const result = ShutdownRequestMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (result.success) return result.data
  } catch {
    // Not JSON
  }
  return null
}

/**
 * Checks if a message text contains a plan approval request
 */
export function isPlanApprovalRequest(
  messageText: string,
): PlanApprovalRequestMessage | null {
  try {
    const result = PlanApprovalRequestMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (result.success) return result.data
  } catch {
    // Not JSON
  }
  return null
}

/**
 * Checks if a message text contains a shutdown approved message
 */
export function isShutdownApproved(
  messageText: string,
): ShutdownApprovedMessage | null {
  try {
    const result = ShutdownApprovedMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (result.success) return result.data
  } catch {
    // Not JSON
  }
  return null
}

/**
 * Checks if a message text contains a shutdown rejected message
 */
export function isShutdownRejected(
  messageText: string,
): ShutdownRejectedMessage | null {
  try {
    const result = ShutdownRejectedMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (result.success) return result.data
  } catch {
    // Not JSON
  }
  return null
}

/**
 * Checks if a message text contains a plan approval response
 */
export function isPlanApprovalResponse(
  messageText: string,
): PlanApprovalResponseMessage | null {
  try {
    const result = PlanApprovalResponseMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (result.success) return result.data
  } catch {
    // Not JSON
  }
  return null
}

/**
 * Task assignment message sent when a task is assigned to a teammate
 */
export type TaskAssignmentMessage = {
  type: 'task_assignment'
  taskId: string
  subject: string
  description: string
  assignedBy: string
  timestamp: string
}

/**
 * Checks if a message text contains a task assignment
 */
export function isTaskAssignment(
  messageText: string,
): TaskAssignmentMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'task_assignment') {
      return parsed as TaskAssignmentMessage
    }
  } catch {
    // Not JSON or not a valid task assignment
  }
  return null
}

/**
 * Team permission update message sent from leader to teammates via mailbox
 * Broadcasts a permission update that applies to all teammates
 */
export type TeamPermissionUpdateMessage = {
  type: 'team_permission_update'
  /** The permission update to apply */
  permissionUpdate: {
    type: 'addRules'
    rules: Array<{ toolName: string; ruleContent?: string }>
    behavior: 'allow' | 'deny' | 'ask'
    destination: 'session'
  }
  /** The directory path that was allowed */
  directoryPath: string
  /** The tool name this applies to */
  toolName: string
}

/**
 * Checks if a message text contains a team permission update
 */
export function isTeamPermissionUpdate(
  messageText: string,
): TeamPermissionUpdateMessage | null {
  try {
    const parsed = jsonParse(messageText)
    if (parsed && parsed.type === 'team_permission_update') {
      return parsed as TeamPermissionUpdateMessage
    }
  } catch {
    // Not JSON or not a valid team permission update
  }
  return null
}

/**
 * Mode set request message sent from leader to teammate via mailbox
 * Uses SDK PermissionModeSchema for validated mode values
 */
export const ModeSetRequestMessageSchema = lazySchema(() =>
  z.object({
    type: z.literal('mode_set_request'),
    mode: PermissionModeSchema(),
    from: z.string(),
  }),
)

export type ModeSetRequestMessage = z.infer<
  ReturnType<typeof ModeSetRequestMessageSchema>
>

/**
 * Creates a mode set request message to send to a teammate
 */
export function createModeSetRequestMessage(params: {
  mode: string
  from: string
}): ModeSetRequestMessage {
  return {
    type: 'mode_set_request',
    mode: params.mode as ModeSetRequestMessage['mode'],
    from: params.from,
  }
}

/**
 * Checks if a message text contains a mode set request
 */
export function isModeSetRequest(
  messageText: string,
): ModeSetRequestMessage | null {
  try {
    const parsed = ModeSetRequestMessageSchema().safeParse(
      jsonParse(messageText),
    )
    if (parsed.success) {
      return parsed.data
    }
  } catch {
    // Not JSON or not a valid mode set request
  }
  return null
}

/**
 * Checks if a message text is a structured protocol message that should be
 * routed by useInboxPoller rather than consumed as raw LLM context.
 *
 * These message types have specific handlers in useInboxPoller that route them
 * to the correct queues (workerPermissions, workerSandboxPermissions, etc.).
 * If getTeammateMailboxAttachments consumes them first, they get bundled as
 * raw text in attachments and never reach their intended handlers.
 */
export function isStructuredProtocolMessage(messageText: string): boolean {
  try {
    const parsed = jsonParse(messageText)
    if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) {
      return false
    }
    const type = (parsed as { type: unknown }).type
    return (
      type === 'permission_request' ||
      type === 'permission_response' ||
      type === 'sandbox_permission_request' ||
      type === 'sandbox_permission_response' ||
      type === 'shutdown_request' ||
      type === 'shutdown_approved' ||
      type === 'team_permission_update' ||
      type === 'mode_set_request' ||
      type === 'plan_approval_request' ||
      type === 'plan_approval_response'
    )
  } catch {
    return false
  }
}

/**
 * Marks only messages matching a predicate as read, leaving others unread.
 * Uses the same file-locking mechanism as markMessagesAsRead.
 */
export async function markMessagesAsReadByPredicate(
  agentName: string,
  predicate: (msg: TeammateMessage) => boolean,
  teamName?: string,
): Promise<void> {
  const inboxPath = getInboxPath(agentName, teamName)

  const lockFilePath = `${inboxPath}.lock`
  return withInProcessMailboxLock(inboxPath, async () => {
    let release: (() => Promise<void>) | undefined

    try {
      release = await lockfile.lock(inboxPath, {
        lockfilePath: lockFilePath,
        ...LOCK_OPTIONS,
      })

      const messages = await readMailboxForMutation(agentName, teamName)
      if (messages.length === 0) {
        return
      }

      const updatedMessages = messages.map(m =>
        !m.read && predicate(m) ? { ...m, read: true } : m,
      )

      await writeCompactedMailbox(
        inboxPath,
        updatedMessages,
        'markMessagesAsReadByPredicate',
      )
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        return
      }
      logError(error)
    } finally {
      if (release) {
        try {
          await release()
        } catch {
          // Lock may have already been released
        }
      }
    }
  })
}

/**
 * densable `aye` result half of `IMe` — last non-error assistant text on the
 * turn. Empty text is omitted (`lyr(...) || void 0`).
 */
export function extractIdleNotificationResult(
  messages: readonly Message[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.type !== 'assistant') continue
    if ('isApiErrorMessage' in msg && msg.isApiErrorMessage) continue
    const text = assistantVisibleText(msg.message?.content).trim()
    if (text.length > 0) return text
  }
  return undefined
}

function assistantVisibleText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      'type' in block &&
      (block as { type?: unknown }).type === 'text' &&
      'text' in block &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text)
    }
  }
  return parts.join('')
}

/**
 * Extracts a "[to {name}] {summary}" string from the last assistant message
 * if it ended with a SendMessage tool_use targeting a peer (not the team lead).
 * Returns undefined when the turn didn't end with a peer DM.
 */
export function getLastPeerDmSummary(messages: Message[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue

    // Stop at wake-up boundary: a user prompt (string content), not tool results (array content)
    if (msg.type === 'user' && typeof msg.message!.content === 'string') {
      break
    }

    if (msg.type !== 'assistant') continue
    const content = msg.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block === 'string') continue
      const b = block as unknown as {
        type: string
        name?: string
        input?: Record<string, unknown>
        [key: string]: unknown
      }
      if (
        b.type === 'tool_use' &&
        b.name === SEND_MESSAGE_TOOL_NAME &&
        typeof b.input === 'object' &&
        b.input !== null &&
        'to' in b.input &&
        typeof b.input.to === 'string' &&
        b.input.to !== '*' &&
        b.input.to.toLowerCase() !== TEAM_LEAD_NAME.toLowerCase() &&
        'message' in b.input &&
        typeof b.input.message === 'string'
      ) {
        const to = b.input.to as string
        const summary =
          'summary' in b.input && typeof b.input.summary === 'string'
            ? (b.input.summary as string)
            : (b.input.message as string).slice(0, 80)
        return `[to ${to}] ${summary}`
      }
    }
  }
  return undefined
}

// ── 2.1.323-328 #2195: Split-pane teammate team-lead cryptographic verification ──

export const LEAD_MAILBOX_FRESHNESS_WINDOW_MS = 120_000

const TEAM_LEAD_SENDER_NAMES = new Set(['team-lead', 'leader'])
const LEAD_VERIFY_KEY_RE = /^(\d+)\.([\w-]+)$/

function normalizeInboxKey(inboxPath: string): string {
  return inboxPath.toLowerCase()
}

function recordProcessMailboxWrite(
  inboxPath: string,
  entry: TeammateMessage,
): void {
  if (!entry.msg_id) return
  const { processMailboxWriteLedger } = getHostMailboxState()
  const key = normalizeInboxKey(inboxPath)
  let bucket = processMailboxWriteLedger.get(key)
  if (!bucket) {
    bucket = new Map<string, string>()
    processMailboxWriteLedger.set(key, bucket)
  }
  bucket.set(
    entry.msg_id,
    leadCanonicalPayload({
      from: entry.from,
      text: entry.text,
      timestamp: entry.timestamp,
      msg_id: entry.msg_id,
      summary: entry.summary,
      color: entry.color,
      from_plugin: entry.from_plugin,
    }).toString('utf8'),
  )
}

function wroteByProcessMailboxLedger(
  inboxPath: string | undefined,
  entry: TeammateMessage,
): boolean {
  if (!inboxPath || !entry.msg_id) return false
  const bucket = getHostMailboxState().processMailboxWriteLedger.get(
    normalizeInboxKey(inboxPath),
  )
  if (!bucket) return false
  const recorded = bucket.get(entry.msg_id)
  if (recorded === undefined) return false
  const current = leadCanonicalPayload({
    from: entry.from,
    text: entry.text,
    timestamp: entry.timestamp,
    msg_id: entry.msg_id,
    summary: entry.summary,
    color: entry.color,
    from_plugin: entry.from_plugin,
  }).toString('utf8')
  return recorded === current
}

function retainProcessMailboxWrites(
  inboxPath: string,
  keepMsgIds: readonly string[],
): void {
  const { processMailboxWriteLedger } = getHostMailboxState()
  const key = normalizeInboxKey(inboxPath)
  if (keepMsgIds.length === 0) {
    processMailboxWriteLedger.delete(key)
    return
  }
  const bucket = processMailboxWriteLedger.get(key)
  if (!bucket) return
  const keep = new Set(keepMsgIds)
  for (const id of bucket.keys()) {
    if (!keep.has(id)) bucket.delete(id)
  }
  if (bucket.size === 0) processMailboxWriteLedger.delete(key)
}

function forgetProcessMailboxWrites(inboxPath: string): void {
  getHostMailboxState().processMailboxWriteLedger.delete(
    normalizeInboxKey(inboxPath),
  )
}

function retireProcessMailboxWrite(
  inboxPath: string,
  msgId: string | undefined,
): void {
  if (!msgId) return
  const { processMailboxWriteLedger } = getHostMailboxState()
  const key = normalizeInboxKey(inboxPath)
  const bucket = processMailboxWriteLedger.get(key)
  if (!bucket) return
  bucket.delete(msgId)
  if (bucket.size === 0) {
    processMailboxWriteLedger.delete(key)
  }
}

/**
 * Sets (or clears) the active team-lead Ed25519 verify key for this teammate
 * process (`<issuedAtMs>.<base64url-spki>` or bare `<base64url-spki>`).
 */
export function setActiveLeadVerifyKey(key: string | undefined): void {
  getHostMailboxState().activeLeadVerifyKeyOverride = key
}

/**
 * Resolves the active team-lead verify key for the current process from:
 * 1. Explicit runtime override (`setActiveLeadVerifyKey`)
 * 2. `getDynamicTeamContext()?.leadVerifyKey`
 * 3. `process.env.CLAUDE_CODE_LEAD_VERIFY_KEY`
 * 4. `--lead-verify-key` CLI argument
 */
export function getActiveLeadVerifyKey(): string | undefined {
  const { activeLeadVerifyKeyOverride } = getHostMailboxState()
  if (activeLeadVerifyKeyOverride !== undefined) {
    return activeLeadVerifyKeyOverride
  }
  const dyn = getDynamicTeamContext() as
    | (Record<string, unknown> & { leadVerifyKey?: unknown })
    | null
    | undefined
  if (typeof dyn?.leadVerifyKey === 'string' && dyn.leadVerifyKey.length > 0) {
    return dyn.leadVerifyKey
  }
  const envKey = process.env.CLAUDE_CODE_LEAD_VERIFY_KEY
  if (envKey && envKey.length > 0) {
    return envKey
  }
  const argv = process.argv
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--lead-verify-key' && typeof argv[i + 1] === 'string') {
      return argv[i + 1]
    }
    if (arg?.startsWith('--lead-verify-key=')) {
      const val = arg.slice('--lead-verify-key='.length)
      if (val.length > 0) return val
    }
  }
  return undefined
}

export type SignedTeamLeadMailboxEntry = TeammateMessage & {
  msg_id?: string
  lead_sig?: string
}

export type TeamLeadVerifyContext = {
  /** Base64url-encoded SPKI Ed25519 public key (optionally prefixed with `<issuedAtMs>.`). */
  leadVerifyKey?: string
  /** Timestamp (ms) when the current team lead / session started; messages older than window are rejected. */
  leadIssuedAtMs?: number
  /** Whether the lead process is still alive (false if teammate outlived its lead). */
  leadAlive?: boolean
  /** Inbox path associated with this read (enables idempotent re-read of already-verified unread entries). */
  inboxPath?: string
}

export type MailboxEntryTrust = 'verified' | 'forged' | 'unverifiable'

/**
 * Official `joi` (`chunk@292058978.js @5017`): generates an Ed25519 keypair,
 * registers its private key for `inboxPath` so subsequent `writeToMailbox`
 * writes from the team lead are automatically signed, and returns the
 * `<issuedAtMs>.<base64url-spki>` verify key for `--lead-verify-key`.
 */
export function createTeamLeadEntryKeyForInbox(inboxPath: string): string {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  getHostMailboxState().leadEntryKeys.set(
    normalizeInboxKey(inboxPath),
    privateKey,
  )
  const spkiBase64Url = (
    publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  ).toString('base64url')
  return `${Date.now()}.${spkiBase64Url}`
}

/** Registers an existing PEM private key for automatic signing of team-lead writes to `inboxPath`. */
export function registerTeamLeadPrivateKeyForInbox(
  inboxPath: string,
  privateKeyPem: string,
): void {
  getHostMailboxState().leadEntryKeys.set(
    normalizeInboxKey(inboxPath),
    createPrivateKey(privateKeyPem),
  )
}

/** Official `Woi` — refresh the issued-at timestamp prefix on a leadVerifyKey. */
export function refreshLeadVerifyKeyTimestamp(leadVerifyKey: string): string {
  return leadVerifyKey.replace(/^\d+/, String(Date.now()))
}

/** Official `unr` — remove the lead signing private key for an inbox. */
export function clearTeamLeadEntryKeyForInbox(inboxPath: string): void {
  getHostMailboxState().leadEntryKeys.delete(normalizeInboxKey(inboxPath))
}

/** Official `lUa` — whether this process holds a lead signing key for `inboxPath`. */
export function hasTeamLeadEntryKeyForInbox(inboxPath: string): boolean {
  return getHostMailboxState().leadEntryKeys.has(normalizeInboxKey(inboxPath))
}

export function generateTeamLeadKeyPair(): {
  /** Base64url-encoded SPKI DER public key (official 2.1.328 encoding). */
  publicKeyBase64: string
  publicKeyBase64Url: string
  /** Official `<issuedAtMs>.<base64url-spki>` verify token. */
  leadVerifyKey: string
  privateKeyPem: string
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const pkcs8Pem = privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  }) as string
  const spkiBase64Url = spkiDer.toString('base64url')
  return {
    publicKeyBase64: spkiBase64Url,
    publicKeyBase64Url: spkiBase64Url,
    leadVerifyKey: `${Date.now()}.${spkiBase64Url}`,
    privateKeyPem: pkcs8Pem,
  }
}

/** Official `Ke` (`chunk@292058978.js @4820`) — canonical Ed25519 signing payload. */
function leadCanonicalPayload(entry: {
  from: string
  text: string
  timestamp: string
  msg_id: string
  summary?: string
  color?: string
  from_plugin?: string
}): Buffer {
  return Buffer.from(
    JSON.stringify([
      'claude-team-lead-entry-v1',
      entry.msg_id,
      entry.from,
      entry.timestamp,
      entry.text,
      entry.summary ?? null,
      entry.color ?? null,
      entry.from_plugin ?? null,
    ]),
    'utf8',
  )
}

/** Official `We` — sign a team-lead entry if this process holds a key for `inboxPath`. */
export function signLeadEntryForInbox(
  inboxPath: string,
  entry: SignedTeamLeadMailboxEntry & { msg_id: string },
): string | undefined {
  if (!TEAM_LEAD_SENDER_NAMES.has(entry.from.toLowerCase())) {
    return undefined
  }
  const privateKey = getHostMailboxState().leadEntryKeys.get(
    normalizeInboxKey(inboxPath),
  )
  if (!privateKey) return undefined
  return cryptoSign(
    null,
    leadCanonicalPayload({
      from: entry.from,
      text: entry.text,
      timestamp: entry.timestamp,
      msg_id: entry.msg_id,
      summary: entry.summary,
      color: entry.color,
      from_plugin: entry.from_plugin,
    }),
    privateKey,
  ).toString('base64url')
}

/**
 * Signs a team-lead mailbox message with the lead's Ed25519 private key
 * using base64url encoding (official 2.1.328 `We`).
 */
export function signTeamLeadMailboxEntry(
  entry: TeammateMessage,
  privateKeyPem: string,
  msgId: string = randomUUID(),
): SignedTeamLeadMailboxEntry {
  const key = createPrivateKey(privateKeyPem)
  const sig = cryptoSign(
    null,
    leadCanonicalPayload({
      from: entry.from,
      text: entry.text,
      timestamp: entry.timestamp,
      msg_id: msgId,
      summary: entry.summary,
      color: entry.color,
      from_plugin: entry.from_plugin,
    }),
    key,
  )
  return {
    ...entry,
    msg_id: msgId,
    lead_sig: sig.toString('base64url'),
  }
}

function parseLeadVerifyKey(raw: string): {
  issuedAtMs?: number
  pubKey: KeyObject
} | null {
  const match = LEAD_VERIFY_KEY_RE.exec(raw)
  let issuedAtMs: number | undefined
  let spkiBase64Url = raw
  if (match) {
    const parsedTs = Number(match[1])
    if (Number.isSafeInteger(parsedTs)) {
      issuedAtMs = parsedTs
    }
    spkiBase64Url = match[2]!
  }
  try {
    const pubKey = createPublicKey({
      key: Buffer.from(spkiBase64Url, 'base64url'),
      format: 'der',
      type: 'spki',
    })
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return null
    }
    return { issuedAtMs, pubKey }
  } catch {
    return null
  }
}

/**
 * Resets spent lead message IDs and advances the session epoch on `/clear` or
 * `/resume` so prior plan approvals cannot be replayed and must be re-sent.
 */
export function resetTeamLeadVerificationOnSessionBoundary(
  nowMs: number = Date.now(),
): void {
  const state = getHostMailboxState()
  state.spentLeadMessageIds.clear()
  state.processMailboxWriteLedger.clear()
  state.leadSessionEpochStartMs = nowMs
}

/**
 * 2.1.323-328 #2195 (official `fn` / `Ge`): verifies that a mailbox entry
 * claiming to be from the team lead is validly signed by `leadVerifyKey`
 * (base64url Ed25519), fresh within the active session epoch, not replayed,
 * and the team lead has not exited.
 */
export function verifyTeamLeadMailboxEntry(
  entry: SignedTeamLeadMailboxEntry,
  ctx: TeamLeadVerifyContext,
): boolean {
  if (ctx.leadAlive === false) return false
  if (!ctx.leadVerifyKey || !entry.msg_id || !entry.lead_sig) return false
  if (!TEAM_LEAD_SENDER_NAMES.has(entry.from.toLowerCase())) return false
  const state = getHostMailboxState()
  if (state.spentLeadMessageIds.has(entry.msg_id)) {
    // Official `mn`: allow idempotent re-read of the exact same un-pruned
    // message in the same inbox before markMessagesAsRead prunes it.
    return wroteByProcessMailboxLedger(ctx.inboxPath, entry)
  }

  const parsedKey = parseLeadVerifyKey(ctx.leadVerifyKey)
  if (!parsedKey) return false

  const issuedAt = ctx.leadIssuedAtMs ?? parsedKey.issuedAtMs
  const msgTs = Date.parse(entry.timestamp)
  const minAcceptedTs = Math.max(
    state.leadSessionEpochStartMs,
    issuedAt !== undefined ? issuedAt - LEAD_MAILBOX_FRESHNESS_WINDOW_MS : 0,
  )
  if (!Number.isFinite(msgTs) || msgTs < minAcceptedTs) {
    return false
  }

  try {
    const ok = cryptoVerify(
      null,
      leadCanonicalPayload({
        from: entry.from,
        text: entry.text,
        timestamp: entry.timestamp,
        msg_id: entry.msg_id,
        summary: entry.summary,
        color: entry.color,
        from_plugin: entry.from_plugin,
      }),
      parsedKey.pubKey,
      Buffer.from(entry.lead_sig, 'base64url'),
    )
    if (!ok) return false
    state.spentLeadMessageIds.add(entry.msg_id)
    if (ctx.inboxPath) {
      recordProcessMailboxWrite(ctx.inboxPath, entry)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Classifies a batch of mailbox entries for a split-pane teammate (`verified`,
 * `forged`, or `unverifiable`). Structured lead requests (including
 * `shutdown_request` and `plan_approval_response`) that fail verification are
 * marked `forged` and refused.
 */
export function classifyTeammateMailboxEntries(
  entries: readonly SignedTeamLeadMailboxEntry[],
  ctx: TeamLeadVerifyContext,
): Map<SignedTeamLeadMailboxEntry, MailboxEntryTrust> {
  const seenInBatch = new Set<string>()
  const result = new Map<SignedTeamLeadMailboxEntry, MailboxEntryTrust>()
  for (const entry of entries) {
    if (
      entry.msg_id !== undefined &&
      !seenInBatch.has(entry.msg_id) &&
      verifyTeamLeadMailboxEntry(entry, ctx)
    ) {
      seenInBatch.add(entry.msg_id)
      result.set(entry, 'verified')
    } else if (
      TEAM_LEAD_SENDER_NAMES.has(entry.from.toLowerCase()) ||
      (ctx.leadVerifyKey !== undefined &&
        isStructuredProtocolMessage(entry.text))
    ) {
      result.set(entry, 'forged')
    } else {
      result.set(entry, 'unverifiable')
    }
  }
  return result
}

/**
 * Returns the parsed `shutdown_request` payload only if the message is not
 * classified as `forged`.
 */
export function isVerifiedShutdownRequest(
  message: TeammateMessage,
): ShutdownRequestMessage | null {
  if (message.provenance === 'forged') return null
  return isShutdownRequest(message.text)
}

/**
 * Returns the parsed `plan_approval_response` payload only if the message is not
 * classified as `forged`.
 */
export function isVerifiedPlanApprovalResponse(
  message: TeammateMessage,
): PlanApprovalResponseMessage | null {
  if (message.provenance === 'forged') return null
  return isPlanApprovalResponse(message.text)
}

/**
 * Returns the parsed `permission_response` payload only if the message is not
 * classified as `forged`.
 */
export function isVerifiedPermissionResponse(
  message: TeammateMessage,
): PermissionResponseMessage | null {
  if (message.provenance === 'forged') return null
  return isPermissionResponse(message.text)
}

/**
 * Returns the parsed `mode_set_request` payload only if the message is not
 * classified as `forged`.
 */
export function isVerifiedModeSetRequest(
  message: TeammateMessage,
): ModeSetRequestMessage | null {
  if (message.provenance === 'forged') return null
  return isModeSetRequest(message.text)
}
