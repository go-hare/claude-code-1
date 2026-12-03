/**
 * Official 2.1.334 (gold `chunk-tmv2v7nf.js`):
 * Built-in plugin `cc-plugin-keep-awake` ("Keep awake").
 * Holds `$.session.awake(true)` while session state is `busy` so the machine
 * does not sleep while Claude works.
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { distRoot } from '../../utils/distRoot.js'
import { isAnthropicHostedCloudSession } from '../../utils/managedEnvConstants.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const KEEP_AWAKE_PLUGIN_NAME = 'cc-plugin-keep-awake'
export const KEEP_AWAKE_PLUGIN_DISPLAY_NAME = 'Keep awake'
export const KEEP_AWAKE_PLUGIN_SUMMARY = 'No sleep while Claude works'
export const KEEP_AWAKE_PLUGIN_DESCRIPTION =
  'Keeps this computer from going to sleep while Claude works'

type RegisterHookOn = (
  event: string,
  handler: (
    $: {
      session: { awake: (isHeld: boolean) => Promise<unknown> }
      ui: { log: (text: string, opts?: { to?: string }) => unknown }
    },
    e: { status?: string },
    next: (e: { status?: string }) => Promise<unknown>,
  ) => unknown,
) => void

export function registerKeepAwakeHooks(on: unknown): void {
  const register = on as RegisterHookOn
  register('session.state', async ($, e, next) => {
    try {
      await $.session.awake(e.status === 'busy')
    } catch (err) {
      $.ui.log(String(err), { to: 'debug' })
    }
    return next(e)
  })
}

export function isKeepAwakePluginAvailable(): boolean {
  return (
    !getIsNonInteractiveSession() &&
    !process.env.CLAUDE_CODE_REMOTE &&
    !isAnthropicHostedCloudSession()
  )
}

export function registerKeepAwakeBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: KEEP_AWAKE_PLUGIN_NAME,
    displayName: KEEP_AWAKE_PLUGIN_DISPLAY_NAME,
    summary: KEEP_AWAKE_PLUGIN_SUMMARY,
    category: 'background',
    description: KEEP_AWAKE_PLUGIN_DESCRIPTION,
    isAvailable: isKeepAwakePluginAvailable,
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-keep-awake'),
      { register: registerKeepAwakeHooks },
      () => ({
        scan: {
          hooks: ['session.state'],
          calls: ['session.awake', 'ui.log'],
        },
        files: {},
      }),
    ),
  })
}
