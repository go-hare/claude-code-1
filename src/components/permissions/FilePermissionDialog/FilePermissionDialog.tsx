import { relative } from 'path';
import React, { useMemo } from 'react';
import { useDiffInIDE } from '../../../hooks/useDiffInIDE.js';
import { Box, Byline, KeyboardShortcutHint, Text } from '@anthropic/ink';
import type { ToolUseContext } from '../../../Tool.js';
import { getLanguageName } from '../../../utils/cliHighlight.js';
import { getCwd } from '../../../utils/cwd.js';
import { getFsImplementation, safeResolvePath } from '../../../utils/fsOperations.js';
import { expandPath } from '../../../utils/path.js';
import { canSandboxFenceOutsideReads } from '../../../utils/sandbox/sandbox-adapter.js';
import type { CompletionType } from '../../../utils/unaryLogging.js';
import { Select } from '../../CustomSelect/index.js';
import { ShowInIDEPrompt } from '../../ShowInIDEPrompt.js';
import { toTildePath } from '../dontAskAgainLabel.js';
import { usePermissionRequestLogging } from '../hooks.js';
import { PermissionDialog } from '../PermissionDialog.js';
import { PermissionRuleExplanation } from '../PermissionRuleExplanation.js';
import type { ToolUseConfirm } from '../types.js';
import type { WorkerBadgeProps } from '../WorkerBadge.js';
import type { IDEDiffSupport } from './ideDiffConfig.js';
import type { FileOperationType, PermissionOption } from './permissionOptions.js';
import { type ToolInput, useFilePermissionDialog } from './useFilePermissionDialog.js';
import {
  outsideReadsExplainer,
  OUTSIDE_READS_DIALOG_QUESTION,
  OUTSIDE_READS_DIALOG_TITLE,
} from '../../../utils/permissions/outsideReads.js';

/**
 * Official 2.1.332 (#42) `bRs` (`chunk-0pn9a64z.js @20205`):
 * show a PreToolUse hook's ask reason on terminal Read, Grep, Glob, Edit,
 * and Write permission dialogs.
 */
export function shouldShowHookAskReasonOnFileDialog(
  permissionResult: ToolUseConfirm['permissionResult'],
  requestSource?: { type?: string },
): boolean {
  if (permissionResult.behavior !== 'ask') return false;
  if (permissionResult.decisionReason?.type !== 'hook') return false;
  if ('denialLimitFallback' in permissionResult && permissionResult.denialLimitFallback !== undefined) {
    return false;
  }
  if ('inPlaceOfClassifier' in permissionResult && permissionResult.inPlaceOfClassifier === true) {
    return false;
  }
  if (requestSource?.type === 'remote-agent') return false;
  return true;
}

export type FilePermissionDialogProps<T extends ToolInput = ToolInput> = {
  // Required props from PermissionRequestProps
  toolUseConfirm: ToolUseConfirm;
  toolUseContext: ToolUseContext;
  onDone: () => void;
  onReject: () => void;

  // Dialog customization
  title: string;
  subtitle?: React.ReactNode;
  question?: string | React.ReactNode;
  content?: React.ReactNode; // Can be general content or diff component

  // Logging
  completionType?: CompletionType;
  languageName?: string; // override — derived from path when omitted

  // File/directory operations
  path: string | null;
  parseInput: (input: unknown) => T;
  operationType?: FileOperationType;

  // IDE diff support
  ideDiffSupport?: IDEDiffSupport<T>;

  // Worker badge for teammate permission requests
  workerBadge: WorkerBadgeProps | undefined;

  /**
   * densable contentWithheld — when true, omit accept-session / don't-ask-again
   * because the proposed or current contents cannot be fully reviewed.
   */
  contentWithheld?: boolean;
};

