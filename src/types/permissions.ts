/**
 * Pure permission type definitions extracted to break import cycles.
 *
 * This file contains only type definitions and constants with no runtime dependencies.
 * Implementation files remain in src/utils/permissions/ but can now import from here
 * to avoid circular dependencies.
 */

import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'

// ============================================================================
// Permission Modes
// ============================================================================

// Official 2.1.207: `auto` is a first-class external permission mode
// (settings.json, SDK, --permission-mode). Only `bubble` remains internal.
export const EXTERNAL_PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
] as const

export type ExternalPermissionMode = (typeof EXTERNAL_PERMISSION_MODES)[number]

// Exhaustive mode union for typechecking. The user-addressable runtime set
// is INTERNAL_PERMISSION_MODES below.
export type InternalPermissionMode = ExternalPermissionMode | 'bubble'
export type PermissionMode = InternalPermissionMode

// Runtime validation set: modes that are user-addressable (settings.json
// defaultMode, --permission-mode CLI flag, conversation recovery).
// 'auto' is always available — when TRANSCRIPT_CLASSIFIER is off, the
// classifier is unavailable and auto mode falls back to prompting.
export const INTERNAL_PERMISSION_MODES = [
  ...EXTERNAL_PERMISSION_MODES,
] as const satisfies readonly PermissionMode[]

export const PERMISSION_MODES = INTERNAL_PERMISSION_MODES

// ============================================================================
// Permission Behaviors
// ============================================================================

export type PermissionBehavior = 'allow' | 'deny' | 'ask'

// ============================================================================
// Permission Rules
// ============================================================================

/**
 * Where a permission rule originated from.
 * Includes all SettingSource values plus additional rule-specific sources.
 */
export type PermissionRuleSource =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'flagSettings'
  | 'policySettings'
  | 'cliArg'
  | 'command'
  | 'session'
  /** densable mcpServerPolicy — tools[].permission_policy from dynamic MCP. */
  | 'mcpServerPolicy'
  /** densable 2.1.248 #1 rrn toolsNarrowing — restricted / --tools deny bucket. */
  | 'toolsNarrowing'
  /** densable hostCredential — cloud-session credential guard. */
  | 'hostCredential'

/**
 * The value of a permission rule - specifies which tool and optional content
 */
export type PermissionRuleValue = {
  toolName: string
  ruleContent?: string
}

/**
 * A permission rule with its source and behavior
 */
export type PermissionRule = {
  source: PermissionRuleSource
  ruleBehavior: PermissionBehavior
  ruleValue: PermissionRuleValue
}

// ============================================================================
// Permission Updates
// ============================================================================

/**
 * Where a permission update should be persisted
 */
export type PermissionUpdateDestination =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'session'
  | 'cliArg'

/**
 * Update operations for permission configuration
 */
export type PermissionUpdate =
  | {
      type: 'addRules'
      destination: PermissionUpdateDestination
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
    }
  | {
      type: 'replaceRules'
      destination: PermissionUpdateDestination
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
    }
  | {
      type: 'removeRules'
      destination: PermissionUpdateDestination
      rules: PermissionRuleValue[]
      behavior: PermissionBehavior
    }
  | {
      type: 'setMode'
      destination: PermissionUpdateDestination
      mode: ExternalPermissionMode
    }
  | {
      type: 'addDirectories'
      destination: PermissionUpdateDestination
      directories: string[]
    }
  | {
      type: 'removeDirectories'
      destination: PermissionUpdateDestination
      directories: string[]
    }

/**
 * Source of an additional working directory permission.
 * Note: This is currently the same as PermissionRuleSource but kept as a
 * separate type for semantic clarity and potential future divergence.
 */
export type WorkingDirectorySource = PermissionRuleSource

/**
 * An additional directory included in permission scope
 */
export type AdditionalWorkingDirectory = {
  path: string
  source: WorkingDirectorySource
}

// ============================================================================
// Permission Decisions & Results
// ============================================================================

/**
 * Minimal command shape for permission metadata.
 * This is intentionally a subset of the full Command type to avoid import cycles.
 * Only includes properties needed by permission-related components.
 */
export type PermissionCommandMetadata = {
  name: string
  description?: string
  // Allow additional properties for forward compatibility
  [key: string]: unknown
}

/**
 * Metadata attached to permission decisions
 */
export type PermissionMetadata =
  | { command: PermissionCommandMetadata }
  | undefined

