import React, { type ReactNode, type Ref, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isWithinPermissionKeyGuard } from './submitGuard.js';
import {
  Box,
  type DOMElement,
  isMultiCharTextEvent,
  type KeyboardEvent,
  type PasteEvent,
  Text,
  formatShortcutString,
  shortcutFormatPlatform,
} from '@anthropic/ink';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { joinHandedBackPrompt } from '../../utils/handlePromptSubmit.js';
import { getPromptInputStoreValue, setPromptInputStoreValue } from '../../utils/promptInputCursorStore.js';
import type { PermissionRequestSource } from '../../dialog/permissionRequestSource.js';
import type { KeybindingAction } from '../../keybindings/types.js';
import { useKeybindings } from '../../keybindings/useKeybinding.js';
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js';
import { useAppState } from '../../state/AppState.js';
import type { PastedContent } from '../../utils/config.js';
import type { ImageDimensions } from '../../utils/imageResizer.js';
import { type OptionWithDescription, Select } from '../CustomSelect/select.js';
import { resolveConfirmCycleModeAction } from './FilePermissionDialog/confirmCycleMode.js';

export type FeedbackType = 'accept' | 'reject';

/** DualInk analog: Select `type:'input'` for YAe/Qgy prefix (not Tab Mut). */
export type PermissionPromptInputConfig = {
  placeholder?: string;
  initialValue?: string;
  onChange: (value: string) => void;
  allowEmptySubmitToCancel?: boolean;
  showLabelWithValue?: boolean;
  labelValueSeparator?: string;
  resetCursorOnUpdate?: boolean;
};

export type PermissionPromptOption<T extends string> = {
  value: T;
  label: ReactNode;
  /** densable Select description — Iiu/Cmy DPo kOo. */
  description?: string;
  feedbackConfig?: {
    type: FeedbackType;
    placeholder?: string;
  };
  inputConfig?: PermissionPromptInputConfig;
  keybinding?: KeybindingAction;
};

export type ToolAnalyticsContext = {
  toolName: string;
  isMcp: boolean;
};

export type PermissionPromptProps<T extends string> = {
  options: PermissionPromptOption<T>[];
  onSelect: (value: T, feedback?: string) => void;
  onCancel?: () => void;
  /**
   * densable o5 question. Host Cmy/tyy paint proceed + `$e` Select
   * themselves (not this o5). `null` skips the default question.
   */
  question?: string | ReactNode | null;
  toolAnalyticsContext?: ToolAnalyticsContext;
  /** densable sVc `SYg` — measure the Select container for DAA maxLabelWidth. */
  selectRef?: Ref<DOMElement>;
  /** DualInk analog Vru — Select image paste on input options. */
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void;
  pastedContents?: Record<number, PastedContent>;
  onRemoveImage?: (id: number) => void;
  /**
   * DualInk analog gold Mhy / File confirm:cycleMode idle arm.
   * Open accept/reject input collapses; otherwise this runs (accept-session).
   * Omit on non-File PermissionPrompt callers.
   */
  cycleModeAction?: () => void;
  /**
   * densable Mut chrome: Host Cmy/tyy/Mhy draw escape+amend+IOo.
   * Hide the built-in Esc/Tab footer.
   */
  hostChrome?: boolean;
  /** densable Mut hintNode — tab amend when focused on yes/no. */
  onAmendHintChange?: (visible: boolean) => void;
  /** densable Cmy classifier approved — lock Select + Esc. */
  isDisabled?: boolean;
  /** densable y8 requestSource — enables ctrl+x ctrl+k stoppable hint (`iXe`). */
  requestSource?: PermissionRequestSource;
  /** Initial focused option value (e.g. `'no'` for high-risk `defaultToNo` prompts). */
  defaultFocusValue?: T;
  /** Hide numeric index shortcuts (e.g. when `defaultToNo` guards against accidental digit approval). */
  hideIndexes?: boolean;
};

const DEFAULT_PLACEHOLDERS: Record<FeedbackType, string> = {
  accept: 'tell Claude what to do next',
  reject: 'tell Claude what to do differently',
};

/**
 * Official 2.1.339 (#17): detect CJK / Kana / Hangul / fullwidth IME text that
 * should be forwarded into the user's unsent message draft instead of dropped
 * when typed, pasted, or dictated while a permission prompt is open.
 */
const CJK_IME_TEXT_RE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/;

export function shouldForwardPermissionTextToComposer(text: string): boolean {
  if (!text) return false;
  return text.length > 1 || CJK_IME_TEXT_RE.test(text);
}

export function forwardTextToComposerDraft(text: string): boolean {
  if (!text) return false;
  const current = getPromptInputStoreValue();
  setPromptInputStoreValue(joinHandedBackPrompt(current, text));
  return true;
}

