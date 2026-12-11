import type { StructuredPatchHunk } from 'diff';
import * as React from 'react';
import { Suspense, use, useState } from 'react';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { Box, Text } from '@anthropic/ink';
import type { FileEdit } from 'src/tools/FileEditTool/types.js';
import { findActualString } from 'src/tools/FileEditTool/utils.js';
import { adjustHunkLineNumbers, CONTEXT_LINES, getPatchForDisplay } from '../utils/diff.js';
import { logError } from '../utils/log.js';
import { CHUNK_SIZE, openForScan, readCapped, scanForContext } from '../utils/readEditContext.js';
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js';
import { firstLineOf } from '../utils/stringUtils.js';
import { isLargeStructuredDiff, StructuredDiffList } from './StructuredDiffList.js';

/** Official 2.1.341 (#217): max diff lines rendered inline in FileEditToolDiff to prevent TUI freeze. */
export const FILE_EDIT_DIFF_MAX_LINES = 400;

export type CappedDiffResult = {
  hunks: StructuredPatchHunk[];
  omittedLines: number;
  truncated: boolean;
};

/**
 * Official 2.1.341 (#217): Cap huge diffs before passing to StructuredDiffList
 * (which renders with `expanded`) so massive edits never freeze the TUI.
 */
export function capLargeDiffHunks(
  hunks: readonly StructuredPatchHunk[],
  maxLines: number = FILE_EDIT_DIFF_MAX_LINES,
): CappedDiffResult {
  const totalLines = hunks.reduce((sum, h) => sum + h.lines.length, 0);
  if (totalLines <= maxLines && !isLargeStructuredDiff(hunks)) {
    return { hunks: hunks as StructuredPatchHunk[], omittedLines: 0, truncated: false };
  }
  const capped: StructuredPatchHunk[] = [];
  let kept = 0;
  for (const hunk of hunks) {
    if (kept >= maxLines) break;
    const remaining = maxLines - kept;
    if (hunk.lines.length <= remaining) {
      capped.push(hunk);
      kept += hunk.lines.length;
    } else {
      const slice = hunk.lines.slice(0, remaining);
      let oldCount = 0;
      let newCount = 0;
      for (const line of slice) {
        if (line.startsWith('-')) oldCount++;
        else if (line.startsWith('+')) newCount++;
        else if (!line.startsWith('\\')) {
          oldCount++;
          newCount++;
        }
      }
      capped.push({
        ...hunk,
        oldLines: oldCount,
        newLines: newCount,
        lines: slice,
      });
      kept += slice.length;
    }
  }
  const omittedLines = Math.max(0, totalLines - kept);
  return { hunks: capped, omittedLines, truncated: omittedLines > 0 || isLargeStructuredDiff(hunks) };
}

type Props = {
  file_path: string;
  edits: FileEdit[];
  /** densable Znu/phy remoteOldContent — when set, diff against this instead of disk. */
  remoteOldContent?: string;
  /** densable Znu/phy skipLocalRead — DualInk analog remote workspace. */
  skipLocalRead?: boolean;
};

type DiffData = {
  patch: StructuredPatchHunk[];
  firstLine: string | null;
  fileContent: string | undefined;
};

export function FileEditToolDiff(props: Props): React.ReactNode {
  // Snapshot on mount — the diff must stay consistent even if the file changes
  // while the dialog is open. useMemo on props.edits would re-read the file on
  // every render because callers pass fresh array literals.
  const [dataPromise] = useState(() =>
    loadDiffData(props.file_path, props.edits, props.remoteOldContent, props.skipLocalRead ?? false),
  );
  return (
    <Suspense fallback={<DiffFrame placeholder />}>
      <DiffBody promise={dataPromise} file_path={props.file_path} />
    </Suspense>
  );
}

function DiffBody({ promise, file_path }: { promise: Promise<DiffData>; file_path: string }): React.ReactNode {
  const { patch, firstLine, fileContent } = use(promise);
  const { columns } = useTerminalSize();
  const { hunks, omittedLines, truncated } = capLargeDiffHunks(patch);
  return (
    <DiffFrame>
      <StructuredDiffList
        hunks={hunks}
        dim={false}
        width={columns}
        filePath={file_path}
        firstLine={firstLine}
        fileContent={truncated ? undefined : fileContent}
        expanded
      />
      {truncated && (
        <Text dimColor>
          … {omittedLines > 0 ? `+${omittedLines} more lines ` : ''}(large diff truncated to keep UI responsive)
        </Text>
      )}
    </DiffFrame>
  );
}