/**
 * Result when permission is granted
 */
export type PermissionAllowDecision<
  Input extends { [key: string]: unknown } = { [key: string]: unknown },
> = {
  behavior: 'allow'
  updatedInput?: Input
  userModified?: boolean
  decisionReason?: PermissionDecisionReason
  toolUseID?: string
  acceptFeedback?: string
  contentBlocks?: ContentBlockParam[]
}

/**
 * Metadata for a pending classifier check that will run asynchronously.
 * Used to enable non-blocking allow classifier evaluation.
 */
export type PendingClassifierCheck = {
  command: string
  cwd: string
  descriptions: string[]
}

/**
 * Result when user should be prompted
 */
export type PermissionAskDecision<
  Input extends { [key: string]: unknown } = { [key: string]: unknown },
> = {
  behavior: 'ask'
  message: string
  updatedInput?: Input
  decisionReason?: PermissionDecisionReason
  suggestions?: PermissionUpdate[]
  blockedPath?: string
  metadata?: PermissionMetadata
  /**
   * densable 2.1.235 #12 / PermissionAskDecision.suppressAlwaysAllowRule.
   * True when the dialog must not offer the persistent "don't ask again" row for
   * this ask: accepting it would write a whole-tool allow rule broader than the
   * ask's own verb. Hosts rendering approve options should omit any
   * persistent-rule affordance when set.
   */
  suppressAlwaysAllowRule?: boolean
  /**
   * densable localDisplayOnly — ask is for local Ink display only; SDK hosts
   * may map this onto requires_user_interaction.
   */
  localDisplayOnly?: boolean
  /**
   * densable 2.1.289 serverApprovalWatch. Only the durable project-grant ask
   * sets this. The open dialog polls until the website grant is newer, then
   * accepts with `__projectGrantServerObserved`.
   */
  serverApprovalWatch?: {
    kind: 'design_project_grant'
    projectId: string
  }
  /**
   * densable matchedAskRule — set when a user-configured ask RULE forced this
   * prompt but the ask carries the tool's own decisionReason.
   */
  matchedAskRule?: PermissionRule
  /**
   * If true, this ask decision was triggered by a bashCommandIsSafe_DEPRECATED security check
   * for patterns that splitCommand_DEPRECATED could misparse (e.g. line continuations, shell-quote
   * transformations). Used by bashToolHasPermission to block early before splitCommand_DEPRECATED
   * transforms the command. Not set for simple newline compound commands.
   */
  isBashSecurityCheckForMisparsing?: boolean
  /**
   * If set, an allow classifier check should be run asynchronously.
   * The classifier may auto-approve the permission before the user responds.
   */
  pendingClassifierCheck?: PendingClassifierCheck
  /**
   * Optional content blocks (e.g., images) to include alongside the rejection
   * message in the tool result. Used when users paste images as feedback.
   */
  contentBlocks?: ContentBlockParam[]
  /**
   * official yBt — first auto-mode outside-working-dir read; host dialog
   * kind auto_mode_outside_reads (Yes / Block / ask_again).
   */
  offersBlockOutsideReads?: boolean
  /**
   * official W() ask-again — DualInk feedback copied onto the re-ask.
   */
  userFeedback?: string
  /**
   * Gold 334 #112 (`planAskWithoutVerdict`): set when plan mode in Desktop Code
   * tab or VS Code falls back to asking for approval instead of refusing when
   * no auto-mode safety check can judge a command (for plans entered from
   * Manual/'default' or Accept edits/'acceptEdits').
   */
  planAskWithoutVerdict?: boolean
  /**
   * densable 2.1.289 WKe / `_o` `forcedByCaller`. Engine confirmWithUser
   * stamps this on the AskUserQuestion ask so the descriptor can set
   * `isEngineConfirm`.
   */
  forcedByCaller?: boolean
  /**
   * densable 2.1.289 WKe `personOnly:!0`. Classifier / auto-approve must
   * not answer this ask.
   */
  personOnly?: true
  /**
   * Official 2.1.326 #311/#312 (`unfinishedCheck` / `bts`): true when the
   * permission check could not finish and its safety checks did not run.
   */
  checkIncomplete?: boolean
  /**
   * Official 2.1.328: true when a whole-tool allow rule does not cover this
   * specific ask (e.g. scoped/path-sensitive check), preventing an allow rule
   * from silently bypassing the prompt.
   */
  wholeToolRuleDoesNotCover?: boolean
  /**
   * Official 2.1.331 `Ijn` / `gVo`: true when this ask was escalated after a
   * safety-check flag or an earlier decline in the same turn.
   */
  afterClassifierBlock?: boolean
  /**
   * Official 2.1.331 `Ijn` / `_kl`: true when this ask requires direct user
   * interaction and cannot be auto-approved by classifiers or fast paths.
   */
  askRequiresUserInteraction?: boolean
  /**
   * Official 2.1.331 `Ijn`: whether PermissionRequest hooks may refuse this ask.
   */
  hooksMayRefuse?: boolean
  /**
   * Official 2.1.331 `Ijn` / `_kl`: when false, PermissionRequest hooks must
   * not auto-allow this ask.
   */
  hooksMayAllow?: boolean
  /**
   * Official 2.1.331 `Ijn` / `gVo` / `_kl` / `ao`: prompt should default to No/Deny.
   */
  defaultToNo?: boolean
  /**
   * Official 2.1.331 `Ijn` (`YJr`): pre-built refusal decision used when no
   * prompt can be shown (`shouldAvoidPermissionPrompts` / `denyInsteadOfPrompting`).
   */
  refusal?: PermissionDenyDecision
}

