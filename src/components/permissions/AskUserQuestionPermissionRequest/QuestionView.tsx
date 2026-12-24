import figures from 'figures';
import React, { useCallback, useRef, useState } from 'react';
import {
  type KeyboardEvent,
  Box,
  Byline,
  Divider,
  KeyboardShortcutHint,
  stringWidth,
  Text,
  useInput,
} from '@anthropic/ink';
import { useAppState } from '../../../state/AppState.js';
import type { Question, QuestionOption } from 'src/tools/AskUserQuestionTool/AskUserQuestionTool.js';
import type { AskPreview, EngineConfirmDisplayBody } from '../../../dialog/permissionAsk.js';
import type { PastedContent } from '../../../utils/config.js';
import { getExternalEditor } from '../../../utils/editor.js';
import { toIDEDisplayName } from '../../../utils/ide.js';
import type { ImageDimensions } from '../../../utils/imageResizer.js';
import { editPromptInEditor } from '../../../utils/promptEditor.js';
import { updateLastInteractionTime } from '../../../bootstrap/state.js';
import { isScreenReaderModeEnabled } from '../../../utils/screenReaderGate.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { type OptionWithDescription, Select, SelectMulti } from '../../CustomSelect/index.js';
import { FilePathLink } from '../../FilePathLink.js';
import { isVimModeEnabled } from '../../PromptInput/utils.js';
import { PermissionPreviewGutter } from '../PermissionPreviewGutter.js';
import { PermissionRequestTitle } from '../PermissionRequestTitle.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { QuestionNavigationBar } from './QuestionNavigationBar.js';
import type { QuestionState } from './use-multiple-choice-state.js';

/**
 * Official 2.1.349 (#372): sanitize multi-line paste in AskUserQuestion custom
 * answer input so CRLF / bare CR / stray replacement chars (`\uFFFD`) never
 * corrupt line breaks or render replacement characters between lines.
 */
export function sanitizeAskUserQuestionAnswerPaste(value: string): string {
  if (!value) return value;
  return (
    value
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\uFFFD/g, '')
      .replace(/\t/g, '  ')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip stray non-newline C0 control chars in pasted answer
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  );
}

type Props = {
  question: Question;
  questions: Question[];
  /** densable DY displayQuestion — engine confirm title. */
  displayQuestion?: string;
  /** densable DY displayBody — engine confirm body after the blank line. */
  displayBody?: EngineConfirmDisplayBody[];
  optionPreviews?: (AskPreview | undefined)[];
  currentQuestionIndex: number;
  answers: Record<string, string>;
  questionStates: Record<string, QuestionState>;
  hideSubmitTab?: boolean;
  planFilePath?: string;
  pastedContents?: Record<number, PastedContent>;
  minContentHeight?: number;
  minContentWidth?: number;
  onUpdateQuestionState: (questionText: string, updates: Partial<QuestionState>, isMultiSelect: boolean) => void;
  onAnswer: (questionText: string, label: string | string[], textInput?: string, shouldAdvance?: boolean) => void;
  onTextInputFocus: (isInInput: boolean) => void;
  onCancel: (typedDraft?: string) => void;
  onSubmit: () => void;
  onTabPrev?: () => void;
  onTabNext?: () => void;
  onRespondToClaude: () => void;
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void;
  onRemoveImage?: (id: number) => void;
  onExternalEditorClose?: () => void;
};

