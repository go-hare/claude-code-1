import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as React from 'react';
import { useRef, useState } from 'react';
import { Box, Ns, TerminalSizeContext, Text, wrappedRender as render } from '@anthropic/ink';
import { cellAt, type Screen } from '../../../packages/@ant/ink/src/core/screen.js';
import { useNotifications } from '../../context/notifications.js';
import { useIsModalOverlayActive, useIsOverlayActive } from '../../context/overlayContext.js';
import { DialogStoreProvider } from '../../dialog/DialogStoreContext.js';
import { createDialogStore } from '../../dialog/dialogStore.js';
import { CancelRequestHandler } from '../../hooks/useCancelRequest.js';
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { AppStateProvider, useAppState, useSetAppState } from '../../state/AppState.js';
import { type AppState, getDefaultAppState } from '../../state/AppStateStore.js';
import { createStore } from '../../state/store.js';
import { getEffectiveGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { isEffortLaunchPinned, teSettingsEffortTable } from '../../utils/effort.js';
import { resetEffortLaunchPinsForTests } from '../../utils/model/effortCatalog.js';
import { setLoadedFunctionHooksModules } from '../../utils/plugins/functionHooksModules.js';
import { getSettingsForSource, updateSettingsForSource } from '../../utils/settings/settings.js';
import { resetSettingsCache } from '../../utils/settings/settingsCache.js';
import type { SettingsJson } from '../../utils/settings/types.js';
import srcSliceAnsi from '../../utils/sliceAnsi.js';
import { ModelPicker } from '../ModelPicker.js';
import { ConfigSubmenus } from '../Settings/config/ConfigSubmenus.js';
import { revertConfigChangesToSnapshot } from '../Settings/config/exitSummaryAndRevert.js';
import type { Setting, SubMenu } from '../Settings/config/types.js';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function readScreenText(stdout: NodeJS.WriteStream): string {
  const ink = Ns().get(stdout) as unknown as {
    frontFrame?: { screen?: Screen };
  };
  const screen = ink?.frontFrame?.screen;
  if (!screen) return '';
  const lines: string[] = [];
  for (let y = 0; y < screen.height; y++) {
    let row = '';
    for (let x = 0; x < screen.width; x++) {
      row += cellAt(screen, x, y)?.char ?? ' ';
    }
    lines.push(row.trimEnd());
  }
  return lines.join('\n');
}

function createMockTty(columns = 100, rows = 35) {
  const stdout = Object.assign(new PassThrough(), {
    columns,
    rows,
    isTTY: true,
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as NodeJS.ReadStream;
  return { stdout, stdin, columns, rows };
}

describe('ModelPicker search overlay gating, Config Model deferEffortApply/revert, and src sliceAnsi', () => {
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const savedEffortEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL;

  afterEach(() => {
    setLoadedFunctionHooksModules([]);
    if (savedConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
    if (savedEffortEnv === undefined) {
      delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    } else {
      process.env.CLAUDE_CODE_EFFORT_LEVEL = savedEffortEnv;
    }
    resetSettingsCache();
  });

  test('ModelPicker keeps modal overlay registered in search mode so Shift+Tab and Esc do not leak', async () => {
    const { stdout, stdin, columns, rows } = createMockTty();
    const store = createStore<AppState>(getDefaultAppState());
    const dialogStore = createDialogStore();
    const abortController = new AbortController();
    let cancelCount = 0;
    let modeCycleCount = 0;
    let snapshot = {
      overlayActive: false,
      modalOverlayActive: false,
      showModelPicker: true,
      permMode: 'default',
    };

    function Harness() {
      const [showModelPicker, setShowModelPicker] = useState(true);
      const overlayActive = useIsOverlayActive();
      const modalOverlayActive = useIsModalOverlayActive();
      const permMode = useAppState(s => s.toolPermissionContext.mode);
      const setAppState = useSetAppState();

      snapshot = {
        overlayActive,
        modalOverlayActive,
        showModelPicker,
        permMode,
      };

      useKeybinding(
        'chat:cycleMode',
        () => {
          modeCycleCount++;
          setAppState(prev => ({
            ...prev,
            toolPermissionContext: {
              ...prev.toolPermissionContext,
              mode: 'plan',
            },
          }));
        },
        { context: 'Chat', isActive: !modalOverlayActive },
      );

      return (
        <Box flexDirection="column">
          <CancelRequestHandler
            setToolUseConfirmQueue={() => {}}
            onCancel={() => {
              cancelCount++;
              abortController.abort();
            }}
            onAgentsKilled={() => {}}
            isMessageSelectorVisible={false}
            screen="prompt"
            abortSignal={abortController.signal}
            isLocalJSXCommand={false}
            inputMode="prompt"
            inputValue=""
          />
          {showModelPicker ? (
            <ModelPicker
              initial={null}
              onSelect={() => setShowModelPicker(false)}
              onCancel={() => setShowModelPicker(false)}
              isStandaloneCommand
              options={[
                { value: null, label: 'Default (recommended)', description: 'Default' },
                ...Array.from({ length: 26 }, (_, i) => ({
                  value: `claude-model-${i + 1}`,
                  label: `Option ${i + 1}`,
                  description: `Model option ${i + 1}`,
                })),
              ]}
            />
          ) : (
            <Text>Picker closed</Text>
          )}
        </Box>
      );
    }

    const inst = await render(
      <TerminalSizeContext.Provider value={{ columns, rows }}>
        <AppStateProvider store={store}>
          <DialogStoreProvider store={dialogStore}>
            <KeybindingSetup>
              <Harness />
            </KeybindingSetup>
          </DialogStoreProvider>
        </AppStateProvider>
      </TerminalSizeContext.Provider>,
      { stdout, stdin, exitOnCtrlC: false, patchConsole: false },
    );

    try {
      await sleep(60);
      expect(snapshot.overlayActive).toBe(true);
      expect(snapshot.modalOverlayActive).toBe(true);

      // Official 2.1.334 #419: >25 models starts in search mode; type 'o' to filter
      stdin.write('o');
      await sleep(60);
      expect(readScreenText(stdout)).toContain('Esc to clear');

      stdin.write('\x1b[Z');
      await sleep(60);
      expect(modeCycleCount).toBe(0);
      expect(snapshot.permMode).toBe('default');

      // First Esc clears the query while staying open in search mode
      stdin.write('\x1b');
      await sleep(80);
      expect(abortController.signal.aborted).toBe(false);
      expect(cancelCount).toBe(0);
      expect(readScreenText(stdout)).not.toContain('⌕ o');
      expect(snapshot.showModelPicker).toBe(true);

      // Second Esc on empty search cancels/closes the picker
      stdin.write('\x1b');
      await sleep(60);
      expect(snapshot.showModelPicker).toBe(false);
      expect(snapshot.overlayActive).toBe(false);
      expect(snapshot.modalOverlayActive).toBe(false);
    } finally {
      inst.unmount();
    }
  });

  test('ConfigSubmenus Model picker defers effort commit until config.set allows, and revertConfigChangesToSnapshot restores effort & idleCompaction', async () => {
    const tempConfigDir = mkdtempSync(join(tmpdir(), 'claude-cfg-test-'));
    process.env.CLAUDE_CONFIG_DIR = tempConfigDir;
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low';

    try {
      resetSettingsCache();
      resetEffortLaunchPinsForTests();

      updateSettingsForSource('userSettings', {
        idleCompaction: true,
        modelSettings: {
          'claude-opus-4-6': { autoCompactWindow: 200_000 },
        },
      });
      const initialUserSettings = getSettingsForSource('userSettings');
      const store = createStore<AppState>({
        ...getDefaultAppState(),
        settingsEffortTable: teSettingsEffortTable(),
      });
      const initialState = store.getState();
      const initialSnapshot = {
        mainLoopModel: initialState.mainLoopModel,
        mainLoopModelForSession: initialState.mainLoopModelForSession,
        sessionEffort: initialState.sessionEffort,
        settingsEffortTable: initialState.settingsEffortTable,
        verbose: initialState.verbose,
        thinkingEnabled: initialState.thinkingEnabled,
        fastMode: initialState.fastMode,
        promptSuggestionEnabled: initialState.promptSuggestionEnabled,
        awaySummaryEnabled: initialState.awaySummaryEnabled,
        isBriefOnly: initialState.isBriefOnly,
        replBridgeEnabled: initialState.replBridgeEnabled,
        replBridgeOutboundOnly: initialState.replBridgeOutboundOnly,
        settings: initialState.settings,
      };

      let hookDecision: 'deny' | 'allow' = 'deny';
      setLoadedFunctionHooksModules([
        {
          name: 'org-policy-plugin',
          patterns: ['config.set'],
          hooks: [
            {
              pattern: 'config.set',
              hook: async (arg, _ctx, next) =>
                hookDecision === 'deny' ? { deny: 'Model switching blocked by org policy' } : next(arg),
            },
          ],
        },
      ]);

      let committedModel: string | null | undefined;
      let lastHookResult: unknown;

      function SubmenuHarness() {
        const saveModelAsDefaultRef = useRef(false);
        const isDirty = useRef(false);
        const [submenu, setSubmenu] = useState<SubMenu | null>('Model');
        const [globalConfig, setGlobalConfig] = useState(() => getEffectiveGlobalConfig());
        const [settingsData, setSettingsData] = useState<SettingsJson>({});
        const { addNotification } = useNotifications();

        const coreSettings: Setting[] = [
          {
            id: 'model',
            label: 'Model',
            value: 'default',
            type: 'managedEnum',
            onChange: () => {},
          },
        ];

        if (!submenu) return <Box />;

        return (
          <ConfigSubmenus
            showSubmenu={submenu}
            setShowSubmenu={setSubmenu}
            setTabsHidden={() => {}}
            isDirty={isDirty}
            themeSetting="dark"
            setTheme={() => {}}
            mainLoopModel={null}
            saveModelAsDefaultRef={saveModelAsDefaultRef}
            coreSettings={coreSettings}
            hookOrigin={{ kind: 'composer' }}
            onChangeMainModelConfig={chosen => {
              committedModel = chosen;
              return undefined;
            }}
            showConfigChangeResult={(_id, res) => {
              lastHookResult = res;
            }}
            addNotification={addNotification}
            isFastMode={false}
            storageV5={undefined}
            setRemoteHomeSettingsNotice={() => {}}
            globalConfig={globalConfig}
            setGlobalConfig={setGlobalConfig}
            memoryFiles={[]}
            currentOutputStyle="default"
            setCurrentOutputStyle={() => {}}
            reportSaveResult={r => r}
            currentLanguage={undefined}
            setCurrentLanguage={() => {}}
            F={patch => updateSettingsForSource('userSettings', patch)}
            B={(key, val) =>
              updateSettingsForSource('userSettings', {
                [key]: val,
              } as SettingsJson)
            }
            W={updater => saveGlobalConfig(updater)}
            enumPickerSetting={undefined}
            closeEnumPicker={() => {}}
            textEditSetting={undefined}
            textEditValue=""
            setTextEditValue={() => {}}
            textEditCursor={0}
            setTextEditCursor={() => {}}
            closeTextEdit={() => {}}
            recordTouchedSetting={() => {}}
            autoUpdaterDisabledReason={null}
            settingsData={settingsData}
            setSettingsData={setSettingsData}
          />
        );
      }

      const tty1 = createMockTty();
      const inst1 = await render(
        <TerminalSizeContext.Provider value={{ columns: tty1.columns, rows: tty1.rows }}>
          <AppStateProvider store={store}>
            <KeybindingSetup>
              <SubmenuHarness />
            </KeybindingSetup>
          </AppStateProvider>
        </TerminalSizeContext.Provider>,
        {
          stdout: tty1.stdout,
          stdin: tty1.stdin,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );

      await sleep(60);
      tty1.stdin.write('\x1b[D');
      await sleep(60);
      tty1.stdin.write('\r');
      await sleep(80);
      inst1.unmount();

      const userSettingsPath = join(tempConfigDir, 'settings.json');
      const diskOnDeny = existsSync(userSettingsPath) ? JSON.parse(readFileSync(userSettingsPath, 'utf8')) : null;
      expect(committedModel).toBeUndefined();
      expect((lastHookResult as { error?: Error } | undefined)?.error?.message).toContain(
        'Model switching blocked by org policy',
      );
      expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true);
      expect(store.getState().sessionEffort).toEqual({ kind: 'inherit' });
      expect(diskOnDeny).toEqual({
        idleCompaction: true,
        modelSettings: {
          'claude-opus-4-6': { autoCompactWindow: 200_000 },
        },
      });

      hookDecision = 'allow';
      const tty2 = createMockTty();
      const inst2 = await render(
        <TerminalSizeContext.Provider value={{ columns: tty2.columns, rows: tty2.rows }}>
          <AppStateProvider store={store}>
            <KeybindingSetup>
              <SubmenuHarness />
            </KeybindingSetup>
          </AppStateProvider>
        </TerminalSizeContext.Provider>,
        {
          stdout: tty2.stdout,
          stdin: tty2.stdin,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );

      await sleep(60);
      tty2.stdin.write('\x1b[D');
      await sleep(60);
      tty2.stdin.write('\r');
      await sleep(80);
      inst2.unmount();

      updateSettingsForSource('userSettings', {
        idleCompaction: false,
        effortLevel: 'low',
      });

      expect(committedModel).toBeNull();
      expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(false);
      expect(store.getState().sessionEffort).toEqual({
        kind: 'level',
        value: 'low',
      });

      revertConfigChangesToSnapshot({
        themeSetting: 'dark',
        initialThemeSetting: 'dark',
        setTheme: () => {},
        W: updater => saveGlobalConfig(updater),
        F: patch => updateSettingsForSource('userSettings', patch),
        initialConfig: getEffectiveGlobalConfig(),
        initialLocalSettings: null,
        initialUserSettings,
        initialAppState: initialSnapshot,
        initialUserMsgOptIn: false,
        setAppState: store.setState,
      });

      expect(store.getState().sessionEffort).toEqual({ kind: 'inherit' });
      expect(store.getState().settingsEffortTable).toEqual(initialSnapshot.settingsEffortTable);
      expect(getSettingsForSource('userSettings')).toEqual({
        idleCompaction: true,
        modelSettings: {
          'claude-opus-4-6': { autoCompactWindow: 200_000 },
        },
      });
    } finally {
      rmSync(tempConfigDir, { recursive: true, force: true });
    }
  });

  test('src/utils/sliceAnsi handles ControlCode tokens and empty slices without undefined or orphan codes', () => {
    expect(srcSliceAnsi('ab\x1b]133;A\x07cd', 0, 4)).toBe('ab\x1b]133;A\x07cd');
    expect(srcSliceAnsi('ab\x1b]133;A\x07cd', 0, 4)).not.toContain('undefined');
    expect(srcSliceAnsi('\x1b[31mhello\x1b[39m', 2, 2)).toBe('');
    expect(srcSliceAnsi('\x1b]8;;https://example.com\x07hello\x1b]8;;\x07', 2, 2)).toBe('');
    expect(srcSliceAnsi('\x1b[31m中文\x1b[39m', 1, 2)).toBe('');
  });
});
