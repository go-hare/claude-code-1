/**
 * API-based search adapter — delegates to Anthropic's server-side
 * web_search_20250305 tool via a secondary API call.
 */

import type {
  BetaContentBlock,
  BetaWebSearchTool20250305,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { queryModelWithStreaming } from 'src/services/api/claude.js'
import {
  createTrace,
  endTrace,
  isLangfuseEnabled,
} from 'src/services/langfuse/index.js'
import {
  getIsNonInteractiveSession,
  getSessionId,
} from 'src/bootstrap/state.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { createUserMessage, getContentText } from 'src/utils/messages.js'
import { TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/utils/errors.js'
import {
  getMainLoopModel,
  getSmallFastModel,
  parseUserSpecifiedModel,
} from 'src/utils/model/model.js'
import { jsonParse } from 'src/utils/slowOperations.js'
import { asSystemPrompt } from 'src/utils/systemPromptType.js'
import type { SearchResult, SearchOptions, WebSearchAdapter } from './types.js'
import { withWebSearchDeadline } from './deadline.js'

function normalizeDomainList(domains?: string[]): string[] | undefined {
  if (!domains || domains.length === 0) {
    return undefined
  }
  return Array.from(new Set(domains))
}

export function makeToolSchema(input: {
  allowedDomains?: string[]
  blockedDomains?: string[]
}): BetaWebSearchTool20250305 {
  const allowedDomains = normalizeDomainList(input.allowedDomains)
  const blockedDomains = normalizeDomainList(input.blockedDomains)
  return {
    type: 'web_search_20250305',
    name: 'web_search',
    ...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
    ...(blockedDomains ? { blocked_domains: blockedDomains } : {}),
    max_uses: 8,
  }
}

/**
 * Official 2.1.349: Resolve the model used for web searches and summarizing
 * results. `CLAUDE_CODE_WEB_SEARCH_MODEL` takes precedence over the default
 * `tengu_plum_vx3` / main-loop model selection and supports aliases (e.g.
 * `sonnet`, `haiku`, `opus`) as well as explicit model IDs.
 */
export function resolveWebSearchModel(env: NodeJS.ProcessEnv = process.env): {
  model: string
  useHaiku: boolean
  fromEnvOverride: boolean
} {
  const override = env.CLAUDE_CODE_WEB_SEARCH_MODEL?.trim()
  if (override) {
    return {
      model: parseUserSpecifiedModel(override),
      useHaiku: false,
      fromEnvOverride: true,
    }
  }
  const useHaiku = getFeatureValue_CACHED_MAY_BE_STALE('tengu_plum_vx3', false)
  return {
    model: useHaiku ? getSmallFastModel() : getMainLoopModel(),
    useHaiku,
    fromEnvOverride: false,
  }
}

export class ApiSearchAdapter implements WebSearchAdapter {
  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const { signal, onProgress, allowedDomains, blockedDomains } = options

    const userMessage = createUserMessage({
      content: 'Perform a web search for the query: ' + query,
    })
    const toolSchema = makeToolSchema({ allowedDomains, blockedDomains })

    const { model, useHaiku } = resolveWebSearchModel()
    const langfuseTrace = isLangfuseEnabled()
      ? createTrace({
          sessionId: getSessionId(),
          model,
          provider: getAPIProvider(),
          name: 'web-search-tool',
        })
      : null

    return withWebSearchDeadline(signal, async effectiveSignal => {
      const queryStream = queryModelWithStreaming({
        messages: [userMessage],
        systemPrompt: asSystemPrompt([
          'You are an assistant for performing a web search tool use',
        ]),
        thinkingConfig: useHaiku
          ? { type: 'disabled', mechanical: true }
          : { type: 'enabled' as const, budgetTokens: 10000 },
        tools: [],
        signal: effectiveSignal,
        options: {
          getToolPermissionContext: async () => ({
            mode: 'default' as const,
            additionalWorkingDirectories: new Map(),
            alwaysAllowRules: {},
            alwaysDenyRules: {},
            alwaysAskRules: {},
            isBypassPermissionsModeAvailable: false,
          }),
          model,
          toolChoice: useHaiku
            ? { type: 'tool' as const, name: 'web_search' }
            : undefined,
          isNonInteractiveSession: false,
          hasAppendSystemPrompt: false,
          extraToolSchemas: [toolSchema],
          querySource: 'web_search_tool' as const,
          agents: [],
          mcpTools: [],
          agentId: undefined,
          effortValue: undefined,
          langfuseTrace,
          // Official 2.1.326 (#175): surface API retry progress during web search
          // in interactive sessions (skipping stalled-stream notices).
          onRetryStatus:
            onProgress && !getIsNonInteractiveSession()
              ? status => {
                  if (status?.kind === 'stalled') return
                  onProgress({
                    type: 'search_retry',
                    query,
                    status,
                  })
                }
              : undefined,
        },
      })

      const allContentBlocks: BetaContentBlock[] = []
      let currentToolUseId: string | null = null
      let currentToolUseJson = ''
      const toolUseQueries = new Map<string, string>()
      let progressCounter = 0
      // densable: S = $c(I.message.content) when I.isApiErrorMessage — do NOT
      // treat overload/API Error text as search results (#34 / #35).
      let apiErrorText: string | null = null

      for await (const event of queryStream) {
        if (event.type === 'assistant') {
          const msg = event as {
            message: { content: BetaContentBlock[] }
            isApiErrorMessage?: boolean
          }
          // densable: if (I.isApiErrorMessage) { S=$c(...); continue }
          if (msg.isApiErrorMessage) {
            apiErrorText =
              getContentText(msg.message.content as never) ?? 'API Error'
            continue
          }
          allContentBlocks.push(...msg.message.content)
          continue
        }

        if (event.type === 'stream_event') {
          const streamEvt = event as {
            event?: {
              type: string
              content_block?: {
                type: string
                id?: string
                tool_use_id?: string
                content?: unknown
                [key: string]: unknown
              }
              delta?: {
                type: string
                partial_json?: string
                [key: string]: unknown
              }
              [key: string]: unknown
            }
          }

          if (streamEvt.event?.type === 'content_block_start') {
            const contentBlock = streamEvt.event.content_block
            if (contentBlock && contentBlock.type === 'server_tool_use') {
              currentToolUseId = contentBlock.id as string
              currentToolUseJson = ''
              continue
            }
          }

          if (
            currentToolUseId &&
            streamEvt.event?.type === 'content_block_delta'
          ) {
            const delta = streamEvt.event.delta
            if (delta?.type === 'input_json_delta' && delta.partial_json) {
              currentToolUseJson += delta.partial_json
              try {
                const queryMatch = currentToolUseJson.match(
                  /"query"\s*:\s*"((?:[^"\\]|\\.)*)"/,
                )
                if (queryMatch && queryMatch[1]) {
                  const parsedQuery = jsonParse('"' + queryMatch[1] + '"')
                  if (
                    !toolUseQueries.has(currentToolUseId) ||
                    toolUseQueries.get(currentToolUseId) !== parsedQuery
                  ) {
                    toolUseQueries.set(currentToolUseId, parsedQuery)
                    progressCounter++
                    onProgress?.({
                      type: 'query_update',
                      query: parsedQuery,
                    })
                  }
                }
              } catch {
                // Ignore parsing errors for partial JSON
              }
            }
          }

          if (streamEvt.event?.type === 'content_block_start') {
            const contentBlock = streamEvt.event.content_block
            if (
              contentBlock &&
              contentBlock.type === 'web_search_tool_result'
            ) {
              const toolUseId = contentBlock.tool_use_id as string
              const actualQuery = toolUseQueries.get(toolUseId) || query
              const content = contentBlock.content
              progressCounter++
              onProgress?.({
                type: 'search_results_received',
                resultCount: Array.isArray(content) ? content.length : 0,
                query: actualQuery,
              })
            }
          }
        }
      }

      endTrace(langfuseTrace)

      // Extract SearchResult[] from content blocks
      const results = extractSearchResults(allContentBlocks)
      // densable: if (S!==null && x.results.length===0) throw new tn(S, "web-search-side-query-api-error")
      if (apiErrorText !== null && results.length === 0) {
        throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
          apiErrorText,
          'web-search-side-query-api-error',
        )
      }
      return results
    })
  }
}

function extractSearchResults(blocks: BetaContentBlock[]): SearchResult[] {
  const results: SearchResult[] = []

  for (const block of blocks) {
    if (
      block.type === 'web_search_tool_result' &&
      Array.isArray(block.content)
    ) {
      for (const r of block.content as Array<{
        title: string
        url: string
        page_age?: string
        type?: string
      }>) {
        results.push({
          title: r.title,
          url: r.url,
        })
      }
    }
  }

  return results
}
