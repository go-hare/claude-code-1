/**
 * Official 2.1.347–2.1.353 (#410, #149, #246, #514, #236, #490):
 * Post-turn card shown when Claude finishes a turn after:
 *  - the sandbox blocked a network site (`kind: 'sandbox_site'`), or
 *  - auto mode blocked an action with an explicit reason (`kind: 'auto_mode_action'`).
 *
 * Keyboard shortcuts:
 *  - `ctrl+x o` (`permissionPrompt:allowBlockedOnce`):
 *      - sandbox site: allow for this session & retry
 *      - auto mode block: allow once & retry
 *  - `ctrl+x y` (`permissionPrompt:allowBlockedAlways`):
 *      - sandbox site: always allow (persist rule, unless managedDomainsOnly) & retry
 *      - auto mode block: allow for this session (pipes/`&&`, #490) or always allow & retry
 *  - `ctrl+x d` (`permissionPrompt:denyBlocked`, #149):
 *      - deny the blocked site or command and move on to the next queued prompt
 */

import * as React from 'react';
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { Box, Text } from '@anthropic/ink';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { WEB_FETCH_TOOL_NAME } from '../../tools/WebFetchTool/prompt.js';
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js';
import { logEvent } from '../../services/analytics/index.js';
import {
  type BlockedActionDecision,
  type BlockedActionOffer,
  type BlockedAutoModeOffer,
  type BlockedSandboxSiteOffer,
  formatSandboxBlockedInlinePrompt,
  getBlockedActionOfferQueue,
  resolveCurrentBlockedActionOffer,
  subscribeBlockedActionOffers,
} from '../../utils/permissions/blockedActionOffer.js';
import type { PermissionUpdate } from '../../utils/permissions/PermissionUpdateSchema.js';
import { normalizeSandboxSessionHost, SandboxManager } from '../../utils/sandbox/sandbox-adapter.js';

export type PostTurnBlockedActionCardProps = {
  /** Only active and visible once Claude has stopped (after the turn). */
  isActive: boolean;
  /** Apply & optionally persist a permission update (session or localSettings). */
  onApplyPermissionUpdate: (update: PermissionUpdate, persist: boolean) => void;
  /** Submit a follow-up retry prompt to Claude after the user allows the blocked action. */
  onRetryWithPrompt: (promptText: string) => void;
};

/**
 * Pure helper computing the `PermissionUpdate` + sandbox action for an approved
 * post-turn blocked offer. Exported for unit testing (#410, #247, #514, #490).
 */
export function buildPostTurnBlockedApprovalEffect(
  offer: BlockedActionOffer,
  decision: Exclude<BlockedActionDecision, 'deny'>,
): {
  sandboxSessionHost?: string;
  permissionUpdate?: PermissionUpdate;
  persistToSettings: boolean;
  refreshSandboxConfig: boolean;
} {
  if (offer.kind === 'sandbox_site') {
    if (decision === 'always' && !offer.managedDomainsOnly) {
      // Official 2.1.353 (#247): persist WebFetch(domain:...) allow rule and
      // refresh sandbox config without pinning into sessionAllowedHosts so
      // deleting the rule in `/permissions` ends access immediately.
      return {
        permissionUpdate: {
          type: 'addRules',
          rules: [
            {
              toolName: WEB_FETCH_TOOL_NAME,
              ruleContent: `domain:${normalizeSandboxSessionHost(offer.host)}`,
            },
          ],
          behavior: 'allow',
          destination: 'localSettings',
        },
        persistToSettings: true,
        refreshSandboxConfig: true,
      };
    }
    return {
      sandboxSessionHost: offer.host,
      persistToSettings: false,
      refreshSandboxConfig: false,
    };
  }

  // Auto mode blocked action
  if (decision === 'once') {
    return {
      persistToSettings: false,
      refreshSandboxConfig: false,
    };
  }
  const ruleContent = offer.command?.trim();
  if (!ruleContent) {
    return {
      persistToSettings: false,
      refreshSandboxConfig: false,
    };
  }
  // Strictly honor `offer.canAlwaysAllow` and `offer.canAllowForSession` (#514/#490):
  // never persist to localSettings when `canAlwaysAllow` is false or command is compound.
  let destination: 'localSettings' | 'session' | null = null;
  if (decision === 'always') {
    if (offer.canAlwaysAllow && !offer.isCompoundWithPipeOrAnd) {
      destination = 'localSettings';
    } else if (offer.canAllowForSession) {
      destination = 'session';
    }
  } else if (decision === 'session' && offer.canAllowForSession) {
    destination = 'session';
  }
  if (destination === null) {
    return {
      persistToSettings: false,
      refreshSandboxConfig: false,
    };
  }
  return {
    permissionUpdate: {
      type: 'addRules',
      rules: [
        {
          toolName: offer.toolName || BASH_TOOL_NAME,
          ruleContent,
        },
      ],
      behavior: 'allow',
      destination,
    },
    persistToSettings: destination === 'localSettings',
    refreshSandboxConfig: false,
  };
}

