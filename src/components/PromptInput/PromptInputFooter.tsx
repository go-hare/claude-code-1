import { feature } from 'bun:bundle';
import figures from 'figures';
import * as React from 'react';
import { memo, type ReactNode, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isBridgeEnabled } from '../../bridge/bridgeEnabled.js';
import { getBridgeStatus } from '../../bridge/bridgeStatusUtil.js';
import { useSetPromptOverlay } from '../../context/promptOverlayContext.js';
import type { VerificationStatus } from '../../hooks/useApiKeyVerification.js';
import type { IDESelection } from '../../hooks/useIdeSelection.js';
import { useSettings } from '../../hooks/useSettings.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { AccessibilityContext, Box, Byline, KeyboardShortcutHint, Link, Text, useInput } from '@anthropic/ink';
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js';
import type { MCPServerConnection } from '../../services/mcp/types.js';
import { useRegisterOverlay } from '../../context/overlayContext.js';
import { type AppState, AppStoreContext, useAppState, useSetAppState } from '../../state/AppState.js';
import type { ToolPermissionContext } from '../../Tool.js';
import type { Message } from '../../types/message.js';
import type { PromptInputMode, VimMode } from '../../types/textInputTypes.js';
import type { AutoUpdaterResult } from '../../utils/autoUpdater.js';
import { isFullscreenEnvEnabled } from '../../utils/fullscreen.js';
import { getPipeDisplayRole, isPipeControlled } from '../../utils/pipeTransport.js';
import { isUndercover } from '../../utils/undercover.js';
import { memoryToggledOff } from '../../bootstrap/state.js';
import { getActiveRefusalFallbackModel, subscribeRefusalFallbackLatch } from '../../bootstrap/state/modelSelection.js';
import { modelDisplayString } from '../../utils/model/model.js';
import { leftoverTaintsInclude } from '../../utils/policyLimitsCore.js';
import { hasMatchingFunctionHook } from '../../utils/plugins/functionHooksModules.js';
import { getRenderVersion, subscribeRenderInvalidation } from '../../utils/render/invalidateAllRenders.js';
import { CoordinatorTaskPanel, useCoordinatorTaskCount } from '../CoordinatorAgentStatus.js';
import { useUiRenderHost } from '../hooks/useUiRenderHost.js';
import { PluginRenderedTree } from '../PluginRasterPanes.js';
import { getLastAssistantMessageId, StatusLine, statusLineShouldDisplay } from '../StatusLine.js';
import { Notifications } from './Notifications.js';
import { PromptInputFooterLeftSide } from './PromptInputFooterLeftSide.js';

// Inline pipe status is shown only after /pipes sets pipeIpc.statusVisible.
import { PromptInputFooterSuggestions, type SuggestionItem } from './PromptInputFooterSuggestions.js';
import { PromptInputHelpMenu } from './PromptInputHelpMenu.js';

type StatusLineWithHideVim = {
  hideVimModeIndicator?: boolean;
};

type BridgeStatusValue = ReturnType<typeof getBridgeStatus>;

type Props = {
  apiKeyStatus: VerificationStatus;
  debug: boolean;
  exitMessage: {
    show: boolean;
    key?: string;
  };
  vimMode: VimMode | undefined;
  mode: PromptInputMode;
  autoUpdaterResult: AutoUpdaterResult | null;
  isAutoUpdating: boolean;
  verbose: boolean;
  onAutoUpdaterResult: (result: AutoUpdaterResult) => void;
  onChangeIsUpdating: (isUpdating: boolean) => void;
  suggestions: SuggestionItem[];
  selectedSuggestion: number;
  maxColumnWidth?: number;
  suggestionsEmptyMessage?: string;
  hoveredSuggestionId?: string | null;
  onHoverSuggestion?: (id: string | null) => void;
  onSelectSuggestion?: (index: number, id: string) => void;
  toolPermissionContext: ToolPermissionContext;
  helpOpen: boolean;
  suppressHint: boolean;
  isLoading: boolean;
  tasksSelected: boolean;
  teamsSelected: boolean;
  bridgeSelected: boolean;
  tmuxSelected: boolean;
  teammateFooterIndex?: number;
  ideSelection: IDESelection | undefined;
  mcpClients?: MCPServerConnection[];
  isPasting?: boolean;
  showExpandPasteHint?: boolean;
  isInputWrapped?: boolean;
  hasStash?: boolean;
  messages: Message[];
  isSearching: boolean;
  historyQuery: string;
  setHistoryQuery: (query: string) => void;
  historyFailedMatch: boolean;
  onOpenTasksDialog?: (taskId?: string) => void;
  leftArrowAgain?: boolean;
  promptHintTail?: string;
};

