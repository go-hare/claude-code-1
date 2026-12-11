import type { LocalCommandResult } from '../../types/command.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import {
  CHANGELOG_URL,
  fetchAndStoreChangelog,
  getAllReleaseNotes,
  getRecentReleaseNotes,
  getStoredChangelog,
} from '../../utils/releaseNotes.js'

function formatReleaseNotes(
  notes: ReadonlyArray<readonly [string, readonly string[]]>,
): string {
  return notes
    .map(([version, entries]) => {
      const header = `Version ${version}:`
      const bulletPoints = entries.map(note => `· ${note}`).join('\n')
      return `${header}\n${bulletPoints}`
    })
    .join('\n\n')
}

/**
 * Official 2.1.345 (#349): filter changelog entries by search query (case-
 * insensitive match against version string or bullet text).
 */
export function filterChangelogNotes(
  notes: ReadonlyArray<readonly [string, readonly string[]]>,
  query: string,
): Array<[string, string[]]> {
  const needle = query.trim().toLowerCase()
  if (!needle) return notes.map(([v, b]) => [v, [...b]])
  const filtered: Array<[string, string[]]> = []
  for (const [version, bullets] of notes) {
    if (version.toLowerCase().includes(needle)) {
      filtered.push([version, [...bullets]])
      continue
    }
    const matchingBullets = bullets.filter(b =>
      b.toLowerCase().includes(needle),
    )
    if (matchingBullets.length > 0) {
      filtered.push([version, matchingBullets])
    }
  }
  return filtered
}

export async function call(args?: string): Promise<LocalCommandResult> {
  // Try to fetch the latest changelog with a 500ms timeout
  let rawChangelog = ''
  try {
    const timeoutPromise = new Promise<void>((_, reject) => {
      setTimeout(rej => rej(new Error('Timeout')), 500, reject)
    })

    await Promise.race([fetchAndStoreChangelog(), timeoutPromise])
    rawChangelog = await getStoredChangelog()
  } catch {
    // Either fetch failed or timed out - just use cached notes
    rawChangelog = await getStoredChangelog()
  }

  const allNotes = getAllReleaseNotes(rawChangelog)
  if (allNotes.length === 0) {
    return {
      type: 'text',
      value: `See the full changelog at: ${CHANGELOG_URL}`,
    }
  }

  const searchQuery = (args ?? '').trim()
  if (searchQuery) {
    const matches = filterChangelogNotes(allNotes, searchQuery)
    if (matches.length === 0) {
      return {
        type: 'text',
        value: `No changelog entries matching "${searchQuery}".`,
      }
    }
    return {
      type: 'text',
      value: formatReleaseNotes(matches),
    }
  }

  // Official 2.1.345 (#349): default to what's new since the user's last seen
  // version when available, falling back to full release notes.
  const lastSeen = getGlobalConfig().lastReleaseNotesSeen
  const currentVersion =
    typeof MACRO !== 'undefined' && MACRO?.VERSION
      ? MACRO.VERSION
      : allNotes[0]![0]
  const sinceLast =
    lastSeen && lastSeen !== currentVersion
      ? getRecentReleaseNotes(currentVersion, lastSeen, rawChangelog)
      : []
  if (currentVersion && lastSeen !== currentVersion) {
    try {
      saveGlobalConfig(prev => ({
        ...prev,
        lastReleaseNotesSeen: currentVersion,
      }))
    } catch {
      // ignore config write errors in read-only environments
    }
  }

  if (sinceLast.length > 0) {
    return {
      type: 'text',
      value: `What's new since v${lastSeen}:\n\n${sinceLast.map(n => `· ${n}`).join('\n')}`,
    }
  }

  return { type: 'text', value: formatReleaseNotes(allNotes) }
}
