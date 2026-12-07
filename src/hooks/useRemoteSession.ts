import { useCallback, useEffect, useMemo, useRef } from 'react'
import { BoundedUUIDSet } from '../bridge/bridgeMessaging.js'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import type { SpinnerMode } from '../components/Spinner/types.js'
import type { DialogStore } from '../dialog/dialogStore.js'
import type { SDKControlRequest } from '../entrypoints/sdk/controlTypes.js'
import {
  dequeuePermissionConfirm,
  enqueuePermissionConfirm,
} from './toolPermission/PermissionContext.js'
import { isViolinWoodEnabledSync } from '../utils/violinWoodCore.js'
import {
  type RemotePermissionResponse,
  type RemoteSessionConfig,
  type RemoteUserDialogResponse,
  RemoteSessionManager,
} from '../remote/RemoteSessionManager.js'
import { bindServedChannel } from '../services/tools/remoteToolServe.js'
import {
  createSyntheticAssistantMessage,
  createToolStub,
} from '../remote/remotePermissionBridge.js'
import {
  convertSDKMessage,
  isSessionEndMessage,
} from '../remote/sdkMessageAdapter.js'
import { useSetAppState } from '../state/AppState.js'
import type { AppState } from '../state/AppStateStore.js'
import type { Tool } from '../Tool.js'
import { findToolByName } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import type {
  PermissionAskDecision,
  PermissionUpdate,
} from '../types/permissions.js'
import { logForDebugging } from '../utils/debug.js'
import { truncateToWidth } from '../utils/format.js'
import {
  createSystemMessage,
  extractTextContent,
  handleMessageFromStream,
  type StreamingToolUse,
} from '../utils/messages.js'
import { generateSessionTitle } from '../utils/sessionTitle.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'
import { updateSessionTitle } from '../utils/teleport/api.js'
import {
  type RemoteRequestDialog,
  useRemoteUserDialog,
} from './useRemoteUserDialog.js'

// How long to wait for a response before showing a warning
const RESPONSE_TIMEOUT_MS = 60000 // 60 seconds
// Extended timeout during compaction — compact API calls take 5-30s and
// block other SDK messages, so the normal 60s timeout isn't enough when
// compaction itself runs close to the edge.
const COMPACTION_TIMEOUT_MS = 180000 // 3 minutes

type UseRemoteSessionProps = {
  config: RemoteSessionConfig | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  onInit?: (slashCommands: string[]) => void
  setToolUseConfirmQueue: React.Dispatch<React.SetStateAction<ToolUseConfirm[]>>
  /** densable NMs mirror — required for DialogHost (no tip overlay) */
  dialogStore?: DialogStore | null
  tools: Tool[]
  setStreamingToolUses?: React.Dispatch<
    React.SetStateAction<StreamingToolUse[]>
  >
  setStreamMode?: (mode: SpinnerMode) => void
  setInProgressToolUseIDs?: (f: (prev: Set<string>) => Set<string>) => void
  /**
   * densable wEf requestDialog — host for request_user_dialog (EEf).
   * Optional: without it, known kinds cancel (no host) and unknown kinds cancel.
   */
  requestDialog?: RemoteRequestDialog
}

type UseRemoteSessionResult = {
  isRemoteMode: boolean
  sendMessage: (
    content: RemoteMessageContent,
    opts?: { uuid?: string },
  ) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
}

/**
 * Hook for managing a remote CCR session in the REPL.
 *
 * Handles:
 * - WebSocket connection to CCR
 * - Converting SDK messages to REPL messages
 * - Sending user input to CCR via HTTP POST
 * - Permission request/response flow via existing ToolUseConfirm queue
 */