/**
 * Shared component for permission prompts with optional feedback input.
 *
 * Handles:
 * - "Do you want to proceed?" question with optional Tab hint
 * - Feature flag check for feedback capability
 * - Input mode toggling (Tab to expand feedback input)
 * - Analytics events for feedback interactions
 * - Transforming options to Select-compatible format
 */
/** densable 2.1.290 `iXe(o)` — ctrl+x ctrl+k hint for stoppable async agents. */
function useKillAgentsHint(requestSource: PermissionRequestSource | undefined): React.ReactNode {
  const killAgentsChord = useShortcutDisplay('chat:killAgents', 'Chat', 'ctrl+x ctrl+k');
  const isConfirming = useAppState(s => s.notifications.current?.key === 'kill-agents-confirm');
  return useMemo(() => {
    if (
      !(
        (requestSource?.type === 'subagent' || requestSource?.type === 'workflow-agent') &&
        requestSource.stoppableByKillAgents === true
      ) ||
      killAgentsChord === ''
    ) {
      return null;
    }
    const formatted = formatShortcutString(killAgentsChord, {
      keyCase: 'lower',
      platform: shortcutFormatPlatform(),
    });
    if (!formatted) return null;
    const action = isConfirming ? 'again to stop background agents' : 'twice to stop background agents';
    const hint = (
      <Text>
        {formatted} {action}
      </Text>
    );
    return isConfirming ? <Text color="text">{hint}</Text> : hint;
  }, [requestSource, killAgentsChord, isConfirming]);
}

