import type React from 'react'
import type { SessionEntry } from '../../cli/bg/engine.js'
import type { SuggestionItem } from '../../components/PromptInput/PromptInputFooterSuggestions.js'
import type { RoutineInfo } from '../../jobs/routines.js'
import type { TemplateInfo } from '../../jobs/templates.js'
import type { Command } from '../../types/command.js'
import type { VimMode } from '../../types/textInputTypes.js'
import type {
  FleetDeleteRefusals,
  FleetPendingJob,
  FleetRemoteJob,
} from '../fleetView/fhFields.js'
import type { FleetFlatRow, FleetImagePaste } from '../fleetView/helpers.js'
import type { FleetDispatchDefaults } from '../fleetView/fleetDispatchDefaults.js'
import type { FleetDraftHandOver } from '../fleetView/useFleetComposerDraftPersistence.js'

export type AgentViewSessionState = {
  /** Per-session arm for densable double-enter force fresh after tYo. */
  forceFreshNextShort: string | null
  /** Per-session restart offer arm (#49). */
  restartOfferedJobId: string | null
  /** densable h.deadEpochOfferedJobId + #u timestamp. */
  deadEpochOfferedJobId: string | null
  deadEpochOfferedAt: number
  /** densable h.deadEpochGoneJobId — gone-row after dead_epoch_transcript_gone. */
  deadEpochGoneJobId: string | null
}

export type ResumePickerEntry = {
  sessionId: string
  title: string
  modified: Date
}

export type ResumePickerState = {
  entries: ResumePickerEntry[] | null
  failed: boolean
  selected: number
}

export type SettingPickerState = {
  setting: 'model' | 'effort' | 'fast'
  options: Array<{ value: string; description?: string }>
  selected: number
}

export type ViewMode = 'list' | 'rename' | 'reply' | 'group'
export type FocusArea = 'list' | 'dispatch'
export type GroupMode = 'state' | 'directory' | 'group'

export type InlineGroupEditing = {
  draft: string
  cursor: number
  selected: boolean
  reserved: boolean
  isNew: boolean
  ungroup: boolean
  addTo?: string
}

export type AgentViewAction =
  | {
      type: 'open'
      sessionId: string
      short: string
      logPath?: string
      forceUnresponsive?: boolean
      replyOnResume?: boolean
      afterNoResponse?: boolean
    }
  | { type: 'done'; resumeHintRequested?: boolean }
  | { type: 'login' }

export type AgentViewAppProps = {
  enteredViaLeftArrow?: boolean
  dispatchExtraArgs?: string[]
  /** densable 2.1.289 dispatchDefaults bag from agents argv. */
  dispatchDefaults?: FleetDispatchDefaults
  cwdFilter?: string
  currentSessionId?: string
  restoreSessionId?: string
  /** Official initialError (J) — attach failure shown after remount. */
  initialError?: string | null
  onAction?: (action: AgentViewAction) => void
}

