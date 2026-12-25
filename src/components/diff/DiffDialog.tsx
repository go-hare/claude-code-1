import { existsSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import type { StructuredPatchHunk } from 'diff';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { CommandResultDisplay } from '../../commands.js';
import { useNotifications } from '../../context/notifications.js';
import { useRegisterOverlay } from '../../context/overlayContext.js';
import { type DiffData, useDiffData } from '../../hooks/useDiffData.js';
import { type TurnDiff, useTurnDiffs } from '../../hooks/useTurnDiffs.js';
import {
  Box,
  Byline,
  Dialog,
  KeyboardShortcutHint,
  LoadingState,
  Tab,
  Tabs,
  Text,
  useInput,
  useModalScrollViewport,
} from '@anthropic/ink';
import { useRegisterKeybindingContext } from '../../keybindings/KeybindingContext.js';
import { useKeybindings } from '../../keybindings/useKeybinding.js';
import { useAppState, useSetAppState } from '../../state/AppState.js';
import type { Message } from '../../types/message.js';
import { getCwd } from '../../utils/cwd.js';
import { plural } from '../../utils/stringUtils.js';
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js';
import { DiffDetailView } from './DiffDetailView.js';
import { DiffFileList } from './DiffFileList.js';

type Props = {
  messages: Message[];
  onDone: (result?: string, options?: { display?: CommandResultDisplay }) => void;
};

type ViewMode = 'list' | 'detail';

type DiffSource = { type: 'current' } | { type: 'turn'; turn: TurnDiff };

/**
 * Official `Cr` (2.1.319 #1720): when 64 or more turns edited files, render a
 * sliding window of turns so the source tab selector never overflows/blanks.
 */
export const DIFF_TURN_WINDOW_SIZE = 63;

export function computeTurnDiffWindow<T extends { turnIndex: number }>(
  turns: readonly T[],
  selectedTurnIndex: number | null,
  windowSize: number = DIFF_TURN_WINDOW_SIZE,
): {
  visibleTurns: readonly T[];
  offset: number;
  hasNewer: boolean;
  hasOlder: boolean;
  labelFor: (turn: T, indexInWindow: number) => string;
} {
  if (turns.length <= windowSize) {
    return {
      visibleTurns: turns,
      offset: 0,
      hasNewer: false,
      hasOlder: false,
      labelFor: turn => `T${turn.turnIndex}`,
    };
  }
  const selectedPos = selectedTurnIndex === null ? -1 : turns.findIndex(t => t.turnIndex === selectedTurnIndex);
  const stride = Math.max(1, windowSize - 2);
  const maxPage = Math.ceil((turns.length - windowSize) / stride);
  const page = Math.min(Math.floor((selectedPos - 1) / stride), maxPage);
  const offset = stride * Math.max(0, page);
  const visibleTurns = turns.slice(offset, offset + windowSize);
  const hasNewer = offset > 0;
  const hasOlder = offset + visibleTurns.length < turns.length;
  return {
    visibleTurns,
    offset,
    hasNewer,
    hasOlder,
    labelFor: (turn, idx) =>
      hasNewer && idx === 0
        ? `T${turn.turnIndex} (pick for newer)`
        : hasOlder && idx === visibleTurns.length - 1
          ? `T${turn.turnIndex} (pick for older)`
          : `T${turn.turnIndex}`,
  };
}

export type DiffRepoTab = {
  id: string;
  rootDir: string;
  label: string;
};

/**
 * Official 2.1.352 / 2.1.353 (#221): preserve readable, distinct repository
 * names in `/diff` tabs even when names are long or share a common prefix or
 * basename.
 */
function middleTruncateRepoLabel(name: string, maxWidth: number): string {
  if (name.length <= maxWidth) return name;
  if (maxWidth <= 4) return name.slice(0, maxWidth);
  const keepEnd = Math.max(4, Math.floor((maxWidth - 1) / 2));
  const keepStart = Math.max(1, maxWidth - 1 - keepEnd);
  return `${name.slice(0, keepStart)}…${name.slice(name.length - keepEnd)}`;
}

export function formatDiffRepoTabLabels(repoPaths: readonly string[], maxLabelWidth = 28): DiffRepoTab[] {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const raw of repoPaths) {
    const normalized = resolve(raw);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      uniquePaths.push(normalized);
    }
  }

  const baseCounts = new Map<string, number>();
  for (const p of uniquePaths) {
    const base = basename(p) || p;
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  return uniquePaths.map((rootDir, idx) => {
    const base = basename(rootDir) || rootDir;
    let rawLabel = base;
    if ((baseCounts.get(base) ?? 0) > 1) {
      const parent = basename(dirname(rootDir));
      rawLabel = parent ? `${parent}/${base}` : rootDir;
    }
    return {
      id: `repo:${idx}:${rootDir}`,
      rootDir,
      label: middleTruncateRepoLabel(rawLabel, maxLabelWidth),
    };
  });
}

