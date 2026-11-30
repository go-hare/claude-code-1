import {
  type Command as CommanderCommand,
  Option,
} from '@commander-js/extra-typings'
import { registerMcpAddCommand } from '../../commands/mcp/addCommand.js'
import { isXaaEnabled } from '../../services/mcp/xaaIdpLogin.js'
import { registerMcpXaaCommands } from '../handlers/mcpXaa.js'
import { createSortedHelpConfig } from './shared.js'

export function registerMcpCommands(program: CommanderCommand): void {
  const mcp = program
    .command('mcp')
    .description('Configure and manage MCP servers')
    .configureHelp(createSortedHelpConfig())
    .enablePositionalOptions()

  mcp
    .command('serve')
    .description(`Start the Claude Code MCP server`)
    .option('-d, --debug', 'Enable debug mode', () => true)
    .option(
      '--verbose',
      'Override verbose mode setting from config',
      () => true,
    )
    .addOption(
      new Option('--transport <transport>', 'Transport for MCP JSON-RPC')
        .choices(['stdio', 'http'] as const)
        .default('stdio' as const),
    )
    .option(
      '--port <port>',
      'Port to listen on with --transport http (default 0 picks a free port; 127.0.0.1 only)',
    )
    .addOption(
      new Option(
        '--result-format <format>',
        'Tool result content: raw (JSON of the tool output) or rendered (the text the model would see)',
      )
        .choices(['raw', 'rendered'] as const)
        .default('raw' as const),
    )
    .option(
      '--session-tunnel',
      'With --transport http --port 28471: dial the session tunnel that relays tool calls; reads one line of JSON (session id, token, API address) from standard input',
    )
    .action(
      async ({
        debug,
        verbose,
        transport,
        port,
        resultFormat,
        sessionTunnel,
      }: {
        debug?: boolean
        verbose?: boolean
        transport?: 'stdio' | 'http'
        port?: string
        resultFormat?: 'raw' | 'rendered'
        sessionTunnel?: boolean
      }) => {
        const { mcpServeHandler } = await import('../handlers/mcp.js')
        await mcpServeHandler({
          debug,
          verbose,
          transport,
          port,
          resultFormat,
          sessionTunnel,
        })
      },
    )

  // Register the mcp add subcommand (extracted for testability)
  registerMcpAddCommand(mcp)
  const mcpAddSubcommand = mcp.commands.find(c => c.name() === 'add')
  if (
    mcpAddSubcommand &&
    !mcpAddSubcommand.options.some(o => o.long === '--web')
  ) {
    mcpAddSubcommand.addOption(
      new Option(
        '--web',
        'Add the server as a claude.ai connector instead of to local config',
      ).hideHelp(),
    )
  }

  if (isXaaEnabled()) {
    // Supersedes legacy registerMcpXaaIdpCommand(mcp) with chunk #2465 handler module
    registerMcpXaaCommands(mcp)
  }

  mcp
    .command('remove <name>')
    .description('Remove an MCP server')
    .option(
      '-s, --scope <scope>',
      'Configuration scope (local, user, or project) - if not specified, removes from whichever scope it exists in',
    )
    .action(async (name: string, options: { scope?: string }) => {
      const { mcpRemoveHandler } = await import('../handlers/mcp.js')
      await mcpRemoveHandler(name, options)
    })

  mcp
    .command('list')
    .description(
      'List configured MCP servers. Note: The workspace trust dialog is skipped and stdio servers from .mcp.json are spawned for health checks. Only use this command in directories you trust.',
    )
    .action(async () => {
      const { mcpListHandler } = await import('../handlers/mcp.js')
      await mcpListHandler()
    })

  mcp
    .command('get <name>')
    .description(
      'Get details about an MCP server. Note: The workspace trust dialog is skipped and stdio servers from .mcp.json are spawned for health checks. Only use this command in directories you trust.',
    )
    .action(async (name: string) => {
      const { mcpGetHandler } = await import('../handlers/mcp.js')
      await mcpGetHandler(name)
    })

  // Official 2.1.186
  mcp
    .command('login <name>')
    .description(
      'Authenticate with an MCP server (HTTP, SSE, or claude.ai connector)',
    )
    .option(
      '--no-browser',
      'Print the authorization URL instead of opening a browser (for SSH/headless sessions — paste the redirect URL back when prompted)',
    )
    .action(async (name: string, options: { browser?: boolean }) => {
      const { mcpLoginHandler } = await import('../handlers/mcp.js')
      await mcpLoginHandler(name, options)
    })

  mcp
    .command('logout <name>')
    .description('Clear stored OAuth credentials for an MCP server')
    .action(async (name: string) => {
      const { mcpLogoutHandler } = await import('../handlers/mcp.js')
      await mcpLogoutHandler(name)
    })

  mcp
    .command('add-json <name> <json>')
    .description(
      'Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string, or - to read it from stdin',
    )
    .option(
      '-s, --scope <scope>',
      'Configuration scope (local, user, or project)',
      'local',
    )
    .option(
      '--client-secret',
      'Prompt for OAuth client secret (or set MCP_CLIENT_SECRET env var)',
    )
    .action(
      async (
        name: string,
        json: string,
        options: { scope?: string; clientSecret?: true },
      ) => {
        const { mcpAddJsonHandler } = await import('../handlers/mcp.js')
        await mcpAddJsonHandler(name, json, options)
      },
    )

  mcp
    .command('add-from-claude-desktop')
    .description('Import MCP servers from Claude Desktop (Mac and WSL only)')
    .option(
      '-s, --scope <scope>',
      'Configuration scope (local, user, or project)',
      'local',
    )
    .action(async (options: { scope?: string }) => {
      const { mcpAddFromDesktopHandler } = await import('../handlers/mcp.js')
      await mcpAddFromDesktopHandler(options)
    })

  mcp
    .command('reset-project-choices')
    .description(
      'Reset all approved and rejected project-scoped (.mcp.json) servers within this project',
    )
    .action(async () => {
      const { mcpResetChoicesHandler } = await import('../handlers/mcp.js')
      await mcpResetChoicesHandler()
    })
}
