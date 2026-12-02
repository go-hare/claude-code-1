/**
 * Official 2.1.333 (#333/#334, gold `chunk-88fmrgm8.js`):
 * Built-in plugin `cc-plugin-title-mark` ("Tab title mark").
 */

import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const TITLE_MARK_PLUGIN_NAME = 'cc-plugin-title-mark'
export const TITLE_MARK_PLUGIN_DISPLAY_NAME = 'Tab title mark'
export const TITLE_MARK_PLUGIN_SUMMARY = 'The busy mark in the tab title'
export const TITLE_MARK_PLUGIN_DESCRIPTION =
  "The mark before the terminal tab's title: turning while Claude works, still while it rests or waits on you"

export { markedTitle } from './builtinPluginFormatters.js'

export function isTitleMarkPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerTitleMarkBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: TITLE_MARK_PLUGIN_NAME,
    displayName: TITLE_MARK_PLUGIN_DISPLAY_NAME,
    summary: TITLE_MARK_PLUGIN_SUMMARY,
    category: 'interface',
    description: TITLE_MARK_PLUGIN_DESCRIPTION,
    isAvailable: isTitleMarkPluginAvailable,
  })
}
