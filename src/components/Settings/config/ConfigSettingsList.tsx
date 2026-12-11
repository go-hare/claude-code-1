import { Box, Byline, type DOMElement, KeyboardShortcutHint, Text, type WheelEvent } from '@anthropic/ink';
import figures from 'figures';
import * as React from 'react';
import type { buildConfigDisplayEntries } from 'src/utils/configCatalog.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { type AutoUpdaterDisabledReason, formatAutoUpdaterDisabledReason } from '../../../utils/config.js';
import { type PermissionMode, permissionModeShortTitle } from '../../../utils/permissions/PermissionMode.js';
import type { SettingsJson } from '../../../utils/settings/types.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { SearchBox } from '../../SearchBox.js';
import { formatConfigOnOffValue, THEME_LABELS } from './formatters.js';
import { getConfigOverrideNotice } from './overrideNotices.js';
import { SETTINGS_SAVE_FAILED_MESSAGE, type Setting, type SubMenu } from './types.js';

function NotifChannelLabel({ value }: { value: string }): React.ReactNode {
  switch (value) {
    case 'auto':
      return 'Auto';
    case 'iterm2':
      return (
        <Text>
          iTerm2 <Text dimColor>(OSC 9)</Text>
        </Text>
      );
    case 'terminal_bell':
      return (
        <Text>
          Terminal bell <Text dimColor>(\a)</Text>
        </Text>
      );
    case 'kitty':
      return (
        <Text>
          Kitty <Text dimColor>(OSC 99)</Text>
        </Text>
      );
    case 'ghostty':
      return (
        <Text>
          Ghostty <Text dimColor>(OSC 777)</Text>
        </Text>
      );
    case 'iterm2_with_bell':
      return 'iTerm2 with bell';
    case 'notifications_disabled':
      return 'Disabled';
    default:
      return value;
  }
}

type ConfigSettingsListProps = {
  insideModal: boolean;
  headerFocused: boolean;
  blurHeader: () => void;
  isSearchMode: boolean;
  isSearchModeRef: React.MutableRefObject<boolean>;
  setSearchModeSync: (next: boolean) => void;
  searchQuery: string;
  searchCursorOffset: number;
  isTerminalFocused: boolean;
  showSubmenu: SubMenu | null;
  filteredSettingsItems: readonly Setting[];
  displayEntries: ReturnType<typeof buildConfigDisplayEntries<Setting>>;
  scrollOffset: number;
  maxVisible: number;
  selectedIndex: number;
  setSelectedIndex: (action: React.SetStateAction<number>) => void;
  adjustScrollOffset: (newIndex: number) => void;
  moveSelection: (delta: -1 | 1) => void;
  toggleSetting: (direction?: 1 | -1) => void;
  labelWidth: number;
  hoveredSettingId: string | null;
  setHoveredSettingId: React.Dispatch<React.SetStateAction<string | null>>;
  showThinkingWarning: boolean;
  setShowThinkingWarning: (show: boolean) => void;
  remoteHomeSettingsNotice: string | null;
  mapleSundial: boolean;
  isMapleJrExternalIncludes: (setting: Setting) => boolean;
  autoUpdaterDisabledReason: AutoUpdaterDisabledReason | null;
  settingsData: SettingsJson;
  footerRef: React.RefObject<DOMElement | null>;
  saveFailedWarning: boolean;
};

