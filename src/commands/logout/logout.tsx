import * as React from 'react';
import { Ns, Text } from '@anthropic/ink';
import { formatRevokeUnconfirmedMessage } from '../../services/oauth/designOauthCore.js';
import { clearEnterpriseAdminConsoleIdpSessions } from '../../services/oauth/gatewayIdp.js';
import { clearHybridOrganizationLock } from '../../utils/auth/hybridOrgLock.js';
import { gracefulShutdown } from '../../utils/gracefulShutdown.js';
import {
  clearAuthRelatedCaches,
  performLogout,
  performLogoutWithDetails,
  type PerformLogoutOutcome,
} from '../../utils/logoutCore.js';
import { logOTelAuthEvent } from '../../utils/sessionSlots.js';

export { clearAuthRelatedCaches, performLogout, type PerformLogoutOutcome };

const LOGOUT_SUCCESS_MESSAGE = 'Successfully logged out from your Anthropic account.';

export type FleetHostLogoutBag = {
  exit: () => void;
  setError: (msg: string) => void;
  setInfo: (msg: string) => void;
};

/**
 * Official 2.1.323 `i9a` (#2206): `/logout` handler for background / fleet host
 * sessions — signs out every session on this computer, deletes stored MCP logins
 * and plugin secrets via `performLogout`, and ends the session via `exit()`.
 */
export async function fleetHostLogout({ exit, setError, setInfo }: FleetHostLogoutBag): Promise<void> {
  setInfo('Signing out…');
  logOTelAuthEvent({ action: 'logout', success: true, authMethod: 'oauth' });
  try {
    await performLogout({ clearOnboarding: true });
    exit();
  } catch (err) {
    setError(`Couldn't sign out — ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function call(): Promise<React.ReactNode> {
  logOTelAuthEvent({ action: 'logout', success: true, authMethod: 'oauth' });
  // Official 2.1.340 (#153 & #168): Clear Enterprise Admin Console 3P IdP
  // credentials and hybrid organization lock on /logout.
  clearEnterpriseAdminConsoleIdpSessions();
  clearHybridOrganizationLock();
  const { outcome, mcpWarning } = await performLogoutWithDetails({ clearOnboarding: true });
  const isAltScreen = Ns().get(process.stdout)?.isAltScreenActive === true;

  // Official 2.1.326 #238 & #67 + 2.1.347 #525/#582: surface revoke-unconfirmed
  // and unrevoked MCP login warnings, and pass `finalMessage` to gracefulShutdown.
  if (outcome === 'revoke_unconfirmed') {
    const unconfirmedBase = await formatRevokeUnconfirmedMessage();
    const unconfirmedMessage = mcpWarning ? `${unconfirmedBase}\n${mcpWarning}` : unconfirmedBase;
    setTimeout(() => {
      void gracefulShutdown(0, 'logout', { finalMessage: unconfirmedMessage });
    }, 200);
    return <Text>{isAltScreen ? '' : unconfirmedMessage}</Text>;
  }

  const finalMessage = mcpWarning ? `${LOGOUT_SUCCESS_MESSAGE}\n${mcpWarning}` : LOGOUT_SUCCESS_MESSAGE;
  setTimeout(() => {
    void gracefulShutdown(0, 'logout', isAltScreen || mcpWarning ? { finalMessage } : undefined);
  }, 200);

  return <Text>{isAltScreen && mcpWarning ? '' : finalMessage}</Text>;
}
