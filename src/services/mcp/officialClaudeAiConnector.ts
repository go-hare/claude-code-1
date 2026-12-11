import type { ScopedMcpServerConfig } from './types.js'

/**
 * densable 2.1.248 `_bt(e)` — plugin-sourced MCP config.
 * `return e?.pluginSource!==void 0`
 */
export function hasMcpPluginSource(
  config: { pluginSource?: string } | null | undefined,
): boolean {
  return config?.pluginSource !== undefined
}

/**
 * densable 2.1.248 `ebn(e)` — official claude.ai connector heading.
 * `if(e.type!=="claudeai-proxy")return!1`
 * `return e.scope==="claudeai"||e.scope==="dynamic"&&!_bt(e)`
 *
 * Project `.mcp.json` `type: claudeai-proxy` stays in its scope heading
 * (Project MCPs), not the trusted `claude.ai` bucket.
 */
export function isOfficialClaudeAiConnector(
  config: Pick<ScopedMcpServerConfig, 'type' | 'scope' | 'pluginSource'>,
): boolean {
  if (config.type !== 'claudeai-proxy') return false
  return (
    config.scope === 'claudeai' ||
    (config.scope === 'dynamic' && !hasMcpPluginSource(config))
  )
}

/**
 * #253 (2.1.341): Policy token for org-limited claude.ai connectors whose
 * tools must ask before every use when lacking an explicit per-tool rule.
 */
export const BUILTIN_TOOL_POLICY_ASK_SESSION = 'BUILTIN_TOOL_POLICY_ASK_SESSION'

export type OrgLimitedConnectorConfig = Pick<
  ScopedMcpServerConfig,
  'type' | 'scope' | 'pluginSource'
> & {
  orgLimited?: boolean
  claudeAiConnectorBlock?: boolean
  connectorPolicy?: 'allow' | 'ask' | 'deny'
}

export function isOrgLimitedClaudeAiConnector(
  config: OrgLimitedConnectorConfig | null | undefined,
): boolean {
  if (!config || !isOfficialClaudeAiConnector(config)) return false
  return (
    config.orgLimited === true ||
    config.claudeAiConnectorBlock === true ||
    config.connectorPolicy === 'ask'
  )
}

/**
 * #253 (2.1.341): For an org-limited claude.ai connector, any tool lacking an
 * explicit per-tool allow/deny setting must ask before every use instead of
 * auto-allowing via broad server/wildcard rules.
 */
export function shouldAskBeforeClaudeAiConnectorToolUse(options: {
  serverConfig: OrgLimitedConnectorConfig | null | undefined
  fullToolName: string
  explicitPerToolAllowRules?: readonly string[]
  explicitPerToolDenyRules?: readonly string[]
}): { behavior: 'ask'; reason: 'org_limited_claudeai_connector' } | null {
  if (!isOrgLimitedClaudeAiConnector(options.serverConfig)) {
    return null
  }
  const hasExplicitAllow =
    options.explicitPerToolAllowRules?.includes(options.fullToolName) === true
  const hasExplicitDeny =
    options.explicitPerToolDenyRules?.includes(options.fullToolName) === true
  if (hasExplicitAllow || hasExplicitDeny) {
    return null
  }
  return {
    behavior: 'ask',
    reason: 'org_limited_claudeai_connector',
  }
}
