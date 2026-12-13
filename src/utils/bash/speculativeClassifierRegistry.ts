import type { ToolPermissionContext } from '../../Tool.js'

export type SpeculativeClassifierHooks = {
  clearSpeculativeChecks: () => void
  startSpeculativeClassifierCheck: (
    command: string,
    toolPermissionContext: ToolPermissionContext,
    signal: AbortSignal,
    isNonInteractiveSession: boolean,
  ) => void
}

let registeredHooks: SpeculativeClassifierHooks | null = null

export function registerSpeculativeClassifierHooks(
  hooks: SpeculativeClassifierHooks,
): void {
  registeredHooks = hooks
}

export function clearRegisteredSpeculativeChecks(): void {
  if (!registeredHooks) return
  registeredHooks.clearSpeculativeChecks()
}

export function startRegisteredSpeculativeClassifierCheck(
  command: string,
  toolPermissionContext: ToolPermissionContext,
  signal: AbortSignal,
  isNonInteractiveSession: boolean,
): void {
  const fn =
    registeredHooks?.startSpeculativeClassifierCheck ??
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (
      require('src/tools/BashTool/bashPermissions/classifierSpeculative.js') as typeof import('src/tools/BashTool/bashPermissions/classifierSpeculative.js')
    ).startSpeculativeClassifierCheck
  fn(command, toolPermissionContext, signal, isNonInteractiveSession)
}
