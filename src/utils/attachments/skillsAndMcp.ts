import { feature } from 'bun:bundle'
import { type Tools, type ToolUseContext, toolMatchesName } from '../../Tool.js'
import type { Message } from 'src/types/message.js'
import {
  type DeferredToolsDeltaScanContext,
  isDeferredToolsDeltaEnabled,
  isSearchExtraToolsEnabledOptimistic,
  isSearchExtraToolsToolAvailable,
  getDeferredToolsDelta,
} from '../searchExtraTools.js'
import {
  shouldInjectAgentListInMessages,
  formatAgentLine,
} from 'src/tools/AgentTool/prompt.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { mcpInfoFromString } from '../../services/mcp/mcpStringUtils.js'
import { filterDeniedAgents } from '../permissions/permissions.js'
import {
  filterAgentsByMcpRequirements,
  type AgentDefinition,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import { asStringArray } from '../stringUtils.js'
import { shouldUseSimpleSystemPrompt } from '../simpleSystemPrompt.js'
import { getSubscriptionType } from '../auth.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import {
  isMcpInstructionsDeltaEnabled,
  type ClientSideInstruction,
  getMcpInstructionsDelta,
} from '../mcpInstructionsDelta.js'
import { COMPUTER_USE_MCP_SERVER_NAME } from '../computerUse/common.js'
import { isComputerUseGuideStanding } from '../computerUse/setup.js'
import { CLAUDE_IN_CHROME_MCP_SERVER_NAME } from '../claudeInChrome/common.js'
import { CHROME_SEARCH_EXTRA_TOOLS_INSTRUCTIONS } from '../claudeInChrome/prompt.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { logOTelEvent } from 'src/utils/telemetry/events.js'
import { logError } from '../log.js'
import { readdir, stat } from 'fs/promises'
import { resolve, relative } from 'path'
import { getCwd } from 'src/utils/cwd.js'
import { RootSessionSlot, getBootstrapSession } from '../sessionRoot.js'
import type { Command } from '../../types/command.js'
import { hashContent } from '../hash.js'
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js'
import { mergeSkillToolCommands } from '../../commands.js'
import { logForDebugging } from '../debug.js'
import { getContextWindowForModel } from '../context.js'
import { getSdkBetas } from '../../bootstrap/state.js'
import { formatCommandsWithinBudget } from 'src/tools/SkillTool/prompt.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import { jsonStringify } from '../slowOperations.js'
import { uniq } from '../array.js'
import { getMessagesAfterCompactBoundary } from '../messages.js'
import type { Attachment, ExtendedAttachment328 } from './types.js'
import {
  extractAgentMentions,
  extractMcpResourceMentions,
  resolveAgentByMention,
} from './shared.js'

// Conditional require for DCE. All skill-search string literals that would
// otherwise leak into external builds live inside this module; the only
// surface in THIS file is the skill_listing filtering check below.
/* eslint-disable @typescript-eslint/no-require-imports */
const skillSearchModules = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? {
      featureCheck:
        require('../../services/skillSearch/featureCheck.js') as typeof import('../../services/skillSearch/featureCheck.js'),
    }
  : null

// Exported for compact.ts — the gate must be identical at both call sites.
// densable `iCr` — optional MCP status args for mid-turn announce (224 #12).
export function getDeferredToolsDeltaAttachment(
  tools: Tools,
  model: string,
  messages: Message[] | undefined,
  scanContext?: DeferredToolsDeltaScanContext,
  pendingMcpServers?: string[],
  needsAuthMcpServers?: string[],
  failedMcpServers?: Array<{
    name: string
    errorCode?: string
    error?: string
  }>,
): Attachment[] {
  if (!isDeferredToolsDeltaEnabled()) return []
  // These three checks mirror the sync parts of isSearchExtraToolsEnabled —
  // the attachment text says "available via SearchExtraTools", so SearchExtraTools
  // has to actually be in the request. The async auto-threshold check
  // is not replicated (would double-fire tengu_search_extra_tools_mode_decision);
  // in tst-auto below-threshold the attachment can fire while SearchExtraTools
  // is filtered out, but that's a narrow case and the tools announced
  // are directly callable anyway.
  if (!isSearchExtraToolsEnabledOptimistic()) return []
  if (!isSearchExtraToolsToolAvailable(tools)) return []
  // model is densable parity (iCr second arg); gates above already cover enablement.
  void model
  const delta = getDeferredToolsDelta(
    tools,
    messages ?? [],
    scanContext,
    pendingMcpServers,
    needsAuthMcpServers,
    failedMcpServers,
  )
  if (!delta) return []
  return [{ type: 'deferred_tools_delta', ...delta }]
}

/**
 * Official 2.1.337 #382 (`chunk-872997pb.js@3348969,3356524` `bke` / `L7`):
 * Collect previously discovered/loaded MCP tools across compaction boundaries
 * from BOTH `compactMetadata.preCompactDiscoveredTools` and prior
 * `deferred_tools_delta` (`addedTools` / `surfacedNames`) plus `surfacedOnWire`,
 * unconditionally (no GrowthBook / telemetry / first-party provider gates).
 */
