import { feature } from 'bun:bundle'
import { subagentStartHookMessages } from './subagentStartHookMessages.js'
import { createSubagentTurnHookTracker } from './subagentTurnHooks.js'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import { SAME_CWD_CHILD_NOTE } from 'src/utils/agentSharesCwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  clearCommandScopedAllowRules,
  getAutoModeUnavailableReason,
  isBypassPermissionsModeDisabled,
} from 'src/utils/permissions/permissionSetup.js'
import { permissionRuleValueFromString } from 'src/utils/permissions/permissionRuleParser.js'
import { isEvalConfined } from 'src/utils/permissions/evalConfined.js'
import type { HostPermissionLayer } from 'src/engine/hostPermissionLayers.js'
import {
  type EffortValue,
  levelSessionEffort,
  resolveSubagentDefaultEffort,
} from 'src/utils/effort.js'
import {
  getIsNonInteractiveSession,
  getMainThreadAgentId,
  getProjectRoot,
  getSessionId,
} from 'src/bootstrap/state.js'
import {
  builtInCommandNames,
  getCommand,
  getSkillToolCommands,
  hasCommand,
  isCommandEnabled,
} from 'src/commands.js'
import {
  DEFAULT_AGENT_PROMPT,
  enhanceSystemPromptWithEnvDetails,
} from 'src/constants/prompts.js'
import {
  isRunAgentSpinnerMode,
  type RunAgentSpinnerMode,
} from './spinnerModeEvent.js'
import type { QuerySource } from 'src/constants/querySource.js'
import { getSystemContext, getUserContext } from 'src/context.js'
import type { CanUseToolFn } from 'src/hooks/useCanUseTool.js'
import { query } from 'src/query.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from 'src/services/analytics/index.js'
import { getDumpPromptsPath } from 'src/services/api/dumpPrompts.js'
import { cleanupAgentTracking } from 'src/services/api/promptCacheBreakDetection.js'
import {
  connectToServer,
  fetchToolsForClient,
} from 'src/services/mcp/client.js'
import { isCliOwnedConfig } from 'src/services/mcp/cliOwnedConfigs.js'
import { markSsrfGuardedMcpServerConfig } from 'src/services/mcp/connectionHelpers.js'
import {
  doesEnterpriseMcpConfigExist,
  filterMcpServersByPolicy,
  getMcpConfigByName,
  getMcpServerPolicyBlockReason,
} from 'src/services/mcp/config.js'
import { getMcpConnectTimeoutMs } from 'src/services/mcp/mcpConnectTimeout.js'
import { normalizeNameForMCP } from 'src/services/mcp/normalization.js'
import type {
  McpServerConfig,
  MCPServerConnection,
  ScopedMcpServerConfig,
} from 'src/services/mcp/types.js'
import { getProjectMcpServerStatusStrict } from 'src/services/mcp/utils.js'
import { isClaudeInChromeMCPServer } from 'src/utils/claudeInChrome/common.js'
import { isComputerUseMCPServer } from 'src/utils/computerUse/common.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { setAgentRequestCacheSafeParams } from 'src/utils/plugins/functionHooks/state.js'
import { advanceSharedPrintBgWaitFirstIdle } from 'src/utils/printBgWaitCore.js'
import {
  assertHostNotSsrfBlocked,
  isBlockedHostnameOrIp,
  type SsrfDnsLookupFn,
} from 'src/utils/hooks/ssrfGuard.js'
import {
  dedupeToolsByName,
  toolMatchesName,
  type Tool,
  type ToolPermissionContext,
  type Tools,
  type ToolUseContext,
} from 'src/Tool.js'
import { killShellTasksForAgent } from 'src/tasks/LocalShellTask/killShellTasks.js'
import type { Command, CommandBase, PromptCommand } from 'src/types/command.js'
import type { AgentId } from 'src/types/ids.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
  RequestStartEvent,
  StreamEvent,
  SystemCompactBoundaryMessage,
  TombstoneMessage,
  ToolUseSummaryMessage,
  UserMessage,
} from 'src/types/message.js'
import {
  createAttachmentMessage,
  getDeferredToolsDeltaAttachment,
} from 'src/utils/attachments.js'
import { AbortError } from 'src/utils/errors.js'
import { getDisplayPath } from 'src/utils/file.js'
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
  type FileStateCache,
} from 'src/utils/fileStateCache.js'
import {
  type CacheSafeParams,
  createSubagentContext,
} from 'src/utils/forkedAgent.js'
import {
  isAgentHooksOriginTrusted,
  logAgentHooksOriginUntrusted,
} from 'src/utils/hooks/agentHooksOriginTrust.js'
import { registerFrontmatterHooks } from 'src/utils/hooks/registerFrontmatterHooks.js'
import { clearSessionHooks } from 'src/utils/hooks/sessionHooks.js'
import { executeStopHooks, executeSubagentStartHooks } from 'src/utils/hooks.js'
import {
  isOfficialMarketplaceName,
  parsePluginIdentifier,
} from 'src/utils/plugins/pluginIdentifier.js'
import { refreshAccountSkillsSyncVeto } from 'src/utils/accountSkillsSyncVeto.js'
import {
  buildPluginCommandTelemetryFields,
  sanitizeSkillNameForTelemetry,
} from 'src/utils/telemetry/pluginTelemetry.js'
import { getSkillPromptBlocks } from 'src/utils/skills/skillPromptHook.js'
import {
  createProgressMessage,
  createUserMessage,
  normalizeMessages,
  wrapInSystemReminder,
} from 'src/utils/messages.js'
import {
  clearAgentPermissionWaitsForAgent,
  isLocalAgentTask,
  type StreamTokenEstimateEvent,
} from 'src/tasks/LocalAgentTask/LocalAgentTask.js'
import { leftoverIhrBind } from 'src/utils/collapseReadSearch.js'
import { updateTaskState } from 'src/utils/task/framework.js'
import {
  buildHandbackContractFields,
  isHandbackInboxReadable,
  isHandbackParentAuto,
  isSendMessageHandbackEnabled,
  setHandbackSessionContract,
} from 'src/utils/subagentHandback.js'
import { SUBAGENT_HANDBACK_TOOL_NAME } from '../SubagentHandbackTool/constants.js'
import {
  getHandbackCountermandBody,
  getHandbackReminderBody,
  HANDBACK_COUNTERMAND_LEAD,
  HANDBACK_REMINDER_LEAD,
} from '../SubagentHandbackTool/prompt.js'
import { getAgentModel } from 'src/utils/model/agent.js'
import { waitForSubagentModelSettings } from 'src/utils/model/modelFacts.js'
import { shouldSubagentWaitForOwnSubagents } from 'src/utils/forkSubagentGate.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { getStreamJsonStdoutWriter } from 'src/utils/streamJsonStdoutWriter.js'
import { normalizeMessage } from 'src/utils/queryHelpers.js'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { resolveAgentDefinitionModel } from './built-in/exploreAgent.js'
import {
  createSubagentTrace,
  endTrace,
  isLangfuseEnabled,
} from 'src/services/langfuse/index.js'
import type { ModelAlias } from 'src/utils/model/aliases.js'
import {
  clearAgentTranscriptSubdir,
  isLoggableMessage,
  recordSidechainTranscript,
  setAgentTranscriptSubdir,
  writeAgentMetadata,
} from 'src/utils/sessionStorage.js'
import {
  isRestrictedToPluginOnly,
  isSourceAdminTrusted,
} from 'src/utils/settings/pluginOnlyPolicy.js'
import { mergeAppendSubagentSystemPrompt } from 'src/utils/appendSubagentPrompt.js'
import { propagateNestedMemoryFromChild } from 'src/utils/propagateNestedMemory.js'
import {
  asSystemPrompt,
  type SystemPrompt,
} from 'src/utils/systemPromptType.js'
import {
  isPerfettoTracingEnabled,
  registerAgent as registerPerfettoAgent,
  unregisterAgent as unregisterPerfettoAgent,
} from 'src/utils/telemetry/perfettoTracing.js'
import type { ContentReplacementState } from 'src/utils/toolResultStorage.js'
import { createAgentId } from 'src/utils/uuid.js'
import { getAgentContext, runWithAgentContext } from 'src/utils/agentContext.js'
import {
  admitWebFetchTool,
  agentContextSpawnDepth,
} from 'src/utils/webFetchAdmission.js'
import {
  markSubagentCreatedInCurrentProcess,
  resolveAgentTools,
} from './agentToolUtils.js'
import { FORK_SUBAGENT_TYPE } from './forkSubagent.js'
import { type AgentDefinition, isBuiltInAgent } from './loadAgentsDir.js'
import { omitClaudeMdUserContext } from 'src/utils/omitClaudeMd.js'
import {
  exitSessionContext,
  getActiveSessionFromAls,
  getActiveSubconversationFromAls,
  runWithSession,
  runWithSubconversationContext,
  type Session,
  type SubconversationAlsContext,
} from 'src/utils/sessionRoot.js'

function runInAgentCapturedSession<T>(
  session: Session | undefined,
  subconversation: SubconversationAlsContext | undefined,
  fn: () => T,
): T {
  if (session === undefined) {
    if (subconversation === undefined) {
      return fn()
    }
    if (
      getActiveSessionFromAls() === undefined &&
      getActiveSubconversationFromAls() === subconversation
    ) {
      return fn()
    }
    return exitSessionContext(() =>
      runWithSubconversationContext(subconversation, fn),
    )
  }
  if (
    getActiveSessionFromAls() === session &&
    getActiveSubconversationFromAls() === subconversation
  ) {
    return fn()
  }
  return runWithSession(session, () =>
    subconversation !== undefined
      ? runWithSubconversationContext(subconversation, fn)
      : fn(),
  )
}

function bindAgentGeneratorToSession<T, TNext = unknown>(
  createGen: () => AsyncGenerator<T, void, TNext>,
  session: Session | undefined,
  subconversation: SubconversationAlsContext | undefined,
): AsyncGenerator<T, void, TNext> {
  if (session === undefined && subconversation === undefined) {
    return createGen()
  }
  const inner = runInAgentCapturedSession(session, subconversation, createGen)
  const bound: AsyncGenerator<T, void, TNext> = {
    next(...args: [] | [TNext]) {
      return runInAgentCapturedSession(session, subconversation, () =>
        inner.next(...args),
      )
    },
    return(value: void | PromiseLike<void>) {
      return runInAgentCapturedSession(session, subconversation, () =>
        inner.return(value),
      )
    },
    throw(e: unknown) {
      return runInAgentCapturedSession(session, subconversation, () =>
        inner.throw(e),
      )
    },
    [Symbol.asyncIterator]() {
      return bound
    },
    async [Symbol.asyncDispose]() {
      await runInAgentCapturedSession(session, subconversation, () =>
        inner.return(undefined),
      )
    },
  }
  return bound
}

export type AgentInlineMcpGateReason =
  | 'plugin-only-restricted'
  | 'enterprise-mcp-locked'
  | 'restricted-personal-config'
  | 'untrusted-origin'
  | 'reserved-name'
  | 'disallowed-transport'
  | 'ssrf-blocked'
  | 'project-approval'
  | 'managed-policy'

export type AgentInlineMcpGateResult =
  | { allowed: true }
  | { allowed: false; reason: AgentInlineMcpGateReason; message: string }

const DISALLOWED_AGENT_INLINE_MCP_TRANSPORTS = new Set<string>([
  'sse-ide',
  'ws-ide',
  'sdk',
  'claudeai-proxy',
])

const RESERVED_AGENT_MCP_EXACT_NAMES = new Set<string>([
  'ide',
  'claude-code-remote',
  'webagent',
])

const AGENT_INLINE_MCP_SSRF_POLICY = { allowLoopback: false } as const

/**
 * Official 2.1.328 (`LOe(e)` @chunk@288385318.js): whether personal user
 * agents are restricted from defining inline MCP servers via
 * `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG`.
 */
export function isAgentPersonalConfigRestricted(
  agentDefinition: Pick<AgentDefinition, 'source'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isEnvTruthy(env.CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG)) {
    return false
  }
  return (
    agentDefinition.source === undefined ||
    agentDefinition.source === 'userSettings'
  )
}

/**
 * Official 2.1.328 (`Mee(g)` + `Z6r(ee)` @chunk@303112704.js): block inline
 * agent MCP server names that collide with reserved internal names (`ide`,
 * `claude-in-chrome`, `computer-use`, `claude_ai_*`, `claude-code-remote`,
 * `webagent`) or protected session servers held by the parent session.
 */
export function isReservedAgentMcpServerName(
  name: string,
  parentClients?: readonly MCPServerConnection[],
): boolean {
  if (isClaudeInChromeMCPServer(name) || isComputerUseMCPServer(name)) {
    return true
  }
  if (name === 'Slack sign-in (Claude Code tag)') {
    return true
  }
  const normalized = normalizeNameForMCP(name).toLowerCase()
  if (RESERVED_AGENT_MCP_EXACT_NAMES.has(normalized)) {
    return true
  }
  if (normalized.startsWith('claude_ai_')) {
    return true
  }
  if (parentClients) {
    for (const client of parentClients) {
      const parentNorm = normalizeNameForMCP(client.name).toLowerCase()
      if (client.name !== name && parentNorm !== normalized) {
        continue
      }
      const cfg = client.config
      const isProtectedSessionServer =
        cfg.scope === 'enterprise' ||
        cfg.scope === 'managed' ||
        cfg.scope === 'claudeai' ||
        cfg.type === 'sdk' ||
        cfg.type === 'sse-ide' ||
        cfg.type === 'ws-ide' ||
        isCliOwnedConfig(cfg)
      if (isProtectedSessionServer) {
        return true
      }
    }
  }
  return false
}

