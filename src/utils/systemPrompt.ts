import { feature } from 'bun:bundle'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { ToolUseContext } from '../Tool.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { isBuiltInAgent } from 'src/tools/AgentTool/loadAgentsDir.js'
import { isEnvTruthy } from './envUtils.js'
import {
  getChromeSystemPrompt,
  resolveChromeAppendSystemPrompt,
} from './claudeInChrome/prompt.js'
import { asSystemPrompt, type SystemPrompt } from './systemPromptType.js'

export { asSystemPrompt, type SystemPrompt } from './systemPromptType.js'

const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'

/**
 * Official 2.1.334 (#551) `k4o`: true when a system-prompt segment contains
 * visible non-whitespace text (not just control/whitespace characters).
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: official 2.1.334 `k4o` explicitly excludes ASCII control separators U+001C–U+001F and U+0085
const VISIBLE_SYSTEM_PROMPT_TEXT_RE = /[^\s\u001c-\u001f\u0085]/

export function hasVisibleSystemPromptText(text: string): boolean {
  return VISIBLE_SYSTEM_PROMPT_TEXT_RE.test(text)
}

/**
 * densable hSe (@185935760) — split string customSystemPrompt around
 * SYSTEM_PROMPT_DYNAMIC_BOUNDARY when present on its own line.
 */
export function splitCustomSystemPrompt(prompt: string): string[] {
  const lines = prompt.split('\n')
  const idx = lines.findIndex(
    line => line.trim() === SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  )
  if (idx === -1) return [prompt]
  const prefix = `${lines.slice(0, idx).join('\n')}\n`
  const suffix = `\n${lines.slice(idx + 1).join('\n')}`
  return [
    ...(hasVisibleSystemPromptText(prefix) ? [prefix] : []),
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
    ...(hasVisibleSystemPromptText(suffix) ? [suffix] : []),
  ]
}

function withChromeAppend(appendSystemPrompt: string | undefined): string[] {
  const resolved = resolveChromeAppendSystemPrompt(appendSystemPrompt)
  return resolved ? [resolved] : []
}

function withChromeAppendAndBoundary(
  baseParts: string[],
  appendSystemPrompt: string | undefined,
): string[] {
  const resolved = resolveChromeAppendSystemPrompt(appendSystemPrompt)
  if (!resolved) {
    return baseParts
  }
  const boundaryIdx = baseParts.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
  if (boundaryIdx === -1) {
    return [...baseParts, resolved]
  }
  const chrome = getChromeSystemPrompt()
  if (!resolved.includes(chrome)) {
    return [...baseParts, resolved]
  }
  const remainder = resolved
    .split(chrome)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return [
    ...baseParts.slice(0, boundaryIdx),
    chrome,
    ...baseParts.slice(boundaryIdx),
    ...(remainder ? [remainder] : []),
  ]
}

// Dead code elimination: conditional import for proactive mode.
// Same pattern as prompts.ts — lazy require to avoid pulling the module
// into non-proactive builds.
/* eslint-disable @typescript-eslint/no-require-imports */
const proactiveModule =
  feature('PROACTIVE') || feature('KAIROS')
    ? (require('../proactive/index.js') as typeof import('../proactive/index.js'))
    : null
/* eslint-enable @typescript-eslint/no-require-imports */

function isProactiveActive_SAFE_TO_CALL_ANYWHERE(): boolean {
  return proactiveModule?.isProactiveActive() ?? false
}

/**
 * Builds the effective system prompt array based on priority:
 * 0. Override system prompt (if set, e.g., via loop mode - REPLACES all other prompts)
 * 1. Coordinator system prompt (if coordinator mode is active)
 * 2. Agent system prompt (if mainThreadAgentDefinition is set)
 *    - In proactive mode: agent prompt is APPENDED to default (agent adds domain
 *      instructions on top of the autonomous agent prompt, like teammates do)
 *    - Otherwise: agent prompt REPLACES default
 * 3. Custom system prompt (if specified via --system-prompt)
 * 4. Default system prompt (the standard Claude Code prompt)
 *
 * Plus appendSystemPrompt is always added at the end if specified (except when override is set).
 */