export function FilePermissionDialog<T extends ToolInput = ToolInput>({
  toolUseConfirm,
  toolUseContext,
  onDone,
  onReject,
  title,
  subtitle,
  question = 'Do you want to proceed?',
  content,
  completionType = 'tool_use_single',
  path,
  parseInput,
  operationType = 'write',
  ideDiffSupport,
  workerBadge,
  languageName: languageNameOverride,
  contentWithheld = false,
}: FilePermissionDialogProps<T>): React.ReactNode {
  // Derive from path unless caller provided an explicit override (NotebookEdit
  // passes 'python'/'markdown' from cell_type). getLanguageName is async;
  // downstream UnaryEvent.language_name and logPermissionEvent already accept
  // Promise<string>. useMemo keeps the promise stable across renders.
  const languageName = useMemo(
    () => languageNameOverride ?? (path ? getLanguageName(path) : 'none'),
    [languageNameOverride, path],
  );
  const unaryEvent = useMemo(
    () => ({
      completion_type: completionType,
      language_name: languageName,
    }),
    [completionType, languageName],
  );
  usePermissionRequestLogging(toolUseConfirm, unaryEvent);

  const symlinkTarget = useMemo(() => {
    if (!path) {
      return null;
    }
    const expandedPath = expandPath(path);
    const fs = getFsImplementation();
    const { resolvedPath, isSymlink } = safeResolvePath(fs, expandedPath);
    if (isSymlink) {
      return resolvedPath;
    }
    return null;
  }, [path]);

  const offersBlockOutsideReads =
    toolUseConfirm.permissionResult.behavior === 'ask' &&
    toolUseConfirm.permissionResult.offersBlockOutsideReads === true;

  const fileDialogResult = useFilePermissionDialog({
    filePath: path || '',
    completionType,
    languageName,
    toolUseConfirm,
    onDone,
    onReject,
    parseInput,
    operationType,
    contentWithheld,
    offersBlockOutsideReads,
  });

  // Use file dialog results for options
  const {
    options,
    acceptFeedback,
    rejectFeedback,
    setFocusedOption,
    handleInputModeToggle,
    focusedOption,
    yesInputMode,
    noInputMode,
  } = fileDialogResult;

  // Parse input using the provided parser
  const parsedInput = parseInput(toolUseConfirm.input);

  // Set up IDE diff support if enabled. Memoized: getConfig may do disk I/O
  // (FileWrite's getConfig calls readFileSync for the old-content diff).
  // Keyed on the raw input — parseInput is a pure Zod parse whose result
  // depends only on toolUseConfirm.input.
  const ideDiffConfig = useMemo(
    () => (ideDiffSupport ? ideDiffSupport.getConfig(parseInput(toolUseConfirm.input)) : null),
    [ideDiffSupport, toolUseConfirm.input],
  );

  // Create diff params based on whether IDE diff is available
  const diffParams = ideDiffConfig
    ? {
        onChange: (
          option: PermissionOption,
          input: {
            file_path: string;
            edits: Array<{
              old_string: string;
              new_string: string;
              replace_all?: boolean;
            }>;
          },
        ) => {
          const transformedInput = ideDiffSupport!.applyChanges(parsedInput, input.edits);
          fileDialogResult.onChange(option, transformedInput);
        },
        toolUseContext,
        toolUseID: toolUseConfirm.toolUseID,
        filePath: ideDiffConfig.filePath,
        edits: (ideDiffConfig.edits || []).map(e => ({
          old_string: e.old_string,
          new_string: e.new_string,
          replace_all: e.replace_all || false,
        })),
        editMode: ideDiffConfig.editMode || 'single',
      }
    : {
        onChange: () => {},
        toolUseContext,
        toolUseID: toolUseConfirm.toolUseID,
        filePath: '',
        edits: [],
        editMode: 'single' as const,
      };

  // densable L4n: useDiffInIDE effect deps on filePath/editsKey close prior
  // IDE tab (Mrf y) when hook re-prompts with rewritten input (#24).
  const { closeTabInIDE, showingDiffInIDE, ideName } = useDiffInIDE(diffParams);

  const onChange = (option: PermissionOption, feedback?: string) => {
    closeTabInIDE?.();
    fileDialogResult.onChange(option, parsedInput, feedback?.trim());
  };

  if (showingDiffInIDE && ideDiffConfig && path) {
    return (
      <ShowInIDEPrompt
        onChange={(option: PermissionOption, _input, feedback?: string) => onChange(option, feedback)}
        options={options}
        filePath={path}
        input={parsedInput}
        ideName={ideName}
        symlinkTarget={symlinkTarget}
        rejectFeedback={rejectFeedback}
        acceptFeedback={acceptFeedback}
        setFocusedOption={setFocusedOption}
        onInputModeToggle={handleInputModeToggle}
        focusedOption={focusedOption}
        yesInputMode={yesInputMode}
        noInputMode={noInputMode}
      />
    );
  }

  const isSymlinkOutsideCwd = symlinkTarget != null && relative(getCwd(), symlinkTarget).startsWith('..');

  const symlinkWarning = symlinkTarget ? (
    <Box paddingX={1} marginBottom={1}>
      <Text color="warning">
        {isSymlinkOutsideCwd
          ? `This will ${operationType === 'read' ? 'read' : 'modify'} ${toTildePath(symlinkTarget)} (outside working directory) via a symlink`
          : `Symlink target: ${toTildePath(symlinkTarget)}`}
      </Text>
    </Box>
  ) : null;

  const sandboxFenced = canSandboxFenceOutsideReads();
  const showHookAskReason = shouldShowHookAskReasonOnFileDialog(toolUseConfirm.permissionResult);

  return (
    <>
      <PermissionDialog
        title={offersBlockOutsideReads ? OUTSIDE_READS_DIALOG_TITLE : title}
        subtitle={subtitle}
        innerPaddingX={0}
        workerBadge={workerBadge}
      >
        {showHookAskReason && (
          <Box paddingX={1}>
            <PermissionRuleExplanation
              permissionResult={toolUseConfirm.permissionResult}
              toolType={operationType === 'read' ? 'read' : 'edit'}
            />
          </Box>
        )}
        {symlinkWarning}
        {content}
        {offersBlockOutsideReads && (
          <Box paddingX={1} marginBottom={1}>
            <Text dimColor>{outsideReadsExplainer(sandboxFenced)}</Text>
          </Box>
        )}
        <Box flexDirection="column" paddingX={1}>
          {offersBlockOutsideReads ? (
            <Text>{OUTSIDE_READS_DIALOG_QUESTION}</Text>
          ) : typeof question === 'string' ? (
            <Text>{question}</Text>
          ) : (
            question
          )}
          <Select
            options={options}
            inlineDescriptions
            onChange={value => {
              const selected = options.find(opt => opt.value === value);
              if (selected) {
                // For reject option
                if (selected.option.type === 'reject') {
                  const trimmedFeedback = rejectFeedback.trim();
                  onChange(selected.option, trimmedFeedback || undefined);
                  return;
                }
                // For accept-once options, pass accept feedback if present
                if (selected.option.type === 'accept-once' || selected.option.type === 'allow-outside-read-once') {
                  const trimmedFeedback = acceptFeedback.trim();
                  onChange(selected.option, trimmedFeedback || undefined);
                  return;
                }
                onChange(selected.option);
              }
            }}
            onCancel={() => onChange({ type: 'reject' })}
            onFocus={value => setFocusedOption(value)}
            onInputModeToggle={handleInputModeToggle}
          />
        </Box>
      </PermissionDialog>
      <Box paddingX={1} marginTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="escape" action="cancel" />
            {(focusedOption === 'yes' && !yesInputMode) || (focusedOption === 'no' && !noInputMode) ? (
              <KeyboardShortcutHint shortcut="tab" action="amend" />
            ) : null}
          </Byline>
        </Text>
      </Box>
    </>
  );
}
