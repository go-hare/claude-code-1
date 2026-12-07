import type { StructuredPatchHunk } from 'diff';
import * as React from 'react';
import { useMemo } from 'react';
import { fastDiffWordsWithSpace } from 'src/utils/diff.js';
import type { ThemeName } from 'src/utils/theme.js';
import { Box, NoSelect, Text, stringWidth, useTheme, wrapText } from '@anthropic/ink';

/*
 * StructuredDiffFallback Component: Word-Level Diff Highlighting Example
 *
 * This component shows diff changes with word-level highlighting. Here's a walkthrough:
 *
 * Example:
 * ```
 * // Original code
 * function oldName(param) {
 *   return param.oldProperty;
 * }
 *
 * // Changed code
 * function newName(param) {
 *   return param.newProperty;
 * }
 * ```
 *
 * Processing flow:
 * 1. Component receives a patch with lines including '+' and '-' prefixes
 * 2. Lines are transformed into objects with type (add/remove/nochange)
 * 3. Related add/remove lines are paired (e.g., oldName with newName)
 * 4. Word-level diffing identifies specific changed parts:
 *    [
 *      { value: 'function ', added: undefined, removed: undefined },  // Common
 *      { value: 'oldName', removed: true },                           // Removed
 *      { value: 'newName', added: true },                             // Added
 *      { value: '(param) {', added: undefined, removed: undefined }   // Common
 *    ]
 * 5. Renders with enhanced highlighting:
 *    - Common parts are shown normally
 *    - Removed words get a darker red background
 *    - Added words get a darker green background
 *
 * This produces a visually clear diff where users can see exactly which words
 * changed rather than just which lines were modified.
 */

// Define DiffLine interface to be used throughout the file
interface DiffLine {
  code: string;
  type: 'add' | 'remove' | 'nochange' | 'note';
  i: number;
  originalCode: string;
  truncatedChars?: number;
  wordDiff?: boolean; // Flag for word-level diffing
  matchedLine?: DiffLine;
}

// Line object type for internal functions
export interface LineObject {
  code: string;
  i: number;
  type: 'add' | 'remove' | 'nochange' | 'note';
  originalCode: string;
  truncatedChars?: number;
  wordDiff?: boolean;
  matchedLine?: LineObject;
}

// Type for word-level diff parts
interface DiffPart {
  added?: boolean;
  removed?: boolean;
  value: string;
}

type BlockRow = {
  type: 'add' | 'remove' | 'nochange';
  gutter: string;
  code: string | React.ReactNode[];
};

type Props = {
  patch: StructuredPatchHunk;
  dim: boolean;
  width: number;
  /** Gold 334 `Q` (#304): render large screen-reader diffs as a single Text block. */
  asSpokenText?: boolean;
  /** Gold 334 `Q` (#304): batch consecutive same-type rows into grouped blocks. */
  inBlocks?: boolean;
  /** Official 2.1.337 (#317, `KNo`): shared width ruler across >500 lines / multiple hunks. */
  blockWidth?: number;
};

function expandTabsForBlock(line: string, tabWidth = 4): string {
  if (!line.includes('\t')) return line;
  let out = '';
  let col = 0;
  for (const ch of line) {
    if (ch === '\t') {
      const spaces = tabWidth - (col % tabWidth);
      out += ' '.repeat(spaces);
      col += spaces;
    } else {
      out += ch;
      col += 1;
    }
  }
  return out;
}

// Threshold for when we show a full-line diff instead of word-level diffing
const CHANGE_THRESHOLD = 0.4;
/** Gold 334 `ze = 200` (#304): max rows per grouped block. */
const BLOCK_MAX_ROWS = 200;
/** Gold 334 `Dnt = 2000` (#304): cap per-line fallback rendering length. */
const MAX_DISPLAY_LINE_CHARS = 2000;
/** Gold 334 `zHt`: printable chars with predictable single-row wrapping in block mode. */
const BLOCK_SAFE_CHARS_RE =
  /^[\x20-\x7e\xa1-\xac\xae-\u024f\u0391-\u03a1\u03a3-\u03c9\u0400-\u045f\u2010-\u2027\u2190-\u21ff\u2500-\u259f\u3000-\u3029\u3041-\u3096\u309b-\u30ff\u4e00-\u9fff\uac00-\ud7a3\uff01-\uff9d]*$/;

