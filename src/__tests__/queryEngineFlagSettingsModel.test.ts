import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import {
  getFlagSettingsInline,
  getMainLoopModelOverride,
  setFlagSettingsInline,
  setMainLoopModelOverride,
} from '../bootstrap/state.js'
import { QueryEngine } from '../QueryEngine.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createFileStateCacheWithSizeLimit } from '../utils/fileStateCache.js'
import { runWithSession } from '../utils/sessionHost.js'
import { runWithNewHostSession } from '../utils/sessionRoot.js'

if (typeof (globalThis as Record<string, unknown>).MACRO === 'undefined') {
  ;(globalThis as Record<string, unknown>).MACRO = {
    VERSION: '2.1.331',
    BUILD_TIME: '2026-01-01T00:00:00Z',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
    PACKAGE_URL: '',
    README_URL: '',
    VERSION_CHANGELOG: '',
  }
}

function createIsolatedQueryEngine() {
  const cwd = tmpdir()
  let appState = getDefaultAppState()
  return runWithNewHostSession(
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
}

describe('Auditor A M7: QueryEngine applyFlagSettings model clear & set_model precedence', () => {
  test('applyFlagSettings({ model: null }) clears external mainLoopModelOverride even when flagSettingsInline had no model', async () => {
    const qe = createIsolatedQueryEngine()
    const session = qe.getBoundSession()!
    try {
      runWithSession(session, () => {
        setMainLoopModelOverride('claude-opus-4-6')
        expect(getFlagSettingsInline()).toBeNull()
        expect(getMainLoopModelOverride()).toBe('claude-opus-4-6')
      })

      await qe.applyFlagSettings({ model: null })

      runWithSession(session, () => {
        expect(getMainLoopModelOverride()).toBeUndefined()
      })
    } finally {
      qe.close()
    }
  })

  test('explicit setModel after applyFlagSettings({ model }) is NOT clobbered on subsequent turns when flagSettingsInline differs', async () => {
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-m7-dummy'
    const qe = createIsolatedQueryEngine()
    const session = qe.getBoundSession()!
    try {
      // 1. Apply flag settings with model: 'sonnet'
      await qe.applyFlagSettings({ model: 'sonnet', cleanupPeriodDays: 14 })
      runWithSession(session, () => {
        expect(getMainLoopModelOverride()).toBe('sonnet')
      })

      // 2. Later explicit set_model supersedes the earlier flagSettings model
      qe.setModel('opus')
      runWithSession(session, () => {
        setMainLoopModelOverride('opus')
        // Mutate another key in flagSettingsInline so next turn's sticky replay isn't a no-op
        setFlagSettingsInline({ cleanupPeriodDays: 7 })
      })

      // 3. Submit a turn — sticky.flagSettings replay MUST apply cleanupPeriodDays
      //    WITHOUT clobbering mainLoopModelOverride back to 'sonnet'!
      for await (const _msg of qe.submitMessage('/help')) {
        // drain turn
      }

      runWithSession(session, () => {
        expect(getMainLoopModelOverride()).toBe('opus')
        expect(getFlagSettingsInline()?.cleanupPeriodDays).toBe(14)
        expect(getFlagSettingsInline()?.model).toBeUndefined()
      })
    } finally {
      qe.close()
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey
      }
    }
  })
})
