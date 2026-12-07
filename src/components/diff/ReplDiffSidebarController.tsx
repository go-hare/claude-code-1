import { readFile } from 'fs/promises';
import { relative, resolve } from 'path';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, ScrollBox, type ScrollBoxHandle, Text } from '@anthropic/ink';
import { useNotifications } from '../../context/notifications.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useRegisterKeybindingContext } from '../../keybindings/KeybindingContext.js';
import { useKeybinding, useKeybindings } from '../../keybindings/useKeybinding.js';
import { getSessionId } from '../../bootstrap/state.js';
import { useAppState, useSetAppState } from '../../state/AppState.js';
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js';
import {
  DIFF_SIDEBAR_MIN_COLS,
  DIFF_SIDEBAR_NO_GIT_MESSAGE,
  diffSidebarHasGitRepo,
  getClickToViewRoot,
  getPersistedDiffBaseMode,
  getReplDiffHost,
  isReadableClickedFile,
  logReplDiffPanelShown,
  markReplDiffPanelAutoOpen,
  openReplDiffTabFromAutoOpen,
  setPanelFileViewHasKeys,
  shouldAutoOpenDiffSidebar,
  toggleReplDiffTab,
} from '../../utils/replDiffTab.js';
import { fetchGitDiff } from '../../utils/gitDiff.js';
import { ReplDiffPanel } from './ReplDiffPanel.js';
import { type DiffSelectionAttach, hasAutoOpenDiffContent } from '../../utils/replDiffMouseHost.js';

const MAX_PANEL_FILE_BYTES = 512 * 1024;

type PanelFileLoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; lines: string[] }
  | { kind: 'binary' }
  | { kind: 'error'; message: string };

