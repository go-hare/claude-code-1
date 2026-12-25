import type { PermissionResult } from 'src/utils/permissions/PermissionResult.js'
import { z } from 'zod/v4'
import { buildTool, type ToolDef } from 'src/Tool.js'
import { AbortError } from 'src/utils/errors.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { jsonStringify } from 'src/utils/slowOperations.js'
import { createAdapter } from './adapters/index.js'
import { withWebSearchDeadline } from './adapters/deadline.js'
import { getWebSearchPrompt, WEB_SEARCH_TOOL_NAME } from './prompt.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseMessage,
  renderToolUseProgressMessage,
} from './UI.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    query: z.string().min(2).describe('The search query to use'),
    allowed_domains: z
      .array(z.string())
      .optional()
      .describe('Only include search results from these domains'),
    blocked_domains: z
      .array(z.string())
      .optional()
      .describe('Never include search results from these domains'),
    num_results: z
      .number()
      .optional()
      .describe('Number of search results to return (default: 8)'),
    livecrawl: z
      .enum(['fallback', 'preferred'])
      .optional()
      .describe(
        "Live crawl mode - 'fallback': use live crawling as backup if cached content unavailable, 'preferred': prioritize live crawling (default: 'fallback')",
      ),
    search_type: z
      .enum(['auto', 'fast', 'deep'])
      .optional()
      .describe(
        "Search type - 'auto': balanced search (default), 'fast': quick results, 'deep': comprehensive search",
      ),
    context_max_characters: z
      .number()
      .optional()
      .describe(
        'Maximum characters for context string optimized for LLMs (default: 10000)',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const searchResultSchema = lazySchema(() => {
  const searchHitSchema = z.object({
    title: z.string().describe('The title of the search result'),
    url: z.string().describe('The URL of the search result'),
    snippet: z
      .string()
      .optional()
      .describe('A short description of the search result'),
  })

  return z.object({
    tool_use_id: z.string().describe('ID of the tool use'),
    content: z.array(searchHitSchema).describe('Array of search hits'),
  })
})

export type SearchResult = z.infer<ReturnType<typeof searchResultSchema>>

const outputSchema = lazySchema(() =>
  z.object({
    query: z.string().describe('The search query that was executed'),
    results: z
      .array(z.union([searchResultSchema(), z.string()]))
      .describe('Search results and/or text commentary from the model'),
    durationSeconds: z
      .number()
      .describe('Time taken to complete the search operation'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

// Re-export WebSearchProgress from centralized types to break import cycles
export type { WebSearchProgress } from 'src/types/tools.js'

import type { WebSearchProgress } from 'src/types/tools.js'

/**
 * Official 2.1.353 (#204): normalize `allowed_domains`/`blocked_domains` entries
 * written as full URLs (e.g. `https://docs.example.com/guide`) or with leading
 * wildcards (e.g. `*.example.com`) down to bare lowercased hostnames.
 */
export function normalizeWebSearchDomain(raw: string): string {
  let value = raw.trim()
  if (!value) return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    // Strip scheme first so leading wildcards in URLs (e.g. `https://*.example.com/a`)
    // don't fail `new URL()` parsing.
    value = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
  }
  // Drop userinfo, path, query, fragment, and port.
  value = value.replace(/[/?#].*$/, '')
  const atIdx = value.lastIndexOf('@')
  if (atIdx >= 0) {
    value = value.slice(atIdx + 1)
  }
  value = value.replace(/:\d+$/, '')
  // Strip leading wildcard(s) like `*.` or `*` and surrounding dots.
  value = value.replace(/^(?:\*\.)+/, '').replace(/^\.+|\.+$/g, '')
  return value.toLowerCase()
}

/**
 * Official 2.1.332 (#76) + 2.1.353 (#204): strip empty `allowed_domains`/
 * `blocked_domains` arrays, normalize URL/wildcard entries to bare hostnames,
 * and deduplicate repeated entries before schema validation and API dispatch.
 */
export function coerceWebSearchInput(
  input: unknown,
): { input: z.infer<InputSchema>; shapeClass: string } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null
  }
  const raw = input as Record<string, unknown>
  const out: Record<string, unknown> = { ...raw }
  const reasons: string[] = []
  for (const key of ['allowed_domains', 'blocked_domains'] as const) {
    const val = raw[key]
    if (!Array.isArray(val)) continue
    if (val.length === 0) {
      delete out[key]
      reasons.push(`${key}_empty`)
    } else {
      let normalizedAny = false
      const normalized: unknown[] = []
      for (const entry of val) {
        if (typeof entry === 'string') {
          const norm = normalizeWebSearchDomain(entry)
          if (norm !== entry) normalizedAny = true
          if (norm) normalized.push(norm)
          else normalizedAny = true
        } else {
          normalized.push(entry)
        }
      }
      if (normalized.length === 0) {
        delete out[key]
        reasons.push(`${key}_empty`)
      } else {
        const deduped = Array.from(new Set(normalized))
        if (normalizedAny) {
          out[key] = deduped
          reasons.push(`${key}_normalized`)
        } else if (deduped.length < val.length) {
          out[key] = deduped
          reasons.push(`${key}_repeated`)
        }
      }
    }
  }
  return reasons.length > 0
    ? { input: out as z.infer<InputSchema>, shapeClass: reasons.join(',') }
    : null
}

function sanitizeDomains(domains?: string[]): string[] | undefined {
  if (!domains || domains.length === 0) return undefined
  const normalized = domains
    .map(normalizeWebSearchDomain)
    .filter((d): d is string => d.length > 0)
  if (normalized.length === 0) return undefined
  return Array.from(new Set(normalized))
}

export const WebSearchTool = buildTool({
  name: WEB_SEARCH_TOOL_NAME,
  searchHint: 'search the web for current information',
  backgrounding: 'detach',
  maxResultSizeChars: 100_000,
  shouldDefer: true,
  async description(input) {
    return `Claude wants to search the web for: ${input.query}`
  },
  userFacingName() {
    return 'Web Search'
  },
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Searching for ${summary}` : 'Searching the web'
  },
  isEnabled() {
    // Always enabled — the adapter factory selects the appropriate backend
    // (API server-side search or Bing fallback) based on provider capabilities.
    return true
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  coerceInput: coerceWebSearchInput,
  toAutoClassifierInput(input) {
    return input.query
  },
  async prompt() {
    return getWebSearchPrompt()
  },
  renderToolUseMessage,
  renderToolUseProgressMessage,
  renderToolResultMessage,
  extractSearchText() {
    return ''
  },
  create(deps) {
    return {
      async checkPermissions(_input): Promise<PermissionResult> {
        return {
          behavior: 'passthrough',
          message: 'WebSearchTool requires permission.',
          suggestions: [
            {
              type: 'addRules',
              rules: [{ toolName: WEB_SEARCH_TOOL_NAME }],
              behavior: 'allow',
              destination: 'localSettings',
            },
          ],
        }
      },
      async validateInput(input) {
        const { query, allowed_domains, blocked_domains } = input
        if (!query.length) {
          return {
            result: false,
            message: 'Error: Missing query',
            errorCode: 1,
          }
        }
        if (allowed_domains?.length && blocked_domains?.length) {
          return {
            result: false,
            message:
              'Error: Cannot specify both allowed_domains and blocked_domains in the same request',
            errorCode: 2,
          }
        }
        return { result: true }
      },
      async call(input, callCtx) {
        const startTime = performance.now()
        const { query } = input
        const { signal, onProgress } = callCtx

        // densable 2.1.212 / 2.1.325: sessionSpawnCaps token-bucket WebSearch budget.
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const {
            consumeWebSearchBudgetOrCapMessage,
            resolveMaxWebSearchesPerSession,
          } =
            require('src/utils/sessionSpawnCaps.js') as typeof import('src/utils/sessionSpawnCaps.js')
          const budget = deps.taskRegistry?.getWebSearchBudget?.()
          if (budget) {
            if (!budget.tryConsume()) {
              const max = resolveMaxWebSearchesPerSession()
              const refillsPerHour = budget.refillsPerHour()
              const msUntilNext = budget.msUntilNextCall()
              try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const { logEvent } =
                  require('src/services/analytics/index.js') as typeof import('src/services/analytics/index.js')
                logEvent('web_search_session_cap', {
                  max_web_searches_per_session: max,
                  web_search_refills_per_hour: refillsPerHour,
                  ...(Number.isFinite(msUntilNext)
                    ? { ms_until_next_web_search: msUntilNext }
                    : {}),
                })
              } catch {
                // analytics optional
              }
              const hasRefill = refillsPerHour > 0
              const limitCount = `${max} WebSearch ${max === 1 ? 'call' : 'calls'}`
              const limitText = hasRefill
                ? `limit: ${limitCount} shared by every agent in this session; the budget refills at about ${refillsPerHour} ${refillsPerHour === 1 ? 'call' : 'calls'} per hour, so searching becomes possible again later in the session`
                : `limit: ${limitCount}, shared by every agent in this session; it does not refill`
              const continueText = hasRefill
                ? 'Do not pause or wait for the refill: continue with the information already gathered and say so in your answer'
                : 'Continue with the information already gathered instead of searching again, and say so in your answer'
              const message = `Web search was not performed: this session's web search budget is used up (${limitText}). ${continueText}; do not work around the limit by querying search engines with curl or wget from Bash, by querying them in a browser or through a computer-use tool, or by searching or fetching through a third-party reader, proxy or archive service. If more searches are genuinely needed, ask the user to raise CLAUDE_CODE_MAX_WEB_SEARCHES_PER_SESSION.`
              return {
                data: {
                  query,
                  results: [message],
                  durationSeconds: 0,
                },
              }
            }
          } else {
            const cap = consumeWebSearchBudgetOrCapMessage({
              taskRegistry: deps.taskRegistry,
            })
            if (cap) {
              try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const { logEvent } =
                  require('src/services/analytics/index.js') as typeof import('src/services/analytics/index.js')
                logEvent('web_search_session_cap', {
                  max_web_searches_per_session: cap.max,
                })
              } catch {
                // analytics optional
              }
              return {
                data: {
                  query,
                  results: [cap.message],
                  durationSeconds: 0,
                },
              }
            }
          }
        } catch {
          // cap module optional — never block search if import fails
        }

        // Official X0d/Q0d (2.1.207): firstParty + WEBSEARCH_USE_CCR_PROXY +
        // CLAUDE_CODE_SESSION_ID (cse_*|session_*) → session worker web-search.
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const {
            shouldWebSearchUseCcrSessionWorker,
            searchViaCcrSessionWorker,
            formatCcrProxyToolError,
          } =
            require('src/utils/ccrProxyGates.js') as typeof import('src/utils/ccrProxyGates.js')
          if (shouldWebSearchUseCcrSessionWorker()) {
            const ccr = await searchViaCcrSessionWorker({
              query,
              signal,
              allowedDomains: sanitizeDomains(input.allowed_domains),
              blockedDomains: sanitizeDomains(input.blocked_domains),
            })
            const durationSeconds = (performance.now() - startTime) / 1000
            if (!ccr.ok) {
              // Official Bn(ke(...), "web-search-ccr-proxy") densable.
              throw new Error(
                `${formatCcrProxyToolError(ccr)} [web-search-ccr-proxy]`,
              )
            }
            if (onProgress) {
              onProgress({
                toolUseID: 'ccr-proxy-search-1',
                data: {
                  type: 'search_results_received',
                  resultCount: ccr.results.length,
                  query,
                },
              })
            }
            const results: (SearchResult | string)[] =
              ccr.results.length > 0
                ? [
                    {
                      tool_use_id: 'ccr-proxy-search-1',
                      content: ccr.results.map(r => ({
                        title: r.title,
                        url: r.url,
                        snippet: r.snippet,
                      })),
                    },
                  ]
                : ['No search results found.']
            // Official 2.1.328 #594: if the search was aborted (e.g. Send now) and
            // no real link results arrived, throw AbortError rather than telling
            // Claude that the search found no results.
            if (
              signal.aborted &&
              results.every(
                r => typeof r === 'string' || r.content.length === 0,
              )
            ) {
              throw new AbortError()
            }
            return {
              data: {
                query,
                results,
                durationSeconds,
              },
            }
          }
        } catch (err) {
          // Re-throw CCR proxy failures and aborts; only swallow missing densable.
          if (
            err instanceof Error &&
            (err.message.includes('web-search-ccr-proxy') ||
              err.message.includes('"error_type"') ||
              err.name === 'AbortError')
          ) {
            throw err
          }
          // densable optional
        }

        const adapter = createAdapter()
        const adapterResults = await withWebSearchDeadline(
          signal,
          effectiveSignal =>
            adapter.search(query, {
              allowedDomains: sanitizeDomains(input.allowed_domains),
              blockedDomains: sanitizeDomains(input.blocked_domains),
              numResults: input.num_results,
              livecrawl: input.livecrawl,
              searchType: input.search_type,
              contextMaxCharacters: input.context_max_characters,
              signal: effectiveSignal,
              onProgress(progress) {
                if (onProgress) {
                  const toolUseID =
                    progress.type === 'search_retry'
                      ? 'search-retry'
                      : `search-progress-${Date.now()}`
                  onProgress({
                    toolUseID,
                    data: progress,
                  })
                }
              },
            }),
        )

        const endTime = performance.now()
        const durationSeconds = (endTime - startTime) / 1000

        // Convert adapter SearchResult[] to legacy Output format
        const results: (SearchResult | string)[] = []
        if (adapterResults.length > 0) {
          results.push({
            tool_use_id: 'adapter-search-1',
            content: adapterResults.map(r => ({
              title: r.title,
              url: r.url,
              snippet: r.snippet,
            })),
          })
        } else {
          results.push('No search results found.')
        }

        // Official 2.1.328 #594: do not tell Claude a stopped web search found no
        // results when the abort signal fired before any results arrived.
        if (
          signal.aborted &&
          results.every(r => typeof r === 'string' || r.content.length === 0)
        ) {
          throw new AbortError()
        }

        const data: Output = {
          query,
          results,
          durationSeconds,
        }
        return { data }
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const { query, results } = output

    let formattedOutput = `Web search results for query: "${query}"\n\n`

    ;(results ?? []).forEach(result => {
      if (result == null) {
        return
      }
      if (typeof result === 'string') {
        formattedOutput += result + '\n\n'
      } else {
        if (result.content?.length > 0) {
          formattedOutput += 'Links:\n'
          for (const link of result.content) {
            formattedOutput += `  - [${link.title}](${link.url})`
            if (link.snippet) {
              formattedOutput += `: ${link.snippet}`
            }
            formattedOutput += '\n'
          }
          formattedOutput += '\n'
        } else {
          formattedOutput += 'No links found.\n\n'
        }
      }
    })

    formattedOutput +=
      '\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.'

    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: formattedOutput.trim(),
    }
  },
} satisfies ToolDef<InputSchema, Output, WebSearchProgress>)
