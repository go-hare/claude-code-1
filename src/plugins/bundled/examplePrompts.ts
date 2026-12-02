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

/** Gold `exampleOf` from `chunk-npy4n7bq.js`. */
export function exampleOf({
  sessionId,
  file,
}: {
  sessionId: string
  file?: string
}): string {
  let hash = 0
  for (let i = 0; i < sessionId.length; i++) {
    hash = ((hash << 5) - hash + sessionId.charCodeAt(i)) | 0
  }
  const target = file ?? '<filepath>'
  const examples = [
    'fix lint errors',
    'fix typecheck errors',
    `how does ${target} work?`,
    `refactor ${target}`,
    'how do I log an error?',
    `edit ${target} to\u2026`,
    `write a test for ${target}`,
    'create a util logging.py that\u2026',
  ]
  const index = (Math.abs(hash) >>> 8) % examples.length
  return `Try "${examples[index] ?? examples[0]}"`
}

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