function truncateDiffLine(rawLine: string, startOffset = 1): { code: string; truncatedChars: number } {
  const len = rawLine.length - startOffset;
  if (len <= MAX_DISPLAY_LINE_CHARS) {
    return { code: rawLine.slice(startOffset), truncatedChars: 0 };
  }
  const sliced = rawLine.slice(startOffset, startOffset + MAX_DISPLAY_LINE_CHARS);
  return { code: sliced, truncatedChars: len - sliced.length };
}

function formatTruncatedSuffix(truncatedChars: number): string {
  return ` \u2026 [+${truncatedChars} chars]`;
}

function isBlockRow(item: unknown): item is BlockRow {
  return typeof item === 'object' && item !== null && 'gutter' in item;
}

function bgColorForType(
  type: 'add' | 'remove' | 'nochange' | 'note',
  dim: boolean,
): 'diffAdded' | 'diffAddedDimmed' | 'diffRemoved' | 'diffRemovedDimmed' | undefined {
  if (type === 'add') return dim ? 'diffAddedDimmed' : 'diffAdded';
  if (type === 'remove') return dim ? 'diffRemovedDimmed' : 'diffRemoved';
  return undefined;
}

export function StructuredDiffFallback({
  patch,
  dim,
  width,
  asSpokenText = false,
  inBlocks = false,
  blockWidth,
}: Props): React.ReactNode {
  const [theme] = useTheme();
  const effectiveWidth = blockWidth ?? width;
  const effectiveInBlocks = inBlocks || blockWidth !== undefined;
  const diff = useMemo(
    () => formatDiff(patch.lines, patch.oldStart, effectiveWidth, dim, theme, asSpokenText, effectiveInBlocks),
    [patch.lines, patch.oldStart, effectiveWidth, dim, theme, asSpokenText, effectiveInBlocks],
  );

  if (asSpokenText) {
    return <Text>{diff}</Text>;
  }

  return (
    <Box flexDirection="column" flexGrow={1}>
      {diff.map((node, i) => (
        <Box key={i}>{node}</Box>
      ))}
    </Box>
  );
}

// Transform lines to line objects with type information
export function transformLinesToObjects(lines: string[]): LineObject[] {
  return lines.map(raw => {
    const type: LineObject['type'] = raw.startsWith('+')
      ? 'add'
      : raw.startsWith('-')
        ? 'remove'
        : raw.startsWith('\\')
          ? 'note'
          : 'nochange';
    const { code, truncatedChars } = truncateDiffLine(raw, 1);
    return {
      code,
      i: 0,
      type,
      originalCode: code,
      truncatedChars,
    };
  });
}

