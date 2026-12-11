import { homedir } from 'os';
import React from 'react';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { setSessionTrustAccepted } from '../../bootstrap/state.js';
import type { Command } from '../../commands.js';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { CLEAR_PROGRAM_STATUS, Box, Link, programStatus, StatusIcon, tD, Text } from '@anthropic/ink';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import { getMcpConfigsByScope } from '../../services/mcp/config.js';
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js';
import { checkHasTrustDialogAccepted, saveCurrentProjectConfig } from '../../utils/config.js';
import { getCwd } from '../../utils/cwd.js';
import { probeProjectGrantsGated } from '../../utils/permissions/projectGrantsGate.js';
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js';
import { MANAGED_SETTINGS_CONSENT_DEFAULTS } from '../../utils/settings/remoteSettingsState.js';
import { getSettingsForSource } from '../../utils/settings/settings.js';
import { gracefulShutdown, gracefulShutdownSync } from '../../utils/gracefulShutdown.js';
import { plural } from '../../utils/stringUtils.js';
import { CONFIRM_SELECT_ARM_MS, ConfirmSelect, ConfirmSelectHint, confirmSelectRefused } from '../ConfirmSelect.js';
import { PermissionDialog } from '../permissions/PermissionDialog.js';
import {
  ACCESSING_CANCEL_LABEL,
  ACCESSING_CAPABILITY,
  ACCESSING_CONFIRM_LABEL,
  ACCESSING_HEADERS_HELPER_PREFIX,
  ACCESSING_HEADERS_HELPER_TRUST_NOTE,
  ACCESSING_QUICK_SAFETY_CHECK,
  ACCESSING_WORKSPACE_TITLE,
} from './trustDialogCopy.js';
import {
  formatEnglishSourceList,
  formatTrustSettingsFilesDisclosure,
  getProjectAddDirsDisclosure,
  getProjectAllowDisclosure,
  getProjectSettingsFiles,
  getApiKeyHelperSources,
  getAwsCommandsSources,
  getBashPermissionSources,
  getDangerousEnvVarsSources,
  getGcpCommandsSources,
  getHooksSources,
  getMarketplaceHelperSources,
  getOtelHeadersHelperSources,
  getRepoHeadersHelperSources,
} from './utils.js';

/** Official 2.1.326 #252: exit message when refusing to trust a folder at startup. */
export const TRUST_DIALOG_DECLINE_EXIT_MESSAGE =
  "Claude Code didn't start because this folder isn't trusted.\nRun claude again and choose Yes, or run it in another folder.";

type Props = {
  onDone(): void;
  commands?: Command[];
};

function getProxyAuthHelperSources(): string[] {
  const sources: string[] = [];
  if (getSettingsForSource('projectSettings')?.proxyAuthHelper) {
    sources.push('.claude/settings.json');
  }
  if (getSettingsForSource('localSettings')?.proxyAuthHelper) {
    sources.push('.claude/settings.local.json');
  }
  return sources;
}

function getAutoMemoryDirectorySources(): string[] {
  const sources: string[] = [];
  if (getSettingsForSource('projectSettings')?.autoMemoryDirectory !== undefined) {
    sources.push('.claude/settings.json');
  }
  if (getSettingsForSource('localSettings')?.autoMemoryDirectory !== undefined) {
    sources.push('.claude/settings.local.json');
  }
  return sources;
}

