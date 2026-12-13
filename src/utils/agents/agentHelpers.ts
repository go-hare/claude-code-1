import type {
  AgentDefinition,
  BuiltInAgentDefinition,
  CustomAgentDefinition,
  PluginAgentDefinition,
} from 'src/tools/AgentTool/types.js'

export function isBuiltInAgent(
  agent: AgentDefinition,
): agent is BuiltInAgentDefinition {
  return agent.source === 'built-in'
}

export function isCustomAgent(
  agent: AgentDefinition,
): agent is CustomAgentDefinition {
  return agent.source !== 'built-in' && agent.source !== 'plugin'
}

export function isPluginAgent(
  agent: AgentDefinition,
): agent is PluginAgentDefinition {
  return agent.source === 'plugin'
}

/**
 * Checks if an agent's required MCP servers are available.
 * Returns true if no requirements or all requirements are met.
 */
export function hasRequiredMcpServers(
  agent: AgentDefinition,
  availableServers: string[],
): boolean {
  if (!agent.requiredMcpServers || agent.requiredMcpServers.length === 0) {
    return true
  }
  return agent.requiredMcpServers.every(pattern =>
    availableServers.some(server =>
      server.toLowerCase().includes(pattern.toLowerCase()),
    ),
  )
}

/**
 * Filters agents based on MCP server requirements.
 * Only returns agents whose required MCP servers are available.
 */
export function filterAgentsByMcpRequirements(
  agents: AgentDefinition[],
  availableServers: string[],
): AgentDefinition[] {
  return agents.filter(agent => hasRequiredMcpServers(agent, availableServers))
}

export function validateAgentMarkdownName(
  name: string,
): { ok: true; name: string } | { ok: false; error: string } {
  const normalized = name.normalize('NFKC')
  if (normalized.startsWith('-')) {
    return {
      ok: false,
      error: 'Invalid "name": names must not start with "-"',
    }
  }
  if (normalized.includes(':')) {
    return {
      ok: false,
      error:
        'Invalid "name": names must not contain ":" (reserved for plugin namespacing)',
    }
  }
  return { ok: true, name: normalized }
}
