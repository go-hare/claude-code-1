/**
 * densable 2.1.224 #5 + 2.1.332 #3 — gGn / aUl peer_inbound_approval dialog.
 *
 * SEA: title "Held message from another session", Select approve|deny|always-deliver,
 * neh holdCause body, preview «…», eHe Always deliver confirmation step.
 * Host: peerInboundApprovalQueue (queueBehind) → REPL modal / bottom slot.
 */
import { Box, Dialog, Text } from '@anthropic/ink';
import React, { useMemo, useState } from 'react';
import type { AlwaysDeliverScope, PeerInboundHoldCause, PermissionModeClass } from '../utils/crossSessionInbound.js';
import {
  formatAlwaysDeliverRiskCopy,
  peerInboundDialogCauseMessage,
  UNIDENTIFIED_PEER_SESSION,
} from '../utils/peerInboundHoldUi.js';
import { Select } from './CustomSelect/index.js';

export type PeerInboundAlwaysDeliverTarget = 'session' | 'computer';

export type PeerInboundApprovalBehavior = 'approve' | 'deny' | 'cancelled';

export type PeerInboundApprovalResult =
  | PeerInboundApprovalBehavior
  | {
      behavior: PeerInboundApprovalBehavior;
      always?: PeerInboundAlwaysDeliverTarget;
    };

export type PeerInboundAlwaysDeliverConfig = {
  scope: AlwaysDeliverScope;
  sessionClass: PermissionModeClass;
};

export type PeerInboundApprovalPayload = {
  fromAddress?: string;
  claimedName?: string;
  verifiedPeerPid?: number;
  holdCause: PeerInboundHoldCause;
  preview: string;
  settingInConfig?: boolean;
  always?: PeerInboundAlwaysDeliverConfig;
};

export type PeerInboundApprovalDialogProps = {
  payload: PeerInboundApprovalPayload;
  onAnswer: (result: PeerInboundApprovalResult) => void;
};

const ALWAYS_SCOPE_LABELS: Record<PeerInboundAlwaysDeliverTarget, string> = {
  session: 'for this session',
  computer: 'in every session on this computer',
};

const BASE_OPTIONS = [
  {
    value: 'approve' as const,
    label: 'Deliver this message to Claude',
  },
  {
    value: 'deny' as const,
    label: 'Deny — drop it and tell the sender it was declined',
  },
];

export function buildPeerInboundApprovalOptions(payload: {
  always?: PeerInboundAlwaysDeliverConfig;
  settingInConfig?: boolean;
}): Array<{ value: 'approve' | 'deny' | 'session' | 'computer'; label: string }> {
  if (!payload.always) return BASE_OPTIONS;
  const options: Array<{ value: 'approve' | 'deny' | 'session' | 'computer'; label: string }> = [
    ...BASE_OPTIONS,
    {
      value: 'session',
      label: 'Always deliver in this session ›',
    },
  ];
  if (payload.settingInConfig) {
    options.push({
      value: 'computer',
      label: 'Always deliver in every session on this computer ›',
    });
  }
  return options;
}

export function PeerInboundApprovalDialog({ payload, onAnswer }: PeerInboundApprovalDialogProps): React.ReactNode {
  const [confirmScope, setConfirmScope] = useState<PeerInboundAlwaysDeliverTarget | undefined>(undefined);
  const from = payload.fromAddress ?? UNIDENTIFIED_PEER_SESSION;
  const pidBit = payload.verifiedPeerPid !== undefined ? ` [verified pid ${payload.verifiedPeerPid}]` : '';
  const nameBit = payload.claimedName ? ` (peer claims name: ${payload.claimedName})` : '';
  const senderLabel = `${from}${pidBit}${nameBit}`;
  const causeText = useMemo(() => peerInboundDialogCauseMessage(payload.holdCause), [payload.holdCause]);
  const options = useMemo(
    () => buildPeerInboundApprovalOptions({ always: payload.always, settingInConfig: payload.settingInConfig }),
    [payload.always, payload.settingInConfig],
  );

  if (confirmScope !== undefined && payload.always !== undefined) {
    const isComputer = confirmScope === 'computer';
    const title = isComputer ? 'Always deliver in every session on this computer?' : 'Always deliver held messages?';
    const riskCopy = isComputer
      ? 'Messages from any sender, on any computer or in the cloud, will reach Claude without your review, now and in new sessions. That includes sessions that run commands without asking.'
      : `Messages will ${formatAlwaysDeliverRiskCopy(payload.always.sessionClass)}`;
    const confirmLabel = `Yes, ${ALWAYS_SCOPE_LABELS[confirmScope]}, from ${
      confirmScope === 'session' && payload.always.scope === 'mine'
        ? 'any program running as you on this computer'
        : 'any sender'
    }`;

    return (
      <Dialog color="warning" title={title} onCancel={() => setConfirmScope(undefined)}>
        <Box flexDirection="column" marginTop={1} paddingX={1} gap={1}>
          <Text>
            This message is from {senderLabel}.
            {isComputer ? ' Yes also delivers messages held in your other open sessions.' : ''}
          </Text>
          <Text>{riskCopy} A session that has read something malicious could pass instructions on.</Text>
          <Text>You can turn it off in /config.</Text>
          <Select
            options={[
              { value: 'back' as const, label: 'Go back' },
              { value: confirmScope, label: confirmLabel },
            ]}
            defaultFocusValue="back"
            onChange={value => {
              if (value === 'session' || value === 'computer') {
                onAnswer({ behavior: 'approve', always: value });
              } else {
                setConfirmScope(undefined);
              }
            }}
            onCancel={() => setConfirmScope(undefined)}
          />
        </Box>
      </Dialog>
    );
  }

  return (
    <Dialog color="warning" title="Held message from another session" onCancel={() => onAnswer('cancelled')}>
      <Box flexDirection="column" marginTop={1} paddingX={1}>
        <Text>Another Claude session sent a message: from {senderLabel}</Text>
        <Box marginTop={1}>
          <Text color="inactive">{causeText}</Text>
        </Box>
        {payload.preview !== '' ? (
          <Box marginTop={1} flexDirection="column">
            <Text color="inactive">Message body (this is what will be delivered):</Text>
            <Text>«{payload.preview}»</Text>
          </Box>
        ) : null}
        <Box marginTop={1}>
          <Select
            options={options}
            onChange={value => {
              if (value === 'session' || value === 'computer') {
                setConfirmScope(value);
              } else if (value === 'approve' || value === 'deny') {
                onAnswer(value);
              } else {
                onAnswer('cancelled');
              }
            }}
            onCancel={() => onAnswer('cancelled')}
          />
        </Box>
      </Box>
    </Dialog>
  );
}
