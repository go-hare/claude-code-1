import { describe, expect, test } from 'bun:test'
import fs from 'fs'
import path from 'path'
import {
  KeyboardEvent,
  SPECIAL_KEY_NAMES,
} from '../../../packages/@ant/ink/src/core/events/keyboard-event.js'
import {
  INITIAL_STATE,
  type ParsedKey,
  parseMultipleKeypresses,
} from '../../../packages/@ant/ink/src/core/parse-keypress.js'

const readAgentViewSrc = (): string => {
  const agentViewDir = path.resolve(__dirname, '../agentView')
  return [
    fs.readFileSync(path.resolve(__dirname, '../AgentView.tsx'), 'utf8'),
    ...fs
      .readdirSync(agentViewDir)
      .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
      .sort()
      .map(f => fs.readFileSync(path.join(agentViewDir, f), 'utf8')),
  ].join('\n')
}

describe('2.1.299-300 AgentView alignment', () => {
  test('#573 AgentView supports /fast and opens settingPicker on bare /model, /effort, /fast', () => {
    const src = readAgentViewSrc()
    expect(src).toContain('sessionFastMode')
    expect(src).toContain('setSettingPicker')
    expect(src).toContain("setting: 'model'")
    expect(src).toContain("setting: 'effort'")
    expect(src).toContain("setting: 'fast'")
    expect(src).toContain(
      "quitToken === '/fast' || quitToken.startsWith('/fast ')",
    )
  })

  test('#771 burst words "up", "down", "escape", "return", "tab" emit literal characters and never produce special KeyboardEvent keys', () => {
    for (const word of ['up', 'down', 'escape', 'return', 'tab']) {
      const [events] = parseMultipleKeypresses(INITIAL_STATE, word)
      const keys = events.filter((ev): ev is ParsedKey => ev.kind === 'key')
      expect(keys.length).toBe(word.length)
      expect(keys.map(k => k.sequence).join('')).toBe(word)
      for (const k of keys) {
        const kbEvent = new KeyboardEvent(k)
        expect(SPECIAL_KEY_NAMES.has(kbEvent.key)).toBe(false)
        expect(SPECIAL_KEY_NAMES.has(kbEvent.name)).toBe(false)
        expect(kbEvent.key.length).toBe(1)
      }
    }
    const src = readAgentViewSrc()
    expect(src).toContain('multi-character printable bursts')
  })
})
