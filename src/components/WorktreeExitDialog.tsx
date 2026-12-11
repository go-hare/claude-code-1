import React, { useEffect, useMemo, useState } from 'react';
import { getSessionId } from '../bootstrap/state.js';
import type { CommandResultDisplay } from 'src/commands.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { logForDebugging } from 'src/utils/debug.js';
import { logError } from 'src/utils/log.js';
import { Box, Text, Dialog } from '@anthropic/ink';
import { useAppStateStore } from '../state/AppState.js';
import { hasScopedCwd } from '../utils/cwd.js';
import { getPlansDirectory } from '../utils/plans.js';
import { hasActiveSessionAls } from '../utils/sessionHost.js';
import { setCwd } from '../utils/Shell.js';
import {
  cleanupWorktree,
  getCurrentWorktreeSession,
  keepWorktree,
  killTmuxSession,
  resolveWorktreeExitTargetDir,
} from '../utils/worktree.js';
import {
  inspectWorktreeExitState,
  recheckWorktreeBeforeRemoval,
  type WorktreeExitStatusError,
} from '../utils/worktree/gitRefsAndInspection.js';
import { Select } from './CustomSelect/select.js';
import { Spinner } from './Spinner.js';

// Inline require breaks the cycle this file would otherwise close:
// sessionStorage → commands → exit → ExitFlow → here. All call sites
// are inside callbacks, so the lazy require never sees an undefined import.
function recordWorktreeExit(): void {
  /* eslint-disable @typescript-eslint/no-require-imports */
  (require('../utils/sessionStorage.js') as typeof import('../utils/sessionStorage.js')).saveWorktreeState(null);
  /* eslint-enable @typescript-eslint/no-require-imports */
}

function readCurrentSessionTitle(): string | undefined {
  /* eslint-disable @typescript-eslint/no-require-imports */
  return (require('../utils/sessionStorage.js') as typeof import('../utils/sessionStorage.js')).getCurrentSessionTitle(
    getSessionId(),
  );
  /* eslint-enable @typescript-eslint/no-require-imports */
}

type Props = {
  onDone: (result?: string, options?: { display?: CommandResultDisplay }) => void;
  onCancel?: () => void;
};