function PanelFileViewPane({
  path: filePath,
  line,
  width,
  hasKeys,
  onReleaseKeys,
  onClose,
}: {
  path: string;
  line?: number;
  width: number;
  hasKeys: boolean;
  onReleaseKeys: () => void;
  onClose: () => void;
}): React.ReactNode {
  const permissionContext = useAppState(s => s.toolPermissionContext);
  const root = useMemo(() => getClickToViewRoot(), []);
  const [loadState, setLoadState] = useState<PanelFileLoadState>({ kind: 'loading' });
  const scrollRef = useRef<ScrollBoxHandle | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadState({ kind: 'loading' });
    async function load() {
      const absPath = resolve(root, filePath);
      if (!isReadableClickedFile(absPath, root, permissionContext)) {
        if (!cancelled) {
          setLoadState({ kind: 'error', message: 'File is outside the workspace, missing, or denied by read rules.' });
        }
        return;
      }
      const raw = await readFile(absPath);
      if (cancelled) return;
      if (raw.byteLength > MAX_PANEL_FILE_BYTES) {
        setLoadState({
          kind: 'error',
          message: `File exceeds ${Math.round(MAX_PANEL_FILE_BYTES / 1024)}KB preview limit.`,
        });
        return;
      }
      if (raw.includes(0)) {
        setLoadState({ kind: 'binary' });
        return;
      }
      const text = raw
        .toString('utf8')
        .replace(/^\ufeff/, '')
        .replace(/\r\n?/g, '\n');
      const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
      setLoadState({ kind: 'ready', lines });
    }
    void load().catch(err => {
      if (!cancelled) {
        setLoadState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [filePath, permissionContext, root]);

  const totalLines = loadState.kind === 'ready' ? loadState.lines.length : 0;
  const targetLine = line !== undefined && line > 0 ? Math.min(line, Math.max(1, totalLines)) : undefined;

  useLayoutEffect(() => {
    if (loadState.kind !== 'ready') return;
    if (targetLine !== undefined) {
      const targetOffset = Math.max(0, targetLine - 5);
      setScrollOffset(targetOffset);
      scrollRef.current?.scrollTo(targetOffset);
    } else if (line !== undefined && line <= 0) {
      const endOffset = Math.max(0, totalLines - 1);
      setScrollOffset(endOffset);
      scrollRef.current?.scrollToBottom();
    } else {
      setScrollOffset(0);
      scrollRef.current?.scrollTo(0);
    }
  }, [loadState.kind, line, targetLine, totalLines]);

  const scrollByLines = useCallback(
    (delta: number) => {
      if (loadState.kind !== 'ready') return;
      const viewport = scrollRef.current?.getViewportHeight() || 20;
      const maxOffset = Math.max(0, totalLines - viewport);
      setScrollOffset(prev => {
        const next = Math.max(0, Math.min(maxOffset, prev + delta));
        scrollRef.current?.scrollTo(next);
        return next;
      });
    },
    [loadState.kind, totalLines],
  );

  // Official 2.1.337 (#383): register `Pane` context when this clicked-file pane holds keyboard focus.
  useRegisterKeybindingContext('Pane', hasKeys);

  useKeybindings(
    {
      'pane:scrollUp': () => scrollByLines(-1),
      'pane:scrollDown': () => scrollByLines(1),
      'pane:pageUp': () => scrollByLines(-(scrollRef.current?.getViewportHeight() || 20)),
      'pane:pageDown': () => scrollByLines(scrollRef.current?.getViewportHeight() || 20),
      'pane:top': () => {
        setScrollOffset(0);
        scrollRef.current?.scrollTo(0);
      },
      'pane:bottom': () => {
        const viewport = scrollRef.current?.getViewportHeight() || 20;
        const maxOffset = Math.max(0, totalLines - viewport);
        setScrollOffset(maxOffset);
        scrollRef.current?.scrollToBottom();
      },
      'pane:close': onClose,
      'abovePrompt:leave': onReleaseKeys,
    },
    { context: 'Pane', isActive: hasKeys },
  );

  const displayPath = useMemo(() => {
    const rel = relative(root, filePath);
    return rel && !rel.startsWith('..') ? rel : filePath;
  }, [filePath, root]);

  const gutterWidth = Math.max(3, String(Math.max(1, totalLines)).length);
  const contentWidth = Math.max(16, width - 3);

  return (
    <Box
      flexDirection="column"
      width={width}
      height="100%"
      borderStyle="single"
      borderTop={false}
      borderBottom={false}
      borderRight={false}
      borderColor={hasKeys ? 'suggestion' : 'subtle'}
      paddingLeft={1}
    >
      <Box flexDirection="row" justifyContent="space-between" width={contentWidth} flexShrink={0}>
        <Text bold wrap="truncate-end" color={hasKeys ? 'suggestion' : undefined}>
          {displayPath}
          {targetLine !== undefined ? `:${targetLine}` : ''}
        </Text>
        <Text dimColor>{hasKeys ? 'esc leave · ctrl+x x close' : 'ctrl+x tab focus · ctrl+x x close'}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} minHeight={0}>
        {loadState.kind === 'loading' ? (
          <Text dimColor>Loading {displayPath}…</Text>
        ) : loadState.kind === 'binary' ? (
          <Text dimColor>Binary file — preview not available.</Text>
        ) : loadState.kind === 'error' ? (
          <Text color="warning">{loadState.message}</Text>
        ) : (
          <ScrollBox ref={scrollRef} flexGrow={1} flexDirection="column" width={contentWidth}>
            {loadState.lines.map((lineText, idx) => {
              const lineNum = idx + 1;
              const isTarget = targetLine === lineNum;
              const numLabel = String(lineNum).padStart(gutterWidth, ' ');
              return (
                <Box key={lineNum} flexDirection="row">
                  <Text dimColor={!isTarget} color={isTarget ? 'suggestion' : undefined} bold={isTarget}>
                    {numLabel}{' '}
                  </Text>
                  <Text color={isTarget ? 'suggestion' : undefined} bold={isTarget} wrap="truncate-end">
                    {lineText || ' '}
                  </Text>
                </Box>
              );
            })}
          </ScrollBox>
        )}
      </Box>
      {loadState.kind === 'ready' && (
        <Box flexShrink={0}>
          <Text dimColor>
            Line {Math.min(totalLines, scrollOffset + 1)}/{totalLines}
          </Text>
        </Box>
      )}
    </Box>
  );
}

type Props = {
  width: number;
  autoOpenBaseline: number | null;
  /** Official `isThinClient`. Local has no thin-client host — always false. */
  isThinClient?: boolean;
  /** densable LX `onAskAboutSelection`. Optional — no REPL invent. */
  onAskAboutSelection?: (payload: DiffSelectionAttach) => void;
};

/**
 * densable `nhu` — auto-open on tracked-file growth, Global
 * `app:toggleReplTab`, shown telemetry, and the sidebar body when width > 0.
 */
export function ReplDiffSidebarController({
  width,
  autoOpenBaseline,
  isThinClient = false,
  onAskAboutSelection,
}: Props): React.ReactNode {
  const replTab = useAppState(s => s.replTab);
  const panelFileView = useAppState(s => s.panelFileView);
  const trackedFileCount = useAppState(s => s.fileHistory.trackedFiles.size);
  const setAppState = useSetAppState();
  const { columns } = useTerminalSize();
  const { addNotification } = useNotifications();
  const host = getReplDiffHost();
  const sessionId = getSessionId();

  useEffect(() => {
    if (replTab !== 'convo' || trackedFileCount === 0) {
      return;
    }
    if (autoOpenBaseline !== null && trackedFileCount === autoOpenBaseline) {
      return;
    }
    if (!isFullscreenEnvEnabled() || isThinClient) {
      return;
    }
    if (!shouldAutoOpenDiffSidebar(columns)) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchGitDiff(getPersistedDiffBaseMode(), controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          if (!hasAutoOpenDiffContent(result)) return;
          markReplDiffPanelAutoOpen(host);
          setAppState(openReplDiffTabFromAutoOpen);
        })
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [autoOpenBaseline, columns, host, isThinClient, replTab, setAppState, trackedFileCount]);

  const handleToggle = useCallback(() => {
    if (replTab !== 'diff') {
      if (!diffSidebarHasGitRepo()) {
        addNotification({
          key: 'diff-sidebar-no-git',
          text: DIFF_SIDEBAR_NO_GIT_MESSAGE,
          priority: 'immediate',
          timeoutMs: 3000,
        });
        return;
      }
      if (columns < DIFF_SIDEBAR_MIN_COLS) {
        addNotification({
          key: 'diff-sidebar-too-narrow',
          text: `Resize your terminal to at least ${DIFF_SIDEBAR_MIN_COLS} columns to show the diff panel`,
          priority: 'immediate',
          timeoutMs: 3000,
        });
        return;
      }
    }
    toggleReplDiffTab(host, setAppState, replTab);
  }, [addNotification, columns, host, replTab, setAppState]);

  useKeybinding('app:toggleReplTab', handleToggle, {
    context: 'Global',
    isActive: isFullscreenEnvEnabled() && !isThinClient,
  });

  const closePanelFileView = useCallback(() => {
    setAppState(prev => {
      if (!prev.panelFileView) return prev;
      const returnToDiff = prev.panelFileView.returnTo === 'diff';
      return {
        ...prev,
        panelFileView: null,
        replTab: returnToDiff ? 'diff' : 'convo',
        diffPanelVisible: returnToDiff,
      };
    });
  }, [setAppState]);

  const releasePanelFileKeys = useCallback(() => {
    setAppState(prev => setPanelFileViewHasKeys(prev, false));
  }, [setAppState]);

  const shown = (replTab === 'diff' || panelFileView !== null) && width > 0;
  useEffect(() => {
    if (shown) {
      logReplDiffPanelShown(host, sessionId, columns);
    }
  }, [columns, host, sessionId, shown]);

  if (!shown) {
    return null;
  }
  if (panelFileView !== null) {
    return (
      <PanelFileViewPane
        key={`${panelFileView.path}:${panelFileView.line ?? ''}`}
        path={panelFileView.path}
        line={panelFileView.line}
        width={width}
        hasKeys={panelFileView.hasKeys ?? false}
        onReleaseKeys={releasePanelFileKeys}
        onClose={closePanelFileView}
      />
    );
  }
  // densable LX `minCol: columns - width`
  return (
    <ReplDiffPanel width={width} minCol={Math.max(0, columns - width)} onAskAboutSelection={onAskAboutSelection} />
  );
}
