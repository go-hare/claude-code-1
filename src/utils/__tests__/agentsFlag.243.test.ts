import { readFileSync } from 'fs'
import { join } from 'path'
import { readMainSourceTree } from '../../cli/__tests__/readMainSourceTree.js'
import { describe, expect, test } from 'bun:test'

describe('--agents 243 fatal JSON', () => {
  test('main exits like --mcp-config on invalid --agents', () => {
    const src = readMainSourceTree()
    expect(src).toContain('Error: Invalid --agents configuration:')
    expect(src).toContain('parseAgentsFromJsonOrThrow')
  })

  test('loadAgentsDir exports the throwing parser', () => {
    const src = readFileSync(
      join(import.meta.dir, '../../../src/tools/AgentTool/loadAgentsDir.ts'),
      'utf8',
    )
    expect(src).toContain('export function parseAgentsFromJsonOrThrow')
  })
})
