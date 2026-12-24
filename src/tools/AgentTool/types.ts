import type { McpServerConfig } from 'src/services/mcp/types.js'
import type { ToolUseContext } from 'src/Tool.js'
import type { EffortValue } from 'src/utils/effort.js'
import type { PermissionMode } from 'src/utils/permissions/PermissionMode.js'
import type { PromptCacheTtl } from 'src/utils/promptCacheTtl.js'
import type { SettingSource } from 'src/utils/settings/constants.js'
import type { HooksSettings } from 'src/utils/settings/types.js'
import type { AgentColorName } from './agentColorManager.js'
import type { AgentMemoryScope } from './agentMemory.js'

// Type for MCP server specification in agent definitions
// Can be either a reference to an existing server by name, or an inline definition as { [name]: config }
export type AgentMcpServerSpec =
  | string // Reference to existing server by name (e.g., "slack")
  | { [name: string]: McpServerConfig } // Inline definition as { name: config }

// Base type with common fields for all agents
export type BaseAgentDefinition = {
  agentType: string
  whenToUse: string
  tools?: string[]
  disallowedTools?: string[]
  skills?: string[] // Skill names to preload (parsed from comma-separated frontmatter)
  mcpServers?: AgentMcpServerSpec[] // MCP servers specific to this agent
  hooks?: HooksSettings // Session-scoped hooks registered when agent starts
  color?: AgentColorName
  model?: string
  effort?: EffortValue
  permissionMode?: PermissionMode
  maxTurns?: number // Maximum number of agentic turns before stopping
  autoCompactWindow?: number // Custom auto-compact context window for subagent
  /** densable 2.1.248 #2 mUt — experimental.cacheTtl ("5m" | "1h"). */
  cacheTtl?: PromptCacheTtl
  filename?: string // Original filename without .md extension (for user/project/managed agents)
  baseDir?: string
  criticalSystemReminder_EXPERIMENTAL?: string // Short message re-injected at every user turn
  requiredMcpServers?: string[] // MCP server name patterns that must be configured for agent to be available
  background?: boolean // Always run as background task when spawned
  initialPrompt?: string // Prepended to the first user turn (slash commands work)
  memory?: AgentMemoryScope // Persistent memory scope
  isolation?: 'worktree' | 'remote' // Run in an isolated git worktree, or remotely in CCR (ant-only)
  /** Official: agent type auto-spawned as background observer when this agent runs. */
  observer?: string
  /** Official: supplemental postamble appended to each observer activity digest. */
  observerMessage?: string
  pendingSnapshotUpdate?: { snapshotTimestamp: string }
  /**
   * densable omitClaudeMd: drop user/project/local CLAUDE.md when this agent
   * runs as a subagent; managed policy files are kept. No effect on the main
   * session agent.
   */
  omitClaudeMd?: boolean
  fromAdditionalDirectory?: boolean
}

export type AgentSystemPromptParams = {
  toolUseContext?: Pick<ToolUseContext, 'options'> & { agentWorktree?: string }
  isolation?: 'worktree' | 'remote'
}

// Built-in agents - dynamic prompts only, no static systemPrompt field
export type BuiltInAgentDefinition = BaseAgentDefinition & {
  source: 'built-in'
  baseDir: 'built-in'
  callback?: () => void
  getSystemPrompt: (params: {
    toolUseContext: Pick<ToolUseContext, 'options'>
    isolation?: 'worktree' | 'remote'
  }) => string
}

// Custom agents from user/project/policy settings - prompt stored via closure
export type CustomAgentDefinition = BaseAgentDefinition & {
  getSystemPrompt: (params?: AgentSystemPromptParams) => string
  source: SettingSource
  filename?: string
  baseDir?: string
}

// Plugin agents - similar to custom but with plugin metadata, prompt stored via closure
export type PluginAgentDefinition = BaseAgentDefinition & {
  getSystemPrompt: (params?: AgentSystemPromptParams) => string
  source: 'plugin'
  filename?: string
  plugin: string
}

// Union type for all agent types
export type AgentDefinition =
  | BuiltInAgentDefinition
  | CustomAgentDefinition
  | PluginAgentDefinition

export type AgentDefinitionsResult = {
  activeAgents: AgentDefinition[]
  allAgents: AgentDefinition[]
  failedFiles?: Array<{ path: string; error: string }>
  allowedAgentTypes?: string[]
}
