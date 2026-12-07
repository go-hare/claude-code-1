import chalk from 'chalk';
import { randomBytes } from 'crypto';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'fs/promises';
import { homedir, platform } from 'os';
import { dirname, join } from 'path';
import * as React from 'react';
import type { ThemeName } from 'src/utils/theme.js';
import { pathToFileURL } from 'url';
import { Box, Byline, color, Dialog, KeyboardShortcutHint, supportsHyperlinks, Text } from '@anthropic/ink';
import { Select } from '../../components/CustomSelect/index.js';
import { maybeMarkProjectOnboardingComplete } from '../../projectOnboardingState.js';
import type { ToolUseContext } from '../../Tool.js';
import type { LocalJSXCommandContext, LocalJSXCommandOnDone } from '../../types/command.js';
import {
  backupTerminalPreferences,
  checkAndRestoreTerminalBackup,
  getTerminalPlistPath,
  markTerminalSetupComplete,
} from '../../utils/appleTerminalBackup.js';
import { setupShellCompletion } from '../../utils/completionCache.js';
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js';
import { env } from '../../utils/env.js';
import { isENOENT, isFsInaccessible } from '../../utils/errors.js';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser/lib/esm/main.js';
import type { ParseError } from 'jsonc-parser/lib/esm/main.js';
import { execFileNoThrow } from '../../utils/execFileNoThrow.js';
import { addItemToJSONCArray, safeParseJSONC } from '../../utils/json.js';
import { logError } from '../../utils/log.js';
import { getPlatform } from '../../utils/platform.js';
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js';
import { markBackslashReturnUsed, shouldOfferTerminalSetup } from '../../utils/terminalSetupCheck.js';

export { markBackslashReturnUsed, shouldOfferTerminalSetup };

const EOL = '\n';

// Terminals that natively support CSI u / Kitty keyboard protocol
const NATIVE_CSIU_TERMINALS: Record<string, string> = {
  ghostty: 'Ghostty',
  kitty: 'Kitty',
  'iTerm.app': 'iTerm2',
  WezTerm: 'WezTerm',
  WarpTerminal: 'Warp',
  'windows-terminal-1.25': 'Windows Terminal 1.25 or later',
};

/**
 * Official 2.1.326 #187: tmux settings needed for Shift+Enter to pass through.
 */
export function formatTmuxExtkeysNote(envVars: NodeJS.ProcessEnv = process.env): string | null {
  if (envVars.TERM_PROGRAM !== 'tmux' && !envVars.TMUX) {
    return null;
  }
  return `Inside tmux, Shift+Enter also needs these lines in ~/.tmux.conf:
  ${chalk.bold('set -s extended-keys on')}
  ${chalk.bold("set -as terminal-features 'xterm*:extkeys'")}
Then run ${chalk.bold('tmux source-file ~/.tmux.conf')}, detach and reattach, and restart Claude Code.`;
}

/**
 * Official 2.1.326 #187: detect Windows Terminal before 1.25, where Shift+Enter
 * sends the prompt instead of inserting a newline.
 */
export function isWindowsTerminalBefore125(
  envVars: NodeJS.ProcessEnv = process.env,
  terminal: string | null = env.terminal,
): boolean {
  const isWT = Boolean(envVars.WT_SESSION) || terminal === 'windows-terminal';
  if (!isWT) return false;
  const ver = envVars.WT_VERSION ?? envVars.TERM_PROGRAM_VERSION;
  if (!ver) return true;
  const match = /^(\d+)\.(\d+)/.exec(ver);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < 1 || (major === 1 && minor < 25);
}

export const WINDOWS_TERMINAL_PRE_125_NOTICE = `Shift+Enter needs Windows Terminal 1.25 or later, and this looks like an older version.

To add a newline here, press Ctrl+J, or type a backslash and press Enter. For Shift+Enter, update Windows Terminal, or install Windows Terminal Preview if no update reaches 1.25.`;

/**
 * Official 2.1.326 #288: list every file/setting change `/terminal-setup` will
 * make before modifying the user's terminal configuration.
 */
