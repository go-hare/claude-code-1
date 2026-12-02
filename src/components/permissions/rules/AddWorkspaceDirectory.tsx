import figures from 'figures';
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDebounceCallback } from 'usehooks-ts';
import {
  type AddDirectoryResult,
  addDirHelpMessage,
  validateDirectoryForWorkspace,
} from '../../../commands/add-dir/validation.js';
import TextInput from '../../../components/TextInput.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { type KeyboardEvent, Box, Byline, Dialog, KeyboardShortcutHint, StatusIcon, Text } from '@anthropic/ink';
import { useKeybinding } from '../../../keybindings/useKeybinding.js';
import type { ToolPermissionContext } from '../../../Tool.js';
import { getDirectoryCompletions } from '../../../utils/suggestions/directoryCompletion.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { Select } from '../../CustomSelect/select.js';
import { PromptInputFooterSuggestions, type SuggestionItem } from '../../PromptInput/PromptInputFooterSuggestions.js';

type Props = {
  onAddDirectory: (path: string, remember?: boolean) => void;
  onAlreadyAccessible?: (result: Extract<AddDirectoryResult, { resultType: 'alreadyInWorkingDirectory' }>) => boolean;
  onCancel: () => void;
  permissionContext: ToolPermissionContext;
  directoryPath?: string; // When directoryPath is provided, show selection options instead of input
};

type RememberDirectoryOption = 'yes-session' | 'yes-remember' | 'no';

const REMEMBER_DIRECTORY_OPTIONS: Array<{
  value: RememberDirectoryOption;
  label: string;
}> = [
  {
    value: 'yes-session',
    label: 'Yes, for this session',
  },
  {
    value: 'yes-remember',
    label: 'Yes, and remember this directory',
  },
  {
    value: 'no',
    label: 'No',
  },
];

function PermissionDescription(): React.ReactNode {
  return (
    <Text dimColor>
      Claude Code will be able to read files in this directory and make edits when auto-accept edits is on.
    </Text>
  );
}

function DirectoryDisplay({ path }: { path: string }): React.ReactNode {
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="permission">{path}</Text>
      <PermissionDescription />
    </Box>
  );
}

function stripNewlines(input: string): string {
  return input.replace(/[\r\n]/g, '');
}

function DirectoryInput({
  value,
  onChange,
  cursorOffset,
  onChangeCursorOffset,
  onSubmit,
  error,
  suggestions,
  selectedSuggestion,
}: {
  value: string;
  onChange: (value: string) => void;
  cursorOffset: number;
  onChangeCursorOffset: (offset: number) => void;
  onSubmit: (value: string) => void;
  error: string | null;
  suggestions: SuggestionItem[];
  selectedSuggestion: number;
}): React.ReactNode {
  const { columns } = useTerminalSize();
  const inputColumns = Math.max(20, columns - 6);
  return (
    <Box flexDirection="column">
      <Text>Enter the path to the directory:</Text>
      <Box borderDimColor borderStyle="round" marginTop={1} paddingLeft={1}>
        <TextInput
          showCursor
          focus={true}
          placeholder={`Directory path${figures.ellipsis}`}
          value={value}
          onChange={onChange}
          onSubmit={onSubmit}
          columns={inputColumns}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={onChangeCursorOffset}
          inputFilter={stripNewlines}
          disableCursorMovementForUpDownKeys={true}
        />
      </Box>
      {suggestions.length > 0 && (
        <Box marginBottom={1}>
          <PromptInputFooterSuggestions
            suggestions={suggestions}
            selectedSuggestion={selectedSuggestion}
            noPad={true}
          />
        </Box>
      )}
      {error && (
        <Text color="error">
          <StatusIcon status="error" withSpace />
          {error}
        </Text>
      )}
    </Box>
  );
}