export function TrustDialog({ onDone, commands }: Props): React.ReactNode {
  const { servers: projectServers } = getMcpConfigsByScope('project');

  // In all cases, we generally check only the project-level and
  // project-local-level settings, which we assume that users do not configure
  // directly compared to user-level settings.

  // Check for MCPs
  const hasMcpServers = Object.keys(projectServers).length > 0;
  // Check for hooks
  const hooksSettingSources = getHooksSources();
  const hasHooks = hooksSettingSources.length > 0;
  // Check whether code execution is allowed in permissions and slash commands
  const bashSettingSources = getBashPermissionSources();
  // Check for apiKeyHelper which executes arbitrary commands
  const apiKeyHelperSources = getApiKeyHelperSources();
  const hasApiKeyHelper = apiKeyHelperSources.length > 0;
  // Check for AWS commands which execute arbitrary commands
  const awsCommandsSources = getAwsCommandsSources();
  const hasAwsCommands = awsCommandsSources.length > 0;
  // Check for GCP commands which execute arbitrary commands
  const gcpCommandsSources = getGcpCommandsSources();
  const hasGcpCommands = gcpCommandsSources.length > 0;
  // Check for otelHeadersHelper which executes arbitrary commands
  const otelHeadersHelperSources = getOtelHeadersHelperSources();
  const hasOtelHeadersHelper = otelHeadersHelperSources.length > 0;
  // Check for proxyAuthHelper which executes arbitrary commands
  const proxyAuthHelperSources = getProxyAuthHelperSources();
  const hasProxyAuthHelper = proxyAuthHelperSources.length > 0;
  // Check for dangerous environment variables (not in SAFE_ENV_VARS)
  const dangerousEnvVarsSources = getDangerousEnvVarsSources();
  const hasDangerousEnvVars = dangerousEnvVarsSources.length > 0;
  // Check for autoMemoryDirectory in project/local settings
  const autoMemoryDirectorySources = getAutoMemoryDirectorySources();
  const hasAutoMemoryDirectory = autoMemoryDirectorySources.length > 0;
  // densable 2.1.238 SEA aRs/sRs — marketplace + MCP headersHelper disclosure
  const marketplaceHelperSources = getMarketplaceHelperSources();
  const repoHelperSources = getRepoHeadersHelperSources(marketplaceHelperSources);
  const hasMarketplaceHeadersHelper = marketplaceHelperSources.length > 0;
  const hasRepoHeadersHelpers = repoHelperSources.length > 0;
  const offerBackstop = probeProjectGrantsGated() || hasRepoHeadersHelpers;
  const allowDisclosure = getProjectAllowDisclosure();
  const hasProjectAllowRules = allowDisclosure.sources.length > 0;
  const addDirsDisclosure = getProjectAddDirsDisclosure();
  const hasProjectAddDirs = addDirsDisclosure.sources.length > 0;

  const hasSlashCommandBash =
    commands?.some(
      command =>
        command.type === 'prompt' &&
        command.loadedFrom === 'commands_DEPRECATED' &&
        (command.source === 'projectSettings' || command.source === 'localSettings') &&
        command.allowedTools?.some((tool: string) => tool === BASH_TOOL_NAME || tool.startsWith(BASH_TOOL_NAME + '(')),
    ) ?? false;

  const hasSkillsBash =
    commands?.some(
      command =>
        command.type === 'prompt' &&
        (command.loadedFrom === 'skills' || command.loadedFrom === 'plugin') &&
        (command.source === 'projectSettings' || command.source === 'localSettings' || command.source === 'plugin') &&
        command.allowedTools?.some((tool: string) => tool === BASH_TOOL_NAME || tool.startsWith(BASH_TOOL_NAME + '(')),
    ) ?? false;

  const hasAnyBashExecution = bashSettingSources.length > 0 || hasSlashCommandBash || hasSkillsBash;

  const hasTrustDialogAccepted = checkHasTrustDialogAccepted();
  const autoSkip = hasTrustDialogAccepted && !offerBackstop;
  const [openedAt] = React.useState(() => Date.now());
  const isInputRefused = () => confirmSelectRefused(openedAt, CONFIRM_SELECT_ARM_MS, Date.now());
  const exitingRef = React.useRef(false);

  // Official 2.1.326 #251: disclose all project settings files that will load when trusting.
  const projectSettingsFiles = getProjectSettingsFiles();
  const commandRunningFiles = new Set([
    ...hooksSettingSources,
    ...apiKeyHelperSources,
    ...awsCommandsSources,
    ...gcpCommandsSources,
    ...otelHeadersHelperSources,
    ...proxyAuthHelperSources,
    ...marketplaceHelperSources,
  ]);
  const trustSettingsDisclosure = formatTrustSettingsFilesDisclosure({
    settingsFiles: projectSettingsFiles,
    commandRunningFiles,
    envVarFiles: dangerousEnvVarsSources,
    hasMcpServers,
    isBackstop: hasTrustDialogAccepted,
  });

  // Official 2.1.326 #189: emit OSC 7501 blocked status while waiting on folder trust prompt.
  React.useEffect(() => {
    if (autoSkip) {
      return;
    }
    let emitted = false;
    const emitBlocked = () => {
      if (emitted) return;
      emitted = true;
      try {
        process.stdout.write(
          programStatus({
            state: 'blocked',
            kind: 'permission',
            msg: 'trust this folder',
          }),
        );
      } catch {
        // Ignore broken pipe / non-writable stdout
      }
    };
    const caps = tD();
    const cancelSettle = caps.onSettle('programStatus', supported => {
      if (supported) {
        emitBlocked();
      }
    });
    return () => {
      cancelSettle();
      if (emitted) {
        try {
          process.stdout.write(CLEAR_PROGRAM_STATUS);
        } catch {
          // Ignore broken pipe / non-writable stdout
        }
      }
    };
  }, [autoSkip]);

  // Official 2.1.326 #252: print why Claude Code exited after EXIT_ALT_SCREEN
  // via gracefulShutdown's finalMessage so fullscreen does not wipe the explanation.
  const exitUntrusted = React.useCallback(
    (exitCode: number) => {
      if (hasTrustDialogAccepted) {
        gracefulShutdownSync(exitCode);
        return;
      }
      process.exitCode = exitCode;
      void gracefulShutdown(exitCode, 'other', {
        finalMessage: `\n${TRUST_DIALOG_DECLINE_EXIT_MESSAGE}`,
      });
    },
    [hasTrustDialogAccepted],
  );

  React.useEffect(() => {
    const isHomeDir = homedir() === getCwd();
    logEvent('tengu_trust_dialog_shown', {
      isHomeDir,
      hasMcpServers,
      hasHooks,
      hasBashExecution: hasAnyBashExecution,
      hasProjectAllowRules,
      hasProjectAddDirs,
      hasApiKeyHelper,
      hasAwsCommands,
      hasGcpCommands,
      hasOtelHeadersHelper,
      hasProxyAuthHelper,
      hasMarketplaceHeadersHelper,
      hasRepoHeadersHelpers,
      hasDangerousEnvVars,
      hasAutoMemoryDirectory,
    });
  }, [
    hasMcpServers,
    hasHooks,
    hasAnyBashExecution,
    hasProjectAllowRules,
    hasProjectAddDirs,
    hasApiKeyHelper,
    hasAwsCommands,
    hasGcpCommands,
    hasOtelHeadersHelper,
    hasProxyAuthHelper,
    hasMarketplaceHeadersHelper,
    hasRepoHeadersHelpers,
    hasDangerousEnvVars,
    hasAutoMemoryDirectory,
  ]);

  function onChange(value: 'enable_all' | 'exit') {
    if (exitingRef.current) {
      return;
    }
    if (isInputRefused()) {
      return;
    }
    exitingRef.current = true;
    if (value === 'exit') {
      if (hasTrustDialogAccepted) {
        logEvent('tengu_feature_sad', {
          feature_name: 'onboarding_trust_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code: 'gated_grants_backstop_declined' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
        onDone();
        return;
      }
      logEvent('tengu_feature_sad', {
        feature_name: 'onboarding_trust_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code: 'onboarding_trust_denied' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      exitUntrusted(1);
      return;
    }

    const isHomeDir = homedir() === getCwd();

    logEvent('tengu_trust_dialog_accept', {
      isHomeDir,
      hasMcpServers,
      hasHooks,
      hasBashExecution: hasAnyBashExecution,
      hasProjectAllowRules,
      hasProjectAddDirs,
      hasApiKeyHelper,
      hasAwsCommands,
      hasGcpCommands,
      hasOtelHeadersHelper,
      hasProxyAuthHelper,
      hasMarketplaceHeadersHelper,
      hasRepoHeadersHelpers,
      hasDangerousEnvVars,
      hasAutoMemoryDirectory,
    });

    if (isHomeDir) {
      // For home directory, store trust in session memory only (not persisted to disk)
      // This allows hooks and other trust-requiring features to work during this session
      // while preserving the security intent of not permanently trusting home dir
      setSessionTrustAccepted(true);
    } else {
      saveCurrentProjectConfig(current => ({
        ...current,
        hasTrustDialogAccepted: true,
      }));
      // #1781: Also latch session trust so mid-session accept works when
      // CLAUDE_CODE_IGNORE_PERSISTED_TRUST ignores persisted trust records.
      setSessionTrustAccepted(true);
    }

    // Mid-session accept must re-apply gated project grants now, not on restart.
    settingsChangeDetector.notifyChange('projectSettings', { trustFlip: true });

    // Do NOT write MCP server settings here. handleMcpjsonServerApprovals in
    // interactiveHelpers.tsx runs right after this dialog and shows the per-server approval
    // UI. Writing enabledMcpjsonServers/enableAllProjectMcpServers here would
    // mark every server 'approved' and silently skip that dialog. See #15558.

    onDone();
  }

  // Default onExit is useApp().exit() → Ink.unmount(), which tears down the
  // React tree but never calls onDone(). showSetupScreens() in
  // interactiveHelpers.tsx awaits a Promise that only resolves via onDone,
  // so the default would hang the await forever. With keybinding
  // customization enabled, the chokidar watcher (persistent: true) keeps the
  // event loop alive and the process freezes. Explicitly exit 1 like "No".
  const exitState = useExitOnCtrlCDWithKeybindings(() => {
    exitingRef.current = true;
    if (hasTrustDialogAccepted) {
      gracefulShutdownSync(1);
    } else {
      exitUntrusted(1);
    }
  });

  // Use configurable keybinding for ESC to cancel/exit
  useKeybinding(
    'confirm:no',
    () => {
      if (hasTrustDialogAccepted) {
        onChange('exit');
        return;
      }
      if (isInputRefused()) return;
      if (exitingRef.current) return;
      exitingRef.current = true;
      exitUntrusted(0);
    },
    { context: 'Confirmation' },
  );

  // densable: already trusted and no backstop → queueMicrotask(onDone), not setTimeout.
  if (autoSkip) {
    queueMicrotask(onDone);
    return null;
  }

  const cwdPath = getCwd();

  return (
    <PermissionDialog color="warning" titleColor="warning" title={ACCESSING_WORKSPACE_TITLE}>
      <Box flexDirection="column" gap={1} paddingTop={1}>
        <Text bold>{cwdPath}</Text>

        <Text>{ACCESSING_QUICK_SAFETY_CHECK}</Text>
        <Text>{ACCESSING_CAPABILITY}</Text>

        {trustSettingsDisclosure.length > 0 ? (
          <Text>Trusting this folder loads {formatEnglishSourceList(trustSettingsDisclosure)}.</Text>
        ) : null}

        {allowDisclosure.rawCount > 0 || addDirsDisclosure.rawCount > 0 || hasRepoHeadersHelpers ? (
          <Box flexDirection="column">
            {allowDisclosure.rawCount > 0 ? (
              <>
                <Text bold color="warning">
                  <StatusIcon status="warning" withSpace />
                  This folder pre-approves {allowDisclosure.rawCount}{' '}
                  {plural(allowDisclosure.rawCount, 'tool permission')} in{' '}
                  {formatEnglishSourceList(allowDisclosure.sources)}:
                </Text>
                <Text>
                  {'  '}
                  {allowDisclosure.rules.length > 0
                    ? formatEnglishSourceList(allowDisclosure.rules, 8)
                    : '(rule names contain unprintable characters)'}
                </Text>
              </>
            ) : null}
            {addDirsDisclosure.rawCount > 0 ? (
              <>
                <Text bold color="warning">
                  <StatusIcon status="warning" withSpace />
                  This folder adds {addDirsDisclosure.rawCount}{' '}
                  {plural(addDirsDisclosure.rawCount, 'directory', 'directories')} to the workspace in{' '}
                  {formatEnglishSourceList(addDirsDisclosure.sources)}:
                </Text>
                <Text>
                  {'  '}
                  {addDirsDisclosure.dirs.length > 0
                    ? formatEnglishSourceList(addDirsDisclosure.dirs, 6)
                    : '(directory names contain unprintable characters)'}
                </Text>
              </>
            ) : null}
            {hasRepoHeadersHelpers ? (
              <Text bold color="warning">
                <StatusIcon status="warning" withSpace />
                {ACCESSING_HEADERS_HELPER_PREFIX}
                {formatEnglishSourceList(repoHelperSources)}
              </Text>
            ) : null}
            <Text dimColor>{ACCESSING_HEADERS_HELPER_TRUST_NOTE}</Text>
          </Box>
        ) : null}

        <Text dimColor>
          <Link url="https://code.claude.com/docs/en/security">Security guide</Link>
        </Text>

        <ConfirmSelect
          openedAt={openedAt}
          windowMs={MANAGED_SETTINGS_CONSENT_DEFAULTS.confirmSelectArmMs}
          refuseInput={isInputRefused}
          hideIndexes
          cancelFirst={MANAGED_SETTINGS_CONSENT_DEFAULTS.cancelFirst}
          focus={MANAGED_SETTINGS_CONSENT_DEFAULTS.initialFocus}
          disablePrintableKeybindings
          onUpFromFirstItem={hasTrustDialogAccepted ? () => {} : undefined}
          confirmLabel={ACCESSING_CONFIRM_LABEL}
          cancelLabel={hasTrustDialogAccepted ? 'No, continue without these permissions' : ACCESSING_CANCEL_LABEL}
          onConfirm={() => onChange('enable_all')}
          onCancel={() => onChange('exit')}
        />

        <ConfirmSelectHint pending={exitState.pending} pendingKeyName={exitState.keyName ?? undefined} />
      </Box>
    </PermissionDialog>
  );
}
