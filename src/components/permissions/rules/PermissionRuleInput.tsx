import figures from 'figures';
import * as React from 'react';
import { useState } from 'react';
import TextInput from '../../../components/TextInput.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { Box, Byline, Dialog, KeyboardShortcutHint, Newline, Text } from '@anthropic/ink';
import { useKeybinding } from '../../../keybindings/useKeybinding.js';
import { BashTool } from 'src/tools/BashTool/BashTool.js';
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js';
import { WebFetchTool } from 'src/tools/WebFetchTool/WebFetchTool.js';
import type { PermissionBehavior, PermissionRuleValue } from '../../../utils/permissions/PermissionRule.js';
import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from '../../../utils/permissions/permissionRuleParser.js';
import { validatePermissionRule } from '../../../utils/settings/permissionValidation.js';
import { capitalize } from '../../../utils/stringUtils.js';

const MAX_RULE_VALIDATION_ERROR_CHARS = 300;
const FILESYSTEM_STAR_TOOLS = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
const KNOWN_BUILTIN_RULE_TOOLS = new Set([
  'Agent',
  'Artifact',
  'AskUserQuestion',
  'Bash',
  'Cd',
  'CronCreate',
  'CronDelete',
  'CronList',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'Glob',
  'Grep',
  'ListMcpResourcesTool',
  'LSP',
  'Monitor',
  'NotebookEdit',
  'PowerShell',
  'Read',
  'ReadMcpResourceTool',
  'SendMessage',
  'Skill',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskStop',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Write',
]);

function truncateValidationMessage(msg: string, maxChars: number): string {
  if (msg.length <= maxChars) return msg;
  return `${msg.slice(0, maxChars - 1)}…`;
}

/**
 * Gold 334 `Pn` (#86): validate a rule entered in `/permissions` before
 * accepting it, refusing rules that would be skipped at the next start (such
 * as `rm -rf` with no tool name) and returning the actionable reason.
 */
export function validatePermissionRuleInput(
  rawInput: string,
  ruleBehavior: PermissionBehavior,
): { ok: true; ruleValue: PermissionRuleValue } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  const validation = validatePermissionRule(trimmed, ruleBehavior);
  const ruleValue = permissionRuleValueFromString(trimmed);
  const isFilesystemStar = ruleValue.ruleContent === '*' && FILESYSTEM_STAR_TOOLS.has(ruleValue.toolName);
  if (!validation.valid && !isFilesystemStar) {
    const bashExample = permissionRuleValueToString({
      toolName: BashTool.name,
      ruleContent: 'ls *',
    });
    const suggestion =
      validation.suggestion === `Use "${capitalize(ruleValue.toolName)}"` &&
      !KNOWN_BUILTIN_RULE_TOOLS.has(capitalize(trimmed))
        ? `Use a rule like ${bashExample} or ${FILE_EDIT_TOOL_NAME}(src/**)`
        : validation.suggestion;
    const baseError = validation.error ?? 'Invalid permission rule';
    const message = suggestion ? `${baseError}. ${suggestion}` : baseError;
    return {
      ok: false,
      error: truncateValidationMessage(message, MAX_RULE_VALIDATION_ERROR_CHARS),
    };
  }
  return { ok: true, ruleValue };
}

export type PermissionRuleInputProps = {
  onCancel: () => void;
  onSubmit: (ruleValue: PermissionRuleValue, ruleBehavior: PermissionBehavior) => void;
  ruleBehavior: PermissionBehavior;
};

export function PermissionRuleInput({ onCancel, onSubmit, ruleBehavior }: PermissionRuleInputProps): React.ReactNode {
  const [inputValue, setInputValue] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Use configurable keybinding for ESC to cancel
  // Use Settings context so 'n' key doesn't cancel (allows typing 'n' in input)
  useKeybinding('confirm:no', onCancel, { context: 'Settings' });

  const { columns } = useTerminalSize();
  const textInputColumns = columns - 6;

  const handleChange = (value: string) => {
    setInputValue(value.replace(/[\r\n]+/g, ' '));
    if (validationError !== null) {
      setValidationError(null);
    }
  };

  const handleSubmit = (value: string) => {
    const trimmedValue = value.trim();
    if (trimmedValue.length === 0) {
      return;
    }
    const result = validatePermissionRuleInput(trimmedValue, ruleBehavior);
    if (!result.ok) {
      setValidationError(result.error);
      return;
    }
    setValidationError(null);
    onSubmit(result.ruleValue, ruleBehavior);
  };

  const title = `Add ${ruleBehavior} permission rule`;

  return (
    <Dialog
      title={title}
      onCancel={onCancel}
      color="permission"
      isCancelActive={false}
      inputGuide={
        <Byline>
          <KeyboardShortcutHint shortcut="Enter" action="submit" />
          <KeyboardShortcutHint shortcut="Esc" action="go back" />
        </Byline>
      }
    >
      <Box flexDirection="column">
        <Text>
          Permission rules are a tool name, optionally followed by a specifier in parentheses.
          <Newline />
          e.g., <Text bold>{permissionRuleValueToString({ toolName: WebFetchTool.name })}</Text>
          <Text bold={false}> or </Text>
          <Text bold>
            {permissionRuleValueToString({
              toolName: BashTool.name,
              ruleContent: 'ls *',
            })}
          </Text>
        </Text>
        <Box borderDimColor borderStyle="round" marginY={1} paddingLeft={1}>
          <TextInput
            showCursor
            focus={true}
            value={inputValue}
            onChange={handleChange}
            onSubmit={handleSubmit}
            placeholder={`Enter permission rule${figures.ellipsis}`}
            columns={textInputColumns}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
          />
        </Box>
        {validationError !== null && <Text color="error">{validationError}</Text>}
      </Box>
    </Dialog>
  );
}