export function collectPostCompactDiscoveredMcpTools(
  messages: readonly Message[],
  surfacedOnWire?: ReadonlySet<string>,
): string[] {
  const discovered = new Set<string>()
  if (surfacedOnWire) {
    for (const name of surfacedOnWire) {
      if (name.startsWith('mcp__')) {
        discovered.add(name)
      }
    }
  }
  for (const msg of messages) {
    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const meta = (
        msg as { compactMetadata?: { preCompactDiscoveredTools?: unknown } }
      ).compactMetadata
      if (Array.isArray(meta?.preCompactDiscoveredTools)) {
        for (const name of meta.preCompactDiscoveredTools) {
          if (typeof name === 'string' && name.startsWith('mcp__')) {
            discovered.add(name)
          }
        }
      }
    }
    if (msg.type === 'attachment') {
      const att = msg.attachment as {
        type?: string
        addedTools?: unknown
        surfacedNames?: unknown
      }
      if (att?.type === 'deferred_tools_delta') {
        if (Array.isArray(att.addedTools)) {
          for (const name of att.addedTools) {
            if (typeof name === 'string' && name.startsWith('mcp__')) {
              discovered.add(name)
            }
          }
        }
        if (Array.isArray(att.surfacedNames)) {
          for (const name of att.surfacedNames) {
            if (typeof name === 'string' && name.startsWith('mcp__')) {
              discovered.add(name)
            }
          }
        }
      }
    }
  }
  return [...discovered].sort()
}

/**
 * Official 2.1.337 #382: Build a post-compaction `deferred_tools_delta` reminder
 * for previously loaded MCP tools that are still present in `tools`, working
 * even on 3P providers or when telemetry / feature flags are disabled.
 */
export function getPostCompactMcpToolsReminderAttachment(
  tools: Tools,
  preCompactMessages: readonly Message[],
  postCompactMessages: readonly Message[],
  surfacedOnWire?: ReadonlySet<string>,
): Attachment[] {
  const preDiscovered = collectPostCompactDiscoveredMcpTools(
    preCompactMessages,
    surfacedOnWire,
  )
  if (preDiscovered.length === 0) return []
  const alreadyInPost = new Set(
    collectPostCompactDiscoveredMcpTools(postCompactMessages),
  )
  const availableToolNames = new Set(tools.map(t => t.name))
  const missingToRemind = preDiscovered.filter(
    name => availableToolNames.has(name) && !alreadyInPost.has(name),
  )
  if (missingToRemind.length === 0) return []
  return [
    {
      type: 'deferred_tools_delta',
      addedNames: missingToRemind,
      addedLines: missingToRemind,
      removedNames: [],
    },
  ]
}

/**
 * Diff the current filtered agent pool against what's already been announced
 * in this conversation (reconstructed from prior agent_listing_delta
 * attachments). Returns [] if nothing changed or the gate is off.
 *
 * The agent list was embedded in AgentTool's description, causing ~10.2% of
 * fleet cache_creation: MCP async connect, /reload-plugins, or
 * permission-mode change → description changes → full tool-schema cache bust.
 * Moving the list here keeps the tool description static.
 *
 * Exported for compact.ts — re-announces the full set after compaction eats
 * prior deltas.
 */