function defaultFindGitRepoRoot(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, '.git'))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Official 2.1.352: collect repositories across the primary cwd and any
 * additional directories (e.g. from `/add-dir` or multi-repo workspace folders)
 * for `/diff` multi-repo tab switching.
 */
export function resolveDiffRepositories(
  primaryCwd: string,
  additionalDirs: Iterable<string>,
  findRepoRoot: (dir: string) => string | null = defaultFindGitRepoRoot,
): DiffRepoTab[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (dir: string) => {
    if (!dir) return;
    const root = findRepoRoot(dir);
    if (root && !seen.has(root)) {
      seen.add(root);
      roots.push(root);
    }
  };
  addCandidate(primaryCwd);
  for (const dir of additionalDirs) {
    addCandidate(dir);
  }
  return formatDiffRepoTabLabels(roots);
}

/**
 * Official 2.1.353 (#221): count lines in a newly created file without adding
 * an extra blank line for a standard trailing newline.
 */
export function countFileLinesWithoutTrailingBlank(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.endsWith('\r\n')
    ? content.slice(0, -2)
    : content.endsWith('\n')
      ? content.slice(0, -1)
      : content;
  if (normalized.length === 0) return 0;
  return normalized.split(/\r?\n/).length;
}

/**
 * Official 2.1.353 (#221): strip the spurious trailing empty `+` line emitted
 * by synthetic new-file hunks when a file ends with a trailing newline so
 * `/diff` does not over-count lines added by +1 for every newly created file.
 */
export function normalizeNewFileHunks(
  hunks: readonly StructuredPatchHunk[],
  isNewFile?: boolean,
): { hunks: StructuredPatchHunk[]; trailingBlankLineTrimmed: number } {
  if (!isNewFile || hunks.length === 0) {
    return { hunks: [...hunks], trailingBlankLineTrimmed: 0 };
  }
  let trimmed = 0;
  const normalized = hunks.map(hunk => {
    if (hunk.oldLines === 0 && hunk.lines.length > 1 && hunk.lines[hunk.lines.length - 1] === '+') {
      trimmed++;
      const lines = hunk.lines.slice(0, -1);
      return {
        ...hunk,
        newLines: Math.max(0, hunk.newLines - 1),
        lines,
      };
    }
    return hunk;
  });
  return { hunks: normalized, trailingBlankLineTrimmed: trimmed };
}

