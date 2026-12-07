import { feature } from 'bun:bundle';
import { Box, Dialog, Text } from '@anthropic/ink';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { useBuddyNotification } from '../../../buddy/useBuddyNotification.js';
import { FastModePicker } from '../../../commands/fast/fast.js';
import { useIdeConnectionStatus } from '../../../hooks/useIdeConnectionStatus.js';
import type { IDESelection } from '../../../hooks/useIdeSelection.js';
import type { MCPServerConnection } from '../../../services/mcp/types.js';
import { leftoverIhrSlice } from '../../../state/leftoverIhrStore.js';
import type { Message } from '../../../types/message.js';
import { leftoverIhrSubscribe } from '../../../utils/collapseReadSearch.js';
import {
  convertEffortValueToLevel,
  type EffortLevel,
  type EffortValue,
  isUltracodeModeActive,
  modelSupportsEffort,
  resolveAppliedEffort,
} from '../../../utils/effort.js';
import { isBilledAsExtraUsage } from '../../../utils/extraUsage.js';
import {
  applyFastModeOnModelSwitch,
  clearFastModeCooldown,
  getFastModeUnavailableReason,
  isFastModeAvailable,
  isFastModeEnabled,
  isFastModeSupportedByModel,
  resolveFastModeAfterModelSwitch,
} from '../../../utils/fastMode.js';
import { isOpus1mMergeEnabled, modelDisplayString } from '../../../utils/model/model.js';
import { Dv } from '../../../utils/model/modelNoticeCode.js';
import { type OptionWithDescription, Select } from '../../CustomSelect/index.js';
import { getEffortNotificationText } from '../../EffortIndicator.js';
import { ModelPicker } from '../../ModelPicker.js';
import { formatQueuedIdeSelection } from '../PromptInputQueuedCommands.js';
import { useSteppedEffortTag, useUltracodeShimmerIndex } from './borderAndTags.js';
import { formatIdeSelectionLeadingPill, getPromptInputNotificationLatch, ideSelectionSignature } from './helpers.js';
import type { PromptAddNotification, PromptAppStore, PromptRemoveNotification, PromptSetAppState } from './types.js';

type UsePromptPickersAndNotificationsParams = {
  briefOwnsGap: boolean;
  viewingAgentTaskId: string | undefined;
  mainLoopModel: string;
  mainLoopModel_: string | null;
  mainLoopModelForSession: string | null;
  effortValue: EffortValue | undefined;
  ultracode: boolean | undefined;
  isFastMode: boolean | undefined;
  thinkingEnabled: boolean | undefined;
  messages: Message[];
  isScreenReader: boolean;
  ideSelection: IDESelection | undefined;
  onDismissIdeSelection?: () => void;
  mcpClients: MCPServerConnection[];
  showModelPicker: boolean;
  setShowModelPicker: React.Dispatch<React.SetStateAction<boolean>>;
  showFastModePicker: boolean;
  setShowFastModePicker: React.Dispatch<React.SetStateAction<boolean>>;
  showThinkingToggle: boolean;
  setShowThinkingToggle: React.Dispatch<React.SetStateAction<boolean>>;
  store: PromptAppStore;
  setAppState: PromptSetAppState;
  addNotification: PromptAddNotification;
  removeNotification: PromptRemoveNotification;
};

