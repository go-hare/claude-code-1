/**
 * densable shouldStopBeforeNextApiCall → background_requested (239).
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { readMainSourceTree } from '../../cli/__tests__/readMainSourceTree.js'

const root = join(import.meta.dir, '../..')

describe('shouldStopBeforeNextApiCall → background_requested (239)', () => {
  test('ToolUseContext declares shouldStopBeforeNextApiCall', () => {
    const tool = readFileSync(join(root, 'Tool.ts'), 'utf8')
    expect(tool).toContain('shouldStopBeforeNextApiCall?: () => boolean')
  })

  test('query returns background_requested when hook fires on main', () => {
    const query = readFileSync(join(root, 'query.ts'), 'utf8')
    expect(query).toContain("return { reason: 'background_requested' }")
    expect(query).toContain('shouldStopBeforeNextApiCall?.()')
    expect(query).toContain('!toolUseContext.agentId')
  })

  test('REPL wires Ki hook + onCancel clear + post-query proceed', () => {
    const toolUseContextSrc = readFileSync(
      join(root, 'screens/repl/useReplToolUseContext.ts'),
      'utf8',
    )
    const cancelQueueSrc = readFileSync(
      join(root, 'screens/repl/useReplCancelAndQueue.ts'),
      'utf8',
    )
    const leftArrowSrc = readFileSync(
      join(root, 'screens/repl/useReplLeftArrowAgents.ts'),
      'utf8',
    )
    const turnSrc = readFileSync(
      join(root, 'screens/repl/runReplTurn.ts'),
      'utf8',
    )
    const shouldStopStart = toolUseContextSrc.indexOf(
      'shouldStopBeforeNextApiCall: () => {',
    )
    const shouldStopEnd = toolUseContextSrc.indexOf(
      'taskRegistry,',
      shouldStopStart,
    )
    expect(shouldStopStart).toBeGreaterThan(-1)
    expect(shouldStopEnd).toBeGreaterThan(shouldStopStart)
    const shouldStopBlock = toolUseContextSrc.slice(
      shouldStopStart,
      shouldStopEnd,
    )
    expect(shouldStopBlock).toContain(
      'return leftArrowDeferRef.current !== null',
    )
    expect(cancelQueueSrc).toContain('deferArm.clearCapTimer()')
    expect(cancelQueueSrc).toContain('leftArrowDeferRef.current = null')
    expect(leftArrowSrc).toContain(
      'densable TurnController finally: clearCapTimer on unmount',
    )
    expect(turnSrc).toContain('densable _runImpl post-query')
    expect(turnSrc).toContain('countLeftArrowBlockingQueuedCommands')
    expect(turnSrc).toContain('await K9(W.getSnapshot()')
    expect(turnSrc).toContain('await recordTranscript')
    expect(turnSrc).toContain('const $e = await arm.proceed()')
    expect(turnSrc).toContain("createSystemMessage($e, 'warning')")
    expect(turnSrc).toContain('leftArrowToAgentsFired.current = true')
    expect(turnSrc).toContain('markIdleForkMidTurn()')
    expect(leftArrowSrc).toContain('if (jpt.current || _r.current) return')
    expect(leftArrowSrc).toContain(
      'leftArrowConfirmOpenRef.current = leftArrowConfirm != null',
    )
    expect(turnSrc).toContain('proceed: () => Promise<string>')
    expect(leftArrowSrc).toContain(
      'rewriteLeftArrowViaForAbortController(fe.via, ig)',
    )
    expect(leftArrowSrc).toContain('nh=dtn(...) before Swh/LAc')
    // Order lock: iHt four gates must appear before Ki / dtn / LAc.
    const ihtIdx = leftArrowSrc.indexOf('densable iHt four gates before Ki')
    const kiIdx = leftArrowSrc.indexOf(
      'if Ki.current → second-press while defer-armed',
    )
    const dtnIdx = leftArrowSrc.indexOf('nh=dtn(...) before Swh/LAc')
    const lacIdx = leftArrowSrc.indexOf('if Swh → Ot(Tt) LAc confirm')
    expect(ihtIdx).toBeGreaterThan(-1)
    expect(kiIdx).toBeGreaterThan(ihtIdx)
    expect(dtnIdx).toBeGreaterThan(kiIdx)
    expect(lacIdx).toBeGreaterThan(dtnIdx)
    expect(leftArrowSrc).toContain('evaluateLeftArrowIhtGates')

    // densable post-query refuse → Ss / createSystemMessage (not yi toast)
    expect(turnSrc).toContain('densable post-query refuse')
    expect(turnSrc).toMatch(/createSystemMessage\(\s*`Backgrounding cancelled/)

    // Mu fields must survive REPL → launcher → aAf telemetry
    const launcher = readFileSync(join(root, 'replLauncher.tsx'), 'utf8')
    expect(launcher).toContain(
      'confirmedInterstitial: payload?.confirmedInterstitial',
    )
    expect(launcher).toContain('deferWaitMs: payload?.deferWaitMs')
    expect(launcher).toContain('deferCapFired: payload?.deferCapFired')
    expect(launcher).toContain('alreadyOpened: payload?.alreadyOpened')
    const main = readMainSourceTree()
    expect(main).toContain('replResult.alreadyOpened')
    expect(main).toContain('clearBridgeSessionMetaAfterQpeHandoff')
    expect(leftArrowSrc).toContain('isLeftArrowDaemonDetachOnly()')
    expect(leftArrowSrc).toContain('alreadyOpened: {')
    expect(leftArrowSrc).toContain('short: sessionId.slice(0, 8)')
    const qpeIdx = leftArrowSrc.indexOf('leftArrowToAgentsFired.current = true')
    const daemonIdx = leftArrowSrc.indexOf('isLeftArrowDaemonDetachOnly()')
    const vHyIdx = leftArrowSrc.indexOf('openAgentsViaLeftArrow(snap')
    expect(qpeIdx).toBeGreaterThan(-1)
    expect(daemonIdx).toBeGreaterThan(qpeIdx)
    expect(vHyIdx).toBeGreaterThan(daemonIdx)
    const agents = readFileSync(join(root, 'cli/bg/leftArrowAgents.ts'), 'utf8')
    expect(agents).toContain("logEvent('tengu_open_agents_via_left'")
    expect(agents).toContain('was_empty:')
    expect(agents).toContain('adopted_shells:')
    expect(agents).toContain('prefill_truncated:')
    expect(leftArrowSrc).toContain('inflightCount: handoffInFlight.count')
    expect(leftArrowSrc).toContain('frameLive: checkpoint.frameLive')
    expect(leftArrowSrc).toContain('liveMonitorSlugs: [...monitorsAtPress]')
    expect(agents).toContain('adopted_frame_live: adoptedFrameLive')
    expect(agents).toContain('countUndisclosedFrameLive')
  })
})
