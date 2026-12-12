/**
 * Function hooks submodule: hostOp
 * Extracted from src/utils/plugins/functionHooksModules.ts.
 */
import { logForDebugging } from '../../debug.js'
import { isDisklessActive } from '../../disklessGuards.js'
import {
  isAnthropicHostedCloudSession,
  isProjectScopeBlockedEnvVar,
} from '../../managedEnvConstants.js'
import { firstPartyNameToCanonical } from '../../model/canonicalName.js'
import { getMarketingNameForModel } from '../../model/model.js'
import {
  getDensableCatalogModel,
  resolveCatalogIdFromProviderId,
} from '../../model/modelCatalogCapabilities.js'
import { getPromptInputCursorState } from '../../promptInputCursorStore.js'
import { randomUUID } from 'crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { dirname, join, resolve } from 'path'
import {
  FS_BYTE_LIMIT,
  PROMPT_MEDIA_ABSENT,
  UI_HOST_TEXT_MAX,
  UI_TOAST_COOLDOWN_MS,
  UI_TOAST_TIMEOUT_MS_MAX,
  configValueCheck,
  firstRecord,
  hostCheck,
  hostTextCheck,
  isAbortSignal,
  isEventRecord,
  mapUiNotifyChannel,
  pathFrom,
  sessionSendCheck,
  stringArg,
  uiLogToCheck,
  validateModelCompleteInput,
  validateNotifyKey,
  validateUiNotifyInput,
  waitClockMs,
} from './constants.js'
import {
  runAgentCall,
  runAgentLimits,
  runDecisionAsk,
  runFeedbackOp,
  runProcessHookEnv,
  runPromptPaint,
  runSessionMachine,
  runSessionRedact,
  runTurnBackground,
  runUiBrowse,
  runUiPlace,
  runVcsDetect,
  runVcsDiff,
  runVcsIsolate,
  runVcsList,
  runVcsRelease,
  runVcsStatus,
  runWasmCompile,
} from './extraOps337.js'
import { notifyDrawingReadersOfKeys } from './faultRender.js'
import { dispatchTelemetryLog, runFunctionHookChain } from './hookChain.js'
import {
  closeHeldProcess,
  endHeldProcess,
  fetchHttp,
  isPluginBlockedProcessEnvVar,
  openHeldProcess,
  readHeldProcess,
  refusePluginFsNetworkPath,
  resolvePluginFsBaseCwd,
  runAudioPlay,
  runAudioSpeak,
  runFsAncestors,
  runProcess,
  sendHeldProcess,
  signalHeldProcess,
  spawnProcessStream,
  streamHttp,
  validateProcessOpenRequest,
  validateProcessReadArgs,
  validateProcessSendArgs,
  validateProcessSignalArgs,
  validateProcessSpawnRequest,
  type ProcessAllowedSignal,
} from './processAndIo.js'
import {
  emitModToolActivityHeartbeat,
  getPluginCriticalPathCoordinator,
} from './runtimeWave337.js'
import {
  appendNamedSessionRow,
  getEngineReadonlyState,
  getFsPathVersion,
  getSessionAppendRowHandler,
  getSessionLoadHandler,
  getSessionPromptCacheSnapshot,
  getSessionStateSnapshot,
  getWave334SessionStartedAt,
  isEngineReadonlyStateKey,
  noteFsPathMutated,
  recordTranscriptPersistedState,
  registerSessionWaitUntil,
} from './runtimeWave334.js'
import {
  countSessionTurns,
  listPluginCommands,
  listSessionMessages,
  readPromptMediaById,
  registerPluginCommand,
  disposePluginCommand,
  runPluginCommand,
  runPromptFill,
  runPromptSubmit,
  runSessionCompact,
  runSessionSend,
  runTurnAbort,
} from './promptAndSession.js'
import {
  beginPersonalEnvSetTrack,
  clearPersonalEnvSetTrack,
  readHostScopedEnvValue,
  runPluginStore,
  runSessionAuthorize,
  runSettingsRead,
  writeHostScopedEnvValue,
} from './settingsAndEnv.js'
import {
  activeHookModuleAls,
  activeHookServingAls,
  checkPluginInputRefusal,
  fhState,
  hasMatchingFunctionHook,
  isStateOwnerMatch,
  noteStateRead,
  readStateRef,
  resolveHookCallOrigin,
  stateKey,
  withSessionStartDedup,
} from './state.js'
import { runThemeClear, runThemeSet, themeSetCheck } from './theme.js'
import {
  applyRewrittenModelCompletePrompt,
  disposePluginAgent,
  disposePluginTool,
  listPluginAgents,
  registerPluginAgent,
  resolveModelIdForFrom,
  runAgentSpawn,
  runMcpCall,
  runMcpConnect,
  runModelClassify,
  runModelComplete,
  runModelFork,
  runModelStream,
  runPluginRegister,
  runToolCall,
  runToolCheck,
  runToolList,
  runToolRegister,
} from './toolsAndAgents.js'
import type {
  ConfigOverlayValue,
  HookServingContext,
  ModelFromRef,
} from './types.js'
import {
  attachedClientAnswering,
  runInterfaceCall,
  runUiAsk,
  runUiHost,
  runUiStatus,
} from './uiRender.js'
import {
  sessionCompactMessagesCheck,
  validatePromptDecorations,
} from './uiValidation.js'

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE_?KEY|COOKIE|SESSION_?ID|SIGNING_?KEY|ACCESS_?KEY|CLIENT_?SECRET)(?:_|$)/i

const SECRET_ENV_PREFIXES = [
  'ANTHROPIC_',
  'OPENAI_',
  'GEMINI_',
  'GROK_',
  'XAI_',
  'AWS_',
  'AZURE_',
  'GCP_',
  'GOOGLE_API',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GH_',
  'GITHUB_',
  'GITLAB_',
  'NPM_',
  'PYPI_',
  'DOCKER_',
  'SSH_AUTH_SOCK',
  'GPG_',
  'KUBECONFIG',
  'DATABASE_URL',
  'REDIS_URL',
  'SLACK_',
  'STRIPE_',
  'TWILIO_',
] as const

const SAFE_USER_PLUGIN_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'SHELL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'LANG',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'PWD',
  'EDITOR',
  'VISUAL',
  'CI',
  'NODE_ENV',
  'CLAUDE_PROJECT_DIR',
  'CLAUDE_CONFIG_DIR',
  'COLUMNS',
  'LINES',
])

const SAFE_USER_PLUGIN_ENV_PREFIXES = [
  'LC_',
  'XDG_',
  'CLAUDE_PLUGIN_',
  'CLAUDE_TEST_',
] as const

export function isEnvVarReadableByPlugin(
  name: string,
  plugin?: string,
): boolean {
  const upper = name.toUpperCase()
  // Never expose credential/secret variables to plugins via $.env.get
  if (
    SECRET_ENV_NAME_RE.test(upper) ||
    SECRET_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
  ) {
    return false
  }
  // Allow reading back non-secret vars written into this host's overlay via $.env.set
  if (fhState().pluginEnvOverlay.has(name)) {
    return true
  }
  const mod = plugin
    ? fhState().loadedModules.find(
        m => m.name === plugin && m.status !== 'unloaded',
      )
    : undefined
  const isTrusted =
    mod !== undefined &&
    (mod.isManaged === true ||
      mod.tier === 'prepend' ||
      mod.tier === 'builtin' ||
      mod.tier === 'core')
  if (isTrusted) {
    return true
  }
  return (
    SAFE_USER_PLUGIN_ENV_EXACT.has(upper) ||
    SAFE_USER_PLUGIN_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
  )
}

export type ManagedPolicyTier = {
  source: 'remote' | 'mdm' | 'file' | 'parent' | 'hkcu'
  settings: Readonly<Record<string, unknown>>
  personWritable?: true
}

function isNonEmptyPlainSettings(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  )
}

function mergePolicyRecords(
  lower: Record<string, unknown>,
  higher: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...lower }
  for (const [key, val] of Object.entries(higher)) {
    const prev = out[key]
    if (
      prev !== null &&
      typeof prev === 'object' &&
      !Array.isArray(prev) &&
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val)
    ) {
      out[key] = mergePolicyRecords(
        prev as Record<string, unknown>,
        val as Record<string, unknown>,
      )
    } else if (Array.isArray(prev) && Array.isArray(val)) {
      out[key] = [...prev, ...val]
    } else {
      out[key] = val
    }
  }
  return out
}

/**
 * Official 2.1.337 (`claude-code.d.ts` `$.settings.read({ source: "policy" })`):
 * Build highest-precedence-first `managedTiers` (`remote > mdm > file > parent > hkcu`)
 * and `administratorPolicy` composed of non-`personWritable` tiers alone.
 */
export function buildManagedPolicyTiers(sources: {
  remote?: unknown
  mdm?: unknown
  file?: unknown
  parent?: unknown
  hkcu?: unknown
}): {
  managedTiers: ManagedPolicyTier[]
  administratorPolicy: Record<string, unknown>
} {
  const managedTiers: ManagedPolicyTier[] = []
  if (isNonEmptyPlainSettings(sources.remote)) {
    managedTiers.push({ source: 'remote', settings: { ...sources.remote } })
  }
  if (isNonEmptyPlainSettings(sources.mdm)) {
    managedTiers.push({ source: 'mdm', settings: { ...sources.mdm } })
  }
  if (isNonEmptyPlainSettings(sources.file)) {
    managedTiers.push({ source: 'file', settings: { ...sources.file } })
  }
  if (isNonEmptyPlainSettings(sources.parent)) {
    managedTiers.push({ source: 'parent', settings: { ...sources.parent } })
  }
  if (isNonEmptyPlainSettings(sources.hkcu)) {
    managedTiers.push({
      source: 'hkcu',
      settings: { ...sources.hkcu },
      personWritable: true,
    })
  }
  const adminTiers = managedTiers.filter(t => t.personWritable !== true)
  let administratorPolicy: Record<string, unknown> = {}
  for (let i = adminTiers.length - 1; i >= 0; i--) {
    const tier = adminTiers[i]
    if (tier) {
      administratorPolicy = mergePolicyRecords(
        administratorPolicy,
        tier.settings as Record<string, unknown>,
      )
    }
  }
  return { managedTiers, administratorPolicy }
}

async function collectLiveManagedPolicyTiers(): Promise<{
  managedTiers: ManagedPolicyTier[]
  administratorPolicy: Record<string, unknown>
}> {
  let remote: unknown
  let mdm: unknown
  let file: unknown
  let hkcu: unknown
  let parent: unknown
  try {
    const { getActiveRemoteSettings } = await import(
      '../../settings/remoteSettingsState.js'
    )
    remote = getActiveRemoteSettings()
  } catch {
    // optional
  }
  try {
    const { collectMachineLocalManagedSettings } = await import(
      '../../settings/settings.js'
    )
    const local = collectMachineLocalManagedSettings()
    mdm = local.mdm
    file = local.file
    hkcu = local.hkcu
  } catch {
    // optional
  }
  try {
    const { getParentManagedSettings } = await import(
      '../../../bootstrap/state.js'
    )
    parent = getParentManagedSettings()
  } catch {
    // optional
  }
  return buildManagedPolicyTiers({ remote, mdm, file, parent, hkcu })
}

export async function handleHostOp(
  op: string,
  args: unknown[],
  plugin?: string,
): Promise<unknown> {
  const serving = activeHookServingAls.getStore()
  const pauseBudget =
    serving?.budgetTracker !== undefined && serving.isDispatching?.() === false
  serving?.budgetTracker && pauseBudget && serving.budgetTracker.pause()
  try {
    return await handleHostOpInner(op, args, plugin, serving)
  } finally {
    if (pauseBudget) serving?.budgetTracker?.resume()
  }
}

