/**
 * Zero-runtime-import callback registry for the `leftoverZxt` retry-row
 * Ink renderer.
 *
 * Registered by `src/components/Spinner/leftoverZxt.tsx` at module load so
 * `src/state/leftoverIhrStore.tsx` has zero direct or transitive dependency
 * on `src/components/` or `src/services/`.
 */
import type * as React from 'react'

export type LeftoverZxtNoResponse = {
  retryWaitMs: number
  waitedMs: number
}

export type LeftoverZxtRateLimits = {
  resetsAt?: number
  rateLimitType?: string
}

export type LeftoverZxtError = {
  formatted?: string
  noResponse?: LeftoverZxtNoResponse | null
  rateLimits?: LeftoverZxtRateLimits | null
  isNetworkDown?: boolean
  connection?: { isSSLError?: boolean } | null
}

export type LeftoverZxtStatus = {
  kind?: string
  deadline?: number
  attempt?: number
  maxRetries?: number
  error?: LeftoverZxtError | null
}

export type LeftoverZxtRenderInput = {
  status: LeftoverZxtStatus
  columns: number
  now?: number
}

export type LeftoverZxtRenderer = (
  input: LeftoverZxtRenderInput,
) => React.ReactNode

let leftoverZxtRenderer: LeftoverZxtRenderer | undefined

export function registerLeftoverZxtRenderer(
  renderer: LeftoverZxtRenderer | undefined,
): void {
  leftoverZxtRenderer = renderer
}

function isLeftoverZxtStatus(value: unknown): value is LeftoverZxtStatus {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    (record.kind === undefined || typeof record.kind === 'string') &&
    (record.deadline === undefined || typeof record.deadline === 'number') &&
    (record.attempt === undefined || typeof record.attempt === 'number') &&
    (record.maxRetries === undefined ||
      typeof record.maxRetries === 'number') &&
    (record.error === undefined ||
      record.error === null ||
      typeof record.error === 'object')
  )
}

export function renderLeftoverZxt(
  input: LeftoverZxtRenderInput,
): React.ReactNode
export function renderLeftoverZxt(input: {
  status: unknown
  columns: number
  now?: number
}): React.ReactNode
export function renderLeftoverZxt(input: {
  status: unknown
  columns: number
  now?: number
}): React.ReactNode {
  if (!leftoverZxtRenderer || !isLeftoverZxtStatus(input.status)) {
    return null
  }
  return leftoverZxtRenderer({
    status: input.status,
    columns: input.columns,
    now: input.now,
  })
}
