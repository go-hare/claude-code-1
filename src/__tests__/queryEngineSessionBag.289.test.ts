/**
 * Headless ask() must keep print's session toolState and a credentials
 * handle on both tool contexts. The stop-hook snapshot copies that context,
 * so a later side question sees the same bag.
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

const engine = readFileSync(
  new URL('../QueryEngine.ts', import.meta.url),
  'utf8',
)
const typesSrc = readFileSync(
  new URL('../queryEngine/types.ts', import.meta.url),
  'utf8',
)
const turnPrepSrc = readFileSync(
  new URL('../queryEngine/turnPreparation.ts', import.meta.url),
  'utf8',
)
const streamLoopSrc = readFileSync(
  new URL('../queryEngine/turnStreamLoop.ts', import.meta.url),
  'utf8',
)
const printDir = fileURLToPath(new URL('../cli/print', import.meta.url))
const printSrc = [
  readFileSync(new URL('../cli/print.ts', import.meta.url), 'utf8'),
  ...readdirSync(printDir)
    .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
    .sort()
    .map(f => readFileSync(join(printDir, f), 'utf8')),
].join('\n')

describe('QueryEngine session bag', () => {
  test('both tool contexts keep the engine bag and pinned credentials', () => {
    const contexts = turnPrepSrc.split('processUserInputContext').length - 1
    expect(contexts).toBeGreaterThanOrEqual(2)
    const bag = turnPrepSrc.match(/toolState: state\.sessionToolState/g) ?? []
    const creds =
      turnPrepSrc.match(
        /toolState: state\.sessionToolState,\n {4}credentials: headlessCredentials\(state\.config\.credentials\)/g,
      ) ?? []
    expect(bag).toHaveLength(2)
    expect(creds).toHaveLength(2)
    expect(engine).toContain(
      'this.sessionToolState = config.toolState ?? new ToolStateSlots()',
    )
  })

  test('headless print wires the session bag directly into QueryEngine', () => {
    const ctor = printSrc.indexOf('const queryEngine = new QueryEngine({')
    expect(ctor).toBeGreaterThan(-1)
    const end = printSrc.indexOf('snipReplay:', ctor)
    expect(end).toBeGreaterThan(ctor)
    const head = printSrc.slice(ctor, end)
    expect(head).toContain('toolState: sessionToolState,')
    expect(head).toContain('taskRegistry: sessionTaskRegistry,')
    expect(typesSrc).toContain('toolState?: ToolStateSlots')
    expect(typesSrc).toContain("credentials?: ToolUseContext['credentials']")
  })

  test('active_goal applies AppState only (gold worker, no idle cancel)', () => {
    const start = streamLoopSrc.indexOf("case 'active_goal'")
    const end = streamLoopSrc.indexOf("case 'assistant'")
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const block = streamLoopSrc.slice(start, end)
    expect(block).toContain('setAppState')
    expect(block).toContain('activeGoal: value')
    expect(block).not.toContain('cancelPendingGoalIdleCheckin')
    expect(engine).not.toContain("from './services/goal/goalIdleCheckin.js'")
    expect(streamLoopSrc).not.toContain('goalIdleCheckin')
  })
})