export function buildEffectiveSystemPrompt({
  mainThreadAgentDefinition,
  toolUseContext,
  customSystemPrompt,
  defaultSystemPrompt,
  appendSystemPrompt,
  overrideSystemPrompt,
}: {
  mainThreadAgentDefinition: AgentDefinition | undefined
  toolUseContext: Pick<ToolUseContext, 'options'>
  customSystemPrompt: string | string[] | undefined
  defaultSystemPrompt: string[]
  appendSystemPrompt: string | undefined
  overrideSystemPrompt?: string | null
}): SystemPrompt {
  if (overrideSystemPrompt) {
    return asSystemPrompt([overrideSystemPrompt])
  }
  // Coordinator mode: use coordinator prompt instead of default
  // Use inline env check instead of coordinatorModule to avoid circular
  // dependency issues during test module loading.
  if (
    feature('COORDINATOR_MODE') &&
    isEnvTruthy(process.env.CLAUDE_CODE_COORDINATOR_MODE) &&
    !mainThreadAgentDefinition
  ) {
    // Lazy require to avoid circular dependency at module load time
    const { getCoordinatorSystemPrompt } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../coordinator/coordinatorMode.js') as typeof import('../coordinator/coordinatorMode.js')
    return asSystemPrompt([
      getCoordinatorSystemPrompt(),
      ...withChromeAppend(appendSystemPrompt),
    ])
  }

  const agentSystemPrompt = mainThreadAgentDefinition
    ? isBuiltInAgent(mainThreadAgentDefinition)
      ? mainThreadAgentDefinition.getSystemPrompt({
          toolUseContext: { options: toolUseContext.options },
        })
      : mainThreadAgentDefinition.getSystemPrompt()
    : undefined

  const baseSystemPrompt =
    typeof customSystemPrompt === 'string'
      ? splitCustomSystemPrompt(customSystemPrompt)
      : Array.isArray(customSystemPrompt)
        ? customSystemPrompt
        : defaultSystemPrompt

  // Log agent memory loaded event for main loop agents
  if (mainThreadAgentDefinition?.memory) {
    logEvent('tengu_agent_memory_loaded', {
      ...(process.env.USER_TYPE === 'ant' && {
        agent_type:
          mainThreadAgentDefinition.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      scope:
        mainThreadAgentDefinition.memory as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      source:
        'main-thread' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }

  // In proactive mode, agent instructions are appended to the default prompt
  // rather than replacing it. The proactive default prompt is already lean
  // (autonomous agent identity + memory + env + proactive section), and agents
  // add domain-specific behavior on top — same pattern as teammates.
  if (
    agentSystemPrompt &&
    (feature('PROACTIVE') || feature('KAIROS')) &&
    isProactiveActive_SAFE_TO_CALL_ANYWHERE()
  ) {
    return asSystemPrompt(
      withChromeAppendAndBoundary(
        [
          ...defaultSystemPrompt,
          `\n# Custom Agent Instructions\n${agentSystemPrompt}`,
        ],
        appendSystemPrompt,
      ),
    )
  }

  const shouldAppendAgentPrompt = Boolean(
    mainThreadAgentDefinition &&
      'appendSystemPrompt' in mainThreadAgentDefinition &&
      (mainThreadAgentDefinition as { appendSystemPrompt?: boolean })
        .appendSystemPrompt,
  )
  if (agentSystemPrompt && shouldAppendAgentPrompt) {
    return asSystemPrompt(
      withChromeAppendAndBoundary(
        [...baseSystemPrompt, agentSystemPrompt],
        appendSystemPrompt,
      ),
    )
  }

  return asSystemPrompt(
    withChromeAppendAndBoundary(
      agentSystemPrompt ? [agentSystemPrompt] : baseSystemPrompt,
      appendSystemPrompt,
    ),
  )
}