export function describePlannedTerminalSetupChanges(terminal: string | null): string[] {
  const home = homedir();
  const os = platform();
  const vscodeUserPath = (editorDir: string) =>
    join(
      home,
      os === 'win32'
        ? join('AppData', 'Roaming', editorDir, 'User', 'keybindings.json')
        : os === 'darwin'
          ? join('Library', 'Application Support', editorDir, 'User', 'keybindings.json')
          : join('.config', editorDir, 'User', 'keybindings.json'),
    );

  switch (terminal) {
    case 'Apple_Terminal':
      return [
        `Back up ${getTerminalPlistPath()}`,
        'Enable "Use Option as Meta key" in your default macOS Terminal profile',
        'Disable audible bell (Visual Bell) in the active macOS Terminal profile',
        'Record terminal setup completion in ~/.claude.json',
      ];
    case 'vscode':
      return [
        `Add Shift+Enter keybinding (workbench.action.terminal.sendSequence "\\u001b\\r") to ${vscodeUserPath('Code')}`,
        'Record Shift+Enter keybinding installation in ~/.claude.json',
      ];
    case 'cursor':
      return [
        `Add Shift+Enter keybinding (workbench.action.terminal.sendSequence "\\u001b\\r") to ${vscodeUserPath('Cursor')}`,
        'Record Shift+Enter keybinding installation in ~/.claude.json',
      ];
    case 'windsurf':
      return [
        `Add Shift+Enter keybinding (workbench.action.terminal.sendSequence "\\u001b\\r") to ${vscodeUserPath('Windsurf')}`,
        'Record Shift+Enter keybinding installation in ~/.claude.json',
      ];
    case 'alacritty':
      return [
        `Add Shift+Enter keyboard binding to ${join(home, '.config', 'alacritty', 'alacritty.toml')}`,
        'Record Shift+Enter keybinding installation in ~/.claude.json',
      ];
    case 'zed':
      return [
        `Add Shift+Enter binding to ${join(home, '.config', 'zed', 'keymap.json')}`,
        'Record Shift+Enter keybinding installation in ~/.claude.json',
      ];
    default:
      return [];
  }
}

