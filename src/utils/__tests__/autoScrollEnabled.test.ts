import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GLOBAL_CONFIG_KEYS, resolveAutoScrollEnabled } from '../config.js'

describe('autoScrollEnabled (densable sp default true)', () => {
  test('resolve: settings false wins over global true', () => {
    expect(resolveAutoScrollEnabled(false, true)).toBe(false)
  })

  test('resolve: settings true wins over global false', () => {
    expect(resolveAutoScrollEnabled(true, false)).toBe(true)
  })

  test('resolve: absent settings falls back to global', () => {
    expect(resolveAutoScrollEnabled(undefined, false)).toBe(false)
    expect(resolveAutoScrollEnabled(undefined, true)).toBe(true)
  })

  test('resolve: both absent → true (SEA default !0)', () => {
    expect(resolveAutoScrollEnabled(undefined, undefined)).toBe(true)
  })

  test('GLOBAL_CONFIG_KEYS includes autoScrollEnabled after autoCompactEnabled', () => {
    const compact = GLOBAL_CONFIG_KEYS.indexOf('autoCompactEnabled')
    const scroll = GLOBAL_CONFIG_KEYS.indexOf('autoScrollEnabled')
    expect(compact).toBeGreaterThanOrEqual(0)
    expect(scroll).toBe(compact + 1)
  })

  test('settings schema describe is SEA verbatim', () => {
    const src = readFileSync(
      join(import.meta.dir, '../settings/types.ts'),
      'utf8',
    )
    expect(src).toContain(
      'Auto-scroll the conversation view to bottom (fullscreen mode only)',
    )
    expect(src).toMatch(/autoScrollEnabled:\s*z/)
  })

  test('Config UI writes userSettings via B and updates local global/settings state (fullscreen)', () => {
    const src = readFileSync(
      join(
        import.meta.dir,
        '../../components/Settings/config/catalogBehaviorAndIntegrationsRows.tsx',
      ),
      'utf8',
    )
    const idx = src.indexOf("id: 'autoScroll'")
    expect(idx).toBeGreaterThan(0)
    const slice = src.slice(idx, idx + 1200)
    expect(slice).toMatch(/label: 'Auto-scroll'/)
    // Official 2.1.331 USER_INTENT_SETTING_KEYS: B('autoScrollEnabled', …) writes userSettings
    expect(slice).toMatch(/B\('autoScrollEnabled', autoScrollEnabled\)/)
    expect(slice).toMatch(
      /setGlobalConfig\(\{ \.\.\.globalConfig, autoScrollEnabled \}\)/,
    )
    expect(slice).toMatch(
      /setSettingsData\(prev => \(\{ \.\.\.prev, autoScrollEnabled \}\)\)/,
    )
  })

  test('formattedChanges emits Enabled/Disabled auto-scroll after auto-compact', () => {
    const src = readFileSync(
      join(
        import.meta.dir,
        '../../components/Settings/config/exitSummaryAndRevert.tsx',
      ),
      'utf8',
    )
    const compact = src.indexOf("Disabled'} auto-compact")
    const scroll = src.indexOf("Disabled'} auto-scroll")
    expect(compact).toBeGreaterThan(0)
    expect(scroll).toBeGreaterThan(compact)
  })
})
