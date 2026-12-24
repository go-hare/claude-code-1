import type * as React from 'react';
import { useCallback } from 'react';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import type { AppState, useMessageQueue } from 'src/state/AppState.js';
import type { FooterItem } from 'src/state/AppStateStore.js';
import { isPoppableEditableCommand, isQueuedCommandEditable } from 'src/utils/messageQueueManager.js';
import { isKbCohesionFixesEnabled } from 'src/utils/systemPromptArms.js';
import type { UseInputBufferResult } from '../../../hooks/useInputBuffer.js';
import { getStaleQuotaWaitPrompt } from '../../../services/quotaAutoResume.js';
import { getActiveAgentForInput } from '../../../state/selectors.js';
import type { PromptInputMode } from '../../../types/textInputTypes.js';
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js';
import type { PastedContent } from '../../../utils/config.js';
import { logForDebugging } from '../../../utils/debug.js';
import { parseDirectMemberMessage, sendDirectMemberMessage } from '../../../utils/directMemberMessage.js';
import { mintComposerEnter } from '../../../utils/processUserInput/composerEnter.js';
import { writeToMailbox } from '../../../utils/teammateMailbox.js';
import { recordPromptSubmitTime } from '../../permissions/submitGuard.js';
import { resolveSubmitInputFromLive } from '../inputPaste.js';
import {
  formatInvisibleRemovedNotice,
  shouldHoldInvisibleRemovalForReview,
  stripInvisibleFromPromptInput,
} from '../invisibleStrip.js';
import type {
  PromptAddNotification,
  PromptAppStore,
  PromptInputProps,
  PromptRemoveNotification,
  PromptSetAppState,
  PromptSubmitFn,
  SuggestionsState,
  TrackAndSetInput,
} from './types.js';

type QueuedCommand =
  ReturnType<typeof useMessageQueue> extends { popEditableAt: (...args: never[]) => unknown }
    ? Parameters<typeof isQueuedCommandEditable>[0]
    : never;

type UsePromptSubmitParams = {
  mode: PromptInputMode;
  onModeChange: (mode: PromptInputMode) => void;
  onRestoreIdeSelection?: PromptInputProps['onRestoreIdeSelection'];
  onSubmitProp: PromptInputProps['onSubmit'];
  onAgentSubmit?: PromptInputProps['onAgentSubmit'];
  queuedCommands: readonly QueuedCommand[];
  messageQueue: ReturnType<typeof useMessageQueue>;
  setQueueEditIndex: (index: number | null) => void;
  promptSuggestionState: AppState['promptSuggestion'];
  speculation: AppState['speculation'];
  speculationSessionTimeSavedMs: number;
  teamContext: AppState['teamContext'];
  suggestionsState: SuggestionsState;
  store: PromptAppStore;
  setAppState: PromptSetAppState;
  addNotification: PromptAddNotification;
  removeNotification: PromptRemoveNotification;
  trackAndSetInput: TrackAndSetInput;
  setCursorOffset: (offset: number) => void;
  setPastedContents: React.Dispatch<React.SetStateAction<Record<number, PastedContent>>>;
  liveInputRef: React.MutableRefObject<string>;
  cursorOffsetRef: React.MutableRefObject<number>;
  pastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  removedPastedContentsRef: React.MutableRefObject<Record<number, PastedContent>>;
  removedPastedContentsOrderRef: React.MutableRefObject<number[]>;
  footerItemsRef: React.MutableRefObject<FooterItem[]>;
  clearBuffer: UseInputBufferResult['clearBuffer'];
  resetHistory: () => void;
  markAccepted: () => void;
  logOutcomeAtSubmission: (finalInput: string, opts?: { skipReset: boolean }) => void;
  clearExpandPasteHint: () => void;
};

/**
 * Official 2.1.354 (#33): detect whether a queued editable command is a slash
 * command (e.g. `/clear`, `/compact`) so Up-arrow recall never concatenates a
 * queued slash command together with a queued follow-up message.
 */
export function isQueuedSlashCommand(cmd: { value: unknown; mode?: string }): boolean {
  return cmd.mode !== 'bash' && typeof cmd.value === 'string' && cmd.value.trimStart().startsWith('/');
}

/**
 * Official 2.1.354 (#33): decide whether Up-arrow recall should pop only the
 * most recent queued command instead of joining all editable queued commands
 * into a single prompt. Returns true whenever the queue mixes a slash command
 * with another command.
 */
