/**
 * Regression tests for E4: HostEngine.return() teardown & applyFlagSettings wiring.
 */
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { getFlagSettingsInline } from 'src/bootstrap/state.js'
import { createHostEngine } from 'src/engine/hostEngine.js'
import { getFlagSettingsFromLayers } from 'src/engine/permissionLayerReaders.js'
import { QueryEngine } from 'src/QueryEngine.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import { runWithNewHostSession, runWithSession } from 'src/utils/sessionRoot.js'
import { settingsChangeDetector } from 'src/utils/settings/changeDetector.js'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

describe('E4: HostEngine.return() teardown abort and non-suspending finally', () => {
  test('engine.return() aborts active turn I/O, does not hang, and runs Ne() finally to completion', async () => {
    const lifecycle: string[] = []
    const discarded: string[] = []
    let turnStartedResolve: (() => void) | undefined
    const turnStarted = new Promise<void>(r => {
      turnStartedResolve = r
    })
    let turnSignalAborted = false
    let turnFinallyRan = false

    const engine = createHostEngine({
      onCommandLifecycle: (uuid, state) => lifecycle.push(`${uuid}:${state}`),
      onDiscardTurn: intent => {
        if (intent.uuid) discarded.push(intent.uuid)
      },
      runTurn: async function* (_p, ac) {
        turnStartedResolve?.()
        try {
          await new Promise<void>((_resolve, reject) => {
            if (ac.signal.aborted) {
              turnSignalAborted = true
              reject(new Error('aborted'))
              return
            }
            ac.signal.addEventListener(
              'abort',
              () => {
                turnSignalAborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
          yield { type: 'assistant', text: 'never' }
        } finally {
          turnFinallyRan = true
        }
      },
      log: () => {},
    })

    engine.dispatch({ type: 'turn', uuid: 'inflight-1' })
    engine.dispatch({ type: 'turn', uuid: 'queued-2' })
    engine.dispatch({ type: 'turn', uuid: 'queued-3' })

    // Pump until the in-flight turn is actively awaiting I/O
    const nextPromises: Array<Promise<IteratorResult<unknown>>> = []
    const pump = (async () => {
      for (let i = 0; i < 10; i++) {
        const p = engine.next()
        nextPromises.push(p)
        const res = await p
        if (res.done) break
      }
    })()

    await turnStarted
    // Calling return() while turn 1 is blocked on async I/O must abort it and resolve promptly
    const ret = await Promise.race([
      engine.return(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('engine.return() hung!')), 1000),
      ),
    ])
    await pump

    expect(ret).toEqual({ done: true, value: undefined })
    expect(turnSignalAborted).toBe(true)
    expect(turnFinallyRan).toBe(true)
    expect(engine.isClosed()).toBe(true)
    expect(engine.pendingTurnCount()).toBe(0)
    expect(discarded).toEqual(['queued-2', 'queued-3'])
    expect(lifecycle).toContain('inflight-1:cancelled')
    expect(lifecycle).toContain('queued-2:discarded')
    expect(lifecycle).toContain('queued-3:discarded')
  })

  test('engine.return() suspended mid-turn at yield with non-empty lifecycleOutbox still completes Ne() finally', async () => {
    const lifecycle: string[] = []
    const discarded: string[] = []

    const engine = createHostEngine({
      onCommandLifecycle: (uuid, state) => lifecycle.push(`${uuid}:${state}`),
      onDiscardTurn: intent => {
        if (intent.uuid) discarded.push(intent.uuid)
      },
      runTurn: async function* (_p, _ac, intent) {
        yield { type: 'assistant', uuid: intent.uuid, chunk: 1 }
        yield { type: 'assistant', uuid: intent.uuid, chunk: 2 }
      },
      log: () => {},
    })

    engine.dispatch({ type: 'turn', uuid: 't1' })
    // Advance to first assistant frame (suspended at yield inside Me)
    let sawAssistant = false
    for (let i = 0; i < 10; i++) {
      const step = await engine.next()
      if (
        !step.done &&
        (step.value as { type?: string } | undefined)?.type === 'assistant'
      ) {
        sawAssistant = true
        break
      }
    }
    expect(sawAssistant).toBe(true)

    // Enqueue a second turn while suspended — pushes a 'queued' frame into lifecycleOutbox!
    engine.dispatch({ type: 'turn', uuid: 't2' })

    const ret = await engine.return()
    expect(ret).toEqual({ done: true, value: undefined })
    expect(engine.pendingTurnCount()).toBe(0)
    expect(discarded).toEqual(['t2'])
    expect(lifecycle).toContain('t1:cancelled')
    expect(lifecycle).toContain('t2:discarded')
  })
})

describe('E4: flag_settings permissionLayer reader and QueryEngine applyFlagSettings wiring', () => {
  test('getFlagSettingsFromLayers merges flag_settings layers last-wins', () => {
    expect(
      getFlagSettingsFromLayers({ permissionLayers: undefined }),
    ).toBeUndefined()
    expect(
      getFlagSettingsFromLayers({
        permissionLayers: [
          { kind: 'model', mainLoopModel: 'claude-sonnet-4-6' },
        ],
      }),
    ).toBeUndefined()
    expect(
      getFlagSettingsFromLayers({
        permissionLayers: [
          {
            kind: 'flag_settings',
            settings: { cleanupPeriodDays: 7, includeCoAuthoredBy: true },
          },
          { kind: 'flag_settings', settings: { cleanupPeriodDays: 30 } },
        ],
      }),
    ).toEqual({ cleanupPeriodDays: 30, includeCoAuthoredBy: true })
  })

  test('QueryEngine.applyFlagSettings wires inline flag settings, notifies change detector, and rejects invalid schema patches', async () => {
    const cwd = tmpdir()
    let appState = getDefaultAppState()
    const notifications: string[] = []

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: async function* () {
            yield* []
            return { reason: 'completed' }
          } as never,
        }),
    )

    const session = qe.getBoundSession()
    expect(session).toBeDefined()
    const unsub = runWithSession(session!, () =>
      settingsChangeDetector.subscribe(source => {
        notifications.push(source)
      }),
    )

    try {
      const readInlineInEngineSession = () =>
        session!.host.settingsSource.flagSettingsInline()

      await qe.applyFlagSettings({ cleanupPeriodDays: 14 })
      expect(readInlineInEngineSession()).toEqual({ cleanupPeriodDays: 14 })
      expect(notifications).toContain('flagSettings')

      // Merge additional key via hostEngine.applyFlagSettings
      await qe.hostEngine.applyFlagSettings({ includeCoAuthoredBy: false })
      expect(readInlineInEngineSession()).toEqual({
        cleanupPeriodDays: 14,
        includeCoAuthoredBy: false,
      })

      // Invalid typed setting value must NOT wipe prior valid settings
      await qe.applyFlagSettings({ cleanupPeriodDays: 'not-a-number' })
      expect(readInlineInEngineSession()).toEqual({
        cleanupPeriodDays: 14,
        includeCoAuthoredBy: false,
      })

      // Null value clears that specific key
      await qe.applyFlagSettings({ includeCoAuthoredBy: null })
      expect(readInlineInEngineSession()).toEqual({ cleanupPeriodDays: 14 })

      // Global default session host was not polluted
      expect(getFlagSettingsInline()).not.toEqual({ cleanupPeriodDays: 14 })

      qe.close()
    } finally {
      unsub()
    }
  })
})
