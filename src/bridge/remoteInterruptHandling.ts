import { feature } from 'bun:bundle'

/**
 * Official 2.1.340 (#147): Pressing Esc in a cloud/remote session must cancel
 * only the foreground turn without stopping independent background agents
 * unless the user explicitly invoked Stop all tasks (`isStopAll`).
 */
export function shouldSpareBackgroundAgentOnEsc(opts: {
  isCloudOrRemote: boolean
  isStopAll: boolean
  isBackgroundAgent: boolean
  wasBackgroundedBySendNow?: boolean
}): boolean {
  // Official 2.1.345 (#319): commands moved to background by "Send now" must
  // still be terminated when the user presses Stop or Esc.
  if (opts.wasBackgroundedBySendNow) {
    return false
  }
  if (opts.isStopAll) {
    return false
  }
  return opts.isCloudOrRemote && opts.isBackgroundAgent
}

export function handleRemoteInterrupt(
  abortController: AbortController | null,
): void {
  if (feature('PROACTIVE') || feature('KAIROS')) {
    const { pauseProactive } =
      require('../proactive/index.js') as typeof import('../proactive/index.js')
    pauseProactive()
  }

  abortController?.abort()
}
