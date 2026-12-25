// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { feature } from 'bun:bundle';
import {
  Box,
  type DOMElement,
  measureElement,
  useFocusReclaim,
  useSearchInput,
  useTabHeaderFocus,
  useTerminalFocus,
  useTheme,
  useThemeSetting,
  useWantEveryKey,
} from '@anthropic/ink';
import * as React from 'react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_OUTPUT_STYLE_NAME } from 'src/constants/outputStyles.js';
import { getMemoryFiles, hasExternalClaudeMdIncludes, type MemoryFileInfo } from 'src/utils/claudemd.js';
import { buildConfigDisplayEntries, displayIndexForSetting } from 'src/utils/configCatalog.js';
import { isEnvTruthy } from 'src/utils/envUtils.js';
import { getIsRemoteMode, getUserMsgOptIn } from '../../bootstrap/state.js';
import { useIsInsideModal, useModalOrTerminalSize } from '../../context/modalContext.js';
import { useNotifications } from '../../context/notifications.js';
import { useSessionServices } from '../../context/sessionServices.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js';
import { useAppState, useAppStateStore, useSetAppState } from '../../state/AppState.js';
import {
  getAutoUpdaterDisabledReason,
  getCurrentProjectConfig,
  getEffectiveGlobalConfig,
  type GlobalConfig,
  type OutputStyle,
  saveGlobalConfig,
} from '../../utils/config.js';
import { isFastModeEnabled } from '../../utils/fastMode.js';
import { hasAccessToIDEExtensionDiffFeature } from '../../utils/ide.js';
import { permissionModeFromString } from '../../utils/permissions/PermissionMode.js';
import { getAutoModeEnabledState, hasAutoModeOptInAnySource } from '../../utils/permissions/permissionSetup.js';
import { hasMatchingFunctionHook } from '../../utils/plugins/functionHooksModules.js';
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js';
import { getInitialSettings, getSettingsForSource, updateSettingsForSource } from '../../utils/settings/settings.js';
import type { SettingsJson } from '../../utils/settings/types.js';
import { configLabelColumnWidth, configMaxVisibleRows } from '../../utils/transcriptFooterHints.js';
import { ConfigSettingsList } from './config/ConfigSettingsList.js';
import { ConfigSubmenus } from './config/ConfigSubmenus.js';
import { ceFromCommandContext, hKe } from './config/catalog.js';
import { buildRemoteControlSettingRow } from './config/catalogBehaviorAndIntegrationsRows.js';
import { collectConfigExitSummaryLines, revertConfigChangesToSnapshot } from './config/exitSummaryAndRevert.js';
import {
  buildConfigExitSummaryLines,
  coerceLanguageConfigInput,
  cycleEnumOptionIndex,
  formatConfigExitSummaryLine,
  formatConfigOnOffValue,
  formatShortNotifChannel,
  getConfigModelOptions,
  sanitizeConfigErrorMessage,
} from './config/formatters.js';
import {
  describeConfigRowsWithHooks,
  runFastModePreModelSwitchCheck,
  saveAutoUpdatesChannelWithConfigSetHook,
  syncPushNotificationPreferences,
  wrapSettingWithConfigSetHook,
} from './config/hooksAndSync.js';
import {
  getConfigOverrideNotice,
  getRemoteControlLockInfo,
  isClawdFileProgressRowVisible,
} from './config/overrideNotices.js';
import { createPanelConfigChangeHandlers } from './config/panelChangeHandlers.js';
import {
  persistPluginConfigOption,
  pluginConfigIdAliases,
  pluginConfigSettings,
  weConfigPluginRows,
} from './config/pluginConfigRows.js';
import {
  buildAlwaysDeliverBinding,
  getAlwaysDeliverInSessionState,
  resetConfigRowSeenFlagsForTesting,
  setAlwaysDeliverInSessionState,
} from './config/sessionAndConsent.js';
import {
  asConfigSettingChange,
  type ConfigDescribeOverride,
  type ConfigHookOrigin,
  type ConfigProps,
  NOTIF_CHANNEL_OPTIONS,
  PLUGIN_CONFIG_REMOTE_REFUSAL,
  SETTINGS_SAVE_FAILED_MESSAGE,
  SETTINGS_SAVE_FAILED_NOTIFICATION_KEY,
  type Setting,
  type SubMenu,
  type TouchedConfigEntry,
  UNATTENDED_SERVING_LABELS,
} from './config/types.js';
import { useConfigKeyboard } from './config/useConfigKeyboard.js';

