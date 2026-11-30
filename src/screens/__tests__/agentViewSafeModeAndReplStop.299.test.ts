import { describe, expect, test } from 'bun:test'
import fs from 'fs'
import path from 'path'
import { SettingsSchema } from '../../utils/settings/types.js'

describe('2.1.299-301 REPL / AgentView / Settings alignment', () => {
  test('#567 SettingsSchema accepts idleCompaction boolean', () => {
    const schema = SettingsSchema()
    expect(schema.parse({ idleCompaction: false }).idleCompaction).toBe(false)
    expect(schema.parse({ idleCompaction: true }).idleCompaction).toBe(true)
    expect(schema.parse({}).idleCompaction).toBeUndefined()
  })

  test('#574 AgentView FleetPeekPanel renders safe mode line when --safe-mode is in respawnFlags and not heldInTerminal', () => {
    const agentViewDir = path.resolve(__dirname, '../agentView')
    const src = [
      fs.readFileSync(path.resolve(__dirname, '../AgentView.tsx'), 'utf8'),
      ...fs
        .readdirSync(agentViewDir)
        .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
        .sort()
        .map(f => fs.readFileSync(path.join(agentViewDir, f), 'utf8')),
    ].join('\n')
    expect(src).toContain("includes('--safe-mode')")
    expect(src).toContain('!heldInTerminal')
    expect(src).toContain('<Text dimColor>safe mode</Text>')
    expect(src).toContain('<Text dimColor>customizations are off</Text>')
  })

  test('#871 REPL tracks lastTurnStopTime on onCancel and publishes to idleReturnTurnSourceRef', () => {
    const streamingSrc = fs.readFileSync(
      path.resolve(__dirname, '../repl/useReplStreamingAndSpinner.ts'),
      'utf8',
    )
    const cancelSrc = fs.readFileSync(
      path.resolve(__dirname, '../repl/useReplCancelAndQueue.ts'),
      'utf8',
    )
    expect(streamingSrc).toContain(
      'const [lastTurnStopTime, setLastTurnStopTime] = useState(0)',
    )
    expect(cancelSrc).toContain('setLastTurnStopTime(Date.now())')
    expect(streamingSrc).toContain('lastTurnStopTime,')
  })
})