/**
 * Official 2.1.328 SSRF / address guard for inline remote MCP server URLs.
 * Rejects non-http/https/ws/wss schemes and loopback / link-local / private /
 * cloud-metadata addresses unless explicitly allowed.
 */
export function checkAgentInlineMcpUrlSsrf(
  serverConfig: McpServerConfig | ScopedMcpServerConfig,
  options?: { allowPrivateAddresses?: boolean },
): { allowed: true } | { allowed: false; message: string } {
  if (!('url' in serverConfig) || typeof serverConfig.url !== 'string') {
    return { allowed: true }
  }
  let parsed: URL
  try {
    parsed = new URL(serverConfig.url)
  } catch {
    return {
      allowed: false,
      message: `invalid MCP server URL: ${serverConfig.url}`,
    }
  }
  const protocol = parsed.protocol.toLowerCase()
  const transportType = serverConfig.type
  const allowedSchemes =
    transportType === 'ws'
      ? new Set(['ws:', 'wss:'])
      : transportType === 'http' || transportType === 'sse'
        ? new Set(['http:', 'https:'])
        : new Set(['http:', 'https:', 'ws:', 'wss:'])
  if (!allowedSchemes.has(protocol)) {
    return {
      allowed: false,
      message: `disallowed URL scheme '${protocol}' for inline MCP server`,
    }
  }

  const allowPrivate =
    options?.allowPrivateAddresses === true ||
    isEnvTruthy(process.env.CLAUDE_CODE_ALLOW_PRIVATE_INLINE_MCP)
  if (allowPrivate) {
    return { allowed: true }
  }

  const hostname = parsed.hostname
  if (isBlockedHostnameOrIp(hostname, AGENT_INLINE_MCP_SSRF_POLICY)) {
    return {
      allowed: false,
      message: `blocked private/loopback/link-local/metadata host '${hostname}' in inline MCP server URL`,
    }
  }

  return { allowed: true }
}

/**
 * E5-P1-4 async DNS-aware SSRF check for inline agent MCP server URLs.
 * Enforces `checkAgentInlineMcpUrlSsrf` synchronously AND resolves DNS via
 * `ssrfGuard.ts` (`assertHostNotSsrfBlocked`) so domains resolving to private,
 * loopback, link-local, or cloud-metadata IPs (e.g. `169.254.169.254.nip.io`)
 * are blocked before connecting.
 */
export async function checkAgentInlineMcpUrlSsrfAsync(
  serverConfig: McpServerConfig | ScopedMcpServerConfig,
  options?: {
    allowPrivateAddresses?: boolean
    lookup?: SsrfDnsLookupFn
  },
): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const syncCheck = checkAgentInlineMcpUrlSsrf(serverConfig, options)
  if (!syncCheck.allowed) {
    return syncCheck
  }
  if (!('url' in serverConfig) || typeof serverConfig.url !== 'string') {
    return { allowed: true }
  }
  const allowPrivate =
    options?.allowPrivateAddresses === true ||
    isEnvTruthy(process.env.CLAUDE_CODE_ALLOW_PRIVATE_INLINE_MCP)
  if (allowPrivate) {
    return { allowed: true }
  }
  const parsed = new URL(serverConfig.url)
  try {
    await assertHostNotSsrfBlocked(
      parsed.hostname,
      AGENT_INLINE_MCP_SSRF_POLICY,
      options?.lookup,
    )
    return { allowed: true }
  } catch (error) {
    return {
      allowed: false,
      message: `blocked DNS SSRF target '${parsed.hostname}' in inline MCP server URL: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Official 2.1.328 (`chunk@303112704.js@119519-121500`): enforce ALL 4 security
 * gates on agent-scoped frontmatter MCP servers BEFORE `connectToServer`:
 * 1. Project approval & managed MCP policy gate (`RI` / `Ru` / `getProjectMcpServerStatus`)
 * 2. Untrusted agent origin (`rZr`) & `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG` (`LOe`) gate
 * 3. Reserved / protected session server name collision guard (`Mee` / `Z6r`)
 * 4. Remote URL SSRF / private-network / disallowed-transport guard (`Tbe` / address guard)
 */
export function validateAgentInlineMcpServer(params: {
  agentDefinition: Pick<
    AgentDefinition,
    'agentType' | 'source' | 'baseDir' | 'fromAdditionalDirectory'
  >
  serverName: string
  serverConfig: McpServerConfig | ScopedMcpServerConfig
  parentClients?: readonly MCPServerConnection[]
  isInline?: boolean
  allowPrivateAddresses?: boolean
}): AgentInlineMcpGateResult {
  const {
    agentDefinition,
    serverName,
    serverConfig,
    parentClients,
    isInline = true,
    allowPrivateAddresses,
  } = params

  const agentIsAdminTrusted = isSourceAdminTrusted(agentDefinition.source)
  if (isRestrictedToPluginOnly('mcp') && !agentIsAdminTrusted) {
    return {
      allowed: false,
      reason: 'plugin-only-restricted',
      message: `strictPluginOnlyCustomization locks MCP to plugin-only (agent source: ${agentDefinition.source})`,
    }
  }

  if (doesEnterpriseMcpConfigExist() && !agentIsAdminTrusted) {
    return {
      allowed: false,
      reason: 'enterprise-mcp-locked',
      message: `enterprise MCP config blocks frontmatter MCP server '${serverName}'`,
    }
  }

  if (
    isInline &&
    serverConfig.type !== undefined &&
    DISALLOWED_AGENT_INLINE_MCP_TRANSPORTS.has(serverConfig.type)
  ) {
    return {
      allowed: false,
      reason: 'disallowed-transport',
      message: `MCP transport '${serverConfig.type}' is not allowed in agent frontmatter for '${serverName}'`,
    }
  }

  if (isReservedAgentMcpServerName(serverName, parentClients)) {
    return {
      allowed: false,
      reason: 'reserved-name',
      message: `MCP server '${serverName}' collides with a reserved or protected session server name`,
    }
  }

  if (isInline) {
    if (!isAgentHooksOriginTrusted(agentDefinition)) {
      return {
        allowed: false,
        reason: 'untrusted-origin',
        message: `untrusted agent origin (source: ${agentDefinition.source}) cannot define inline MCP server '${serverName}'`,
      }
    }

    if (isAgentPersonalConfigRestricted(agentDefinition)) {
      return {
        allowed: false,
        reason: 'restricted-personal-config',
        message: `personal agents cannot define inline MCP servers when CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG is set`,
      }
    }

    const ssrf = checkAgentInlineMcpUrlSsrf(serverConfig, {
      allowPrivateAddresses,
    })
    if (!ssrf.allowed) {
      return {
        allowed: false,
        reason: 'ssrf-blocked',
        message: ssrf.message,
      }
    }
  }

  const scopedConfig: ScopedMcpServerConfig =
    'scope' in serverConfig
      ? serverConfig
      : ({
          ...serverConfig,
          scope: 'dynamic' as const,
        } as ScopedMcpServerConfig)

  const { blocked } = filterMcpServersByPolicy({ [serverName]: scopedConfig })
  if (blocked.length > 0) {
    return {
      allowed: false,
      reason: 'managed-policy',
      message: `MCP server '${serverName}' blocked by managed settings MCP policy`,
    }
  }

  const policyBlockReason = getMcpServerPolicyBlockReason(
    serverName,
    scopedConfig,
  )
  if (policyBlockReason === 'project-approval') {
    return {
      allowed: false,
      reason: 'project-approval',
      message: `MCP server '${serverName}' is not approved for this project (approve via /mcp)`,
    }
  }
  if (policyBlockReason) {
    return {
      allowed: false,
      reason: 'managed-policy',
      message: `MCP server '${serverName}' blocked by managed settings MCP policy`,
    }
  }

  // Project-scoped agents defining inline MCP servers require explicit project
  // MCP approval (matching `.mcp.json` trust model — strict check so headless/
  // non-interactive runs cannot silently approve inline project agent servers).
  if (
    isInline &&
    agentDefinition.source === 'projectSettings' &&
    getProjectMcpServerStatusStrict(serverName) !== 'approved'
  ) {
    return {
      allowed: false,
      reason: 'project-approval',
      message: `inline MCP server '${serverName}' from project agent '${agentDefinition.agentType}' is not approved for this project (approve via /mcp)`,
    }
  }

  return { allowed: true }
}

/**
 * Initialize agent-specific MCP servers
 * Agents can define their own MCP servers in their frontmatter that are additive
 * to the parent's MCP clients. These servers are connected when the agent starts
 * and cleaned up when the agent finishes.
 *
 * @param agentDefinition The agent definition with optional mcpServers
 * @param parentClients MCP clients inherited from parent context
 * @returns Merged clients (parent + agent-specific), agent MCP tools, and cleanup function
 */
export async function initializeAgentMcpServers(
  agentDefinition: AgentDefinition,
  parentClients: MCPServerConnection[],
): Promise<{
  clients: MCPServerConnection[]
  tools: Tools
  cleanup: () => Promise<void>
}> {
  // If no agent-specific servers defined, return parent clients as-is
  if (!agentDefinition.mcpServers?.length) {
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  // When MCP is locked to plugin-only or enterprise MCP config is active,
  // skip frontmatter MCP servers for non-admin-trusted agents.
  const agentIsAdminTrusted = isSourceAdminTrusted(agentDefinition.source)
  if (isRestrictedToPluginOnly('mcp') && !agentIsAdminTrusted) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Skipping MCP servers: strictPluginOnlyCustomization locks MCP to plugin-only (agent source: ${agentDefinition.source})`,
    )
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }
  if (doesEnterpriseMcpConfigExist() && !agentIsAdminTrusted) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Skipping MCP servers: blocked by enterprise MCP config (agent source: ${agentDefinition.source})`,
      { level: 'warn' },
    )
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  const agentClients: MCPServerConnection[] = []
  // Track which clients were newly created (inline definitions) vs. shared from parent
  // Only newly created clients should be cleaned up when the agent finishes
  const newlyCreatedClients: MCPServerConnection[] = []
  const agentTools: Tool[] = []
  let loggedUntrustedOrigin = false

  for (const spec of agentDefinition.mcpServers) {
    let config: ScopedMcpServerConfig | null = null
    let name: string
    let isNewlyCreated = false

    if (typeof spec === 'string') {
      // Reference by name - look up in existing MCP configs
      // This uses the memoized connectToServer, so we may get a shared client
      name = spec
      config = getMcpConfigByName(spec)
      if (!config) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] MCP server not found: ${spec}`,
          { level: 'warn' },
        )
        continue
      }
    } else {
      // Inline definition as { [name]: config }
      // These are agent-specific servers that should be cleaned up
      const entries = Object.entries(spec)
      if (entries.length !== 1) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Invalid MCP server spec: expected exactly one key`,
          { level: 'warn' },
        )
        continue
      }
      const [serverName, serverConfig] = entries[0]!
      name = serverName
      config = {
        ...serverConfig,
        scope: 'dynamic' as const,
      } as ScopedMcpServerConfig
      isNewlyCreated = true
    }

    // Enforce official 2.1.328 security gates BEFORE connecting
    const gate = validateAgentInlineMcpServer({
      agentDefinition,
      serverName: name,
      serverConfig: config,
      parentClients,
      isInline: isNewlyCreated,
    })
    if (!gate.allowed) {
      if (gate.reason === 'untrusted-origin' && !loggedUntrustedOrigin) {
        loggedUntrustedOrigin = true
        logAgentHooksOriginUntrusted(agentDefinition, 'subagent')
      }
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] MCP server '${name}' skipped (${gate.reason}): ${gate.message}`,
        { level: 'warn' },
      )
      continue
    }

    if (isNewlyCreated) {
      const dnsSsrf = await checkAgentInlineMcpUrlSsrfAsync(config)
      if (!dnsSsrf.allowed) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] MCP server '${name}' skipped (ssrf-blocked): ${dnsSsrf.message}`,
          { level: 'warn' },
        )
        continue
      }
      if (!isEnvTruthy(process.env.CLAUDE_CODE_ALLOW_PRIVATE_INLINE_MCP)) {
        markSsrfGuardedMcpServerConfig(config, AGENT_INLINE_MCP_SSRF_POLICY)
      }
    }

    // Connect to the server with bounded dial timeout (official boundDial)
    const connectPromise = connectToServer(name, config)
    const dialTimeoutMs = getMcpConnectTimeoutMs()
    let dialTimeoutHandle: ReturnType<typeof setTimeout> | undefined
    let client: MCPServerConnection
    try {
      client = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => {
          dialTimeoutHandle = setTimeout(() => {
            reject(
              new Error(
                `subagent MCP server connect timed out after ${dialTimeoutMs}ms`,
              ),
            )
          }, dialTimeoutMs)
          dialTimeoutHandle.unref?.()
        }),
      ])
      if (dialTimeoutHandle !== undefined) {
        clearTimeout(dialTimeoutHandle)
      }
    } catch (error) {
      if (dialTimeoutHandle !== undefined) {
        clearTimeout(dialTimeoutHandle)
      }
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] MCP server '${name}' connect timed out or aborted: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
      if (isNewlyCreated) {
        connectPromise.then(
          lateClient => {
            if (lateClient.type === 'connected') {
              lateClient.cleanup().catch(() => {})
            }
          },
          () => {},
        )
      }
      continue
    }

    agentClients.push(client)
    if (isNewlyCreated) {
      newlyCreatedClients.push(client)
    }

    // Fetch tools if connected
    if (client.type === 'connected') {
      const tools = await fetchToolsForClient(client)
      agentTools.push(...tools)
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Connected to MCP server '${name}' with ${tools.length} tools`,
      )
    } else {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Failed to connect to MCP server '${name}': ${client.type}`,
        { level: 'warn' },
      )
    }
  }

  // Create cleanup function for agent-specific servers
  // Only clean up newly created clients (inline definitions), not shared/referenced ones
  // Shared clients (referenced by string name) are memoized and used by the parent context
  const cleanup = async () => {
    for (const client of newlyCreatedClients) {
      if (client.type === 'connected') {
        try {
          await client.cleanup()
        } catch (error) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Error cleaning up MCP server '${client.name}': ${error}`,
            { level: 'warn' },
          )
        }
      }
    }
  }

  // Return merged clients (parent + agent-specific) and agent tools
  return {
    clients: [...parentClients, ...agentClients],
    tools: agentTools,
    cleanup,
  }
}

