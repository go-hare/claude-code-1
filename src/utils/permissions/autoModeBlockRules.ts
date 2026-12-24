/**
 * Official 2.1.353 (#243): Format block rules from user/project/managed
 * settings (`permissions.deny`, `autoMode.soft_deny`, `autoMode.hard_deny`)
 * so Claude sees them in auto mode on EVERY provider (not just first-party)
 * and avoids running into blocked actions unnecessarily.
 */

import type { ToolPermissionContext } from '../../Tool.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'

const AUTO_MODE_DEFAULTS_SENTINEL = '$defaults'
const DEFAULT_MAX_RULES_CHARS = 8_000

export type CollectedAutoModeBlockRules = {
  permissionsDeny: string[]
  softDeny: string[]
  hardDeny: string[]
}

function dedupeClean(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || trimmed === AUTO_MODE_DEFAULTS_SENTINEL) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Collect active block rules from `toolPermissionContext.alwaysDenyRules`
 * (`permissions.deny`) and merged settings (`autoMode.soft_deny`,
 * `autoMode.hard_deny`). Works identically on every API provider.
 */
export function collectAutoModeBlockRules(
  permissionContext?: Pick<ToolPermissionContext, 'alwaysDenyRules'>,
  settingsOverride?: {
    permissions?: { deny?: readonly string[] }
    autoMode?: {
      soft_deny?: readonly string[]
      hard_deny?: readonly string[]
      deny?: readonly string[]
    }
  },
): CollectedAutoModeBlockRules {
  const settings = settingsOverride ?? getSettings_DEPRECATED()
  const contextDenyRules: string[] = []
  if (permissionContext?.alwaysDenyRules) {
    for (const rules of Object.values(permissionContext.alwaysDenyRules)) {
      if (Array.isArray(rules)) {
        for (const r of rules) {
          if (typeof r === 'string') contextDenyRules.push(r)
        }
      }
    }
  }
  const settingsDenyRules = Array.isArray(settings?.permissions?.deny)
    ? settings.permissions.deny
    : []

  const autoModeSettings = settings?.autoMode as
    | {
        soft_deny?: readonly string[]
        hard_deny?: readonly string[]
        deny?: readonly string[]
      }
    | undefined

  const softDenyRaw = [
    ...(Array.isArray(autoModeSettings?.soft_deny)
      ? autoModeSettings.soft_deny
      : []),
    ...(Array.isArray(autoModeSettings?.deny) ? autoModeSettings.deny : []),
  ]
  const hardDenyRaw = Array.isArray(autoModeSettings?.hard_deny)
    ? autoModeSettings.hard_deny
    : []

  return {
    permissionsDeny: dedupeClean([...contextDenyRules, ...settingsDenyRules]),
    softDeny: dedupeClean(softDenyRaw),
    hardDeny: dedupeClean(hardDenyRaw),
  }
}

/**
 * Format collected block rules into the `## Auto mode rules` prompt section.
 * Returns `null` when no block rules are configured.
 */
export function formatAutoModeBlockRulesSection(
  rules: CollectedAutoModeBlockRules,
  maxChars: number = DEFAULT_MAX_RULES_CHARS,
): string | null {
  const permissionsDeny = dedupeClean(rules.permissionsDeny)
  const softDeny = dedupeClean(rules.softDeny)
  const hardDeny = dedupeClean(rules.hardDeny)

  const totalCount = permissionsDeny.length + softDeny.length + hardDeny.length
  if (totalCount === 0) {
    return null
  }

  const lines: string[] = ['## Auto mode rules']
  let currentLength = lines[0]!.length
  let omitted = 0

  const appendGroup = (header: string, entries: readonly string[]): void => {
    if (entries.length === 0) return
    const headerBlock = `\n${header}`
    let headerAdded = false
    for (let i = 0; i < entries.length; i++) {
      const itemLine = `- ${entries[i]!}`
      const additionLen =
        (headerAdded ? 0 : headerBlock.length + 1) + itemLine.length + 1
      if (currentLength + additionLen > maxChars) {
        omitted += entries.length - i
        return
      }
      if (!headerAdded) {
        lines.push(headerBlock)
        currentLength += headerBlock.length + 1
        headerAdded = true
      }
      lines.push(itemLine)
      currentLength += itemLine.length + 1
    }
  }

  appendGroup(
    'Blocked by auto mode unless the user explicitly asks for them (autoMode.soft_deny):',
    softDeny,
  )
  appendGroup(
    "Always blocked. The user's yes does not lift these; only a settings change does:",
    hardDeny,
  )
  appendGroup('Denied tool calls, as tool or tool(pattern):', permissionsDeny)

  if (omitted > 0) {
    lines.push(
      `\nRules not shown here for length, and still in force: ${omitted}`,
    )
  }

  return lines.join('\n')
}
