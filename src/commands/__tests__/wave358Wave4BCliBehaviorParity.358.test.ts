/**
 * Wave 4B (official Claude Code 2.1.346–2.1.358) — 18 CLI behavior detail,
 * 3P/no-telemetry parity, OTel, and performance parity tests:
 *  1. #583  /code-review with no target reviews current branch of Graphite / git-town stack
 *  2. #584  /code-review labels security & REVIEW.md findings; drops "Important" label
 *  3. #114  Subagents declined by user get explicit non-workaround reject message
 *  4. #115  Subagents resumed after usage limit are warned files may have changed
 *  5. #579  /remote-control <message> turns on RC + sends message; /remote-control off turns off
 *  6. #112  SubagentStop cannot block StructuredOutput or read it in last_assistant_message
 *  7. #491  claude -p / dontAsk gives clear xargs hint when direct program is allowed
 *  8. #521  Enterprise Admin Console 7-day pre-expiry warning (startup, -p stderr, auth status)
 *  9. #498  OTel cost/token/api_request names third-party plugins & skills when signed in unless OTEL_LOG_TOOL_DETAILS=0
 * 10. #238  Auto-compact on 3P/no-telemetry: code & non-English token estimation + reads queued messages right after
 * 11. #240  CPU perf with many permission rules: memoized compiled rule matchers & parsed rules
 * 12. #335  /model behind Claude apps gateway shows Opus/Sonnet/Haiku versions offered by gateway
 * 13. #337  Auto mode on Bedrock/Vertex/Foundry/gateways: subagent safety check reads recent user messages
 * 14. #406  Auto mode on direct Anthropic asks about a command blocked in a subagent once it finishes
 * 15. #568  /effort & ultrathink on Bedrock/Vertex/gateway: cache-preserving effort + ultrathink at xhigh
 * 16. #569  Reading on 3P/no-telemetry: short @-mentioned PDFs inline, long PDFs read first 10 pages, Glob 500 files
 * 17. #570  Compaction on 3P/no-telemetry: Claude is told which skills were cut short so it can reload them
 * 18. #578  Plan mode asks clarifying questions more often before planning when intent is unclear
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  addInvokedSkill,
  clearInvokedSkillsForAgent,
} from 'src/bootstrap/state.js'
import { parseRemoteControlArgs } from 'src/commands/bridge/bridge.js'
import bridgeCommand from 'src/commands/bridge/index.js'
import { buildPrompt } from 'src/commands/codeReview.js'
import {
  formatStackedBranchReviewInstructions,
  parseGitTownParentConfig,
  parseGraphiteBranchMetadata,
  resolveStackedBranchInfo,
} from 'src/commands/review/stackBranch.js'
import { drainQueuedMessagesSentDuringAutoCompact } from 'src/query/compactBridge.js'
import {
  formatEndTurnStopHookDiscardLog,
  SUBAGENT_STOP_STRUCTURED_OUTPUT_REDIRECT_NOTE,
} from 'src/query/stopHooks.js'
import { configureEffortParams } from 'src/services/api/claude/requestParams.js'
import { createSkillAttachmentIfNeeded } from 'src/services/compact/compact.js'
import { roughTokenCountEstimation } from 'src/services/tokenEstimation.js'
import {
  buildUsageLimitResumeNoticeIfNeeded,
  USAGE_LIMIT_RESUME_FILES_CHANGED_NOTICE,
} from 'src/tools/AgentTool/resumeAgent.js'
import { DEFAULT_GLOB_MAX_RESULTS } from 'src/tools/GlobTool/GlobTool.js'
import type { Message } from 'src/types/message.js'
import {
  getUltrathinkEffortAttachment,
  resolveUltrathinkEffortLevel,
} from 'src/utils/attachments/modeAndEffortReminders.js'
import { tryGetPDFReference } from 'src/utils/attachments/fileAttachments.js'
import {
  ENTERPRISE_ADMIN_CONSOLE_EXPIRY_WARNING_DAYS,
  getEnterpriseAdminConsoleExpiryInfo,
  getEnterpriseAdminConsoleExpiryStartupWarning,
} from 'src/utils/auth.js'
import {
  CODE_REVIEW_CATEGORY_LABELS,
  CODE_REVIEW_SEVERITY_LABELS,
  formatCodeReviewFindings,
} from 'src/utils/codeReviewFormat.js'
import { supportsCachePreservingEffortSwitch } from 'src/utils/effort.js'
import { extractLastAssistantTextForStopHook } from 'src/utils/hooks/hookSessionAndPromptEvents.js'
import { dequeueAll, enqueue } from 'src/utils/messageQueueManager.js'
import { normalizeAttachmentForAPI } from 'src/utils/messages/attachmentNormalizer.js'
import { SUBAGENT_USER_DECLINED_REJECT_MESSAGE } from 'src/utils/messages/constants.js'
import { getPlanModeInstructions } from 'src/utils/messages/modeInstructions.js'
import { resolveGatewayOfferedModelOptions } from 'src/utils/model/modelOptions.js'
import { BAKED_AUTO_MODE_CONFIG } from 'src/utils/permissions/autoModeFlags.js'
import {
  enqueueBlockedAutoModeOffer,
  flushSubagentBlockedAutoModeOffers,
  getBlockedActionOfferQueue,
  getPendingSubagentBlockedAutoModeOffers,
  resetBlockedActionOffersForTesting,
} from 'src/utils/permissions/blockedActionOffer.js'
import {
  clearShellRuleMatcherCacheForTesting,
  extractXargsTargetCommands,
  findXargsDirectAllowHint,
  getShellRuleMatcherCacheStatsForTesting,
  matchWildcardPattern,
  parsePermissionRule,
} from 'src/utils/permissions/shellRuleMatching.js'
import {
  extractRecentUserMessagesForSubagentClassifier,
  mergeSubagentParentMessagesForClassifier,
} from 'src/utils/permissions/yoloClassifier.js'
import { isPlanModeInterviewPhaseEnabled } from 'src/utils/planModeV2.js'
import {
  buildOTelAttributionAttributes,
  sanitizeAttributionForOTel,
  shouldExposeThirdPartyPluginDetailsInOTel,
} from 'src/utils/telemetry/pluginTelemetry.js'

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key]
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

beforeEach(() => {
  resetBlockedActionOffersForTesting()
  dequeueAll()
})

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
    delete savedEnv[key]
  }
  resetBlockedActionOffersForTesting()
  dequeueAll()
})

describe('Wave 4B — Official 2.1.346–2.1.358 CLI behavior, 3P parity, OTel & perf (18 items)', () => {
  test('#583 /code-review detects Graphite and git-town stack layers and builds single-layer review prompt', () => {
    expect(
      parseGraphiteBranchMetadata(
        JSON.stringify({ parentBranchName: 'feat/base-layer' }),
      ),
    ).toBe('feat/base-layer')
    expect(
      parseGraphiteBranchMetadata(
        JSON.stringify({ options: { parent: 'feat/opt-parent' } }),
      ),
    ).toBe('feat/opt-parent')
    expect(parseGitTownParentConfig('  feat/town-parent \n')).toBe(
      'feat/town-parent',
    )

    const graphiteStack = resolveStackedBranchInfo({
      currentBranch: 'feat/layer-2',
      graphiteParent: 'feat/layer-1',
      defaultBase: 'origin/main',
    })
    expect(graphiteStack).toEqual({
      tool: 'graphite',
      currentBranch: 'feat/layer-2',
      parentBranch: 'feat/layer-1',
      defaultBase: 'origin/main',
    })

    const townStack = resolveStackedBranchInfo({
      currentBranch: 'feat/layer-2',
      gitTownParent: 'feat/layer-1',
      defaultBase: 'origin/main',
    })
    expect(townStack?.tool).toBe('git-town')

    const note = formatStackedBranchReviewInstructions(graphiteStack!)
    expect(note).toContain('git diff feat/layer-1...HEAD')
    expect(note).toContain(
      '/code-review origin/main...HEAD plus uncommitted changes',
    )

    const prompt = buildPrompt(
      'medium',
      '',
      false,
      false,
      '',
      '',
      '',
      undefined,
      'bugs-conventions-v1',
      false,
      '',
      { stackedBranch: graphiteStack },
    )
    expect(prompt).toContain('git diff feat/layer-1...HEAD')
    expect(prompt).toContain(
      '/code-review origin/main...HEAD plus uncommitted changes',
    )

    // Passing explicit target reviews the requested range instead of stack-only layer
    const fullStackPrompt = buildPrompt(
      'medium',
      'origin/main...HEAD plus uncommitted changes',
      false,
      false,
      '',
      '',
      '',
      undefined,
      'bugs-conventions-v1',
      false,
      '',
      { stackedBranch: graphiteStack },
    )
    expect(fullStackPrompt).toContain(
      'Review target: `origin/main...HEAD plus uncommitted changes`',
    )
    expect(fullStackPrompt).not.toContain('Current Stack Layer')
  })

  test('#584 /code-review labels security and REVIEW.md findings and omits "Important" label', () => {
    expect(CODE_REVIEW_SEVERITY_LABELS.important).toBe('')
    expect(CODE_REVIEW_CATEGORY_LABELS.security).toBe('Security')
    expect(CODE_REVIEW_CATEGORY_LABELS['review-md']).toBe('REVIEW.md')

    const formatted = formatCodeReviewFindings(
      JSON.stringify([
        {
          file: 'src/auth.ts',
          line: 12,
          severity: 'important',
          category: 'security',
          summary:
            'SQL injection via unescaped input. Fix: parameterize query.',
        },
        {
          file: 'src/api.ts',
          line: 44,
          severity: 'important',
          category: 'review-md',
          summary:
            'Violates REVIEW.md rule on error logging. Fix: use logError.',
        },
        {
          file: 'src/math.ts',
          line: 9,
          severity: 'important',
          summary: 'Off-by-one bug in loop bound. Fix: use < instead of <=.',
        },
        {
          file: 'src/util.ts',
          line: 3,
          severity: 'nit',
          summary: 'Unused local variable. Fix: remove it.',
        },
      ]),
    )
    expect(formatted).toBeDefined()
    expect(formatted).toContain('[Security]')
    expect(formatted).toContain('[REVIEW.md]')
    expect(formatted).toContain('🟡 Nit')
    expect(formatted).not.toContain('Important')
    // Unlabelled important finding renders directly with its file path
    expect(formatted).toContain('3. `src/math.ts:9`: Off-by-one bug')
  })

  test('#114 declined subagent tool call uses explicit non-workaround user-declined copy', () => {
    expect(SUBAGENT_USER_DECLINED_REJECT_MESSAGE).toContain(
      'The user declined it.',
    )
    expect(SUBAGENT_USER_DECLINED_REJECT_MESSAGE).toContain(
      'Carry on with the rest of your task, and say in your report that the user declined this.',
    )
    expect(SUBAGENT_USER_DECLINED_REJECT_MESSAGE).not.toContain(
      'Try a different approach',
    )
  })

  test('#115 subagents resumed after usage limit are warned that files may have changed', () => {
    const rateLimitedTranscript = [
      {
        type: 'assistant',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'You have hit your usage limit.' }],
        },
      },
    ] as unknown as Message[]
    const notice = buildUsageLimitResumeNoticeIfNeeded(rateLimitedTranscript)
    expect(notice).toBe(USAGE_LIMIT_RESUME_FILES_CHANGED_NOTICE)
    expect(notice).toContain(
      'Files in the workspace may have changed during the wait',
    )
    expect(notice).toContain('re-read it first')

    const normalTranscript = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done inspecting files.' }],
        },
      },
    ] as unknown as Message[]
    expect(buildUsageLimitResumeNoticeIfNeeded(normalTranscript)).toBeNull()
  })

  test('#579 /remote-control <message> sends message, /remote-control off disconnects, bare toggles', () => {
    expect(parseRemoteControlArgs('')).toEqual({ action: 'toggle' })
    expect(parseRemoteControlArgs('   ')).toEqual({ action: 'toggle' })
    expect(parseRemoteControlArgs('off')).toEqual({ action: 'off' })
    expect(parseRemoteControlArgs('  OFF  ')).toEqual({ action: 'off' })
    expect(parseRemoteControlArgs('fix the failing tests')).toEqual({
      action: 'message',
      message: 'fix the failing tests',
    })
    expect(bridgeCommand.argumentHint).toBe('[off|<message>]')
    expect(bridgeCommand.description).toContain('/rename')
  })

  test('#112 SubagentStop cannot read StructuredOutput in last_assistant_message and directs blocks to PreToolUse', () => {
    const structuredOnlyTurn = [
      {
        type: 'assistant',
        uuid: 'a-struct-1',
        message: {
          id: 'msg-struct-1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-1',
              name: 'StructuredOutput',
              input: { verdict: 'secret-json' },
            },
          ],
        },
      },
    ] as unknown as Message[]
    const extracted = extractLastAssistantTextForStopHook(structuredOnlyTurn)
    expect(extracted.text).toBeUndefined()

    const discardLog = formatEndTurnStopHookDiscardLog({
      endTurnSource: 'tool',
      isSubagent: true,
      detail: 'blocked by subagent stop hook',
    })
    expect(discardLog).toContain(SUBAGENT_STOP_STRUCTURED_OUTPUT_REDIRECT_NOTE)
    expect(discardLog).toContain('PreToolUse hook on StructuredOutput')
  })

  test('#491 claude -p and dontAsk give clear xargs hint when direct program is allowed', () => {
    const targets = extractXargsTargetCommands(
      "find src -name '*.ts' | xargs -0 -n 1 sed -i 's/foo/bar/g'",
    )
    expect(targets).toEqual([
      { program: 'sed', targetCommand: "sed -i 's/foo/bar/g'" },
    ])

    const hint = findXargsDirectAllowHint(
      "find src -name '*.ts' | xargs -0 sed -i 's/foo/bar/g'",
      ['sed *', 'git status'],
    )
    expect(hint).not.toBeNull()
    expect(hint).toContain('`sed`')
    expect(hint).toContain('`xargs`')
    expect(hint).toContain('directly')

    // No hint when no rule allows the target program directly
    expect(
      findXargsDirectAllowHint('echo a | xargs rm -rf /tmp/x', ['git *']),
    ).toBeNull()
  })

  test('#521 Enterprise Admin Console 7-day pre-expiry warning and status date', () => {
    expect(ENTERPRISE_ADMIN_CONSOLE_EXPIRY_WARNING_DAYS).toBe(7)
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)
    const inThreeDays = now + 3 * 86_400_000
    const inTwentyDays = now + 20 * 86_400_000

    const withinWindow = getEnterpriseAdminConsoleExpiryInfo({
      isAdminConsole: true,
      expiresAtMs: inThreeDays,
      nowMs: now,
    })
    expect(withinWindow).not.toBeNull()
    expect(withinWindow?.expiresDate).toBe('2026-06-13')
    expect(withinWindow?.daysRemaining).toBe(3)
    expect(withinWindow?.isWithinWarningWindow).toBe(true)
    expect(withinWindow?.warningMessage).toContain('2026-06-13')
    expect(withinWindow?.warningMessage).toContain('claude auth login')

    expect(
      getEnterpriseAdminConsoleExpiryStartupWarning({
        isAdminConsole: true,
        expiresAtMs: inThreeDays,
        nowMs: now,
      }),
    ).toContain('Enterprise Admin Console sign-in expires on 2026-06-13')

    // Outside 7-day window: date is reported, startup warning is suppressed
    const outsideWindow = getEnterpriseAdminConsoleExpiryInfo({
      isAdminConsole: true,
      expiresAtMs: inTwentyDays,
      nowMs: now,
    })
    expect(outsideWindow?.expiresDate).toBe('2026-06-30')
    expect(outsideWindow?.isWithinWarningWindow).toBe(false)
    expect(
      getEnterpriseAdminConsoleExpiryStartupWarning({
        isAdminConsole: true,
        expiresAtMs: inTwentyDays,
        nowMs: now,
      }),
    ).toBeNull()

    // Non-admin-console sessions return null
    expect(
      getEnterpriseAdminConsoleExpiryInfo({
        isAdminConsole: false,
        expiresAtMs: inThreeDays,
        nowMs: now,
      }),
    ).toBeNull()
  })

  test('#498 OTel names third-party plugins & skills when signed in to Claude unless OTEL_LOG_TOOL_DETAILS=0', () => {
    expect(
      shouldExposeThirdPartyPluginDetailsInOTel({
        isSignedInToClaude: true,
        env: {},
      }),
    ).toBe(true)
    expect(
      shouldExposeThirdPartyPluginDetailsInOTel({
        isSignedInToClaude: true,
        env: { OTEL_LOG_TOOL_DETAILS: '0' },
      }),
    ).toBe(false)

    const exposed = sanitizeAttributionForOTel(
      'agent:custom:acme-plugin:worker',
      {
        attributionPlugin: 'acme-plugin',
        attributionSkill: 'acme-plugin:deploy',
      },
      new Set(),
      { isSignedInToClaude: true, env: {} },
    )
    expect(exposed.attributionPlugin).toBe('acme-plugin')
    expect(exposed.attributionSkill).toBe('acme-plugin:deploy')

    const redacted = buildOTelAttributionAttributes(
      'agent:custom:acme-plugin:worker',
      {
        attributionPlugin: 'acme-plugin',
        attributionSkill: 'acme-plugin:deploy',
      },
      new Set(),
      { isSignedInToClaude: true, env: { OTEL_LOG_TOOL_DETAILS: '0' } },
    )
    expect(redacted['plugin.name']).toBe('third-party')
    expect(redacted['skill.name']).toBe('third-party')
  })

  test('#238 auto-compact on 3P/no-telemetry: code & non-English token estimation + reads queued messages right after', async () => {
    const english =
      'The quick brown fox jumps over the lazy dog again and again in plain prose.'
    expect(roughTokenCountEstimation(english)).toBe(
      Math.round(english.length / 4),
    )

    // Non-English CJK text must not be underestimated at length/4
    const cjk = '这是一段用于测试自动压缩令牌估算准确性的中文文本内容。'.repeat(
      4,
    )
    expect(roughTokenCountEstimation(cjk)).toBeGreaterThan(cjk.length)

    // Code-dense text estimates higher than plain length/4
    const code =
      'export function run(a: Record<string, number[]>): boolean { return (a["x"]?.[0] ?? 0) >= 1 && fn({ k: [1, 2, 3] }); }\n'.repeat(
        3,
      )
    expect(roughTokenCountEstimation(code)).toBeGreaterThan(
      Math.round(code.length / 4),
    )

    // Messages queued while auto-compact is running are drained right after
    enqueue({
      value: 'Please also update the README after compacting.',
      mode: 'prompt',
    })
    const drained = await drainQueuedMessagesSentDuringAutoCompact()
    expect(drained.length).toBe(1)
    expect(drained[0]?.type).toBe('attachment')
  })

  test('#240 permission rule matcher & parser caches prevent recompilation across many rules', () => {
    clearShellRuleMatcherCacheForTesting()
    const rules = Array.from({ length: 200 }, (_, i) => `tool-${i} --flag *`)
    for (let round = 0; round < 5; round++) {
      for (const r of rules) {
        const parsed = parsePermissionRule(r)
        expect(parsed.type).toBe('wildcard')
        expect(matchWildcardPattern(r, `${r.slice(0, -1)}value`)).toBe(true)
      }
    }
    const stats = getShellRuleMatcherCacheStatsForTesting()
    expect(stats.wildcardCacheSize).toBe(200)
    expect(stats.parsedRuleCacheSize).toBe(200)
    // Repeated parse returns exact same cached frozen object reference
    expect(parsePermissionRule(rules[0]!)).toBe(parsePermissionRule(rules[0]!))
  })

  test('#335 /model behind a Claude apps gateway shows Opus, Sonnet, and Haiku versions offered by gateway', () => {
    const baseOptions = [
      { value: null, label: 'Default (recommended)', description: 'Default' },
      {
        value: 'claude-opus-5-6',
        label: 'Opus 5.6',
        description: 'Unoffered Opus',
      },
    ]
    const resolved = resolveGatewayOfferedModelOptions({
      baseOptions,
      gatewayCachedOptions: [
        {
          value: 'claude-haiku-4-5',
          label: 'Haiku 4.5',
          description: 'Gateway Haiku',
        },
        {
          value: 'claude-opus-5-5',
          label: 'Opus 5.5',
          description: 'Gateway Opus',
        },
      ],
      availableModels: ['claude-sonnet-5-5', 'claude-opus-5-5'],
    })
    expect(resolved.map(o => o.value)).toEqual([
      null,
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-4-5',
    ])
    expect(resolved.some(o => o.value === 'claude-opus-5-6')).toBe(false)
  })

  test('#337 auto mode on 3P/gateways passes recent parent user messages to subagent safety check (excluding Read/Grep/Glob-only subagents)', () => {
    expect(BAKED_AUTO_MODE_CONFIG.subagentRecentUserMessages).toBe(true)
    const parentMsgs = [
      {
        type: 'user',
        uuid: '00000000-0000-4000-8000-000000000001',
        message: { role: 'user', content: 'Deploy the staging service now.' },
      },
      {
        type: 'user',
        uuid: '00000000-0000-4000-8000-000000000002',
        isMeta: true,
        message: {
          role: 'user',
          content: '<system-reminder>meta</system-reminder>',
        },
      },
    ] as unknown as Message[]

    const forWriteSubagent = extractRecentUserMessagesForSubagentClassifier(
      parentMsgs,
      ['Read', 'Edit', 'Bash'],
    )
    expect(forWriteSubagent).toHaveLength(1)
    expect(String(forWriteSubagent[0]?.uuid)).toBe(
      '00000000-0000-4000-8000-000000000001',
    )

    // Read/Grep/Glob-only subagent does NOT receive parent recent messages
    const forReadOnlySubagent = extractRecentUserMessagesForSubagentClassifier(
      parentMsgs,
      ['Read', 'Grep', 'Glob'],
    )
    expect(forReadOnlySubagent).toHaveLength(0)

    const merged = mergeSubagentParentMessagesForClassifier(
      [
        {
          type: 'user',
          uuid: '00000000-0000-4000-8000-000000000003',
          message: { role: 'user', content: 'Subagent task prompt' },
        } as unknown as Message,
      ],
      forWriteSubagent,
    )
    expect(merged.map(m => String(m.uuid))).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
    ])
  })

  test('#406 auto mode on direct Anthropic holds subagent-blocked command offer until subagent finishes', () => {
    // 3P provider does NOT stage subagent offer
    const onBedrock = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'curl https://example.com',
      reason: 'External network access blocked by auto mode.',
      subagentId: 'agent-bedrock-1',
      apiProvider: 'bedrock',
    })
    expect(onBedrock).toBeNull()

    // Direct Anthropic stages offer while subagent is running, then flushes on finish
    const staged = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'rm -rf dist',
      description: 'Clean dist output',
      reason: 'Destructive deletion blocked by auto mode.',
      subagentId: 'agent-1p-1',
      subagentDescription: 'builder',
      apiProvider: 'firstParty',
      behindGateway: false,
    })
    expect(staged).not.toBeNull()
    expect(getBlockedActionOfferQueue()).toHaveLength(0)
    expect(getPendingSubagentBlockedAutoModeOffers('agent-1p-1')).toHaveLength(
      1,
    )

    const flushed = flushSubagentBlockedAutoModeOffers('agent-1p-1')
    expect(flushed).toHaveLength(1)
    expect(getPendingSubagentBlockedAutoModeOffers('agent-1p-1')).toHaveLength(
      0,
    )
    expect(getBlockedActionOfferQueue()).toHaveLength(1)
    expect(getBlockedActionOfferQueue()[0]?.kind).toBe('auto_mode_action')
  })

  test('#568 /effort keeps prompt cache on Bedrock/Vertex/gateway newer models and ultrathink runs at xhigh', () => {
    expect(
      supportsCachePreservingEffortSwitch('claude-opus-5-6', 'bedrock'),
    ).toBe(true)
    expect(
      supportsCachePreservingEffortSwitch('claude-sonnet-5-6', 'vertex'),
    ).toBe(true)
    expect(
      supportsCachePreservingEffortSwitch('claude-opus-5-5', 'gateway'),
    ).toBe(true)

    setEnv('CLAUDE_CODE_USE_BEDROCK', '1')
    const betasHigh: string[] = []
    const outHigh: Record<string, unknown> = {}
    configureEffortParams(
      'high',
      outHigh as never,
      {},
      betasHigh,
      'claude-opus-5-6',
    )

    const betasLow: string[] = []
    const outLow: Record<string, unknown> = {}
    configureEffortParams(
      'low',
      outLow as never,
      {},
      betasLow,
      'claude-opus-5-6',
    )

    // Changing effort keeps identical beta header list (prompt cache preserved)
    expect(betasHigh).toEqual(betasLow)
    expect(outHigh.effort).toBe('high')
    expect(outLow.effort).toBe('low')

    // ultrathink runs at xhigh on Bedrock, Vertex, and gateway for xhigh-capable models
    expect(resolveUltrathinkEffortLevel('claude-opus-5-6')).toBe('xhigh')
    setEnv('CLAUDE_CODE_USE_BEDROCK', undefined)
    setEnv('CLAUDE_CODE_USE_VERTEX', '1')
    expect(resolveUltrathinkEffortLevel('claude-opus-5-6')).toBe('xhigh')
    expect(resolveUltrathinkEffortLevel('claude-haiku-4-5')).toBe('high')
    // When ULTRATHINK bundle feature is enabled, getUltrathinkEffortAttachment returns xhigh
    const atts = getUltrathinkEffortAttachment(
      'please ultrathink about this architecture',
      'claude-opus-5-6',
    )
    if (atts.length > 0) {
      expect(atts).toEqual([{ type: 'ultrathink_effort', level: 'xhigh' }])
    }
  })

  test('#569 reading on 3P/no-telemetry: Glob default is 500 files and short @-mentioned PDFs open inline', async () => {
    expect(DEFAULT_GLOB_MAX_RESULTS).toBe(500)

    // Short PDF (<= 10 pages, small size) returns null from tryGetPDFReference so it opens inline
    const dir = mkdtempSync(join(tmpdir(), 'wave4b-pdf-'))
    try {
      const shortPdf = join(dir, 'short.pdf')
      writeFileSync(
        shortPdf,
        '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF',
      )
      setEnv('CLAUDE_CODE_USE_BEDROCK', '1')
      setEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
      const ref = await tryGetPDFReference(shortPdf, 'claude-sonnet-5-6')
      expect(ref).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#570 compaction tells Claude which skills were cut short or dropped on 3P/no-telemetry', () => {
    const agentId = 'wave4b-compact-skill-agent'
    clearInvokedSkillsForAgent(agentId)
    try {
      // Very long skill content exceeds POST_COMPACT_MAX_TOKENS_PER_SKILL (5000 tokens -> ~20k+ chars)
      addInvokedSkill(
        'long-deploy-skill',
        '/skills/long-deploy-skill/SKILL.md',
        'Deploy guideline step.\n'.repeat(2000),
        agentId,
      )
      const attachmentMsg = createSkillAttachmentIfNeeded(agentId)
      expect(attachmentMsg).not.toBeNull()
      const att = attachmentMsg!.attachment as {
        type: 'invoked_skills'
        skillsToReload?: string[]
      }
      expect(att.skillsToReload).toContain('long-deploy-skill')

      const normalized = normalizeAttachmentForAPI(
        attachmentMsg!.attachment as Parameters<
          typeof normalizeAttachmentForAPI
        >[0],
      )
      const renderedText = String(normalized[0]?.message?.content ?? '')
      expect(renderedText).toContain('long-deploy-skill')
      expect(renderedText).toContain('cut short or left out')
    } finally {
      clearInvokedSkillsForAgent(agentId)
    }
  })

  test('#578 plan mode asks clarifying questions more often before planning when intent is unclear', () => {
    setEnv('CLAUDE_CODE_PLAN_MODE_INTERVIEW_PHASE', undefined)
    setEnv('USER_TYPE', 'external')
    expect(isPlanModeInterviewPhaseEnabled()).toBe(true)

    const interviewMsgs = getPlanModeInstructions({
      reminderType: 'full',
      planFilePath: '/tmp/plan.md',
      planExists: false,
      isSubAgent: false,
    })
    const interviewText = String(interviewMsgs[0]?.message?.content ?? '')
    expect(interviewText).toContain('ask all clarifying questions')
    expect(interviewText).toContain('before proceeding')

    // Even when interview phase is opted out, Phase 1 instructs asking clarifying questions before Phase 2
    setEnv('CLAUDE_CODE_PLAN_MODE_INTERVIEW_PHASE', '0')
    expect(isPlanModeInterviewPhaseEnabled()).toBe(false)
    const v2Msgs = getPlanModeInstructions({
      reminderType: 'full',
      planFilePath: '/tmp/plan.md',
      planExists: false,
      isSubAgent: false,
    })
    const v2Text = String(v2Msgs[0]?.message?.content ?? '')
    expect(v2Text).toContain('clarifying questions')
    expect(v2Text).toContain('before proceeding to Phase 2')
  })
})
