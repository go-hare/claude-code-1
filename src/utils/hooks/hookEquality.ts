import type { HookCommand } from '../settings/types.js'
import { DEFAULT_HOOK_SHELL } from '../shell/shellProvider.js'

/**
 * Check if two hooks are equal (comparing only command/prompt content, not timeout)
 */
export function isHookEqual(
  a: HookCommand | { type: 'function'; timeout?: number },
  b: HookCommand | { type: 'function'; timeout?: number },
): boolean {
  if (a.type !== b.type) return false

  // Use switch for exhaustive type checking
  // Note: We only compare command/prompt content, not timeout
  // `if` is part of identity: same command with different `if` conditions
  // are distinct hooks (e.g., setup.sh if=Bash(git *) vs if=Bash(npm *)).
  const sameIf = (x: { if?: string }, y: { if?: string }) =>
    (x.if ?? '') === (y.if ?? '')
  switch (a.type) {
    case 'command':
      // shell is part of identity: same command string with different
      // shells are distinct hooks. Default 'bash' so undefined === 'bash'.
      // Official 2.1.345 (#373): `async` (background) hooks are distinct from
      // synchronous hooks with the same command string.
      return (
        b.type === 'command' &&
        a.command === b.command &&
        JSON.stringify(a.args ?? null) === JSON.stringify(b.args ?? null) &&
        (a.shell ?? DEFAULT_HOOK_SHELL) === (b.shell ?? DEFAULT_HOOK_SHELL) &&
        Boolean(a.async) === Boolean(b.async) &&
        sameIf(a, b)
      )
    case 'prompt':
      return b.type === 'prompt' && a.prompt === b.prompt && sameIf(a, b)
    case 'agent':
      return b.type === 'agent' && a.prompt === b.prompt && sameIf(a, b)
    case 'http':
      return b.type === 'http' && a.url === b.url && sameIf(a, b)
    case 'mcp_tool':
      return (
        b.type === 'mcp_tool' &&
        a.server === b.server &&
        a.tool === b.tool &&
        JSON.stringify(a.input ?? {}) === JSON.stringify(b.input ?? {}) &&
        sameIf(a, b)
      )
    case 'function':
      // Function hooks can't be compared (no stable identifier)
      return false
  }
}
