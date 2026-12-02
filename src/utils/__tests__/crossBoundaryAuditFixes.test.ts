import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHostEngine } from 'src/engine/hostEngine.js'
import { getFlagSettingsFromLayers } from 'src/engine/permissionLayerReaders.js'
import { unzipFile } from 'src/utils/dxt/zip.js'
import { walkPermissionPaths } from 'src/utils/fsOperations.js'

describe('Cross-boundary audit fixes', () => {
  test('B-M5: unzipFile rejects spoofed ZIP64 EOCD sentinel without a valid ZIP64 locator', async () => {
    const buf = Buffer.alloc(22)
    buf.writeUInt32LE(0x06054b50, 0) // EOCD signature
    buf.writeUInt16LE(0xffff, 10) // spoofed ZIP64 totalEntries sentinel
    buf.writeUInt32LE(0xffffffff, 12) // spoofed ZIP64 cdSize sentinel
    buf.writeUInt32LE(0xffffffff, 16) // spoofed ZIP64 cdOffset sentinel

    await expect(unzipFile(buf)).rejects.toThrow(
      /ZIP64 sentinel without valid ZIP64 locator/,
    )
  })

  test('E-H1/E-M1: walkPermissionPaths canonicalizes symlinked parent dir for character devices', () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'walk-dev-sym-'))
    try {
      const devLink = join(dir, 'dev-link')
      symlinkSync('/dev', devLink)
      const walked = walkPermissionPaths(join(devLink, 'null'))
      expect(walked.paths).toContain('/dev/null')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('A-M7: HostEngine set_model clears sticky pendingFlagSettings.model for all consumers', async () => {
    const seenFlagSettings: Array<Record<string, unknown> | undefined> = []
    const engine = createHostEngine({
      prepareTurn: () => ({ toolUseContext: {} }),
      runTurn: async function* (prepared) {
        seenFlagSettings.push(
          getFlagSettingsFromLayers(
            (prepared as { toolUseContext?: unknown })
              .toolUseContext as Parameters<
              typeof getFlagSettingsFromLayers
            >[0],
          ) as Record<string, unknown> | undefined,
        )
        yield { type: 'assistant', text: 'done' }
      },
      log: () => {},
    })

    engine.dispatch({
      type: 'apply_flag_settings',
      settings: { model: 'claude-sonnet-4-6', effortLevel: 'high' },
    })
    engine.dispatch({ type: 'set_model', model: 'claude-opus-4-6' })
    engine.dispatch({ type: 'turn', uuid: 't-1' })

    let sawAssistant = false
    for (let i = 0; i < 6; i++) {
      const step = await engine.next()
      if (step.done) break
      if ((step.value as { type?: string })?.type === 'assistant') {
        sawAssistant = true
        break
      }
    }
    await engine.return()

    expect(sawAssistant).toBe(true)
    expect(seenFlagSettings).toEqual([{ effortLevel: 'high' }])
  })
})
