import React, { useSyncExternalStore } from 'react';
import { CtrlOToExpand } from 'src/components/CtrlOToExpand.js';
import { FilePathLink } from 'src/components/FilePathLink.js';
import { removeSandboxViolationTags } from 'src/utils/sandbox/sandbox-ui-utils.js';
import { shouldAllowManagedSandboxDomainsOnly } from 'src/utils/sandbox/sandbox-adapter.js';
import {
  formatSandboxBlockedInlinePrompt,
  getConfirmedSandboxSiteForHost,
  getConfirmedSandboxSites,
  subscribeBlockedActionOffers,
} from 'src/utils/permissions/blockedActionOffer.js';
import { KeyboardShortcutHint } from '@anthropic/ink';
import { MessageResponse } from 'src/components/MessageResponse.js';
import { OutputLine } from 'src/components/shell/OutputLine.js';
import { ShellTimeDisplay } from 'src/components/shell/ShellTimeDisplay.js';
import { StructuredDiffList } from 'src/components/StructuredDiff.js';
import { Box, Text } from '@anthropic/ink';
import { useTerminalSize } from 'src/hooks/useTerminalSize.js';
import { count } from 'src/utils/array.js';
import { getDisplayPath } from 'src/utils/file.js';
import { formatFileSize } from 'src/utils/format.js';
import { getBootstrapSession, RootSessionSlot } from 'src/utils/sessionHost.js';
import {
  commandHasGitStateSwitch,
  getOmittedBashEditDiffPaths,
  type BashEditDiff,
  type BashEditDiffHunk,
} from './bashEditDiff.js';
import type { Out as BashOut } from './types.js';

type Props = {
  content: Omit<BashOut, 'interrupted'> & {
    bashEditDiff?: BashEditDiff;
    viewedImagePaths?: string[];
  };
  verbose: boolean;
  timeoutMs?: number;
  style?: 'condensed';
  command?: string;
};

/**
 * Official 2.1.328 `jA` (`chunk@307685543.js:460`): colored `+N` / `-M` line
 * diff stats with `diffAddedWord` / `diffRemovedWord` and no parentheses.
 */
function LineDiffStats({ added, removed, bold }: { added: number; removed: number; bold?: boolean }): React.ReactNode {
  if (added === 0 && removed === 0) {
    return null;
  }
  return (
    <Text>
      {added > 0 && (
        <Text color="diffAddedWord" bold={bold}>
          +{added}
        </Text>
      )}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && (
        <Text color="diffRemovedWord" bold={bold}>
          -{removed}
        </Text>
      )}
    </Text>
  );
}

const MAX_BASH_DIFF_LINES = 40;
const MAX_OMITTED_DIFF_NAMES = 3;
const CONCURRENT_COMMAND_NOTE =
  '(another command ran in this repository at the same time; a change made by either may show under either result)';
const TREE_MOVED_NOTE =
  '(a git step in this command can move the working tree, so these may be its changes, not edits)';
const firstExplainedDiffSlot = new RootSessionSlot<{
  ref: WeakRef<BashEditDiff> | null;
}>(() => ({ ref: null }));

/** Clear the tracked first-explained diff (e.g. for tests or session reset). */
export function resetFirstExplainedDiff(): void {
  firstExplainedDiffSlot.of(getBootstrapSession()).ref = null;
}

function formatFileCount(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'}`;
}

function capBashDiffHunks(
  hunks: BashEditDiffHunk[],
  maxLines: number,
): { hunks: BashEditDiffHunk[]; hiddenLines: number } {
  const capped: BashEditDiffHunk[] = [];
  let used = 0;
  let hiddenLines = 0;
  for (const hunk of hunks) {
    const remaining = maxLines - used;
    if (remaining <= 0) {
      hiddenLines += hunk.lines.length;
    } else if (hunk.lines.length <= remaining) {
      capped.push(hunk);
      used += hunk.lines.length;
    } else {
      capped.push({ ...hunk, lines: hunk.lines.slice(0, remaining) });
      hiddenLines += hunk.lines.length - remaining;
      used = maxLines;
    }
  }
  return { hunks: capped, hiddenLines };
}

