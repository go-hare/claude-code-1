/**
 * Official 2.1.334 (gold `chunk-rmnammdv.js`, #158/#177):
 * Built-in plugin `cc-plugin-hipaa-default` ("HIPAA default").
 * Refuses a plugin's or settings hook's own call to a blocked MCP tool or to
 * any tool/file/process covered by a managed deny rule (or unread ceiling),
 * unless the caller is core or organization-owned.
 */

import { join } from 'path'
import { distRoot } from '../../utils/distRoot.js'
import { isHipaaPolicy } from '../../utils/midConversationSystem.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import {
  BUILTIN_MARKETPLACE_NAME,
  registerBuiltinPlugin,
} from '../builtinPlugins.js'

export const HIPAA_DEFAULT_PLUGIN_NAME = 'cc-plugin-hipaa-default'
export const HIPAA_DEFAULT_PLUGIN_ID = `${HIPAA_DEFAULT_PLUGIN_NAME}@${BUILTIN_MARKETPLACE_NAME}`
export const HIPAA_DEFAULT_PLUGIN_DISPLAY_NAME = 'HIPAA default'
export const HIPAA_DEFAULT_PLUGIN_SUMMARY = 'Applies admin blocks to plugins'
export const HIPAA_DEFAULT_PLUGIN_DESCRIPTION =
  "HIPAA: refuses a plugin's or a settings hook's own call to an MCP tool that an administrator blocked, or to any tool, file or process where a managed deny rule covers the call, unless it is the organization's"

type HipaaOrigin = {
  tier?: string
  isOrganizations?: boolean
  provenance?: string
}

const CLAUDE_SETTINGS_PATH_RE =
  /\/\.claude(\/(settings(\.local)?|cowork_settings)\.json)?$/

export function blockedToolRefusal(
  tool: string,
  origin: HipaaOrigin | undefined,
): { decision: 'deny'; reason: string } | undefined {
  if (origin?.tier === 'core' || origin?.isOrganizations === true) {
    return undefined
  }
  return {
    decision: 'deny',
    reason: `${tool} is blocked by your organization or role, or switched off for this session.`,
  }
}

export function unreadCeilingRefusal(
  tool: string,
  origin: HipaaOrigin | undefined,
): { decision: 'deny'; reason: string } | undefined {
  if (origin?.tier === 'core' || origin?.isOrganizations === true) {
    return undefined
  }
  return {
    decision: 'deny',
    reason: `${tool} could not be checked against the rules set by your organization or for this session.`,
  }
}

export function directCallRefusal(
  event: {
    tool: string
    ceiling?: string
    op?: string
    input?: Record<string, unknown>
  },
  origin: HipaaOrigin | undefined,
): { decision: 'deny'; reason: string } | undefined {
  const fn =
    event.ceiling === 'deny' ? blockedToolRefusal : unreadCeilingRefusal
  const filePath =
    typeof event.input?.file_path === 'string' ? event.input.file_path : ''
  if (
    origin?.tier === 'builtin' ||
    (origin?.provenance === 'cc-plugin-sec-default@builtin' &&
      event.op === 'fs.stat' &&
      CLAUDE_SETTINGS_PATH_RE.test(filePath))
  ) {
    return undefined
  }
  return fn(event.tool, origin)
}

type HipaaNext = ((e: Record<string, unknown>) => Promise<unknown>) & {
  origin?: HipaaOrigin
}

type HipaaHookOn = (
  event: string,
  matcher: Record<string, unknown>,
  handler: ($: unknown, e: Record<string, unknown>, next: HipaaNext) => unknown,
) => {
  catch?: (
    handler: (
      $: unknown,
      e: Record<string, unknown>,
      next: HipaaNext,
    ) => unknown,
  ) => unknown
}

export function registerHipaaDefaultHooks(on: unknown): void {
  const register = on as HipaaHookOn
  const handleDeny = (
    _$: unknown,
    e: Record<string, unknown>,
    next: HipaaNext,
  ) => blockedToolRefusal(String(e.tool ?? ''), next.origin) ?? next(e)
  const handleUnread = (
    _$: unknown,
    e: Record<string, unknown>,
    next: HipaaNext,
  ) => unreadCeilingRefusal(String(e.tool ?? ''), next.origin) ?? next(e)
  const handleDirect = (
    _$: unknown,
    e: Record<string, unknown>,
    next: HipaaNext,
  ) =>
    directCallRefusal(
      {
        tool: String(e.tool ?? ''),
        ceiling: typeof e.ceiling === 'string' ? e.ceiling : undefined,
        op: typeof e.op === 'string' ? e.op : undefined,
        input:
          typeof e.input === 'object' && e.input !== null
            ? (e.input as Record<string, unknown>)
            : undefined,
      },
      next.origin,
    ) ?? next(e)

  register('tool.check', { ceiling: 'deny' }, handleDeny)?.catch?.(handleDeny)
  register('tool.check', { isCeilingUnread: true }, handleUnread)?.catch?.(
    handleUnread,
  )
  const directOpRe = /^(fs|process)\./
  register(
    'tool.check',
    { op: directOpRe, ceiling: 'deny' },
    handleDirect,
  )?.catch?.(handleDirect)
  register(
    'tool.check',
    { op: directOpRe, isCeilingUnread: true },
    handleDirect,
  )?.catch?.(handleDirect)
}

export function isHipaaDefaultPluginAvailable(): boolean {
  return isHipaaPolicy()
}

export function registerHipaaDefaultBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: HIPAA_DEFAULT_PLUGIN_NAME,
    displayName: HIPAA_DEFAULT_PLUGIN_DISPLAY_NAME,
    summary: HIPAA_DEFAULT_PLUGIN_SUMMARY,
    category: 'security',
    description: HIPAA_DEFAULT_PLUGIN_DESCRIPTION,
    defaultEnabled: true,
    enabledFromTrustedSettingsOnly: true,
    enabledFromPolicyOnly: true,
    isAvailable: isHipaaDefaultPluginAvailable,
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-hipaa-default'),
      {
        register: registerHipaaDefaultHooks,
      },
      () => ({
        scan: {
          hooks: ['tool.check'],
          calls: [],
        },
        files: {},
      }),
    ),
  })
}