export function turnDiffToDiffData(turn: TurnDiff): DiffData {
  const hunks = new Map<string, StructuredPatchHunk[]>();
  let totalAdded = 0;
  let totalRemoved = 0;

  const files = Array.from(turn.files.values())
    .map(f => {
      const normalized = normalizeNewFileHunks(f.hunks, f.isNewFile);
      hunks.set(f.filePath, normalized.hunks);
      let linesAdded = Math.max(0, f.linesAdded - normalized.trailingBlankLineTrimmed);
      if (f.isNewFile && normalized.hunks.length > 0) {
        const addedLines: string[] = [];
        for (const h of normalized.hunks) {
          for (const line of h.lines) {
            if (line.startsWith('+')) {
              addedLines.push(line.slice(1));
            }
          }
        }
        if (addedLines.length > 0) {
          linesAdded = countFileLinesWithoutTrailingBlank(addedLines.join('\n'));
        }
      }
      totalAdded += linesAdded;
      totalRemoved += f.linesRemoved;
      return {
        path: f.filePath,
        linesAdded,
        linesRemoved: f.linesRemoved,
        isBinary: false,
        isLargeFile: false,
        isTruncated: false,
        isNewFile: f.isNewFile,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    stats: {
      filesCount: turn.stats.filesChanged,
      linesAdded: totalAdded,
      linesRemoved: totalRemoved,
    },
    files,
    hunks,
    loading: false,
    source: { kind: 'working-tree' },
    baseMode: 'auto',
  };
}

export function DiffDialog({ messages, onDone }: Props): React.ReactNode {
  const revision = useAppState(s => s.fileHistory.snapshotSequence);
  const additionalWorkingDirectories = useAppState(s => s.toolPermissionContext.additionalWorkingDirectories);
  const setAppState = useSetAppState();
  const { processQueue } = useNotifications();
  const turnDiffs = useTurnDiffs(messages);

  // Official 2.1.352: multi-repo tabs when workspace or `/add-dir` includes multiple git repos.
  const repoTabs = useMemo(
    () => resolveDiffRepositories(getCwd(), additionalWorkingDirectories.keys()),
    [additionalWorkingDirectories],
  );
  const [activeRepoIndex, setActiveRepoIndex] = useState<number>(0);
  const activeRepo = repoTabs[activeRepoIndex] ?? repoTabs[0];
  // Query git diff directly inside the active repository root so non-primary
  // repo tabs show their real git diffs instead of filtering primary-repo paths.
  const gitDiffData = useDiffData('uncommitted', revision, activeRepo?.rootDir);

  useEffect(() => {
    if (repoTabs.length > 0 && activeRepoIndex >= repoTabs.length) {
      setActiveRepoIndex(0);
    }
  }, [repoTabs.length, activeRepoIndex]);

  // Official 2.1.296 (#503) `uGe`: hold non-exempt toasts while /diff dialog
  // is open and flush `processQueue()` immediately when it closes.
  useEffect(() => {
    setAppState(prev => (prev.paneHoldsToasts ? prev : { ...prev, paneHoldsToasts: true }));
    return () => {
      setAppState(prev => (prev.paneHoldsToasts ? { ...prev, paneHoldsToasts: false } : prev));
      processQueue();
    };
  }, [setAppState, processQueue]);

  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [sourceIndex, setSourceIndex] = useState<number>(0);
  const [focusedTabBar, setFocusedTabBar] = useState<'repo' | 'source'>('source');
  const [selection, setSelection] = useState<{ source: number; index: number; mount: number }>({
    source: 0,
    index: 0,
    mount: 0,
  });

  const selectedIndex = selection.source === sourceIndex ? selection.index : 0;

  const sources: DiffSource[] = useMemo(
    () => [{ type: 'current' }, ...turnDiffs.map((turn): DiffSource => ({ type: 'turn', turn }))],
    [turnDiffs],
  );

  const currentSource = sources[sourceIndex];
  const currentTurn = currentSource?.type === 'turn' ? currentSource.turn : null;

  const turnWindow = useMemo(
    () => computeTurnDiffWindow(turnDiffs, currentTurn?.turnIndex ?? null),
    [turnDiffs, currentTurn?.turnIndex],
  );

  const windowedTabs = useMemo(() => {
    const items: Array<{ sourceIndex: number; title: string }> = [{ sourceIndex: 0, title: 'Current' }];
    for (let i = 0; i < turnWindow.visibleTurns.length; i++) {
      const turn = turnWindow.visibleTurns[i]!;
      items.push({
        sourceIndex: turnWindow.offset + i + 1,
        title: turnWindow.labelFor(turn, i),
      });
    }
    return items;
  }, [turnWindow]);

  const diffData = useMemo((): DiffData => {
    if (!currentTurn) {
      // gitDiffData is already fetched directly from activeRepo.rootDir.
      return gitDiffData;
    }
    const base = turnDiffToDiffData(currentTurn);
    if (repoTabs.length <= 1 || !activeRepo) {
      return base;
    }
    // Filter turn-diff files belonging to the selected repository when multiple repos are active.
    const repoPrefix = `${activeRepo.rootDir}/`;
    const primaryRoot = repoTabs[0]?.rootDir;
    const isPrimary = activeRepo.rootDir === primaryRoot;
    const filteredFiles = base.files.filter(f => {
      if (f.path.startsWith(repoPrefix)) return true;
      if (isPrimary && !repoTabs.some((r, i) => i > 0 && f.path.startsWith(`${r.rootDir}/`))) {
        return true;
      }
      return false;
    });
    if (filteredFiles.length === base.files.length) {
      return base;
    }
    const filteredHunks = new Map<string, StructuredPatchHunk[]>();
    let linesAdded = 0;
    let linesRemoved = 0;
    for (const f of filteredFiles) {
      linesAdded += f.linesAdded;
      linesRemoved += f.linesRemoved;
      const fileHunks = base.hunks.get(f.path);
      if (fileHunks) filteredHunks.set(f.path, fileHunks);
    }
    return {
      ...base,
      files: filteredFiles,
      hunks: filteredHunks,
      stats: {
        filesCount: filteredFiles.length,
        linesAdded,
        linesRemoved,
      },
    };
  }, [currentTurn, gitDiffData, repoTabs, activeRepo]);

  const selectedFile: ((typeof diffData.files)[number] & { isRestricted?: boolean }) | undefined =
    diffData.files[selectedIndex];
  const selectedHunks = useMemo(() => {
    return selectedFile ? diffData.hunks.get(selectedFile.path) || [] : [];
  }, [selectedFile, diffData.hunks]);

  // Clamp sourceIndex when sources shrink (e.g., conversation rewind)
  useEffect(() => {
    if (sourceIndex >= sources.length) {
      setSourceIndex(Math.max(0, sources.length - 1));
    }
  }, [sources.length, sourceIndex]);

  useRegisterOverlay('diff-dialog');
  const modalScrollViewport = useModalScrollViewport();

  const scrollDetail = useCallback(
    (
      dir: 'up' | 'down' | 'pageUp' | 'pageDown' | 'fullPageUp' | 'fullPageDown' | 'top' | 'bottom',
    ): false | undefined => {
      const handle = modalScrollViewport?.handle;
      if (viewMode !== 'detail' || !handle) {
        return false;
      }
      const halfPage = Math.max(1, Math.floor(handle.getViewportHeight() / 2));
      const fullPage = Math.max(1, handle.getViewportHeight());
      switch (dir) {
        case 'up':
          handle.scrollBy(-1);
          break;
        case 'down':
          handle.scrollBy(1);
          break;
        case 'pageUp':
          handle.scrollBy(-halfPage);
          break;
        case 'pageDown':
          handle.scrollBy(halfPage);
          break;
        case 'fullPageUp':
          handle.scrollBy(-fullPage);
          break;
        case 'fullPageDown':
          handle.scrollBy(fullPage);
          break;
        case 'top':
          handle.scrollTo(0);
          break;
        case 'bottom':
          handle.scrollToBottom();
          break;
      }
    },
    [modalScrollViewport, viewMode],
  );

  useKeybindings(
    {
      'diff:dismiss': handleCancel,
      'diff:previousSource': () => {
        if (viewMode === 'list' && sources.length > 1) {
          setSourceIndex(prev => (prev - 1 + sources.length) % sources.length);
        }
      },
      'diff:nextSource': () => {
        if (viewMode === 'list' && sources.length > 1) {
          setSourceIndex(prev => (prev + 1) % sources.length);
        }
      },
      'diff:back': () => {
        if (viewMode === 'detail') {
          setViewMode('list');
        }
      },
      'diff:viewDetails': () => {
        if (viewMode === 'list' && selectedFile) {
          setViewMode('detail');
          return;
        }
        return false;
      },
      'diff:previousFile': () => scrollDetail('up'),
      'diff:nextFile': () => scrollDetail('down'),
      'scroll:pageUp': () => scrollDetail('pageUp'),
      'scroll:pageDown': () => scrollDetail('pageDown'),
      'scroll:fullPageUp': () => scrollDetail('fullPageUp'),
      'scroll:fullPageDown': () => scrollDetail('fullPageDown'),
      'scroll:top': () => scrollDetail('top'),
      'scroll:bottom': () => scrollDetail('bottom'),
    },
    { context: 'DiffDialog' },
  );

  useRegisterKeybindingContext('DiffDialog');

  const moveFileSelection = useCallback(
    (delta: number) => {
      setSelection(prev => {
        const cur = prev.source === sourceIndex ? prev.index : 0;
        const next = Math.max(0, Math.min(diffData.files.length - 1, cur + delta));
        if (next === cur) {
          return prev;
        }
        return { source: sourceIndex, index: next, mount: prev.mount + 1 };
      });
    },
    [diffData.files.length, sourceIndex],
  );

  useKeybindings(
    {
      'diff:previousFile': () => moveFileSelection(-1),
      'diff:nextFile': () => moveFileSelection(1),
    },
    { context: 'Select', isActive: viewMode === 'list' },
  );

  useKeybindings(
    {
      'scroll:pageUp': () => scrollDetail('pageUp'),
      'scroll:pageDown': () => scrollDetail('pageDown'),
      'scroll:top': () => scrollDetail('top'),
      'scroll:bottom': () => scrollDetail('bottom'),
    },
    { context: 'Scroll', isActive: viewMode === 'detail' },
  );

  const subtitle = diffData.stats ? (
    <Text dimColor>
      {diffData.stats.filesCount} {plural(diffData.stats.filesCount, 'file')} changed
      {diffData.stats.linesAdded > 0 && <Text color="diffAddedWord"> +{diffData.stats.linesAdded}</Text>}
      {diffData.stats.linesRemoved > 0 && <Text color="diffRemovedWord"> -{diffData.stats.linesRemoved}</Text>}
    </Text>
  ) : null;

  const noCommits = !currentTurn && diffData.noCommits === true;
  const isBranch = !currentTurn && diffData.source.kind === 'branch';
  const headerTitle = currentTurn
    ? `Turn ${currentTurn.turnIndex}`
    : noCommits
      ? 'Staged and new files'
      : isBranch
        ? 'Branch changes'
        : 'Uncommitted changes';
  const headerSubtitle = currentTurn
    ? currentTurn.userPromptPreview
      ? `"${currentTurn.userPromptPreview}"`
      : ''
    : noCommits
      ? '(no commits yet)'
      : diffData.source.kind === 'branch'
        ? `(vs ${diffData.source.baseBranch})`
        : '(git diff HEAD)';

  const emptyMessage = (() => {
    if (currentTurn) {
      return 'No file changes in this turn';
    }
    if (diffData.stats && diffData.stats.filesCount > 0 && diffData.files.length === 0) {
      return 'Too many files to display details';
    }
    return 'No changes yet';
  })();

  const title = (
    <Text>
      {headerTitle}
      {headerSubtitle && <Text dimColor> {headerSubtitle}</Text>}
    </Text>
  );

  function handleCancel(): void {
    if (viewMode === 'detail') {
      setViewMode('list');
    } else {
      onDone('Diff dialog dismissed', { display: 'system' });
    }
  }

  const tabBody = (
    <Box flexDirection="column" gap={1}>
      {subtitle}
      {diffData.files.length === 0 ? (
        diffData.loading ? (
          <LoadingState message="Loading diff…" dimColor />
        ) : (
          <Text dimColor>{emptyMessage}</Text>
        )
      ) : viewMode === 'list' ? (
        <Box flexDirection="column">
          <DiffFileList
            key={`${sourceIndex}:${selection.mount}`}
            files={diffData.files}
            defaultFocusIndex={selectedIndex}
            onFocus={index => setSelection(prev => ({ ...prev, source: sourceIndex, index }))}
            onSelect={() => setViewMode('detail')}
          />
        </Box>
      ) : (
        <Box flexDirection="column">
          <DiffDetailView
            filePath={selectedFile?.path || ''}
            hunks={selectedHunks}
            isLargeFile={selectedFile?.isLargeFile}
            isBinary={selectedFile?.isBinary}
            isTruncated={selectedFile?.isTruncated}
            isUntracked={selectedFile?.isUntracked}
            isRestricted={selectedFile?.isRestricted}
          />
        </Box>
      )}
    </Box>
  );

  const bothTabBarsVisible = repoTabs.length > 1 && sources.length > 1;
  const effectiveFocusedTabBar: 'repo' | 'source' = bothTabBarsVisible
    ? focusedTabBar
    : repoTabs.length > 1
      ? 'repo'
      : 'source';

  useInput(
    (_input, key) => {
      if (key.tab && bothTabBarsVisible && viewMode === 'list') {
        setFocusedTabBar(prev => (prev === 'repo' ? 'source' : 'repo'));
      }
    },
    { isActive: bothTabBarsVisible && viewMode === 'list' },
  );

  const inputGuide =
    viewMode === 'list' ? (
      <Byline>
        {bothTabBarsVisible && <KeyboardShortcutHint shortcut="tab" action="switch repo/source" />}
        {(sources.length > 1 || repoTabs.length > 1) && (
          <KeyboardShortcutHint
            shortcut="←/→"
            action={effectiveFocusedTabBar === 'repo' ? 'switch repo' : 'switch source'}
          />
        )}
        <KeyboardShortcutHint shortcut="↑/↓" action="select" />
        <KeyboardShortcutHint shortcut="enter" action="view" />
        <ConfigurableShortcutHint action="diff:dismiss" context="DiffDialog" fallback="Esc" description="close" />
      </Byline>
    ) : (
      <Byline>
        <KeyboardShortcutHint shortcut="↑/↓" action="scroll" />
        <ConfigurableShortcutHint action="diff:dismiss" context="DiffDialog" fallback="Esc" description="back" />
      </Byline>
    );

  return (
    <Dialog title={title} onCancel={handleCancel} color="background" inputGuide={inputGuide}>
      {repoTabs.length > 1 && (
        <Box marginBottom={1}>
          <Tabs
            selectedTab={activeRepo?.id ?? repoTabs[0]?.id}
            onTabChange={tabId => {
              const idx = repoTabs.findIndex(r => r.id === tabId);
              if (idx >= 0) setActiveRepoIndex(idx);
            }}
            disableNavigation={viewMode === 'detail' || effectiveFocusedTabBar !== 'repo'}
          >
            {repoTabs.map(repo => (
              <Tab key={repo.id} id={repo.id} title={repo.label}>
                {null}
              </Tab>
            ))}
          </Tabs>
        </Box>
      )}
      <Tabs
        hidden={sources.length <= 1}
        selectedTab={String(sourceIndex)}
        onTabChange={tabId => setSourceIndex(Number(tabId))}
        disableNavigation={viewMode === 'detail' || effectiveFocusedTabBar !== 'source'}
      >
        {windowedTabs.map(tab => (
          <Tab key={tab.sourceIndex} id={String(tab.sourceIndex)} title={tab.title}>
            {tabBody}
          </Tab>
        ))}
      </Tabs>
    </Dialog>
  );
}
