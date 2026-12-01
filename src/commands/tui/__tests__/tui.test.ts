import {
  beforeAll,
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as cliRelaunchModule from '../../../utils/cliRelaunch.js'
import { getClaudeConfigHomeDir } from '../../../utils/envUtils.js'
import {
  bunBundleMock,
  pushFeatureOverride,
} from '../../../../tests/mocks/bunBundle.js'

import { analyticsMock } from '../../../../tests/mocks/analytics.js'
import { snapshotModuleExports } from '../../../../tests/mocks/settings.js'
mock.module('bun:bundle', bunBundleMock)

mock.module('src/services/analytics/index.js', analyticsMock)

// `/tui on|off` runs the official oyt relaunch: acceptTuiRelaunch spawnSyncs a
// replacement CLI and applyTuiRelaunchAfterSwitch then process.exit()s. Under
// `bun test` the relaunch argv points at this file, so the child re-loads it
// outside the runner and the parent exits mid-suite. Default spawn to false so
// the command still exercises plan-build and env inject without either effect.
//
// mock.module is process-global, so this also reaches cliRelaunch.test.ts —
// forcing only the *unspecified* case keeps its explicit `spawn: false` call
// (and every other export) behaving exactly as the real module.
const realCliRelaunch = snapshotModuleExports(cliRelaunchModule)
mock.module('src/utils/cliRelaunch.ts', () => ({
  ...realCliRelaunch,
  acceptTuiRelaunch: (
    input: Parameters<typeof cliRelaunchModule.acceptTuiRelaunch>[0],
  ) =>
    realCliRelaunch.acceptTuiRelaunch({
      ...input,
      spawn: input.spawn ?? false,
    }),
}))

let tmpDir: string
let claudeDir: string
const origEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tui-test-'))
  claudeDir = join(tmpDir, '.claude')
  mkdirSync(claudeDir, { recursive: true })
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  // getClaudeConfigHomeDir is `memoize(...)` — clear only when lodash .cache
  // exists (process-global mocks may replace it with a plain function).
  ;(
    getClaudeConfigHomeDir as { cache?: { clear?: () => void } }
  ).cache?.clear?.()
  // Save env vars we may mutate
  origEnv.CLAUDE_CODE_NO_FLICKER = process.env.CLAUDE_CODE_NO_FLICKER
  origEnv.CLAUDE_AX_SCREEN_READER = process.env.CLAUDE_AX_SCREEN_READER
  delete process.env.CLAUDE_CODE_NO_FLICKER
  delete process.env.CLAUDE_AX_SCREEN_READER
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.CLAUDE_CONFIG_DIR
  ;(
    getClaudeConfigHomeDir as { cache?: { clear?: () => void } }
  ).cache?.clear?.()
  // Restore env vars
  if (origEnv.CLAUDE_CODE_NO_FLICKER === undefined) {
    delete process.env.CLAUDE_CODE_NO_FLICKER
  } else {
    process.env.CLAUDE_CODE_NO_FLICKER = origEnv.CLAUDE_CODE_NO_FLICKER
  }
  if (origEnv.CLAUDE_AX_SCREEN_READER === undefined) {
    delete process.env.CLAUDE_AX_SCREEN_READER
  } else {
    process.env.CLAUDE_AX_SCREEN_READER = origEnv.CLAUDE_AX_SCREEN_READER
  }
})

// Helper: invoke the command's call function
async function invokeCmd(
  args: string,
): Promise<{ type: string; value: string }> {
  const { callTui } = await import('../index.js')
  return callTui(args) as Promise<{ type: string; value: string }>
}

describe('tui command metadata', () => {
  test('has correct name, type, and description', async () => {
    const mod = await import('../index.js')
    const cmd = mod.default
    expect(cmd.name).toBe('tui')
    expect(cmd.type).toBe('local-jsx')
    expect(cmd.description).toBe(
      'Set the terminal UI renderer (classic | fullscreen)',
    )
  })

  test('interactive and noninteractive entries are mutually gated', async () => {
    const mod = await import('../index.js')
    const interactiveEnabled = mod.default.isEnabled?.()
    const nonInteractiveEnabled = mod.tuiNonInteractive.isEnabled?.()

    expect(typeof interactiveEnabled).toBe('boolean')
    expect(nonInteractiveEnabled).toBe(!interactiveEnabled)
  })

  test('supportsNonInteractive is true', async () => {
    const mod = await import('../index.js')
    const cmd = mod.tuiNonInteractive as unknown as {
      supportsNonInteractive: boolean
      type: string
    }
    expect(cmd.type).toBe('local')
    expect(cmd.supportsNonInteractive).toBe(true)
  })

  test('local-jsx no args renders action panel without completing', async () => {
    const { call } = await import('../panel.js')
    const messages: string[] = []

    const node = await call(
      msg => {
        if (msg) messages.push(msg)
      },
      {} as never,
      '',
    )

    expect(node).not.toBeNull()
    expect(messages).toHaveLength(0)
  })

  test('local-jsx explicit args completes through onDone', async () => {
    const { call } = await import('../panel.js')
    const messages: string[] = []

    const node = await call(
      msg => {
        if (msg) messages.push(msg)
      },
      {} as never,
      'status',
    )

    expect(node).toBeNull()
    expect(messages.join('\n')).toContain('TUI Mode Status')
  })
})