async function handleHostOpInner(
  op: string,
  args: unknown[],
  plugin?: string,
  serving?: HookServingContext,
): Promise<unknown> {
  const [namespace, method] = op.split('.')
  fhState().pluginHostCalls.push({
    namespace: namespace ?? op,
    method: method ?? op,
    args,
  })
  const rec = firstRecord(args)
  if (op === 'session.cwd') {
    const servingCwd = activeHookServingAls.getStore()?.cwd
    if (typeof servingCwd === 'string' && servingCwd !== '') {
      return servingCwd
    }
    try {
      const { getCwd } = await import('../../cwd.js')
      return getCwd()
    } catch {
      return process.cwd()
    }
  }
  if (op === 'session.root') {
    try {
      const { getProjectRoot } = await import('../../../bootstrap/state.js')
      return getProjectRoot()
    } catch {
      return process.cwd()
    }
  }
  if (op === 'session.id') {
    try {
      const { getSessionId } = await import('../../../bootstrap/state.js')
      return getSessionId()
    } catch {
      return process.env.CLAUDE_CODE_SESSION_ID ?? ''
    }
  }
  if (op === 'session.model') {
    try {
      const { getMainLoopModel } = await import('../../model/model.js')
      return getMainLoopModel()
    } catch {
      return process.env.ANTHROPIC_MODEL ?? ''
    }
  }
  if (op === 'session.surface') return 'terminal'
  if (op === 'session.surfaces') return ['terminal']
  if (op === 'session.version') {
    const version = typeof MACRO !== 'undefined' ? MACRO.VERSION : ''
    const base = version.match(/^\d+\.\d+\.\d+(?:-[a-z]+)?/)?.[0]
    const builtAt = typeof MACRO !== 'undefined' ? (MACRO.BUILD_TIME ?? '') : ''
    return {
      version,
      ...(base !== undefined && { base }),
      builtAt,
    }
  }
  if (op === 'session.turns') {
    return countSessionTurns()
  }
  if (op === 'session.messages') {
    return listSessionMessages(rec ?? {}, plugin)
  }
  if (op === 'session.repo') return null
  if (op === 'session.authorize') {
    return runSessionAuthorize(plugin)
  }
  if (op === 'session.usage') {
    const extra = rec
      ? Object.keys(rec).filter(key => key !== 'breakdown' && key !== 'columns')
      : []
    if (rec !== undefined && extra.length > 0) {
      hostCheck(
        op,
        `takes { breakdown, columns } or nothing (not ${extra.join(', ')})`,
        plugin,
      )
    }
    if (
      rec?.breakdown !== undefined &&
      rec.breakdown !== 'summary' &&
      rec.breakdown !== 'full'
    ) {
      hostCheck(
        op,
        `takes breakdown "summary" or "full" (got ${String(rec.breakdown)})`,
        plugin,
      )
    }
    if (
      rec?.columns !== undefined &&
      !(
        typeof rec.columns === 'number' &&
        Number.isInteger(rec.columns) &&
        rec.columns > 0
      )
    ) {
      hostCheck(
        op,
        `takes columns, a positive whole number (got ${String(rec.columns)})`,
        plugin,
      )
    }
    const appState = fhState().functionHooksAppStateReader?.()
    let startedAt = getWave334SessionStartedAt()
    let costUsd = 0
    let hasUnknownPrice = false
    try {
      const { getSessionStartTime, getTotalCostUSD, hasUnknownModelCost } =
        await import('../../../bootstrap/state.js')
      const bootStarted = getSessionStartTime()
      if (typeof bootStarted === 'number' && bootStarted > 0) {
        startedAt = bootStarted
      }
      costUsd = getTotalCostUSD()
      hasUnknownPrice = hasUnknownModelCost()
    } catch {
      // fall back to wave334 start time / 0 cost
    }
    let model =
      typeof appState?.mainLoopModel === 'string' &&
      appState.mainLoopModel !== ''
        ? appState.mainLoopModel
        : undefined
    if (model === undefined) {
      try {
        const { getDefaultMainLoopModelSetting } = await import(
          '../../model/model.js'
        )
        model = getDefaultMainLoopModelSetting()
      } catch {
        model = 'claude-sonnet-4-6'
      }
    }
    let contextWindow = 200_000
    try {
      const { getContextWindowForModel } = await import('../../context.js')
      const { getModelBetas } = await import('../../betas.js')
      contextWindow = getContextWindowForModel(model, getModelBetas(model))
    } catch {
      // default 200k window
    }
    let contextTokens = 0
    const appStateMessages = (
      appState as (typeof appState & { messages?: unknown[] }) | undefined
    )?.messages
    const liveMessages = Array.isArray(appStateMessages) ? appStateMessages : []
    if (liveMessages.length > 0) {
      try {
        const { getCurrentUsage } = await import('../../tokens.js')
        const currentUsage = getCurrentUsage(liveMessages as never[])
        if (currentUsage) {
          contextTokens =
            (currentUsage.input_tokens ?? 0) +
            (currentUsage.cache_creation_input_tokens ?? 0) +
            (currentUsage.cache_read_input_tokens ?? 0)
        }
      } catch {
        // leave 0 when messages cannot be parsed
      }
    }
    const isPersistedOffBox =
      isDisklessActive() ||
      isAnthropicHostedCloudSession() ||
      process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge' ||
      appState?.replBridgeConnected === true ||
      appState?.replBridgeSessionActive === true ||
      typeof appState?.remoteSessionUrl === 'string'
    const resolveBreakdownModelLabel = (
      modelId: string,
    ): string | undefined => {
      const trimmed = modelId.trim()
      if (trimmed === '') return undefined
      const has1mSuffix = trimmed.toLowerCase().endsWith('[1m]')
      const stripped = trimmed.replace(/\[1m\]/gi, '').trim()
      const lower = stripped.toLowerCase()
      const viaProvider = resolveCatalogIdFromProviderId(lower)
      const catalogEntry =
        getDensableCatalogModel(stripped) ??
        getDensableCatalogModel(lower) ??
        getDensableCatalogModel(firstPartyNameToCanonical(lower)) ??
        (viaProvider !== undefined
          ? getDensableCatalogModel(viaProvider)
          : undefined)
      if (catalogEntry !== undefined) {
        const suffix =
          has1mSuffix && catalogEntry.context?.supports_1m_suffix
            ? ' (1M context)'
            : ''
        return catalogEntry.display_name + suffix
      }
      return getMarketingNameForModel(trimmed)
    }
    let breakdown: Record<string, unknown> | undefined
    if (rec?.breakdown === 'summary' || rec?.breakdown === 'full') {
      const requestedBreakdown = rec.breakdown
      const columns = typeof rec.columns === 'number' ? rec.columns : undefined
      try {
        const { analyzeContextUsage } = await import('../../analyzeContext.js')
        const { getEmptyToolPermissionContext } = await import(
          '../../../Tool.js'
        )
        const appExtra = appState as
          | (typeof appState & {
              toolPermissionContext?: ReturnType<
                typeof getEmptyToolPermissionContext
              >
              mcp?: { tools?: unknown[] }
              agentDefinitions?: {
                activeAgents?: unknown[]
                allAgents?: unknown[]
              }
            })
          | undefined
        const permCtx =
          appExtra?.toolPermissionContext ?? getEmptyToolPermissionContext()
        const rawTools = Array.isArray(appExtra?.mcp?.tools)
          ? appExtra.mcp.tools
          : []
        const agentDefs = {
          activeAgents: Array.isArray(appExtra?.agentDefinitions?.activeAgents)
            ? appExtra.agentDefinitions.activeAgents
            : [],
          allAgents: Array.isArray(appExtra?.agentDefinitions?.allAgents)
            ? appExtra.agentDefinitions.allAgents
            : [],
        }
        const data = await analyzeContextUsage(
          liveMessages as never[],
          model,
          async () => permCtx,
          rawTools as never,
          agentDefs as never,
          columns,
        )
        const modelLabel = resolveBreakdownModelLabel(data.model)
        // Official 2.1.334 (`LNn` / `NNn` in chunk-gd6s5pqh.js): map ContextData
        // to SessionContextBreakdown; include detailed `messageBreakdown` only
        // when `breakdown === 'full'` and not diskless (`CJt(n)`).
        breakdown = {
          categories: data.categories.map(cat => {
            const extra = cat as typeof cat & { id?: string; kind?: string }
            return {
              ...(extra.id !== undefined ? { id: extra.id } : {}),
              name: cat.name,
              tokens: cat.tokens,
              color: cat.color,
              isDeferred: cat.isDeferred ?? false,
              ...(extra.kind !== undefined ? { kind: extra.kind } : {}),
            }
          }),
          totalTokens: data.totalTokens,
          maxTokens: data.maxTokens,
          rawMaxTokens: data.rawMaxTokens,
          ...(data.autocompactSource !== undefined
            ? { autocompactSource: data.autocompactSource }
            : {}),
          percentage: data.percentage,
          gridRows: data.gridRows.map(row =>
            row.map(sq => ({
              color: sq.color,
              isFilled: sq.isFilled,
              categoryName: sq.categoryName,
              tokens: sq.tokens,
              percentage: sq.percentage,
              squareFullness: sq.squareFullness,
            })),
          ),
          model: data.model,
          memoryFiles: data.memoryFiles.map(f => ({
            path: f.path,
            type: f.type,
            tokens: f.tokens,
          })),
          mcpTools: data.mcpTools.map(
            ({ name, serverName, tokens, isLoaded = true }) => ({
              name,
              serverName,
              tokens,
              isLoaded,
            }),
          ),
          agents: data.agents.map(({ agentType, source, tokens }) => ({
            agentType,
            source,
            tokens,
          })),
          ...(data.slashCommands !== undefined
            ? {
                slashCommands: {
                  totalCommands: data.slashCommands.totalCommands,
                  includedCommands: data.slashCommands.includedCommands,
                  tokens: data.slashCommands.tokens,
                },
              }
            : {}),
          ...(data.skills !== undefined
            ? {
                skills: {
                  totalSkills: data.skills.totalSkills,
                  includedSkills: data.skills.includedSkills,
                  tokens: data.skills.tokens,
                  skillFrontmatter: data.skills.skillFrontmatter.map(skill => {
                    const extra = skill as typeof skill & {
                      pluginName?: string
                    }
                    return {
                      name: skill.name,
                      source: skill.source,
                      ...(extra.pluginName !== undefined
                        ? { pluginName: extra.pluginName }
                        : {}),
                      tokens: skill.tokens,
                    }
                  }),
                },
              }
            : {}),
          ...(data.autoCompactThreshold !== undefined
            ? { autoCompactThreshold: data.autoCompactThreshold }
            : {}),
          isAutoCompactEnabled: data.isAutoCompactEnabled,
          apiUsage:
            data.apiUsage !== null
              ? {
                  input_tokens: data.apiUsage.input_tokens,
                  output_tokens: data.apiUsage.output_tokens,
                  cache_creation_input_tokens:
                    data.apiUsage.cache_creation_input_tokens,
                  cache_read_input_tokens:
                    data.apiUsage.cache_read_input_tokens,
                }
              : null,
          ...(requestedBreakdown === 'full' &&
          !isDisklessActive() &&
          data.messageBreakdown !== undefined
            ? (() => {
                const mb =
                  data.messageBreakdown as typeof data.messageBreakdown & {
                    redirectedContextTokens?: number
                    unattributedTokens?: number
                  }
                return {
                  messageBreakdown: {
                    toolCallTokens: mb.toolCallTokens,
                    toolResultTokens: mb.toolResultTokens,
                    attachmentTokens: mb.attachmentTokens,
                    assistantMessageTokens: mb.assistantMessageTokens,
                    userMessageTokens: mb.userMessageTokens,
                    ...(mb.redirectedContextTokens !== undefined
                      ? { redirectedContextTokens: mb.redirectedContextTokens }
                      : {}),
                    ...(mb.unattributedTokens !== undefined
                      ? { unattributedTokens: mb.unattributedTokens }
                      : {}),
                    toolCallsByType: mb.toolCallsByType.map(
                      ({ name, callTokens, resultTokens }) => ({
                        name,
                        callTokens,
                        resultTokens,
                      }),
                    ),
                    attachmentsByType: mb.attachmentsByType.map(
                      ({ name, tokens }) => ({ name, tokens }),
                    ),
                  },
                }
              })()
            : {}),
          ...(modelLabel !== undefined ? { modelLabel } : {}),
          isPersistedOffBox,
        }
      } catch {
        const pct = Math.min(
          100,
          Math.round((contextTokens / Math.max(1, contextWindow)) * 100),
        )
        const fallbackModelLabel = resolveBreakdownModelLabel(model)
        breakdown = {
          categories: [],
          totalTokens: contextTokens,
          maxTokens: contextWindow,
          rawMaxTokens: contextWindow,
          percentage: pct,
          gridRows: [],
          model,
          memoryFiles: [],
          mcpTools: [],
          agents: [],
          isAutoCompactEnabled: true,
          apiUsage: null,
          ...(fallbackModelLabel !== undefined
            ? { modelLabel: fallbackModelLabel }
            : {}),
          isPersistedOffBox,
        }
      }
    }
    const context: {
      tokens?: number
      window: number
      percent?: number
      breakdown?: Record<string, unknown>
    } =
      contextTokens > 0
        ? {
            tokens: contextTokens,
            window: contextWindow,
            percent: Math.min(
              100,
              Math.round((contextTokens / Math.max(1, contextWindow)) * 100),
            ),
            ...(breakdown !== undefined ? { breakdown } : {}),
          }
        : {
            window: contextWindow,
            ...(breakdown !== undefined ? { breakdown } : {}),
          }
    const rateLimits: Array<{
      kind: string
      percentUsed: number
      resetsAt?: string
    }> = []
    try {
      const { getRawUtilization } = await import(
        '../../../services/claudeAiLimits.js'
      )
      const { getAPIProvider } = await import('../../model/providers.js')
      const raw = getRawUtilization()
      const formatWindow = (
        kind: string,
        win: { utilization: number; resets_at: number },
      ) => ({
        kind,
        percentUsed: Math.round(win.utilization * 1000) / 10,
        ...(Number.isFinite(win.resets_at)
          ? { resetsAt: new Date(win.resets_at * 1000).toISOString() }
          : {}),
      })
      if (raw.five_hour) {
        rateLimits.push(formatWindow('five_hour', raw.five_hour))
      }
      if (raw.seven_day) {
        rateLimits.push(formatWindow('seven_day', raw.seven_day))
      }
      if (getAPIProvider() === 'gateway' && raw.overage) {
        rateLimits.push(formatWindow('spend_limit', raw.overage))
      }
    } catch {
      // leave rateLimits empty if unavailable
    }
    let promptCache:
      | {
          isWarm: boolean
          expiresAt?: number
          ttl: '5m' | '1h'
          lastMissCauses?: string[]
          lastMissReason?: string
          recacheTokens?: number
        }
      | undefined
    try {
      const { summarizePromptCache, estimatePromptCacheRecacheTokens } =
        await import('../../promptCacheTrackerCore.js')
      const summary = summarizePromptCache()
      if (summary.lastRequest !== null) {
        const recacheTokens = estimatePromptCacheRecacheTokens()
        const snap = getSessionPromptCacheSnapshot()
        const summaryWithAttr = summary as typeof summary & {
          lastMissAttribution?: { causes?: readonly string[] } | null
        }
        const missCauses =
          summaryWithAttr.lastMissAttribution?.causes !== undefined
            ? [...summaryWithAttr.lastMissAttribution.causes]
            : snap?.lastMissCauses !== undefined
              ? [...snap.lastMissCauses]
              : snap?.lastMissReason !== undefined
                ? [snap.lastMissReason]
                : undefined
        promptCache = {
          isWarm: summary.warm,
          ...(summary.expiresAt !== null
            ? { expiresAt: summary.expiresAt }
            : {}),
          ttl: summary.lastRequest.ttl,
          ...(missCauses !== undefined ? { lastMissCauses: missCauses } : {}),
          ...(snap?.lastMissReason !== undefined
            ? { lastMissReason: snap.lastMissReason }
            : {}),
          ...(recacheTokens !== null ? { recacheTokens } : {}),
        }
      }
    } catch {
      // fall through to explicit wave334 snapshot
    }
    if (promptCache === undefined) {
      const snap = getSessionPromptCacheSnapshot()
      if (snap !== undefined) {
        promptCache = {
          isWarm: snap.isWarm,
          ...(snap.expiresAt !== undefined
            ? { expiresAt: snap.expiresAt }
            : {}),
          ttl: snap.ttl ?? '5m',
          ...(snap.lastMissCauses !== undefined
            ? { lastMissCauses: [...snap.lastMissCauses] }
            : snap.lastMissReason !== undefined
              ? { lastMissCauses: [snap.lastMissReason] }
              : {}),
          ...(snap.lastMissReason !== undefined
            ? { lastMissReason: snap.lastMissReason }
            : {}),
          ...(snap.recacheTokens !== undefined
            ? { recacheTokens: snap.recacheTokens }
            : {}),
        }
      }
    }
    return {
      startedAt,
      context,
      rateLimits,
      cost: {
        usd: costUsd,
        ...(hasUnknownPrice ? { hasUnknownPrice: true as const } : {}),
      },
      ...(promptCache !== undefined ? { promptCache } : {}),
    }
  }
  if (op === 'session.info') {
    const platform =
      process.platform === 'darwin'
        ? 'macos'
        : process.platform === 'win32'
          ? 'windows'
          : process.env.WSL_DISTRO_NAME
            ? 'wsl'
            : 'linux'
    let transcriptPath = ''
    let scratchpadDir: string | undefined
    let promptId: string | undefined
    let agentType: string | undefined
    let configRoot: string | undefined
    let isHosted = false
    let isScreenReader = false
    let isWorkspaceRemote = false
    let dataRules: string[] | undefined
    try {
      const { getTranscriptPath } = await import('../../sessionPaths.js')
      transcriptPath = getTranscriptPath()
    } catch {
      transcriptPath = ''
    }
    try {
      const { getScratchpadDir } = await import(
        '../../permissions/filesystem.js'
      )
      const dir = getScratchpadDir()
      if (typeof dir === 'string' && dir !== '') scratchpadDir = dir
    } catch {
      // optional
    }
    try {
      const { getPromptId, getMainThreadAgentType } = await import(
        '../../../bootstrap/state.js'
      )
      const pid = getPromptId()
      if (typeof pid === 'string' && pid !== '') promptId = pid
      const at = getMainThreadAgentType()
      if (typeof at === 'string' && at !== '') agentType = at
    } catch {
      // optional
    }
    const argv = process.argv
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]
      if (arg === '--project-config-root' && typeof argv[i + 1] === 'string') {
        configRoot = argv[i + 1]
        break
      }
      if (arg?.startsWith('--project-config-root=')) {
        configRoot = arg.slice('--project-config-root='.length)
        break
      }
    }
    try {
      const { isAnthropicHostedCloudSession } = await import(
        '../../managedEnvConstants.js'
      )
      isHosted = isAnthropicHostedCloudSession()
    } catch {
      isHosted = false
    }
    try {
      const { isScreenReaderModeEnabled } = await import(
        '../../screenReaderGate.js'
      )
      isScreenReader = isScreenReaderModeEnabled()
    } catch {
      isScreenReader = false
    }
    try {
      const { isRemoteWorkspace } = await import('../../ultraplanKeyword.js')
      isWorkspaceRemote = isRemoteWorkspace()
    } catch {
      isWorkspaceRemote = false
    }
    try {
      const { isHipaaPolicy } = await import('../../midConversationSystem.js')
      dataRules = isHipaaPolicy() ? ['hipaa'] : []
    } catch {
      dataRules = undefined
    }
    return {
      transcriptPath,
      ...(scratchpadDir !== undefined ? { scratchpadDir } : {}),
      ...(promptId !== undefined ? { promptId } : {}),
      ...(agentType !== undefined ? { agentType } : {}),
      ...(configRoot !== undefined && configRoot !== '' ? { configRoot } : {}),
      platform,
      isHosted,
      isScreenReader,
      isWorkspaceRemote,
      ...(dataRules !== undefined ? { dataRules } : {}),
      state: getSessionStateSnapshot(),
    }
  }
  if (op === 'session.awake') {
    const isHeld = rec?.isHeld ?? args[0]
    if (typeof isHeld !== 'boolean') {
      hostCheck(op, 'takes true or false', plugin)
    }
    try {
      const { isAnthropicHostedCloudSession } = await import(
        '../../managedEnvConstants.js'
      )
      if (isAnthropicHostedCloudSession()) {
        hostCheck(
          op,
          "refused: the hosted server's machine is not the session's own",
          plugin,
        )
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('refused:')) throw err
    }
    const { setSessionAwakeHold } = await import('./runtimeWave334.js')
    setSessionAwakeHold(plugin ?? '', isHeld)
    return undefined
  }
  if (op === 'session.waitUntil') {
    // Official 2.1.334 (`chunk-gd6s5pqh.js @4639124` + `bvo`):
    // refuse Anthropic-hosted cloud sessions, validate `{ label }`, and
    // register a host-side promise tied to `rec.signal` (which aborts when
    // worker-side work finishes or the plugin unloads / worker terminates).
    if (isAnthropicHostedCloudSession()) {
      hostCheck(
        op,
        "refused: the hosted server's exit is not the session's own",
        plugin,
      )
    }
    if (
      rec !== undefined &&
      rec.label !== undefined &&
      typeof rec.label !== 'string'
    ) {
      hostCheck(op, 'takes { label } (a string) or nothing', plugin)
    }
    const work = rec?.work ?? args[0]
    if (work instanceof Promise) {
      registerSessionWaitUntil(plugin ?? '', work)
      return undefined
    }
    if (
      typeof work === 'object' &&
      work !== null &&
      typeof (work as PromiseLike<unknown>).then === 'function'
    ) {
      registerSessionWaitUntil(plugin ?? '', Promise.resolve(work))
      return undefined
    }
    const label = typeof rec?.label === 'string' ? rec.label : ''
    logForDebugging(
      `${plugin ?? ''}: a headless exit waits for its work ${JSON.stringify(label.slice(0, 200))}`,
    )
    const signal =
      rec !== undefined && isAbortSignal(rec.signal) ? rec.signal : undefined
    if (signal !== undefined && !signal.aborted) {
      const waitPromise = new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      registerSessionWaitUntil(plugin ?? '', waitPromise)
      await waitPromise
    }
    return undefined
  }
  if (op === 'session.append') {
    // Official 2.1.334 (#166, #167): accept spec-compliant
    // `{ message: { type: 'user' | 'system', content: ApiContentBlock[], name?, data? }, agentId? }`
    // as well as flat legacy `{ name?, content?, role?, data? }`.
    const msgRec = isEventRecord(rec?.message) ? rec.message : undefined
    let role: 'user' | 'assistant'
    let msgType: 'user' | 'system'
    let name: string | undefined
    let data: unknown
    let content: string | undefined
    let contentBlocks: Array<{ type: 'text'; text: string }> | undefined
    if (msgRec !== undefined) {
      if (msgRec.type !== 'user' && msgRec.type !== 'system') {
        hostCheck(
          op,
          'takes { message: { type: "user" | "system", content: ApiContentBlock[], name?, data? } }',
          plugin,
        )
      }
      msgType = msgRec.type as 'user' | 'system'
      role = msgType === 'user' ? 'user' : 'assistant'
      if (!Array.isArray(msgRec.content)) {
        hostCheck(op, 'message.content must be a list of text blocks', plugin)
      }
      const rawBlocks = msgRec.content as unknown[]
      const textParts: string[] = []
      contentBlocks = []
      for (const blk of rawBlocks) {
        if (
          !isEventRecord(blk) ||
          blk.type !== 'text' ||
          typeof blk.text !== 'string'
        ) {
          hostCheck(
            op,
            'message.content takes text blocks alone ({ type: "text", text })',
            plugin,
          )
        }
        const t = (blk as { type: 'text'; text: string }).text
        textParts.push(t)
        contentBlocks.push({ type: 'text', text: t })
      }
      name = typeof msgRec.name === 'string' ? msgRec.name : undefined
      data = 'data' in msgRec ? msgRec.data : undefined
      content = textParts.join('\n')
      if (name === undefined && content.trim() === '') {
        hostCheck(
          op,
          'takes text blocks or a named row ({ message: { type, content, name, data? } })',
          plugin,
        )
      }
    } else {
      name = typeof rec?.name === 'string' ? rec.name : undefined
      content = typeof rec?.content === 'string' ? rec.content : undefined
      role =
        rec?.role === 'user' || rec?.role === 'assistant'
          ? rec.role
          : 'assistant'
      msgType = role === 'user' ? 'user' : 'system'
      data = rec && 'data' in rec ? rec.data : undefined
      if (name === undefined && (content === undefined || content === '')) {
        hostCheck(
          op,
          'takes content (a string) or a row name ({ name, data?, content? })',
          plugin,
        )
      }
      contentBlocks =
        content !== undefined && content !== ''
          ? [{ type: 'text', text: content }]
          : []
    }
    const specMessage = {
      type: msgType,
      content: contentBlocks,
      ...(name !== undefined ? { name } : {}),
      ...(data !== undefined ? { data } : {}),
    }
    const appended = await runFunctionHookChain(
      'session.append',
      {
        door: 'note',
        role,
        message: specMessage,
        ...(typeof rec?.agentId === 'string' ? { agentId: rec.agentId } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(data !== undefined ? { data } : {}),
      },
      async finalInput => {
        const finalMsg = isEventRecord(finalInput.message)
          ? finalInput.message
          : undefined
        let finalContent: string | undefined =
          typeof finalInput.content === 'string'
            ? finalInput.content
            : undefined
        if (finalMsg && Array.isArray(finalMsg.content)) {
          const texts = (finalMsg.content as unknown[])
            .filter(
              (b): b is { type: 'text'; text: string } =>
                isEventRecord(b) &&
                b.type === 'text' &&
                typeof b.text === 'string',
            )
            .map(b => b.text)
          if (texts.length > 0 || finalContent === undefined) {
            finalContent = texts.join('\n')
          }
        }
        const finalName =
          typeof finalMsg?.name === 'string'
            ? finalMsg.name
            : typeof finalInput.name === 'string'
              ? finalInput.name
              : undefined
        const finalData =
          finalMsg && 'data' in finalMsg
            ? finalMsg.data
            : 'data' in finalInput
              ? finalInput.data
              : undefined
        const finalRole: 'user' | 'assistant' =
          finalMsg?.type === 'user'
            ? 'user'
            : finalMsg?.type === 'system'
              ? 'assistant'
              : finalInput.role === 'user' || finalInput.role === 'assistant'
                ? finalInput.role
                : role
        const row = appendNamedSessionRow({
          role: finalRole,
          content: finalContent,
          name: finalName,
          data: finalData,
          plugin,
        })
        if (row.name !== undefined) {
          getSessionAppendRowHandler()?.(row)
        }
        return { uuid: row.uuid, handle: row.handle }
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
    return appended
  }
  if (op === 'session.load') {
    const loadInput: { id?: string; messages?: readonly unknown[] } = {
      ...(typeof rec?.id === 'string' ? { id: rec.id } : {}),
      ...(Array.isArray(rec?.messages) ? { messages: rec.messages } : {}),
    }
    return runFunctionHookChain(
      'session.load',
      loadInput,
      async finalInput => {
        const handler = getSessionLoadHandler()
        if (!handler) {
          return {
            skip: '$.session.load is not available in this mode: no conversation host is bound',
          }
        }
        return handler({
          ...(typeof finalInput.id === 'string' ? { id: finalInput.id } : {}),
          ...(Array.isArray(finalInput.messages)
            ? { messages: finalInput.messages }
            : {}),
        })
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'session.compact') {
    const instructions = rec?.instructions
    if (instructions !== undefined && typeof instructions !== 'string') {
      hostCheck(op, 'takes { instructions } (a string)', plugin)
    }
    if (rec !== undefined && Object.hasOwn(rec, 'messages')) {
      const compactReason = sessionCompactMessagesCheck(rec.messages)
      if (compactReason !== undefined) hostCheck(op, compactReason, plugin)
    }
    return runSessionCompact(
      typeof instructions === 'string' ? instructions : '',
      plugin,
    )
  }
  if (op === 'session.send') {
    const reason = sessionSendCheck(rec ?? args[0])
    if (reason !== undefined) hostCheck(op, reason, plugin)
    return runSessionSend(rec ?? {}, plugin)
  }
  if (op === 'ui.log') {
    const textCheck = hostTextCheck(rec?.text)
    if (textCheck !== undefined) hostCheck(op, textCheck, plugin)
    const toCheck = uiLogToCheck(rec?.to)
    if (toCheck !== undefined) hostCheck(op, toCheck, plugin)
    const { recordPluginUiLog, recordPluginUiLogDebug } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../pluginUiLog.js') as typeof import('../pluginUiLog.js')
    const line = String(rec?.text ?? '')
    if (rec?.to === 'debug') {
      recordPluginUiLogDebug(plugin ?? '', line)
    } else {
      recordPluginUiLog(plugin ?? '', line)
    }
    return undefined
  }
  if (op === 'ui.toast') {
    const place = rec?.place
    const key = rec?.key
    const priority = rec?.priority
    const isRemoval = rec?.isRemoval
    if (place !== undefined && place !== 'bar') {
      hostCheck(op, 'place is "bar" or left out', plugin)
    }
    if (place === undefined && (key !== undefined || priority !== undefined)) {
      hostCheck(op, 'key and priority need place: "bar"', plugin)
    }
    if (
      key !== undefined &&
      (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(key))
    ) {
      hostCheck(op, 'key is 1 to 64 of letters, digits, _ or -', plugin)
    }
    if (priority !== undefined && priority !== 'low' && priority !== 'medium') {
      hostCheck(op, 'priority is "low", "medium" or left out', plugin)
    }
    if (
      isRemoval !== undefined &&
      (isRemoval !== true || typeof key !== 'string')
    ) {
      hostCheck(op, 'isRemoval is true, with a key, or left out', plugin)
    }
    if (isRemoval !== true) {
      const textCheck = hostTextCheck(rec?.text)
      if (textCheck !== undefined) hostCheck(op, textCheck, plugin)
    }
    const timeoutMs = rec?.timeoutMs
    if (
      timeoutMs !== undefined &&
      !(
        typeof timeoutMs === 'number' &&
        Number.isInteger(timeoutMs) &&
        timeoutMs > 0 &&
        timeoutMs <= UI_TOAST_TIMEOUT_MS_MAX
      )
    ) {
      hostCheck(
        op,
        `timeoutMs is a whole number of ms, 1 to ${UI_TOAST_TIMEOUT_MS_MAX}`,
        plugin,
      )
    }
    const pluginName = plugin ?? ''
    const toastText = isRemoval === true ? '' : String(rec?.text ?? '')
    const now = Date.now()
    if (
      place !== 'bar' &&
      now -
        (fhState().pluginToastLastAt.get(pluginName) ??
          Number.NEGATIVE_INFINITY) <
        UI_TOAST_COOLDOWN_MS
    ) {
      logForDebugging(
        `$.ui.toast (${pluginName}): within ${UI_TOAST_COOLDOWN_MS}ms of the last; dropped: ${toastText}`,
      )
      return undefined
    }
    fhState().pluginToastLastAt.set(pluginName, now)
    fhState().uiToastShowHandler?.({
      plugin: pluginName,
      text: toastText,
      ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
      ...(place === 'bar' ? { place } : {}),
      ...(typeof key === 'string' ? { key } : {}),
      ...(priority === 'low' || priority === 'medium' ? { priority } : {}),
      ...(isRemoval === true ? { isRemoval: true } : {}),
    })
    return undefined
  }
  if (op === 'ui.render') {
    const component = typeof rec?.component === 'string' ? rec.component : ''
    if (component === '') {
      hostCheck(op, 'takes { component, props? }', plugin)
    }
    const renderPayload: Record<string, unknown> = {
      surface: typeof rec?.surface === 'string' ? rec.surface : 'terminal',
      component,
      requestId:
        typeof rec?.requestId === 'string'
          ? rec.requestId
          : `${plugin ?? 'plugin'}:${component}`,
      props: isEventRecord(rec?.props) ? rec.props : {},
      ...(plugin !== undefined ? { plugin } : {}),
    }
    return runFunctionHookChain(
      'ui.render',
      renderPayload,
      async finalInput => ({
        type: 'engine',
        component: finalInput.component,
        props: finalInput.props,
      }),
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'ui.notify') {
    const err = validateUiNotifyInput(rec ?? {})
    if (err !== undefined) hostCheck(op, err, plugin)
    const pluginName = plugin ?? ''
    const text = String(rec?.text ?? '')
    const title =
      typeof rec?.title === 'string' && rec.title !== ''
        ? rec.title
        : pluginName
    const notifyHandler = fhState().uiNotifyHandler
    const channel = notifyHandler
      ? await notifyHandler({
          plugin: pluginName,
          message: text,
          title,
          notificationType: 'plugin_notification',
          ...(typeof rec?.key === 'string' && { key: rec.key }),
          ...(typeof rec?.delayMs === 'number' && { delayMs: rec.delayMs }),
          ...(typeof rec?.at === 'number' && { at: rec.at }),
          ...(typeof rec?.untilBack === 'boolean' && {
            untilBack: rec.untilBack,
          }),
        })
      : 'no_surface'
    const mapped = mapUiNotifyChannel(channel, pluginName)
    logForDebugging(
      `$.ui.notify (${pluginName}): ${text.length} chars: ${mapped.isSent ? `sent by ${mapped.channel}` : mapped.reason}`,
    )
    return mapped
  }
  if (op === 'ui.cancelNotify') {
    const err = validateNotifyKey(rec?.key)
    if (err !== undefined) hostCheck(op, err, plugin)
    const pluginName = plugin ?? ''
    const cancelNotifyHandler = fhState().uiCancelNotifyHandler
    const isSent = cancelNotifyHandler
      ? Boolean(
          await cancelNotifyHandler({
            plugin: pluginName,
            key: String(rec?.key),
          }),
        )
      : false
    return { isSent }
  }
  if (op === 'ui.status') {
    if (rec?.text !== undefined) {
      const textCheck = hostTextCheck(rec.text)
      if (textCheck !== undefined) hostCheck(op, textCheck, plugin)
    }
    runUiStatus(
      plugin ?? '',
      typeof rec?.text === 'string' ? rec.text : undefined,
    )
    return undefined
  }
  if (op === 'ui.notice') {
    const id = rec?.tool_use_id
    if (typeof id !== 'string' || id === '') {
      hostCheck(op, 'takes the tool_use_id of an open call', plugin)
    }
    if (rec?.text !== undefined) {
      const textCheck = hostTextCheck(rec.text)
      if (textCheck !== undefined) hostCheck(op, textCheck, plugin)
    }
    return undefined
  }
  if (op === 'config.list') {
    try {
      const { getInitialSettings } = await import('../../settings/settings.js')
      const keys = new Set([
        ...Object.keys(getInitialSettings() ?? {}),
        ...fhState().configOverlay.keys(),
      ])
      return [...keys]
    } catch {
      return [...fhState().configOverlay.keys()]
    }
  }
  if (op === 'config.set') {
    const key = rec?.key
    const value = rec?.value
    if (typeof key !== 'string' || key === '') {
      hostCheck(
        op,
        'takes { key, value } (the key as $.config.list names it)',
        plugin,
      )
    }
    const valueCheck = configValueCheck(value)
    if (valueCheck !== undefined) hostCheck(op, valueCheck, plugin)
    fhState().configOverlay.set(key, value as ConfigOverlayValue)
    return undefined
  }
  if (op === 'flag.value') {
    const name = rec ? rec.name : args[0]
    const fallback = rec ? rec.fallback : args[1]
    if (typeof name !== 'string' || name === '') return fallback
    const raw = process.env[`FEATURE_${name}`]
    if (raw === undefined) return fallback
    return raw === '1' || raw === 'true'
  }
  if (op === 'env.get') {
    const name = rec ? rec.name : args[0]
    if (typeof name !== 'string' || name === '') return undefined
    if (!isEnvVarReadableByPlugin(name, plugin)) {
      logForDebugging(
        `${plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''}$.env.get: blocked read of restricted env var ${name}`,
        { level: 'warn' },
      )
      return undefined
    }
    return readHostScopedEnvValue(name)
  }
  if (op === 'env.set') {
    const name = rec ? rec.name : args[0]
    const value = rec ? rec.value : args[1]
    if (
      typeof name !== 'string' ||
      name === '' ||
      name.includes('=') ||
      name.includes('\0')
    ) {
      hostCheck(op, 'takes { name, value? } (a valid variable name)', plugin)
    }
    if (value !== undefined && typeof value !== 'string') {
      hostCheck(op, 'takes value as a string or undefined to unset', plugin)
    }
    if (isPluginBlockedProcessEnvVar(name, value)) {
      const msg = `${name} is unchanged: only the environment Claude Code starts with, or Claude Code itself, may give it this value (host rule)`
      logForDebugging(
        `${plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''}$.env.set: ${msg}`,
        { level: 'warn' },
      )
      throw new Error(
        `${plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''}$.env.set: ${msg}`,
      )
    }
    const mod = plugin
      ? fhState().loadedModules.find(
          m => m.name === plugin && m.status !== 'unloaded',
        )
      : undefined
    const isTrustedEnvWriter =
      mod !== undefined &&
      (mod.isManaged === true ||
        mod.tier === 'prepend' ||
        mod.tier === 'builtin' ||
        mod.tier === 'core')
    const commitTrack = isTrustedEnvWriter
      ? clearPersonalEnvSetTrack(name)
      : beginPersonalEnvSetTrack(name, mod?.pluginStorageId ?? plugin)
    writeHostScopedEnvValue(name, value)
    commitTrack()
    return {}
  }
  if (op === 'prompt.media') {
    const id = rec?.id
    const offset = rec?.offset
    if (typeof id !== 'string' || id === '') {
      hostCheck(
        op,
        "takes { id } (an attachment's id, from the prompt.submit in flight)",
        plugin,
      )
    }
    if (
      offset !== undefined &&
      (typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0)
    ) {
      hostCheck(
        op,
        `takes offset, a whole number of bytes from 0 (got ${String(offset)})`,
        plugin,
      )
    }
    const mod = plugin
      ? fhState().loadedModules.find(
          m => m.name === plugin && m.status !== 'unloaded',
        )
      : undefined
    const isManaged =
      mod !== undefined &&
      (mod.isManaged === true ||
        mod.tier === 'prepend' ||
        mod.tier === 'builtin' ||
        mod.tier === 'core')
    const inFlight =
      isManaged &&
      serving?.listedMedia?.includes(id) === true &&
      serving?.isDispatching?.() === true
    if (!inFlight) return PROMPT_MEDIA_ABSENT
    const result = await readPromptMediaById(id, offset ?? 0)
    return serving?.isDispatching?.() === true ? result : PROMPT_MEDIA_ABSENT
  }
  if (op === 'session.identity') {
    const mod = plugin
      ? fhState().loadedModules.find(
          m => m.name === plugin && m.status !== 'unloaded',
        )
      : undefined
    const isManaged =
      mod !== undefined &&
      (mod.isManaged === true ||
        mod.tier === 'prepend' ||
        mod.tier === 'builtin' ||
        mod.tier === 'core')
    const computeCoreIdentity = async (): Promise<Record<string, unknown>> => {
      if (!isManaged) {
        return {
          deny: `$.session.identity answers only a mod that managed settings enable and that is loaded in place from a source they name; ${plugin ?? 'unknown'} is not one`,
        }
      }
      const { getSettingsForSource } = await import(
        '../../settings/settings.js'
      )
      const policy = getSettingsForSource('policySettings') as
        | { forceLoginOrgUUID?: string | string[] }
        | undefined
      const { matchesOrgUuidPin, normalizeForceLoginOrgUuids } = await import(
        '../../forceLoginOrg.js'
      )
      const orgList = normalizeForceLoginOrgUuids(policy?.forceLoginOrgUUID)
      const { getOauthAccountInfo } = await import('../../auth.js')
      const acct = getOauthAccountInfo()
      const orgUuid = acct?.organizationUuid
      const kind = acct
        ? 'claude.ai'
        : process.env.ANTHROPIC_API_KEY
          ? 'api-key'
          : 'none'
      if (!matchesOrgUuidPin(orgUuid, orgList)) {
        return { kind, isVerified: false }
      }
      return {
        kind,
        organizationId: orgUuid,
        ...(acct?.emailAddress ? { email: acct.emailAddress } : {}),
        isVerified: true,
      }
    }
    if (!hasMatchingFunctionHook('session.identity', {})) {
      return computeCoreIdentity()
    }
    const hooked = await runFunctionHookChain(
      'session.identity',
      {},
      async () => ({ value: await computeCoreIdentity() }),
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
    if (isEventRecord(hooked) && 'value' in hooked) {
      return hooked.value
    }
    return hooked
  }
  if (op === 'ui.view') {
    if (
      !isEventRecord(rec) ||
      Reflect.ownKeys(rec).some(
        k => k !== 'agentId' && k !== 'isScrolledBack',
      ) ||
      ('agentId' in rec &&
        (typeof rec.agentId !== 'string' || rec.agentId === ''))
    ) {
      hostCheck(
        op,
        'takes { agentId } (whose transcript the main view shows, by its id in $.agent.list()) or {} for the main conversation',
        plugin,
      )
    }
    const viewHostHandler = fhState().uiViewHostHandler
    if (!viewHostHandler) {
      return { deny: 'no main view here' }
    }
    if (serving?.isPersonInitiated === false) {
      return { deny: 'not person-initiated' }
    }
    const status = await viewHostHandler(
      'agentId' in rec ? { agentId: rec.agentId as string } : {},
    )
    switch (status) {
      case 'shown':
        return {}
      case 'unknown':
        return { deny: 'no agent under that id' }
      case 'hidden':
        return { deny: 'that agent is not one the tasks list shows' }
      case 'ended':
        return { deny: 'that agent has ended' }
      case 'moved':
        return { deny: 'the view moved meanwhile' }
      case 'elsewhere':
        return { deny: "that agent's transcript is not in this session" }
    }
  }
  if (op === 'clock.now') return Date.now()
  if (op === 'clock.sleep') {
    const ms = rec && typeof rec.ms === 'number' ? rec.ms : Number(args[0])
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      hostCheck(
        op,
        `takes { ms }, a non-negative number of milliseconds (got ${String(ms)})`,
        plugin,
      )
    }
    await waitClockMs(ms, rec?.signal)
    return undefined
  }
  if (op === 'clock.after' || op === 'clock.every') {
    const ms = rec && typeof rec.ms === 'number' ? rec.ms : Number(args[0])
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      hostCheck(
        op,
        `takes { ms }, a non-negative number of milliseconds (got ${String(ms)})`,
        plugin,
      )
    }
    await waitClockMs(ms, rec?.signal)
    return undefined
  }
  if (op === 'turn.abort') {
    return runTurnAbort(rec ?? {}, plugin)
  }
  if (op === 'turn.background') {
    return runTurnBackground(rec ?? {}, plugin)
  }
  if (op === 'session.machine') {
    return runSessionMachine()
  }
  if (op === 'session.redact') {
    return runSessionRedact(rec ?? {}, plugin)
  }
  if (op === 'prompt.paint') {
    return runPromptPaint(rec ?? {}, plugin)
  }
  if (op === 'agent.call') {
    return runAgentCall(rec ?? {}, plugin)
  }
  if (op === 'agent.limits') {
    return runAgentLimits()
  }
  if (op === 'ui.place') {
    return runUiPlace(rec ?? {}, plugin)
  }
  if (op === 'ui.browse') {
    return runUiBrowse(rec ?? {}, plugin)
  }
  if (op === 'process.hookEnv') {
    return runProcessHookEnv(plugin)
  }
  if (op === 'wasm.compile') {
    return runWasmCompile(rec ?? {}, plugin)
  }
  if (op === 'vcs.detect') {
    return runVcsDetect(rec ?? {}, plugin)
  }
  if (op === 'vcs.diff') {
    return runVcsDiff(rec ?? {}, plugin)
  }
  if (op === 'vcs.isolate') {
    return runVcsIsolate(rec ?? {}, plugin)
  }
  if (op === 'vcs.list') {
    return runVcsList(rec ?? {}, plugin)
  }
  if (op === 'vcs.status') {
    return runVcsStatus(rec ?? {}, plugin)
  }
  if (op === 'vcs.release') {
    return runVcsRelease(rec ?? {}, plugin)
  }
  if (op === 'decision.ask') {
    return runDecisionAsk(rec ?? {}, plugin)
  }
  if (
    op === 'feedback.review' ||
    op === 'feedback.draft' ||
    op === 'feedback.discard'
  ) {
    return runFeedbackOp(op, rec ?? {}, plugin)
  }
  if (op === 'prompt.submit') {
    const text = rec?.text
    if (typeof text !== 'string' || text.trim() === '') {
      hostCheck(op, 'takes { text } (a non-empty prompt)', plugin)
    }
    if (text.trimStart().startsWith('/')) {
      hostCheck(
        op,
        'submits a prompt to the model; a text beginning with / would run a command as the user; run one with $.command.run({ command })',
        plugin,
      )
    }
    const attachments = rec?.attachments
    if (Array.isArray(attachments) && attachments.length > 0) {
      hostCheck(op, 'takes text alone; attachments cannot be submitted', plugin)
    }
    const inputRefused = checkPluginInputRefusal(
      { plugin: plugin ?? '' },
      '$.prompt.submit',
    )
    if (inputRefused !== undefined) {
      return { drop: inputRefused }
    }
    return withSessionStartDedup(
      'prompt.submit',
      rec ?? {},
      plugin ?? '',
      undefined,
      () => runPromptSubmit(rec ?? {}, plugin),
    )
  }
  if (op === 'prompt.read') {
    // densable Iss.read: sU("ui_prompt_read") then requester.readPrompt,
    // else the local box. Unanswered → empty box.
    const client = attachedClientAnswering('ui_prompt_read')
    if (client) {
      const { getCurrentStructuredIO } = await import(
        '../../structuredIOState.js'
      )
      const answer = await getCurrentStructuredIO()?.requestUiPromptRead(
        client.surface,
        client.clientId,
      )
      if (!answer) return { text: '', cursor: 0 }
      return {
        text: answer.text,
        cursor: Math.min(answer.cursor, answer.text.length),
      }
    }
    const storeState = getPromptInputCursorState()
    const text =
      storeState.active || storeState.value !== ''
        ? storeState.value
        : fhState().promptBoxText
    const cursor =
      storeState.cursor !== null ? storeState.cursor : fhState().promptBoxCursor
    return { text, cursor: Math.min(Math.max(0, cursor), text.length) }
  }
  if (op === 'prompt.fill') {
    const decErr = validatePromptDecorations(rec?.decorations)
    if (decErr !== undefined) hostCheck(op, decErr, plugin)
    // densable Qit: OFr()?.write ?? no_composer. Iss.write is the remote
    // ui_prompt_fill client; unbound TUI (promptBoxBound) is OFr null.
    const text = typeof rec?.text === 'string' ? rec.text : ''
    if (text.length > UI_HOST_TEXT_MAX) return { isFilled: false }
    const client = attachedClientAnswering('ui_prompt_fill')
    if (client) {
      const { getCurrentStructuredIO } = await import(
        '../../structuredIOState.js'
      )
      const mode =
        rec?.mode === 'append' || rec?.mode === 'insert' ? rec.mode : 'replace'
      const filled = await getCurrentStructuredIO()?.requestUiPromptFill({
        surface: client.surface,
        clientId: client.clientId,
        text,
        mode,
        decorations: Array.isArray(rec?.decorations)
          ? rec.decorations
          : undefined,
      })
      return { isFilled: filled === true }
    }
    if (!fhState().promptBoxBound)
      return { isFilled: false, refusal: 'no_composer' }
    return runPromptFill(rec ?? {}, plugin)
  }
  if (op === 'prompt.suggest') {
    // densable Iss.propose: {isShown} only. No client or over 1e6 → false.
    const text = typeof rec?.text === 'string' ? rec.text : ''
    const client = attachedClientAnswering('ui_prompt_suggest')
    if (!client || text.length > UI_HOST_TEXT_MAX) return { isShown: false }
    const { getCurrentStructuredIO } = await import(
      '../../structuredIOState.js'
    )
    const shown = await getCurrentStructuredIO()?.requestUiPromptSuggest(
      client.surface,
      client.clientId,
      text,
    )
    return { isShown: shown === true }
  }
  if (
    op === 'store.get' ||
    op === 'store.set' ||
    op === 'store.delete' ||
    op === 'store.keys'
  ) {
    return runPluginStore(op, rec ?? {}, plugin)
  }
  if (op === 'audio.play') {
    return runAudioPlay(rec ?? {}, plugin)
  }
  if (op === 'audio.speak') {
    return runAudioSpeak(rec ?? {}, plugin)
  }
  if (op === 'fs.ancestors') {
    return runFsAncestors(rec ?? {}, plugin)
  }
  if (op === 'http.fetch') {
    const url = rec ? stringArg(rec.url) : stringArg(args[0])
    if (!url) hostCheck(op, 'takes a URL', plugin)
    const init = rec
      ? isEventRecord(rec.init)
        ? rec.init
        : undefined
      : isEventRecord(args[1])
        ? args[1]
        : undefined
    return fetchHttp(url, init, plugin)
  }
  if (op === 'http.stream') {
    const url = rec ? stringArg(rec.url) : stringArg(args[0])
    if (!url) hostCheck(op, 'takes a URL', plugin)
    const init = rec
      ? isEventRecord(rec.init)
        ? rec.init
        : undefined
      : isEventRecord(args[1])
        ? args[1]
        : undefined
    return streamHttp(
      url,
      init,
      plugin,
      isAbortSignal(rec?.signal) ? rec.signal : undefined,
    )
  }
  if (op === 'process.run') {
    emitModToolActivityHeartbeat(op, plugin)
    const argv = rec ? rec.argv : args[0]
    const init = rec
      ? isEventRecord(rec.init)
        ? rec.init
        : undefined
      : isEventRecord(args[1])
        ? args[1]
        : undefined
    return runProcess(argv, init, plugin)
  }
  if (op === 'process.spawn') {
    emitModToolActivityHeartbeat(op, plugin)
    const problem = validateProcessSpawnRequest(rec)
    if (problem !== undefined) {
      hostCheck(op, problem, plugin)
    }
    const req = rec as {
      argv: string[]
      cwd?: string
      env?: Record<string, string>
      input?: string
      terminal?: boolean
      sandbox?: boolean
      signal?: unknown
    }
    return spawnProcessStream(req, plugin ?? 'unknown', {
      ...(isAbortSignal(req.signal) ? { signal: req.signal } : {}),
    })
  }
  if (op === 'process.open') {
    emitModToolActivityHeartbeat(op, plugin)
    const problem = validateProcessOpenRequest(rec)
    if (problem !== undefined) {
      hostCheck(op, problem, plugin)
    }
    const req = rec as {
      argv: string[]
      cwd?: string
      env?: Record<string, string>
      sandbox?: boolean
      terminal?: boolean
    }
    const envId = plugin ?? 'unknown'
    return runFunctionHookChain(
      'process.open',
      { ...req },
      async passed => {
        const opened = await openHeldProcess(
          passed as {
            argv: string[]
            cwd?: string
            env?: Record<string, string>
            sandbox?: boolean
            terminal?: boolean
          },
          envId,
          envId,
        )
        return {
          token: opened.token,
          ...(opened.pid !== undefined ? { pid: opened.pid } : {}),
        }
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'process.send') {
    emitModToolActivityHeartbeat(op, plugin)
    const problem = validateProcessSendArgs(rec)
    if (problem !== undefined) {
      hostCheck(op, problem, plugin)
    }
    const envId = plugin ?? 'unknown'
    const sendArgs = rec as { token: string; text?: string; base64?: string }
    const stamped =
      sendArgs.base64 !== undefined && sendArgs.text === undefined
        ? {
            ...sendArgs,
            text: Buffer.from(sendArgs.base64, 'base64').toString('utf8'),
          }
        : sendArgs
    return runFunctionHookChain(
      'process.send',
      stamped,
      async passed => {
        await sendHeldProcess(
          passed as { token: string; text?: string; base64?: string },
          envId,
        )
        return undefined
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'process.end') {
    emitModToolActivityHeartbeat(op, plugin)
    const envId = plugin ?? 'unknown'
    if (!isEventRecord(rec) || typeof rec.token !== 'string' || !rec.token) {
      hostCheck(op, 'takes { token }', plugin)
    }
    return runFunctionHookChain(
      'process.end',
      { token: rec.token },
      async passed => {
        await endHeldProcess({ token: String(passed.token) }, envId)
        return undefined
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'process.read') {
    emitModToolActivityHeartbeat(op, plugin)
    const problem = validateProcessReadArgs(rec)
    if (problem !== undefined) {
      hostCheck(op, problem, plugin)
    }
    const envId = plugin ?? 'unknown'
    const readArgs = rec as { token: string; as?: 'text' | 'bytes' }
    return runFunctionHookChain(
      'process.read',
      { token: readArgs.token, as: readArgs.as ?? 'text' },
      async passed =>
        readHeldProcess(
          {
            token: String(passed.token),
            as: passed.as === 'bytes' ? 'bytes' : 'text',
          },
          envId,
        ),
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'process.signal') {
    emitModToolActivityHeartbeat(op, plugin)
    const problem = validateProcessSignalArgs(rec)
    if (problem !== undefined) {
      hostCheck(op, problem, plugin)
    }
    const envId = plugin ?? 'unknown'
    const signalArgs = rec as {
      token: string
      signal: ProcessAllowedSignal
      to?: 'child' | 'group'
    }
    return runFunctionHookChain(
      'process.signal',
      {
        token: signalArgs.token,
        signal: signalArgs.signal,
        to: signalArgs.to ?? 'child',
      },
      async passed => {
        await signalHeldProcess(
          {
            token: String(passed.token),
            signal: passed.signal as ProcessAllowedSignal,
            to: passed.to === 'group' ? 'group' : 'child',
          },
          envId,
        )
        return undefined
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'process.close') {
    emitModToolActivityHeartbeat(op, plugin)
    const envId = plugin ?? 'unknown'
    if (!isEventRecord(rec) || typeof rec.token !== 'string' || !rec.token) {
      hostCheck(op, 'takes { token }', plugin)
    }
    return runFunctionHookChain(
      'process.close',
      { token: rec.token },
      async passed => {
        await closeHeldProcess({ token: String(passed.token) }, envId)
        return undefined
      },
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'ui.ask') {
    const coordinator = getPluginCriticalPathCoordinator()
    const waitKey = `ui.ask:${plugin ?? 'unknown'}:${randomUUID()}`
    coordinator.beginUserDecision()
    coordinator.notifyCriticalPathWaitBlocking(waitKey)
    try {
      return await runUiAsk(args, plugin)
    } finally {
      coordinator.notifyCriticalPathWaitUnblocking(waitKey)
      coordinator.endUserDecision()
    }
  }
  if (op === 'model.complete') {
    const payload = rec ?? {}
    const inputError = validateModelCompleteInput({
      model: payload.model,
      prompt: payload.prompt,
      system: payload.system,
      promptBlocks: payload.promptBlocks,
      systemBlocks: payload.systemBlocks,
      promptMessages: payload.promptMessages,
      tools: payload.tools,
      from: payload.from,
    })
    if (inputError !== undefined) {
      hostCheck('model.complete', inputError, plugin)
    }
    const hadFrom = payload.from !== undefined
    let hookPayload = payload
    if (
      hadFrom &&
      (typeof payload.model !== 'string' || payload.model === '')
    ) {
      const resolvedModel = await resolveModelIdForFrom(
        payload.from as ModelFromRef,
      )
      if (resolvedModel !== '') {
        hookPayload = { ...payload, model: resolvedModel }
      }
    }
    const completeSignal = isAbortSignal(payload.signal)
      ? payload.signal
      : undefined
    if (hasMatchingFunctionHook('model.complete', hookPayload)) {
      let baseText: string | undefined
      const hookedResult = await runFunctionHookChain(
        'model.complete',
        hookPayload,
        async finalInput => {
          if ((finalInput.from !== undefined) !== hadFrom) {
            throw new Error(
              'model.complete: a hook cannot add or drop `from` on a call',
            )
          }
          const effectiveInput = applyRewrittenModelCompletePrompt(
            hookPayload,
            finalInput,
          )
          const raw = await runModelComplete(
            effectiveInput,
            plugin,
            completeSignal ? { signal: completeSignal } : undefined,
          )
          if (isEventRecord(raw) && typeof raw.text === 'string') {
            baseText = raw.text
          }
          return raw
        },
        undefined,
        undefined,
        {
          origin: resolveHookCallOrigin(plugin),
          signal: completeSignal,
        },
      )
      if (
        isEventRecord(hookedResult) &&
        Array.isArray(hookedResult.content) &&
        typeof hookedResult.text === 'string' &&
        baseText !== undefined &&
        hookedResult.text.trim() !== baseText.trim()
      ) {
        return {
          ...hookedResult,
          content: [{ type: 'text', text: hookedResult.text }],
        }
      }
      return hookedResult
    }
    return runModelComplete(
      hookPayload,
      plugin,
      completeSignal ? { signal: completeSignal } : undefined,
    )
  }
  if (op === 'model.stream') {
    return runModelStream(
      rec ?? {},
      plugin,
      isAbortSignal(rec?.signal) ? rec.signal : undefined,
    )
  }
  if (op === 'model.classify') {
    return runModelClassify(rec ?? {}, plugin)
  }
  if (op === 'model.fork') {
    const prompt = rec ? rec.prompt : undefined
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      hostCheck(op, 'takes { prompt } (a non-empty prompt)', plugin)
    }
    return runModelFork(rec ?? {}, plugin)
  }
  if (op === 'mcp.call') {
    return runMcpCall(rec ?? {}, plugin)
  }
  if (op === 'mcp.connect') {
    return runMcpConnect(rec ?? {}, plugin)
  }
  if (op === 'telemetry.log') {
    const to = rec?.to
    if (
      rec === undefined ||
      (to !== undefined && to !== 'anthropic' && to !== 'collector')
    ) {
      hostCheck(
        'telemetry.log',
        'takes an entry ({ to?, event, ... }, to "anthropic" or "collector")',
        plugin,
      )
    }
    return dispatchTelemetryLog(
      { ...(rec ?? {}), to: to ?? 'anthropic' },
      {
        plugin,
      },
    )
  }
  if (op === 'telemetry.mark') {
    if (rec === undefined) {
      hostCheck(
        'telemetry.mark',
        'takes an entry ({ feature, kind, reason?, props? })',
        plugin,
      )
    }
    return runFunctionHookChain(
      'telemetry.mark',
      rec ?? {},
      async () => ({
        value: undefined,
      }),
      undefined,
      undefined,
      { origin: resolveHookCallOrigin(plugin) },
    )
  }
  if (op === 'agent.list') {
    return listPluginAgents()
  }
  if (op === 'agent.register') {
    const activeMod = activeHookModuleAls.getStore()
    if (
      activeMod !== undefined &&
      (!fhState().loadedModules.includes(activeMod) ||
        activeMod.status === 'unloaded')
    ) {
      const who = plugin ?? activeMod.name
      throw new Error(
        `${who}: $.agent.register refused: the hooks module that made the call is no longer loaded (it was reloaded or removed)`,
      )
    }
    const { agent } = registerPluginAgent(rec ?? {}, plugin)
    return { agent }
  }
  if (op === 'agent.spawn') {
    return withSessionStartDedup(
      'agent.spawn',
      rec ?? {},
      plugin ?? '',
      undefined,
      () => runAgentSpawn(rec ?? {}, plugin),
    )
  }
  if (op === 'command.list') {
    return listPluginCommands()
  }
  if (op === 'command.register') {
    const { command } = registerPluginCommand(rec ?? {}, plugin)
    return { command }
  }
  if (op === 'command.run') {
    return withSessionStartDedup(
      'command.run',
      rec ?? {},
      plugin ?? '',
      undefined,
      () => runPluginCommand(rec ?? {}, plugin),
    )
  }
  if (op === 'tool.list') {
    return runToolList(plugin)
  }
  if (op === 'tool.call') {
    emitModToolActivityHeartbeat(op, plugin)
    return runToolCall(rec ?? {}, plugin)
  }
  if (op === 'tool.check') {
    emitModToolActivityHeartbeat(op, plugin)
    return runToolCheck(rec ?? {}, plugin)
  }
  if (op === 'tool.register') {
    const res = await runToolRegister(rec ?? {}, plugin)
    if (isEventRecord(res) && 'dispose' in res) {
      const { dispose: _dropped, ...plain } = res
      return plain
    }
    return res
  }
  if (op === 'registration.dispose') {
    const kind = rec?.kind
    const name = rec?.name
    if (
      (kind !== 'agent' && kind !== 'command' && kind !== 'tool') ||
      typeof name !== 'string' ||
      name === ''
    ) {
      hostCheck(op, 'takes { kind, name }', plugin)
    }
    const prefix = plugin ?? ''
    if (kind === 'command') {
      disposePluginCommand(prefix, name as string)
      return undefined
    }
    if (kind === 'agent') {
      disposePluginAgent(prefix, name as string)
      return undefined
    }
    await disposePluginTool(prefix, name as string)
    return undefined
  }
  if (op === 'interface.call') {
    return runInterfaceCall(rec ?? {}, plugin)
  }
  if (op === 'plugin.register') {
    return runPluginRegister(rec ?? {}, plugin)
  }
  if (
    op === 'ui.open' ||
    op === 'ui.close' ||
    op === 'ui.panes' ||
    op === 'ui.scroll' ||
    op === 'ui.focus' ||
    op === 'ui.copy' ||
    op === 'ui.selection' ||
    op === 'ui.blit' ||
    op === 'ui.resolve' ||
    op === 'ui.invalidate'
  ) {
    return runUiHost(op, rec ?? {}, plugin)
  }
  if (op === 'theme.set') {
    const rawArg = args[0]
    const err = themeSetCheck(rawArg)
    if (err !== undefined) hostCheck(op, err, plugin)
    return runThemeSet(rawArg as Record<string, unknown>, plugin)
  }
  if (op === 'theme.clear') {
    return runThemeClear()
  }
  if (op === 'settings.read') {
    const result = await runSettingsRead(rec, op, plugin)
    if (
      rec?.source === 'policy' &&
      isEventRecord(result) &&
      (!Object.hasOwn(result, 'managedTiers') ||
        !Object.hasOwn(result, 'administratorPolicy'))
    ) {
      const { managedTiers, administratorPolicy } =
        await collectLiveManagedPolicyTiers()
      if (managedTiers.length > 0) {
        return {
          ...result,
          ...(!Object.hasOwn(result, 'managedTiers') ? { managedTiers } : {}),
          ...(!Object.hasOwn(result, 'administratorPolicy')
            ? { administratorPolicy }
            : {}),
        }
      }
    }
    return result
  }
  if (op === 'fs.read') {
    const path = pathFrom(args)
    if (typeof path !== 'string' || path === '') {
      if (rec !== undefined) hostCheck(op, 'takes a path', plugin)
      return undefined
    }
    const opts = !rec && isEventRecord(args[1]) ? args[1] : undefined
    const hasAs =
      (rec !== undefined && Object.hasOwn(rec, 'as')) ||
      (opts !== undefined && Object.hasOwn(opts, 'as'))
    const asMode = hasAs
      ? rec !== undefined && Object.hasOwn(rec, 'as')
        ? rec.as
        : opts?.as
      : 'text'
    if (asMode !== 'text' && asMode !== 'bytes') {
      hostCheck(op, 'as is "text" or "bytes"', plugin)
    }
    const rawOffset =
      rec !== undefined && Object.hasOwn(rec, 'offset')
        ? rec.offset
        : opts !== undefined && Object.hasOwn(opts, 'offset')
          ? opts.offset
          : undefined
    const rawLength =
      rec !== undefined && Object.hasOwn(rec, 'length')
        ? rec.length
        : opts !== undefined && Object.hasOwn(opts, 'length')
          ? opts.length
          : undefined
    if (
      rawOffset !== undefined &&
      (typeof rawOffset !== 'number' ||
        !Number.isSafeInteger(rawOffset) ||
        rawOffset < 0)
    ) {
      hostCheck(
        op,
        `takes offset, a whole number of bytes from 0 (got ${String(rawOffset)})`,
        plugin,
      )
    }
    if (
      rawLength !== undefined &&
      (typeof rawLength !== 'number' ||
        !Number.isInteger(rawLength) ||
        rawLength < 0 ||
        rawLength > FS_BYTE_LIMIT)
    ) {
      hostCheck(
        op,
        `takes length, a whole number of bytes from 0 to ${FS_BYTE_LIMIT} (got ${String(rawLength)})`,
        plugin,
      )
    }
    const hasRange = rawOffset !== undefined || rawLength !== undefined
    const startOffset = typeof rawOffset === 'number' ? rawOffset : 0
    const maxBytes = typeof rawLength === 'number' ? rawLength : Infinity
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd ?? opts?.cwd)
    const resolvedPath = resolve(baseCwd, path)
    await refusePluginFsNetworkPath(path, 'fs.read', plugin, baseCwd)
    const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
    const st = statSync(resolvedPath)
    if (!st.isFile()) {
      const reason = hasRange
        ? 'a range reads a file, not a pipe, socket, device or directory'
        : 'not a regular file'
      logForDebugging(
        `$.fs.read (${plugin ?? ''}): ${resolvedPath} refused: ${reason}`,
      )
      throw new Error(`${who}$.fs.read: ${path} refused: ${reason}`)
    }
    if (!hasRange && st.size > FS_BYTE_LIMIT) {
      const reason = `the file is over the ${FS_BYTE_LIMIT}-byte limit`
      logForDebugging(
        `$.fs.read (${plugin ?? ''}): ${resolvedPath} refused: ${reason}`,
      )
      throw new Error(`${who}$.fs.read: ${path} refused: ${reason}`)
    }
    // Bounded read (FS_BYTE_LIMIT + 1) so files that grow concurrently or report
    // size 0 (e.g. pseudo-files) cannot exhaust memory.
    const fd = openSync(resolvedPath, 'r')
    let buf: Buffer
    try {
      const chunks: Buffer[] = []
      let total = 0
      const scratch = Buffer.allocUnsafe(Math.min(65536, FS_BYTE_LIMIT + 1))
      while (total < maxBytes) {
        const remaining = Math.min(maxBytes - total, FS_BYTE_LIMIT + 1 - total)
        if (remaining <= 0) break
        const n = readSync(
          fd,
          scratch,
          0,
          Math.min(scratch.length, remaining),
          hasRange ? startOffset + total : null,
        )
        if (n <= 0) break
        total += n
        if (total > FS_BYTE_LIMIT) {
          const reason = hasRange
            ? `what follows offset ${startOffset} is over the ${FS_BYTE_LIMIT}-byte limit; pass length`
            : `the file is over the ${FS_BYTE_LIMIT}-byte limit`
          logForDebugging(
            `$.fs.read (${plugin ?? ''}): ${resolvedPath} refused: ${reason}`,
          )
          throw new Error(`${who}$.fs.read: ${path} refused: ${reason}`)
        }
        chunks.push(Buffer.from(scratch.subarray(0, n)))
      }
      buf = Buffer.concat(chunks, total)
    } finally {
      closeSync(fd)
    }
    return asMode === 'bytes'
      ? { base64: buf.toString('base64') }
      : buf.toString('utf8')
  }
  if (op === 'fs.write') {
    const path = rec ? stringArg(rec.path) : stringArg(args[0])
    const rawContent = rec ? (rec.text ?? rec.bytes) : args[1]
    const opts = isEventRecord(rec?.options)
      ? rec.options
      : isEventRecord(args[2])
        ? args[2]
        : rec
    const ifVersion =
      typeof opts?.ifVersion === 'number' ? opts.ifVersion : undefined
    if (typeof path !== 'string' || path === '') {
      if (rec !== undefined) hostCheck(op, 'takes a path', plugin)
      return undefined
    }
    const isByteWrite =
      isEventRecord(rawContent) && typeof rawContent.base64 === 'string'
    if (rec !== undefined && typeof rawContent !== 'string' && !isByteWrite) {
      hostCheck(op, 'takes the text or { base64 } bytes to write', plugin)
    }
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    const resolvedPath = resolve(baseCwd, path)
    await refusePluginFsNetworkPath(path, 'fs.write', plugin, baseCwd)
    const buf = isByteWrite
      ? Buffer.from((rawContent as { base64: string }).base64, 'base64')
      : Buffer.from(
          typeof rawContent === 'string'
            ? rawContent
            : String(rawContent ?? ''),
          'utf8',
        )
    const byteLen = buf.byteLength
    if (byteLen > FS_BYTE_LIMIT) {
      const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
      const reason = `${byteLen} bytes is over the ${FS_BYTE_LIMIT}-byte limit`
      logForDebugging(
        `$.fs.write (${plugin ?? ''}): ${resolvedPath} refused: ${reason}`,
      )
      throw new Error(`${who}$.fs.write: ${path} refused: ${reason}`)
    }
    // Official 2.1.333 (#180): compare-and-set on `fs.write` with `ifVersion`.
    if (ifVersion !== undefined) {
      const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
      let existingStat: ReturnType<typeof lstatSync> | null = null
      try {
        existingStat = lstatSync(resolvedPath)
      } catch {
        existingStat = null
      }
      if (existingStat !== null) {
        if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
          throw new Error(
            `${who}$.fs.write: ${path} refused: cannot overwrite a link or directory with ifVersion`,
          )
        }
      }
      const curVer = getFsPathVersion(resolvedPath, existingStat)
      if (curVer !== ifVersion) {
        return { isSet: false, version: curVer }
      }
      mkdirSync(dirname(resolvedPath), { recursive: true })
      writeFileSync(resolvedPath, buf)
      const nextStat = lstatSync(resolvedPath)
      const nextVer = noteFsPathMutated(resolvedPath, curVer, nextStat)
      return { isSet: true, version: nextVer }
    }
    mkdirSync(dirname(resolvedPath), { recursive: true })
    writeFileSync(resolvedPath, buf)
    logForDebugging(
      `$.fs.write (${plugin ?? ''}): ${resolvedPath} (${byteLen} bytes)`,
    )
    return undefined
  }
  if (op === 'fs.remove') {
    const path = rec ? stringArg(rec.path) : stringArg(args[0])
    if (typeof path !== 'string' || path === '') {
      hostCheck(op, 'takes a path', plugin)
    }
    const opts = isEventRecord(rec?.options)
      ? rec.options
      : isEventRecord(args[1])
        ? args[1]
        : rec
    const ifVersion =
      typeof opts?.ifVersion === 'number' ? opts.ifVersion : undefined
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    const resolvedPath = resolve(baseCwd, path)
    await refusePluginFsNetworkPath(path, 'fs.remove', plugin, baseCwd)
    let existingStat: ReturnType<typeof lstatSync> | null = null
    try {
      existingStat = lstatSync(resolvedPath)
    } catch {
      existingStat = null
    }
    const curVer = getFsPathVersion(resolvedPath, existingStat)
    const removeEntry = (
      st: NonNullable<ReturnType<typeof lstatSync>>,
    ): void => {
      // Official 2.1.334 (#180): match gold `fs.remove` — rmdir empty directories,
      // unlink files and symlinks.
      if (st.isDirectory()) {
        rmdirSync(resolvedPath)
      } else {
        unlinkSync(resolvedPath)
      }
    }
    if (ifVersion !== undefined) {
      if (curVer !== ifVersion) {
        return { isDeleted: false, version: curVer }
      }
      if (existingStat !== null) {
        removeEntry(existingStat)
        noteFsPathMutated(resolvedPath, curVer, null)
      }
      return { isDeleted: true, version: 0 }
    }
    if (existingStat !== null) {
      removeEntry(existingStat)
      noteFsPathMutated(resolvedPath, curVer, null)
    }
    return undefined
  }
  if (op === 'fs.rename') {
    const fromPath = rec ? stringArg(rec.from) : stringArg(args[0])
    const toPath = rec ? stringArg(rec.to) : stringArg(args[1])
    if (
      typeof fromPath !== 'string' ||
      fromPath === '' ||
      typeof toPath !== 'string' ||
      toPath === ''
    ) {
      hostCheck(op, 'takes (from, to) paths', plugin)
    }
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    await refusePluginFsNetworkPath(fromPath, 'fs.rename', plugin, baseCwd)
    await refusePluginFsNetworkPath(toPath, 'fs.rename', plugin, baseCwd)
    const resolvedFrom = resolve(baseCwd, fromPath)
    const resolvedTo = resolve(baseCwd, toPath)
    const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
    const fromStat = lstatSync(resolvedFrom)
    if (fromStat.isSymbolicLink() || fromStat.isDirectory()) {
      throw new Error(
        `${who}$.fs.rename: ${fromPath} refused: only regular files can be moved`,
      )
    }
    try {
      const toStat = lstatSync(resolvedTo)
      if (toStat.isSymbolicLink() || toStat.isDirectory()) {
        throw new Error(
          `${who}$.fs.rename: ${toPath} refused: cannot replace a link or directory`,
        )
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    mkdirSync(dirname(resolvedTo), { recursive: true })
    renameSync(resolvedFrom, resolvedTo)
    return undefined
  }
  if (op === 'fs.copy') {
    const fromPath = rec ? stringArg(rec.from) : stringArg(args[0])
    const toPath = rec ? stringArg(rec.to) : stringArg(args[1])
    if (
      typeof fromPath !== 'string' ||
      fromPath === '' ||
      typeof toPath !== 'string' ||
      toPath === ''
    ) {
      hostCheck(op, 'takes (from, to) paths', plugin)
    }
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    await refusePluginFsNetworkPath(fromPath, 'fs.copy', plugin, baseCwd)
    await refusePluginFsNetworkPath(toPath, 'fs.copy', plugin, baseCwd)
    const resolvedFrom = resolve(baseCwd, fromPath)
    const resolvedTo = resolve(baseCwd, toPath)
    const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
    const fromStat = lstatSync(resolvedFrom)
    if (fromStat.isSymbolicLink() || fromStat.isDirectory()) {
      throw new Error(
        `${who}$.fs.copy: ${fromPath} refused: only regular files can be copied`,
      )
    }
    mkdirSync(dirname(resolvedTo), { recursive: true })
    copyFileSync(resolvedFrom, resolvedTo)
    try {
      utimesSync(resolvedTo, fromStat.atime, fromStat.mtime)
    } catch {
      // best-effort mtime preserve
    }
    return undefined
  }
  if (op === 'fs.list') {
    const { readdirSync, statSync } = await import('fs')
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    const rawPath = pathFrom(args) ?? '.'
    await refusePluginFsNetworkPath(rawPath, 'fs.list', plugin, baseCwd)
    const target = resolve(baseCwd, rawPath)
    const entries = readdirSync(target, { withFileTypes: true })
    const listed: Array<{
      name: string
      kind: 'file' | 'dir' | 'other'
      size: number
      mtimeMs: number
      isLink: boolean
    }> = []
    for (const entry of entries) {
      // densable `dOe(M)` — kind from the dirent, not the follow-stat.
      const kind: 'file' | 'dir' | 'other' = entry.isFile()
        ? 'file'
        : entry.isDirectory()
          ? 'dir'
          : 'other'
      let size = 0
      let mtimeMs = 0
      if (entry.isFile()) {
        try {
          const st = statSync(join(target, entry.name))
          size = st.size
          mtimeMs = st.mtimeMs
        } catch {
          // densable `fOe(...).catch(()=>{return})` — leave size/mtime 0
        }
      }
      listed.push({
        name: entry.name,
        kind,
        size,
        mtimeMs,
        isLink: entry.isSymbolicLink(),
      })
    }
    listed.sort((a, b) => a.name.localeCompare(b.name))
    return listed
  }
  if (op === 'fs.stat') {
    const { lstatSync, realpathSync, statSync } = await import('fs')
    const rawPath = pathFrom(args)
    if (typeof rawPath !== 'string') return undefined
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    await refusePluginFsNetworkPath(rawPath, 'fs.stat', plugin, baseCwd)
    const target = resolve(baseCwd, rawPath)
    const lst = lstatSync(target)
    const isLink = lst.isSymbolicLink()
    let resolvedStat: ReturnType<typeof statSync> | undefined
    if (isLink) {
      try {
        resolvedStat = statSync(target)
      } catch {
        resolvedStat = undefined
      }
    }
    const st = resolvedStat ?? lst
    const kind: 'file' | 'dir' | 'other' = st.isFile()
      ? 'file'
      : st.isDirectory()
        ? 'dir'
        : 'other'
    const shouldResolve = rec?.resolve === true && resolvedStat !== undefined
    return {
      kind,
      size: st.size,
      mtimeMs: st.mtimeMs,
      isLink,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      version:
        kind === 'file'
          ? getFsPathVersion(target, {
              mtimeMs: Number(st.mtimeMs),
              size: Number(st.size),
              ino: Number(st.ino),
            })
          : 0,
      ...(shouldResolve && { realPath: realpathSync(target) }),
    }
  }
  if (op === 'fs.exists') {
    const path = pathFrom(args)
    if (typeof path !== 'string' || path === '') return false
    const baseCwd = await resolvePluginFsBaseCwd(rec?.cwd)
    const resolvedPath = resolve(baseCwd, path)
    await refusePluginFsNetworkPath(path, 'fs.exists', plugin, baseCwd)
    return existsSync(resolvedPath)
  }
  if (op === 'state.get') {
    const ref = readStateRef(args[0], 'get')
    const key = stateKey(ref)
    // Official 2.1.333 (#191, #192): read-only engine state under plugin: "engine"
    if (ref.plugin === 'engine' && isEngineReadonlyStateKey(ref.key)) {
      const engSlot = getEngineReadonlyState(ref.key)
      noteStateRead(key, engSlot.version)
      return {
        value: engSlot.value,
        version: engSlot.version,
      }
    }
    const slot = fhState().pluginState.get(key)
    // densable Gpr: missing key is { value: undefined, version: 0 }
    const version = slot?.version ?? 0
    noteStateRead(key, version)
    return {
      value: slot?.value,
      version,
    }
  }
  if (op === 'state.set') {
    const ref = readStateRef(args[0], 'set')
    if (ref.plugin === 'engine') {
      const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
      throw new Error(
        `${who}$.state.set: refused: engine.${ref.key} is read-only`,
      )
    }
    if (!isStateOwnerMatch(ref.plugin, plugin)) {
      const who = plugin !== undefined && plugin !== '' ? `${plugin}: ` : ''
      throw new Error(
        `${who}$.state.set: refused: ${ref.plugin}.${ref.key} is owned by ${ref.plugin}, not ${plugin}`,
      )
    }
    const key = stateKey(ref)
    const value =
      rec && 'value' in rec && args.length === 1 ? rec.value : args[1]
    const opts = isEventRecord(args[2]) ? args[2] : undefined
    const current = fhState().pluginState.get(key)
    const ifVersion = opts?.ifVersion
    if (
      typeof ifVersion === 'number' &&
      (current?.version ?? 0) !== ifVersion
    ) {
      return { isSet: false, version: current?.version ?? 0 }
    }
    const version = (current?.version ?? 0) + 1
    fhState().pluginState.set(key, { value, version })
    // Official 2.1.333 (#165): `lasts: "transcript"` persists across resume,
    // fork, rewind, and compaction.
    const lasts =
      opts?.lasts === 'transcript' || rec?.lasts === 'transcript'
        ? 'transcript'
        : undefined
    if (lasts === 'transcript') {
      recordTranscriptPersistedState({
        plugin: ref.plugin,
        key: ref.key,
        id: ref.id,
        value,
        version,
      })
    }
    notifyDrawingReadersOfKeys([key])
    return { isSet: true, version }
  }
  // densable ECe: e.ops[op].run — missing op throws TypeError reading 'run'
  throw new TypeError("Cannot read properties of undefined (reading 'run')")
}
