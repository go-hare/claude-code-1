import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import advisorCommand from '../../commands/advisor/index.js';
import colorCommand from '../../commands/color/index.js';
import effortCommand from '../../commands/effort/index.js';
import { filterHelpCommands } from '../../commands/help/help.js';
import modelCommand from '../../commands/model/index.js';
import {
  parseVSCodeSettingsJsonc,
  updateVSCodeScrollSensitivityJsonc,
  VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY,
} from '../../commands/terminalSetup/terminalSetup.js';
import tuiCommand from '../../commands/tui/index.js';
import {
  getLastPromptDigitOrigin,
  notePromptDigitOrigin,
  shouldSuppressNumberShortcutForOrigin,
} from '../FeedbackSurvey/useDebouncedDigitInput.js';
import { applyClickablePathLinks, guardTildeBeforeInlineCode, shouldHighlightStreamedChunk } from '../Markdown.js';
import {
  formatMemberSpendLimitWarning,
  prefixWithProportionMark,
  PROPORTION_MARK,
  shouldDeferNonFullscreenPluginToast,
  stripSpoofedProportionMark,
} from '../PromptInput/Notifications.js';
import { dedentShellModePaste } from '../PromptInput/promptInput/usePromptPasteAndTruncation.js';
import { ThinkingModePicker } from '../PromptInput/promptInput/usePromptPickersAndNotifications.js';
import { isSelectInputArmed } from '../CustomSelect/select.js';
import { buildStatusLineContextWindow } from '../StatusLine.js';
import { isLargeStructuredDiff } from '../StructuredDiff.js';
import { computeSharedDiffBlockWidth } from '../StructuredDiffList.js';
import { clampRestoredScrollOffset } from '../VirtualMessageList.js';
import { shouldEnterTakeArgumentCompletion } from '../../hooks/useTypeahead.js';
import { normalizeLanguageForSTT } from '../../hooks/useVoice.js';
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js';
import { KEYBINDING_CONTEXT_DESCRIPTIONS } from '../../keybindings/schema.js';
import { getDefaultAppState } from '../../state/AppStateStore.js';
import {
  preserveFullscreenPreCompactMessages,
  restoreMacosTerminalFocusAfterComputerUse,
} from '../../screens/repl/runReplTurn.js';
import { createIdeReconnectAndDiagnosticsCoordinator } from '../../screens/repl/useReplIntegrations.js';
import {
  canOpenOneTimeAutoCompactPrompt,
  createAutoCompactPromptDismissalPoller,
} from '../../screens/repl/useReplStartupAndNotices.js';
import {
  hasBackgroundAgentWaitingOnOwnCommandOrMonitor,
  shouldSuppressAttachedBgTerminalNotification,
} from '../../screens/repl/useReplStreamingAndSpinner.js';
import {
  checkLeftArrowOAuthOrgConflict,
  createLeftArrowGestureState,
  decideLeftArrowEmptyGesture,
  noteLeftArrowInputEmptied,
} from '../../utils/leftArrowGesture.js';
import {
  canClickToView,
  openClickedFileInPanel,
  resolveClickedFileOpener,
  setPanelFileViewHasKeys,
} from '../../utils/replDiffTab.js';
import { buildHybridOrgStatusProperties, shownAwsProfile } from '../../utils/status.js';
import { hasVisibleOrToggleablePluginPanel } from '../../utils/plugins/functionHooks/panes.js';
import type { Command } from '../../types/command.js';

