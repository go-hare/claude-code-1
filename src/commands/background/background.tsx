import React, { useEffect, useRef, useState } from 'react';
import { Box, Text } from '@anthropic/ink';
import { Select } from '../../components/CustomSelect/select.js';
import { isLocalShellTask, type LocalShellTaskState } from '../../tasks/LocalShellTask/guards.js';
import { shouldUseSandbox } from '../../tools/BashTool/shouldUseSandbox.js';
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js';
import { getMainLoopBusy, getOriginalCwd, getSessionId, isSessionPersistenceDisabled } from '../../bootstrap/state.js';
import {
  buildExplicitLastPromptEntry,
  sliceParentMessagesBeforeBackground,
  snapshotParentTranscript,
} from '../../daemon/snapshotParentTranscript.js';
import { type BackgroundSeed, deriveBackgroundSeed, formatBgHints } from '../../utils/bgSessionHelpers.js';
import { settleBackgroundSeedName } from '../../utils/bgJobNameSettle.js';
import { BackgroundAndExit, runExitBackgroundHandoff } from '../../components/BackgroundAndExit.js';
import { requestBgDetach } from '../../daemon/rendezvousServer.js';
import { logEvent } from '../../services/analytics/index.js';
import type { LocalJSXCommandContext, LocalJSXCommandOnDone } from '../../types/command.js';
import { getOauthAccountInfo } from '../../utils/auth.js';
import { formatSessionFrameLiveCopy } from '../../utils/bgCheckpoint.js';
import { isBgSession } from '../../utils/concurrentSessions.js';
import { gracefulShutdown } from '../../utils/gracefulShutdown.js';

/**
 * Official 2.1.335 (#60, `chunk-vjd1vqsz.js`):
 * Find the last message UUID strictly before any trailing `/background` slash
 * command row and slice the parent conversation so `/background` does not
 * leave its own command in the forked background session.
 */
export function sliceMessagesExcludingBackgroundCommand<
  T extends { uuid?: string; type?: string; message?: { content?: unknown } },
>(messages: readonly T[]): { messages: T[]; leafUuid: string | undefined } {
  let lastNonBgIdx = messages.length - 1;
  while (lastNonBgIdx >= 0) {
    const m = messages[lastNonBgIdx];
    const content = m?.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map(b =>
                typeof b === 'object' && b !== null && 'text' in b && typeof (b as { text?: unknown }).text === 'string'
                  ? (b as { text: string }).text
                  : '',
              )
              .join('')
          : '';
    if (
      text.includes('<command-name>/background</command-name>') ||
      text.trim() === '/background' ||
      text.trim().startsWith('/background ')
    ) {
      lastNonBgIdx -= 1;
      continue;
    }
    break;
  }
  const leafUuid = lastNonBgIdx >= 0 ? messages[lastNonBgIdx]?.uuid : undefined;
  const sliced =
    leafUuid !== undefined
      ? sliceParentMessagesBeforeBackground(messages, leafUuid)
      : lastNonBgIdx >= 0
        ? messages.slice(0, lastNonBgIdx + 1)
        : [];
  return { messages: sliced, leafUuid };
}

/**
 * Official 2.1.337 (#393, `chunk-16y0z3na.js@36137`):
 * Refuse `/background` when shell `CLAUDE_CODE_OAUTH_TOKEN` belongs to an org
 * that differs from the saved `/login` account organization.
 */
