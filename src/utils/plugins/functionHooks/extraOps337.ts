/**
 * Function hooks submodule: 2.1.337 SDK ops (`P0-12`).
 *
 * Implements all 20 official 2.1.337 Mod SDK host operations:
 * - Public (`claude-code.d.ts`):
 *   `session.machine`, `session.redact`, `prompt.paint`, `agent.call`,
 *   `agent.limits`, `ui.place`, `process.hookEnv`, `wasm.compile`,
 *   `vcs.detect`, `vcs.diff`, `vcs.isolate`, `vcs.list`, `vcs.status`,
 *   `vcs.release`
 * - Bundled / internal:
 *   `ui.browse`, `turn.background`, `decision.ask`,
 *   `feedback.review`, `feedback.draft`, `feedback.discard`
 *
 * Kept in a dedicated leaf module under `src/utils/plugins/functionHooks/`
 * to avoid bloating `hostOp.ts` and preserve a cycle-free import DAG.
 */
import { createHash, randomUUID } from 'crypto'
import { mkdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { homedir, machine, release, type as osType } from 'os'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'path'
import * as browserModule from '../../browser.js'
import { logForDebugging } from '../../debug.js'
import { isDisklessActive } from '../../disklessGuards.js'
import { env as runtimeEnv } from '../../env.js'
import { execFileNoThrowWithCwd } from '../../execFileNoThrow.js'
import { getMainThreadTurn } from '../../mainThreadTurn.js'
import { isAnthropicHostedCloudSession } from '../../managedEnvConstants.js'
import {
  getPromptInputCursorState,
  getPromptInputStoreValue,
} from '../../promptInputCursorStore.js'
import { isBackgroundTasksDisabled } from '../../residualFinalEnvGates.js'
import { RootSessionSlot, getBootstrapSession } from '../../sessionHost.js'
import {
  RESERVED_HOST_TOOLS,
  SESSION_REDACT_MAX_CHARS,
  UI_PLACED_ROWS_CAP,
  WASM_BYTE_LIMIT,
  hostCheck,
  isAbortSignal,
  isEventRecord,
  paneIdCheck,
  validateWasmNoSharedMemory,
} from './constants.js'
import { runFunctionHookChain } from './hookChain.js'
import {
  refusePluginFsNetworkPath,
  resolvePluginFsBaseCwd,
} from './processAndIo.js'
import {
  fhState,
  hasMatchingFunctionHook,
  resolveHookCallOrigin,
} from './state.js'
import { runToolCall } from './toolsAndAgents.js'
import type {
  AgentLimits,
  DecisionAskHandler,
  FeedbackHost,
  FeedbackUnavailableResult,
  PromptPaintResult,
  SessionMachineInfo,
  TurnBackgroundHandler,
  TurnBackgroundResult,
  UiBrowseResult,
  UiPlaceResult,
  UiPlacedRow,
  VcsChange,
  VcsDiffFile,
  VcsDiffResult,
  VcsIsolateResult,
  VcsListedCopy,
  VcsReleaseResult,
  VcsStatusResult,
  VcsWorkingCopy,
} from './types.js'
import { validatePromptDecorations } from './uiValidation.js'

// ---------------------------------------------------------------------------
// Per-session state (isolated via RootSessionSlot)
// ---------------------------------------------------------------------------

type PaintedDecorationsEntry = {
  text?: string
  decorations: ReadonlyArray<Record<string, unknown>>
}

type ExtraOps337SessionState = {
  placedRows: UiPlacedRow[]
  placedUndrawnReason: string | undefined
  paintedDecorations: Map<string, PaintedDecorationsEntry>
  turnBackgroundHandler: TurnBackgroundHandler | undefined
  decisionAskHandler: DecisionAskHandler | undefined
  feedbackHost: FeedbackHost | undefined
}

const extraOps337Slot = new RootSessionSlot<ExtraOps337SessionState>(() => ({
  placedRows: [],
  placedUndrawnReason: undefined,
  paintedDecorations: new Map(),
  turnBackgroundHandler: undefined,
  decisionAskHandler: undefined,
  feedbackHost: undefined,
}))

function extraState(): ExtraOps337SessionState {
  return extraOps337Slot.of(getBootstrapSession())
}

export function resetExtraOps337StateForTests(): void {
  const s = extraState()
  s.placedRows = []
  s.placedUndrawnReason = undefined
  s.paintedDecorations.clear()
  s.turnBackgroundHandler = undefined
  s.decisionAskHandler = undefined
  s.feedbackHost = undefined
}

export function getPlacedRows(): readonly UiPlacedRow[] {
  return extraState().placedRows
}

export function setPlacedUndrawnReason(reason: string | undefined): void {
  extraState().placedUndrawnReason = reason
}

export function getPaintedPromptDecorations(
  plugin: string,
): PaintedDecorationsEntry | undefined {
  return extraState().paintedDecorations.get(plugin)
}

export function setTurnBackgroundHandler(
  handler: TurnBackgroundHandler | undefined,
): void {
  extraState().turnBackgroundHandler = handler
}

export function setDecisionAskHandler(
  handler: DecisionAskHandler | undefined,
): void {
  extraState().decisionAskHandler = handler
}

export function setFeedbackHost(host: FeedbackHost | undefined): void {
  extraState().feedbackHost = host
}

const FEEDBACK_UNAVAILABLE: FeedbackUnavailableResult = Object.freeze({
  status: 'unavailable',
  reason: 'off',
})

const VCS_BRANCH_TOKEN_RE = /^[A-Za-z0-9._/@#:+-]{1,100}$/
const VCS_NAME_PART_RE = /^[A-Za-z0-9._-]+$/

function hasVcsDisallowedPathChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const cp = raw.charCodeAt(i)
    if (cp <= 0x1f || cp === 0x7f || cp === 0x3c || cp === 0x3e) {
      return true
    }
  }
  return false
}

function sanitizeVcsBranch(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'HEAD') return null
  return VCS_BRANCH_TOKEN_RE.test(trimmed) ? trimmed : null
}

