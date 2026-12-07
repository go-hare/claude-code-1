import type { StructuredPatchHunk } from 'diff';
import * as React from 'react';
import { memo, useMemo } from 'react';
import { useSettings } from '../hooks/useSettings.js';
import { Box, NoSelect, RawAnsi, Text, useTheme } from '@anthropic/ink';
import { intersperse } from '../utils/array.js';
import { isFullscreenEnvEnabled } from '../utils/fullscreen.js';
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js';
import sliceAnsi from '../utils/sliceAnsi.js';
import { getTheme, type ThemeName } from '../utils/theme.js';
import { expectColorDiff } from './StructuredDiff/colorDiff.js';
import { StructuredDiffFallback } from './StructuredDiff/Fallback.js';

function expandTabsInLine(line: string, tabWidth = 4): string {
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

function expandPatchTabs(patch: StructuredPatchHunk): StructuredPatchHunk {
  if (!patch.lines.some(line => line.includes('\t'))) return patch;
  return {
    ...patch,
    lines: patch.lines.map(line => line.slice(0, 1) + expandTabsInLine(line.slice(1))),
  };
}

type Props = {
  patch: StructuredPatchHunk;
  dim: boolean;
  filePath: string; // File path for language detection
  firstLine: string | null; // First line of file for shebang detection
  fileContent?: string; // Full file content for syntax context (multiline strings, etc.)
  width: number;
  skipHighlighting?: boolean; // Skip syntax highlighting
  /** Official 2.1.337 (#317, `KNo`): shared width ruler across >500 lines / multiple hunks. */
  blockWidth?: number;
};

// REPL.tsx renders <Messages> at two disjoint tree positions (transcript
// early-return vs prompt-mode nested in FullscreenLayout), so ctrl+o
// unmounts/remounts the entire message tree and React's memo cache is lost.
// Keep both the NAPI result AND the pre-split gutter/content columns at
// module level so the only work on remount is a WeakMap lookup plus two
// <ink-raw-ansi> leaves — not a fresh syntax highlight, nor N sliceAnsi
// calls + 6N Yoga nodes.
//
// PR #21439 (fullscreen default-on) made gutterWidth>0 the default path,
// reactivating the per-line <DiffLine> branch that PR #20378 had bypassed.
// Caching the split here restores the O(1)-leaves-per-diff invariant.
type CachedRender = {
  lines: string[];
  // Two RawAnsi columns replace what was N DiffLine rows. sliceAnsi work
  // moves from per-remount to cold-cache-only; parseToSpans is eliminated
  // entirely (RawAnsi bypasses Ansi parsing).
  gutterWidth: number;
  gutters: string[] | null;
  contents: string[] | null;
};
const RENDER_CACHE = new WeakMap<StructuredPatchHunk, Map<string, CachedRender>>();

// Gutter width matches the Rust module's layout: marker (1) + space +
// right-aligned line number (max_digits) + space. Depends only on patch
// identity (the WeakMap key), so it's cacheable alongside the NAPI output.
function computeGutterWidth(patch: StructuredPatchHunk): number {
  const maxLineNumber = Math.max(patch.oldStart + patch.oldLines - 1, patch.newStart + patch.newLines - 1, 1);
  return maxLineNumber.toString().length + 3; // marker + 2 padding spaces
}

/**
 * Official 2.1.326 (#219): on transparent-background rows (`\x1b[49m`), replace
 * ColorDiff/ColorFile's hardcoded theme-default foreground (Monokai `#f8f8f2`
 * or GitHub `#333333`) with terminal default foreground (`\x1b[39m`) so code
 * remains visible when the theme and terminal background differ.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI SGR match
const DEFAULT_FG_WITH_TRANSPARENT_BG_RE = /\x1b\[(?:38;2;248;248;242|38;2;51;51;51)m(?=\x1b\[49m)/g;

export function normalizeTransparentDiffForeground(line: string): string {
  return line.replace(DEFAULT_FG_WITH_TRANSPARENT_BG_RE, '\x1b[39m');
}

function renderColorDiff(
  patch: StructuredPatchHunk,
  firstLine: string | null,
  filePath: string,
  fileContent: string | null,
  theme: string,
  width: number,
  dim: boolean,
  splitGutter: boolean,
): CachedRender | null {
  // Official 2.1.326 (#225): hunks containing "\ No newline at end of file"
  // delegate to StructuredDiffFallback so the note line is never numbered as
  // a line of code or allowed to shift subsequent line numbers.
  if (patch.lines.some(line => line.startsWith('\\'))) {
    return null;
  }
  const ColorDiff = expectColorDiff();
  if (!ColorDiff) return null;
  const palette = getTheme(theme as ThemeName);

  // Defensive: if the gutter would eat the whole render width (narrow
  // terminal), skip the split. Rust already wraps to `width` so the
  // single-column output stays correct; we just lose noSelect. Without
  // this, sliceAnsi(line, gutterWidth) would return empty content and
  // RawAnsi(width<=0) is untested.
  const rawGutterWidth = splitGutter ? computeGutterWidth(patch) : 0;
  const gutterWidth = rawGutterWidth > 0 && rawGutterWidth < width ? rawGutterWidth : 0;

  const key = `${theme}|${width}|${dim ? 1 : 0}|${gutterWidth}|${firstLine ?? ''}|${filePath}|${palette.diffAdded}|${palette.diffRemoved}|${palette.diffAddedDimmed}|${palette.diffRemovedDimmed}|${palette.diffAddedWord}|${palette.diffRemovedWord}`;

  let perHunk = RENDER_CACHE.get(patch);
  const hit = perHunk?.get(key);
  if (hit) return hit;

  const rawLines = new ColorDiff(patch, firstLine, filePath, fileContent).render(theme, width, dim, palette);
  if (rawLines === null) return null;
  const lines = rawLines.map(normalizeTransparentDiffForeground);

  // Pre-split the gutter column once (cold-cache). sliceAnsi preserves
  // styles across the cut; the Rust module already pads the gutter to
  // gutterWidth so the narrow RawAnsi column's width matches its cells.
  let gutters: string[] | null = null;
  let contents: string[] | null = null;
  if (gutterWidth > 0) {
    gutters = lines.map(l => sliceAnsi(l, 0, gutterWidth));
    contents = lines.map(l => sliceAnsi(l, gutterWidth));
  }

  const entry: CachedRender = { lines, gutterWidth, gutters, contents };

  if (!perHunk) {
    perHunk = new Map();
    RENDER_CACHE.set(patch, perHunk);
  }
  // Cap the inner map: width is part of the key, so terminal resize while a
  // diff is visible accumulates a full render copy per distinct width. Four
  // variants (two widths × dim on/off) covers the steady state; beyond that
  // the user is actively resizing and old widths are stale.
  if (perHunk.size >= 4) perHunk.clear();
  perHunk.set(key, entry);
  return entry;
}

export const LARGE_FALLBACK_LINE_THRESHOLD = 500;
/** Official 2.1.336 (#140, `chunk-dm48p4c8.js` `ge = 4000`, `be = 60`): freeze guard threshold. */
export const LARGE_DIFF_WRAPPED_LINE_THRESHOLD = 4000;
export const LARGE_DIFF_WRAP_WIDTH = 60;
const LARGE_DIFF_LINE_CAP = 2000;

/**
 * Official 2.1.336 (#140): return true when `hunks` would exceed 4,000
 * estimated wrapped lines at width 60 so non-verbose unexpanded tool results
 * show line counts + `ctrl+o` expand hint instead of freezing the UI.
 */
export function isLargeStructuredDiff(hunks: readonly StructuredPatchHunk[]): boolean {
  let estimatedLines = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      estimatedLines += Math.max(1, Math.ceil(Math.min(line.length, LARGE_DIFF_LINE_CAP) / LARGE_DIFF_WRAP_WIDTH));
      if (estimatedLines > LARGE_DIFF_WRAPPED_LINE_THRESHOLD) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Official 2.1.337 (#317, `chunk-advsdg3v.js` `_Se`/`KNo`): count total lines
 * across all hunks and return a shared blockWidth when > 500 lines and syntax
 * highlighting is disabled/unavailable (and not screen-reader mode).
 */
export function computeSharedDiffBlockWidth(
  hunks: readonly StructuredPatchHunk[],
  width: number,
  options: { isScreenReader: boolean; syntaxHighlightingDisabled: boolean; hasColorDiff: boolean },
): number | undefined {
  let totalLines = 0;
  for (const hunk of hunks) {
    totalLines += hunk.lines.length;
    if (totalLines > LARGE_FALLBACK_LINE_THRESHOLD) break;
  }
  if (totalLines <= LARGE_FALLBACK_LINE_THRESHOLD) return undefined;
  if (options.isScreenReader) return undefined;
  if (!options.syntaxHighlightingDisabled && options.hasColorDiff) return undefined;
  return Math.max(1, Math.floor(width));
}

function sumLineLengths(total: number, line: string): number {
  return total + line.length;
}

export const StructuredDiff = memo(function StructuredDiff({
  patch,
  dim,
  filePath,
  firstLine,
  fileContent,
  width,
  skipHighlighting = false,
  blockWidth,
}: Props): React.ReactNode {
  const [theme] = useTheme();
  const settings = useSettings();
  const syntaxHighlightingDisabled = settings.syntaxHighlightingDisabled ?? false;
  const isScreenReader = isScreenReaderModeEnabled();
  const effectivePatch = useMemo(() => (isScreenReader ? expandPatchTabs(patch) : patch), [isScreenReader, patch]);

  // Ensure width is at least 1 to prevent crashes in the Rust NAPI module
  // which expects u32 (can't handle negative numbers)
  const safeWidth = Math.max(1, Math.floor(width));

  // Only split out a noSelect gutter in fullscreen mode — terminal native
  // selection is used otherwise and noSelect is meaningless. Both branches
  // are now O(1) Yoga leaves per diff on remount (2 vs 1), so this gate
  // only saves cold-cache sliceAnsi work when fullscreen is off.
  const splitGutter = isFullscreenEnvEnabled();

  const cached =
    skipHighlighting || syntaxHighlightingDisabled || isScreenReader
      ? null
      : renderColorDiff(patch, firstLine, filePath, fileContent ?? null, theme, safeWidth, dim, splitGutter);

  if (!cached) {
    // Gold 334 `vRe` (#304) + 337 `KNo` (#317): use grouped block rendering for
    // very long diffs (or when parent hoisted a shared blockWidth across >500
    // lines of small hunks) with syntax highlighting off.
    if (
      !isScreenReader &&
      (blockWidth !== undefined ||
        patch.lines.length > LARGE_FALLBACK_LINE_THRESHOLD ||
        patch.lines.reduce(sumLineLengths, 0) > LARGE_FALLBACK_LINE_THRESHOLD * safeWidth)
    ) {
      return (
        <Box flexDirection="column">
          <StructuredDiffFallback
            patch={effectivePatch}
            dim={dim}
            width={blockWidth ?? safeWidth}
            blockWidth={blockWidth}
            inBlocks
          />
        </Box>
      );
    }
    const asSpokenText = isScreenReader && patch.lines.length > LARGE_FALLBACK_LINE_THRESHOLD;
    return (
      <Box>
        <StructuredDiffFallback
          patch={effectivePatch}
          dim={dim}
          width={isScreenReader ? width - 1 : width}
          asSpokenText={asSpokenText}
        />
      </Box>
    );
  }

  const { lines, gutterWidth, gutters, contents } = cached;

  // Two-column layout: gutter (noSelect) + content. NoSelect marks the
  // Box's computed bounds non-selectable; RawAnsi's measure func sets
  // rawHeight=lines.length, so one tall leaf gets the same noSelect
  // coverage N per-row Boxes would — without the per-row Yoga cost.
  if (gutterWidth > 0 && gutters && contents) {
    // densable 2.1.212 #29: flexShrink:0 on gutter NoSelect so narrow layouts
    // cannot collapse line numbers / +/- markers to zero width.
    return (
      <Box flexDirection="row">
        <NoSelect fromLeftEdge flexShrink={0}>
          <RawAnsi lines={gutters} width={gutterWidth} />
        </NoSelect>
        <RawAnsi lines={contents} width={safeWidth - gutterWidth} />
      </Box>
    );
  }

  return (
    <Box>
      <RawAnsi lines={lines} width={safeWidth} />
    </Box>
  );
});

export function StructuredDiffList({
  hunks,
  dim,
  width,
  filePath,
  firstLine,
  fileContent,
  verbose = false,
  expanded = false,
}: {
  hunks: StructuredPatchHunk[];
  dim: boolean;
  width: number;
  filePath: string;
  firstLine: string | null;
  fileContent?: string;
  verbose?: boolean;
  expanded?: boolean;
}): React.ReactNode {
  const settings = useSettings();
  const isScreenReader = isScreenReaderModeEnabled();
  // Official 2.1.336 (#140): avoid freezing on huge unexpanded diffs (> 4000 wrapped lines).
  if (!verbose && !expanded && isLargeStructuredDiff(hunks)) {
    const totalLines = hunks.reduce((sum, h) => sum + h.lines.length, 0);
    return <Text dimColor>… +{totalLines} lines (ctrl+o to expand)</Text>;
  }
  // Official 2.1.337 (#317): hoist a single shared blockWidth ruler across
  // > 500 total lines (e.g. thousands of small hunks) when highlighting is off.
  const blockWidth = computeSharedDiffBlockWidth(hunks, width, {
    isScreenReader,
    syntaxHighlightingDisabled: settings.syntaxHighlightingDisabled ?? false,
    hasColorDiff: expectColorDiff() !== null,
  });
  return intersperse(
    hunks.map((patch, idx) => (
      <Box key={`hunk-${idx}`} flexDirection="column">
        <StructuredDiff
          patch={patch}
          dim={dim}
          width={width}
          filePath={filePath}
          firstLine={firstLine}
          fileContent={fileContent}
          blockWidth={blockWidth}
        />
      </Box>
    )),
    idx => (
      <NoSelect key={`ellipsis-${idx}`} fromLeftEdge>
        <Text dimColor>...</Text>
      </NoSelect>
    ),
  );
}
