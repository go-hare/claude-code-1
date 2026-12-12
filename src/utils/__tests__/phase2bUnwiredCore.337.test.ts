/**
 * Phase 2B Lane 1 regression suite (official 2.1.337 alignment).
 *
 * Verifies that all 8 previously unwired Bucket-A modules are wired into their
 * real production callers with observable runtime behavior and zero stubs:
 *   1. src/workflow/saveDynamicWorkflow.ts -> src/workflow/service.ts
 *   2. src/utils/workflowSizeWarning.ts -> src/workflow/taskProgressBridge.ts
 *   3. src/utils/memoryStoreGates.ts -> src/services/teamMemorySync/{index,watcher}.ts
 *   4. src/utils/fingerprint.ts -> src/constants/system.ts (+ requestPrep/sideQuery)
 *   5. src/utils/model/hostManagedProfileLists.ts -> src/utils/model/thirdPartyModelUpgrade.ts
 *   6. src/utils/repoCheckouts.ts -> src/utils/gitDiff.ts (+ buildWorkspaceDiffResponse.ts)
 *   7. src/utils/tagIsMetaMessages.ts -> src/utils/messages/factories.ts
 *   8. src/cli/deviceBridgeLogs.ts -> src/services/tools/remoteToolsTransport.ts + src/cli/cloudSession/dirSyncAndBridge.ts
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkflowPorts } from '@claude-code/workflow-engine'
import {
  createDeviceBridgeClient,
  createDeviceBridgeEventDispatchers,
  startLaptopRegistration,
} from '../../cli/cloudSession/dirSyncAndBridge.js'
import {
  _resetForTesting as resetAnalytics,
  attachAnalyticsSink,
} from '../../services/analytics/index.js'
import {
  createSyncState,
  shouldAttemptMemoryBulkInflate,
} from '../../services/teamMemorySync/index.js'
import { getMemoryStoreResyncIntervalMs } from '../../services/teamMemorySync/watcher.js'
import type { BridgeWebSocketLike } from '../../services/tools/remoteToolsTransport.js'
import { createProgressBus } from '../../workflow/progress/bus.js'
import { createProgressStoreFromBus } from '../../workflow/progress/store.js'
import { makeService } from '../../workflow/service.js'
import { installWorkflowTaskProgressBridge } from '../../workflow/taskProgressBridge.js'
import {
  computeFingerprint,
  extractFirstApiMessageText,
  extractFirstMessageText,
} from '../fingerprint.js'
import { resolveBaseRefForDir } from '../gitDiff.js'
import {
  createModelSwitchBreadcrumbs,
  createUserInterruptionMessage,
  createUserMessage,
} from '../messages/factories.js'
import {
  listBedrockFallbackCandidates,
  listBedrockUpgradeCandidates,
} from '../model/hostManagedProfileLists.js'
import {
  findBedrockUpgradeCandidates,
  findStalePinnedModelTiers,
  probeAndApplyThirdPartyTierDefaults,
} from '../model/thirdPartyModelUpgrade.js'
import { clearRepoCheckoutCaches } from '../repoCheckouts.js'
import type { WorkflowSizeWarning } from '../workflowSizeWarning.js'

if (!(globalThis as { MACRO?: unknown }).MACRO) {
  ;(globalThis as { MACRO: { VERSION: string; BUILD_TIME: string } }).MACRO = {
    VERSION: '2.1.337',
    BUILD_TIME: '0',
  }
}

const { getAttributionHeader } = await import('../../constants/system.js')

const savedEnv: Record<string, string | undefined> = {}
const tempDirs: string[] = []
const recordedAnalytics: Array<{
  eventName: string
  metadata: Record<string, boolean | number | string | undefined>
}> = []

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function installAnalyticsRecorder(): void {
  resetAnalytics()
  recordedAnalytics.length = 0
  attachAnalyticsSink({
    logEvent(eventName, metadata) {
      recordedAnalytics.push({ eventName, metadata })
    },
    async logEventAsync(eventName, metadata) {
      recordedAnalytics.push({ eventName, metadata })
    },
  })
}

afterEach(() => {
  resetAnalytics()
  recordedAnalytics.length = 0
  clearRepoCheckoutCaches()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('1. saveDynamicWorkflow wired into WorkflowService.saveWorkflow', () => {
  test('saves script, guards collision with official hint, overwrites when requested, and logs telemetry', async () => {
    installAnalyticsRecorder()
    const root = mkdtempSync(join(tmpdir(), 'phase2b-save-wf-'))
    tempDirs.push(root)

    const bus = createProgressBus()
    const store = createProgressStoreFromBus(bus)
    const service = makeService({} as WorkflowPorts, store, root)

    const first = await service.saveWorkflow({
      name: 'My Audit Flow',
      scope: 'project',
      script: 'export const meta = { name: "my-audit-flow" };\n',
    })
    expect(first.name).toBe('my-audit-flow')
    expect(first.path).toBe(
      join(root, '.claude', 'workflows', 'my-audit-flow.js'),
    )
    expect(readFileSync(first.path, 'utf8')).toContain('my-audit-flow')
    expect(
      recordedAnalytics.some(e => e.eventName === 'tengu_workflow_saved'),
    ).toBe(true)

    await expect(
      service.saveWorkflow({
        name: 'My Audit Flow',
        scope: 'project',
        script: '// v2',
        overwrite: false,
      }),
    ).rejects.toThrow('Use a different name or overwrite.')

    const overwritten = await service.saveWorkflow({
      name: 'My Audit Flow',
      scope: 'project',
      script: '// v2 overwritten',
      overwrite: true,
    })
    expect(readFileSync(overwritten.path, 'utf8')).toBe('// v2 overwritten')
  })
})

describe('2. evaluateWorkflowSizeWarning wired into workflow taskProgressBridge', () => {
  test('emits warning once per run when env cap is exceeded and suppresses under ultracode', () => {
    installAnalyticsRecorder()
    setEnv('CLAUDE_CODE_WORKFLOW_SIZE_WARNING_AGENTS', '2')

    const bus = createProgressBus()
    const store = createProgressStoreFromBus(bus)
    const warnings: Array<{ runId: string; warning: WorkflowSizeWarning }> = []

    const bridge = installWorkflowTaskProgressBridge({
      bus,
      store,
      flushMs: 1,
      resendIntervalMs: 0,
      emit: () => {},
      getBinding: runId => ({
        taskId: `task-${runId}`,
        description: 'test workflow',
        startTime: Date.now(),
        rateLimitSdk: true,
      }),
      onSizeWarning: (runId, warning) => {
        warnings.push({ runId, warning })
      },
    })

    try {
      bus.emit({
        type: 'run_started',
        runId: 'run-big',
        workflowName: 'big',
        meta: null,
      })
      bus.emit({
        type: 'agent_started',
        runId: 'run-big',
        agentId: 1,
        label: 'a1',
      })
      bus.emit({
        type: 'agent_started',
        runId: 'run-big',
        agentId: 2,
        label: 'a2',
      })
      bus.emit({
        type: 'agent_started',
        runId: 'run-big',
        agentId: 3,
        label: 'a3',
      })
      bridge.forceFlush('run-big')

      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.runId).toBe('run-big')
      expect(warnings[0]?.warning.axis).toBe('agents')
      expect(warnings[0]?.warning.agentCap).toBe(2)
      expect(
        recordedAnalytics.filter(
          e => e.eventName === 'tengu_workflow_size_warning_shown',
        ),
      ).toHaveLength(1)

      // Subsequent progress flush on the same run must not duplicate warning.
      bus.emit({
        type: 'agent_started',
        runId: 'run-big',
        agentId: 4,
        label: 'a4',
      })
      bridge.forceFlush('run-big')
      expect(warnings).toHaveLength(1)
    } finally {
      bridge.dispose()
    }

    // Ultracode active suppresses size warnings (official chunk-bd03k70m.js zG).
    const ucWarnings: WorkflowSizeWarning[] = []
    const ucBus = createProgressBus()
    const ucStore = createProgressStoreFromBus(ucBus)
    const ucBridge = installWorkflowTaskProgressBridge({
      bus: ucBus,
      store: ucStore,
      flushMs: 1,
      resendIntervalMs: 0,
      emit: () => {},
      isUltracodeActive: () => true,
      getBinding: runId => ({
        taskId: `task-${runId}`,
        description: 'uc workflow',
        startTime: Date.now(),
        rateLimitSdk: true,
      }),
      onSizeWarning: (_runId, warning) => ucWarnings.push(warning),
    })
    try {
      ucBus.emit({
        type: 'run_started',
        runId: 'run-uc',
        workflowName: 'uc',
        meta: null,
      })
      for (let i = 1; i <= 5; i++) {
        ucBus.emit({
          type: 'agent_started',
          runId: 'run-uc',
          agentId: i,
          label: `a${i}`,
        })
      }
      ucBridge.forceFlush('run-uc')
      expect(ucWarnings).toHaveLength(0)
    } finally {
      ucBridge.dispose()
    }
  })
})

describe('3. memoryStoreGates wired into teamMemorySync index & watcher', () => {
  test('CLAUDE_CODE_DISABLE_MEMORY_BULK_INFLATE gates shouldAttemptMemoryBulkInflate', () => {
    const clean = createSyncState()
    expect(shouldAttemptMemoryBulkInflate(clean, {})).toBe(true)
    expect(
      shouldAttemptMemoryBulkInflate(clean, {
        CLAUDE_CODE_DISABLE_MEMORY_BULK_INFLATE: '1',
      }),
    ).toBe(false)

    const populated = createSyncState()
    populated.serverChecksums.set('topic.md', 'sha256:abc')
    expect(shouldAttemptMemoryBulkInflate(populated, {})).toBe(false)
  })

  test('CLAUDE_CODE_DISABLE_MEMORY_PERIODIC_RESYNC disables periodic resync interval', () => {
    expect(getMemoryStoreResyncIntervalMs({})).toBeGreaterThanOrEqual(60_000)
    expect(
      getMemoryStoreResyncIntervalMs({
        CLAUDE_CODE_DISABLE_MEMORY_PERIODIC_RESYNC: '1',
      }),
    ).toBe(0)
  })
})

describe('4. fingerprint wired into getAttributionHeader (src/constants/system.ts)', () => {
  test('appends 3-char hex message fingerprint to cc_version and skips isMeta user messages', () => {
    setEnv('CLAUDE_CODE_ATTRIBUTION_HEADER', undefined)
    setEnv('ANTHROPIC_BASE_URL', undefined)
    setEnv('CLAUDE_CODE_USE_BEDROCK', undefined)
    setEnv('CLAUDE_CODE_USE_VERTEX', undefined)
    setEnv('CLAUDE_CODE_USE_OPENAI', undefined)

    const messages = [
      createUserMessage({ content: 'meta caveat message', isMeta: true }),
      createUserMessage({
        content: 'hello world from phase2b fingerprint alignment test',
      }),
    ]
    const extracted = extractFirstMessageText(messages)
    expect(extracted).toBe(
      'hello world from phase2b fingerprint alignment test',
    )

    const expectedFp = computeFingerprint(extracted, MACRO.VERSION)
    const header = getAttributionHeader({ messages })
    expect(header).toContain(`cc_version=${MACRO.VERSION}.${expectedFp};`)

    const apiText = extractFirstApiMessageText([
      { role: 'assistant', content: 'ignored' },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'hello world from phase2b fingerprint alignment test',
          },
        ],
      },
    ])
    expect(apiText).toBe(extracted)
    expect(getAttributionHeader({ firstUserMessageText: apiText })).toContain(
      `cc_version=${MACRO.VERSION}.${expectedFp};`,
    )
  })
})

describe('5. hostManagedProfileLists wired into thirdPartyModelUpgrade', () => {
  test('returns real catalog ids on Bedrock unless CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST is set', async () => {
    setEnv('CLAUDE_CODE_USE_BEDROCK', '1')
    setEnv('CLAUDE_CODE_USE_VERTEX', undefined)
    setEnv('CLAUDE_CODE_USE_OPENAI', undefined)
    setEnv('CLAUDE_CODE_USE_GEMINI', undefined)
    setEnv('CLAUDE_CODE_USE_GROK', undefined)

    const openUpgrades = await listBedrockUpgradeCandidates({})
    const openFallbacks = await listBedrockFallbackCandidates({})
    expect(openUpgrades.length).toBeGreaterThan(0)
    expect(openFallbacks.length).toBeGreaterThan(0)

    const hostEnv = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' }
    expect(await listBedrockUpgradeCandidates(hostEnv)).toEqual([])
    expect(await listBedrockFallbackCandidates(hostEnv)).toEqual([])

    expect(
      findStalePinnedModelTiers(
        {
          sonnet: {
            tier: 'sonnet',
            envVarPriority: ['ANTHROPIC_DEFAULT_SONNET_MODEL'],
            defaultKey: 'claude-sonnet-4-6',
          },
        },
        {
          env: {
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5-20250929',
            CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
          },
          orderedModelKeys: ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-6'],
          resolveModelKey: id => id,
        },
      ),
    ).toEqual([])

    expect(
      await findBedrockUpgradeCandidates({
        env: {
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5-20250929',
          CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        },
      }),
    ).toEqual([])

    let probed = 0
    const probeRes = await probeAndApplyThirdPartyTierDefaults('bedrock', {
      env: { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' },
      probeModel: async () => {
        probed += 1
        return true
      },
    })
    expect(probeRes).toEqual({})
    expect(probed).toBe(0)
  })
})

describe('6. repoCheckouts wired into gitDiff.resolveBaseRefForDir', () => {
  test('resolves per-checkout base ref from CLAUDE_CODE_REPO_CHECKOUTS + CLAUDE_CODE_BASE_REFS and guards flag injection', () => {
    clearRepoCheckoutCaches()
    const env: NodeJS.ProcessEnv = {
      CLAUDE_CODE_REPO_CHECKOUTS: JSON.stringify({
        app: '/repos/app',
        lib: '/repos/lib',
      }),
      CLAUDE_CODE_BASE_REFS: JSON.stringify({
        app: 'origin/release-app',
        lib: '-malicious-flag',
      }),
      CLAUDE_CODE_BASE_REF: 'origin/fallback',
    }

    expect(resolveBaseRefForDir('/repos/app', env)).toBe('origin/release-app')
    expect(resolveBaseRefForDir('/repos/app/packages/ui', env)).toBe(
      'origin/release-app',
    )
    expect(resolveBaseRefForDir('/repos/lib', env)).toBeNull()
    expect(resolveBaseRefForDir('/repos/other', env)).toBe('origin/fallback')
  })
})

describe('7. tagIsMetaMessages wired into message factories', () => {
  test('tags synthetic user messages when CLAUDE_CODE_TAG_ISMETA_MESSAGES=1 while keeping human prompts untagged', () => {
    setEnv('CLAUDE_CODE_TAG_ISMETA_MESSAGES', undefined)
    expect(createUserInterruptionMessage({}).isMeta).toBeUndefined()
    expect(
      createModelSwitchBreadcrumbs('opus', 'Opus')[1]?.isMeta,
    ).toBeUndefined()
    expect(
      createUserMessage({ content: 'virtual', isVirtual: true }).isMeta,
    ).toBeUndefined()

    setEnv('CLAUDE_CODE_TAG_ISMETA_MESSAGES', '1')
    expect(createUserInterruptionMessage({}).isMeta).toBe(true)
    const crumbs = createModelSwitchBreadcrumbs('opus', 'Opus')
    expect(crumbs[1]?.isMeta).toBe(true)
    expect(crumbs[2]?.isMeta).toBe(true)
    expect(
      createUserMessage({ content: 'virtual', isVirtual: true }).isMeta,
    ).toBe(true)
    expect(
      createUserMessage({ content: 'companion', turnCompanion: true }).isMeta,
    ).toBe(true)
    // Normal human prompt stays untagged.
    expect(
      createUserMessage({ content: 'human prompt' }).isMeta,
    ).toBeUndefined()
  })
})

describe('8. deviceBridgeLogs wired into RemoteToolsBridgeClient & dirSyncAndBridge', () => {
  test('coalesces reject keys, logs transport & liveness events, and gates bridge start on base URL', async () => {
    installAnalyticsRecorder()
    setEnv('CLAUDE_REMOTE_TOOLS_BRIDGE_URL', undefined)

    // Without CLAUDE_REMOTE_TOOLS_BRIDGE_URL, createDeviceBridgeClient skips safely.
    expect(createDeviceBridgeClient()).toBeUndefined()

    const skippedBridgeReg = startLaptopRegistration({
      sessionId: 'cse_bridge_1',
      transport: 'bridge',
      isEnabled: async () => true,
      isEgressAllowed: () => true,
      isBridgeRefused: () => false,
    })
    expect(await skippedBridgeReg.started).toBe(false)

    // Coalescing dispatcher deduplicates repeated rejects until next authenticated event.
    const dispatchers = createDeviceBridgeEventDispatchers()
    dispatchers.onTransportEvent({
      kind: 'rejected',
      phase: 'handshake',
      reason: 'busy',
      status: 409,
      slotContention: true,
    })
    dispatchers.onTransportEvent({
      kind: 'rejected',
      phase: 'handshake',
      reason: 'busy',
      status: 409,
      slotContention: true,
    })
    expect(
      recordedAnalytics.filter(
        e => e.eventName === 'tengu_device_bridge_rejected',
      ),
    ).toHaveLength(1)

    // Wire real RemoteToolsBridgeClient through createDeviceBridgeClient with fake WS.
    const listeners = new Map<string, Array<(event: unknown) => void>>()
    class FakeBridgeWs implements BridgeWebSocketLike {
      readyState = 1
      send(_data: string | Uint8Array | ArrayBuffer): void {}
      close(_code?: number, _reason?: string): void {}
      addEventListener(type: string, listener: (event: unknown) => void): void {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
      }
      removeEventListener(
        type: string,
        listener: (event: unknown) => void,
      ): void {
        const list = listeners.get(type) ?? []
        listeners.set(
          type,
          list.filter(fn => fn !== listener),
        )
      }
    }

    setEnv('CLAUDE_REMOTE_TOOLS_BRIDGE_URL', 'wss://bridge.local.test')
    const client = createDeviceBridgeClient({
      WebSocketCtor: FakeBridgeWs,
      keepaliveIntervalMs: 0,
      maxConsecutiveSlotContention: 1,
    })
    expect(client).toBeDefined()
    client!.start()

    for (const fn of listeners.get('open') ?? []) fn({})
    for (const fn of listeners.get('message') ?? []) {
      fn({
        data: JSON.stringify({
          type: 'authenticated',
          protocolVersion: 0,
          timings: {
            hbIntervalMs: 1000,
            stalenessMs: 3000,
            rpcTimeoutMs: 5000,
          },
        }),
      })
    }
    for (const fn of listeners.get('close') ?? []) {
      fn({ code: 4009, reason: 'slot contested' })
    }
    client!.dispose()

    const names = recordedAnalytics.map(e => e.eventName)
    expect(names).toContain('tengu_device_bridge_connected')
    expect(names).toContain('tengu_device_bridge_heartbeat_unsupported')
    expect(names).toContain('tengu_device_bridge_rejected')
    expect(names).toContain('tengu_device_bridge_reconnect_exhausted')
  })
})