export function getAgentListingDeltaAttachment(
  toolUseContext: ToolUseContext,
  messages: Message[] | undefined,
): Attachment[] {
  if (!shouldInjectAgentListInMessages()) return []

  const tools = toolUseContext.options?.tools
  // Skip if AgentTool isn't in the pool — the listing would be unactionable.
  if (
    !Array.isArray(tools) ||
    !tools.some(t => toolMatchesName(t, AGENT_TOOL_NAME))
  ) {
    return []
  }

  const agentDefinitions = toolUseContext.options?.agentDefinitions
  if (!agentDefinitions) return []
  const { activeAgents, allowedAgentTypes } = agentDefinitions

  // Mirror AgentTool.prompt()'s filtering: MCP requirements → deny rules →
  // allowedAgentTypes restriction. Keep this in sync with AgentTool.tsx.
  const mcpServers = new Set<string>()
  for (const tool of tools) {
    const info = mcpInfoFromString(tool.name)
    if (info) mcpServers.add(info.serverName)
  }
  const permissionContext = toolUseContext.getAppState().toolPermissionContext
  let filtered = filterDeniedAgents(
    filterAgentsByMcpRequirements(activeAgents, [...mcpServers]),
    permissionContext,
    AGENT_TOOL_NAME,
  )
  if (allowedAgentTypes) {
    filtered = filtered.filter(a => allowedAgentTypes.includes(a.agentType))
  }

  // Reconstruct announced set from prior deltas in the transcript.
  const announced = new Set<string>()
  for (const msg of messages ?? []) {
    if (msg.type !== 'attachment') continue
    if (msg.attachment!.type !== 'agent_listing_delta') continue
    // densable: if Array.isArray(addedLines) for (q0(addedTypes)); always q0(removedTypes)
    const att = msg.attachment! as {
      addedLines?: unknown
      addedTypes?: unknown
      removedTypes?: unknown
    }
    if (Array.isArray(att.addedLines)) {
      for (const t of asStringArray(att.addedTypes)) announced.add(t)
    }
    for (const t of asStringArray(att.removedTypes)) announced.delete(t)
  }

  const currentTypes = new Set(filtered.map(a => a.agentType))
  const added = filtered.filter(a => !announced.has(a.agentType))
  const removed: string[] = []
  for (const t of announced) {
    if (!currentTypes.has(t)) removed.push(t)
  }

  if (added.length === 0 && removed.length === 0) return []

  // Sort for deterministic output — agent load order is nondeterministic
  // (plugin load races, MCP async connect).
  added.sort((a, b) => a.agentType.localeCompare(b.agentType))
  removed.sort()

  const lean = shouldUseSimpleSystemPrompt({
    model: toolUseContext.options.mainLoopModel,
  })
  const formatLine = (a: AgentDefinition): string => {
    const whenToUseLean = (a as { whenToUseLean?: string }).whenToUseLean
    if (lean && whenToUseLean) {
      return formatAgentLine({ ...a, whenToUse: whenToUseLean })
    }
    return formatAgentLine(a)
  }

  return [
    {
      type: 'agent_listing_delta',
      addedTypes: added.map(a => a.agentType),
      addedLines: added.map(formatLine),
      builtInTypes: added
        .filter(a => a.source === 'built-in')
        .map(a => a.agentType),
      removedTypes: removed,
      isInitial: announced.size === 0,
      showConcurrencyNote: getSubscriptionType() !== 'pro',
    },
  ]
}

/**
 * Official 2.1.334 (#82, gold `o3n` in chunk-gd6s5pqh.js): compact computer-use
 * summary injected until Claude actually loads the `computer-use` skill.
 */
export const COMPUTER_USE_MCP_SHORT_INSTRUCTIONS = `Computer use lets Claude see and operate apps on the person's own computer, by taking screenshots and then clicking, typing, and scrolling. Computer use is for native desktop apps and for work that spans several apps, not for websites: browsers on the person's computer are view-only to computer use, so anything on a live website goes through browser tools.

The computer use tools are the mcp__computer-use__ tools. If a \`computer-use\` skill is listed, Claude loads that skill with the Skill tool as its first step on any request to use an app on the person's computer or look at their screen, even before those tools are loaded.`

/** densable uIt / official 2.1.334 `G1o` — full built-in computer-use MCP guide. */
export const COMPUTER_USE_MCP_INSTRUCTIONS = `You have a computer-use MCP available (tools named \`mcp__computer-use__*\`). It lets you take screenshots of the user's desktop and control it with mouse clicks, keyboard input, and scrolling.

**Pick the right tool for the app.** Each tier trades speed/precision against coverage:

1. **Dedicated MCP for the app** — if the task is in an app that has its own MCP (Slack, Gmail, Calendar, Linear, etc.) and that MCP is connected, use it. API-backed tools are fast and precise.
2. **Chrome MCP** (\`mcp__claude-in-chrome__*\`) — if the target is a web app and there's no dedicated MCP for it, use the browser tools. DOM-aware, much faster than clicking pixels. If the Chrome extension isn't connected, ask the user to install it rather than falling through to computer use.
3. **Computer use** — for native desktop apps (Maps, Notes, Finder, Photos, System Settings, any third-party native app) and cross-app workflows. Computer use IS the right tool here — don't decline a native-app task just because there's no dedicated MCP for it.

This is about what's available, not error handling — if a dedicated MCP tool errors, debug or report it rather than silently retrying via a slower tier.

**Look before you assert.** If the user asks about app state (what's open, what's connected, what an app can do), take a screenshot and check before answering. Don't answer from memory — the user's setup or app version may differ from what you expect. If you're about to say an app doesn't support an action, that claim should be grounded in what you just saw on screen, not general knowledge. Similarly, \`list_granted_applications\` or a fresh \`screenshot\` is cheaper than a wrong assertion about what's running.

**Loading via ToolSearch — load in bulk, not one-by-one:** if computer-use tools are in the deferred list, load them ALL in a single ToolSearch call: \`{ query: "computer-use", max_results: 30 }\`. The keyword search matches the server-name substring in every tool name, so one query returns the entire toolkit. Don't use \`select:\` for individual tools — that's one round-trip per tool.

**Access flow:** before any computer-use action you must call \`request_access\` with the list of applications you need. The user approves each application explicitly, and you may need to call it again mid-task if you discover you need another application. Finder is an application like any other: clicking the desktop, the Dock, or a Finder window (including Go to Folder) requires a Finder grant. The menu bar does not, as long as the app that is frontmost is one you have at tier "full".

**Tiered apps:** some apps are granted at a restricted tier based on their category — the tier is displayed in the approval dialog and returned in the \`request_access\` response:
- **Browsers** (Safari, Chrome, Firefox, Edge, Arc, etc.) → tier **"read"**: visible in screenshots, but clicks and typing are blocked. You can read what's already on screen. For navigation, clicking, or form-filling, use the claude-in-chrome MCP (tools named \`mcp__claude-in-chrome__*\`; load via ToolSearch if deferred).
- **Terminals and IDEs** (Terminal, iTerm, VS Code, JetBrains, etc.) → tier **"click"**: visible and left-clickable, but typing, key presses, right-click, modifier-clicks, drag-drop, and the menu bar are blocked. You can click a Run button or scroll test output, but cannot type into the editor or integrated terminal, cannot right-click (the context menu has Paste), and cannot drag text onto them. For shell commands, use the Bash tool. Never use it, AppleScript or other scripting to get around these limits.
- **Everything else** → tier **"full"**: no restrictions.

The tier is enforced by the frontmost-app check: if a tier-"read" app is in front, \`left_click\` returns an error; if a tier-"click" app is in front, \`type\` and \`right_click\` return errors. The error tells you what tier the app has and what to do instead. \`open_application\` works at any tier — bringing an app forward is a read-level operation.

**Link safety — treat links in emails and messages as suspicious by default.**
- **Never click web links with computer-use tools.** If you encounter a link in a native app (Mail, Messages, a PDF, etc.), do NOT \`left_click\` it. Open the URL via the claude-in-chrome MCP instead.
- **See the full URL before following any link.** Visible link text can be misleading — hover or inspect to get the real destination.
- **Links from emails, messages, or unknown-sender documents are suspicious by default.** If the destination URL is at all unfamiliar or looks off, ask the user for confirmation before proceeding.
- **Inside the Chrome extension** you can click links with the extension's tools, but the suspicion check still applies — verify unfamiliar URLs with the user.

**Financial actions - do not execute trades or move money.** Budgeting and accounting apps (Quicken, YNAB, QuickBooks, etc.) are granted at full tier so you can categorize transactions, generate reports, and help the user organize their finances. But never execute a trade, place an order, send money, or initiate a transfer on the user's behalf - always ask the user to perform those actions themselves.`