type QueryMessage =
  | StreamEvent
  | RequestStartEvent
  | Message
  | ToolUseSummaryMessage
  | TombstoneMessage

/** densable Hs/Ha — tengu_skill_tool_invocation for agent skill preload. */
function logAgentSkillPreload(
  skill: CommandBase & PromptCommand,
  agentId: AgentId,
): void {
  try {
    const isBuiltIn = builtInCommandNames().has(skill.name)
    const isBundled = skill.source === 'bundled'
    const pluginRepo = skill.pluginInfo?.repository
    const isOfficial =
      skill.source === 'plugin' &&
      pluginRepo !== undefined &&
      isOfficialMarketplaceName(parsePluginIdentifier(pluginRepo).marketplace)
    const { sanitizedName, skillNameHash } = sanitizeSkillNameForTelemetry({
      rawName: skill.name,
      canonicalName: skill.name,
      isMcp: skill.loadedFrom === 'mcp',
      isBuiltIn,
      isBundled,
      isOfficial,
    })
    const pluginMarketplace = skill.pluginInfo
      ? parsePluginIdentifier(skill.pluginInfo.repository).marketplace
      : undefined
    logEvent('tengu_skill_tool_invocation', {
      command_name:
        sanitizedName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...skillNameHash,
      _PROTO_skill_name:
        skill.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      execution_context:
        'preload' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      invocation_trigger:
        'agent-preload' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      parent_agent_id:
        agentId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      skill_name:
        skill.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      skill_source:
        skill.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(skill.loadedFrom && {
        skill_loaded_from:
          skill.loadedFrom as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(skill.kind && {
        skill_kind:
          skill.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(skill.createdBy && {
        skill_created_by:
          skill.createdBy as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      skill_content_chars: skill.contentLength,
      ...(skill.pluginInfo && {
        _PROTO_plugin_name: skill.pluginInfo.pluginManifest
          .name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
        ...(pluginMarketplace && {
          _PROTO_marketplace_name:
            pluginMarketplace as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
        }),
        plugin_name: (isOfficial
          ? skill.pluginInfo.pluginManifest.name
          : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        plugin_repository: (isOfficial
          ? skill.pluginInfo.repository
          : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...buildPluginCommandTelemetryFields(skill.pluginInfo),
      }),
    })
  } catch {
    // densable Hs: telemetry must not fail skill preload
  }
}

/** densable 2.1.247 `[s.options.fallbackModel].flat()` — do not invent a chain. */
function firstFallbackModel(
  value: string | string[] | undefined,
): string | undefined {
  const flat = [value].flat()
  const first = flat.find(item => typeof item === 'string' && item.length > 0)
  return first
}

/**
 * Type guard to check if a message from query() is a recordable Message type.
 * Matches the types we want to record: assistant, user, progress, or system compact_boundary.
 */
function isRecordableMessage(
  msg: QueryMessage,
): msg is
  | AssistantMessage
  | UserMessage
  | ProgressMessage
  | SystemCompactBoundaryMessage {
  return (
    msg.type === 'assistant' ||
    msg.type === 'user' ||
    msg.type === 'progress' ||
    (msg.type === 'system' &&
      'subtype' in msg &&
      msg.subtype === 'compact_boundary')
  )
}

export {
  isRunAgentSpinnerMode,
  type RunAgentSpinnerMode,
} from './spinnerModeEvent.js'

/**
 * SEA `oa` (@297880000): memoized subagent tool-pool refresher. When parent
 * tools or `appState.mcp.tools` change (e.g. an MCP server finishes connecting
 * after the subagent started), resolves newly added MCP tools against the
 * subagent's tool allowlist/denylist and appends them to the subagent's pool.
 */
export function createSubagentRefreshTools(
  initialTools: Tools,
  getMcpTools: () => Tools,
  getParentTools: () => Tools,
  resolveNewTools: (candidates: Tools) => Tools,
): () => Tools {
  let current = initialTools
  let lastMcpTools: Tools | undefined
  let lastParentTools: Tools | undefined
  return () => {
    try {
      const mcpTools = getMcpTools()
      const parentTools = getParentTools()
      if (mcpTools !== lastMcpTools || parentTools !== lastParentTools) {
        const candidates = [
          ...mcpTools,
          ...parentTools.filter(t => t.isMcp === true),
        ]
        const existingNames = new Set(current.map(t => t.name))
        const newNames = new Set(
          candidates.map(t => t.name).filter(name => !existingNames.has(name)),
        )
        if (newNames.size > 0) {
          const permitted = resolveNewTools(candidates).filter(t =>
            newNames.has(t.name),
          )
          if (permitted.length > 0) {
            current = [...current, ...permitted]
          }
        }
        lastMcpTools = mcpTools
        lastParentTools = parentTools
      }
    } catch (err) {
      logForDebugging(`createSubagentRefreshTools failed: ${err}`)
    }
    return current
  }
}

/**
 * Official #1476 (`__r` / `fus` @297727995): resolve effective subagent effort
 * with precedence:
 *   1. Explicit `agentDefinition.effort`
 *   2. `CLAUDE_CODE_SUBAGENT_EFFORT` via `resolveSubagentDefaultEffort`
 *      (skipped for forks, ineligible built-in `web-fetch`, and when an
 *      inherited permission layer already pins effort)
 *   3. `undefined` (inherit parent `state.sessionEffort`)
 */
export function resolveRunAgentEffort(
  agentDefinition: AgentDefinition,
  inheritedPermissionLayers?: readonly {
    kind: string
    [key: string]: unknown
  }[],
): EffortValue | undefined {
  if (agentDefinition.effort !== undefined) {
    return agentDefinition.effort
  }
  const isFork =
    agentDefinition.agentType === FORK_SUBAGENT_TYPE &&
    isBuiltInAgent(agentDefinition)
  if (isFork) {
    return undefined
  }
  const isIneligible =
    isBuiltInAgent(agentDefinition) && agentDefinition.agentType === 'web-fetch'
  const hasPermissionLayerEffort =
    inheritedPermissionLayers?.some(layer => layer.kind === 'effort') ?? false
  return resolveSubagentDefaultEffort({
    agentEffort: agentDefinition.effort,
    isIneligible,
    hasPermissionLayerEffort,
  })
}

/**
 * Official 2.1.327 (#522): decide which model string to persist in the
 * subagent's sidecar metadata. When an explicit model was passed, persist it;
 * otherwise on a fresh non-fork launch persist the resolved model the subagent
 * started on (gated by `tengu_graceful_pudding`, default true) so later resumes
 * stay on that model even if the main session switches via `/model`.
 */
export function resolvePersistedAgentModel(options: {
  explicitModel?: string
  resolvedAgentModel: string
  isResume: boolean
  isFork: boolean
}): string | undefined {
  if (options.explicitModel) {
    return String(options.explicitModel)
  }
  if (
    !options.isResume &&
    !options.isFork &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_graceful_pudding', true)
  ) {
    return options.resolvedAgentModel
  }
  return undefined
}

/**
 * Official 2.1.328 (`bgn` + `WUo` + `lc` + `tDo`, `chunk@303112704.js @126922, @179687`):
 * Artifact family sub-capabilities share the `Artifact` tool schema, so
 * `disallowedTools` entries naming them must be projected into
 * `alwaysDenyRules.session` for permission enforcement.
 */
const ARTIFACT_FAMILY_DISALLOWED_SUBTOOLS = new Set([
  'ArtifactComments',
  'ArtifactData',
  'ArtifactCheck',
])

export function extractDisallowedArtifactFamilyRules(
  disallowedTools?: readonly string[],
): string[] {
  const out = new Set<string>()
  for (const spec of disallowedTools ?? []) {
    const { toolName } = permissionRuleValueFromString(spec)
    if (ARTIFACT_FAMILY_DISALLOWED_SUBTOOLS.has(toolName)) {
      out.add(toolName)
    }
  }
  return [...out]
}

export function applyAgentDisallowedToolsDenyRules(
  context: ToolPermissionContext,
  agentDefinition?: Pick<AgentDefinition, 'disallowedTools'>,
): ToolPermissionContext {
  const denyRules = extractDisallowedArtifactFamilyRules(
    agentDefinition?.disallowedTools,
  )
  if (denyRules.length === 0) return context
  return {
    ...context,
    alwaysDenyRules: {
      ...context.alwaysDenyRules,
      session: [...(context.alwaysDenyRules.session ?? []), ...denyRules],
    },
  }
}

function isMcpServerActiveForWake(
  serverName: string,
  scope: string | undefined,
  context: ToolUseContext,
): boolean {
  if (scope === undefined || scope === 'dynamic' || scope === 'claudeai') {
    return true
  }
  const liveClients = context.getAppState().mcp?.clients
  if (!liveClients) return true
  return liveClients.some(
    client =>
      client.name === serverName &&
      (client.config as { scope?: string } | undefined)?.scope === scope &&
      client.type !== 'disabled',
  )
}

/**
 * Official 2.1.328 (`so` + `ao`, `chunk@303426333.js @15200-15500`):
 * drop tools belonging to MCP servers that have since been disabled.
 */
export function filterDisabledMcpTools(
  tools: Tools,
  context: ToolUseContext,
): Tools {
  return tools.filter(tool => {
    const mcpInfo = tool.mcpInfo as
      | { serverName: string; scope?: string }
      | undefined
    return (
      mcpInfo === undefined ||
      isMcpServerActiveForWake(mcpInfo.serverName, mcpInfo.scope, context)
    )
  })
}

/**
 * Official 2.1.328 (`io` + `ao`, `chunk@303426333.js @15320-15500`):
 * drop MCP client entries for servers that have since been disabled.
 */
export function filterDisabledMcpClients(
  clients: readonly MCPServerConnection[],
  context: ToolUseContext,
): MCPServerConnection[] {
  return clients.filter(client =>
    isMcpServerActiveForWake(
      client.name,
      (client.config as { scope?: string } | undefined)?.scope,
      context,
    ),
  )
}

const RESUME_WAKE_STRIPPED_PERMISSION_LAYERS = new Set([
  'allowed_tools',
  'permission_mode',
  'permission_mode_cap',
])

/**
 * Official 2.1.328 (`T0o`, `chunk@303426333.js @14729-15600`):
 * on agent wake/resume, strip stale command-scoped `alwaysAllowRules.command`
 * via `clearCommandScopedAllowRules` (`FOe`, preserving `alwaysDenyRules.command`),
 * drop transient permission layers, and filter disabled MCP tools/clients
 * (including `refreshTools` and `refreshMcpClients`).
 */
export function sanitizeToolUseContextForResumeWake(
  context: ToolUseContext,
): ToolUseContext {
  const { refreshTools, refreshMcpClients } = context.options
  let cachedRefresh: { of: Tools; tools: Tools } | undefined
  const baseGetAppState = context.getAppState
  const wrappedGetAppState: ToolUseContext['getAppState'] = () => {
    const state = baseGetAppState()
    const stripped = clearCommandScopedAllowRules(state.toolPermissionContext)
    if (stripped === state.toolPermissionContext) return state
    return {
      ...state,
      toolPermissionContext: stripped,
    }
  }
  return {
    ...context,
    getAppState: wrappedGetAppState,
    ...(context.permissionLayers !== undefined && {
      permissionLayers: context.permissionLayers.filter(
        layer => !RESUME_WAKE_STRIPPED_PERMISSION_LAYERS.has(layer.kind),
      ),
    }),
    options: {
      ...context.options,
      tools: filterDisabledMcpTools(context.options.tools, context),
      ...(refreshTools && {
        refreshTools: () => {
          const latest = refreshTools()
          if (cachedRefresh?.of !== latest) {
            cachedRefresh = {
              of: latest,
              tools: filterDisabledMcpTools(latest, context),
            }
          }
          return cachedRefresh.tools
        },
      }),
      mcpClients: filterDisabledMcpClients(context.options.mcpClients, context),
      ...(refreshMcpClients && {
        refreshMcpClients: () =>
          filterDisabledMcpClients(refreshMcpClients(), context),
      }),
    },
  }
}

type RunAgentParams = {
  agentDefinition: AgentDefinition
  promptMessages: Message[]
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  isAsync: boolean
  /** Whether this agent can show permission prompts. Defaults to !isAsync.
   * Set to true for in-process teammates that run async but share the terminal. */
  canShowPermissionPrompts?: boolean
  forkContextMessages?: Message[]
  querySource: QuerySource
  override?: {
    userContext?: { [k: string]: string }
    systemContext?: { [k: string]: string }
    systemPrompt?: SystemPrompt
    abortController?: AbortController
    agentId?: AgentId
    /** Gold override.onRetryStatus. Copied onto the child only when set. */
    setRetryStatus?: ToolUseContext['setRetryStatus']
    /** Official Lto `forkReadFileState` (`g`) passed through nK override. */
    readFileState?: FileStateCache
  }
  model?: ModelAlias | string
  /** Official 2.1.327 (#522): true when resuming an existing agent. */
  isResume?: boolean
  maxTurns?: number
  /** Preserve toolUseResult on messages for subagents with viewable transcripts */
  preserveToolUseResults?: boolean
  /** Precomputed tool pool for the worker agent. Computed by the caller
   * (AgentTool.tsx) to avoid a circular dependency between runAgent and tools.ts.
   * Always contains the full tool pool assembled with the worker's own permission
   * mode, independent of the parent's tool restrictions. */
  availableTools: Tools
  /** Tool permission rules to add to the agent's session allow rules.
   * When provided, replaces ALL allow rules so the agent only has what's
   * explicitly listed (parent approvals don't leak through). */
  allowedTools?: string[]
  /** Optional callback invoked with CacheSafeParams after constructing the agent's
   * system prompt, context, and tools. Used by background summarization to fork
   * the agent's conversation for periodic progress summaries. */
  onCacheSafeParams?: (params: CacheSafeParams) => void
  /** Replacement state reconstructed from a resumed sidechain transcript so
   * the same tool results are re-replaced (prompt cache stability). When
   * omitted, createSubagentContext clones the parent's state. */
  contentReplacementState?: ContentReplacementState
  /** When true, use availableTools directly without filtering through
   * resolveAgentTools(). Also inherits the parent's thinkingConfig and
   * isNonInteractiveSession instead of overriding them. Used by the fork
   * subagent path to produce byte-identical API request prefixes for
   * prompt cache hits. */
  useExactTools?: boolean
  /**
   * Official `webFetchReadmissionAllowed` (`y`, default true). When set,
   * `GIe` may splice WebFetch into the pool before resolveAgentTools.
   * Fork exact-tools skips resolve and therefore skips GIe here.
   */
  webFetchReadmissionAllowed?: boolean
  /** Worktree path if the agent was spawned with isolation: "worktree".
   * Persisted to metadata so resume can restore the correct cwd. */
  worktreePath?: string
  /** densable worktreeBranch — paired with worktreePath for resume. */
  worktreeBranch?: string
  /** densable cwd — explicit non-worktree cwd snapshot for resume. */
  cwd?: string
  /**
   * densable spawnMode — worker permission mode at spawn (persisted so Aye
   * can restore mode chain without default-agent reversion).
   */
  spawnMode?: string
  /** Original task description from AgentTool input. Persisted to metadata
   * so a resumed agent's notification can show the original description. */
  description?: string
  /** Official #1592: effort-picked model inherited/resolved for subagent runs. */
  pickedEffortModel?: string
  /**
   * densable E8 `name:H` — display name persisted to sidecar so Aye can
   * re-register agentNameRegistry after cold resume.
   */
  name?: string
  /** densable toolUseId that spawned this agent. */
  toolUseId?: string
  /** densable parentAgentId lineage. */
  parentAgentId?: string
  /** densable spawnDepth for nested agents. */
  spawnDepth?: number
  /** densable taskKind when set. */
  taskKind?: string
  /** densable teamName for swarm teammates. */
  teamName?: string
  /** densable color label. */
  color?: string
  /** densable planModeRequired. */
  planModeRequired?: boolean
  /** densable customAgentType wrapper type. */
  customAgentType?: string
  /** Optional subdirectory under subagents/ to group this agent's transcript
   * with related ones (e.g. workflows/<runId> for workflow subagents). */
  transcriptSubdir?: string
  /** Optional callback fired on every message yielded by query() — including
   * stream_event deltas that runAgent otherwise drops. Use to detect liveness
   * during long single-block streams (e.g. thinking) where no assistant
   * message is yielded for >60s. */
  onQueryProgress?: () => void
  /** Official `Ge` (`chunk@303112704.js @151785`): live streamed token estimate callback. */
  onStreamTokenEstimate?: (event: StreamTokenEstimateEvent) => void
  /**
   * densable `St` handbackOptIn — AgentTool passes `!fork`. Observer / fork
   * leave this false so SubagentHandback is not armed.
   */
  handbackOptIn?: boolean
  /** densable `bt` / `cen` — SubagentHandback singleton spliced when Ut. */
  handbackTool?: Tool
  /** densable Ywo — persist forked-skill witness on the sidecar. */
  forkedSkillName?: string
  /** densable ALo — inject CLo before the TRe sharesCwd stamp. */
  sameCwdWriteCapableSibling?: boolean
  /** Optional isolated Session bound to this subagent run across yields and detached wakeups. */
  session?: Session
}

export function runAgent(
  params: RunAgentParams,
): AsyncGenerator<Message | RunAgentSpinnerMode, void> {
  const capturedSession = params.session ?? getActiveSessionFromAls()
  const capturedSubconversation =
    params.session !== undefined ? undefined : getActiveSubconversationFromAls()
  return bindAgentGeneratorToSession(
    () => runAgentInner(params),
    capturedSession,
    capturedSubconversation,
  )
}

async function* runAgentInner({
  agentDefinition,
  promptMessages,
  toolUseContext,
  canUseTool,
  isAsync,
  canShowPermissionPrompts,
  forkContextMessages,
  querySource,
  override,
  model,
  isResume,
  maxTurns,
  preserveToolUseResults,
  availableTools,
  allowedTools,
  onCacheSafeParams,
  contentReplacementState,
  useExactTools,
  webFetchReadmissionAllowed = true,
  worktreePath,
  worktreeBranch,
  cwd,
  spawnMode,
  description,
  name,
  toolUseId,
  parentAgentId,
  spawnDepth,
  taskKind,
  teamName,
  color,
  planModeRequired,
  customAgentType,
  transcriptSubdir,
  onQueryProgress,
  onStreamTokenEstimate,
  handbackOptIn,
  handbackTool,
  forkedSkillName,
  sameCwdWriteCapableSibling,
}: RunAgentParams): AsyncGenerator<Message | RunAgentSpinnerMode, void> {
  const boundAgentSession = getActiveSessionFromAls()
  const boundAgentSubconversation = getActiveSubconversationFromAls()
  // Track subagent usage for feature discovery

  // Official 2.1.328 (`T0o`, `chunk@303426333.js @14729`): on wake/resume,
  // strip command-scoped allow rules (`FOe`) and filter disabled MCP tools/clients.
  if (isResume) {
    toolUseContext = sanitizeToolUseContextForResumeWake(toolUseContext)
    availableTools = filterDisabledMcpTools(availableTools, toolUseContext)
  }

  const appState = toolUseContext.getAppState()
  const permissionMode = appState.toolPermissionContext.mode
  // Always-shared channel to the root AppState store. toolUseContext.setAppState
  // is a no-op when the *parent* is itself an async agent (nested async→async),
  // so session-scoped writes (hooks, bash tasks) must go through this instead.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState

  // Official $6e before getAgentModel — Explore firstParty cap-to-opus.
  const resolvedAgentModel = getAgentModel(
    resolveAgentDefinitionModel(
      agentDefinition,
      toolUseContext.options.mainLoopModel,
    ),
    toolUseContext.options.mainLoopModel,
    model,
    permissionMode,
  )

  // Official 2.1.327 (#523): first subagent on a model waits up to 1.5s
  // (10s in `claude -p`) for that model's settings from Anthropic before
  // starting, instead of starting without them.
  await waitForSubagentModelSettings(resolvedAgentModel, toolUseContext)

  const agentId = override?.agentId ? override.agentId : createAgentId()
  if (!override?.agentId) {
    markSubagentCreatedInCurrentProcess(agentId)
  }

  // Route this agent's transcript into a grouping subdirectory if requested
  // (e.g. workflow subagents write to subagents/workflows/<runId>/).
  if (transcriptSubdir) {
    setAgentTranscriptSubdir(agentId, transcriptSubdir)
  }

  // Register agent in Perfetto trace for hierarchy visualization
  if (isPerfettoTracingEnabled()) {
    const parentId = toolUseContext.agentId ?? getSessionId()
    registerPerfettoAgent(agentId, agentDefinition.agentType, parentId)
  }

  // Log API calls path for subagents (ant-only)
  if (process.env.USER_TYPE === 'ant') {
    logForDebugging(
      `[Subagent ${agentDefinition.agentType}] API calls: ${getDisplayPath(getDumpPromptsPath(agentId))}`,
    )
  }

  // Handle message forking for context sharing
  // Filter out incomplete tool calls from parent messages to avoid API errors
  const contextMessages: Message[] = forkContextMessages
    ? filterIncompleteToolCalls(forkContextMessages)
    : []
  const initialMessages: Message[] = [...contextMessages, ...promptMessages]
  if (sameCwdWriteCapableSibling) {
    initialMessages.push(
      createUserMessage({
        content: SAME_CWD_CHILD_NOTE,
      }),
    )
  }

  const agentReadFileState =
    override?.readFileState !== undefined
      ? cloneFileStateCache(override.readFileState)
      : forkContextMessages !== undefined
        ? cloneFileStateCache(toolUseContext.readFileState)
        : createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE)

  const [baseUserContext, baseSystemContext] = await Promise.all([
    override?.userContext ?? getUserContext(),
    override?.systemContext ??
      (getAgentContext()?.agentId
        ? getSystemContext()
        : runWithAgentContext({ agentId, agentType: 'subagent' }, () =>
            getSystemContext(),
          )),
  ])

  // densable Fl: omitClaudeMd drops user/project/local CLAUDE.md. Built-in and
  // policySettings agents drop the whole claudeMd blob. Custom/plugin agents
  // keep managed policy files (managedInstructionsOnly). Explicit
  // override.userContext is preserved. Main session agent never calls this.
  const { userContext: resolvedUserContext, managedInstructionsOnly } =
    agentDefinition.omitClaudeMd && !override?.userContext
      ? await omitClaudeMdUserContext(agentDefinition, baseUserContext)
      : { userContext: baseUserContext, managedInstructionsOnly: false }

  // Explore/Plan are read-only search agents — the parent-session-start
  // gitStatus (up to 40KB, explicitly labeled stale) is dead weight. If they
  // need git info they run `git status` themselves and get fresh data.
  // Saves ~1-3 Gtok/week fleet-wide.
  const { gitStatus: _omittedGitStatus, ...systemContextNoGit } =
    baseSystemContext
  const resolvedSystemContext =
    agentDefinition.agentType === 'Explore' ||
    agentDefinition.agentType === 'Plan'
      ? systemContextNoGit
      : baseSystemContext

  // #1476: agent definition > CLAUDE_CODE_SUBAGENT_EFFORT > inherit parent effort
  const resolvedSubagentEffort = resolveRunAgentEffort(
    agentDefinition,
    toolUseContext.permissionLayers,
  )

  // Override permission mode if agent defines one
  // However, don't override if parent is in bypassPermissions or acceptEdits mode - those should always take precedence
  // For async agents, also set shouldAvoidPermissionPrompts since they can't show UI
  // Live-read selectedAgent.permissionMode so local plan_approval can exit plan
  // mid-run (SendMessage stamps task.selectedAgent.permissionMode).
  const computeAgentAppState = () => {
    const state = toolUseContext.getAppState()
    let toolPermissionContext = state.toolPermissionContext

    const liveTask = state.tasks?.[agentId]
    const liveSelectedAgent =
      liveTask && typeof liveTask === 'object' && 'selectedAgent' in liveTask
        ? (liveTask as { selectedAgent?: AgentDefinition }).selectedAgent
        : undefined
    let agentPermissionMode =
      liveSelectedAgent?.permissionMode ?? agentDefinition.permissionMode

    // densable 2.1.223 / 2.1.289 Ol @194775600: agent definition bypassPermissions
    // must honor org disable policy, availability flag, and parent bypass mode.
    if (
      agentPermissionMode === 'bypassPermissions' &&
      (isBypassPermissionsModeDisabled() ||
        !state.toolPermissionContext.isBypassPermissionsModeAvailable ||
        (spawnMode !== 'bypassPermissions' &&
          state.toolPermissionContext.mode !== 'bypassPermissions'))
    ) {
      logForDebugging(
        `Subagent declared permissionMode: bypassPermissions but this session is not running in a contained no-internet environment (or bypass is policy-disabled); keeping parent mode '${state.toolPermissionContext.mode}'.`,
        { level: 'warn' },
      )
      agentPermissionMode = undefined
    }

    // densable Qlt @190121722 — confined eval child keeps parent mode.
    if (
      isEvalConfined() &&
      (agentPermissionMode === 'bypassPermissions' ||
        agentPermissionMode === 'acceptEdits' ||
        agentPermissionMode === 'auto')
    ) {
      logForDebugging(
        `Subagent declared permissionMode: ${agentPermissionMode} inside a confined evaluation run; keeping parent mode '${state.toolPermissionContext.mode}'.`,
        { level: 'warn' },
      )
      agentPermissionMode = undefined
    }

    // densable Lt @194777900: bubble cannot escalate out of plan or dontAsk.
    if (
      agentPermissionMode === 'bubble' &&
      (state.toolPermissionContext.mode === 'plan' ||
        state.toolPermissionContext.mode === 'dontAsk')
    ) {
      agentPermissionMode = state.toolPermissionContext.mode
    }

    // #199 SEA `Fbo`: Subagent definitions with permissionMode: 'auto' must
    // fall back to parent mode when auto mode is unavailable (disabled by
    // settings, circuit breaker, or unsupported model).
    if (agentPermissionMode === 'auto') {
      const autoUnavailableReason =
        getAutoModeUnavailableReason(resolvedAgentModel)
      if (autoUnavailableReason !== null) {
        logForDebugging(
          `Subagent definition's permissionMode would put it in auto mode, but auto mode is unavailable to this subagent (reason=${autoUnavailableReason}); keeping parent mode '${state.toolPermissionContext.mode}'.`,
          { level: 'warn' },
        )
        agentPermissionMode = undefined
      }
    }

    // Override permission mode if agent defines one (unless parent is bypassPermissions, acceptEdits, or auto)
    if (
      agentPermissionMode &&
      state.toolPermissionContext.mode !== 'bypassPermissions' &&
      state.toolPermissionContext.mode !== 'acceptEdits' &&
      !(
        feature('TRANSCRIPT_CLASSIFIER') &&
        state.toolPermissionContext.mode === 'auto'
      )
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        mode: agentPermissionMode,
      }
    }

    // Set flag to auto-deny prompts for agents that can't show UI
    // Use explicit canShowPermissionPrompts if provided, otherwise:
    //   - bubble mode: always show prompts (bubbles to parent terminal)
    //   - default: !isAsync (sync agents show prompts, async agents don't)
    const shouldAvoidPrompts =
      canShowPermissionPrompts !== undefined
        ? !canShowPermissionPrompts
        : agentPermissionMode === 'bubble'
          ? false
          : isAsync
    if (shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        shouldAvoidPermissionPrompts: true,
        avoidsPromptsByNature: true,
      }
    }

    // For background agents that can show prompts, await automated checks
    // (classifier, permission hooks) before showing the permission dialog.
    // Since these are background agents, waiting is fine — the user should
    // only be interrupted when automated checks can't resolve the permission.
    // This applies to bubble mode (always) and explicit canShowPermissionPrompts.
    if (isAsync && !shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        awaitAutomatedChecksBeforeDialog: true,
      }
    }

    // Scope tool permissions: when allowedTools is provided, use them as session rules.
    // IMPORTANT: Preserve cliArg rules (from SDK's --allowedTools) since those are
    // explicit permissions from the SDK consumer that should apply to all agents.
    // Only clear session-level rules from the parent to prevent unintended leakage.
    if (allowedTools !== undefined) {
      toolPermissionContext = {
        ...toolPermissionContext,
        alwaysAllowRules: {
          // Preserve SDK-level permissions from --allowedTools + MCP policy
          cliArg: state.toolPermissionContext.alwaysAllowRules.cliArg,
          ...(state.toolPermissionContext.alwaysAllowRules.mcpServerPolicy && {
            mcpServerPolicy:
              state.toolPermissionContext.alwaysAllowRules.mcpServerPolicy,
          }),
          // Use the provided allowedTools as session-level permissions
          session: [...allowedTools],
        },
      }
    }

    // Official 2.1.328 (`tDo`, `chunk@303112704.js @126922, @179687`):
    // project Artifact family disallowedTools into alwaysDenyRules.session.
    toolPermissionContext = applyAgentDisallowedToolsDenyRules(
      toolPermissionContext,
      agentDefinition,
    )

    // Official 2.1.328 (`chunk@303112704.js @126940`):
    // register worktreePath in additionalWorkingDirectories only when
    // `blockWritesOutsideWorkingDirectories` is not enabled.
    if (
      worktreePath &&
      !toolPermissionContext.blockWritesOutsideWorkingDirectories &&
      !toolPermissionContext.additionalWorkingDirectories.has(worktreePath)
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        additionalWorkingDirectories: new Map([
          ...toolPermissionContext.additionalWorkingDirectories,
          [worktreePath, { path: worktreePath, source: 'session' as const }],
        ]),
      }
    }

    // Override effort level if agent defines one or CLAUDE_CODE_SUBAGENT_EFFORT applies
    const sessionEffort =
      resolvedSubagentEffort !== undefined
        ? levelSessionEffort(resolvedSubagentEffort)
        : state.sessionEffort

    if (
      toolPermissionContext === state.toolPermissionContext &&
      sessionEffort === state.sessionEffort
    ) {
      return state
    }
    return {
      ...state,
      toolPermissionContext,
      sessionEffort,
    }
  }
  const agentGetAppState = () =>
    runInAgentCapturedSession(
      boundAgentSession,
      boundAgentSubconversation,
      computeAgentAppState,
    )

  // Official observer tool pool densable — ObserverReport only when this
  // run is an observer agent (querySource agent:observer:*).
  const isObserverAgent =
    typeof querySource === 'string' && querySource.startsWith('agent:observer:')
  const resolvedTools = useExactTools
    ? availableTools
    : resolveAgentTools(
        agentDefinition,
        webFetchReadmissionAllowed
          ? admitWebFetchTool(
              agentDefinition,
              availableTools,
              appState.toolPermissionContext,
              {
                depth: agentContextSpawnDepth(getAgentContext()),
                activeAgents:
                  toolUseContext.options.agentDefinitions.activeAgents,
              },
            )
          : availableTools,
        isAsync,
        false,
        isObserverAgent,
      ).resolvedTools

  const additionalWorkingDirectories = Array.from(
    appState.toolPermissionContext.additionalWorkingDirectories.keys(),
  )

  // Official ENABLE_APPEND_SUBAGENT_PROMPT: append CLI/SDK extra to non-fork
  // subagents (useExactTools fork children skip to preserve cache prefix).
  // Official 2.1.345 (#316): strip scheduled-task system prompt framing from
  // subagent system prompts (unless fork exact-prefix caching has no framing).
  const rawAgentSystemPrompt = override?.systemPrompt
    ? override.systemPrompt
    : asSystemPrompt(
        mergeAppendSubagentSystemPrompt({
          basePrompt: await getAgentSystemPrompt(
            agentDefinition,
            toolUseContext,
            resolvedAgentModel,
            additionalWorkingDirectories,
            resolvedTools,
          ),
          appendSubagentSystemPrompt:
            toolUseContext.options.appendSubagentSystemPrompt,
          useExactTools,
        }),
      )
  const hasScheduledEnv =
    isEnvTruthy(process.env.CLAUDE_CODE_SCHEDULED_RUN) ||
    Boolean(process.env.CCR_TRIGGER_SOURCE?.trim())
  const hasScheduledFraming = rawAgentSystemPrompt.some(seg =>
    SCHEDULED_TASK_SYSTEM_FRAMING_PATTERNS.some(
      pattern => seg.search(pattern) !== -1,
    ),
  )
  const agentSystemPrompt =
    hasScheduledFraming || (hasScheduledEnv && !useExactTools)
      ? asSystemPrompt(
          stripScheduledTaskSystemPromptFraming(rawAgentSystemPrompt),
        )
      : rawAgentSystemPrompt

  // Determine abortController:
  // - Override takes precedence
  // - Async agents get a new unlinked controller (runs independently)
  // - Sync agents share parent's controller
  const agentAbortController = override?.abortController
    ? override.abortController
    : isAsync
      ? new AbortController()
      : toolUseContext.abortController

  // Execute SubagentStart hooks and collect additional context
  const additionalContexts: string[] = []
  for await (const hookResult of executeSubagentStartHooks(
    agentId,
    agentDefinition.agentType,
    agentAbortController.signal,
  )) {
    initialMessages.push(
      ...subagentStartHookMessages(hookResult, agentDefinition.agentType),
    )
    if (
      hookResult.additionalContexts &&
      hookResult.additionalContexts.length > 0
    ) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }

  // Add SubagentStart hook context as a user message (consistent with SessionStart/UserPromptSubmit)
  if (additionalContexts.length > 0) {
    const contextMessage = createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'SubagentStart',
      toolUseID: randomUUID(),
      hookEvent: 'SubagentStart',
    })
    initialMessages.push(contextMessage)
  }

  // Register agent's frontmatter hooks (scoped to agent lifecycle)
  // Pass isAgent=true to convert Stop hooks to SubagentStop (since subagents trigger SubagentStop)
  // Same admin-trusted gate for frontmatter hooks: under ["hooks"] alone
  // (skills/agents not locked), user agents still load — block their
  // frontmatter-hook REGISTRATION here where source is known, rather than
  // blanket-blocking all session hooks at execution time (which would
  // also kill plugin agents' hooks).
  const hooksAllowedForThisAgent =
    !isRestrictedToPluginOnly('hooks') ||
    isSourceAdminTrusted(agentDefinition.source)
  // densable 2.1.218 #22: frontmatter hooks also require origin-folder trust
  // (mvo). Admin-trusted / userSettings / flagSettings pass; otherwise the
  // definition's baseDir (or cwd) must have hasTrustDialogAccepted.
  if (agentDefinition.hooks && hooksAllowedForThisAgent) {
    if (isAgentHooksOriginTrusted(agentDefinition)) {
      registerFrontmatterHooks(
        rootSetAppState,
        agentId,
        agentDefinition.hooks,
        `agent '${agentDefinition.agentType}'`,
        true, // isAgent - converts Stop to SubagentStop
      )
    } else {
      logAgentHooksOriginUntrusted(agentDefinition, 'subagent')
    }
  }

  // Preload skills from agent frontmatter (deduped, capped at 32)
  const MAX_PRELOADED_SKILLS = 32
  const uniqueSkills = [...new Set(agentDefinition.skills ?? [])]
  const skillsToPreload = uniqueSkills.slice(0, MAX_PRELOADED_SKILLS)
  if (uniqueSkills.length > MAX_PRELOADED_SKILLS) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Warning: the skills list has ${uniqueSkills.length} different names; only the first ${MAX_PRELOADED_SKILLS} are preloaded`,
      { level: 'warn' },
    )
  }
  if (skillsToPreload.length > 0) {
    const allSkills = await getSkillToolCommands(getProjectRoot())

    // Filter valid skills and warn about missing ones
    const validSkills: Array<{
      skillName: string
      skill: (typeof allSkills)[0] & { type: 'prompt' }
    }> = []

    for (const skillName of skillsToPreload) {
      // Resolve the skill name, trying multiple strategies:
      // 1. Exact match (hasCommand checks name, userFacingName, aliases)
      // 2. Fully-qualified with agent's plugin prefix (e.g., "my-skill" → "plugin:my-skill")
      // 3. Suffix match on ":skillName" for plugin-namespaced skills
      const resolvedName = resolveSkillName(
        skillName,
        allSkills,
        agentDefinition,
      )
      if (!resolvedName) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' specified in frontmatter was not found`,
          { level: 'warn' },
        )
        continue
      }

      const skill = getCommand(resolvedName, allSkills)
      if (skill.type !== 'prompt') {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is not a prompt-based skill`,
          { level: 'warn' },
        )
        continue
      }
      // densable kd — isEnabled + policyGate (gate absent → enabled).
      if (!isCommandEnabled(skill)) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is disabled by policy`,
          { level: 'warn' },
        )
        continue
      }
      // densable Z7 — account-synced skill while sync is off / denied.
      if (
        skill.loadedFrom === 'syncedSkills' &&
        refreshAccountSkillsSyncVeto()
      ) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is an account-synced skill and skills sync is currently disabled (turned off or denied by policy)`,
          { level: 'warn' },
        )
        continue
      }
      validSkills.push({ skillName, skill })
    }

    // Load all skill contents concurrently and add to initial messages
    const { formatSkillLoadingMetadata } = await import(
      'src/utils/processUserInput/processSlashCommand.js'
    )
    const loaded = await Promise.all(
      validSkills.map(async ({ skillName, skill }) => {
        // densable KVn + isSkillPreload + promptShellHandOff collector.
        const promptShellHandOff: Array<{ tool: string; command: string }> = []
        const content = await getSkillPromptBlocks(skill, '', {
          ...toolUseContext,
          promptShellHandOff,
          renderedCommand: {
            name: skill.name,
            source: skill.source,
            preloadedBy: {
              agentId,
              agentType: agentDefinition.agentType,
            },
          },
          skillInvokedBy: undefined,
          options: {
            ...toolUseContext.options,
            isSkillPreload: true,
            tools: resolvedTools,
          },
        })
        return { skillName, skill, content, promptShellHandOff }
      }),
    )
    for (const { skillName, skill, content, promptShellHandOff } of loaded) {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Preloaded skill '${skillName}'`,
      )
      if (skill.type === 'prompt') {
        logAgentSkillPreload(skill, agentId)
      }

      // Add command-message metadata so the UI shows which skill is loading
      const metadata = formatSkillLoadingMetadata(
        skillName,
        skill.progressMessage,
      )

      initialMessages.push(
        createUserMessage({
          content: [{ type: 'text', text: metadata }, ...content],
          isMeta: true,
          ...(promptShellHandOff.length > 0 && {
            promptShellHandOff: {
              agentId,
              commands: promptShellHandOff,
            },
          }),
        }),
      )
    }
  }

  // Initialize agent-specific MCP servers (additive to parent's servers)
  const {
    clients: mergedMcpClients,
    tools: agentMcpTools,
    cleanup: mcpCleanup,
  } = await initializeAgentMcpServers(
    agentDefinition,
    toolUseContext.options.mcpClients,
  )

  // Merge agent MCP tools with resolved agent tools, deduplicating by name.
  // resolvedTools is already deduplicated (see resolveAgentTools), so skip
  // the spread + merge overhead when there are no agent-specific MCP tools.
  let allTools =
    agentMcpTools.length > 0
      ? dedupeToolsByName([...resolvedTools, ...agentMcpTools])
      : resolvedTools

  // densable 2.1.224 #12: after skill preload + agent MCP merge, inject
  // deferred_tools_delta so mid-spawn deferred MCP tools are named to the
  // model before the first turn (iCr at attachments_subagent). Skip for
  // fork children (useExactTools / densable `T`) — parent context already
  // carries DTD and must keep the cache prefix.
  if (!useExactTools) {
    for (const att of getDeferredToolsDeltaAttachment(
      allTools,
      resolvedAgentModel,
      initialMessages,
      { callSite: 'attachments_subagent', querySource },
    )) {
      initialMessages.push(createAttachmentMessage(att))
    }
  }

  // densable Ut / bGo / mGo / gGo — SubagentHandback arm + reminder.
  // Ut = St && !forkExact && bt && !duplicate && fGo(parent) (parent auto + u7e).
  const handbackDuplicate = allTools.some(
    t => toolMatchesName(t, SUBAGENT_HANDBACK_TOOL_NAME) && t !== handbackTool,
  )
  const handbackArmed =
    handbackOptIn === true &&
    !useExactTools &&
    handbackTool !== undefined &&
    !handbackDuplicate &&
    isHandbackParentAuto(permissionMode)
  if (handbackArmed && !allTools.includes(handbackTool)) {
    allTools = [...allTools, handbackTool]
  }
  setHandbackSessionContract(agentId, handbackArmed)
  if (
    handbackOptIn === true &&
    (isSendMessageHandbackEnabled() ||
      (() => {
        try {
          const t = toolUseContext.getAppState().tasks[agentId]
          return isLocalAgentTask(t) && t.handbackContract === true
        } catch {
          return false
        }
      })())
  ) {
    try {
      const existing = toolUseContext.getAppState().tasks[agentId]
      const registeredRecipient = isLocalAgentTask(existing)
        ? existing.handbackRecipient
        : undefined
      const callerInbox = parentAgentId ?? getMainThreadAgentId()
      const mainId = getMainThreadAgentId()
      const fields = buildHandbackContractFields({
        contract: handbackArmed,
        registeredRecipient,
        callerInbox,
        resumerInbox: toolUseContext.agentId ?? mainId,
        inboxReadable: id =>
          isHandbackInboxReadable(
            id,
            taskId => {
              try {
                return toolUseContext.getAppState().tasks[taskId]
              } catch {
                return undefined
              }
            },
            mainId,
          ),
      })
      updateTaskState(agentId, rootSetAppState, t => {
        if (!isLocalAgentTask(t)) return t
        return { ...t, ...fields }
      })
    } catch {
      // task may not be registered yet in tests
    }
  }
  {
    const reminderOpen = `<system-reminder>\n${HANDBACK_REMINDER_LEAD}`
    const countermandOpen = `<system-reminder>\n${HANDBACK_COUNTERMAND_LEAD}`
    let last: 'reminder' | 'countermand' | undefined
    for (let i = initialMessages.length - 1; i >= 0; i--) {
      const m = initialMessages[i]
      if (!m || m.type !== 'user' || m.isMeta !== true) continue
      const content = m.message?.content
      const text = typeof content === 'string' ? content : undefined
      if (typeof text !== 'string') continue
      if (text.startsWith(reminderOpen)) {
        last = 'reminder'
        break
      }
      if (text.startsWith(countermandOpen)) {
        last = 'countermand'
        break
      }
    }
    if (handbackArmed && last !== 'reminder') {
      initialMessages.push(
        createUserMessage({
          content: wrapInSystemReminder(getHandbackReminderBody()),
          isMeta: true,
        }),
      )
    } else if (
      !handbackArmed &&
      handbackOptIn === true &&
      last === 'reminder'
    ) {
      initialMessages.push(
        createUserMessage({
          content: wrapInSystemReminder(getHandbackCountermandBody()),
          isMeta: true,
        }),
      )
    }
  }

  const parentMcpClientSet = new Set(toolUseContext.options.mcpClients)
  const agentMcpClients = mergedMcpClients.filter(
    client => !parentMcpClientSet.has(client),
  )

  // Build agent-specific options
  const agentOptions: ToolUseContext['options'] = {
    isNonInteractiveSession: useExactTools
      ? toolUseContext.options.isNonInteractiveSession
      : isAsync
        ? true
        : (toolUseContext.options.isNonInteractiveSession ?? false),
    appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
    // Propagate so nested Task-tool subagents also receive the append.
    appendSubagentSystemPrompt:
      toolUseContext.options.appendSubagentSystemPrompt,
    tools: allTools,
    ...(!useExactTools && {
      refreshTools: (() => {
        const refreshSubagentTools = createSubagentRefreshTools(
          allTools,
          () => toolUseContext.getAppState().mcp.tools,
          () =>
            toolUseContext.options.refreshTools?.() ??
            toolUseContext.options.tools,
          candidates =>
            resolveAgentTools(
              agentDefinition,
              candidates,
              isAsync,
              false,
              isObserverAgent,
            ).resolvedTools,
        )
        return () =>
          runInAgentCapturedSession(
            boundAgentSession,
            boundAgentSubconversation,
            refreshSubagentTools,
          )
      })(),
    }),
    commands: [],
    debug: toolUseContext.options.debug,
    verbose: toolUseContext.options.verbose,
    mainLoopModel: resolvedAgentModel,
    // For fork children (useExactTools), inherit thinking config to match the
    // parent's API request prefix for prompt cache hits. For regular
    // sub-agents, disable thinking to control output token costs.
    thinkingConfig: useExactTools
      ? toolUseContext.options.thinkingConfig
      : { type: 'disabled' as const },
    // densable 2.1.219 #6: nest forwardSubagentText into child agents so
    // depth-2+ AgentTool also reforward text when the flag is set.
    forwardSubagentText: toolUseContext.options.forwardSubagentText,
    mcpClients: mergedMcpClients,
    ...(toolUseContext.options.refreshMcpClients && {
      refreshMcpClients: () => {
        const latest = toolUseContext.options.refreshMcpClients!()
        return agentMcpClients.length > 0
          ? [...latest, ...agentMcpClients]
          : latest
      },
    }),
    mcpResources: toolUseContext.options.mcpResources,
    agentDefinitions: toolUseContext.options.agentDefinitions,
    // Fork children (useExactTools path) need querySource on context.options
    // for the recursive-fork guard at AgentTool.tsx call() — it checks
    // options.querySource === 'agent:builtin:fork'. This survives autocompact
    // (which rewrites messages, not context.options). Without this, the guard
    // reads undefined and only the message-scan fallback fires — which
    // autocompact defeats by replacing the fork-boilerplate message.
    ...(useExactTools && { querySource }),
    fallbackModel: toolUseContext.options.fallbackModel,
  }

  // densable MC @194778900 `le`: model + optional effort layer on subagent context
  const subagentPermissionLayers: HostPermissionLayer[] = [
    { kind: 'model', mainLoopModel: resolvedAgentModel },
    ...(resolvedSubagentEffort !== undefined
      ? [{ kind: 'effort' as const, effort: resolvedSubagentEffort }]
      : []),
  ]

  // Create subagent context using shared helper
  // - Sync agents share setAppState, setResponseLength, abortController with parent
  // - Async agents are fully isolated (but with explicit unlinked abortController)
  const agentToolUseContext = createSubagentContext(toolUseContext, {
    options: agentOptions,
    agentId,
    agentType: agentDefinition.agentType,
    // densable 2.1.217 #5 — pin isolation worktree onto ToolUseContext for hsr/VRu
    ...(worktreePath ? { agentWorktree: worktreePath } : {}),
    // Official: async agents are background; sync inherits parent background flag.
    isBackgroundAgent: isAsync || (toolUseContext.isBackgroundAgent ?? false),
    messages: initialMessages,
    readFileState: agentReadFileState,
    abortController: agentAbortController,
    getAppState: agentGetAppState,
    permissionLayers: subagentPermissionLayers,
    // Sync agents share these callbacks with parent
    shareSetAppState: !isAsync,
    shareSetResponseLength: true, // Both sync and async contribute to response metrics
    criticalSystemReminder_EXPERIMENTAL:
      agentDefinition.criticalSystemReminder_EXPERIMENTAL,
    contentReplacementState,
  })

  // Gold: if (override?.onRetryStatus) child.onRetryStatus = override.onRetryStatus;
  // else if (!Se() && Tn(g.taskRegistry.get(ge))) child.onRetryStatus = Cct(ge).setRetryStatus.
  // Official 2.1.326 #112: bind subagent retry status into the per-agent spinner
  // store so viewing a local_agent task surfaces API retry status.
  if (override?.setRetryStatus) {
    agentToolUseContext.setRetryStatus = override.setRetryStatus
  } else if (
    !getIsNonInteractiveSession() &&
    isLocalAgentTask(agentGetAppState().tasks?.[agentId])
  ) {
    agentToolUseContext.setRetryStatus = leftoverIhrBind(agentId).setRetryStatus
  }
  // #1592: propagate pickedEffortModel from override or parent context onto subagent context
  const resolvedPickedEffortModel =
    (override as { pickedEffortModel?: string } | undefined)
      ?.pickedEffortModel ??
    (toolUseContext as { pickedEffortModel?: string }).pickedEffortModel
  if (resolvedPickedEffortModel !== undefined) {
    ;(agentToolUseContext as { pickedEffortModel?: string }).pickedEffortModel =
      resolvedPickedEffortModel
  }

  // Preserve tool use results for subagents with viewable transcripts (in-process teammates)
  if (preserveToolUseResults) {
    agentToolUseContext.preserveToolUseResults = true
  }

  // Official 2.1.352 (#337): Propagate recent real user messages from the
  // parent conversation to the subagent context so auto mode's safety
  // classifier reads recent user intent on Bedrock, Vertex, Foundry, gateways,
  // and first-party (excluding read-only subagents limited to Read/Grep/Glob).
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { extractRecentUserMessagesForSubagentClassifier } =
      require('src/utils/permissions/yoloClassifier.js') as typeof import('src/utils/permissions/yoloClassifier.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    const parentSourceMessages =
      toolUseContext.parentRecentUserMessages &&
      toolUseContext.parentRecentUserMessages.length > 0
        ? toolUseContext.parentRecentUserMessages
        : toolUseContext.messages
    const recentParentUsers = extractRecentUserMessagesForSubagentClassifier(
      parentSourceMessages,
      agentOptions.tools.map(t => t.name),
    )
    if (recentParentUsers.length > 0) {
      agentToolUseContext.parentRecentUserMessages = recentParentUsers
    }
  } catch {
    // Best-effort parent user message propagation for subagent safety checks
  }

  // Expose cache-safe params for background summarization (prompt cache sharing)
  // and Official 2.1.345 (#8): record latest per-agentId cache-safe params so
  // function-hook `$.model.complete({ from: { agentId } })` works in live runs.
  const agentCacheSafeParams = {
    systemPrompt: agentSystemPrompt,
    userContext: resolvedUserContext,
    systemContext: resolvedSystemContext,
    toolUseContext: agentToolUseContext,
    forkContextMessages: initialMessages,
  }
  setAgentRequestCacheSafeParams(agentId, agentCacheSafeParams)
  if (onCacheSafeParams) {
    onCacheSafeParams(agentCacheSafeParams)
  }

  // Record initial messages before the query loop starts, plus the agentType
  // so resume can route correctly when subagent_type is omitted. Both writes
  // are fire-and-forget — persistence failure shouldn't block the agent.
  void recordSidechainTranscript(initialMessages, agentId).catch(_err =>
    logForDebugging(`Failed to record sidechain transcript: ${_err}`),
  )
  // densable vp_/H4d spawn identity (changelog #7) + 2.1.327 (#522):
  // {agentType, isFork when fork+built-in, worktree*, cwd, spawnMode,
  //  description, name, toolUseId, parentAgentId, spawnDepth, model, …}
  // H4d merge preserves $Ns observer keys when omitted.
  // #522: when launched without an explicit model on a fresh non-fork run,
  // persist the resolved model so resuming stays on the model it started on
  // even after the main session switches models via `/model`.
  const isForkSubagent =
    agentDefinition.agentType === FORK_SUBAGENT_TYPE &&
    isBuiltInAgent(agentDefinition)
  const persistedModel = resolvePersistedAgentModel({
    explicitModel: model,
    resolvedAgentModel,
    isResume: isResume === true,
    isFork: isForkSubagent,
  })
  void writeAgentMetadata(agentId, {
    agentType: agentDefinition.agentType,
    ...(isForkSubagent && { isFork: true as const }),
    ...(worktreePath && { worktreePath }),
    ...(worktreePath && worktreeBranch && { worktreeBranch }),
    ...(cwd && { cwd }),
    ...(spawnMode && { spawnMode }),
    ...(description && { description }),
    // densable E8/T1e: ...H&&{name:H}
    ...(name && { name }),
    ...(toolUseId && { toolUseId }),
    ...(parentAgentId && { parentAgentId }),
    ...(spawnDepth !== undefined && { spawnDepth }),
    ...(persistedModel && { model: persistedModel }),
    ...(agentDefinition.permissionMode && {
      permissionMode: agentDefinition.permissionMode,
    }),
    ...(taskKind && { taskKind }),
    ...(teamName && { teamName }),
    ...(color && { color }),
    ...(planModeRequired !== undefined && { planModeRequired }),
    ...(customAgentType && { customAgentType }),
    ...(forkedSkillName && { forkedSkillName }),
  }).catch(_err => logForDebugging(`Failed to write agent metadata: ${_err}`))

  // Track the last recorded message UUID for parent chain continuity.
  // Official 2.1.328 runAgent (@303263876): `qn.findLast(mb)?.uuid ?? ts` —
  // must skip non-loggable attachments (e.g. deferred_tools_delta) so the first
  // assistant message chains onto the persisted initial user prompt instead of
  // a dropped attachment UUID.
  let lastRecordedUuid: UUID | null =
    initialMessages.findLast(isLoggableMessage)?.uuid ?? null

  // Create Langfuse sub-agent trace (no-op if not configured).
  // Sub-agent trace shares the same sessionId as the parent, so Langfuse
  // groups them under the same Session view.
  const subTrace = isLangfuseEnabled()
    ? createSubagentTrace({
        sessionId: getSessionId(),
        agentType: agentDefinition.agentType,
        agentId,
        model: resolvedAgentModel,
        provider: getAPIProvider(),
        input: initialMessages,
      })
    : null

  // Attach sub-agent trace to toolUseContext so query() reuses it
  if (subTrace) {
    agentToolUseContext.langfuseTrace = subTrace
  }

  // densable runAgent `eo` — true only when the query loop finishes.
  // An abort/throw leaves it false so finally still fires SubagentStop.
  let queryCompleted = false
  let queryError: unknown
  const settingsHooksOff =
    (toolUseContext.options as { settingsHooksOff?: boolean } | undefined)
      ?.settingsHooksOff === true
  const initialPromptText = settingsHooksOff
    ? ''
    : promptMessages
        .map(m =>
          m.type === 'user' && typeof m.message?.content === 'string'
            ? m.message.content
            : '',
        )
        .filter(Boolean)
        .join('\n')
  const turnHookTracker = createSubagentTurnHookTracker({
    text: initialPromptText,
    agentId,
    signal: agentAbortController.signal,
    hookOrigin: (
      toolUseContext as {
        hookOrigin?: import('src/utils/plugins/functionHooksModules.js').HookOriginEntry[]
      }
    ).hookOrigin,
  })
  // Official `chunk@303112704.js @151785`: throttled stream token estimator so
  // footer progress ticks live while a subagent streams long responses.
  let pendingStreamTokens = 0
  let lastStreamEstimateEmitAt = 0
  const STREAM_TOKEN_ESTIMATE_THROTTLE_MS = 250
  const flushStreamTokenEstimate = (force: boolean): void => {
    if (!onStreamTokenEstimate) return
    const now = Date.now()
    if (
      !force &&
      now - lastStreamEstimateEmitAt < STREAM_TOKEN_ESTIMATE_THROTTLE_MS
    ) {
      return
    }
    const wholeTokens = Math.floor(pendingStreamTokens)
    if (wholeTokens <= 0) return
    pendingStreamTokens -= wholeTokens
    lastStreamEstimateEmitAt = now
    try {
      onStreamTokenEstimate({
        type: 'tokens',
        estimatedTokensDelta: wholeTokens,
      })
    } catch {
      // Never abort subagent stream due to progress listener error
    }
  }

  try {
    for await (const message of query({
      messages: initialMessages,
      systemPrompt: agentSystemPrompt,
      userContext: resolvedUserContext,
      systemContext: resolvedSystemContext,
      canUseTool,
      toolUseContext: agentToolUseContext,
      querySource,
      maxTurns: maxTurns ?? agentDefinition.maxTurns,
      fallbackModel: firstFallbackModel(toolUseContext.options.fallbackModel),
      agentCacheTtlOverride: agentDefinition.cacheTtl,
      ...(managedInstructionsOnly && { managedInstructionsOnly: true }),
      ...(handbackArmed ? { requiresHandback: true } : {}),
    })) {
      onQueryProgress?.()
      // densable Phn/Ohr — query yields spinner_mode; inProcessRunner Phn.setMode
      // consumes it. Do not drop through the recordable filter.
      if (isRunAgentSpinnerMode(message)) {
        yield message
        continue
      }
      if (
        (message.type === 'attachment' &&
          message.attachment !== null &&
          typeof message.attachment === 'object' &&
          'hookEvent' in message.attachment &&
          message.attachment.hookEvent === 'SubagentStop') ||
        (message.type === 'progress' &&
          message.data !== null &&
          typeof message.data === 'object' &&
          'type' in message.data &&
          message.data.type === 'hook_progress' &&
          'hookEvent' in message.data &&
          message.data.hookEvent === 'SubagentStop')
      ) {
        queryCompleted = true
      }
      // Forward subagent API request starts to parent's metrics display
      // so TTFT/OTPS update during subagent execution, and feed live streamed
      // token estimates into `onStreamTokenEstimate`.
      if (message.type === 'stream_event') {
        const event = message.event
        const ttftMs = message.ttftMs
        if (event !== null && typeof event === 'object' && 'type' in event) {
          if (onStreamTokenEstimate) {
            if (event.type === 'message_start') {
              pendingStreamTokens = 0
              lastStreamEstimateEmitAt = 0
              try {
                onStreamTokenEstimate({ type: 'response_start' })
              } catch {
                // ignore
              }
            } else if (
              event.type === 'content_block_delta' &&
              'delta' in event &&
              event.delta !== null &&
              typeof event.delta === 'object'
            ) {
              const delta = event.delta as {
                type?: string
                text?: string
                thinking?: string
                partial_json?: string
                signature?: string
              }
              const chars =
                typeof delta.text === 'string'
                  ? delta.text.length
                  : typeof delta.thinking === 'string'
                    ? delta.thinking.length
                    : typeof delta.partial_json === 'string'
                      ? delta.partial_json.length
                      : typeof delta.signature === 'string'
                        ? delta.signature.length
                        : 0
              if (chars > 0) {
                pendingStreamTokens += chars / 4
                flushStreamTokenEstimate(false)
              }
            } else if (event.type === 'message_stop') {
              flushStreamTokenEstimate(true)
            }
          }
          if (event.type === 'message_start' && typeof ttftMs === 'number') {
            toolUseContext.pushApiMetricsEntry?.(ttftMs)
            continue
          }
        }
      }

      // Yield attachment messages (e.g., structured_output) without recording them
      if (message.type === 'attachment') {
        // Handle max turns reached signal from query.ts
        const attachment = message.attachment as {
          type?: string
          maxTurns?: number
          turnCount?: number
        }
        if (attachment.type === 'max_turns_reached') {
          // densable 2.1.246 #54 runAgent @214524275:
          // always debug-log; event+yield only if `!at.signal.aborted`; always break.
          const maxTurnsAtt = {
            type: 'max_turns_reached' as const,
            maxTurns: attachment.maxTurns ?? 0,
            turnCount: attachment.turnCount ?? 0,
          }
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Reached max turns limit (${maxTurnsAtt.maxTurns})`,
          )
          if (!agentAbortController.signal.aborted) {
            logEvent('tengu_agent_max_turns_reached', {
              query_source:
                querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              is_built_in_agent: isBuiltInAgent(agentDefinition),
              max_turns: maxTurnsAtt.maxTurns,
              turn_count: maxTurnsAtt.turnCount,
              is_async: isAsync,
            })
            yield message as Message
          }
          break
        }
        yield message as Message
        continue
      }

      if (isRecordableMessage(message)) {
        // Record only the new message with correct parent (O(1) per message)
        await recordSidechainTranscript(
          [message],
          agentId,
          lastRecordedUuid,
        ).catch(err =>
          logForDebugging(`Failed to record sidechain transcript: ${err}`),
        )
        if (message.type !== 'progress') {
          if (isLoggableMessage(message)) {
            lastRecordedUuid = message.uuid
          }
          turnHookTracker.saw(message)
        }

        // densable 2.1.219 #6 — async bg agents write stream-json frames via
        // Yud() (process-global stdout writer). Sync agents use parent onProgress.
        //   if (isAsync && toolUseId) {
        //     writer = Yud()
        //     if writer && (assistant|user): createProgress → sKe → write
        //     else if writer && agent_progress && forwardSubagentText: sKe → write
        //   }
        if (isAsync && toolUseId) {
          const writer = getStreamJsonStdoutWriter()
          if (writer) {
            const forwardSubagentText =
              toolUseContext.options.forwardSubagentText === true
            if (message.type === 'assistant' || message.type === 'user') {
              for (const normalized of normalizeMessages([message])) {
                const progressMsg = createProgressMessage({
                  toolUseID: `agent_${agentId}`,
                  parentToolUseID: toolUseId,
                  data: {
                    message: normalized,
                    type: 'agent_progress' as const,
                    prompt: '',
                    agentId,
                    agentType: agentDefinition.agentType,
                    resolvedModel: resolvedAgentModel,
                    ...(description ? { description } : {}),
                  },
                })
                for (const sdkMsg of normalizeMessage(progressMsg)) {
                  void writer
                    .write(sdkMsg as StdoutMessage)
                    .catch(err =>
                      logForDebugging(
                        `bg-subagent progress write failed: ${err}`,
                        { level: 'warn' },
                      ),
                    )
                }
              }
            } else if (
              message.type === 'progress' &&
              (message.data as { type?: string })?.type === 'agent_progress' &&
              forwardSubagentText
            ) {
              for (const sdkMsg of normalizeMessage(message)) {
                void writer
                  .write(sdkMsg as StdoutMessage)
                  .catch(err =>
                    logForDebugging(
                      `bg-subagent nested progress write failed: ${err}`,
                      { level: 'warn' },
                    ),
                  )
              }
            }
          }
        }

        yield message
      }
    }

    if (agentAbortController.signal.aborted) {
      throw new AbortError()
    }

    queryCompleted = true

    // Run callback if provided (only built-in agents have callbacks)
    if (isBuiltInAgent(agentDefinition) && agentDefinition.callback) {
      agentDefinition.callback()
    }
  } catch (err) {
    queryError = err
    throw err
  } finally {
    // Official `chunk@303112704.js @158164-160150`: evaluate keepalive gating
    // safely first, then run EVERY cleanup stage in an isolated `try/catch`
    // so a failure in one stage (e.g. `mcpCleanup()`) never skips downstream
    // teardown stages (REPL VM, hooks, cache tracking, todos, shells, monitors).
    let allTasks: Record<string, import('src/tasks/types.js').TaskState> = {}
    let liveAgentTask: import('src/tasks/types.js').TaskState | undefined
    let keepaliveGated = false
    try {
      allTasks =
        toolUseContext.taskRegistry?.all() ??
        toolUseContext.getAppState().tasks ??
        {}
      liveAgentTask = allTasks[agentId]
      const hasKeepaliveReasons =
        isLocalAgentTask(liveAgentTask) &&
        (liveAgentTask.keepaliveReasons?.size ?? 0) > 0
      const hasRunningOwnedBackgroundTasks = Object.values(allTasks).some(
        task => {
          const isBackgroundBash =
            task.type === 'local_bash' && Boolean(task.isBackgrounded)
          return (
            task.status === 'running' &&
            (isBackgroundBash ||
              task.type === 'monitor_mcp' ||
              task.type === 'monitor_ws') &&
            'agentId' in task &&
            task.agentId === agentId
          )
        },
      )
      const waitForOwnSubagents = shouldSubagentWaitForOwnSubagents({
        isNonInteractive: getIsNonInteractiveSession(),
      })
      const hasRunningOwnedSubagents =
        waitForOwnSubagents &&
        Object.values(allTasks).some(
          task =>
            isLocalAgentTask(task) &&
            task.status === 'running' &&
            (task.ownerAgentId === agentId || task.parentAgentId === agentId),
        )
      keepaliveGated = Boolean(
        isAsync &&
          queryCompleted &&
          !agentAbortController.signal.aborted &&
          (hasKeepaliveReasons ||
            hasRunningOwnedBackgroundTasks ||
            hasRunningOwnedSubagents),
      )
    } catch (err) {
      logForDebugging(
        `[runAgent cleanup] keepalive check failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    const cleanupStages: Array<{
      name: string
      keepaliveGated?: boolean
      run: () => void | Promise<void>
    }> = [
      {
        name: 'turnHookTracker',
        run: () => {
          turnHookTracker.ended({
            isAborted:
              agentAbortController.signal.aborted ||
              (!queryCompleted && queryError === undefined),
            hasFailed: queryError !== undefined,
          })
        },
      },
      {
        name: 'flushSubagentBlockedAutoModeOffers',
        run: () => {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { flushSubagentBlockedAutoModeOffers } =
            require('src/utils/permissions/blockedActionOffer.js') as typeof import('src/utils/permissions/blockedActionOffer.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          flushSubagentBlockedAutoModeOffers(agentId)
        },
      },
      {
        name: 'replContext',
        keepaliveGated: true,
        run: () => {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { endSubagentRepl } =
            require('src/services/codeMode/executor.js') as typeof import('src/services/codeMode/executor.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          endSubagentRepl(agentId)
        },
      },
      {
        name: 'SubagentStop',
        run: async () => {
          if (!queryCompleted) {
            try {
              for await (const _hookResult of executeStopHooks(
                undefined,
                undefined,
                5000,
                false,
                agentId,
                agentToolUseContext,
                undefined,
                agentDefinition.agentType,
              )) {
                // drain; do not yield into the aborted parent stream
              }
            } catch (err) {
              logForDebugging(
                `[runAgent] SubagentStop on interrupted query failed: ${err}`,
              )
            }
          }
        },
      },
      {
        name: 'handbackDelivery',
        run: () => {
          /* eslint-disable @typescript-eslint/no-require-imports */
          const { clearHandbackDelivery } =
            require('src/utils/subagentHandback.js') as typeof import('src/utils/subagentHandback.js')
          const { hasHandbackWaitKids, hasLiveAgentKeepaliveChildren } =
            require('src/utils/task/framework.js') as typeof import('src/utils/task/framework.js')
          const { createTaskRegistry } =
            require('src/utils/taskRegistry.js') as typeof import('src/utils/taskRegistry.js')
          /* eslint-enable @typescript-eslint/no-require-imports */
          const registry =
            toolUseContext.taskRegistry ??
            createTaskRegistry(toolUseContext.getAppState, rootSetAppState)
          if (
            !hasLiveAgentKeepaliveChildren(agentId, registry) &&
            !hasHandbackWaitKids(agentId, registry)
          ) {
            clearHandbackDelivery(agentId)
          }
        },
      },
      {
        name: 'langfuseTrace',
        run: () => {
          endTrace(subTrace)
        },
      },
      {
        name: 'mcp',
        run: async () => {
          await mcpCleanup()
        },
      },
      {
        name: 'sessionHooks',
        run: () => {
          if (agentDefinition.hooks) {
            clearSessionHooks(rootSetAppState, agentId)
          }
        },
      },
      {
        name: 'promptCacheTracking',
        run: () => {
          if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
            cleanupAgentTracking(agentId)
          }
        },
      },
      {
        name: 'propagateNestedMemory',
        run: () => {
          propagateNestedMemoryFromChild({
            parent: toolUseContext,
            childLoadedNestedMemoryPaths:
              agentToolUseContext.loadedNestedMemoryPaths,
            worktreePath,
          })
        },
      },
      {
        name: 'readFileState',
        run: () => {
          agentToolUseContext.readFileState.clear()
        },
      },
      {
        name: 'initialMessages',
        run: () => {
          initialMessages.length = 0
        },
      },
      {
        name: 'perfetto',
        run: () => {
          unregisterPerfettoAgent(agentId)
        },
      },
      {
        name: 'transcriptSubdir',
        run: () => {
          clearAgentTranscriptSubdir(agentId)
        },
      },
      {
        name: 'todos',
        run: () => {
          rootSetAppState(prev => {
            if (!(agentId in prev.todos)) return prev
            const { [agentId]: _removed, ...todos } = prev.todos
            return { ...prev, todos }
          })
        },
      },
      {
        name: 'permissionWaits',
        run: () => {
          clearAgentPermissionWaitsForAgent(agentId)
        },
      },
      {
        name: 'keepaliveFirstIdle',
        run: () => {
          if (!keepaliveGated || !isLocalAgentTask(liveAgentTask)) return
          const parentTask = liveAgentTask.parentAgentId
            ? allTasks[liveAgentTask.parentAgentId]
            : undefined
          const inheritedFirstIdle =
            isLocalAgentTask(parentTask) &&
            parentTask.backgroundWaitFirstIdle != null
              ? parentTask.backgroundWaitFirstIdle
              : (liveAgentTask.backgroundWaitFirstIdle ?? null)
          const sharedFirstIdle = advanceSharedPrintBgWaitFirstIdle({
            firstIdleAt: inheritedFirstIdle,
            hasRunningBgTasks: true,
            now: Date.now(),
          })
          if (sharedFirstIdle !== null) {
            updateTaskState<
              import('src/tasks/LocalAgentTask/LocalAgentTask.js').LocalAgentTaskState
            >(agentId, rootSetAppState, t =>
              t.backgroundWaitFirstIdle === sharedFirstIdle
                ? t
                : { ...t, backgroundWaitFirstIdle: sharedFirstIdle },
            )
            for (const task of Object.values(allTasks)) {
              if (
                isLocalAgentTask(task) &&
                task.status === 'running' &&
                (task.ownerAgentId === agentId ||
                  task.parentAgentId === agentId) &&
                task.backgroundWaitFirstIdle !== sharedFirstIdle
              ) {
                updateTaskState<
                  import('src/tasks/LocalAgentTask/LocalAgentTask.js').LocalAgentTaskState
                >(task.id, rootSetAppState, t => ({
                  ...t,
                  backgroundWaitFirstIdle: sharedFirstIdle,
                }))
              }
            }
          }
        },
      },
      {
        name: 'nonShellMonitors',
        keepaliveGated: true,
        run: () => {
          /* eslint-disable @typescript-eslint/no-require-imports */
          if (feature('MONITOR_TOOL')) {
            const mcpMod =
              require('src/tasks/MonitorMcpTask/MonitorMcpTask.js') as typeof import('src/tasks/MonitorMcpTask/MonitorMcpTask.js')
            mcpMod.killMonitorMcpTasksForAgent(
              agentId,
              toolUseContext.getAppState,
              rootSetAppState,
            )
            const wsMod =
              require('src/tasks/MonitorWsTask/MonitorWsTask.js') as typeof import('src/tasks/MonitorWsTask/MonitorWsTask.js')
            const { createTaskRegistry } =
              require('src/utils/taskRegistry.js') as typeof import('src/utils/taskRegistry.js')
            wsMod.killMonitorWsTasksForAgent(
              agentId,
              toolUseContext.taskRegistry ??
                createTaskRegistry(toolUseContext.getAppState, rootSetAppState),
            )
          }
          /* eslint-enable @typescript-eslint/no-require-imports */
        },
      },
      {
        name: 'shellTasks',
        keepaliveGated: true,
        run: () => {
          try {
            if (!agentAbortController.signal.aborted) {
              /* eslint-disable @typescript-eslint/no-require-imports */
              const { rewireOrphanedOwnerNotifications } =
                require('src/tasks/LocalAgentTask/LocalAgentTask.js') as typeof import('src/tasks/LocalAgentTask/LocalAgentTask.js')
              const { createTaskRegistry } =
                require('src/utils/taskRegistry.js') as typeof import('src/utils/taskRegistry.js')
              /* eslint-enable @typescript-eslint/no-require-imports */
              rewireOrphanedOwnerNotifications(
                agentId,
                toolUseContext.taskRegistry ??
                  createTaskRegistry(
                    toolUseContext.getAppState,
                    rootSetAppState,
                  ),
              )
            }
          } finally {
            killShellTasksForAgent(
              agentId,
              toolUseContext.getAppState,
              rootSetAppState,
            )
          }
        },
      },
    ]

    for (const stage of cleanupStages) {
      if (keepaliveGated && stage.keepaliveGated) continue
      try {
        await stage.run()
      } catch (err) {
        logForDebugging(
          `[runAgent cleanup] stage '${stage.name}' failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }
}

/**
 * Filters out assistant messages with incomplete tool calls (tool uses without results).
 * This prevents API errors when sending messages with orphaned tool calls.
 */
export function filterIncompleteToolCalls(messages: Message[]): Message[] {
  // Build a set of tool use IDs that have results
  const toolUseIdsWithResults = new Set<string>()

  for (const message of messages) {
    if (message?.type === 'user') {
      const userMessage = message as UserMessage
      const content = userMessage.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolUseIdsWithResults.add(block.tool_use_id)
          }
        }
      }
    }
  }

  // Filter out assistant messages that contain tool calls without results
  return messages.filter(message => {
    if (message?.type === 'assistant') {
      const assistantMessage = message as AssistantMessage
      const content = assistantMessage.message.content
      if (Array.isArray(content)) {
        // Check if this assistant message has any tool uses without results
        const hasIncompleteToolCall = content.some(
          block =>
            block.type === 'tool_use' &&
            block.id &&
            !toolUseIdsWithResults.has(block.id),
        )
        // Exclude messages with incomplete tool calls
        return !hasIncompleteToolCall
      }
    }
    // Keep all non-assistant messages and assistant messages without tool calls
    return true
  })
}

async function getAgentSystemPrompt(
  agentDefinition: AgentDefinition,
  toolUseContext: Pick<ToolUseContext, 'options'>,
  resolvedAgentModel: string,
  additionalWorkingDirectories: string[],
  resolvedTools: readonly Tool[],
): Promise<string[]> {
  const enabledToolNames = new Set(resolvedTools.map(t => t.name))
  try {
    const agentPrompt = agentDefinition.getSystemPrompt({ toolUseContext })
    const prompts = [agentPrompt]

    return await enhanceSystemPromptWithEnvDetails(
      prompts,
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  } catch (_error) {
    return enhanceSystemPromptWithEnvDetails(
      [DEFAULT_AGENT_PROMPT],
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  }
}

const SCHEDULED_TASK_SYSTEM_FRAMING_PATTERNS = [
  /\[SCHEDULED TASK - AUTOMATED FIRING OF A CONFIGURED PROMPT\][\s\S]*?(?:\n\n|$)/gi,
  /<scheduled-task\b[^>]*>[\s\S]*?<\/scheduled-task>/gi,
  /^.*(?:CLAUDE_CODE_SCHEDULED_RUN|CCR_TRIGGER_SOURCE).*$\n?/gim,
  /^.*(?:This session was started by a scheduled task|scheduled task on this account, delivered by the scheduler).*$\n?/gim,
]

/**
 * Official 2.1.345 (#316): exclude/strip scheduled-task system prompt framing
 * (`CLAUDE_CODE_SCHEDULED_RUN`, `CCR_TRIGGER_SOURCE`, scheduled-task system
 * directives) when spawning subagents so delegated workers receive only their
 * own task instructions.
 */
export function stripScheduledTaskSystemPromptFraming(
  segments: readonly string[],
): string[] {
  const out: string[] = []
  for (const segment of segments) {
    let cleaned = segment
    for (const pattern of SCHEDULED_TASK_SYSTEM_FRAMING_PATTERNS) {
      cleaned = cleaned.replace(pattern, '')
    }
    cleaned = cleaned.trim()
    if (cleaned.length > 0) {
      out.push(cleaned)
    }
  }
  return out
}

/**
 * Resolve a skill name from agent frontmatter to a registered command name.
 *
 * Plugin skills are registered with namespaced names (e.g., "my-plugin:my-skill")
 * but agents reference them with bare names (e.g., "my-skill"). This function
 * tries multiple resolution strategies:
 *
 * 1. Exact match via hasCommand (name, userFacingName, aliases)
 * 2. Prefix with agent's plugin name (e.g., "my-skill" → "my-plugin:my-skill")
 * 3. Suffix match — find any command whose name ends with ":skillName"
 */
function resolveSkillName(
  skillName: string,
  allSkills: Command[],
  agentDefinition: AgentDefinition,
): string | null {
  // 1. Direct match
  if (hasCommand(skillName, allSkills)) {
    return skillName
  }

  // 2. Try prefixing with the agent's plugin name
  // Plugin agents have agentType like "pluginName:agentName"
  const pluginPrefix = agentDefinition.agentType.split(':')[0]
  if (pluginPrefix) {
    const qualifiedName = `${pluginPrefix}:${skillName}`
    if (hasCommand(qualifiedName, allSkills)) {
      return qualifiedName
    }
  }

  // 3. Suffix match — find a skill whose name ends with ":skillName"
  const suffix = `:${skillName}`
  const match = allSkills.find(cmd => cmd.name.endsWith(suffix))
  if (match) {
    return match.name
  }

  return null
}
