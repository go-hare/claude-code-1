import * as React from 'react';
import { useMemo } from 'react';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { Ansi, Text } from '@anthropic/ink';
import { createHyperlink } from '../../utils/hyperlink.js';

import { isOutputLineTruncated, renderTruncatedContent, tryFormatJson } from '../../utils/terminal.js';
import { MessageResponse } from '../MessageResponse.js';
import { InVirtualListContext } from '../messageActions.js';
import { useExpandShellOutput } from './ExpandShellOutputContext.js';

export { isOutputLineTruncated as isFormattedOutputLineTruncated, tryFormatJson };

const MAX_JSON_FORMAT_LENGTH = 10_000;

export function tryJsonFormatContent(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  if (normalized.length > MAX_JSON_FORMAT_LENGTH) {
    return normalized;
  }
  const allLines = normalized.split('\n');
  return allLines.map(tryFormatJson).join('\n');
}

// Match http(s) URLs inside output text, excluding quotes, whitespace, and control chars.
const URL_IN_JSON =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: densable GHn URL matcher excludes control chars
  /https?:\/\/[^\s"'<>\\\x00-\x1f]+/g;
const MAX_LINKIFY_LENGTH = 100_000;
const OSC8_PREFIX = '\x1b]8;;';

export function linkifyUrlsInText(content: string): string {
  if (content.length > MAX_LINKIFY_LENGTH) {
    return content;
  }
  const linkifyLine = (line: string) => line.replace(URL_IN_JSON, url => createHyperlink(url));
  if (!content.includes(OSC8_PREFIX)) {
    return linkifyLine(content);
  }
  return content
    .split('\n')
    .map(line => (line.includes(OSC8_PREFIX) ? line : linkifyLine(line)))
    .join('\n');
}

export function OutputLine({
  content,
  verbose,
  isError,
  isWarning,
  linkifyUrls = true,
}: {
  content: string;
  verbose: boolean;
  isError?: boolean;
  isWarning?: boolean;
  linkifyUrls?: boolean;
}): React.ReactNode {
  const { columns } = useTerminalSize();
  // Context-based expansion for latest user shell output (from ! commands)
  const expandShellOutput = useExpandShellOutput();
  const inVirtualList = React.useContext(InVirtualListContext);

  // Show full output if verbose mode OR if this is the latest user shell output
  const shouldShowFull = verbose || expandShellOutput;

  const formattedContent = useMemo(() => {
    let formatted = tryJsonFormatContent(content);
    if (linkifyUrls) {
      formatted = linkifyUrlsInText(formatted);
    }
    if (shouldShowFull) {
      return stripUnderlineAnsi(formatted);
    }
    return stripUnderlineAnsi(renderTruncatedContent(formatted, columns, inVirtualList));
  }, [content, shouldShowFull, columns, linkifyUrls, inVirtualList]);

  const color = isError ? 'error' : isWarning ? 'warning' : undefined;

  return (
    <MessageResponse>
      <Text color={color}>
        <Ansi>{formattedContent}</Ansi>
      </Text>
    </MessageResponse>
  );
}

/**
 * Official 2.1.334 (#493) `d`: remove only standalone underline (`4`) SGR
 * parameters while keeping all other parameters in the same sequence intact
 * and skipping 256-color (`38;5;N` / `48;5;N` / `58;5;N`) and truecolor
 * (`38;2;R;G;B` / `48;2;R;G;B` / `58;2;R;G;B`) tuples verbatim so color index
 * or channel value `4` is never mistaken for underline.
 */
export function stripUnderlineAnsi(content: string): string {
  return content.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI SGR regex
    /\x1b\[([0-9;]*)m/g,
    (full: string, params: string) => {
      const parts = params.split(';');
      const kept: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        const param = parts[i]!;
        if (param === '4') continue;
        const span = !/^[345]8$/.test(param) ? 1 : parts[i + 1] === '5' ? 3 : parts[i + 1] === '2' ? 5 : 1;
        kept.push(...parts.slice(i, i + span));
        i += span - 1;
      }
      if (kept.length === parts.length) return full;
      return kept.length === 0 ? '' : `\x1b[${kept.join(';')}m`;
    },
  );
}
