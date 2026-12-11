import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { Command } from '../../commands.js';
import { parseVoiceModeArg } from '../../commands/voice/voice.js';
import { shouldCtrlCClearPromptInput } from '../CustomSelect/select.js';
import { formatDiffFileAnnouncement } from '../diff/DiffFileList.js';
import { capLargeDiffHunks, FILE_EDIT_DIFF_MAX_LINES } from '../FileEditToolDiff.js';
import {
  clampHighlightRenderWidth,
  HIGHLIGHTED_CODE_NARROW_MAX_LINES,
  MIN_HIGHLIGHT_CONTENT_WIDTH,
  truncateCodeForNarrowWindow,
} from '../HighlightedCode.js';
import { formatElicitationSelectionAnnouncement } from '../mcp/ElicitationDialog.js';
import { forwardTextToComposerDraft, shouldForwardPermissionTextToComposer } from '../permissions/PermissionPrompt.js';
import { hasImmediateForegroundWork } from '../SessionBackgroundHint.js';
import {
  getDefaultComputerUseAppMode,
  isMacOs15OrLater,
} from '../Settings/config/catalogBehaviorAndIntegrationsRows.js';
import { cancelPendingWorkflowResumes, isPendingWorkflowResumeCommand } from '../../hooks/useCancelRequest.js';
import {
  formatTypeaheadSuggestionAnnouncement,
  resolveScreenReaderSuggestionStep,
  shouldScreenReaderEnterRunCommandSuggestion,
} from '../../hooks/useTypeahead.js';
import { computeSlideCapRange } from '../../hooks/useVirtualScroll.js';
import { shouldSubmitPromptNow } from '../../screens/repl/SubmitController.js';
import {
  holdTerminalOnlyWait,
  onScreenBlockingDialog,
  TOOL_PERMISSION_HELD_BACK_FOR_QUEUED_MESSAGE,
} from '../../screens/repl/useReplCancelAndQueue.js';
import { registerForegroundToolCall } from '../../utils/foregroundToolCalls.js';
import { getPromptInputStoreValue, setPromptInputStoreValue } from '../../utils/promptInputCursorStore.js';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const readSrc = (rel: string): string => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

