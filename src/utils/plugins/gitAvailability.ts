/**
 * Utility for checking git availability.
 *
 * Git is required for installing GitHub-based marketplaces. This module
 * provides a memoized check to determine if git is available on the system.
 */

import { existsSync, lstatSync, readdirSync, statSync } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { isAbsolute, join } from 'path'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { which } from '../which.js'

/**
 * Official 2.1.334 (#543) `cUn` — returned when a mod/caller invokes macOS's
 * `/usr/bin/git` xcrun shim without Xcode Command Line Tools installed, so we
 * refuse cleanly without triggering macOS's GUI CLT install dialog.
 */
export const MACOS_GIT_NOT_INSTALLED_MESSAGE =
  'git is not installed on this Mac. To install it, run xcode-select --install, then try again.'

export type MacOsGitShimProbeDeps = {
  platform?: NodeJS.Platform
  existsSync?: (p: string) => boolean
  statSync?: (p: string, opts: { throwIfNoEntry: false }) => unknown
  lstatSync?: (p: string, opts: { throwIfNoEntry: false }) => unknown
  readdirSync?: (p: string) => string[]
}

/**
 * Official 2.1.334 (#543) `cZe` — returns true when invoking `command` with
 * `env` would hit macOS's `/usr/bin/git` xcrun shim with no Xcode CLT or
 * Xcode.app installed (which pops up the macOS developer tools dialog).
 */
export function isMacOsMissingGitShim(
  command: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  deps?: MacOsGitShimProbeDeps,
): boolean {
  const platform = deps?.platform ?? process.platform
  if (platform !== 'darwin') return false
  if (env.DEVELOPER_DIR) return false
  const checkExists = deps?.existsSync ?? existsSync
  const checkStat = deps?.statSync ?? statSync
  const checkLstat = deps?.lstatSync ?? lstatSync
  const readDir = deps?.readdirSync ?? readdirSync
  try {
    const resolved = command.includes('/')
      ? command
      : (env.PATH ?? '')
          .split(':')
          .filter(dir => isAbsolute(dir))
          .map(dir => join(dir, command))
          .find(candidate => checkExists(candidate))
    return (
      resolved === '/usr/bin/git' &&
      checkStat('/Library/Developer/CommandLineTools', {
        throwIfNoEntry: false,
      }) === undefined &&
      checkLstat('/var/db/xcode_select_link', {
        throwIfNoEntry: false,
      }) === undefined &&
      !readDir('/Applications').some(entry => /^Xcode.*\.app$/i.test(entry))
    )
  } catch {
    return false
  }
}

/**
 * Check if a command is available in PATH.
 *
 * Uses which to find the actual executable without executing it.
 * This is a security best practice to avoid executing arbitrary code
 * in untrusted directories.
 *
 * @param command - The command to check for
 * @returns True if the command exists and is executable
 */
async function isCommandAvailable(command: string): Promise<boolean> {
  try {
    return !!(await which(command))
  } catch {
    return false
  }
}

async function checkGitAvailableUncached(): Promise<boolean> {
  return isCommandAvailable('git')
}

const checkGitAvailableHostSlot = new HostSlot(() =>
  memoize(checkGitAvailableUncached),
)
const checkGitAvailableImpl = (() =>
  checkGitAvailableHostSlot.of(getBootstrapSessionHost())()) as ReturnType<
  typeof memoize<typeof checkGitAvailableUncached>
>
Object.defineProperty(checkGitAvailableImpl, 'cache', {
  get() {
    return checkGitAvailableHostSlot.of(getBootstrapSessionHost()).cache
  },
  set(next) {
    checkGitAvailableHostSlot.of(getBootstrapSessionHost()).cache = next
  },
  configurable: true,
  enumerable: true,
})

/**
 * Check if git is available on the system.
 *
 * This is memoized per SessionHost so repeated calls within a host return the
 * cached result. Git availability is unlikely to change during a single CLI
 * session.
 *
 * Only checks PATH — does not exec git. On macOS this means the /usr/bin/git
 * xcrun shim passes even without Xcode CLT installed; callers that hit
 * `xcrun: error:` at exec time should call markGitUnavailable() so the rest
 * of the session behaves as though git is absent.
 *
 * @returns True if git is installed and executable
 */
export const checkGitAvailable = checkGitAvailableImpl

/**
 * Force the memoized git-availability check to return false for the rest of
 * the session.
 *
 * Call this when a git invocation fails in a way that indicates the binary
 * exists on PATH but cannot actually run — the macOS xcrun shim being the
 * main case (`xcrun: error: invalid active developer path`). Subsequent
 * checkGitAvailable() calls then short-circuit to false, so downstream code
 * that guards on git availability skips cleanly instead of failing repeatedly
 * with the same exec error.
 *
 * lodash memoize uses a no-arg cache key of undefined.
 */
export function markGitUnavailable(): void {
  checkGitAvailable.cache?.set?.(undefined, Promise.resolve(false))
}

/**
 * Clear the git availability cache.
 * Used for testing purposes.
 */
export function clearGitAvailabilityCache(): void {
  checkGitAvailable.cache?.clear?.()
}