function stripUrlCredentials(raw: string): string {
  try {
    const u = new URL(raw)
    if (u.username !== '' || u.password !== '') {
      u.username = ''
      u.password = ''
      return u.href
    }
    return raw
  } catch {
    return raw.replace(/\/\/[^/@\s]+@/, '//')
  }
}

function validateVcsIsolateName(name: string): string | undefined {
  if (name === '' || name.length > 128) {
    return 'name must be 1 to 128 characters'
  }
  const parts = name.split('/')
  for (const part of parts) {
    if (
      part === '' ||
      part === '.' ||
      part === '..' ||
      !VCS_NAME_PART_RE.test(part)
    ) {
      return 'name must be letters, digits, ., _ and - in parts joined by /'
    }
  }
  return undefined
}

function validateBrowseUrl(raw: string): { parsed: URL } | { error: string } {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { error: 'not a URL' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { error: 'http or https only' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { error: 'credentials in the URL' }
  }
  return { parsed }
}

function currentPromptSnapshot(): { text: string; cursor: number } {
  const storeState = getPromptInputCursorState()
  const text =
    storeState.active || getPromptInputStoreValue() !== ''
      ? storeState.value
      : fhState().promptBoxText
  const cursor = Math.max(
    0,
    Math.min(
      storeState.cursor !== null
        ? storeState.cursor
        : storeState.active || getPromptInputStoreValue() !== ''
          ? text.length
          : fhState().promptBoxCursor,
      text.length,
    ),
  )
  return { text, cursor }
}

function sanitizePluginDataSegment(pluginId: string): string {
  const cleaned = pluginId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
  if (cleaned !== '' && cleaned.length <= 64) return cleaned
  const hash = createHash('sha256').update(pluginId).digest('hex').slice(0, 12)
  return `plugin_${hash}`
}

async function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return execFileNoThrowWithCwd('git', args, {
    cwd,
    abortSignal: signal,
    preserveOutputOnError: true,
    timeout: 15_000,
  })
}

async function detectGitWorkingCopy(
  targetPath: string,
  signal?: AbortSignal,
): Promise<VcsWorkingCopy | null> {
  const topRes = await runGit(
    targetPath,
    ['rev-parse', '--show-toplevel'],
    signal,
  )
  if (topRes.code !== 0) return null
  const rawRoot = topRes.stdout.trim()
  if (rawRoot === '') return null
  let root = rawRoot
  try {
    root = realpathSync(rawRoot)
  } catch {
    root = resolve(rawRoot)
  }
  const [commonRes, headRes, branchRes, defaultBranchRes, remoteRes] =
    await Promise.all([
      runGit(root, ['rev-parse', '--git-common-dir'], signal),
      runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal),
      runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], signal),
      runGit(
        root,
        ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
        signal,
      ),
      runGit(root, ['remote', 'get-url', 'origin'], signal),
    ])

  let mainRoot: string | null = root
  if (commonRes.code === 0) {
    const commonRaw = commonRes.stdout.trim()
    if (commonRaw !== '') {
      const commonAbs = resolve(root, commonRaw)
      const parentOfGit =
        commonAbs.endsWith(`${sep}.git`) || commonAbs.endsWith('/.git')
          ? resolve(commonAbs, '..')
          : commonAbs
      try {
        mainRoot = realpathSync(parentOfGit)
      } catch {
        mainRoot = parentOfGit
      }
    }
  }

  const revision =
    headRes.code === 0 && headRes.stdout.trim() !== ''
      ? headRes.stdout.trim()
      : null
  const branch =
    branchRes.code === 0 ? sanitizeVcsBranch(branchRes.stdout.trim()) : null
  const defaultBranchRaw =
    defaultBranchRes.code === 0
      ? defaultBranchRes.stdout.trim().replace(/^refs\/remotes\/origin\//, '')
      : ''
  const defaultBranch = sanitizeVcsBranch(defaultBranchRaw)
  const remoteRaw = remoteRes.code === 0 ? remoteRes.stdout.trim() : ''
  const remote = remoteRaw !== '' ? stripUrlCredentials(remoteRaw) : null

  return {
    vcs: 'git',
    root,
    mainRoot,
    revision,
    branch,
    defaultBranch,
    remote,
  }
}

function parseGitPorcelainChanges(raw: string): VcsChange[] {
  const changes: VcsChange[] = []
  const tokens = raw.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const filePath = entry.slice(3).replace(/\\/g, '/')
    // Renames/copies emit an extra NUL-delimited original path token in -z mode.
    if (xy[0] === 'R' || xy[0] === 'C') {
      const oldPath = tokens[i + 1]?.replace(/\\/g, '/')
      i += 1
      if (oldPath) {
        changes.push({ path: oldPath, state: 'deleted' })
      }
      changes.push({ path: filePath, state: 'added' })
      continue
    }
    let state: VcsChange['state'] = 'modified'
    if (xy === '??') {
      state = 'untracked'
    } else if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy.includes('U')) {
      state = 'conflict'
    } else if (xy[0] === 'A' || xy[1] === 'A') {
      state = 'added'
    } else if (xy[0] === 'D' || xy[1] === 'D') {
      state = 'deleted'
    }
    changes.push({ path: filePath, state })
  }
  return changes
}

function parseGitNumstatZ(raw: string): VcsDiffFile[] {
  const files: VcsDiffFile[] = []
  let idx = 0
  while (idx < raw.length) {
    const tab1 = raw.indexOf('\t', idx)
    if (tab1 === -1) break
    const tab2 = raw.indexOf('\t', tab1 + 1)
    if (tab2 === -1) break
    const addedStr = raw.slice(idx, tab1)
    const removedStr = raw.slice(tab1 + 1, tab2)
    const isBinary = addedStr === '-' || removedStr === '-'
    const added = isBinary ? 0 : Number.parseInt(addedStr, 10) || 0
    const removed = isBinary ? 0 : Number.parseInt(removedStr, 10) || 0
    let pathStart = tab2 + 1
    let renamedFrom: string | null = null
    let filePath: string
    if (raw[pathStart] === '\0') {
      // Rename entry: \0<oldPath>\0<newPath>\0
      pathStart += 1
      const oldEnd = raw.indexOf('\0', pathStart)
      if (oldEnd === -1) break
      renamedFrom = raw.slice(pathStart, oldEnd)
      const newEnd = raw.indexOf('\0', oldEnd + 1)
      if (newEnd === -1) break
      filePath = raw.slice(oldEnd + 1, newEnd)
      idx = newEnd + 1
    } else {
      const pathEnd = raw.indexOf('\0', pathStart)
      if (pathEnd === -1) break
      filePath = raw.slice(pathStart, pathEnd)
      idx = pathEnd + 1
    }
    if (filePath !== '') {
      files.push({
        path: filePath,
        renamedFrom,
        added,
        removed,
        isBinary,
        isUntracked: false,
      })
    }
  }
  return files
}

