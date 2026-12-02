import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SandboxManager as BaseSandboxManager,
  type SandboxAskCallback,
  type SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime'
import { runWithSession } from '../../sessionHost.js'
import { runWithNewHostSession } from '../../sessionRoot.js'
import { resetSettingsCache } from '../../settings/settingsCache.js'
import {
  hasMultipleStartedSandboxHosts,
  resolveActiveSandboxAskTarget,
} from '../adapter/hostState.js'
import { SandboxManager } from '../sandbox-adapter.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Auditor A H4: multi-host sandbox ask callback fails closed', () => {
  test('concurrently started Host A (proxy owner) and Host B fail closed instead of routing prompts through Host A', async () => {
    if (!SandboxManager.isSupportedPlatform()) return

    const cfgDir = makeTempDir('h4-sbx-cfg-')
    writeFileSync(
      join(cfgDir, 'settings.json'),
      JSON.stringify({ sandbox: { enabled: true } }),
    )
    const prevCfgDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = cfgDir
    resetSettingsCache()

    const origInitialize = BaseSandboxManager.initialize
    const origUpdateConfig = BaseSandboxManager.updateConfig
    const origReset = BaseSandboxManager.reset
    const origCheckDeps = BaseSandboxManager.checkDependencies

    let capturedWrappedAsk: SandboxAskCallback | undefined
    BaseSandboxManager.checkDependencies = () => ({ errors: [], warnings: [] })
    BaseSandboxManager.initialize = async (
      _cfg: SandboxRuntimeConfig,
      ask?: SandboxAskCallback,
    ) => {
      capturedWrappedAsk = ask
    }
    BaseSandboxManager.updateConfig = () => {}
    BaseSandboxManager.reset = async () => {
      capturedWrappedAsk = undefined
    }

    await SandboxManager.reset()

    const askACalls: string[] = []
    const askBCalls: string[] = []
    const askA: SandboxAskCallback = async pattern => {
      askACalls.push(pattern.host)
      return true
    }
    const askB: SandboxAskCallback = async pattern => {
      askBCalls.push(pattern.host)
      return true
    }

    const wsA = makeTempDir('h4-wsa-')
    const wsB = makeTempDir('h4-wsb-')

    try {
      await runWithNewHostSession(
        { id: 'h4-host-a', cwd: wsA, originalCwd: wsA },
        async sessionA => {
          await SandboxManager.initialize(askA)
          expect(hasMultipleStartedSandboxHosts()).toBe(false)
          expect(resolveActiveSandboxAskTarget()?.callback).toBe(askA)

          // Single host A works cleanly
          expect(
            await capturedWrappedAsk!({ host: 'only-a.example', port: 443 }),
          ).toBe(true)
          expect(askACalls).toEqual(['only-a.example'])

          await runWithNewHostSession(
            { id: 'h4-host-b', cwd: wsB, originalCwd: wsB },
            async sessionB => {
              await SandboxManager.initialize(askB)
              expect(hasMultipleStartedSandboxHosts()).toBe(true)

              // While BOTH Host A and Host B are started concurrently, proxy
              // callbacks firing under Host A's captured ALS MUST fail closed
              // so Host B's network request cannot be routed to Host A's askA!
              const underA = await runWithSession(sessionA, () =>
                capturedWrappedAsk!({ host: 'host-b-req.example', port: 443 }),
              )
              expect(underA).toBe(false)
              expect(askACalls).toEqual(['only-a.example'])
              expect(askBCalls).toEqual([])

              const underB = await runWithSession(sessionB, () =>
                capturedWrappedAsk!({ host: 'host-b-req2.example', port: 443 }),
              )
              expect(underB).toBe(false)
              expect(askBCalls).toEqual([])

              // Once Host A resets, Host B is the SOLE surviving started host ->
              // proxy callback under Host A's captured ALS cleanly reaches askB!
              await runWithSession(sessionA, () => SandboxManager.reset())
              expect(hasMultipleStartedSandboxHosts()).toBe(false)
              const afterAReset = await runWithSession(sessionA, () =>
                capturedWrappedAsk!({
                  host: 'sole-b.example',
                  port: 443,
                }),
              )
              expect(afterAReset).toBe(true)
              expect(askBCalls).toEqual(['sole-b.example'])

              await SandboxManager.reset()
            },
          )
        },
      )
    } finally {
      BaseSandboxManager.initialize = origInitialize
      BaseSandboxManager.updateConfig = origUpdateConfig
      BaseSandboxManager.reset = origReset
      BaseSandboxManager.checkDependencies = origCheckDeps
      await SandboxManager.reset().catch(() => {})
      if (prevCfgDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevCfgDir
      }
      resetSettingsCache()
    }
  })
})
