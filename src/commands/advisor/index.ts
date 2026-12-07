import type { Command } from '../../commands.js'
import {
  canUserConfigureAdvisor,
  getAdvisorCommandAliases,
} from '../../utils/advisor.js'
import {
  shouldFullscreenInferenceCommandBeImmediate,
  shouldInferenceConfigCommandBeImmediate,
} from '../../utils/immediateCommand.js'

export async function getAdvisorArgumentCompletions(prefix: string) {
  const query = prefix.trim().toLowerCase()
  const items = [
    ...getAdvisorCommandAliases().map(alias => ({
      value: alias,
      description: `Use ${alias} as advisor`,
      isFinal: true,
      appendSpace: false,
    })),
    {
      value: 'off',
      description: 'Disable advisor',
      isFinal: true,
      appendSpace: false,
    },
  ]
  return query
    ? items.filter(item => item.value.toLowerCase().startsWith(query))
    : items
}

const advisor = {
  type: 'local-jsx',
  name: 'advisor',
  // densable: "Let Claude consult a stronger model at key moments"
  description: 'Let Claude consult a stronger model at key moments',
  get argumentHint() {
    return `[${[...getAdvisorCommandAliases(), 'off'].join('|')}]`
  },
  getArgumentCompletions: args => getAdvisorArgumentCompletions(args),
  // densable 2.1.234: immediate:(e)=>e.trim()!==""?X3e():RVr()
  immediate: (args: string) =>
    args.trim() !== ''
      ? shouldInferenceConfigCommandBeImmediate()
      : shouldFullscreenInferenceCommandBeImmediate(),
  isEnabled: () => canUserConfigureAdvisor(),
  get isHidden() {
    return !canUserConfigureAdvisor()
  },
  load: () => import('./advisor.js'),
} satisfies Command

export default advisor
