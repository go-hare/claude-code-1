import { describe, expect, test } from 'bun:test'
import {
  APP_TIER_RANK,
  ARTIFACT_APP_BUNDLE_PREFIX,
  clampAllowedAppGrants,
  clampAppTier,
  COMPUTER_USE_EXPIRING_GRANT_FLAGS,
  COMPUTER_USE_GRANT_TTL,
  computeGrantExpiryCutoffs,
  DEFAULT_GRANT_FLAGS,
  defersLockAcquire,
  formatClipboardMenuItemError,
  formatFrontmostTypingGuardError,
  formatSavePanelRestrictionError,
  getMaxTierForApp,
  handleToolCall,
  HOST_OWN_BROWSER_GUIDANCE,
  isBlockedClipboardMenuItem,
  pruneExpiredComputerUseGrants,
  validateAppAccessReasonInput,
} from '../index.js'
import type { ComputerExecutor } from '../executor.js'
import { ALL_SUB_GATES_OFF } from '../subGates.js'
import type {
  AppGrant,
  ComputerUseHostAdapter,
  ComputerUseOverrides,
  Logger,
} from '../types.js'

const noopLogger: Logger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  silly: () => {},
}

function makeStubAdapter(
  overrides: Partial<ComputerUseHostAdapter> = {},
  executorOverrides: Partial<ComputerExecutor> = {},
): ComputerUseHostAdapter {
  const executor: ComputerExecutor = {
    capabilities: {
      screenshotFiltering: 'native',
      platform: 'darwin',
      hostBundleId: 'com.anthropic.claudefordesktop',
      ...executorOverrides.capabilities,
    },
    prepareForAction: async () => [],
    previewHideSet: async () => [],
    findWindowDisplays: async () => [],
    resolvePrepareCapture: async () => ({
      base64: '',
      width: 100,
      height: 100,
      displayWidth: 100,
      displayHeight: 100,
      originX: 0,
      originY: 0,
      hidden: [],
      displayId: 1,
    }),
    screenshot: async () => ({
      base64: '',
      width: 100,
      height: 100,
      displayWidth: 100,
      displayHeight: 100,
      originX: 0,
      originY: 0,
    }),
    zoom: async () => ({
      base64: '',
      width: 100,
      height: 100,
    }),
    key: async () => {},
    holdKey: async () => {},
    type: async () => {},
    readClipboard: async () => '',
    writeClipboard: async () => {},
    moveMouse: async () => {},
    mouseDown: async () => {},
    mouseUp: async () => {},
    getCursorPosition: async () => ({ x: 0, y: 0 }),
    click: async () => {},
    drag: async () => {},
    scroll: async () => {},
    getDisplaySize: async () => ({
      width: 1440,
      height: 900,
      scaleFactor: 2,
      displayId: 1,
      originX: 0,
      originY: 0,
    }),
    listDisplays: async () => [
      {
        displayId: 1,
        width: 1440,
        height: 900,
        scaleFactor: 2,
        originX: 0,
        originY: 0,
        isPrimary: true,
      },
    ],
    getFrontmostApp: async () => ({
      bundleId: 'com.google.Chrome',
      displayName: 'Google Chrome',
    }),
    appUnderPoint: async () => ({
      bundleId: 'com.google.Chrome',
      displayName: 'Google Chrome',
    }),
    listRunningApps: async () => [],
    listInstalledApps: async () => [
      {
        bundleId: 'com.apple.Notes',
        displayName: 'Notes',
        path: '/System/Applications/Notes.app',
      },
    ],
    getAppIcon: async () => undefined,
    openApp: async () => {},
    ...executorOverrides,
  }

  return {
    serverName: 'computer-use',
    logger: noopLogger,
    executor,
    ensureOsPermissions: async () => ({ granted: true }),
    isDisabled: () => false,
    getAutoUnhideEnabled: () => true,
    getSubGates: () => ALL_SUB_GATES_OFF,
    cropRawPatch: () => null,
    ...overrides,
  }
}

function makeOverrides(
  allowedApps: AppGrant[],
  extra: Partial<ComputerUseOverrides> = {},
): ComputerUseOverrides {
  return {
    allowedApps,
    grantFlags: { ...DEFAULT_GRANT_FLAGS },
    userDeniedBundleIds: [],
    coordinateMode: 'pixels',
    ...extra,
  }
}

