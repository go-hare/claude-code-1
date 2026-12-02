import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  addSessionCronTask,
  registerLoopCronTaskRemovedHook,
  removeSessionCronTasks,
} from '../../bootstrap/state/sessionFeatures.js'
import { createEmbeddedHost } from '../../entrypoints/sdk/embeddedHost.js'
import {
  emitGrowthBookExperimentTo1P,
  registerGrowthBookExperimentSink,
} from '../../services/analytics/growthbookExperimentSink.js'
import { initBundledSkills } from '../../skills/bundled/index.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import {
  registerLeftoverZxtRenderer,
  renderLeftoverZxt,
} from '../../state/leftoverZxtRegistry.js'
import {
  getPromptSuggestionEnabledChecker,
  registerPromptSuggestionEnabledChecker,
} from '../../state/promptSuggestionProvider.js'
import {
  logTeammateViewEvent,
  registerTeammateViewTelemetryLogger,
} from '../../state/teammateViewTelemetry.js'
import { logForDebugging } from '../debug.js'
import { getFsImplementation } from '../fsOperations.js'
import { getUserSpecifiedModelSetting } from '../model/model.js'
import { isModelAllowed } from '../model/modelAllowlist.js'
import {
  getBestModel,
  getDefaultHaikuModel,
  getDefaultOpusModel,
  registerModelAllowlistCheck,
  registerUserSpecifiedModelSettingGetter,
} from '../model/parseUserModel.js'
import {
  getPlatform,
  getWslVersion,
  registerPlatformFsProvider,
} from '../platform.js'
import { registerSlowOperationDebugLogger } from '../slowOperations.js'
import { getBootstrapSessionHost } from '../sessionHost.js'
import {
  getRegisteredUpstreamProxyEnv,
  resetUpstreamProxyEnvFnForTests,
} from '../subprocessEnv.js'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