describe('Wave 2D — official 2.1.339–2.1.345 Dialogs, UI, REPL, Voice & Wave 1 hookups', () => {
  test('#17 permission prompt forwards pasted & CJK IME text to composer draft', () => {
    expect(shouldForwardPermissionTextToComposer('你好')).toBe(true);
    expect(shouldForwardPermissionTextToComposer('hello world')).toBe(true);
    expect(shouldForwardPermissionTextToComposer('a')).toBe(false);
    expect(shouldForwardPermissionTextToComposer('')).toBe(false);

    setPromptInputStoreValue('existing');
    forwardTextToComposerDraft('pasted');
    expect(getPromptInputStoreValue()).toBe('existing\npasted');
    setPromptInputStoreValue('');
  });

  test('#18 & #151 Ctrl+C / Ctrl+D exit hook wired in all required dialogs', () => {
    const files = [
      'src/components/permissions/PermissionPrompt.tsx',
      'src/components/mcp/ElicitationDialog.tsx',
      'src/components/ConsoleOAuthFlow.tsx',
      'src/components/BridgeDialog.tsx',
      'src/components/ClaudeInChromeOnboarding.tsx',
      'src/components/RemoteCallout.tsx',
    ];
    for (const f of files) {
      const src = readSrc(f);
      expect(src).toContain('useExitOnCtrlCDWithKeybindings');
    }
  });

  test('#21 ScrollKeybindingHandler sticky scroll-up uses fresh scrollHeight & useVirtualScroll resets on replace', () => {
    const scrollSrc = readSrc('src/components/ScrollKeybindingHandler.tsx');
    expect(scrollSrc).toContain('getFreshScrollHeight()');
    const vsSrc = readSrc('src/hooks/useVirtualScroll.ts');
    expect(vsSrc).toContain('prevRangeRef.current = null');
  });

  test('#24 hasImmediateForegroundWork detects foreground shell commands before AppState.tasks registration', () => {
    const emptyState = { tasks: {} } as Parameters<typeof hasImmediateForegroundWork>[0];
    const session = {};
    expect(hasImmediateForegroundWork(emptyState, session)).toBe(false);
    const unregister = registerForegroundToolCall(session, {
      toolUseId: 'tool-bash-1',
      backgroundNow: () => true,
    });
    try {
      expect(hasImmediateForegroundWork(emptyState, session)).toBe(true);
    } finally {
      unregister();
    }
    expect(hasImmediateForegroundWork(emptyState, session)).toBe(false);
  });

  test('#48 & #242 AskUserQuestion Other & ExitPlanMode feedback enable typing/pasting from other rows + Esc handback', () => {
    const qv = readSrc('src/components/permissions/AskUserQuestionPermissionRequest/QuestionView.tsx');
    expect(qv).toContain('takesTypingFromOtherRows: true');
    const ask = readSrc(
      'src/components/permissions/AskUserQuestionPermissionRequest/AskUserQuestionPermissionRequest.tsx',
    );
    expect(ask).toContain('joinHandedBackPrompt');
    const exitPlan = readSrc(
      'src/components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx',
    );
    expect(exitPlan).toContain('takesTypingFromOtherRows: true');
    expect(exitPlan).toContain('takesPasteFromOtherRows: true');
  });

  test('#53 held dialog banner & draft suppression + stash eviction notification', () => {
    const dlg = readSrc('src/screens/repl/useReplDialogAndElicitation.ts');
    expect(dlg).toContain('hasDraft');
    const pi = readSrc('src/components/PromptInput/PromptInput.tsx').replace(/\s+/g, ' ');
    expect(pi).toContain('Your unsent message will still be there after you answer.');
    const actions = readSrc('src/components/PromptInput/promptInput/usePromptActionsAndKeybindings.tsx');
    expect(actions).toContain('permission-stash-evicted');
  });

  test('#59 (Wave 1 hookup) REPL host mounts watchAndAutoLoadNewPlugins', () => {
    const host = readSrc('src/screens/repl/useReplPluginAndCompactHost.tsx');
    expect(host).toContain('watchAndAutoLoadNewPlugins');
  });

  test('#72 AskUserQuestion removes preview pane delegation and Chat about this row', () => {
    const qv = readSrc('src/components/permissions/AskUserQuestionPermissionRequest/QuestionView.tsx');
    expect(qv).not.toContain("'Chat about this'");
    expect(qv).not.toContain('<PreviewQuestionView');
  });

  test('#136 Code Mode blocking dialog wait & decoupled prompt submission', () => {
    expect(onScreenBlockingDialog('permission_prompt')).toBe(true);
    expect(onScreenBlockingDialog('elicitation')).toBe(false);
    expect(
      holdTerminalOnlyWait({
        codeModeActive: true,
        topDialogKind: 'permission_prompt',
        isExplicitUserCancel: false,
      }),
    ).toBe(true);
    expect(
      holdTerminalOnlyWait({
        codeModeActive: true,
        topDialogKind: 'permission_prompt',
        isExplicitUserCancel: true,
      }),
    ).toBe(false);
    expect(TOOL_PERMISSION_HELD_BACK_FOR_QUEUED_MESSAGE).toBe('tool permission request held back for a queued message');
    // Decoupled from background agent busyness when main turn is idle
    expect(shouldSubmitPromptNow({ isMainTurnLoading: false, isQueryGuardActive: true })).toBe(true);
    expect(shouldSubmitPromptNow({ isMainTurnLoading: true, isQueryGuardActive: false })).toBe(false);
    expect(shouldSubmitPromptNow({ isMainTurnLoading: false, isQueryGuardActive: true, sendNow: true })).toBe(false);
  });

  test('#157 HighlightedCode narrow window width clamping and line truncation', () => {
    expect(MIN_HIGHLIGHT_CONTENT_WIDTH).toBe(4);
    expect(clampHighlightRenderWidth(6, 4)).toEqual({ safeContentWidth: 2, tooNarrow: true });
    expect(clampHighlightRenderWidth(80, 4)).toEqual({ safeContentWidth: 76, tooNarrow: false });
    const bigCode = Array.from({ length: HIGHLIGHTED_CODE_NARROW_MAX_LINES + 50 }, (_, i) => `line ${i}`).join('\n');
    const truncated = truncateCodeForNarrowWindow(bigCode);
    expect(truncated).toContain('+50 more lines');
  });

  test('#167 macOS 15+ Computer Use background/foreground default & /config row', () => {
    expect(isMacOs15OrLater('darwin', '24.0.0')).toBe(true);
    expect(isMacOs15OrLater('darwin', '23.6.0')).toBe(false);
    expect(isMacOs15OrLater('linux', '25.0.0')).toBe(false);
    expect(getDefaultComputerUseAppMode('darwin', '24.1.0')).toBe('background');
    expect(getDefaultComputerUseAppMode('darwin', '23.5.0')).toBe('foreground');
    const cfg = readSrc('src/components/Settings/config/catalogBehaviorAndIntegrationsRows.tsx');
    expect(cfg).toContain('How Claude uses the apps you allow');
  });

  test('#173 Esc cancels pending workflow resume command', () => {
    const resumeCmd = {
      value: 'Resume the paused workflow by calling: Workflow(run_id="run-1")',
      mode: 'prompt' as const,
    };
    const normalCmd = { value: 'hello world', mode: 'prompt' as const };
    expect(isPendingWorkflowResumeCommand(resumeCmd)).toBe(true);
    expect(isPendingWorkflowResumeCommand(normalCmd)).toBe(false);

    let queue = [resumeCmd, normalCmd];
    const cancelled = cancelPendingWorkflowResumes({
      getCommands: () => queue,
      remove: cmds => {
        const set = new Set(cmds);
        queue = queue.filter(item => !set.has(item));
      },
    });
    expect(cancelled).toBe(1);
    expect(queue).toEqual([normalCmd]);
  });

  test('#217 (Wave 1 hookup) capLargeDiffHunks caps diffs beyond 400 lines', () => {
    expect(FILE_EDIT_DIFF_MAX_LINES).toBe(400);
    const lines = Array.from({ length: 500 }, (_, i) => `+line ${i}`);
    const hunks = [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 500, lines }];
    const capped = capLargeDiffHunks(hunks);
    expect(capped.truncated).toBe(true);
    expect(capped.omittedLines).toBe(100);
    expect(capped.hunks.reduce((n, h) => n + h.lines.length, 0)).toBe(400);
  });

  test('#232 useCopyOnSelect tracks selection signature so Shift extensions re-copy', () => {
    const src = readSrc('src/hooks/useCopyOnSelect.ts');
    expect(src).toContain('copiedSigRef');
  });

  test('#233 computeSlideCapRange keeps viewport items visible & MarkdownList renders tables', () => {
    const offsets = [0, 10, 20, 30, 40, 50, 60];
    const [start, end] = computeSlideCapRange({
      start: 0,
      end: 7,
      prevStart: 0,
      prevEnd: 2,
      isSticky: false,
      offsets,
      scrollTop: 10,
      listOrigin: 0,
      viewportH: 40,
      itemCount: 7,
      step: 1,
    });
    // Viewport covers [10, 50) -> items 1..4 must be inside [start, end)
    expect(start).toBeLessThanOrEqual(1);
    expect(end).toBeGreaterThanOrEqual(5);

    const mdList = readSrc('src/components/MarkdownList.tsx');
    expect(mdList).toContain("kind: 'table'");
    expect(mdList).toContain('<MarkdownTable');
  });

  test('#256 dialog key hints use lowercase formatting', () => {
    const hint = readSrc('src/components/ConfigurableShortcutHint.tsx');
    expect(hint).toContain("keyCase: 'lower'");
    const qv = readSrc('src/components/permissions/AskUserQuestionPermissionRequest/QuestionView.tsx');
    expect(qv).toContain('shortcut="enter"');
  });

  test('#289 (Wave 1 hookup) paused/failed/cancelled workflow resume & running guard wired in UI and service', () => {
    for (const file of [
      'src/components/tasks/WorkflowDetailDialog.tsx',
      'src/components/tasks/BackgroundTasksDialog.tsx',
      'src/workflow/panel/WorkflowHistoryDialog.tsx',
    ]) {
      expect(readSrc(file)).toContain('canResumeWorkflowStatus');
    }
    const svc = readSrc('src/workflow/service.ts');
    expect(svc).toContain('checkWorkflowNotRunningForResume');
    expect(svc).toContain('filterUnfinishedJournalAgents');
  });

  test('#328 short/narrow terminal bounds on dialogs and /config rows', () => {
    const cfgList = readSrc('src/components/Settings/config/ConfigSettingsList.tsx');
    expect(cfgList).toContain('effectiveLabelWidth');
    const mp = readSrc('src/components/ModelPicker.tsx');
    expect(mp).toContain('Math.max(1,');
  });

  test('#333 /voice on accepted as valid subcommand', () => {
    expect(parseVoiceModeArg('on')).toBe('on');
    expect(parseVoiceModeArg('hold')).toBe('hold');
    expect(parseVoiceModeArg('tap')).toBe('tap');
    expect(parseVoiceModeArg('off')).toBe('off');
    expect(parseVoiceModeArg('bogus')).toBe('invalid');
  });

  test('#342 screen-reader announcements for /diff, MCP elicitation, and Ctrl+C prompt input clear', () => {
    expect(
      formatDiffFileAnnouncement(
        {
          path: 'src/app.ts',
          linesAdded: 12,
          linesRemoved: 3,
          isBinary: false,
          isLargeFile: false,
          isTruncated: false,
          isNewFile: false,
        },
        0,
        4,
      ),
    ).toBe('src/app.ts, +12 -3, 1 of 4, selected');

    expect(
      formatElicitationSelectionAnnouncement({
        kind: 'option',
        label: 'Production',
        checked: true,
        index: 1,
        total: 3,
      }),
    ).toBe('Production, checked, 2 of 3, selected');

    expect(shouldCtrlCClearPromptInput('draft text', true, false, 'c')).toBe(true);
    expect(shouldCtrlCClearPromptInput('', true, false, 'c')).toBe(false);
    expect(shouldCtrlCClearPromptInput('draft text', false, false, 'c')).toBe(false);
  });

  test('#343 screen-reader Up/Down suggestions & Enter gated on arrowed selection or exact full command name', () => {
    const commands = [
      { name: 'help', description: 'Show help', type: 'local-jsx' },
      { name: 'hooks', description: 'Manage hooks', type: 'local-jsx' },
    ] as unknown as Command[];
    const helpSuggestion = { id: 'cmd-help', displayText: '/help', description: 'Show help' };

    expect(formatTypeaheadSuggestionAnnouncement(helpSuggestion, 0, 2)).toBe('/help, Show help, 1 of 2');
    // Stepping from unselected (-1) enters list cleanly
    expect(resolveScreenReaderSuggestionStep(-1, 3, 'next')).toBe(0);
    expect(resolveScreenReaderSuggestionStep(-1, 3, 'previous')).toBe(2);
    expect(resolveScreenReaderSuggestionStep(0, 3, 'next')).toBe(1);
    expect(resolveScreenReaderSuggestionStep(0, 3, 'previous')).toBe(2);

    // Partial "/he" without arrowing -> noop (does NOT execute /help)
    expect(
      shouldScreenReaderEnterRunCommandSuggestion({
        isScreenReader: true,
        input: '/he',
        selectedSuggestion: -1,
        suggestion: undefined,
        arrowedSuggestionId: null,
        commands,
      }),
    ).toBe('noop');

    // Partial "/he" WITH explicit arrowing onto /help -> run-suggestion
    expect(
      shouldScreenReaderEnterRunCommandSuggestion({
        isScreenReader: true,
        input: '/he',
        selectedSuggestion: 0,
        suggestion: helpSuggestion,
        arrowedSuggestionId: 'cmd-help',
        commands,
      }),
    ).toBe('run-suggestion');

    // Exact full name "/help" without arrowing -> submit-exact-input
    expect(
      shouldScreenReaderEnterRunCommandSuggestion({
        isScreenReader: true,
        input: '/help',
        selectedSuggestion: -1,
        suggestion: undefined,
        arrowedSuggestionId: null,
        commands,
      }),
    ).toBe('submit-exact-input');

    // Non-screen-reader mode keeps default immediate execution
    expect(
      shouldScreenReaderEnterRunCommandSuggestion({
        isScreenReader: false,
        input: '/he',
        selectedSuggestion: 0,
        suggestion: helpSuggestion,
        arrowedSuggestionId: null,
        commands,
      }),
    ).toBe('run-suggestion');
  });
});