function parseGitWorktreeList(raw: string): VcsListedCopy[] {
  const results: VcsListedCopy[] = []
  const stanzas = raw.split(/\r?\n\r?\n/)
  for (const stanza of stanzas) {
    if (stanza.trim() === '') continue
    let wtPath: string | undefined
    let branch: string | null = null
    for (const line of stanza.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('branch ')) {
        const ref = line
          .slice('branch '.length)
          .trim()
          .replace(/^refs\/heads\//, '')
        branch = sanitizeVcsBranch(ref)
      }
    }
    if (!wtPath || hasVcsDisallowedPathChar(wtPath)) continue
    let resolvedPath = wtPath
    try {
      resolvedPath = realpathSync(wtPath)
    } catch {
      resolvedPath = resolve(wtPath)
    }
    results.push({
      path: resolvedPath,
      vcs: 'git',
      ...(branch !== null ? { branch } : {}),
    })
  }
  return results
}

function filterPaths(
  filePath: string,
  renamedFrom: string | null,
  paths: readonly string[] | undefined,
): boolean {
  if (!paths || paths.length === 0) return true
  const normalizedPrefixes = paths.map(p => {
    const clean = p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    return clean === '' || clean === '.' ? '' : `${clean}/`
  })
  const candidates = [filePath, ...(renamedFrom ? [renamedFrom] : [])]
  return normalizedPrefixes.some(
    prefix =>
      prefix === '' ||
      candidates.some(
        c => `${c}/`.startsWith(prefix) || c === prefix.slice(0, -1),
      ),
  )
}

// ---------------------------------------------------------------------------
// Individual Op Handlers
// ---------------------------------------------------------------------------

/** Official `RTa` (`chunk-872997pb.js`): `$.session.machine()`. */
export async function runSessionMachine(): Promise<SessionMachineInfo> {
  const skipProbes = isDisklessActive() || isAnthropicHostedCloudSession()
  const [packageManagers, runtimes] = skipProbes
    ? [[], []]
    : await Promise.all([
        runtimeEnv.getPackageManagers().catch(() => [] as string[]),
        runtimeEnv.getRuntimes().catch(() => [] as string[]),
      ])
  return {
    sysname: osType(),
    release: release(),
    machine: machine(),
    packageManagers: [...packageManagers],
    runtimes: [...runtimes],
  }
}

