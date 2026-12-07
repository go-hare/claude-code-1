import * as React from 'react';
import { useMemo, useState } from 'react';
import {
  Box,
  type KeyboardEvent,
  Link,
  Pane,
  SearchBox,
  Tab,
  Tabs,
  Text,
  useSearchInput,
  useTabHeaderFocus,
  useTerminalFocus,
} from '@anthropic/ink';
import {
  type Command,
  type CommandResultDisplay,
  findCommand,
  getCommandName,
  INTERNAL_ONLY_COMMANDS,
  isCommandEnabled,
} from '../../commands.js';
import { General } from '../../components/HelpV2/General.js';
import { useModalOrTerminalSize } from '../../context/modalContext.js';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js';
import type { LocalJSXCommandCall } from '../../types/command.js';
import { getFeedbackCommandDisabledReason } from '../../utils/feedbackDrafts/gates.js';

const COMMANDS_DOCS_URL = 'https://code.claude.com/docs/en/commands';
const HELP_FEEDBACK_FOOTER_MIN_ROWS = 44;

/**
 * Official 2.1.337 (#131) `chunk-qmm749yr.js@36815` (`H` / `z`): format and live-filter
 * `/help` command lists by `/<name>` or description substring.
 */
export function filterHelpCommands(
  commands: readonly Command[],
  query: string,
): Array<{ name: string; label: string; description: string }> {
  const sorted = [...commands]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(cmd => ({
      name: cmd.name,
      label: `/${cmd.name}`,
      description:
        cmd.type === 'prompt' && cmd.menuDescription != null && cmd.menuDescription !== ''
          ? cmd.menuDescription
          : cmd.description,
    }));
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return sorted;
  return sorted.filter(
    item => item.label.toLowerCase().includes(trimmed) || item.description.toLowerCase().includes(trimmed),
  );
}