function PromptInputFooter({
  apiKeyStatus,
  debug,
  exitMessage,
  vimMode,
  mode,
  autoUpdaterResult,
  isAutoUpdating,
  verbose,
  onAutoUpdaterResult,
  onChangeIsUpdating,
  suggestions,
  selectedSuggestion,
  maxColumnWidth,
  suggestionsEmptyMessage,
  hoveredSuggestionId,
  onHoverSuggestion,
  onSelectSuggestion,
  toolPermissionContext,
  helpOpen,
  suppressHint: suppressHintFromProps,
  isLoading,
  tasksSelected,
  teamsSelected,
  bridgeSelected,
  tmuxSelected,
  teammateFooterIndex,
  ideSelection,
  mcpClients,
  isPasting = false,
  showExpandPasteHint = false,
  isInputWrapped = false,
  hasStash = false,
  messages,
  isSearching,
  historyQuery,
  setHistoryQuery,
  historyFailedMatch,
  onOpenTasksDialog,
  leftArrowAgain,
  promptHintTail,
}: Props): ReactNode {
  const settings = useSettings();
  const { columns } = useTerminalSize();
  const isScreenReader = useContext(AccessibilityContext);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const lastAssistantMessageId = useMemo(() => getLastAssistantMessageId(messages), [messages]);
  const isNarrow = columns < 80;
  const isFullscreen = isFullscreenEnvEnabled();

  const coordinatorTaskCount = useCoordinatorTaskCount();
  const coordinatorTaskIndex = useAppState(s => s.coordinatorTaskIndex);
  const pillSelected = tasksSelected && (coordinatorTaskCount === 0 || coordinatorTaskIndex < 0);

  const hasStatusLine = statusLineShouldDisplay(settings);
  // Official 2.1.326 #201: do not let hasStatusLine suppress "esc to interrupt" —
  // pass hasStatusLine separately to PromptInputFooterLeftSide so idle hints stay
  // suppressed while "esc to interrupt" still appears beside a custom status line.
  const suppressHint = suppressHintFromProps || hasStatusLine || isSearching;
  const allowInterruptHintWithStatusLine = hasStatusLine && !suppressHintFromProps && !isSearching;
  const hideVimModeIndicator =
    (settings?.statusLine as StatusLineWithHideVim | undefined)?.hideVimModeIndicator ?? false;
  const hasSuggestionContent = suggestions.length > 0 || Boolean(suggestionsEmptyMessage);
  const overlayData = useMemo(
    () =>
      isFullscreen && hasSuggestionContent
        ? {
            suggestions,
            selectedSuggestion,
            maxColumnWidth,
            emptyMessage: suggestionsEmptyMessage,
            hoveredId: hoveredSuggestionId,
            onSelect: onSelectSuggestion,
            onHoverChange: onHoverSuggestion,
          }
        : null,
    [
      isFullscreen,
      hasSuggestionContent,
      suggestions,
      selectedSuggestion,
      maxColumnWidth,
      suggestionsEmptyMessage,
      hoveredSuggestionId,
      onSelectSuggestion,
      onHoverSuggestion,
    ],
  );
  const refusalFallbackModel = useSyncExternalStore(
    subscribeRefusalFallbackLatch,
    () => getActiveRefusalFallbackModel()?.fallbackModel,
    () => getActiveRefusalFallbackModel()?.fallbackModel,
  );
  useSetPromptOverlay(overlayData);

  if (hasSuggestionContent && !isFullscreen) {
    return (
      <Box paddingX={2} paddingY={0}>
        <PromptInputFooterSuggestions
          suggestions={suggestions}
          selectedSuggestion={selectedSuggestion}
          maxColumnWidth={maxColumnWidth}
          emptyMessage={suggestionsEmptyMessage}
          hoveredId={hoveredSuggestionId}
          onHoverChange={onHoverSuggestion}
          onSelect={onSelectSuggestion}
        />
      </Box>
    );
  }

  if (helpOpen) {
    // Official 2.1.328 #602: still surface the Ctrl+C / Ctrl+D exit warning
    // while the `?` shortcuts help list is open so Ctrl+C never appears silent.
    return <PromptInputHelpMenu dimColor={true} fixedWidth={true} paddingX={2} exitMessage={exitMessage} />;
  }

  return (
    <>
      <Box
        width={columns}
        flexDirection={isScreenReader ? 'column' : 'row'}
        flexWrap={isFullscreen && !isScreenReader ? 'nowrap' : 'wrap'}
        alignItems="flex-start"
        paddingX={2}
        columnGap={1}
      >
        <Box flexDirection="column" flexShrink={1} overflowX={isFullscreen ? 'hidden' : undefined}>
          {/* Official 2.1.326 #199: keep StatusLine mounted on Ctrl+C, in `!` shell mode,
              and while pasting an image so it never disappears or bounces layout. */}
          {hasStatusLine && (
            <StatusLine messagesRef={messagesRef} lastAssistantMessageId={lastAssistantMessageId} vimMode={vimMode} />
          )}
          <PipeStatusInline />
          <Box flexDirection="row">
            <Box flexShrink={promptHintTail && !suppressHint ? 0 : 1}>
              <PromptInputFooterLeftSide
                exitMessage={exitMessage}
                vimMode={vimMode}
                hideVimModeIndicator={hideVimModeIndicator}
                mode={mode}
                toolPermissionContext={toolPermissionContext}
                suppressHint={suppressHint}
                allowInterruptHint={allowInterruptHintWithStatusLine}
                isLoading={isLoading}
                tasksSelected={pillSelected}
                teamsSelected={teamsSelected}
                teammateFooterIndex={teammateFooterIndex}
                tmuxSelected={tmuxSelected}
                isPasting={isPasting}
                showExpandPasteHint={showExpandPasteHint}
                isSearching={isSearching}
                historyQuery={historyQuery}
                setHistoryQuery={setHistoryQuery}
                historyFailedMatch={historyFailedMatch}
                onOpenTasksDialog={onOpenTasksDialog}
                leftArrowAgain={leftArrowAgain}
                wrappedRowWidth={Math.max(0, columns - 4)}
              />
            </Box>
            {promptHintTail && !suppressHint ? (
              <Box flexShrink={1}>
                <Text dimColor wrap="truncate">{` · ${promptHintTail}`}</Text>
              </Box>
            ) : null}
          </Box>
        </Box>
        <Box flexShrink={0} marginLeft="auto" flexDirection="column" alignItems="flex-end">
          {isFullscreen ? null : (
            <Notifications
              apiKeyStatus={apiKeyStatus}
              autoUpdaterResult={autoUpdaterResult}
              debug={debug}
              isAutoUpdating={isAutoUpdating}
              verbose={verbose}
              messages={messages}
              onAutoUpdaterResult={onAutoUpdaterResult}
              onChangeIsUpdating={onChangeIsUpdating}
              ideSelection={ideSelection}
              mcpClients={mcpClients}
              isInputWrapped={isInputWrapped}
              hasStash={hasStash}
              isNarrow={isNarrow}
            />
          )}
          <FooterRightIndicators debug={debug} bridgeSelected={bridgeSelected} />
        </Box>
      </Box>
      {refusalFallbackModel !== undefined && <RefusalFallbackFooterNotice fallbackModel={refusalFallbackModel} />}
      {/* densable MIe: panel count has no USER_TYPE ant gate. */}
      <CoordinatorTaskPanel />
    </>
  );
}

