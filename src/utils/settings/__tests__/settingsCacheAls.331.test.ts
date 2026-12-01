import { describe, expect, test } from 'bun:test'
import {
  getBootstrapSessionHost,
  runWithNewHostSession,
  type SessionHost,
} from '../../sessionHost.js'
import {
  isHoverRestOn,
  recordHoverRestDecision,
  resetHoverRestPinForTests,
} from '../../storageV5/index.js'
import {
  getSettingsOwner,
  resetAllLiveHostSettingsCaches,
} from '../settingsCache.js'
import type { SettingsPrimer } from '../settingsPrimer.js'

describe('M-ALS: resetAllLiveHostSettingsCaches runs target.invalidateAll in target host ALS', () => {
  test('evaluates isHoverRestOn() and onInvalidate listeners in each target host ALS instead of caller ALS', async () => {
    let hostA: SessionHost | undefined
    let hostB: SessionHost | undefined
    const observedInListenerA: Array<{
      host: SessionHost
      hoverRest: boolean
    }> = []
    const observedInListenerB: Array<{
      host: SessionHost
      hoverRest: boolean
    }> = []

    const retainedPath = '/virtual/host-a/user-settings.json'

    await runWithNewHostSession(
      { id: 'settings-als-host-a', cwd: '/tmp', originalCwd: '/tmp' },
      async () => {
        hostA = getBootstrapSessionHost()
        resetHoverRestPinForTests()
        recordHoverRestDecision(true)
        expect(isHoverRestOn()).toBe(true)

        const ownerA = getSettingsOwner()
        // Attach a truthy primer stub + retained layer so userLayer:'retain'
        // keeps retained parsed files ONLY when settingsPrimerGate() sees
        // Host A's isHoverRestOn() === true.
        ownerA.primer = {} as SettingsPrimer
        ownerA.retainLayer(retainedPath, {
          settings: { model: 'claude-sonnet-4-6' },
          errors: [],
        })
        ownerA.onInvalidate(() => {
          observedInListenerA.push({
            host: getBootstrapSessionHost(),
            hoverRest: isHoverRestOn(),
          })
        })

        // Now switch into Host B (where hover-rest is OFF) and invoke the
        // process-wide fan-out invalidator.
        await runWithNewHostSession(
          { id: 'settings-als-host-b', cwd: '/tmp', originalCwd: '/tmp' },
          async () => {
            hostB = getBootstrapSessionHost()
            resetHoverRestPinForTests()
            recordHoverRestDecision(false)
            expect(isHoverRestOn()).toBe(false)
            expect(hostB).not.toBe(hostA)

            const ownerB = getSettingsOwner()
            ownerB.onInvalidate(() => {
              observedInListenerB.push({
                host: getBootstrapSessionHost(),
                hoverRest: isHoverRestOn(),
              })
            })

            resetAllLiveHostSettingsCaches({ userLayer: 'retain' })
          },
        )

        // Host A's listener MUST have run inside Host A's ALS context
        expect(observedInListenerA).toHaveLength(1)
        expect(observedInListenerA[0]?.host).toBe(hostA)
        expect(observedInListenerA[0]?.hoverRest).toBe(true)

        // Host A's retained layer MUST be preserved (proving settingsPrimerGate()
        // evaluated isHoverRestOn() under Host A, not caller Host B)
        expect(ownerA.parsedFiles.get(retainedPath)?.settings).toEqual({
          model: 'claude-sonnet-4-6',
        })

        // Host B's listener MUST have run inside Host B's ALS context
        expect(observedInListenerB).toHaveLength(1)
        expect(hostB).toBeDefined()
        expect(observedInListenerB[0]?.host).toBe(hostB!)
        expect(observedInListenerB[0]?.hoverRest).toBe(false)

        resetHoverRestPinForTests()
      },
    )
  })
})