export function PermissionPrompt<T extends string>({
  options,
  onSelect,
  onCancel,
  question = 'Do you want to proceed?',
  toolAnalyticsContext,
  selectRef,
  onImagePaste,
  pastedContents,
  onRemoveImage,
  cycleModeAction,
  hostChrome,
  onAmendHintChange,
  isDisabled = false,
  requestSource,
  defaultFocusValue,
  hideIndexes,
}: PermissionPromptProps<T>): React.ReactNode {
  const killAgentsHint = useKillAgentsHint(requestSource);
  const [acceptFeedback, setAcceptFeedback] = useState('');
  const [rejectFeedback, setRejectFeedback] = useState('');
  const [acceptInputMode, setAcceptInputMode] = useState(false);
  const [rejectInputMode, setRejectInputMode] = useState(false);
  const mountedAtRef = useRef(Date.now());
  const [focusedValue, setFocusedValue] = useState<T | null>(null);
  // Track whether user ever entered feedback mode (persists after collapse)
  const [acceptFeedbackModeEntered, setAcceptFeedbackModeEntered] = useState(false);
  const [rejectFeedbackModeEntered, setRejectFeedbackModeEntered] = useState(false);

  // Official 2.1.321 (#1870): guard against rare undefined/null options array or entries
  const safeOptions = useMemo(
    () => (Array.isArray(options) ? options.filter((opt): opt is PermissionPromptOption<T> => Boolean(opt)) : []),
    [options],
  );

  // Find which option is focused and whether it has feedback config
  const focusedOption = safeOptions.find(opt => opt.value === focusedValue);
  const focusedFeedbackType = focusedOption?.feedbackConfig?.type;

  // Show Tab hint when focused on a feedback-enabled option that's not already in input mode
  const showTabHint =
    (focusedFeedbackType === 'accept' && !acceptInputMode) || (focusedFeedbackType === 'reject' && !rejectInputMode);

  useEffect(() => {
    onAmendHintChange?.(showTabHint);
  }, [showTabHint, onAmendHintChange]);

  // Transform options to Select-compatible format
  const selectOptions = useMemo((): OptionWithDescription<T>[] => {
    return safeOptions.map(opt => {
      const { value, label, description, feedbackConfig, inputConfig } = opt;

      if (inputConfig) {
        return {
          type: 'input' as const,
          label,
          value,
          placeholder: inputConfig.placeholder,
          initialValue: inputConfig.initialValue,
          onChange: inputConfig.onChange,
          allowEmptySubmitToCancel: inputConfig.allowEmptySubmitToCancel,
          showLabelWithValue: inputConfig.showLabelWithValue,
          labelValueSeparator: inputConfig.labelValueSeparator,
          resetCursorOnUpdate: inputConfig.resetCursorOnUpdate,
        };
      }

      // No feedback config = simple option
      if (!feedbackConfig) {
        return {
          label,
          value,
          ...(description !== undefined ? { description } : {}),
        };
      }

      const { type, placeholder } = feedbackConfig;
      const isInputMode = type === 'accept' ? acceptInputMode : rejectInputMode;
      const onChange = type === 'accept' ? setAcceptFeedback : setRejectFeedback;
      const defaultPlaceholder = DEFAULT_PLACEHOLDERS[type];

      // When in input mode, show input field
      if (isInputMode) {
        return {
          type: 'input' as const,
          label,
          value,
          placeholder: placeholder ?? defaultPlaceholder,
          onChange,
          allowEmptySubmitToCancel: true,
        };
      }

      // Not in input mode - show simple option
      return {
        label,
        value,
      };
    });
  }, [safeOptions, acceptInputMode, rejectInputMode]);

  // Handle Tab key to toggle input mode
  const handleInputModeToggle = useCallback(
    (value: T) => {
      const option = safeOptions.find(opt => opt.value === value);
      if (!option?.feedbackConfig) return;

      const { type } = option.feedbackConfig;
      const analyticsProps = {
        toolName: toolAnalyticsContext?.toolName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: toolAnalyticsContext?.isMcp ?? false,
      };

      if (type === 'accept') {
        if (acceptInputMode) {
          setAcceptInputMode(false);
          // Official 2.1.326 #27: clear note when Tab hides the input box.
          setAcceptFeedback('');
          logEvent('tengu_accept_feedback_mode_collapsed', analyticsProps);
        } else {
          setAcceptInputMode(true);
          setAcceptFeedbackModeEntered(true);
          logEvent('tengu_accept_feedback_mode_entered', analyticsProps);
        }
      } else if (type === 'reject') {
        if (rejectInputMode) {
          setRejectInputMode(false);
          setRejectFeedback('');
          logEvent('tengu_reject_feedback_mode_collapsed', analyticsProps);
        } else {
          setRejectInputMode(true);
          setRejectFeedbackModeEntered(true);
          logEvent('tengu_reject_feedback_mode_entered', analyticsProps);
        }
      }
    },
    [options, acceptInputMode, rejectInputMode, toolAnalyticsContext],
  );

  // Handle selection
  const handleSelect = useCallback(
    (value: T) => {
      if (isDisabled || isWithinPermissionKeyGuard(mountedAtRef.current)) return;
      const option = safeOptions.find(opt => opt.value === value);
      if (!option) return;

      // Get feedback if applicable (Official 2.1.326 #27: ignore hidden feedback if input mode is collapsed)
      let feedback: string | undefined;
      if (option.feedbackConfig) {
        const isInputVisible = option.feedbackConfig.type === 'accept' ? acceptInputMode : rejectInputMode;
        const rawFeedback = !isInputVisible
          ? ''
          : option.feedbackConfig.type === 'accept'
            ? acceptFeedback
            : rejectFeedback;
        const trimmedFeedback = rawFeedback.trim();

        if (trimmedFeedback) {
          feedback = trimmedFeedback;
        }

        // Log accept/reject submission with feedback context
        const analyticsProps = {
          toolName: toolAnalyticsContext?.toolName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          isMcp: toolAnalyticsContext?.isMcp ?? false,
          has_instructions: !!trimmedFeedback,
          instructions_length: trimmedFeedback?.length ?? 0,
          entered_feedback_mode:
            option.feedbackConfig.type === 'accept' ? acceptFeedbackModeEntered : rejectFeedbackModeEntered,
        };

        if (option.feedbackConfig.type === 'accept') {
          logEvent('tengu_accept_submitted', analyticsProps);
        } else if (option.feedbackConfig.type === 'reject') {
          logEvent('tengu_reject_submitted', analyticsProps);
        }
      }

      onSelect(value, feedback);
    },
    [
      isDisabled,
      options,
      acceptFeedback,
      rejectFeedback,
      onSelect,
      toolAnalyticsContext,
      acceptFeedbackModeEntered,
      rejectFeedbackModeEntered,
    ],
  );

  // DualInk analog gold Mhy Mi({"confirm:cycleMode":w}) / File ERg.
  const handleCycleMode = useCallback(() => {
    const action = resolveConfirmCycleModeAction({
      yesInputMode: acceptInputMode,
      noInputMode: rejectInputMode,
    });
    if (action === 'collapse-yes') {
      setAcceptInputMode(false);
      setAcceptFeedback('');
      const acceptOpt = options.find(opt => opt.feedbackConfig?.type === 'accept');
      if (acceptOpt) setFocusedValue(acceptOpt.value);
      return;
    }
    if (action === 'collapse-no') {
      setRejectInputMode(false);
      setRejectFeedback('');
      const rejectOpt = options.find(opt => opt.feedbackConfig?.type === 'reject');
      if (rejectOpt) setFocusedValue(rejectOpt.value);
      return;
    }
    cycleModeAction?.();
  }, [acceptInputMode, rejectInputMode, options, cycleModeAction]);

  // Register keybinding handlers for options that have a keybinding set
  const keybindingHandlers = useMemo(() => {
    const handlers: Record<string, () => void> = {};
    for (const opt of options) {
      if (opt.keybinding) {
        handlers[opt.keybinding] = () => handleSelect(opt.value);
      }
    }
    if (cycleModeAction) {
      handlers['confirm:cycleMode'] = handleCycleMode;
    }
    return handlers;
  }, [options, handleSelect, cycleModeAction, handleCycleMode]);

  useKeybindings(keybindingHandlers, { context: 'Confirmation' });

  // Handle cancel (Esc)
  // Official 2.1.327 (#445): Esc is NEVER blocked by the permission mount/submit
  // settle guard — the user can always immediately dismiss a newly appeared prompt.
  const handleCancel = useCallback(() => {
    if (isDisabled) return;
    logEvent('tengu_permission_request_escape', {});
    onCancel?.();
  }, [isDisabled, onCancel]);

  // Official 2.1.339 (#18): Ctrl+C and Ctrl+D double-press cancels permission prompts.
  const exitState = useExitOnCtrlCDWithKeybindings(handleCancel);
  const { rows: terminalRows } = useTerminalSize();

  // Official 2.1.339 (#17): route pasted, dictated, or CJK/IME text entered at
  // a permission prompt (outside feedback input mode) to the composer draft.
  const inFeedbackInputMode = acceptInputMode || rejectInputMode;
  const handlePermissionPaste = useCallback(
    (event: PasteEvent) => {
      if (isDisabled || inFeedbackInputMode || !event.text) return;
      event.preventDefault();
      forwardTextToComposerDraft(event.text);
    },
    [isDisabled, inFeedbackInputMode],
  );
  const handlePermissionKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (isDisabled || inFeedbackInputMode || event.ctrl || event.meta || event.superKey) return;
      if ((isMultiCharTextEvent(event) || event.key.length === 1) && shouldForwardPermissionTextToComposer(event.key)) {
        event.preventDefault();
        forwardTextToComposerDraft(event.key);
      }
    },
    [isDisabled, inFeedbackInputMode],
  );

  // Official 2.1.327 (#500): permission prompt Select stops at No instead of
  // wrapping around, and typing a digit past the last answer focuses No.
  const declineOptionValue = useMemo(() => {
    const rejectOpt = safeOptions.find(opt => opt.feedbackConfig?.type === 'reject');
    if (rejectOpt) return rejectOpt.value;
    const lastOpt = safeOptions.at(-1);
    return lastOpt?.value === 'no' ? lastOpt.value : undefined;
  }, [safeOptions]);

  // Official 2.1.345 (#328): keep visibleOptionCount bounded so long/MCP
  // "don't ask again" options remain reachable and visible in short windows.
  const visibleOptionCount = Math.max(3, Math.min(selectOptions.length, terminalRows - 8));

  const select = (
    <Select
      options={selectOptions}
      visibleOptionCount={visibleOptionCount}
      inlineDescriptions
      isDisabled={isDisabled}
      defaultFocusValue={defaultFocusValue}
      hideIndexes={hideIndexes}
      declineValue={declineOptionValue}
      stopsAtLastRow={declineOptionValue !== undefined}
      onChange={handleSelect}
      onCancel={handleCancel}
      onFocus={value => {
        // Reset input mode when navigating away, but only if no text typed
        const newOption = options.find(opt => opt.value === value);
        if (newOption?.feedbackConfig?.type !== 'accept' && acceptInputMode && !acceptFeedback.trim()) {
          setAcceptInputMode(false);
        }
        if (newOption?.feedbackConfig?.type !== 'reject' && rejectInputMode && !rejectFeedback.trim()) {
          setRejectInputMode(false);
        }
        setFocusedValue(value);
      }}
      onInputModeToggle={handleInputModeToggle}
      onImagePaste={onImagePaste}
      pastedContents={pastedContents}
      onRemoveImage={onRemoveImage}
    />
  );

  return (
    <Box flexDirection="column" onPaste={handlePermissionPaste} onKeyDown={handlePermissionKeyDown}>
      {question == null || question === '' ? null : typeof question === 'string' ? (
        <Text dimColor={isDisabled}>{question}</Text>
      ) : (
        question
      )}
      {selectRef ? (
        <Box ref={selectRef} width="100%">
          {select}
        </Box>
      ) : (
        select
      )}
      {!hostChrome && (
        <Box marginTop={1}>
          <Text dimColor wrap={killAgentsHint ? 'truncate' : undefined}>
            {exitState.pending ? (
              <>press {exitState.keyName?.toLowerCase()} again to cancel</>
            ) : (
              <>
                esc to cancel{showTabHint && ' · tab to amend'}
                {killAgentsHint ? ' · ' : null}
                {killAgentsHint}
              </>
            )}
          </Text>
        </Box>
      )}
    </Box>
  );
}
