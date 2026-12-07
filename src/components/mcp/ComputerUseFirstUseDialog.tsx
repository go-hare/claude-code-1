/**
 * Official 2.1.335 (#80, `chunk-bsnfnkd1.js@948`, `chunk-ywxfkaxt.js`):
 * First-use confirmation dialog on macOS when turning on computer use in `/mcp`.
 */
import React, { useEffect } from 'react';
import { Box, Dialog, Text } from '@anthropic/ink';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { logEvent } from '../../services/analytics/index.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import type { GlobalConfig } from '../../utils/config/schema.js';
import { Select } from '../CustomSelect/index.js';

export const COMPUTER_USE_FIRST_USE_TITLE = 'Turn on computer use?';

export const COMPUTER_USE_FIRST_USE_WARNINGS = [
  'Claude takes screenshots as it works, even if your device is locked, and saves them with your conversation. Close anything sensitive.',
  'Claude can do anything the apps you allow can do, including changing or deleting files anywhere on your computer. Some actions can’t be undone.',
  'It can make mistakes or be tricked by websites and docs.',
] as const;

export const COMPUTER_USE_SMALL_TERMINAL_MESSAGE =
  'This terminal is too small to show the whole question. Make it larger or the font smaller to turn computer use on.';

export const COMPUTER_USE_FIRST_USE_MIN_ROWS = 16;

export const COMPUTER_USE_DOCS_URL = 'https://code.claude.com/docs/en/computer-use';

export const COMPUTER_USE_TURNED_OFF_MESSAGE =
  'Turned off computer use in all projects. To turn it back on, run /mcp, choose computer-use, then Enable.';

export const COMPUTER_USE_NEEDS_CONSENT_MESSAGE =
  'Computer use still needs your OK. Run /mcp, choose computer-use, then Enable.';

export type ComputerUseFirstUseChoice = 'not_now' | 'turn_off' | 'turn_on' | 'cancelled';

export type ComputerUseConsentConfig = Pick<
  GlobalConfig,
  'computerUseFirstUseAccepted' | 'computerUseChoices' | 'projects' | 'oauthAccount' | 'userID'
>;

function getComputerUseChoiceKey(config: Pick<GlobalConfig, 'oauthAccount' | 'userID'>): string {
  return config.oauthAccount?.accountUuid ?? config.userID ?? 'default';
}

/**
 * Official 2.1.335 (#80, `bxt` / `Ott` in chunk-kmv5s1pf.js):
 * Returns true if the user already accepted computer-use consent OR is
 * grandfathered from prior usage (had `'computer-use'` in any project's
 * `enabledMcpServers` before `computerUseChoices` was recorded).
 */
export function isComputerUseGrandfathered(config: ComputerUseConsentConfig = getGlobalConfig()): boolean {
  if (config.computerUseFirstUseAccepted === true) return true;
  const actorKey = getComputerUseChoiceKey(config);
  const explicitChoice = config.computerUseChoices?.[actorKey];
  if (explicitChoice === 'on') return true;
  if (explicitChoice === 'off' || config.computerUseFirstUseAccepted === false) return false;
  if (Object.keys(config.computerUseChoices ?? {}).length > 0) return false;
  return Object.values(config.projects ?? {}).some(
    project => Array.isArray(project?.enabledMcpServers) && project.enabledMcpServers.includes('computer-use'),
  );
}

export const COMPUTER_USE_FIRST_USE_OPTIONS: ReadonlyArray<{
  value: Exclude<ComputerUseFirstUseChoice, 'cancelled'>;
  label: string;
}> = [
  { value: 'not_now', label: 'Not now' },
  { value: 'turn_off', label: 'Turn off' },
  { value: 'turn_on', label: 'Turn on' },
];

export const COMPUTER_USE_SMALL_TERMINAL_OPTIONS = COMPUTER_USE_FIRST_USE_OPTIONS.filter(
  opt => opt.value !== 'turn_on',
);

export function isTerminalTooSmallForComputerUseDialog(rows: number): boolean {
  return rows > 0 && rows < COMPUTER_USE_FIRST_USE_MIN_ROWS;
}

/**
 * Returns true on macOS when turning on the computer-use MCP server requires
 * showing the first-use consent dialog (unless computer use was already turned
 * on or grandfathered from pre-2.1.335 project `enabledMcpServers`).
 */
export function needsComputerUseFirstUseConsent(
  serverName: string,
  options?: {
    platform?: NodeJS.Platform;
    alreadyAccepted?: boolean;
    config?: ComputerUseConsentConfig;
  },
): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  if (serverName !== 'computer-use') return false;
  if (options?.alreadyAccepted !== undefined) return !options.alreadyAccepted;
  return !isComputerUseGrandfathered(options?.config ?? getGlobalConfig());
}

export function markComputerUseFirstUseAccepted(): void {
  saveGlobalConfig(current => {
    const actorKey = getComputerUseChoiceKey(current);
    return {
      ...current,
      computerUseFirstUseAccepted: true,
      computerUseChoices: {
        ...current.computerUseChoices,
        [actorKey]: 'on',
      },
    };
  });
}

export function markComputerUseFirstUseTurnedOff(): void {
  saveGlobalConfig(current => {
    const actorKey = getComputerUseChoiceKey(current);
    return {
      ...current,
      computerUseFirstUseAccepted: false,
      computerUseChoices: {
        ...current.computerUseChoices,
        [actorKey]: 'off',
      },
    };
  });
}

type Props = {
  onAnswer: (choice: ComputerUseFirstUseChoice) => void;
  terminalRows?: number;
};

export function ComputerUseFirstUseDialog({ onAnswer, terminalRows }: Props): React.ReactNode {
  const terminalSize = useTerminalSize();
  const rows = terminalRows ?? terminalSize.rows;
  const isTooSmall = isTerminalTooSmallForComputerUseDialog(rows);

  useEffect(() => {
    logEvent('tengu_computer_use_first_use_shown', {});
  }, []);

  const options = isTooSmall ? [...COMPUTER_USE_SMALL_TERMINAL_OPTIONS] : [...COMPUTER_USE_FIRST_USE_OPTIONS];

  return (
    <Dialog title={COMPUTER_USE_FIRST_USE_TITLE} onCancel={() => onAnswer('cancelled')}>
      <Box flexDirection="column" gap={1}>
        {isTooSmall ? (
          <Text>{COMPUTER_USE_SMALL_TERMINAL_MESSAGE}</Text>
        ) : (
          <>
            <Text>{COMPUTER_USE_FIRST_USE_WARNINGS[0]}</Text>
            <Text>{COMPUTER_USE_FIRST_USE_WARNINGS[1]}</Text>
            <Box flexDirection="column">
              <Text>{COMPUTER_USE_FIRST_USE_WARNINGS[2]}</Text>
              <Text dimColor>{COMPUTER_USE_DOCS_URL}</Text>
            </Box>
          </>
        )}
        <Select
          options={options}
          defaultValue="not_now"
          onChange={value => {
            if (value === 'turn_on') {
              markComputerUseFirstUseAccepted();
            } else if (value === 'turn_off') {
              markComputerUseFirstUseTurnedOff();
            }
            onAnswer(value as ComputerUseFirstUseChoice);
          }}
          onCancel={() => onAnswer('cancelled')}
        />
      </Box>
    </Dialog>
  );
}