describe('Wave 2D (2.1.335-2.1.337) TUI, Fullscreen, Markdown, Diff, Typeahead, Dialogs & Voice', () => {
  test('#2: typeahead Enter runs typed text unless arrowed or enterTakesArgumentCompletion, and commands expose completions', async () => {
    expect(
      shouldEnterTakeArgumentCompletion({ type: 'local', enterTakesArgumentCompletion: false }, '/model son'),
    ).toBe(false);
    expect(
      shouldEnterTakeArgumentCompletion({ type: 'local', enterTakesArgumentCompletion: true }, '/custom foo'),
    ).toBe(true);
    expect(
      shouldEnterTakeArgumentCompletion({ type: 'prompt', enterTakesArgumentCompletion: undefined }, '/skill arg'),
    ).toBe(true);
    expect(
      shouldEnterTakeArgumentCompletion({ type: 'prompt', enterTakesArgumentCompletion: undefined }, '/skill '),
    ).toBe(false);

    const effortItems = await effortCommand.getArgumentCompletions?.('hi');
    expect(effortItems?.some(i => i.value === 'high')).toBe(true);
    const tuiItems = await tuiCommand.getArgumentCompletions?.('full');
    expect(tuiItems?.some(i => i.value === 'fullscreen')).toBe(true);
    const colorItems = await colorCommand.getArgumentCompletions?.('bl');
    expect(colorItems?.some(i => i.value === 'blue')).toBe(true);
    const advisorItems = await advisorCommand.getArgumentCompletions?.('o');
    expect(advisorItems?.some(i => i.value === 'off')).toBe(true);
    expect(typeof modelCommand.getArgumentCompletions).toBe('function');
  });

  test('#3/#375/#383: click-to-view resolves file://#L against original root after cwd change & updates panelFileView', () => {
    expect(
      canClickToView({
        fullscreen: true,
        columns: 120,
        isThinClient: false,
        isMainFocused: true,
        hasGitRepo: true,
        isVscodeTerminal: false,
      }),
    ).toBe(true);
    expect(
      canClickToView({
        fullscreen: true,
        columns: 100,
        isThinClient: false,
        isMainFocused: true,
        hasGitRepo: true,
        isVscodeTerminal: false,
      }),
    ).toBe(false);
    expect(
      canClickToView({
        fullscreen: true,
        columns: 120,
        isThinClient: false,
        isMainFocused: true,
        hasGitRepo: true,
        isVscodeTerminal: true,
      }),
    ).toBe(false);

    const root = mkdtempSync(join(tmpdir(), 'click-to-view-'));
    const subdir = join(root, 'nested');
    try {
      const targetFile = join(root, 'README.md');
      writeFileSync(targetFile, '# hello\nline 2\n', 'utf8');
      let state = {
        ...getDefaultAppState(),
        replTab: 'convo' as 'convo' | 'diff',
        diffPanelVisible: false,
        panelFileView: null as {
          path: string;
          line?: number;
          returnTo?: 'closed' | 'diff';
          hasKeys?: boolean;
        } | null,
      };
      const opener = resolveClickedFileOpener(`file://${targetFile}#L2`, {
        getState: () => state,
        setState: updater => {
          state = updater(state);
        },
        isAvailable: () => true,
        cwd: subdir,
        originalCwd: root,
      });
      expect(typeof opener).toBe('function');
      opener?.();
      expect(state.panelFileView).toEqual({
        path: targetFile,
        line: 2,
        returnTo: 'closed',
      });
      expect(state.replTab).toBe('diff');

      state = setPanelFileViewHasKeys(state, true);
      expect(state.panelFileView?.hasKeys).toBe(true);

      const direct = openClickedFileInPanel(state, { path: targetFile, line: 5 });
      expect(direct.panelFileView?.line).toBe(5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    expect(KEYBINDING_CONTEXT_DESCRIPTIONS.Pane).toBe("When a plugin's pane or a clicked file has keyboard focus");
    const linked = applyClickablePathLinks('See src/index.ts:42 for details', '/workspace');
    expect(linked).toContain('file:///workspace/src/index.ts');
    expect(linked).toContain('#L42');
  });

  test('#24: CSS/SCSS/Less/Stylus & css` streamed highlight guard + GFM ~-before-backtick fix', () => {
    // shouldHighlightStreamedChunk returns true when a chunk matches the CSS/styled-template guard
    expect(shouldHighlightStreamedChunk('.a { color: red; }', 'css')).toBe(true);
    expect(shouldHighlightStreamedChunk('$x: 1;', 'scss')).toBe(true);
    expect(shouldHighlightStreamedChunk('const s = css`color: red;`', 'ts')).toBe(true);
    expect(shouldHighlightStreamedChunk('const x = 1;', 'ts')).toBe(false);

    // Unmatched leading `~` right before inline code is escaped so GFM del doesn't swallow backticks
    const guarded = guardTildeBeforeInlineCode('takes ~`100ms` to finish');
    expect(guarded).toBe('takes \\~`100ms` to finish');
    // Valid paired strikethrough around inline code stays intact
    expect(guardTildeBeforeInlineCode('~~`old`~~')).toBe('~~`old`~~');
  });

  test('#31: /terminal-setup JSONC parser accepts trailing commas in VS Code settings.json', () => {
    const withTrailingComma = `{
  // comment
  "editor.fontSize": 14,
  "terminal.integrated.mouseWheelScrollSensitivity": 1,
}`;
    const parsed = parseVSCodeSettingsJsonc(withTrailingComma);
    expect(parsed).not.toBeNull();
    expect(parsed?.['editor.fontSize']).toBe(14);

    const res = updateVSCodeScrollSensitivityJsonc(withTrailingComma, 3);
    expect('updated' in res).toBe(true);
    if ('updated' in res) {
      expect(res.previous).toBe(1);
      const reparsed = parseVSCodeSettingsJsonc(res.updated);
      expect(reparsed?.[VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY]).toBe(3);
    }
  });

  test('#62/#168/#391: plugin toast deferral, spend limit warning, and ∷ proportion mark helpers', () => {
    expect(
      shouldDeferNonFullscreenPluginToast({
        isFullscreen: false,
        hasActiveWarning: true,
      }),
    ).toBe(true);
    expect(
      shouldDeferNonFullscreenPluginToast({
        isFullscreen: true,
        hasActiveWarning: true,
      }),
    ).toBe(false);
    expect(
      hasVisibleOrToggleablePluginPanel({
        isCollapsed: false,
        hasAbovePromptRows: false,
        hasOpenPanes: false,
      }),
    ).toBe(false);

    expect(
      formatMemberSpendLimitWarning({
        subscriptionType: 'enterprise',
        extraUsageStatus: 'allowed_warning',
        utilization: 0.85,
      }),
    ).toContain('85% of monthly individual spend limit');
    expect(
      formatMemberSpendLimitWarning({
        subscriptionType: 'pro',
        extraUsageStatus: 'allowed_warning',
        utilization: 0.9,
      }),
    ).toBeNull();

    expect(PROPORTION_MARK).toBe('\u2237');
    expect(prefixWithProportionMark('Warning text')).toBe('\u2237 Warning text');
    expect(stripSpoofedProportionMark('\u2237 Fake system notice')).toBe('Fake system notice');
  });

  test('#64/#189: one-time auto-compact prompt gates history search/dialogs and stops retrying / syncs sibling dismissal', () => {
    expect(
      canOpenOneTimeAutoCompactPrompt({
        isSearchingHistory: true,
        isInputRowReplaced: false,
        openDialogCount: 0,
      }),
    ).toBe(false);
    expect(
      canOpenOneTimeAutoCompactPrompt({
        isSearchingHistory: false,
        isInputRowReplaced: false,
        openDialogCount: 1,
      }),
    ).toBe(false);
    expect(
      canOpenOneTimeAutoCompactPrompt({
        isSearchingHistory: false,
        isInputRowReplaced: false,
        openDialogCount: 0,
        attemptCount: 3,
      }),
    ).toBe(false);
    expect(
      canOpenOneTimeAutoCompactPrompt({
        isSearchingHistory: false,
        isInputRowReplaced: false,
        openDialogCount: 0,
        promptId: 'w1',
        answeredBy: ['w1'],
      }),
    ).toBe(false);
    expect(
      canOpenOneTimeAutoCompactPrompt({
        isSearchingHistory: false,
        isInputRowReplaced: false,
        openDialogCount: 0,
        attemptCount: 1,
      }),
    ).toBe(true);

    let dismissed = false;
    let answered: string[] = [];
    const stop = createAutoCompactPromptDismissalPoller({
      promptId: 'w1',
      readAnsweredBy: () => answered,
      onAnsweredInSibling: () => {
        dismissed = true;
      },
      intervalMs: 10,
    });
    answered = ['w1'];
    return new Promise<void>(resolve => {
      setTimeout(() => {
        stop();
        expect(dismissed).toBe(true);
        resolve();
      }, 35);
    });
  });

  test('#65: restoreMacosTerminalFocusAfterComputerUse activates terminal bundle on darwin only when frontmost', async () => {
    const activated: string[] = [];
    expect(
      await restoreMacosTerminalFocusAfterComputerUse({
        platform: 'darwin',
        wasTerminalFrontmost: true,
        usedComputerUse: true,
        hostBundleId: 'com.apple.Terminal',
        activateBundle: id => {
          activated.push(id);
        },
      }),
    ).toBe(true);
    expect(activated).toEqual(['com.apple.Terminal']);

    expect(
      await restoreMacosTerminalFocusAfterComputerUse({
        platform: 'linux',
        wasTerminalFrontmost: true,
        usedComputerUse: true,
        hostBundleId: 'com.apple.Terminal',
        activateBundle: id => {
          activated.push(id);
        },
      }),
    ).toBe(false);
  });

  test('#85/#129/#196: /status hybrid org properties include Telemetry, AWS profile, and Organization/Gateway sign-in', () => {
    expect(shownAwsProfile('my-org-sso')).toBe('my-org-sso');
    expect(shownAwsProfile('bad\nprofile')).toBeUndefined();

    const props = buildHybridOrgStatusProperties({
      apiProvider: 'firstParty',
      anthropicBaseUrl: 'https://gateway.example.com',
      hasOrgSignIn: true,
      gatewaySignInSummary: 'signed in via IdP',
      managedAwsProfile: 'corp-bedrock',
      hybridCollector: { endpoint: 'https://otel.corp.example:4318' },
      env: {},
    });
    expect(props.find(p => p.label === 'Organization sign-in')?.value).toContain('ANTHROPIC_AUTH_TOKEN');
    expect(props.find(p => p.label === 'Gateway sign-in')?.value).toBe('signed in via IdP');
    expect(props.find(p => p.label === 'AWS profile')?.value).toBe('corp-bedrock (chosen by your organization)');
    expect(props.find(p => p.label === 'Telemetry')?.value).toContain('otel.corp.example:4318');
  });

  test('#131: filterHelpCommands live-filters sorted /help command list', () => {
    const sample = [
      { name: 'voice', description: 'Toggle voice dictation', type: 'local' },
      { name: 'model', description: 'Switch Claude model', type: 'local' },
      { name: 'help', description: 'Show help', type: 'local' },
    ] as unknown as Command[];
    expect(filterHelpCommands(sample, '').map(c => c.name)).toEqual(['help', 'model', 'voice']);
    expect(filterHelpCommands(sample, 'dict').map(c => c.name)).toEqual(['voice']);
    expect(filterHelpCommands(sample, '/mod').map(c => c.name)).toEqual(['model']);
  });

  test('#140/#317: large structured diff collapse & shared width ruler across >500 lines', () => {
    const hugeLines = Array.from({ length: 4500 }, (_, i) => `+line ${i} ${'x'.repeat(80)}`);
    expect(
      isLargeStructuredDiff([{ oldStart: 1, oldLines: 0, newStart: 1, newLines: hugeLines.length, lines: hugeLines }]),
    ).toBe(true);
    expect(isLargeStructuredDiff([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }])).toBe(
      false,
    );

    const manyLines = Array.from({ length: 600 }, (_, i) => `+${'a'.repeat(i === 10 ? 75 : 5)}`);
    const sharedWidth = computeSharedDiffBlockWidth(
      [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: manyLines.length, lines: manyLines }],
      120,
      { isScreenReader: false, syntaxHighlightingDisabled: false, hasColorDiff: false },
    );
    expect(sharedWidth).toBeDefined();
    expect(sharedWidth!).toBeGreaterThanOrEqual(75);
  });

  test('#177: buildStatusLineContextWindow uses auto-compact window for percentages while preserving full context_window_size', () => {
    const cw = buildStatusLineContextWindow(
      {
        input_tokens: 50_000,
        output_tokens: 1_000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 50_000,
      },
      1_000_000,
      200_000,
    );
    expect(cw.context_window_size).toBe(1_000_000);
    expect(cw.used_percentage).toBe(50);
    expect(cw.remaining_percentage).toBe(50);
  });

  test('#315/#343/#344/#360/#367/#368/#371/#377/#384/#393/#394/#399: remaining Wave 2D behavioral contracts', async () => {
    // #315 shell paste dedent
    expect(dedentShellModePaste('    echo one\n      echo two\n    echo three')).toBe(
      'echo one\n  echo two\necho three',
    );

    // #330 attached bg Terminal.app notification suppression
    expect(
      shouldSuppressAttachedBgTerminalNotification({
        CLAUDE_CODE_SESSION_KIND: 'bg',
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(true);
    expect(
      shouldSuppressAttachedBgTerminalNotification({
        CLAUDE_CODE_SESSION_KIND: 'interactive',
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(false);

    // #343 unified armAfterMs
    expect(isSelectInputArmed(1000, undefined, 1001)).toBe(true);
    expect(isSelectInputArmed(1000, 500, 1200)).toBe(false);
    expect(isSelectInputArmed(1000, 500, 1600)).toBe(true);

    // #344 preserve pre-compaction messages in fullscreen
    const prevMsgs = [{ uuid: 'old-1' }, { uuid: 'old-2' }];
    const boundaryMsg = { uuid: 'boundary-1' };
    expect(preserveFullscreenPreCompactMessages(prevMsgs, boundaryMsg)).toHaveLength(3);
    expect(preserveFullscreenPreCompactMessages(prevMsgs, boundaryMsg, 1)).toHaveLength(2);

    // #360 background subagent waiting on own command/monitor suppresses waiting notification
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor({
        agent1: {
          id: 'agent1',
          type: 'local_agent',
          status: 'completed',
        } as unknown as Parameters<typeof hasBackgroundAgentWaitingOnOwnCommandOrMonitor>[0][string],
        bash1: {
          id: 'bash1',
          type: 'local_bash',
          isBackgrounded: true,
          status: 'running',
          agentId: 'agent1',
        } as unknown as Parameters<typeof hasBackgroundAgentWaitingOnOwnCommandOrMonitor>[0][string],
      }),
    ).toBe(true);

    // #367 IDE reconnect + diagnostics reset on reconnect & /clear
    let resets = 0;
    const coord = createIdeReconnectAndDiagnosticsCoordinator({
      resetDiagnosticsBaseline: () => {
        resets++;
      },
      reconnectIdeBridge: async () => true,
    });
    coord.onIdeConnectionStateChange(true, 'port-1');
    expect(resets).toBe(1);
    coord.onConversationCleared();
    expect(resets).toBe(2);
    expect(await coord.attemptReconnect()).toBe(true);
    expect(resets).toBe(3);

    // #368 ThinkingModePicker exported
    expect(typeof ThinkingModePicker).toBe('function');

    // #371 regional language names
    expect(normalizeLanguageForSTT('Português (Brasil)')).toEqual({ code: 'pt' });
    expect(normalizeLanguageForSTT('Brazilian Portuguese')).toEqual({ code: 'pt' });
    expect(normalizeLanguageForSTT('Latin American Spanish')).toEqual({ code: 'es' });
    expect(normalizeLanguageForSTT('British English')).toEqual({ code: 'en' });

    // #377 clamped scroll offset on search cancel
    expect(clampRestoredScrollOffset(999, 120, 20)).toBe(100);
    expect(clampRestoredScrollOffset(-10, 120, 20)).toBe(0);
    expect(clampRestoredScrollOffset(Number.NaN, 120, 20)).toBe(0);

    // #384 PaneField pageup/pagedown bindings
    const paneField = DEFAULT_BINDINGS.find(b => b.context === 'PaneField');
    expect(paneField?.bindings.pageup).toBe('pane:pageUp');
    expect(paneField?.bindings.pagedown).toBe('pane:pageDown');

    // #393 & #399 left-arrow first press + OAuth org conflict
    const gesture = createLeftArrowGestureState();
    noteLeftArrowInputEmptied(gesture, 1000);
    expect(decideLeftArrowEmptyGesture(gesture, 1050, true, true)).toBe('fire');
    expect(
      checkLeftArrowOAuthOrgConflict({
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
        savedOrgUuid: 'org-a',
        envOrgUuid: 'org-b',
      }),
    ).toContain('CLAUDE_CODE_OAUTH_TOKEN');

    // #394 digit origin tracking
    notePromptDigitOrigin('pasted', '2');
    expect(getLastPromptDigitOrigin()).toEqual({ origin: 'pasted', value: '2' });
    expect(shouldSuppressNumberShortcutForOrigin('2')).toBe(true);
    expect(shouldSuppressNumberShortcutForOrigin('2', 'history')).toBe(true);
    expect(shouldSuppressNumberShortcutForOrigin('2', 'typed')).toBe(false);
  });
});
