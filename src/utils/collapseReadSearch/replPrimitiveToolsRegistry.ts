import type { Tool } from 'src/Tool.js'

let replPrimitiveToolsGetter: (() => readonly Tool[]) | null = null

export function registerReplPrimitiveToolsGetter(
  getter: () => readonly Tool[],
): void {
  replPrimitiveToolsGetter = getter
}

export function getRegisteredReplPrimitiveTools(): readonly Tool[] {
  return replPrimitiveToolsGetter ? replPrimitiveToolsGetter() : []
}
