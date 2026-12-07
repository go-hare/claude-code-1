import type { Command } from '../../commands.js'
import { getSupportedEffortLevels } from '../../utils/effort.js'
import { shouldInferenceConfigCommandBeImmediate } from '../../utils/immediateCommand.js'
import { getMainLoopModel } from '../../utils/model/model.js'

const EFFORT_LEVEL_DESCRIPTIONS: Record<string, string> = {
  low: 'Quick, lightweight responses',
  medium: 'Balanced effort for everyday work',
  high: 'Deeper reasoning for complex tasks',
  xhigh: 'Extended reasoning effort',
  max: 'Maximum reasoning effort',
}

const AUTO_EFFORT_OPTION = {
  value: 'auto',
  description: 'Reset to default effort for current model',
} as const

function resolveActiveEffortModel(explicitModel?: string): string {
  if (explicitModel) return explicitModel
  try {
    return getMainLoopModel()
  } catch {
    return ''
  }
}

export async function getEffortArgumentCompletions(
  prefix: string,
  model?: string,
) {
  const query = prefix.trim().toLowerCase()
  const activeModel = resolveActiveEffortModel(model)
  const supported = activeModel
    ? getSupportedEffortLevels(activeModel)
    : (['low', 'medium', 'high', 'xhigh', 'max'] as const)
  const options = [
    ...supported.map(level => ({
      value: level,
      description: EFFORT_LEVEL_DESCRIPTIONS[level] ?? `${level} effort`,
    })),
    AUTO_EFFORT_OPTION,
  ]
  const items = options.map(opt => ({
    value: opt.value,
    description: opt.description,
    isFinal: true,
    appendSpace: false,
  }))
  return query ? items.filter(opt => opt.value.startsWith(query)) : items
}

export default {
  type: 'local-jsx',
  name: 'effort',
  description: 'Set effort level for model usage',
  get argumentHint() {
    const activeModel = resolveActiveEffortModel()
    const supported = activeModel ? getSupportedEffortLevels(activeModel) : []
    const levels =
      supported.length > 0
        ? [...supported, 'auto']
        : ['low', 'medium', 'high', 'xhigh', 'max', 'auto']
    return `[${levels.join('|')}]`
  },
  getArgumentCompletions: (
    args: string,
    context?: Parameters<NonNullable<Command['getArgumentCompletions']>>[1],
  ) => getEffortArgumentCompletions(args, context?.options?.mainLoopModel),
  get immediate() {
    return shouldInferenceConfigCommandBeImmediate()
  },
  load: () => import('./effort.js'),
} satisfies Command
