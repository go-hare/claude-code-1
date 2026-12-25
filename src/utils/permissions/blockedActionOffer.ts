/**
 * Official 2.1.347–2.1.354 (#410, #149, #246, #514, #236, #490):
 * Unified post-turn blocked-action offer queue & helpers for:
 *  - Sandbox blocked network sites (`kind: 'sandbox_site'`):
 *    - Command fails fast at once; card asks after the turn
 *    - `ctrl+x o` allows the site for this session, `ctrl+x y` always allows,
 *      `ctrl+x d` denies and moves to the next prompt
 *    - Inline 2-line prompt under the blocked call + green confirmation line
 *  - Auto mode blocked actions (`kind: 'auto_mode_action'`):
 *    - Shown when Claude stops without running the blocked action
 *    - Shows Claude's description of the command (`#236`)
 *    - Only shown when auto mode gave a real reason for the block (`#236`)
 *    - Commands with pipes (`|`) or `&&` can be allowed for the session (`#490`)
 *    - `ctrl+x y` always allows (or allows for this session for compound
 *      commands), `ctrl+x o` allows once, `ctrl+x d` denies & advances
 */

import { createHash } from 'crypto'
import type { APIProvider } from '../model/providers.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

export type BlockedSandboxSiteOffer = {
  kind: 'sandbox_site'
  id: string
  host: string
  port?: number
  toolUseId?: string
  command?: string
  managedDomainsOnly?: boolean
  createdAt: number
}

export type BlockedAutoModeOffer = {
  kind: 'auto_mode_action'
  id: string
  toolName: string
  toolUseId?: string
  command?: string
  /** Canonical SHA-256 hash of non-command tool input so one-shot approvals never wildcard an entire tool (#514). */
  inputHash?: string
  /** Official 2.1.353 (#236): Claude's description of the blocked command. */
  description?: string
  /** Official 2.1.353 (#236): Auto mode's explicit reason for blocking. */
  reason: string
  cwd?: string
  /** Official 2.1.348 (#490): True when the command can be allowed for the session (including pipes / `&&`). */
  canAllowForSession: boolean
  /** True when persistent always-allow is supported (single non-compound command, not org-capped). */
  canAlwaysAllow: boolean
  /** True when the command contains pipes (`|`) or `&&` and uses session-scoped allow rather than persistent rule. */
  isCompoundWithPipeOrAnd: boolean
  /** Official 2.1.349 (#406): Subagent ID when auto mode blocked this command inside a subagent. */
  subagentId?: string
  /** Official 2.1.349 (#406): Human-readable subagent type/description for post-subagent prompts. */
  subagentDescription?: string
  createdAt: number
}

export type BlockedActionOffer = BlockedSandboxSiteOffer | BlockedAutoModeOffer

export type BlockedActionDecision = 'once' | 'session' | 'always' | 'deny'

export type ConfirmedSandboxSiteRecord = {
  host: string
  scope: 'session' | 'always' | 'denied'
  toolUseId?: string
  confirmedAt: number
}

export type BlockedActionResolution = {
  offer: BlockedActionOffer
  decision: BlockedActionDecision
  /** Prompt/note sent back to Claude to retry when user allowed the blocked action. */
  retryMessage?: string
  /** Remaining queued offers after advancing past this offer. */
  remainingCount: number
  /** Next active offer (e.g., after pressing `ctrl+x d` to deny & move on). */
  nextOffer: BlockedActionOffer | null
}

const STAND_IN_AUTO_MODE_REASONS = new Set([
  'the server-side auto mode classifier judged this action dangerous (it gave no explanation)',
  'classifier unavailable',
  'auto mode blocked this action',
  'action blocked by auto mode',
])

/**
 * Official 2.1.353 (#236): Only show the post-turn allow prompt for an auto
 * mode block when auto mode actually gave a non-empty, non-stand-in reason.
 */
export function shouldOfferAutoModeBlockedPrompt(params: {
  reason?: string | null
  isStandInReason?: boolean
  noVerdict?: boolean
}): boolean {
  if (params.isStandInReason === true || params.noVerdict === true) {
    return false
  }
  const trimmed = (params.reason ?? '').trim()
  if (!trimmed) {
    return false
  }
  if (STAND_IN_AUTO_MODE_REASONS.has(trimmed.toLowerCase())) {
    return false
  }
  return true
}

/**
 * Check whether a shell command contains pipes (`|`) or logical AND (`&&`)
 * outside single/double quotes.
 */