export {
  buildConfigExitSummaryLines,
  buildRemoteControlSettingRow,
  ceFromCommandContext,
  coerceLanguageConfigInput,
  cycleEnumOptionIndex,
  describeConfigRowsWithHooks,
  formatConfigExitSummaryLine,
  formatConfigOnOffValue,
  formatShortNotifChannel,
  getAlwaysDeliverInSessionState,
  getConfigModelOptions,
  getConfigOverrideNotice,
  getRemoteControlLockInfo,
  hKe,
  isClawdFileProgressRowVisible,
  NOTIF_CHANNEL_OPTIONS,
  persistPluginConfigOption,
  PLUGIN_CONFIG_REMOTE_REFUSAL,
  pluginConfigIdAliases,
  pluginConfigSettings,
  resetConfigRowSeenFlagsForTesting,
  runFastModePreModelSwitchCheck,
  sanitizeConfigErrorMessage,
  saveAutoUpdatesChannelWithConfigSetHook,
  setAlwaysDeliverInSessionState,
  type Setting,
  SETTINGS_SAVE_FAILED_MESSAGE,
  SETTINGS_SAVE_FAILED_NOTIFICATION_KEY,
  syncPushNotificationPreferences,
  UNATTENDED_SERVING_LABELS,
  weConfigPluginRows,
  wrapSettingWithConfigSetHook,
};