// Group adjacent add/remove lines for word-level diffing
export function processAdjacentLines(lineObjects: LineObject[]): LineObject[] {
  const processedLines: LineObject[] = [];
  let i = 0;

  while (i < lineObjects.length) {
    const current = lineObjects[i];
    if (!current) {
      i++;
      continue;
    }

    // Find a sequence of remove followed by add (possible word-level diff candidates)
    if (current.type === 'remove') {
      const removeLines: LineObject[] = [current];
      let j = i + 1;

      // Collect consecutive remove lines
      while (j < lineObjects.length && lineObjects[j]?.type === 'remove') {
        const line = lineObjects[j];
        if (line) {
          removeLines.push(line);
        }
        j++;
      }

      // Official 2.1.326 (#225): skip an intervening "\ No newline at end of file"
      // note between removed and added lines so word-diff pairing still works.
      const noteBetween = lineObjects[j]?.type === 'note' ? lineObjects[j++] : undefined;

      // Check if there are add lines following the remove lines
      const addLines: LineObject[] = [];
      while (j < lineObjects.length && lineObjects[j]?.type === 'add') {
        const line = lineObjects[j];
        if (line) {
          addLines.push(line);
        }
        j++;
      }

      // If we have both remove and add lines, perform word-level diffing
      if (removeLines.length > 0 && addLines.length > 0) {
        // For word diffing, we'll compare each pair of lines or the closest available match
        const pairCount = Math.min(removeLines.length, addLines.length);

        // Add paired lines with word diff info
        for (let k = 0; k < pairCount; k++) {
          const removeLine = removeLines[k];
          const addLine = addLines[k];

          if (removeLine && addLine) {
            removeLine.wordDiff = true;
            addLine.wordDiff = true;

            // Store the matched pair for later word diffing
            removeLine.matchedLine = addLine;
            addLine.matchedLine = removeLine;
          }
        }

        // Add all remove lines (both paired and unpaired)
        processedLines.push(...removeLines.filter(Boolean));
        if (noteBetween) {
          processedLines.push(noteBetween);
        }

        // Then add all add lines (both paired and unpaired)
        processedLines.push(...addLines.filter(Boolean));

        i = j; // Skip all the lines we've processed
      } else {
        // Gold 334 `Fe` (#304): emit the entire delete-only run at once so
        // large deletion blocks stay O(N) instead of O(N^2).
        for (const line of removeLines) {
          processedLines.push(line);
        }
        i += removeLines.length;
      }
    } else {
      // Not a remove line, just add it
      processedLines.push(current);
      i++;
    }
  }

  return processedLines;
}

// Calculate word-level diffs between two text strings
export function calculateWordDiffs(oldText: string, newText: string): DiffPart[] {
  // Gold 334 `qe` (#304/#310): uses fast word-with-space diff (`d8l`)
  return fastDiffWordsWithSpace(oldText, newText);
}

