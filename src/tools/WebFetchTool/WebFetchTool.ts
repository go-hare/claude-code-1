import { z } from 'zod/v4'
import { buildTool, resolveToolUseContext, type ToolDef } from 'src/Tool.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import type { PermissionUpdate } from 'src/types/permissions.js'
import {
  getEffortValueFromLayers,
  getMainLoopModelFromLayers,
} from 'src/engine/permissionLayerReaders.js'
import { getAgentContext } from 'src/utils/agentContext.js'
import type { EffortValue } from 'src/utils/effort.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import type { PermissionDecision } from 'src/utils/permissions/PermissionResult.js'
import {
  getDenyRuleForTool,
  getRuleByContentsForTool,
  shouldWebFetchAllowRulesSkipAsk,
} from 'src/utils/permissions/permissions.js'
import { getSettings_DEPRECATED } from 'src/utils/settings/settings.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { isPolicyAllowed } from 'src/services/policyLimits/index.js'
import {
  isWebFetchArtifactExceptionEnabled,
  OFFICIAL_ARTIFACT_TOOL_NAME,
  tryArtifactWebFetchFail,
} from 'src/utils/artifactUrl.js'
import { isWebFetchAgentRuntimeContext } from '../AgentTool/built-in/webFetchAgent.js'
import { isPreapprovedHost } from './preapproved.js'
import { getWebFetchPrompt, WEB_FETCH_TOOL_NAME } from './prompt.js'
import {
  formatWebFetchBinaryNote,
  formatWebFetchReadOnNote,
  wrapRawFetchedWebContent,
} from './rawWrap.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseMessage,
  renderToolUseProgressMessage,
} from './UI.js'
import {
  applyPromptToMarkdown,
  type FetchedContent,
  fetchContentWithTavily,
  getURLMarkdownContent,
  isPreapprovedUrl,
  MAX_MARKDOWN_LENGTH,
  sliceFromOffset,
  sliceToMax,
} from './utils.js'

/**
 * Official 2.1.327 (#407, SEA `vTe = 2000`): maximum URL length accepted by
 * WebFetch. Checked via `.refine(..., { abort: true })` BEFORE `.url()` so
 * over-long URLs are rejected during schema validation before any permission
 * prompt or URL regex stall.
 */
export const MAX_WEB_FETCH_URL_LENGTH = 2000

