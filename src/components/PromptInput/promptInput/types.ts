import type * as React from 'react'
import type { useNotifications } from 'src/context/notifications.js'
import type {
  AppState,
  useAppStateStore,
  useSetAppState,
} from 'src/state/AppState.js'
import type { Command } from '../../../commands.js'
import type { VerificationStatus } from '../../../hooks/useApiKeyVerification.js'
import type { IDESelection } from '../../../hooks/useIdeSelection.js'
import type { MCPServerConnection } from '../../../services/mcp/types.js'
import type { ActiveSpeculationState } from '../../../services/PromptSuggestion/speculation.js'
import type { InProcessTeammateTaskState } from '../../../tasks/InProcessTeammateTask/types.js'
import type { LocalAgentTaskState } from '../../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { ToolPermissionContext } from '../../../Tool.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Message } from '../../../types/message.js'
import type { PromptInputMode, VimMode } from '../../../types/textInputTypes.js'
import type { AutoUpdaterResult } from '../../../utils/autoUpdater.js'
import type { PastedContent } from '../../../utils/config.js'
import type { PromptInputHelpers } from '../../../utils/handlePromptSubmit.js'
import type { PromptChangeOrigin } from '../../../utils/plugins/functionHooksModules.js'
import type { ProcessUserInputContext } from '../../../utils/processUserInput/processUserInput.js'
import type { PromptDraftController } from '../../../utils/promptDraftController.js'
import type { SuggestionItem } from '../PromptInputFooterSuggestions.js'

export type PromptAddNotification = ReturnType<
  typeof useNotifications
>['addNotification']
export type PromptRemoveNotification = ReturnType<
  typeof useNotifications
>['removeNotification']
export type PromptAppStore = ReturnType<typeof useAppStateStore>
export type PromptSetAppState = ReturnType<typeof useSetAppState>
export type TrackAndSetInput = (
  value: string,
  key?: string,
  origin?: PromptChangeOrigin,
) => void
export type PromptSubmitFn = (
  inputParam: string,
  isSubmittingSlashCommand?: boolean,
  submitOptions?: { sendNow?: boolean; queueSubmit?: boolean },
) => Promise<void>

export type StashedPrompt = {
  text: string
  cursorOffset: number
  pastedContents: Record<number, PastedContent>
}

type PromptInputSubmitOptions = {
  fromKeybinding?: boolean
  inputModeOverride?: PromptInputMode
  /**
   * Live paste map from PromptInput dual-write ref. Parent React state can
   * still be {} on the same tick as paste+Enter; without this, images are
   * filtered out in handlePromptSubmit (text-only / swallow).
   */
  pastedContentsOverride?: Record<number, PastedContent>
  /** densable resumesStaleQuotaWait — empty Enter substituted A4f. */
  resumesStaleQuotaWait?: boolean
  sendNow?: boolean
  sendQueuedOnly?: boolean
  queueSubmit?: boolean
  /** densable Vwr — composer Enter only; omitted for sendNow/queueSubmit. */
  composerEnter?: unknown
}

export type SuggestionsState = {
  suggestions: SuggestionItem[]
  selectedSuggestion: number
  commandArgumentHint?: string
}

export type InsertTextHandle = {
  insert: (text: string) => void
  setInputWithCursor: (value: string, cursor: number) => void
  cursorOffset: number
}

export type PromptInputProps = {
  debug: boolean
  ideSelection: IDESelection | undefined
  /** densable M7e abort — T7e hides send-now when null/aborted. */
  abortController?: AbortController | null
  /** densable pop-to-edit `returnIdeSelection`. */
  onRestoreIdeSelection?: (selection: IDESelection | undefined) => void
  /** densable `dismissIdeSelection` — Backspace at offset 0 deletes leadingPill. */
  onDismissIdeSelection?: () => void
  toolPermissionContext: ToolPermissionContext
  setToolPermissionContext: (ctx: ToolPermissionContext) => void
  apiKeyStatus: VerificationStatus
  commands: Command[]
  agents: AgentDefinition[]
  isLoading: boolean
  verbose: boolean
  messages: Message[]
  onAutoUpdaterResult: (result: AutoUpdaterResult) => void
  autoUpdaterResult: AutoUpdaterResult | null
  /**
   * densable P$ / HWe draft controller. When provided, PromptInput
   * subscribes to the controller snapshot for value (and later cursor/
   * mode/pasted). Parent `input`/`onInputChange` remain as a fallback
   * for tests and as a write bridge into the controller.
   */
  draftController?: PromptDraftController
  input: string
  onInputChange: (value: string) => void
  mode: PromptInputMode
  onModeChange: (mode: PromptInputMode) => void
  stashedPrompt: StashedPrompt | undefined
  setStashedPrompt: (value: StashedPrompt | undefined) => void
  submitCount: number
  onShowMessageSelector: () => void
  /** Fullscreen message actions: shift+↑ enters cursor. */
  onMessageActionsEnter?: () => void
  mcpClients: MCPServerConnection[]
  pastedContents: Record<number, PastedContent>
  setPastedContents: React.Dispatch<
    React.SetStateAction<Record<number, PastedContent>>
  >
  vimMode: VimMode
  setVimMode: (mode: VimMode) => void
  showBashesDialog: string | boolean
  setShowBashesDialog: (show: string | boolean) => void
  onExit: () => void
  getToolUseContext: (
    messages: Message[],
    newMessages: Message[],
    abortController: AbortController,
    mainLoopModel: string,
  ) => ProcessUserInputContext
  onSubmit: (
    input: string,
    helpers: PromptInputHelpers,
    speculationAccept?: {
      state: ActiveSpeculationState
      speculationSessionTimeSavedMs: number
      setAppState: (f: (prev: AppState) => AppState) => void
    },
    options?: PromptInputSubmitOptions,
  ) => Promise<void>
  onAgentSubmit?: (
    input: string,
    task: InProcessTeammateTaskState | LocalAgentTaskState,
    helpers: PromptInputHelpers,
    pastedContents?: Record<number, PastedContent>,
  ) => Promise<void>
  /** #7 (2.1.326): actionable hint shown in empty prompt after a failed request. */
  nextStepHint?: string
  isSearchingHistory: boolean
  setIsSearchingHistory: (isSearching: boolean) => void
  onDismissSideQuestion?: () => void
  isSideQuestionVisible?: boolean
  helpOpen: boolean
  setHelpOpen: React.Dispatch<React.SetStateAction<boolean>>
  hasSuppressedDialogs?: boolean
  isDialogParked?: boolean
  isLocalJSXCommandActive?: boolean
  onLeftArrowOnEmpty?: () => void
  takePendingPastes?: () => string[]
  insertTextRef?: React.MutableRefObject<InsertTextHandle | null>
  voiceInterimRange?: { start: number; end: number } | null
}

// densable HWe: wUe=5. Fullscreen text viewport is leftover chrome
// minus footer (can be 0). The tot box itself stays Ne.
export const PROMPT_FOOTER_LINES = 5

export const IDE_LEADING_PILL_MAX_COLUMNS = 32

export const noopSubscribe = (): (() => void) => () => {}

export const nullDraftSnapshot = (): null => null
