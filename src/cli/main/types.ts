import type { Root } from '@anthropic/ink'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Command } from '../../commands.js'
import type { StatsStore } from '../../context/stats.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { Tool } from '../../Tool.js'
import type { Message as MessageType } from '../../types/message.js'
import type { parseCliEffortArg } from '../../utils/effort.js'
import type { FpsMetrics } from '../../utils/fpsTracker.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import type { CloudCliOptions, parseCloudLaunch } from '../cloudSession.js'
import type { loadCoordinatorModeModule } from '../mainBootstrap.js'

export type ParsedCloudLaunch = Extract<
  Awaited<ReturnType<typeof parseCloudLaunch>>,
  { ok: true }
>['value']

export type PendingAssistantChat = {
  sessionId?: string
  discover: boolean
}

export type PendingSSH = {
  host: string | undefined
  cwd: string | undefined
  permissionMode: string | undefined
  dangerouslySkipPermissions: boolean
  /** --local: spawn the child CLI directly, skip ssh/probe/deploy. e2e test mode. */
  local: boolean
  /** Extra CLI args to forward to the remote CLI on initial spawn (--resume, -c). */
  extraCliArgs: string[]
  remoteBin: string | undefined
}

export type RootCliOptions = CloudCliOptions & {
  debug?: boolean
  debugToStderr?: boolean
  debugFile?: boolean
  verbose?: boolean
  print?: boolean
  bare?: boolean
  safeMode?: boolean
  init?: boolean
  initOnly?: boolean
  maintenance?: boolean
  outputFormat?: 'text' | 'json' | 'stream-json'
  jsonSchema?: string
  includeHookEvents?: boolean
  includePartialMessages?: boolean
  forwardSubagentText?: boolean
  sessionMirror?: boolean
  awaitClaim?: boolean
  inputFormat?: 'text' | 'stream-json'
  awaitInitialize?: boolean
  mcpDebug?: boolean
  dangerouslySkipPermissions?: boolean
  allowDangerouslySkipPermissions?: boolean
  thinking?: 'enabled' | 'adaptive' | 'disabled'
  thinkingDisplay?: string
  maxThinkingTokens?: number
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: number
  replayUserMessages?: boolean
  promptSuggestions?: boolean
  enableAuthStatus?: boolean
  allowedTools?: string[]
  tools?: string[]
  restricted?: boolean
  disallowedTools?: string[]
  mcpConfig?: string[]
  permissionPromptTool?: string
  permissionPrompts?: 'host' | 'none'
  systemPrompt?: string
  systemPromptFile?: string
  appendSystemPrompt?: string
  appendSystemPromptFile?: string
  systemPromptSnapshot?: boolean
  appendSubagentSystemPrompt?: string
  appendSubagentSystemPromptFile?: string
  planModeInstructions?: string
  permissionMode?: string
  inheritPermissionMode?: string
  excludeDynamicSystemPromptSections?: boolean
  continue?: boolean
  resume?: string | boolean
  forkSession?: boolean
  allowAccountSwitch?: boolean
  watchArtifact?: string
  watchArtifactNoAutoreact?: string
  replyOnResume?: boolean
  prefill?: string
  deepLinkOrigin?: boolean
  deepLinkRepo?: string
  deepLinkLastFetch?: number
  prefillB64?: string
  deepLinkCwdB64?: string
  fromPr?: string | boolean
  sessionPersistence?: boolean
  resumeSessionAt?: string
  resumeDropsTurn?: string
  rewindFiles?: string
  model?: string
  launchModelRequest?: string
  includeUnsupportedModels?: boolean
  effort?: ReturnType<typeof parseCliEffortArg>['level']
  fastMode?: 'on' | 'off'
  agent?: string
  betas?: string[]
  fallbackModel?: string
  workload?: string
  settings?: string
  clientDataUrl?: string
  allowOtherModels?: boolean
  managedSettings?: string
  managedSettingsInInitialize?: boolean
  hostAuthIsOrgSignIn?: boolean
  addDir?: string[]
  projectConfigRoot?: string
  ide?: boolean
  strictMcpConfig?: boolean
  sessionId?: string
  name?: string
  agents?: string
  settingSources?: string
  ignorePersistedTrust?: boolean
  pluginDir?: string[]
  pluginDirNoMcp?: string[]
  pluginUrl?: string[]
  disableSlashCommands?: boolean
  chrome?: boolean
  file?: string[]
  worktree?: boolean | string
  tmux?: boolean
  advisor?: string
  autocompact?: 'auto' | number
  tasks?: boolean | string
  agentTeams?: boolean
  enableAutoMode?: boolean
  proactivity?: 'ask' | 'default' | 'proactive'
  agentsViewIfAllowed?: boolean
  bg?: boolean
  background?: boolean
  proactive?: boolean
  messagingSocketPath?: string
  brief?: boolean
  assistant?: boolean
  axScreenReader?: boolean
  channels?: string[]
  dangerouslyLoadDevelopmentChannels?: string[]
  agentId?: string
  agentName?: string
  teamName?: string
  agentColor?: string
  planModeRequired?: boolean
  parentSessionId?: string
  leadVerifyKey?: string
  teammateMode?: string
  agentType?: string
  sdkUrl?: string
  runnerDeclares?: string
  holdRepositoryWhileParked?: boolean
  sessionBeganAsCopy?: string
  initializeFields?: string[]
  teleport?: string | true
  desktop?: boolean
  remoteControl?: string | true
  rc?: string | true
  remoteControlSessionNamePrefix?: string
  hardFail?: boolean
  [key: string]: unknown
}

export type StartupNotification = {
  key: string
  text: string
  color?: 'warning'
  priority: 'high' | 'medium'
}

export type InteractiveRenderHandles = {
  root: Root
  getFpsMetrics: () => FpsMetrics | undefined
  stats: StatsStore
}

export type MainSessionConfig = {
  debug: boolean
  commands: Command[]
  initialTools: Tool[]
  mcpClients: MCPServerConnection[]
  autoConnectIdeFlag: boolean
  mainThreadAgentDefinition: AgentDefinition | undefined
  disableSlashCommands: boolean
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>
  strictMcpConfig: boolean
  systemPrompt: string | undefined
  appendSystemPrompt: string | undefined
  appendSubagentSystemPrompt: string | undefined
  taskListId: string | undefined
  thinkingConfig: ThinkingConfig
  fallbackModel: string | undefined
  onTurnComplete?: (messages: MessageType[]) => void
}

export type AgentDefinitionsBag = {
  activeAgents: AgentDefinition[]
  allAgents: AgentDefinition[]
}

export type MainResumeContext = {
  modeApi: Awaited<ReturnType<typeof loadCoordinatorModeModule>>
  mainThreadAgentDefinition: AgentDefinition | undefined
  agentDefinitions: AgentDefinitionsBag
  currentCwd: string
  cliAgents: AgentDefinition[]
  initialState: AppState
}
