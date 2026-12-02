import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFlagSettingsInline,
  getMainLoopModelOverride,
  setFlagSettingsInline,
  setMainLoopModelOverride,
} from 'src/bootstrap/state.js'
import {
  addSessionCronTask,
  registerLoopCronTaskRemovedHook,
  removeSessionCronTasks,
} from 'src/bootstrap/state/sessionFeatures.js'
import { getFlagSettingsFromLayers } from 'src/engine/permissionLayerReaders.js'
import { createEmbeddedHost } from 'src/entrypoints/sdk/embeddedHost.js'
import { QueryEngine } from 'src/QueryEngine.js'
import {
  emitGrowthBookExperimentTo1P,
  registerGrowthBookExperimentSink,
} from 'src/services/analytics/growthbookExperimentSink.js'
import {
  registerCodeModePrimitiveToolsResolver,
  registerDefaultCodeModePrimitiveToolsResolver,
  resolveCodeModePrimitiveTools,
} from 'src/services/codeMode/optIn.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import {
  logTeammateViewEvent,
  registerTeammateViewTelemetryLogger,
} from 'src/state/teammateViewTelemetry.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/Tool.js'
import { enableConfigs } from 'src/utils/config.js'
import { logForDebugging } from 'src/utils/debug.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import {
  emitTerminalSequence,
  registerTerminalSequenceWriter,
} from 'src/utils/hooks/terminalSequence.js'
import { createAssistantMessage } from 'src/utils/messages.js'
import {
  areAllEffortLaunchPinsUnpinned,
  resetEffortLaunchPinsForTests,
} from 'src/utils/model/effortCatalog.js'
import {
  createSessionHost,
  getBootstrapSession,
  runWithNewHostSession,
} from 'src/utils/sessionHost.js'
import { createRootSession, runWithSession } from 'src/utils/sessionRoot.js'
import { registerSlowOperationDebugLogger } from 'src/utils/slowOperations.js'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