/**
 * Official 2.1.332 #4 (`czt` / `h1e = "refusal-fallback"`): persistent footer
 * warning line shown while a flagged message has the session switched to a
 * fallback model, until the user selects a model with `/model`.
 */
export function formatRefusalFallbackFooterText(fallbackModel: string): string {
  return `switched to ${modelDisplayString(fallbackModel)} after a flagged message · /model`;
}

/**
 * Official 2.1.332 #4 (`VKr`): full explanation string used alongside the
 * model display in status/model views while latched to a refusal fallback.
 */
export function formatRefusalFallbackReason(previousModelDisplay: string): string {
  return `automatically switched from ${previousModelDisplay} after a message was flagged — run /model to switch back`;
}

export function RefusalFallbackFooterNotice({ fallbackModel }: { fallbackModel: string }): React.ReactNode {
  return (
    <Box paddingX={2}>
      <Text color="warning" wrap="wrap">
        {formatRefusalFallbackFooterText(fallbackModel)}
      </Text>
    </Box>
  );
}

export default memo(PromptInputFooter);

function getCloudConnectionDisplay(status: AppState['remoteConnectionStatus']): {
  suffix: string;
  color: 'warning' | 'error' | 'ide';
} {
  switch (status) {
    case 'reconnecting':
      return { suffix: ' · reconnecting…', color: 'warning' };
    case 'disconnected':
      return { suffix: ' · disconnected', color: 'error' };
    case 'connecting':
    case 'connected':
    default:
      return { suffix: '', color: 'ide' };
  }
}