export type UseAgentViewActionsParams = {
  sessions: SessionEntry[]
  setSessions: React.Dispatch<React.SetStateAction<SessionEntry[]>>
  mainSessions: SessionEntry[]
  flatRows: FleetFlatRow[]
  openableJobs: SessionEntry[]
  selectedIndex: number
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>
  setMouseSelectedIndex: React.Dispatch<React.SetStateAction<number | null>>
  simpleView: boolean
  groupMode: GroupMode
  setGroupMode: React.Dispatch<React.SetStateAction<GroupMode>>
  setDoneCapExpanded: React.Dispatch<React.SetStateAction<boolean>>
  dispatchInput: string
  setDispatchInput: React.Dispatch<React.SetStateAction<string>>
  setCursorOffset: React.Dispatch<React.SetStateAction<number>>
  dispatchMode: 'prompt' | 'bash'
  setDispatchMode: React.Dispatch<React.SetStateAction<'prompt' | 'bash'>>
  setVimMode: React.Dispatch<React.SetStateAction<VimMode>>
  dispatchVimSetModeRef: React.MutableRefObject<(mode: VimMode) => void>
  pastesRef: React.MutableRefObject<Record<number, string>>
  imagePastesRef: React.MutableRefObject<Record<number, FleetImagePaste>>
  pasteIdRef: React.MutableRefObject<number>
  sessionModel: string | undefined
  setSessionModel: React.Dispatch<React.SetStateAction<string | undefined>>
  sessionEffort: string | undefined
  setSessionEffort: React.Dispatch<React.SetStateAction<string | undefined>>
  sessionFastMode: boolean | undefined
  setSessionFastMode: React.Dispatch<React.SetStateAction<boolean | undefined>>
  effectiveDispatchDefaults: FleetDispatchDefaults | undefined
  fleetRelaunchExtraArgs: string[]
  fleetSpawnExtraArgs: string[]
  cwdFilter: string | undefined
  handOverDraft: FleetDraftHandOver
  error: string | null
  setError: React.Dispatch<React.SetStateAction<string | null>>
  setInfo: React.Dispatch<React.SetStateAction<string | null>>
  viewMode: ViewMode
  setViewMode: React.Dispatch<React.SetStateAction<ViewMode>>
  renameValue: string
  setRenameValue: React.Dispatch<React.SetStateAction<string>>
  setRenameCursor: React.Dispatch<React.SetStateAction<number>>
  groupValue: string
  setGroupValue: React.Dispatch<React.SetStateAction<string>>
  setGroupCursor: React.Dispatch<React.SetStateAction<number>>
  setGroupPristine: React.Dispatch<React.SetStateAction<boolean>>
  groupPickIdx: number
  setGroupPickIdx: React.Dispatch<React.SetStateAction<number>>
  matchingGroupSuggestions: string[]
  setResumePicker: React.Dispatch<
    React.SetStateAction<ResumePickerState | null>
  >
  setSettingPicker: React.Dispatch<
    React.SetStateAction<SettingPickerState | null>
  >
  resumePickerGenRef: React.MutableRefObject<number>
  mountedRef: React.MutableRefObject<boolean>
  dispatchingRef: React.MutableRefObject<boolean>
  newSessionOpeningRef: React.MutableRefObject<boolean>
  setNewSessionOpening: React.Dispatch<React.SetStateAction<boolean>>
  newSessionAttemptRef: React.MutableRefObject<number>
  attachingJobIdRef: React.MutableRefObject<string | null>
  commands: Command[]
  fleetTemplates: TemplateInfo[]
  fleetRoutines: RoutineInfo[]
  suggestions: SuggestionItem[]
  setSuggestions: React.Dispatch<React.SetStateAction<SuggestionItem[]>>
  selectedSuggestion: number
  setShowAllAgents: React.Dispatch<React.SetStateAction<boolean>>
  setAgentLastUsed: React.Dispatch<React.SetStateAction<Record<string, number>>>
  terminalHolders: ReadonlyMap<string, number>
  previewOpen: boolean
  helpOpen: boolean
  exitArmed: boolean
  deleteConfirmSessionId: string | null
  setDeleteConfirmSessionId: React.Dispatch<React.SetStateAction<string | null>>
  setUngroupConfirmSessionId: React.Dispatch<
    React.SetStateAction<string | null>
  >
  deletedJobIdsRef: React.MutableRefObject<Set<string>>
  escCancelledDeleteIdsRef: React.MutableRefObject<Set<string>>
  deleteArmIdRef: React.MutableRefObject<string | null>
  clearDeleteArm: () => void
  armDeleteConfirm: (
    sessionId: string,
    opts?: { justKilled?: boolean; ungroup?: boolean },
  ) => void
  tombstoneJob: (session: SessionEntry) => () => void
  setDeleteRefusals: React.Dispatch<React.SetStateAction<FleetDeleteRefusals>>
  setPendings: React.Dispatch<React.SetStateAction<FleetPendingJob[]>>
  refresh: () => Promise<void>
  remoteJobOf: (session: SessionEntry) => FleetRemoteJob | undefined
  stopRemote: (job: FleetRemoteJob) => Promise<void>
  archiveRemote: (job: FleetRemoteJob) => Promise<void>
  pinnedSessionsRef: React.MutableRefObject<Map<string, SessionEntry>>
  userRemovedPinnedRef: React.MutableRefObject<Set<string>>
  markUserRemovedPinned: (session: SessionEntry) => void
  enteredViaLeftArrow: boolean | undefined
  originSessionId: string | undefined
  originSessionPresent: boolean
  forceExit: (opts?: { resumeHintRequested?: boolean }) => void
  onAction?: (action: AgentViewAction) => void
}