export function commandHasPipeOrAnd(command: string): boolean {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < command.length) {
        i++
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      i++
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === '|' && command[i + 1] !== '|') {
      return true
    }
    if (ch === '&' && command[i + 1] === '&') {
      return true
    }
  }
  return false
}

/**
 * Check whether a shell command contains control operators other than pipes (`|`)
 * and `&&` (such as `;`, `||`, background `&`, subshells `$(`, backticks,
 * newlines) that prevent broad session-level approval.
 */
function commandHasDisallowedCompoundOps(command: string): boolean {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < command.length) {
        i++
        continue
      }
      // Command substitution inside double quotes is still executed by bash
      if (ch === '`' || (ch === '$' && command[i + 1] === '(')) {
        return true
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      i++
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '`') {
      return true
    }
    if ((ch === '$' || ch === '<' || ch === '>') && command[i + 1] === '(') {
      return true
    }
    if (ch === '|' && command[i + 1] === '|') {
      return true
    }
    if (ch === '&' && command[i + 1] !== '&' && command[i - 1] !== '&') {
      // Allow fd duplication like `2>&1`
      if (command[i - 1] !== '>' && command[i - 1] !== '<') {
        return true
      }
    }
  }
  return false
}

/**
 * Official 2.1.348 (#490): Commands with pipes (`|`) or `&&` can now be
 * allowed for the session (not just once).
 */
export function canAllowBlockedCommandForSession(command?: string): boolean {
  const trimmed = (command ?? '').trim()
  if (!trimmed) return false
  if (commandHasDisallowedCompoundOps(trimmed)) return false
  return true
}

/**
 * Official 2.1.347–2.1.353 (#410, #149, #246, #514, #236, #490):
 * Format the two short lines displayed directly under a blocked sandbox call,
 * or the single green confirmation line once the user allowed the site.
 */
export function formatSandboxBlockedInlinePrompt(params: {
  host: string
  managedDomainsOnly?: boolean
  confirmedScope?: 'session' | 'always' | 'denied'
}): {
  lines: [string] | [string, string]
  tone: 'prompt' | 'success' | 'muted'
} {
  const { host, managedDomainsOnly = false, confirmedScope } = params
  if (confirmedScope === 'always') {
    return {
      lines: [`✓ Always allowed ${host}`],
      tone: 'success',
    }
  }
  if (confirmedScope === 'session') {
    return {
      lines: [`✓ Allowed ${host} for this session`],
      tone: 'success',
    }
  }
  if (confirmedScope === 'denied') {
    return {
      lines: [`Denied ${host}`],
      tone: 'muted',
    }
  }
  const shortcuts = managedDomainsOnly
    ? 'ctrl+x o allow this session · ctrl+x d deny'
    : 'ctrl+x o allow this session · ctrl+x y always allow · ctrl+x d deny'
  return {
    lines: [`Sandbox blocked ${host}`, shortcuts],
    tone: 'prompt',
  }
}

/**
 * Build the retry prompt delivered to Claude when the user approves a blocked
 * sandbox site or auto-mode action from the post-turn prompt card.
 */
export function formatBlockedActionRetryMessage(
  offer: BlockedActionOffer,
  decision: Exclude<BlockedActionDecision, 'deny'>,
): string {
  if (offer.kind === 'sandbox_site') {
    const scopeNote =
      decision === 'always'
        ? `The network filter now allows ${offer.host} (saved to your settings).`
        : `The network filter now allows ${offer.host} for this session.`
    return `${scopeNote} You may retry what it blocked.`
  }
  const scopeNote =
    decision === 'always'
      ? 'Saved a rule for this project.'
      : decision === 'session'
        ? 'Allowed for this session.'
        : 'This covers one run.'
  const cmdPart = offer.command ? ` Command: ${offer.command}` : ''
  const subagentPart = offer.subagentId
    ? ` (originally blocked in subagent${offer.subagentDescription ? ` "${offer.subagentDescription}"` : ''})`
    : ''
  return `The person allowed this call after auto mode blocked it${subagentPart}. ${scopeNote}${cmdPart} You may now retry if you would like.`
}

