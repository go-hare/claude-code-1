import React from 'react';
import { Box, Dialog, KeyboardShortcutHint, Text } from '@anthropic/ink';
import type { Theme } from '../../utils/theme.js';

export type AutofixPhase =
  | 'detecting'
  | 'checking_eligibility'
  | 'acquiring_lock'
  | 'launching'
  | 'registered'
  | 'done'
  | 'error';

interface AutofixProgressProps {
  phase: AutofixPhase;
  target: string;
  sessionUrl?: string;
  errorMessage?: string;
  /** Official 2.1.327 (#447): Esc immediately dismisses the dialog and stops any started session asynchronously. */
  onCancel?: () => void;
}

/**
 * Official 2.1.327 (#447) + 2.1.333 (#276) `ne`/`$e`: cancellation message shown
 * immediately when Esc closes `/autofix-pr`. Before spawning begins, says only
 * "Autofix PR cancelled"; once launching may have started a cloud session,
 * explains that Claude Code will stop it if one started, or report here if it can't.
 */
export function formatAutofixCancelMessage(phase: AutofixPhase | 'checking' | 'spawning' | 'subscribing'): string {
  if (phase === 'detecting' || phase === 'checking' || phase === 'checking_eligibility') {
    return 'Autofix PR cancelled';
  }
  return 'Autofix PR cancelled. Claude Code will stop the cloud session if one started, or say so here if it can\u2019t.';
}

/**
 * Official 2.1.327 (#447) + 2.1.333 (#276) `le`: message reported afterwards if
 * stopping a started cloud session failed — directs the user to archive it.
 */
export function formatAutofixStopFailedMessage(sessionUrl: string): string {
  return `Claude Code couldn\u2019t stop the cloud autofix session it started, which may still work on the PR. To stop it, archive it: ${sessionUrl}`;
}

/**
 * Official 2.1.333 (#276): message reported when Esc cancelled `/autofix-pr`
 * after the session creation request had already been sent and no session ID
 * came back, so a cloud session may have started anyway.
 */
export function formatAutofixMaybeStartedMessage(target: string, claudeAiOrigin = 'https://claude.ai'): string {
  const origin = claudeAiOrigin.replace(/\/$/, '');
  return `The cloud session may have started even though /autofix-pr was cancelled, and it may work on ${target}. Check ${origin}/code. If it\u2019s there, archive it.`;
}

const PHASE_LABELS: Record<AutofixPhase, string> = {
  detecting: 'Detecting repository...',
  checking_eligibility: 'Checking remote agent eligibility...',
  acquiring_lock: 'Acquiring monitor lock...',
  launching: 'Launching remote session...',
  registered: 'Session registered',
  done: 'Autofix launched',
  error: 'Error',
};

const PHASE_ORDER: AutofixPhase[] = [
  'detecting',
  'checking_eligibility',
  'acquiring_lock',
  'launching',
  'registered',
  'done',
];

function phaseIndex(phase: AutofixPhase): number {
  return PHASE_ORDER.indexOf(phase);
}

/**
 * Inline progress component for /autofix-pr.
 * Rendered by the REPL alongside the onDone text message.
 */
export function AutofixProgress({
  phase,
  target,
  sessionUrl,
  errorMessage,
  onCancel,
}: AutofixProgressProps): React.ReactElement {
  const currentIdx = phaseIndex(phase);
  const isError = phase === 'error';

  const body = (
    <Box flexDirection="column" marginTop={onCancel ? 0 : 1} marginBottom={onCancel ? 0 : 1}>
      <Box>
        <Text bold>Autofix PR </Text>
        <Text color={'claude' as keyof Theme}>{target}</Text>
      </Box>
      {PHASE_ORDER.map((p, i) => {
        const isDone = currentIdx > i;
        const isActive = currentIdx === i && !isError;
        const symbol = isDone ? '✓' : isActive ? '→' : '·';
        const color: keyof Theme = isDone ? 'success' : isActive ? 'warning' : 'subtle';
        return (
          <Box key={p} marginLeft={2}>
            <Text color={color}>
              {symbol} {PHASE_LABELS[p]}
            </Text>
          </Box>
        );
      })}
      {isError && errorMessage && (
        <Box marginLeft={2} marginTop={1}>
          <Text color={'error' as keyof Theme}>✗ {errorMessage}</Text>
        </Box>
      )}
      {sessionUrl && (
        <Box marginTop={1} marginLeft={2}>
          <Text color={'subtle' as keyof Theme}>Track: </Text>
          <Text color={'claude' as keyof Theme}>{sessionUrl}</Text>
        </Box>
      )}
    </Box>
  );

  if (onCancel) {
    return (
      <Dialog
        title="Autofix PR"
        onCancel={onCancel}
        inputGuide={<KeyboardShortcutHint shortcut="esc" action="cancel" />}
      >
        {body}
      </Dialog>
    );
  }

  return body;
}