// Process word-level diffs with manual wrapping support
function generateWordDiffElements(
  item: DiffLine,
  width: number,
  maxWidth: number,
  dim: boolean,
  overrideTheme?: ThemeName,
  blockType?: 'add' | 'remove',
): Array<React.ReactNode | BlockRow> | null {
  const { type, i, wordDiff, matchedLine, originalCode } = item;

  if (!wordDiff || !matchedLine) {
    return null; // This function only handles word-level diff rendering
  }

  const removedLineText = type === 'remove' ? originalCode : matchedLine.originalCode;
  const addedLineText = type === 'remove' ? matchedLine.originalCode : originalCode;

  const wordDiffs = calculateWordDiffs(removedLineText, addedLineText);

  // Check if we should use word-level diffing
  const totalLength = removedLineText.length + addedLineText.length;
  const changedLength = wordDiffs
    .filter(part => part.added || part.removed)
    .reduce((sum, part) => sum + part.value.length, 0);
  const changeRatio = totalLength > 0 ? changedLength / totalLength : 1;

  if (changeRatio > CHANGE_THRESHOLD || dim) {
    return null; // Fall back to standard rendering for major changes
  }

  // Calculate available width for content
  const diffPrefix = type === 'add' ? '+' : '-';
  const diffPrefixWidth = diffPrefix.length;
  const availableContentWidth = Math.max(1, width - maxWidth - 1 - diffPrefixWidth);

  // Manually wrap the word diff parts with better space efficiency
  const wrappedLines: { content: React.ReactNode[]; contentWidth: number }[] = [];
  let currentLine: React.ReactNode[] = [];
  let currentLineWidth = 0;

  wordDiffs.forEach((part, partIndex) => {
    // Determine if this part should be shown for this line type
    let shouldShow = false;
    let partBgColor: 'diffAddedWord' | 'diffRemovedWord' | undefined;

    if (type === 'add') {
      if (part.added) {
        shouldShow = true;
        partBgColor = 'diffAddedWord';
      } else if (!part.removed) {
        shouldShow = true;
      }
    } else if (type === 'remove') {
      if (part.removed) {
        shouldShow = true;
        partBgColor = 'diffRemovedWord';
      } else if (!part.added) {
        shouldShow = true;
      }
    }

    if (!shouldShow) return;

    // Use wrapText to wrap this individual part if it's long
    const partWrapped = wrapText(part.value, availableContentWidth, 'wrap');
    const partLines = partWrapped.split('\n');

    partLines.forEach((partLine, lineIdx) => {
      if (!partLine) return;

      // Check if we need to start a new line
      if (lineIdx > 0 || currentLineWidth + stringWidth(partLine) > availableContentWidth) {
        if (currentLine.length > 0) {
          wrappedLines.push({
            content: [...currentLine],
            contentWidth: currentLineWidth,
          });
          currentLine = [];
          currentLineWidth = 0;
        }
      }

      currentLine.push(
        <Text key={`part-${partIndex}-${lineIdx}`} backgroundColor={partBgColor}>
          {partLine}
        </Text>,
      );

      currentLineWidth += stringWidth(partLine);
    });
  });

  if (currentLine.length > 0) {
    wrappedLines.push({ content: currentLine, contentWidth: currentLineWidth });
  }

  const truncatedSuffix =
    item.truncatedChars && item.truncatedChars > 0 ? formatTruncatedSuffix(item.truncatedChars) : '';
  let truncatedLineIdx = -1;
  const lastWrapped = wrappedLines.at(-1);
  if (truncatedSuffix && lastWrapped !== undefined) {
    if (lastWrapped.contentWidth + stringWidth(truncatedSuffix) > availableContentWidth) {
      wrappedLines.push({ content: [], contentWidth: 0 });
    }
    truncatedLineIdx = wrappedLines.length - 1;
  }

  // Render each wrapped line as a separate Text element or BlockRow
  return wrappedLines.map(({ content, contentWidth }, lineIndex) => {
    const key = `${type}-${i}-${lineIndex}`;
    const lineBgColor =
      type === 'add' ? (dim ? 'diffAddedDimmed' : 'diffAdded') : dim ? 'diffRemovedDimmed' : 'diffRemoved';
    const lineNum = lineIndex === 0 ? i : undefined;
    const lineNumStr = (lineNum !== undefined ? lineNum.toString().padStart(maxWidth) : ' '.repeat(maxWidth)) + ' ';
    if (blockType) {
      return { type: blockType, gutter: lineNumStr + diffPrefix, code: content };
    }
    const suffix = lineIndex === truncatedLineIdx ? truncatedSuffix : '';
    // Calculate padding to fill the entire terminal width
    const usedWidth = lineNumStr.length + diffPrefixWidth + contentWidth + stringWidth(suffix);
    const padding = Math.max(0, width - usedWidth);

    return (
      <Box key={key} flexDirection="row">
        {/* densable 2.1.212 #29: keep gutter (line# + marker) from shrinking away */}
        <NoSelect fromLeftEdge flexShrink={0}>
          <Text color={overrideTheme ? 'text' : undefined} backgroundColor={lineBgColor} dimColor={dim}>
            {lineNumStr}
            {diffPrefix}
          </Text>
        </NoSelect>
        <Text color={overrideTheme ? 'text' : undefined} backgroundColor={lineBgColor} dimColor={dim}>
          {content}
          {suffix ? <Text dimColor>{suffix}</Text> : null}
          {' '.repeat(padding)}
        </Text>
      </Box>
    );
  });
}

