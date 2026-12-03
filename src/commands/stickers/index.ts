import type { Command } from '../../commands.js'
import { isPromosBuiltinEnabled } from '../../plugins/builtinPlugins.js'

const stickers = {
  type: 'local',
  name: 'stickers',
  description: 'Check Claude Code sticker availability',
  supportsNonInteractive: false,
  isEnabled: () => isPromosBuiltinEnabled(),
  load: () => import('./stickers.js'),
} satisfies Command

export default stickers