describe('Fix Worker 6 — C5 / G3 / M4 callback wiring & hardening', () => {
  const prevPromptSuggestionEnv =
    process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
  const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
  const prevAnthropicModel = process.env.ANTHROPIC_MODEL
  const prevPromptSuggestionChecker = getPromptSuggestionEnabledChecker()

  afterEach(() => {
    if (prevPromptSuggestionEnv === undefined) {
      delete process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
    } else {
      process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = prevPromptSuggestionEnv
    }
    if (prevBaseUrl === undefined) {
      delete process.env.ANTHROPIC_BASE_URL
    } else {
      process.env.ANTHROPIC_BASE_URL = prevBaseUrl
    }
    if (prevAnthropicModel === undefined) {
      delete process.env.ANTHROPIC_MODEL
    } else {
      process.env.ANTHROPIC_MODEL = prevAnthropicModel
    }
    registerPromptSuggestionEnabledChecker(prevPromptSuggestionChecker)
    registerModelAllowlistCheck(isModelAllowed)
    registerUserSpecifiedModelSettingGetter(getUserSpecifiedModelSetting)
    registerPlatformFsProvider(getFsImplementation)
    registerSlowOperationDebugLogger(logForDebugging)
    registerLeftoverZxtRenderer(undefined)
    resetUpstreamProxyEnvFnForTests()
  })

  test('C5.1: parseUserModel fails closed when modelAllowlistCheck is unregistered', () => {
    registerModelAllowlistCheck(undefined)
    registerUserSpecifiedModelSettingGetter(undefined)

    expect(getBestModel()).toBe(getDefaultOpusModel())

    // On a custom base URL, unregistered allowlist must fail closed rather
    // than blindly accepting ANTHROPIC_MODEL without allowlist verification.
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.example.invalid/v1'
    process.env.ANTHROPIC_MODEL = 'custom-proxy-model'
    expect(getDefaultHaikuModel()).not.toBe('custom-proxy-model')
  })

  test('C5.2: AppStateStore promptSuggestionEnabled defaults false when checker is unregistered', () => {
    registerPromptSuggestionEnabledChecker(undefined)
    delete process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
    expect(getDefaultAppState().promptSuggestionEnabled).toBe(false)

    process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = '1'
    expect(getDefaultAppState().promptSuggestionEnabled).toBe(true)

    process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = '0'
    expect(getDefaultAppState().promptSuggestionEnabled).toBe(false)
  })

  test('C5.3: teammateViewTelemetry pre-registration buffer flushes under owning SessionHost ALS without stranding', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'tv-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'tv-b', diskless: true })
    try {
      registerTeammateViewTelemetryLogger(undefined)

      await hostA.run(() => {
        logTeammateViewEvent('tengu_transcript_view_enter')
      })

      const seenByHost: Array<{ host: unknown; event: string }> = []
      let hostARoot: unknown
      let hostBRoot: unknown
      await hostA.run(() => {
        hostARoot = getBootstrapSessionHost()
      })
      await hostB.run(() => {
        hostBRoot = getBootstrapSessionHost()
        registerTeammateViewTelemetryLogger(event =>
          seenByHost.push({ host: getBootstrapSessionHost(), event }),
        )
      })
      expect(seenByHost).toEqual([
        { host: hostARoot, event: 'tengu_transcript_view_enter' },
      ])
      expect(seenByHost.filter(entry => entry.host === hostBRoot)).toHaveLength(
        0,
      )
    } finally {
      registerTeammateViewTelemetryLogger(undefined)
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('C5.3: growthbookExperimentSink pre-registration buffer flushes under owning SessionHost ALS without stranding', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'gb-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'gb-b', diskless: true })
    try {
      registerGrowthBookExperimentSink(null)

      await hostA.run(() => {
        emitGrowthBookExperimentTo1P({
          experimentId: 'exp-tenant-a',
          variationId: 2,
        })
      })

      const seenByHost: Array<{ host: unknown; experimentId: string }> = []
      let hostARoot: unknown
      let hostBRoot: unknown
      await hostA.run(() => {
        hostARoot = getBootstrapSessionHost()
      })
      await hostB.run(() => {
        hostBRoot = getBootstrapSessionHost()
        registerGrowthBookExperimentSink(data =>
          seenByHost.push({
            host: getBootstrapSessionHost(),
            experimentId: data.experimentId,
          }),
        )
      })
      expect(seenByHost).toEqual([
        { host: hostARoot, experimentId: 'exp-tenant-a' },
      ])
      expect(seenByHost.filter(entry => entry.host === hostBRoot)).toHaveLength(
        0,
      )
    } finally {
      registerGrowthBookExperimentSink(null)
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('C5.4: sessionFeatures loopCronTaskRemovedHook pending flush runs under owning SessionHost ALS without stranding', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'loop-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'loop-b', diskless: true })
    const unregExisting = registerLoopCronTaskRemovedHook(() => {})
    unregExisting()

    let unreg: (() => void) | undefined
    try {
      let hostARoot: unknown
      let hostBRoot: unknown
      await hostA.run(() => {
        hostARoot = getBootstrapSessionHost()
        addSessionCronTask({
          id: 'loop-task-a',
          cron: '* * * * *',
          prompt: 'tick',
          createdAt: Date.now(),
          kind: 'loop',
        })
        expect(removeSessionCronTasks(['loop-task-a'])).toBe(1)
      })

      const firedHosts: unknown[] = []
      await hostB.run(() => {
        hostBRoot = getBootstrapSessionHost()
        unreg = registerLoopCronTaskRemovedHook(() => {
          firedHosts.push(getBootstrapSessionHost())
        })
      })
      expect(firedHosts).toEqual([hostARoot])
      expect(firedHosts.filter(h => h === hostBRoot)).toHaveLength(0)
    } finally {
      unreg?.()
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('C5.4: registerPlatformFsProvider invalidates getPlatform and getWslVersion caches across all hosts', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'plat-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'plat-b', diskless: true })
    try {
      await hostA.run(() => {
        getPlatform.cache.set(undefined, 'linux')
        getWslVersion.cache.set(undefined, '2')
        expect(getPlatform()).toBe('linux')
        expect(getWslVersion()).toBe('2')
      })

      await hostB.run(() => {
        registerPlatformFsProvider(getFsImplementation)
      })

      await hostA.run(() => {
        expect(getPlatform.cache.size).toBe(0)
        expect(getWslVersion.cache.size).toBe(0)
      })
    } finally {
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('C5.4: embeddedHost wires upstreamProxyEnv per host and clears on dispose', async () => {
    const hostA = createEmbeddedHost({
      tenantId: 'proxy-a',
      diskless: true,
      upstreamProxyEnv: () => ({ HTTPS_PROXY: 'http://127.0.0.1:43210' }),
    })
    const hostB = createEmbeddedHost({
      tenantId: 'proxy-b',
      diskless: true,
    })
    try {
      await hostA.run(() => {
        expect(getRegisteredUpstreamProxyEnv().HTTPS_PROXY).toBe(
          'http://127.0.0.1:43210',
        )
      })
      await hostB.run(() => {
        expect(getRegisteredUpstreamProxyEnv().HTTPS_PROXY).toBeUndefined()
      })
    } finally {
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('C5.4: leftoverZxtRegistry narrows status structurally and rejects invalid values', () => {
    const seen: string[] = []
    registerLeftoverZxtRenderer(({ status }) => {
      seen.push(status.kind ?? 'unknown')
      return status.kind ?? null
    })

    expect(
      renderLeftoverZxt({
        status: { kind: 'retrying', attempt: 1, maxRetries: 3, deadline: 1000 },
        columns: 80,
      }),
    ).toBe('retrying')
    expect(renderLeftoverZxt({ status: null, columns: 80 })).toBeNull()
    expect(renderLeftoverZxt({ status: 'bad', columns: 80 })).toBeNull()
    expect(renderLeftoverZxt({ status: { kind: 42 }, columns: 80 })).toBeNull()
    expect(seen).toEqual(['retrying'])
  })

  test('G3: bundled skills index no longer requires missing ./hunter.js and initializes cleanly', () => {
    const bundledIndexSrc = readFileSync(
      resolve(REPO_ROOT, 'src/skills/bundled/index.ts'),
      'utf8',
    )
    expect(bundledIndexSrc).not.toContain('./hunter.js')
    expect(() => initBundledSkills()).not.toThrow()
  })

  test('M4: noAsyncPromiseExecutor biome-ignore removed and pins.json write failure is logged and surfaced', () => {
    for (const relPath of [
      'src/utils/bash/ShellSnapshot.ts',
      'src/components/InvalidConfigDialog.tsx',
      'src/services/mcp/client/connect.ts',
    ]) {
      const src = readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
      expect(src).not.toContain('noAsyncPromiseExecutor')
    }

    const rowActionsSrc = readFileSync(
      resolve(REPO_ROOT, 'src/screens/agentView/useAgentViewRowActions.tsx'),
      'utf8',
    )
    expect(rowActionsSrc).toContain('logError(err)')
    expect(rowActionsSrc).toContain(
      "Couldn't ${session.pinned ? 'unpin' : 'pin'}",
    )
  })
})
