/**
 * Zero-runtime-import callback registry for the `leftoverZxt` retry-row
 * Ink renderer.
 *
 * Registered by `src/components/Spinner/leftoverZxt.tsx` at module load so
 * `src/state/leftoverIhrStore.tsx` has zero direct or transitive dependency
 * on `src/components/` or `src/services/`.
 */
import type * as React from 'react'

export type LeftoverZxtRenderInput = {
  status: unknown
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

export function renderLeftoverZxt(
  input: LeftoverZxtRenderInput,
): React.ReactNode {
  return leftoverZxtRenderer?.(input) ?? null
}
