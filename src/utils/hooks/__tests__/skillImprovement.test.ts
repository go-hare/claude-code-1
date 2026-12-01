import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { isSkillImprovementEnabled } from '../skillImprovement.js'

let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = { ...process.env }
})

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key]
    }
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else if (process.env[key] !== value) {
      process.env[key] = value
    }
  }
})

describe('skillImprovement', () => {
  test('is enabled when skill learning is enabled', () => {
    process.env.SKILL_LEARNING_ENABLED = '1'
    delete process.env.SKILL_IMPROVEMENT_ENABLED

    expect(isSkillImprovementEnabled()).toBe(true)
  })

  test('explicit skill improvement opt-out wins', () => {
    process.env.SKILL_LEARNING_ENABLED = '1'
    process.env.SKILL_IMPROVEMENT_ENABLED = '0'

    expect(isSkillImprovementEnabled()).toBe(false)
  })
})
