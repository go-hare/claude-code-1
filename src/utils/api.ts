import type Anthropic from '@anthropic-ai/sdk'
import type {
  BetaTool,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { createHash } from 'crypto'
import { getBootstrapSession, RootSessionSlot } from './sessionHost.js'
import { hasVisibleSystemPromptText } from './systemPrompt.js'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from 'src/constants/prompts.js'
import { getSystemContext, getUserContext } from 'src/context.js'
import { isAnalyticsDisabled } from 'src/services/analytics/config.js'
import {
  checkStatsigFeatureGate_CACHED_MAY_BE_STALE,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from 'src/services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { prefetchAllMcpResources } from 'src/services/mcp/client.js'
import type { ScopedMcpServerConfig } from 'src/services/mcp/types.js'
import {
  BASH_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  FILE_WRITE_TOOL_NAME,
} from '../constants/toolNames.js'
import {
  normalizeFileEditInput,
  stripTrailingWhitespace,
} from 'src/tools/FileEditTool/utils.js'
import { getRegisteredTools } from './toolRegistry.js'
import type { AgentId } from 'src/types/ids.js'
import type { z } from 'zod/v4'
import { CLI_SYSPROMPT_PREFIXES } from '../constants/system.js'
import { roughTokenCountEstimation } from '../services/tokenEstimation.js'
import {
  toolMatchesName,
  type Tool,
  type ToolPermissionContext,
  type Tools,
} from '../Tool.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import { TASK_OUTPUT_TOOL_NAME } from '../constants/tools.js'
import type { Message } from '../types/message.js'
import { isAgentSwarmsEnabled } from './agentSwarmsEnabled.js'
import {
  modelSupportsStructuredOutputs,
  shouldUseGlobalCacheScope,
} from './betas.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { isEnvDefinedFalsy, isEnvTruthy } from './envUtils.js'
import { remoteHostSchemaProperty } from '../services/tools/remoteToolHost.js'
import { createUserMessage } from './messages.js'
import { getModelEagerInputStreamingSupport } from './model/modelCatalogCapabilities.js'
import {
  type APIProvider,
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  isGenuineBedrockEndpoint,
  isGovCloudBedrockEndpoint,
} from './model/providers.js'
import {
  getFileReadIgnorePatterns,
  normalizePatternsToPath,
} from './permissions/filesystem.js'
import {
  getPlan,
  getPlanFilePath,
  persistFileSnapshotIfRemote,
} from './plans.js'
import { getPlatform } from './platform.js'
import { countFilesRoundedRg } from './ripgrep.js'
import { jsonStringify } from './slowOperations.js'
import type { SystemPrompt } from './systemPromptType.js'
import {
  getDelegationCostsFirstText,
  isDelegationCostsFirst,
  shouldUseSimpleSystemPrompt,
} from './simpleSystemPrompt.js'
import { getToolSchemaCache } from './toolSchemaCache.js'
import {
  recordDeferral,
  resolveToolDescription,
} from './plugins/toolDescribe.js'
import { windowsPathToPosixPath } from './windowsPaths.js'
import { zodToJsonSchema } from './zodToJsonSchema.js'

import {
  isExperimentalBetasDisabled,
  isFineGrainedToolStreamingEnvEnabled,
} from './residualFinalEnvGates.js'
// Extended BetaTool type with strict mode and defer_loading support
type BetaToolWithExtras = BetaTool & {
  strict?: boolean
  defer_loading?: boolean
  cache_control?: {
    type: 'ephemeral'
    scope?: 'global' | 'org'
    ttl?: '5m' | '1h'
  }
  eager_input_streaming?: boolean
}

export type CacheScope = 'global' | 'org'
export type SystemPromptBlock = {
  text: string
  cacheScope: CacheScope | null
}

/**
 * Official 2.1.309 (#1154) + 2.1.346 (#658): decide whether fine-grained tool
 * streaming (`eager_input_streaming`) is enabled for the active provider/model.
 * - `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=0` explicitly turns it off.
 * - AWS GovCloud Bedrock (`ANTHROPIC_BEDROCK_BASE_URL` on `*.amazonaws-us-gov.com`
 *   or `us-gov-*`, or `AWS_REGION=us-gov-*`) enables it by default for long file writes.
 * - Commercial Bedrock / Vertex enable it when model catalog declares support.
 */
export function shouldEnableFineGrainedToolStreaming(options: {
  model?: string
  provider?: APIProvider
  env?: NodeJS.ProcessEnv
  tenguFgts?: boolean
}): boolean {
  const env = options.env ?? process.env
  if (isEnvDefinedFalsy(env.CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING)) {
    return false
  }
  if (isFineGrainedToolStreamingEnvEnabled(env)) {
    return true
  }
  const provider = options.provider ?? getAPIProvider()
  if (provider === 'firstParty') {
    const fgtsFlag =
      options.tenguFgts ??
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_fgts', false)
    return isFirstPartyAnthropicBaseUrl(env) && Boolean(fgtsFlag)
  }
  const eagerSupport = getModelEagerInputStreamingSupport(options.model)
  if (provider === 'vertex') {
    return !env.ANTHROPIC_VERTEX_BASE_URL && Boolean(eagerSupport?.vertex)
  }
  if (provider === 'bedrock') {
    if (isGovCloudBedrockEndpoint(env)) {
      return true
    }
    return isGenuineBedrockEndpoint(env) && Boolean(eagerSupport?.bedrock)
  }
  return false
}

// Fields to filter from tool schemas when swarms are not enabled.
// Null-prototype map: SDK/MCP tools may be named after Object.prototype keys
// (e.g. `constructor`, `toString`). A plain `{}` lookup returns the prototype
// Function, and `for…of fieldsToRemove` then throws during toolToAPISchema —
// official 2.1.221 #10 ("preparing API requests for SDK MCP tools named after
// built-in object properties").
const SWARM_FIELDS_BY_TOOL: Record<string, string[]> = Object.assign(
  Object.create(null),
  {
    [EXIT_PLAN_MODE_V2_TOOL_NAME]: ['launchSwarm', 'teammateCount'],
    [AGENT_TOOL_NAME]: ['name', 'team_name', 'mode'],
  },
)

/**
 * Filter swarm-related fields from a tool's input schema.
 * Called at runtime when isAgentSwarmsEnabled() returns false.
 * Exported for 2.1.221 #10 regression tests (builtin-property tool names).
 */
export function filterSwarmFieldsFromSchema(
  toolName: string,
  schema: Anthropic.Tool.InputSchema,
): Anthropic.Tool.InputSchema {
  // hasOwn: belt-and-suspenders if SWARM_FIELDS_BY_TOOL is ever reassigned
  // to a prototype-bearing object.
  const fieldsToRemove = Object.hasOwn(SWARM_FIELDS_BY_TOOL, toolName)
    ? SWARM_FIELDS_BY_TOOL[toolName]
    : undefined
  if (!fieldsToRemove || fieldsToRemove.length === 0) {
    return schema
  }

  // Clone the schema to avoid mutating the original
  const filtered = { ...schema }
  const props = filtered.properties
  if (props && typeof props === 'object') {
    const filteredProps = { ...(props as Record<string, unknown>) }
    for (const field of fieldsToRemove) {
      delete filteredProps[field]
    }
    filtered.properties = filteredProps
  }

  return filtered
}

export async function toolToAPISchema(
  tool: Tool,
  options: {
    getToolPermissionContext: () => Promise<ToolPermissionContext>
    tools: Tools
    agents: AgentDefinition[]
    allowedAgentTypes?: string[]
    model?: string
    /** When true, mark this tool with defer_loading for tool search */
    deferLoading?: boolean
    /** densable `enginePlacement` — `nls` `isDeferred` when `"deferred"`. */
    enginePlacement?: string
    /** densable `withoutToolDescribeHooks` — skip `nls` / `lFn`. */
    withoutToolDescribeHooks?: boolean
    /** densable `byValueListing` — skip `b8o` when set. */
    byValueListing?: unknown
    cacheControl?: {
      type: 'ephemeral'
      scope?: 'global' | 'org'
      ttl?: '5m' | '1h'
    }
  },
): Promise<BetaToolUnion> {
  // Session-stable base schema: name, description, input_schema, strict,
  // eager_input_streaming. These are computed once per session and cached to
  // prevent mid-session GrowthBook flips (tengu_tool_pear, tengu_fgts) or
  // tool.prompt() drift from churning the serialized tool array bytes.
  // See toolSchemaCache.ts for rationale.
  //
  // Cache key includes inputJSONSchema when present. StructuredOutput instances
  // share the name 'StructuredOutput' but carry different schemas per workflow
  // call — name-only keying returned a stale schema (5.4% → 51% err rate, see
  // PR#25424). MCP tools also set inputJSONSchema but each has a stable schema,
  // so including it preserves their GB-flip cache stability.
  const cacheKey =
    ('inputJSONSchema' in tool && tool.inputJSONSchema
      ? `${tool.name}:${jsonStringify(tool.inputJSONSchema)}`
      : tool.name) + (process.env.CLAUDE_CODE_SIMPLE ? ':simple' : '')
  const cache = getToolSchemaCache()
  let base = cache.get(cacheKey)
  if (!base) {
    const strictToolsEnabled =
      checkStatsigFeatureGate_CACHED_MAY_BE_STALE('tengu_tool_pear')
    // Use tool's JSON schema directly if provided, otherwise convert Zod schema
    let input_schema = (
      'inputJSONSchema' in tool && tool.inputJSONSchema
        ? tool.inputJSONSchema
        : zodToJsonSchema(tool.inputSchema)
    ) as Anthropic.Tool.InputSchema

    // Filter out swarm-related fields when swarms are not enabled
    // This ensures external non-EAP users don't see swarm features in the schema
    if (!isAgentSwarmsEnabled()) {
      input_schema = filterSwarmFieldsFromSchema(tool.name, input_schema)
    }

    // densable `$2` + `bwt`: forwarding on adds optional `_host` for a
    // remote-capable tool. `yPe` (`KJ`) is false with no announced machine,
    // so `bwt` does not strip it.
    const hostField = remoteHostSchemaProperty()
    if (hostField && tool.remoteExecution?.supported === true) {
      const properties = {
        ...((input_schema.properties ?? {}) as Record<string, unknown>),
        ...hostField,
      }
      input_schema = { ...input_schema, properties }
    }

    const leanPrompt = shouldUseSimpleSystemPrompt({ model: options.model })
    const agentTool = toolMatchesName(tool, AGENT_TOOL_NAME)
    // densable qO: Ne = K && Agent ? cQn(B) : void 0; En = Ne===true ? vte() : void 0
    const delegationCostsFirst =
      agentTool && leanPrompt
        ? isDelegationCostsFirst(options.model)
        : undefined
    const delegationCostsFirstText =
      delegationCostsFirst === true ? getDelegationCostsFirstText() : undefined
    const promptOpts = {
      getToolPermissionContext: options.getToolPermissionContext,
      tools: options.tools,
      agents: options.agents,
      allowedAgentTypes: options.allowedAgentTypes,
      model: options.model,
      leanPrompt,
      ...(agentTool && {
        delegationCostsFirst,
        ...(delegationCostsFirstText !== undefined && {
          delegationCostsFirstText,
        }),
      }),
    }
    // densable HJn / pIe — CLAUDE_CODE_SIMPLE is raw env, not isEnvTruthy.
    // searchHint wins; otherwise the first trimmed line of the prompt.
    let description: string
    if (process.env.CLAUDE_CODE_SIMPLE) {
      if (tool.searchHint) {
        description = tool.searchHint
      } else {
        const full = await tool.prompt(promptOpts)
        const first = full.split('\n', 1)[0]?.trim() ?? ''
        description = first !== '' ? first : full
      }
    } else {
      description = await tool.prompt(promptOpts)
    }
    // densable HJn → nls: `ao=withoutToolDescribeHooks?{description:On,
    // isDeferred:fo}:await nls(e,On,fo)` then `b8o` when listing is live.
    const fo =
      options.enginePlacement === 'deferred' || Boolean(options.deferLoading)
    const ao = options.withoutToolDescribeHooks
      ? { description, isDeferred: fo }
      : await resolveToolDescription(tool, description, fo)
    if (
      !options.withoutToolDescribeHooks &&
      options.byValueListing === undefined
    ) {
      recordDeferral(
        tool.name,
        ao.isDeferred !== fo ? ao.isDeferred : undefined,
      )
    }
    description = ao.description
    base = {
      name: tool.name,
      description,
      input_schema,
    }

    // Only add strict if:
    // 1. Feature flag is enabled
    // 2. Tool has strict: true
    // 3. Model is provided and supports it (not all models support it right now)
    //    (if model is not provided, assume we can't use strict tools)
    if (
      strictToolsEnabled &&
      tool.strict === true &&
      options.model &&
      modelSupportsStructuredOutputs(options.model)
    ) {
      base.strict = true
    }

    // Enable fine-grained tool streaming via per-tool API field.
    // Without FGTS, the API buffers entire tool input parameters before sending
    // input_json_delta events, causing multi-minute hangs on large tool inputs.
    // Gated to direct api.anthropic.com: proxies (LiteLLM etc.) and Bedrock/Vertex
    // with Claude 4.5 reject this field with 400. See GH#32742, PR #21729.
    // Official ENABLE_FINE_GRAINED_TOOL_STREAMING densable.
    // Official _bn(provider, eagerSupport) (2.1.309 #1154) + 2.1.346 (#658):
    // - explicit falsy env (CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=0) disables
    // - firstParty + firstPartyBaseUrl + tengu_fgts
    // - vertex + !ANTHROPIC_VERTEX_BASE_URL + model.eager_input_streaming.vertex
    // - bedrock + GovCloud endpoint OR (isGenuineBedrockEndpoint() + model.eager_input_streaming.bedrock)
    // - explicit truthy env enables
    if (
      shouldEnableFineGrainedToolStreaming({
        model: options.model,
        provider: getAPIProvider(),
        env: process.env,
      })
    ) {
      base.eager_input_streaming = true
    }

    cache.set(cacheKey, base)
  }

  // Per-request overlay: defer_loading and cache_control vary by call
  // (tool search defers different tools per turn; cache markers move).
  // Explicit field copy avoids mutating the cached base and sidesteps
  // BetaTool.cache_control's `| null` clashing with our narrower type.
  const schema: BetaToolWithExtras = {
    name: base.name,
    description: base.description,
    input_schema: base.input_schema,
    ...(base.strict && { strict: true }),
    ...(base.eager_input_streaming && { eager_input_streaming: true }),
  }

  // Add defer_loading if requested (for tool search feature)
  if (options.deferLoading) {
    schema.defer_loading = true
  }

  if (options.cacheControl) {
    schema.cache_control = options.cacheControl
  }

  // CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS is the kill switch for beta API
  // shapes. Strips defer_loading and other beta fields from tool schemas.
  // cache_control is allowlisted: the base {type: 'ephemeral'} shape is
  // standard prompt caching (Bedrock/Vertex supported); the beta sub-fields
  // (scope, ttl) are already gated upstream by shouldIncludeFirstPartyOnlyBetas
  // which independently respects this kill switch.
  // github.com/anthropics/claude-code/issues/20031
  // Official DISABLE_EXPERIMENTAL_BETAS densable.
  let experimentalBetasDisabled = isExperimentalBetasDisabled()
  if (experimentalBetasDisabled) {
    const allowed = new Set([
      'name',
      'description',
      'input_schema',
      'cache_control',
    ])
    const stripped = Object.keys(schema).filter(k => !allowed.has(k))
    if (stripped.length > 0) {
      logStripOnce(stripped)
      return {
        name: schema.name,
        description: schema.description,
        input_schema: schema.input_schema,
        ...(schema.cache_control && { cache_control: schema.cache_control }),
      }
    }
  }

  // Note: We cast to BetaTool but the extra fields are still present at runtime
  // and will be serialized in the API request, even though they're not in the SDK's
  // BetaTool type definition. This is intentional for beta features.
  return schema as BetaTool
}

const fallbackApiSession = { root: {} as object }
const apiSessionStateBySession = new RootSessionSlot(() => ({
  loggedStrip: false,
}))

function getApiSessionState(): { loggedStrip: boolean } {
  try {
    const session = getBootstrapSession()
    if (session?.root) return apiSessionStateBySession.of(session)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return apiSessionStateBySession.of(fallbackApiSession)
}

function logStripOnce(stripped: string[]): void {
  const state = getApiSessionState()
  if (state.loggedStrip) return
  state.loggedStrip = true
  logForDebugging(
    `[betas] Stripped from tool schemas: [${stripped.join(', ')}] (CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1)`,
  )
}

/**
 * Log stats about first block for analyzing prefix matching config
 * (see https://console.statsig.com/4aF3Ewatb6xPVpCwxb5nA3/dynamic_configs/claude_cli_system_prompt_prefixes)
 */
export function logAPIPrefix(systemPrompt: SystemPrompt): void {
  const [firstSyspromptBlock] = splitSysPromptPrefix(systemPrompt)
  const firstSystemPrompt = firstSyspromptBlock?.text
  logEvent('tengu_sysprompt_block', {
    snippet: firstSystemPrompt?.slice(
      0,
      20,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    length: firstSystemPrompt?.length ?? 0,
    hash: (firstSystemPrompt
      ? createHash('sha256').update(firstSystemPrompt).digest('hex')
      : '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Split system prompt blocks by content type for API matching and cache control.
 * See https://console.statsig.com/4aF3Ewatb6xPVpCwxb5nA3/dynamic_configs/claude_cli_system_prompt_prefixes
 *
 * Behavior depends on feature flags and options:
 *
 * 1. MCP tools present (skipGlobalCacheForSystemPrompt=true):
 *    Returns up to 3 blocks with org-level caching (no global cache on system prompt):
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope='org')
 *    - Everything else concatenated (cacheScope='org')
 *
 * 2. Global cache mode with boundary marker (1P only, boundary found):
 *    Returns up to 4 blocks:
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope=null)
 *    - Static content before boundary (cacheScope='global')
 *    - Dynamic content after boundary (cacheScope=null)
 *
 * 3. Default mode (3P providers, or boundary missing):
 *    Returns up to 3 blocks with org-level caching:
 *    - Attribution header (cacheScope=null)
 *    - System prompt prefix (cacheScope='org')
 *    - Everything else concatenated (cacheScope='org')
 */
export const SYSTEM_PROMPT_STATIC_BREAKPOINT =
  '__SYSTEM_PROMPT_STATIC_BREAKPOINT__'

/**
 * Official 2.1.328 `YXr` (`chunk@292335968.js:870`) — split a string around a
 * marker only when the marker appears alone on its own line.
 */
function splitOnStandaloneMarkerLine(text: string, marker: string): string[] {
  let idx = text.indexOf(marker)
  while (idx !== -1) {
    const lineStart = idx === 0 ? 0 : text.lastIndexOf('\n', idx - 1) + 1
    const nextNewline = text.indexOf('\n', idx)
    const lineEnd = nextNewline === -1 ? text.length : nextNewline
    if (text.slice(lineStart, lineEnd).trim() === marker) {
      const before = text.slice(0, lineStart)
      const after = text.slice(lineEnd)
      return [
        ...(before.trim() ? [before] : []),
        marker,
        ...(after.trim() ? [after] : []),
      ]
    }
    if (nextNewline === -1) break
    idx = text.indexOf(marker, nextNewline + 1)
  }
  return [text]
}

/** Official 2.1.328 `bai` (`chunk@292335968.js:1334`). */
function splitStaticBreakpointBlocks(text: string): string[] {
  if (!text.includes(SYSTEM_PROMPT_STATIC_BREAKPOINT)) return [text]
  return splitOnStandaloneMarkerLine(
    text,
    SYSTEM_PROMPT_STATIC_BREAKPOINT,
  ).filter(chunk => chunk !== SYSTEM_PROMPT_STATIC_BREAKPOINT)
}

export function splitSysPromptPrefix(
  systemPrompt: SystemPrompt,
  options?: { skipGlobalCacheForSystemPrompt?: boolean },
): SystemPromptBlock[] {
  const useGlobalCacheFeature = shouldUseGlobalCacheScope()
  if (useGlobalCacheFeature && options?.skipGlobalCacheForSystemPrompt) {
    logEvent('tengu_sysprompt_using_tool_based_cache', {
      promptBlockCount: systemPrompt.length,
    })

    // Filter out boundary marker, return blocks without global scope
    let attributionHeader: string | undefined
    let systemPromptPrefix: string | undefined
    const rest: string[] = []

    for (const prompt of systemPrompt) {
      if (!prompt) continue
      if (prompt === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue // Skip boundary
      if (prompt.startsWith('x-anthropic-billing-header')) {
        attributionHeader = prompt
      } else if (CLI_SYSPROMPT_PREFIXES.has(prompt)) {
        systemPromptPrefix = prompt
      } else {
        rest.push(splitStaticBreakpointBlocks(prompt).join(''))
      }
    }

    const result: SystemPromptBlock[] = []
    if (attributionHeader) {
      result.push({ text: attributionHeader, cacheScope: null })
    }
    if (systemPromptPrefix) {
      result.push({ text: systemPromptPrefix, cacheScope: 'org' })
    }
    const restJoined = rest.join('\n\n')
    if (restJoined) {
      result.push({ text: restJoined, cacheScope: 'org' })
    }
    return result
  }

  if (useGlobalCacheFeature) {
    const boundaryIndex = systemPrompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
    if (boundaryIndex !== -1) {
      let attributionHeader: string | undefined
      let systemPromptPrefix: string | undefined
      const staticBlocks: string[] = []
      const dynamicBlocks: string[] = []

      for (let i = 0; i < systemPrompt.length; i++) {
        const block = systemPrompt[i]
        if (!block || block === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue

        if (block.startsWith('x-anthropic-billing-header')) {
          attributionHeader = block
        } else if (CLI_SYSPROMPT_PREFIXES.has(block)) {
          systemPromptPrefix = block
        } else if (i < boundaryIndex) {
          staticBlocks.push(block)
        } else {
          dynamicBlocks.push(block)
        }
      }

      const result: SystemPromptBlock[] = []
      if (attributionHeader)
        result.push({ text: attributionHeader, cacheScope: null })
      if (systemPromptPrefix)
        result.push({ text: systemPromptPrefix, cacheScope: null })
      const staticJoined = staticBlocks.join('\n\n')
      const staticChunks = staticJoined
        ? splitStaticBreakpointBlocks(staticJoined)
        : []
      for (const chunk of staticChunks) {
        result.push({ text: chunk, cacheScope: 'global' })
      }
      // Official 2.1.328 `kai` (`chunk@292335968.js:5027`): preserve org-scoped
      // caching on the dynamic suffix when there is <= 1 global static block;
      // drop to null only when multiple static blocks already occupy the slots.
      const dynamicJoined = dynamicBlocks.join('\n\n')
      if (dynamicJoined) {
        result.push({
          text: dynamicJoined,
          cacheScope: staticChunks.length > 1 ? null : 'org',
        })
      }

      logEvent('tengu_sysprompt_boundary_found', {
        blockCount: result.length,
        staticBlockLength: staticJoined.length,
        dynamicBlockLength: dynamicJoined.length,
      })

      return result
    } else {
      logEvent('tengu_sysprompt_missing_boundary_marker', {
        promptBlockCount: systemPrompt.length,
      })
    }
  }
  let attributionHeader: string | undefined
  let systemPromptPrefix: string | undefined
  const staticParts: string[] = []
  const dynamicParts: string[] = []
  const fallbackBoundaryIndex = systemPrompt.indexOf(
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  )

  for (let i = 0; i < systemPrompt.length; i++) {
    const block = systemPrompt[i]
    if (!block || block === SYSTEM_PROMPT_DYNAMIC_BOUNDARY) continue

    if (block.startsWith('x-anthropic-billing-header')) {
      attributionHeader = block
    } else if (CLI_SYSPROMPT_PREFIXES.has(block)) {
      systemPromptPrefix = block
    } else if (fallbackBoundaryIndex !== -1 && i < fallbackBoundaryIndex) {
      staticParts.push(splitStaticBreakpointBlocks(block).join(''))
    } else {
      dynamicParts.push(
        fallbackBoundaryIndex === -1
          ? splitStaticBreakpointBlocks(block).join('')
          : block,
      )
    }
  }

  // Official 2.1.334 (#551) `mEa`: on Bedrock, Vertex/Agent Platform, Foundry,
  // gateways, or with experimental betas off (`!useGlobalCacheFeature`), when a
  // `--system-prompt` includes `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__` with visible
  // text on both sides, give the text above the boundary its own org-scoped
  // cache breakpoint instead of merging everything into a single block.
  const staticJoined = staticParts.join('\n\n')
  const dynamicJoined = dynamicParts.join('\n\n')
  const splitAtBoundary =
    fallbackBoundaryIndex !== -1 &&
    hasVisibleSystemPromptText(staticJoined) &&
    hasVisibleSystemPromptText(dynamicJoined)

  const result: SystemPromptBlock[] = []
  if (attributionHeader)
    result.push({ text: attributionHeader, cacheScope: null })
  if (systemPromptPrefix)
    result.push({
      text: systemPromptPrefix,
      cacheScope: splitAtBoundary ? null : 'org',
    })
  const chunks = splitAtBoundary
    ? [staticJoined, `\n\n${dynamicJoined}`]
    : [[...staticParts, ...dynamicParts].join('\n\n')]
  for (const chunk of chunks) {
    if (chunk) result.push({ text: chunk, cacheScope: 'org' })
  }
  return result
}

export function appendSystemContext(
  systemPrompt: SystemPrompt,
  context: { [k: string]: string },
): string[] {
  return [
    ...systemPrompt,
    Object.entries(context)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\n'),
  ].filter(Boolean)
}

export function prependUserContext(
  messages: Message[],
  context: { [k: string]: string },
): Message[] {
  if (process.env.NODE_ENV === 'test') {
    return messages
  }

  if (Object.entries(context).length === 0) {
    return messages
  }

  // Extract claudeMd as a dedicated high-weight user message so it isn't
  // buried inside the generic <system-reminder> with the "may or may not be
  // relevant" disclaimer, which would degrade its instructional weight.
  const { claudeMd, ...rest } = context
  const result: Message[] = []

  if (claudeMd) {
    result.push(
      createUserMessage({
        content: `<project-instructions>\n${claudeMd}\n</project-instructions>\n`,
        isMeta: true,
      }),
    )
  }

  const restEntries = Object.entries(rest)
  if (restEntries.length > 0) {
    result.push(
      createUserMessage({
        content: `<system-reminder>\nAs you answer the user's questions, you can use the following context:\n${restEntries
          .map(([key, value]) => `# ${key}\n${value}`)
          .join('\n')}

      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.\n</system-reminder>\n`,
        isMeta: true,
      }),
    )
  }

  return [...result, ...messages]
}

/**
 * Log metrics about context and system prompt size
 */
export async function logContextMetrics(
  mcpConfigs: Record<string, ScopedMcpServerConfig>,
  toolPermissionContext: ToolPermissionContext,
): Promise<void> {
  // Early return if logging is disabled
  if (isAnalyticsDisabled()) {
    return
  }
  const [{ tools: mcpTools }, tools, userContext, systemContext] =
    await Promise.all([
      prefetchAllMcpResources(mcpConfigs),
      getRegisteredTools(toolPermissionContext),
      getUserContext(),
      getSystemContext(),
    ])
  // Extract individual context sizes and calculate total
  const gitStatusSize = systemContext.gitStatus?.length ?? 0
  const claudeMdSize = userContext.claudeMd?.length ?? 0

  // Calculate total context size
  const totalContextSize = gitStatusSize + claudeMdSize

  // Get file count using ripgrep (rounded to nearest power of 10 for privacy)
  const currentDir = getCwd()
  const ignorePatternsByRoot = getFileReadIgnorePatterns(toolPermissionContext)
  const normalizedIgnorePatterns = normalizePatternsToPath(
    ignorePatternsByRoot,
    currentDir,
  )
  const fileCount = await countFilesRoundedRg(
    currentDir,
    AbortSignal.timeout(1000),
    normalizedIgnorePatterns,
  )

  // Calculate tool metrics
  let mcpToolsCount = 0
  let mcpServersCount = 0
  let mcpToolsTokens = 0
  let nonMcpToolsCount = 0
  let nonMcpToolsTokens = 0

  const nonMcpTools = tools.filter(tool => !tool.isMcp)
  mcpToolsCount = mcpTools.length
  nonMcpToolsCount = nonMcpTools.length

  // Extract unique server names from MCP tool names (format: mcp__servername__toolname)
  const serverNames = new Set<string>()
  for (const tool of mcpTools) {
    const parts = tool.name.split('__')
    if (parts.length >= 3 && parts[1]) {
      serverNames.add(parts[1])
    }
  }
  mcpServersCount = serverNames.size

  // Estimate tool tokens locally for analytics (avoids N API calls per session)
  // Use inputJSONSchema (plain JSON Schema) when available, otherwise convert Zod schema
  for (const tool of mcpTools) {
    const schema =
      'inputJSONSchema' in tool && tool.inputJSONSchema
        ? tool.inputJSONSchema
        : zodToJsonSchema(tool.inputSchema)
    mcpToolsTokens += roughTokenCountEstimation(jsonStringify(schema))
  }
  for (const tool of nonMcpTools) {
    const schema =
      'inputJSONSchema' in tool && tool.inputJSONSchema
        ? tool.inputJSONSchema
        : zodToJsonSchema(tool.inputSchema)
    nonMcpToolsTokens += roughTokenCountEstimation(jsonStringify(schema))
  }

  logEvent('tengu_context_size', {
    git_status_size: gitStatusSize,
    claude_md_size: claudeMdSize,
    total_context_size: totalContextSize,
    project_file_count_rounded: fileCount,
    mcp_tools_count: mcpToolsCount,
    mcp_servers_count: mcpServersCount,
    mcp_tools_tokens: mcpToolsTokens,
    non_mcp_tools_count: nonMcpToolsCount,
    non_mcp_tools_tokens: nonMcpToolsTokens,
  })
}

// TODO: Generalize this to all tools
export function normalizeToolInput<T extends Tool>(
  tool: T,
  input: z.infer<T['inputSchema']>,
  agentId?: AgentId,
): z.infer<T['inputSchema']> {
  switch (tool.name) {
    case EXIT_PLAN_MODE_V2_TOOL_NAME: {
      // Always inject plan content and file path for ExitPlanModeV2 so hooks/SDK get the plan.
      // The V2 tool reads plan from file instead of input, but hooks/SDK
      const plan = getPlan(agentId)
      const planFilePath = getPlanFilePath(agentId)
      // Persist file snapshot for CCR sessions so the plan survives pod recycling
      void persistFileSnapshotIfRemote()
      return plan !== null ? { ...input, plan, planFilePath } : input
    }
    case BASH_TOOL_NAME: {
      const { BashTool } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('src/tools/BashTool/BashTool.js') as typeof import('src/tools/BashTool/BashTool.js')
      // Validated upstream, won't throw
      const parsed = BashTool.inputSchema.parse(input)
      const { command, timeout, description } = parsed
      const cwd = getCwd()
      let normalizedCommand = command.replace(`cd ${cwd} && `, '')
      if (getPlatform() === 'windows') {
        normalizedCommand = normalizedCommand.replace(
          `cd ${windowsPathToPosixPath(cwd)} && `,
          '',
        )
      }

      // Replace \\; with \; (commonly needed for find -exec commands)
      normalizedCommand = normalizedCommand.replace(/\\\\;/g, '\\;')

      // Logging for commands that are only echoing a string. This is to help us understand how often  Claude talks via bash
      if (/^echo\s+["']?[^|&;><]*["']?$/i.test(normalizedCommand.trim())) {
        logEvent('tengu_bash_tool_simple_echo', {})
      }

      // Check for run_in_background (may not exist in schema if CLAUDE_CODE_DISABLE_BACKGROUND_TASKS is set)
      const run_in_background =
        'run_in_background' in parsed ? parsed.run_in_background : undefined

      // SAFETY: Cast is safe because input was validated by .parse() above.
      // TypeScript can't narrow the generic T based on switch(tool.name), so it
      // doesn't know the return type matches T['inputSchema']. This is a fundamental
      // TS limitation with generics, not bypassable without major refactoring.
      return {
        command: normalizedCommand,
        description,
        ...(timeout !== undefined && { timeout }),
        ...(description !== undefined && { description }),
        ...(run_in_background !== undefined && { run_in_background }),
        ...('dangerouslyDisableSandbox' in parsed &&
          parsed.dangerouslyDisableSandbox !== undefined && {
            dangerouslyDisableSandbox: parsed.dangerouslyDisableSandbox,
          }),
      } as z.infer<T['inputSchema']>
    }
    case FILE_EDIT_TOOL_NAME: {
      const { FileEditTool } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('src/tools/FileEditTool/FileEditTool.js') as typeof import('src/tools/FileEditTool/FileEditTool.js')
      // Validated upstream, won't throw
      const parsedInput = FileEditTool.inputSchema.parse(input)

      // This is a workaround for tokens claude can't see
      const { file_path, edits } = normalizeFileEditInput({
        file_path: parsedInput.file_path,
        edits: [
          {
            old_string: parsedInput.old_string,
            new_string: parsedInput.new_string,
            replace_all: parsedInput.replace_all,
          },
        ],
      })

      // SAFETY: See comment in BashTool case above
      return {
        replace_all: edits[0]!.replace_all,
        file_path,
        old_string: edits[0]!.old_string,
        new_string: edits[0]!.new_string,
      } as z.infer<T['inputSchema']>
    }
    case FILE_WRITE_TOOL_NAME: {
      const { FileWriteTool } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('src/tools/FileWriteTool/FileWriteTool.js') as typeof import('src/tools/FileWriteTool/FileWriteTool.js')
      // Validated upstream, won't throw
      const parsedInput = FileWriteTool.inputSchema.parse(input)

      // Markdown uses two trailing spaces as a hard line break — don't strip.
      const isMarkdown = /\.(md|mdx)$/i.test(parsedInput.file_path)

      // SAFETY: See comment in BashTool case above
      return {
        file_path: parsedInput.file_path,
        content: isMarkdown
          ? parsedInput.content
          : stripTrailingWhitespace(parsedInput.content),
      } as z.infer<T['inputSchema']>
    }
    case TASK_OUTPUT_TOOL_NAME: {
      // Normalize legacy parameter names from AgentOutputTool/BashOutputTool
      const legacyInput = input as Record<string, unknown>
      const taskId =
        legacyInput.task_id ?? legacyInput.agentId ?? legacyInput.bash_id
      const timeout =
        legacyInput.timeout ??
        (typeof legacyInput.wait_up_to === 'number'
          ? legacyInput.wait_up_to * 1000
          : undefined)
      // SAFETY: See comment in BashTool case above
      return {
        task_id: taskId ?? '',
        block: legacyInput.block ?? true,
        timeout: timeout ?? 30000,
      } as z.infer<T['inputSchema']>
    }
    default:
      return input
  }
}

// Strips fields that were added by normalizeToolInput before sending to API
// (e.g., plan field from ExitPlanModeV2 which has an empty input schema)
export function normalizeToolInputForAPI<T extends Tool>(
  tool: T,
  input: z.infer<T['inputSchema']>,
): z.infer<T['inputSchema']> {
  switch (tool.name) {
    case EXIT_PLAN_MODE_V2_TOOL_NAME: {
      // Strip injected fields before sending to API (schema expects empty object)
      if (
        input &&
        typeof input === 'object' &&
        ('plan' in input || 'planFilePath' in input)
      ) {
        const { plan, planFilePath, ...rest } = input as Record<string, unknown>
        return rest as z.infer<T['inputSchema']>
      }
      return input
    }
    case FILE_EDIT_TOOL_NAME: {
      // Strip synthetic old_string/new_string/replace_all from OLD sessions
      // that were resumed from transcripts written before PR #20357, where
      // normalizeToolInput used to synthesize these. Needed so old --resume'd
      // transcripts don't send whole-file copies to the API. New sessions
      // don't need this (synthesis moved to emission time).
      if (input && typeof input === 'object' && 'edits' in input) {
        const { old_string, new_string, replace_all, ...rest } =
          input as Record<string, unknown>
        return rest as z.infer<T['inputSchema']>
      }
      return input
    }
    default:
      return input
  }
}
