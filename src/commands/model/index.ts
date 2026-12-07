import type { Command } from '../../commands.js'
import { shouldInferenceConfigCommandBeImmediate } from '../../utils/immediateCommand.js'
import {
  getMainLoopModel,
  getUserSpecifiedModelSetting,
  renderModelName,
} from '../../utils/model/model.js'
import { getModelOptions } from '../../utils/model/modelOptions.js'

/** Official 2.1.335 (#2, `chunk-pfw2nedg.js`): argument completions for `/model`. */
export async function getModelArgumentCompletions(prefix: string) {
  const query = prefix.trim().toLowerCase()
  const options = getModelOptions().map(opt => ({
    value: opt.value ?? 'default',
    description: opt.description,
    isFinal: true,
    appendSpace: false,
  }))
  return query
    ? options.filter(
        opt =>
          opt.value.toLowerCase().includes(query) ||
          opt.description?.toLowerCase().includes(query),
      )
    : options
}

export default {
  type: 'local-jsx',
  name: 'model',
  get description() {
    const current = getUserSpecifiedModelSetting() ?? getMainLoopModel()
    return `Set the AI model for Claude Code (currently ${renderModelName(current)})`
  },
  argumentHint: '[model]',
  getArgumentCompletions: args => getModelArgumentCompletions(args),
  get immediate() {
    return shouldInferenceConfigCommandBeImmediate()
  },
  load: () => import('./model.js'),
} satisfies Command
