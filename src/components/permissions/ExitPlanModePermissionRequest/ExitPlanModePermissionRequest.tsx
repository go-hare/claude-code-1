import { feature } from 'bun:bundle';
import type { UUID } from 'crypto';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNotifications } from 'src/context/notifications.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { useAppState, useAppStateStore, useMessageQueue, useSetAppState } from 'src/state/AppState.js';
import { isUltraplanProductEnabled } from 'src/utils/ultraplanKeyword.js';
import { launchUltraplan } from '../../../commands/ultraplan.js';
import {
  getSdkBetas,
  getSessionId,
  isSessionPersistenceDisabled,
  setHasExitedPlanMode,
  setNeedsAutoModeExitAttachment,
  setNeedsPlanModeExitAttachment,
} from '../../../bootstrap/state.js';
import { generateSessionName } from '../../../commands/rename/generateSessionName.js';
import {
  type KeyboardEvent,
  Box,
  type DOMElement,
  ScrollBox,
  type ScrollBoxHandle,
  StatusIcon,
  Text,
  useIsInsideModal,
  useModalClaimScrollBox,
  useModalOrTerminalSize,
  useModalScrollViewport,
  useTerminalSize,
} from '@anthropic/ink';
import type { AppState } from '../../../state/AppStateStore.js';
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js';
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js';
import type { AllowedPrompt } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js';
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js';
import { planModelSupportsAutoMode } from '../../../utils/betas.js';
import { calculateContextPercentages, getContextWindowForModel } from '../../../utils/context.js';
import { getExternalEditor } from '../../../utils/editor.js';
import { getDisplayPath } from '../../../utils/file.js';
import { toIDEDisplayName } from '../../../utils/ide.js';
import { logError } from '../../../utils/log.js';
import { createUserMessage } from '../../../utils/messages.js';
import { getMainLoopModel, getRuntimeMainLoopModel } from '../../../utils/model/model.js';
import { getAPIProvider } from '../../../utils/model/providers.js';
import {
  createPromptRuleContent,
  isClassifierPermissionsEnabled,
  PROMPT_PREFIX,
} from '../../../utils/permissions/bashClassifier.js';
import { type PermissionMode, toExternalPermissionMode } from '../../../utils/permissions/PermissionMode.js';
import type { PermissionUpdate } from '../../../utils/permissions/PermissionUpdateSchema.js';
import {
  EXIT_PLAN_MODE_TRIGGER,
  isAutoModeGateEnabled,
  logPermissionModeChanged,
  restoreDangerousPermissions,
  stripDangerousPermissionsForAutoMode,
} from '../../../utils/permissions/permissionSetup.js';
import { getPewterLedgerVariant, isPlanModeInterviewPhaseEnabled } from '../../../utils/planModeV2.js';
import { getPlan, getPlanFilePath } from '../../../utils/plans.js';
import { editFileInEditor, editPromptInEditor } from '../../../utils/promptEditor.js';
import {
  getCurrentSessionTitle,
  getTranscriptPath,
  saveAgentName,
  saveCustomTitle,
} from '../../../utils/sessionStorage.js';
import { getSettings_DEPRECATED } from '../../../utils/settings/settings.js';
import { ConfigurableShortcutHint } from '../../ConfigurableShortcutHint.js';
import { type OptionWithDescription, Select } from '../../CustomSelect/index.js';
import { Markdown } from '../../Markdown.js';
import { PermissionDialog } from '../PermissionDialog.js';
import { PermissionOverflowBox } from '../PermissionOverflowBox.js';
import type { PermissionRequestProps } from '../types.js';
import { PermissionRuleExplanation } from '../PermissionRuleExplanation.js';

/* eslint-disable @typescript-eslint/no-require-imports */
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('../../../utils/permissions/autoModeState.js') as typeof import('../../../utils/permissions/autoModeState.js'))
  : null;

