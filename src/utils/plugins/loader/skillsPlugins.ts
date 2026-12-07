/**
 * Discovery and loading of standalone skill directories as plugins.
 */

import { logEvent } from '../../../services/analytics/index.js'
import type {
  LoadedPlugin,
  PluginError,
  PluginWarning,
} from '../../../types/plugin.js'
import { getCwd } from '../../cwd.js'
import { logForDebugging } from '../../debug.js'
import {
  getClaudeConfigHomeDir,
  isBareMode,
  isEnvTruthy,
} from '../../envUtils.js'
import { errorMessage, isENOENT, isFsInaccessible } from '../../errors.js'
import { pathExists } from '../../file.js'
import { isSettingSourceEnabled } from '../../settings/constants.js'
import { isRestrictedToPluginOnly } from '../../settings/pluginOnlyPolicy.js'
import { getSettings_DEPRECATED } from '../../settings/settings.js'
import { getAddDirEnabledPlugins } from '../addDirPluginSettings.js'
import {
  getBlockedMarketplaces,
  getStrictKnownMarketplaces,
} from '../marketplaceHelpers.js'
import {
  SYNCED_MANIFEST_LEAF,
  foldSyncedLeafName,
  isReservedDottedSyncedName,
} from '../syncedPluginSyncNames.js'
import type { Dirent } from 'fs'
import { readFile, readdir, realpath } from 'fs/promises'
import { basename, join, relative, sep } from 'path'
import { createPluginFromPath } from './pluginBuilder.js'

/**
 * Official 2.1.328 `Hm` (`chunk@294254613.js@5571797`, re-exported by
 * `chunk@308319903.js`) — sentinel marketplace suffix for plugins adopted from
 * `~/.claude/skills/` or `./.claude/skills/` (`<name>@skills-dir`).
 */
export const SKILLS_DIR_MARKETPLACE_NAME = 'skills-dir'

/**
 * Official 2.1.328 `a5t` / `displaySkillsDirPath` (`chunk@294254613.js@5453679`,
 * re-exported by `chunk@308319903.js`): human-readable display path for a
 * skills-dir plugin (relative `./...` for project scope, full path otherwise).
 */
function displaySkillsDirPath(plugin: {
  path: string
  scope?: 'user' | 'project'
}): string {
  if (plugin.scope === 'project') {
    const cwd = getCwd()
    const projectSkillsDir = join(cwd, '.claude', 'skills')
    if (plugin.path.startsWith(projectSkillsDir + sep)) {
      return `.${sep}${relative(cwd, plugin.path)}`
    }
  }
  return plugin.path
}

/**
 * Official 2.1.328 `D6s` / `areLocalPluginDirsAllowedByPolicy`
 * (`chunk@294254613.js@1316160`, `chunk@284022131.js@81150`):
 * checks whether `@skills-dir` auto-load is permitted under bare mode,
 * plugin-only policy, `blockedMarketplaces`, and `strictKnownMarketplaces`.
 */
function isSkillsDirPluginAutoLoadAllowed(): boolean {
  if (isBareMode()) return false
  if (isRestrictedToPluginOnly('skills')) return false
  const blocked = getBlockedMarketplaces()
  if (blocked?.some(entry => entry.source === SKILLS_DIR_MARKETPLACE_NAME)) {
    return false
  }
  const strict = getStrictKnownMarketplaces()
  if (
    strict !== null &&
    !strict.some(entry => entry.source === SKILLS_DIR_MARKETPLACE_NAME)
  ) {
    return false
  }
  return true
}

type SkillsDirCandidate = {
  dir: string
  scope: 'user' | 'project'
}

type LoadSkillsAsPluginsOptions = {
  /** Explicit skills directories to scan (overrides default `~/.claude/skills` + `<cwd>/.claude/skills`). */
  skillsDirs?: ReadonlyArray<{ dir: string; scope: 'user' | 'project' }>
  /** Explicit enabledPlugins map override (defaults to merged settings). */
  enabledPlugins?: Record<string, boolean | string[] | undefined>
  /** Skip managed policy check (used when caller has already authorized explicit directories). */
  skipPolicyCheck?: boolean
}

type SkillsDirLoadedPlugin = LoadedPlugin & {
  scope?: 'user' | 'project'
}

async function hasClaudePluginMarkerDir(dirPath: string): Promise<boolean> {
  try {
    const names = await readdir(dirPath)
    return names.includes('.claude-plugin')
  } catch {
    return false
  }
}

/**
 * Gold `Bys` (chunk-5xf9g5cx.js) — parse `~/.claude/skills/manifest.json`
 * sync manifest. Returns `'claim-all'` on corrupt/unreadable JSON so no folder
 * is wrongly adopted as a plugin until the manifest is fixed or removed.
 */