export function Config({
  onClose,
  context,
  setTabsHidden,
  onIsSearchModeChange,
  contentHeight,
}: ConfigProps): React.ReactNode {
  const { headerFocused, focusHeader, blurHeader } = useTabHeaderFocus();
  const insideModal = useIsInsideModal();
  const [, setTheme] = useTheme();
  const themeSetting = useThemeSetting();
  const [globalConfig, setGlobalConfig] = useState(() => getEffectiveGlobalConfig());
  const initialConfig = React.useRef(getEffectiveGlobalConfig());
  const [settingsData, setSettingsData] = useState(getInitialSettings());
  const initialSettingsData = React.useRef(getInitialSettings());
  const [currentOutputStyle, setCurrentOutputStyle] = useState<OutputStyle>(
    settingsData?.outputStyle || DEFAULT_OUTPUT_STYLE_NAME,
  );
  const initialOutputStyle = React.useRef(currentOutputStyle);
  const [currentLanguage, setCurrentLanguage] = useState<string | undefined>(settingsData?.language);
  const initialLanguage = React.useRef(currentLanguage);
  // densable 247 Ni: toggle reads he[tt()], not closed-over L / be[c??L].
  const [selectedIndex, setSelectedIndexState] = useState(0);
  const selectedIndexLive = useRef(0);
  const setSelectedIndex = useCallback((action: React.SetStateAction<number>): void => {
    const next = typeof action === 'function' ? action(selectedIndexLive.current) : action;
    selectedIndexLive.current = next;
    setSelectedIndexState(next);
  }, []);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [isSearchMode, setIsSearchMode] = useState(false);
  const isTerminalFocused = useTerminalFocus();
  const terminalSize = useTerminalSize();
  // densable sda: size against modal columns (terminal-4) when fullscreen.
  const { rows, columns } = useModalOrTerminalSize(terminalSize);
  // densable sda X: label col = min(44, max(14, columns-16))
  const labelWidth = configLabelColumnWidth(columns);
  // densable sda: measure keyboard-hint footer (flexShrink:0) so list height
  // never steals its rows — fullscreen /config was clipping the footer.
  const footerRef = useRef<DOMElement>(null);
  const [footerHeight, setFooterHeight] = useState(1);
  // contentHeight is set by Settings.tsx (same value passed to Tabs to fix
  // pane height across all tabs — prevents layout jank when switching).
  // densable: maxVisible = max(5, contentHeight - 8 - footerHeight).
  const paneCap = contentHeight ?? Math.min(Math.floor(rows * 0.8), 30);
  const maxVisible = configMaxVisibleRows(paneCap, footerHeight);
  const mainLoopModel = useAppState(s => s.mainLoopModel);
  const verbose = useAppState(s => s.verbose);
  const thinkingEnabled = useAppState(s => s.thinkingEnabled);
  const isFastMode = useAppState(s => (isFastModeEnabled() ? s.fastMode : false));
  const promptSuggestionEnabled = useAppState(s => s.promptSuggestionEnabled);
  const enabledPlugins = useAppState(s => s.plugins.enabled);
  const [pluginConfigEpoch, setPluginConfigEpoch] = useState(0);
  // Show auto in the default-mode dropdown when the user has opted in OR the
  // config is fully 'enabled' — even if currently circuit-broken ('disabled'),
  // an opted-in user should still see it in settings (it's a temporary state).
  const showAutoInDefaultModePicker = feature('TRANSCRIPT_CLASSIFIER')
    ? hasAutoModeOptInAnySource() || getAutoModeEnabledState() === 'enabled'
    : false;
  const explicitDefaultPermissionMode = settingsData?.permissions?.defaultMode;
  const derivedDefaultPermissionIsAuto = feature('TRANSCRIPT_CLASSIFIER')
    ? !explicitDefaultPermissionMode && getAutoModeEnabledState() === 'enabled'
    : false;
  const currentDefaultPermissionMode = permissionModeFromString(
    explicitDefaultPermissionMode ?? (derivedDefaultPermissionIsAuto ? 'auto' : 'default'),
  );
  // Chat/Transcript view picker is visible to entitled users (pass the GB
  // gate) even if they haven't opted in this session — it IS the persistent
  // opt-in. 'chat' written here is read at next startup by main.tsx which
  // sets userMsgOptIn if still entitled.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const showDefaultViewPicker =
    feature('KAIROS') || feature('KAIROS_BRIEF')
      ? (
          require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
        ).isBriefEntitled()
      : false;
  /* eslint-enable @typescript-eslint/no-require-imports */
  const setAppState = useSetAppState();
  const [changes, setChanges] = useState<{ [key: string]: unknown }>({});
  const initialThinkingEnabled = React.useRef(thinkingEnabled);
  // Per-source settings snapshots for revert-on-escape. getInitialSettings()
  // returns merged-across-sources which can't tell us what to delete vs
  // restore; per-source snapshots + updateSettingsForSource's
  // undefined-deletes-key semantics can. Lazy-init via useState (no setter) to
  // avoid reading settings files on every render — useRef evaluates its arg
  // eagerly even though only the first result is kept.
  const [initialLocalSettings] = useState(() => getSettingsForSource('localSettings'));
  const [initialUserSettings] = useState(() => getSettingsForSource('userSettings'));
  const initialThemeSetting = React.useRef(themeSetting);
  // AppState fields Config may modify — snapshot once at mount.
  const store = useAppStateStore();
  const [initialAppState] = useState(() => {
    const s = store.getState();
    return {
      mainLoopModel: s.mainLoopModel,
      mainLoopModelForSession: s.mainLoopModelForSession,
      verbose: s.verbose,
      thinkingEnabled: s.thinkingEnabled,
      fastMode: s.fastMode,
      promptSuggestionEnabled: s.promptSuggestionEnabled,
      awaySummaryEnabled: s.awaySummaryEnabled,
      isBriefOnly: s.isBriefOnly,
      replBridgeEnabled: s.replBridgeEnabled,
      replBridgeOutboundOnly: s.replBridgeOutboundOnly,
      settings: s.settings,
    };
  });
  // Bootstrap state snapshot — userMsgOptIn is outside AppState, so
  // revertChanges needs to restore it separately.
  const [initialUserMsgOptIn] = useState(() =>
    feature('KAIROS') || feature('KAIROS_BRIEF') ? getUserMsgOptIn() : false,
  );
  // Set on first user-visible change; gates revertChanges() on Escape so
  // opening-then-closing doesn't trigger redundant disk writes.
  const isDirty = React.useRef(false);
  const [showThinkingWarning, setShowThinkingWarning] = useState(false);
  const [showSubmenu, setShowSubmenu] = useState<SubMenu | null>(null);
  // densable Ye/Fe — setting id for EnumPicker (pickToCommit enums).
  const [enumPickerId, setEnumPickerId] = useState<string | null>(null);
  // densable Ti/Di/es/xi — setting id and draft text for TextEdit (plugin string/number).
  const [textEditId, setTextEditId] = useState<string | null>(null);
  const [textEditValue, setTextEditValue] = useState('');
  const [textEditCursor, setTextEditCursor] = useState(0);
  // densable Pe / w0t — tengu_maple_sundial (default false).
  const mapleSundial = getFeatureValue_CACHED_MAY_BE_STALE('tengu_maple_sundial', false);
  const { addNotification } = useNotifications();
  // Official 2.1.331 `wt` — track every touched setting & plugin option so exit summary covers all changes.
  const touchedSettingsRef = useRef<Set<TouchedConfigEntry>>(new Set());
  // Official 2.1.348 (#475): track failed setting saves so /config never claims a change was made when writing failed.
  const failedSettingIdsRef = useRef<Set<string>>(new Set());
  const lastSaveErrorMessageRef = useRef<string | null>(null);
  const latestFastPickRef = useRef(0);
  const recordTouchedSetting = useCallback((setting: Setting, nextValue: boolean | string, pending: unknown) => {
    const entry: TouchedConfigEntry = {
      id: setting.id,
      asked: String(nextValue),
      before: String(setting.value),
    };
    touchedSettingsRef.current.add(entry);
    failedSettingIdsRef.current.delete(setting.id);
    void Promise.resolve(pending).then(
      res => {
        const change = asConfigSettingChange(res);
        if (change?.error) {
          touchedSettingsRef.current.delete(entry);
          failedSettingIdsRef.current.add(setting.id);
          lastSaveErrorMessageRef.current = change.error.message;
        }
      },
      err => {
        touchedSettingsRef.current.delete(entry);
        failedSettingIdsRef.current.add(setting.id);
        lastSaveErrorMessageRef.current = err instanceof Error ? err.message : String(err);
      },
    );
  }, []);
  // densable DualInk-off `Si`/`bo` — remoteHomeSettings paints on the row, not H().
  const [remoteHomeSettingsNotice, setRemoteHomeSettingsNotice] = useState<string | null>(null);
  const showConfigChangeResult = useCallback(
    (settingId: string, result: unknown) => {
      const change = asConfigSettingChange(result);
      if (settingId === 'remoteHomeSettings') {
        if (change?.error) {
          setRemoteHomeSettingsNotice(sanitizeConfigErrorMessage(change.error.message));
        } else if (change?.messageSuffix) {
          setRemoteHomeSettingsNotice(sanitizeConfigErrorMessage(`Saved${change.messageSuffix}`));
        } else {
          setRemoteHomeSettingsNotice(null);
        }
        return;
      }
      if (change?.error) {
        addNotification({
          key: 'config-change-refused',
          kind: 'warning',
          text: sanitizeConfigErrorMessage(change.error.message),
          color: 'warning',
          priority: 'immediate',
        });
        return;
      }
      if (change?.messageSuffix) {
        addNotification({
          key: 'config-change-note',
          kind: 'feedback',
          text: sanitizeConfigErrorMessage(change.messageSuffix.replace(/^ · /, '')),
          priority: 'immediate',
        });
      }
    },
    [addNotification],
  );
  // densable w/T — Lf().hasClaudeMdExternalIncludesApproved === true.
  const [externalIncludesApproved, setExternalIncludesApproved] = useState(
    () => getCurrentProjectConfig().hasClaudeMdExternalIncludesApproved === true,
  );
  // densable Jr — Pe && managedEnum && showExternalIncludesDialog && w.
  const isMapleJrExternalIncludes = useCallback(
    (setting: Setting) =>
      mapleSundial &&
      setting.type === 'managedEnum' &&
      setting.id === 'showExternalIncludesDialog' &&
      externalIncludesApproved,
    [mapleSundial, externalIncludesApproved],
  );
  // densable sda: measure keyboard-hint footer after paint so maxVisible can
  // reserve its rows (flexShrink:0 alone isn't enough when list height is
  // computed up-front).
  useLayoutEffect(() => {
    if (!footerRef.current) return;
    const h = measureElement(footerRef.current).height;
    if (h > 0 && h !== footerHeight) setFooterHeight(h);
  }, [headerFocused, isSearchMode, columns, rows, footerHeight, showSubmenu]);
  const isScreenReader = isScreenReaderModeEnabled();
  const containerRef = useRef<DOMElement>(null);
  useFocusReclaim(containerRef, isScreenReader ? false : !headerFocused);

  // #603 (2.1.328): keep synchronous refs in lockstep with isSearchMode / isSearchActive
  // so a fast burst of keystrokes entering search mode never drops characters 2..N
  // or `j`/`k` before React commits `isSearchMode = true`.
  const isSearchModeRef = useRef(isSearchMode);
  isSearchModeRef.current = isSearchMode;
  const isSearchActive = isSearchMode && showSubmenu === null && !headerFocused;
  const isSearchActiveRef = useRef(isSearchActive);
  isSearchActiveRef.current = isSearchActive;
  const setSearchModeSync = useCallback(
    (next: boolean) => {
      isSearchModeRef.current = next;
      isSearchActiveRef.current = next && showSubmenu === null && !headerFocused;
      setIsSearchMode(next);
    },
    [showSubmenu, headerFocused],
  );

  // Official 2.1.328 (#603): receive every keypress while search input is active.
  useWantEveryKey(isSearchActive);

  const {
    query: searchQuery,
    setQuery: setSearchQuery,
    cursorOffset: searchCursorOffset,
    handleKeyDown: handleSearchKeyDown,
    handlePaste: handleSearchPaste,
  } = useSearchInput({
    isActive: isSearchActive,
    isActiveRef: isSearchActiveRef,
    onExit: () => setSearchModeSync(false),
    onExitUp: focusHeader,
    // Ctrl+C/D must reach Settings' useExitOnCtrlCD; 'd' also avoids
    // double-action (delete-char + exit-pending).
    passthroughCtrlKeys: ['c', 'd'],
  });

  // densable ps Ri=!te — Config owns Esc while the tab header is unfocused
  // (search first Esc clears/exits via handleKeyDown; list Esc uses confirm:no).
  const ownsEsc = !headerFocused;
  React.useEffect(() => {
    onIsSearchModeChange?.(ownsEsc);
  }, [ownsEsc, onIsSearchModeChange]);

  const { storageV5 } = useSessionServices();
  const isConnectedToIde = hasAccessToIDEExtensionDiffFeature(context.options.mcpClients);
  const isFileCheckpointingAvailable = !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING);
  const [saveFailedWarning, setSaveFailedWarning] = useState(false);

  // Official 2.1.327 (#395) `fx` & 2.1.348 (#475): surface a persistent warning
  // whenever saving a settings change to disk fails and record the error so
  // /config never claims the change was saved.
  const reportSaveResult = useCallback(
    <T extends { error?: Error | null } | undefined>(result: T): T => {
      if (result?.error) {
        setSaveFailedWarning(true);
        lastSaveErrorMessageRef.current = result.error.message;
        addNotification({
          key: SETTINGS_SAVE_FAILED_NOTIFICATION_KEY,
          text: SETTINGS_SAVE_FAILED_MESSAGE,
          color: 'warning',
          priority: 'medium',
        });
      }
      return result;
    },
    [addNotification],
  );

  // densable bvr F/B/W. Official: if $t() && D !== undefined, pass D as last
  // persist arg. Local has no $t()/tn().storageV5 host — disk path (omit D).
  const F = useCallback(
    function F(patch: SettingsJson) {
      return reportSaveResult(updateSettingsForSource('userSettings', patch));
    },
    [reportSaveResult],
  );
  const B = useCallback(
    function B<K extends keyof SettingsJson>(key: K, value: SettingsJson[K]) {
      return reportSaveResult(updateSettingsForSource('userSettings', { [key]: value } as SettingsJson));
    },
    [reportSaveResult],
  );
  const W = useCallback(
    function W(updater: (current: GlobalConfig) => GlobalConfig): { error: Error | null } {
      try {
        const saved = saveGlobalConfig(updater);
        if (!saved) {
          return reportSaveResult({
            error: new Error('Failed to write configuration file'),
          });
        }
        return { error: null };
      } catch (err) {
        return reportSaveResult({
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    },
    [reportSaveResult],
  );

  const memoryFiles = React.use(getMemoryFiles(true)) as MemoryFileInfo[];
  const shouldShowExternalIncludesToggle = hasExternalClaudeMdIncludes(memoryFiles);
  const autoUpdaterDisabledReason = getAutoUpdaterDisabledReason();
  const saveModelAsDefaultRef = useRef(false);

  const { onChangeMainModelConfig, onChangeVerbose } = createPanelConfigChangeHandlers({
    mainLoopModel,
    globalConfig,
    setGlobalConfig,
    setSettingsData,
    setAppState,
    setChanges,
    F,
    B,
  });

  // Official 2.1.331: interactive session-scoped alwaysDeliverInSession binding.
  const currentToolPermMode = useAppState(s => s.toolPermissionContext.mode);
  const alwaysDeliverBinding = buildAlwaysDeliverBinding(currentToolPermMode);

  // TODO: Add MCP servers
  // densable U_c — section-order the rows we already have; do not invent.
  // densable Ee/IRn: append enabled-plugin userConfig rows after the core catalog.
  void pluginConfigEpoch;
  const { settings: coreSettings } = hKe({
    globalConfig,
    setGlobalConfig,
    settingsData,
    setSettingsData,
    verbose,
    thinkingEnabled,
    isFastMode,
    promptSuggestionEnabled,
    mainLoopModel,
    currentOutputStyle,
    setCurrentOutputStyle,
    currentLanguage,
    setCurrentLanguage,
    themeSetting,
    storageV5,
    isConnectedToIde,
    isFileCheckpointingAvailable,
    shouldShowExternalIncludesToggle,
    autoUpdaterDisabledReason,
    showDefaultViewPicker,
    showAutoInDefaultModePicker,
    currentDefaultPermissionMode,
    mapleSundial,
    remoteToolServingOn: isEnvTruthy(process.env.CLAUDE_CODE_REMOTE_TOOL_SERVING),
    alwaysDeliver: alwaysDeliverBinding,
    setTheme,
    F,
    B,
    W,
    setAppState,
    setChanges,
    onChangeMainModelConfig,
    onChangeVerbose,
    reportSaveResult,
    messages: context.messages,
    readCurrentModel: () => store.getState().mainLoopModel,
    latestFastPickRef,
  });
  const hookOrigin: ConfigHookOrigin = getIsRemoteMode() ? { kind: 'bridge' } : { kind: 'composer' };
  const rawSettingsItems: Setting[] = weConfigPluginRows(coreSettings, enabledPlugins, {
    storageV5,
    reloadPlugins: context.reloadPlugins,
    ...(getIsRemoteMode() ? { refusal: PLUGIN_CONFIG_REMOTE_REFUSAL } : {}),
    onSaveResult: reportSaveResult,
    onPersisted() {
      setPluginConfigEpoch(n => n + 1);
    },
  }).map(item => wrapSettingWithConfigSetHook(item, hookOrigin));

  // Official 2.1.331 `_ci`: apply plugin `config.describe` hide/relabel hooks when registered.
  const [describeOverrides, setDescribeOverrides] = useState<Map<string, ConfigDescribeOverride>>(() => new Map());
  const rawSettingsIdsKey = rawSettingsItems.map(item => item.id).join('\0');
  React.useEffect(() => {
    if (!hasMatchingFunctionHook('config.describe')) {
      setDescribeOverrides(prev => (prev.size === 0 ? prev : new Map()));
      return;
    }
    let cancelled = false;
    void describeConfigRowsWithHooks(rawSettingsItems).then(next => {
      if (!cancelled) setDescribeOverrides(next);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawSettingsIdsKey]);

  const settingsItems: Setting[] = React.useMemo(() => {
    if (describeOverrides.size === 0) return rawSettingsItems;
    const out: Setting[] = [];
    for (const item of rawSettingsItems) {
      const override = describeOverrides.get(item.id);
      if (override?.hidden) continue;
      if (override) {
        out.push({
          ...item,
          label: override.label,
        } as Setting);
      } else {
        out.push(item);
      }
    }
    return out;
  }, [rawSettingsItems, describeOverrides]);

  // Filter settings based on search query
  const filteredSettingsItems = React.useMemo(() => {
    if (!searchQuery) return settingsItems;
    const lowerQuery = searchQuery.toLowerCase();
    return settingsItems.filter(setting => {
      if (setting.id.toLowerCase().includes(lowerQuery)) return true;
      const searchableText = 'searchText' in setting ? setting.searchText : setting.label;
      if (searchableText.toLowerCase().includes(lowerQuery)) return true;
      if (setting.type === 'enum') {
        return setting.options.some(opt => opt.toLowerCase().includes(lowerQuery));
      }
      return false;
    });
  }, [settingsItems, searchQuery]);

  // densable DualInk-off `us`/`Ki` — maple headings occupy maxVisible slots.
  const displayEntries = React.useMemo(
    () => buildConfigDisplayEntries(filteredSettingsItems, mapleSundial),
    [filteredSettingsItems, mapleSundial],
  );

  // densable Kr — EnumPicker looks up Ye on the unfiltered settings list (Dt).
  const enumPickerSetting = React.useMemo(() => {
    const found = settingsItems.find(item => item.id === enumPickerId);
    return found && found.type === 'enum' ? found : undefined;
  }, [settingsItems, enumPickerId]);

  const closeEnumPicker = useCallback(() => {
    setEnumPickerId(null);
    setShowSubmenu(null);
    setTabsHidden(false);
  }, [setTabsHidden]);

  // densable bt/ao — TextEdit looks up Ti on the unfiltered settings list.
  const textEditSetting = React.useMemo(() => {
    const found = settingsItems.find(item => item.id === textEditId);
    return found && found.type === 'managedEnum' ? found : undefined;
  }, [settingsItems, textEditId]);

  const closeTextEdit = useCallback(() => {
    setTextEditId(null);
    setShowSubmenu(null);
    setTabsHidden(false);
  }, [setTabsHidden]);

  useLayoutEffect(() => {
    if (showSubmenu === 'TextEdit' && textEditSetting === undefined) {
      closeTextEdit();
    } else if (showSubmenu === 'EnumPicker' && enumPickerSetting === undefined) {
      closeEnumPicker();
    }
  }, [showSubmenu, textEditSetting, enumPickerSetting, closeTextEdit, closeEnumPicker]);

  // Adjust selected index when filtered list shrinks, and keep the selected
  // item visible when maxVisible changes (e.g., terminal resize).
  React.useEffect(() => {
    if (selectedIndex >= filteredSettingsItems.length) {
      const newIndex = Math.max(0, filteredSettingsItems.length - 1);
      setSelectedIndex(newIndex);
      const display = displayIndexForSetting(displayEntries, newIndex);
      setScrollOffset(Math.max(0, display - maxVisible + 1));
      return;
    }
    const display = displayIndexForSetting(displayEntries, selectedIndex);
    setScrollOffset(prev => {
      if (display < prev) return display;
      if (display >= prev + maxVisible) return display - maxVisible + 1;
      return prev;
    });
  }, [filteredSettingsItems.length, selectedIndex, maxVisible, displayEntries, setSelectedIndex]);

  // Keep the selected item visible within the scroll window.
  // Called synchronously from navigation handlers to avoid a render frame
  // where the selected item falls outside the visible window.
  const adjustScrollOffset = useCallback(
    (newIndex: number) => {
      const display = displayIndexForSetting(displayEntries, newIndex);
      setScrollOffset(prev => {
        if (display < prev) return display;
        if (display >= prev + maxVisible) return display - maxVisible + 1;
        return prev;
      });
    },
    [maxVisible, displayEntries],
  );

  // Enter: keep all changes (already persisted by onChange handlers), close
  // with a summary of what changed.
  const handleSaveAndClose = useCallback(() => {
    // Submenu handling: each submenu has its own Enter/Esc — don't close
    // the whole panel while one is open.
    if (showSubmenu !== null) {
      return;
    }
    const allFormattedChanges = collectConfigExitSummaryLines({
      changes,
      globalConfig,
      initialConfig: initialConfig.current,
      settingsData,
      initialSettingsData: initialSettingsData.current,
      themeSetting,
      initialThemeSetting: initialThemeSetting.current,
      currentOutputStyle,
      initialOutputStyle: initialOutputStyle.current,
      currentLanguage,
      initialLanguage: initialLanguage.current,
      touchedSettings: touchedSettingsRef.current,
      settingsItems,
      mapleSundial,
      failedSettingIds: failedSettingIdsRef.current,
      saveFailedError: saveFailedWarning ? (lastSaveErrorMessageRef.current ?? SETTINGS_SAVE_FAILED_MESSAGE) : null,
    });
    if (allFormattedChanges.length > 0) {
      onClose(allFormattedChanges.join('\n'));
    } else {
      onClose('Config dialog dismissed', { display: 'system' });
    }
  }, [
    showSubmenu,
    changes,
    globalConfig,
    mainLoopModel,
    currentOutputStyle,
    currentLanguage,
    settingsData?.autoUpdatesChannel,
    settingsData?.idleCompaction,
    settingsData?.autoContinueAtUsageLimit,
    settingsData?.wheelScrollAccelerationEnabled,
    settingsData?.precomputeCompactionEnabled,
    settingsData?.showMessageTimestamps,
    isFastModeEnabled() ? (settingsData as Record<string, unknown> | undefined)?.fastMode : undefined,
    themeSetting,
    settingsItems,
    mapleSundial,
    onClose,
  ]);

  // Restore all state stores to their mount-time snapshots. Changes are
  // applied to disk/AppState immediately on toggle, so "cancel" means
  // actively writing the old values back.
  const revertChanges = useCallback(() => {
    revertConfigChangesToSnapshot({
      themeSetting,
      initialThemeSetting: initialThemeSetting.current,
      setTheme,
      W,
      F,
      initialConfig: initialConfig.current,
      initialLocalSettings,
      initialUserSettings,
      initialAppState,
      initialUserMsgOptIn,
      setAppState,
    });
  }, [
    themeSetting,
    setTheme,
    W,
    F,
    initialLocalSettings,
    initialUserSettings,
    initialAppState,
    initialUserMsgOptIn,
    setAppState,
  ]);

  // densable 2.1.289 ps: Esc closes and keeps applied changes (no revert);
  // both Enter and Space change/open the focused setting.
  void revertChanges;
  const [hoveredSettingId, setHoveredSettingId] = useState<string | null>(null);

  const { toggleSetting, moveSelection, handleKeyDown } = useConfigKeyboard({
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
  });

  return (
    <Box
      ref={containerRef}
      flexDirection="column"
      width="100%"
      {...(isScreenReader
        ? {}
        : {
            tabIndex: 0,
            autoFocus: !headerFocused,
            onKeyDown: handleKeyDown,
            onPaste: handleSearchPaste,
          })}
    >
      {showSubmenu !== null &&
      (showSubmenu !== 'EnumPicker' || enumPickerSetting !== undefined) &&
      (showSubmenu !== 'TextEdit' || textEditSetting !== undefined) ? (
        <ConfigSubmenus
          showSubmenu={showSubmenu}
          setShowSubmenu={setShowSubmenu}
          setTabsHidden={setTabsHidden}
          isDirty={isDirty}
          themeSetting={themeSetting}
          setTheme={setTheme}
          mainLoopModel={mainLoopModel}
          saveModelAsDefaultRef={saveModelAsDefaultRef}
          coreSettings={coreSettings}
          hookOrigin={hookOrigin}
          onChangeMainModelConfig={onChangeMainModelConfig}
          showConfigChangeResult={showConfigChangeResult}
          addNotification={addNotification}
          isFastMode={isFastMode}
          storageV5={storageV5}
          setRemoteHomeSettingsNotice={setRemoteHomeSettingsNotice}
          globalConfig={globalConfig}
          setGlobalConfig={setGlobalConfig}
          memoryFiles={memoryFiles}
          currentOutputStyle={currentOutputStyle}
          setCurrentOutputStyle={setCurrentOutputStyle}
          reportSaveResult={reportSaveResult}
          currentLanguage={currentLanguage}
          setCurrentLanguage={setCurrentLanguage}
          F={F}
          B={B}
          W={W}
          enumPickerSetting={enumPickerSetting}
          closeEnumPicker={closeEnumPicker}
          textEditSetting={textEditSetting}
          textEditValue={textEditValue}
          setTextEditValue={setTextEditValue}
          textEditCursor={textEditCursor}
          setTextEditCursor={setTextEditCursor}
          closeTextEdit={closeTextEdit}
          recordTouchedSetting={recordTouchedSetting}
          autoUpdaterDisabledReason={autoUpdaterDisabledReason}
          settingsData={settingsData}
          setSettingsData={setSettingsData}
        />
      ) : (
        <ConfigSettingsList
          insideModal={insideModal}
          headerFocused={headerFocused}
          blurHeader={blurHeader}
          isSearchMode={isSearchMode}
          isSearchModeRef={isSearchModeRef}
          setSearchModeSync={setSearchModeSync}
          searchQuery={searchQuery}
          searchCursorOffset={searchCursorOffset}
          isTerminalFocused={isTerminalFocused}
          showSubmenu={showSubmenu}
          filteredSettingsItems={filteredSettingsItems}
          displayEntries={displayEntries}
          scrollOffset={scrollOffset}
          maxVisible={maxVisible}
          selectedIndex={selectedIndex}
          setSelectedIndex={setSelectedIndex}
          adjustScrollOffset={adjustScrollOffset}
          moveSelection={moveSelection}
          toggleSetting={toggleSetting}
          labelWidth={labelWidth}
          hoveredSettingId={hoveredSettingId}
          setHoveredSettingId={setHoveredSettingId}
          showThinkingWarning={showThinkingWarning}
          setShowThinkingWarning={setShowThinkingWarning}
          remoteHomeSettingsNotice={remoteHomeSettingsNotice}
          mapleSundial={mapleSundial}
          isMapleJrExternalIncludes={isMapleJrExternalIncludes}
          autoUpdaterDisabledReason={autoUpdaterDisabledReason}
          settingsData={settingsData}
          footerRef={footerRef}
          saveFailedWarning={saveFailedWarning}
        />
      )}
    </Box>
  );
}