/**
 * Result when permission is denied
 */
export type PermissionDenyDecision = {
  behavior: 'deny'
  message: string
  decisionReason: PermissionDecisionReason
  toolUseID?: string
  /**
   * densable `kl` `blockedPath` — requested path, or the symlink landing
   * when the spelling is inside the working-dir set and the landing is not.
   */
  blockedPath?: string
  /** densable `X7o` `endsTurn` — consecutive-unavailable stop ends the turn. */
  endsTurn?: boolean
}

/**
 * A permission decision - allow, ask, or deny
 */
export type PermissionDecision<
  Input extends { [key: string]: unknown } = { [key: string]: unknown },
> =
  | PermissionAllowDecision<Input>
  | PermissionAskDecision<Input>
  | PermissionDenyDecision

/**
 * Permission result with additional passthrough option
 */
export type PermissionResult<
  Input extends { [key: string]: unknown } = { [key: string]: unknown },
> =
  | PermissionDecision<Input>
  | {
      behavior: 'passthrough'
      message: string
      decisionReason?: PermissionDecision<Input>['decisionReason']
      suggestions?: PermissionUpdate[]
      blockedPath?: string
      /**
       * If set, an allow classifier check should be run asynchronously.
       * The classifier may auto-approve the permission before the user responds.
       */
      pendingClassifierCheck?: PendingClassifierCheck
    }

/**
 * Explanation of why a permission decision was made
 */
export type PermissionDecisionReason =
  | {
      type: 'rule'
      rule: PermissionRule
    }
  | {
      type: 'mode'
      mode: PermissionMode
    }
  | {
      type: 'subcommandResults'
      reasons: Map<string, PermissionResult>
    }
  | {
      type: 'permissionPromptTool'
      permissionPromptToolName: string
      toolResult: unknown
    }
  | {
      type: 'hook'
      hookName: string
      hookSource?: string
      reason?: string
    }
  | {
      type: 'asyncAgent'
      reason: string
    }
  | {
      type: 'sandboxOverride'
      reason: 'excludedCommand' | 'dangerouslyDisableSandbox'
    }
  | {
      type: 'classifier'
      classifier: string
      reason: string
      /**
       * densable 2.1.225 — safety-safeguard refusal has no classifier verdict;
       * distinct from a real auto-mode block.
       */
      noVerdict?: boolean
      /**
       * Official 2.1.328: host-facing stop code for headless/cloud turns
       * (e.g. `auto_mode_stop_no_verdict`, `auto_mode_stop_consecutive`).
       */
      hostCode?: string
      /**
       * Official 2.1.328: true when a classifier stop ends the current turn.
       */
      endsTurn?: boolean
    }
  | {
      type: 'workingDir'
      reason: string
    }
  | {
      type: 'safetyCheck'
      reason: string
      // When true, auto mode lets the classifier evaluate this instead of
      // forcing a prompt. True for sensitive-file paths (.claude/, .git/,
      // shell configs) — the classifier can see context and decide. False
      // for Windows path bypass attempts and cross-machine bridge messages.
      classifierApprovable: boolean
      /**
       * densable 2.1.218 circuitBreaker tag (Ize/Lon/yat).
       * When set and auto mode is active, non-classifierApprovable safety
       * checks are still sent to the auto-mode classifier instead of
       * opening a permission dialog (`W9` + `ctn` exception).
       * Values: dangerousRemoval | backgroundOperator | suspiciousWindowsPath
       */
      circuitBreaker?:
        | 'dangerousRemoval'
        | 'backgroundOperator'
        | 'suspiciousWindowsPath'
        | 'outsideReadsBlocked'
        | 'unfinishedCheck'
        | 'claudeSettingsFile'
        | 'internalHardDeny'
        | 'isolatePeerMachines'
        | 'restrictedMode'
        | 'connectorFileSend'
      /**
       * Official 2.1.326 #311/#312: secondary circuit-breaker tags attached
       * alongside `circuitBreaker` (e.g. `also: ['unfinishedCheck']`).
       */
      also?: readonly string[]
    }
  | {
      type: 'other'
      reason: string
      /**
       * Official 2.1.x telemetry / analytics code for bash permission misses
       * (e.g. `cd-compound-write`, `cd-compound-redirect`, `multi-cd`).
       * Human-readable text stays in `reason`; this is the stable short token.
       */
      bashMissKind?: string
      /**
       * Official 2.1.326 #312/#318 (`vzr`): true when a deny decision stands
       * in for deny rules (e.g. unparseable/too-long command when deny rules
       * exist, or null byte in PowerShell path).
       */
      standsForDenyRules?: boolean
    }

