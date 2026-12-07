import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import React from 'react';
import { Box, Button, ClickEvent, type DOMElement, Text, ThemeProvider, wrappedRender as render } from '@anthropic/ink';
import { useNotifications } from '../../../context/notifications.js';
import { KeybindingSetup } from '../../../keybindings/KeybindingProviderSetup.js';
import { handleReplPluginUiToast } from '../../../screens/repl/useReplPluginAndCompactHost.js';
import { AppStateProvider, useAppStateStore } from '../../../state/AppState.js';
import { getDefaultAppState } from '../../../state/AppStateStore.js';
import {
  clearPaneScrollOffset,
  getDeferredToastsBehindWarning,
  getPaneScrollOffset,
  planNonFullscreenPluginToast,
  releaseDeferredToastsAfterWarning,
  setPaneScrollOffset,
} from '../../../utils/plugins/functionHooks/runtimeWave337.js';
import {
  closePluginPane,
  focusPane,
  getPanesState,
  getPluginScrollSite,
  registerPluginScrollSite,
  setPanesState,
  unregisterPluginScrollSite,
} from '../../../utils/plugins/functionHooksModules.js';
import { isStraySelectClick } from '../../CustomSelect/use-stray-click.js';
import { isWarningNotification } from '../../PromptInput/Notifications.js';
import { PromptInputFooterSuggestions } from '../../PromptInput/PromptInputFooterSuggestions.js';
import { parsePluginToastOwner } from '../../toastStore.js';
import { PluginDimButton, PluginPaneCloseMark, PluginPaneKeyResize, PluginPaneTitleTab } from '../chromeComponents.js';
import { useBandScrollPlace } from '../focusAndBandHooks.js';
import { setPaneFieldHeld } from '../sessionStores.js';

function createTestStreams(columns = 100, rows = 24) {
  const stdout = Object.assign(new PassThrough(), {
    columns,
    rows,
    isTTY: true,
    write: () => true,
  }) as unknown as NodeJS.WriteStream;
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as NodeJS.ReadStream;
  const stderr = Object.assign(new PassThrough(), {
    columns,
    rows,
    isTTY: true,
    write: () => true,
  }) as unknown as NodeJS.WriteStream;
  return { stdin, stdout, stderr };
}

function findClickHandlers(node: DOMElement | null | undefined): Array<(e: ClickEvent) => void> {
  if (!node) return [];
  const handlers: Array<(e: ClickEvent) => void> = [];
  if (typeof node._eventHandlers?.onClick === 'function') {
    handlers.push(node._eventHandlers.onClick);
  }
  for (const child of node.childNodes) {
    if (child.nodeName !== '#text') {
      handlers.push(...findClickHandlers(child));
    }
  }
  return handlers;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 15));

