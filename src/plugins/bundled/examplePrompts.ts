/**
 * Official 2.1.333 (#185/#334, gold `chunk-npy4n7bq.js`):
 * Built-in plugin `cc-plugin-example-prompts` ("Example prompts").
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { distRoot } from '../../utils/distRoot.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'
import { exampleOf } from './builtinPluginFormatters.js'

export const EXAMPLE_PROMPTS_PLUGIN_NAME = 'cc-plugin-example-prompts'
export const EXAMPLE_PROMPTS_PLUGIN_DISPLAY_NAME = 'Example prompts'
export const EXAMPLE_PROMPTS_PLUGIN_SUMMARY = 'The example in an empty prompt'
export const EXAMPLE_PROMPTS_PLUGIN_DESCRIPTION =
  'The dim Try "…" example in a new session\'s empty prompt box'

export { exampleOf }

type PlaceholderHookOn = (
  event: string,
  matcher: Record<string, unknown>,
  handler: (
    $: unknown,
    e: {
      props?: { text?: string; sessionId?: string; file?: string }
      [key: string]: unknown
    },
    next: (e: Record<string, unknown>) => Promise<unknown>,
  ) => unknown,
) => void

export function registerExamplePromptsHooks(on: unknown): void {
  const register = on as PlaceholderHookOn
  register('ui.render', { component: 'Placeholder' }, (_$, e, next) => {
    const props = e.props ?? {}
    return next({
      ...e,
      props: {
        ...props,
        text:
          props.text ??
          exampleOf({
            sessionId:
              typeof props.sessionId === 'string' ? props.sessionId : '',
            file: typeof props.file === 'string' ? props.file : undefined,
          }),
      },
    })
  })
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
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-example-prompts'),
      { register: registerExamplePromptsHooks },
      () => ({
        scan: { hooks: ['ui.render'], calls: [] },
        files: {},
      }),
    ),
  })
}
