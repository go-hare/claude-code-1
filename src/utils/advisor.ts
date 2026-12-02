import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { shouldIncludeFirstPartyOnlyBetas } from './betas.js'
import { isEnvTruthy } from './envUtils.js'
import { isHipaaPolicy } from './midConversationSystem.js'
import { getAPIProvider } from './model/providers.js'
import {
  isAdvisorToolDisabled,
  isExperimentalAdvisorToolEnabled,
} from './residualMoreEnvGates.js'
import { getInitialSettings } from './settings/settings.js'

// The SDK does not yet have types for advisor blocks.
// TODO(hackyon): Migrate to the real anthropic SDK types when this feature ships publicly
export type AdvisorServerToolUseBlock = {
  type: 'server_tool_use'
  id: string
  name: 'advisor'
  input: { [key: string]: unknown }
}

export type AdvisorToolResultBlock = {
  type: 'advisor_tool_result'
  tool_use_id: string
  content:
    | {
        type: 'advisor_result'
        text: string
      }
    | {
        type: 'advisor_redacted_result'
        encrypted_content: string
      }
    | {
        type: 'advisor_tool_result_error'
        error_code: string
      }
}

export type AdvisorBlock = AdvisorServerToolUseBlock | AdvisorToolResultBlock

export function isAdvisorBlock(param: {
  type: string
  name?: string
}): param is AdvisorBlock {
  return (
    param.type === 'advisor_tool_result' ||
    (param.type === 'server_tool_use' && param.name === 'advisor')
  )
}

type AdvisorConfig = {
  enabled?: boolean
}

function isAwsOrGcpProvider(): boolean {
  const provider = getAPIProvider()
  return provider === 'anthropicAws' || provider === 'anthropicGoogleCloud'
}

/**
 * Official `Pin()` (2.1.300 #759): firstParty, anthropicAws, or
 * anthropicGoogleCloud, with experimental betas allowed and not HIPAA.
 */
function isAdvisorSupported(): boolean {
  if (isAdvisorToolDisabled() || isHipaaPolicy()) {
    return false
  }
  const provider = getAPIProvider()
  if (provider === 'firstParty') {
    return shouldIncludeFirstPartyOnlyBetas()
  }
  if (provider === 'anthropicAws' || provider === 'anthropicGoogleCloud') {
    return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS)
  }
  return false
}

function getAdvisorConfig(): AdvisorConfig {
  return getFeatureValue_CACHED_MAY_BE_STALE<AdvisorConfig>(
    'tengu_sage_compass2',
    { enabled: isAwsOrGcpProvider() },
  )
}

export function isAdvisorEnabled(): boolean {
  if (!isAdvisorSupported()) {
    return false
  }
  // Official CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL force-on.
  if (isExperimentalAdvisorToolEnabled()) {
    return true
  }
  return getAdvisorConfig().enabled ?? false
}

export function canUserConfigureAdvisor(): boolean {
  return isAdvisorEnabled()
}

/**
 * densable A5b / Zer — aliases offered by `/advisor` Select dialog.
 * Filtered to those that resolve to a valid advisor model (or Fable credits path).
 */
export const ADVISOR_COMMAND_ALIASES = ['fable', 'opus', 'sonnet'] as const

export function getAdvisorCommandAliases(): string[] {
  return ADVISOR_COMMAND_ALIASES.filter(alias => {
    // Lazy import avoids circular deps with model.js in some test graphs.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseUserSpecifiedModel, normalizeModelStringForAPI } =
      require('./model/model.js') as typeof import('./model/model.js')
    const resolved = normalizeModelStringForAPI(parseUserSpecifiedModel(alias))
    return isValidAdvisorModel(resolved) || isFableAdvisorFamily(resolved)
  })
}

export function getExperimentAdvisorModels():
  | { baseModel: string; advisorModel: string }
  | undefined {
  return undefined
}

/**
 * densable 2.1.232 — Fable 5 re-enters advisor surface.
 * Catalog: claude-fable-5 advisor_rank:5; alias list _Nb includes "fable".
 * densable Xct/Zlp: base needs advisor_rank ≥ yNb(2); Fable rank 5 qualifies.
 * densable Xct/FBe: valid advisor models include fable family.
 */
function isFableAdvisorFamily(model: string): boolean {
  const m = model
    .toLowerCase()
    .replace(/\[1m\]$/i, '')
    .trim()
  return (
    m === 'fable' ||
    m === 'fable5' ||
    m.includes('fable-5') ||
    m.includes('fable_5') ||
    m.includes('claude-fable')
  )
}

// @[MODEL LAUNCH]: Add the new model if it supports the advisor tool.
// Checks whether the main loop model supports calling the advisor tool.
export function modelSupportsAdvisor(model: string): boolean {
  const m = model.toLowerCase()
  return (
    m.includes('opus-4-6') ||
    m.includes('opus-4-7') ||
    m.includes('opus-4-8') ||
    m.includes('opus-5') ||
    m.includes('sonnet-4-6') ||
    m.includes('sonnet-5') ||
    m.includes('haiku-5-5') ||
    isFableAdvisorFamily(model) ||
    process.env.USER_TYPE === 'ant'
  )
}

// @[MODEL LAUNCH]: Add the new model if it can serve as an advisor model.
export function isValidAdvisorModel(model: string): boolean {
  const m = model.toLowerCase()
  return (
    m.includes('opus-4-6') ||
    m.includes('opus-4-7') ||
    m.includes('opus-4-8') ||
    m.includes('opus-5') ||
    m.includes('sonnet-4-6') ||
    m.includes('sonnet-5') ||
    m.includes('haiku-5-5') ||
    isFableAdvisorFamily(model) ||
    process.env.USER_TYPE === 'ant'
  )
}

