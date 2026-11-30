import React from 'react';
import { Box, Byline, Text } from '@anthropic/ink';
import figures from 'figures';
import { LineView } from '../../components/LineView.js';
import { Clawd } from '../../components/LogoV2/Clawd.js';
import type { SuggestionItem } from '../../components/PromptInput/PromptInputFooterSuggestions.js';
import { SuggestionList } from '../../components/SuggestionList.js';
import { formatDuration } from '../../utils/format.js';
import { DISPATCH_PLACEHOLDER, ORIGIN_MOVED_BANNER } from './helpers.js';
import { AgentViewEmptyState } from './SessionRow.js';
import type { GroupMode, ResumePickerState, SettingPickerState, ViewMode } from './types.js';

export function AgentViewHeader({
  compactHeader,
  termWidth,
  simpleView,
  modelDisplay,
  cwdDisplay,
  isCustomTargetCwd,
  simpleBuilt,
  simpleWorkingCount,
  statsBlocked,
  statsActive,
  statsCompleted,
  currentSessionId,
  error,
  info,
}: {
  compactHeader: boolean;
  termWidth: number;
  simpleView: boolean;
  modelDisplay: string;
  cwdDisplay: string;
  isCustomTargetCwd: boolean;
  simpleBuilt: { needsCount: number; liveCount: number } | null;
  simpleWorkingCount: number;
  statsBlocked: number;
  statsActive: number;
  statsCompleted: number;
  currentSessionId: string | undefined;
  error: string | null;
  info: string | null;
}): React.ReactElement {
  return (
    <>
      {/* Header — densable Od_/WB exact (2.1.211):
          gap:2 marginBottom:1; !wpe && Ys>=70 && <KB/>;
          text col = flexDirection column only.
          Host KB directly — never fixed host width (clips half-blocks).
          CRITICAL: flexShrink={0} on this row. Parent is a flexGrow column
          packing header + full session list into the viewport; Box default
          flexShrink:1 crushes the 3-row Clawd into solid orange bars and
          clips the "Claude Code" title (live 2026-07-20). densable hosts
          the header inside ScrollBox (WB) so natural height is preserved. */}
      <Box marginBottom={1} gap={2} flexShrink={0}>
        {!compactHeader && termWidth >= 70 && <Clawd />}
        <Box flexDirection="column" flexShrink={1} minWidth={0}>
          {!compactHeader && (
            <>
              <Text wrap={simpleView ? 'truncate' : undefined}>
                <Text bold>Claude Code</Text> <Text dimColor>v{MACRO.VERSION}</Text>
              </Text>
              <Text dimColor wrap="truncate">
                {modelDisplay}
                {modelDisplay && cwdDisplay ? ' · ' : ''}
                {cwdDisplay && (
                  <Text color={isCustomTargetCwd ? 'suggestion' : undefined} dimColor={!isCustomTargetCwd}>
                    {cwdDisplay}
                  </Text>
                )}
                {false && [modelDisplay, cwdDisplay].filter(Boolean).join(' \u00b7 ')}
              </Text>
            </>
          )}
          {simpleBuilt ? (
            <Text dimColor wrap="truncate">
              <Byline>
                {simpleBuilt.needsCount > 0 && `${simpleBuilt.needsCount} needs you`}
                {simpleWorkingCount > 0 && `${simpleWorkingCount} working`}
                {simpleBuilt.liveCount - simpleWorkingCount > 0 && `${simpleBuilt.liveCount - simpleWorkingCount} idle`}
                {simpleBuilt.needsCount + simpleBuilt.liveCount === 0 && 'nothing running'}
              </Byline>
            </Text>
          ) : (
            <Text dimColor wrap="truncate">
              {[`${statsBlocked} awaiting input`, `${statsActive} working`, `${statsCompleted} completed`].join(
                ' \u00b7 ',
              )}
            </Text>
          )}
        </Box>
      </Box>

      {/* Official Wa (@197626140) origin banner */}
      {currentSessionId !== undefined && (
        <Box marginBottom={1} paddingLeft={1}>
          <Text dimColor>{ORIGIN_MOVED_BANNER}</Text>
        </Box>
      )}

      {/* Error */}
      {error && (
        <Box marginBottom={1} paddingLeft={1}>
          <Text color={'error' as never}>{error}</Text>
        </Box>
      )}
      {info && !error && (
        <Box marginBottom={1} paddingLeft={1}>
          <Text dimColor>{info}</Text>
        </Box>
      )}
    </>
  );
}