/** Official `Qas` (`chunk-872997pb.js`): `$.session.redact(text)`. */
export async function runSessionRedact(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<string> {
  if (typeof input.text !== 'string') {
    hostCheck('session.redact', 'takes { text } (a string)', plugin)
  }
  const text = input.text as string
  if (text.length > SESSION_REDACT_MAX_CHARS) {
    hostCheck(
      'session.redact',
      `takes a text of at most ${SESSION_REDACT_MAX_CHARS} characters`,
      plugin,
    )
  }
  const redactBottom = async (payload: Record<string, unknown>) => {
    const raw = typeof payload.text === 'string' ? payload.text : text
    const { redactSecrets } = await import(
      '../../../services/teamMemorySync/secretScanner.js'
    )
    const masked = redactSecrets(raw)
    if (typeof masked !== 'string') {
      const who = plugin ? `${plugin}: ` : ''
      throw new Error(`${who}$.session.redact could not mask the text`)
    }
    return masked
  }
  if (!hasMatchingFunctionHook('session.redact', { text })) {
    return redactBottom({ text })
  }
  const out = await runFunctionHookChain(
    'session.redact',
    { text },
    redactBottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return typeof out === 'string' ? out : redactBottom({ text })
}

/** Official `prompt.paint` (`sNi` / `a5s` / `l5s` in `chunk-872997pb.js`). */
export async function runPromptPaint(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<PromptPaintResult> {
  const decorations = input.decorations
  const text = input.text
  if (!Array.isArray(decorations)) {
    hostCheck(
      'prompt.paint',
      'takes { decorations } (an array of { start, end } runs)',
      plugin,
    )
  }
  if (
    typeof text !== 'string' &&
    !(text === undefined && decorations.length === 0)
  ) {
    hostCheck(
      'prompt.paint',
      'takes { text } (a string, the draft the runs were computed for)',
      plugin,
    )
  }
  const decErr = validatePromptDecorations(decorations)
  if (decErr !== undefined) {
    hostCheck('prompt.paint', decErr, plugin)
  }
  const normalizedDecorations = decorations as ReadonlyArray<
    Record<string, unknown>
  >
  const pluginKey = plugin ?? ''
  const paintBottom = async (
    payload: Record<string, unknown>,
  ): Promise<PromptPaintResult> => {
    const snap = currentPromptSnapshot()
    const targetDecorations = Array.isArray(payload.decorations)
      ? (payload.decorations as ReadonlyArray<Record<string, unknown>>)
      : normalizedDecorations
    const targetText =
      typeof payload.text === 'string' ? payload.text : undefined
    const isPainted = targetDecorations.length === 0 || snap.text === targetText
    if (isPainted) {
      extraState().paintedDecorations.set(pluginKey, {
        ...(targetText !== undefined ? { text: targetText } : {}),
        decorations: targetDecorations.map(d => ({ ...d })),
      })
    } else {
      extraState().paintedDecorations.set(pluginKey, { decorations: [] })
    }
    return {
      isPainted,
      text: snap.text,
      cursor: snap.cursor,
    }
  }
  const eventPayload: Record<string, unknown> = {
    ...(typeof text === 'string' ? { text } : {}),
    decorations: normalizedDecorations,
  }
  if (!hasMatchingFunctionHook('prompt.paint', eventPayload)) {
    return paintBottom(eventPayload)
  }
  const out = await runFunctionHookChain(
    'prompt.paint',
    eventPayload,
    paintBottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  if (isEventRecord(out) && typeof out.isPainted === 'boolean') {
    const snap = currentPromptSnapshot()
    return {
      isPainted: out.isPainted,
      text: typeof out.text === 'string' ? out.text : snap.text,
      cursor: typeof out.cursor === 'number' ? out.cursor : snap.cursor,
    }
  }
  return paintBottom(eventPayload)
}

/** Official `vQn` (`chunk-872997pb.js`): `$.agent.call(input, { signal? })`. */
export async function runAgentCall(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<unknown> {
  if (
    typeof input.tool !== 'string' ||
    input.tool === '' ||
    !isEventRecord(input.input) ||
    (input.agentId !== undefined &&
      (typeof input.agentId !== 'string' || input.agentId === ''))
  ) {
    hostCheck(
      'agent.call',
      "takes { tool, input, agentId? } (the tool's name, its arguments, an object, and the id of the agent whose call it is)",
      plugin,
    )
  }
  const signal = isAbortSignal(input.signal) ? input.signal : undefined
  if (signal?.aborted) {
    return { deny: 'aborted' }
  }
  const tool = input.tool as string
  const toolInput = input.input as Record<string, unknown>
  const agentId = typeof input.agentId === 'string' ? input.agentId : undefined
  const reserved = RESERVED_HOST_TOOLS[tool]
  if (reserved !== undefined) {
    return { deny: `$.agent.call: ${reserved}` }
  }
  const eventPayload: Record<string, unknown> = {
    tool,
    input: toolInput,
    ...(agentId !== undefined ? { agentId } : {}),
  }
  const callBottom = async (
    passed: Record<string, unknown>,
  ): Promise<unknown> => {
    if (signal?.aborted) return { deny: 'aborted' }
    const passedTool = typeof passed.tool === 'string' ? passed.tool : tool
    const passedInput = isEventRecord(passed.input) ? passed.input : toolInput
    const passedAgentId =
      typeof passed.agentId === 'string' ? passed.agentId : agentId
    const reservedPassed = RESERVED_HOST_TOOLS[passedTool]
    if (reservedPassed !== undefined) {
      return { deny: `$.agent.call: ${reservedPassed}` }
    }
    return runToolCall(
      {
        tool: passedTool,
        ...passedInput,
        ...(passedAgentId !== undefined ? { agentId: passedAgentId } : {}),
      },
      plugin,
    )
  }
  if (!hasMatchingFunctionHook('agent.call', eventPayload)) {
    return callBottom(eventPayload)
  }
  return runFunctionHookChain(
    'agent.call',
    eventPayload,
    callBottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin), signal },
  )
}

/** Official `AJn` (`chunk-872997pb.js`): `$.agent.limits()`. */
export async function runAgentLimits(): Promise<AgentLimits> {
  const { resolveMaxConcurrentSubagents, resolveMaxSubagentSpawnDepth } =
    await import('../../sessionSpawnCaps.js')
  return {
    concurrent: resolveMaxConcurrentSubagents(),
    depth: resolveMaxSubagentSpawnDepth(),
    isBackgroundEnabled: !isBackgroundTasksDisabled(),
  }
}

/** Official `F3s` (`chunk-872997pb.js`): `$.ui.place({ id })`. */
export async function runUiPlace(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<UiPlaceResult> {
  const idErr = paneIdCheck(input.id)
  if (idErr !== undefined) {
    hostCheck('ui.place', idErr, plugin)
  }
  const id = input.id as string
  const owner = plugin ?? ''
  const state = extraState()
  const undrawn = state.placedUndrawnReason
  const existing = state.placedRows.find(
    row => row.plugin === owner && row.id === id,
  )
  if (existing !== undefined) {
    return undrawn === undefined
      ? { isPlaced: true, requestId: existing.uuid }
      : { isPlaced: false, requestId: existing.uuid, reason: undrawn }
  }
  const ownedCount = state.placedRows.filter(row => row.plugin === owner).length
  if (ownedCount >= UI_PLACED_ROWS_CAP) {
    return {
      isPlaced: false,
      reason: `a plugin holds at most ${UI_PLACED_ROWS_CAP} placed rows`,
    }
  }
  const row: UiPlacedRow = {
    type: 'system',
    subtype: 'placed',
    plugin: owner,
    id,
    content: '',
    persist: false,
    timestamp: new Date().toISOString(),
    uuid: randomUUID(),
  }
  state.placedRows.push(row)
  return undrawn === undefined
    ? { isPlaced: true, requestId: row.uuid }
    : { isPlaced: false, requestId: row.uuid, reason: undrawn }
}

/** Official `ui.browse` (`chunk-872997pb.js@3890410`): `$.ui.browse({ url })`. */
export async function runUiBrowse(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<UiBrowseResult> {
  if (typeof input.url !== 'string') {
    hostCheck('ui.browse', 'takes { url } (a string)', plugin)
  }
  const who = plugin ? `${plugin}: ` : ''
  const checked = validateBrowseUrl(input.url as string)
  if ('error' in checked) {
    throw new Error(`${who}$.ui.browse: refused: ${checked.error}`)
  }
  const { parsed } = checked
  if (
    isDisklessActive() ||
    process.env.CLAUDE_CODE_EVAL_CONFINED === '1' ||
    process.env.CLAUDE_CODE_EVAL_CONFINED === 'true'
  ) {
    logForDebugging(`$.ui.browse (${plugin ?? ''}): ${parsed.host}: refused`)
    return { isOpened: false, reason: 'refused' }
  }
  if (
    isAnthropicHostedCloudSession() ||
    process.env.CLAUDE_CODE_REMOTE === '1' ||
    process.env.CLAUDE_CODE_REMOTE === 'true'
  ) {
    logForDebugging(`$.ui.browse (${plugin ?? ''}): ${parsed.host}: elsewhere`)
    return { isOpened: false, reason: 'elsewhere' }
  }
  const openRes = await browserModule.openBrowserDetailed(parsed.href)
  if (openRes.ok) {
    logForDebugging(`$.ui.browse (${plugin ?? ''}): ${parsed.host}: opener ran`)
    return { isOpened: true }
  }
  if (openRes.reason === 'timeout') {
    logForDebugging(
      `$.ui.browse (${plugin ?? ''}): ${parsed.host}: opener timeout`,
    )
    return { isOpened: true, isTimedOut: true }
  }
  logForDebugging(
    `$.ui.browse (${plugin ?? ''}): ${parsed.host}: opener ${openRes.reason}`,
  )
  return { isOpened: false, reason: 'no-browser' }
}

/** Official `xhd` (`chunk-872997pb.js@3802580`): `$.process.hookEnv()`. */
export async function runProcessHookEnv(
  plugin?: string,
): Promise<Record<string, string>> {
  const mod = plugin
    ? fhState().loadedModules.find(
        m => m.name === plugin && m.status !== 'unloaded',
      )
    : undefined
  const pluginRoot = mod?.root ?? process.cwd()
  const pluginId = plugin ?? mod?.name ?? 'unknown'
  let configDir: string
  try {
    const { getClaudeConfigHomeDir } = await import('../../envUtils.js')
    configDir = getClaudeConfigHomeDir()
  } catch {
    configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
  }
  const dataDir = join(
    configDir,
    'plugins',
    'data',
    sanitizePluginDataSegment(pluginId),
  )
  try {
    mkdirSync(dataDir, { recursive: true })
  } catch {
    // best-effort directory creation (diskless or read-only homedir)
  }
  let sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? ''
  let projectDir: string | null = null
  let attended = true
  try {
    const boot = await import('../../../bootstrap/state.js')
    sessionId = boot.getSessionId() || sessionId
    projectDir = boot.getProjectRoot() || null
    attended = !boot.getIsNonInteractiveSession()
  } catch {
    // fall back to cwd/env
  }
  if (!projectDir) {
    try {
      const { getCwd } = await import('../../cwd.js')
      projectDir = getCwd()
    } catch {
      projectDir = process.cwd()
    }
  }
  return {
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: sessionId,
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_SESSION_ATTENDED: attended ? '1' : '0',
    CLAUDE_PID: String(process.pid),
    ...(projectDir !== null ? { CLAUDE_PROJECT_DIR: projectDir } : {}),
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    CLAUDE_PLUGIN_DATA: dataDir,
  }
}

/** Official `iCo` (`chunk-872997pb.js@3875520`): `$.wasm.compile(source)`. */
export async function runWasmCompile(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<{ bytes: Uint8Array }> {
  const who = plugin ? `${plugin}: ` : ''
  const rawPath = input.path
  const rawBytes = input.bytes
  const rawBase64 = input.base64
  let bytes: Uint8Array
  let resolvedRelativePath: string | undefined

  if (
    typeof rawPath === 'string' &&
    rawBytes === undefined &&
    rawBase64 === undefined
  ) {
    if (rawPath === '') {
      hostCheck('wasm.compile', 'takes a path or bytes', plugin)
    }
    const mod = plugin
      ? fhState().loadedModules.find(
          m => m.name === plugin && m.status !== 'unloaded',
        )
      : undefined
    const baseRoot = mod?.root ?? (await resolvePluginFsBaseCwd())
    await refusePluginFsNetworkPath(rawPath, 'wasm.compile', plugin, baseRoot)
    const fullPath = resolve(baseRoot, rawPath)
    const rel = relative(resolve(baseRoot), fullPath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(
        `${who}$.wasm.compile: ${rawPath} refused: path escapes plugin root`,
      )
    }
    const st = statSync(fullPath)
    if (!st.isFile()) {
      throw new Error(
        `${who}$.wasm.compile: ${rawPath} refused: not a regular file`,
      )
    }
    if (st.size > WASM_BYTE_LIMIT) {
      throw new Error(
        `${who}$.wasm.compile: takes at most ${WASM_BYTE_LIMIT} bytes`,
      )
    }
    bytes = new Uint8Array(readFileSync(fullPath))
    resolvedRelativePath = rawPath
  } else if (rawPath === undefined && rawBytes instanceof Uint8Array) {
    if (rawBytes.byteLength > WASM_BYTE_LIMIT) {
      hostCheck(
        'wasm.compile',
        `takes at most ${WASM_BYTE_LIMIT} bytes`,
        plugin,
      )
    }
    bytes = new Uint8Array(rawBytes)
  } else if (rawPath === undefined && typeof rawBase64 === 'string') {
    const decoded = Buffer.from(rawBase64, 'base64')
    if (decoded.byteLength > WASM_BYTE_LIMIT) {
      hostCheck(
        'wasm.compile',
        `takes at most ${WASM_BYTE_LIMIT} bytes`,
        plugin,
      )
    }
    bytes = new Uint8Array(decoded)
  } else {
    hostCheck('wasm.compile', 'takes a path or bytes', plugin)
  }

  const sharedErr = validateWasmNoSharedMemory(bytes)
  if (sharedErr !== undefined) {
    throw new Error(`${who}$.wasm.compile: ${sharedErr}`)
  }

  const hookPayload: Record<string, unknown> = {
    ...(resolvedRelativePath !== undefined
      ? { path: resolvedRelativePath }
      : {}),
    base64: Buffer.from(bytes).toString('base64'),
  }
  if (!hasMatchingFunctionHook('wasm.compile', hookPayload)) {
    return { bytes }
  }
  const out = await runFunctionHookChain(
    'wasm.compile',
    hookPayload,
    async passed => ({
      value: {
        base64:
          typeof passed.base64 === 'string'
            ? passed.base64
            : hookPayload.base64,
      },
    }),
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  if (isEventRecord(out) && typeof out.deny === 'string') {
    throw new Error(`${who}$.wasm.compile: ${out.deny}`)
  }
  const val = isEventRecord(out) && isEventRecord(out.value) ? out.value : out
  if (isEventRecord(val) && typeof val.base64 === 'string') {
    const finalBytes = new Uint8Array(Buffer.from(val.base64, 'base64'))
    if (finalBytes.byteLength > WASM_BYTE_LIMIT) {
      throw new Error(
        `${who}$.wasm.compile: takes at most ${WASM_BYTE_LIMIT} bytes`,
      )
    }
    const postSharedErr = validateWasmNoSharedMemory(finalBytes)
    if (postSharedErr !== undefined) {
      throw new Error(`${who}$.wasm.compile: ${postSharedErr}`)
    }
    return { bytes: finalBytes }
  }
  return { bytes }
}

/** Official `Zdo` (`chunk-872997pb.js`): `$.vcs.detect({ path })`. */
export async function runVcsDetect(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<VcsWorkingCopy | null> {
  if (typeof input.path !== 'string' || input.path === '') {
    hostCheck('vcs.detect', 'takes a path', plugin)
  }
  const baseCwd = await resolvePluginFsBaseCwd()
  await refusePluginFsNetworkPath(
    input.path as string,
    'vcs.detect',
    plugin,
    baseCwd,
  )
  const resolvedPath = resolve(baseCwd, input.path as string)
  const payload = { path: resolvedPath }
  const bottom = async (p: Record<string, unknown>) =>
    detectGitWorkingCopy(typeof p.path === 'string' ? p.path : resolvedPath)
  if (!hasMatchingFunctionHook('vcs.detect', payload)) {
    return bottom(payload)
  }
  const out = await runFunctionHookChain(
    'vcs.detect',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return (out ?? null) as VcsWorkingCopy | null
}

/** Official `BTa` (`chunk-872997pb.js` + `chunk-dmy66wgm.js`): `$.vcs.diff(...)`. */
export async function runVcsDiff(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<VcsDiffResult> {
  if (typeof input.path !== 'string' || input.path === '') {
    hostCheck('vcs.diff', 'takes a path', plugin)
  }
  const vcs = input.vcs
  const base = input.base
  const paths = input.paths
  const isStatOnly = input.isStatOnly
  if (
    typeof vcs !== 'string' ||
    (base !== 'head' && base !== 'default') ||
    (paths !== undefined &&
      (!Array.isArray(paths) || !paths.every(p => typeof p === 'string'))) ||
    (isStatOnly !== undefined && typeof isStatOnly !== 'boolean')
  ) {
    hostCheck(
      'vcs.diff',
      'takes { path, vcs, base: "head" or "default", paths?, isStatOnly? }',
      plugin,
    )
  }
  const baseCwd = await resolvePluginFsBaseCwd()
  await refusePluginFsNetworkPath(
    input.path as string,
    'vcs.diff',
    plugin,
    baseCwd,
  )
  const resolvedPath = resolve(baseCwd, input.path as string)
  const payload: Record<string, unknown> = {
    path: resolvedPath,
    vcs,
    base,
    ...(paths !== undefined ? { paths } : {}),
    ...(isStatOnly !== undefined ? { isStatOnly } : {}),
  }
  const bottom = async (p: Record<string, unknown>): Promise<VcsDiffResult> => {
    const pVcs = typeof p.vcs === 'string' ? p.vcs : (vcs as string)
    const pBase = p.base === 'default' ? 'default' : 'head'
    const pPath = typeof p.path === 'string' ? p.path : resolvedPath
    const pPaths = Array.isArray(p.paths) ? (p.paths as string[]) : undefined
    const pStatOnly = p.isStatOnly === true
    if (pVcs !== 'git') {
      return { unknown: null }
    }
    const copy = await detectGitWorkingCopy(pPath)
    if (copy === null) {
      return { unknown: null }
    }
    if (copy.revision === null) {
      return { unknown: 'no commits yet' }
    }
    let compareRef = 'HEAD'
    let baseLabel = 'HEAD'
    if (pBase === 'default') {
      const targetBranch = copy.defaultBranch
      if (!targetBranch) {
        return { unknown: 'no default branch to compare with' }
      }
      const mbRes = await runGit(copy.root, [
        'merge-base',
        'HEAD',
        `origin/${targetBranch}`,
      ])
      if (mbRes.code !== 0 || mbRes.stdout.trim() === '') {
        const localMb = await runGit(copy.root, [
          'merge-base',
          'HEAD',
          targetBranch,
        ])
        if (localMb.code !== 0 || localMb.stdout.trim() === '') {
          return { unknown: 'no default branch to compare with' }
        }
        compareRef = localMb.stdout.trim()
      } else {
        compareRef = mbRes.stdout.trim()
      }
      baseLabel = targetBranch
    }
    const [diffRes, untrackedRes] = await Promise.all([
      runGit(copy.root, ['diff', '-M', '--numstat', '-z', compareRef, '--']),
      runGit(copy.root, ['ls-files', '--others', '--exclude-standard', '-z']),
    ])
    if (diffRes.code !== 0 || untrackedRes.code !== 0) {
      return { unknown: 'Git did not answer' }
    }
    const seen = new Set<string>()
    const files: VcsDiffFile[] = []
    for (const entry of parseGitNumstatZ(diffRes.stdout)) {
      if (!filterPaths(entry.path, entry.renamedFrom, pPaths)) continue
      if (seen.has(entry.path)) continue
      seen.add(entry.path)
      files.push(entry)
    }
    for (const rawName of untrackedRes.stdout.split('\0')) {
      if (!rawName || seen.has(rawName)) continue
      if (!filterPaths(rawName, null, pPaths)) continue
      seen.add(rawName)
      files.push({
        path: rawName,
        renamedFrom: null,
        added: 0,
        removed: 0,
        isBinary: false,
        isUntracked: true,
      })
    }
    if (!pStatOnly) {
      for (const file of files) {
        if (file.isBinary || file.isUntracked) continue
        const patchRes = await runGit(copy.root, [
          'diff',
          '--no-color',
          compareRef,
          '--',
          file.path,
        ])
        if (patchRes.code === 0 && patchRes.stdout !== '') {
          file.patch = patchRes.stdout
        }
      }
    }
    return { base: baseLabel, files }
  }
  if (!hasMatchingFunctionHook('vcs.diff', payload)) {
    return bottom(payload)
  }
  const out = await runFunctionHookChain(
    'vcs.diff',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return (isEventRecord(out) ? out : await bottom(payload)) as VcsDiffResult
}

/** Official `Nai` (`chunk-872997pb.js`): `$.vcs.isolate(...)`. */
export async function runVcsIsolate(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<VcsIsolateResult> {
  const name = input.name
  const from = input.from
  const forKind = input.for
  const base = input.base
  const agentId = input.agentId
  const parentAgentId = input.parentAgentId
  if (
    typeof name !== 'string' ||
    typeof from !== 'string' ||
    !isAbsolute(from) ||
    (forKind !== 'agent' && forKind !== 'session') ||
    (base !== 'fresh' && base !== 'head') ||
    (agentId !== undefined && typeof agentId !== 'string') ||
    (parentAgentId !== undefined && typeof parentAgentId !== 'string')
  ) {
    hostCheck(
      'vcs.isolate',
      'takes { name, from, for, base } (from absolute, for "agent" or "session", base "fresh" or "head")',
      plugin,
    )
  }
  const nameErr = validateVcsIsolateName(name as string)
  if (nameErr !== undefined) {
    hostCheck('vcs.isolate', nameErr, plugin)
  }
  await refusePluginFsNetworkPath(
    from as string,
    'vcs.isolate',
    plugin,
    from as string,
  )
  const payload: Record<string, unknown> = {
    name,
    from,
    for: forKind,
    base,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(parentAgentId !== undefined ? { parentAgentId } : {}),
  }
  const bottom = async (): Promise<VcsIsolateResult> => {
    const copy = await detectGitWorkingCopy(from as string)
    if (copy === null) {
      return { deny: 'not a git repository' }
    }
    const baseRoot = copy.mainRoot ?? copy.root
    const worktreesRoot = join(baseRoot, '.claude', 'worktrees')
    const targetDir = resolve(worktreesRoot, normalize(name as string))
    const rel = relative(worktreesRoot, targetDir)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      return { deny: 'worktree name escapes worktrees directory' }
    }
    mkdirSync(worktreesRoot, { recursive: true })
    const branchName = `worktree-${(name as string).replace(/\//g, '-')}`
    const addArgs = ['worktree', 'add', '-b', branchName, targetDir, 'HEAD']
    const addRes = await runGit(copy.root, addArgs)
    if (addRes.code !== 0) {
      return {
        deny:
          addRes.stderr.trim() ||
          `git worktree add failed (exit ${addRes.code})`,
      }
    }
    let resolvedWt = targetDir
    try {
      resolvedWt = realpathSync(targetDir)
    } catch {
      resolvedWt = targetDir
    }
    const revRes = await runGit(resolvedWt, ['rev-parse', 'HEAD'])
    const rev = revRes.code === 0 ? revRes.stdout.trim() : undefined
    return {
      path: resolvedWt,
      vcs: 'git',
      branch: branchName,
      ...(rev ? { revision: rev } : {}),
    }
  }
  if (!hasMatchingFunctionHook('vcs.isolate', payload)) {
    return bottom()
  }
  const out = await runFunctionHookChain(
    'vcs.isolate',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return (isEventRecord(out) ? out : await bottom()) as VcsIsolateResult
}

/** Official `Fai` (`chunk-872997pb.js`): `$.vcs.list({ path })`. */
export async function runVcsList(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<readonly VcsListedCopy[]> {
  if (typeof input.path !== 'string' || input.path === '') {
    hostCheck('vcs.list', 'takes a path', plugin)
  }
  const baseCwd = await resolvePluginFsBaseCwd()
  await refusePluginFsNetworkPath(
    input.path as string,
    'vcs.list',
    plugin,
    baseCwd,
  )
  const resolvedPath = resolve(baseCwd, input.path as string)
  const payload = { path: resolvedPath }
  const bottom = async (
    p: Record<string, unknown>,
  ): Promise<readonly VcsListedCopy[]> => {
    const target = typeof p.path === 'string' ? p.path : resolvedPath
    const res = await runGit(target, ['worktree', 'list', '--porcelain'])
    if (res.code !== 0) return []
    return parseGitWorktreeList(res.stdout)
  }
  if (!hasMatchingFunctionHook('vcs.list', payload)) {
    return bottom(payload)
  }
  const out = await runFunctionHookChain(
    'vcs.list',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return Array.isArray(out) ? (out as VcsListedCopy[]) : bottom(payload)
}

/** Official `$ai` (`chunk-872997pb.js`): `$.vcs.status({ path, ... })`. */
export async function runVcsStatus(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<VcsStatusResult> {
  const path = input.path
  const name = input.name
  const vcs = input.vcs
  const since = input.since
  const agentId = input.agentId
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    (name !== undefined && typeof name !== 'string') ||
    (vcs !== undefined && typeof vcs !== 'string') ||
    (since !== undefined && typeof since !== 'string') ||
    (agentId !== undefined && typeof agentId !== 'string')
  ) {
    hostCheck(
      'vcs.status',
      'takes { path, name?, vcs?, since? } (strings, path absolute)',
      plugin,
    )
  }
  await refusePluginFsNetworkPath(
    path as string,
    'vcs.status',
    plugin,
    path as string,
  )
  const payload: Record<string, unknown> = {
    path,
    ...(name !== undefined ? { name } : {}),
    ...(vcs !== undefined ? { vcs } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
  }
  const bottom = async (): Promise<VcsStatusResult> => {
    if (vcs !== undefined && vcs !== 'git') {
      return { unknown: `unsupported vcs: ${String(vcs)}` }
    }
    const [statusRes, headRes] = await Promise.all([
      runGit(path as string, ['status', '--porcelain=v1', '-z']),
      runGit(path as string, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    ])
    if (statusRes.code !== 0) {
      return {
        unknown:
          statusRes.stderr.trim() ||
          `git status failed (exit ${statusRes.code})`,
      }
    }
    const changes = parseGitPorcelainChanges(statusRes.stdout)
    const revision =
      headRes.code === 0 && headRes.stdout.trim() !== ''
        ? headRes.stdout.trim()
        : undefined
    let unpublished = 0
    if (typeof since === 'string' && since !== '') {
      const countRes = await runGit(path as string, [
        'rev-list',
        '--count',
        `${since}..HEAD`,
      ])
      if (countRes.code === 0) {
        unpublished = Number.parseInt(countRes.stdout.trim(), 10) || 0
      }
    } else {
      const upstreamRes = await runGit(path as string, [
        'rev-list',
        '--count',
        '@{u}..HEAD',
      ])
      if (upstreamRes.code === 0) {
        unpublished = Number.parseInt(upstreamRes.stdout.trim(), 10) || 0
      }
    }
    return {
      changes,
      unpublished,
      ...(revision !== undefined ? { revision } : {}),
    }
  }
  if (!hasMatchingFunctionHook('vcs.status', payload)) {
    return bottom()
  }
  const out = await runFunctionHookChain(
    'vcs.status',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return (isEventRecord(out) ? out : await bottom()) as VcsStatusResult
}

/** Official `Hai` (`chunk-872997pb.js`): `$.vcs.release(...)`. */
export async function runVcsRelease(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<VcsReleaseResult> {
  const path = input.path
  const name = input.name
  const vcs = input.vcs
  const isDiscard = input.isDiscard
  const reason = input.reason
  const agentId = input.agentId
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    typeof isDiscard !== 'boolean' ||
    typeof name !== 'string' ||
    typeof vcs !== 'string' ||
    typeof reason !== 'string' ||
    (agentId !== undefined && typeof agentId !== 'string')
  ) {
    hostCheck(
      'vcs.release',
      'takes { path, name, vcs, isDiscard, reason } (path absolute, isDiscard a boolean, the rest strings)',
      plugin,
    )
  }
  await refusePluginFsNetworkPath(
    path as string,
    'vcs.release',
    plugin,
    path as string,
  )
  const payload: Record<string, unknown> = {
    path,
    name,
    vcs,
    isDiscard,
    reason,
    ...(agentId !== undefined ? { agentId } : {}),
  }
  const bottom = async (): Promise<VcsReleaseResult> => {
    if (vcs !== 'git') {
      return { kept: `unsupported vcs: ${vcs as string}` }
    }
    const copy = await detectGitWorkingCopy(path as string)
    if (copy === null) {
      return { kept: 'not a git working copy' }
    }
    if (copy.mainRoot === null || copy.root === copy.mainRoot) {
      return { kept: 'refused to remove main working copy' }
    }
    if (!isDiscard) {
      const statusRes = await runGit(copy.root, [
        'status',
        '--porcelain=v1',
        '-z',
      ])
      if (statusRes.code === 0 && statusRes.stdout.trim() !== '') {
        return { kept: 'working copy has uncommitted changes' }
      }
    }
    const rmArgs = isDiscard
      ? ['worktree', 'remove', '--force', copy.root]
      : ['worktree', 'remove', copy.root]
    const rmRes = await runGit(copy.mainRoot, rmArgs)
    if (rmRes.code !== 0) {
      return {
        kept:
          rmRes.stderr.trim() ||
          `git worktree remove failed (exit ${rmRes.code})`,
      }
    }
    return { isReleased: true }
  }
  if (!hasMatchingFunctionHook('vcs.release', payload)) {
    return bottom()
  }
  const out = await runFunctionHookChain(
    'vcs.release',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin) },
  )
  return (isEventRecord(out) ? out : await bottom()) as VcsReleaseResult
}

/** Official `N5s` (`chunk-872997pb.js@3807764`): `$.turn.background({ turnId })`. */
export async function runTurnBackground(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<TurnBackgroundResult> {
  const turnId = input.turnId
  if (typeof turnId !== 'string' || turnId === '') {
    hostCheck(
      'turn.background',
      'takes { turnId } (the id turn.start carried)',
      plugin,
    )
  }
  const who = plugin ? `${plugin}: ` : ''
  const running = getMainThreadTurn()
  if (!running) {
    throw new Error(
      `${who}$.turn.background: no turn is running (asked for ${turnId as string})`,
    )
  }
  if (running.turnId !== turnId) {
    throw new Error(
      `${who}$.turn.background: ${turnId as string} is not the running turn (${running.turnId}); a hook frees the turn turn.start told it about`,
    )
  }
  const handler = extraState().turnBackgroundHandler
  if (handler === undefined || isBackgroundTasksDisabled()) {
    return { moved: 0, isDisabled: true }
  }
  const moved = handler()
  logForDebugging(`$.turn.background (${plugin ?? ''}): moved ${moved}`)
  return { moved }
}

/** Official `qEo` (`chunk-872997pb.js@3829132`): `$.decision.ask(...)`. */
export async function runDecisionAsk(
  input: Record<string, unknown>,
  plugin?: string,
): Promise<unknown> {
  const signal = isAbortSignal(input.signal) ? input.signal : undefined
  const handler = extraState().decisionAskHandler
  const payload = { ...input }
  delete payload.signal
  const bottom = async (p: Record<string, unknown>) => {
    if (handler === undefined) {
      throw new Error('this build has no $.decision')
    }
    return handler(p, { plugin: plugin ?? '', signal })
  }
  if (!hasMatchingFunctionHook('decision.ask', payload)) {
    return bottom(payload)
  }
  return runFunctionHookChain(
    'decision.ask',
    payload,
    bottom,
    undefined,
    undefined,
    { origin: resolveHookCallOrigin(plugin), signal },
  )
}

/** Official `YEo` (`chunk-872997pb.js@3829240`): `$.feedback.{review,draft,discard}`. */
export async function runFeedbackOp(
  op: 'feedback.review' | 'feedback.draft' | 'feedback.discard',
  input: Record<string, unknown>,
  plugin?: string,
): Promise<unknown> {
  const host = extraState().feedbackHost
  const owner = plugin ?? ''
  if (op === 'feedback.discard') {
    if (typeof input.draftId !== 'string') {
      hostCheck(op, 'takes { draftId }', plugin)
    }
    if (host === undefined) {
      return { isFound: false }
    }
    return host.feedbackDiscard(input.draftId as string, owner)
  }
  const problem = host?.draftProblem?.(input)
  if (problem !== undefined) {
    hostCheck(op, problem, plugin)
  }
  if (host === undefined) {
    return FEEDBACK_UNAVAILABLE
  }
  return op === 'feedback.review'
    ? host.feedbackReview(input, owner)
    : host.feedbackDraft(input, owner)
}
