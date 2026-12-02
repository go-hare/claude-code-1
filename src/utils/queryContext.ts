/**
 * Shared helpers for building the API cache-key prefix (systemPrompt,
 * userContext, systemContext) for query() calls.
 *
 * Lives in its own file because it imports from context.ts and
 * constants/prompts.ts, which are high in the dependency graph. Putting
 * these imports in systemPrompt.ts or sideQuestion.ts (both reachable
 * from commands.ts) would create cycles. Only entrypoint-layer files
 * import from here (QueryEngine.ts, cli/print.ts).
 */

import { getMainThreadAgentId } from '../bootstrap/state.js'
import { getBootstrapSession } from './sessionRoot.js'
import type { Command } from '../commands.js'
import { getSystemPrompt } from '../constants/prompts.js'
import { getSystemContext, getUserContext } from '../context.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import type { AppState } from '../state/AppStateStore.js'
import type { Tools, ToolUseContext } from '../Tool.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Message } from '../types/message.js'
import { createAbortController } from './abortController.js'
import type { FileStateCache } from './fileStateCache.js'
import type { ToolStateSlots } from './toolState.js'
import { getPinnedCredentials } from './storageV5/credentialsStore.js'
import type { CacheSafeParams } from './forkedAgent.js'
import { getMainLoopModel } from './model/model.js'
import { resolveChromeAppendSystemPrompt } from './claudeInChrome/prompt.js'
import { createAppStatePermissionContextSetters } from './permissions/permissionContextSetters.js'
import type { TaskRegistry } from './taskRegistry.js'
import { getInitialSettings } from './settings/settings.js'
import { asSystemPrompt } from './systemPromptType.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from './thinking.js'

function inProgressToolUseIDsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

/**
 * densable `q4n(store.transcripts, Ve(), action)` — print/SDK writes
 * in-progress tool-use IDs onto the main-thread transcript (`Ve` leftover =
 * `getMainThreadAgentId`). Interactive DualInk keeps its own React setter.
 */
export function createSetInProgressToolUseIDs(
  taskRegistry: TaskRegistry,
): ToolUseContext['setInProgressToolUseIDs'] {
  return f => {
    taskRegistry.updateTranscript(getMainThreadAgentId(), prev => {
      const next = f(new Set(prev.inProgressToolUseIDs))
      if (inProgressToolUseIDsEqual(next, prev.inProgressToolUseIDs)) {
        return prev
      }
      return { ...prev, inProgressToolUseIDs: next }
    })
  }
}

/**
 * Official 2.1.333 (#224 `Fyr` in `chunk-gd6s5pqh.js @163259`): format the
 * `# Language` instruction block so read-only side chats (including Desktop
 * WSL sessions using a custom system prompt) respect `settings.language`.
 */
export function formatLanguageSystemSection(
  languagePreference: string | undefined,
): string | null {
  const trimmed = languagePreference?.trim()
  if (!trimmed) return null
  return `# Language
Always respond in ${trimmed}. Use ${trimmed} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.
Maintain full orthographic correctness for ${trimmed}, including all required diacritical marks, accents, and special characters. Never substitute accented characters with their ASCII equivalents (e.g., never write "nao" for "não", "fur" for "für", or "loeschen" for "löschen").`
}

/**
 * Official 2.1.333 (#224): ensure `settings.language` is present in system
 * prompt parts when `getSystemPrompt()` was bypassed (e.g. customSystemPrompt
 * in Claude Desktop read-only side chats / WSL sessions).
 */
export function appendLanguageSettingToSystemPrompt(
  parts: readonly string[],
  language?: string,
): string[] {
  const resolvedLanguage = language ?? getInitialSettings().language
  const section = formatLanguageSystemSection(resolvedLanguage)
  if (!section) return [...parts]
  if (parts.some(p => p.includes('# Language\nAlways respond in '))) {
    return [...parts]
  }
  return [...parts, section]
}

/**
 * Fetch the three context pieces that form the API cache-key prefix:
 * systemPrompt parts, userContext, systemContext.
 *
 * When customSystemPrompt is set, the default getSystemPrompt build and
 * getSystemContext are skipped — the custom prompt replaces the default
 * entirely, and systemContext would be appended to a default that isn't
 * being used.
 *
 * Callers assemble the final systemPrompt from defaultSystemPrompt (or
 * customSystemPrompt) + optional extras + appendSystemPrompt. QueryEngine
 * injects coordinator userContext and memory-mechanics prompt on top;
 * sideQuestion's fallback uses the base result directly.
 */
