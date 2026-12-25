import { feature } from 'bun:bundle';
import { Box, Byline, Dialog, KeyboardShortcutHint, Text } from '@anthropic/ink';
import figures from 'figures';
import * as React from 'react';
import { useCallback, useState } from 'react';
import { DEFAULT_OUTPUT_STYLE_NAME } from 'src/constants/outputStyles.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { getExternalClaudeMdIncludes, type MemoryFileInfo } from 'src/utils/claudemd.js';
import { getClaudeConfigHomeDir } from 'src/utils/envUtils.js';
import { getIsRemoteMode } from '../../../bootstrap/state.js';
import { saveThemeWithConfigSetHook } from '../../../commands/theme/theme.js';
import type { useNotifications } from '../../../context/notifications.js';
import {
  type AutoUpdaterDisabledReason,
  getGlobalConfig,
  type GlobalConfig,
  type OutputStyle,
  REMOTE_HOME_SETTINGS_GRANT_BLOCKERS,
  remoteHomeSettingsNotStoredMessage,
} from '../../../utils/config.js';
import { parseCustomThemeRef } from '../../../utils/customThemes.js';
import { errorMessage } from '../../../utils/errors.js';
import { isFastModeEffectivelyActive } from '../../../utils/fastMode.js';
import { getDisplayPath } from '../../../utils/file.js';
import { isLeftArrowFleetEnabled } from '../../../utils/leftArrowVia.js';
import { logError } from '../../../utils/log.js';
import { hasMatchingFunctionHook } from '../../../utils/plugins/functionHooksModules.js';
import { isSafeModeEnabled, safeModeDisableHint } from '../../../utils/safeMode.js';
import { isScreenReaderModeEnabled } from '../../../utils/screenReaderGate.js';
import { updateSettingsForSource } from '../../../utils/settings/settings.js';
import type { SettingsJson } from '../../../utils/settings/types.js';
import type { ThemeSetting } from '../../../utils/theme.js';
import { ChannelDowngradeDialog, type ChannelDowngradeChoice } from '../../ChannelDowngradeDialog.js';
import { ClaudeMdExternalIncludesDialog } from '../../ClaudeMdExternalIncludesDialog.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { Select } from '../../CustomSelect/index.js';
import { ItemList } from '../../ItemList.js';
import { LanguagePicker } from '../../LanguagePicker.js';
import { ModelPicker } from '../../ModelPicker.js';
import { OutputStylePicker } from '../../OutputStylePicker.js';
import TextInput from '../../TextInput.js';
import { ThemePicker } from '../../ThemePicker.js';
import {
  formatConfigOnOffValue,
  formatSettingDisplayValue,
  formatShortNotifChannel,
  sanitizeConfigErrorMessage,
} from './formatters.js';
import {
  enableRemoteHomeSettingsFromConfigPanel,
  saveAutoUpdatesChannelWithConfigSetHook,
  syncPushNotificationPreferences,
  wrapSettingWithConfigSetHook,
} from './hooksAndSync.js';
import {
  type ConfigHookOrigin,
  type ConfigSettingChange,
  NOTIF_CHANNEL_OPTIONS,
  type RemoteHomeSettingsDialogResult,
  type Setting,
  type SubMenu,
} from './types.js';