export function checkBackgroundOAuthOrgConflict(
  sessionId: string,
  opts?: {
    envOAuthToken?: string;
    envTokenOrgUuid?: string;
    envTokenAccountUuid?: string;
    savedLoginOrgUuid?: string;
    savedLoginAccountUuid?: string;
  },
): string | null {
  const envToken = opts?.envOAuthToken ?? process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!envToken) return null;
  const savedInfo = getOauthAccountInfo();
  const savedOrg = opts?.savedLoginOrgUuid ?? savedInfo?.organizationUuid;
  const savedAccount = opts?.savedLoginAccountUuid ?? savedInfo?.accountUuid;
  const envOrg =
    opts?.envTokenOrgUuid ??
    process.env.CLAUDE_CODE_ORGANIZATION_UUID ??
    process.env.CLAUDE_CODE_OAUTH_TOKEN_ORG_UUID ??
    extractOrgUuidFromJwt(envToken);
  const envAccount = opts?.envTokenAccountUuid ?? process.env.CLAUDE_CODE_ACCOUNT_UUID;

  const orgMatches =
    Boolean(savedOrg) && Boolean(envOrg) && savedOrg!.trim().toLowerCase() === envOrg!.trim().toLowerCase();
  const accountMismatch =
    Boolean(envAccount) &&
    Boolean(savedAccount) &&
    envAccount!.trim().toLowerCase() !== savedAccount!.trim().toLowerCase();

  if (orgMatches && !accountMismatch) {
    return null;
  }
  return (
    `Error: Session ${sessionId} belongs to an account and organization that Claude Code isn't signed in to with /login here.\n` +
    `To move it, start Claude Code without another sign-in (such as CLAUDE_CODE_OAUTH_TOKEN or a Console profile), sign in to that one with /login, then try again.`
  );
}

function extractOrgUuidFromJwt(token: string): string | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      org_uuid?: unknown;
      organization_uuid?: unknown;
    };
    if (typeof payload.org_uuid === 'string') return payload.org_uuid;
    if (typeof payload.organization_uuid === 'string') return payload.organization_uuid;
  } catch {
    // Non-JWT OAuth token
  }
  return undefined;
}

export { buildExplicitLastPromptEntry, snapshotParentTranscript };

/**
 * Official 2.1.353 (#248): Identify running sandboxed commands that rely on
 * this foreground process's sandbox network proxy and would lose their network
 * access if `/background` exits the foreground CLI.
 */
export function findRunningSandboxedTasksLosingNetwork(
  tasks: Record<string, unknown> | null | undefined,
  sandboxEnabled: boolean = SandboxManager.isSandboxingEnabled(),
): LocalShellTaskState[] {
  if (!sandboxEnabled || !tasks) return [];
  const affected: LocalShellTaskState[] = [];
  for (const task of Object.values(tasks)) {
    if (!isLocalShellTask(task)) continue;
    if (task.status !== 'running') continue;
    const isSandboxedTask =
      task.sandboxed === true || (task.sandboxed !== false && shouldUseSandbox({ command: task.command }));
    if (isSandboxedTask) {
      affected.push(task);
    }
  }
  return affected;
}

function BackgroundSandboxNetworkConfirm({
  affectedTasks,
  onConfirm,
  onCancel,
}: {
  affectedTasks: readonly LocalShellTaskState[];
  onConfirm: () => void;
  onCancel: () => void;
}): React.ReactNode {
  const count = affectedTasks.length;
  const noun = count === 1 ? 'running sandboxed command' : `${count} running sandboxed commands`;
  return (
    <Box flexDirection="column" paddingY={1}>
      <Text color="warning" bold>
        Moving to background will disconnect sandbox network access
      </Text>
      <Text>This session has {noun} that will lose network access when the foreground process exits.</Text>
      <Box marginTop={1}>
        <Select
          options={[
            { label: 'Move to background anyway', value: 'continue' },
            { label: 'Stay in foreground', value: 'cancel' },
          ]}
          onChange={value => {
            if (value === 'continue') {
              onConfirm();
            } else {
              onCancel();
            }
          }}
          onCancel={onCancel}
        />
      </Box>
    </Box>
  );
}

function BackgroundGate({
  affectedTasks,
  onCancel,
  children,
}: {
  affectedTasks: readonly LocalShellTaskState[];
  onCancel: () => void;
  children: React.ReactNode;
}): React.ReactNode {
  const [confirmed, setConfirmed] = useState(affectedTasks.length === 0);
  if (!confirmed) {
    return (
      <BackgroundSandboxNetworkConfirm
        affectedTasks={affectedTasks}
        onConfirm={() => setConfirmed(true)}
        onCancel={onCancel}
      />
    );
  }
  return <>{children}</>;
}

