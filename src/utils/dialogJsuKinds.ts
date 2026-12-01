/**
 * Pure non-permission dialog kind constants, `DialogKindSpec` / `defineDialogSpec`
 * primitives, and the three `src/utils/`-referenced specs (`computerUseApprovalSpec`,
 * `chromeInstallSetupSpec`, `chromeInstallUpsellSpec`).
 *
 * Extracted from `src/dialog/specs/jsuKinds.ts` and `src/dialog/requestDialog.ts`
 * so `src/utils/` callers never invert into `src/dialog/`.
 * Zero `src/` imports (pure leaf).
 */
import { DEFAULT_GRANT_FLAGS } from '@ant/computer-use-mcp/types'
import { z } from 'zod/v4'

export type DialogKindSpec<TPayload, TResult> = {
  kind: string
  payload: () => z.ZodType<TPayload>
  result: () => z.ZodType<TResult>
  default: TResult
  /** densable holdsTop — W7 engine top. */
  holdsTop?: boolean
  /** densable userInvoked — slash/local_jsx. */
  userInvoked?: boolean
}

/** densable Qg — identity */
export function defineDialogSpec<TPayload, TResult>(
  spec: DialogKindSpec<TPayload, TResult>,
): DialogKindSpec<TPayload, TResult> {
  return spec
}

export const IT2_SETUP_KIND = 'it2_setup' as const
export const COMPUTER_USE_APPROVAL_KIND = 'computer_use_approval' as const
export const COST_THRESHOLD_KIND = 'cost_threshold' as const
export const AUTO_MODE_SERVER_FALLBACK_KIND =
  'auto_mode_server_fallback' as const
export const RESUME_RETURN_KIND = 'resume_return' as const
export const IDE_ONBOARDING_KIND = 'ide_onboarding' as const
export const SANDBOX_NETWORK_ACCESS_KIND = 'sandbox_network_access' as const
export const AUTO_DEFAULT_NUDGE_KIND = 'auto_default_nudge' as const
export const MCP_URL_ELICITATION_KIND = 'mcp_url_elicitation' as const
/** densable W7 */
export const MCP_ELICITATION_KIND = 'mcp_elicitation' as const
/** densable wne */
export const MCP_ELICITATION_WAITING_KIND = 'mcp_elicitation_waiting' as const
export const REFUSAL_FALLBACK_PROMPT_KIND = 'refusal_fallback_prompt' as const
export const FABLE_OVERAGE_CONSENT_PROMPT_KIND =
  'fable_overage_consent_prompt' as const
export const GOAL_PROPOSAL_KIND = 'goal_proposal' as const
export const AUTO_MODE_SETUP_REVIEW_KIND = 'auto_mode_setup_review' as const
export const AUTO_MODE_FLAGGED_ALLOW_KIND = 'auto_mode_flagged_allow' as const
export const PEER_INBOUND_APPROVAL_KIND = 'peer_inbound_approval' as const
export const CHROME_INSTALL_SETUP_KIND = 'chrome_install_setup' as const
export const CHROME_INSTALL_UPSELL_KIND = 'chrome_install_upsell' as const

export const NON_PERMISSION_DIALOG_KINDS = [
  IT2_SETUP_KIND,
  COMPUTER_USE_APPROVAL_KIND,
  COST_THRESHOLD_KIND,
  AUTO_MODE_SERVER_FALLBACK_KIND,
  RESUME_RETURN_KIND,
  IDE_ONBOARDING_KIND,
  SANDBOX_NETWORK_ACCESS_KIND,
  AUTO_DEFAULT_NUDGE_KIND,
  MCP_URL_ELICITATION_KIND,
  MCP_ELICITATION_KIND,
  MCP_ELICITATION_WAITING_KIND,
  REFUSAL_FALLBACK_PROMPT_KIND,
  FABLE_OVERAGE_CONSENT_PROMPT_KIND,
  GOAL_PROPOSAL_KIND,
  AUTO_MODE_SETUP_REVIEW_KIND,
  AUTO_MODE_FLAGGED_ALLOW_KIND,
  PEER_INBOUND_APPROVAL_KIND,
  CHROME_INSTALL_SETUP_KIND,
  CHROME_INSTALL_UPSELL_KIND,
] as const

export type NonPermissionDialogKind =
  (typeof NON_PERMISSION_DIALOG_KINDS)[number]

const passthrough = () => z.record(z.string(), z.unknown())

/** densable DIi — payload/result iU(object); default {granted:[],denied:[],flags:uIe} */
export const computerUseApprovalSpec = defineDialogSpec({
  kind: COMPUTER_USE_APPROVAL_KIND,
  payload: passthrough,
  result: () => z.unknown(),
  default: { granted: [], denied: [], flags: DEFAULT_GRANT_FLAGS },
})

/** densable jOo */
export const chromeInstallSetupSpec = defineDialogSpec({
  kind: CHROME_INSTALL_SETUP_KIND,
  payload: () =>
    z.object({
      phase: z.enum([
        'waiting_install',
        'connecting',
        'stalled',
        'connected',
        'failed',
      ]),
      installPageOpened: z.boolean(),
    }),
  result: () => z.enum(['continue', 'keep_waiting', 'skip', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable zOo */
export const chromeInstallUpsellSpec = defineDialogSpec({
  kind: CHROME_INSTALL_UPSELL_KIND,
  payload: passthrough,
  result: () => z.enum(['install', 'not_now', 'dont_ask_again', 'cancelled']),
  default: 'cancelled' as const,
})

export function isNonPermissionDialogKind(
  kind: string | undefined,
): kind is NonPermissionDialogKind {
  return (
    kind !== undefined &&
    (NON_PERMISSION_DIALOG_KINDS as readonly string[]).includes(kind)
  )
}

/** densable i_y — soft kinds keep PromptInput (Wxt / Gxt / qSn / CHr). */
const SOFT_NMS_KINDS = new Set<string>([
  COST_THRESHOLD_KIND,
  RESUME_RETURN_KIND,
  AUTO_DEFAULT_NUDGE_KIND,
  IDE_ONBOARDING_KIND,
])

export function isSoftNmsDialogKind(kind: string | undefined): boolean {
  return kind !== undefined && SOFT_NMS_KINDS.has(kind)
}
