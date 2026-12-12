/**
 * Official 2.1.337 `CLAUDE_CODE_PLUGIN_RULES` subsystem
 * (`chunk-rq3jrbz0.js@3933+`, `chunk-whq6dad7.js@28687,32496`, `chunk-872997pb.js@5608774,5642336,6305316`).
 *
 * Parses a JSON map `{ [pluginName]: ruleText }` from `CLAUDE_CODE_PLUGIN_RULES`
 * in remote/container sessions (`CLAUDE_CODE_REMOTE_SESSION_ID` or
 * `CLAUDE_CODE_CONTAINER_ID`), deduplicates rules already present in prior
 * messages by `## ${name}\n${rule}`, and emits `{ type: 'plugin_rules', names, rules }`
 * attachments for active plugins.
 */
import { isEnvTruthy } from '../envUtils.js'

export type PluginRulesAttachment = {
  type: 'plugin_rules'
  names: string[]
  rules: string[]
}

const MCP_TOOL_PREFIX = 'mcp__'

/** Official `SCe` — true when running in a remote session or container. */
export function hasRemoteSessionOrContainerId(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(
    env.CLAUDE_CODE_REMOTE_SESSION_ID || env.CLAUDE_CODE_CONTAINER_ID,
  )
}

/** Official `b` — raw `CLAUDE_CODE_PLUGIN_RULES` JSON string when remote/container active. */
export function getRawPluginRulesEnv(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!hasRemoteSessionOrContainerId(env)) return undefined
  const raw = env.CLAUDE_CODE_PLUGIN_RULES
  return raw ? raw : undefined
}

/** Official `tpi` — whether `CLAUDE_CODE_PLUGIN_RULES` is configured for this session. */
export function isPluginRulesConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getRawPluginRulesEnv(env) !== undefined
}

/** Official `j1n` — attachments disabled or simple mode active in process env. */
export function isPluginRulesDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isEnvTruthy(env.CLAUDE_CODE_DISABLE_ATTACHMENTS) ||
    isEnvTruthy(env.CLAUDE_CODE_SIMPLE)
  )
}

/**
 * Official `Ffl` (`chunk-whq6dad7.js@32496`):
 * When `CLAUDE_CODE_PLUGIN_RULES` is set in a remote/container session,
 * `CLAUDE_CODE_DISABLE_ATTACHMENTS` and `CLAUDE_CODE_SIMPLE` cannot be
 * overridden via untrusted env/settings maps.
 */
export function isPluginRulesBlockedEnvOverride(
  envName: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const upper = envName.toUpperCase()
  return (
    (upper === 'CLAUDE_CODE_DISABLE_ATTACHMENTS' ||
      upper === 'CLAUDE_CODE_SIMPLE') &&
    Boolean(env.CLAUDE_CODE_PLUGIN_RULES && hasRemoteSessionOrContainerId(env))
  )
}

/** Official `S` — parse JSON map of `{ pluginName: nonEmptyRuleString }`. */
export function parsePluginRulesMap(
  raw: string | undefined = getRawPluginRulesEnv(),
): Map<string, string> {
  if (!raw) return new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Map()
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return new Map()
  }
  const result = new Map<string, string>()
  for (const [name, rule] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    if (typeof rule === 'string' && rule.trim() !== '') {
      result.set(name, rule)
    }
  }
  return result
}

/** Official `R$a` — canonical per-plugin rule heading used for dedup & prompt formatting. */
export function formatPluginRuleEntry(name: string, rule: string): string {
  return `## ${name}\n${rule}`
}

/** Official `pId` — validate `(names, rules)` pairs against the active rules map. */
export function validatePluginRulesAttachment(
  attachment: Pick<PluginRulesAttachment, 'names' | 'rules'>,
  rulesMap: ReadonlyMap<string, string> = parsePluginRulesMap(),
): Array<[string, string]> {
  const names = Array.isArray(attachment.names)
    ? attachment.names.filter((v): v is string => typeof v === 'string')
    : []
  const rules = Array.isArray(attachment.rules)
    ? attachment.rules.filter((v): v is string => typeof v === 'string')
    : []
  if (rules.length !== names.length) return []
  const pairs: Array<[string, string]> = []
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!
    const expected = rulesMap.get(name)
    if (expected !== undefined && expected === rules[i]) {
      pairs.push([name, expected])
    }
  }
  return pairs
}