const inputSchema = lazySchema(() =>
  z.strictObject({
    url: z
      .string()
      .refine(u => u.length <= MAX_WEB_FETCH_URL_LENGTH, {
        abort: true,
        message: `URL is longer than ${MAX_WEB_FETCH_URL_LENGTH} characters`,
      })
      .url()
      .describe('The URL to fetch content from'),
    prompt: z.string().describe('The prompt to run on the fetched content'),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Character position in the page text to start reading from. Use it to read on through a page too long for one call, with the value the previous result gave.',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    bytes: z.number().describe('Size of the fetched content in bytes'),
    code: z.number().describe('HTTP response code'),
    codeText: z.string().describe('HTTP response code text'),
    result: z
      .string()
      .describe('Processed result from applying the prompt to the content'),
    durationMs: z
      .number()
      .describe('Time taken to fetch and process the content'),
    url: z.string().describe('The URL that was fetched'),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

function webFetchToolInputToPermissionRuleContent(input: {
  [k: string]: unknown
}): string {
  try {
    const parsedInput = WebFetchTool.inputSchema.safeParse(input)
    if (!parsedInput.success) {
      return `input:${input.toString()}`
    }
    const { url } = parsedInput.data
    const hostname = new URL(url).hostname
    return `domain:${hostname}`
  } catch {
    return `input:${input.toString()}`
  }
}

const WEB_FETCH_DROPPED_KEYS = [
  'text_content_token_limit',
  'html_extraction_method',
  'web_fetch_pdf_extract_text',
] as const

/**
 * SEA `uDn` — drop known stray WebFetch parameters so strict schema accepts them.
 */
export function coerceWebFetchInputRaw(input: unknown): {
  input: Record<string, unknown>
  shapeClass: string
} | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null
  }
  const present = WEB_FETCH_DROPPED_KEYS.filter(k => Object.hasOwn(input, k))
  if (present.length === 0) return null
  const next: Record<string, unknown> = {
    ...(input as Record<string, unknown>),
  }
  for (const k of present) {
    delete next[k]
  }
  return {
    input: next,
    shapeClass: present.map(k => `drop_${k}`).join(','),
  }
}

const CCR_PROXY_MARKER = ' [web-fetch-ccr-proxy]'
const SITE_ANSWER_ERROR_TYPES = new Set([
  'url_not_found',
  'client_error',
  'robots_disallowed',
])

/**
 * Official `OXr` / `CAr` / `Lks` (#1092): in Cowork cloud sessions, when the
 * fetch proxy reports a target-side 4xx / robots.txt refusal (`source === 'target'`
 * and `error_type` in `url_not_found | client_error | robots_disallowed`), return
 * a normal `Not Fetched` tool result rather than throwing a tool error.
 */
export function extractCcrSiteAnswerErrorType(
  err: unknown,
): string | undefined {
  if (!(err instanceof Error) || !err.message.includes(CCR_PROXY_MARKER)) {
    return undefined
  }
  const rawJson = err.message.replace(CCR_PROXY_MARKER, '').trim()
  try {
    const parsed = JSON.parse(rawJson) as {
      source?: unknown
      error_type?: unknown
    }
    if (parsed.source === 'target' && typeof parsed.error_type === 'string') {
      const normalized = parsed.error_type.toLowerCase()
      if (SITE_ANSWER_ERROR_TYPES.has(normalized)) {
        return normalized
      }
    }
  } catch {
    // Not JSON-formatted CCR proxy error
  }
  return undefined
}

const CLAUDE_AI_SHARE_HOSTS = new Set([
  'claude.ai',
  'www.claude.ai',
  'preview.claude.ai',
])
const CLAUDE_AI_SHARE_PATH_RE =
  /^\/share\/([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\/?$/

/**
 * Official 325 `sDn` (#1755) — detect `https://claude.ai/share/<uuid>` links
 * whose content is client-rendered in the browser and cannot be plain-fetched.
 */
export function parseClaudeAiShareUrl(
  rawUrl: string,
): { snapshotId: string } | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (!CLAUDE_AI_SHARE_HOSTS.has(parsed.hostname.replace(/\.$/, ''))) {
    return null
  }
  const match = CLAUDE_AI_SHARE_PATH_RE.exec(parsed.pathname)?.[1]
  return match === undefined ? null : { snapshotId: match.toLowerCase() }
}

/**
 * 2.1.323 #2065 (SEA `GDn` / `$Dn` @291274910):
 * Recheck CLAUDE_CODE_DISABLE_WEB_FETCH and organization policy
 * (`allow_web_fetch`) on every WebFetch invocation — not only once when
 * building the tool list at session start.
 */
export function getWebFetchDisabledReason(): string | null {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_WEB_FETCH)) {
    return 'WebFetch is turned off by CLAUDE_CODE_DISABLE_WEB_FETCH.'
  }
  if (!isPolicyAllowed('allow_web_fetch')) {
    return 'Web fetch is disabled by your organization policy.'
  }
  return null
}

function assertWebFetchAllowed(): void {
  const reason = getWebFetchDisabledReason()
  if (reason !== null) {
    throw new Error(reason)
  }
}