export function formatDiff(
  lines: string[],
  startingLineNumber: number,
  width: number,
  dim: boolean,
  overrideTheme?: ThemeName,
  asSpokenText = false,
  inBlocks = false,
): React.ReactNode[] {
  // Ensure width is at least 1 to prevent rendering issues with very narrow terminals
  const safeWidth = Math.max(1, Math.floor(width));

  // Step 1: Transform lines to line objects with type information
  const lineObjects = transformLinesToObjects(lines);

  // Step 2: Group adjacent add/remove lines for word-level diffing
  const processedLines = processAdjacentLines(lineObjects);

  // Step 3: Number the diff lines
  const ls = numberDiffLines(processedLines, startingLineNumber);

  // Find max line number width for alignment
  let maxLineNumber = 0;
  for (const item of ls) {
    if (item.i > maxLineNumber) maxLineNumber = item.i;
  }
  const maxWidth = Math.max(maxLineNumber.toString().length + 1, 0);
  const blockContentWidth = safeWidth - maxWidth - 2;

  // Step 4: Render formatting
  const rawItems: Array<React.ReactNode | BlockRow> = ls.flatMap(
    (item, itemIndex): Array<React.ReactNode | BlockRow> => {
      const { type, code, i, wordDiff, matchedLine } = item;
      // Official 2.1.337 (#317): normalize tabs to spaces before checking the
      // ASCII/block-safe regex so diffs containing tabs stay on the fast block path.
      const blockType: 'add' | 'remove' | 'nochange' | undefined =
        inBlocks &&
        blockContentWidth > 1 &&
        type !== 'note' &&
        (item.truncatedChars ?? 0) === 0 &&
        BLOCK_SAFE_CHARS_RE.test(code.replaceAll('\t', ' ')) &&
        BLOCK_SAFE_CHARS_RE.test(item.originalCode.replaceAll('\t', ' '))
          ? type
          : undefined;

      // Handle word-level diffing for add/remove pairs (skipped in asSpokenText mode)
      if (wordDiff && matchedLine && !asSpokenText) {
        const wordDiffElements = generateWordDiffElements(
          item,
          safeWidth,
          maxWidth,
          dim,
          overrideTheme,
          blockType === 'add' || blockType === 'remove' ? blockType : undefined,
        );

        // word-diff might refuse (e.g. due to lines being substantially different) in which
        // case we'll fall through to normal rendering below
        if (wordDiffElements !== null) {
          return wordDiffElements;
        }
      }

      // Standard rendering for lines without word diffing or as fallback
      // Calculate available width accounting for line number + space + diff prefix
      const diffPrefixWidth = 2; // "  " for unchanged, "+ " or "- " for changes
      const availableContentWidth = Math.max(1, safeWidth - maxWidth - 1 - diffPrefixWidth); // -1 for space after line number
      const displayCode = blockType ? expandTabsForBlock(code) : code;
      const wrappedText = wrapText(displayCode, availableContentWidth, 'wrap');
      const wrappedLines = wrappedText.split('\n');
      const truncatedSuffix =
        item.truncatedChars && item.truncatedChars > 0 ? formatTruncatedSuffix(item.truncatedChars) : '';
      let truncatedLineIdx = -1;
      const lastLine = wrappedLines.at(-1);
      if (truncatedSuffix && lastLine !== undefined) {
        if (stringWidth(lastLine) + stringWidth(truncatedSuffix) > availableContentWidth) {
          wrappedLines.push('');
        }
        truncatedLineIdx = wrappedLines.length - 1;
      }

      return wrappedLines.flatMap((line, lineIndex): Array<React.ReactNode | BlockRow> => {
        const key = type === 'note' ? `note-${itemIndex}-${lineIndex}` : `${type}-${i}-${lineIndex}`;
        const lineNum = lineIndex === 0 && type !== 'note' ? i : undefined;
        const lineNumStr = (lineNum !== undefined ? lineNum.toString().padStart(maxWidth) : ' '.repeat(maxWidth)) + ' ';
        const sigil = type === 'add' ? '+' : type === 'remove' ? '-' : type === 'note' ? '\\' : ' ';
        const suffix = lineIndex === truncatedLineIdx ? truncatedSuffix : '';

        if (asSpokenText) {
          const out: string[] = [
            `${itemIndex + lineIndex === 0 ? '' : '\n'}${lineNumStr}${sigil}${line ? ` ${line}` : ''}`,
          ];
          if (suffix) out.push(` ${suffix}`);
          return out;
        }

        if (blockType) {
          return [{ type: blockType, gutter: lineNumStr + sigil, code: line }];
        }

        // Calculate padding to fill the entire terminal width
        const contentWidth = lineNumStr.length + 1 + stringWidth(line) + stringWidth(suffix); // lineNum + sigil + code
        const padding = Math.max(0, safeWidth - contentWidth);

        const bgColor = bgColorForType(type, dim);

        // Official 2.1.326 (#219): only force theme `text` foreground when the row
        // paints an explicit diff background; on transparent context/note rows,
        // leave foreground undefined so the terminal's own contrasting fg is used
        // even when the theme and terminal background differ.
        const rowTextColor = bgColor && overrideTheme ? 'text' : undefined;

        // Gutter (line number + sigil) is wrapped in <NoSelect> so fullscreen
        // text selection yields clean code. bgColor carries across both boxes
        // so the visual continuity (solid red/green bar) is unchanged.
        return [
          <Box key={key} flexDirection="row">
            {/* densable 2.1.212 #29: flexShrink:0 preserves line numbers + +/- markers */}
            <NoSelect fromLeftEdge flexShrink={0}>
              <Text
                color={rowTextColor}
                backgroundColor={bgColor}
                dimColor={dim || type === 'nochange' || type === 'note'}
              >
                {lineNumStr}
                {sigil}
              </Text>
            </NoSelect>
            <Text color={rowTextColor} backgroundColor={bgColor} dimColor={dim || type === 'note'}>
              {line}
              {suffix ? <Text dimColor>{suffix}</Text> : null}
              {' '.repeat(padding)}
            </Text>
          </Box>,
        ];
      });
    },
  );

  if (!inBlocks) {
    return rawItems as React.ReactNode[];
  }

  // Gold 334 `Se` (#304): coalesce consecutive same-type BlockRows into chunks
  // of up to BLOCK_MAX_ROWS (200) to avoid O(N) Box/Yoga tree blowup.
  const out: React.ReactNode[] = [];
  let pending: BlockRow[] = [];
  rawItems.forEach((item, idx) => {
    if (!isBlockRow(item)) {
      out.push(item);
      return;
    }
    pending.push(item);
    const next = rawItems[idx + 1];
    if (pending.length < BLOCK_MAX_ROWS && isBlockRow(next) && next.type === item.type) {
      return;
    }
    const bgColor = bgColorForType(item.type, dim);
    const rowTextColor = bgColor && overrideTheme ? 'text' : undefined;
    const batch = pending;
    pending = [];
    out.push(
      <Box key={`block-${idx}`} flexDirection="row" height={batch.length}>
        <NoSelect fromLeftEdge flexShrink={0}>
          <Text
            color={rowTextColor}
            backgroundColor={bgColor}
            dimColor={dim || item.type === 'nochange'}
            wrap="truncate-end"
          >
            {batch.map(r => r.gutter).join('\n')}
          </Text>
        </NoSelect>
        <Box width={blockContentWidth} backgroundColor={bgColor}>
          <Text color={rowTextColor} backgroundColor={bgColor} dimColor={dim} wrap="truncate-end">
            {batch.map((r, j) =>
              typeof r.code === 'string' ? `${j === 0 ? '' : '\n'}${r.code}` : [j === 0 ? '' : '\n', ...r.code],
            )}
          </Text>
        </Box>
      </Box>,
    );
  });
  return out;
}