function TerminalSetupConfirmDialog({
  changes,
  theme,
  onDone,
}: {
  changes: string[];
  theme: ThemeName;
  onDone: LocalJSXCommandOnDone;
}): React.ReactNode {
  const [applying, setApplying] = React.useState(false);

  const handleSelect = async (value: string) => {
    if (value !== 'apply') {
      onDone('Terminal setup cancelled. No changes were made.');
      return;
    }
    setApplying(true);
    try {
      const result = await setupTerminal(theme);
      onDone(result);
    } catch (err) {
      logError(err);
      onDone(`Terminal setup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <Dialog
      title="Terminal setup"
      subtitle="Review every change before applying"
      onCancel={() => onDone('Terminal setup cancelled. No changes were made.')}
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="confirm" />
            <KeyboardShortcutHint shortcut="Esc" action="cancel" />
          </Byline>
        )
      }
    >
      <Box flexDirection="column" gap={1}>
        <Text>Terminal setup will make the following changes:</Text>
        <Box flexDirection="column" paddingLeft={1}>
          {changes.map((change, idx) => (
            <Text key={idx}>• {change}</Text>
          ))}
        </Box>
        {applying ? (
          <Text dimColor>Applying terminal setup…</Text>
        ) : (
          <Select
            options={[
              { label: 'Apply these changes', value: 'apply' },
              { label: 'Cancel', value: 'cancel' },
            ]}
            onChange={value => {
              void handleSelect(value);
            }}
            onCancel={() => onDone('Terminal setup cancelled. No changes were made.')}
          />
        )}
      </Box>
    </Dialog>
  );
}

/**
 * Detect if we're running in a remote VS Code, Cursor, Windsurf, or Devin Desktop session.
 * Official 2.1.327 (#528, SEA `Ocn`): in remote sessions keybindings cannot be
 * changed on the local host, so first-run onboarding skips terminal setup.
 */
export function isVSCodeRemoteSSH(envVars: NodeJS.ProcessEnv = process.env): boolean {
  const askpassMain = envVars.VSCODE_GIT_ASKPASS_MAIN ?? '';
  const path = envVars.PATH ?? '';

  // Check both env vars - VSCODE_GIT_ASKPASS_MAIN is more reliable when git extension
  // is active, and PATH is a fallback. Omit path separator for Windows compatibility.
  return (
    askpassMain.includes('.vscode-server') ||
    askpassMain.includes('.cursor-server') ||
    askpassMain.includes('.windsurf-server') ||
    askpassMain.includes('.devin-server') ||
    path.includes('.vscode-server') ||
    path.includes('.cursor-server') ||
    path.includes('.windsurf-server') ||
    path.includes('.devin-server')
  );
}

export function getNativeCSIuTerminalDisplayName(): string | null {
  if (!env.terminal || !(env.terminal in NATIVE_CSIU_TERMINALS)) {
    return null;
  }
  return NATIVE_CSIU_TERMINALS[env.terminal] ?? null;
}

/**
 * Format a file path as a clickable hyperlink.
 *
 * Paths containing spaces (e.g., "Application Support") are not clickable
 * in most terminals - they get split at the space. OSC 8 hyperlinks solve
 * this by embedding a file:// URL that the terminal can open on click,
 * while displaying the clean path to the user.
 *
 * Unlike createHyperlink(), this doesn't apply any color styling so the
 * path inherits the parent's styling (e.g., chalk.dim).
 */
function formatPathLink(filePath: string): string {
  if (!supportsHyperlinks()) {
    return filePath;
  }
  const fileUrl = pathToFileURL(filePath).href;
  // OSC 8 hyperlink: \e]8;;URL\a TEXT \e]8;;\a
  return `\x1b]8;;${fileUrl}\x07${filePath}\x1b]8;;\x07`;
}

export async function setupTerminal(theme: ThemeName): Promise<string> {
  let result = '';

  switch (env.terminal) {
    case 'Apple_Terminal':
      result = await enableOptionAsMetaForTerminal(theme);
      break;
    case 'vscode':
      result = await installBindingsForVSCodeTerminal('VSCode', theme);
      break;
    case 'cursor':
      result = await installBindingsForVSCodeTerminal('Cursor', theme);
      break;
    case 'windsurf':
      result = await installBindingsForVSCodeTerminal('Windsurf', theme);
      break;
    case 'alacritty':
      result = await installBindingsForAlacritty(theme);
      break;
    case 'zed':
      result = await installBindingsForZed(theme);
      break;
    case null:
      break;
  }

  saveGlobalConfig(current => {
    if (['vscode', 'cursor', 'windsurf', 'alacritty', 'zed'].includes(env.terminal ?? '')) {
      if (current.shiftEnterKeyBindingInstalled === true) return current;
      return { ...current, shiftEnterKeyBindingInstalled: true };
    } else if (env.terminal === 'Apple_Terminal') {
      if (current.optionAsMetaKeyInstalled === true) return current;
      return { ...current, optionAsMetaKeyInstalled: true };
    }
    return current;
  });

  maybeMarkProjectOnboardingComplete();

  // Install shell completions (ant-only, since the completion command is ant-only)
  if (process.env.USER_TYPE === 'ant') {
    result += await setupShellCompletion(theme);
  }

  return result;
}

export function isShiftEnterKeyBindingInstalled(): boolean {
  return getGlobalConfig().shiftEnterKeyBindingInstalled === true;
}

export function hasUsedBackslashReturn(): boolean {
  return getGlobalConfig().hasUsedBackslashReturn === true;
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  _args: string,
): Promise<React.ReactNode> {
  const tmuxNote = formatTmuxExtkeysNote();
  const nativeFollowup = tmuxNote ?? 'No configuration needed. Just use Shift+Enter to add newlines.';

  // Official 2.1.326 #187: do not promise Shift+Enter on Windows Terminal < 1.25.
  if (isWindowsTerminalBefore125()) {
    onDone(WINDOWS_TERMINAL_PRE_125_NOTICE);
    return null;
  }

  if (env.terminal && env.terminal in NATIVE_CSIU_TERMINALS) {
    const message = `Shift+Enter is natively supported in ${NATIVE_CSIU_TERMINALS[env.terminal]}.

${nativeFollowup}`;
    onDone(message);
    return null;
  }

  // Check if terminal is supported
  if (!shouldOfferTerminalSetup()) {
    const terminalName = env.terminal || 'your current terminal';
    const currentPlatform = getPlatform();

    // Build platform-specific terminal suggestions
    let platformTerminals = '';
    if (currentPlatform === 'macos') {
      platformTerminals = '   • macOS: Apple Terminal\n';
    } else if (currentPlatform === 'windows') {
      platformTerminals = '   • Windows: Windows Terminal 1.25 or later\n';
    }
    // For Linux and other platforms, we don't show native terminal options
    // since they're not currently supported

    const tmuxSection = tmuxNote ? `\n\n${tmuxNote}` : '';
    const message = `Terminal setup can't run from ${terminalName}.

This command sets up Shift+Enter for multi-line prompts.
${chalk.dim('You can already use backslash (\\\\) + return to add newlines.')}

To set up the shortcut (optional):
1. Exit tmux/screen temporarily
2. Run /terminal-setup directly in one of these terminals:
${platformTerminals}   • IDE: VSCode, Cursor, Windsurf, Zed
   • Other: Alacritty
3. Return to tmux/screen - settings will persist

${chalk.dim('iTerm2, WezTerm, Ghostty, Kitty, Warp, and Windows Terminal 1.25 or later support Shift+Enter natively.')}${tmuxSection}`;
    onDone(message);
    return null;
  }

  // Official 2.1.326 #288: list every planned change before making it.
  const plannedChanges = describePlannedTerminalSetupChanges(env.terminal);
  if (plannedChanges.length > 0 && !isVSCodeRemoteSSH()) {
    return <TerminalSetupConfirmDialog changes={plannedChanges} theme={context.options.theme} onDone={onDone} />;
  }

  const result = await setupTerminal(context.options.theme);
  onDone(result);
  return null;
}

type VSCodeKeybinding = {
  key: string;
  command: string;
  args: { text: string };
  when: string;
};

/**
 * Official 2.1.335 (#31) `chunk-vsrs4wsk.js` (`Yr` / `Yqi`): parse VS Code /
 * Cursor / Windsurf `settings.json` with JSONC `allowTrailingComma: true` and
 * update `terminal.integrated.mouseWheelScrollSensitivity` without failing on
 * trailing commas or comments.
 */
export const VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY = 'terminal.integrated.mouseWheelScrollSensitivity';
export const VSCODE_RECOMMENDED_SCROLL_SENSITIVITY = 3;

export function parseVSCodeSettingsJsonc(content: string): Record<string, unknown> | null {
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isPlainObject(parsed)) {
    return null;
  }
  return parsed;
}

export function updateVSCodeScrollSensitivityJsonc(
  content: string,
  sensitivity: number = VSCODE_RECOMMENDED_SCROLL_SENSITIVITY,
): { updated: string; previous: number | null } | { error: string } {
  const trimmed = content.trim();
  const baseText = trimmed === '' ? '{}' : content;
  const parsed = parseVSCodeSettingsJsonc(baseText);
  if (parsed === null) {
    return { error: 'Could not parse VS Code settings.json as valid JSON/JSONC.' };
  }
  const prevRaw = parsed[VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY];
  const previous = typeof prevRaw === 'number' ? prevRaw : null;
  const edits = modify(baseText, [VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY], sensitivity, {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
  });
  const updated = edits.length > 0 ? applyEdits(baseText, edits) : baseText;
  const verify = parseVSCodeSettingsJsonc(updated);
  if (verify === null || verify[VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY] !== sensitivity) {
    return { error: 'Failed to update VS Code settings.json safely.' };
  }
  return { updated, previous };
}

async function updateVSCodeScrollSensitivitySetting(
  userDirPath: string,
  editor: 'VSCode' | 'Cursor' | 'Windsurf',
  theme: ThemeName,
): Promise<string> {
  const settingsPath = join(userDirPath, 'settings.json');
  const manualHint = chalk.dim(
    `For smoother scrolling, set "${VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY}": ${VSCODE_RECOMMENDED_SCROLL_SENSITIVITY} in ${editor} settings.`,
  );
  try {
    let content = '{}';
    let exists = false;
    try {
      content = await readFile(settingsPath, { encoding: 'utf-8' });
      exists = true;
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e;
    }
    const parsed = parseVSCodeSettingsJsonc(content.trim() === '' ? '{}' : content);
    if (parsed === null) {
      return `${color('warning', theme)(`${editor} settings.json isn't a JSON object; not modifying it.`)}${EOL}${manualHint}${EOL}`;
    }
    if (VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY in parsed) {
      return `${color('success', theme)(`${editor} ${VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY} already set; leaving as-is`)}${EOL}${chalk.dim(`See ${formatPathLink(settingsPath)}`)}${EOL}`;
    }
    const result = updateVSCodeScrollSensitivityJsonc(content, VSCODE_RECOMMENDED_SCROLL_SENSITIVITY);
    if ('error' in result) {
      return `${color('warning', theme)(result.error)}${EOL}${manualHint}${EOL}`;
    }
    if (exists) {
      const backupPath = `${settingsPath}.${randomBytes(4).toString('hex')}.bak`;
      await copyFile(settingsPath, backupPath);
    }
    await writeFile(settingsPath, result.updated, { encoding: 'utf-8' });
    return `${color('success', theme)(`Updated ${editor} ${VSCODE_MOUSE_WHEEL_SCROLL_SENSITIVITY_KEY} to ${VSCODE_RECOMMENDED_SCROLL_SENSITIVITY}`)}${EOL}${chalk.dim(`See ${formatPathLink(settingsPath)}`)}${EOL}`;
  } catch (error) {
    logError(error);
    return `${color('warning', theme)(`Could not update ${editor} settings.json.`)}${EOL}${manualHint}${EOL}`;
  }
}

async function installBindingsForVSCodeTerminal(
  editor: 'VSCode' | 'Cursor' | 'Windsurf' = 'VSCode',
  theme: ThemeName,
): Promise<string> {
  // Check if we're running in a VSCode Remote SSH session
  // In this case, keybindings need to be installed on the LOCAL machine
  if (isVSCodeRemoteSSH()) {
    return `${color(
      'warning',
      theme,
    )(
      `Cannot install keybindings from a remote ${editor} session.`,
    )}${EOL}${EOL}${editor} keybindings must be installed on your local machine, not the remote server.${EOL}${EOL}To install the Shift+Enter keybinding:${EOL}1. Open ${editor} on your local machine (not connected to remote)${EOL}2. Open the Command Palette (Cmd/Ctrl+Shift+P) → "Preferences: Open Keyboard Shortcuts (JSON)"${EOL}3. Add this keybinding (the file must be a JSON array):${EOL}${EOL}${chalk.dim(`[
  {
    "key": "shift+enter",
    "command": "workbench.action.terminal.sendSequence",
    "args": { "text": "\\u001b\\r" },
    "when": "terminalFocus"
  }
]`)}${EOL}`;
  }

  const editorDir = editor === 'VSCode' ? 'Code' : editor;
  const userDirPath = join(
    homedir(),
    platform() === 'win32'
      ? join('AppData', 'Roaming', editorDir, 'User')
      : platform() === 'darwin'
        ? join('Library', 'Application Support', editorDir, 'User')
        : join('.config', editorDir, 'User'),
  );
  const keybindingsPath = join(userDirPath, 'keybindings.json');

  try {
    // Ensure user directory exists (idempotent with recursive)
    await mkdir(userDirPath, { recursive: true });

    // Read existing keybindings file, or default to empty array if it doesn't exist
    let content = '[]';
    let keybindings: VSCodeKeybinding[] = [];
    let fileExists = false;
    try {
      content = await readFile(keybindingsPath, { encoding: 'utf-8' });
      fileExists = true;
      keybindings = (safeParseJSONC(content) as VSCodeKeybinding[]) ?? [];
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e;
    }

    // Backup the existing file before modifying it
    if (fileExists) {
      const randomSha = randomBytes(4).toString('hex');
      const backupPath = `${keybindingsPath}.${randomSha}.bak`;
      try {
        await copyFile(keybindingsPath, backupPath);
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          `Error backing up existing ${editor} terminal keybindings. Bailing out.`,
        )}${EOL}${chalk.dim(`See ${formatPathLink(keybindingsPath)}`)}${EOL}${chalk.dim(`Backup path: ${formatPathLink(backupPath)}`)}${EOL}`;
      }
    }

    // Check if keybinding already exists
    const existingBinding = keybindings.find(
      binding =>
        binding.key === 'shift+enter' &&
        binding.command === 'workbench.action.terminal.sendSequence' &&
        binding.when === 'terminalFocus',
    );
    if (existingBinding) {
      const scrollMsg = await updateVSCodeScrollSensitivitySetting(userDirPath, editor, theme);
      return `${color(
        'warning',
        theme,
      )(
        `Found existing ${editor} terminal Shift+Enter key binding. Remove it to continue.`,
      )}${EOL}${chalk.dim(`See ${formatPathLink(keybindingsPath)}`)}${EOL}${scrollMsg}`;
    }

    // Create the new keybinding
    const newKeybinding: VSCodeKeybinding = {
      key: 'shift+enter',
      command: 'workbench.action.terminal.sendSequence',
      args: { text: '\u001b\r' },
      when: 'terminalFocus',
    };

    // Modify the content by adding the new keybinding while preserving comments and formatting
    const updatedContent = addItemToJSONCArray(content, newKeybinding);

    // Write the updated content back to the file
    await writeFile(keybindingsPath, updatedContent, { encoding: 'utf-8' });

    const scrollMsg = await updateVSCodeScrollSensitivitySetting(userDirPath, editor, theme);

    return `${color(
      'success',
      theme,
    )(
      `Installed ${editor} terminal Shift+Enter key binding`,
    )}${EOL}${chalk.dim(`See ${formatPathLink(keybindingsPath)}`)}${EOL}${scrollMsg}`;
  } catch (error) {
    logError(error);
    throw new Error(`Failed to install ${editor} terminal Shift+Enter key binding`);
  }
}