export function ConfigSettingsList(props: ConfigSettingsListProps): React.ReactNode {
  const {
    insideModal,
    headerFocused,
    blurHeader,
    isSearchMode,
    isSearchModeRef,
    setSearchModeSync,
    searchQuery,
    searchCursorOffset,
    isTerminalFocused,
    showSubmenu,
    filteredSettingsItems,
    displayEntries,
    scrollOffset,
    maxVisible,
    selectedIndex,
    setSelectedIndex,
    adjustScrollOffset,
    moveSelection,
    toggleSetting,
    labelWidth,
    hoveredSettingId,
    setHoveredSettingId,
    showThinkingWarning,
    setShowThinkingWarning,
    remoteHomeSettingsNotice,
    mapleSundial,
    isMapleJrExternalIncludes,
    autoUpdaterDisabledReason,
    settingsData,
    footerRef,
    saveFailedWarning,
  } = props;

  const { columns } = useTerminalSize();
  // Official 2.1.345 (#328): bound setting label column width in narrow windows
  // so long setting names wrap/truncate cleanly without hiding the pointer or value.
  const effectiveLabelWidth = Math.max(12, Math.min(labelWidth, Math.floor(Math.max(24, columns - 6) * 0.55)));

  return (
    <Box flexDirection="column" gap={1} marginY={insideModal ? undefined : 1}>
      <Box
        onClick={() => {
          if (headerFocused) blurHeader();
          setSearchModeSync(true);
        }}
      >
        <SearchBox
          query={searchQuery}
          isFocused={isSearchMode && !headerFocused}
          isTerminalFocused={isTerminalFocused}
          cursorOffset={searchCursorOffset}
          placeholder="Search settings…"
        />
      </Box>
      <Box
        flexDirection="column"
        onWheel={(e: WheelEvent) => {
          if (showSubmenu !== null || filteredSettingsItems.length === 0 || e.deltaY === 0) return;
          e.stopImmediatePropagation();
          if (headerFocused) blurHeader();
          if (isSearchModeRef.current) setSearchModeSync(false);
          moveSelection(e.deltaY > 0 ? 1 : -1);
        }}
      >
        {filteredSettingsItems.length === 0 ? (
          <Text dimColor>No settings match &quot;{searchQuery}&quot;</Text>
        ) : (
          <>
            {scrollOffset > 0 && (
              <Text dimColor>
                {figures.arrowUp} {scrollOffset} more above
              </Text>
            )}
            {displayEntries.slice(scrollOffset, scrollOffset + maxVisible).map(entry => {
              if (entry.kind === 'heading') {
                return (
                  <Text key={entry.key} wrap="truncate-end">
                    <Text bold>{entry.heading.name}</Text>
                    {entry.heading.note !== undefined ? <Text dimColor>{`  ${entry.heading.note}`}</Text> : null}
                  </Text>
                );
              }
              const setting = entry.item;
              const isSelected = entry.settingIndex === selectedIndex && !headerFocused && !isSearchMode;
              const isHovered = hoveredSettingId === setting.id;
              return (
                <React.Fragment key={setting.id}>
                  {/* densable sda row: fixed label width + flexGrow value with minWidth:0
                      so values wrap/truncate inside the panel instead of past the edge. */}
                  <Box
                    width="100%"
                    onClick={e => {
                      e.stopImmediatePropagation();
                      if (headerFocused) blurHeader();
                      if (isSearchModeRef.current) setSearchModeSync(false);
                      const alreadySelected = isSelected;
                      setShowThinkingWarning(false);
                      setSelectedIndex(entry.settingIndex);
                      adjustScrollOffset(entry.settingIndex);
                      if (alreadySelected) {
                        toggleSetting();
                      }
                    }}
                  >
                    <Box width={effectiveLabelWidth} flexShrink={1} minWidth={12} marginRight={1}>
                      <Text color={isSelected ? 'suggestion' : undefined} wrap="truncate-end">
                        {isSelected ? figures.pointer : ' '} {setting.label}
                      </Text>
                    </Box>
                    <Box
                      flexGrow={1}
                      minWidth={0}
                      backgroundColor={isHovered ? 'userMessageBackgroundHover' : undefined}
                      onMouseEnter={() => setHoveredSettingId(setting.id)}
                      onMouseLeave={() => setHoveredSettingId(prev => (prev === setting.id ? null : prev))}
                      onClick={e => {
                        e.stopImmediatePropagation();
                        if (headerFocused) blurHeader();
                        if (isSearchModeRef.current) setSearchModeSync(false);
                        setShowThinkingWarning(false);
                        setSelectedIndex(entry.settingIndex);
                        adjustScrollOffset(entry.settingIndex);
                        toggleSetting();
                      }}
                    >
                      {setting.type === 'boolean' ? (
                        <>
                          <Text
                            color={isSelected ? 'suggestion' : undefined}
                            dimColor={setting.lock !== undefined && !isSelected}
                            wrap="truncate-end"
                          >
                            {formatConfigOnOffValue(setting.value)}
                          </Text>
                          {setting.lock?.reason && (
                            <Text dimColor wrap="truncate-end">
                              {` · ${setting.lock.reason}`}
                            </Text>
                          )}
                          {showThinkingWarning && setting.id === 'thinking' && (
                            <Text color="warning" wrap="truncate-end">
                              {' '}
                              Changing thinking mode mid-conversation slows responses and may lower quality.
                            </Text>
                          )}
                          {setting.id === 'remoteHomeSettings' && remoteHomeSettingsNotice !== null && (
                            <Text color="warning" wrap="truncate-end">
                              {` ⚠ ${remoteHomeSettingsNotice}`}
                            </Text>
                          )}
                        </>
                      ) : setting.id === 'theme' ? (
                        <Text
                          color={isSelected ? 'suggestion' : undefined}
                          dimColor={setting.lock !== undefined && !isSelected}
                          wrap="truncate-end"
                        >
                          {THEME_LABELS[setting.value.toString()] ?? setting.value.toString()}
                        </Text>
                      ) : setting.id === 'notifChannel' && !mapleSundial ? (
                        <Text
                          color={isSelected ? 'suggestion' : undefined}
                          dimColor={setting.lock !== undefined && !isSelected}
                          wrap="truncate-end"
                        >
                          <NotifChannelLabel value={setting.value.toString()} />
                        </Text>
                      ) : setting.id === 'permissionMode' ? (
                        <Text
                          color={isSelected ? 'suggestion' : undefined}
                          dimColor={setting.lock !== undefined && !isSelected}
                          wrap="truncate-end"
                        >
                          {permissionModeShortTitle(setting.value as PermissionMode)}
                          {(setting as { isDefaultValue?: boolean }).isDefaultValue ? ' (default)' : ''}
                        </Text>
                      ) : setting.id === 'autoUpdatesChannel' && autoUpdaterDisabledReason ? (
                        <Box flexDirection="column" minWidth={0}>
                          <Text color={isSelected ? 'suggestion' : undefined}>disabled</Text>
                          <Text dimColor wrap="truncate-end">
                            ({formatAutoUpdaterDisabledReason(autoUpdaterDisabledReason)})
                          </Text>
                        </Box>
                      ) : (
                        <>
                          <Text
                            color={isSelected ? 'suggestion' : undefined}
                            dimColor={setting.lock !== undefined && !isSelected}
                            wrap="truncate-end"
                          >
                            {setting.type === 'enum' && setting.optionLabel
                              ? setting.optionLabel(setting.value)
                              : formatConfigOnOffValue(setting.value.toString(), setting.provided !== undefined)}
                          </Text>
                          {setting.lock?.reason && (
                            <Text dimColor wrap="truncate-end">
                              {` · ${setting.lock.reason}`}
                            </Text>
                          )}
                        </>
                      )}
                      {mapleSundial &&
                        setting.lock === undefined &&
                        ((setting.type === 'enum' && setting.pickToCommit === true) ||
                          (setting.type === 'managedEnum' &&
                            !isMapleJrExternalIncludes(setting) &&
                            (setting.id !== 'autoUpdatesChannel' ||
                              autoUpdaterDisabledReason !== null ||
                              (settingsData?.autoUpdatesChannel ?? 'latest') === 'latest'))) && (
                          <Text color={isSelected ? 'suggestion' : 'permission'} dimColor>
                            {` ${figures.pointerSmall}`}
                          </Text>
                        )}
                    </Box>
                  </Box>
                </React.Fragment>
              );
            })}
            {scrollOffset + maxVisible < displayEntries.length && (
              <Text dimColor>
                {figures.arrowDown} {displayEntries.length - scrollOffset - maxVisible} more below
              </Text>
            )}
          </>
        )}
      </Box>
      {/* densable sda: footer is flexShrink:0 + measured so list maxVisible
          never eats its rows (fullscreen /config keyboard-hint clip). */}
      <Box ref={footerRef} flexDirection="column" flexShrink={0} minWidth={0}>
        {!headerFocused &&
          !isSearchMode &&
          (() => {
            const activeSetting = filteredSettingsItems[selectedIndex];
            const lockReason = activeSetting?.lock?.reason;
            const overrideNote = activeSetting
              ? (activeSetting.notice ?? getConfigOverrideNotice(activeSetting.id))
              : undefined;
            return (
              <>
                {lockReason ? (
                  <Text dimColor wrap="wrap">
                    {lockReason}
                  </Text>
                ) : null}
                {overrideNote ? (
                  <Text color="warning" wrap="wrap">
                    {overrideNote}
                  </Text>
                ) : null}
              </>
            );
          })()}
        {saveFailedWarning ? (
          <Text color="warning" wrap="wrap">
            {SETTINGS_SAVE_FAILED_MESSAGE}
          </Text>
        ) : null}
        {headerFocused ? (
          <Text dimColor italic wrap="truncate-end">
            <Byline>
              <KeyboardShortcutHint shortcut="←/→ tab" action="switch" />
              <KeyboardShortcutHint shortcut="↓" action="return" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="close" />
            </Byline>
          </Text>
        ) : isSearchMode ? (
          <Text dimColor italic wrap="truncate-end">
            <Byline>
              <Text>Type to filter</Text>
              <KeyboardShortcutHint shortcut="Enter/↓" action="select" />
              <KeyboardShortcutHint shortcut="↑" action="tabs" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="clear" />
            </Byline>
          </Text>
        ) : (
          <Text dimColor italic wrap="truncate-end">
            <Byline>
              <KeyboardShortcutHint shortcut="enter/space" action="change" />
              <ConfigurableShortcutHint action="settings:search" context="Settings" fallback="/" description="search" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="close" />
            </Byline>
          </Text>
        )}
      </Box>
    </Box>
  );
}
