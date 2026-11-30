import { Ansi, Box, type BorderTextOptions, type ClickEvent, stringWidth, Text } from '@anthropic/ink';
import chalk from 'chalk';
import type * as React from 'react';
import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js';
import { formatHistoryBorderLabel } from '../../../hooks/useArrowKeyHistory.js';
import type { PromptInputMode } from '../../../types/textInputTypes.js';
import type { Theme } from '../../../utils/theme.js';
import { getFastIconString } from '../../FastIcon.js';
import { PromptInputModeIndicator } from '../PromptInputModeIndicator.js';
import { buildBorderText, formatUltracodeTag, SwarmBannerBorder } from './borderAndTags.js';
import { getPromptBorderColor } from './helpers.js';

type ExternalEditorBannerProps = {
  isScreenReader: boolean;
  mode: PromptInputMode;
  promptInputColumns: number;
};

export function ExternalEditorBanner({
  isScreenReader,
  mode,
  promptInputColumns,
}: ExternalEditorBannerProps): React.ReactNode {
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      justifyContent="center"
      {...(isScreenReader
        ? {}
        : {
            borderColor: getPromptBorderColor(mode),
            borderStyle: 'round' as const,
            borderLeft: false,
            borderRight: false,
            borderBottom: true as const,
          })}
      width={promptInputColumns}
    >
      <Text dimColor italic>
        Save and close the editor to continue…
      </Text>
    </Box>
  );
}

type PromptInputBoxFrameProps = {
  swarmBanner:
    | {
        text: string;
        bgColor: keyof Theme;
        gradient?: string[];
      }
    | null
    | undefined;
  isScreenReader: boolean;
  hostBlocksKeys: boolean;
  mode: PromptInputMode;
  isLoading: boolean;
  viewingAgentName: string | undefined;
  viewingAgentColor: AgentColorName | undefined;
  promptInputColumns: number;
  linesAbove: number;
  linesBelow: number;
  historyIndex: number;
  historyTotal: number | null;
  historyEdited: boolean;
  showFastIcon: boolean;
  showFastIconHint: boolean;
  fastModeCooldown: boolean;
  ultracodeActive: boolean;
  ultracodeShimmerIdx: number | undefined;
  steppedEffortTag: string | undefined;
  handleInputClick: (e: ClickEvent) => void;
  textInputElement: React.ReactNode;
};

