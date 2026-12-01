/**
 * Pure project-directory trust latch helpers (`aq` / `Omt` / `EUe`) extracted
 * from `src/commands/cd/cdCommand.tsx` so `src/utils/` does not invert into
 * `src/commands/`.
 */
import { resolve } from 'path'
import { getGlobalConfig, isPathTrusted, saveGlobalConfig } from './config.js'
import { findCanonicalGitRootUncached } from './git.js'
import { normalizePathForConfigKey } from './path.js'

/**
 * densable Frn / aq — project config key for trust latch.
 * `aMe(I8e(dir) ?? resolve(dir))` where I8e = findCanonicalGitRootUncached
 * (densable RYt/W9). Uncached so a negative LRU from "dir first seen before
 * repo existed" cannot pin the wrong (non-repo) trust key (2.1.234 #23).
 * No findGitRoot fallback (densable only uses canonical git root).
 */
export function projectTrustConfigKey(directory: string): string {
  return normalizePathForConfigKey(
    findCanonicalGitRootUncached(directory) ?? resolve(directory),
  )
}

/** densable Omt — persist hasTrustDialogAccepted under aq(directory). */
export function acceptTrustForDirectory(directory: string): void {
  const key = projectTrustConfigKey(directory)
  saveGlobalConfig(current => {
    const existing = current.projects?.[key]
    if (existing?.hasTrustDialogAccepted) return current
    return {
      ...current,
      projects: {
        ...current.projects,
        [key]: {
          allowedTools: existing?.allowedTools ?? [],
          mcpContextUris: existing?.mcpContextUris ?? [],
          mcpServers: existing?.mcpServers ?? {},
          projectOnboardingSeenCount: existing?.projectOnboardingSeenCount ?? 0,
          ...existing,
          hasTrustDialogAccepted: true,
        },
      },
    }
  })
}

/**
 * densable EUe — trusted if aq(dir) is latched, else ancestor walk (isPathTrusted).
 * skipCanonicalKeyProbe skips the aq first probe (densable option).
 */
export function isDirectoryTrusted(
  directory: string,
  opts?: { skipCanonicalKeyProbe?: boolean },
): boolean {
  if (!opts?.skipCanonicalKeyProbe) {
    const config = getGlobalConfig()
    if (
      config.projects?.[projectTrustConfigKey(directory)]
        ?.hasTrustDialogAccepted
    ) {
      return true
    }
  }
  return isPathTrusted(directory)
}
