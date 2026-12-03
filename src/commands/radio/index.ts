import type { Command } from '../../commands.js'
import { isPromosBuiltinEnabled } from '../../plugins/builtinPlugins.js'

const radio = {
  type: 'local',
  name: 'radio',
  description: 'Listen to Claude FM lo-fi radio',
  supportsNonInteractive: false,
  isEnabled: () => isPromosBuiltinEnabled(),
  load: () => import('./radio.js'),
} satisfies Command

export default radio