function BashEditDiffView({
  diff,
  verbose,
  style,
  treeMoved,
}: {
  diff: BashEditDiff;
  verbose: boolean;
  style?: 'condensed';
  treeMoved?: boolean;
}): React.ReactNode {
  const { columns } = useTerminalSize();
  if (diff.skipped || ((diff.unavailable || diff.shared) && diff.files.length === 0)) {
    const message = diff.skipped
      ? '(file diff skipped for this git command)'
      : diff.unavailable
        ? diff.moreFiles > 0
          ? diff.shared
            ? `(file diff unavailable for this command; ${formatFileCount(diff.moreFiles)} changed in this repository while it ran, by it or by other commands)`
            : `(file diff unavailable for this command; ${formatFileCount(diff.moreFiles)} changed)`
          : '(file diff unavailable for this command)'
        : CONCURRENT_COMMAND_NOTE;
    return (
      <MessageResponse>
        <Text dimColor>{message}</Text>
      </MessageResponse>
    );
  }
  const diffState = firstExplainedDiffSlot.of(getBootstrapSession());
  let firstDiff = diffState.ref?.deref();
  if (firstDiff === undefined) {
    diffState.ref = new WeakRef(diff);
    firstDiff = diff;
  }
  const convenienceNote =
    verbose || firstDiff === diff
      ? '(files that changed while this command ran, by the command or by another process; a convenience view, not a review or audit of the command)'
      : null;
  const sharedNote = diff.shared ? CONCURRENT_COMMAND_NOTE : null;
  const omittedPaths = getOmittedBashEditDiffPaths(diff, verbose ? undefined : MAX_OMITTED_DIFF_NAMES);
  const hideBody = (style === 'condensed' || treeMoved) && !verbose;
  return (
    <Box flexDirection="column">
      {diff.files.map(file => {
        const allLines = file.hunks.flatMap(h => h.lines);
        const action = file.created ? 'Created' : file.deleted ? 'Deleted' : 'Updated';
        const { hunks, hiddenLines } = verbose
          ? { hunks: file.hunks, hiddenLines: 0 }
          : capBashDiffHunks(file.hunks, MAX_BASH_DIFF_LINES);
        return (
          <MessageResponse key={file.filePath}>
            <Box flexDirection="column">
              <Text>
                {action} <Text bold>{verbose ? file.filePath : getDisplayPath(file.filePath)}</Text>{' '}
                <LineDiffStats
                  added={count(allLines, l => l.startsWith('+'))}
                  removed={count(allLines, l => l.startsWith('-'))}
                />
              </Text>
              {hideBody ? null : (
                <StructuredDiffList
                  hunks={hunks}
                  dim={false}
                  width={Math.max(0, columns - 12)}
                  filePath={file.filePath}
                  firstLine={null}
                  verbose={verbose}
                />
              )}
              {hiddenLines > 0 && !hideBody ? (
                <Text dimColor>
                  … +{hiddenLines} {hiddenLines === 1 ? 'line' : 'lines'} <CtrlOToExpand />
                </Text>
              ) : null}
            </Box>
          </MessageResponse>
        );
      })}
      {diff.moreFiles > 0 ? (
        <MessageResponse>
          <Box flexDirection="column">
            <Text dimColor>
              {diff.files.length > 0
                ? `… +${diff.moreFiles} ${diff.moreFiles === 1 ? 'file' : 'files'} changed`
                : `${formatFileCount(diff.moreFiles)} changed (binary, mode only or too large to show)`}
              {diff.unavailable ? ' (part of the diff is unavailable)' : ''}
            </Text>
            {omittedPaths.map(filePath => (
              <FilePathLink key={filePath} filePath={filePath}>
                {verbose ? filePath : getDisplayPath(filePath)}
              </FilePathLink>
            ))}
            {omittedPaths.length > 0 && diff.moreFiles > omittedPaths.length ? (
              <Text dimColor>+{diff.moreFiles - omittedPaths.length} more</Text>
            ) : null}
          </Box>
        </MessageResponse>
      ) : null}
      {treeMoved ? (
        <MessageResponse>
          <Text dimColor>
            {TREE_MOVED_NOTE}
            {verbose ? null : (
              <>
                {' '}
                <CtrlOToExpand />
              </>
            )}
          </Text>
        </MessageResponse>
      ) : null}
      {sharedNote ? (
        <MessageResponse>
          <Text dimColor>{sharedNote}</Text>
        </MessageResponse>
      ) : null}
      {convenienceNote ? (
        <MessageResponse>
          <Text dimColor>{convenienceNote}</Text>
        </MessageResponse>
      ) : null}
    </Box>
  );
}