describe('tui status subcommand', () => {
  test('reports disabled when no marker file', async () => {
    const result = await invokeCmd('status')
    expect(result.type).toBe('text')
    expect(result.value).toContain('disabled')
  })

  test('reports enabled when marker file exists', async () => {
    const { getTuiMarkerPath } = await import('../index.js')
    const markerPath = getTuiMarkerPath()
    // Write the marker
    const { writeFileSync } = await import('node:fs')
    writeFileSync(markerPath, '1', 'utf8')

    const result = await invokeCmd('status')
    expect(result.type).toBe('text')
    expect(result.value).toContain('enabled')
  })
})

describe('tui on subcommand', () => {
  test('writes marker file', async () => {
    const { getTuiMarkerPath } = await import('../index.js')
    const markerPath = getTuiMarkerPath()
    expect(existsSync(markerPath)).toBe(false)

    const result = await invokeCmd('on')
    expect(result.type).toBe('text')
    expect(result.value).toContain('enabled')
    expect(existsSync(markerPath)).toBe(true)
  })

  test('idempotent: on when already on reports already enabled', async () => {
    await invokeCmd('on')
    const result = await invokeCmd('on')
    expect(result.type).toBe('text')
    // Second call still returns a success message
    expect(result.value).toContain('enabled')
  })
})

describe('tui off subcommand', () => {
  test('removes marker file and persists settings.tui=default', async () => {
    const { getTuiMarkerPath, readPersistedTuiSetting } = await import(
      '../index.js'
    )
    await invokeCmd('on')
    expect(existsSync(getTuiMarkerPath())).toBe(true)

    const result = await invokeCmd('off')
    expect(result.type).toBe('text')
    expect(result.value).toContain('disabled')
    expect(existsSync(getTuiMarkerPath())).toBe(false)
    // Under default-on fullscreen, marker removal alone is not enough —
    // settings.tui=default is the durable opt-out isFullscreenEnvEnabled reads.
    expect(readPersistedTuiSetting()).toBe('default')
    expect(result.value).toContain('settings.tui')
  })

  test('off when already default reports not active', async () => {
    // First off writes settings.tui=default (even without marker).
    await invokeCmd('off')
    const result = await invokeCmd('off')
    expect(result.type).toBe('text')
    expect(result.value).toContain('not active')
  })

  test('on persists settings.tui=fullscreen', async () => {
    const { readPersistedTuiSetting } = await import('../index.js')
    await invokeCmd('on')
    expect(readPersistedTuiSetting()).toBe('fullscreen')
  })
})

describe('tui toggle subcommand', () => {
  test('toggle under default-on opts out (settings.tui=default)', async () => {
    // Official 2.1.210 default-on: no marker + no settings.tui still means
    // fullscreen is effective, so bare /tui toggles OFF (persist default).
    const { getTuiMarkerPath, readPersistedTuiSetting } = await import(
      '../index.js'
    )
    const result = await invokeCmd('')
    expect(result.type).toBe('text')
    expect(result.value).toContain('disabled')
    expect(existsSync(getTuiMarkerPath())).toBe(false)
    expect(readPersistedTuiSetting()).toBe('default')
  })

  test('toggle from opted-out re-enables fullscreen', async () => {
    const { getTuiMarkerPath, readPersistedTuiSetting } = await import(
      '../index.js'
    )
    // Explicit opt-out baseline (idempotent even if prior test left default).
    await invokeCmd('off')
    expect(readPersistedTuiSetting()).toBe('default')

    // Toggle from opted-out → fullscreen (opt in)
    const result = await invokeCmd('')
    expect(result.type).toBe('text')
    expect(result.value).toContain('enabled')
    expect(existsSync(getTuiMarkerPath())).toBe(true)
    expect(readPersistedTuiSetting()).toBe('fullscreen')
  })
})

describe('densable CU() screen-reader refuse', () => {
  test('/tui on refuses without persisting when screen-reader mode is on', async () => {
    const { resetScreenReaderModeCache } = await import(
      '../../../utils/screenReaderGate.js'
    )
    const { getTuiMarkerPath, SCREEN_READER_TUI_NO_EFFECT } = await import(
      '../index.js'
    )
    process.env.CLAUDE_AX_SCREEN_READER = '1'
    resetScreenReaderModeCache()
    const result = await invokeCmd('on')
    expect(result.type).toBe('text')
    expect(result.value).toBe(SCREEN_READER_TUI_NO_EFFECT)
    expect(existsSync(getTuiMarkerPath())).toBe(false)
    delete process.env.CLAUDE_AX_SCREEN_READER
    resetScreenReaderModeCache()
  })
})

describe('tui unknown subcommand', () => {
  test('returns usage text for unknown subcommand', async () => {
    const result = await invokeCmd('foobar')
    expect(result.type).toBe('text')
    expect(result.value).toContain('Usage')
  })
})