/** Official `chunk-872997pb.js@6305316` — render validated `plugin_rules` attachment text. */
export function formatPluginRulesAttachmentText(
  attachment: Pick<PluginRulesAttachment, 'names' | 'rules'>,
  rulesMap: ReadonlyMap<string, string> = parsePluginRulesMap(),
): string | null {
  const pairs = validatePluginRulesAttachment(attachment, rulesMap)
  if (pairs.length === 0) return null
  return `# Plugin Rules\n\nThe following plugins come with rules for you to follow:\n\n${pairs
    .map(([name, rule]) => formatPluginRuleEntry(name, rule))
    .join('\n\n')}`
}

/** Official `y` — filter rules not yet present in `priorText`. */
export function getUnsentPluginRules(
  priorText: string,
  rulesMap: ReadonlyMap<string, string> = parsePluginRulesMap(),
): Array<[string, string]> {
  const unsent: Array<[string, string]> = []
  for (const [name, rule] of rulesMap) {
    if (!priorText.includes(formatPluginRuleEntry(name, rule))) {
      unsent.push([name, rule])
    }
  }
  return unsent
}

/** Official `mId` — true when at least one configured rule has not been emitted yet. */
export function hasUnsentPluginRules(
  priorText: string,
  rulesMap: ReadonlyMap<string, string> = parsePluginRulesMap(),
): boolean {
  return getUnsentPluginRules(priorText, rulesMap).length > 0
}

function extractPluginNameFromSource(source: string): string {
  const atIdx = source.indexOf('@')
  return atIdx > 0 ? source.slice(0, atIdx) : source
}

function sanitizeMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** Collect canonical `## ${name}\n${rule}` text from prior `plugin_rules` attachment messages. */
export function collectPriorPluginRulesText(
  messages: readonly unknown[] | undefined,
): string {
  if (!messages || messages.length === 0) return ''
  const parts: string[] = []
  for (const msg of messages) {
    if (msg === null || typeof msg !== 'object') continue
    const rec = msg as Record<string, unknown>
    if (rec.type !== 'attachment') continue
    const att = rec.attachment
    if (att === null || typeof att !== 'object') continue
    const attRec = att as Record<string, unknown>
    if (attRec.type !== 'plugin_rules') continue
    const names = Array.isArray(attRec.names) ? attRec.names : []
    const rules = Array.isArray(attRec.rules) ? attRec.rules : []
    const len = Math.min(names.length, rules.length)
    for (let i = 0; i < len; i++) {
      if (typeof names[i] === 'string' && typeof rules[i] === 'string') {
        parts.push(
          formatPluginRuleEntry(names[i] as string, rules[i] as string),
        )
      }
    }
  }
  return parts.join('\n')
}

export type BuildPluginRulesOptions = {
  activePluginNames?: Iterable<string>
  mcpServerNames?: Iterable<string>
  toolNames?: Iterable<string>
  priorMessages?: readonly unknown[]
  priorText?: string
  env?: NodeJS.ProcessEnv
  rulesMap?: ReadonlyMap<string, string>
  bareFork?: boolean
}

/**
 * Official `hId` + `X5o` — build deduplicated `plugin_rules` attachments for
 * currently active plugins matching `CLAUDE_CODE_PLUGIN_RULES`.
 */