async function enableOptionAsMetaForProfile(profileName: string): Promise<boolean> {
  // First try to add the property (in case it doesn't exist)
  // Quote the profile name to handle names with spaces (e.g., "Man Page", "Red Sands")
  const { code: addCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
    '-c',
    `Add :'Window Settings':'${profileName}':useOptionAsMetaKey bool true`,
    getTerminalPlistPath(),
  ]);

  // If adding fails (likely because it already exists), try setting it instead
  if (addCode !== 0) {
    const { code: setCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
      '-c',
      `Set :'Window Settings':'${profileName}':useOptionAsMetaKey true`,
      getTerminalPlistPath(),
    ]);

    if (setCode !== 0) {
      logError(new Error(`Failed to enable Option as Meta key for Terminal.app profile: ${profileName}`));
      return false;
    }
  }

  return true;
}

async function disableAudioBellForProfile(profileName: string): Promise<boolean> {
  // First try to add the property (in case it doesn't exist)
  // Quote the profile name to handle names with spaces (e.g., "Man Page", "Red Sands")
  const { code: addCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
    '-c',
    `Add :'Window Settings':'${profileName}':Bell bool false`,
    getTerminalPlistPath(),
  ]);

  // If adding fails (likely because it already exists), try setting it instead
  if (addCode !== 0) {
    const { code: setCode } = await execFileNoThrow('/usr/libexec/PlistBuddy', [
      '-c',
      `Set :'Window Settings':'${profileName}':Bell false`,
      getTerminalPlistPath(),
    ]);

    if (setCode !== 0) {
      logError(new Error(`Failed to disable audio bell for Terminal.app profile: ${profileName}`));
      return false;
    }
  }

  return true;
}