// ============================================================================
// Bash Classifier Types
// ============================================================================

export type ClassifierResult = {
  matches: boolean
  matchedDescription?: string
  confidence: 'high' | 'medium' | 'low'
  reason: string
}

export type ClassifierBehavior = 'deny' | 'ask' | 'allow'

export type ClassifierUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}

export type YoloClassifierResult = {
  thinking?: string
  shouldBlock: boolean
  reason: string
  /**
   * densable H3t `classifierRan:!1` — empty toAutoClassifierInput skipped the
   * model. classifierOnly tools deny when this is false (gold `Xe&&ir.classifierRan===!1`).
   */
  classifierRan?: boolean
  unavailable?: boolean
  /**
   * densable 2.1.225 — API stop_reason==="refusal" (safety safeguard) on an
   * unparseable / parse_failure classifier response. Distinct from a real
   * "blocked" verdict: do not count toward consecutive denials; use HSa
   * refused message; headless aborts.
   */
  refusedBySafeguard?: boolean
  /**
   * densable 2.1.216 — APIError.status when the classifier call failed
   * (includes 401 after unrecovered OAuth). Used by hUd/f6d message builders
   * and model demotion probes (Mhd excludes /^http_401/).
   */
  httpStatus?: number
  /**
   * densable fO_ errorKind: wall_clock_timeout | connection_timeout |
   * connection_error | http_${status} | http_${status}_no_retry | other…
   */
  errorKind?: string
  /**
   * densable b1 — milliseconds from `x-cc-retry-after-too-long` on HTTP 429
   * or 529. Absent when the API did not name a wait.
   */
  retryAfterMs?: number
  /**
   * Official CLAUDE_CODE_AUTO_MODE_OUTCOME_CODES — machine-readable outcome
   * when outcomeVisibility is enabled.
   */
  outcomeCode?:
    | 'automode-unavailable'
    | 'automode-parsing-error'
    | 'automode-blocked'
    | 'permission-rule'
  /**
   * API returned "prompt is too long" — the classifier transcript exceeded
   * the context window. Deterministic (same transcript → same error), so
   * callers should fall back to normal prompting rather than retry/fail-closed.
   */
  transcriptTooLong?: boolean
  /** The model used for this classifier call */
  model: string
  /**
   * densable: when primary classifier model failed and a fallback model was
   * used, the original primary model id (telemetry).
   */
  fallbackFrom?: string
  /** Token usage from the classifier API call (for overhead telemetry) */
  usage?: ClassifierUsage
  /** Duration of the classifier API call in ms */
  durationMs?: number
  /** Character lengths of the prompt components sent to the classifier */
  promptLengths?: {
    systemPrompt: number
    toolCalls: number
    userPrompts: number
  }
  /** Path where error prompts were dumped (only set when unavailable due to API error) */
  errorDumpPath?: string
  /** Which classifier stage produced the final decision (2-stage XML only) */
  stage?: 'fast' | 'thinking'
  /** Token usage from stage 1 (fast) when stage 2 was also run */
  stage1Usage?: ClassifierUsage
  /** Duration of stage 1 in ms when stage 2 was also run */
  stage1DurationMs?: number
  /**
   * API request_id (req_xxx) for stage 1. Enables joining to server-side
   * api_usage logs for cache-miss / routing attribution. Also used for the
   * legacy 1-stage (tool_use) classifier — the single request goes here.
   */
  stage1RequestId?: string
  /**
   * API message id (msg_xxx) for stage 1. Enables joining the
   * tengu_auto_mode_decision analytics event to the classifier's actual
   * prompt/completion in post-analysis.
   */
  stage1MsgId?: string
  /** densable stage1Severity — parsed <severity>N</severity> from stage 1 when scored. */
  stage1Severity?: number
  /** Token usage from stage 2 (thinking) when stage 2 was run */
  stage2Usage?: ClassifierUsage
  /** Duration of stage 2 in ms when stage 2 was run */
  stage2DurationMs?: number
  /** API request_id for stage 2 (set whenever stage 2 ran) */
  stage2RequestId?: string
  /** API message id (msg_xxx) for stage 2 (set whenever stage 2 ran) */
  stage2MsgId?: string
  /** densable stage2Severity — parsed <severity>N</severity> from stage 2 when scored. */
  stage2Severity?: number
}

