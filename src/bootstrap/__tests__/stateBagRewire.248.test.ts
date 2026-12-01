/**
 * densable 2.1.248 leftover STATE → n() sibling bag rewires.
 * Locks getters/setters that already mint official bags; residuals stay on STATE.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

import {
  getBootstrapSession,
  getBootstrapSessionHost,
} from '../../utils/sessionHost.js'
import {
  addSessionCronTask,
  addSlowOperation,
  consumePostCompaction,
  flushInteractionTime,
  getBudgetContinuationCount,
  getCachedClaudeMdContent,
  getCurrentTurnTokenBudget,
  getIsRemoteMode,
  getLastInteractionTime,
  getLastMainRequestId,
  getMainLoopBusy,
  getRegisteredHooks,
  getSessionCronTasks,
  getSlowOperations,
  getTeleportedSessionInfo,
  getTotalCostUSD,
  hasUnknownModelCost,
  incrementBudgetContinuationCount,
  markFirstTeleportMessageLogged,
  markPostCompaction,
  onInteraction,
  registerHookCallbacks,
  removeSessionCronTasks,
  resetCostState,
  resetStateForTests,
  setCachedClaudeMdContent,
  setCostStateForRestore,
  setHasUnknownModelCost,
  setIsRemoteMode,
  setLastMainRequestId,
  setMainLoopBusy,
  setMainLoopModelOverride,
  setTeleportedSessionInfo,
  snapshotOutputTokensForTurn,
  updateLastInteractionTime,
} from '../state.js'

const stateFile = (name: string) =>
  readFileSync(join(import.meta.dir, '../state', name), 'utf8')

const allStateSrc = () => {
  const dir = join(import.meta.dir, '../state')
  return [
    readFileSync(join(import.meta.dir, '../state.ts'), 'utf8'),
    ...readdirSync(dir)
      .filter(f => f.endsWith('.ts'))
      .sort()
      .map(f => readFileSync(join(dir, f), 'utf8')),
  ].join('\n')
}

describe('248 leftover STATE bag rewires', () => {
  afterEach(() => {
    resetStateForTests()
  })

  test('interaction time + onInteraction go through userPresence', () => {
    const src = stateFile('surfaceAndPresence.ts')
    const allSrc = allStateSrc()
    expect(src).toContain(
      'getBootstrapSession().userPresence.recordInteraction(immediate)',
    )
    expect(src).toContain('getBootstrapSession().userPresence.flushIfDirty()')
    expect(src).toContain(
      'getBootstrapSession().userPresence.interactionFired.subscribe(listener)',
    )
    expect(allSrc).not.toContain('STATE.lastInteractionTime')
    expect(allSrc).not.toContain('interactionSignal')

    const before = getLastInteractionTime()
    let fired = 0
    const unsub = onInteraction(() => {
      fired++
    })
    updateLastInteractionTime()
    expect(getLastInteractionTime()).toBe(before)
    flushInteractionTime()
    expect(getLastInteractionTime()).toBeGreaterThanOrEqual(before)
    expect(fired).toBe(1)
    updateLastInteractionTime(true)
    expect(fired).toBe(2)
    expect(getBootstrapSession().userPresence.lastInteractionTime()).toBe(
      getLastInteractionTime(),
    )
    unsub()
  })

  test('mainLoopBusy reads/writes surfaceCapabilities only', () => {
    expect(getMainLoopBusy()).toBe(false)
    setMainLoopBusy(true)
    expect(getBootstrapSession().surfaceCapabilities.mainLoopBusy()).toBe(true)
    expect(getMainLoopBusy()).toBe(true)
    setMainLoopBusy(false)
    expect(allStateSrc()).not.toMatch(/STATE\.mainLoopBusy\s*=/)
  })

  test('sessionCronTasks dual-write cut; getters read sessionCron', () => {
    const allSrc = allStateSrc()
    expect(allSrc).not.toContain('STATE.sessionCronTasks')
    expect(allSrc).not.toContain('STATE.loopChainStartedAt')
    addSessionCronTask({
      id: 't1',
      cron: '* * * * *',
      prompt: 'wake',
      createdAt: Date.now(),
    })
    expect(getSessionCronTasks()).toHaveLength(1)
    expect(getBootstrapSession().sessionCron.tasks()).toHaveLength(1)
    expect(removeSessionCronTasks(['t1'])).toBe(1)
    expect(getSessionCronTasks()).toHaveLength(0)
  })

  test('cachedClaudeMdContent + teleportedSessionInfo on sessionFlags', () => {
    const allSrc = allStateSrc()
    expect(allSrc).not.toContain('STATE.cachedClaudeMdContent')
    expect(allSrc).not.toContain('STATE.teleportedSessionInfo')

    setCachedClaudeMdContent('# hi')
    expect(getCachedClaudeMdContent()).toBe('# hi')
    expect(getBootstrapSession().sessionFlags.cachedClaudeMdContent()).toBe(
      '# hi',
    )

    setTeleportedSessionInfo({ sessionId: 'session_abc' })
    const info = getTeleportedSessionInfo()
    expect(info?.isTeleported).toBe(true)
    expect(info?.hasLoggedFirstMessage).toBe(false)
    markFirstTeleportMessageLogged()
    expect(getTeleportedSessionInfo()?.hasLoggedFirstMessage).toBe(true)
    expect(
      getBootstrapSession().sessionFlags.teleportedSessionInfo()
        ?.hasLoggedFirstMessage,
    ).toBe(true)
  })

  test('registeredHooks live on hookRegistry holder only', () => {
    expect(allStateSrc()).not.toMatch(/STATE\.registeredHooks\s*=/)
    registerHookCallbacks({
      PreToolUse: [{ matcher: 'Bash', hooks: [] }],
    } as never)
    expect(getRegisteredHooks()?.PreToolUse).toHaveLength(1)
    expect(
      (
        getBootstrapSession().hookRegistry.holder() as {
          registeredHooks: { PreToolUse?: unknown[] } | null
        }
      ).registeredHooks?.PreToolUse,
    ).toHaveLength(1)
  })

  test('cost getters read costLedger; reset/restore cut dead STATE writes', () => {
    const src = stateFile('costAndBudget.ts')
    const allSrc = allStateSrc()
    expect(src).toContain('s.costLedger.reset(s.id)')
    expect(src).toContain('costLedger.restore({')
    expect(allSrc).not.toMatch(/STATE\.totalCostUSD\s*=/)
    expect(allSrc).not.toMatch(/STATE\.hasUnknownModelCost\s*=/)
    expect(allSrc).not.toMatch(/STATE\.modelUsage\s*=/)

    setCostStateForRestore({
      totalCostUSD: 1.25,
      totalAPIDuration: 10,
      totalAPIDurationWithoutRetries: 8,
      totalToolDuration: 2,
      totalLinesAdded: 3,
      totalLinesRemoved: 1,
      lastDuration: 1000,
      modelUsage: undefined,
    })
    expect(getTotalCostUSD()).toBe(1.25)
    expect(getBootstrapSession().costLedger.totalCostUSD()).toBe(1.25)
    setHasUnknownModelCost()
    expect(hasUnknownModelCost()).toBe(true)
    resetCostState()
    expect(getTotalCostUSD()).toBe(0)
    expect(hasUnknownModelCost()).toBe(false)
  })

  test('model override setter is bag-only', () => {
    expect(allStateSrc()).not.toMatch(/STATE\.mainLoopModelOverride\s*=/)
    setMainLoopModelOverride('claude-opus-4-6' as never)
    expect(getBootstrapSession().modelSelection.mainLoopModelOverride()).toBe(
      'claude-opus-4-6',
    )
  })

  test('requestJournal lastMain/postCompaction bag-only; header latches KEEP STATE', () => {
    const reqSrc = stateFile('requestAndLatches.ts')
    const featSrc = stateFile('sessionFeatures.ts')
    const surfSrc = stateFile('surfaceAndPresence.ts')
    const allSrc = allStateSrc()
    expect(allSrc).not.toMatch(/STATE\.lastMainRequestId/)
    expect(allSrc).not.toMatch(/STATE\.pendingPostCompaction/)
    expect(allSrc).not.toMatch(/STATE\.lastApiCompletionTimestamp/)
    expect(reqSrc).toContain(
      'getBootstrapSession().requestJournal.lastMainRequestId()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().requestJournal.replaceLastMainRequestId(requestId)',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().requestJournal.replacePendingPostCompaction(true)',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().requestJournal.pendingPostCompaction()',
    )

    setLastMainRequestId('req_abc')
    expect(getLastMainRequestId()).toBe('req_abc')
    expect(getBootstrapSession().requestJournal.lastMainRequestId()).toBe(
      'req_abc',
    )
    markPostCompaction()
    expect(getBootstrapSession().requestJournal.pendingPostCompaction()).toBe(
      true,
    )
    expect(consumePostCompaction()).toBe(true)
    expect(consumePostCompaction()).toBe(false)

    // Zero STATE global bag — all remaining session/host latches moved to Session/SessionHost
    expect(allSrc).not.toMatch(/\bSTATE\./)
    expect(allSrc).not.toMatch(/function getInitialState\b/)
    expect(reqSrc).toContain(
      'getBootstrapSession().conversationLatches.promptCache1hEligible()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().conversationLatches.afkModeHeaderLatched()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().conversationLatches.fastModeHeaderLatched()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().conversationLatches.cacheEditingHeaderLatched()',
    )
    expect(featSrc).toContain('getHostTeleportedSessionIds()')
    expect(surfSrc).toContain(
      'getBootstrapSession().surfaceCapabilities.replBridgeSessionId()',
    )
  })

  test('248 dead STATE type fields cut; bags own midConv/sticky/foundry/allowlist/directConnect/replBridge/hooks', () => {
    const allSrc = allStateSrc()
    const reqSrc = stateFile('requestAndLatches.ts')
    const credSrc = stateFile('credentialsAndWiring.ts')
    const surfSrc = stateFile('surfaceAndPresence.ts')
    const featSrc = stateFile('sessionFeatures.ts')
    const costSrc = stateFile('costAndBudget.ts')
    // type+init residue removed (LAND)
    expect(allSrc).not.toMatch(/midConvCachePromotionRejected:\s*boolean/)
    expect(allSrc).not.toMatch(/stickyBetas:\s*\{/)
    expect(allSrc).not.toMatch(/foundryDeploymentCapabilities:\s*Map/)
    expect(allSrc).not.toMatch(/promptCache1hAllowlist:\s*string/)
    expect(allSrc).not.toMatch(/directConnectServerUrl:\s*string/)
    expect(allSrc).not.toMatch(/replBridgeActive:\s*boolean/)
    expect(allSrc).not.toMatch(/mainThreadAgentHooks:\s*\n/)
    expect(allSrc).not.toMatch(/\bSTATE\./)
    expect(allSrc).not.toContain('foundryDeploymentCapabilities: new Map()')
    expect(allSrc).not.toContain('midConvCachePromotionRejected: false')
    expect(allSrc).not.toContain('directConnectServerUrl: undefined')
    expect(allSrc).not.toContain('replBridgeActive: false')
    expect(allSrc).not.toContain('promptCache1hAllowlist: null')
    expect(allSrc).not.toContain('totalCostUSD: 0')
    expect(allSrc).not.toContain('lastInteractionTime: Date.now()')
    expect(allSrc).not.toContain('mainLoopBusy: false')
    expect(allSrc).not.toContain('teleportedSessionInfo: null')
    expect(allSrc).not.toContain('loopChainStartedAt: {}')
    expect(allSrc).not.toContain(
      'stickyBetas: { sent: new Set(), rejected: new Set() }',
    )
    expect(allSrc).not.toMatch(/STATE\.sdkDialogHostActive\s*=/)
    expect(allSrc).not.toMatch(/STATE\.invokedSkills\./)

    // accessors stay bag-only
    expect(reqSrc).toContain(
      'getBootstrapSessionHost().requestLatches.midConvCachePromotionRejected()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSession().conversationLatches.stickyBetas()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSessionHost().requestLatches.foundryDeploymentCapabilities()',
    )
    expect(reqSrc).toContain(
      'getBootstrapSessionHost().requestLatches.promptCache1hAllowlist()',
    )
    expect(credSrc).toContain(
      'getBootstrapSessionHost().mcpProcessWiring.directConnectServerUrl()',
    )
    expect(surfSrc).toContain(
      'getBootstrapSession().surfaceCapabilities.replBridgeActive()',
    )
    expect(featSrc).toContain(
      'getBootstrapSession().hookRegistry.mainThreadAgentHooks()',
    )
    expect(costSrc).toContain('getBootstrapSession().costLedger.totalCostUSD()')
    expect(surfSrc).toContain(
      'getBootstrapSession().userPresence.lastInteractionTime()',
    )
    expect(surfSrc).toContain(
      'getBootstrapSession().surfaceCapabilities.mainLoopBusy()',
    )
    expect(featSrc).toContain(
      'getBootstrapSession().sessionFlags.teleportedSessionInfo()',
    )
    expect(featSrc).toContain(
      'getBootstrapSession().sessionCron.chainStartedAt',
    )

    // dead STATE type fields cut completely (zero `type State =`)
    expect(allSrc).not.toMatch(/^type State =/m)

    // already-cut promptAssembly fields stay cut
    expect(allSrc).not.toContain('STATE.systemPromptSectionCache')
    expect(allSrc).not.toMatch(/STATE\.lastEmittedDate/)
  })

  test('diagnostics wrappers go through host bag; kairosActive stays STATE; sessionSource cut', () => {
    const allSrc = allStateSrc()
    const diagSrc = stateFile('telemetryAndDiagnostics.ts')
    const costSrc = stateFile('costAndBudget.ts')
    const surfSrc = stateFile('surfaceAndPresence.ts')
    const featSrc = stateFile('sessionFeatures.ts')
    expect(allSrc).not.toContain('STATE.slowOperations')
    expect(allSrc).not.toMatch(/STATE\.inMemoryErrorLog/)
    expect(allSrc).not.toContain('STATE.isRemoteMode')
    expect(allSrc).not.toContain('STATE.systemPromptSectionCache')
    expect(allSrc).not.toMatch(/STATE\.lastEmittedDate/)
    expect(diagSrc).toContain(
      'getBootstrapSessionHost().diagnostics.recordSlowOperation',
    )
    expect(diagSrc).toContain(
      'getBootstrapSessionHost().diagnostics.slowOperations()',
    )
    expect(diagSrc).toContain(
      'getBootstrapSessionHost().diagnostics.recordError',
    )
    expect(diagSrc).toContain(
      'getBootstrapSessionHost().diagnostics.recordDevBarAlert',
    )
    expect(diagSrc).toContain(
      'getBootstrapSessionHost().diagnostics.devBarAlert',
    )
    expect(costSrc).toContain('turnBudget.snapshotForTurn')
    expect(costSrc).toContain('turnBudget.incrementContinuation')
    expect(surfSrc).toContain(
      "surfaceCapabilities.caps().workspace === 'remote'",
    )
    expect(surfSrc).toContain('surfaceCapabilities.markRemote(value)')
    expect(surfSrc).toContain('promptAssembly.recordSection(name, value)')
    expect(surfSrc).toContain('pa.noteInvalidation()')
    expect(allSrc).not.toContain('cache.size >= 100')

    addSlowOperation('x', 1)
    expect(getSlowOperations()).toEqual([])
    expect(getBootstrapSessionHost().diagnostics.slowOperations()).toEqual([])

    snapshotOutputTokensForTurn(100)
    expect(getCurrentTurnTokenBudget()).toBe(100)
    expect(getBudgetContinuationCount()).toBe(0)
    incrementBudgetContinuationCount()
    expect(getBudgetContinuationCount()).toBe(1)
    expect(getBootstrapSession().surfaceCapabilities.caps()).toEqual({
      renderTarget: 'ink',
      workspace: 'local',
      canDrive: true,
      transcriptSource: 'local-jsonl',
      remote: null,
    })
    expect(getIsRemoteMode()).toBe(false)
    setIsRemoteMode(true)
    expect(getIsRemoteMode()).toBe(true)
    expect(getBootstrapSession().surfaceCapabilities.caps().workspace).toBe(
      'remote',
    )
    setIsRemoteMode(false)
    expect(getIsRemoteMode()).toBe(false)

    expect(featSrc).toContain(
      'getBootstrapSession().sessionFlags.kairosActive()',
    )
    expect(allSrc).not.toMatch(/\bSTATE\./)
    expect(allSrc).not.toContain('sessionSource')
    expect(allSrc).not.toContain('setSessionSource')
  })
})