// Pattern to match "Shell cwd was reset to <path>" message
// Use (?:^|\n) to match either start of string or after a newline
const SHELL_CWD_RESET_PATTERN = /(?:^|\n)(Shell cwd was reset to .+)$/;

const SANDBOX_BLOCKED_HOST_PATTERNS = [
  /(?:blocked\s+(?:network\s+)?(?:request\s+to|connection\s+to|host|domain|site)\s*[:=]?\s*|network-outbound\s+[^\s]*\s+)([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)/gi,
  /(?:host|domain)\s*[:=]\s*([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)/gi,
];

/**
 * Official 2.1.353–2.1.354 (#246, #140): Extract distinct sandbox-blocked
 * network hostnames from `<sandbox_violations>...</sandbox_violations>` so
 * blocked sites render directly under the command that was blocked.
 */
export function extractSandboxBlockedHosts(stderr: string): string[] {
  const violationsMatch = stderr.match(/<sandbox_violations>([\s\S]*?)<\/sandbox_violations>/);
  if (!violationsMatch?.[1]) {
    return [];
  }
  const block = violationsMatch[1];
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const pattern of SANDBOX_BLOCKED_HOST_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(block)) !== null) {
      const candidate = m[1]?.trim().toLowerCase();
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        hosts.push(candidate);
      }
    }
  }
  return hosts;
}

/**
 * Extracts sandbox violations from stderr if present
 * Returns both the cleaned stderr and any blocked network hosts
 */
function extractSandboxViolations(stderr: string): {
  cleanedStderr: string;
  blockedHosts: string[];
} {
  const violationsMatch = stderr.match(/<sandbox_violations>([\s\S]*?)<\/sandbox_violations>/);

  if (!violationsMatch) {
    return { cleanedStderr: stderr, blockedHosts: [] };
  }

  // Remove the sandbox violations section from stderr
  const cleanedStderr = removeSandboxViolationTags(stderr).trim();
  const blockedHosts = extractSandboxBlockedHosts(stderr);

  return {
    cleanedStderr,
    blockedHosts,
  };
}

/**
 * Extracts the "Shell cwd was reset" warning message from stderr
 * Returns the cleaned stderr and the warning message separately
 */
function extractCwdResetWarning(stderr: string): {
  cleanedStderr: string;
  cwdResetWarning: string | null;
} {
  const match = stderr.match(SHELL_CWD_RESET_PATTERN);
  if (!match) {
    return { cleanedStderr: stderr, cwdResetWarning: null };
  }

  // Extract the warning message from capture group 1
  const cwdResetWarning = match[1] ?? null;
  // Remove the warning from stderr (replace the full match)
  const cleanedStderr = stderr.replace(SHELL_CWD_RESET_PATTERN, '').trim();

  return { cleanedStderr, cwdResetWarning };
}

/**
 * Official 2.1.326 #156 (`$dn` / `r2t` @318089117):
 * Notice shown in the expanded (verbose) view when long Bash output was cut
 * and persisted to disk, naming the saved file and total size.
 */
export function formatPersistedOutputTruncatedNotice(path: string, size?: number): string {
  const sizePart = size ? ` (${formatFileSize(size)} in all)` : '';
  return `… more output${sizePart} saved to ${getDisplayPath(path)}`;
}

