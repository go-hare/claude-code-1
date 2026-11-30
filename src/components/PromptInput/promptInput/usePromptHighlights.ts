import { feature } from 'bun:bundle'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { type AppState, useAppState } from 'src/state/AppState.js'
import {
  AGENT_COLOR_TO_THEME_COLOR,
  type AgentColorName,
} from 'src/tools/AgentTool/agentColorManager.js'
import { findBuddyTriggerPositions } from '../../../buddy/useBuddyNotification.js'
import { type Command, hasCommand } from '../../../commands.js'
import { isUltrareviewEnabled } from '../../../commands/review/ultrareviewEnabled.js'
import { parseReferences } from '../../../history.js'
import type { PromptInputMode } from '../../../types/textInputTypes.js'
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js'
import { findBtwTriggerPositions } from '../../../utils/sideQuestion.js'
import {
  mergeSpellcheckHighlights,
  useSpellcheckHighlights,
} from '../../../utils/spellcheck/index.js'
import { findSlashCommandPositions } from '../../../utils/suggestions/commandSuggestions.js'
import {
  findSlackChannelPositions,
  getKnownChannelsVersion,
  hasSlackMcpServer,
  subscribeKnownChannels,
} from '../../../utils/suggestions/slackChannelSuggestions.js'
import type { TextHighlight } from '../../../utils/textHighlighting.js'
import type { Theme } from '../../../utils/theme.js'
import {
  findThinkingTriggerPositions,
  getRainbowColor,
  isUltrathinkEnabled,
} from '../../../utils/thinking.js'
import { findTokenBudgetPositions } from '../../../utils/tokenBudget.js'
import {
  findUltraplanTriggerPositions,
  isUltraplanProductEnabled,
} from '../../../utils/ultraplanKeyword.js'
import { findUltrareviewTriggerPositions } from '../../../utils/workflowKeyword.js'
import { getValueFromInput } from '../inputModes.js'
import type {
  PromptAddNotification,
  PromptAppStore,
  PromptRemoveNotification,
} from './types.js'

type UsePromptHighlightsParams = {
  input: string
  cursorOffset: number
  setCursorOffset: (offset: number) => void
  mode: PromptInputMode
  isModalOverlayActive: boolean
  commands: Command[]
  teamContext: AppState['teamContext']
  isSearchingHistory: boolean
  historyMatch: { display: string } | string | undefined
  historyFailedMatch: boolean
  historyQuery: string
  voiceInterimRange?: { start: number; end: number } | null
  store: PromptAppStore
  addNotification: PromptAddNotification
  removeNotification: PromptRemoveNotification
}

