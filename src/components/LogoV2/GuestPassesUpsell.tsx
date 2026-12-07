import * as React from 'react';
import { useEffect, useState } from 'react';
import { Box, Text } from '@anthropic/ink';
import { logEvent } from '../../services/analytics/index.js';
import {
  checkCachedPassesEligibility,
  formatCreditAmount,
  getCachedReferrerReward,
  getCachedRemainingPasses,
  reconcilePassesLastSeenByOrg,
} from '../../services/api/referral.js';
import { getOauthAccountInfo } from '../../utils/auth.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { getBootstrapSession, RootSessionSlot } from '../../utils/sessionRoot.js';

const MAX_INLINE_TICKET_ICONS = 4;

export function shouldShowGuestPassesUpsell(): boolean {
  const { eligible, hasCache } = checkCachedPassesEligibility();
  // Only show if eligible and cache exists (don't block on fetch)
  if (!eligible || !hasCache) return false;
  // Official 2.1.336 (#183) `yT`: reconcile per-org passesLastSeenByOrg and
  // never show the upsell when 0 passes remain.
  const orgId = getOauthAccountInfo()?.organizationUuid;
  const before = getGlobalConfig();
  if (reconcilePassesLastSeenByOrg(before, orgId) !== before) {
    saveGlobalConfig(prev => reconcilePassesLastSeenByOrg(prev, orgId));
  }
  if (getCachedRemainingPasses() === 0) return false;

  const config = getGlobalConfig();
  if ((config.passesUpsellSeenCount ?? 0) >= 3) return false;
  if (config.hasVisitedPasses) return false;

  return true;
}

export function useShowGuestPassesUpsell(): boolean {
  const [show] = useState(() => shouldShowGuestPassesUpsell());
  return show;
}

const guestPassesNoticeBySession = new RootSessionSlot<{ countedThisSession: boolean }>(() => ({
  countedThisSession: false,
}));

export function incrementGuestPassesSeenCount(): void {
  let newCount = 0;
  saveGlobalConfig(prev => {
    newCount = (prev.passesUpsellSeenCount ?? 0) + 1;
    return {
      ...prev,
      passesUpsellSeenCount: newCount,
    };
  });
  logEvent('tengu_guest_passes_upsell_shown', {
    seen_count: newCount,
  });
}

// Condensed layout for mini welcome screen / StatusNotices announcement slot
export function GuestPassesUpsell(): React.ReactNode {
  const reward = getCachedReferrerReward();
  const remaining = getCachedRemainingPasses();
  const collapsed = remaining !== null && remaining > MAX_INLINE_TICKET_ICONS;
  const iconCount = remaining === null || collapsed ? 1 : Math.max(0, remaining);
  const label = remaining === null ? 'guest passes' : `${remaining} ${remaining === 1 ? 'guest pass' : 'guest passes'}`;
  return (
    <Text dimColor>
      {Array.from({ length: iconCount }, (_, idx) => (
        <React.Fragment key={idx}>
          <Text color="claude">[✻]</Text>{' '}
        </React.Fragment>
      ))}
      {collapsed && reward ? `${remaining} left ` : null}·{' '}
      {reward
        ? `Share Claude Code and earn ${formatCreditAmount(reward)} in usage credits · /passes`
        : `${label} at /passes`}
    </Text>
  );
}

export function GuestPassesNotice(): React.ReactNode {
  const [sessionState] = useState(() => guestPassesNoticeBySession.of(getBootstrapSession()));
  useEffect(() => {
    if (sessionState.countedThisSession) return;
    sessionState.countedThisSession = true;
    incrementGuestPassesSeenCount();
  }, [sessionState]);
  return (
    <Box>
      <GuestPassesUpsell />
    </Box>
  );
}
