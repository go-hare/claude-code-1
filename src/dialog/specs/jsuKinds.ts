/**
 * densable jsu non-permission DialogKindSpec set (from SEA Qg kinds).
 * Renderers live in DialogHost; tip UI components where already present.
 *
 * Pure kind constants and utils-referenced specs live in
 * `src/utils/dialogJsuKinds.ts` and are re-exported below.
 */
import { z } from 'zod/v4'
import {
  AUTO_DEFAULT_NUDGE_KIND,
  AUTO_MODE_FLAGGED_ALLOW_KIND,
  AUTO_MODE_SERVER_FALLBACK_KIND,
  AUTO_MODE_SETUP_REVIEW_KIND,
  CHROME_INSTALL_SETUP_KIND,
  CHROME_INSTALL_UPSELL_KIND,
  COMPUTER_USE_APPROVAL_KIND,
  COST_THRESHOLD_KIND,
  chromeInstallSetupSpec,
  chromeInstallUpsellSpec,
  computerUseApprovalSpec,
  FABLE_OVERAGE_CONSENT_PROMPT_KIND,
  GOAL_PROPOSAL_KIND,
  IDE_ONBOARDING_KIND,
  IT2_SETUP_KIND,
  isNonPermissionDialogKind,
  isSoftNmsDialogKind,
  MCP_ELICITATION_KIND,
  MCP_ELICITATION_WAITING_KIND,
  MCP_URL_ELICITATION_KIND,
  NON_PERMISSION_DIALOG_KINDS,
  type NonPermissionDialogKind,
  PEER_INBOUND_APPROVAL_KIND,
  REFUSAL_FALLBACK_PROMPT_KIND,
  RESUME_RETURN_KIND,
  SANDBOX_NETWORK_ACCESS_KIND,
} from '../../utils/dialogJsuKinds.js'
import { defineDialogSpec } from '../requestDialog.js'

export {
  AUTO_DEFAULT_NUDGE_KIND,
  AUTO_MODE_FLAGGED_ALLOW_KIND,
  AUTO_MODE_SERVER_FALLBACK_KIND,
  AUTO_MODE_SETUP_REVIEW_KIND,
  CHROME_INSTALL_SETUP_KIND,
  CHROME_INSTALL_UPSELL_KIND,
  COMPUTER_USE_APPROVAL_KIND,
  COST_THRESHOLD_KIND,
  chromeInstallSetupSpec,
  chromeInstallUpsellSpec,
  computerUseApprovalSpec,
  FABLE_OVERAGE_CONSENT_PROMPT_KIND,
  GOAL_PROPOSAL_KIND,
  IDE_ONBOARDING_KIND,
  IT2_SETUP_KIND,
  isNonPermissionDialogKind,
  isSoftNmsDialogKind,
  MCP_ELICITATION_KIND,
  MCP_ELICITATION_WAITING_KIND,
  MCP_URL_ELICITATION_KIND,
  NON_PERMISSION_DIALOG_KINDS,
  type NonPermissionDialogKind,
  PEER_INBOUND_APPROVAL_KIND,
  REFUSAL_FALLBACK_PROMPT_KIND,
  RESUME_RETURN_KIND,
  SANDBOX_NETWORK_ACCESS_KIND,
}

const passthrough = () => z.record(z.string(), z.unknown())

