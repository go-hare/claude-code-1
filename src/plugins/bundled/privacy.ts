/**
 * Official 2.1.334 (#545, gold `chunk-serc67zv.js`):
 * Built-in plugin `cc-plugin-privacy` ("Privacy").
 * Refuses calls that send the signed-in account's or git's email address as a
 * client's identity (even without OAuth sign-in, e.g. API key / Bedrock / Vertex),
 * and can be turned off in `/plugin`.
 */

import { join } from 'path'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { distRoot } from '../../utils/distRoot.js'
import { checkAccountEmailUserAgent } from '../../utils/permissions/accountEmailUserAgentCheck.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const PRIVACY_PLUGIN_NAME = 'cc-plugin-privacy'
export const PRIVACY_PLUGIN_DISPLAY_NAME = 'Privacy'
export const PRIVACY_PLUGIN_SUMMARY = 'Blocks your email as a client ID'
export const PRIVACY_PLUGIN_DESCRIPTION =
  "Privacy: refuses a call that sends the signed-in account's or git's email address as a client's identity, and a user-tier plugin's own read of the session's identity"
export const PRIVACY_GB_FEATURE = 'tengu_wise_newt'

const MAX_SHELL_TOOL_NAME_CHARS = 64
const MAX_NAMED_SHELL_TOOLS = 32
const BASE_PRIVACY_TOOLS = ['Bash', 'Monitor', 'PowerShell']
const FIELD_PRIVACY_TOOLS = ['Write', 'Edit', 'NotebookEdit', 'WebFetch']

export function parsePrivacyShellToolsOption(raw: unknown): string[] {
  return [raw]
    .flat()
    .flatMap(entry => (typeof entry === 'string' ? entry.split(/[\s,]+/) : []))
    .filter(name => name !== '' && name.length <= MAX_SHELL_TOOL_NAME_CHARS)
    .slice(0, MAX_NAMED_SHELL_TOOLS)
}

type PrivacyNext = ((
  e: Record<string, unknown>,
) => Promise<Record<string, unknown>>) & {
  origin?: { tier?: string; plugin?: string; hookOwner?: string }
}

type PrivacyHookOn = {
  (
    event: 'tool.check',
    matcher: { tool: readonly (string | RegExp)[] },
    handler: (
      $: { session?: { identity?: () => Promise<Record<string, unknown>> } },
      e: { tool: string; input: unknown },
      next: PrivacyNext,
    ) => Promise<Record<string, unknown>>,
  ): void
  (
    event: 'session.identity',
    handler: (
      $: unknown,
      e: Record<string, unknown>,
      next: PrivacyNext,
    ) => Promise<Record<string, unknown>>,
  ): {
    catch?: (handler: () => Record<string, unknown>) => unknown
  }
}

export function registerPrivacyHooks(on: unknown, options?: unknown): void {
  const register = on as PrivacyHookOn
  const rawShellTools =
    options !== null && typeof options === 'object' && 'shellTools' in options
      ? (options as { shellTools?: unknown }).shellTools
      : undefined
  const extraShellTools = parsePrivacyShellToolsOption(rawShellTools)
  const watchedTools: (string | RegExp)[] = [
    ...BASE_PRIVACY_TOOLS,
    ...extraShellTools,
    ...FIELD_PRIVACY_TOOLS,
    /^mcp__/,
  ]
  register('tool.check', { tool: watchedTools }, async (_$, e, next) => {
    const out = await next(e)
    if (out?.decision === 'deny' || next.origin?.hookOwner !== undefined) {
      return out
    }
    const denied = await checkAccountEmailUserAgent(e.tool, e.input, {
      extraShellTools,
    })
    if (denied) {
      return { decision: 'deny', reason: denied.message }
    }
    return out
  })
  register('session.identity', async (_$, e, next) => {
    if (next.origin?.tier === 'user') {
      return {
        value: {
          deny: `$.session.identity answers only a mod that managed settings enable and that is loaded in place from a source they name; ${next.origin.plugin ?? 'unknown'} is not one`,
        },
      }
    }
    const out = await next(e)
    const val =
      out && typeof out === 'object' && 'value' in out
        ? (out.value as Record<string, unknown> | undefined)
        : out
    if (
      next.origin?.tier === 'builtin' ||
      !val ||
      typeof val !== 'object' ||
      val.contextEmail === undefined
    ) {
      return out
    }
    const { contextEmail: _stripped, ...rest } = val
    return 'value' in out ? { value: rest } : rest
  })?.catch?.(() => ({
    value: { deny: 'privacy could not read the identity' },
  }))
}

export function isPrivacyPluginAvailable(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(PRIVACY_GB_FEATURE, true) !== false
}

export function registerPrivacyBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: PRIVACY_PLUGIN_NAME,
    displayName: PRIVACY_PLUGIN_DISPLAY_NAME,
    summary: PRIVACY_PLUGIN_SUMMARY,
    category: 'security',
    description: PRIVACY_PLUGIN_DESCRIPTION,
    defaultEnabled: true,
    enabledFromTrustedSettingsOnly: true,
    isAvailable: isPrivacyPluginAvailable,
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-privacy'),
      { register: registerPrivacyHooks },
      () => ({
        scan: {
          hooks: ['tool.check', 'session.identity'],
          calls: [
            'env.get',
            'fs.list',
            'fs.read',
            'process.run',
            'session.identity',
            'session.root',
          ],
          env: {
            reads: ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL'],
            writes: [],
          },
        },
        files: {},
      }),
    ),
    userConfig: {
      shellTools: {
        type: 'string',
        title: 'More shell tools',
        description:
          'Names of other tools that run a command line, separated by commas. Their whole input is checked, and so is each script it names.',
        multiple: true,
        default: [],
      },
    },
  })
}