export function useRemoteSession({
  config,
  setMessages,
  setIsLoading,
  onInit,
  setToolUseConfirmQueue,
  dialogStore = null,
  tools,
  setStreamingToolUses,
  setStreamMode,
  setInProgressToolUseIDs,
  requestDialog,
}: UseRemoteSessionProps): UseRemoteSessionResult {
  const isRemoteMode = !!config

  const setAppState = useSetAppState()
  const setConnStatus = useCallback(
    (s: AppState['remoteConnectionStatus']) =>
      setAppState(prev =>
        prev.remoteConnectionStatus === s
          ? prev
          : { ...prev, remoteConnectionStatus: s },
      ),
    [setAppState],
  )

  // densable EEf — must be created before manager so callbacks can dispatch.
  // managerRef is populated in the connect effect; sendResponse reads it live.
  const managerRef = useRef<RemoteSessionManager | null>(null)
  const sendUserDialogResponse = useCallback(
    (requestId: string, result: RemoteUserDialogResponse) => {
      managerRef.current?.respondToUserDialogRequest(requestId, result)
    },
    [],
  )
  const { dispatch: dispatchUserDialog, cancel: cancelUserDialog } =
    useRemoteUserDialog({
      sessionKey: config?.sessionId,
      sendResponse: sendUserDialogResponse,
      requestDialog,
    })
  const dispatchUserDialogRef = useRef(dispatchUserDialog)
  dispatchUserDialogRef.current = dispatchUserDialog
  const cancelUserDialogRef = useRef(cancelUserDialog)
  cancelUserDialogRef.current = cancelUserDialog

  // Event-sourced count of subagents running inside the remote daemon child.
  // The viewer's own AppState.tasks is empty — tasks live in a different
  // process. task_started/task_notification reach us via the bridge WS.
  const runningTaskIdsRef = useRef(new Set<string>())
  const teammatePermissionRequestIdsRef = useRef(new Set<string>())
  const writeTaskCount = useCallback(() => {
    const n = runningTaskIdsRef.current.size
    setAppState(prev =>
      prev.remoteBackgroundTaskCount === n
        ? prev
        : { ...prev, remoteBackgroundTaskCount: n },
    )
  }, [setAppState])

  // Timer for detecting stuck sessions
  const responseTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  // Track whether the remote session is compacting. During compaction the
  // CLI worker is busy with an API call and won't emit messages for a while;
  // use a longer timeout and suppress spurious "unresponsive" warnings.
  const isCompactingRef = useRef(false)

  // Track whether we've already updated the session title (for no-initial-prompt sessions)
  const hasUpdatedTitleRef = useRef(false)

  // UUIDs of user messages we POSTed locally — the WS echoes them back and
  // we must filter them out when convertUserTextMessages is on, or the viewer
  // sees every typed message twice (once from local createUserMessage, once
  // from the echo). A single POST can echo MULTIPLE times with the same uuid:
  // the server may broadcast the POST directly to /subscribe, AND the worker
  // (cowork desktop / CLI daemon) echoes it again on its write path. A
  // delete-on-first-match Set would let the second echo through — use a
  // bounded ring instead. Cap is generous: users don't type 50 messages
  // faster than echoes arrive.
  // NOTE: this does NOT dedup history-vs-live overlap at attach time (nothing
  // seeds the set from history UUIDs; only sendMessage populates it).
  const sentUUIDsRef = useRef(new BoundedUUIDSet(50))

  // Keep a ref to tools so the WebSocket callback doesn't go stale
  const toolsRef = useRef(tools)
  useEffect(() => {
    toolsRef.current = tools
  }, [tools])

  // Initialize and connect to remote session
  useEffect(() => {
    // Skip if not in remote mode
    if (!config) {
      return
    }

    logForDebugging(
      `[useRemoteSession] Initializing for session ${config.sessionId}`,
    )

    // gold `wAt` @206817084 — `h.servedTools===void 0||h.viewerOnly||!Yf()`.
    const servedManager = {
      current: null as RemoteSessionManager | null,
    }
    const boundServed = bindServedChannel({
      sessionId: config.sessionId,
      manager: () => servedManager.current ?? undefined,
      viewerOnly: config.viewerOnly,
      woodOn: isViolinWoodEnabledSync(),
      servedTools: config.servedTools,
    })

    const manager = new RemoteSessionManager(config, {
      ...(boundServed?.callbacks ?? {}),
      onMessage: sdkMessage => {
        const parts = [`type=${sdkMessage.type}`]
        if ('subtype' in sdkMessage)
          parts.push(`subtype=${sdkMessage.subtype as string}`)
        if (sdkMessage.type === 'user') {
          const c = (sdkMessage.message as { content?: unknown } | undefined)
            ?.content
          parts.push(
            `content=${Array.isArray(c) ? c.map(b => b.type).join(',') : typeof c}`,
          )
        }
        logForDebugging(`[useRemoteSession] Received ${parts.join(' ')}`)

        // Clear response timeout on any message received — including the WS
        // echo of our own POST, which acts as a heartbeat. This must run
        // BEFORE the echo filter, or slow-to-stream agents (compaction, cold
        // start) spuriously trip the 60s unresponsive warning + reconnect.
        if (responseTimeoutRef.current) {
          clearTimeout(responseTimeoutRef.current)
          responseTimeoutRef.current = null
        }

        // Echo filter: drop user messages we already added locally before POST.
        // The server and/or worker round-trip our own send back on the WS with
        // the same uuid we passed to sendEventToRemoteSession. DO NOT delete on
        // match — the same uuid can echo more than once (server broadcast +
        // worker echo), and BoundedUUIDSet already caps growth via its ring.
        if (
          sdkMessage.type === 'user' &&
          sdkMessage.uuid &&
          sentUUIDsRef.current.has(sdkMessage.uuid as string)
        ) {
          logForDebugging(
            `[useRemoteSession] Dropping echoed user message ${sdkMessage.uuid as string}`,
          )
          return
        }
        // Handle init message - extract available slash commands
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          // gold @208603826 `Ol?.requestAnnounce("worker_init",{workerEpoch})`
          const epoch = (sdkMessage as { worker_epoch?: unknown }).worker_epoch
          boundServed?.requestAnnounce('worker_init', {
            ...(typeof epoch === 'number' &&
              Number.isSafeInteger(epoch) &&
              epoch > 0 && { workerEpoch: epoch }),
          })
          if (onInit) {
            const slashCommands = sdkMessage.slash_commands as string[]
            logForDebugging(
              `[useRemoteSession] Init received with ${slashCommands.length} slash commands`,
            )
            onInit(slashCommands)
          }
        }

        // Track remote subagent lifecycle for the "N in background" counter.
        // All task types (Agent/teammate/workflow/bash) flow through
        // registerTask() → task_started, and complete via task_notification.
        // Return early — these are status signals, not renderable messages.
        if (sdkMessage.type === 'system') {
          if (sdkMessage.subtype === 'task_started') {
            runningTaskIdsRef.current.add(sdkMessage.task_id as string)
            writeTaskCount()
            return
          }
          if (sdkMessage.subtype === 'task_notification') {
            runningTaskIdsRef.current.delete(sdkMessage.task_id as string)
            writeTaskCount()
            return
          }
          if (sdkMessage.subtype === 'task_progress') {
            return
          }
          // Official 2.1 Host progress patches / mid-turn phrase — not renderable.
          // densable 2.1.211 background_tasks_changed is a level set, not chat.
          if (
            sdkMessage.subtype === 'task_updated' ||
            sdkMessage.subtype === 'task_summary' ||
            sdkMessage.subtype === 'thinking_tokens' ||
            sdkMessage.subtype === 'model_fallback' ||
            sdkMessage.subtype === 'background_tasks_changed'
          ) {
            return
          }
          // Track compaction state. The CLI emits status='compacting' at
          // the start and status=null when done; compact_boundary also
          // signals completion. Repeated 'compacting' status messages
          // (keep-alive ticks) update the ref but don't append to messages.
          if (sdkMessage.subtype === 'status') {
            const wasCompacting = isCompactingRef.current
            isCompactingRef.current = sdkMessage.status === 'compacting'
            if (wasCompacting && isCompactingRef.current) {
              return
            }
          }
          if (sdkMessage.subtype === 'compact_boundary') {
            isCompactingRef.current = false
          }
        }

        // Check if session ended
        if (isSessionEndMessage(sdkMessage)) {
          isCompactingRef.current = false
          setIsLoading(false)
        }

        // Clear in-progress tool_use IDs when their tool_result arrives.
        // Must read the RAW sdkMessage: in non-viewerOnly mode,
        // convertSDKMessage returns {type:'ignored'} for user messages, so the
        // delete would never fire post-conversion. Mirrors the add site below
        // and inProcessRunner.ts; without this the set grows unbounded for the
        // session lifetime (BQ: CCR cohort shows 5.2x higher RSS slope).
        if (setInProgressToolUseIDs && sdkMessage.type === 'user') {
          const content = (
            sdkMessage.message as { content?: unknown } | undefined
          )?.content
          if (Array.isArray(content)) {
            const resultIds: string[] = []
            for (const block of content) {
              if (block.type === 'tool_result') {
                resultIds.push(block.tool_use_id)
              }
            }
            if (resultIds.length > 0) {
              setInProgressToolUseIDs(prev => {
                const next = new Set(prev)
                for (const id of resultIds) next.delete(id)
                return next.size === prev.size ? prev : next
              })
            }
          }
        }

        // Convert SDK message to REPL message. In viewerOnly mode, the
        // remote agent runs BriefTool (SendUserMessage) — its tool_use block
        // renders empty (userFacingName() === ''), actual content is in the
        // tool_result. So we must convert tool_results to render them.
        const converted = convertSDKMessage(
          sdkMessage,
          config.viewerOnly
            ? { convertToolResults: true, convertUserTextMessages: true }
            : undefined,
        )

        if (converted.type === 'message') {
          // When we receive a complete message, clear streaming tool uses
          // since the complete message replaces the partial streaming state
          setStreamingToolUses?.(prev => (prev.length > 0 ? [] : prev))

          // Mark tool_use blocks as in-progress so the UI shows the correct
          // spinner state instead of "Waiting…" (queued). In local sessions,
          // toolOrchestration.ts handles this, but remote sessions receive
          // pre-built assistant messages without running local tool execution.
          if (
            setInProgressToolUseIDs &&
            converted.message.type === 'assistant'
          ) {
            const contentArr = Array.isArray(converted.message.message?.content)
              ? converted.message.message.content
              : []
            const toolUseIds = contentArr
              .filter(block => block.type === 'tool_use')
              .map(block => (block as { id: string }).id)
            if (toolUseIds.length > 0) {
              setInProgressToolUseIDs(prev => {
                const next = new Set(prev)
                for (const id of toolUseIds) {
                  next.add(id)
                }
                return next
              })
            }
          }

          setMessages(prev => [...prev, converted.message])
          // Note: Don't stop loading on assistant messages - the agent may still be
          // working (tool use loops). Loading stops only on session end or permission request.
        } else if (converted.type === 'stream_event') {
          // Process streaming events to update UI in real-time
          if (setStreamingToolUses && setStreamMode) {
            handleMessageFromStream(
              converted.event,
              message => setMessages(prev => [...prev, message]),
              () => {
                // No-op for response length - remote sessions don't track this
                // densable onUpdateLength(deltaChars) ignored in remote viewer
              },
              setStreamMode,
              setStreamingToolUses,
              // densable tombstone — drop from remote viewer transcript
              tombstonedMessage => {
                setMessages(prev =>
                  prev.filter(
                    m =>
                      m !== tombstonedMessage &&
                      m.uuid !== tombstonedMessage.uuid,
                  ),
                )
              },
              undefined, // onStreamingThinking
              undefined, // onApiMetrics
              undefined, // onStreamingText
              undefined, // displayTransform
              // densable yEt onRefusalContinuation — remote viewer has no
              // local MessageDisplay salvage store; drop begin/end safely
              () => {},
              undefined, // streamContext
              // densable yEt control bus — wire in-progress tools when available
              {
                onInProgressToolUseIDs: op => {
                  if (!setInProgressToolUseIDs) return
                  const ids = Array.isArray(op.ids) ? op.ids : []
                  const action = op.action ?? 'set'
                  setInProgressToolUseIDs(prev => {
                    if (action === 'remove') {
                      if (ids.length === 0) return prev
                      const next = new Set(prev)
                      for (const id of ids) next.delete(id)
                      return next
                    }
                    if (action === 'add') {
                      if (ids.length === 0) return prev
                      const next = new Set(prev)
                      for (const id of ids) next.add(id)
                      return next
                    }
                    return new Set(ids)
                  })
                },
              },
            )
          } else {
            logForDebugging(
              `[useRemoteSession] Stream event received but streaming callbacks not provided`,
            )
          }
        }
        // 'ignored' messages are silently dropped
      },
      onPermissionRequest: (request, requestId) => {
        logForDebugging(
          `[useRemoteSession] Permission request for tool: ${request.tool_name}`,
        )

        // Look up the Tool object by name, or create a stub for unknown tools
        const tool =
          findToolByName(toolsRef.current, request.tool_name) ??
          createToolStub(request.tool_name)

        const syntheticMessage = createSyntheticAssistantMessage(
          request,
          requestId,
        )

        const permissionResult: PermissionAskDecision = {
          behavior: 'ask',
          message:
            request.description ?? `${request.tool_name} requires permission`,
          suggestions: request.permission_suggestions as PermissionUpdate[],
          blockedPath: request.blocked_path,
          ...(request.suppress_always_allow_rule !== undefined && {
            suppressAlwaysAllowRule: request.suppress_always_allow_rule,
          }),
        }

        const isTeammatePrompt = Boolean(request.agent_id)
        if (isTeammatePrompt) {
          teammatePermissionRequestIdsRef.current.add(requestId)
          if (request.tool_use_id) {
            teammatePermissionRequestIdsRef.current.add(request.tool_use_id)
          }
        }
        const clearTeammatePromptTracking = () => {
          if (isTeammatePrompt) {
            teammatePermissionRequestIdsRef.current.delete(requestId)
            if (request.tool_use_id) {
              teammatePermissionRequestIdsRef.current.delete(
                request.tool_use_id,
              )
            }
          }
        }

        const toolUseConfirm: ToolUseConfirm = {
          assistantMessage: syntheticMessage,
          tool,
          description:
            request.description ?? `${request.tool_name} requires permission`,
          input: request.input,
          toolUseContext: {} as ToolUseConfirm['toolUseContext'],
          toolUseID: request.tool_use_id,
          permissionResult,
          permissionPromptStartTimeMs: Date.now(),
          onUserInteraction() {
            // No-op for remote — classifier runs on the container
          },
          onAbort() {
            clearTeammatePromptTracking()
            const response: RemotePermissionResponse = {
              behavior: 'deny',
              message: 'User aborted',
            }
            manager.respondToPermissionRequest(requestId, response)
            dequeuePermissionConfirm(
              setToolUseConfirmQueue,
              dialogStore,
              request.tool_use_id,
            )
          },
          onAllow(updatedInput, _permissionUpdates, _feedback) {
            clearTeammatePromptTracking()
            const response: RemotePermissionResponse = {
              behavior: 'allow',
              updatedInput,
            }
            manager.respondToPermissionRequest(requestId, response)
            dequeuePermissionConfirm(
              setToolUseConfirmQueue,
              dialogStore,
              request.tool_use_id,
            )
            // Resume loading indicator after approving (main thread only;
            // teammate prompts with `agent_id` must not flip main-thread loading).
            if (!isTeammatePrompt) {
              setIsLoading(true)
            }
          },
          onReject(feedback?: string) {
            clearTeammatePromptTracking()
            const response: RemotePermissionResponse = {
              behavior: 'deny',
              message: feedback ?? 'User denied permission',
            }
            manager.respondToPermissionRequest(requestId, response)
            dequeuePermissionConfirm(
              setToolUseConfirmQueue,
              dialogStore,
              request.tool_use_id,
            )
          },
          async recheckPermission() {
            // No-op for remote — permission state is on the container
          },
        }

        // densable gPs → NMs: mirror into DialogStore (not tip overlay)
        enqueuePermissionConfirm(
          setToolUseConfirmQueue,
          dialogStore,
          toolUseConfirm,
        )
        // Pause loading indicator while waiting for permission (main thread only).
        if (!isTeammatePrompt) {
          setIsLoading(false)
        }
      },
      onPermissionCancelled: (requestId, toolUseId) => {
        logForDebugging(
          `[useRemoteSession] Permission request cancelled: ${requestId}`,
        )
        const idToRemove = toolUseId ?? requestId
        const wasTeammatePrompt =
          teammatePermissionRequestIdsRef.current.delete(requestId) ||
          (toolUseId !== undefined &&
            teammatePermissionRequestIdsRef.current.delete(toolUseId))
        if (toolUseId !== undefined) {
          teammatePermissionRequestIdsRef.current.delete(toolUseId)
        }
        dequeuePermissionConfirm(
          setToolUseConfirmQueue,
          dialogStore,
          idToRemove,
        )
        if (!wasTeammatePrompt) {
          setIsLoading(true)
        }
      },
      // densable onUserDialogRequest / onUserDialogCancelled (EEf via Lt/Tt)
      onUserDialogRequest: (request, requestId) => {
        logForDebugging(
          `[useRemoteSession] User dialog request: ${request.dialog_kind}`,
        )
        setIsLoading(false)
        // densable: viewerOnly does not dispatch host dialog (still parks in RSM)
        if (config.viewerOnly) return
        const envelope: SDKControlRequest = {
          type: 'control_request',
          request_id: requestId,
          request,
        }
        dispatchUserDialogRef.current(envelope)
      },
      onUserDialogCancelled: requestId => {
        logForDebugging(
          `[useRemoteSession] User dialog request cancelled: ${requestId}`,
        )
        cancelUserDialogRef.current(requestId)
      },
      onConnected: () => {
        logForDebugging('[useRemoteSession] Connected')
        setConnStatus('connected')
      },
      onReconnecting: () => {
        logForDebugging('[useRemoteSession] Reconnecting')
        setConnStatus('reconnecting')
        // WS gap = we may miss task_notification events. Clear rather than
        // drift high forever. Undercounts tasks that span the gap; accepted.
        runningTaskIdsRef.current.clear()
        writeTaskCount()
        // Same for tool_use IDs: missed tool_result during the gap would
        // leave stale spinner state forever.
        setInProgressToolUseIDs?.(prev => (prev.size > 0 ? new Set() : prev))
      },
      onDisconnected: () => {
        logForDebugging('[useRemoteSession] Disconnected')
        setConnStatus('disconnected')
        setIsLoading(false)
        runningTaskIdsRef.current.clear()
        writeTaskCount()
        setInProgressToolUseIDs?.(prev => (prev.size > 0 ? new Set() : prev))
      },
      onError: error => {
        logForDebugging(`[useRemoteSession] Error: ${error.message}`)
      },
    })

    managerRef.current = manager
    servedManager.current = manager
    manager.connect()

    return () => {
      logForDebugging('[useRemoteSession] Cleanup - disconnecting')
      boundServed?.close()
      // Clear any pending timeout
      if (responseTimeoutRef.current) {
        clearTimeout(responseTimeoutRef.current)
        responseTimeoutRef.current = null
      }
      manager.disconnect()
      managerRef.current = null
    }
  }, [
    config,
    setMessages,
    setIsLoading,
    onInit,
    setToolUseConfirmQueue,
    dialogStore,
    setStreamingToolUses,
    setStreamMode,
    setInProgressToolUseIDs,
    setConnStatus,
    writeTaskCount,
    // requestDialog is read via useRemoteUserDialog refs; manager rebuild
    // not required when only the host function identity changes.
  ])

  // Send a user message to the remote session
  const sendMessage = useCallback(
    async (
      content: RemoteMessageContent,
      opts?: { uuid?: string },
    ): Promise<boolean> => {
      const manager = managerRef.current
      if (!manager) {
        logForDebugging('[useRemoteSession] Cannot send - no manager')
        return false
      }

      // Clear any existing timeout
      if (responseTimeoutRef.current) {
        clearTimeout(responseTimeoutRef.current)
      }

      setIsLoading(true)

      // Track locally-added message UUIDs so the WS echo can be filtered.
      // Must record BEFORE the POST to close the race where the echo arrives
      // before the POST promise resolves.
      if (opts?.uuid) sentUUIDsRef.current.add(opts.uuid)

      // densable RSM returns {ok, reason?}; public hook still exposes boolean.
      const result = await manager.sendMessage(content, opts)

      if (!result.ok) {
        // No need to undo the pre-POST add — BoundedUUIDSet's ring evicts it.
        setIsLoading(false)
        return false
      }

      // Update the session title after the first message when no initial prompt was provided.
      // This gives the session a meaningful title on claude.ai instead of "Background task".
      // Skip in viewerOnly mode — the remote agent owns the session title.
      if (
        !hasUpdatedTitleRef.current &&
        config &&
        !config.hasInitialPrompt &&
        !config.viewerOnly
      ) {
        hasUpdatedTitleRef.current = true
        const sessionId = config.sessionId
        // Extract plain text from content (may be string or content block array)
        const description =
          typeof content === 'string'
            ? content
            : extractTextContent(content, ' ')
        if (description) {
          // generateSessionTitle never rejects (wraps body in try/catch,
          // returns null on failure), so no .catch needed on this chain.
          void generateSessionTitle(
            description,
            new AbortController().signal,
          ).then(title => {
            void updateSessionTitle(
              sessionId,
              title ?? truncateToWidth(description, 75),
            )
          })
        }
      }

      // Start timeout to detect stuck sessions. Skip in viewerOnly mode —
      // the remote agent may be idle-shut and take >60s to respawn.
      // Use a longer timeout when the remote session is compacting, since
      // the CLI worker is busy with an API call and won't emit messages.
      if (!config?.viewerOnly) {
        const timeoutMs = isCompactingRef.current
          ? COMPACTION_TIMEOUT_MS
          : RESPONSE_TIMEOUT_MS
        responseTimeoutRef.current = setTimeout(
          (setMessages, manager) => {
            logForDebugging(
              '[useRemoteSession] Response timeout - attempting reconnect',
            )
            // Add a warning message to the conversation
            const warningMessage = createSystemMessage(
              'Remote session may be unresponsive. Attempting to reconnect…',
              'warning',
            )
            setMessages(prev => [...prev, warningMessage])

            // Attempt to reconnect the WebSocket - the subscription may have become stale
            manager.reconnect()
          },
          timeoutMs,
          setMessages,
          manager,
        )
      }

      return true
    },
    [config, setIsLoading, setMessages],
  )

  // Cancel the current request on the remote session
  const cancelRequest = useCallback(() => {
    // Clear any pending timeout
    if (responseTimeoutRef.current) {
      clearTimeout(responseTimeoutRef.current)
      responseTimeoutRef.current = null
    }

    // Send interrupt signal to CCR. Skip in viewerOnly mode — Ctrl+C
    // should never interrupt the remote agent.
    if (!config?.viewerOnly) {
      managerRef.current?.cancelSession()
    }

    setIsLoading(false)
  }, [config, setIsLoading])

  // Disconnect from the session
  const disconnect = useCallback(() => {
    // Clear any pending timeout
    if (responseTimeoutRef.current) {
      clearTimeout(responseTimeoutRef.current)
      responseTimeoutRef.current = null
    }
    managerRef.current?.disconnect()
    managerRef.current = null
  }, [])

  // All four fields are already stable (boolean derived from a prop that
  // doesn't change mid-session, three useCallbacks with stable deps). The
  // result object is consumed by REPL's onSubmit useCallback deps — without
  // memoization the fresh literal invalidates onSubmit on every REPL render,
  // which in turn churns PromptInput's props and downstream memoization.
  return useMemo(
    () => ({ isRemoteMode, sendMessage, cancelRequest, disconnect }),
    [isRemoteMode, sendMessage, cancelRequest, disconnect],
  )
}
