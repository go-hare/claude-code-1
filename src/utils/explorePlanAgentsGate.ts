import { feature } from 'bun:bundle'
import { isExplorePlanAgentsDisabled } from './residualFinalEnvGates.js'

export function areExplorePlanAgentsEnabled(): boolean {
  // Official DISABLE_EXPLORE_PLAN_AGENTS densable force-off.
  if (isExplorePlanAgentsDisabled()) return false
  if (feature('BUILTIN_EXPLORE_PLAN_AGENTS')) {
    return true
  }
  return false
}