export function QuestionView({
  question,
  questions,
  displayQuestion,
  displayBody,
  optionPreviews,
  currentQuestionIndex,
  answers,
  questionStates,
  hideSubmitTab = false,
  planFilePath,
  minContentHeight,
  minContentWidth,
  onUpdateQuestionState,
  onAnswer,
  onTextInputFocus,
  onCancel,
  onSubmit,
  onTabPrev,
  onTabNext,
  onRespondToClaude,
  onImagePaste,
  pastedContents,
  onRemoveImage,
  onExternalEditorClose,
}: Props): React.ReactNode {
  const isInPlanMode = useAppState(s => s.toolPermissionContext.mode === 'plan');
  const { rows: terminalRows } = useTerminalSize();
  const isScreenReader = isScreenReaderModeEnabled();
  const isVimEnabled = isVimModeEnabled();
  const initialIsOther = questionStates[question.question]?.selectedValue === '__other__';
  const [isOtherFocused, setIsOtherFocused] = useState(initialIsOther);
  const [vimState, setVimState] = useState<{
    mode: 'INSERT' | 'NORMAL' | 'VISUAL' | 'VISUAL LINE';
    takesEscape: boolean;
  } | null>(() => (isVimEnabled && initialIsOther ? { mode: 'INSERT', takesEscape: true } : null));
  const vimTakesEscape = vimState?.takesEscape ?? false;
  const latestOtherInputRef = useRef<{ question: string; value: string } | null>(null);
  const prevQuestionKeyRef = useRef(question.question);
  if (prevQuestionKeyRef.current !== question.question) {
    prevQuestionKeyRef.current = question.question;
    const nextIsOther = questionStates[question.question]?.selectedValue === '__other__';
    if (nextIsOther !== isOtherFocused) {
      setIsOtherFocused(nextIsOther);
    }
    setVimState(isVimEnabled && nextIsOther ? { mode: 'INSERT', takesEscape: true } : null);
  }

  const editor = getExternalEditor();
  const editorName = editor ? toIDEDisplayName(editor) : null;

  const handleFocus = useCallback(
    (value: string) => {
      const isOther = value === '__other__';
      setIsOtherFocused(isOther);
      setVimState(isOther && isVimEnabled ? { mode: 'INSERT', takesEscape: true } : null);
      onTextInputFocus(isOther);
    },
    [onTextInputFocus, isVimEnabled],
  );

  const handleSelectCancel = useCallback(() => {
    if (vimTakesEscape) {
      setVimState({ mode: 'NORMAL', takesEscape: false });
      return;
    }
    // Official 2.1.339 (#48): if the user typed an own-words answer before
    // pressing Esc, hand that draft back to the main composer prompt.
    const draft =
      latestOtherInputRef.current?.question === question.question
        ? latestOtherInputRef.current.value
        : questionStates[question.question]?.textInputValue;
    onCancel(draft);
  }, [vimTakesEscape, onCancel, question.question, questionStates]);

  // Mirror Select's vim INSERT -> NORMAL Escape transition (official Zoe `go`/`tn` @1399130):
  // Select handles first Esc internally when vimModeEnabled && input focused (without
  // calling onCancel), so observe Esc before Select stops propagation to keep the
  // `-- INSERT --` indicator and `esc to cancel` hint in lockstep.
  useInput(
    (_input, key) => {
      if (key.escape && vimTakesEscape) {
        setVimState({ mode: 'NORMAL', takesEscape: false });
      }
    },
    { isActive: isOtherFocused && isVimEnabled, prepend: true },
  );

  const handleKeyDown = useCallback((_e: KeyboardEvent) => {}, []);

  const textOptions: OptionWithDescription<string>[] = question.options.map((opt: QuestionOption) => ({
    type: 'text' as const,
    value: opt.label,
    label: opt.label,
    description: opt.description,
  }));

  const questionText = question.question;
  const questionState = questionStates[questionText];

  const handleOpenEditor = useCallback(
    async (currentValue: string, setValue: (value: string) => void) => {
      try {
        const result = editPromptInEditor(currentValue);

        if (result.content !== null && result.content !== currentValue) {
          const sanitized = sanitizeAskUserQuestionAnswerPaste(result.content);
          // Update the Select's internal state for immediate UI update
          setValue(sanitized);
          // Also update the question state for persistence
          onUpdateQuestionState(questionText, { textInputValue: sanitized }, question.multiSelect ?? false);
        }
      } finally {
        updateLastInteractionTime(true);
        onExternalEditorClose?.();
      }
    },
    [questionText, onUpdateQuestionState, question.multiSelect, onExternalEditorClose],
  );

  const otherOption: OptionWithDescription<string> = {
    type: 'input' as const,
    value: '__other__',
    label: 'Other',
    placeholder: question.multiSelect ? 'Type something' : 'Type something.',
    initialValue: questionState?.textInputValue ?? '',
    takesPasteFromOtherRows: true,
    // Official 2.1.339 (#48): typing on any option row jumps into own-words input.
    takesTypingFromOtherRows: true,
    onChange: (value: string) => {
      const sanitized = sanitizeAskUserQuestionAnswerPaste(value);
      latestOtherInputRef.current = { question: questionText, value: sanitized };
      if (isVimEnabled) {
        setVimState(prev =>
          prev?.mode === 'INSERT' && prev.takesEscape ? prev : { mode: 'INSERT', takesEscape: true },
        );
      }
      onUpdateQuestionState(questionText, { textInputValue: sanitized }, question.multiSelect ?? false);
    },
  };

  // Official 2.1.339 (#72): removed option previews and "Chat about this" row from terminal questions.
  const options = [...textOptions, otherOption];
  // Official 2.1.345 (#328): bound visible option count by terminal rows so the
  // selected option always scrolls into view in short/small windows.
  const visibleOptionCount = Math.max(3, Math.min(options.length, terminalRows - 10));

  const needsGutter = question.question.includes('\n') || stringWidth(question.question) > 80;

  return (
    <Box flexDirection="column" marginTop={0} tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      {isInPlanMode && planFilePath && (
        <Box flexDirection="column" gap={0}>
          <Divider color="inactive" />
          <Text color="inactive">
            Planning: <FilePathLink filePath={planFilePath} />
          </Text>
        </Box>
      )}
      <Divider color="inactive" />
      <Box flexDirection="column" paddingTop={0}>
        <QuestionNavigationBar
          questions={questions}
          currentQuestionIndex={currentQuestionIndex}
          answers={answers}
          hideSubmitTab={hideSubmitTab}
        />
        <PermissionPreviewGutter multiline={needsGutter}>
          <PermissionRequestTitle title={displayQuestion ?? question.question} color={'text'} />
          {displayBody && displayBody.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              {displayBody.map((part, i) =>
                part.kind === 'fileLink' ? (
                  <FilePathLink key={`${part.path}-${i}`} filePath={part.path} />
                ) : (
                  <Text key={`body-${i}`}>{part.text}</Text>
                ),
              )}
            </Box>
          )}
        </PermissionPreviewGutter>

        {/* densable XT4: no minHeight on the options+footer column. Local
            minContentHeight forced tall Ask under tot.bottom overflowY:hidden
            and mid-clipped options into the Chat-about footer when Explore
            returned. Keep the prop for Preview maxLines only. */}
        <Box flexDirection="column">
          <Box marginTop={1}>
            {question.multiSelect ? (
              <SelectMulti
                key={question.question}
                options={options}
                defaultValue={questionStates[question.question]?.selectedValue as string[] | undefined}
                onChange={(values: string[]) => {
                  onUpdateQuestionState(questionText, { selectedValue: values }, true);
                  const textInput = values.includes('__other__')
                    ? latestOtherInputRef.current?.question === questionText
                      ? latestOtherInputRef.current.value
                      : questionStates[questionText]?.textInputValue
                    : undefined;
                  const finalValues = values.filter(v => v !== '__other__').concat(textInput ? [textInput] : []);
                  onAnswer(questionText, finalValues, undefined, false);
                }}
                onFocus={handleFocus}
                onCancel={handleSelectCancel}
                submitButtonText={currentQuestionIndex === questions.length - 1 ? 'Submit' : 'Next'}
                onSubmit={onSubmit}
                onOpenEditor={handleOpenEditor}
                onImagePaste={onImagePaste}
                pastedContents={pastedContents}
                onRemoveImage={onRemoveImage}
              />
            ) : (
              <Select
                key={question.question}
                options={options}
                visibleOptionCount={visibleOptionCount}
                defaultValue={questionStates[question.question]?.selectedValue as string | undefined}
                defaultFocusValue={questionStates[question.question]?.selectedValue as string | undefined}
                onChange={(value: string) => {
                  onUpdateQuestionState(questionText, { selectedValue: value }, false);
                  const textInput =
                    value === '__other__'
                      ? latestOtherInputRef.current?.question === questionText
                        ? latestOtherInputRef.current.value
                        : questionStates[questionText]?.textInputValue
                      : undefined;
                  onAnswer(questionText, value, textInput);
                }}
                onFocus={handleFocus}
                onCancel={handleSelectCancel}
                layout="compact-vertical"
                onOpenEditor={handleOpenEditor}
                onImagePaste={onImagePaste}
                pastedContents={pastedContents}
                onRemoveImage={onRemoveImage}
              />
            )}
          </Box>
          {/* Footer hints — lowercase per Official 2.1.341 (#256); "Chat about this" removed per #72 */}
          {!isScreenReader && (
            <Box marginTop={1}>
              <Text color="inactive" dimColor>
                <Byline>
                  {vimState && vimState.mode !== 'NORMAL' && <>-- {vimState.mode} --</>}
                  <KeyboardShortcutHint shortcut="enter" action="select" />
                  {questions.length === 1 ? (
                    <KeyboardShortcutHint shortcut={`${figures.arrowUp}/${figures.arrowDown}`} action="navigate" />
                  ) : (
                    <Text>tab/arrow keys to navigate</Text>
                  )}
                  {isOtherFocused && editorName && (
                    <ConfigurableShortcutHint
                      action="chat:externalEditor"
                      context="Chat"
                      fallback="ctrl+g"
                      description={`edit in ${editorName}`}
                    />
                  )}
                  {!vimTakesEscape && <KeyboardShortcutHint shortcut="esc" action="cancel" />}
                </Byline>
              </Text>
            </Box>
          )}
        </Box>
      </Box>
    </Box>
  );
}
