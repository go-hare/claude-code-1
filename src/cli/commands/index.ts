import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import { registerGatewayCommand } from '../handlers/gateway.js'
import { registerVscodeExtensionHostCommands } from '../handlers/vscodeExtensionHost.js'
import { registerWorkspaceTrustCommand } from '../handlers/workspaceTrust.js'
import { registerWorktreeHookCommand } from '../handlers/worktreeHook.js'
import { registerAgentAutonomyCommands } from './agentAutonomyCommands.js'
import { registerAuthCommands } from './authCommands.js'
import { registerMaintenanceCommands } from './maintenanceCommands.js'
import { registerMcpCommands } from './mcpCommands.js'
import { registerPluginCommands } from './pluginCommands.js'

export function registerAllSubcommands(program: CommanderCommand): void {
  // Official 2.1.331: `claude gateway --config <path>`
  registerGatewayCommand(program)

  // densable 2.1.283 AXn + 2.1.331 `edit-hook` — hidden VS Code extension stdin JSON commands.
  registerVscodeExtensionHostCommands(program)
  registerWorkspaceTrustCommand(program)
  registerWorktreeHookCommand(program)

  registerMcpCommands(program)
  registerAuthCommands(program)
  registerPluginCommands(program)
  registerAgentAutonomyCommands(program)
  registerMaintenanceCommands(program)
}