describe('Lane B multi-host isolation and control-plane regressions', () => {
  test('P1-1: first-import built-in primitive tools resolver inside EmbeddedHost populates process default for subsequent hosts while preserving per-host overrides', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'cm-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'cm-b', diskless: true })
    const clearDefault =
      registerDefaultCodeModePrimitiveToolsResolver(undefined)
    let unregDefaultInA: (() => void) | undefined
    try {
      const resolvedA = await hostA.run(async () => {
        unregDefaultInA = registerDefaultCodeModePrimitiveToolsResolver(() => [
          { name: 'Bash' },
          { name: 'Read' },
        ])
        return resolveCodeModePrimitiveTools<{ name: string }>(
          [],
          getEmptyToolPermissionContext(),
        ).map(t => t.name)
      })

      const resolvedB = await hostB.run(async () =>
        resolveCodeModePrimitiveTools<{ name: string }>(
          [],
          getEmptyToolPermissionContext(),
        ).map(t => t.name),
      )

      const resolvedDefault = resolveCodeModePrimitiveTools<{ name: string }>(
        [],
        getEmptyToolPermissionContext(),
      ).map(t => t.name)

      const clearedOnB = await hostB.run(() => {
        const unregClearB = registerCodeModePrimitiveToolsResolver(undefined)
        try {
          return resolveCodeModePrimitiveTools<{ name: string }>(
            [],
            getEmptyToolPermissionContext(),
          ).map(t => t.name)
        } finally {
          unregClearB()
        }
      })

      expect(resolvedA).toEqual(['Bash', 'Read'])
      expect(resolvedB).toEqual(['Bash', 'Read'])
      expect(resolvedDefault).toEqual(['Bash', 'Read'])
      expect(clearedOnB).toEqual([])
    } finally {
      unregDefaultInA?.()
      clearDefault()
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('P1-2: terminalSequence writers and null resets are isolated per SessionHost', async () => {
    const hostA = createEmbeddedHost({ tenantId: 'term-a', diskless: true })
    const hostB = createEmbeddedHost({ tenantId: 'term-b', diskless: true })
    const seenByA: string[] = []
    const seenByB: string[] = []
    try {
      await hostA.run(() => {
        registerTerminalSequenceWriter(seq => seenByA.push(seq))
      })
      await hostB.run(() => {
        registerTerminalSequenceWriter(seq => seenByB.push(seq))
      })

      await hostA.run(() => {
        emitTerminalSequence('\x1b]9;tenant-a\x07')
      })
      await hostB.run(() => {
        registerTerminalSequenceWriter(null)
      })
      await hostA.run(() => {
        emitTerminalSequence('\x1b]9;tenant-a-after-b-reset\x07')
      })

      expect(seenByA).toEqual([
        '\x1b]9;tenant-a\x07',
        '\x1b]9;tenant-a-after-b-reset\x07',
      ])
      expect(seenByB).toEqual([])
    } finally {
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test('P1-3: one-time callback registration flushes pre-registration HostSlot buffers inside each host ALS context', () => {
    const sessionA = createRootSession({
      host: createSessionHost(),
      id: 'p13-tenant-a',
      project: { originalCwd: '/tmp', projectRoot: '/tmp', cwd: '/tmp' },
    })
    const sessionB = createRootSession({
      host: createSessionHost(),
      id: 'p13-tenant-b',
      project: { originalCwd: '/tmp', projectRoot: '/tmp', cwd: '/tmp' },
    })

    const unregExistingLoop = registerLoopCronTaskRemovedHook(() => {})
    unregExistingLoop()
    registerTeammateViewTelemetryLogger(undefined)
    registerGrowthBookExperimentSink(null)
    registerSlowOperationDebugLogger(undefined)

    let unregLoop: (() => void) | undefined
    try {
      runWithSession(sessionA, () => {
        addSessionCronTask({
          id: 'loop-a',
          cron: '* * * * *',
          prompt: 'tick-a',
          createdAt: Date.now(),
          kind: 'loop',
        })
        removeSessionCronTasks(['loop-a'])
        logTeammateViewEvent('tengu_transcript_view_enter')
        emitGrowthBookExperimentTo1P({
          experimentId: 'exp-a',
          variationId: 1,
        })
      })

      runWithSession(sessionB, () => {
        addSessionCronTask({
          id: 'loop-b',
          cron: '* * * * *',
          prompt: 'tick-b',
          createdAt: Date.now(),
          kind: 'loop',
        })
        removeSessionCronTasks(['loop-b'])
        logTeammateViewEvent('tengu_transcript_view_exit')
        emitGrowthBookExperimentTo1P({
          experimentId: 'exp-b',
          variationId: 2,
        })
      })

      const loopSessions: string[] = []
      const teammateRecords: Array<{ sessionId: string; event: string }> = []
      const experimentRecords: Array<{
        sessionId: string
        experimentId: string
      }> = []

      runWithSession(sessionB, () => {
        unregLoop = registerLoopCronTaskRemovedHook(() => {
          loopSessions.push(getBootstrapSession().id)
        })
        registerTeammateViewTelemetryLogger(event => {
          teammateRecords.push({
            sessionId: getBootstrapSession().id,
            event,
          })
        })
        registerGrowthBookExperimentSink(exp => {
          experimentRecords.push({
            sessionId: getBootstrapSession().id,
            experimentId: exp.experimentId,
          })
        })
      })

      expect(loopSessions.sort()).toEqual(['p13-tenant-a', 'p13-tenant-b'])
      expect(teammateRecords).toContainEqual({
        sessionId: 'p13-tenant-a',
        event: 'tengu_transcript_view_enter',
      })
      expect(teammateRecords).toContainEqual({
        sessionId: 'p13-tenant-b',
        event: 'tengu_transcript_view_exit',
      })
      expect(experimentRecords).toContainEqual({
        sessionId: 'p13-tenant-a',
        experimentId: 'exp-a',
      })
      expect(experimentRecords).toContainEqual({
        sessionId: 'p13-tenant-b',
        experimentId: 'exp-b',
      })
    } finally {
      unregLoop?.()
      registerTeammateViewTelemetryLogger(undefined)
      registerGrowthBookExperimentSink(null)
      registerSlowOperationDebugLogger(logForDebugging)
    }
  })

  test('P1-3: slowOperations pre-registration debug logs flush inside each host ALS context upon registerSlowOperationDebugLogger', async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--feature=SLOW_OPERATION_LOGGING',
        '--eval',
        `
        import { createSessionHost, getBootstrapSession } from './src/utils/sessionHost.ts';
        import { createRootSession, runWithSession } from './src/utils/sessionRoot.ts';
        import { registerSlowOperationDebugLogger, slowLogging } from './src/utils/slowOperations.ts';

        function runSlowStep(label) {
          using _ = slowLogging\`step(\${label})\`;
          const end = performance.now() + 2;
          while (performance.now() < end) {}
        }

        registerSlowOperationDebugLogger(undefined);
        const sessionA = createRootSession({
          host: createSessionHost(),
          id: 'slow-tenant-a',
          project: { originalCwd: '/tmp', projectRoot: '/tmp', cwd: '/tmp' },
        });
        const sessionB = createRootSession({
          host: createSessionHost(),
          id: 'slow-tenant-b',
          project: { originalCwd: '/tmp', projectRoot: '/tmp', cwd: '/tmp' },
        });

        runWithSession(sessionA, () => {
          runSlowStep('a');
        });
        runWithSession(sessionB, () => {
          runSlowStep('b');
        });

        const seen = [];
        runWithSession(sessionB, () => {
          registerSlowOperationDebugLogger(msg => {
            seen.push({ sessionId: getBootstrapSession().id, msg });
          });
        });
        process.stdout.write(JSON.stringify(seen));
        `,
      ],
      {
        cwd: new URL('../..', import.meta.url).pathname,
        env: {
          ...process.env,
          DISABLE_TELEMETRY: '1',
          CLAUDE_CODE_SLOW_OPERATION_THRESHOLD_MS: '0',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code).toBe(0)
    expect(stderr).toBe('')
    const parsed = JSON.parse(stdout) as Array<{
      sessionId: string
      msg: string
    }>
    expect(parsed.map(r => r.sessionId).sort()).toEqual([
      'slow-tenant-a',
      'slow-tenant-b',
    ])
  })

  test('P1-6: HostEngine and QueryEngine applyFlagSettings reject invalid patches, strip null tombstones, and sync effortLevel/ultracode + launch pins', async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), 'laneb-p16-'))
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.CLAUDE_CONFIG_DIR = isolatedDir
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-laneb-p16'
    try {
      enableConfigs()
      let appState = getDefaultAppState()
      const seenLayers: Array<Record<string, unknown> | undefined> = []

      const qe = runWithNewHostSession(
        {
          id: randomUUID(),
          cwd: isolatedDir,
          originalCwd: isolatedDir,
          projectRoot: isolatedDir,
        },
        () => {
          enableConfigs()
          return new QueryEngine({
            cwd: isolatedDir,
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
            queryFn: async function* (params: {
              toolUseContext: ToolUseContext
            }) {
              seenLayers.push(getFlagSettingsFromLayers(params.toolUseContext))
              yield createAssistantMessage({ content: 'ok' })
              return { reason: 'completed' }
            } as never,
          })
        },
      )

      const session = qe.getBoundSession()!
      runWithSession(session, () => {
        resetEffortLaunchPinsForTests()
      })

      await qe.applyFlagSettings({
        cleanupPeriodDays: 14,
        model: 'claude-haiku-4-5-20251001',
      })
      await qe.applyFlagSettings({ cleanupPeriodDays: 'not-a-number' })
      await qe.applyFlagSettings({ model: null, includeCoAuthoredBy: false })
      await qe.applyFlagSettings({ effortLevel: 'low', ultracode: true })

      runWithSession(session, () => {
        setMainLoopModelOverride('claude-sonnet-4-6')
        setFlagSettingsInline({})
      })

      for await (const _ of qe.submitMessage('turn replay check')) {
        // drain
      }

      runWithSession(session, () => {
        expect(seenLayers[0]).toEqual({
          cleanupPeriodDays: 14,
          includeCoAuthoredBy: false,
          effortLevel: 'low',
          ultracode: true,
        })
        expect(getFlagSettingsInline()).toEqual({
          cleanupPeriodDays: 14,
          includeCoAuthoredBy: false,
          effortLevel: 'low',
          ultracode: true,
        })
        expect(getMainLoopModelOverride()).toBe('claude-sonnet-4-6')
        expect(appState.sessionEffort).toEqual({ kind: 'level', value: 'low' })
        expect(appState.ultracode).toBe(true)
        expect(areAllEffortLaunchPinsUnpinned()).toBe(true)
      })

      qe.close()
    } finally {
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey
      }
      rmSync(isolatedDir, { recursive: true, force: true })
    }
  })
})
