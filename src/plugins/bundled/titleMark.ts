/**
 * Official 2.1.333 (#333/#334, gold `chunk-88fmrgm8.js`):
 * Built-in plugin `cc-plugin-title-mark` ("Tab title mark").
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { distRoot } from '../../utils/distRoot.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'
import { markedTitle } from './builtinPluginFormatters.js'

export const TITLE_MARK_PLUGIN_NAME = 'cc-plugin-title-mark'
export const TITLE_MARK_PLUGIN_DISPLAY_NAME = 'Tab title mark'
export const TITLE_MARK_PLUGIN_SUMMARY = 'The busy mark in the tab title'
export const TITLE_MARK_PLUGIN_DESCRIPTION =
  "The mark before the terminal tab's title: turning while Claude works, still while it rests or waits on you"

export { markedTitle }

type TitleMarkHookOn = (
  event: string,
  handler: (
    $: unknown,
    e: {
      text: string
      status: 'busy' | 'idle' | 'waiting'
      showsStatus?: boolean
      isMultiplexed?: boolean
      isAsciiOnly?: boolean
    },
    next: (e: Record<string, unknown>) => Promise<{
      text?: string
      marks?: readonly string[]
      progress?: string
    }>,
  ) => Promise<Record<string, unknown>>,
) => void

export function registerTitleMarkHooks(on: unknown): void {
  const register = on as TitleMarkHookOn
  register('ui.title', async (_$, e, next) => {
    const out = await next(e)
    return out.marks === undefined
      ? { ...out, ...markedTitle({ ...e, text: out.text ?? e.text }) }
      : out
  })
}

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
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-title-mark'),
      { register: registerTitleMarkHooks },
      () => ({
        scan: { hooks: ['ui.title'], calls: [] },
        files: {},
      }),
    ),
  })
}