function RemoteHomeSettingsConfirmation({
  configHome,
  storageV5,
  onDone,
}: {
  configHome: string;
  storageV5?: unknown;
  onDone: (result: RemoteHomeSettingsDialogResult) => void;
}): React.ReactNode {
  const [submitting, setSubmitting] = useState(false);

  React.useEffect(() => {
    logEvent('tengu_home_settings_mode_prompt_shown', {
      origin: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });
  }, []);

  const handleChoice = useCallback(
    (choice: 'forward' | 'keep_local' | 'not_now') => {
      if (submitting) return;
      setSubmitting(true);
      logEvent('tengu_home_settings_mode_prompt', {
        choice: choice as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        origin: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      void enableRemoteHomeSettingsFromConfigPanel(choice, storageV5).then(result => {
        onDone(result);
      });
    },
    [submitting, storageV5, onDone],
  );

  return (
    <Dialog
      title="Use this machine's settings in cloud sessions?"
      onCancel={() => handleChoice('not_now')}
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description="skip for now"
            />
          </Byline>
        )
      }
    >
      <Box flexDirection="column" gap={1}>
        <Text bold>{getDisplayPath(configHome)}</Text>
        <Text>
          Send the CLAUDE.md, rules, output styles, and preferences in this folder, plus your portable permission rules,
          into each claude --cloud session. It skips credential files and files your Read rules or sandbox settings deny
          (your preferences and permission rules are still sent), never sends hooks, environment variables, MCP servers,
          or plugins, and copies no file from outside this folder, even through a link or an @import. Deny and ask rules
          can go with their paths; file rules need a ~/ or relative path. What is sent is encrypted at rest, and each
          launch shows whether it was sent.
        </Text>
        <Text dimColor>
          Without this, cloud sessions keep their own default settings, as they do today. Yes and No are saved for this
          machine; /config changes it later, from a session started without --cloud.
        </Text>
      </Box>
      <Select
        options={[
          { label: 'Yes, send my settings', value: 'forward' },
          { label: 'No, keep them on this machine', value: 'keep_local' },
          { label: 'Not now', value: 'not_now' },
        ]}
        defaultFocusValue="not_now"
        hideIndexes={!isScreenReaderModeEnabled()}
        isDisabled={submitting}
        onChange={value => handleChoice(value as 'forward' | 'keep_local' | 'not_now')}
        onCancel={() => handleChoice('not_now')}
      />
    </Dialog>
  );
}

type ConfigSubmenusProps = {
  showSubmenu: SubMenu;
  setShowSubmenu: (submenu: SubMenu | null) => void;
  setTabsHidden: (hidden: boolean) => void;
  isDirty: React.MutableRefObject<boolean>;
  themeSetting: ThemeSetting;
  setTheme: (setting: ThemeSetting) => void;
  mainLoopModel: string | null;
  saveModelAsDefaultRef: React.MutableRefObject<boolean>;
  coreSettings: readonly Setting[];
  hookOrigin: ConfigHookOrigin;
  onChangeMainModelConfig: (value: string | null, persistAsDefault?: boolean) => ConfigSettingChange | undefined;
  showConfigChangeResult: (settingId: string, result: unknown) => void;
  addNotification: ReturnType<typeof useNotifications>['addNotification'];
  isFastMode: boolean | undefined;
  storageV5: unknown;
  setRemoteHomeSettingsNotice: (notice: string | null) => void;
  globalConfig: GlobalConfig;
  setGlobalConfig: React.Dispatch<React.SetStateAction<GlobalConfig>>;
  memoryFiles: MemoryFileInfo[];
  currentOutputStyle: OutputStyle;
  setCurrentOutputStyle: (style: OutputStyle) => void;
  reportSaveResult: <T extends { error?: Error | null } | undefined>(result: T) => T;
  currentLanguage: string | undefined;
  setCurrentLanguage: (language: string | undefined) => void;
  F: (patch: SettingsJson) => { error: Error | null };
  B: <K extends keyof SettingsJson>(key: K, value: SettingsJson[K]) => { error: Error | null };
  W: (updater: (current: GlobalConfig) => GlobalConfig) => void;
  enumPickerSetting: Extract<Setting, { type: 'enum' }> | undefined;
  closeEnumPicker: () => void;
  textEditSetting: Extract<Setting, { type: 'managedEnum' }> | undefined;
  textEditValue: string;
  setTextEditValue: (value: string) => void;
  textEditCursor: number;
  setTextEditCursor: (offset: number) => void;
  closeTextEdit: () => void;
  recordTouchedSetting: (setting: Setting, nextValue: boolean | string, pending: unknown) => void;
  autoUpdaterDisabledReason: AutoUpdaterDisabledReason | null;
  settingsData: SettingsJson;
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>;
};

