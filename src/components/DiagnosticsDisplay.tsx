import { relative } from 'path';
import React from 'react';
import { Box, Text } from '@anthropic/ink';
import { DiagnosticTrackingService } from '../services/diagnosticTracking.js';
import type { Attachment } from '../utils/attachments.js';
import { getCwd } from '../utils/cwd.js';
import { CtrlOToExpand } from './CtrlOToExpand.js';
import { MessageResponse } from './MessageResponse.js';

type DiagnosticsAttachment = Extract<Attachment, { type: 'diagnostics' }>;

type DiagnosticsDisplayProps = {
  attachment: DiagnosticsAttachment;
  verbose: boolean;
  isTranscriptMode?: boolean;
};

/**
 * Official 2.1.333 #241 (`u_ = 100` in `Fm`): above 100 total diagnostics in
 * verbose / Ctrl+O transcript mode, collapse each file's diagnostics into a
 * single joined `<Text>` node instead of one `<MessageResponse><Text>` per item.
 */
export const COMPACT_DIAGNOSTICS_THRESHOLD = 100;

export function formatDiagnosticLine(
  diagnostic: DiagnosticsAttachment['files'][number]['diagnostics'][number],
): string {
  const severity = DiagnosticTrackingService.getSeveritySymbol(diagnostic.severity);
  const line = diagnostic.range.start.line + 1;
  const col = diagnostic.range.start.character + 1;
  const code = diagnostic.code ? ` [${diagnostic.code}]` : '';
  const source = diagnostic.source ? ` (${diagnostic.source})` : '';
  return `  ${severity} [Line ${line}:${col}] ${diagnostic.message}${code}${source}`.replace(/\r\n?|\n/g, '\n    ');
}

export function DiagnosticsDisplay({
  attachment,
  verbose,
  isTranscriptMode,
}: DiagnosticsDisplayProps): React.ReactNode {
  const files = DiagnosticTrackingService.sanitizeDiagnosticFiles(attachment.files);
  // Only show if there are diagnostics to report
  if (files.length === 0) return null;

  // Count total issues
  const totalIssues = files.reduce((sum, file) => sum + file.diagnostics.length, 0);

  const fileCount = files.length;

  if (verbose || isTranscriptMode) {
    // Show diagnostics in verbose mode (ctrl+o); join per-file above threshold (#241)
    return (
      <Box flexDirection="column">
        {files.map((file, fileIndex) => (
          <React.Fragment key={fileIndex}>
            <MessageResponse>
              <Text dimColor wrap="wrap">
                <Text bold>{relative(getCwd(), file.uri.replace('file://', '').replace('_claude_fs_right:', ''))}</Text>{' '}
                <Text dimColor>
                  {file.uri.startsWith('file://')
                    ? '(file://)'
                    : file.uri.startsWith('_claude_fs_right:')
                      ? '(claude_fs_right)'
                      : `(${file.uri.split(':')[0]})`}
                </Text>
                :
              </Text>
            </MessageResponse>
            {totalIssues > COMPACT_DIAGNOSTICS_THRESHOLD ? (
              <MessageResponse>
                <Text dimColor wrap="wrap">
                  {file.diagnostics.map(formatDiagnosticLine).join('\n')}
                </Text>
              </MessageResponse>
            ) : (
              file.diagnostics.map((diagnostic, diagIndex) => (
                <MessageResponse key={diagIndex}>
                  <Text dimColor wrap="wrap">
                    {'  '}
                    {DiagnosticTrackingService.getSeveritySymbol(diagnostic.severity)}
                    {' [Line '}
                    {diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}
                    {'] '}
                    {diagnostic.message}
                    {diagnostic.code ? ` [${diagnostic.code}]` : ''}
                    {diagnostic.source ? ` (${diagnostic.source})` : ''}
                  </Text>
                </MessageResponse>
              ))
            )}
          </React.Fragment>
        ))}
      </Box>
    );
  } else {
    // Show summary in normal mode
    return (
      <MessageResponse>
        <Text dimColor wrap="wrap">
          Found <Text bold>{totalIssues}</Text> new diagnostic {totalIssues === 1 ? 'issue' : 'issues'} in {fileCount}{' '}
          {fileCount === 1 ? 'file' : 'files'} <CtrlOToExpand />
        </Text>
      </MessageResponse>
    );
  }
}
