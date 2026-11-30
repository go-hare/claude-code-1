import * as React from 'react';
import { Box, Link, Text } from '@anthropic/ink';
import type { ToolProgressData } from 'src/Tool.js';
import type { ProgressMessage } from 'src/types/message.js';
import { formatPathPinConflictUiMessage } from 'src/services/artifactAutoReact/store.js';
import { formatArtifactWatchStatus } from 'src/services/artifactAutoReact/watchActions.js';
import { formatFileListResult, formatFileReadResult, formatFilesReadResult } from './mapToolResultSentences.js';
import {
  type ArtifactOutput,
  classifyConflictResendUiMessage,
  formatArtifactDeleteResult,
  formatAssetDeleteResult,
  formatAssetListResult,
} from './outputAndFormatting.js';

export function renderToolResultMessage(
  content: ArtifactOutput,
  _progressMessagesForMessage: ProgressMessage<ToolProgressData>[],
  _options: { verbose: boolean; theme?: string },
): React.ReactNode {
  if (content.error) {
    if (!_options.verbose) {
      const conflictSummary =
        classifyConflictResendUiMessage(content.error) ?? formatPathPinConflictUiMessage(content.error);
      if (conflictSummary !== undefined) {
        return (
          <Box>
            <Text color="error">{conflictSummary}</Text>
          </Box>
        );
      }
    }
    return (
      <Box>
        <Text color="error">⚠ Artifact upload failed: {content.error}</Text>
      </Box>
    );
  }
  if (content.replied === true) {
    return (
      <Box>
        <Text color="success">✓</Text>
        <Text>
          {' '}
          Reply posted
          {content.thread_id ? ` on thread ${content.thread_id}` : ''}
          {content.comment_id ? ` (${content.comment_id})` : ''}
        </Text>
      </Box>
    );
  }
  if (content.published === true) {
    return (
      <Box flexDirection="column">
        <Box>
          <Text color="success">✓</Text>
          <Text>
            {' '}
            Live-edit published
            {content.ver ? ` (ver ${content.ver})` : ''}
            {content.url ? ': ' : ''}
          </Text>
          {/* Official 2.1.326 #106: Show the artifact's clickable link in the terminal after publish/update. */}
          {content.url ? (
            <Link url={content.url}>
              <Text color="warning">{content.url}</Text>
            </Link>
          ) : null}
        </Box>
      </Box>
    );
  }
  if (content.artifacts) {
    return (
      <Box>
        <Text>Listed {content.artifacts.length} artifact(s)</Text>
      </Box>
    );
  }
  if (content.threads) {
    return (
      <Box>
        <Text>Read {content.threads.length} comment thread(s)</Text>
      </Box>
    );
  }
  if (content.thread_resolved === true) {
    return (
      <Box>
        <Text color="success">✓</Text>
        <Text> Resolved thread {content.thread_id ?? ''}</Text>
      </Box>
    );
  }
  if (content.thread_resolved === false) {
    return (
      <Box>
        <Text>{JSON.stringify(content)}</Text>
      </Box>
    );
  }
  if (content.read) {
    return (
      <Box>
        <Text>{content.read.result.slice(0, 4000)}</Text>
      </Box>
    );
  }
  if (content.watch || content.unwatch || content.watches) {
    return (
      <Box>
        <Text>
          {content.watches
            ? formatArtifactWatchStatus({
                watches: content.watches as Parameters<typeof formatArtifactWatchStatus>[0]['watches'],
                ...(content.filter_url !== undefined ? { filter_url: content.filter_url } : {}),
              })
            : JSON.stringify(content.watch ?? content.unwatch)}
        </Text>
      </Box>
    );
  }
  if (content.artifact_delete) {
    return (
      <Box>
        <Text>{formatArtifactDeleteResult(content.artifact_delete)}</Text>
      </Box>
    );
  }
  if (content.asset_delete) {
    return (
      <Box>
        <Text>{formatAssetDeleteResult(content.asset_delete)}</Text>
      </Box>
    );
  }
  if (content.asset_list) {
    return (
      <Box>
        <Text>{formatAssetListResult(content.asset_list)}</Text>
      </Box>
    );
  }
  if (content.file_list) {
    return (
      <Box>
        <Text>{formatFileListResult(content.file_list)}</Text>
      </Box>
    );
  }
  if (content.file_read) {
    return (
      <Box>
        <Text>{formatFileReadResult(content.file_read)}</Text>
      </Box>
    );
  }
  if (content.files_read) {
    return (
      <Box>
        <Text>{formatFilesReadResult(content.files_read)}</Text>
      </Box>
    );
  }
  if (
    content.asset_upload ||
    content.asset_read ||
    content.verify ||
    content.page_data ||
    content.room_send ||
    content.quickstart
  ) {
    return (
      <Box>
        <Text>{JSON.stringify(content)}</Text>
      </Box>
    );
  }
  if (!content.url) return null;
  return (
    <Box flexDirection="column">
      <Box>
        <Text>
          <Text color="success">↑</Text> Artifact uploaded:{' '}
          <Link url={content.url}>
            <Text color="warning">{content.url}</Text>
          </Link>
        </Text>
      </Box>
      {content.expiresAt ? (
        <Box>
          <Text dimColor>expires: {content.expiresAt}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
