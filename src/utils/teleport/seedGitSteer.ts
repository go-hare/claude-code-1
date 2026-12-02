/**
 * densable `_583` `pXo` / `fXo` — refuse a seed upload when a settings
 * file a cloud session can reach names (or once named) a steered env key.
 * Gold: gold-forged-pXo.txt / gold-forged-fXo.txt / gold-forged-G4n.txt /
 * gold-forged-q4n.txt / gold-forged-V4n.txt / gold-forged-bCt.txt /
 * gold-forged-W4n.txt / gold-forged-Xr.txt
 *
 * Xr is `_705` `h` / getSettingsForSource — shared loader, not reimplemented.
 * G4n nested skips (more accept): `yn` (flagSettingsFilePinnedContent),
 * `bn` (legacy local path `Y(p())`), `_n` (flagSettingsExpectedContent).
 * V4n `j()` startup env is unset here — official `if(n===void 0)return`.
 */

import { join } from 'path'
import { getFlagSettingsPath } from '../../bootstrap/state.js'
import { uniq } from '../array.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { getAppliedGlobalConfigEnv } from '../managedEnv.js'
import {
  getSettingsFilePathForSource,
  getSettingsForSource,
  parseSettingsFile,
} from '../settings/settings.js'
import { SETTING_SOURCES, type SettingSource } from '../settings/constants.js'
import { findDriftedEnvKey } from './seedGitEnvSnapshot.js'

/** densable `K` / TCt `W4n` */
export const SEED_STEER_HOME_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'CLAUDE_CODE_USE_COWORK_PLUGINS',
] as const

/** densable `Lt` */
const SEED_STEER_TMP_KEYS = [
  'CLAUDE_CODE_TMPDIR',
  'TMPDIR',
  'TEMP',
  'TMP',
] as const

/** densable `Pi` / TCt `bCt` */
export const SEED_STEER_KEYS = [
  ...SEED_STEER_HOME_KEYS,
  ...SEED_STEER_TMP_KEYS,
  'XDG_CONFIG_HOME',
  'PATH',
  'GIT_EXEC_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
] as const

/** densable `Se` + optional `flagSettings` when `--settings` is configured. */
const CLOUD_REACHABLE_BASE_SOURCES = [
  'projectSettings',
  'localSettings',
] as const satisfies readonly SettingSource[]

function getCloudReachableSources(): readonly SettingSource[] {
  return getFlagSettingsPath() !== undefined
    ? [...CLOUD_REACHABLE_BASE_SOURCES, 'flagSettings']
    : CLOUD_REACHABLE_BASE_SOURCES
}

const REACHABLE =
  'a settings file a cloud session could reach (this repository\u2019s .claude/settings.json or .claude/settings.local.json, or a --settings file)'

export type SeedSteerHit =
  | { kind: 'unreadable' }
  | { kind: 'names'; name: string }
  | { kind: 'moved'; name: string }

export type SeedSteerWorkTree = {
  workTree: string
}

/** densable `q` / `hn(e)` — `En` is parseSettingsFile; missing file (`settings===null && errors.length===0`) is readable. */
function settingsFileUnreadable(path: string): boolean {
  const { settings, errors } = parseSettingsFile(path)
  if (settings === null && errors.length === 0) return false
  return settings === null || errors.some(error => error.severity !== 'warning')
}

/**
 * densable `wia` / `Ri` / `G4n`.
 * `yn` / `bn` / `_n` unlocked — n and t stay undefined (more accept).
 */
function settingsFilesUnreadable(layout: SeedSteerWorkTree): boolean {
  const paths = uniq(
    [
      ...getCloudReachableSources().map(source =>
        getSettingsFilePathForSource(source),
      ),
      join(layout.workTree, '.claude', 'settings.json'),
      join(layout.workTree, '.claude', 'settings.local.json'),
    ].filter((path): path is string => path !== undefined),
  )
  return paths.some(path => settingsFileUnreadable(path))
}

/**
 * densable `Rn` / `V4n` — detect post-startup drift in steered env keys
 * against the pre-settings startup snapshot.
 */
function driftedSteerEnv(keys: readonly string[]): string | undefined {
  const trustedOverlay: NodeJS.ProcessEnv = { ...getAppliedGlobalConfigEnv() }
  if (findDriftedEnvKey(SEED_STEER_HOME_KEYS) === undefined) {
    const cloudReachable = getCloudReachableSources()
    const trustedSources = SETTING_SOURCES.filter(
      source => !cloudReachable.includes(source),
    )
    for (const source of trustedSources) {
      const env = getSettingsForSource(source)?.env
      if (env && typeof env === 'object') {
        Object.assign(trustedOverlay, env)
      }
    }
  }
  return findDriftedEnvKey(keys, {
    allowTrustedOverlay: true,
    trustedOverlay,
    strictKeys: SEED_STEER_HOME_KEYS,
  })
}

/** densable `fXo` */
export function formatSeedSteerRefuse(hit: SeedSteerHit): string {
  if (hit.kind === 'unreadable') {
    return `Not uploading this working tree this way: ${REACHABLE} could not be parsed, so what it sets cannot be checked. Fix or remove it (see /status), then restart Claude Code.`
  }
  const home = (SEED_STEER_HOME_KEYS as readonly string[]).includes(
    hit.name.toUpperCase(),
  )
  if (hit.kind === 'names') {
    return home
      ? `Not uploading this working tree this way: ${REACHABLE} names ${hit.name}, which decides where your own settings are found. Remove it there (set it in the shell if you need it), then restart Claude Code.`
      : `Not uploading this working tree this way: ${REACHABLE} names ${hit.name}, and the upload's own git runs would have to trust what it names. Set it in your user settings (~/.claude/settings.json), managed settings or the shell instead (or pass the settings inline), then restart Claude Code.`
  }
  return home
    ? `Not uploading this working tree this way: ${hit.name} was changed by a settings file after Claude Code started; it decides where your own settings are found, so the upload only trusts the value the process was started with. Set it in the shell rather than in a settings file, then restart Claude Code.`
    : `Not uploading this working tree this way: ${hit.name} was set by ${REACHABLE} that no longer names it, and the upload's own git runs would still have to trust it. Keep it out of those files and restart Claude Code.`
}

/** densable `pXo` */
export function refuseSeedSteerEnv(
  layout: SeedSteerWorkTree,
): SeedSteerHit | null {
  const keys = SEED_STEER_KEYS as readonly string[]
  try {
    if (settingsFilesUnreadable(layout)) return { kind: 'unreadable' }
    for (const source of getCloudReachableSources()) {
      const name = Object.keys(getSettingsForSource(source)?.env ?? {}).find(
        key => keys.includes(key.toUpperCase()),
      )
      if (name !== undefined) return { kind: 'names', name }
    }
    const moved = driftedSteerEnv(keys)
    return moved === undefined ? null : { kind: 'moved', name: moved }
  } catch (error) {
    logForDebugging(
      `[gitBundle] could not read the repository's settings: ${errorMessage(error)}`,
    )
    return { kind: 'unreadable' }
  }
}
