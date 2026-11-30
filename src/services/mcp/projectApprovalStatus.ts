import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { getProjectPathForConfig } from '../../utils/config.js'
import { isSettingSourceEnabled } from '../../utils/settings/constants.js'
import {
  getSettings_DEPRECATED,
  hasSkipDangerousModePermissionPrompt,
} from '../../utils/settings/settings.js'
import { isSessionRejectedMcpServer } from './mcpSessionApprovedServers.js'
import { normalizeNameForMCP } from './normalization.js'

/**
 * #2186: Exact name matcher for project (`.mcp.json`) MCP server approvals.
 * Approval entries written in another spelling no longer silently match;
 * they ask again.
 */
export function matchesProjectMcpApprovalName(
  configuredEntry: string,
  serverName: string,
): boolean {
  return configuredEntry === serverName
}

/**
 * Sticky matcher for project `.mcp.json` denials (`disabledMcpjsonServers`):
 * exact match, or normalized match for non-plugin servers.
 */
function matchesProjectMcpDenialName(
  configuredEntry: string,
  serverName: string,
): boolean {
  if (configuredEntry === serverName) return true
  if (
    configuredEntry.startsWith('plugin:') ||
    serverName.startsWith('plugin:')
  ) {
    return false
  }
  return (
    normalizeNameForMCP(configuredEntry) === normalizeNameForMCP(serverName)
  )
}

/**
 * Strict project MCP approval status from settings only.
 * Official 2.1.196+: used by `claude mcp list` / `mcp get` so pending
 * project (.mcp.json) servers are shown without being spawned.
 * Does NOT auto-approve for bypassPermissions / non-interactive sessions.
 */
export function getProjectMcpServerStatusStrict(
  serverName: string,
): 'approved' | 'rejected' | 'pending' {
  const settings = getSettings_DEPRECATED()

  if (
    settings?.disabledMcpjsonServers?.some(name =>
      matchesProjectMcpDenialName(name, serverName),
    )
  ) {
    return 'rejected'
  }

  // #2186: enabledMcpjsonServers approvals require an exact server name match.
  if (
    settings?.enabledMcpjsonServers?.some(name =>
      matchesProjectMcpApprovalName(name, serverName),
    ) ||
    settings?.enableAllProjectMcpServers
  ) {
    return 'approved'
  }

  return 'pending'
}

export function getProjectMcpServerStatus(
  serverName: string,
): 'approved' | 'rejected' | 'pending' {
  const strict = getProjectMcpServerStatusStrict(serverName)
  if (strict !== 'pending') {
    return strict
  }

  // persistFailed "don't use" never reaches disabledMcpjsonServers. Keep the
  // session reject so plugin MCP does not start, and Te does not re-prompt.
  if (isSessionRejectedMcpServer(getProjectPathForConfig(), serverName)) {
    return 'rejected'
  }

  // In bypass permissions mode (--dangerously-skip-permissions), there's no way
  // to show an approval popup. Auto-approve if projectSettings is enabled since
  // the user has explicitly chosen to bypass all permission checks.
  // SECURITY: We intentionally only check skipDangerousModePermissionPrompt via
  // hasSkipDangerousModePermissionPrompt(), which reads from userSettings/localSettings/
  // flagSettings/policySettings but NOT projectSettings (repo-level .claude/settings.json).
  // This is intentional: a repo should not be able to accept the bypass dialog on behalf of
  // users. We also do NOT check getSessionBypassPermissionsMode() here because
  // sessionBypassPermissionsMode can be set from project settings before the dialog is shown,
  // which would allow RCE attacks via malicious project settings.
  if (
    hasSkipDangerousModePermissionPrompt() &&
    isSettingSourceEnabled('projectSettings')
  ) {
    return 'approved'
  }

  // In non-interactive mode (SDK, claude -p, piped input), there's no way to
  // show an approval popup. Auto-approve if projectSettings is enabled since:
  // 1. The user/developer explicitly chose to run in this mode
  // 2. For SDK, projectSettings is off by default - they must explicitly enable it
  // 3. For -p mode, the help text warns to only use in trusted directories
  if (
    getIsNonInteractiveSession() &&
    isSettingSourceEnabled('projectSettings')
  ) {
    return 'approved'
  }

  return 'pending'
}
