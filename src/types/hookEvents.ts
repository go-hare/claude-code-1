/**
 * Canonical hook event names shared by `src/types/hooks.ts`, SDK core schemas,
 * and SDK core types. Pure leaf module inside `src/types/` with zero external
 * dependencies.
 */
export const HOOK_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  // densable 2.1.289 Acn / YH — after PostToolUseFailure
  'PostToolBatch',
  'Notification',
  'UserPromptSubmit',
  // densable 2.1.289 Ze / QH — after UserPromptSubmit
  'UserPromptExpansion',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'StopFailure',
  // Official 2.1.335 #11 — after StopFailure
  'Interrupt',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  // densable 2.1.251 #1 — mBn registry keys, after PostCompact
  'PreModelSwitch',
  'PostModelSwitch',
  'PermissionRequest',
  'PermissionDenied',
  'Setup',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'Elicitation',
  'ElicitationResult',
  'ConfigChange',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
  // densable 2.1.219 #3 — after FileChanged
  'DirectoryAdded',
  'MessageDisplay',
  // Official 2.1.332 #2 — after MessageDisplay
  'PreSkillShellCommand',
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]