const RC_FOOTER_MIN_COLUMNS = 60;

function appendBridgeFromCliParam(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('from', 'cli');
    return parsed.toString();
  } catch {
    return url;
  }
}

function useVisibleBridgeStatus(): BridgeStatusValue | null {
  const isFullscreen = isFullscreenEnvEnabled();
  const { columns } = useTerminalSize();
  const eligible = !isFullscreen && columns >= RC_FOOTER_MIN_COLUMNS;
  const raw = useAppState(s => {
    if (!feature('BRIDGE_MODE')) return null;
    if (!eligible || s.replBridgeOutboundOnly) return null;
    if (!s.replBridgeEnabled && s.replBridgeError === undefined) return null;
    return getBridgeStatus({
      error: s.replBridgeError,
      connected: s.replBridgeConnected,
      sessionActive: s.replBridgeSessionActive,
      reconnecting: s.replBridgeReconnecting,
    });
  });
  if (!feature('BRIDGE_MODE')) return null;
  return raw !== null && isBridgeEnabled() ? raw : null;
}

/**
 * densable `jF` / SessionStateRow — ui.render SessionMode. Default engine is
 * dimColor + optional ` · ` + `modes.join(" & ")`. Empty modes draw nothing.
 */
function SessionStateRow({ modes, separated }: { modes: string[]; separated: boolean }): React.ReactNode {
  const { columns, rows } = useTerminalSize();
  const rendered = useUiRenderHost({
    component: 'SessionMode',
    requestId: 'session-mode',
    props: { modes },
    viewport: { columns, rows },
  });
  if (rendered.drawPending) {
    return <Box drawPending minHeight={rendered.minHeight} />;
  }
  const shownModes = Array.isArray(rendered.props.modes)
    ? rendered.props.modes.filter((item): item is string => typeof item === 'string')
    : modes;
  if (shownModes.length === 0) {
    return rendered.pluginTree !== undefined ? (
      <PluginRenderedTree
        node={rendered.pluginTree}
        plugin={rendered.pluginName}
        requestId="session-mode"
        component="SessionMode"
        engine={null}
      />
    ) : null;
  }
  const engine = (
    <Text dimColor>
      {separated ? ' · ' : ''}
      {shownModes.join(' & ')}
    </Text>
  );
  if (rendered.pluginTree !== undefined) {
    return (
      <PluginRenderedTree
        node={rendered.pluginTree}
        plugin={rendered.pluginName}
        requestId="session-mode"
        component="SessionMode"
        engine={engine}
      />
    );
  }
  return engine;
}

/**
 * Official 2.1.328 `eB` (chunk@319736883.js:955166) — footer right session mode
 * labels: memory paused takes precedence over account memory read-only / off.
 */
export function formatFooterSessionModeLabels(
  isMemoryPaused: boolean,
  accountMemoryMode?: 'read_only' | 'off' | null,
): string[] {
  if (isMemoryPaused) return ['memory paused'];
  if (accountMemoryMode === 'read_only') return ['account memory: read-only'];
  if (accountMemoryMode === 'off') return ['account memory: off'];
  return [];
}