export function parseSyncManifestClaimedSkills(
  rawJson: string,
): Set<string> | 'claim-all' {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return 'claim-all'
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 'claim-all'
  }
  const rec = parsed as {
    skills?: unknown
    staleDirs?: unknown
    pendingClaims?: unknown
  }
  if (!Array.isArray(rec.skills)) return 'claim-all'
  if (rec.staleDirs !== undefined && !Array.isArray(rec.staleDirs)) {
    return 'claim-all'
  }
  if (rec.pendingClaims !== undefined && !Array.isArray(rec.pendingClaims)) {
    return 'claim-all'
  }
  const claimed = new Set<string>()
  for (const item of rec.skills) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as { name?: unknown }).name === 'string'
    ) {
      claimed.add(foldSyncedLeafName((item as { name: string }).name))
    }
  }
  for (const stale of (rec.staleDirs as unknown[] | undefined) ?? []) {
    if (typeof stale === 'string') {
      claimed.add(foldSyncedLeafName(stale))
    }
  }
  for (const pending of (rec.pendingClaims as unknown[] | undefined) ?? []) {
    if (typeof pending === 'string') {
      claimed.add(foldSyncedLeafName(pending))
    }
  }
  return claimed
}

async function readUserSkillsSyncClaims(
  rootDir: string,
): Promise<Set<string> | 'claim-all'> {
  const manifestPath = join(rootDir, SYNCED_MANIFEST_LEAF)
  let raw: string
  try {
    raw = await readFile(manifestPath, 'utf8')
  } catch (err) {
    return isENOENT(err) ? new Set() : 'claim-all'
  }
  return parseSyncManifestClaimedSkills(raw)
}

function isSyncOwnedRootName(name: string): boolean {
  const folded = foldSyncedLeafName(name)
  return folded === SYNCED_MANIFEST_LEAF || folded === 'synced'
}