// Enable Option as Meta key for Terminal.app
async function enableOptionAsMetaForTerminal(theme: ThemeName): Promise<string> {
  try {
    // Create a backup of the current plist file
    const backupPath = await backupTerminalPreferences();
    if (!backupPath) {
      throw new Error('Failed to create backup of Terminal.app preferences, bailing out');
    }

    // Read the current default profile from the plist
    const { stdout: defaultProfile, code: readCode } = await execFileNoThrow('defaults', [
      'read',
      'com.apple.Terminal',
      'Default Window Settings',
    ]);

    if (readCode !== 0 || !defaultProfile.trim()) {
      throw new Error('Failed to read default Terminal.app profile');
    }

    const { stdout: startupProfile, code: startupCode } = await execFileNoThrow('defaults', [
      'read',
      'com.apple.Terminal',
      'Startup Window Settings',
    ]);
    if (startupCode !== 0 || !startupProfile.trim()) {
      throw new Error('Failed to read startup Terminal.app profile');
    }

    let wasAnyProfileUpdated = false;

    const defaultProfileName = defaultProfile.trim();
    const optionAsMetaEnabled = await enableOptionAsMetaForProfile(defaultProfileName);
    const audioBellDisabled = await disableAudioBellForProfile(defaultProfileName);

    if (optionAsMetaEnabled || audioBellDisabled) {
      wasAnyProfileUpdated = true;
    }

    const startupProfileName = startupProfile.trim();

    // Only proceed if the startup profile is different from the default profile
    if (startupProfileName !== defaultProfileName) {
      const startupOptionAsMetaEnabled = await enableOptionAsMetaForProfile(startupProfileName);
      const startupAudioBellDisabled = await disableAudioBellForProfile(startupProfileName);

      if (startupOptionAsMetaEnabled || startupAudioBellDisabled) {
        wasAnyProfileUpdated = true;
      }
    }

    if (!wasAnyProfileUpdated) {
      throw new Error('Failed to enable Option as Meta key or disable audio bell for any Terminal.app profile');
    }

    // Flush the preferences cache
    await execFileNoThrow('killall', ['cfprefsd']);

    markTerminalSetupComplete();

    return `${color(
      'success',
      theme,
    )(
      `Configured Terminal.app settings:`,
    )}${EOL}${color('success', theme)('- Enabled "Use Option as Meta key"')}${EOL}${color('success', theme)('- Switched to visual bell')}${EOL}${chalk.dim('Option+Enter will now enter a newline.')}${EOL}${chalk.dim('You must restart Terminal.app for changes to take effect.', theme)}${EOL}`;
  } catch (error) {
    logError(error);

    // Attempt to restore from backup
    const restoreResult = await checkAndRestoreTerminalBackup();

    const errorMessage = 'Failed to enable Option as Meta key for Terminal.app.';
    if (restoreResult.status === 'restored') {
      throw new Error(`${errorMessage} Your settings have been restored from backup.`);
    } else if (restoreResult.status === 'failed') {
      throw new Error(
        `${errorMessage} Restoring from backup failed, try manually with: defaults import com.apple.Terminal ${restoreResult.backupPath}`,
      );
    } else {
      throw new Error(`${errorMessage} No backup was available to restore from.`);
    }
  }
}

