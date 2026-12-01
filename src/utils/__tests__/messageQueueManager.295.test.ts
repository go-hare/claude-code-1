import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearPendingHistoryEntries,
  getHistory,
  removeLastFromHistory,
} from '../../history.js'
import {
  enqueue,
  popAllEditable,
  resetCommandQueue,
} from '../messageQueueManager.js'

describe('Official 2.1.295 #424 queued message pulled back into prompt stays in history', () => {
  afterEach(() => {
    resetCommandQueue()
    clearPendingHistoryEntries()
  })

  test('popAllEditable records pulled-back queued messages in history with armUndo: false', async () => {
    const prevChild = process.env.CLAUDE_CODE_CHILD_SESSION
    const prevClaudeCode = process.env.CLAUDECODE
    const prevSkip = process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    const tempConfigDir = mkdtempSync(join(tmpdir(), 'cc-mq-history-295-'))

    delete process.env.CLAUDE_CODE_CHILD_SESSION
    delete process.env.CLAUDECODE
    delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
    process.env.CLAUDE_CONFIG_DIR = tempConfigDir

    try {
      enqueue({
        value: 'queued message 424',
        mode: 'prompt',
      })

      const popped = popAllEditable('', 0)
      expect(popped?.text).toBe('queued message 424')

      // removeLastFromHistory must NOT undo it because armUndo was false
      removeLastFromHistory()

      const entries: string[] = []
      for await (const entry of getHistory()) {
        entries.push(entry.display)
        if (entries.length >= 5) break
      }
      expect(entries).toContain('queued message 424')
    } finally {
      clearPendingHistoryEntries()
      if (prevChild === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION
      else process.env.CLAUDE_CODE_CHILD_SESSION = prevChild
      if (prevClaudeCode === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = prevClaudeCode
      if (prevSkip === undefined)
        delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
      else process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = prevSkip
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      rmSync(tempConfigDir, { recursive: true, force: true })
    }
  })
})
