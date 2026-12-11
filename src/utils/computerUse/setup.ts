import { buildComputerUseTools } from '@ant/computer-use-mcp'
import { join } from 'path'
import { buildMcpToolName } from '../../services/mcp/mcpStringUtils.js'
import type { ScopedMcpServerConfig } from '../../services/mcp/types.js'

import { isInBundledMode } from '../bundledMode.js'
import { distRoot } from '../distRoot.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { CLI_CU_CAPABILITIES, COMPUTER_USE_MCP_SERVER_NAME } from './common.js'
import {
  getChicagoCoordinateMode,
  getChicagoEnabled,
  resetComputerUseGatesOnCredentialsChange,
} from './gates.js'

type ComputerUseSetupHostState = {
  registeredConfig: ScopedMcpServerConfig | undefined
  isGuideStanding: (() => boolean) | undefined
  onEnabledAfterLogin:
    | ((setup: {
        mcpConfig: Record<string, ScopedMcpServerConfig>
        allowedTools: string[]
      }) => void)
    | undefined
}

const setupHostSlot = new HostSlot<ComputerUseSetupHostState>(() => ({
  registeredConfig: undefined,
  isGuideStanding: undefined,
  onEnabledAfterLogin: undefined,
}))

export function setComputerUsePostLoginCallback(
  cb: ComputerUseSetupHostState['onEnabledAfterLogin'],
): void {
  setupHostSlot.of(getBootstrapSessionHost()).onEnabledAfterLogin = cb
}

/**
 * Official 2.1.340 (#135 `recheckAfterCredentialsChange`): re-evaluate
 * Computer Use availability immediately after sign-in so users do not need
 * to restart Claude Code to gain access to Computer Use.
 */
export function recheckComputerUseAfterCredentialsChange(): {
  enabled: boolean
  newlyRegistered: boolean
  mcpConfig?: Record<string, ScopedMcpServerConfig>
  allowedTools?: string[]
} {
  resetComputerUseGatesOnCredentialsChange()
  const enabled = getChicagoEnabled()
  if (!enabled) {
    return { enabled: false, newlyRegistered: false }
  }
  const state = setupHostSlot.of(getBootstrapSessionHost())
  if (state.registeredConfig !== undefined) {
    return { enabled: true, newlyRegistered: false }
  }
  const result = setupComputerUseMCP()
  state.onEnabledAfterLogin?.(result)
  return {
    enabled: true,
    newlyRegistered: true,
    mcpConfig: result.mcpConfig,
    allowedTools: result.allowedTools,
  }
}

export function getComputerUseRegisteredConfig():
  | ScopedMcpServerConfig
  | undefined {
  return setupHostSlot.of(getBootstrapSessionHost()).registeredConfig
}

export function setComputerUseGuideStandingResolver(
  resolver: (() => boolean) | undefined,
): void {
  setupHostSlot.of(getBootstrapSessionHost()).isGuideStanding = resolver
}

/**
 * Official 2.1.334 (#82, gold `ud().isGuideStanding?.() === true`): returns true
 * when the bundled `computer-use` skill guide is available so initial MCP
 * instructions can use the compact summary until Claude invokes the skill.
 */
export function isComputerUseGuideStanding(): boolean {
  const state = setupHostSlot.of(getBootstrapSessionHost())
  return state.isGuideStanding?.() === true
}

export function _resetComputerUseSetupStateForTesting(): void {
  const state = setupHostSlot.of(getBootstrapSessionHost())
  state.registeredConfig = undefined
  state.isGuideStanding = undefined
}

/**
 * Build the dynamic MCP config + allowed tool names. Mirror of
 * `setupClaudeInChrome`. The `mcp__computer-use__*` tools are added to
 * `allowedTools` so they bypass the normal permission prompt — the package's
 * `request_access` handles approval for the whole session.
 *
 * The MCP layer isn't ceremony: the API backend detects `mcp__computer-use__*`
 * tool names and emits a CU availability hint into the system prompt
 * (COMPUTER_USE_MCP_AVAILABILITY_HINT in the anthropic repo). Built-in tools
 * with different names wouldn't trigger it. Cowork uses the same names for the
 * same reason (apps/desktop/src/main/local-agent-mode/systemPrompt.ts:314).
 */
export function setupComputerUseMCP(): {
  mcpConfig: Record<string, ScopedMcpServerConfig>
  allowedTools: string[]
} {
  const allowedTools = buildComputerUseTools(
    CLI_CU_CAPABILITIES,
    getChicagoCoordinateMode(),
  ).map(t => buildMcpToolName(COMPUTER_USE_MCP_SERVER_NAME, t.name))

  // command/args are never spawned — client.ts intercepts by name and
  // uses the in-process server. The config just needs to exist with
  // type 'stdio' to hit the right branch. Mirrors Chrome's setup.
  const args = isInBundledMode()
    ? ['--computer-use-mcp']
    : [join(distRoot, 'cli.js'), '--computer-use-mcp']

  const config: ScopedMcpServerConfig = {
    type: 'stdio',
    command: process.execPath,
    args,
    scope: 'dynamic',
  } as const

  setupHostSlot.of(getBootstrapSessionHost()).registeredConfig = config

  return {
    mcpConfig: {
      [COMPUTER_USE_MCP_SERVER_NAME]: config,
    },
    allowedTools,
  }
}