// ============================================================================
// Permission Explainer Types
// ============================================================================

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH'

export type PermissionExplanation = {
  riskLevel: RiskLevel
  explanation: string
  reasoning: string
  risk: string
}

// ============================================================================
// Tool Permission Context
// ============================================================================

/**
 * Mapping of permission rules by their source
 */
export type ToolPermissionRulesBySource = {
  [T in PermissionRuleSource]?: string[]
}

/**
 * Context needed for permission checking in tools
 * Note: Uses a simplified DeepImmutable approximation for this types-only file
 */
export type ToolPermissionContext = {
  readonly mode: PermissionMode
  readonly additionalWorkingDirectories: ReadonlyMap<
    string,
    AdditionalWorkingDirectory
  >
  readonly alwaysAllowRules: ToolPermissionRulesBySource
  readonly alwaysDenyRules: ToolPermissionRulesBySource
  readonly alwaysAskRules: ToolPermissionRulesBySource
  readonly isBypassPermissionsModeAvailable: boolean
  readonly strippedDangerousRules?: ToolPermissionRulesBySource
  readonly shouldAvoidPermissionPrompts?: boolean
  readonly denyInsteadOfPrompting?: boolean
  readonly avoidsPromptsByNature?: boolean
  readonly awaitAutomatedChecksBeforeDialog?: boolean
  readonly prePlanMode?: PermissionMode
  /**
   * Official: per MCP serverName → forced mode when session is elevated
   * (bypass/auto/plan+bypass).
   */
  readonly mcpPermissionModeOverrides?: Readonly<
    Record<string, PermissionMode | undefined>
  >
  /** Official: claude-in-chrome tools demote elevated modes via classifier floor. */
  readonly chromeClassifierFloorEnabled?: boolean
  /** Official: Claude Preview/Browser tools demote elevated modes via classifier floor. */
  readonly previewClassifierFloorEnabled?: boolean
  /**
   * Official: when classifier floor applies, demote to `auto` if true, else
   * `default`.
   */
  readonly canAutoClassifierRun?: boolean
  /**
   * densable 2.1.248 #1 rrn `...o&&{restricted:o}` @185220424
   */
  readonly restricted?: boolean
  /**
   * densable W — `--tools` provided, not a preset, keeps zero tools.
   * Session takes no built-in tools and none from plugins either.
   */
  readonly builtInToolsDisabled?: boolean
  /**
   * #379 SEA `toolsKeptByLaunchList`: frozen list of tool names kept by `--tools`
   * at launch (when `--tools` is not a preset / `preset:default`). Used for
   * post-launch dynamic tool withholding (`yln`) and `restricted` code-execution
   * synthesis (`J`).
   */
  readonly toolsKeptByLaunchList?: readonly string[]
  /**
   * #206 SEA `pollEventDeliveryGuard`: when true during poll-event delivery,
   * guards against replacing/merging command-scoped allow rules. Cleared on
   * normal turn-start (`czs`).
   */
  readonly pollEventDeliveryGuard?: boolean
}