export default function BashToolResultMessage({
  content: {
    stdout = '',
    stderr: stdErrWithViolations = '',
    isImage,
    returnCodeInterpretation,
    noOutputExpected,
    backgroundTaskId,
    bashEditDiff,
    persistedOutputPath,
    persistedOutputSize,
    viewedImagePaths = [],
  },
  verbose,
  timeoutMs,
  style,
  command,
}: Props): React.ReactNode {
  const treeMoved = bashEditDiff !== undefined && command !== undefined && commandHasGitStateSwitch(command);
  // Subscribe so allowing a blocked site turns the 2-line prompt under this
  // call into a green confirmation line immediately (#246).
  useSyncExternalStore(subscribeBlockedActionOffers, getConfirmedSandboxSites, getConfirmedSandboxSites);
  // Extract sandbox violations from stderr as it feels cleaner on the UI
  // We want the model to see the violations, so it can explain what went wrong, and the
  // user can access them in the violation logs
  const { cleanedStderr: stderrWithoutViolations, blockedHosts } = extractSandboxViolations(stdErrWithViolations);
  const managedDomainsOnly = blockedHosts.length > 0 ? shouldAllowManagedSandboxDomainsOnly() : false;

  // Extract "Shell cwd was reset" warning to render it with warning color instead of error
  const { cleanedStderr: stderr, cwdResetWarning } = extractCwdResetWarning(stderrWithoutViolations);

  const viewedImageNotices = viewedImagePaths.map(filePath => (
    <MessageResponse key={filePath}>
      <Text dimColor>
        [Image sent to Claude: <FilePathLink filePath={filePath}>{getDisplayPath(filePath)}</FilePathLink>]
      </Text>
    </MessageResponse>
  ));

  // If this is an image, we don't want to truncate it in the UI
  if (isImage) {
    return (
      <Box flexDirection="column">
        <MessageResponse height={1}>
          <Text dimColor>[Image sent to Claude]</Text>
        </MessageResponse>
        {viewedImageNotices}
      </Box>
    );
  }

  const showEmptyOrBackgroundRow =
    Boolean(backgroundTaskId) ||
    (stdout === '' &&
      stderr.trim() === '' &&
      !cwdResetWarning &&
      !bashEditDiff &&
      (viewedImagePaths.length === 0 || Boolean(returnCodeInterpretation)));

  return (
    <Box flexDirection="column">
      {stdout !== '' ? <OutputLine content={stdout} verbose={verbose} /> : null}
      {verbose && persistedOutputPath ? (
        <MessageResponse>
          <Text dimColor>{formatPersistedOutputTruncatedNotice(persistedOutputPath, persistedOutputSize)}</Text>
        </MessageResponse>
      ) : null}
      {stderr.trim() !== '' ? <OutputLine content={stderr} verbose={verbose} isError /> : null}
      {blockedHosts.map(host => {
        const confirmed = getConfirmedSandboxSiteForHost(host);
        const prompt = formatSandboxBlockedInlinePrompt({
          host,
          managedDomainsOnly,
          confirmedScope: confirmed?.scope,
        });
        return (
          <MessageResponse key={`sandbox-blocked-${host}`}>
            <Box flexDirection="column">
              <Text
                color={prompt.tone === 'success' ? 'success' : prompt.tone === 'prompt' ? 'warning' : undefined}
                dimColor={prompt.tone === 'muted'}
              >
                {prompt.lines[0]}
              </Text>
              {prompt.lines[1] ? <Text dimColor>{prompt.lines[1]}</Text> : null}
            </Box>
          </MessageResponse>
        );
      })}
      {cwdResetWarning ? (
        <MessageResponse>
          <Text dimColor>{cwdResetWarning}</Text>
        </MessageResponse>
      ) : null}
      {bashEditDiff ? (
        <BashEditDiffView diff={bashEditDiff} verbose={verbose} style={style} treeMoved={treeMoved} />
      ) : null}
      {showEmptyOrBackgroundRow ? (
        <MessageResponse height={1}>
          <Text dimColor>
            {backgroundTaskId ? (
              <>
                Running in the background <KeyboardShortcutHint shortcut="↓" action="manage" parens />
              </>
            ) : (
              returnCodeInterpretation || (noOutputExpected ? 'Done' : '(No output)')
            )}
          </Text>
        </MessageResponse>
      ) : null}
      {viewedImageNotices}
      {timeoutMs && (
        <MessageResponse>
          <ShellTimeDisplay timeoutMs={timeoutMs} />
        </MessageResponse>
      )}
    </Box>
  );
}
