// Intentional no-op stub (feature 'EXPERIMENTAL_SKILL_SEARCH' is ON; internal remote skill load telemetry not restored).
export function logRemoteSkillLoaded(_data: {
  slug: string
  cacheHit: boolean
  latencyMs: number
  urlScheme: string
  error?: string
  fileCount?: number
  totalBytes?: number
  fetchMethod?: string
}): void {}