/**
 * Official 2.1.334 (#82, gold `t3n` in chunk-gd6s5pqh.js): use compact
 * computer-use MCP instructions when the `computer-use` skill guide is standing
 * and the Skill + ToolSearch tools are available to load the full guide on demand.
 */
export function shouldUseCompactComputerUseInstructions(
  tools: Tools,
  guideStanding = isComputerUseGuideStanding(),
): boolean {
  if (!guideStanding) return false
  const hasSkillTool = tools.some(t => t.name === 'Skill')
  const hasToolSearch = tools.some(t => t.name === 'ToolSearch')
  return hasSkillTool && hasToolSearch
}

// Exported for compact.ts / reactiveCompact.ts — single source of truth for the gate.
export function getMcpInstructionsDeltaAttachment(
  mcpClients: MCPServerConnection[],
  tools: Tools,
  model: string,
  messages: Message[] | undefined,
): Attachment[] {
  if (!isMcpInstructionsDeltaEnabled()) return []

  // Official 2.1.334 (#82): emit compact computer-use instructions when the
  // `computer-use` skill guide is standing, deferring the full guide until use.
  const computerUseBlock = shouldUseCompactComputerUseInstructions(tools)
    ? COMPUTER_USE_MCP_SHORT_INSTRUCTIONS
    : COMPUTER_USE_MCP_INSTRUCTIONS
  const clientSide: ClientSideInstruction[] = [
    {
      serverName: COMPUTER_USE_MCP_SERVER_NAME,
      block: computerUseBlock,
    },
  ]
  if (
    isSearchExtraToolsEnabledOptimistic() &&
    isSearchExtraToolsToolAvailable(tools)
  ) {
    clientSide.push({
      serverName: CLAUDE_IN_CHROME_MCP_SERVER_NAME,
      block: CHROME_SEARCH_EXTRA_TOOLS_INSTRUCTIONS,
    })
  }

  const delta = getMcpInstructionsDelta(
    mcpClients,
    messages ?? [],
    clientSide,
    {
      retractionHoldEnabled: true,
    },
  )
  if (!delta) return []
  const instructionsByServer = new Map<string, string>()
  for (const c of mcpClients) {
    if (c.type === 'connected' && c.instructions) {
      instructionsByServer.set(c.name, c.instructions)
    }
  }
  const addedServerInstructions = delta.addedNames.map(
    name => instructionsByServer.get(name) ?? '',
  )
  return [
    {
      type: 'mcp_instructions_delta',
      ...delta,
      ...(addedServerInstructions.some(s => s !== '') && {
        addedServerInstructions,
      }),
    },
  ]
}

/** #331: cap per-prompt OTEL/telemetry @-mention logging at 100 per type. */
export const MAX_AT_MENTION_TELEMETRY_PER_PROMPT = 100

