import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPromptInputSourceTree } from './readPromptInputSourceTree.js'

const TEXT = join(import.meta.dir, '../../../hooks/useTextInput.ts')

describe('densable 2.1.289 Ctrl+C draft recover wiring', () => {
  test('useTextInput calls onHoldCleared before clearing on Ctrl+C', () => {
    const src = readFileSync(TEXT, 'utf8')
    expect(src).toContain('onHoldCleared?: () => void')
    const start = src.indexOf('const handleCtrlCDoublePress = useDoublePress')
    expect(start).toBeGreaterThan(0)
    const body = src.slice(start, start + 500)
    expect(body.indexOf('onHoldCleared?.()')).toBeGreaterThan(0)
    expect(body.indexOf('onHoldCleared?.()')).toBeLessThan(
      body.indexOf("onChange('')"),
    )
    const srStart = src.indexOf('const handleCtrlC = () =>')
    expect(srStart).toBeGreaterThan(start)
    const srBody = src.slice(srStart, srStart + 500)
    expect(srBody.indexOf('onHoldCleared?.()')).toBeGreaterThan(0)
    expect(srBody.indexOf('onHoldCleared?.()')).toBeLessThan(
      srBody.indexOf("onChange('')"),
    )
  })

  test('PromptInput restores held draft on empty historyUp before queue/history', () => {
    const src = readPromptInputSourceTree()
    expect(src).toContain('restoreCleared(liveInputRef.current)')
    expect(src).toContain('onHoldCleared:')
    expect(src).toContain('holdCleared({')
    const hist = src.indexOf('function handleHistoryUp')
    const restore = src.indexOf('restoreCleared(liveInputRef.current)', hist)
    const queue = src.indexOf('queueEditIndexAfterHistoryUp', hist)
    const historyCall = src.indexOf('onHistoryUp()', hist)
    expect(restore).toBeGreaterThan(hist)
    expect(queue).toBeGreaterThan(restore)
    expect(historyCall).toBeGreaterThan(restore)
    const restoreBody = src.slice(restore, historyCall)
    expect(restoreBody).not.toContain("text: 'Draft restored'")
    const stash = src.indexOf('const handleStash = useCallback')
    expect(stash).toBeGreaterThan(0)
    expect(src.slice(stash, stash + 1200)).not.toContain(
      "text: 'Draft restored'",
    )
    const submitController = readFileSync(
      join(import.meta.dir, '../../../screens/repl/SubmitController.ts'),
      'utf8',
    )
    const restores = [
      ...submitController.matchAll(/setStashedPrompt\(undefined\)/g),
    ]
    expect(restores.length).toBeGreaterThanOrEqual(1)
    for (const hit of restores) {
      const after = submitController.slice(
        hit.index ?? 0,
        (hit.index ?? 0) + 280,
      )
      expect(after).toContain("text: 'Draft restored'")
    }
    const helperCalls = [
      ...submitController.matchAll(/this\.#restoreStashedPrompt\(/g),
    ]
    expect(helperCalls.length).toBeGreaterThanOrEqual(2)
  })
})