describe('getTuiMarkerPath', () => {
  test('returns path under CLAUDE_CONFIG_DIR', async () => {
    const { getTuiMarkerPath } = await import('../index.js')
    const p = getTuiMarkerPath()
    expect(p).toContain(claudeDir)
    expect(p).toContain('.tui-mode')
  })
})

describe('tui status env var display', () => {
  test('shows forced-on when CLAUDE_CODE_NO_FLICKER=1', async () => {
    process.env.CLAUDE_CODE_NO_FLICKER = '1'
    const result = await invokeCmd('status')
    expect(result.value).toContain('forced on via env var')
    delete process.env.CLAUDE_CODE_NO_FLICKER
  })

  test('shows forced-off when CLAUDE_CODE_NO_FLICKER=0', async () => {
    process.env.CLAUDE_CODE_NO_FLICKER = '0'
    const result = await invokeCmd('status')
    expect(result.value).toContain('forced off via env var')
    delete process.env.CLAUDE_CODE_NO_FLICKER
  })
})

describe('isTuiModeEnabled', () => {
  test('returns false when marker absent', async () => {
    const { isTuiModeEnabled } = await import('../index.js')
    expect(isTuiModeEnabled()).toBe(false)
  })

  test('returns true when marker present', async () => {
    const { isTuiModeEnabled, getTuiMarkerPath } = await import('../index.js')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(getTuiMarkerPath(), '1', 'utf8')
    expect(isTuiModeEnabled()).toBe(true)
  })
})

describe('densable 2.1.234 W4e/iyt refuse before persist', () => {
  test('session deny rules refuse /tui on and leave marker absent', async () => {
    const { callTui, getTuiMarkerPath } = await import('../index.js')
    const { getEmptyToolPermissionContext } = await import('../../../Tool.js')
    const carry = {
      toolPermissionContext: {
        ...getEmptyToolPermissionContext(),
        alwaysDenyRules: { session: ['Bash'] },
      },
    }
    const result = (await callTui('on', carry)) as {
      type: string
      value: string
    }
    expect(result.type).toBe('text')
    expect(result.value).toContain('restrictions a restart')
    expect(result.value).toContain('Nothing was changed')
    expect(existsSync(getTuiMarkerPath())).toBe(false)
  })

  test('running local_agent refuse /tui on (iyt tasks)', async () => {
    const { callTui, getTuiMarkerPath } = await import('../index.js')
    const { getEmptyToolPermissionContext } = await import('../../../Tool.js')
    const result = (await callTui('on', {
      toolPermissionContext: getEmptyToolPermissionContext(),
      tasks: {
        t1: { type: 'local_agent', status: 'running' } as never,
      },
    })) as { type: string; value: string }
    expect(result.type).toBe('text')
    expect(result.value).toContain('work is running in the background')
    expect(existsSync(getTuiMarkerPath())).toBe(false)
  })

  test('carryFromAppStore passes tasks + permission context', async () => {
    const { carryFromAppStore } = await import(
      '../../../components/FullscreenUpsellDialog.js'
    )
    const { getEmptyToolPermissionContext } = await import('../../../Tool.js')
    const ctx = {
      ...getEmptyToolPermissionContext(),
      alwaysDenyRules: { session: ['Edit'] },
    }
    const carry = carryFromAppStore({
      getState: () => ({
        toolPermissionContext: ctx,
        effortValue: 'high',
        tasks: { a: { type: 'local_shell', status: 'running' } as never },
        messages: [{ type: 'user' } as never],
        proactivityLevel: 'high',
      }),
    })
    expect(carry?.toolPermissionContext?.alwaysDenyRules.session).toEqual([
      'Edit',
    ])
    expect(carry?.effort).toBe('high')
    expect(carry?.tasks?.a).toBeTruthy()
    expect(carry?.messages).toHaveLength(1)
    expect(carry?.proactivityLevel).toBe('high')
    expect(carry).not.toHaveProperty('responseStreaming')
  })
})

describe('densable 2.1.248 Ake leftover', () => {
  test('applyTuiRelaunchAfterSwitch wires zL + proactivity, keeps TUI switch', async () => {
    const src = readFileSync(join(import.meta.dir, '../index.ts'), 'utf8')
    const start = src.indexOf('async function applyTuiRelaunchAfterSwitch')
    expect(start).toBeGreaterThan(-1)
    const apply = src.slice(
      start,
      src.indexOf('async function refuseBeforeTuiPersist', start),
    )
    expect(apply).toContain('snapshotSessionForRelaunch')
    expect(apply).toContain('"relaunch"')
    expect(apply).toContain('proactivity:')
    expect(apply).toContain('getProactivityLevel')
    expect(apply).not.toContain('injectTuiSwitch: false')
    expect(apply).toContain('withRelaunchKet')
  })
})

let popFeatureBunBundle: (() => void) | undefined
beforeAll(() => {
  popFeatureBunBundle = pushFeatureOverride(() => true)
})
afterAll(() => {
  popFeatureBunBundle?.()
  mock.module('src/utils/cliRelaunch.ts', () => ({ ...realCliRelaunch }))
})
