import type { ToolPermissionContext, Tools } from '../Tool.js'

/**
 * Predefined tool presets that can be used with --tools flag
 */
export const TOOL_PRESETS = ['default'] as const

export type ToolPreset = (typeof TOOL_PRESETS)[number]

export function parseToolPreset(preset: string): ToolPreset | null {
  const presetString = preset.toLowerCase()
  if (!TOOL_PRESETS.includes(presetString as ToolPreset)) {
    return null
  }
  return presetString as ToolPreset
}

export type ToolRegistryHooks = {
  getAllBaseTools: () => Tools
  getToolsForDefaultPreset: () => string[]
  getTools: (permissionContext: ToolPermissionContext) => Tools
}

let registeredHooks: ToolRegistryHooks | null = null

export function registerToolRegistryHooks(hooks: ToolRegistryHooks): void {
  registeredHooks = hooks
}

function getOrLoadHooks(): ToolRegistryHooks {
  if (registeredHooks) return registeredHooks
  // Lazy load when callers (e.g., isolated unit tests) invoke helpers before
  // src/tools.ts has been imported.
  const toolsMod =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../tools.js') as typeof import('../tools.js')
  return {
    getAllBaseTools: toolsMod.getAllBaseTools,
    getToolsForDefaultPreset: toolsMod.getToolsForDefaultPreset,
    getTools: toolsMod.getTools,
  }
}

export function getRegisteredAllBaseTools(): Tools {
  return getOrLoadHooks().getAllBaseTools()
}

export function getRegisteredToolsForDefaultPreset(): string[] {
  return getOrLoadHooks().getToolsForDefaultPreset()
}

export function getRegisteredTools(
  permissionContext: ToolPermissionContext,
): Tools {
  return getOrLoadHooks().getTools(permissionContext)
}
