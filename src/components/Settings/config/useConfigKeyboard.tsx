import type { KeyboardEvent } from '@anthropic/ink';
import type * as React from 'react';
import { useCallback } from 'react';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import type { LocalJSXCommandContext } from '../../../commands.js';
import type { useNotifications } from '../../../context/notifications.js';
import { useKeybinding, useKeybindings } from '../../../keybindings/useKeybinding.js';
import { refreshPolicyLimits } from '../../../services/policyLimits/index.js';
import { type AutoUpdaterDisabledReason, REMOTE_HOME_SETTINGS_GRANT_BLOCKERS } from '../../../utils/config.js';
import { errorMessage } from '../../../utils/errors.js';
import { logError } from '../../../utils/log.js';
import type { SettingsJson } from '../../../utils/settings/types.js';
import { recordExternalIncludesDecision } from '../../ClaudeMdExternalIncludesDialog.js';
import { cycleEnumOptionIndex, formatSettingDisplayValue, sanitizeConfigErrorMessage } from './formatters.js';
import { saveAutoUpdatesChannelWithConfigSetHook } from './hooksAndSync.js';
import type { Setting, SubMenu, TouchedConfigEntry } from './types.js';

type UseConfigKeyboardParams = {
  context: LocalJSXCommandContext;
  showSubmenu: SubMenu | null;
  setShowSubmenu: (submenu: SubMenu | null) => void;
  setTabsHidden: (hidden: boolean) => void;
  headerFocused: boolean;
  isSearchMode: boolean;
  isSearchModeRef: React.MutableRefObject<boolean>;
  setSearchModeSync: (next: boolean) => void;
  setSearchQuery: (query: string) => void;
  handleSearchKeyDown: (e: KeyboardEvent) => void;
  filteredSettingsItems: readonly Setting[];
  selectedIndexLive: React.MutableRefObject<number>;
  setSelectedIndex: (action: React.SetStateAction<number>) => void;
  setScrollOffset: React.Dispatch<React.SetStateAction<number>>;
  adjustScrollOffset: (newIndex: number) => void;
  handleSaveAndClose: () => void;
  isDirty: React.MutableRefObject<boolean>;
  initialThinkingEnabled: React.MutableRefObject<boolean | undefined>;
  setShowThinkingWarning: (show: boolean) => void;
  setRemoteHomeSettingsNotice: (notice: string | null) => void;
  recordTouchedSetting: (setting: Setting, nextValue: boolean | string, pending: unknown) => void;
  showConfigChangeResult: (settingId: string, result: unknown) => void;
  addNotification: ReturnType<typeof useNotifications>['addNotification'];
  isMapleJrExternalIncludes: (setting: Setting) => boolean;
  setExternalIncludesApproved: (approved: boolean) => void;
  touchedSettingsRef: React.MutableRefObject<Set<TouchedConfigEntry>>;
  mapleSundial: boolean;
  setTextEditId: (id: string | null) => void;
  setTextEditValue: (value: string) => void;
  setTextEditCursor: (offset: number) => void;
  setEnumPickerId: (id: string | null) => void;
  autoUpdaterDisabledReason: AutoUpdaterDisabledReason | null;
  settingsData: SettingsJson;
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>;
  F: (patch: SettingsJson) => { error: Error | null };
};

