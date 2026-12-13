import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import type { AgentDefinition } from 'src/tools/AgentTool/types.js'
import { resolveAgentListInMessagesEnvOverride } from '../residualFinalEnvGates.js'

export function getToolsDescription(agent: AgentDefinition): string {
  const { tools, disallowedTools } = agent
  const hasAllowlist = tools && tools.length > 0
  const hasDenylist = disallowedTools && disallowedTools.length > 0

  if (hasAllowlist && hasDenylist) {
    const denySet = new Set(disallowedTools)
    const effectiveTools = tools.filter(t => !denySet.has(t))
    if (effectiveTools.length === 0) {
      return 'None'
    }
    return effectiveTools.join(', ')
  } else if (hasAllowlist) {
    return tools.join(', ')
  } else if (hasDenylist) {
    return `All tools except ${disallowedTools.join(', ')}`
  }
  return 'All tools'
}

/**
 * Format one agent line for the agent_listing_delta attachment message:
 * `- type: whenToUse (Tools: ...)`.
 */
export function formatAgentLine(
  agent: AgentDefinition & { whenToUseLean?: string },
  lean?: boolean,
): string {
  const toolsDescription = getToolsDescription(agent)
  const description = (lean && agent.whenToUseLean) || agent.whenToUse
  return `- ${agent.agentType}: ${description} (Tools: ${toolsDescription})`
}

/**
 * Whether the agent list should be injected as an attachment message instead
 * of embedded in the tool description.
 */
export function shouldInjectAgentListInMessages(): boolean {
  const envOverride = resolveAgentListInMessagesEnvOverride()
  if (envOverride !== null) return envOverride
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_agent_list_attach', false)
}
