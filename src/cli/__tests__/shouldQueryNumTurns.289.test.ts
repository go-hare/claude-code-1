/**
 * densable 2.1.289 — shouldQuery:false early result does not count
 * existing messages as num_turns (held task notifications stay held).
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ENGINE = join(import.meta.dir, '../../QueryEngine.ts')
const LOCAL_CMD_OUT = join(
  import.meta.dir,
  '../../queryEngine/localCommandOutput.ts',
)

describe('densable 2.1.289 shouldQuery:false num_turns', () => {
  test('early return yields num_turns 0 not messages.length - 1', () => {
    const engineSrc = readFileSync(ENGINE, 'utf8')
    const guardIdx = engineSrc.indexOf('if (!prep.prepared.shouldQuery)')
    expect(guardIdx).toBeGreaterThan(0)
    expect(engineSrc.slice(guardIdx, guardIdx + 200)).toContain(
      'emitLocalCommandResult',
    )

    const localSrc = readFileSync(LOCAL_CMD_OUT, 'utf8')
    expect(localSrc).toContain('num_turns: 0')
    expect(localSrc).not.toContain('num_turns: messages.length - 1')
  })
})