export function usePromptHighlights({
  input,
  cursorOffset,
  setCursorOffset,
  mode,
  isModalOverlayActive,
  commands,
  teamContext,
  isSearchingHistory,
  historyMatch,
  historyFailedMatch,
  historyQuery,
  voiceInterimRange,
  store,
  addNotification,
  removeNotification,
}: UsePromptHighlightsParams): {
  combinedHighlights: TextHighlight[]
  cursorAtImageChip: boolean
} {
  const displayedValue = useMemo(
    () =>
      isSearchingHistory && historyMatch
        ? getValueFromInput(
            typeof historyMatch === 'string'
              ? historyMatch
              : historyMatch.display,
          )
        : input,
    [isSearchingHistory, historyMatch, input],
  )

  const thinkTriggers = useMemo(
    () => findThinkingTriggerPositions(displayedValue),
    [displayedValue],
  )

  const ultraplanSessionUrl = useAppState(s => s.ultraplanSessionUrl)
  const ultraplanLaunching = useAppState(s => s.ultraplanLaunching)
  const ultraplanTriggers = useMemo(
    () =>
      isUltraplanProductEnabled() && !ultraplanSessionUrl && !ultraplanLaunching
        ? findUltraplanTriggerPositions(displayedValue)
        : [],
    [displayedValue, ultraplanSessionUrl, ultraplanLaunching],
  )

  const ultrareviewTriggers = useMemo(
    () =>
      isUltrareviewEnabled()
        ? findUltrareviewTriggerPositions(displayedValue)
        : [],
    [displayedValue],
  )

  const btwTriggers = useMemo(
    () => findBtwTriggerPositions(displayedValue),
    [displayedValue],
  )

  const buddyTriggers = useMemo(
    () => findBuddyTriggerPositions(displayedValue),
    [displayedValue],
  )

  const slashCommandTriggers = useMemo(() => {
    const positions = findSlashCommandPositions(displayedValue)
    // Only highlight valid commands
    return positions.filter(pos => {
      const commandName = displayedValue.slice(pos.start + 1, pos.end) // +1 to skip "/"
      return hasCommand(commandName, commands)
    })
  }, [displayedValue, commands])

  const tokenBudgetTriggers = useMemo(
    () =>
      feature('TOKEN_BUDGET') ? findTokenBudgetPositions(displayedValue) : [],
    [displayedValue],
  )

  const knownChannelsVersion = useSyncExternalStore(
    subscribeKnownChannels,
    getKnownChannelsVersion,
  )
  const slackChannelTriggers = useMemo(
    () =>
      hasSlackMcpServer(store.getState().mcp.clients)
        ? findSlackChannelPositions(displayedValue)
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- store is a stable ref
    [displayedValue, knownChannelsVersion],
  )

  // Find @name mentions and highlight with team member's color
  const memberMentionHighlights = useMemo((): Array<{
    start: number
    end: number
    themeColor: keyof Theme
  }> => {
    if (!isAgentSwarmsEnabled()) return []
    if (!teamContext?.teammates) return []

    const highlights: Array<{
      start: number
      end: number
      themeColor: keyof Theme
    }> = []
    const members = teamContext.teammates
    if (!members) return highlights

    // Find all @name patterns in the input
    const regex = /(^|\s)@([\w-]+)/g
    const memberValues = Object.values(members)
    let match
    while ((match = regex.exec(displayedValue)) !== null) {
      const leadingSpace = match[1] ?? ''
      const nameStart = match.index + leadingSpace.length
      const fullMatch = match[0].trimStart()
      const name = match[2]

      // Check if this name matches a team member
      const member = memberValues.find(t => t.name === name)
      if (member?.color) {
        const themeColor =
          AGENT_COLOR_TO_THEME_COLOR[member.color as AgentColorName]
        if (themeColor) {
          highlights.push({
            start: nameStart,
            end: nameStart + fullMatch.length,
            themeColor,
          })
        }
      }
    }
    return highlights
  }, [displayedValue, teamContext])

  const imageRefPositions = useMemo(
    () =>
      parseReferences(displayedValue)
        .filter(r => r.match.startsWith('[Image'))
        .map(r => ({ start: r.index, end: r.index + r.match.length })),
    [displayedValue],
  )

  // chip.start is the "selected" state: the inverted chip IS the cursor.
  // chip.end stays a normal position so you can park the cursor right after
  // `]` like any other character.
  const cursorAtImageChip = imageRefPositions.some(
    r => r.start === cursorOffset,
  )

  // up/down movement or a fullscreen click can land the cursor strictly
  // inside a chip; snap to the nearer boundary so it's never editable
  // char-by-char.
  useEffect(() => {
    const inside = imageRefPositions.find(
      r => cursorOffset > r.start && cursorOffset < r.end,
    )
    if (inside) {
      const mid = (inside.start + inside.end) / 2
      setCursorOffset(cursorOffset < mid ? inside.start : inside.end)
    }
  }, [cursorOffset, imageRefPositions, setCursorOffset])

  // densable 2.1.235 #1 — underline misspellings (aspell/hunspell/ispell).
  // Gold UI: active only in prompt mode (not bash/slash) and when no modal overlay.
  const spellcheckHighlights = useSpellcheckHighlights({
    text: input,
    cursorOffset,
    active: mode === 'prompt' && !isModalOverlayActive,
    placeholders: imageRefPositions.map(ref => ({
      index: ref.start,
      match: input.slice(ref.start, ref.end),
    })),
  })

  const combinedHighlights = useMemo((): TextHighlight[] => {
    const highlights: TextHighlight[] = []

    // Invert the [Image #N] chip when the cursor is at chip.start (the
    // "selected" state) so backspace-to-delete is visually obvious.
    for (const ref of imageRefPositions) {
      if (cursorOffset === ref.start) {
        highlights.push({
          start: ref.start,
          end: ref.end,
          color: undefined,
          inverse: true,
          priority: 8,
        })
      }
    }

    if (isSearchingHistory && historyMatch && !historyFailedMatch) {
      highlights.push({
        start: cursorOffset,
        end: cursorOffset + historyQuery.length,
        color: 'warning',
        priority: 20,
      })
    }

    // Add "btw" highlighting (solid yellow)
    for (const trigger of btwTriggers) {
      highlights.push({
        start: trigger.start,
        end: trigger.end,
        color: 'warning',
        priority: 15,
      })
    }

    // Add /command highlighting (blue)
    for (const trigger of slashCommandTriggers) {
      highlights.push({
        start: trigger.start,
        end: trigger.end,
        color: 'suggestion',
        priority: 5,
      })
    }

    // Add token budget highlighting (blue)
    for (const trigger of tokenBudgetTriggers) {
      highlights.push({
        start: trigger.start,
        end: trigger.end,
        color: 'suggestion',
        priority: 5,
      })
    }

    for (const trigger of slackChannelTriggers) {
      highlights.push({
        start: trigger.start,
        end: trigger.end,
        color: 'suggestion',
        priority: 5,
      })
    }

    // Add @name highlighting with team member's color
    for (const mention of memberMentionHighlights) {
      highlights.push({
        start: mention.start,
        end: mention.end,
        color: mention.themeColor,
        priority: 5,
      })
    }

    // Dim interim voice dictation text
    if (voiceInterimRange) {
      highlights.push({
        start: voiceInterimRange.start,
        end: voiceInterimRange.end,
        color: undefined,
        dimColor: true,
        priority: 1,
      })
    }

    // Rainbow highlighting for ultrathink keyword (per-character cycling colors)
    if (isUltrathinkEnabled()) {
      for (const trigger of thinkTriggers) {
        for (let i = trigger.start; i < trigger.end; i++) {
          highlights.push({
            start: i,
            end: i + 1,
            color: getRainbowColor(i - trigger.start),
            shimmerColor: getRainbowColor(i - trigger.start, true),
            priority: 10,
          })
        }
      }
    }

    // Same rainbow treatment for the ultraplan keyword
    for (const trigger of ultraplanTriggers) {
      for (let i = trigger.start; i < trigger.end; i++) {
        highlights.push({
          start: i,
          end: i + 1,
          color: getRainbowColor(i - trigger.start),
          shimmerColor: getRainbowColor(i - trigger.start, true),
          priority: 10,
        })
      }
    }

    // Same rainbow treatment for the ultrareview keyword
    for (const trigger of ultrareviewTriggers) {
      for (let i = trigger.start; i < trigger.end; i++) {
        highlights.push({
          start: i,
          end: i + 1,
          color: getRainbowColor(i - trigger.start),
          shimmerColor: getRainbowColor(i - trigger.start, true),
          priority: 10,
        })
      }
    }

    // Rainbow for /buddy
    for (const trigger of buddyTriggers) {
      for (let i = trigger.start; i < trigger.end; i++) {
        highlights.push({
          start: i,
          end: i + 1,
          color: getRainbowColor(i - trigger.start),
          shimmerColor: getRainbowColor(i - trigger.start, true),
          priority: 10,
        })
      }
    }

    // densable fhg — spellcheck underlines fill gaps (priority 2).
    return mergeSpellcheckHighlights(highlights, spellcheckHighlights)
  }, [
    isSearchingHistory,
    historyQuery,
    historyMatch,
    historyFailedMatch,
    cursorOffset,
    btwTriggers,
    imageRefPositions,
    memberMentionHighlights,
    slashCommandTriggers,
    tokenBudgetTriggers,
    slackChannelTriggers,
    displayedValue,
    voiceInterimRange,
    thinkTriggers,
    ultraplanTriggers,
    ultrareviewTriggers,
    buddyTriggers,
    spellcheckHighlights,
  ])

  // Show ultrathink notification
  useEffect(() => {
    if (thinkTriggers.length && isUltrathinkEnabled()) {
      addNotification({
        key: 'ultrathink-active',
        kind: 'feedback',
        text: 'Deeper reasoning requested for this turn',
        priority: 'immediate',
        timeoutMs: 5000,
      })
    } else {
      removeNotification('ultrathink-active')
    }
  }, [addNotification, removeNotification, thinkTriggers.length])

  useEffect(() => {
    if (isUltraplanProductEnabled() && ultraplanTriggers.length) {
      addNotification({
        key: 'ultraplan-active',
        kind: 'feedback',
        text: 'This prompt will launch an ultraplan cloud session',
        priority: 'immediate',
        timeoutMs: 5000,
      })
    } else {
      removeNotification('ultraplan-active')
    }
  }, [addNotification, removeNotification, ultraplanTriggers.length])

  useEffect(() => {
    if (isUltrareviewEnabled() && ultrareviewTriggers.length) {
      addNotification({
        key: 'ultrareview-active',
        kind: 'contextual',
        text: 'Run /code-review ultra after Claude finishes to review these changes in the cloud',
        priority: 'immediate',
        timeoutMs: 5000,
      })
    }
  }, [addNotification, ultrareviewTriggers.length])

  return {
    combinedHighlights,
    cursorAtImageChip,
  }
}