export function usePromptPickersAndNotifications({
  briefOwnsGap,
  viewingAgentTaskId,
  mainLoopModel,
  mainLoopModel_,
  mainLoopModelForSession,
  effortValue,
  ultracode,
  isFastMode,
  thinkingEnabled,
  messages,
  isScreenReader,
  ideSelection,
  onDismissIdeSelection,
  mcpClients,
  showModelPicker,
  setShowModelPicker,
  showFastModePicker,
  setShowFastModePicker,
  showThinkingToggle,
  setShowThinkingToggle,
  store,
  setAppState,
  addNotification,
  removeNotification,
}: UsePromptPickersAndNotificationsParams): {
  ultracodeActive: boolean;
  steppedEffortTag: string | undefined;
  ultracodeShimmerIdx: number | undefined;
  activeIdeSelection: IDESelection | undefined;
  leadingPill: { text: string; onDelete: () => void } | undefined;
  leadingPillText: string;
  modelPickerElement: React.ReactNode;
  fastModePickerElement: React.ReactNode;
  thinkingToggleElement: React.ReactNode;
} {
  // Show effort notification on startup and when effort changes.
  // Suppressed in brief/assistant mode — the value reflects the local
  // client's effort, not the connected agent's.
  const turnEffort = useSyncExternalStore(
    leftoverIhrSubscribe,
    () => leftoverIhrSlice('main').turnEffort,
    () => null,
  );
  const midTaskPending =
    turnEffort !== null && !viewingAgentTaskId && turnEffort !== effortValue && modelSupportsEffort(mainLoopModel);
  const ultracodeActive = isUltracodeModeActive(mainLoopModel, effortValue, ultracode);
  const effortNotificationText =
    (feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap
      ? undefined
      : getEffortNotificationText(effortValue, mainLoopModel, ultracode);
  const effortPendingNotificationText =
    (feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap
      ? undefined
      : getEffortNotificationText(effortValue, mainLoopModel, ultracode, {
          midTaskPending,
        });
  useEffect(() => {
    const { current, queue } = store.getState().notifications;
    const hasEffortNotif = [current, ...queue].some(n => n?.key === 'effort-level');
    if (!midTaskPending) {
      removeNotification('effort-level');
    } else if (hasEffortNotif && effortPendingNotificationText) {
      removeNotification('effort-level');
      addNotification({
        key: 'effort-level',
        kind: 'feedback',
        text: effortPendingNotificationText,
        priority: 'high',
        timeoutMs: 10_000,
      });
    }
  }, [midTaskPending, effortPendingNotificationText, store, addNotification, removeNotification]);
  const [effortNotificationLatch] = useState(() => getPromptInputNotificationLatch());
  useEffect(() => {
    const latch = effortNotificationLatch;
    if (!effortNotificationText) {
      latch.lastShownEffortNotificationText = undefined;
      removeNotification('effort-level');
      return;
    }
    const nextText = effortPendingNotificationText ?? effortNotificationText;
    // #181 (2.1.326): skip re-emitting the identical effort notice when
    // PromptInput remounts after a permission prompt or dialog closes.
    if (nextText === latch.lastShownEffortNotificationText) {
      return;
    }
    latch.lastShownEffortNotificationText = nextText;
    removeNotification('effort-level');
    addNotification({
      key: 'effort-level',
      kind: 'feedback',
      text: nextText,
      priority: 'high',
      // densable y8 toast: 10s. Queue behind another high toast is why idle
      // first-paint can miss it until a later panel refresh.
      timeoutMs: 10_000,
    });
  }, [
    effortNotificationLatch,
    effortNotificationText,
    effortPendingNotificationText,
    addNotification,
    removeNotification,
  ]);

  useBuddyNotification();

  const appliedEffortForBorder = useMemo((): EffortLevel | undefined => {
    if (((feature('KAIROS') || feature('KAIROS_BRIEF')) && briefOwnsGap) || viewingAgentTaskId !== undefined) {
      return undefined;
    }
    const applied = resolveAppliedEffort(mainLoopModel, effortValue);
    return applied !== undefined ? convertEffortValueToLevel(applied) : undefined;
  }, [briefOwnsGap, viewingAgentTaskId, mainLoopModel, effortValue]);
  const steppedEffortTag = useSteppedEffortTag({
    level: appliedEffortForBorder,
    model: mainLoopModel,
    isScreenReader,
  });
  const ultracodeShimmerIdx = useUltracodeShimmerIndex(ultracodeActive && !isScreenReader);
  const [dismissedIdeSig, setDismissedIdeSig] = useState<string | null>(null);
  const activeIdeSelection =
    ideSelection && ideSelectionSignature(ideSelection) !== dismissedIdeSig ? ideSelection : undefined;
  const dismissIdeSelection = useCallback(() => {
    if (ideSelection) {
      setDismissedIdeSig(ideSelectionSignature(ideSelection));
    }
    onDismissIdeSelection?.();
  }, [ideSelection, onDismissIdeSelection]);
  const { status: ideConnectionStatus } = useIdeConnectionStatus(mcpClients);
  const leadingPill = useMemo(() => {
    const label = viewingAgentTaskId ? null : formatQueuedIdeSelection(ideConnectionStatus, activeIdeSelection);
    return label === null
      ? undefined
      : {
          text: formatIdeSelectionLeadingPill(label),
          onDelete: dismissIdeSelection,
        };
  }, [viewingAgentTaskId, ideConnectionStatus, activeIdeSelection, dismissIdeSelection]);
  const leadingPillText = leadingPill?.text ?? '';

  // Memoized callbacks for model picker to prevent re-renders when unrelated
  // state (like notifications) changes. This prevents the inline model picker
  // from visually "jumping" when notifications arrive.
  const handleModelSelect = useCallback(
    (model: string | null, _effort: EffortLevel | undefined) => {
      // densable 2.1.218 #31 — Rft/uU/dU on hotkey model picker
      if (isFastModeEnabled()) {
        clearFastModeCooldown();
      }
      let suffix = '';
      setAppState(prev => {
        const nextFast = resolveFastModeAfterModelSwitch(model, prev.fastMode);
        const billed = isBilledAsExtraUsage(model, nextFast, isOpus1mMergeEnabled());
        const applied = applyFastModeOnModelSwitch(model, prev.fastMode, {
          billedAsExtraUsage: billed,
        });
        suffix = applied.suffix;
        return {
          ...prev,
          mainLoopModel: model,
          mainLoopModelForSession: null,
          ...(applied.changed ? { fastMode: applied.nextFastMode } : null),
        };
      });
      setShowModelPicker(false);
      const message = `Model set to ${modelDisplayString(model)}${suffix}`;
      addNotification({
        key: 'model-switched',
        jsx: <Text>{message}</Text>,
        priority: 'immediate',
        timeoutMs: 3000,
      });
      logEvent('tengu_model_picker_hotkey', {
        model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
    },
    [setAppState, setShowModelPicker, addNotification],
  );

  const handleModelCancel = useCallback(() => {
    setShowModelPicker(false);
  }, [setShowModelPicker]);

  // Memoize the model picker element to prevent unnecessary re-renders
  // when AppState changes for unrelated reasons (e.g., notifications arriving)
  const modelPickerElement = useMemo(() => {
    if (!showModelPicker) return null;
    return (
      <Box flexDirection="column" marginTop={1}>
        <ModelPicker
          initial={mainLoopModel_}
          sessionModel={mainLoopModelForSession}
          onSelect={handleModelSelect}
          onCancel={handleModelCancel}
          isStandaloneCommand
          showFastModeNotice={
            isFastModeEnabled() && isFastMode && isFastModeSupportedByModel(mainLoopModel_) && isFastModeAvailable()
          }
        />
      </Box>
    );
  }, [showModelPicker, mainLoopModel_, mainLoopModelForSession, handleModelSelect, handleModelCancel, isFastMode]);

  const handleFastModeSelect = useCallback(
    (result?: string) => {
      setShowFastModePicker(false);
      if (result) {
        addNotification({
          key: 'fast-mode-toggled',
          jsx: <Text>{Dv(result)}</Text>,
          priority: 'immediate',
          timeoutMs: 3000,
        });
      }
    },
    [setShowFastModePicker, addNotification],
  );

  // Memoize the fast mode picker element
  const fastModePickerElement = useMemo(() => {
    if (!showFastModePicker) return null;
    return (
      <Box flexDirection="column" marginTop={1}>
        <FastModePicker onDone={handleFastModeSelect} unavailableReason={getFastModeUnavailableReason()} />
      </Box>
    );
  }, [showFastModePicker, handleFastModeSelect]);

  // Memoized callbacks for thinking toggle
  const handleThinkingSelect = useCallback(
    (enabled: boolean) => {
      setAppState(prev => ({
        ...prev,
        thinkingEnabled: enabled,
      }));
      setShowThinkingToggle(false);
      logEvent('tengu_thinking_toggled_hotkey', { enabled });
      addNotification({
        key: 'thinking-toggled-hotkey',
        jsx: (
          <Text color={enabled ? 'suggestion' : undefined} dimColor={!enabled}>
            Thinking {enabled ? 'on' : 'off'}
          </Text>
        ),
        priority: 'immediate',
        timeoutMs: 3000,
      });
    },
    [setAppState, setShowThinkingToggle, addNotification],
  );

  const handleThinkingCancel = useCallback(() => {
    setShowThinkingToggle(false);
  }, [setShowThinkingToggle]);

  // Memoize the thinking toggle element (#368: gold `Pee` — uses Dialog with
  // `onCancel` so double Ctrl+C closes the picker instead of exiting Claude Code).
  const thinkingToggleElement = useMemo(() => {
    if (!showThinkingToggle) return null;
    return (
      <Box flexDirection="column" marginTop={1}>
        <ThinkingModePicker
          currentValue={thinkingEnabled ?? true}
          onSelect={handleThinkingSelect}
          onCancel={handleThinkingCancel}
          isMidConversation={messages.some(m => m.type === 'assistant')}
        />
      </Box>
    );
  }, [showThinkingToggle, thinkingEnabled, handleThinkingSelect, handleThinkingCancel, messages]);

  return {
    ultracodeActive,
    steppedEffortTag,
    ultracodeShimmerIdx,
    activeIdeSelection,
    leadingPill,
    leadingPillText,
    modelPickerElement,
    fastModePickerElement,
    thinkingToggleElement,
  };
}

const THINKING_MODE_OPTIONS: OptionWithDescription<string>[] = [
  {
    value: 'true',
    label: 'On',
    description: 'Claude will think before responding',
  },
  {
    value: 'false',
    label: 'Off',
    description: 'Claude will respond without extended thinking',
  },
];

/**
 * Gold 2.1.337 `Pee` (#368): Thinking mode picker backed by `<Dialog>` so
 * double Ctrl+C cancels and closes the picker instead of exiting Claude Code.
 */
export function ThinkingModePicker({
  currentValue,
  onSelect,
  onCancel,
  isMidConversation,
}: {
  currentValue: boolean;
  onSelect: (enabled: boolean) => void;
  onCancel: () => void;
  isMidConversation?: boolean;
}): React.ReactNode {
  const [confirmationPending, setConfirmationPending] = useState<boolean | null>(null);

  const handleSelectChange = useCallback(
    (value: string) => {
      const selected = value === 'true';
      if (isMidConversation && selected !== currentValue) {
        setConfirmationPending(selected);
      } else {
        onSelect(selected);
      }
    },
    [isMidConversation, currentValue, onSelect],
  );

  if (confirmationPending === null) {
    const current = String(currentValue);
    return (
      <Dialog
        title="Thinking mode"
        subtitle="Turn thinking on or off for this session."
        onCancel={onCancel}
        enterAction="select"
      >
        <Select
          defaultValue={current}
          defaultFocusValue={current}
          options={THINKING_MODE_OPTIONS}
          onChange={handleSelectChange}
          onCancel={onCancel}
          visibleOptionCount={2}
        />
      </Dialog>
    );
  }

  return (
    <Dialog
      title="Change thinking mode?"
      color="warning"
      onCancel={() => setConfirmationPending(null)}
      keys={[
        {
          action: 'confirm:yes',
          hint: 'confirm',
          run: () => onSelect(confirmationPending),
        },
      ]}
    >
      <Box flexDirection="column" gap={1}>
        <Text color="warning">Changing thinking mode mid-conversation slows responses and may lower quality.</Text>
        <Text dimColor>For best results, set it at the start of a session.</Text>
      </Box>
    </Dialog>
  );
}