/**
 * Official 2.1.328 `fV` (chunk@319736883.js:897308, `Umo = "HIPAA configured"`).
 */
function HipaaConfiguredBadge(): React.ReactNode {
  return (
    <Text color="permission" wrap="truncate">
      HIPAA configured
    </Text>
  );
}

type ExtendedFooterAppState = AppState & {
  remoteBootstrap?: { seededFor?: string } | null;
  accountMemoryMode?: 'read_only' | 'off' | null;
};

export function FooterRightIndicators({
  debug,
  bridgeSelected,
}: {
  debug: boolean;
  bridgeSelected: boolean;
}): React.ReactNode {
  const remoteSessionUrl = useAppState(s => s.remoteSessionUrl);
  const remoteConnectionStatus = useAppState(s => s.remoteConnectionStatus);
  const isRemoteBootstrapCreate = useAppState(
    s => (s as ExtendedFooterAppState).remoteBootstrap?.seededFor === 'create',
  );
  const accountMemoryMode = useAppState(s => (s as ExtendedFooterAppState).accountMemoryMode ?? null);
  const bridgeStatus = useVisibleBridgeStatus();

  // densable Z1 (@209095150): SessionMode mounts when modeLabels are non-empty
  // or a ui.render hook matches. Subscribe via useSyncExternalStore so memory
  // pause, HIPAA compliance taint, and dynamic SessionMode ui.render hook
  // changes re-render reactively.
  const appStore = useContext(AppStoreContext);
  const subscribeFooterSessionState = useCallback(
    (onStoreChange: () => void) => {
      const unsubRender = subscribeRenderInvalidation(onStoreChange);
      const unsubStore = appStore ? appStore.subscribe(onStoreChange) : () => {};
      return () => {
        unsubRender();
        unsubStore();
      };
    },
    [appStore],
  );
  useSyncExternalStore(
    subscribeFooterSessionState,
    () =>
      `${memoryToggledOff() ? '1' : '0'}:${leftoverTaintsInclude('hipaa') ? '1' : '0'}:${getRenderVersion('ui.render')}`,
    () =>
      `${memoryToggledOff() ? '1' : '0'}:${leftoverTaintsInclude('hipaa') ? '1' : '0'}:${getRenderVersion('ui.render')}`,
  );

  const items: React.ReactNode[] = [];

  if (leftoverTaintsInclude('hipaa')) {
    items.push(<HipaaConfiguredBadge key="hipaa" />);
  }

  if (remoteSessionUrl) {
    const { suffix, color } = getCloudConnectionDisplay(remoteConnectionStatus);
    items.push(
      <Text key="cloud" color={color} wrap="truncate">
        <Link url={remoteSessionUrl}>
          {figures.circleDouble} cloud{suffix}
        </Link>
      </Text>,
    );
  } else if (isRemoteBootstrapCreate) {
    items.push(
      <Text key="cloud" dimColor wrap="truncate">
        {figures.circleDouble} cloud
      </Text>,
    );
  }

  if (debug) {
    items.push(
      <Text key="debug" color="warning" wrap="truncate">
        Debug
      </Text>,
    );
  }

  if (process.env.USER_TYPE === 'ant' && isUndercover()) {
    items.push(
      <Text key="undercover" dimColor>
        undercover
      </Text>,
    );
  }

  if (bridgeStatus !== null) {
    items.push(<BridgeStatusIndicator key="bridge" status={bridgeStatus} bridgeSelected={bridgeSelected} />);
  }

  const modeLabels = memoryToggledOff() ? ['memory paused'] : formatFooterSessionModeLabels(false, accountMemoryMode);
  const hasSessionModeHook = hasMatchingFunctionHook('ui.render', {
    component: 'SessionMode',
  });
  const sessionMode =
    modeLabels.length > 0 || hasSessionModeHook ? (
      <SessionStateRow key="session-mode" modes={modeLabels} separated={items.length > 0} />
    ) : null;

  if (items.length === 0 && sessionMode === null) return null;

  return (
    <Box flexShrink={0}>
      {items.length > 0 ? <Byline>{items}</Byline> : null}
      {sessionMode}
    </Box>
  );
}

