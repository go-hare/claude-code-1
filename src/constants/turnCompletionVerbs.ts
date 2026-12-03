import { isSpinnerVerbsBuiltinEnabled } from '../plugins/builtinPlugins.js'
import { djb2Hash } from '../utils/hash.js'

// Past tense verbs for turn completion messages
// These verbs work naturally with "for [duration]" (e.g., "Worked for 5s")
export const TURN_COMPLETION_VERBS = [
  'Baked',
  'Brewed',
  'Churned',
  'Cogitated',
  'Cooked',
  'Crunched',
  'Sautéed',
  'Worked',
]

const FALLBACK_VERB = 'Worked'

/**
 * densable `ig(uuid)` — djb2(uuid) >>> 0 % 8, stable across remount/resume.
 * Gold SEA @207711273. Empty uuid still hashes to 0 → Baked.
 * Official 2.1.333 (#334/#338/#339): When the `cc-plugin-verbs` built-in plugin
 * is turned off, falls back to `'Worked'`.
 */
export function turnCompletionVerbFromUuid(uuid: string): string {
  if (!isSpinnerVerbsBuiltinEnabled()) {
    return FALLBACK_VERB
  }
  const index = (djb2Hash(uuid) >>> 0) % TURN_COMPLETION_VERBS.length
  return TURN_COMPLETION_VERBS[index] ?? FALLBACK_VERB
}

/**
 * Official 2.1.334 (#338/#339): resolve turn-completion (`done`) verbs through
 * `ui.verbs` function hooks and pick by `uuid`.
 */
export async function resolveTurnCompletionVerbWithHooks(
  uuid: string,
): Promise<string> {
  const base = isSpinnerVerbsBuiltinEnabled()
    ? TURN_COMPLETION_VERBS
    : [FALLBACK_VERB]
  try {
    const { dispatchUiVerbs } = await import(
      '../utils/plugins/functionHooks/uiRender.js'
    )
    const { verbs } = await dispatchUiVerbs({ tense: 'done', verbs: base })
    const pool = verbs.length > 0 ? verbs : base
    const index = (djb2Hash(uuid) >>> 0) % pool.length
    return pool[index] ?? FALLBACK_VERB
  } catch {
    return turnCompletionVerbFromUuid(uuid)
  }
}
