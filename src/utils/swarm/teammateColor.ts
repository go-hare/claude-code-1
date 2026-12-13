import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js'
import { AGENT_COLORS } from 'src/tools/AgentTool/agentColorManager.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

type TeammateLayoutHostState = {
  // Track color assignments for teammates (persisted per host)
  teammateColorAssignments: Map<string, AgentColorName>
  colorIndex: number
}

const teammateLayoutHostSlot = new HostSlot<TeammateLayoutHostState>(() => ({
  teammateColorAssignments: new Map<string, AgentColorName>(),
  colorIndex: 0,
}))

function getTeammateLayoutHostState(): TeammateLayoutHostState {
  return teammateLayoutHostSlot.of(getBootstrapSessionHost())
}

/**
 * Assigns a unique color to a teammate from the available palette.
 * Colors are assigned in round-robin order.
 */
export function assignTeammateColor(teammateId: string): AgentColorName {
  const hostState = getTeammateLayoutHostState()
  const existing = hostState.teammateColorAssignments.get(teammateId)
  if (existing) {
    return existing
  }

  const color = AGENT_COLORS[hostState.colorIndex % AGENT_COLORS.length]!
  hostState.teammateColorAssignments.set(teammateId, color)
  hostState.colorIndex++

  return color
}

/**
 * Gets the assigned color for a teammate, if any.
 */
export function getTeammateColor(
  teammateId: string,
): AgentColorName | undefined {
  return getTeammateLayoutHostState().teammateColorAssignments.get(teammateId)
}

/**
 * Clears all teammate color assignments.
 * Called during team cleanup to reset state for potential new teams.
 */
export function clearTeammateColors(): void {
  const hostState = getTeammateLayoutHostState()
  hostState.teammateColorAssignments.clear()
  hostState.colorIndex = 0
}