function DiffFrame({ children, placeholder }: { children?: React.ReactNode; placeholder?: boolean }): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Box
        borderColor="subtle"
        borderStyle={isScreenReaderModeEnabled() ? undefined : 'dashed'}
        flexDirection="column"
        borderLeft={false}
        borderRight={false}
        overflow="hidden"
      >
        {placeholder ? <Text dimColor>…</Text> : children}
      </Box>
    </Box>
  );
}

async function loadDiffData(
  file_path: string,
  edits: FileEdit[],
  remoteOldContent?: string,
  skipLocalRead = false,
): Promise<DiffData> {
  const valid = edits.filter(e => e.old_string != null && e.new_string != null);
  const single = valid.length === 1 ? valid[0]! : undefined;

  // densable phy: CHUNK_SIZE early-out only when no remote payload.
  // SedEditPermissionRequest passes the entire file as old_string. Scanning for
  // a needle ≥ CHUNK_SIZE allocates O(needle) for the overlap buffer — skip the
  // file read entirely and diff the inputs we already have.
  if (remoteOldContent === undefined && !skipLocalRead) {
    if (single && single.old_string.length >= CHUNK_SIZE) {
      return diffToolInputsOnly(file_path, [single]);
    }
  }

  try {
    if (remoteOldContent !== undefined) {
      const normalized = valid.map(e => normalizeEdit(remoteOldContent, e));
      return {
        patch: getPatchForDisplay({
          filePath: file_path,
          fileContents: remoteOldContent,
          edits: normalized,
        }),
        firstLine: firstLineOf(remoteOldContent),
        fileContent: remoteOldContent,
      };
    }
    if (skipLocalRead) {
      return diffToolInputsOnly(file_path, valid);
    }
    const handle = await openForScan(file_path);
    if (handle === null) return diffToolInputsOnly(file_path, valid);
    try {
      // Multi-edit and empty old_string genuinely need full-file for sequential
      // replacements — structuredPatch needs before/after strings. replace_all
      // routes through the chunked path below (shows first-occurrence window;
      // matches within the slice still replace via edit.replace_all).
      if (!single || single.old_string === '') {
        const file = await readCapped(handle);
        if (file === null) return diffToolInputsOnly(file_path, valid);
        const normalized = valid.map(e => normalizeEdit(file, e));
        return {
          patch: getPatchForDisplay({
            filePath: file_path,
            fileContents: file,
            edits: normalized,
          }),
          firstLine: firstLineOf(file),
          fileContent: file,
        };
      }

      const ctx = await scanForContext(handle, single.old_string, CONTEXT_LINES);
      if (ctx.truncated || ctx.content === '') {
        return diffToolInputsOnly(file_path, [single]);
      }
      const normalized = normalizeEdit(ctx.content, single);
      const hunks = getPatchForDisplay({
        filePath: file_path,
        fileContents: ctx.content,
        edits: [normalized],
      });
      return {
        patch: adjustHunkLineNumbers(hunks, ctx.lineOffset - 1),
        firstLine: ctx.lineOffset === 1 ? firstLineOf(ctx.content) : null,
        fileContent: ctx.content,
      };
    } finally {
      await handle.close();
    }
  } catch (e) {
    logError(e as Error);
    return diffToolInputsOnly(file_path, valid);
  }
}

function diffToolInputsOnly(filePath: string, edits: FileEdit[]): DiffData {
  return {
    patch: edits.flatMap(e =>
      getPatchForDisplay({
        filePath,
        fileContents: e.old_string,
        edits: [e],
      }),
    ),
    firstLine: null,
    fileContent: undefined,
  };
}

function normalizeEdit(fileContent: string, edit: FileEdit): FileEdit {
  const actualOld = findActualString(fileContent, edit.old_string) || edit.old_string;
  return { ...edit, old_string: actualOld };
}
