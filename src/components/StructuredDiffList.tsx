import type { StructuredPatchHunk } from 'diff';
import * as React from 'react';
import { Box, NoSelect, Text } from '@anthropic/ink';
import { useSettings } from '../hooks/useSettings.js';
import { intersperse } from '../utils/array.js';
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js';
import { expectColorDiff } from './StructuredDiff/colorDiff.js';
import { computeSharedDiffBlockWidth, isLargeStructuredDiff, StructuredDiff } from './StructuredDiff.js';

export { computeSharedDiffBlockWidth, isLargeStructuredDiff } from './StructuredDiff.js';

type Props = {
  hunks: StructuredPatchHunk[];
  dim: boolean;
  width: number;
  filePath: string;
  firstLine: string | null;
  fileContent?: string;
  /** Official 2.1.336 (#140): when false (default), diffs >4000 wrapped lines collapse with ctrl+o hint. */
  verbose?: boolean;
  expanded?: boolean;
};

/** Renders a list of diff hunks with ellipsis separators between them. */
export function StructuredDiffList({
  hunks,
  dim,
  width,
  filePath,
  firstLine,
  fileContent,
  verbose = false,
  expanded = false,
}: Props): React.ReactNode {
  const settings = useSettings();
  const isScreenReader = isScreenReaderModeEnabled();
  // Official 2.1.336 (#140): avoid freezing on huge unexpanded diffs (> 4000 wrapped lines).
  if (!verbose && !expanded && isLargeStructuredDiff(hunks)) {
    const totalLines = hunks.reduce((sum, h) => sum + h.lines.length, 0);
    return <Text dimColor>… +{totalLines} lines (ctrl+o to expand)</Text>;
  }
  // Official 2.1.337 (#317): share a single blockWidth across >500 total lines /
  // thousands of small hunks when syntax highlighting is disabled or unavailable.
  const blockWidth = computeSharedDiffBlockWidth(hunks, width, {
    isScreenReader,
    syntaxHighlightingDisabled: settings.syntaxHighlightingDisabled ?? false,
    hasColorDiff: expectColorDiff() !== null,
  });
  return intersperse(
    hunks.map((hunk, idx) => (
      <Box flexDirection="column" key={`hunk-${idx}`}>
        <StructuredDiff
          patch={hunk}
          dim={dim}
          width={width}
          filePath={filePath}
          firstLine={firstLine}
          fileContent={fileContent}
          blockWidth={blockWidth}
        />
      </Box>
    )),
    i => (
      <NoSelect fromLeftEdge key={`ellipsis-${i}`}>
        <Text dimColor>...</Text>
      </NoSelect>
    ),
  );
}
