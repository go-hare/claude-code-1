import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readMainSourceTree } from './readMainSourceTree.js'

const ROOT = join(import.meta.dir, '../../..')

function readModuleTree(entryPath: string, subDir: string): string {
  return [
    readFileSync(entryPath, 'utf8'),
    ...readdirSync(subDir)
      .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
      .sort()
      .map(f => readFileSync(join(subDir, f), 'utf8')),
  ].join('\n')
}

describe('Wave 3 cross-file wiring (#969, #1170, #984, costMetadataPusher)', () => {
  test('src/cli/print.ts declares costMetadataPusher inside runHeadlessStreaming and wires #969', () => {
    const streamingSrc = readFileSync(
      join(ROOT, 'src/cli/print/streamingSession.ts'),
      'utf8',
    )
    const streamingIdx = streamingSrc.indexOf('function runHeadlessStreaming')
    expect(streamingIdx).toBeGreaterThan(-1)
    const streamingBody = streamingSrc.slice(streamingIdx)
    expect(streamingBody).toContain(
      'const costMetadataPusher = new CostMetadataPusher(',
    )
    expect(streamingBody).toContain('setBackgroundCeilingProvider(')
    expect(streamingBody).toContain('setSpawnedTurnTakenCallback(')
    expect(streamingBody).toContain('startControlInputLoop(streamCtx)')

    const turnDrainSrc = readFileSync(
      join(ROOT, 'src/cli/print/turnDrain.ts'),
      'utf8',
    )
    expect(turnDrainSrc).toContain(
      'streamCtx.costMetadataPusher.pushIfChanged()',
    )

    const controlLoopSrc = readFileSync(
      join(ROOT, 'src/cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(controlLoopSrc).toContain('markSessionStoppedForPluginInput()')

    const remoteHandlersSrc = readFileSync(
      join(ROOT, 'src/cli/print/remoteAndSessionControlHandlers.ts'),
      'utf8',
    )
    expect(remoteHandlersSrc).toContain('markSessionStoppedForPluginInput()')
  })

  test('src/query.ts #984 uses shouldSuppressInterruptionMessage instead of missing hasImmediateInterruptionMessage', () => {
    const src = readModuleTree(
      join(ROOT, 'src/query.ts'),
      join(ROOT, 'src/query'),
    )
    expect(src).not.toContain('hasImmediateInterruptionMessage')
    expect(src).toContain('!shouldSuppressInterruptionMessage(')
  })

  test('src/main.tsx #1170 registers ultrareview [target] with --trust-workspace', () => {
    const src = readMainSourceTree()
    expect(src).toContain(".command('ultrareview [target]')")
    expect(src).toContain("'--trust-workspace'")
    expect(src).toContain('checkUltrareviewWorkspaceTrust')
  })
})
