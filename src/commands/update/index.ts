/**
 * Official 2.1.337 slash `/restart` (alias `/update`) — `chunk-872997pb.js@2470082` (`iTs` / `w9n`).
 *
 * Primary command name is `restart` with `aliases: ['update']` and dynamic
 * `isEnabled` / `isHidden` gated by interactive TTY, macOS/Linux platform,
 * non-remote/interactive session state, and `tengu_fancy_wand`.
 */

import {
  getIsNonInteractiveSession,
  getIsRemoteMode,
} from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isEnvTruthy } from '../../utils/envUtils.js'

const RESTART_FEATURE_FLAG = 'tengu_fancy_wand'

/** Official 2.1.337 `w9n` (`E9n() && sTs()`). */
export function isRestartCommandEnabled(opts?: {
  isTTY?: boolean
  platform?: NodeJS.Platform
  isNonInteractive?: boolean
  isRemote?: boolean
  flagEnabled?: boolean
}): boolean {
  const isTTY =
    opts?.isTTY ?? Boolean(process.stdout.isTTY && process.stdin.isTTY)
  if (!isTTY) return false
  const platform = opts?.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') return false
  if (opts?.isNonInteractive ?? getIsNonInteractiveSession()) return false
  if (opts?.isRemote ?? getIsRemoteMode()) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_RESTART)) return false
  const flagEnabled =
    opts?.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE(RESTART_FEATURE_FLAG, false) === true
  return flagEnabled
}

const restart = {
  type: 'local',
  name: 'restart',
  aliases: ['update'],
  get description() {
    return 'Restart Claude Code and keep this session'
  },
  supportsNonInteractive: false,
  isEnabled: () => isRestartCommandEnabled(),
  get isHidden() {
    return !isRestartCommandEnabled()
  },
  fleetHostCall: async ({ relaunch }) => {
    await relaunch()
  },
  load: () => import('./update.js'),
} satisfies Command

export default restart