function BackgroundWithPrompt({
  seed,
  isMidTurn,
  hasMessages,
  leafUuid,
  onDone,
  getTasks,
}: {
  seed: BackgroundSeed;
  isMidTurn: boolean;
  hasMessages: boolean;
  leafUuid?: string;
  onDone: LocalJSXCommandOnDone;
  getTasks: () => Record<string, unknown> | null | undefined;
}): React.ReactNode {
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    void (async () => {
      try {
        const settled = await settleBackgroundSeedName(seed);
        let sessionId: string | undefined;
        if (hasMessages) {
          try {
            sessionId = getSessionId();
          } catch {
            sessionId = undefined;
          }
        }
        const result = await runExitBackgroundHandoff({
          seed: { intent: settled.intent, name: settled.name },
          resumeSessionId: sessionId,
          leafUuid,
          isMidTurn,
          tasks: (getTasks() ?? null) as Record<string, unknown> | null,
          cwd: getOriginalCwd(),
          requireSavedTranscript: hasMessages,
        });

        if (!result.ok) {
          const failCopy =
            result.error +
            formatSessionFrameLiveCopy({
              ok: false,
              frameLiveLost: result.frameLiveLost,
            });
          onDone(failCopy, { display: 'system' });
          return;
        }

        const hint = formatBgHints(result.short, undefined, settled.name ?? settled.intent);
        const successCopy =
          hint +
          formatSessionFrameLiveCopy({
            ok: true,
            frameLiveLost: result.frameLiveLost,
            adopted_frame_live: result.adopted_frame_live,
          });
        onDone(successCopy, { display: 'system' });
        await gracefulShutdown(0, 'prompt_input_exit', {
          suppressResumeHint: true,
          finalMessage: successCopy,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onDone(msg, { display: 'system' });
      }
    })();
  }, [seed, isMidTurn, hasMessages, leafUuid, onDone, getTasks]);

  return (
    <Box>
      <Text dimColor>Moving to background…</Text>
    </Box>
  );
}

/**
 * Official 2.1.331 `qad` — `/background` (`local-jsx`) handler.
 */
export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  if (isBgSession()) {
    logEvent('tengu_background_already_bg', {});
    onDone();
    requestBgDetach();
    return null;
  }

  if (isSessionPersistenceDisabled()) {
    onDone("Can't move to the background. This session isn't being saved, so there's nothing to resume.");
    return null;
  }

  // Official 2.1.337 (#393): refuse `/background` when shell CLAUDE_CODE_OAUTH_TOKEN
  // belongs to a different organization than saved `/login`.
  let activeSessionId = '';
  try {
    activeSessionId = getSessionId();
  } catch {
    activeSessionId = '';
  }
  const orgConflictError = checkBackgroundOAuthOrgConflict(activeSessionId);
  if (orgConflictError) {
    onDone(orgConflictError, { display: 'system' });
    return null;
  }

  const prompt = (args ?? '').trim();
  // Official 2.1.335 (#60): exclude `/background` command itself from the forked parent messages.
  const { messages, leafUuid } = sliceMessagesExcludingBackgroundCommand(context.messages ?? []);
  const seed = deriveBackgroundSeed(messages, prompt);
  if (seed === null) {
    onDone('Nothing to background yet. Send a message first.');
    return null;
  }

  const getTasks = () => {
    try {
      return context.getAppState?.()?.tasks as Record<string, unknown> | undefined;
    } catch {
      return null;
    }
  };

  const affectedSandboxedTasks = findRunningSandboxedTasksLosingNetwork(getTasks());
  const handleCancelNetworkLoss = () => {
    onDone('Stayed in foreground.', { display: 'system' });
  };

  if (!prompt) {
    return (
      <BackgroundGate affectedTasks={affectedSandboxedTasks} onCancel={handleCancelNetworkLoss}>
        <BackgroundAndExit
          messages={messages}
          leafUuid={leafUuid}
          isMidTurn={getMainLoopBusy()}
          onDone={msg => onDone(msg, { display: 'system' })}
          onRefused={msg => onDone(msg, { display: 'system' })}
          getTasks={getTasks}
        />
      </BackgroundGate>
    );
  }

  return (
    <BackgroundGate affectedTasks={affectedSandboxedTasks} onCancel={handleCancelNetworkLoss}>
      <BackgroundWithPrompt
        seed={seed}
        isMidTurn={getMainLoopBusy()}
        hasMessages={messages.length > 0}
        leafUuid={leafUuid}
        onDone={onDone}
        getTasks={getTasks}
      />
    </BackgroundGate>
  );
}