function logAtMentionOutcome(
  index: number,
  mentionType: 'agent' | 'mcp_resource',
  success: boolean,
): void {
  if (index >= MAX_AT_MENTION_TELEMETRY_PER_PROMPT) return
  if (mentionType === 'agent') {
    logEvent(
      success
        ? 'tengu_at_mention_agent_success'
        : 'tengu_at_mention_agent_not_found',
      {},
    )
  } else {
    logEvent(
      success
        ? 'tengu_at_mention_mcp_resource_success'
        : 'tengu_at_mention_mcp_resource_error',
      {},
    )
  }
  void logOTelEvent('at_mention', {
    mention_type: mentionType,
    success: String(success),
  })
}

function logUnreportedAtMentions(
  mentionType: 'agent' | 'mcp_resource',
  totalCount: number,
): void {
  if (totalCount > MAX_AT_MENTION_TELEMETRY_PER_PROMPT) {
    logEvent('tengu_at_mention_unreported', {
      mention_type: mentionType,
      count: totalCount - MAX_AT_MENTION_TELEMETRY_PER_PROMPT,
    } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
  }
}

export function processAgentMentions(
  input: string,
  agents: AgentDefinition[],
): Attachment[] {
  const agentMentions = extractAgentMentions(input)
  if (agentMentions.length === 0) return []

  logUnreportedAtMentions('agent', agentMentions.length)
  const results = agentMentions.map((mention, index) => {
    const agentDef = resolveAgentByMention(agents, mention)

    if (!agentDef) {
      logAtMentionOutcome(index, 'agent', false)
      return null
    }

    logAtMentionOutcome(index, 'agent', true)

    return {
      type: 'agent_mention' as const,
      agentType: agentDef.agentType,
    }
  })

  return results.filter(
    (result): result is NonNullable<typeof result> => result !== null,
  )
}

export async function processMcpResourceAttachments(
  input: string,
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const resourceMentions = extractMcpResourceMentions(input)
  if (resourceMentions.length === 0) return []

  const mcpClients = toolUseContext.options.mcpClients || []
  logUnreportedAtMentions('mcp_resource', resourceMentions.length)

  const results = await Promise.all(
    resourceMentions.map(async (mention, index) => {
      try {
        const [serverName, ...uriParts] = mention.split(':')
        const uri = uriParts.join(':') // Rejoin in case URI contains colons

        if (!serverName || !uri) {
          logAtMentionOutcome(index, 'mcp_resource', false)
          return null
        }

        // Find the MCP client
        const client = mcpClients.find(c => c.name === serverName)
        if (!client || client.type !== 'connected') {
          logAtMentionOutcome(index, 'mcp_resource', false)
          return null
        }

        // Find the resource in available resources to get its metadata
        const serverResources =
          toolUseContext.options.mcpResources?.[serverName] || []
        const resourceInfo = serverResources.find(r => r.uri === uri)
        if (!resourceInfo) {
          logAtMentionOutcome(index, 'mcp_resource', false)
          return null
        }

        try {
          const result = await client.client.readResource({
            uri,
          })

          logAtMentionOutcome(index, 'mcp_resource', true)

          return {
            type: 'mcp_resource' as const,
            server: serverName,
            uri,
            name: resourceInfo.name || uri,
            description: resourceInfo.description,
            content: result,
          }
        } catch (error) {
          logAtMentionOutcome(index, 'mcp_resource', false)
          logError(error)
          return null
        }
      } catch {
        logAtMentionOutcome(index, 'mcp_resource', false)
        return null
      }
    }),
  )

  return results.filter(
    (result): result is NonNullable<typeof result> => result !== null,
  ) as Attachment[]
}

/**
 * Processes skill directories that were discovered during file operations.
 * Uses dynamicSkillDirTriggers field from ToolUseContext
 */
export async function getDynamicSkillAttachments(
  toolUseContext: ToolUseContext,
): Promise<Attachment[]> {
  const attachments: Attachment[] = []

  if (
    toolUseContext.dynamicSkillDirTriggers &&
    toolUseContext.dynamicSkillDirTriggers.size > 0
  ) {
    // Parallelize: readdir all skill dirs concurrently
    const perDirResults = await Promise.all(
      Array.from(toolUseContext.dynamicSkillDirTriggers).map(async skillDir => {
        try {
          const entries = await readdir(skillDir, { withFileTypes: true })
          const candidates = entries
            .filter(e => e.isDirectory() || e.isSymbolicLink())
            .map(e => e.name)
          // Parallelize: stat all SKILL.md candidates concurrently
          const checked = await Promise.all(
            candidates.map(async name => {
              try {
                await stat(resolve(skillDir, name, 'SKILL.md'))
                return name
              } catch {
                return null // SKILL.md doesn't exist, skip this entry
              }
            }),
          )
          return {
            skillDir,
            skillNames: checked.filter((n): n is string => n !== null),
          }
        } catch {
          // Ignore errors reading skill directories (e.g., directory doesn't exist)
          return { skillDir, skillNames: [] }
        }
      }),
    )

    for (const { skillDir, skillNames } of perDirResults) {
      if (skillNames.length > 0) {
        attachments.push({
          type: 'dynamic_skill',
          skillDir,
          skillNames,
          displayPath: relative(getCwd(), skillDir),
        })
      }
    }

    toolUseContext.dynamicSkillDirTriggers.clear()
  }

  return attachments
}

// Track which skills have been sent to avoid re-sending. Keyed by agentId
// (empty string = main thread) so subagents get their own turn-0 listing —
// without per-agent scoping, the main thread populating this Set would cause
// every subagent's filterToBundledAndMcp result to dedup to empty.
// Scoped per root session via `RootSessionSlot` so concurrent multi-host
// sessions maintain isolated skill-listing & resume-suppression state.
type SentSkillAttachmentState = {
  sentSkillNames: Map<string, Set<string>>
  suppressNext: boolean
  suppressNextDiscovery: boolean
}

const sentSkillAttachmentStateSlot =
  new RootSessionSlot<SentSkillAttachmentState>(() => ({
    sentSkillNames: new Map<string, Set<string>>(),
    suppressNext: false,
    suppressNextDiscovery: false,
  }))

export function getSentSkillAttachmentState(): SentSkillAttachmentState {
  return sentSkillAttachmentStateSlot.of(getBootstrapSession())
}

// Called when the skill set genuinely changes (plugin reload, skill file
// change on disk) so new skills get announced. NOT called on compact —
// post-compact re-injection costs ~4K tokens/event for marginal benefit.
export function resetSentSkillNames(): void {
  const state = getSentSkillAttachmentState()
  state.sentSkillNames.clear()
  state.suppressNext = false
  state.suppressNextDiscovery = false
}

/**
 * densable oNs — drop specific skill names from per-agent sent sets so only
 * changed skills are re-announced (skill watcher fingerprint delta).
 */
export function forgetSentSkillNames(names: string[]): void {
  if (names.length === 0) return
  for (const set of getSentSkillAttachmentState().sentSkillNames.values()) {
    for (const name of names) {
      set.delete(name)
    }
  }
}

/**
 * Suppress the next skill-listing injection. Called by conversationRecovery
 * on --resume when a skill_listing attachment already exists in the
 * transcript.
 *
 * `sentSkillNames` is root-session-scoped. Each fresh root session starts with
 * an empty Map, so without this every resume re-injects the full ~600-token
 * listing even though it's already in the conversation from the prior process.
 * Shows up on every --resume; particularly loud for daemons that respawn
 * frequently.
 *
 * Trade-off: skills added between sessions won't be announced until the
 * next non-resume session. Acceptable — skill_listing was never meant to
 * cover cross-process deltas, and the agent can still call them (they're
 * in the Skill tool's runtime registry regardless).
 */
export function suppressNextSkillListing(): void {
  getSentSkillAttachmentState().suppressNext = true
}

/**
 * Suppress the next skill-discovery injection on resume. Same rationale as
 * suppressNextSkillListing: skill_discovery attachments are not persisted to
 * transcript for non-ant users, so the prior process's discovery result is
 * already in the conversation history the model sees. Re-generating it would
 * inject duplicate content and bust the prompt cache prefix.
 */
export function suppressNextSkillDiscovery(): void {
  getSentSkillAttachmentState().suppressNextDiscovery = true
}

// When skill-search is enabled and the filtered (bundled + MCP) listing exceeds
// this count, fall back to bundled-only. Protects MCP-heavy users (100+ servers)
// from truncation while keeping the turn-0 guarantee for typical setups.
const FILTERED_LISTING_MAX = 30

/**
 * Filter skills to bundled (Anthropic-curated) + MCP (user-connected) only.
 * Used when skill-search is enabled to resolve the turn-0 gap for subagents:
 * these sources are small, intent-signaled, and won't hit the truncation budget.
 * User/project/plugin skills (the long tail — 200+) go through discovery instead.
 *
 * Falls back to bundled-only if bundled+mcp exceeds FILTERED_LISTING_MAX.
 */
function filterToBundledAndMcp(commands: Command[]): Command[] {
  const filtered = commands.filter(
    cmd => cmd.loadedFrom === 'bundled' || cmd.loadedFrom === 'mcp',
  )
  if (filtered.length > FILTERED_LISTING_MAX) {
    return filtered.filter(cmd => cmd.loadedFrom === 'bundled')
  }
  return filtered
}

function getSkillDigest(cmd: Command): string {
  const desc = cmd.description ?? ''
  const when = cmd.type === 'prompt' ? (cmd.whenToUse ?? '') : ''
  const key = `${cmd.name}\0${desc}\0${when}`
  return typeof Bun !== 'undefined'
    ? Bun.hash(key).toString(36)
    : hashContent(key)
}

export function collectPriorSkillListings(
  messages: readonly Message[],
): Map<string, Set<string | undefined>> {
  const entries: Array<{ names?: string[]; digests?: string[] }> = []
  for (const msg of messages) {
    if (
      msg.type !== 'attachment' ||
      !msg.attachment ||
      msg.attachment.type !== 'skill_listing'
    ) {
      continue
    }
    const att = msg.attachment as {
      isInitial?: boolean
      addsToEarlier?: boolean
      names?: string[]
      digests?: string[]
    }
    if (att.isInitial === false && att.addsToEarlier !== true) {
      entries.length = 0
    } else {
      entries.push({ names: att.names, digests: att.digests })
    }
  }
  const sent = new Map<string, Set<string | undefined>>()
  for (const { names = [], digests } of entries) {
    for (let i = 0; i < names.length; i++) {
      const name = names[i]!
      let set = sent.get(name)
      if (!set) {
        set = new Set()
        sent.set(name, set)
      }
      set.add(digests?.[i])
    }
  }
  return sent
}

export function filterUnsentSkillsFromTranscript(
  allCommands: readonly Command[],
  messages: readonly Message[],
): { newSkills: Command[]; isInitial: boolean; digests: string[] } {
  const sent = collectPriorSkillListings(messages)
  const newSkills = allCommands.filter(cmd => {
    const seen = sent.get(cmd.name)
    return !seen?.has(undefined) && !seen?.has(getSkillDigest(cmd))
  })
  return {
    newSkills,
    isInitial: sent.size === 0,
    digests: newSkills.map(getSkillDigest),
  }
}

export async function getSkillListingAttachments(
  toolUseContext: ToolUseContext,
  messages?: readonly Message[],
): Promise<Attachment[]> {
  if (process.env.NODE_ENV === 'test') {
    return []
  }

  // Skip skill listing for agents that don't have the Skill tool — they can't use skills directly.
  if (
    !toolUseContext.options.tools.some(t => toolMatchesName(t, SKILL_TOOL_NAME))
  ) {
    return []
  }

  const { included } = await mergeSkillToolCommands(
    toolUseContext.getAppState().mcp.commands,
  )
  let allCommands = [...included]

  // When skill search is active, filter to bundled + MCP instead of full
  // suppression. Resolves the turn-0 gap: main thread gets turn-0 discovery
  // via getTurnZeroSkillDiscovery (blocking), but subagents use the async
  // subagent_spawn signal (collected post-tools, visible turn 1). Bundled +
  // MCP are small and intent-signaled; user/project/plugin skills go through
  // discovery. feature() first for DCE — the property-access string leaks
  // otherwise even with ?. on null.
  if (feature('EXPERIMENTAL_SKILL_SEARCH')) {
    if (skillSearchModules?.featureCheck.isSkillSearchEnabled()) {
      allCommands = filterToBundledAndMcp(allCommands)
    }
  }

  const skillAttState = getSentSkillAttachmentState()
  const agentKey = toolUseContext.agentId ?? ''
  let sent = skillAttState.sentSkillNames.get(agentKey)
  if (!sent) {
    sent = new Set()
    skillAttState.sentSkillNames.set(agentKey, sent)
  }

  // Resume path: prior process already injected a listing; it's in the
  // transcript. Mark everything current as sent so only post-resume deltas
  // (skills loaded later via /reload-plugins etc) get announced.
  if (skillAttState.suppressNext) {
    skillAttState.suppressNext = false
    for (const cmd of allCommands) {
      sent.add(cmd.name)
    }
    return []
  }

  let newSkills: Command[]
  let isInitial: boolean
  let digests: string[] | undefined

  if (messages !== undefined) {
    const delta = filterUnsentSkillsFromTranscript(allCommands, messages)
    newSkills = delta.newSkills
    isInitial = delta.isInitial
    digests = delta.digests
  } else {
    newSkills = allCommands.filter(cmd => !sent.has(cmd.name))
    isInitial = sent.size === 0
  }

  if (newSkills.length === 0) {
    return []
  }

  // Mark as sent
  for (const cmd of newSkills) {
    sent.add(cmd.name)
  }

  logForDebugging(
    `Sending ${newSkills.length} skills via attachment (${isInitial ? 'initial' : 'dynamic'}, ${sent.size} total sent)`,
  )

  // Format within budget using existing logic
  const contextWindowTokens = getContextWindowForModel(
    toolUseContext.options.mainLoopModel,
    getSdkBetas(),
  )
  const content = formatCommandsWithinBudget(newSkills, contextWindowTokens)

  return [
    {
      type: 'skill_listing',
      content,
      skillCount: newSkills.length,
      isInitial,
      names: newSkills.map(s => s.name),
      ...(digests !== undefined ? { digests } : {}),
      ...(!isInitial ? { addsToEarlier: true } : {}),
    } as Attachment,
  ]
}

/**
 * Official 2.1.328 `RXn`: emit `sandbox_instructions` delta attachment whenever
 * shell tools are present and sandbox state/instructions changed relative to
 * the last `sandbox_instructions` attachment after the latest compact boundary.
 */
export function getSandboxInstructionsAttachment(
  tools: Tools | undefined,
  messages: Message[] | undefined,
): Attachment[] {
  if (
    !Array.isArray(tools) ||
    !tools.some(t => toolMatchesName(t, BASH_TOOL_NAME))
  ) {
    return []
  }

  let current = ''
  if (SandboxManager.isSandboxingEnabled()) {
    const fsReadConfig = SandboxManager.getFsReadConfig()
    const fsWriteConfig = SandboxManager.getFsWriteConfig()
    const networkConfig = SandboxManager.getNetworkRestrictionConfig()
    const allowUnixSockets = SandboxManager.getAllowUnixSockets()
    const ignoreViolations = SandboxManager.getIgnoreViolations()
    const allowUnsandboxed = SandboxManager.areUnsandboxedCommandsAllowed()
    const restrictions: string[] = [
      `Filesystem: ${jsonStringify({ read: fsReadConfig, write: fsWriteConfig })}`,
    ]
    const netSummary: Record<string, unknown> = {
      ...(networkConfig?.deniedHosts
        ? { deniedHosts: uniq(networkConfig.deniedHosts) }
        : {}),
      ...(allowUnixSockets ? { allowUnixSockets: uniq(allowUnixSockets) } : {}),
    }
    if (Object.keys(netSummary).length > 0) {
      restrictions.push(`Network: ${jsonStringify(netSummary)}`)
    }
    if (ignoreViolations) {
      restrictions.push(
        `Ignored violations: ${jsonStringify(ignoreViolations)}`,
      )
    }
    const overrideNote = allowUnsandboxed
      ? 'Default to running commands inside the sandbox; only set `dangerouslyDisableSandbox: true` if the user explicitly asks or a command fails due to sandbox restrictions.'
      : 'All commands MUST run inside the sandbox — `dangerouslyDisableSandbox` is disabled by policy.'
    current = [
      '## Command sandbox',
      'Commands run in a sandbox by default with the following restrictions:',
      ...restrictions,
      overrideNote,
    ].join('\n')
  }

  const afterCompact = getMessagesAfterCompactBoundary(messages ?? [])
  let lastContent = ''
  for (let i = afterCompact.length - 1; i >= 0; i--) {
    const msg = afterCompact[i]
    if (
      msg?.type === 'attachment' &&
      msg.attachment?.type === 'sandbox_instructions'
    ) {
      const content = (msg.attachment as Record<string, unknown>).content
      if (typeof content === 'string') {
        lastContent = content
        break
      }
    }
  }

  if (current === lastContent) {
    return []
  }
  const att: ExtendedAttachment328 = {
    type: 'sandbox_instructions',
    content: current,
  }
  return [att as unknown as Attachment]
}

/**
 * Official 2.1.328 `Hut` / `mgo` / `Sgo`: detect mid-prompt `/skillName`
 * mentions referencing prompt-type skills so the model knows it can invoke the
 * Skill tool if the user is asking to run them.
 */
export function processSkillMentions(
  input: string,
  commands: readonly Command[],
  options?: { typed?: boolean },
): Attachment[] {
  if (!input || commands.length === 0) return []
  const byName = new Map<string, Command>()
  for (const cmd of commands) {
    if (!byName.has(cmd.name)) byName.set(cmd.name, cmd)
  }
  for (const cmd of commands) {
    const facing = cmd.userFacingName?.()
    if (facing && !byName.has(facing)) byName.set(facing, cmd)
    for (const alias of cmd.aliases ?? []) {
      if (!byName.has(alias)) byName.set(alias, cmd)
    }
  }

  const matched = new Map<Command, string>()
  const pattern =
    /(^|[\s\u3002\u3001\uFF1F\uFF01])(\/[a-zA-Z][a-zA-Z0-9.:\-_]*)/g
  let leadingSlashPrefix = input.startsWith('/')
  let cursor = 0
  let match: RegExpExecArray | null = null
  while ((match = pattern.exec(input)) !== null) {
    const lead = match[1] ?? ''
    const token = match[2] ?? ''
    let len = token.length
    while (len > 0 && token[len - 1] === '.') len--
    const start = match.index + lead.length
    const end = start + len
    if (leadingSlashPrefix && input.slice(cursor, start).trim() === '') {
      cursor = end
      continue
    }
    leadingSlashPrefix = false
    const leftOk = start === 0 || /\s/.test(input[start - 1]!)
    const rightOk = end === input.length || /\s/.test(input[end]!)
    if (!leftOk || !rightOk) continue
    const skillName = input.slice(start + 1, end)
    const cmd = byName.get(skillName)
    if (!cmd || cmd.type !== 'prompt' || matched.has(cmd)) continue
    if (cmd.disableModelInvocation === true && options?.typed !== true) {
      continue
    }
    matched.set(cmd, skillName)
  }

  return [...matched.values()].map(skillName => {
    const att: ExtendedAttachment328 = {
      type: 'skill_mention',
      skillName,
    }
    return att as unknown as Attachment
  })
}