describe('Lane 4 2.1.337 alignment fixes (#62, #384, #398, #200)', () => {
  afterEach(() => {
    releaseDeferredToastsAfterWarning();
    clearPaneScrollOffset();
    setPaneFieldHeld(false);
    for (const p of [...getPanesState().open]) {
      void closePluginPane(p.id, { kind: 'unload' });
    }
    focusPane(null);
  });

  test('#62: non-fullscreen mod toasts defer behind active and queued warnings, then show once warnings clear', async () => {
    const streams = createTestStreams();
    let notifApi: ReturnType<typeof useNotifications> | null = null;
    let storeRef: ReturnType<typeof useAppStateStore> | null = null;

    function Harness() {
      notifApi = useNotifications();
      storeRef = useAppStateStore();
      return null;
    }

    const app = await render(
      <AppStateProvider initialState={getDefaultAppState()}>
        <Harness />
      </AppStateProvider>,
      streams,
    );
    await flush();

    try {
      expect(notifApi).not.toBeNull();
      expect(storeRef).not.toBeNull();
      const api = notifApi!;
      const store = storeRef!;

      // 1. Active warning is currently displayed on the notification line.
      api.addNotification({
        key: 'active-warning',
        kind: 'warning',
        text: 'Rate limit warning',
        color: 'warning',
        priority: 'high',
        timeoutMs: 60_000,
      });
      await flush();
      expect(store.getState().notifications.current?.key).toBe('active-warning');
      expect(isWarningNotification(store.getState().notifications.current)).toBe(true);

      // 2. Non-fullscreen mod toast arrives while warning is active: MUST NOT knock warning off!
      handleReplPluginUiToast(
        { plugin: 'demo-mod', text: 'Build finished' },
        {
          store,
          addNotification: api.addNotification,
          removeNotification: api.removeNotification,
          isFullscreen: () => false,
        },
      );
      await flush();

      expect(store.getState().notifications.current?.key).toBe('active-warning');
      expect(store.getState().notifications.queue.some(n => 'text' in n && n.text === 'demo-mod: Build finished')).toBe(
        true,
      );
      expect(getDeferredToastsBehindWarning()).toHaveLength(1);

      // 3. A queued high-priority warning arrives while active warning is still shown:
      //    when the active warning clears, the queued warning MUST show before the deferred mod toast.
      api.addNotification({
        key: 'queued-warning',
        kind: 'warning',
        text: 'Second warning',
        color: 'warning',
        priority: 'high',
        timeoutMs: 60_000,
      });
      await flush();

      api.removeNotification('active-warning');
      await flush();
      expect(store.getState().notifications.current?.key).toBe('queued-warning');

      // 4. Once the second warning clears, the deferred mod toast is promoted and displayed!
      api.removeNotification('queued-warning');
      await flush();
      const shown = store.getState().notifications.current;
      expect(shown).not.toBeNull();
      expect(shown && 'text' in shown ? shown.text : '').toBe('demo-mod: Build finished');

      // 5. With no active or queued warnings and no current notification, a non-fullscreen
      //    mod toast still shows immediately (`priority: 'immediate'`).
      api.removeNotification(shown!.key);
      await flush();
      const recorded: Array<{ priority: string }> = [];
      handleReplPluginUiToast(
        { plugin: 'demo-mod', text: 'Immediate ok' },
        {
          store,
          addNotification: n => {
            recorded.push({ priority: n.priority });
            api.addNotification(n);
          },
          removeNotification: api.removeNotification,
          isFullscreen: () => false,
        },
      );
      await flush();
      expect(recorded).toEqual([{ priority: 'immediate' }]);
      expect(store.getState().notifications.current?.key).toContain('plugin-toast-demo-mod:');
    } finally {
      app.unmount();
    }
  });

  test('#62: planNonFullscreenPluginToast (Bwc) supersedes same-plugin unseen queued toast behind a warning', () => {
    const plan = planNonFullscreenPluginToast(
      {
        current: { key: 'warn-1', priority: 'high' },
        queue: [{ key: 'plugin-toast-demo:old', priority: 'medium' }],
        isHeld: false,
        isWarningShown: true,
        isWarningWaiting: false,
      },
      'demo',
      parsePluginToastOwner,
    );
    expect(plan).toEqual({
      isWaiting: true,
      givesWay: 'plugin-toast-demo:old',
      isCutShort: false,
    });
  });

  test('#384 Bug A: PluginPaneKeyResize scrolls mod pane on PgUp/PgDn while PaneField (Input/Select) has focus', async () => {
    const streams = createTestStreams();
    const paneId = 'pane-field-pg';
    setPanesState(prev => ({
      ...prev,
      open: [
        {
          id: paneId,
          plugin: 'mod-a',
          title: 'Form',
          columns: 40,
          bodyRows: 5,
          isFocused: true,
        },
      ],
      shownId: paneId,
      focusedId: paneId,
    }));
    setPaneFieldHeld(true);
    registerPluginScrollSite('mod-a', paneId, 'Pane', {
      offset: 10,
      bodyRows: 5,
      contentRows: 50,
      maxOffset: 45,
    });

    const app = await render(
      <AppStateProvider initialState={getDefaultAppState()}>
        <KeybindingSetup>
          <PluginPaneKeyResize isActive docked={false} cells={20} step={2} resizeTo={next => next} pixelScroll />
        </KeybindingSetup>
      </AppStateProvider>,
      streams,
    );
    await flush();

    try {
      // Send PageDown (\x1b[6~) and PageUp (\x1b[5~) while PaneField is active
      (streams.stdin as unknown as PassThrough).write('\x1b[6~');
      await flush();
      expect(getPluginScrollSite('mod-a', paneId, 'Pane')?.offset).toBe(15);

      (streams.stdin as unknown as PassThrough).write('\x1b[5~');
      await flush();
      expect(getPluginScrollSite('mod-a', paneId, 'Pane')?.offset).toBe(10);
    } finally {
      unregisterPluginScrollSite('mod-a', paneId);
      app.unmount();
    }
  });

  test('#384 Bug B: useBandScrollPlace restores newly selected tab scroll offset without clobbering it on tab switch', async () => {
    const streams = createTestStreams();
    setPaneScrollOffset('tab-a', 0);
    setPaneScrollOffset('tab-b', 12);

    let latest: ReturnType<typeof useBandScrollPlace> | null = null;
    function ScrollHarness({ requestId }: { requestId: string }) {
      latest = useBandScrollPlace({
        component: 'Pane',
        requestId,
        plugin: 'mod-a',
        bodyRows: 10,
        contentRows: 100,
        maxOffset: 90,
      });
      return null;
    }

    const app = await render(<ScrollHarness requestId="tab-a" />, streams);
    await flush();

    try {
      // Scroll tab-a to offset 40
      latest!.commit(40);
      await flush();
      expect(latest!.offset).toBe(40);
      expect(getPaneScrollOffset('tab-a')).toBe(40);
      expect(getPaneScrollOffset('tab-b')).toBe(12);

      // Switch to tab-b while staying mounted: must restore 12 and NEVER clobber tab-b with 40
      app.rerender(<ScrollHarness requestId="tab-b" />);
      await flush();
      expect(latest!.offset).toBe(12);
      expect(getPaneScrollOffset('tab-b')).toBe(12);
      expect(getPaneScrollOffset('tab-a')).toBe(40);

      // Scroll tab-b to 25 and switch back to tab-a: must restore 40 and preserve tab-b=25
      latest!.commit(25);
      await flush();
      expect(getPaneScrollOffset('tab-b')).toBe(25);

      app.rerender(<ScrollHarness requestId="tab-a" />);
      await flush();
      expect(latest!.offset).toBe(40);
      expect(getPaneScrollOffset('tab-a')).toBe(40);
      expect(getPaneScrollOffset('tab-b')).toBe(25);
    } finally {
      app.unmount();
    }
  });

  test('#398: window-activation clicks activate PromptInputFooterSuggestions items and PluginPaneTitleTab', async () => {
    const streams = createTestStreams();
    const selected: Array<[number, string]> = [];
    const picked: string[] = [];
    const rootRef: { current: DOMElement | null } = { current: null };

    const app = await render(
      <ThemeProvider>
        <Box ref={rootRef} flexDirection="column">
          <PromptInputFooterSuggestions
            suggestions={[
              { id: 'cmd-help', displayText: '/help', description: 'Show help' },
              { id: 'cmd-clear', displayText: '/clear', description: 'Clear screen' },
            ]}
            selectedSuggestion={0}
            onSelect={(idx, id) => selected.push([idx, id])}
          />
          <PluginPaneTitleTab
            pane={{ id: 'pane-2', title: 'Logs' }}
            isShown={false}
            isHeld={false}
            onPick={id => picked.push(id)}
          />
        </Box>
      </ThemeProvider>,
      streams,
    );
    await flush();

    try {
      const handlers = findClickHandlers(rootRef.current);
      // 2 suggestion items + 1 PluginPaneTitleTab
      expect(handlers.length).toBeGreaterThanOrEqual(3);

      const activationClick = new ClickEvent(1, 1, false, undefined, true);
      expect(activationClick.isWindowActivation).toBe(true);

      // Fire window-activation click on first suggestion and on the title tab
      handlers[0]!(activationClick);
      handlers[handlers.length - 1]!(new ClickEvent(1, 1, false, undefined, true));

      expect(selected).toEqual([[0, 'cmd-help']]);
      expect(picked).toEqual(['pane-2']);
    } finally {
      app.unmount();
    }
  });

  test('#200: Button, CustomSelect stray-click guard, PluginDimButton, and PluginPaneCloseMark drop trailing pointer-press clicks', async () => {
    // 1. CustomSelect stray-click guard (Select + SelectMulti)
    const trailingSelectClick = new ClickEvent(5, 5, false, undefined, false);
    trailingSelectClick.trailsPointerPress = true;
    expect(isStraySelectClick(trailingSelectClick, 0, 10_000)).toBe(true);

    const normalSelectClick = new ClickEvent(5, 5, false, undefined, false);
    expect(isStraySelectClick(normalSelectClick, 0, 10_000)).toBe(false);

    // 2. Button + PluginDimButton + PluginPaneCloseMark mounted click handlers
    const streams = createTestStreams();
    let buttonClicks = 0;
    let dimClicks = 0;
    let closeClicks = 0;
    const rootRef: { current: DOMElement | null } = { current: null };

    const app = await render(
      <ThemeProvider>
        <Box ref={rootRef} flexDirection="column">
          <Button onAction={() => buttonClicks++}>
            <Text>OK</Text>
          </Button>
          <PluginDimButton label="[-]" onAction={() => dimClicks++} />
          <PluginPaneCloseMark onClose={() => closeClicks++} />
        </Box>
      </ThemeProvider>,
      streams,
    );
    await flush();

    try {
      const handlers = findClickHandlers(rootRef.current);
      expect(handlers).toHaveLength(3);

      // Trailing pointer press clicks must be dropped on all three controls
      const btnTrailing = new ClickEvent(1, 1, false, undefined, false);
      btnTrailing.trailsPointerPress = true;
      handlers[0]!(btnTrailing);
      expect(buttonClicks).toBe(0);
      expect(btnTrailing.droppedAsStray).toBe(true);

      const dimTrailing = new ClickEvent(1, 1, false, undefined, false);
      dimTrailing.trailsPointerPress = true;
      handlers[1]!(dimTrailing);
      expect(dimClicks).toBe(0);

      const closeTrailing = new ClickEvent(1, 1, false, undefined, false);
      closeTrailing.trailsPointerPress = true;
      handlers[2]!(closeTrailing);
      expect(closeClicks).toBe(0);

      // Normal clicks still fire all three controls
      handlers[0]!(new ClickEvent(1, 1, false, undefined, false));
      handlers[1]!(new ClickEvent(1, 1, false, undefined, false));
      handlers[2]!(new ClickEvent(1, 1, false, undefined, false));
      expect(buttonClicks).toBe(1);
      expect(dimClicks).toBe(1);
      expect(closeClicks).toBe(1);
    } finally {
      app.unmount();
    }
  });
});