export function numberDiffLines(diff: LineObject[], startLine: number): DiffLine[] {
  let i = startLine;
  const result: DiffLine[] = [];
  // Gold 334 (#304): index cursor avoids O(N^2) Array.shift() on large diffs.
  let idx = 0;

  while (idx < diff.length) {
    const current = diff[idx++]!;
    const { code, type, originalCode, truncatedChars, wordDiff, matchedLine } = current;
    const line: DiffLine = {
      code,
      type,
      i,
      originalCode,
      truncatedChars,
      wordDiff,
      matchedLine,
    };

    // Update counters based on change type
    switch (type) {
      case 'nochange':
        i++;
        result.push(line);
        break;
      case 'note':
        // Official 2.1.326 (#225): "\ No newline at end of file" does not take a line number.
        result.push({ ...line, i: 0 });
        break;
      case 'add':
        i++;
        result.push(line);
        break;
      case 'remove': {
        result.push(line);
        let numRemoved = 0;
        while (diff[idx]?.type === 'remove') {
          i++;
          const next = diff[idx++]!;
          result.push({
            code: next.code,
            type: next.type,
            i,
            originalCode: next.originalCode,
            truncatedChars: next.truncatedChars,
            wordDiff: next.wordDiff,
            matchedLine: next.matchedLine,
          });
          numRemoved++;
        }
        i -= numRemoved;
        break;
      }
    }
  }

  return result;
}