describe('Wave 1D Computer Use MCP (2.1.335–2.1.337)', () => {
  test('#79 grant TTL expiry prunes idle apps (2h), idle flags (30m), and >24h maxAge grants', () => {
    expect(COMPUTER_USE_GRANT_TTL).toEqual({
      appIdleMs: 7_200_000,
      otherIdleMs: 1_800_000,
      maxAgeMs: 86_400_000,
    })
    expect([...COMPUTER_USE_EXPIRING_GRANT_FLAGS]).toEqual([
      'clipboardRead',
      'clipboardWrite',
      'systemKeyCombos',
    ])

    const now = 100_000_000
    // Idle 45m (>30m flag idle, <2h app idle): flags expire, apps kept
    const idle45m = now - 45 * 60 * 1000
    const cutoffs45m = computeGrantExpiryCutoffs(idle45m, now)
    expect(cutoffs45m.apps).toBe(now - COMPUTER_USE_GRANT_TTL.maxAgeMs)
    expect(cutoffs45m.others).toBe(now - COMPUTER_USE_GRANT_TTL.otherIdleMs)

    const pruned = pruneExpiredComputerUseGrants(
      {
        allowedApps: [
          {
            bundleId: 'com.apple.Notes',
            displayName: 'Notes',
            grantedAt: now - 60 * 60 * 1000, // 1h old -> survives
            tier: 'full',
          },
          {
            bundleId: 'com.apple.TextEdit',
            displayName: 'TextEdit',
            grantedAt: now - 25 * 60 * 60 * 1000, // 25h old -> exceeds 24h maxAge
            tier: 'full',
          },
        ],
        grantFlags: {
          clipboardRead: true,
          clipboardWrite: true,
          systemKeyCombos: true,
        },
        grantFlagTimestamps: {
          clipboardRead: now - 40 * 60 * 1000, // >30m idle -> expired
          clipboardWrite: now - 10 * 60 * 1000, // 10m old -> survives
          systemKeyCombos: now - 35 * 60 * 1000, // >30m idle -> expired
        },
        lastComputerUseAt: idle45m,
      },
      now,
    )

    expect(pruned.allowedApps.map(a => a.bundleId)).toEqual(['com.apple.Notes'])
    expect(pruned.expiredAppBundleIds).toEqual(['com.apple.TextEdit'])
    expect(pruned.grantFlags.clipboardRead).toBe(false)
    expect(pruned.grantFlags.clipboardWrite).toBe(true)
    expect(pruned.grantFlags.systemKeyCombos).toBe(false)
    expect(pruned.expiredFlags).toEqual(['clipboardRead', 'systemKeyCombos'])
  })

  test('#190 list_apps defers lock acquire, bypasses TCC when getAppNamesList is present, and request_access validates reason', async () => {
    expect(defersLockAcquire('list_apps')).toBe(true)
    expect(defersLockAcquire('request_access')).toBe(true)
    expect(defersLockAcquire('list_granted_applications')).toBe(true)
    expect(defersLockAcquire('left_click')).toBe(false)

    // TCC not granted: list_apps still returns getAppNamesList()
    const adapter = makeStubAdapter({
      ensureOsPermissions: async () => ({
        granted: false,
        accessibility: false,
        screenRecording: false,
      }),
      getAppNamesList: () => ['Notes', 'Calendar', 'Slack'],
    })
    let lockAcquired = false
    const listRes = await handleToolCall(
      adapter,
      'list_apps',
      {},
      makeOverrides([], {
        checkCuLock: () => ({ holder: undefined, isSelf: false }),
        acquireCuLock: () => {
          lockAcquired = true
        },
      }),
    )
    expect(listRes.isError).toBeUndefined()
    expect(lockAcquired).toBe(false)
    const text =
      listRes.content[0]?.type === 'text' ? listRes.content[0].text : ''
    expect(JSON.parse(text)).toEqual({ apps: ['Notes', 'Calendar', 'Slack'] })

    // Pre-validation: APP_ACCESS_REASON_ABSENT and APP_ACCESS_REASON_NOT_STRING
    expect(validateAppAccessReasonInput('request_access', {})?.errorCode).toBe(
      'APP_ACCESS_REASON_ABSENT',
    )
    expect(
      validateAppAccessReasonInput('request_access', { reason: 42 })?.errorCode,
    ).toBe('APP_ACCESS_REASON_NOT_STRING')
    expect(
      validateAppAccessReasonInput('request_access', { reason: 'Open Notes' }),
    ).toBeNull()

    const badReasonRes = await handleToolCall(
      adapter,
      'request_access',
      { apps: ['Notes'] },
      makeOverrides([]),
    )
    expect(badReasonRes.isError).toBe(true)
    const errText =
      badReasonRes.content[0]?.type === 'text'
        ? badReasonRes.content[0].text
        : ''
    expect(errText).toContain('no "reason"')
  })

  test('#197 hostHasOwnBrowser switches read-tier browser refusal copy away from Claude-in-Chrome-only advice', async () => {
    const adapter = makeStubAdapter()
    const chromeGrant: AppGrant = {
      bundleId: 'com.google.Chrome',
      displayName: 'Google Chrome',
      grantedAt: Date.now(),
      tier: 'read',
    }

    const withOwnBrowser = await handleToolCall(
      adapter,
      'type',
      { text: 'hello' },
      makeOverrides([chromeGrant], { hostHasOwnBrowser: true }),
    )
    expect(withOwnBrowser.isError).toBe(true)
    const ownText =
      withOwnBrowser.content[0]?.type === 'text'
        ? withOwnBrowser.content[0].text
        : ''
    expect(ownText).toContain(HOST_OWN_BROWSER_GUIDANCE)

    const withoutOwnBrowser = await handleToolCall(
      adapter,
      'type',
      { text: 'hello' },
      makeOverrides([chromeGrant], { hostHasOwnBrowser: false }),
    )
    expect(withoutOwnBrowser.isError).toBe(true)
    const defaultText =
      withoutOwnBrowser.content[0]?.type === 'text'
        ? withoutOwnBrowser.content[0].text
        : ''
    expect(defaultText).toContain('Use the Claude-in-Chrome MCP')
    expect(defaultText).not.toContain('the built-in browser')
  })

  test('#212 3-tier safety clamping clamps browsers, artifact-app.*, remote desktops (holdRemoteDesktops), and terminals', () => {
    expect(APP_TIER_RANK).toEqual({ read: 0, click: 1, full: 2 })
    expect(clampAppTier('full', 'read')).toBe('read')
    expect(clampAppTier('click', 'full')).toBe('click')
    expect(
      getMaxTierForApp(
        `${ARTIFACT_APP_BUNDLE_PREFIX}1234`,
        'My Artifact',
        false,
      ),
    ).toBe('read')
    expect(
      getMaxTierForApp('com.apple.screensharing', 'Screen Sharing', true),
    ).toBe('read')
    expect(
      getMaxTierForApp('com.apple.screensharing', 'Screen Sharing', false),
    ).toBe('full')
    expect(getMaxTierForApp('com.apple.Terminal', 'Terminal', false)).toBe(
      'click',
    )

    const { allowedApps } = clampAllowedAppGrants(
      [
        {
          bundleId: 'com.google.Chrome',
          displayName: 'Google Chrome',
          grantedAt: 1,
          tier: 'full',
        },
        {
          bundleId: `${ARTIFACT_APP_BUNDLE_PREFIX}demo`,
          displayName: 'Artifact',
          grantedAt: 1,
          tier: 'full',
        },
        {
          bundleId: 'com.teamviewer.TeamViewer',
          displayName: 'TeamViewer',
          grantedAt: 1,
          tier: 'full',
        },
        {
          bundleId: 'com.apple.Terminal',
          displayName: 'Terminal',
          grantedAt: 1,
          tier: 'full',
        },
        {
          bundleId: 'com.apple.Notes',
          displayName: 'Notes',
          grantedAt: 1,
          tier: 'full',
        },
      ],
      [],
      { holdRemoteDesktops: true },
    )
    const byId = Object.fromEntries(allowedApps.map(a => [a.bundleId, a.tier]))
    expect(byId['com.google.Chrome']).toBe('read')
    expect(byId[`${ARTIFACT_APP_BUNDLE_PREFIX}demo`]).toBe('read')
    expect(byId['com.teamviewer.TeamViewer']).toBe('read')
    expect(byId['com.apple.Terminal']).toBe('click')
    expect(byId['com.apple.Notes']).toBe('full')
  })

  test('#74 macOS safety rule formatters cover save_panel_restricted, frontmost typing guards, and clipboard_menu_item', () => {
    const multiClick = formatSavePanelRestrictionError('confirm_multi_click')
    expect(multiClick.errorKind).toBe('save_panel_restricted')
    expect(multiClick.message).toContain(
      'A double- or triple-click is not allowed in a save sheet',
    )

    expect(formatFrontmostTypingGuardError('elevated_window')).toContain(
      'administrator (elevated) window',
    )
    expect(
      formatFrontmostTypingGuardError('password_terminal_or_remote'),
    ).toContain('password field, or a terminal or remote-desktop window')
    expect(formatFrontmostTypingGuardError('unclassified_window')).toContain(
      'cannot be checked for password fields',
    )

    expect(isBlockedClipboardMenuItem('Paste and Match Style…')).toBe(true)
    expect(isBlockedClipboardMenuItem('Select All')).toBe(true)
    expect(isBlockedClipboardMenuItem('New Document')).toBe(false)
    expect(formatClipboardMenuItemError(false).reasonCode).toBe(
      'clipboard_menu_item',
    )
    expect(formatClipboardMenuItemError(true).message).toContain(
      'clipboard, undo/redo or select-all command',
    )
  })
})
