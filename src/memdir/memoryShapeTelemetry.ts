// Intentional no-op stub (feature 'MEMORY_SHAPE_TELEMETRY' is OFF; internal memory recall/write shape telemetry).
import type { MemoryHeader } from './memoryScan.js'
import type { MemoryScope } from '../utils/memoryFileDetection.js'

export {}
export const logMemoryRecallShape: (
  memories: MemoryHeader[],
  selected: MemoryHeader[],
) => void = () => {}
export const logMemoryWriteShape: (
  toolName: string,
  toolInput: Record<string, unknown>,
  filePath: string,
  scope: MemoryScope,
) => void = () => {}