export async function fetchSystemPromptParts({
  tools,
  mainLoopModel,
  additionalWorkingDirectories,
  mcpClients,
  customSystemPrompt,
}: {
  tools: Tools
  mainLoopModel: string
  additionalWorkingDirectories: string[]
  mcpClients: MCPServerConnection[]
  customSystemPrompt: string | undefined
}): Promise<{
  defaultSystemPrompt: string[]
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
}> {
  const [defaultSystemPrompt, userContext, systemContext] = await Promise.all([
    customSystemPrompt !== undefined
      ? Promise.resolve([])
      : getSystemPrompt(
          tools,
          mainLoopModel,
          additionalWorkingDirectories,
          mcpClients,
        ),
    getUserContext(),
    customSystemPrompt !== undefined ? Promise.resolve({}) : getSystemContext(),
  ])
  return { defaultSystemPrompt, userContext, systemContext }
}

/**
 * Build CacheSafeParams from raw inputs when getLastCacheSafeParams() is null.
 *
 * Used by the SDK side_question handler (print.ts) on resume before a turn
 * completes — there's no stopHooks snapshot yet. Mirrors the system prompt
 * assembly in QueryEngine.ts:ask() so the rebuilt prefix matches what the
 * main loop will send, preserving the cache hit in the common case.
 *
 * May still miss the cache if the main loop applies extras this path doesn't
 * know about (coordinator mode, memory-mechanics prompt). That's acceptable —
 * the alternative is returning null and failing the side question entirely.
 */
export async function buildSideQuestionFallbackParams({
  tools,
  commands,
  mcpClients,
  messages,
  readFileState,
  toolState,
  taskRegistry,
  credentials,
  getAppState,
  setAppState,
  customSystemPrompt,
  appendSystemPrompt,
  thinkingConfig,
  agents,
}: {
  tools: Tools
  commands: Command[]
  mcpClients: MCPServerConnection[]
  messages: Message[]
  readFileState: FileStateCache
  /** densable awr `toolState:l` — session bag passed in. */
  toolState: ToolStateSlots
  taskRegistry: TaskRegistry
  credentials?: ToolUseContext['credentials']
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  customSystemPrompt: string | undefined
  appendSystemPrompt: string | undefined
  thinkingConfig: ThinkingConfig | undefined
  agents: AgentDefinition[]
}): Promise<CacheSafeParams> {
  const mainLoopModel = getMainLoopModel()
  const appState = getAppState()

  const { defaultSystemPrompt, userContext, systemContext } =
    await fetchSystemPromptParts({
      tools,
      mainLoopModel,
      additionalWorkingDirectories: Array.from(
        appState.toolPermissionContext.additionalWorkingDirectories.keys(),
      ),
      mcpClients,
      customSystemPrompt,
    })

  const chromeResolvedAppend =
    resolveChromeAppendSystemPrompt(appendSystemPrompt)
  const basePromptParts = [
    ...(customSystemPrompt !== undefined
      ? [customSystemPrompt]
      : defaultSystemPrompt),
    ...(chromeResolvedAppend ? [chromeResolvedAppend] : []),
  ]
  const systemPrompt = asSystemPrompt(
    appendLanguageSettingToSystemPrompt(basePromptParts),
  )

  // Strip in-progress assistant message (stop_reason === null) — same guard
  // as btw.tsx. The SDK can fire side_question mid-turn.
  const last = messages.at(-1)
  const forkContextMessages =
    last?.type === 'assistant' && last.message!.stop_reason === null
      ? messages.slice(0, -1)
      : messages

  const toolUseContext: ToolUseContext = {
    options: {
      commands,
      debug: false,
      mainLoopModel,
      tools,
      verbose: false,
      thinkingConfig:
        thinkingConfig ??
        (shouldEnableThinkingByDefault() !== false
          ? { type: 'adaptive' }
          : { type: 'disabled' }),
      mcpClients,
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: { activeAgents: agents, allAgents: [] },
      customSystemPrompt,
      appendSystemPrompt,
    },
    abortController: createAbortController(),
    readFileState,
    toolState,
    credentials: credentials ?? getPinnedCredentials(),
    getAppState,
    taskRegistry,
    session: getBootstrapSession(),
    setAppState,
    // densable y8r(setAppState) for side-question / cache-safe ToolUseContext
    ...createAppStatePermissionContextSetters(setAppState),
    messages: forkContextMessages,
    setInProgressToolUseIDs: createSetInProgressToolUseIDs(taskRegistry),
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
  }

  return {
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext,
    forkContextMessages,
  }
}