type BridgeStatusProps = {
  status: BridgeStatusValue;
  bridgeSelected: boolean;
};

function BridgeStatusIndicator({ status, bridgeSelected }: BridgeStatusProps): React.ReactNode {
  const sessionUrl = useAppState(s => s.replBridgeSessionUrl);
  const openShortcut = useShortcutDisplay('footer:openSelected', 'Footer', 'Enter');
  const labelNode = sessionUrl ? <Link url={appendBridgeFromCliParam(sessionUrl)}>{status.label}</Link> : status.label;
  return (
    <Box>
      <Text color={bridgeSelected ? 'background' : status.color} inverse={bridgeSelected} wrap="truncate">
        {labelNode}
      </Text>
      {bridgeSelected && openShortcut && (
        <Text dimColor wrap="truncate">
          {' · '}
          <KeyboardShortcutHint shortcut={openShortcut} action="view" />
        </Text>
      )}
    </Box>
  );
}

/**
 * Inline pipe status panel with interactive checkbox selection.
 *
 * Shows after /pipes sets statusVisible. Displays:
 * - Header: own pipe info (collapsed mode)
 * - Ctrl+P: toggle expanded mode with sub list + checkboxes
 * - Expanded: ↑↓ to move cursor, Space to toggle, Enter/Esc to collapse
 *
 * Only uses AppState + Ink — no heavy external imports.
 */
