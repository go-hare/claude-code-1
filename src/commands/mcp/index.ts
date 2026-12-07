import type { Command, LocalJSXCommandContext } from '../../commands.js'
import { isVisibleMcpServerForInlineCommand } from '../../services/mcp/mcpReconnectRemedy.js'

const MCP_INLINE_ACTIONS: ReadonlyArray<{
  value: 'reconnect' | 'enable' | 'disable'
  description: string
}> = [
  { value: 'reconnect', description: 'Reconnect a server' },
  { value: 'enable', description: 'Turn a server on' },
  { value: 'disable', description: 'Turn a server off' },
]

function describeMcpServerStatus(client: { type: string }): string | undefined {
  if (client.type === 'failed') return 'failed'
  if (client.type === 'needs-auth') return 'needs sign-in'
  return undefined
}

/**
 * Official 2.1.337 (#2, `chunk-dw375w2h.js`):
 * Tab/typeahead argument completions for `/mcp [reconnect|enable|disable (<server>|all)]`.
 */
export async function getMcpArgumentCompletions(
  args: string,
  context: LocalJSXCommandContext,
): Promise<
  Array<{
    value: string
    description?: string
    isFinal?: boolean
    appendSpace?: boolean
  }>
> {
  const hasTrailingSpace = /\s$/.test(args)
  const trimmed = args.trim()
  const tokens = trimmed === '' ? [] : trimmed.split(/\s+/)

  if (tokens.length === 0 || (tokens.length === 1 && !hasTrailingSpace)) {
    const prefix = (tokens[0] ?? '').toLowerCase()
    return MCP_INLINE_ACTIONS.filter(a => a.value.startsWith(prefix)).map(
      a => ({
        value: a.value,
        description: a.description,
        appendSpace: true,
      }),
    )
  }

  const action = tokens[0]
  if (!MCP_INLINE_ACTIONS.some(a => a.value === action)) {
    return []
  }

  const precedingServerTokens = hasTrailingSpace
    ? tokens.slice(1)
    : tokens.slice(1, -1)
  const currentServerToken = hasTrailingSpace ? '' : (tokens.at(-1) ?? '')
  const typedServerPrefix = precedingServerTokens.map(t => `${t} `).join('')
  const lowerPrefix = `${typedServerPrefix}${currentServerToken}`.toLowerCase()

  const clients = (context.getAppState().mcp.clients ?? []).filter(
    client =>
      isVisibleMcpServerForInlineCommand(client) &&
      client.name !== 'ide' &&
      client.name !== 'all' &&
      client.name === client.name.trim().split(/\s+/).join(' '),
  )

  const candidates: Array<{
    value: string
    description?: string
    isFinal: boolean
  }> = [
    ...clients
      .filter(client => (client.type === 'disabled') === (action === 'enable'))
      .map(client => ({
        value: client.name,
        description: describeMcpServerStatus(client),
        isFinal: true,
      })),
    {
      value: 'all',
      description:
        action === 'reconnect'
          ? 'Servers that failed or need sign-in'
          : undefined,
      isFinal: true,
    },
  ]

  return candidates
    .filter(
      c =>
        c.value.toLowerCase().startsWith(lowerPrefix) &&
        c.value.startsWith(typedServerPrefix),
    )
    .map(c => ({
      ...c,
      value: c.value.slice(typedServerPrefix.length),
    }))
}

const mcp = {
  type: 'local-jsx',
  name: 'mcp',
  description: 'Manage MCP servers',
  immediate: true,
  argumentHint: '[reconnect|enable|disable (<server>|all)]',
  getArgumentCompletions: (args, context) =>
    getMcpArgumentCompletions(args, context),
  load: () => import('./mcp.js'),
} satisfies Command

export default mcp
