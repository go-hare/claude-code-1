/**
 * densable 2.1.248 #42 — LEh set @179035200 adds MCP_CONNECTION_NONBLOCKING
 * + BYTE/STREAM watchdog keys so they skip managed-settings approval.
 *
 * Gold: quoted CLAUDE_ENABLE_STREAM_WATCHDOG 1/0. API_TIMEOUT_MS /
 * CLAUDE_STREAM_IDLE_TIMEOUT_MS already leftover. No startup-mode literal.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { isSafeManagedEnv, SAFE_ENV_VARS } from '../managedEnvConstants.js'

const LEH_248 = [
  'MCP_CONNECTION_NONBLOCKING',
  'CLAUDE_ENABLE_BYTE_WATCHDOG',
  'CLAUDE_ENABLE_BYTE_WATCHDOG_BEDROCK',
  'CLAUDE_ENABLE_STREAM_WATCHDOG',
] as const

const LEFTOVER_TIMEOUTS = [
  'API_TIMEOUT_MS',
  'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
] as const

const STARTUP_MODE_NEEDLES = [
  'startup-mode',
  'startup_mode',
  'MCP_STARTUP_MODE',
  'CLAUDE_CODE_MCP_STARTUP',
] as const

const lehSrc = readFileSync(
  join(import.meta.dir, '../managedEnvConstants.ts'),
  'utf8',
)

describe('densable 2.1.248 #42 managed-env LEh watchdog', () => {
  test('LEh 248 keys are always-safe (quoted STREAM 1/0)', () => {
    for (const key of LEH_248) {
      expect(SAFE_ENV_VARS.has(key)).toBe(true)
      expect(isSafeManagedEnv(key, '1')).toBe(true)
      expect(isSafeManagedEnv(key, '0')).toBe(true)
    }
  })

  test('leftover API_TIMEOUT_MS / CLAUDE_STREAM_IDLE_TIMEOUT_MS stay safe', () => {
    for (const key of LEFTOVER_TIMEOUTS) {
      expect(SAFE_ENV_VARS.has(key)).toBe(true)
      expect(isSafeManagedEnv(key, '5000')).toBe(true)
    }
  })

  test('does not invent MCP startup-mode', () => {
    const safeStart = lehSrc.indexOf('export const SAFE_ENV_VARS = new Set([')
    const blockedStart = lehSrc.indexOf(
      'export const PROJECT_SCOPE_BLOCKED_ENV_VARS = new Set([',
    )
    expect(safeStart).toBeGreaterThan(-1)
    expect(blockedStart).toBeGreaterThan(safeStart)
    const safeSection = lehSrc.slice(safeStart, blockedStart)

    for (const needle of STARTUP_MODE_NEEDLES) {
      expect(safeSection).not.toContain(needle)
      expect(SAFE_ENV_VARS.has(needle.toUpperCase())).toBe(false)
    }
    // Official 2.1.325 SEA ZFo adds CLAUDE_CODE_MCP_STARTUP_WAIT_MS to
    // PROJECT_SCOPE_BLOCKED_ENV_VARS, which is a wait timeout — never a
    // startup-mode key anywhere in the file.
    expect(lehSrc).not.toContain('startup-mode')
    expect(lehSrc).not.toContain('startup_mode')
    expect(lehSrc).not.toContain('MCP_STARTUP_MODE')
    expect(lehSrc).not.toMatch(/CLAUDE_CODE_MCP_STARTUP(?!_WAIT_MS\b)/)
  })
})