/**
 * Pure helper formatting the display lines for an auto-mode blocked card
 * (#514, #236, #490, #149). Exported for unit testing.
 */
export function formatAutoModeBlockedCardLines(offer: BlockedAutoModeOffer): {
  title: string;
  descriptionLine?: string;
  commandLine?: string;
  reasonLine: string;
  shortcutLine: string;
} {
  const allowYLabel = offer.isCompoundWithPipeOrAnd
    ? offer.canAllowForSession
      ? 'ctrl+x y allow for this session'
      : null
    : offer.canAlwaysAllow
      ? 'ctrl+x y always allow'
      : offer.canAllowForSession
        ? 'ctrl+x y allow for this session'
        : null;
  const shortcutParts = [...(allowYLabel ? [allowYLabel] : []), 'ctrl+x o allow once', 'ctrl+x d deny'];
  return {
    title: 'Blocked by auto mode: Run anyway?',
    descriptionLine: offer.description,
    commandLine: offer.command,
    reasonLine: `Auto mode blocked it: ${offer.reason}`,
    shortcutLine: shortcutParts.join(' · '),
  };
}

/**
 * Official 2.1.353 (#215): Sanitize dynamic text rendered inside the blocked
 * action card (host, command, description, reason) so control characters,
 * ANSI sequences, or embedded newlines cannot corrupt fullscreen Ink layout
 * during clicks, window resizes, or background-session switches.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences
const ANSI_CSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1 control characters
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/g;

export function sanitizeSandboxPromptText(text: string | undefined, maxLen = 240): string {
  if (!text) return '';
  const cleaned = text.replace(ANSI_CSI_RE, '').replace(CONTROL_CHARS_RE, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function SandboxSiteCardBody({
  offer,
  queueLength,
}: {
  offer: BlockedSandboxSiteOffer;
  queueLength: number;
}): React.ReactNode {
  const safeHost = sanitizeSandboxPromptText(offer.host, 120);
  const { lines } = formatSandboxBlockedInlinePrompt({
    host: safeHost,
    managedDomainsOnly: offer.managedDomainsOnly,
  });
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text color="warning" wrap="truncate-end">
        {lines[0]}
        {queueLength > 1 ? ` (1 of ${queueLength})` : ''}
      </Text>
      {lines[1] ? (
        <Text dimColor wrap="truncate-end">
          {lines[1]}
        </Text>
      ) : null}
    </Box>
  );
}

function AutoModeBlockedCardBody({
  offer,
  queueLength,
}: {
  offer: BlockedAutoModeOffer;
  queueLength: number;
}): React.ReactNode {
  const formatted = formatAutoModeBlockedCardLines({
    ...offer,
    command: sanitizeSandboxPromptText(offer.command),
    description: sanitizeSandboxPromptText(offer.description),
    reason: sanitizeSandboxPromptText(offer.reason),
  });
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text color="warning" bold wrap="truncate-end">
        {formatted.title}
        {queueLength > 1 ? ` (1 of ${queueLength})` : ''}
      </Text>
      {formatted.descriptionLine ? <Text wrap="truncate-end">{formatted.descriptionLine}</Text> : null}
      {formatted.commandLine ? (
        <Text dimColor wrap="truncate-end">
          {formatted.commandLine}
        </Text>
      ) : null}
      <Text dimColor wrap="truncate-end">
        {formatted.reasonLine}
      </Text>
      <Text dimColor wrap="truncate-end">
        {formatted.shortcutLine}
      </Text>
    </Box>
  );
}

export function PostTurnBlockedActionCard({
  isActive,
  onApplyPermissionUpdate,
  onRetryWithPrompt,
}: PostTurnBlockedActionCardProps): React.ReactNode {
  const queue = useSyncExternalStore(
    subscribeBlockedActionOffers,
    getBlockedActionOfferQueue,
    getBlockedActionOfferQueue,
  );
  const currentOffer = queue[0] ?? null;
  const active = isActive && currentOffer !== null;
  const activeRef = useRef(active);
  activeRef.current = active;
  const settlingRef = useRef(false);

  const handleDecision = useCallback(
    (decision: BlockedActionDecision) => {
      // Official 2.1.353 (#215): guard against stale key/click dispatch during
      // fullscreen resize or while opening/switching to a background session.
      if (!activeRef.current || settlingRef.current) return;
      settlingRef.current = true;
      try {
        const resolution = resolveCurrentBlockedActionOffer(decision);
        if (!resolution) return;
        if (resolution.offer.kind === 'auto_mode_action') {
          logEvent('tengu_auto_mode_block_answered', {});
        }
        if (resolution.decision === 'deny') {
          // Official 2.1.353 (#149): deny moves straight to the next queued prompt without retrying.
          return;
        }
        const effect = buildPostTurnBlockedApprovalEffect(resolution.offer, resolution.decision);
        if (effect.permissionUpdate) {
          onApplyPermissionUpdate(effect.permissionUpdate, effect.persistToSettings);
        }
        if (effect.sandboxSessionHost) {
          SandboxManager.addSessionAllowedHost(effect.sandboxSessionHost);
        } else if (effect.refreshSandboxConfig) {
          SandboxManager.refreshConfig();
        }
        if (resolution.retryMessage) {
          onRetryWithPrompt(resolution.retryMessage);
        }
      } catch {
        // Never crash fullscreen UI if callbacks race with teardown/background switch.
      } finally {
        settlingRef.current = false;
      }
    },
    [onApplyPermissionUpdate, onRetryWithPrompt],
  );

  const allowYDecision: 'always' | 'session' | null = (() => {
    if (!currentOffer) return null;
    if (currentOffer.kind === 'sandbox_site') {
      return currentOffer.managedDomainsOnly ? null : 'always';
    }
    if (currentOffer.isCompoundWithPipeOrAnd) {
      return currentOffer.canAllowForSession ? 'session' : null;
    }
    if (currentOffer.canAlwaysAllow) return 'always';
    if (currentOffer.canAllowForSession) return 'session';
    return null;
  })();

  useKeybinding('permissionPrompt:allowBlockedOnce', () => handleDecision('once'), {
    context: 'Chat',
    isActive: active,
  });
  useKeybinding(
    'permissionPrompt:allowBlockedAlways',
    () => {
      if (allowYDecision !== null) {
        handleDecision(allowYDecision);
      }
    },
    {
      context: 'Chat',
      isActive: active && allowYDecision !== null,
    },
  );
  useKeybinding('permissionPrompt:denyBlocked', () => handleDecision('deny'), { context: 'Chat', isActive: active });

  if (!active || !currentOffer) {
    return null;
  }

  return (
    <Box flexDirection="column" flexShrink={0} borderStyle="round" borderDimColor marginBottom={1}>
      {currentOffer.kind === 'sandbox_site' ? (
        <SandboxSiteCardBody offer={currentOffer} queueLength={queue.length} />
      ) : (
        <AutoModeBlockedCardBody offer={currentOffer} queueLength={queue.length} />
      )}
    </Box>
  );
}