export function PromptInputBoxFrame({
  swarmBanner,
  isScreenReader,
  hostBlocksKeys,
  mode,
  isLoading,
  viewingAgentName,
  viewingAgentColor,
  promptInputColumns,
  linesAbove,
  linesBelow,
  historyIndex,
  historyTotal,
  historyEdited,
  showFastIcon,
  showFastIconHint,
  fastModeCooldown,
  ultracodeActive,
  ultracodeShimmerIdx,
  steppedEffortTag,
  handleInputClick,
  textInputElement,
}: PromptInputBoxFrameProps): React.ReactNode {
  const borderColor = getPromptBorderColor(mode);
  const ultraEffortTag = formatUltracodeTag(ultracodeActive, ultracodeShimmerIdx);
  const fastModeTag = showFastIcon
    ? isScreenReader
      ? fastModeCooldown
        ? 'fast mode (cooling down)'
        : 'fast mode'
      : showFastIconHint
        ? `${getFastIconString(true, fastModeCooldown)} ${chalk.dim('/fast')}`
        : getFastIconString(true, fastModeCooldown)
    : undefined;

  const historyChip = formatHistoryBorderLabel(historyIndex, historyTotal, historyEdited);
  const topStartLabel = [historyChip, linesAbove > 0 ? `↑ ${linesAbove} more` : undefined].filter(Boolean).join(' · ');
  const topStartBorderText: BorderTextOptions | undefined =
    topStartLabel !== ''
      ? {
          content: ` ${chalk.dim(topStartLabel)} `,
          position: 'top',
          align: 'start',
          offset: 2,
        }
      : undefined;
  const bottomMoreBorderText: BorderTextOptions | undefined =
    linesBelow > 0
      ? {
          content: ` ${chalk.dim(`↓ ${linesBelow} more`)} `,
          position: 'top',
          align: 'start',
          offset: 2,
        }
      : undefined;
  const endBadgeBorderText = buildBorderText(
    showFastIcon ?? false,
    showFastIconHint,
    fastModeCooldown,
    ultracodeActive,
    { ultracodeShimmerIdx, steppedEffortTag },
  );

  if (swarmBanner) {
    const combinedSwarmTags = [fastModeTag, ultraEffortTag].filter(Boolean).join('  ');
    const swarmStartWidth = topStartLabel ? stringWidth(topStartLabel) + 5 : 0;
    const fitsCombinedSwarmTags =
      !isScreenReader &&
      swarmStartWidth + stringWidth(combinedSwarmTags) + stringWidth(swarmBanner.text) + 5 <= promptInputColumns;
    const topSwarmTag = fitsCombinedSwarmTags ? combinedSwarmTags || undefined : fastModeTag;
    const bottomStartLabel = linesBelow > 0 ? `↓ ${linesBelow} more` : undefined;
    return (
      <>
        {isScreenReader && ultraEffortTag ? <Ansi>{ultraEffortTag}</Ansi> : null}
        <SwarmBannerBorder
          banner={swarmBanner}
          columns={promptInputColumns}
          fastModeTag={topSwarmTag}
          startLabel={topStartLabel || undefined}
        />
        <Box flexDirection="row" width={promptInputColumns}>
          {linesAbove > 0 && mode !== 'bash' ? (
            <Box width={2} flexShrink={0} />
          ) : (
            <PromptInputModeIndicator
              mode={mode}
              isLoading={isLoading}
              viewingAgentName={viewingAgentName}
              viewingAgentColor={viewingAgentColor}
            />
          )}
          <Box flexGrow={1} flexShrink={1} tabIndex={-1} onClick={handleInputClick}>
            {textInputElement}
          </Box>
        </Box>
        <SwarmBannerBorder
          banner={swarmBanner}
          columns={promptInputColumns}
          fastModeTag={fastModeTag}
          startLabel={bottomStartLabel}
          borderOnly
        />
      </>
    );
  }

  return (
    <>
      {isScreenReader && ultraEffortTag ? <Ansi>{ultraEffortTag}</Ansi> : null}
      {isScreenReader && steppedEffortTag ? <Ansi>{steppedEffortTag}</Ansi> : null}
      {isScreenReader && fastModeTag ? (
        <Text color="fastMode" dimColor={fastModeCooldown}>
          {fastModeTag}
        </Text>
      ) : null}
      {hostBlocksKeys || isScreenReader ? (
        <Box
          flexDirection="row"
          alignItems="flex-start"
          justifyContent="flex-start"
          width={promptInputColumns}
          flexShrink={0}
        >
          {linesAbove > 0 && mode !== 'bash' ? (
            <Box width={2} flexShrink={0} />
          ) : (
            <PromptInputModeIndicator
              mode={mode}
              isLoading={isLoading}
              viewingAgentName={viewingAgentName}
              viewingAgentColor={viewingAgentColor}
            />
          )}
          <Box flexGrow={1} flexShrink={1} tabIndex={-1} onClick={handleInputClick}>
            {textInputElement}
          </Box>
        </Box>
      ) : (
        // #284 (2.1.326/328): keep JSX tree depth stable across linesBelow === 0 vs > 0
        // and render start-aligned history/overflow chip beside end-aligned badges.
        <>
          <Box flexDirection="row" width={promptInputColumns} flexShrink={0}>
            {topStartBorderText ? (
              <Box
                borderColor={borderColor}
                borderStyle="round"
                borderTop={true}
                borderBottom={false}
                borderLeft={false}
                borderRight={false}
                width={stringWidth(topStartLabel) + 6}
                flexShrink={0}
                borderText={topStartBorderText}
              />
            ) : null}
            <Box
              borderColor={borderColor}
              borderStyle="round"
              borderTop={true}
              borderBottom={false}
              borderLeft={false}
              borderRight={false}
              flexGrow={1}
              borderText={endBadgeBorderText}
            />
          </Box>
          <Box
            flexDirection="row"
            alignItems="flex-start"
            justifyContent="flex-start"
            width={promptInputColumns}
            flexShrink={0}
          >
            {linesAbove > 0 && mode !== 'bash' ? (
              <Box width={2} flexShrink={0} />
            ) : (
              <PromptInputModeIndicator
                mode={mode}
                isLoading={isLoading}
                viewingAgentName={viewingAgentName}
                viewingAgentColor={viewingAgentColor}
              />
            )}
            <Box flexGrow={1} flexShrink={1} tabIndex={-1} onClick={handleInputClick}>
              {textInputElement}
            </Box>
          </Box>
          <Box
            borderColor={borderColor}
            borderStyle="round"
            borderTop={true}
            borderBottom={false}
            borderLeft={false}
            borderRight={false}
            width={promptInputColumns}
            flexShrink={0}
            borderText={bottomMoreBorderText}
          />
        </>
      )}
    </>
  );
}