export function AgentViewBottomComposer({
  sessions,
  onlyOrigin,
  overlaidLoadLanded,
  error,
  simpleView,
  dispatchInput,
  setDispatchInput,
  cursorOffset,
  setCursorOffset,
  dispatchMode,
  hasCredentials,
  groupMode,
  existingGroupNamesSize,
  filteredCount,
  helpOpen,
  resumePickerOpen,
  previewOpen,
  viewMode,
  groupValue,
  replyInput,
  suggestions,
  setSuggestions,
  selectedSuggestion,
  hoveredSuggestion,
  setHoveredSuggestion,
  composerActive,
  exitArmed,
  footerHints,
}: {
  sessions: ReadonlyArray<unknown>;
  onlyOrigin: boolean;
  overlaidLoadLanded: boolean;
  error: string | null;
  simpleView: boolean;
  dispatchInput: string;
  setDispatchInput: React.Dispatch<React.SetStateAction<string>>;
  cursorOffset: number;
  setCursorOffset: React.Dispatch<React.SetStateAction<number>>;
  dispatchMode: 'prompt' | 'bash';
  hasCredentials: boolean;
  groupMode: GroupMode;
  existingGroupNamesSize: number;
  filteredCount: number;
  helpOpen: boolean;
  resumePickerOpen: boolean;
  previewOpen: boolean;
  viewMode: ViewMode;
  groupValue: string;
  replyInput: string;
  suggestions: SuggestionItem[];
  setSuggestions: React.Dispatch<React.SetStateAction<SuggestionItem[]>>;
  selectedSuggestion: number;
  hoveredSuggestion: string | null;
  setHoveredSuggestion: React.Dispatch<React.SetStateAction<string | null>>;
  composerActive: boolean;
  exitArmed: boolean;
  footerHints: string;
}): React.ReactElement {
  return (
    <Box flexShrink={0} flexDirection="column" marginTop={1}>
      {/* Official 2.1.328 empty state (`chunk@307833918.js:121121`) */}
      {((sessions.length === 0 && overlaidLoadLanded && !error && !simpleView) ||
        (onlyOrigin && overlaidLoadLanded && !error && !simpleView)) &&
        !dispatchInput && (
          <Box marginBottom={1}>
            <AgentViewEmptyState hasCredentials={hasCredentials} paddingLeft={1} />
          </Box>
        )}
      {!simpleView && groupMode === 'group' && existingGroupNamesSize === 0 && filteredCount > 0 && !dispatchInput && (
        <Box paddingLeft={1} marginBottom={1}>
          <Text dimColor>No groups yet — press g on a session to tag it.</Text>
        </Box>
      )}

      {/* Help overlay (official ? shortcuts) */}
      {helpOpen && !resumePickerOpen && (
        <Box paddingLeft={2} flexDirection="column" marginBottom={1}>
          <Text bold>Agents View shortcuts</Text>
          <Text dimColor>enter open · space reply · ctrl+e group · ctrl+s views</Text>
          <Text dimColor>ctrl+t pin · ctrl+r rename · ctrl+x remove/ungroup · a archive</Text>
          <Text dimColor>! bash · @ mention · ctrl+j for newline · shift+↑↓ reorder · alt+1-9 open</Text>
          <Text dimColor>esc to quit · ctrl+c exit · ? close</Text>
        </Box>
      )}

      {/* Group assign mode is inline inside SessionRow (2.1.289 us @197629500) */}
      {false && viewMode === 'group' && !resumePickerOpen && (
        <Box paddingLeft={2} flexDirection="column">
          <Box>
            <Text bold>{'group \u276f '}</Text>
            <Text>{groupValue}</Text>
            {!groupValue && <Text dimColor> name (empty = ungroup)</Text>}
          </Box>
        </Box>
      )}

      {/* Reply mode */}
      {viewMode === 'reply' && !resumePickerOpen && (
        <Box paddingLeft={2} flexDirection="column">
          <Box>
            <Text bold>{'reply \u276f '}</Text>
            <Text>{replyInput}</Text>
            {!replyInput && <Text dimColor> type a response</Text>}
          </Box>
        </Box>
      )}

      {/* Dispatch input — hidden in simpleView; single horizontal border Box (Bl @197671700) */}
      {!simpleView && viewMode !== 'reply' && !helpOpen && !resumePickerOpen && !previewOpen && (
        <Box flexDirection="column">
          {suggestions.length > 0 && (
            <SuggestionList
              suggestions={suggestions.map(item => ({
                id: item.id,
                displayText: item.displayText,
                description: item.description ?? '',
              }))}
              selectedSuggestion={selectedSuggestion}
              maxColumnWidth={35}
              hoveredId={hoveredSuggestion}
              onHoverChange={setHoveredSuggestion}
              onSelect={index => {
                const item = suggestions[index];
                if (item) {
                  const at = dispatchInput.lastIndexOf('@');
                  if (item.displayText.startsWith('@') && at >= 0) {
                    const next = dispatchInput.slice(0, at) + item.displayText + ' ';
                    setDispatchInput(next);
                    setCursorOffset(next.length);
                  } else {
                    const text = item.displayText + ' ';
                    setDispatchInput(text);
                    setCursorOffset(text.length);
                  }
                  setSuggestions([]);
                }
              }}
            />
          )}
          <Box
            flexDirection="column"
            borderStyle="round"
            borderLeft={false}
            borderRight={false}
            borderColor={dispatchMode === 'bash' ? 'bashBorder' : undefined}
            borderDimColor={dispatchMode !== 'bash'}
          >
            <LineView
              query={dispatchInput}
              cursorOffset={cursorOffset}
              placeholder={dispatchMode === 'bash' ? 'run a bash command in a new session' : DISPATCH_PLACEHOLDER}
              prefix={dispatchMode === 'bash' ? '!' : '\u276f'}
              prefixDim={!composerActive}
              prefixColor={dispatchMode === 'bash' ? 'bashBorder' : undefined}
              isFocused={composerActive}
              width="100%"
              borderless
            />
          </Box>
        </Box>
      )}

      {/* Keyboard hints — FleetView footer. Arm message stays prominent.
          densable: resume/peek overlays own their own footer line. */}
      {!resumePickerOpen && !previewOpen && (
        <Box paddingLeft={simpleView ? 1 : 2} height={1} flexShrink={0}>
          <Text dimColor={!exitArmed} color={exitArmed ? 'warning' : undefined} wrap={'truncate' as never}>
            {footerHints}
          </Text>
        </Box>
      )}
    </Box>
  );
}

