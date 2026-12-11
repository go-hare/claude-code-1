import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityContext,
  announceForScreenReader,
  Box,
  stringWidth,
  Text,
  useModalOrTerminalSize,
  useTerminalSize,
} from '@anthropic/ink';
import type { DiffFile } from '../../hooks/useDiffData.js';
import { truncateStartToWidth } from '../../utils/format.js';
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js';
import { ItemList } from '../ItemList.js';
import { flattenDiffFilename } from './DiffDetailView.js';

const VISIBLE_FILE_COUNT = 7;

/**
 * Official 2.1.345 (#342): format screen-reader announcement for the selected
 * file row in `/diff`.
 */
export function formatDiffFileAnnouncement(file: DiffFile, index: number, total: number): string {
  const cleanedPath = flattenDiffFilename(file.path);
  let stats = '';
  if (file.isUntracked) {
    stats = 'untracked';
  } else if (file.isBinary) {
    stats = 'Binary file';
  } else if (file.isLargeFile) {
    stats = 'Large file modified';
  } else {
    const parts: string[] = [];
    if (file.linesAdded > 0) parts.push(`+${file.linesAdded}`);
    if (file.linesRemoved > 0) parts.push(`-${file.linesRemoved}`);
    if (file.isTruncated) parts.push('truncated');
    stats = parts.join(' ');
  }
  const suffix = stats ? `, ${stats}` : '';
  return `${cleanedPath}${suffix}, ${index + 1} of ${total}, selected`;
}

type Props = {
  files: DiffFile[];
  defaultFocusIndex?: number;
  selectedIndex?: number;
  onFocus?: (index: number) => void;
  onSelect?: (index: number) => void;
};

function getFileStatsTextLength(file: DiffFile): number {
  if (file.isUntracked) return 'untracked'.length;
  if (file.isBinary) return 'Binary file'.length;
  if (file.isLargeFile) return 'Large file modified'.length;
  const parts: string[] = [];
  if (file.linesAdded > 0) parts.push(`+${file.linesAdded}`);
  if (file.linesRemoved > 0) parts.push(`-${file.linesRemoved}`);
  let len = parts.join(' ').length;
  if (file.isTruncated) len += ' (truncated)'.length;
  return len;
}

export function DiffFileList({ files, defaultFocusIndex, selectedIndex, onFocus, onSelect }: Props): React.ReactNode {
  const terminalSize = useTerminalSize();
  const { columns } = useModalOrTerminalSize(terminalSize);
  const isScreenReader = useContext(AccessibilityContext) || isScreenReaderModeEnabled();
  const initialFocus = defaultFocusIndex ?? selectedIndex ?? 0;
  const [focusedIndex, setFocusedIndex] = useState(initialFocus);
  const lastAnnouncedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isScreenReader) return;
    const file = files[focusedIndex];
    if (!file) return;
    const message = formatDiffFileAnnouncement(file, focusedIndex, files.length);
    if (lastAnnouncedRef.current !== message) {
      lastAnnouncedRef.current = message;
      announceForScreenReader(message);
    }
  }, [isScreenReader, files, focusedIndex]);

  const rowWidth = Math.max(28, columns - 6);

  const options = useMemo(
    () =>
      files.map((file, index) => {
        const isSelected = index === focusedIndex;
        const cleanedPath = flattenDiffFilename(file.path);
        const statsWidth = getFileStatsTextLength(file);
        const maxPathWidth = Math.max(20, rowWidth - statsWidth - 2);
        const displayPath = truncateStartToWidth(cleanedPath, maxPathWidth);
        const gapWidth = Math.max(1, rowWidth - stringWidth(displayPath) - statsWidth);

        return {
          value: file.path,
          label: (
            <>
              {displayPath}
              {' '.repeat(gapWidth)}
              <FileStats file={file} isSelected={isSelected} />
            </>
          ),
        };
      }),
    [files, focusedIndex, rowWidth],
  );

  if (files.length === 0) {
    return <Text dimColor>No changed files</Text>;
  }

  return (
    <ItemList
      options={options}
      visibleOptionCount={VISIBLE_FILE_COUNT}
      defaultFocusIndex={initialFocus}
      onFocus={index => {
        setFocusedIndex(index);
        onFocus?.(index);
      }}
      onSelect={onSelect}
      onUpFromFirst={() => {}}
    />
  );
}

function FileStats({ file, isSelected }: { file: DiffFile; isSelected: boolean }): React.ReactNode {
  if (file.isUntracked) {
    return (
      <Text color="text" dimColor={!isSelected} italic>
        untracked
      </Text>
    );
  }
  if (file.isBinary) {
    return (
      <Text color="text" dimColor={!isSelected} italic>
        Binary file
      </Text>
    );
  }
  if (file.isLargeFile) {
    return (
      <Text color="text" dimColor={!isSelected} italic>
        Large file modified
      </Text>
    );
  }
  return (
    <Text color="text">
      {file.linesAdded > 0 && (
        <Text color="diffAddedWord" bold={isSelected}>
          +{file.linesAdded}
        </Text>
      )}
      {file.linesAdded > 0 && file.linesRemoved > 0 && ' '}
      {file.linesRemoved > 0 && (
        <Text color="diffRemovedWord" bold={isSelected}>
          -{file.linesRemoved}
        </Text>
      )}
      {file.isTruncated && (
        <Text color="text" dimColor={!isSelected}>
          {' '}
          (truncated)
        </Text>
      )}
    </Text>
  );
}