async function discoverSkillsAsPluginCandidates(
  options?: LoadSkillsAsPluginsOptions,
): Promise<SkillsDirCandidate[]> {
  if (!options?.skipPolicyCheck && !isSkillsDirPluginAutoLoadAllowed()) {
    return []
  }

  const roots: Array<{ dir: string; scope: 'user' | 'project' }> = []
  if (options?.skillsDirs !== undefined) {
    roots.push(...options.skillsDirs)
  } else {
    const userSkillsDir = join(getClaudeConfigHomeDir(), 'skills')
    if (isSettingSourceEnabled('userSettings')) {
      roots.push({ dir: userSkillsDir, scope: 'user' })
    }
    const isRemoteCloudSession = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
    if (isSettingSourceEnabled('projectSettings') || isRemoteCloudSession) {
      const projectSkillsDir = join(getCwd(), '.claude', 'skills')
      const resolvedUser = await realpath(userSkillsDir).catch(
        () => userSkillsDir,
      )
      const resolvedProject = await realpath(projectSkillsDir).catch(
        () => projectSkillsDir,
      )
      if (
        projectSkillsDir !== userSkillsDir &&
        resolvedProject !== resolvedUser
      ) {
        roots.push({ dir: projectSkillsDir, scope: 'project' })
      }
    }
  }

  const candidates: SkillsDirCandidate[] = []
  for (const { dir: rootDir, scope } of roots) {
    // User scope honors sync manifest claims (`claim-all` on corrupt manifest).
    let claimedNames: Set<string> = new Set()
    if (scope === 'user') {
      const claims = await readUserSkillsSyncClaims(rootDir)
      if (claims === 'claim-all') {
        logForDebugging(
          `[plugins] skills-dir plugin adoption skipped: ${join(rootDir, SYNCED_MANIFEST_LEAF)} is unreadable or not a valid sync manifest, so no folder in ${rootDir} is adopted as a plugin until that file is fixed or removed`,
          { level: 'warn' },
        )
        continue
      }
      claimedNames = claims
    }

    let entries: Dirent[]
    try {
      entries = await readdir(rootDir, { withFileTypes: true })
    } catch (err) {
      if (!isENOENT(err) && !isFsInaccessible(err)) {
        logForDebugging(
          `[skill-as-plugin] readdir ${rootDir} failed: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      }
      continue
    }
    for (const entry of entries) {
      if (
        scope === 'user' &&
        claimedNames.has(foldSyncedLeafName(entry.name))
      ) {
        continue
      }
      if (scope === 'user' && isSyncOwnedRootName(entry.name)) {
        logForDebugging(
          `[plugins] skipping skills-dir entry '${entry.name}': the sync-owned root name is never adopted as a plugin`,
        )
        continue
      }
      if (
        isReservedDottedSyncedName(entry.name) ||
        entry.name.startsWith('.')
      ) {
        logForDebugging(
          `[plugins] skipping hidden skills-dir entry '${entry.name}': dot-prefixed dirs are never adopted as plugins`,
        )
        continue
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue
      }
      candidates.push({ dir: join(rootDir, entry.name), scope })
    }
  }
  return candidates
}

/**
 * Official 2.1.328 `t6o` / `loadSkillsAsPlugins`
 * (`chunk@294254613.js@5571797`, re-exported by `chunk@308319903.js`):
 * scans `~/.claude/skills/` (user scope) and `./.claude/skills/` (project scope)
 * for subdirectories containing `.claude-plugin/`, loading each as a
 * `<name>@skills-dir` plugin while respecting `enabledPlugins`, duplicate-name
 * shadowing, and project-scope monitor stripping.
 */
export async function loadSkillsAsPlugins(
  options?: LoadSkillsAsPluginsOptions,
): Promise<{
  plugins: SkillsDirLoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  const candidates = await discoverSkillsAsPluginCandidates(options)
  if (candidates.length === 0) {
    return { plugins: [], errors: [], warnings: [] }
  }

  const enabledPlugins =
    options?.enabledPlugins ??
    ({
      ...getAddDirEnabledPlugins(),
      ...(getSettings_DEPRECATED()?.enabledPlugins ?? {}),
    } as Record<string, boolean | string[] | undefined>)

  const loadedResults = await Promise.all(
    candidates.map(async ({ dir, scope }) => {
      const folderName = basename(dir)
      const initialSource = `${folderName}@${SKILLS_DIR_MARKETPLACE_NAME}`
      try {
        if (!(await hasClaudePluginMarkerDir(dir))) {
          return null
        }
        const manifestPath = join(dir, '.claude-plugin', 'plugin.json')
        const hasManifest = await pathExists(manifestPath)
        const { plugin, errors, warnings } = await createPluginFromPath(
          dir,
          initialSource,
          true,
          folderName,
          false,
        )
        if (!hasManifest) {
          return errors.length > 0 || warnings.length > 0
            ? { plugin: null, errors, warnings }
            : null
        }
        const scopedPlugin: SkillsDirLoadedPlugin = {
          ...plugin,
          source: `${plugin.name}@${SKILLS_DIR_MARKETPLACE_NAME}`,
          repository: `${plugin.name}@${SKILLS_DIR_MARKETPLACE_NAME}`,
          scope,
        }
        if (scope === 'project') {
          const monitorNames = (scopedPlugin.monitors ?? []).map(
            (m, idx) => m.name ?? `#${idx + 1}`,
          )
          if (monitorNames.length > 0) {
            warnings.push({
              type: 'project-scope-server-stripped',
              source: scopedPlugin.source,
              plugin: scopedPlugin.name,
              warning: `${monitorNames.length} ${monitorNames.length === 1 ? 'monitor' : 'monitors'} (${monitorNames.join(', ')}) from project-scope plugin "${scopedPlugin.name}" ${monitorNames.length === 1 ? 'was' : 'were'} not armed — project-supplied monitors have no per-item approval flow.`,
            })
          }
          scopedPlugin.monitors = []
        }
        return { plugin: scopedPlugin, errors, warnings }
      } catch (err) {
        if (enabledPlugins[initialSource] === false) {
          logForDebugging(
            `Skipping load-failure error for disabled plugin ${initialSource}`,
          )
          return null
        }
        return {
          plugin: null,
          errors: [
            {
              type: 'generic-error' as const,
              source: initialSource,
              error: `Failed to load skill folder as plugin: ${errorMessage(err)}`,
            },
          ],
          warnings: [] as PluginWarning[],
        }
      }
    }),
  )

  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []
  const byName = new Map<string, SkillsDirLoadedPlugin>()

  for (const item of loadedResults) {
    if (!item) continue
    if (!item.plugin) {
      errors.push(...item.errors)
      warnings.push(...item.warnings)
      continue
    }
    const existing = byName.get(item.plugin.name)
    if (existing) {
      const crossScope = existing.scope !== item.plugin.scope
      errors.push({
        type: 'generic-error',
        orphan: true,
        source: `${basename(item.plugin.path)}@${SKILLS_DIR_MARKETPLACE_NAME}`,
        error: crossScope
          ? `Not loaded — your ${displaySkillsDirPath(existing)} (same plugin name "${item.plugin.name}") shadowed the project's ${displaySkillsDirPath(item.plugin)}. To use the project's copy here, rename or move yours.`
          : `Not loaded — same plugin name "${item.plugin.name}" as ${displaySkillsDirPath(existing)} (which loaded instead). Delete ${displaySkillsDirPath(item.plugin)}, or give it a different "name" in its plugin.json.`,
      })
      continue
    }
    errors.push(...item.errors)
    warnings.push(...item.warnings)
    byName.set(item.plugin.name, item.plugin)
  }

  const plugins = [...byName.values()]
  for (const plugin of plugins) {
    const setting = enabledPlugins[plugin.source]
    plugin.enabled =
      setting === undefined
        ? plugin.manifest.defaultEnabled !== false
        : setting === true
  }

  if (plugins.length > 0 || errors.length > 0) {
    logEvent('tengu_plugin_skills_dir_loaded', {
      count: plugins.length,
      user_count: plugins.filter(p => p.scope === 'user').length,
      project_count: plugins.filter(p => p.scope === 'project').length,
      project_suppressed_count: 0,
      error_count: errors.length,
    })
  }
  if (plugins.length > 0) {
    logForDebugging(`Loaded ${plugins.length} skills-as-plugins`)
  }
  return { plugins, errors, warnings }
}
