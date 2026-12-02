import chalk from 'chalk'
import {
  formatDisabledBuiltinCommandMessage,
  isPromosBuiltinEnabled,
} from '../../plugins/builtinPlugins.js'
import type { LocalCommandResult } from '../../types/command.js'

/**
 * Official 2.1.323 (#2192) + Official 2.1.333 (#334/#335, `cc-plugin-promos`):
 * `/stickers` requires the Extras built-in plugin to be running.
 */
export async function call(): Promise<LocalCommandResult> {
  if (!isPromosBuiltinEnabled()) {
    return {
      type: 'text',
      value: formatDisabledBuiltinCommandMessage('stickers'),
    }
  }
  return {
    type: 'text',
    value: `Claude Code sticker pack\n${chalk.dim('All claimed for now. Thanks for the love.')}`,
  }
}