async function installBindingsForAlacritty(theme: ThemeName): Promise<string> {
  const ALACRITTY_KEYBINDING = `[[keyboard.bindings]]
key = "Return"
mods = "Shift"
chars = "\\u001B\\r"`;

  // Get Alacritty config file paths in order of preference
  const configPaths: string[] = [];

  // XDG config path (Linux and macOS)
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  if (xdgConfigHome) {
    configPaths.push(join(xdgConfigHome, 'alacritty', 'alacritty.toml'));
  } else {
    configPaths.push(join(homedir(), '.config', 'alacritty', 'alacritty.toml'));
  }

  // Windows-specific path
  if (platform() === 'win32') {
    const appData = process.env.APPDATA;
    if (appData) {
      configPaths.push(join(appData, 'alacritty', 'alacritty.toml'));
    }
  }

  // Find existing config file by attempting to read it, or use first preferred path
  let configPath: string | null = null;
  let configContent = '';
  let configExists = false;

  for (const path of configPaths) {
    try {
      configContent = await readFile(path, { encoding: 'utf-8' });
      configPath = path;
      configExists = true;
      break;
    } catch (e: unknown) {
      if (!isFsInaccessible(e)) throw e;
      // File missing or inaccessible — try next config path
    }
  }

  // If no config exists, use the first path (XDG/default location)
  if (!configPath) {
    configPath = configPaths[0] ?? null;
  }

  if (!configPath) {
    throw new Error('No valid config path found for Alacritty');
  }

  try {
    if (configExists) {
      // Check if keybinding already exists (look for Shift+Return binding)
      if (configContent.includes('mods = "Shift"') && configContent.includes('key = "Return"')) {
        return `${color(
          'warning',
          theme,
        )(
          'Found existing Alacritty Shift+Enter key binding. Remove it to continue.',
        )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}`;
      }

      // Create backup
      const randomSha = randomBytes(4).toString('hex');
      const backupPath = `${configPath}.${randomSha}.bak`;
      try {
        await copyFile(configPath, backupPath);
      } catch {
        return `${color(
          'warning',
          theme,
        )(
          'Error backing up existing Alacritty config. Bailing out.',
        )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}${chalk.dim(`Backup path: ${formatPathLink(backupPath)}`)}${EOL}`;
      }
    } else {
      // Ensure config directory exists (idempotent with recursive)
      await mkdir(dirname(configPath), { recursive: true });
    }

    // Add the keybinding to the config
    let updatedContent = configContent;
    if (configContent && !configContent.endsWith('\n')) {
      updatedContent += '\n';
    }
    updatedContent += '\n' + ALACRITTY_KEYBINDING + '\n';

    // Write the updated config
    await writeFile(configPath, updatedContent, { encoding: 'utf-8' });

    return `${color('success', theme)('Installed Alacritty Shift+Enter key binding')}${EOL}${color(
      'success',
      theme,
    )(
      'You may need to restart Alacritty for changes to take effect',
    )}${EOL}${chalk.dim(`See ${formatPathLink(configPath)}`)}${EOL}`;
  } catch (error) {
    logError(error);
    throw new Error('Failed to install Alacritty Shift+Enter key binding');
  }
}