/**
 * Official 2.1.333 (#273): background / auxiliary query sources that must never
 * consult the advisor tool (prompt suggestions, /btw side questions, /recap
 * away summaries, memory extraction, compaction, etc.).
 */
const AUXILIARY_BACKGROUND_QUERY_SOURCES = new Set([
  'prompt_suggestion',
  'side_question',
  'app_side_question',
  'away_summary',
  'recap',
  'agent_summary',
  'extract_memories',
  'resume_cache_warm',
  'hook_prompt',
  'comparison_fork',
  'compact',
])

export function isAuxiliaryBackgroundQuerySource(
  querySource: string | undefined,
): boolean {
  if (!querySource) return false
  if (AUXILIARY_BACKGROUND_QUERY_SOURCES.has(querySource)) return true
  return (
    querySource.startsWith('prompt_suggestion') ||
    querySource.startsWith('side_question') ||
    querySource.startsWith('away_summary') ||
    querySource.startsWith('recap')
  )
}

/**
 * Official 2.1.333 (#273) `withdrawAdvisor` / auxiliary guard: returns true
 * when the request should withdraw the advisor tool so background requests
 * cannot consult the advisor even on Opus 4.8, Sonnet 5.5, and later models.
 */
export function shouldWithdrawAdvisorForRequest(opts: {
  querySource?: string
  withdrawAdvisor?: boolean
}): boolean {
  return (
    opts.withdrawAdvisor === true ||
    isAuxiliaryBackgroundQuerySource(opts.querySource)
  )
}

/**
 * densable gJt — Fable-as-advisor usage-credits notice (consent / setup).
 */
export const FABLE_ADVISOR_CREDITS_NOTICE =
  'Fable 5 as the advisor bills to usage credits, which need to be set up for your account.'

export function getInitialAdvisorSetting(): string | undefined {
  if (!isAdvisorEnabled()) {
    return undefined
  }
  return getInitialSettings().advisorModel
}

/**
 * densable nZn body after enablement gate — base support + advisor allowlist.
 * densable also has a capability-rank gate (advisor ≥ base); fork claude.ts
 * does not — match the live request path, not invent rank.
 */
export function resolveAdvisorModelForBase(
  advisorModel: string,
  baseModel: string,
): string | undefined {
  // Lazy import avoids circular deps with model.js in some test graphs.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { normalizeModelStringForAPI, parseUserSpecifiedModel } =
    require('./model/model.js') as typeof import('./model/model.js')
  const normalized = normalizeModelStringForAPI(
    parseUserSpecifiedModel(advisorModel),
  )
  if (!modelSupportsAdvisor(baseModel)) {
    return undefined
  }
  if (!isValidAdvisorModel(normalized)) {
    return undefined
  }
  return normalized
}

/**
 * densable nZn — resolve the advisor model that will actually attach to API
 * requests (enablement + base-model support + advisor-model allowlist).
 * Used by get_settings.applied.advisor so hosts can query runtime state.
 */
export function resolveAppliedAdvisorModel(
  advisorModel: string | undefined,
  baseModel: string,
): string | undefined {
  if (!isAdvisorEnabled() || !advisorModel) {
    return undefined
  }
  return resolveAdvisorModelForBase(advisorModel, baseModel)
}

export function getAdvisorUsage(
  usage: BetaUsage,
): Array<BetaUsage & { model: string }> {
  const iterations = usage.iterations as
    | Array<{ type: string }>
    | null
    | undefined
  if (!iterations) {
    return []
  }
  return iterations.filter(
    it => it.type === 'advisor_message',
  ) as unknown as Array<BetaUsage & { model: string }>
}

export const ADVISOR_TOOL_INSTRUCTIONS = `# Advisor Tool

You have access to an \`advisor\` tool backed by a stronger reviewer model. It takes NO parameters -- when you call it, your entire conversation history is automatically forwarded. The advisor sees the task, every tool call you've made, every result you've seen.

Call advisor BEFORE substantive work -- before writing code, before committing to an interpretation, before building on an assumption. If the task requires orientation first (finding files, reading code, seeing what's there), do that, then call advisor. Orientation is not substantive work. Writing, editing, and declaring an answer are.

Also call advisor:
- When you believe the task is complete. BEFORE this call, make your deliverable durable: write the file, stage the change, save the result. The advisor call takes time; if the session ends during it, a durable result persists and an unwritten one doesn't.
- When stuck -- errors recurring, approach not converging, results that don't fit.
- When considering a change of approach.

On tasks longer than a few steps, call advisor at least once before committing to an approach and once before declaring done. On short reactive tasks where the next action is dictated by tool output you just read, you don't need to keep calling -- the advisor adds most of its value on the first call, before the approach crystallizes.

Give the advice serious weight. If you follow a step and it fails empirically, or you have primary-source evidence that contradicts a specific claim (the file says X, the code does Y), adapt. A passing self-test is not evidence the advice is wrong -- it's evidence your test doesn't check what the advice is checking.

If you've already retrieved data pointing one way and the advisor points another: don't silently switch. Surface the conflict in one more advisor call -- "I found X, you suggest Y, which constraint breaks the tie?" The advisor saw your evidence but may have underweighted it; a reconcile call is cheaper than committing to the wrong branch.`
