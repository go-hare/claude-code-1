import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type { ComputerExecutor, FrontmostApp } from '../executor.js'
import { setComputerUseSessionHostResolver } from '../index.js'
import { _test, handleToolCall, resetMouseButtonHeld } from '../toolCalls.js'
import type { ComputerUseHostAdapter, ComputerUseOverrides } from '../types.js'

const FULL_APP: FrontmostApp = {
  bundleId: 'com.test.full',
  displayName: 'FullApp',
}

const CLICK_APP: FrontmostApp = {
  bundleId: 'com.test.click',
  displayName: 'ClickApp',
}

function makeAdapter(opts?: {
  getAppUnderCursor?: () => FrontmostApp
  getFrontmost?: () => FrontmostApp
}): ComputerUseHostAdapter {
  const getFrontmost = opts?.getFrontmost ?? (() => FULL_APP)
  const getAppUnderCursor = opts?.getAppUnderCursor ?? getFrontmost

  const executor: ComputerExecutor = {
    capabilities: {
      screenshotFiltering: 'native',
      platform: 'darwin',
      hostBundleId: 'com.test.host',
    },
    prepareForAction: async () => [],
    previewHideSet: async () => [],
    getDisplaySize: async () => ({
      width: 1000,
      height: 800,
      scaleFactor: 1,
      displayId: 0,
      originX: 0,
      originY: 0,
    }),
    listDisplays: async () => [
      {
        width: 1000,
        height: 800,
        scaleFactor: 1,
        displayId: 0,
        originX: 0,
        originY: 0,
      },
    ],
    findWindowDisplays: async () => [],
    resolvePrepareCapture: async () => ({
      base64: '',
      width: 1000,
      height: 800,
      displayWidth: 1000,
      displayHeight: 800,
      originX: 0,
      originY: 0,
      hidden: [],
      displayId: 0,
    }),
    screenshot: async () => ({
      base64: '',
      width: 1000,
      height: 800,
      displayWidth: 1000,
      displayHeight: 800,
      originX: 0,
      originY: 0,
    }),
    zoom: async () => ({ base64: '', width: 100, height: 100 }),
    key: async () => {},
    holdKey: async () => {},
    type: async () => {},
    readClipboard: async () => '',
    writeClipboard: async () => {},
    moveMouse: async () => {},
    click: async () => {},
    mouseDown: async () => {},
    mouseUp: async () => {},
    getCursorPosition: async () => ({ x: 50, y: 50 }),
    drag: async () => {},
    scroll: async () => {},
    getFrontmostApp: async () => getFrontmost(),
    appUnderPoint: async () => getAppUnderCursor(),
    listInstalledApps: async () => [],
    getAppIcon: async () => undefined,
    listRunningApps: async () => [],
    openApp: async () => {},
  }

  return {
    serverName: 'computer-use',
    logger: {
      silly: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    executor,
    ensureOsPermissions: async () => ({ granted: true }),
    isDisabled: () => false,
    getSubGates: () => ({
      pixelValidation: false,
      clipboardPasteMultiline: true,
      mouseAnimation: false,
      hideBeforeAction: false,
      autoTargetDisplay: false,
      clipboardGuard: false,
    }),
    getAutoUnhideEnabled: () => false,
    cropRawPatch: () => null,
  }
}

function makeOverrides(): ComputerUseOverrides {
  return {
    allowedApps: [
      {
        bundleId: FULL_APP.bundleId,
        displayName: FULL_APP.displayName,
        tier: 'full',
        grantedAt: 1,
      },
      {
        bundleId: CLICK_APP.bundleId,
        displayName: CLICK_APP.displayName,
        tier: 'click',
        grantedAt: 1,
      },
    ],
    grantFlags: {
      clipboardRead: false,
      clipboardWrite: false,
      systemKeyCombos: false,
    },
    userDeniedBundleIds: [],
    coordinateMode: 'pixels',
  }
}

describe('setComputerUseSessionHostResolver', () => {
  let prevResolver: (() => object) | null = null

  beforeEach(() => {
    prevResolver = _test.getSessionHostResolver()
    setComputerUseSessionHostResolver(null)
    resetMouseButtonHeld()
  })

  afterEach(() => {
    setComputerUseSessionHostResolver(null)
    resetMouseButtonHeld()
    setComputerUseSessionHostResolver(prevResolver)
  })

  test('falls back to defaultCuMcpHost when unbound and tracks held state on it', async () => {
    expect(_test.getSessionHostResolver()).toBeNull()
    expect(_test.getCurrentCuMcpHost()).toBe(_test.defaultCuMcpHost)

    const adapter = makeAdapter()
    const overrides = makeOverrides()

    const down1 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(down1.isError).toBeFalsy()

    const down2 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(down2.isError).toBe(true)
    expect(down2.telemetry?.error_kind).toBe('state_conflict')

    const up = await handleToolCall(adapter, 'left_mouse_up', {}, overrides)
    expect(up.isError).toBeFalsy()

    const downAfterUp = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downAfterUp.isError).toBeFalsy()
  })

  test('isolates mouseButtonHeld and resetMouseButtonHeld per resolved host object', async () => {
    const hostA = { id: 'host-a' }
    const hostB = { id: 'host-b' }
    let activeHost: object = hostA
    setComputerUseSessionHostResolver(() => activeHost)

    const adapter = makeAdapter()
    const overrides = makeOverrides()

    // Press on host A
    expect(_test.getCurrentCuMcpHost()).toBe(hostA)
    const downA1 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downA1.isError).toBeFalsy()

    // Switch to host B: must NOT see host A's held button
    activeHost = hostB
    expect(_test.getCurrentCuMcpHost()).toBe(hostB)
    const downB1 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downB1.isError).toBeFalsy()

    // Second down on host B conflicts on host B
    const downB2 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downB2.isError).toBe(true)
    expect(downB2.telemetry?.error_kind).toBe('state_conflict')

    // Resetting host B must NOT clear host A
    resetMouseButtonHeld()
    const downB3 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downB3.isError).toBeFalsy()

    // Switch back to host A: still held -> state_conflict
    activeHost = hostA
    const downA2 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downA2.isError).toBe(true)
    expect(downA2.telemetry?.error_kind).toBe('state_conflict')

    // Release on host A clears host A without affecting host B
    const upA = await handleToolCall(adapter, 'left_mouse_up', {}, overrides)
    expect(upA.isError).toBeFalsy()

    activeHost = hostB
    const downB4 = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downB4.isError).toBe(true)
    expect(downB4.telemetry?.error_kind).toBe('state_conflict')
  })

  test('isolates mouseMoved per resolved host object during decomposed drag vs click-release', async () => {
    const hostA = { id: 'drag-host-a' }
    const hostB = { id: 'drag-host-b' }
    let activeHost: object = hostA
    let appUnderCursor: FrontmostApp = FULL_APP
    setComputerUseSessionHostResolver(() => activeHost)

    const adapter = makeAdapter({
      getFrontmost: () => FULL_APP,
      getAppUnderCursor: () => appUnderCursor,
    })
    const overrides = makeOverrides()

    // Host A presses and moves mouse -> mouseMoved = true on host A
    const downA = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downA.isError).toBeFalsy()

    const moveA = await handleToolCall(
      adapter,
      'mouse_move',
      { coordinate: [100, 120] },
      overrides,
    )
    expect(moveA.isError).toBeFalsy()

    // Host B presses over click-tier app WITHOUT moving -> mouseMoved = false on host B
    activeHost = hostB
    appUnderCursor = CLICK_APP
    const downB = await handleToolCall(
      adapter,
      'left_mouse_down',
      {},
      overrides,
    )
    expect(downB.isError).toBeFalsy()

    // Host B releases over click-tier app -> allowed as click-release ("mouse")
    // because host A's mouseMoved=true did not leak into host B.
    const upB = await handleToolCall(adapter, 'left_mouse_up', {}, overrides)
    expect(upB.isError).toBeFalsy()

    // Host A releases over click-tier app -> blocked as drag drop ("mouse_full")
    // because mouseMoved=true was preserved on host A.
    activeHost = hostA
    appUnderCursor = CLICK_APP
    const upA = await handleToolCall(adapter, 'left_mouse_up', {}, overrides)
    expect(upA.isError).toBe(true)
    expect(upA.telemetry?.error_kind).toBe('tier_insufficient')
  })

  test('restores standalone fallback when resolver is cleared or returns non-object', () => {
    const customHost = { id: 'custom' }
    setComputerUseSessionHostResolver(() => customHost)
    expect(_test.getCurrentCuMcpHost()).toBe(customHost)

    // Clearing to null returns defaultCuMcpHost
    setComputerUseSessionHostResolver(null)
    expect(_test.getCurrentCuMcpHost()).toBe(_test.defaultCuMcpHost)

    // Defensive fallback if a runtime caller returns null/undefined
    const badResolver = (() => undefined) as unknown as () => object
    setComputerUseSessionHostResolver(badResolver)
    expect(_test.getCurrentCuMcpHost()).toBe(_test.defaultCuMcpHost)
  })
})