export function AddWorkspaceDirectory({
  onAddDirectory,
  onAlreadyAccessible,
  onCancel,
  permissionContext,
  directoryPath,
}: Props): React.ReactNode {
  const [directoryInput, setDirectoryInput] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [selectedSuggestion, setSelectedSuggestion] = useState(0);
  const options = useMemo(() => REMEMBER_DIRECTORY_OPTIONS, []);

  const latestDirectoryInputRef = useRef('');

  // Fetch directory completions
  const fetchSuggestions = useCallback(async (path: string) => {
    if (!path) {
      setSuggestions([]);
      setSelectedSuggestion(0);
      return;
    }
    const completions = await getDirectoryCompletions(path);
    // Official 2.1.334 #498: drop stale async results if the user typed since.
    if (path !== latestDirectoryInputRef.current) {
      return;
    }
    setSuggestions(completions);
    setSelectedSuggestion(0);
  }, []);

  const debouncedFetchSuggestions = useDebounceCallback(fetchSuggestions, 100);

  useEffect(() => {
    latestDirectoryInputRef.current = directoryInput;
    void debouncedFetchSuggestions(directoryInput);
  }, [directoryInput, debouncedFetchSuggestions]);

  const applySuggestion = useCallback((suggestion: SuggestionItem) => {
    const newPath = suggestion.id + '/';
    setDirectoryInput(newPath);
    setCursorOffset(newPath.length);
    setError(null);
    // Suggestions will update via the useEffect
  }, []);

  // Handle directory submission from input
  const handleSubmit = useCallback(
    async (newPath: string) => {
      const result = await validateDirectoryForWorkspace(newPath, permissionContext);

      if (result.resultType === 'success') {
        onAddDirectory(result.absolutePath, false);
        return;
      }
      if (result.resultType === 'alreadyInWorkingDirectory' && !result.isExactMatch && onAlreadyAccessible?.(result)) {
        return;
      }
      setError(addDirHelpMessage(result));
    },
    [permissionContext, onAddDirectory, onAlreadyAccessible],
  );

  // Handle Esc to cancel (Ctrl+C handled by global keybindings)
  // Use Settings context so 'n' key doesn't cancel (allows typing 'n' in input)
  useKeybinding('confirm:no', onCancel, { context: 'Settings' });

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (suggestions.length > 0) {
        // Tab: accept selected suggestion and continue (for drilling into subdirs)
        // Use e.name (not e.key) so fast-typed "tab", "up", "down" aren't treated as keys.
        if (e.name === 'tab') {
          e.preventDefault();
          const suggestion = suggestions[selectedSuggestion];
          if (suggestion) {
            applySuggestion(suggestion);
          }
          return;
        }

        if (e.name === 'up' || (e.ctrl && e.name === 'p')) {
          e.preventDefault();
          setSelectedSuggestion(prev => (prev <= 0 ? suggestions.length - 1 : prev - 1));
          return;
        }

        if (e.name === 'down' || (e.ctrl && e.name === 'n')) {
          e.preventDefault();
          setSelectedSuggestion(prev => (prev >= suggestions.length - 1 ? 0 : prev + 1));
          return;
        }
      }
    },
    [suggestions, selectedSuggestion, applySuggestion],
  );

  const handleSelect = useCallback(
    (value: string) => {
      if (!directoryPath) return;

      const selectionValue = value as RememberDirectoryOption;

      switch (selectionValue) {
        case 'yes-session':
          onAddDirectory(directoryPath, false);
          break;
        case 'yes-remember':
          onAddDirectory(directoryPath, true);
          break;
        case 'no':
          onCancel();
          break;
      }
    },
    [directoryPath, onAddDirectory, onCancel],
  );

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title="Add directory to workspace"
        onCancel={onCancel}
        color="permission"
        isCancelActive={false}
        inputGuide={
          directoryPath ? undefined : (
            <Byline>
              <KeyboardShortcutHint shortcut="Tab" action="complete" />
              <KeyboardShortcutHint shortcut="Enter" action="add" />
              <ConfigurableShortcutHint action="confirm:no" context="Settings" fallback="Esc" description="go back" />
            </Byline>
          )
        }
      >
        {directoryPath ? (
          <Box flexDirection="column" gap={1}>
            <DirectoryDisplay path={directoryPath} />
            <Select options={options} onChange={handleSelect} onCancel={() => handleSelect('no')} />
          </Box>
        ) : (
          <Box flexDirection="column" gap={1}>
            <PermissionDescription />
            <DirectoryInput
              value={directoryInput}
              onChange={setDirectoryInput}
              cursorOffset={cursorOffset}
              onChangeCursorOffset={setCursorOffset}
              onSubmit={handleSubmit}
              error={error}
              suggestions={suggestions}
              selectedSuggestion={selectedSuggestion}
            />
          </Box>
        )}
      </Dialog>
    </Box>
  );
}
