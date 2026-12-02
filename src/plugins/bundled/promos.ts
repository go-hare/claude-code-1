/**
 * Official 2.1.333 (#333/#334/#335, gold `chunk-6gwdgvw0.js`):
 * Built-in plugin `cc-plugin-promos` ("Extras") — owns `/radio` and `/stickers`.
 */

import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const PROMOS_PLUGIN_NAME = 'cc-plugin-promos'
export const PROMOS_PLUGIN_DISPLAY_NAME = 'Extras'
export const PROMOS_PLUGIN_SUMMARY = '/stickers and other extras'
export const PROMOS_PLUGIN_DESCRIPTION =
  'Commands that point to Anthropic extras'

export const RADIO_TEXT = {
  description: 'Listen to Claude FM lo-fi radio',
  url: 'https://clau.de/radio',
  opened: 'Opening Claude FM in your browser\u2026',
  unopened: "Couldn't open the browser. Listen at: https://clau.de/radio",
} as const

export const STICKERS_TEXT = {
  description: 'Check Claude Code sticker availability',
  title: 'Claude Code sticker pack',
  note: 'All claimed for now. Thanks for the love.',
} as const

export function isPromosPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerPromosBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: PROMOS_PLUGIN_NAME,
    displayName: PROMOS_PLUGIN_DISPLAY_NAME,
    summary: PROMOS_PLUGIN_SUMMARY,
    category: 'commands',
    description: PROMOS_PLUGIN_DESCRIPTION,
    isAvailable: isPromosPluginAvailable,
  })
}