const ZED_SHIFT_ENTER = ['terminal::SendText', '\x1b\r'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** densable 2.1.247 me */
export function isZedTerminalKeymapContext(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    value.context === 'Terminal' &&
    isPlainObject(value.bindings) &&
    'shift-enter' in value.bindings
  );
}

function zedConfigDir(): string {
  const xdg = platform() === 'linux' ? process.env.XDG_CONFIG_HOME : undefined;
  return xdg ? join(xdg, 'zed') : join(homedir(), '.config', 'zed');
}

/** densable 2.1.247 ut — merge shift-enter without rewriting the keymap. */
export async function installZedShiftEnterKeymap(
  theme: ThemeName,
  zedDir: string,
  keymapPath: string,
): Promise<{ message: string; installed: boolean }> {
  const seePath = chalk.dim(`See ${formatPathLink(keymapPath)}`);
  const manualBlock = chalk.dim(
    `To add the binding yourself, add this block to the keymap array in ${formatPathLink(keymapPath)}:${EOL}{ "context": "Terminal", "bindings": { "shift-enter": ["terminal::SendText", "\\u001b\\r"] } }`,
  );
  const installedMessage = `${color('success', theme)('Installed Zed Shift+Enter key binding')}${EOL}${seePath}${EOL}`;
  const unreadMessage = `${color('warning', theme)("Couldn't read your Zed keymap, so it was left unchanged.")}${EOL}${manualBlock}${EOL}`;
  const notListMessage = `${color('warning', theme)("Your Zed keymap isn't a readable list of keybindings, so it was left unchanged.")}${EOL}${manualBlock}${EOL}`;
  // Official 2.1.328 (#612, SEA `Dn`): leave symlinked keymap.json untouched with manual instructions.
  const symlinkMessage = `${color('warning', theme)('Your Zed keymap is a symbolic link, so it was left unchanged.')}${EOL}${manualBlock}${EOL}${chalk.dim('Then run /terminal-setup again.')}${EOL}`;

  try {
    await mkdir(zedDir, { recursive: true });
    let contents: string | null = null;
    let keymapStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      keymapStat = await lstat(keymapPath);
      contents = await readFile(keymapPath, { encoding: 'utf-8' });
    } catch (error: unknown) {
      if (!isFsInaccessible(error)) throw error;
      if (!isENOENT(error) || keymapStat?.isFile()) {
        return { message: unreadMessage, installed: false };
      }
    }
    if (contents === null || contents.trim() === '') {
      if (keymapStat?.isSymbolicLink()) {
        return { message: symlinkMessage, installed: false };
      }
      await writeFile(
        keymapPath,
        jsonStringify([{ context: 'Terminal', bindings: { 'shift-enter': [...ZED_SHIFT_ENTER] } }], null, 2) + EOL,
        { encoding: 'utf-8' },
      );
      return { message: installedMessage, installed: true };
    }

    const errors: ParseError[] = [];
    const text = contents;
    const parsed = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0 || !Array.isArray(parsed)) {
      return { message: notListMessage, installed: false };
    }
    if (parsed.some(isZedTerminalKeymapContext)) {
      return {
        message: `${color('success', theme)('Zed Shift+Enter key binding already configured')}${EOL}${seePath}${EOL}`,
        installed: true,
      };
    }
    if (keymapStat?.isSymbolicLink()) {
      return { message: symlinkMessage, installed: false };
    }

    const randomSha = randomBytes(4).toString('hex');
    const backupPath = `${keymapPath}.${randomSha}.bak`;
    try {
      await copyFile(keymapPath, backupPath);
    } catch (error: unknown) {
      logError(`Failed to back up Zed keymap: ${error instanceof Error ? error.message : String(error)}`);
      return {
        message: `${color('warning', theme)("Couldn't back up your Zed keymap; not modifying it.")}${EOL}${manualBlock}${EOL}`,
        installed: false,
      };
    }

    const existingTerminal = parsed.findIndex(
      (entry: unknown) => isPlainObject(entry) && entry.context === 'Terminal' && isPlainObject(entry.bindings),
    );
    const formattingOptions = { insertSpaces: true, tabSize: 2 };
    let edited: string | null = null;
    try {
      const edits =
        existingTerminal >= 0
          ? modify(text, [existingTerminal, 'bindings', 'shift-enter'], [...ZED_SHIFT_ENTER], {
              formattingOptions,
            })
          : modify(
              text,
              [parsed.length],
              { context: 'Terminal', bindings: { 'shift-enter': [...ZED_SHIFT_ENTER] } },
              { formattingOptions, isArrayInsertion: true },
            );
      edited = edits.length > 0 ? applyEdits(text, edits) : null;
    } catch (error: unknown) {
      logError(`Failed to edit Zed keymap: ${error instanceof Error ? error.message : String(error)}`);
    }

    const editedErrors: ParseError[] = [];
    const editedParsed = edited === null ? null : parseJsonc(edited, editedErrors, { allowTrailingComma: true });
    if (
      edited === null ||
      editedErrors.length > 0 ||
      !Array.isArray(editedParsed) ||
      !editedParsed.some(isZedTerminalKeymapContext)
    ) {
      return {
        message: `${color('warning', theme)("Couldn't update your Zed keymap, so it was left unchanged.")}${EOL}${manualBlock}${EOL}`,
        installed: false,
      };
    }

    await writeFile(keymapPath, edited, { encoding: 'utf-8' });
    return { message: installedMessage, installed: true };
  } catch (error: unknown) {
    logError(
      `Failed to install Zed Shift+Enter key binding: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new Error('Failed to install Zed Shift+Enter key binding');
  }
}

async function installBindingsForZed(theme: ThemeName): Promise<string> {
  const zedDir = zedConfigDir();
  const result = await installZedShiftEnterKeymap(theme, zedDir, join(zedDir, 'keymap.json'));
  return result.message;
}
