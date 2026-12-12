/**
 * Plugin `${CLAUDE_PLUGIN_ROOT}` substitution for `subagentStatusLine.command`
 * and schema-compatibility stub after 2.1.323 (#2210) removal.
 */
import type { EffortValue } from './effort.js'
import { substitutePluginVariables } from './plugins/pluginOptionsStorage.js'

export type SubagentStatusTaskRow = {
  id: string
  name: string | undefined
  type: string
  /** 2.1.293 #286: custom/built-in subagent type so scripts can tell types apart. */
  agentType: string
  status: string
  description: string
  label: string
  startTime: number
  model: string | undefined
  /** densable 214: agent definition / task effort for status-line scripts */
  effort: EffortValue | undefined
  contextWindowSize: number | undefined
  tokenCount: number
  tokenSamples: number[]
  cwd: string
}

/**
 * #1788: Substitute `${CLAUDE_PLUGIN_ROOT}` (and `${CLAUDE_PLUGIN_DATA}` when
 * `pluginSource` is provided) in a plugin-provided `subagentStatusLine.command`.
 */
export function substituteSubagentStatusLineCommand(
  command: string,
  pluginRoot: string,
  pluginSource?: string,
): string {
  return substitutePluginVariables(command, {
    path: pluginRoot,
    source: pluginSource,
  })
}

/**
 * #1788: Return plugin settings with `${CLAUDE_PLUGIN_ROOT}` substituted in
 * `subagentStatusLine.command` when present.
 */
export function substitutePluginSubagentStatusLine(
  settings: Record<string, unknown>,
  plugin: { path: string; source?: string },
): Record<string, unknown> {
  const cfg = settings.subagentStatusLine
  if (
    cfg &&
    typeof cfg === 'object' &&
    (cfg as { type?: unknown }).type === 'command' &&
    typeof (cfg as { command?: unknown }).command === 'string'
  ) {
    const record = cfg as { type: 'command'; command: string }
    const substituted = substituteSubagentStatusLineCommand(
      record.command,
      plugin.path,
      plugin.source,
    )
    if (substituted !== record.command) {
      return {
        ...settings,
        subagentStatusLine: {
          ...record,
          command: substituted,
        },
      }
    }
  }
  return settings
}

/**
 * Official 2.1.323 (#2210): `subagentStatusLine` setting has been removed.
 * Subagent rows always use the default look; settings files holding the key
 * still load without validation errors.
 */
export function getSubagentStatusLineCommand(
  _pluginRoot?: string,
): string | undefined {
  void _pluginRoot
  return undefined
}
