/**
 * Official 2.1.333 (#333, gold `chunk-vxze0j48.js`):
 * Built-in plugin `cc-plugin-terminal-progress` ("Terminal progress").
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { distRoot } from '../../utils/distRoot.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const TERMINAL_PROGRESS_PLUGIN_NAME = 'cc-plugin-terminal-progress'
export const TERMINAL_PROGRESS_PLUGIN_DISPLAY_NAME = 'Terminal progress'
export const TERMINAL_PROGRESS_PLUGIN_SUMMARY =
  'The busy bar while Claude works'
export const TERMINAL_PROGRESS_PLUGIN_DESCRIPTION =
  "The terminal's progress bar, busy while Claude works"

type TitleHookOn = (
  event: string,
  matcher: Record<string, unknown>,
  handler: (
    $: unknown,
    e: Record<string, unknown>,
    next: (e: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>,
) => void

export function registerTerminalProgressHooks(on: unknown): void {
  const register = on as TitleHookOn
  register('ui.title', { status: 'busy' }, async (_$, e, next) => {
    const out = await next(e)
    return { ...out, progress: out.progress ?? 'busy' }
  })
}

export function isTerminalProgressPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerTerminalProgressBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: TERMINAL_PROGRESS_PLUGIN_NAME,
    displayName: TERMINAL_PROGRESS_PLUGIN_DISPLAY_NAME,
    summary: TERMINAL_PROGRESS_PLUGIN_SUMMARY,
    category: 'interface',
    description: TERMINAL_PROGRESS_PLUGIN_DESCRIPTION,
    isAvailable: isTerminalProgressPluginAvailable,
    hooksModule: leftoverFu(
      join(
        distRoot,
        'vendor/claude-code-mods/mods/cc-plugin-terminal-progress',
      ),
      { register: registerTerminalProgressHooks },
      () => ({
        scan: { hooks: ['ui.title'], calls: [] },
        files: {},
      }),
    ),
  })
}
