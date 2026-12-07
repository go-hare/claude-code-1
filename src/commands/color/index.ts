/**
 * Color command - minimal metadata only.
 * Implementation is lazy-loaded from color.ts to reduce startup time.
 */
import type { Command } from '../../commands.js'
import { AGENT_COLORS } from 'src/tools/AgentTool/agentColorManager.js'

export async function getColorArgumentCompletions(prefix: string) {
  const query = prefix.trim().toLowerCase()
  const items = [
    ...AGENT_COLORS.map(c => ({
      value: c,
      description: `Set prompt bar color to ${c}`,
      isFinal: true,
      appendSpace: false,
    })),
    {
      value: 'default',
      description: 'Reset prompt bar color to default',
      isFinal: true,
      appendSpace: false,
    },
  ]
  return query ? items.filter(item => item.value.startsWith(query)) : items
}

const color = {
  type: 'local-jsx',
  name: 'color',
  description: 'Set the prompt bar color for this session',
  immediate: true,
  argumentHint: '<color|default>',
  getArgumentCompletions: args => getColorArgumentCompletions(args),
  load: () => import('./color.js'),
} satisfies Command

export default color