function HelpCommandsSearchBody({
  commands,
  emptyMessage,
  maxVisible = 14,
  onOwnsEscChange,
}: {
  commands: readonly Command[];
  emptyMessage?: string;
  maxVisible?: number;
  onOwnsEscChange?: (ownsEsc: boolean) => void;
}): React.ReactNode {
  const { headerFocused, focusHeader } = useTabHeaderFocus();
  const isTerminalFocused = useTerminalFocus();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const { query, cursorOffset, handleKeyDown, handlePaste } = useSearchInput({
    isActive: !headerFocused,
    onExit: () => {},
    backspaceExitsOnEmpty: false,
  });
  const filtered = useMemo(() => filterHelpCommands(commands, query), [commands, query]);
  const ownsEsc = query !== '' && !headerFocused;
  React.useEffect(() => {
    onOwnsEscChange?.(ownsEsc);
    return () => onOwnsEscChange?.(false);
  }, [ownsEsc, onOwnsEscChange]);

  const clampedIndex = Math.min(selectedIndex, Math.max(0, filtered.length - 1));
  const start = Math.max(
    0,
    Math.min(clampedIndex - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)),
  );
  const visible = filtered.slice(start, start + maxVisible);

  const onSearchKeyDown = (event: KeyboardEvent) => {
    if (headerFocused || event.defaultPrevented) return;
    if (event.key === 'down') {
      if (filtered.length > 0) {
        setSelectedIndex(i => Math.min(filtered.length - 1, i + 1));
      }
      event.preventDefault();
      return;
    }
    if (event.key === 'up') {
      if (clampedIndex <= 0) {
        event.preventDefault();
        focusHeader();
        return;
      }
      if (filtered.length > 0) {
        setSelectedIndex(i => Math.max(0, i - 1));
      }
      event.preventDefault();
      return;
    }
    handleKeyDown(event);
  };

  return (
    <Box flexDirection="column" gap={1}>
      <SearchBox
        query={query}
        isFocused={!headerFocused}
        isTerminalFocused={isTerminalFocused}
        cursorOffset={cursorOffset}
        isSearchLineUnpadded
        placeholder="Search commands…"
        autoFocus={!headerFocused}
        onKeyDown={onSearchKeyDown}
        onPaste={handlePaste}
      />
      {filtered.length === 0 ? (
        <Text dimColor>{query ? `No commands match "${query}"` : (emptyMessage ?? 'No commands')}</Text>
      ) : (
        <Box flexDirection="column">
          {visible.map((item, idx) => {
            const focused = !headerFocused && start + idx === clampedIndex;
            return (
              <Box key={item.name} flexDirection="row" gap={2}>
                <Text color={focused ? 'suggestion' : undefined} bold={focused}>
                  {item.label}
                </Text>
                <Text dimColor wrap="truncate-end">
                  {item.description}
                </Text>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

/**
 * Official 2.1.337 (#131) `z` (`chunk-qmm749yr.js@36815`): live searchable
 * command list tab for `/help` using the single-line borderless `SearchBox`.
 */
export function HelpCommandsSearchTab({
  commands,
  emptyMessage,
  maxVisible = 14,
  onOwnsEscChange,
}: {
  commands: readonly Command[];
  emptyMessage?: string;
  maxVisible?: number;
  onOwnsEscChange?: (ownsEsc: boolean) => void;
}): React.ReactNode {
  if (commands.length === 0 && emptyMessage) {
    return (
      <Box flexDirection="column">
        <Text dimColor>{emptyMessage}</Text>
      </Box>
    );
  }

  return (
    <HelpCommandsSearchBody
      commands={commands}
      emptyMessage={emptyMessage}
      maxVisible={maxVisible}
      onOwnsEscChange={onOwnsEscChange}
    />
  );
}

function isDefaultHelpCommand(cmd: Command): boolean {
  return cmd.type !== 'prompt' || cmd.source === 'builtin' || cmd.source === 'bundled';
}

function HelpDialogWithLiveSearch({
  commands,
  onClose,
}: {
  commands: Command[];
  onClose: (result?: string, options?: { display?: CommandResultDisplay }) => void;
}): React.ReactNode {
  const terminalSize = useTerminalSize();
  const { rows } = useModalOrTerminalSize(terminalSize);
  const [searchOwnsEsc, setSearchOwnsEsc] = useState(false);

  const close = () => onClose('Help dialog dismissed', { display: 'system' });
  useKeybinding('help:dismiss', close, { context: 'Help', isActive: !searchOwnsEsc });
  const exitState = useExitOnCtrlCDWithKeybindings(close);
  const dismissShortcut = useShortcutDisplay('help:dismiss', 'Help', 'esc');
  const showFeedbackFooter =
    terminalSize.rows >= HELP_FEEDBACK_FOOTER_MIN_ROWS && getFeedbackCommandDisabledReason() === null;
  const footerMarginTop = rows < 24 ? 0 : 1;
  const maxVisible = Math.max(6, rows - 12);

  let builtinCommands = commands.filter(cmd => isDefaultHelpCommand(cmd) && !cmd.isHidden);
  let antOnlyCommands: Command[] = [];
  if (process.env.USER_TYPE === 'ant') {
    const internalOnlyNames = new Set(INTERNAL_ONLY_COMMANDS.map(_ => _.name));
    builtinCommands = builtinCommands.filter(cmd => !internalOnlyNames.has(cmd.name));
    antOnlyCommands = commands.filter(cmd => internalOnlyNames.has(cmd.name) && !cmd.isHidden);
  }
  const customCommands = commands.filter(cmd => !isDefaultHelpCommand(cmd) && !cmd.isHidden);

  const tabs = [
    <Tab key="general" id="general" title="General">
      <General />
    </Tab>,
    <Tab key="commands" id="commands" title="Commands">
      <HelpCommandsSearchTab commands={builtinCommands} maxVisible={maxVisible} onOwnsEscChange={setSearchOwnsEsc} />
    </Tab>,
    <Tab key="custom" id="custom" title="Custom commands">
      <HelpCommandsSearchTab
        commands={customCommands}
        emptyMessage="No custom commands yet"
        maxVisible={maxVisible}
        onOwnsEscChange={setSearchOwnsEsc}
      />
    </Tab>,
  ];
  if (process.env.USER_TYPE === 'ant' && antOnlyCommands.length > 0) {
    tabs.push(
      <Tab key="ant-only" id="ant-only" title="[ant-only]">
        <HelpCommandsSearchTab commands={antOnlyCommands} maxVisible={maxVisible} onOwnsEscChange={setSearchOwnsEsc} />
      </Tab>,
    );
  }

  return (
    <Box flexDirection="column">
      <Pane color="professionalBlue">
        <Tabs title="Help" color="professionalBlue" defaultTab="general" navFromContent>
          {tabs}
        </Tabs>
        <Box marginTop={footerMarginTop} flexShrink={0}>
          <Text>
            For more help: <Link url="https://code.claude.com/docs/en/overview" />
          </Text>
        </Box>
        {showFeedbackFooter && (
          <Box marginTop={1} flexShrink={0}>
            <Text dimColor>Something else? Use /feedback to report bugs or request features.</Text>
          </Box>
        )}
        <Box marginTop={footerMarginTop} flexShrink={0}>
          <Text dimColor>
            {exitState.pending ? (
              <>Press {exitState.keyName} again to close</>
            ) : (
              <Text italic>{dismissShortcut} to cancel</Text>
            )}
          </Text>
        </Box>
      </Pane>
    </Box>
  );
}

/**
 * Official 2.1.326 #130 (`Qe` / `commandUsage`): format concise single-command
 * usage output for `/help <command>` and `/<command> --help`.
 */
export function formatCommandUsage(command: Command): string {
  const name = getCommandName(command);
  const aliases = command.aliases?.map(alias => `/${alias}`).join(', ');
  const description =
    command.type === 'prompt' && command.menuDescription != null && command.menuDescription !== ''
      ? command.menuDescription
      : command.description;
  const isBuiltin = command.type !== 'prompt' || command.source === 'builtin' || command.source === 'bundled';
  return [
    `/${name} ${command.argumentHint ?? ''}`,
    description,
    aliases ? `Also: ${aliases}` : '',
    isBuiltin ? `Docs: ${COMMANDS_DOCS_URL}` : '',
  ]
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

export const call: LocalJSXCommandCall = async (onDone, { options: { commands } }, args) => {
  // Official 2.1.326 #130: `/help <command>` prints usage directly without opening the modal.
  const target = (args ?? '').trim().replace(/^\//, '');
  if (target) {
    const matched = findCommand(target, commands);
    if (matched && isCommandEnabled(matched)) {
      onDone(formatCommandUsage(matched), { display: 'displayOnly' });
      return null;
    }
  }

  // Official 2.1.307 (#1088): use menuDescription in /help when present so bundled
  // skills show their short menu description rather than the long model-facing one.
  const helpCommands = commands.map(cmd =>
    cmd.type === 'prompt' && cmd.menuDescription != null && cmd.menuDescription !== ''
      ? { ...cmd, description: cmd.menuDescription }
      : cmd,
  );
  return <HelpDialogWithLiveSearch commands={helpCommands} onClose={onDone} />;
};
