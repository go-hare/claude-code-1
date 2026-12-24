import * as React from 'react';
import { Box, Text } from '@anthropic/ink';
import { type NetworkHostPattern, shouldAllowManagedSandboxDomainsOnly } from 'src/utils/sandbox/sandbox-adapter.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js';
import { Select } from '../CustomSelect/select.js';
import { PermissionDialog } from './PermissionDialog.js';
import type { SandboxNetworkAccessResult } from '../../dialog/sandboxNetworkAccess.js';
import { useNotifyAfterTimeout } from '../../hooks/useNotifyAfterTimeout.js';

export type SandboxPermissionRequestProps = {
  hostPattern: NetworkHostPattern;
  onUserResponse: (response: SandboxNetworkAccessResult) => void;
};

export function SandboxPermissionRequest({
  hostPattern: { host },
  onUserResponse,
}: SandboxPermissionRequestProps): React.ReactNode {
  // densable m_ td("Claude needs your permission","permission_prompt")
  useNotifyAfterTimeout('Claude needs your permission', 'permission_prompt');

  // Official 2.1.353 (#215): prevent double-resolution crashes when clicking,
  // resizing, or switching to a background session while this prompt is open.
  const respondedRef = React.useRef(false);
  const respondOnce = React.useCallback(
    (response: SandboxNetworkAccessResult) => {
      if (respondedRef.current) return;
      respondedRef.current = true;
      try {
        onUserResponse(response);
      } catch {
        // Ignore teardown race during fullscreen resize/background switch
      }
    },
    [onUserResponse],
  );

  function onSelect(value: string) {
    // We may want to better unify this dialog with other permission dialogs
    // and use their logging, but this is slightly different and we don't have
    // the tool context here. For now, just use basic logging for basic data.
    if (process.env.USER_TYPE === 'ant') {
      logEvent('tengu_sandbox_network_dialog_result', {
        host: host as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        result: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
    }

    switch (value) {
      case 'yes':
        respondOnce({ allow: true, persistToSettings: false });
        break;
      case 'yes-dont-ask-again':
        respondOnce({ allow: true, persistToSettings: true });
        break;
      case 'no':
        respondOnce({ allow: false, persistToSettings: false });
        break;
    }
  }

  const managedDomainsOnly = shouldAllowManagedSandboxDomainsOnly();

  // Official 2.1.354 (#116): memoize options and expose full-width clickable
  // choices in fullscreen mode alongside keyboard shortcuts (1/2/3, Enter, Esc).
  const options = React.useMemo(
    () => [
      { label: 'Yes', value: 'yes' },
      ...(!managedDomainsOnly
        ? [
            {
              label: (
                <Text>
                  Yes, and don&apos;t ask again for <Text bold>{host}</Text>
                </Text>
              ),
              value: 'yes-dont-ask-again',
            },
          ]
        : []),
      {
        label: (
          <Text>
            No, and tell Claude what to do differently <Text bold>(esc)</Text>
          </Text>
        ),
        value: 'no',
      },
    ],
    [managedDomainsOnly, host],
  );

  const handleCancel = React.useCallback(() => {
    if (process.env.USER_TYPE === 'ant') {
      logEvent('tengu_sandbox_network_dialog_result', {
        host: host as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        result: 'cancel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
    }
    // densable FRr Esc → "cancelled" so K8c can take the bridge-race branch
    respondOnce('cancelled');
  }, [host, respondOnce]);

  return (
    <PermissionDialog title="Network request outside of sandbox">
      <Box flexDirection="column" flexShrink={0} paddingX={2} paddingY={1} width="100%">
        <Box>
          <Text dimColor>Host:</Text>
          <Text wrap="truncate-end"> {host}</Text>
        </Box>
        <Box marginTop={1}>
          <Text>Do you want to allow this connection?</Text>
        </Box>
        <Box width="100%">
          <Select
            options={options}
            declineValue="no"
            stopsAtLastRow
            hoverStyle="tint"
            onChange={onSelect}
            onCancel={handleCancel}
          />
        </Box>
      </Box>
    </PermissionDialog>
  );
}
