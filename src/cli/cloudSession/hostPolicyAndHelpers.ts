import { StructuredIO } from 'src/cli/structuredIO.js'
import { ndjsonSafeStringify } from 'src/cli/ndjsonSafeStringify.js'
import { validateForceLoginOrg } from 'src/utils/auth.js'
import { setAutoCompactWindowSurface } from 'src/bootstrap/state.js'
import { isRemotePolicyAllowed } from 'src/services/policyLimits/index.js'
import { logForDebugging } from 'src/utils/debug.js'
import { writeToStdout } from 'src/utils/process.js'
import type { PermissionMode } from '../../types/permissions.js'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import type { StdinMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { HEADLESS_CLOUD_STDIN_TTY_ERROR } from './cliOptions.js'
import type {
  HeadlessCloudHostArgs,
  HeadlessCloudArgvPolicyReason,
} from './consentAndDialogs.js'
import {
  type HeadlessCloudPolicy,
  type HeadlessCloudNotice,
  HEADLESS_CLOUD_NOTICE_LIST_CAP,
  type HeadlessCloudForwarded,
  type HeadlessCloudNotApplied,
  HEADLESS_CLOUD_CREATE_HONOURS,
  classifyCloudInitializeOptions,
  initializeFieldFate,
  HEADLESS_CLOUD_NOT_APPLIED_CAP,
} from './controlRouting.js'
import {
  applyMayForwardHomeSettings,
  applyHomeSettingsHostConsent,
} from './printAndBindPreflight.js'

export type HeadlessCloudSessionHost = {
  launchOptions: {
    mayForwardHomeSettings(): boolean
    homeSettingsHostConsent(): 'forward' | null
    autoCompactWindowSurface?: () => string | undefined
  }
  extensionsConfig: {
    allowedChannels(): unknown[]
  }
}

export function readAutoCompactWindowSurface(
  sessionHost: HeadlessCloudSessionHost | undefined,
): string | undefined {
  return sessionHost?.launchOptions.autoCompactWindowSurface?.()
}

type HeadlessCloudRefuse = {
  kind: 'refused'
  code: string
  message: string
}

type HeadlessCloudReady = {
  kind: 'ready'
  input: AsyncIterable<string>
  policy: HeadlessCloudPolicy
}

export type HeadlessCloudOpenerResult =
  | {
      kind: 'opened'
      sessionId: string
      bound?: boolean
      mcpConsentRefusedUnsaved?: boolean
      dispose?: () => Promise<void> | void
      seedAbort?: AbortController
      notices?: HeadlessCloudNotice[]
      openingRequests?: Array<{
        request: { subtype: 'set_permission_mode'; mode: PermissionMode }
        required: boolean
        describe: string
      }>
      folderRelation?: 'separate_copy'
    }
  | { kind: 'failed'; message: string }

export type HeadlessCloudHostResult = {
  message?: string
  exitCode: number
}

function formatHeadlessCloudList(names: string[]): string {
  if (names.length > HEADLESS_CLOUD_NOTICE_LIST_CAP) {
    return `${names.slice(0, HEADLESS_CLOUD_NOTICE_LIST_CAP).join(', ')} (and ${names.length - HEADLESS_CLOUD_NOTICE_LIST_CAP} more)`
  }
  return names.join(', ')
}

export function printHeadlessCloudNotice(text: string): void {
  logForDebugging(`[headlessCloud] ${text}`)
  if (process.stderr.isTTY) {
    process.stderr.write(`${text}\n`)
  }
}

export function writeHeadlessCloudError(message: string): void {
  process.stderr.write(`${message}\n`)
}

/** gold `S_n` — built-in tool names from the launch tool pool. */
export function registeredBuiltInToolNames(
  tools?: ReadonlyArray<{ name: string }>,
): string[] {
  return (tools ?? []).map(tool => tool.name)
}

/** gold `Qo` — host options forwarded at create, ignored on attach. */
export function headlessCloudIgnoredHostOptions(
  forwarded: HeadlessCloudForwarded,
  args: HeadlessCloudHostArgs,
  model: string | undefined,
): string[] {
  return (
    [
      ['appendSystemPrompt', forwarded.appendSystemPrompt],
      ['systemPrompt', forwarded.customSystemPrompt],
      ['appendSubagentSystemPrompt', forwarded.appendSubagentSystemPrompt],
      ['effort', forwarded.effort],
      ['fallbackModel', forwarded.fallbackModel],
      ['maxBudgetUsd', forwarded.maxBudgetUsd],
      ['allowedTools', forwarded.allowedTools?.length],
      ['thinking', forwarded.thinking],
      ['proactivity', forwarded.proactivityLevel],
      ['model', model],
      ['name', args.sessionNameArg],
    ] as Array<[string, unknown]>
  )
    .filter(([, value]) => Boolean(value))
    .map(([name]) => name)
}

/** gold `y_n` — not-applied notices for create vs attach. */
export function notAppliedReport(
  notApplied: HeadlessCloudNotApplied[],
  initialize: Record<string, unknown> | null,
  entry: 'create' | 'attach',
  honours: readonly string[],
): { notices: HeadlessCloudNotice[]; entries: HeadlessCloudNotApplied[] } {
  const keptOnAttach = new Set<string>(
    entry === 'attach' ? HEADLESS_CLOUD_CREATE_HONOURS : [],
  )
  const initializeIgnored: HeadlessCloudNotApplied[] =
    initialize === null
      ? []
      : classifyCloudInitializeOptions(
          initialize,
          'strict',
          new Set([...honours, 'supportedDialogKinds']),
        ).ignored.map(key => ({
          kind: keptOnAttach.has(key)
            ? ('kept' as const)
            : initializeFieldFate(key),
          name: `initialize.${key}`,
        }))
  const rank = { lost: 0, kept: 1, preference: 2 }
  const entries = [...notApplied, ...initializeIgnored].sort(
    (a, b) => rank[a.kind] - rank[b.kind],
  )
  const ofKind = (kind: HeadlessCloudNotApplied['kind']) =>
    entries.filter(entryRow => entryRow.kind === kind)
  const lost = ofKind('lost')
  const kept = ofKind('kept')
  const preference = ofKind('preference')
  const label = (row: HeadlessCloudNotApplied) =>
    row.kind === 'lost' && row.why !== undefined
      ? `${row.name} (${row.why})`
      : row.name
  const noticeText = [
    ...(kept.length > 0
      ? [
          `An existing cloud session keeps the configuration it was created with; not applied: ${formatHeadlessCloudList(kept.map(label))}.`,
        ]
      : []),
    ...(preference.length > 0
      ? [
          `Host options not applied to this cloud session (it runs with the cloud container's own configuration): ${formatHeadlessCloudList(preference.map(label))}.`,
        ]
      : []),
  ].join(' ')
  return {
    notices: [
      ...(lost.length > 0
        ? [
            {
              level: 'warning' as const,
              text: `Not applied to this cloud session, where the agent runs with the cloud container's own configuration: ${formatHeadlessCloudList(lost.map(label))}.`,
            },
          ]
        : []),
      ...(noticeText ? [{ level: 'notice' as const, text: noticeText }] : []),
    ],
    entries: entries.slice(0, HEADLESS_CLOUD_NOT_APPLIED_CAP),
  }
}

function collectForwarded(args: HeadlessCloudHostArgs): HeadlessCloudForwarded {
  return {
    ...(args.appendSystemPrompt !== undefined && {
      appendSystemPrompt: args.appendSystemPrompt,
    }),
    ...(args.systemPrompt !== undefined && {
      customSystemPrompt: args.systemPrompt,
    }),
    ...(args.appendSubagentSystemPrompt !== undefined && {
      appendSubagentSystemPrompt: args.appendSubagentSystemPrompt,
    }),
  }
}

/** densable `zGt` @185900700 — session_context extras gold Qre spreads. */
export function cloudSessionContextExtras(opts: {
  customSystemPrompt?: string
  maxBudgetUsd?: number
  allowedTools?: string[]
  disallowedTools?: string[]
}): Record<string, unknown> {
  return {
    ...(opts.customSystemPrompt && {
      custom_system_prompt: opts.customSystemPrompt,
    }),
    ...(opts.maxBudgetUsd !== undefined &&
      opts.maxBudgetUsd > 0 && { max_budget_usd: opts.maxBudgetUsd }),
    ...(opts.allowedTools &&
      opts.allowedTools.length > 0 && { allowed_tools: opts.allowedTools }),
    ...(opts.disallowedTools &&
      opts.disallowedTools.length > 0 && {
        disallowed_tools: opts.disallowedTools,
      }),
  }
}

function asStreamInput(
  input: string | AsyncIterable<string>,
): AsyncIterable<string> | null {
  if (typeof input === 'string') return null
  return input
}

/**
 * gold `Bo` @202419525 — qqr reject reason → refuse code.
 * No qqr engine; seam `argvPolicyReject` default undefined skips this map.
 */
export const HEADLESS_CLOUD_ARGV_POLICY_CODES = {
  bypass: 'rejected_argv',
  attach_restriction: 'rejected_tool_restriction',
  tool_restriction: 'rejected_tool_restriction',
  deny_rule_unclosed: 'deny_rule_unclosed',
  sdk_mcp: 'rejected_argv',
  unsupported: 'rejected_unsupported',
} as const

/**
 * leftover `b_n` @202419732 unique — gold `Tgt("policy_invalid")` when
 * `!r.valid && r.policyUnreadable`. Keep qqr seam; do not invent qqr engine.
 */
export const POLICY_INVALID_REASON = 'policy_invalid'

/** gold `b_n` qqr rejected branch — seam only; default undefined is skip. */
export function classifyHeadlessCloudArgvPolicy(
  reason?: HeadlessCloudArgvPolicyReason,
  message?: string,
): HeadlessCloudRefuse | undefined {
  if (reason === undefined) return undefined
  const code = HEADLESS_CLOUD_ARGV_POLICY_CODES[reason]
  return {
    kind: 'refused',
    code,
    message: message ?? `Error: ${code}`,
  }
}

/** gold `b_n` / `Wo` — org pin, remote policy, stream-json stdin. */
export async function refuseHeadlessCloudLaunch(
  args: HeadlessCloudHostArgs,
  _tools: ReadonlyArray<{ name: string }> | undefined,
  entry: 'create' | 'attach',
): Promise<HeadlessCloudRefuse | HeadlessCloudReady> {
  const org = await validateForceLoginOrg()
  if (!org.valid) {
    return { kind: 'refused', code: 'org_pin', message: org.message }
  }
  const { waitForPolicyLimitsToLoad } = await import(
    'src/services/policyLimits/index.js'
  )
  await waitForPolicyLimitsToLoad()
  if (!isRemotePolicyAllowed('allow_remote_sessions')) {
    return {
      kind: 'refused',
      code: 'policy_org',
      message: "Remote sessions are disabled by your organization's policy.",
    }
  }
  const argvReject = classifyHeadlessCloudArgvPolicy(
    args.argvPolicyReject,
    args.argvPolicyMessage,
  )
  if (argvReject) return argvReject
  const input = asStreamInput(args.inputPrompt)
  if (input === null) {
    return {
      kind: 'refused',
      code: 'no_stream_input',
      message: HEADLESS_CLOUD_STDIN_TTY_ERROR,
    }
  }
  const forwarded = collectForwarded(args)
  const ignored =
    entry === 'create'
      ? []
      : headlessCloudIgnoredHostOptions(forwarded, args, args.effectiveModel)
  return {
    kind: 'ready',
    input,
    policy: {
      notices: [],
      ignored,
      forwarded,
      notApplied: ignored.map(name => ({ kind: 'preference', name })),
    },
  }
}

/** gold `Dn` — wire LaunchOptions slots already on MAIN. */
export function headlessCloudFeatures(
  args: HeadlessCloudHostArgs,
  sessionHost: HeadlessCloudSessionHost,
): Array<Record<string, unknown>> {
  const launch = sessionHost.launchOptions
  const consent = args.homeSettingsConsent
  applyMayForwardHomeSettings(
    args.forwardHomeSettings ?? launch.mayForwardHomeSettings(),
  )
  applyHomeSettingsHostConsent(consent ?? null)
  // Official 2.1.328 (chunk@283138841.js @78660, @142377): propagate
  // autoCompactWindowSurface from cloud session host launchOptions into bootstrap state.
  setAutoCompactWindowSurface(readAutoCompactWindowSurface(sessionHost))
  return [
    {
      kind: 'forwardHomeSettings',
      forwardHomeSettings:
        args.forwardHomeSettings ?? launch.mayForwardHomeSettings(),
      ...(consent && { consentMode: consent }),
    },
    {
      kind: 'memory',
      sessionHost,
    },
    {
      kind: 'tools',
      getTools: () => args.tools ?? [],
    },
    {
      kind: 'channel',
      allowedChannels: sessionHost.extensionsConfig.allowedChannels(),
    },
  ]
}

/** gold `jo` — serve-only attach honours channel only. */
export function headlessCloudServeOnlyFeatures(): Array<
  Record<string, unknown>
> {
  return [{ kind: 'channel', controlOnly: true }]
}

export function extractUserContent(
  message: StdinMessage | SDKMessage,
): string | null {
  if (!('type' in message) || message.type !== 'user') return null
  const bag = message as {
    content?: unknown
    message?: { content?: unknown }
  }
  const content = bag.message?.content ?? bag.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (
          block &&
          typeof block === 'object' &&
          'type' in block &&
          (block as { type: unknown }).type === 'text' &&
          'text' in block &&
          typeof (block as { text: unknown }).text === 'string'
        ) {
          return (block as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return null
}

export async function drainHeadlessCloudStdout(
  io: StructuredIO,
): Promise<void> {
  for await (const frame of io.outbound) {
    writeToStdout(`${ndjsonSafeStringify(frame)}\n`)
  }
}

export function enqueueControlSuccess(
  io: StructuredIO,
  requestId: string,
  extra?: Record<string, unknown>,
): void {
  io.outbound.enqueue({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: extra ?? {},
    },
  })
}

export function enqueueControlError(
  io: StructuredIO,
  requestId: string,
  error: string,
  errorCode?: string,
): void {
  io.outbound.enqueue({
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: requestId,
      error,
      ...(errorCode !== undefined && { error_code: errorCode }),
    },
  })
}

/** densable `Ueo` @191132665 */
export function cloudInitializeSuccessEnvelope(
  account: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    commands: [],
    agents: [],
    output_style: 'default',
    available_output_styles: ['default'],
    models: [],
    account,
    pid: process.pid,
  }
}
