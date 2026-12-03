/**
 * Official 2.1.333 (#338/#339, gold `chunk-2wfn969n.js` + `chunk-hasm90fg.js` `wjr`):
 * Built-in plugin `cc-plugin-verbs` ("Spinner verbs") — runs in interactive terminal
 * AND in `-p`, the SDK, Desktop, and IDE extensions so turning it off applies everywhere
 * including exported VS Code conversations.
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { SPINNER_VERBS } from '../../constants/spinnerVerbs.js'
import { TURN_COMPLETION_VERBS } from '../../constants/turnCompletionVerbs.js'
import { distRoot } from '../../utils/distRoot.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const VERBS_PLUGIN_NAME = 'cc-plugin-verbs'
export const VERBS_PLUGIN_DISPLAY_NAME = 'Spinner verbs'
export const VERBS_PLUGIN_SUMMARY = 'The words beside the spinner'
export const VERBS_PLUGIN_DESCRIPTION =
  "The playful words: the spinner's while Claude works, and the one that closes a turn. Turned off, they read Working and Worked."

type VerbsHookOn = (
  event: string,
  matcher: { tense: 'working' | 'done' },
  handler: (
    $: unknown,
    e: { tense: 'working' | 'done'; verbs: readonly string[] },
    next: (e: {
      tense: 'working' | 'done'
      verbs: readonly string[]
    }) => Promise<{ verbs: readonly string[] }>,
  ) => Promise<{ verbs: string[] }>,
) => void

const mergeVerbs = (
  shipped: readonly string[],
  incoming: readonly string[],
  fallbackWord: string,
): string[] => [...shipped, ...incoming.filter(v => v !== fallbackWord)]

export function registerVerbsHooks(on: unknown): void {
  const register = on as VerbsHookOn
  register('ui.verbs', { tense: 'working' }, async (_$, e, next) => ({
    verbs: mergeVerbs(SPINNER_VERBS, (await next(e)).verbs, 'Working'),
  }))
  register('ui.verbs', { tense: 'done' }, async (_$, e, next) => ({
    verbs: mergeVerbs(TURN_COMPLETION_VERBS, (await next(e)).verbs, 'Worked'),
  }))
}

/**
 * Gold `wjr` (`chunk-hasm90fg.js`): available in interactive sessions AND in `-p`,
 * SDK, Desktop, and IDE extensions (excluding confined eval / job-dir sub-runners).
 */
export function isVerbsPluginAvailable(): boolean {
  if (!getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE) {
    return true
  }
  if (
    process.env.CLAUDE_JOB_DIR ||
    process.env.CLAUDE_CODE_EVAL_CONFINED === '1'
  ) {
    return false
  }
  return !process.env.CLAUDE_CODE_REMOTE
}

export function registerVerbsBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: VERBS_PLUGIN_NAME,
    displayName: VERBS_PLUGIN_DISPLAY_NAME,
    summary: VERBS_PLUGIN_SUMMARY,
    category: 'interface',
    description: VERBS_PLUGIN_DESCRIPTION,
    isAvailable: isVerbsPluginAvailable,
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-verbs'),
      { register: registerVerbsHooks },
      () => ({
        scan: { hooks: ['ui.verbs'], calls: [] },
        files: {},
      }),
    ),
  })
}
