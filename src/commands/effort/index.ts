import type { Command } from '../../commands.js'
import { shouldInferenceConfigCommandBeImmediate } from '../../utils/immediateCommand.js'

const EFFORT_COMPLETION_OPTIONS = [
  { value: 'low', description: 'Quick, lightweight responses' },
  { value: 'medium', description: 'Balanced effort for everyday work' },
  { value: 'high', description: 'Deeper reasoning for complex tasks' },
  { value: 'xhigh', description: 'Extended reasoning effort' },
  { value: 'max', description: 'Maximum reasoning effort' },
  { value: 'auto', description: 'Reset to default effort for current model' },
] as const

export async function getEffortArgumentCompletions(prefix: string) {
  const query = prefix.trim().toLowerCase()
  const items = EFFORT_COMPLETION_OPTIONS.map(opt => ({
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
  argumentHint: '[low|medium|high|xhigh|max|auto]',
  getArgumentCompletions: args => getEffortArgumentCompletions(args),
  get immediate() {
    return shouldInferenceConfigCommandBeImmediate()
  },
  load: () => import('./effort.js'),
} satisfies Command