export function shouldPopSingleQueuedCommand(
  editableCommands: ReadonlyArray<{ value: unknown; mode?: string }>,
): boolean {
  if (editableCommands.length <= 1) return false;
  return editableCommands.some(isQueuedSlashCommand);
}

export function usePromptSubmit({
  mode,
  onModeChange,
  onRestoreIdeSelection,
  onSubmitProp,
  onAgentSubmit,
  queuedCommands,
  messageQueue,
  setQueueEditIndex,
  promptSuggestionState,
  speculation,
  speculationSessionTimeSavedMs,
  teamContext,
  suggestionsState,
  store,
  setAppState,
  addNotification,
  removeNotification,
  trackAndSetInput,
  setCursorOffset,
  setPastedContents,
  liveInputRef,
  cursorOffsetRef,
  pastedContentsRef,
  removedPastedContentsRef,
  removedPastedContentsOrderRef,
  footerItemsRef,
  clearBuffer,
  resetHistory,
  markAccepted,
  logOutcomeAtSubmission,
  clearExpandPasteHint,
}: UsePromptSubmitParams): {
  popAllCommandsFromQueue: () => boolean;
  onSubmit: PromptSubmitFn;
} {
  // densable Io / HFn=popEditableAt — Enter while queueEditIndex is set
  const popSelectedCommandFromQueue = useCallback((): boolean => {
    const index = store.getState().queueEditIndex;
    if (index === null) return false;
    const live = liveInputRef.current;
    const selected = queuedCommands.filter(isQueuedCommandEditable)[index];
    if (selected && !isPoppableEditableCommand(selected, live === '')) {
      addNotification({
        key: 'queue-pull-needs-empty-input',
        text: 'Clear the input to edit this queued shell command',
        priority: 'immediate',
        timeoutMs: 2000,
      });
      setQueueEditIndex(null);
      logEvent('tengu_feature_sad', {
        feature_name: 'input_queue_pop_to_edit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code: 'bash_needs_empty_draft' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      return true;
    }
    const result = messageQueue.popEditableAt(index, live, cursorOffsetRef.current);
    setQueueEditIndex(null);
    if (!result) {
      logEvent('tengu_feature_sad', {
        feature_name: 'input_queue_pop_to_edit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code: 'stale_index' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
      return true;
    }
    trackAndSetInput(result.text);
    onModeChange(result.mode);
    setCursorOffset(result.cursorOffset);
    if (result.images.length > 0) {
      setPastedContents(prev => {
        const newContents = { ...prev };
        for (const image of result.images) {
          newContents[image.id] = image;
        }
        pastedContentsRef.current = newContents;
        return newContents;
      });
    }
    onRestoreIdeSelection?.(result.ideSelection);
    logEvent('tengu_feature_ok', {
      feature_name: 'input_queue_pop_to_edit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });
    return true;
  }, [
    addNotification,
    cursorOffsetRef,
    liveInputRef,
    messageQueue,
    onModeChange,
    onRestoreIdeSelection,
    pastedContentsRef,
    queuedCommands,
    setCursorOffset,
    setPastedContents,
    setQueueEditIndex,
    store,
    trackAndSetInput,
  ]);

  // densable Phe: fii(h6(), Xe, S) — live draft, not the render snapshot.
  // Official 2.1.354 (#33): when queued items include a slash command (such as
  // `/clear`) alongside a follow-up message, pop only the latest queued item
  // via `popEditableAt` so Up-arrow never concatenates them into one prompt.
  const popAllCommandsFromQueue = useCallback((): boolean => {
    const editable = queuedCommands.filter(isQueuedCommandEditable);
    const result = shouldPopSingleQueuedCommand(editable)
      ? messageQueue.popEditableAt(editable.length - 1, liveInputRef.current, cursorOffsetRef.current)
      : messageQueue.popAllEditable(liveInputRef.current, cursorOffsetRef.current);
    if (!result) {
      return false;
    }

    trackAndSetInput(result.text);
    // densable 2.1.234 #19: restore bash when popAllEditable returns mode bash
    onModeChange(result.mode);
    setCursorOffset(result.cursorOffset);
    // densable #20: clear queueEditIndex after pop-to-edit
    setAppState(prev => (prev.queueEditIndex === null ? prev : { ...prev, queueEditIndex: null }));

    // Restore images from queued commands to pastedContents (+ dual-write).
    if (result.images.length > 0) {
      setPastedContents(prev => {
        const newContents = { ...prev };
        for (const image of result.images) {
          newContents[image.id] = image;
        }
        pastedContentsRef.current = newContents;
        return newContents;
      });
    }
    onRestoreIdeSelection?.(result.ideSelection);

    logEvent('tengu_feature_ok', {
      feature_name: 'input_queue_pop_to_edit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });
    return true;
  }, [
    cursorOffsetRef,
    liveInputRef,
    pastedContentsRef,
    trackAndSetInput,
    onModeChange,
    onRestoreIdeSelection,
    setCursorOffset,
    setPastedContents,
    setAppState,
    messageQueue,
    queuedCommands,
  ]);

  const onSubmit = useCallback(
    async (
      inputParam: string,
      isSubmittingSlashCommand = false,
      submitOptions?: { sendNow?: boolean; queueSubmit?: boolean },
    ) => {
      // densable N1 / live dual-write: paste insert updates liveInputRef same tick;
      // useTextInput liveValueRef lags until value prop re-renders. Prefer live
      // when caller is empty or missing paste pills (flash + swallow otherwise).
      inputParam = resolveSubmitInputFromLive(inputParam, liveInputRef.current);

      // Prefer dual-written ref — parent `pastedContents` prop can lag one tick
      // after paste (cacheImagePath/setAppState, or paste+Enter same batch).
      const livePastedContents = pastedContentsRef.current;
      const hasImages = Object.values(livePastedContents).some(c => c.type === 'image');

      // Don't submit if a footer indicator is being opened. Read fresh from
      // store — footer:openSelected calls selectFooterItem(null) then onSubmit
      // in the same tick, and the closure value hasn't updated yet. Apply the
      // same "still visible?" derivation as footerItemSelected so a stale
      // selection (pill disappeared) doesn't swallow Enter.
      //
      // Exception: paste/N1 inserts draft without onChange, so footer can still
      // be "tasks" (2 shells) while the box already has [Image #N]/ then Enter
      // would early-return forever. If there is a draft/images, clear footer and
      // submit instead of treating Enter as openSelected only.
      const state = store.getState();
      // densable Is: lte() && queueEditIndex !== null && Io() → consume Enter
      if (
        !submitOptions?.sendNow &&
        isKbCohesionFixesEnabled() &&
        state.queueEditIndex !== null &&
        popSelectedCommandFromQueue()
      ) {
        return;
      }
      // Official 2.1.328 `hW`: empty chat:sendNow (or sendNow while queueEditIndex
      // is active) bypasses footerSelection, promptSuggestion, stale-quota
      // substitution, and the empty-input guard so SubmitController can execute
      // trySendQueuedNowKey / named-agent sendQueuedNow.
      if (submitOptions?.sendNow && (state.queueEditIndex !== null || (inputParam.trim() === '' && !hasImages))) {
        await onSubmitProp(
          '',
          {
            setCursorOffset,
            clearBuffer,
            resetHistory,
          },
          undefined,
          { sendNow: true, sendQueuedOnly: true },
        );
        return;
      }
      if (state.footerSelection && footerItemsRef.current.includes(state.footerSelection)) {
        const hasDraft = inputParam.trim() !== '' || hasImages;
        if (!hasDraft) {
          return;
        }
        setAppState(prev =>
          prev.footerSelection === null ? prev : { ...prev, footerSelection: null, idleTeammatesExpanded: false },
        );
      }

      // Enter in selection modes confirms selection (useBackgroundTaskNavigation).
      // BaseTextInput's useInput registers before that hook (child effects fire first),
      // so without this guard Enter would double-fire and auto-submit the suggestion.
      if (state.viewSelectionMode === 'selecting-agent') {
        return;
      }

      // #1489: strip invisible characters before submit; plain prompts send
      // cleaned on the first Enter, while commands/bash/bidi/empty hold for review.
      let activePastedContents = livePastedContents;
      const stripped = stripInvisibleFromPromptInput(inputParam, activePastedContents);
      if (stripped.removed.removedTotal > 0) {
        logEvent('tengu_prompt_invisible_strip', {
          surface: 'prompt' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          removed_total: stripped.removed.removedTotal,
          removed_tags: stripped.removed.removedByClass.tags,
          removed_bidi: stripped.removed.removedByClass.bidi,
          removed_zero_width: stripped.removed.removedByClass.zeroWidth,
          removed_selectors: stripped.removed.removedByClass.selectors,
          removed_other: stripped.removed.removedByClass.other,
        });
        const isEmptyAfterStrip = stripped.input.trim() === '';
        const holdForReview = shouldHoldInvisibleRemovalForReview(stripped.input, stripped.removed, mode);
        trackAndSetInput(stripped.input, undefined, {
          kind: 'composer',
        });
        liveInputRef.current = stripped.input;
        setCursorOffset(stripped.input.length);
        if (stripped.pastedContents !== activePastedContents) {
          setPastedContents(stripped.pastedContents);
          pastedContentsRef.current = stripped.pastedContents;
          activePastedContents = stripped.pastedContents;
        }
        addNotification({
          key: 'prompt-invisible-removed',
          text: formatInvisibleRemovedNotice(
            stripped.removed.removedTotal,
            isEmptyAfterStrip ? 'empty' : holdForReview ? 'review' : 'cleaned',
          ),
          priority: 'immediate',
          timeoutMs: 5000,
        });
        if (holdForReview) {
          return;
        }
        inputParam = stripped.input;
      }

      // Official 2.1.328 `hW`: empty chat:sendNow bypasses promptSuggestion,
      // stale-quota substitution, and the empty-input guard so SubmitController
      // can execute trySendQueuedNowKey / named-agent sendQueuedNow.
      if (submitOptions?.sendNow && inputParam.trim() === '' && !hasImages) {
        await onSubmitProp(
          '',
          {
            setCursorOffset,
            clearBuffer,
            resetHistory,
          },
          undefined,
          { sendNow: true, sendQueuedOnly: true },
        );
        return;
      }

      // If input is empty OR matches the suggestion, submit it
      // But if there are images attached, don't auto-accept the suggestion -
      // the user wants to submit just the image(s).
      // Only in leader view — promptSuggestion is leader-context, not teammate.
      const suggestionText = promptSuggestionState.text;
      const inputMatchesSuggestion = inputParam.trim() === '' || inputParam === suggestionText;
      if (inputMatchesSuggestion && suggestionText && !hasImages && !state.viewingAgentTaskId) {
        // If speculation is active, inject messages immediately as they stream
        if (speculation.status === 'active') {
          markAccepted();
          // skipReset: resetSuggestion would abort the speculation before we accept it
          logOutcomeAtSubmission(suggestionText, { skipReset: true });
          recordPromptSubmitTime();
          removedPastedContentsRef.current = {};
          removedPastedContentsOrderRef.current = [];

          void onSubmitProp(
            suggestionText,
            {
              setCursorOffset,
              clearBuffer,
              resetHistory,
            },
            {
              state: speculation,
              speculationSessionTimeSavedMs: speculationSessionTimeSavedMs,
              setAppState,
            },
            { pastedContentsOverride: livePastedContents },
          );
          return; // Skip normal query - speculation handled it
        }

        // Regular suggestion acceptance (requires shownAt > 0)
        if (promptSuggestionState.shownAt > 0) {
          markAccepted();
          inputParam = suggestionText;
        }
      }

      // Handle @name direct message
      if (isAgentSwarmsEnabled()) {
        const directMessage = parseDirectMemberMessage(inputParam);
        if (directMessage) {
          const result = await sendDirectMemberMessage(
            directMessage.recipientName,
            directMessage.message,
            teamContext,
            writeToMailbox,
          );

          if (result.success) {
            addNotification({
              key: 'direct-message-sent',
              text: `Sent to @${result.recipientName}`,
              priority: 'immediate',
              timeoutMs: 3000,
            });
            trackAndSetInput('', undefined, { kind: 'clear' });
            setCursorOffset(0);
            removedPastedContentsRef.current = {};
            removedPastedContentsOrderRef.current = [];
            clearBuffer();
            resetHistory();
            return;
          } else if (!result.success && result.error === 'mailbox_write_failed') {
            addNotification({
              key: 'direct-message-failed',
              text: `Failed to write to @${result.recipientName}'s inbox`,
              priority: 'immediate',
              timeoutMs: 4000,
            });
            return;
          } else if (!result.success && result.error === 'no_team_context') {
            // No team context - fall through to normal prompt submission
          } else {
            // Unknown recipient - fall through to normal prompt submission
            // This allows e.g. "@utils explain this code" to be sent as a prompt
          }
        }
      }

      // densable qvm/j4f — empty Enter on leader prompt substitutes A4f
      // and submits as a real prompt with resumesStaleQuotaWait.
      const isLeaderPrompt = mode === 'prompt' && getActiveAgentForInput(store.getState()).type === 'leader';
      let resumesStaleQuotaWait = false;
      if (inputParam.trim() === '' && !hasImages && isLeaderPrompt) {
        const stalePrompt = getStaleQuotaWaitPrompt();
        if (stalePrompt !== null) {
          inputParam = stalePrompt;
          resumesStaleQuotaWait = true;
        }
      }

      // Allow submission if there are images attached, even without text
      if (inputParam.trim() === '' && !hasImages) {
        return;
      }

      // #1622: Record prompt submit timestamp so immediately following keys
      // don't accidentally answer a permission prompt.
      recordPromptSubmitTime();

      // PromptInput UX: Check if suggestions dropdown is showing
      // For directory suggestions, allow submission (Tab is used for completion)
      const hasDirectorySuggestions =
        suggestionsState.suggestions.length > 0 &&
        suggestionsState.suggestions.every(s => s.description === 'directory');

      if (suggestionsState.suggestions.length > 0 && !isSubmittingSlashCommand && !hasDirectorySuggestions) {
        logForDebugging(`[onSubmit] early return: suggestions showing (count=${suggestionsState.suggestions.length})`);
        return; // Don't submit, user needs to clear suggestions first
      }

      // Log suggestion outcome if one exists
      if (promptSuggestionState.text && promptSuggestionState.shownAt > 0) {
        logOutcomeAtSubmission(inputParam);
      }

      // Clear stash hint notification on submit
      removeNotification('stash-hint');
      // #147 (2.1.326): release stashed deleted pastes (including base64 images) on submit.
      removedPastedContentsRef.current = {};
      removedPastedContentsOrderRef.current = [];
      clearExpandPasteHint();

      // Route input to viewed agent (in-process teammate or named local_agent).
      // #117 (2.1.326): forward live pastedContents so images pasted while viewing
      // a background agent arrive as image blocks instead of raw `[Image #1]` text.
      const activeAgent = getActiveAgentForInput(store.getState());
      if (activeAgent.type !== 'leader' && onAgentSubmit) {
        logEvent('tengu_transcript_input_to_teammate', {});
        await onAgentSubmit(
          inputParam,
          activeAgent.task,
          {
            setCursorOffset,
            clearBuffer,
            resetHistory,
          },
          activePastedContents,
        );
        if (submitOptions?.sendNow && activeAgent.type === 'named_agent') {
          await onSubmitProp(
            '',
            {
              setCursorOffset,
              clearBuffer,
              resetHistory,
            },
            undefined,
            { sendNow: true, sendQueuedOnly: true },
          );
        }
        return;
      }

      // Normal leader submission — always pass live paste map so parent does not
      // depend on setState having committed (paste then Enter / idle-return continue).
      // densable `_b=qv||Z_?void 0:Vwr()` — mint only for composer Enter.
      const composerEnter = submitOptions?.sendNow || submitOptions?.queueSubmit ? undefined : mintComposerEnter();
      await onSubmitProp(
        inputParam,
        {
          setCursorOffset,
          clearBuffer,
          resetHistory,
        },
        undefined,
        {
          pastedContentsOverride: activePastedContents,
          ...(resumesStaleQuotaWait ? { resumesStaleQuotaWait: true } : {}),
          ...(submitOptions?.sendNow ? { sendNow: true } : {}),
          ...(submitOptions?.queueSubmit ? { queueSubmit: true } : {}),
          ...(composerEnter ? { composerEnter } : {}),
        },
      );
    },
    [
      liveInputRef,
      pastedContentsRef,
      footerItemsRef,
      removedPastedContentsRef,
      removedPastedContentsOrderRef,
      mode,
      promptSuggestionState,
      speculation,
      speculationSessionTimeSavedMs,
      teamContext,
      store,
      suggestionsState.suggestions,
      onSubmitProp,
      onAgentSubmit,
      clearBuffer,
      resetHistory,
      logOutcomeAtSubmission,
      setAppState,
      markAccepted,
      addNotification,
      removeNotification,
      popSelectedCommandFromQueue,
      clearExpandPasteHint,
      setCursorOffset,
      setPastedContents,
      trackAndSetInput,
    ],
  );

  return {
    popAllCommandsFromQueue,
    onSubmit,
  };
}
