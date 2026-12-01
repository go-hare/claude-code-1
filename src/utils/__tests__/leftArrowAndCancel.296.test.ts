import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { readPromptInputSourceTree } from '../../components/PromptInput/__tests__/readPromptInputSourceTree.js'
import { readConfigSourceTree } from '../../components/Settings/__tests__/readConfigSourceTree.js'
import { LEFT_ARROW_STOPPED_TURN_TOAST } from '../leftArrowConfirm.js'

describe('2.1.292-2.1.296 REPL / LeftArrow / Cancel / Config / PromptInput', () => {
  const replSrc = readFileSync(
    join(import.meta.dir, '../../screens/REPL.tsx'),
    'utf8',
  )
  const lifecycleSrc = readFileSync(
    join(import.meta.dir, '../../screens/repl/useReplSessionLifecycle.tsx'),
    'utf8',
  )
  const cancelQueueSrc = readFileSync(
    join(import.meta.dir, '../../screens/repl/useReplCancelAndQueue.ts'),
    'utf8',
  )
  const toolUseContextSrc = readFileSync(
    join(import.meta.dir, '../../screens/repl/useReplToolUseContext.ts'),
    'utf8',
  )
  const leftArrowSrc = readFileSync(
    join(import.meta.dir, '../../screens/repl/useReplLeftArrowAgents.ts'),
    'utf8',
  )
  const turnSrc = readFileSync(
    join(import.meta.dir, '../../screens/repl/runReplTurn.ts'),
    'utf8',
  )
  const cancelSrc = readFileSync(
    join(import.meta.dir, '../../hooks/useCancelRequest.ts'),
    'utf8',
  )
  const configSrc = readConfigSourceTree()
  const promptSrc = readPromptInputSourceTree()

  test('#211 /resume restores plan mode via preparePlanModeRestoreOnInteractiveResume', () => {
    expect(lifecycleSrc).toContain('preparePlanModeRestoreOnInteractiveResume')
    expect(lifecycleSrc).toContain('applyInteractivePlanModeRestore')
  })

  test('#223 takePendingPastes wired from REPL to PromptInput dispatchPasteEvent', () => {
    expect(replSrc).toContain('takePendingPastes={takePendingPastes}')
    expect(promptSrc).toContain('takePendingPastes')
    expect(promptSrc).toContain('dispatchPasteEvent(pending)')
  })

  test('#243 /config Theme menu invokes saveThemeWithConfigSetHook', () => {
    expect(configSrc).toContain('saveThemeWithConfigSetHook')
  })

  test('#349 & #311 stopped turn while defer-armed notifies LEFT_ARROW_STOPPED_TURN_TOAST', () => {
    expect(LEFT_ARROW_STOPPED_TURN_TOAST).toBe(
      'Backgrounding cancelled — the turn was stopped.',
    )
    expect(cancelQueueSrc).toContain('LEFT_ARROW_STOPPED_TURN_TOAST')
    expect(turnSrc).toContain(
      "getAbortReasonMessage(abortController.signal.reason) !== 'background'",
    )
    expect(turnSrc).toContain('LEFT_ARROW_STOPPED_TURN_TOAST')
  })

  test('#378 typed draft cancels defer-arm at loop_top so Claude keeps working in foreground', () => {
    expect(toolUseContextSrc).toContain('tengu_defer_boundary_cancelled_draft')
    expect(toolUseContextSrc).toContain('LEFT_ARROW_IHT_DRAFT_TOAST')
  })

  test('#456 Esc at idle prompt activates on pending /loop wakeup while Ctrl+C leaves it alone', () => {
    expect(cancelSrc).toContain('hasPendingLoopWakeup')
    expect(cancelSrc).toContain(
      'isQuotaAutoResumeEscTarget ||\n      (hasPendingLoopWakeup && !inputValue)',
    )
  })

  test('#518/#519/#547 LeftArrow handoff blocks foreground queue drain, saves queued history, aborts late turns', () => {
    const queueSrc = readFileSync(
      join(import.meta.dir, '../../hooks/useQueueProcessor.ts'),
      'utf8',
    )
    expect(leftArrowSrc).toContain('handOverInFlight.setState(() => true)')
    expect(leftArrowSrc).toContain('handOverInFlight.setState(() => false)')
    expect(queueSrc).toContain(
      'if (handover || handOverInFlight.getSnapshot()) return',
    )
    expect(leftArrowSrc).not.toContain(
      'leftArrowToAgentsFired.current || leftArrowDeferRef.current !== null || leftArrowConfirmOpenRef.current',
    )
    expect(replSrc).not.toContain(
      'leftArrowToAgentsFired.current || leftArrowDeferRef.current !== null || leftArrowConfirmOpenRef.current',
    )
    expect(leftArrowSrc).toContain("lateAc.abort('background')")
    expect(leftArrowSrc).toContain('addToHistory(qCmd.historyEntry)')
  })
})