function PipeStatusInline(): React.ReactNode {
  if (!feature('UDS_INBOX')) return null;
  // All hooks must be called before any conditional return to maintain
  // consistent hook count across renders (React rules of hooks).
  const pipeIpc = useAppState(s => s.pipeIpc);
  const setAppState = useSetAppState();
  const [cursorIndex, setCursorIndex] = useState(0);

  const isVisible = !!pipeIpc?.statusVisible && !!pipeIpc?.serverName;
  const selectorOpen: boolean = !!pipeIpc?.selectorOpen;

  const slaves = pipeIpc?.slaves ?? {};
  const slaveNames = Object.keys(slaves);
  const discovered: Array<{ pipeName: string; role: string; ip: string; hostname: string }> =
    pipeIpc?.discoveredPipes ?? [];
  const allPipes = [...new Set([...slaveNames, ...discovered.map(d => d.pipeName)])].filter(
    n => n !== pipeIpc?.serverName,
  );
  const selectedPipes: string[] = pipeIpc?.selectedPipes ?? [];
  const displayRole = pipeIpc ? getPipeDisplayRole(pipeIpc) : 'main';
  const routeMode: 'selected' | 'local' = pipeIpc?.routeMode ?? 'selected';
  const selectedRouteActive = routeMode !== 'local' && selectedPipes.length > 0;
  const setRouteMode = (mode: 'selected' | 'local') => {
    setAppState((prev: any) => {
      const pIpc = prev.pipeIpc ?? {};
      return { ...prev, pipeIpc: { ...pIpc, routeMode: mode } };
    });
  };

  // Register as modal overlay when selector is open.
  // This sets isModalOverlayActive=true in PromptInput → TextInput focus=false
  // → TextInput's useInput is deactivated → ↑↓ no longer trigger history navigation.
  // Same mechanism used by BackgroundTasksDialog, FuzzyPicker, etc.
  useRegisterOverlay('pipe-selector', isVisible && selectorOpen);

  // Keyboard handler — must be called every render (hooks rules).
  // ↑↓ navigate list, Space toggles selection, ←/→ or m switches route mode, Enter/Esc close selector.
  // No conflict with history nav: useRegisterOverlay above disables TextInput when open.
  useInput((_input, key) => {
    if (!isVisible) return;

    // When collapsed: only ←/→ arrow keys toggle route mode (no overlay,
    // so printable keys like 'm' would leak into the TextInput).
    // When expanded: ←/→ and 'm' all work (overlay blocks TextInput).
    if (selectedPipes.length > 0) {
      const arrowToggle = key.leftArrow || key.rightArrow;
      const mToggle = selectorOpen && _input.toLowerCase() === 'm';
      if (arrowToggle || mToggle) {
        setRouteMode(routeMode === 'local' ? 'selected' : 'local');
        return;
      }
    }

    if (!selectorOpen) return;

    if (key.downArrow) {
      setCursorIndex(i => Math.min(i + 1, allPipes.length - 1));
    } else if (key.upArrow) {
      setCursorIndex(i => Math.max(i - 1, 0));
    } else if (_input === ' ') {
      const pipeName = allPipes[cursorIndex];
      if (pipeName) {
        setAppState((prev: any) => {
          const pIpc = prev.pipeIpc ?? {};
          const sel: string[] = pIpc.selectedPipes ?? [];
          const newSel = sel.includes(pipeName) ? sel.filter((n: string) => n !== pipeName) : [...sel, pipeName];
          return { ...prev, pipeIpc: { ...pIpc, selectedPipes: newSel } };
        });
      }
    } else if (key.return || key.escape) {
      setAppState((prev: any) => {
        const pIpc = prev.pipeIpc ?? {};
        return { ...prev, pipeIpc: { ...pIpc, selectorOpen: false } };
      });
    }
  });

  // Early return AFTER all hooks
  if (!isVisible) return null;

  if (!selectorOpen) {
    return (
      <Box height={1} gap={1}>
        <Text dimColor>pipe:</Text>
        <Text bold>{pipeIpc.serverName}</Text>
        <Text dimColor>({displayRole})</Text>
        {pipeIpc.localIp && <Text dimColor>{pipeIpc.localIp}</Text>}
        {allPipes.length > 0 && (
          <Text color={selectedRouteActive ? 'success' : undefined} dimColor={selectedPipes.length === 0}>
            {selectedPipes.length}/{allPipes.length} selected
          </Text>
        )}
        {pipeIpc && isPipeControlled(pipeIpc) && pipeIpc.attachedBy && (
          <Text color="warning">
            {'→ '}
            {pipeIpc.attachedBy}
          </Text>
        )}
        {allPipes.length > 0 && (
          <Text color={selectedRouteActive ? 'success' : undefined} dimColor={!selectedRouteActive}>
            {selectedPipes.length > 0
              ? `${routeMode === 'local' ? 'local main' : 'selected pipes only'} · ←/→ switch · Shift+↓ edit`
              : 'local main · Shift+↓ select'}
          </Text>
        )}
      </Box>
    );
  }

  // Expanded mode: header + pipe list with checkboxes
  return (
    <Box flexDirection="column">
      <Box height={1} gap={1}>
        <Text dimColor>pipe:</Text>
        <Text bold>{pipeIpc.serverName}</Text>
        <Text dimColor>({displayRole})</Text>
        {pipeIpc.localIp && <Text dimColor>{pipeIpc.localIp}</Text>}
        <Text color="warning">↑↓ move Space select ←/→ or m route Enter/Esc close Shift+↓ toggle</Text>
      </Box>
      <Box height={1} paddingLeft={2}>
        <Text dimColor>
          {selectedPipes.length > 0
            ? `当前普通 prompt 走 ${routeMode === 'local' ? '本地 main' : '已选 sub'}；切换不会清空选择`
            : '当前未选择 pipe；普通 prompt 会在本地 main 对话执行'}
        </Text>
      </Box>
      {allPipes.map((name, idx) => {
        const isSelected = selectedPipes.includes(name);
        const isCursor = idx === cursorIndex;
        const isConnected = !!slaves[name];
        const disc = discovered.find(d => d.pipeName === name);
        const label = disc ? `${disc.role} ${disc.hostname}/${disc.ip}` : '';

        return (
          <Box key={name} height={1} paddingLeft={2}>
            <Text
              inverse={isCursor}
              color={isSelected ? 'success' : isConnected ? undefined : 'error'}
              dimColor={!isConnected && !isCursor}
            >
              {isSelected ? '☑' : '☐'} {name}
              {isConnected ? '' : ' [offline]'}
              {label ? ` (${label})` : ''}
            </Text>
          </Box>
        );
      })}
      {allPipes.length === 0 && (
        <Box height={1} paddingLeft={2}>
          <Text dimColor>No other pipes found. Start another instance.</Text>
        </Box>
      )}
    </Box>
  );
}