export function WorktreeExitDialog({ onDone, onCancel }: Props): React.ReactNode {
  const [status, setStatus] = useState<'loading' | 'asking' | 'keeping' | 'removing-clean' | 'removing' | 'done'>(
    'loading',
  );
  const [changes, setChanges] = useState<string[]>([]);
  const [statusError, setStatusError] = useState<WorktreeExitStatusError>(null);
  const [commitCount, setCommitCount] = useState<number | null>(0);
  const [nestedWorktrees, setNestedWorktrees] = useState<number>(0);
  const [downloadsCount, setDownloadsCount] = useState<number | 'unknown'>(0);
  const [resultMessage, setResultMessage] = useState<string | undefined>();
  const worktreeSession = getCurrentWorktreeSession();
  const appStateStore = useAppStateStore();
  const sessionTitle = useMemo(() => readCurrentSessionTitle(), []);

  useEffect(() => {
    async function loadChanges() {
      if (!worktreeSession) return;
      // Official 2.1.336 (#141): bounded 10s exit git inspection returning 'timed_out'
      // instead of hanging up to 10 minutes on slow/stuck git.
      const inspection = await inspectWorktreeExitState(
        worktreeSession.worktreePath,
        worktreeSession.originalHeadCommit,
      );
      setChanges(inspection.changes);
      setStatusError(inspection.statusError);
      setCommitCount(inspection.commitCount);
      setNestedWorktrees(inspection.nestedWorktrees);
      setDownloadsCount(inspection.downloadsCount);

      // If no changes, no status error, no commits, no nested worktrees/downloads,
      // and session was not named, clean up silently.
      if (
        inspection.statusError === null &&
        inspection.changes.length === 0 &&
        inspection.commitCount === 0 &&
        inspection.nestedWorktrees === 0 &&
        inspection.downloadsCount === 0 &&
        !sessionTitle
      ) {
        setStatus('removing-clean');
        void cleanupWorktree({
          activeTasks: Object.values(appStateStore.getState().tasks ?? {}),
        })
          .then(removed => {
            // Official 2.1.323 (#1988): resolve fallback targetDir when originalCwd was deleted.
            const { targetDir } = resolveWorktreeExitTargetDir(worktreeSession);
            if (!hasActiveSessionAls() && !hasScopedCwd()) {
              process.chdir(targetDir);
            }
            setCwd(targetDir);
            recordWorktreeExit();
            getPlansDirectory.cache.clear?.();
            if (removed) {
              logEvent('tengu_worktree_removed', {
                source: 'exit_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                commits: 0,
                changed_files: 0,
              });
              setResultMessage('Worktree removed (no changes)');
            } else {
              setResultMessage(`Worktree could not be removed — kept at ${worktreeSession.worktreePath}`);
            }
          })
          .catch(error => {
            logForDebugging(`Failed to clean up worktree: ${error}`, {
              level: 'error',
            });
            setResultMessage('Worktree cleanup failed, exiting anyway');
          })
          .then(() => {
            setStatus('done');
          });
        return;
      }
      setStatus('asking');
    }
    void loadChanges();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worktreeSession, sessionTitle]);

  useEffect(() => {
    if (status === 'done') {
      onDone(resultMessage);
    }
  }, [status, onDone, resultMessage]);

  if (!worktreeSession) {
    onDone('No active worktree session found', { display: 'system' });
    return null;
  }

  if (status === 'loading' || status === 'done') {
    return null;
  }

  async function handleSelect(value: string) {
    if (!worktreeSession) return;
    try {
      await runWorktreeExitAction(value, worktreeSession);
    } catch (error) {
      // Official 2.1.334 (#524 `zi` in `chunk-2jzab4yg.js`): never leave the
      // exit dialog hung if a post-choice step (e.g. chdir, tmux kill, or
      // worktree cleanup) throws.
      logError(error);
      setResultMessage(
        `A worktree exit step failed. Check whether the worktree is still at ${worktreeSession.worktreePath}`,
      );
      setStatus('done');
    }
  }

  async function runWorktreeExitAction(
    value: string,
    worktreeSession: NonNullable<ReturnType<typeof getCurrentWorktreeSession>>,
  ) {
    const hasTmux = Boolean(worktreeSession.tmuxSessionName);

    if (value === 'keep' || value === 'keep-with-tmux') {
      setStatus('keeping');
      logEvent('tengu_worktree_kept', {
        commits: commitCount ?? -1,
        changed_files: changes.length,
      });
      await keepWorktree();
      const { targetDir } = resolveWorktreeExitTargetDir(worktreeSession);
      if (!hasActiveSessionAls() && !hasScopedCwd()) {
        process.chdir(targetDir);
      }
      setCwd(targetDir);
      recordWorktreeExit();
      getPlansDirectory.cache.clear?.();
      if (hasTmux) {
        setResultMessage(
          `Worktree kept. Your work is saved at ${worktreeSession.worktreePath} on branch ${worktreeSession.worktreeBranch}. Reattach to tmux session with: tmux attach -t ${worktreeSession.tmuxSessionName}`,
        );
      } else {
        setResultMessage(
          `Worktree kept. Your work is saved at ${worktreeSession.worktreePath} on branch ${worktreeSession.worktreeBranch}`,
        );
      }
      setStatus('done');
    } else if (value === 'keep-kill-tmux') {
      setStatus('keeping');
      logEvent('tengu_worktree_kept', {
        commits: commitCount ?? -1,
        changed_files: changes.length,
      });
      if (worktreeSession.tmuxSessionName) {
        await killTmuxSession(worktreeSession.tmuxSessionName);
      }
      await keepWorktree();
      const { targetDir } = resolveWorktreeExitTargetDir(worktreeSession);
      if (!hasActiveSessionAls() && !hasScopedCwd()) {
        process.chdir(targetDir);
      }
      setCwd(targetDir);
      recordWorktreeExit();
      getPlansDirectory.cache.clear?.();
      setResultMessage(
        `Worktree kept at ${worktreeSession.worktreePath} on branch ${worktreeSession.worktreeBranch}. Tmux session terminated.`,
      );
      setStatus('done');
    } else if (value === 'remove' || value === 'remove-with-tmux') {
      setStatus('removing');
      // Official 2.1.335 (#57): re-check live worktree state right at Remove so
      // files, commits, nested worktrees, or connector downloads added while the
      // dialog was open abort removal and keep the worktree (`kept_at_removal`).
      const liveRecheck = await recheckWorktreeBeforeRemoval(worktreeSession.worktreePath, {
        changedFiles: changes.length,
        commits: commitCount,
        originalHeadCommit: worktreeSession.originalHeadCommit,
        nestedWorktrees,
        downloadsCount,
        hookBased: worktreeSession.hookBased,
      });
      if (liveRecheck.keep) {
        logEvent('tengu_worktree_kept', {
          commits: commitCount ?? -1,
          changed_files: changes.length,
          kept_at_removal: true,
        });
        await keepWorktree();
        const { targetDir } = resolveWorktreeExitTargetDir(worktreeSession);
        if (!hasActiveSessionAls() && !hasScopedCwd()) {
          process.chdir(targetDir);
        }
        setCwd(targetDir);
        recordWorktreeExit();
        getPlansDirectory.cache.clear?.();
        const tmuxStillRunning = worktreeSession.tmuxSessionName
          ? ` Tmux session ${worktreeSession.tmuxSessionName} is still running.`
          : '';
        setResultMessage(`${liveRecheck.message}${tmuxStillRunning}`);
        setStatus('done');
        return;
      }
      if (worktreeSession.tmuxSessionName) {
        await killTmuxSession(worktreeSession.tmuxSessionName);
      }
      try {
        const removed = await cleanupWorktree({
          activeTasks: Object.values(appStateStore.getState().tasks ?? {}),
          force: true,
        });
        const { targetDir } = resolveWorktreeExitTargetDir(worktreeSession);
        if (!hasActiveSessionAls() && !hasScopedCwd()) {
          process.chdir(targetDir);
        }
        setCwd(targetDir);
        recordWorktreeExit();
        getPlansDirectory.cache.clear?.();
        if (!removed) {
          setResultMessage(`Worktree could not be removed — kept at ${worktreeSession.worktreePath}`);
          setStatus('done');
          return;
        }
        logEvent('tengu_worktree_removed', {
          source: 'exit_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          commits: commitCount ?? -1,
          changed_files: changes.length,
        });
      } catch (error) {
        logForDebugging(`Failed to clean up worktree: ${error}`, {
          level: 'error',
        });
        setResultMessage('Worktree cleanup failed, exiting anyway');
        setStatus('done');
        return;
      }
      const tmuxNote = hasTmux ? ' Tmux session terminated.' : '';
      if (commitCount === null) {
        setResultMessage(
          `Worktree and branch ${worktreeSession.worktreeBranch} removed.${changes.length > 0 ? ' Uncommitted changes were discarded.' : ''}${tmuxNote}`,
        );
      } else if (commitCount > 0 && changes.length > 0) {
        setResultMessage(
          `Worktree removed. ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} and uncommitted changes were discarded.${tmuxNote}`,
        );
      } else if (commitCount > 0) {
        setResultMessage(
          `Worktree removed. ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} on ${worktreeSession.worktreeBranch} ${commitCount === 1 ? 'was' : 'were'} discarded.${tmuxNote}`,
        );
      } else if (changes.length > 0) {
        setResultMessage(`Worktree removed. Uncommitted changes were discarded.${tmuxNote}`);
      } else {
        setResultMessage(`Worktree removed.${tmuxNote}`);
      }
      setStatus('done');
    }
  }

  if (status === 'keeping') {
    return (
      <Box flexDirection="row" marginY={1}>
        <Spinner />
        <Text>Keeping worktree…</Text>
      </Box>
    );
  }

  if (status === 'removing-clean' || status === 'removing') {
    const label = status === 'removing-clean' ? 'Cleaning up worktree (no pending changes)…' : 'Removing worktree…';
    return (
      <Box flexDirection="row" marginY={1}>
        <Spinner />
        <Text>{label}</Text>
      </Box>
    );
  }

  const branchName = worktreeSession.worktreeBranch;
  const hasUncommitted = changes.length > 0 || statusError !== null;
  const uncommittedSummary =
    statusError === 'timed_out'
      ? 'an unknown number of uncommitted files, perhaps none (git took too long to list them)'
      : statusError === 'failed'
        ? "uncommitted files that could not be counted (git could not check the worktree's config or read a checkout there)"
        : `${changes.length} uncommitted ${changes.length === 1 ? 'file' : 'files'}`;
  const hasCommits = commitCount === null || commitCount > 0;

  let subtitle = '';
  if (commitCount === null) {
    subtitle = worktreeSession.hookBased
      ? `${hasUncommitted ? `You have ${uncommittedSummary}. These will be lost if you remove the worktree. ` : ''}A WorktreeCreate hook made this worktree, so Claude Code can't tell whether it has unpushed commits.${sessionTitle ? ` This session was named "${sessionTitle}". Keep the worktree to resume it later.` : ''}`
      : `${hasUncommitted ? `You have ${uncommittedSummary}, and the ` : 'The '}branch ${branchName} may hold ${worktreeSession.originalHeadCommit ? 'commits that could not be counted' : 'unpushed commits (commit baseline unavailable)'}. The branch will be deleted if you remove.`;
  } else if (hasUncommitted && hasCommits) {
    subtitle = `You have ${uncommittedSummary} and ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} on ${branchName}. All will be lost if you remove.`;
  } else if (hasUncommitted) {
    subtitle = `You have ${uncommittedSummary}. These will be lost if you remove the worktree.`;
  } else if (hasCommits) {
    subtitle = `You have ${commitCount} ${commitCount === 1 ? 'commit' : 'commits'} on ${branchName}. The branch will be deleted if you remove the worktree.`;
  } else if (sessionTitle) {
    subtitle = `This session was named "${sessionTitle}". Keep the worktree to resume it later, or remove it to clean up.`;
  } else {
    subtitle = 'You are working in a worktree. Keep it to continue working there, or remove it to clean up.';
  }

  function handleCancel() {
    if (onCancel) {
      // Abort exit and return to the session
      onCancel();
      return;
    }
    // Fallback: treat Escape as "keep" if no onCancel provided
    void handleSelect('keep');
  }

  const removeDescription =
    hasUncommitted || hasCommits ? 'All changes and commits will be lost.' : 'Clean up the worktree directory.';

  const hasTmuxSession = Boolean(worktreeSession.tmuxSessionName);

  const options = hasTmuxSession
    ? [
        {
          label: 'Keep worktree and tmux session',
          value: 'keep-with-tmux',
          description: `Stays at ${worktreeSession.worktreePath}. Reattach with: tmux attach -t ${worktreeSession.tmuxSessionName}`,
        },
        {
          label: 'Keep worktree, end tmux session',
          value: 'keep-kill-tmux',
          description: `Keeps worktree at ${worktreeSession.worktreePath}, terminates tmux session.`,
        },
        {
          label: 'Remove worktree and tmux session',
          value: 'remove-with-tmux',
          description: removeDescription,
        },
      ]
    : [
        {
          label: 'Keep worktree',
          value: 'keep',
          description: `Stays at ${worktreeSession.worktreePath}`,
        },
        {
          label: 'Remove worktree',
          value: 'remove',
          description: removeDescription,
        },
      ];

  const defaultValue = hasTmuxSession ? 'keep-with-tmux' : 'keep';

  return (
    <Dialog title="Exiting worktree session" subtitle={subtitle} onCancel={handleCancel} exitOnCtrlCD>
      <Select defaultFocusValue={defaultValue} options={options} onChange={handleSelect} />
    </Dialog>
  );
}