export function buildPluginRulesAttachments(
  options: BuildPluginRulesOptions,
): PluginRulesAttachment[] {
  const env = options.env ?? process.env
  if (isPluginRulesDisabledByEnv(env) || options.bareFork === true) {
    return []
  }
  const rulesMap =
    options.rulesMap ??
    (isPluginRulesConfigured(env)
      ? parsePluginRulesMap(getRawPluginRulesEnv(env))
      : new Map<string, string>())
  if (rulesMap.size === 0) return []

  const priorText =
    options.priorText ?? collectPriorPluginRulesText(options.priorMessages)
  if (!hasUnsentPluginRules(priorText, rulesMap)) return []

  const mcpServers = options.mcpServerNames ? [...options.mcpServerNames] : []
  const toolNames = options.toolNames ? [...options.toolNames] : []
  const activeSet = new Set<string>(options.activePluginNames ?? [])
  for (const pluginName of rulesMap.keys()) {
    const rawPrefix = `plugin:${pluginName}:`
    const normalizedPrefix = sanitizeMcpName(rawPrefix)
    const mcpToolPrefix = `${MCP_TOOL_PREFIX}${normalizedPrefix}`
    if (
      mcpServers.some(
        s => s.startsWith(normalizedPrefix) || s.startsWith(rawPrefix),
      ) ||
      toolNames.some(t => t.startsWith(mcpToolPrefix))
    ) {
      activeSet.add(pluginName)
    }
  }

  const matched = getUnsentPluginRules(priorText, rulesMap).filter(([name]) =>
    activeSet.has(name),
  )
  if (matched.length === 0) return []
  return [
    {
      type: 'plugin_rules',
      names: matched.map(([name]) => name),
      rules: matched.map(([, rule]) => rule),
    },
  ]
}

type PluginRulesContextLike = {
  agentId?: string
  options?: {
    commands?: readonly {
      type?: string
      pluginInfo?: { repository?: string }
    }[]
    mcpClients?: readonly {
      name?: string
      config?: { pluginSource?: string }
    }[]
    tools?: readonly { name?: string }[]
    bareFork?: boolean
  }
  getAppState?: () => {
    plugins?: {
      enabled?: readonly { name?: string; source?: string }[]
    }
  }
}

/** Context adapter wired from `src/utils/attachments.ts`. */
export function getPluginRulesAttachmentsFromContext(
  context: PluginRulesContextLike,
  messages?: readonly unknown[],
  env: NodeJS.ProcessEnv = process.env,
): PluginRulesAttachment[] {
  if (!isPluginRulesConfigured(env) || isPluginRulesDisabledByEnv(env)) {
    return []
  }
  const activePluginNames = new Set<string>()
  const mcpServerNames: string[] = []
  const toolNames: string[] = []

  for (const cmd of context.options?.commands ?? []) {
    if (cmd.type === 'prompt' && cmd.pluginInfo?.repository) {
      activePluginNames.add(
        extractPluginNameFromSource(cmd.pluginInfo.repository),
      )
    }
  }
  for (const client of context.options?.mcpClients ?? []) {
    if (typeof client.name === 'string' && client.name !== '') {
      mcpServerNames.push(client.name)
    }
    const pluginSource = client.config?.pluginSource
    if (typeof pluginSource === 'string' && pluginSource !== '') {
      activePluginNames.add(extractPluginNameFromSource(pluginSource))
    }
  }
  for (const tool of context.options?.tools ?? []) {
    if (typeof tool.name === 'string' && tool.name !== '') {
      toolNames.push(tool.name)
    }
  }
  try {
    const enabled = context.getAppState?.()?.plugins?.enabled ?? []
    for (const plugin of enabled) {
      if (typeof plugin.name === 'string' && plugin.name !== '') {
        activePluginNames.add(plugin.name)
      }
      if (typeof plugin.source === 'string' && plugin.source !== '') {
        activePluginNames.add(extractPluginNameFromSource(plugin.source))
      }
    }
  } catch {
    // getAppState optional in minimal unit-test contexts
  }

  return buildPluginRulesAttachments({
    activePluginNames,
    mcpServerNames,
    toolNames,
    priorMessages: messages,
    env,
    bareFork: context.options?.bareFork === true,
  })
}
