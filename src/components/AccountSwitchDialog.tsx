import { Box, Dialog, type Root, Text } from '@anthropic/ink';
import React, { useEffect, useState } from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import { showSetupDialog } from '../interactiveHelpers.js';
import {
  ACCOUNT_MISMATCH_BLOCKED_NOTICE,
  CHANGE_LOGIN_LABEL,
  DONT_ASK_SAVE_ERROR,
  formatContinueAsLabel,
  formatDontAskAgainLabel,
  formatForkCopyGuidance,
  formatSessionOwnerDisplay,
  rememberApprovedAccountMove,
  type SessionOwnerInfo,
} from '../utils/accountSwitch.js';
import { Select } from './CustomSelect/index.js';

export type AccountSwitchChoice = 'continue' | 'dont-ask-again' | 'change-login' | 'exit';

export type AccountSwitchDialogProps = {
  sessionId: string;
  sessionOwner: SessionOwnerInfo;
  currentOwner: SessionOwnerInfo;
  onChoice: (choice: AccountSwitchChoice) => void;
};

/**
 * Official 2.1.339 (#2, #3): Interactive terminal prompt shown before a resumed
 * conversation continues on a different account, organization, or API key than
 * it started on.
 */
export function AccountSwitchDialog({
  sessionId,
  sessionOwner,
  currentOwner,
  onChoice,
}: AccountSwitchDialogProps): React.ReactNode {
  const [saveError, setSaveError] = useState<string | null>(null);
  const targetLabel = formatSessionOwnerDisplay(currentOwner);
  const originalLabel = formatSessionOwnerDisplay(sessionOwner);
  const forkGuidance = formatForkCopyGuidance(sessionId);

  useEffect(() => {
    logEvent('tengu_session_owner_ask_shown', {});
  }, []);

  function handleSelect(value: AccountSwitchChoice): void {
    if (value === 'dont-ask-again') {
      const saved = rememberApprovedAccountMove(sessionOwner, currentOwner);
      if (!saved.saved) {
        setSaveError(saved.error ?? DONT_ASK_SAVE_ERROR);
        return;
      }
      onChoice('dont-ask-again');
      return;
    }
    onChoice(value);
  }

  return (
    <Dialog title="This session belongs to another account" color="warning" onCancel={() => onChoice('exit')}>
      <Box flexDirection="column" gap={1}>
        <Text>{ACCOUNT_MISMATCH_BLOCKED_NOTICE}</Text>
        <Text dimColor>
          Started as: {originalLabel} · Current sign-in: {targetLabel}
        </Text>
        <Text dimColor>{forkGuidance}</Text>
        {saveError ? <Text color="error">{saveError}</Text> : null}
        <Select<AccountSwitchChoice>
          options={[
            { label: formatContinueAsLabel(targetLabel), value: 'continue' },
            { label: formatDontAskAgainLabel(targetLabel), value: 'dont-ask-again' },
            { label: CHANGE_LOGIN_LABEL, value: 'change-login' },
            { label: 'Exit', value: 'exit' },
          ]}
          onChange={handleSelect}
          onCancel={() => onChoice('exit')}
        />
      </Box>
    </Dialog>
  );
}

/**
 * Mount AccountSwitchDialog inside a setup dialog host and resolve the user's
 * selection.
 */
export async function promptAccountSwitchDialog(
  root: Root,
  props: Omit<AccountSwitchDialogProps, 'onChoice'>,
): Promise<AccountSwitchChoice> {
  return showSetupDialog<AccountSwitchChoice>(root, done => <AccountSwitchDialog {...props} onChoice={done} />);
}