export function useConfigKeyboard(params: UseConfigKeyboardParams): {
  toggleSetting: (direction?: 1 | -1) => void;
  moveSelection: (delta: -1 | 1) => void;
  handleKeyDown: (e: KeyboardEvent) => void;
} {
  const {
    context,
    showSubmenu,
    setShowSubmenu,
    setTabsHidden,
    headerFocused,
    isSearchMode,
    isSearchModeRef,
    setSearchModeSync,
    setSearchQuery,
    handleSearchKeyDown,
    filteredSettingsItems,
    selectedIndexLive,
    setSelectedIndex,
    setScrollOffset,
    adjustScrollOffset,
    handleSaveAndClose,
    isDirty,
    initialThinkingEnabled,
    setShowThinkingWarning,
    setRemoteHomeSettingsNotice,
    recordTouchedSetting,
    showConfigChangeResult,
    addNotification,
    isMapleJrExternalIncludes,
    setExternalIncludesApproved,
    touchedSettingsRef,
    mapleSundial,
    setTextEditId,
    setTextEditValue,
    setTextEditCursor,
    setEnumPickerId,
    autoUpdaterDisabledReason,
    settingsData,
    setSettingsData,
    F,
  } = params;

  // Disable when submenu is open so the submenu's Dialog handles ESC, and in
  // search mode so the onKeyDown handler (which clears-then-exits search)
  // wins — otherwise Escape in search would jump straight to close.
  useKeybinding(
    'confirm:no',
    () => {
      if (isSearchModeRef.current) return false;
      handleSaveAndClose();
    },
    {
      context: 'Settings',
      isActive: showSubmenu === null && !isSearchMode && !headerFocused,
    },
  );
  // Both Enter (settings:close in defaultBindings) and Space (select:accept)
  // change/open the focused setting when not in search mode.
  useKeybinding(
    'settings:close',
    () => {
      if (isSearchModeRef.current) return false;
      toggleSetting();
    },
    {
      context: 'Settings',
      isActive: showSubmenu === null && !isSearchMode && !headerFocused,
    },
  );

  // Settings navigation and toggle actions via configurable keybindings.
  // Only active when not in search mode and no submenu is open.
  const toggleSetting = useCallback(
    (direction: 1 | -1 = 1) => {
      const setting = filteredSettingsItems[selectedIndexLive.current];
      if (!setting || !setting.onChange) {
        return;
      }

      // Official 2.1.331 (@361646200): enforce setting.lock in interactive Config UI.
      if (setting.lock !== undefined) {
        if (setting.lock.source === 'policy') {
          void refreshPolicyLimits().catch(() => {});
        }
        if (setting.lock.reason) {
          addNotification({
            key: 'config-change-refused',
            kind: 'warning',
            text: sanitizeConfigErrorMessage(setting.lock.reason),
            color: 'warning',
            priority: 'immediate',
          });
        }
        return;
      }

      if (setting.type === 'boolean') {
        // densable: off→on with grantBlocker shows qAr copy; otherwise open RemoteHomeSettings confirmation.
        if (setting.id === 'remoteHomeSettings' && setting.value === false) {
          const blocker = setting.grantBlocker;
          if (blocker !== undefined) {
            setRemoteHomeSettingsNotice(REMOTE_HOME_SETTINGS_GRANT_BLOCKERS[blocker]);
          } else {
            setShowSubmenu('RemoteHomeSettings');
            setTabsHidden(true);
          }
          return;
        }
        isDirty.current = true;
        const next = !setting.value;
        if (setting.id === 'remoteHomeSettings') {
          setRemoteHomeSettingsNotice(null);
        }
        const pending = setting.onChange(next);
        recordTouchedSetting(setting, next, pending);
        void Promise.resolve(pending)
          .then(result => {
            showConfigChangeResult(setting.id, result);
          })
          .catch((error: unknown) => {
            logError(error);
            addNotification({
              key: 'config-change-refused',
              kind: 'warning',
              text: `Setting change failed: ${sanitizeConfigErrorMessage(errorMessage(error))}`,
              color: 'warning',
              priority: 'immediate',
            });
          });
        if (setting.id === 'thinking') {
          const backToInitial = next === initialThinkingEnabled.current;
          if (backToInitial) {
            setShowThinkingWarning(false);
          } else if (context.messages.some(m => m.type === 'assistant')) {
            setShowThinkingWarning(true);
          }
        }
        return;
      }

      // densable Jr(Rn) → phn(false, "config_toggle") then T(false); no submenu.
      if (isMapleJrExternalIncludes(setting)) {
        recordExternalIncludesDecision(false, 'config_toggle', context);
        setExternalIncludesApproved(false);
        touchedSettingsRef.current.add({ id: setting.id, before: String(setting.value), asked: 'false' });
        return;
      }

      if (setting.id === 'agentsView') {
        setShowSubmenu('AgentsView');
        setTabsHidden(true);
        return;
      }

      if (mapleSundial && setting.id === 'notifChannel') {
        setShowSubmenu('Notifications');
        setTabsHidden(true);
        return;
      }

      if (setting.provided !== undefined && setting.type === 'managedEnum') {
        const displayValue = formatSettingDisplayValue(setting);
        setTextEditId(setting.id);
        setTextEditValue(displayValue);
        setTextEditCursor(displayValue.length);
        setShowSubmenu('TextEdit');
        setTabsHidden(true);
        return;
      }

      if (
        setting.id === 'theme' ||
        setting.id === 'model' ||
        setting.id === 'showExternalIncludesDialog' ||
        setting.id === 'outputStyle' ||
        setting.id === 'language'
      ) {
        // managedEnum items open a submenu — isDirty is set by the submenu's
        // completion callback, not here (submenu may be cancelled).
        switch (setting.id) {
          case 'theme':
            setShowSubmenu('Theme');
            setTabsHidden(true);
            return;
          case 'model':
            setShowSubmenu('Model');
            setTabsHidden(true);
            return;
          case 'showExternalIncludesDialog':
            setShowSubmenu('ExternalIncludes');
            setTabsHidden(true);
            return;
          case 'outputStyle':
            setShowSubmenu('OutputStyle');
            setTabsHidden(true);
            return;
          case 'language':
            setShowSubmenu('Language');
            setTabsHidden(true);
            return;
        }
      }

      if (setting.id === 'autoUpdatesChannel') {
        if (autoUpdaterDisabledReason) {
          // Auto-updates are disabled - show enable dialog instead
          setShowSubmenu('EnableAutoUpdates');
          setTabsHidden(true);
          return;
        }
        const currentChannel = settingsData?.autoUpdatesChannel ?? 'latest';
        if (currentChannel === 'latest') {
          // Switching to stable - show downgrade dialog
          setShowSubmenu('ChannelDowngrade');
          setTabsHidden(true);
        } else {
          // Switching to latest - ask config.set hook before persisting
          void saveAutoUpdatesChannelWithConfigSetHook('latest', currentChannel, finalChannel => {
            isDirty.current = true;
            const nextChannelValue = finalChannel === 'latest' ? undefined : finalChannel;
            F({
              autoUpdatesChannel: nextChannelValue,
              minimumVersion: undefined,
            });
            setSettingsData(prev => ({
              ...prev,
              autoUpdatesChannel: nextChannelValue,
              minimumVersion: undefined,
            }));
            logEvent('tengu_autoupdate_channel_changed', {
              channel: finalChannel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            });
          });
        }
        return;
      }

      if (setting.type === 'enum' && setting.pickToCommit) {
        setEnumPickerId(setting.id);
        setShowSubmenu('EnumPicker');
        setTabsHidden(true);
        return;
      }

      if (setting.type === 'enum') {
        isDirty.current = true;
        const currentIndex = setting.options.indexOf(setting.value);
        const nextIndex = cycleEnumOptionIndex(currentIndex, setting.options.length, direction);
        const nextValue = setting.options[nextIndex]!;
        const pending = setting.onChange(nextValue);
        recordTouchedSetting(setting, nextValue, pending);
        void Promise.resolve(pending)
          .then(result => {
            showConfigChangeResult(setting.id, result);
          })
          .catch((error: unknown) => {
            logError(error);
            addNotification({
              key: 'config-change-refused',
              kind: 'warning',
              text: `Setting change failed: ${sanitizeConfigErrorMessage(errorMessage(error))}`,
              color: 'warning',
              priority: 'immediate',
            });
          });
        return;
      }
    },
    [
      addNotification,
      autoUpdaterDisabledReason,
      context,
      F,
      filteredSettingsItems,
      initialThinkingEnabled,
      isDirty,
      isMapleJrExternalIncludes,
      mapleSundial,
      recordTouchedSetting,
      selectedIndexLive,
      setEnumPickerId,
      setExternalIncludesApproved,
      setRemoteHomeSettingsNotice,
      setSettingsData,
      setShowSubmenu,
      setShowThinkingWarning,
      setTabsHidden,
      setTextEditCursor,
      setTextEditId,
      setTextEditValue,
      settingsData?.autoUpdatesChannel,
      showConfigChangeResult,
      touchedSettingsRef,
    ],
  );

  const moveSelection = (delta: -1 | 1): void => {
    setShowThinkingWarning(false);
    const newIndex = Math.max(0, Math.min(filteredSettingsItems.length - 1, selectedIndexLive.current + delta));
    setSelectedIndex(newIndex);
    adjustScrollOffset(newIndex);
  };

  useKeybindings(
    {
      'select:previous': () => {
        if (isSearchModeRef.current) return false;
        if (selectedIndexLive.current === 0) {
          // ↑ at top enters search mode so users can type-to-filter after
          // reaching the list boundary. Wheel-up (scroll:lineUp) clamps
          // instead — overshoot shouldn't move focus away from the list.
          setShowThinkingWarning(false);
          setSearchModeSync(true);
          setScrollOffset(0);
        } else {
          moveSelection(-1);
        }
      },
      'select:next': () => {
        if (isSearchModeRef.current) return false;
        moveSelection(1);
      },
      // Wheel. ScrollKeybindingHandler's scroll:line* returns false (not
      // consumed) when the ScrollBox content fits — which it always does
      // here because the list is paginated (slice). The event falls through
      // to this handler which navigates the list, clamping at boundaries.
      'scroll:lineUp': () => {
        if (isSearchModeRef.current) return false;
        moveSelection(-1);
      },
      'scroll:lineDown': () => {
        if (isSearchModeRef.current) return false;
        moveSelection(1);
      },
      'select:accept': () => {
        if (isSearchModeRef.current) return false;
        toggleSetting(1);
      },
      'select:previousValue': () => {
        if (isSearchModeRef.current) return false;
        toggleSetting(-1);
      },
      'select:nextValue': () => {
        if (isSearchModeRef.current) return false;
        toggleSetting(1);
      },
      'settings:search': () => {
        if (isSearchModeRef.current) return false;
        setSearchModeSync(true);
        setSearchQuery('');
      },
    },
    {
      context: 'Settings',
      isActive: showSubmenu === null && !isSearchMode && !headerFocused,
    },
  );

  // Combined key handling across search/list modes. Branch order mirrors
  // the original useInput gate priority: submenu and header short-circuit
  // first (their own handlers own input), then search vs. list.
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (showSubmenu !== null) return;
      if (headerFocused) return;
      // densable Wl: search — first Esc clears query, second Esc exits search
      // (`be()` / Ye(!1)). Settings confirm:no stays ceded while header unfocused.
      if (isSearchModeRef.current) {
        if ((e.key === 'return' || e.key === 'down') && filteredSettingsItems.length === 0) {
          e.preventDefault();
          return;
        }
        handleSearchKeyDown(e);
        if (e.key === 'escape') {
          e.preventDefault();
          return;
        }
        if (e.key === 'return' || e.key === 'down' || e.key === 'wheeldown') {
          e.preventDefault();
          setSearchModeSync(false);
          setSelectedIndex(0);
          setScrollOffset(0);
          return;
        }
        if (e.defaultPrevented) return;
        if (e.key === 'tab' || e.key === 'left' || e.key === 'right') {
          e.preventDefault();
          return;
        }
        return;
      }
      if (e.defaultPrevented) return;
      // List mode: left/right/tab/return/space cycle or open the selected option's value.
      // These keys used to switch tabs; now they only do so when the tab row is
      // explicitly focused (see headerFocused in Settings.tsx).
      if (e.key === 'left' || e.key === 'right' || e.key === 'tab') {
        e.preventDefault();
        toggleSetting();
        return;
      }
      if (!e.ctrl && !e.meta && (e.key === 'return' || e.key === ' ')) {
        e.preventDefault();
        toggleSetting();
        return;
      }
      // Official 2.1.326 #125 + 2.1.328 #603: printable chars or multi-char IME / dictation input enter search; `/` opens empty search.
      if (e.ctrl || e.meta) return;
      if (e.key === 'j' || e.key === 'k') return;
      const isNamedNonPrintable =
        e.name === 'up' ||
        e.name === 'down' ||
        e.name === 'left' ||
        e.name === 'right' ||
        e.name === 'return' ||
        e.name === 'escape' ||
        e.name === 'tab' ||
        e.name === 'backspace' ||
        e.name === 'delete' ||
        e.name === 'home' ||
        e.name === 'end' ||
        e.name === 'pageup' ||
        e.name === 'pagedown';
      const isPrintableSearchInput =
        e.key.length > 0 && e.key !== ' ' && !isNamedNonPrintable && !/\p{Cc}/u.test(e.key);
      if (isPrintableSearchInput) {
        e.preventDefault();
        setSearchModeSync(true);
        setSearchQuery(e.key === '/' ? '' : e.key);
      }
    },
    [
      showSubmenu,
      headerFocused,
      isSearchModeRef,
      setSearchModeSync,
      setSearchQuery,
      setSelectedIndex,
      setScrollOffset,
      toggleSetting,
      handleSearchKeyDown,
      filteredSettingsItems.length,
    ],
  );

  return { toggleSetting, moveSelection, handleKeyDown };
}