import type { Base64ImageSource, ContentBlockParam, ImageBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs';
/* eslint-enable @typescript-eslint/no-require-imports */
import type { PastedContent } from '../../../utils/config.js';
import type { ImageDimensions } from '../../../utils/imageResizer.js';
import { maybeResizeAndDownsampleImageBlock } from '../../../utils/imageResizer.js';
import { cacheImagePath, storeImage } from '../../../utils/imageStore.js';
import { announcePermissionModeChange } from '../../../utils/screenReaderAnnouncements.js';
import {
  buildExitPlanKeepContext,
  type ExitPlanKeepContext,
  offerExitPlanResumeAuto,
  resolveExitPlanKeepContextAnswer,
} from '../../../dialog/permissionExitPlan.js';
import {
  type PermissionRequestSource,
  type PermissionRequestSourceContext,
  resolvePermissionRequestSource,
} from '../../../dialog/permissionRequestSource.js';

type ResponseValue =
  | 'yes-bypass-permissions'
  | 'yes-accept-edits'
  | 'yes-accept-edits-keep-context'
  | 'yes-default-keep-context'
  | 'yes-resume-auto-mode'
  | 'yes-auto-clear-context'
  | 'ultraplan'
  | 'no';

/**
 * Build permission updates for plan approval, including prompt-based rules if provided.
 * Prompt-based rules are only added when classifier permissions are enabled (Ant-only).
 */
export function buildPermissionUpdates(mode: PermissionMode, allowedPrompts?: AllowedPrompt[]): PermissionUpdate[] {
  const updates: PermissionUpdate[] = [
    {
      type: 'setMode',
      mode: toExternalPermissionMode(mode),
      destination: 'session',
    },
  ];

  // Add prompt-based permission rules if provided (Ant-only feature)
  if (isClassifierPermissionsEnabled() && allowedPrompts && allowedPrompts.length > 0) {
    updates.push({
      type: 'addRules',
      rules: allowedPrompts.map(p => ({
        toolName: p.tool,
        ruleContent: createPromptRuleContent(p.prompt),
      })),
      behavior: 'allow',
      destination: 'session',
    });
  }

  return updates;
}

/**
 * Auto-name the session from the plan content when the user accepts a plan,
 * if they haven't already named it via /rename or --name. Fire-and-forget.
 * Mirrors /rename: kebab-case name, updates the prompt-border badge.
 */
export function autoNameSessionFromPlan(
  plan: string,
  setAppState: (updater: (prev: AppState) => AppState) => void,
  isClearContext: boolean,
): void {
  if (isSessionPersistenceDisabled() || getSettings_DEPRECATED()?.cleanupPeriodDays === 0) {
    return;
  }
  // On clear-context, the current session is about to be abandoned — its
  // title (which may have been set by a PRIOR auto-name) is irrelevant.
  // Checking it would make the feature self-defeating after first use.
  if (!isClearContext && getCurrentSessionTitle(getSessionId())) return;
  void generateSessionName(
    // generateSessionName tail-slices to the last 1000 chars (correct for
    // conversations, where recency matters). Plans front-load the goal and
    // end with testing steps — head-slice so Haiku sees the summary.
    [createUserMessage({ content: plan.slice(0, 1000) })],
    new AbortController().signal,
  )
    .then(async name => {
      // On clear-context acceptance, regenerateSessionId() has run by now —
      // this intentionally names the NEW execution session. Do not "fix" by
      // capturing sessionId once; that would name the abandoned planning session.
      if (!name || getCurrentSessionTitle(getSessionId())) return;
      const sessionId = getSessionId() as UUID;
      const fullPath = getTranscriptPath();
      await saveCustomTitle(sessionId, name, fullPath, 'auto');
      await saveAgentName(sessionId, name, fullPath, 'auto');
      setAppState(prev => {
        if (prev.standaloneAgentContext?.name === name) return prev;
        return {
          ...prev,
          standaloneAgentContext: { ...prev.standaloneAgentContext, name },
        };
      });
    })
    .catch(logError);
}

export function ExitPlanModePermissionRequest({
  toolUseConfirm,
  onDone,
  onReject,
  workerBadge,
  setStickyFooter,
  requestSource,
}: PermissionRequestProps & { requestSource?: PermissionRequestSource }): React.ReactNode {
  const resolvedRequestSource = useMemo(
    () =>
      requestSource ??
      resolvePermissionRequestSource(toolUseConfirm.toolUseContext as unknown as PermissionRequestSourceContext),
    [requestSource, toolUseConfirm.toolUseContext],
  );
  const toolPermissionContext = useAppState(s => s.toolPermissionContext);
  const setAppState = useSetAppState();
  const { addNotification } = useNotifications();
  // Feedback text from the 'No' option's input. Threaded through onAllow as
  // acceptFeedback when the user approves — lets users annotate the plan
  // ("also update the README") without a reject+re-plan round-trip.
  const [planFeedback, setPlanFeedback] = useState('');
  const [pastedContents, setPastedContents] = useState<Record<number, PastedContent>>({});
  const nextPasteIdRef = useRef(0);

  const store = useAppStateStore();
  const messageQueue = useMessageQueue();
  const ultraplanSessionUrl = useAppState(s => s.ultraplanSessionUrl);
  const ultraplanLaunching = useAppState(s => s.ultraplanLaunching);
  const showUltraplan = isUltraplanProductEnabled() && !ultraplanSessionUrl && !ultraplanLaunching;
  const showClearContext = useAppState(s => s.settings.showClearContextOnPlanAccept) ?? false;
  const usage = toolUseConfirm.assistantMessage.message.usage;
  const { mode, isAutoModeAvailable, isBypassPermissionsModeAvailable } = toolPermissionContext;
  const autoGateOn = isAutoModeGateEnabled();
  // Official 2.1.328 (#662): offer auto mode on supported 3P providers (Bedrock, Vertex, Foundry, etc.)
  // when the active plan model supports auto mode via `planModelSupportsAutoMode`.
  const apiProvider = getAPIProvider();
  const effectiveAutoModeAvailable =
    isAutoModeAvailable ||
    (feature('TRANSCRIPT_CLASSIFIER')
      ? apiProvider !== 'firstParty' && autoGateOn && planModelSupportsAutoMode(getMainLoopModel(), apiProvider)
      : false);
  const keepContext = useMemo(
    () =>
      buildExitPlanKeepContext({
        isBypassPermissionsModeAvailable,
        offerResumeAuto: feature('TRANSCRIPT_CLASSIFIER')
          ? offerExitPlanResumeAuto(effectiveAutoModeAvailable, autoGateOn)
          : false,
      }),
    [isBypassPermissionsModeAvailable, effectiveAutoModeAvailable, autoGateOn],
  );
  // Official 2.1.326 #343: subagent plan approval uses a 2-option card with default mode + No.
  const isSubagentPlan =
    Boolean(workerBadge) ||
    resolvedRequestSource?.type === 'subagent' ||
    resolvedRequestSource?.type === 'workflow-agent';

  const options = useMemo(
    () =>
      buildPlanApprovalOptions({
        showClearContext,
        usedPercent: showClearContext
          ? getContextUsedPercent(
              usage as { input_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number },
              mode,
            )
          : null,
        isAutoModeAvailable: effectiveAutoModeAvailable,
        isBypassPermissionsModeAvailable,
        keepContext,
        showUltraplan,
        isSubagentPlan,
        onFeedbackChange: setPlanFeedback,
      }),
    [
      showClearContext,
      usage,
      mode,
      effectiveAutoModeAvailable,
      isBypassPermissionsModeAvailable,
      keepContext,
      showUltraplan,
      isSubagentPlan,
    ],
  );

  function onImagePaste(
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    _sourcePath?: string,
  ) {
    const pasteId = nextPasteIdRef.current++;
    const newContent: PastedContent = {
      id: pasteId,
      type: 'image',
      content: base64Image,
      mediaType: mediaType || 'image/png',
      filename: filename || 'Pasted image',
      dimensions,
    };
    cacheImagePath(newContent, setAppState);
    void storeImage(newContent, setAppState);
    setPastedContents(prev => ({ ...prev, [pasteId]: newContent }));
  }

  const onRemoveImage = useCallback((id: number) => {
    setPastedContents(prev => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const imageAttachments = Object.values(pastedContents).filter(c => c.type === 'image');
  const hasImages = imageAttachments.length > 0;

  // TODO: Delete the branch after moving to V2
  // Use tool name to detect V2 instead of checking input.plan, because PR #10394
  // injects plan content into input.plan for hooks/SDK, which broke the old detection
  // (see issue #10878)
  const isV2 = toolUseConfirm.tool.name === EXIT_PLAN_MODE_V2_TOOL_NAME;
  const inputPlan = isV2 ? undefined : (toolUseConfirm.input.plan as string | undefined);
  const planFilePath = isV2 ? getPlanFilePath() : undefined;

  // Extract allowed prompts requested by the plan (Ant-only feature)
  const allowedPrompts = toolUseConfirm.input.allowedPrompts as AllowedPrompt[] | undefined;

  // Get the raw plan to check if it's empty
  const rawPlan = inputPlan ?? getPlan();
  const isEmpty = !rawPlan || rawPlan.trim() === '';

  // Capture the variant once on mount. GrowthBook reads from a disk cache
  // so the value is stable across a single planning session. undefined =
  // control arm. The variant is a fixed 3-value enum of short literals,
  // not user input.
  const [planStructureVariant] = useState(
    () => (getPewterLedgerVariant() ?? undefined) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  );

  const [currentPlan, setCurrentPlan] = useState(() => {
    if (inputPlan) return inputPlan;
    const plan = getPlan();
    return plan ?? 'No plan found. Please write your plan to the plan file first.';
  });
  const [showSaveMessage, setShowSaveMessage] = useState(false);
  // Track Ctrl+G local edits so updatedInput can include the plan (the tool
  // only echoes the plan in tool_result when input.plan is set — otherwise
  // the model already has it in context from writing the plan file).
  const [planEditedLocally, setPlanEditedLocally] = useState(false);

  // Auto-hide save message after 5 seconds
  useEffect(() => {
    if (showSaveMessage) {
      const timer = setTimeout(setShowSaveMessage, 5000, false);
      return () => clearTimeout(timer);
    }
  }, [showSaveMessage]);

  // Handle Ctrl+G to edit plan in $EDITOR, Shift+Tab for auto-accept edits
  const handleKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrl && e.key === 'g') {
      e.preventDefault();
      logEvent('tengu_plan_external_editor_used', {});

      void (async () => {
        if (isV2 && planFilePath) {
          const result = await editFileInEditor(planFilePath);
          if (result.error) {
            addNotification({
              key: 'external-editor-error',
              text: result.error,
              color: 'warning',
              priority: 'high',
            });
          }
          if (result.content !== null) {
            if (result.content !== currentPlan) setPlanEditedLocally(true);
            setCurrentPlan(result.content);
            setShowSaveMessage(true);
          }
        } else {
          const result = await editPromptInEditor(currentPlan);
          if (result.error) {
            addNotification({
              key: 'external-editor-error',
              text: result.error,
              color: 'warning',
              priority: 'high',
            });
          }
          if (result.content !== null && result.content !== currentPlan) {
            setCurrentPlan(result.content);
            setShowSaveMessage(true);
          }
        }
      })();
      return;
    }

    // Shift+Tab approves the minted first keep-context slot (Lcy elevated).
    if (e.shift && e.key === 'tab') {
      e.preventDefault();
      const elevatedClear = (['yes-bypass-permissions', 'yes-auto-clear-context', 'yes-accept-edits'] as const).find(
        val => options.some(opt => opt.value === val),
      );
      const elevatedKeep = keepContext.options[0]?.value ?? 'yes-default-keep-context';
      void handleResponse(showClearContext ? (elevatedClear ?? 'yes-accept-edits') : elevatedKeep);
      return;
    }
  };

  async function buildApprovalImageBlocks(): Promise<ContentBlockParam[] | undefined> {
    if (!hasImages) return undefined;
    // Official 2.1.352 (#311): resize and preserve images pasted into the plan
    // approval prompt on BOTH approval and rejection paths.
    const blocks = await Promise.all(
      imageAttachments.map(async img => {
        const block: ImageBlockParam = {
          type: 'image',
          source: {
            type: 'base64',
            media_type: (img.mediaType || 'image/png') as Base64ImageSource['media_type'],
            data: img.content,
          },
        };
        const resized = await maybeResizeAndDownsampleImageBlock(block);
        return resized.block;
      }),
    );
    return blocks.length > 0 ? blocks : undefined;
  }

  async function handleResponse(value: ResponseValue): Promise<void> {
    const trimmedFeedback = planFeedback.trim();
    const acceptFeedback = trimmedFeedback || undefined;

    // Ultraplan: reject locally, teleport the plan to CCR as a seed draft.
    if (value === 'ultraplan') {
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: 'ultraplan' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
      });
      onDone();
      onReject();
      toolUseConfirm.onReject('Plan being refined via Ultraplan — please wait for the result.');
      void launchUltraplan({
        blurb: '',
        seedPlan: currentPlan,
        getAppState: store.getState,
        setAppState: store.setState,
        signal: new AbortController().signal,
      })
        .then(msg => messageQueue.enqueuePendingNotification({ value: msg, mode: 'task-notification' }))
        .catch(logError);
      return;
    }

    // V1: pass plan in input. V2: plan is on disk, but if the user edited it
    // via Ctrl+G we pass it through so the tool echoes the edit in tool_result
    // (otherwise the model never sees the user's changes).
    const updatedInput = isV2 && !planEditedLocally ? {} : { plan: currentPlan };

    // If auto was active during plan (from auto mode or opt-in) and NOT going
    // to auto, deactivate auto + restore permissions + fire exit attachment.
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const goingToAuto =
        (value === 'yes-resume-auto-mode' || value === 'yes-auto-clear-context') && isAutoModeGateEnabled();
      // isAutoModeActive() is the authoritative signal — prePlanMode/
      // strippedDangerousRules are stale after transitionPlanAutoMode
      // deactivates mid-plan (would cause duplicate exit attachment).
      const autoWasUsedDuringPlan = autoModeStateModule?.isAutoModeActive() ?? false;
      if (value !== 'no' && !goingToAuto && autoWasUsedDuringPlan) {
        autoModeStateModule?.setAutoModeActive(false);
        setNeedsAutoModeExitAttachment(true);
        setAppState(prev => ({
          ...prev,
          toolPermissionContext: {
            ...restoreDangerousPermissions(prev.toolPermissionContext),
            prePlanMode: undefined,
          },
        }));
      }
    }

    // Clear-context options: set pending plan implementation and reject the dialog
    // The REPL will handle context clear and trigger a fresh query
    // Keep-context options skip this block and go through the normal flow below
    const isResumeAutoOption = feature('TRANSCRIPT_CLASSIFIER') ? value === 'yes-resume-auto-mode' : false;
    const isKeepContextOption =
      value === 'yes-accept-edits-keep-context' || value === 'yes-default-keep-context' || isResumeAutoOption;

    if (value !== 'no') {
      autoNameSessionFromPlan(currentPlan, setAppState, !isKeepContextOption);
    }

    if (value !== 'no' && !isKeepContextOption) {
      // Determine the permission mode based on the selected option
      let mode: PermissionMode = 'default';
      if (value === 'yes-bypass-permissions') {
        mode = 'bypassPermissions';
      } else if (value === 'yes-accept-edits') {
        mode = 'acceptEdits';
      } else if (feature('TRANSCRIPT_CLASSIFIER') && value === 'yes-auto-clear-context' && isAutoModeGateEnabled()) {
        // REPL's processInitialMessage handles stripDangerousPermissions + mode,
        // but does NOT set autoModeActive. Gate-off falls through to 'default'.
        mode = 'auto';
        autoModeStateModule?.setAutoModeActive(true);
      }

      // Log plan exit event
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: true,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
        hasFeedback: !!acceptFeedback,
      });
      logPermissionModeChanged('plan', mode, EXIT_PLAN_MODE_TRIGGER);
      announcePermissionModeChange('plan', mode);

      // Capture the transcript path before context is cleared (session ID will be regenerated)
      const transcriptPath = getTranscriptPath();
      const transcriptHint = `\n\nIf you need specific details from before exiting plan mode (like exact code snippets, error messages, or content you generated), read the full transcript at: ${transcriptPath}`;

      const teamHint = isAgentSwarmsEnabled()
        ? `\n\nIf this plan can be broken down into multiple independent tasks, consider spawning named teammates with the ${AGENT_TOOL_NAME} tool (pass a \`name\`) to parallelize the work.`
        : '';

      const feedbackSuffix = acceptFeedback ? `\n\nUser feedback on this plan: ${acceptFeedback}` : '';
      const approvalImageBlocks = await buildApprovalImageBlocks();
      const planPromptText = `Implement the following plan:\n\n${currentPlan}${transcriptHint}${teamHint}${feedbackSuffix}`;
      const initialContent: string | ContentBlockParam[] =
        approvalImageBlocks && approvalImageBlocks.length > 0
          ? [{ type: 'text', text: planPromptText }, ...approvalImageBlocks]
          : planPromptText;

      setAppState(prev => ({
        ...prev,
        initialMessage: {
          message: {
            ...createUserMessage({
              content: initialContent,
            }),
            planContent: currentPlan,
          },
          clearContext: true,
          mode,
          allowedPrompts,
        },
      }));

      setHasExitedPlanMode(true);
      setNeedsPlanModeExitAttachment(true);
      onDone();
      onReject();
      // Reject the tool use to unblock the query loop
      // The REPL will see pendingInitialQuery and trigger fresh query
      toolUseConfirm.onReject();
      return;
    }

    // Handle auto keep-context option — needs special handling because
    // buildPermissionUpdates keeps auto as 'auto' via toExternalPermissionMode (2.1.207).
    // We set the mode directly via setAppState and sync the bootstrap state.
    if (feature('TRANSCRIPT_CLASSIFIER') && value === 'yes-resume-auto-mode' && isAutoModeGateEnabled()) {
      const mintedResume = resolveExitPlanKeepContextAnswer(
        'yes-resume-auto-mode',
        keepContext,
        updatedInput,
        acceptFeedback,
      );
      if (mintedResume.behavior === 'deny') {
        setHasExitedPlanMode(true);
        setNeedsPlanModeExitAttachment(true);
        onDone();
        toolUseConfirm.onReject(acceptFeedback);
        return;
      }
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: false,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
        hasFeedback: !!acceptFeedback,
      });
      logPermissionModeChanged('plan', 'auto', EXIT_PLAN_MODE_TRIGGER);
      announcePermissionModeChange('plan', 'auto');
      setHasExitedPlanMode(true);
      setNeedsPlanModeExitAttachment(true);
      autoModeStateModule?.setAutoModeActive(true);
      setAppState(prev => ({
        ...prev,
        toolPermissionContext: stripDangerousPermissionsForAutoMode({
          ...prev.toolPermissionContext,
          mode: 'auto',
          prePlanMode: undefined,
        }),
      }));
      const approvalImageBlocks = await buildApprovalImageBlocks();
      onDone();
      toolUseConfirm.onAllow(updatedInput, mintedResume.permissionUpdates ?? [], acceptFeedback, approvalImageBlocks);
      return;
    }

    // DualInk circuit-breaker: resume-auto after gate off → minted default.
    if (value === 'yes-resume-auto-mode' && !(feature('TRANSCRIPT_CLASSIFIER') ? isAutoModeGateEnabled() : false)) {
      const mintedDefault = resolveExitPlanKeepContextAnswer(
        'yes-default-keep-context',
        keepContext,
        updatedInput,
        acceptFeedback,
      );
      const defaultMode = keepContext.keepContextModes['yes-default-keep-context'];
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: false,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
        hasFeedback: !!acceptFeedback,
      });
      if (mintedDefault.behavior === 'deny' || defaultMode === undefined) {
        setHasExitedPlanMode(true);
        setNeedsPlanModeExitAttachment(true);
        onDone();
        toolUseConfirm.onReject(acceptFeedback);
        return;
      }
      logPermissionModeChanged('plan', defaultMode, EXIT_PLAN_MODE_TRIGGER);
      announcePermissionModeChange('plan', defaultMode);
      setHasExitedPlanMode(true);
      setNeedsPlanModeExitAttachment(true);
      const approvalImageBlocks = await buildApprovalImageBlocks();
      onDone();
      toolUseConfirm.onAllow(updatedInput, mintedDefault.permissionUpdates, acceptFeedback, approvalImageBlocks);
      return;
    }

    // densable $cy keep-context: PYe/DPo minted applies. Missing row → deny.
    if (
      value === 'yes-accept-edits-keep-context' ||
      value === 'yes-default-keep-context' ||
      value === 'yes-resume-auto-mode'
    ) {
      const minted = resolveExitPlanKeepContextAnswer(value, keepContext, updatedInput, acceptFeedback);
      const keepContextMode = keepContext.keepContextModes[value];
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        clearContext: false,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
        hasFeedback: !!acceptFeedback,
      });
      if (minted.behavior === 'deny' || keepContextMode === undefined) {
        setHasExitedPlanMode(true);
        setNeedsPlanModeExitAttachment(true);
        onDone();
        toolUseConfirm.onReject(acceptFeedback);
        return;
      }
      logPermissionModeChanged('plan', keepContextMode, EXIT_PLAN_MODE_TRIGGER);
      announcePermissionModeChange('plan', keepContextMode);
      setHasExitedPlanMode(true);
      setNeedsPlanModeExitAttachment(true);
      const approvalImageBlocks = await buildApprovalImageBlocks();
      onDone();
      toolUseConfirm.onAllow(updatedInput, minted.permissionUpdates ?? [], acceptFeedback, approvalImageBlocks);
      return;
    }

    // Handle standard approval options
    const standardModes: Record<string, PermissionMode> = {
      'yes-bypass-permissions': 'bypassPermissions',
      'yes-accept-edits': 'acceptEdits',
    };
    const standardMode = standardModes[value];
    if (standardMode) {
      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
        hasFeedback: !!acceptFeedback,
      });
      setHasExitedPlanMode(true);
      setNeedsPlanModeExitAttachment(true);
      announcePermissionModeChange('plan', standardMode);
      const approvalImageBlocks = await buildApprovalImageBlocks();
      onDone();
      toolUseConfirm.onAllow(
        updatedInput,
        buildPermissionUpdates(standardMode, allowedPrompts),
        acceptFeedback,
        approvalImageBlocks,
      );
      return;
    }

    // Handle 'no' - stay in plan mode
    if (value === 'no') {
      if (!isSubagentPlan && !trimmedFeedback && !hasImages) {
        // No feedback yet - user is still on the input field
        return;
      }

      logEvent('tengu_plan_exit', {
        planLengthChars: currentPlan.length,
        outcome: 'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
        planStructureVariant,
      });

      // densable I3: resize may degrade to text placeholders (ContentBlockParam)
      const imageBlocks = await buildApprovalImageBlocks();

      onDone();
      onReject();
      toolUseConfirm.onReject(trimmedFeedback || (hasImages ? '(See attached image)' : undefined), imageBlocks);
    }
  }

  const editor = getExternalEditor();
  const editorName = editor ? toIDEDisplayName(editor) : null;

  const handleCancelRef = useRef<() => void>(undefined);
  handleCancelRef.current = () => {
    logEvent('tengu_plan_exit', {
      planLengthChars: currentPlan.length,
      outcome: 'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
      planStructureVariant,
    });
    onDone();
    onReject();
    toolUseConfirm.onReject();
  };

  // Official 2.1.328 `TAt = 24`: compact modal threshold for suppressing
  // redundant top border, extra margins, and "Here is Claude's plan:" header.
  const COMPACT_MODAL_ROWS = 24;
  // densable teu: Qae()+tqe() — Select is a flexShrink:0 sibling of the plan
  // ScrollBox. tot.bottom sticky was analog; modal hides bottom so options
  // vanished and Enter was the only remaining key.
  const insideModal = useIsInsideModal();
  const modalScrollViewport = useModalScrollViewport();
  const claimScrollBox = useModalClaimScrollBox();
  const terminalSize = useTerminalSize();
  const { rows: modalRows } = useModalOrTerminalSize(terminalSize);
  const selectRef = useRef<DOMElement | null>(null);
  const [selectHeight, setSelectHeight] = useState(0);
  useLayoutEffect(() => {
    const height = selectRef.current?.yogaNode?.getComputedHeight() ?? 0;
    if (height !== selectHeight) setSelectHeight(height);
  });
  useLayoutEffect(() => {
    if (!claimScrollBox) return;
    claimScrollBox(selectHeight);
    return () => claimScrollBox(null);
  }, [claimScrollBox, selectHeight]);
  // Official 2.1.328 `kn?.attach`: after claimScrollBox claims, ModalScroller
  // skips its inner ScrollBox and this ScrollBox attaches directly to modalScrollViewport.
  const claimed = claimScrollBox != null && modalScrollViewport != null;
  const compactModal = (claimed || insideModal) && modalRows < COMPACT_MODAL_ROWS;
  const modalMarginTop = compactModal ? 0 : 1;
  // leftover tot.bottom sticky — gold 0; clear if a prior session parked JSX.
  useLayoutEffect(() => {
    setStickyFooter?.(null);
    return () => setStickyFooter?.(null);
  }, [setStickyFooter]);
  const planScrollHeight = claimed
    ? Math.max(1, modalRows - selectHeight - 2)
    : Math.max(1, modalRows - selectHeight - 4);

  // Simplified UI for empty plans
  if (isEmpty) {
    function handleEmptyPlanResponse(value: 'yes' | 'no'): void {
      if (value === 'yes') {
        logEvent('tengu_plan_exit', {
          planLengthChars: 0,
          outcome: 'yes-default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
          planStructureVariant,
        });
        if (feature('TRANSCRIPT_CLASSIFIER')) {
          const autoWasUsedDuringPlan = autoModeStateModule?.isAutoModeActive() ?? false;
          if (autoWasUsedDuringPlan) {
            autoModeStateModule?.setAutoModeActive(false);
            setNeedsAutoModeExitAttachment(true);
            setAppState(prev => ({
              ...prev,
              toolPermissionContext: {
                ...restoreDangerousPermissions(prev.toolPermissionContext),
                prePlanMode: undefined,
              },
            }));
          }
        }
        setHasExitedPlanMode(true);
        setNeedsPlanModeExitAttachment(true);
        onDone();
        toolUseConfirm.onAllow({}, [{ type: 'setMode', mode: 'default', destination: 'session' }]);
      } else {
        logEvent('tengu_plan_exit', {
          planLengthChars: 0,
          outcome: 'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
          planStructureVariant,
        });
        onDone();
        onReject();
        toolUseConfirm.onReject();
      }
    }

    return (
      <PermissionDialog
        color="planMode"
        title="Exit plan mode?"
        workerBadge={workerBadge}
        requestSource={resolvedRequestSource}
      >
        <Box flexDirection="column" paddingX={1}>
          <Select
            options={[
              { label: 'Yes', value: 'yes' as const },
              { label: 'No', value: 'no' as const },
            ]}
            onChange={handleEmptyPlanResponse}
            onCancel={() => {
              logEvent('tengu_plan_exit', {
                planLengthChars: 0,
                outcome: 'no' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                interviewPhaseEnabled: isPlanModeInterviewPhaseEnabled(),
                planStructureVariant,
              });
              onDone();
              onReject();
              toolUseConfirm.onReject();
            }}
          />
        </Box>
      </PermissionDialog>
    );
  }

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <ScrollBox
        ref={claimed ? modalScrollViewport?.attach : undefined}
        flexDirection="column"
        height={claimed ? planScrollHeight : undefined}
        stickyScroll={false}
      >
        <PermissionDialog
          color="planMode"
          title="Ready to code?"
          innerPaddingX={0}
          workerBadge={workerBadge}
          requestSource={resolvedRequestSource}
          marginTop={modalMarginTop}
          hideBorder={compactModal}
        >
          <Box flexDirection="column" marginTop={modalMarginTop}>
            {!compactModal && (
              <Box paddingX={1} flexDirection="column">
                <Text>Here is Claude&apos;s plan:</Text>
              </Box>
            )}
            <PermissionOverflowBox marginBottom={1}>
              <Markdown>{currentPlan}</Markdown>
            </PermissionOverflowBox>
            <Box flexDirection="column" paddingX={1}>
              <PermissionRuleExplanation permissionResult={toolUseConfirm.permissionResult} toolType="tool" />
              {isClassifierPermissionsEnabled() && allowedPrompts && allowedPrompts.length > 0 && (
                <Box flexDirection="column" marginBottom={1}>
                  <Text bold>Requested permissions:</Text>
                  {allowedPrompts.map((p, i) => (
                    <Text key={i} dimColor>
                      {'  '}· {p.tool}({PROMPT_PREFIX} {p.prompt})
                    </Text>
                  ))}
                </Box>
              )}
            </Box>
          </Box>
        </PermissionDialog>
      </ScrollBox>
      <Box
        ref={selectRef}
        flexDirection="column"
        borderStyle="round"
        borderColor="planMode"
        borderLeft={false}
        borderRight={false}
        borderBottom={false}
        paddingX={1}
        flexShrink={0}
      >
        <Text dimColor>Claude has written up a plan and is ready to execute. Would you like to proceed?</Text>
        <Box marginTop={modalMarginTop}>
          <Select
            options={options}
            hideIndexes={isSubagentPlan}
            disablePrintableKeybindings={isSubagentPlan}
            declineValue="no"
            stopsAtLastRow
            onChange={handleResponse}
            onCancel={() => handleCancelRef.current?.()}
            onImagePaste={onImagePaste}
            pastedContents={pastedContents}
            onRemoveImage={onRemoveImage}
          />
        </Box>
        {editorName && (
          <Box marginTop={1}>
            <Text>
              <Text dimColor>
                <ConfigurableShortcutHint
                  action="chat:externalEditor"
                  context="Chat"
                  fallback="ctrl+g"
                  description={`edit in ${editorName}`}
                />
                {isV2 && planFilePath ? ` · ${getDisplayPath(planFilePath)}` : null}
              </Text>
              {showSaveMessage && (
                <>
                  <Text dimColor>{' · '}</Text>
                  <Text color="success">
                    <StatusIcon status="success" withSpace />
                    plan saved
                  </Text>
                </>
              )}
            </Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}

/** @internal Exported for testing. */
export function buildPlanApprovalOptions({
  showClearContext,
  usedPercent,
  isAutoModeAvailable,
  isBypassPermissionsModeAvailable,
  keepContext,
  showUltraplan,
  isSubagentPlan = false,
  onFeedbackChange,
}: {
  showClearContext: boolean;
  usedPercent: number | null;
  isAutoModeAvailable: boolean | undefined;
  isBypassPermissionsModeAvailable: boolean | undefined;
  keepContext?: ExitPlanKeepContext;
  showUltraplan?: boolean;
  /** Official 2.1.326 #343: 2-option approval card for subagent plans. */
  isSubagentPlan?: boolean;
  onFeedbackChange: (v: string) => void;
}): OptionWithDescription<ResponseValue>[] {
  if (isSubagentPlan) {
    return [
      {
        label: 'Yes, and switch to default (ask each time) for this session',
        value: 'yes-default-keep-context',
      },
      {
        label: 'No',
        value: 'no',
      },
    ];
  }
  const options: OptionWithDescription<ResponseValue>[] = [];
  const usedLabel = usedPercent !== null ? ` (${usedPercent}% used)` : '';

  if (showClearContext) {
    if (isBypassPermissionsModeAvailable) {
      options.push({
        label: `Yes, clear context${usedLabel} and bypass permissions`,
        value: 'yes-bypass-permissions',
      });
    } else if (feature('TRANSCRIPT_CLASSIFIER') && isAutoModeAvailable) {
      options.push({
        label: `Yes, clear context${usedLabel} and use auto mode`,
        value: 'yes-auto-clear-context',
      });
    } else {
      options.push({
        label: `Yes, clear context${usedLabel} and auto-accept edits`,
        value: 'yes-accept-edits',
      });
    }
  }

  const mintedKeep =
    keepContext ??
    buildExitPlanKeepContext({
      isBypassPermissionsModeAvailable,
      offerResumeAuto: feature('TRANSCRIPT_CLASSIFIER')
        ? offerExitPlanResumeAuto(isAutoModeAvailable, isAutoModeGateEnabled())
        : false,
    });
  for (const row of mintedKeep.options) {
    options.push({ label: row.label, value: row.value });
  }

  if (showUltraplan) {
    options.push({
      label: 'No, refine with Ultraplan in a cloud session',
      value: 'ultraplan',
    });
  }

  options.push({
    type: 'input',
    label: 'No, keep planning',
    value: 'no',
    placeholder: 'Tell Claude what to change',
    description: 'shift+tab to approve with this feedback',
    // Official 2.1.341 (#242): typing while any "Yes" option is selected
    // immediately enters feedback input so words go to Claude as feedback.
    takesTypingFromOtherRows: true,
    takesPasteFromOtherRows: true,
    onChange: onFeedbackChange,
  });

  return options;
}

function getContextUsedPercent(
  usage:
    | {
        input_tokens: number;
        cache_creation_input_tokens?: number | null;
        cache_read_input_tokens?: number | null;
      }
    | undefined,
  permissionMode: PermissionMode,
): number | null {
  if (!usage) return null;
  const runtimeModel = getRuntimeMainLoopModel({
    permissionMode,
    mainLoopModel: getMainLoopModel(),
    exceeds200kTokens: false,
  });
  const contextWindowSize = getContextWindowForModel(runtimeModel, getSdkBetas());
  const { used } = calculateContextPercentages(
    {
      input_tokens: usage.input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    },
    contextWindowSize,
  );
  return used;
}
