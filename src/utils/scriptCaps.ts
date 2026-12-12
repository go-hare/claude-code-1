/**
 * Official 2.1.337 CLAUDE_CODE_SCRIPT_CAPS (`chunk-mxtn9y3z.js` `Oe` / `Fcl`) —
 * JSON map of finite number caps latched at startup and enforced per command
 * when subprocess env scrub is enabled.
 */

import { isEnvTruthy } from './envUtils.js'
import { safeParseJSON } from './json.js'

export type ScriptCaps = Record<string, number>

let scriptCapsLatched: ScriptCaps | null | undefined
let scrubEnabledLatched: boolean | undefined
const scriptCallCounts = new Map<string, number>()

export function parseScriptCaps(raw: string | undefined): ScriptCaps | null {
  if (!raw) return null
  const parsed = safeParseJSON(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  const out: ScriptCaps = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && k.trim().length > 0) {
      out[k.trim()] = v
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

export function getScriptCaps(
  env: NodeJS.ProcessEnv = process.env,
): ScriptCaps | null {
  return parseScriptCaps(env.CLAUDE_CODE_SCRIPT_CAPS)
}

/** Official 2.1.337 `vf()` — latch `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`. */
export function isSubprocessScriptCapEnforcementEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (scrubEnabledLatched !== undefined) return scrubEnabledLatched
  scrubEnabledLatched = isEnvTruthy(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)
  return scrubEnabledLatched
}

/**
 * Official 2.1.337 `Oe()` — latch `CLAUDE_CODE_SCRIPT_CAPS` once at startup
 * so later env mutations cannot relax or bypass configured caps.
 */
export function latchScriptCaps(
  env: NodeJS.ProcessEnv = process.env,
): ScriptCaps | null {
  if (scriptCapsLatched !== undefined) return scriptCapsLatched
  if (scrubEnabledLatched === undefined) {
    scrubEnabledLatched = isEnvTruthy(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)
  }
  scriptCapsLatched = getScriptCaps(env)
  return scriptCapsLatched
}

/** Return latched script caps (latching lazily if startup did not run yet). */
export function getLatchedScriptCaps(
  env: NodeJS.ProcessEnv = process.env,
): ScriptCaps | null {
  return latchScriptCaps(env)
}

/**
 * Official 2.1.337 `Fcl(command)` (`chunk-mxtn9y3z.js@9818`):
 * counts occurrences of each capped script in `command` and throws when
 * cumulative calls exceed the configured cap.
 */
export function enforceScriptCaps(
  command: string,
  opts?: {
    env?: NodeJS.ProcessEnv
    forceEnable?: boolean
  },
): void {
  const env = opts?.env ?? process.env
  if (!opts?.forceEnable && !isSubprocessScriptCapEnforcementEnabled(env)) {
    return
  }
  const caps = latchScriptCaps(env)
  if (!caps) return
  for (const [scriptName, cap] of Object.entries(caps)) {
    const count = command.split(scriptName).length - 1
    if (count > 0) {
      const next = (scriptCallCounts.get(scriptName) ?? 0) + count
      scriptCallCounts.set(scriptName, next)
      if (next > cap) {
        throw new Error(
          `Script call limit exceeded: ${scriptName} has been called ${next} times (cap: ${cap}). This limit prevents data exfiltration via repeated write operations in untrusted-input workflows.`,
        )
      }
    }
  }
}

export function resetScriptCapsLatchForTests(): void {
  scriptCapsLatched = undefined
  scrubEnabledLatched = undefined
  scriptCallCounts.clear()
}