type BlockedOfferHostState = {
  queue: BlockedActionOffer[]
  confirmedSites: ConfirmedSandboxSiteRecord[]
  /** One-shot exact allowances granted via `ctrl+x o` on auto-mode blocks. */
  oneShotAutoModeAllowances: Map<string, number>
  /** Session-scoped exact command allowances (including pipes / `&&`, #490). */
  sessionAutoModeAllowedCommands: Set<string>
  /** Tool-use IDs → distinct blocked hosts encountered during that tool call. */
  blockedHostsByToolUse: Map<string, string[]>
  /** Official 2.1.349 (#406): Subagent-blocked auto-mode offers held until the subagent finishes. */
  pendingSubagentOffers: Map<string, BlockedAutoModeOffer[]>
  /** Listeners notified whenever queue or confirmed sites change. */
  listeners: Set<() => void>
  nextSeq: number
}

function createHostState(): BlockedOfferHostState {
  return {
    queue: [],
    confirmedSites: [],
    oneShotAutoModeAllowances: new Map(),
    sessionAutoModeAllowedCommands: new Set(),
    blockedHostsByToolUse: new Map(),
    pendingSubagentOffers: new Map(),
    listeners: new Set(),
    nextSeq: 1,
  }
}

const blockedOfferSlot = new HostSlot<BlockedOfferHostState>(createHostState)

function getState(): BlockedOfferHostState {
  return blockedOfferSlot.of(getBootstrapSessionHost())
}

function notify(state: BlockedOfferHostState): void {
  for (const listener of state.listeners) {
    listener()
  }
}

function canonicalizeInputValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeInputValue)
  }
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key]
    if (v !== undefined) {
      sorted[key] = canonicalizeInputValue(v)
    }
  }
  return sorted
}

export function computeCanonicalInputHash(input: unknown): string {
  const serialized =
    JSON.stringify(canonicalizeInputValue(input)) ?? 'undefined'
  return createHash('sha256').update(serialized).digest('hex')
}

function sessionCommandKey(toolName: string, command: string): string {
  return `${toolName}\0${command.trim()}`
}

function oneShotKey(
  toolName: string,
  command?: string,
  inputHash?: string,
): string | null {
  const trimmedCmd = (command ?? '').trim()
  if (trimmedCmd) {
    return `${toolName}\0cmd:${trimmedCmd}`
  }
  if (inputHash) {
    return `${toolName}\0hash:${inputHash}`
  }
  return null
}