/** densable _Bi — result Or(["installed","use-tmux","cancelled"]), default cancelled */
export const it2SetupSpec = defineDialogSpec({
  kind: IT2_SETUP_KIND,
  payload: () => z.object({ tmuxAvailable: z.boolean() }).passthrough(),
  result: () => z.enum(['installed', 'use-tmux', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable Wxt — Esc/dismiss is cancelled (oXg); Got it is acknowledged. */
export const costThresholdSpec = defineDialogSpec({
  kind: COST_THRESHOLD_KIND,
  payload: passthrough,
  result: () => z.union([z.literal('acknowledged'), z.literal('cancelled')]),
  default: 'cancelled' as const,
})

/** densable auto-mode classifier billing notice (fme / H5t). */
export const autoModeServerFallbackSpec = defineDialogSpec({
  kind: AUTO_MODE_SERVER_FALLBACK_KIND,
  payload: () =>
    z
      .object({
        gatewayHost: z.string().optional(),
        title: z.string(),
        paragraphs: z.array(z.string()),
        helpUrl: z.string(),
      })
      .passthrough(),
  result: () => z.enum(['continue', 'interrupt', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable Gxt */
export const resumeReturnSpec = defineDialogSpec({
  kind: RESUME_RETURN_KIND,
  payload: () =>
    z
      .object({
        sessionAgeMinutes: z.number().optional(),
        estimatedTokens: z.number().optional(),
      })
      .passthrough(),
  result: () =>
    z.enum(['compact', 'continue', 'dismiss', 'never', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable CHr */
export const ideOnboardingSpec = defineDialogSpec({
  kind: IDE_ONBOARDING_KIND,
  payload: () =>
    z.object({ installationStatus: z.unknown().optional() }).passthrough(),
  result: () => z.literal('dismissed'),
  default: 'dismissed' as const,
})

/** densable FRr */
export const sandboxNetworkAccessSpec = defineDialogSpec({
  kind: SANDBOX_NETWORK_ACCESS_KIND,
  payload: () =>
    z.object({ host: z.string(), port: z.unknown().optional() }).passthrough(),
  result: () =>
    z.union([
      z.object({
        allow: z.boolean(),
        persistToSettings: z.boolean(),
        persistRow: z.unknown().optional(),
      }),
      z.literal('cancelled'),
    ]),
  default: 'cancelled' as const,
})

/** densable qSn — Esc/dismiss is cancelled; lHr treats it as decline + latch. */
export const autoDefaultNudgeSpec = defineDialogSpec({
  kind: AUTO_DEFAULT_NUDGE_KIND,
  payload: () =>
    z.object({ currentMode: z.unknown().optional() }).passthrough(),
  result: () => z.enum(['accepted', 'declined', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable Gbt / $7 */
export const mcpUrlElicitationSpec = defineDialogSpec({
  kind: MCP_URL_ELICITATION_KIND,
  payload: passthrough,
  result: () => z.unknown(),
  default: { action: 'cancel' as const },
})

/** densable W7 — elicitation/create Host (form + url). */
export const mcpElicitationSpec = defineDialogSpec({
  kind: MCP_ELICITATION_KIND,
  payload: passthrough,
  result: () => z.unknown(),
  default: { action: 'cancel' as const },
  holdsTop: true,
})

/** densable wne — URL waiting after W7 accept. */
export const mcpElicitationWaitingSpec = defineDialogSpec({
  kind: MCP_ELICITATION_WAITING_KIND,
  payload: passthrough,
  result: () => z.enum(['dismiss', 'retry', 'cancel', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable $ne */
export const refusalFallbackPromptSpec = defineDialogSpec({
  kind: REFUSAL_FALLBACK_PROMPT_KIND,
  payload: passthrough,
  result: () => z.enum(['retry_fallback', 'edit_prompt', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable tbt */
export const fableOverageConsentPromptSpec = defineDialogSpec({
  kind: FABLE_OVERAGE_CONSENT_PROMPT_KIND,
  payload: passthrough,
  result: () => z.enum(['consent', 'switch_default', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable Dot — result {approved, explicit?}, default {approved:false} */
export const goalProposalSpec = defineDialogSpec({
  kind: GOAL_PROPOSAL_KIND,
  payload: () => z.object({ condition: z.string() }).passthrough(),
  result: () =>
    z.object({
      approved: z.boolean(),
      explicit: z.boolean().optional(),
    }),
  default: { approved: false },
})

/** densable AEo — result Or(["accept","decline","cancelled"]), default cancelled */
export const autoModeSetupReviewSpec = defineDialogSpec({
  kind: AUTO_MODE_SETUP_REVIEW_KIND,
  payload: passthrough,
  result: () => z.enum(['accept', 'decline', 'cancelled']),
  default: 'cancelled' as const,
})

/** densable TEo — result Es([{toRemove:string[]}, "cancelled"]), default cancelled */
export const autoModeFlaggedAllowSpec = defineDialogSpec({
  kind: AUTO_MODE_FLAGGED_ALLOW_KIND,
  payload: () =>
    z.object({ flagged: z.array(z.string()), runId: z.string() }).passthrough(),
  result: () =>
    z.union([
      z.object({ toRemove: z.array(z.string()) }),
      z.literal('cancelled'),
    ]),
  default: 'cancelled' as const,
})

/** densable UOo / 2.1.332 #3 */
export const peerInboundApprovalSpec = defineDialogSpec({
  kind: PEER_INBOUND_APPROVAL_KIND,
  payload: () =>
    z.object({ holdCause: z.unknown(), preview: z.string() }).passthrough(),
  result: () =>
    z.object({
      behavior: z.enum(['approve', 'deny', 'cancelled']),
      always: z.enum(['session', 'computer']).optional(),
    }),
  default: { behavior: 'cancelled' as const },
})