/** Official Ml (@197666150) /resume past-session opaque bottom overlay, windowed to 8 items */
export function AgentViewResumePicker({ resumePicker }: { resumePicker: ResumePickerState }): React.ReactElement {
  const entries = resumePicker.entries;
  const winStart = entries ? Math.max(0, Math.min(resumePicker.selected - 3, entries.length - 8)) : 0;
  const winSlice = entries ? entries.slice(winStart, winStart + 8) : [];
  const winMore = entries ? entries.length - winStart - winSlice.length : 0;
  const nowMs = Date.now();
  return (
    <Box position="absolute" bottom={0} left={0} right={0} flexDirection="column" opaque>
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text bold>Resume a past session</Text>
        {entries === null ? (
          <Text dimColor>Looking for past sessions…</Text>
        ) : resumePicker.failed ? (
          <Text dimColor>{"Couldn't load past sessions — press esc, then try /resume again"}</Text>
        ) : entries.length === 0 ? (
          <Text dimColor>No past sessions to resume</Text>
        ) : (
          <>
            {winStart > 0 && (
              <Text dimColor>
                {'  … '}
                {winStart} above
              </Text>
            )}
            {winSlice.map((entry, idx) => {
              const selected = winStart + idx === resumePicker.selected;
              const relAge = formatDuration(Math.max(0, nowMs - entry.modified.getTime()), {
                mostSignificantOnly: true,
              });
              return (
                <Box key={entry.sessionId}>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Text color={selected ? 'suggestion' : undefined} dimColor={!selected} wrap={'truncate' as never}>
                      {selected ? figures.pointer : ' '} {entry.title}
                    </Text>
                  </Box>
                  <Box flexShrink={0} marginLeft={1}>
                    <Text dimColor>{relAge}</Text>
                  </Box>
                </Box>
              );
            })}
            {winMore > 0 && (
              <Text dimColor>
                {'  … '}
                {winMore} more
              </Text>
            )}
          </>
        )}
        <Text dimColor>↑/↓ to navigate · enter to resume as a background session · esc to close</Text>
      </Box>
    </Box>
  );
}

export function AgentViewSettingPicker({ settingPicker }: { settingPicker: SettingPickerState }): React.ReactElement {
  return (
    <Box position="absolute" bottom={0} left={0} right={0} flexDirection="column" opaque>
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text bold>
          {settingPicker.setting === 'model'
            ? 'Select model for new sessions'
            : settingPicker.setting === 'effort'
              ? 'Select effort for new sessions'
              : 'Select fast mode for new sessions'}
        </Text>
        {settingPicker.options.map((opt, idx) => {
          const selected = idx === settingPicker.selected;
          return (
            <Box key={opt.value}>
              <Text color={selected ? 'suggestion' : undefined} dimColor={!selected}>
                {selected ? figures.pointer : ' '} {opt.value}
              </Text>
              {opt.description && <Text dimColor> — {opt.description}</Text>}
            </Box>
          );
        })}
        <Text dimColor>↑/↓ to navigate · enter to select · esc to close</Text>
      </Box>
    </Box>
  );
}