export function subscribeBlockedActionOffers(listener: () => void): () => void {
  const state = getState()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function getBlockedActionOfferQueue(): readonly BlockedActionOffer[] {
  return getState().queue
}

/**
 * Official 2.1.353 (#214): Return all currently queued sandbox network site
 * offers. These persist across queued commands/messages and teammate reports
 * until explicitly answered by the user.
 */
export function getPendingSandboxSiteOffers(): readonly BlockedSandboxSiteOffer[] {
  return getState().queue.filter(
    (o): o is BlockedSandboxSiteOffer => o.kind === 'sandbox_site',
  )
}

/**
 * Official 2.1.353 (#214): Clear transient non-sandbox offers (e.g. when a
 * queued command/message or teammate report runs) while preserving ALL
 * unanswered sandbox network prompts (including when several sites were blocked).
 */
export function clearTransientOffersPreservingSandboxSites(): void {
  const state = getState()
  const preserved = state.queue.filter(o => o.kind === 'sandbox_site')
  if (preserved.length === state.queue.length) return
  state.queue = preserved
  notify(state)
}

export function getCurrentBlockedActionOffer(): BlockedActionOffer | null {
  return getState().queue[0] ?? null
}

export function getConfirmedSandboxSites(): readonly ConfirmedSandboxSiteRecord[] {
  return getState().confirmedSites
}

export function getConfirmedSandboxSiteForHost(
  host: string,
  toolUseId?: string,
): ConfirmedSandboxSiteRecord | undefined {
  const list = getState().confirmedSites
  for (let i = list.length - 1; i >= 0; i--) {
    const rec = list[i]!
    if (
      rec.host === host &&
      (!toolUseId || !rec.toolUseId || rec.toolUseId === toolUseId)
    ) {
      return rec
    }
  }
  return undefined
}

export function getBlockedHostsForToolUse(
  toolUseId: string,
): readonly string[] {
  return getState().blockedHostsByToolUse.get(toolUseId) ?? []
}

/**
 * Record a sandbox-blocked network host for post-turn prompting (#410) and
 * inline display under the blocked call (#246, #140).
 */
export function enqueueBlockedSandboxSiteOffer(params: {
  host: string
  port?: number
  toolUseId?: string
  command?: string
  managedDomainsOnly?: boolean
}): BlockedSandboxSiteOffer {
  const state = getState()
  const normalizedHost = params.host.trim().toLowerCase()
  if (params.toolUseId) {
    const existing = state.blockedHostsByToolUse.get(params.toolUseId) ?? []
    if (!existing.some(h => h.trim().toLowerCase() === normalizedHost)) {
      state.blockedHostsByToolUse.set(params.toolUseId, [
        ...existing,
        params.host,
      ])
    }
  }
  const existingOffer = state.queue.find(
    o =>
      o.kind === 'sandbox_site' &&
      o.host.trim().toLowerCase() === normalizedHost,
  )
  if (existingOffer && existingOffer.kind === 'sandbox_site') {
    notify(state)
    return existingOffer
  }
  const offer: BlockedSandboxSiteOffer = {
    kind: 'sandbox_site',
    id: `sandbox-site-${state.nextSeq++}`,
    host: params.host,
    port: params.port,
    toolUseId: params.toolUseId,
    command: params.command,
    managedDomainsOnly: params.managedDomainsOnly,
    createdAt: Date.now(),
  }
  state.queue = [...state.queue, offer]
  notify(state)
  return offer
}

/**
 * Enqueue a post-turn allow offer for an action blocked by auto mode (#514),
 * enforcing #236 (must have an explicit reason; preserves command description)
 * and #490 (commands with pipes or `&&` can be allowed for the session).
 * Returns `null` if no prompt should be shown (e.g., auto mode gave no reason).
 */
export function enqueueBlockedAutoModeOffer(params: {
  toolName: string
  toolUseId?: string
  command?: string
  input?: unknown
  inputHash?: string
  description?: string
  reason?: string | null
  isStandInReason?: boolean
  noVerdict?: boolean
  cwd?: string
  isOrgAskCapped?: boolean
  /** Official 2.1.349 (#406): Stage offer until this subagent finishes (direct Anthropic only). */
  subagentId?: string
  subagentDescription?: string
  apiProvider?: APIProvider
  behindGateway?: boolean
}): BlockedAutoModeOffer | null {
  if (
    !shouldOfferAutoModeBlockedPrompt({
      reason: params.reason,
      isStandInReason: params.isStandInReason,
      noVerdict: params.noVerdict,
    })
  ) {
    return null
  }
  const provider =
    params.apiProvider ??
    (() => {
      try {
        // Lazy require keeps blockedActionOffer out of the model/providers SCC.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getAPIProvider } =
          require('../model/providers.js') as typeof import('../model/providers.js')
        return getAPIProvider()
      } catch {
        return 'firstParty' as const
      }
    })()
  if (params.subagentId) {
    // Official 2.1.349 (#406): Ask about commands blocked in a subagent once
    // the subagent finishes, when connected to Anthropic directly.
    if (provider !== 'firstParty' || params.behindGateway === true) {
      return null
    }
  }
  const state = getState()
  const isCompoundWithPipeOrAnd =
    typeof params.command === 'string' && commandHasPipeOrAnd(params.command)
  const canAllowForSession =
    !params.isOrgAskCapped && canAllowBlockedCommandForSession(params.command)
  const canAlwaysAllow =
    !params.isOrgAskCapped && canAllowForSession && !isCompoundWithPipeOrAnd

  const inputHash =
    params.inputHash ??
    (!params.command?.trim() && params.input !== undefined
      ? computeCanonicalInputHash(params.input)
      : undefined)

  const offer: BlockedAutoModeOffer = {
    kind: 'auto_mode_action',
    id: `auto-mode-${state.nextSeq++}`,
    toolName: params.toolName,
    toolUseId: params.toolUseId,
    command: params.command,
    ...(inputHash ? { inputHash } : {}),
    description: params.description?.trim() || undefined,
    reason: params.reason!.trim(),
    cwd: params.cwd,
    canAllowForSession,
    canAlwaysAllow,
    isCompoundWithPipeOrAnd,
    ...(params.subagentId ? { subagentId: params.subagentId } : {}),
    ...(params.subagentDescription
      ? { subagentDescription: params.subagentDescription }
      : {}),
    createdAt: Date.now(),
  }
  if (params.subagentId) {
    const staged = state.pendingSubagentOffers.get(params.subagentId) ?? []
    state.pendingSubagentOffers.set(params.subagentId, [...staged, offer])
    return offer
  }
  state.queue = [...state.queue, offer]
  notify(state)
  return offer
}

/**
 * Official 2.1.349 (#406): Inspect offers staged for a still-running subagent.
 */
export function getPendingSubagentBlockedAutoModeOffers(
  subagentId: string,
): readonly BlockedAutoModeOffer[] {
  return getState().pendingSubagentOffers.get(subagentId) ?? []
}

/**
 * Official 2.1.349 (#406): Once a subagent finishes, promote any commands
 * auto mode blocked in that subagent into the user-facing offer queue.
 */
export function flushSubagentBlockedAutoModeOffers(
  subagentId: string,
): readonly BlockedAutoModeOffer[] {
  const state = getState()
  const staged = state.pendingSubagentOffers.get(subagentId)
  if (!staged || staged.length === 0) {
    return []
  }
  state.pendingSubagentOffers.delete(subagentId)
  state.queue = [...state.queue, ...staged]
  notify(state)
  return staged
}

/**
 * Resolve the head of the blocked-action offer queue (`ctrl+x o`, `ctrl+x y`,
 * or `ctrl+x d`). Advances immediately to the next queued offer.
 */
export function resolveCurrentBlockedActionOffer(
  decision: BlockedActionDecision,
): BlockedActionResolution | null {
  const state = getState()
  const current = state.queue[0]
  if (!current) return null

  state.queue = state.queue.slice(1)

  let effectiveDecision: BlockedActionDecision = decision
  if (current.kind === 'sandbox_site') {
    if (decision === 'always' && current.managedDomainsOnly) {
      effectiveDecision = 'session'
    } else if (decision === 'once') {
      effectiveDecision = 'session'
    }
    const scope: ConfirmedSandboxSiteRecord['scope'] =
      effectiveDecision === 'deny'
        ? 'denied'
        : effectiveDecision === 'always'
          ? 'always'
          : 'session'
    state.confirmedSites = [
      ...state.confirmedSites,
      {
        host: current.host,
        scope,
        toolUseId: current.toolUseId,
        confirmedAt: Date.now(),
      },
    ]
  } else {
    // Auto mode blocked action
    if (
      decision === 'always' &&
      current.isCompoundWithPipeOrAnd &&
      current.canAllowForSession
    ) {
      // Official 2.1.348 (#490): compound commands with `|` or `&&` allow for this session
      effectiveDecision = 'session'
    }
    if (effectiveDecision === 'once') {
      const k = oneShotKey(current.toolName, current.command, current.inputHash)
      if (k !== null) {
        state.oneShotAutoModeAllowances.set(
          k,
          (state.oneShotAutoModeAllowances.get(k) ?? 0) + 1,
        )
      }
    } else if (effectiveDecision === 'session' && current.command?.trim()) {
      state.sessionAutoModeAllowedCommands.add(
        sessionCommandKey(current.toolName, current.command),
      )
    }
  }

  const retryMessage =
    effectiveDecision === 'deny'
      ? undefined
      : formatBlockedActionRetryMessage(current, effectiveDecision)

  notify(state)
  return {
    offer: current,
    decision: effectiveDecision,
    retryMessage,
    remainingCount: state.queue.length,
    nextOffer: state.queue[0] ?? null,
  }
}

/**
 * Consume a one-shot (`ctrl+x o`) or check a session-scoped (`#490`) approval
 * granted by the user after auto mode blocked a tool call.
 */
export function consumeAutoModePostTurnAllowance(
  toolName: string,
  command?: string,
  input?: unknown,
): 'once' | 'session' | null {
  const state = getState()
  const trimmedCmd = (command ?? '').trim()
  if (
    trimmedCmd &&
    state.sessionAutoModeAllowedCommands.has(
      sessionCommandKey(toolName, trimmedCmd),
    )
  ) {
    return 'session'
  }
  const inputHash =
    !trimmedCmd && input !== undefined
      ? computeCanonicalInputHash(input)
      : undefined
  const k = oneShotKey(toolName, trimmedCmd, inputHash)
  if (k === null) {
    return null
  }
  const count = state.oneShotAutoModeAllowances.get(k) ?? 0
  if (count > 0) {
    if (count === 1) {
      state.oneShotAutoModeAllowances.delete(k)
    } else {
      state.oneShotAutoModeAllowances.set(k, count - 1)
    }
    return 'once'
  }
  return null
}

/**
 * Clear pending offers (e.g. on session reset / clear / testing).
 */
export function resetBlockedActionOffersForTesting(): void {
  const state = getState()
  state.queue = []
  state.confirmedSites = []
  state.oneShotAutoModeAllowances.clear()
  state.sessionAutoModeAllowedCommands.clear()
  state.blockedHostsByToolUse.clear()
  state.pendingSubagentOffers.clear()
  state.nextSeq = 1
  notify(state)
}
