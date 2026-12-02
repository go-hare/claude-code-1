/**
 * Official 2.1.333 (#185/#334, gold `chunk-npy4n7bq.js`):
 * Built-in plugin `cc-plugin-example-prompts` ("Example prompts").
 */

import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const EXAMPLE_PROMPTS_PLUGIN_NAME = 'cc-plugin-example-prompts'
export const EXAMPLE_PROMPTS_PLUGIN_DISPLAY_NAME = 'Example prompts'
export const EXAMPLE_PROMPTS_PLUGIN_SUMMARY = 'The example in an empty prompt'
export const EXAMPLE_PROMPTS_PLUGIN_DESCRIPTION =
  'The dim Try "…" example in a new session\'s empty prompt box'

export { exampleOf } from './builtinPluginFormatters.js'

export function isExamplePromptsPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerExamplePromptsBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: EXAMPLE_PROMPTS_PLUGIN_NAME,
    displayName: EXAMPLE_PROMPTS_PLUGIN_DISPLAY_NAME,
    summary: EXAMPLE_PROMPTS_PLUGIN_SUMMARY,
    category: 'interface',
    description: EXAMPLE_PROMPTS_PLUGIN_DESCRIPTION,
    isAvailable: isExamplePromptsPluginAvailable,
  })
}