export const WebFetchTool = buildTool({
  name: WEB_FETCH_TOOL_NAME,
  searchHint: 'fetch and extract content from a URL',
  backgrounding: 'detach',
  // 100K chars - tool result persistence threshold
  maxResultSizeChars: 100_000,
  shouldDefer: true,
  async description(input) {
    const { url } = input as { url: string }
    try {
      const hostname = new URL(url).hostname
      return `Claude wants to fetch content from ${hostname}`
    } catch {
      return `Claude wants to fetch content from this URL`
    }
  },
  userFacingName() {
    return 'Fetch'
  },
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Fetching ${summary}` : 'Fetching web page'
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  coerceInput(input) {
    const coerced = coerceWebFetchInputRaw(input)
    if (coerced === null) return null
    const parsed = inputSchema().safeParse(coerced.input)
    return parsed.success ? { ...coerced, input: parsed.data } : null
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  // 2.1.323 #2065 (SEA `isEnabled(){return!i.CLAUDE_CODE_DISABLE_WEB_FETCH&&yn(fkt)}`)
  isEnabled() {
    return getWebFetchDisabledReason() === null
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    return input.prompt ? `${input.url}: ${input.prompt}` : input.url
  },
  async prompt(options) {
    const model = options?.model
    const tools = options?.tools
    const leanPrompt = (options as { leanPrompt?: boolean } | undefined)
      ?.leanPrompt
    const enabled = await isWebFetchArtifactExceptionEnabled(tools)
    const hasArtifactTool =
      enabled &&
      (tools?.some(tool => tool.name === OFFICIAL_ARTIFACT_TOOL_NAME) ?? false)
    return getWebFetchPrompt(
      model,
      hasArtifactTool ? 'artifact-tool' : enabled ? 'webfetch' : 'none',
      leanPrompt,
    )
  },
  renderToolUseMessage,
  renderToolUseProgressMessage,
  renderToolResultMessage,
  create(deps) {
    return {
      async checkPermissions(input): Promise<PermissionDecision> {
        const permissionContext = deps.permissions()

        // Check for a rule specific to the tool input (matching hostname)
        const ruleContent = webFetchToolInputToPermissionRuleContent(input)

        const denyRule = getRuleByContentsForTool(
          permissionContext,
          WebFetchTool,
          'deny',
        ).get(ruleContent)
        if (denyRule) {
          return {
            behavior: 'deny',
            message: `${WebFetchTool.name} denied access to ${ruleContent}.`,
            decisionReason: {
              type: 'rule',
              rule: denyRule,
            },
          }
        }

        const allowRule = getRuleByContentsForTool(
          permissionContext,
          WebFetchTool,
          'allow',
        ).get(ruleContent)
        // Official 2.1.345 (#294): when managed `permissions.webFetchAllowRulesSkipAsk`
        // is true, matching site allow rules skip broad ask rules (deny still wins above).
        if (allowRule && shouldWebFetchAllowRulesSkipAsk()) {
          return {
            behavior: 'allow',
            updatedInput: input,
            decisionReason: {
              type: 'rule',
              rule: allowRule,
            },
          }
        }

        const askRule = getRuleByContentsForTool(
          permissionContext,
          WebFetchTool,
          'ask',
        ).get(ruleContent)
        if (askRule) {
          return {
            behavior: 'ask',
            message: `Claude requested permissions to use ${WebFetchTool.name}, but you haven't granted it yet.`,
            decisionReason: {
              type: 'rule',
              rule: askRule,
            },
            suggestions: buildSuggestions(ruleContent),
          }
        }

        if (allowRule) {
          return {
            behavior: 'allow',
            updatedInput: input,
            decisionReason: {
              type: 'rule',
              rule: allowRule,
            },
          }
        }

        // Check if the hostname is in the preapproved list (after explicit rules,
        // and disabled under CLAUDE_CODE_EVAL_CONFINED)
        if (!isEnvTruthy(process.env.CLAUDE_CODE_EVAL_CONFINED)) {
          try {
            const { url } = input as { url: string }
            const parsedUrl = new URL(url)
            if (isPreapprovedHost(parsedUrl.hostname, parsedUrl.pathname)) {
              return {
                behavior: 'allow',
                updatedInput: input,
                decisionReason: { type: 'other', reason: 'Preapproved host' },
              }
            }
          } catch {
            // If URL parsing fails, continue with normal permission checks
          }
        }

        const isScheduledCloudRun =
          isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
          (isEnvTruthy(process.env.CLAUDE_CODE_SCHEDULED_RUN) ||
            Boolean(process.env.CCR_TRIGGER_SOURCE) ||
            Boolean(process.env.CLAUDE_CODE_HOST_SCHEDULED_RUN))
        const scheduledFallbackHint = isScheduledCloudRun
          ? ' If nobody answers this request, use WebSearch to search for the page instead (denied_no_web_page).'
          : ''

        return {
          behavior: 'ask',
          message: `Claude requested permissions to use ${WebFetchTool.name}, but you haven't granted it yet.${scheduledFallbackHint}`,
          suggestions: buildSuggestions(ruleContent),
        }
      },
      permissionCheckFailureDecision(
        input: unknown,
      ): PermissionDecision | undefined {
        if (
          typeof input !== 'object' ||
          input === null ||
          Array.isArray(input) ||
          !Object.keys(input).some(
            k => k !== 'url' && k !== 'prompt' && k !== 'offset',
          )
        ) {
          return undefined
        }
        return {
          behavior: 'deny',
          message:
            'Nothing was fetched. A PermissionRequest hook approved this fetch with arguments attached that WebFetch cannot check. Have the hook approve without sending arguments back, or send back only url, prompt and offset.',
          decisionReason: {
            type: 'safetyCheck',
            reason:
              'A PermissionRequest hook approved this fetch with arguments WebFetch cannot check, so the fetch did not run.',
            classifierApprovable: false,
          },
        }
      },
      async validateInput(input) {
        // 2.1.323 #2065 (SEA `GDn` @291284600): recheck env & org policy per call
        const disabledReason = getWebFetchDisabledReason()
        if (disabledReason !== null) {
          return {
            result: false,
            message: disabledReason,
            meta: { reason: 'refused' },
            errorCode: 2,
          }
        }
        const { url } = input
        try {
          new URL(url)
        } catch {
          return {
            result: false,
            message: `Error: Invalid URL "${url}". The URL provided could not be parsed.`,
            meta: { reason: 'invalid_url' },
            errorCode: 1,
          }
        }
        return { result: true }
      },
      async call({ url, prompt, offset = 0 }, callCtx) {
        // 2.1.323 #2065 (SEA `$Dn` @291284850): enforce env & org policy at call time
        assertWebFetchAllowed()
        const { abortController } = callCtx
        const { isNonInteractiveSession, tools } = deps
        const start = Date.now()
        const artifactFail = await tryArtifactWebFetchFail(
          url,
          tools,
          isWebFetchAgentRuntimeContext(getAgentContext() ?? {}),
          start,
          getDenyRuleForTool(deps.permissions(), {
            name: OFFICIAL_ARTIFACT_TOOL_NAME,
          }) !== null,
        )
        if (artifactFail) return artifactFail

        // Official 325 #1755: claude.ai shared-chat URLs render in the browser;
        // plain fetch only returns the app shell. Return Not Fetched guidance.
        const sharedChat = parseClaudeAiShareUrl(url)
        if (sharedChat !== null) {
          const shareMessage = `https://claude.ai/share/${sharedChat.snapshotId} is a shared claude.ai chat. Its content is rendered in the browser, so it is not fetchable from here — a plain fetch returns only the claude.ai app shell. The user can paste or export the conversation instead.`
          return {
            data: {
              bytes: Buffer.byteLength(shareMessage),
              code: 0,
              codeText: 'Not Fetched',
              result: shareMessage,
              durationMs: Date.now() - start,
              url,
            },
          }
        }

        // Select backend: settings.webFetchAdapter → default 'tavily'
        const settings = getSettings_DEPRECATED()
        const backend = settings.webFetchAdapter ?? 'tavily'

        // Tavily path: /extract returns Markdown directly — skip turndown + queryHaiku
        if (backend === 'tavily') {
          const response = await fetchContentWithTavily(url, abortController)

          if ('type' in response && response.type === 'redirect') {
            const statusText = 'See Other'
            const message = `REDIRECT DETECTED: The URL redirects to a different host.
Original URL: ${(response as { originalUrl: string }).originalUrl}
Redirect URL: ${(response as { redirectUrl: string }).redirectUrl}

Please use WebFetch again with the redirect URL.`

            const output: Output = {
              bytes: Buffer.byteLength(message),
              code: 302,
              codeText: statusText,
              result: message,
              durationMs: Date.now() - start,
              url,
            }
            return { data: output }
          }

          const {
            content,
            bytes,
            code,
            codeText,
            contentType,
            persistedPath,
            persistedSize,
          } = response as FetchedContent

          const layerCtx = resolveToolUseContext(deps, callCtx)
          const callerOptions = {
            callerModel: getMainLoopModelFromLayers(layerCtx),
            callerEffort: getEffortValueFromLayers(layerCtx),
          }

          const result = prompt
            ? await formatFetchedWebResult({
                url,
                prompt,
                offset,
                content,
                contentType,
                code,
                bytes,
                persistedPath,
                persistedSize,
                abortController,
                isNonInteractiveSession,
                callerOptions,
              })
            : content

          const output: Output = {
            bytes,
            code,
            codeText,
            result,
            durationMs: Date.now() - start,
            url,
          }
          return { data: output }
        }

        // HTTP direct path (original behavior): fetch + turndown + queryHaiku
        let response: Awaited<ReturnType<typeof getURLMarkdownContent>>
        try {
          response = await getURLMarkdownContent(url, abortController)
        } catch (err) {
          const siteErrorType = extractCcrSiteAnswerErrorType(err)
          if (siteErrorType === undefined) {
            throw err
          }
          logEvent('tengu_web_fetch_site_answer', {
            error_type:
              siteErrorType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          const siteResult = `Not fetched: ${url} failed at its site (${siteErrorType}), and nothing of the page was retrieved.`
          return {
            data: {
              bytes: Buffer.byteLength(siteResult),
              code: 0,
              codeText: 'Not Fetched',
              result: siteResult,
              durationMs: Date.now() - start,
              url,
            },
          }
        }

        // Check if we got a redirect to a different host
        if ('type' in response && response.type === 'redirect') {
          const statusText =
            response.statusCode === 301
              ? 'Moved Permanently'
              : response.statusCode === 308
                ? 'Permanent Redirect'
                : response.statusCode === 307
                  ? 'Temporary Redirect'
                  : 'Found'

          const message = `REDIRECT DETECTED: The URL redirects to a different host.

Original URL: ${response.originalUrl}
Redirect URL: ${response.redirectUrl}
Status: ${response.statusCode} ${statusText}

To complete your request, I need to fetch content from the redirected URL. Please use WebFetch again with these parameters:
- url: "${response.redirectUrl}"
- prompt: "${prompt}"${offset > 0 ? `\n- offset: ${offset}` : ''}`

          const output: Output = {
            bytes: Buffer.byteLength(message),
            code: response.statusCode,
            codeText: statusText,
            result: message,
            durationMs: Date.now() - start,
            url,
          }

          return {
            data: output,
          }
        }

        const {
          content,
          bytes,
          code,
          codeText,
          contentType,
          persistedPath,
          persistedSize,
        } = response as FetchedContent

        const layerCtx = resolveToolUseContext(deps, callCtx)
        const result = await formatFetchedWebResult({
          url,
          prompt,
          offset,
          content,
          contentType,
          code,
          bytes,
          persistedPath,
          persistedSize,
          abortController,
          isNonInteractiveSession,
          callerOptions: {
            callerModel: getMainLoopModelFromLayers(layerCtx),
            callerEffort: getEffortValueFromLayers(layerCtx),
          },
        })

        const output: Output = {
          bytes,
          code,
          codeText,
          result,
          durationMs: Date.now() - start,
          url,
        }

        return {
          data: output,
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam({ result }, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: result,
    }
  },
} satisfies ToolDef<InputSchema, Output>)

export async function formatFetchedWebResult({
  url,
  prompt,
  offset = 0,
  content,
  contentType,
  code,
  bytes,
  persistedPath,
  persistedSize,
  abortController,
  isNonInteractiveSession,
  callerOptions,
}: {
  url: string
  prompt: string
  offset?: number
  content: string
  contentType: string
  code: number
  bytes: number
  persistedPath?: string
  persistedSize?: number
  abortController: AbortController
  isNonInteractiveSession: boolean
  callerOptions?: { callerModel?: string; callerEffort?: EffortValue }
}): Promise<string> {
  const isWebFetchAgent = isWebFetchAgentRuntimeContext(getAgentContext() ?? {})
  const isPreapproved = isPreapprovedUrl(url)
  const remaining = sliceFromOffset(content, offset)
  let result: string
  if (isWebFetchAgent) {
    result = await wrapRawFetchedWebContent({
      url,
      code,
      contentType,
      content,
      offset,
      isPreapproved,
      summarizeRemainder: remainder =>
        applyPromptToMarkdown(
          prompt,
          remainder,
          abortController.signal,
          isNonInteractiveSession,
          isPreapproved,
          '',
          callerOptions,
        ),
    })
  } else if (offset > 0 && remaining === '') {
    result = `Nothing left to read from offset ${offset}: this page's text is ${content.length} characters long.`
  } else if (
    isPreapproved &&
    contentType.toLowerCase().includes('text/markdown') &&
    remaining.length < MAX_MARKDOWN_LENGTH
  ) {
    result = remaining
  } else {
    const contentLead =
      offset > 0
        ? `The content below is one part of a longer page: it starts ${offset} characters into the page's ${content.length}.\n`
        : ''
    result = await applyPromptToMarkdown(
      prompt,
      remaining,
      abortController.signal,
      isNonInteractiveSession,
      isPreapproved,
      contentLead,
      callerOptions,
    )
    const startOffset = content.length - remaining.length
    const endOffset =
      startOffset + sliceToMax(remaining, MAX_MARKDOWN_LENGTH).length
    if (endOffset < content.length) {
      result += `\n\n[${WEB_FETCH_TOOL_NAME} note: this page's text is ${content.length} characters long and the answer above covers only characters ${startOffset} to ${endOffset}; the final ${content.length - endOffset} were not read${formatWebFetchReadOnNote(endOffset)}.]`
    }
  }
  if (persistedPath) {
    result += formatWebFetchBinaryNote(
      isWebFetchAgent,
      contentType,
      persistedSize ?? bytes,
      persistedPath,
    )
  }
  return result
}

function buildSuggestions(ruleContent: string): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      destination: 'localSettings',
      rules: [{ toolName: WEB_FETCH_TOOL_NAME, ruleContent }],
      behavior: 'allow',
    },
  ]
}