export function ConfigSubmenus(props: ConfigSubmenusProps): React.ReactNode {
  const {
    showSubmenu,
    setShowSubmenu,
    setTabsHidden,
    isDirty,
    themeSetting,
    setTheme,
    mainLoopModel,
    saveModelAsDefaultRef,
    coreSettings,
    hookOrigin,
    onChangeMainModelConfig,
    showConfigChangeResult,
    addNotification,
    isFastMode,
    storageV5,
    setRemoteHomeSettingsNotice,
    globalConfig,
    setGlobalConfig,
    memoryFiles,
    currentOutputStyle,
    setCurrentOutputStyle,
    reportSaveResult,
    currentLanguage,
    setCurrentLanguage,
    F,
    B,
    W,
    enumPickerSetting,
    closeEnumPicker,
    textEditSetting,
    textEditValue,
    setTextEditValue,
    textEditCursor,
    setTextEditCursor,
    closeTextEdit,
    recordTouchedSetting,
    autoUpdaterDisabledReason,
    settingsData,
    setSettingsData,
  } = props;

  // densable Pi/Fl — AgentsView submenu items and toggle handler.
  const agentsViewItems = React.useMemo(
    () => [
      ...(isLeftArrowFleetEnabled() && !getIsRemoteMode()
        ? [
            {
              id: 'leftArrowOpensAgents' as const,
              label: `${figures.arrowLeft} opens agents`,
              value: globalConfig.leftArrowOpensAgents ?? true,
            },
          ]
        : []),
      ...(isLeftArrowFleetEnabled()
        ? [
            {
              id: 'defaultToAgentsView' as const,
              label: 'Open agents view by default',
              value: globalConfig.defaultToAgentsView ?? false,
            },
          ]
        : []),
    ],
    [globalConfig.leftArrowOpensAgents, globalConfig.defaultToAgentsView],
  );

  // Official 2.1.328 `Hs` (`chunk@336694628.js:10638`) + 2.1.353 (#253) — dedicated Notifications submenu rows & handlers.
  const notificationsSubmenuItems = React.useMemo(
    () => [
      {
        value: 'channel' as const,
        label: 'Channel',
        facts: [formatShortNotifChannel(globalConfig.preferredNotifChannel)],
      },
      {
        value: 'previews' as const,
        label: 'Show previews in local notifications',
        facts: [formatConfigOnOffValue(globalConfig.showNotificationPreviews ?? true)],
      },
      ...(feature('KAIROS') || feature('KAIROS_PUSH_NOTIFICATION')
        ? [
            {
              value: 'inputNeeded' as const,
              label: 'Notify when Claude needs you',
              facts: [formatConfigOnOffValue(globalConfig.inputNeededNotifEnabled ?? false)],
            },
            {
              value: 'done' as const,
              label: 'Notify when Claude is done',
              facts: [formatConfigOnOffValue(globalConfig.agentPushNotifEnabled ?? false)],
            },
          ]
        : []),
    ],
    [
      globalConfig.preferredNotifChannel,
      globalConfig.showNotificationPreviews,
      globalConfig.inputNeededNotifEnabled,
      globalConfig.agentPushNotifEnabled,
    ],
  );

  const handleNotificationsSubmenuSelect = useCallback(
    (index: number) => {
      const item = notificationsSubmenuItems[index];
      if (!item) return;
      isDirty.current = true;
      if (item.value === 'channel') {
        const currentIdx = NOTIF_CHANNEL_OPTIONS.indexOf(globalConfig.preferredNotifChannel);
        const nextChannel = NOTIF_CHANNEL_OPTIONS[(currentIdx + 1) % NOTIF_CHANNEL_OPTIONS.length]!;
        const res = B('preferredNotifChannel', nextChannel);
        if (res.error) {
          showConfigChangeResult('notifChannel', { error: res.error });
          return;
        }
        setSettingsData(prev => ({ ...prev, preferredNotifChannel: nextChannel }));
        setGlobalConfig(prev => ({ ...prev, preferredNotifChannel: nextChannel }));
        logEvent('tengu_config_changed', {
          setting: 'notifChannel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: nextChannel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
      } else if (item.value === 'previews') {
        const nextVal = !(globalConfig.showNotificationPreviews ?? true);
        const res = B('showNotificationPreviews', nextVal);
        if (res.error) {
          showConfigChangeResult('showNotificationPreviews', { error: res.error });
          return;
        }
        setSettingsData(prev => ({ ...prev, showNotificationPreviews: nextVal }));
        setGlobalConfig(prev => ({ ...prev, showNotificationPreviews: nextVal }));
        logEvent('tengu_config_changed', {
          setting: 'showNotificationPreviews' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: nextVal,
        });
      } else if (item.value === 'inputNeeded') {
        const nextVal = !(globalConfig.inputNeededNotifEnabled ?? false);
        const res = B('inputNeededNotifEnabled', nextVal);
        if (res.error) {
          showConfigChangeResult('inputNeededNotifEnabled', { error: res.error });
          return;
        }
        setSettingsData(prev => ({ ...prev, inputNeededNotifEnabled: nextVal }));
        setGlobalConfig(prev => ({ ...prev, inputNeededNotifEnabled: nextVal }));
        void syncPushNotificationPreferences({ inputNeededNotifEnabled: nextVal }).catch(err => {
          logError(err instanceof Error ? err : new Error(String(err)));
        });
        logEvent('tengu_config_changed', {
          setting: 'inputNeededNotifEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: nextVal,
        });
      } else if (item.value === 'done') {
        const nextVal = !(globalConfig.agentPushNotifEnabled ?? false);
        const res = B('agentPushNotifEnabled', nextVal);
        if (res.error) {
          showConfigChangeResult('agentPushNotifEnabled', { error: res.error });
          return;
        }
        setSettingsData(prev => ({ ...prev, agentPushNotifEnabled: nextVal }));
        setGlobalConfig(prev => ({ ...prev, agentPushNotifEnabled: nextVal }));
        void syncPushNotificationPreferences({ agentPushNotifEnabled: nextVal }).catch(err => {
          logError(err instanceof Error ? err : new Error(String(err)));
        });
        logEvent('tengu_config_changed', {
          setting: 'agentPushNotifEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: nextVal,
        });
      }
    },
    [
      notificationsSubmenuItems,
      globalConfig.preferredNotifChannel,
      globalConfig.showNotificationPreviews,
      globalConfig.inputNeededNotifEnabled,
      globalConfig.agentPushNotifEnabled,
      B,
      showConfigChangeResult,
      setSettingsData,
      setGlobalConfig,
      isDirty,
    ],
  );

  const handleAgentsViewChange = useCallback(
    (id: 'leftArrowOpensAgents' | 'defaultToAgentsView', value: boolean) => {
      isDirty.current = true;
      if (id === 'leftArrowOpensAgents') {
        W(current => ({ ...current, leftArrowOpensAgents: value }));
        setGlobalConfig(prev => ({ ...prev, leftArrowOpensAgents: value }));
      } else {
        W(current => ({ ...current, defaultToAgentsView: value }));
        setGlobalConfig(prev => ({ ...prev, defaultToAgentsView: value }));
      }
      logEvent('tengu_config_changed', {
        setting: id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        value,
      });
    },
    [W, setGlobalConfig, isDirty],
  );

  if (showSubmenu === 'Theme') {
    return (
      <>
        <ThemePicker
          onThemeSelect={setting => {
            void saveThemeWithConfigSetHook(setting, saved => {
              isDirty.current = true;
              setTheme(saved);
            }).then(() => {
              setShowSubmenu(null);
              setTabsHidden(false);
            });
          }}
          onCancel={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
          helpText={
            isSafeModeEnabled()
              ? `Custom themes are disabled in safe mode — ${safeModeDisableHint()} to load them${parseCustomThemeRef(themeSetting) ? `. Your saved theme "${parseCustomThemeRef(themeSetting)}" is a custom theme; selecting a preset here replaces it` : ''}`
              : ''
          }
          hideEscToCancel
          skipExitHandling={true} // Skip exit handling as Config already handles it
        />
        <Box>
          <Text dimColor italic>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="select" />
              <ConfigurableShortcutHint
                action="confirm:no"
                context="Confirmation"
                fallback="Esc"
                description="cancel"
              />
            </Byline>
          </Text>
        </Box>
      </>
    );
  }
  if (showSubmenu === 'Model') {
    return (
      <>
        <ModelPicker
          initial={mainLoopModel}
          deferEffortApply
          onSetDefault={() => {
            saveModelAsDefaultRef.current = true;
          }}
          onSelect={(model, _effort, commitEffort) => {
            const persistAsDefault = saveModelAsDefaultRef.current;
            saveModelAsDefaultRef.current = false;
            const modelRow = coreSettings.find(item => item.id === 'model');
            const commit = (chosen: string | null) => {
              isDirty.current = true;
              const res = onChangeMainModelConfig(chosen, persistAsDefault);
              if (!res?.error) {
                commitEffort?.();
              }
              return res;
            };
            const pending =
              modelRow !== undefined && modelRow.type === 'managedEnum' && hasMatchingFunctionHook('config.set')
                ? wrapSettingWithConfigSetHook(
                    {
                      ...modelRow,
                      onChange: (val: string) => commit(val === 'default' ? null : val),
                    },
                    hookOrigin,
                  ).onChange(model ?? 'default')
                : commit(model);
            void Promise.resolve(pending)
              .then(res => showConfigChangeResult('model', res))
              .catch((error: unknown) => {
                logError(error);
                addNotification({
                  key: 'model-switch-blocked',
                  kind: 'warning',
                  text: `Couldn't switch model: ${errorMessage(error)}`,
                  color: 'warning',
                  priority: 'immediate',
                });
              });
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
          onCancel={() => {
            saveModelAsDefaultRef.current = false;
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
          showFastModeNotice={isFastModeEffectivelyActive(isFastMode, mainLoopModel)}
        />
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
          </Byline>
        </Text>
      </>
    );
  }
  if (showSubmenu === 'RemoteHomeSettings') {
    return (
      <RemoteHomeSettingsConfirmation
        configHome={getClaudeConfigHomeDir()}
        storageV5={storageV5}
        onDone={result => {
          setRemoteHomeSettingsNotice(
            result === 'not_saved'
              ? REMOTE_HOME_SETTINGS_GRANT_BLOCKERS.flag_off
              : result === 'not_stored'
                ? remoteHomeSettingsNotStoredMessage()
                : null,
          );
          if (result === 'forward') {
            logEvent('tengu_config_changed', {
              setting: 'remoteHomeSettings' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              value: true,
            });
          }
          if (result === 'forward' || result === 'keep_local') {
            isDirty.current = true;
            setGlobalConfig(prev => ({
              ...prev,
              remoteHomeSettingsMode: getGlobalConfig().remoteHomeSettingsMode,
            }));
          }
          setShowSubmenu(null);
          setTabsHidden(false);
        }}
      />
    );
  }
  if (showSubmenu === 'ExternalIncludes') {
    return (
      <>
        <ClaudeMdExternalIncludesDialog
          onDone={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
          externalIncludes={getExternalClaudeMdIncludes(memoryFiles)}
        />
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint
              action="confirm:no"
              context="Confirmation"
              fallback="Esc"
              description="disable external includes"
            />
          </Byline>
        </Text>
      </>
    );
  }
  if (showSubmenu === 'OutputStyle') {
    return (
      <>
        <OutputStylePicker
          initialStyle={currentOutputStyle}
          onComplete={style => {
            setShowSubmenu(null);
            setTabsHidden(false);
            const styleRow = coreSettings.find(item => item.id === 'outputStyle');
            const commit = (chosen: string) => {
              isDirty.current = true;
              const nextStyle = chosen || DEFAULT_OUTPUT_STYLE_NAME;
              setCurrentOutputStyle(nextStyle);
              const res = reportSaveResult(
                updateSettingsForSource('localSettings', {
                  outputStyle: chosen || undefined,
                }),
              );
              if (res.error) return { error: res.error };
              void logEvent('tengu_output_style_changed', {
                style: nextStyle as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                settings_source: 'localSettings' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
              return undefined;
            };
            const pending =
              styleRow !== undefined && styleRow.type === 'managedEnum' && hasMatchingFunctionHook('config.set')
                ? wrapSettingWithConfigSetHook(
                    { ...styleRow, options: undefined, onChange: commit },
                    hookOrigin,
                  ).onChange(style ?? DEFAULT_OUTPUT_STYLE_NAME)
                : commit(style ?? '');
            void Promise.resolve(pending).then(res => showConfigChangeResult('outputStyle', res));
          }}
          onCancel={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
        />
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="cancel" />
          </Byline>
        </Text>
      </>
    );
  }
  if (showSubmenu === 'Language') {
    return (
      <>
        <LanguagePicker
          initialLanguage={currentLanguage}
          onComplete={language => {
            setShowSubmenu(null);
            setTabsHidden(false);
            const langRow = coreSettings.find(item => item.id === 'language');
            const commit = (chosen: string) => {
              isDirty.current = true;
              const nextLang = chosen && chosen.toLowerCase() !== 'default' ? chosen : undefined;
              setCurrentLanguage(nextLang);
              const res = F({
                language: nextLang,
              });
              if (res.error) return { error: res.error };
              void logEvent('tengu_language_changed', {
                language: (nextLang ?? 'default') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
              return undefined;
            };
            const pending =
              langRow !== undefined && langRow.type === 'managedEnum' && hasMatchingFunctionHook('config.set')
                ? wrapSettingWithConfigSetHook({ ...langRow, onChange: commit }, hookOrigin).onChange(language ?? '')
                : commit(language ?? '');
            void Promise.resolve(pending).then(res => showConfigChangeResult('language', res));
          }}
          onCancel={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
        />
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
          </Byline>
        </Text>
      </>
    );
  }
  if (showSubmenu === 'AgentsView') {
    return (
      <Dialog
        title="Agents view"
        onCancel={() => {
          setShowSubmenu(null);
          setTabsHidden(false);
        }}
        hideBorder
        hideInputGuide
      >
        <Select
          hideIndexes={!isScreenReaderModeEnabled()}
          options={agentsViewItems.map(item => ({
            label: `${item.label}: ${item.value}`,
            value: item.id,
          }))}
          onChange={(id: string) => {
            const target = agentsViewItems.find(item => item.id === id);
            if (target) {
              handleAgentsViewChange(target.id, !target.value);
            }
          }}
          onCancel={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
        />
        <Text dimColor italic>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter/Space" action="toggle" />
            <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="go back" />
          </Byline>
        </Text>
      </Dialog>
    );
  }
  if (showSubmenu === 'Notifications') {
    return (
      <Dialog
        title="Notifications"
        onCancel={() => {
          setShowSubmenu(null);
          setTabsHidden(false);
        }}
        hideBorder
        inputGuide={
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="change" />
            <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="go back" />
          </Byline>
        }
      >
        <ItemList
          options={notificationsSubmenuItems}
          visibleOptionCount={6}
          onSelect={handleNotificationsSubmenuSelect}
          onCancel={() => {
            setShowSubmenu(null);
            setTabsHidden(false);
          }}
        />
      </Dialog>
    );
  }
  if (showSubmenu === 'EnumPicker' && enumPickerSetting) {
    return (
      <>
        <Dialog
          title={enumPickerSetting.label}
          subtitle={
            enumPickerSetting.pickerNote ??
            (enumPickerSetting.provided === undefined
              ? undefined
              : `${enumPickerSetting.provided.description} · ${enumPickerSetting.provided.plugin}`)
          }
          onCancel={closeEnumPicker}
          hideBorder
          hideInputGuide
        >
          <Select
            hideIndexes={!isScreenReaderModeEnabled()}
            options={enumPickerSetting.options.map(option => ({
              label: enumPickerSetting.optionLabel ? enumPickerSetting.optionLabel(option) : option,
              value: option,
            }))}
            defaultValue={String(enumPickerSetting.value)}
            defaultFocusValue={String(enumPickerSetting.value)}
            onChange={(value: string) => {
              closeEnumPicker();
              isDirty.current = true;
              const pending = enumPickerSetting.onChange(value);
              recordTouchedSetting(enumPickerSetting, value, pending);
              void Promise.resolve(pending)
                .then(result => {
                  showConfigChangeResult(enumPickerSetting.id, result);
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
            }}
            onCancel={closeEnumPicker}
          />
        </Dialog>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
          </Byline>
        </Text>
      </>
    );
  }
  if (showSubmenu === 'TextEdit' && textEditSetting) {
    return (
      <Dialog
        title={textEditSetting.label}
        subtitle={
          textEditSetting.provided === undefined
            ? undefined
            : `${textEditSetting.provided.description} · ${textEditSetting.provided.plugin}`
        }
        onCancel={closeTextEdit}
        hideBorder
        hideInputGuide
      >
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" gap={1}>
            <Text color="suggestion">{figures.pointer}</Text>
            <Text>{textEditSetting.label}</Text>
            <TextInput
              value={textEditValue}
              onChange={setTextEditValue}
              onSubmit={() => {
                const validationError =
                  textEditSetting.coerce && textEditSetting.coerce(textEditValue) === undefined
                    ? (textEditSetting.optionsHint ?? 'Not a value it takes')
                    : null;
                if (validationError !== null) return;
                const next = textEditSetting.coerce?.(textEditValue) ?? textEditValue;
                closeTextEdit();
                if (next !== formatSettingDisplayValue(textEditSetting)) {
                  isDirty.current = true;
                  const pending = textEditSetting.onChange(next);
                  recordTouchedSetting(textEditSetting, next, pending);
                  void Promise.resolve(pending)
                    .then(result => {
                      showConfigChangeResult(textEditSetting.id, result);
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
                }
              }}
              onExit={closeTextEdit}
              focus
              showCursor
              columns={60}
              cursorOffset={textEditCursor}
              onChangeCursorOffset={setTextEditCursor}
            />
          </Box>
          {textEditSetting.coerce && textEditSetting.coerce(textEditValue) === undefined ? (
            <Text color="error">{textEditSetting.optionsHint ?? 'Not a value it takes'}</Text>
          ) : null}
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="continue" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="cancel" />
            </Byline>
          </Text>
        </Box>
      </Dialog>
    );
  }
  if (showSubmenu === 'EnableAutoUpdates') {
    return (
      <Dialog
        title="Enable auto-updates"
        onCancel={() => {
          setShowSubmenu(null);
          setTabsHidden(false);
        }}
        hideBorder
        hideInputGuide
      >
        {autoUpdaterDisabledReason?.type !== 'config' ? (
          <>
            <Text>
              {autoUpdaterDisabledReason?.type === 'env'
                ? "Auto-updates are set by an environment variable and can't be changed here."
                : 'Auto-updates are disabled in development builds.'}
            </Text>
            {autoUpdaterDisabledReason?.type === 'env' && (
              <Text dimColor>Unset {autoUpdaterDisabledReason.envVar} to re-enable auto-updates.</Text>
            )}
          </>
        ) : (
          <Select
            hideIndexes={!isScreenReaderModeEnabled()}
            options={[
              {
                label: 'Enable with latest channel',
                value: 'latest',
              },
              {
                label: 'Enable with stable channel',
                value: 'stable',
              },
            ]}
            onChange={(channel: string) => {
              setShowSubmenu(null);
              setTabsHidden(false);

              const nextChannel = channel as 'latest' | 'stable';
              const previousChannel = (settingsData?.autoUpdatesChannel ?? 'latest') as 'latest' | 'stable';
              void saveAutoUpdatesChannelWithConfigSetHook(nextChannel, previousChannel, finalChannel => {
                isDirty.current = true;
                W(current => ({
                  ...current,
                  autoUpdates: true,
                }));
                setGlobalConfig({ ...getGlobalConfig(), autoUpdates: true });

                F({
                  autoUpdatesChannel: finalChannel,
                  minimumVersion: undefined,
                });
                setSettingsData(prev => ({
                  ...prev,
                  autoUpdatesChannel: finalChannel,
                  minimumVersion: undefined,
                }));
                logEvent('tengu_autoupdate_enabled', {
                  channel: finalChannel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
              });
            }}
          />
        )}
      </Dialog>
    );
  }
  if (showSubmenu === 'ChannelDowngrade') {
    return (
      <ChannelDowngradeDialog
        currentVersion={MACRO.VERSION}
        onChoice={(choice: ChannelDowngradeChoice) => {
          setShowSubmenu(null);
          setTabsHidden(false);

          if (choice === 'cancel') {
            // User cancelled - don't change anything
            return;
          }

          const previousChannel = (settingsData?.autoUpdatesChannel ?? 'latest') as 'latest' | 'stable';
          void saveAutoUpdatesChannelWithConfigSetHook('stable', previousChannel, finalChannel => {
            isDirty.current = true;
            const newSettings: {
              autoUpdatesChannel: 'latest' | 'stable';
              minimumVersion?: string;
            } = {
              autoUpdatesChannel: finalChannel,
            };

            if (finalChannel === 'stable' && choice === 'stay') {
              // User wants to stay on current version until stable catches up
              newSettings.minimumVersion = MACRO.VERSION;
            }

            F(newSettings);
            setSettingsData(prev => ({
              ...prev,
              ...newSettings,
            }));
            logEvent('tengu_autoupdate_channel_changed', {
              channel: finalChannel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              minimum_version_set: finalChannel === 'stable' && choice === 'stay',
            });
          });
        }}
      />
    );
  }
  return null;
}
