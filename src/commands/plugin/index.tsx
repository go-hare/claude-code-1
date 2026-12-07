import type { Command } from '../../commands.js';

const plugin = {
  type: 'local-jsx',
  name: 'plugin',
  aliases: ['plugins', 'marketplace'],
  description: 'Manage Claude Code plugins',
  immediate: true,
  getArgumentCompletions: async args => {
    const { getPluginArgumentCompletions } = await import('./getPluginArgumentCompletions.js');
    return getPluginArgumentCompletions(args);
  },
  load: () => import('./plugin.js'),
} satisfies Command;

export default plugin;
