import { describe, expect, test } from 'bun:test'
import type { ComputerExecutor } from '../executor.js'
import {
  isSystemKeyCombo,
  normalizeKeySequence,
  validateKeyChordTokens,
} from '../keyBlocklist.js'
import { handleToolCall } from '../toolCalls.js'
import type {
  AppGrant,
  ComputerUseHostAdapter,
  ComputerUseOverrides,
  CuSubGates,
} from '../types.js'
import { DEFAULT_GRANT_FLAGS } from '../types.js'

const SILENT_LOGGER = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  silly: () => {},
}

const DEFAULT_SUB_GATES: CuSubGates = {
  pixelValidation: false,
  clipboardPasteMultiline: false,
  mouseAnimation: false,
  hideBeforeAction: false,
  autoTargetDisplay: false,
  clipboardGuard: false,
}

interface Win32TestWindow {
  hwnd: string
  pid: number
  title: string
  executablePath?: string
  processName?: string
}

interface Win32TestFixture {
  adapter: ComputerUseHostAdapter
  called: Record<string, number>
  virtualKeyboardCalls: Array<{
    action: string
    text: string
  }>
  bound: {
    bound: boolean
    hwnd?: string
    title?: string
    pid?: number
    executablePath?: string
    processName?: string
  }
  visibleWindows: Win32TestWindow[]
}

function createWin32Fixture(opts?: {
  bound?: {
    bound: boolean
    hwnd?: string
    title?: string
    pid?: number
    executablePath?: string
    processName?: string
  }
  visibleWindows?: Win32TestWindow[]
  frontmost?: { bundleId: string; displayName: string } | null
}): Win32TestFixture {
  const called: Record<string, number> = {}
  const virtualKeyboardCalls: Array<{ action: string; text: string }> = []
  const bump = (k: string) => {
    called[k] = (called[k] ?? 0) + 1
  }
  const bound = opts?.bound ?? {
    bound: true,
    hwnd: '1001',
    title: 'Untitled - Notepad',
    pid: 4242,
    executablePath: 'C:\\Windows\\System32\\notepad.exe',
    processName: 'notepad',
  }
  const visibleWindows = opts?.visibleWindows ?? [
    {
      hwnd: '1001',
      pid: 4242,
      title: 'Untitled - Notepad',
      executablePath: 'C:\\Windows\\System32\\notepad.exe',
      processName: 'notepad',
    },
    {
      hwnd: '2002',
      pid: 5151,
      title: 'Google Chrome - Bank',
      executablePath:
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      processName: 'chrome',
    },
    {
      hwnd: '3003',
      pid: 6161,
      title: 'Spotify Premium',
      executablePath: 'C:\\Users\\u\\AppData\\Roaming\\Spotify\\Spotify.exe',
      processName: 'Spotify',
    },
    {
      hwnd: '4004',
      pid: 7171,
      title: 'Windows PowerShell',
      executablePath:
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      processName: 'powershell',
    },
    {
      hwnd: '5005',
      pid: 8181,
      title: 'Secret Admin Console',
      executablePath: 'C:\\Program Files\\Admin\\adminconsole.exe',
      processName: 'adminconsole',
    },
  ]

  const executor: ComputerExecutor = {
    capabilities: {
      screenshotFiltering: 'none',
      platform: 'win32',
      hostBundleId: 'com.anthropic.claudecode',
    },
    prepareForAction: async () => [],
    previewHideSet: async () => [],
    getFrontmostApp: async () =>
      opts?.frontmost !== undefined
        ? opts.frontmost
        : bound.bound
          ? { bundleId: bound.hwnd ?? '1001', displayName: bound.title ?? '' }
          : null,
    appUnderPoint: async () => null,
    getDisplaySize: async () => ({
      width: 1920,
      height: 1080,
      scaleFactor: 1,
      displayId: 0,
      originX: 0,
      originY: 0,
    }),
    listDisplays: async () => [],
    findWindowDisplays: async () => [],
    resolvePrepareCapture: async () => ({
      base64: '',
      width: 1920,
      height: 1080,
      displayWidth: 1920,
      displayHeight: 1080,
      originX: 0,
      originY: 0,
      hidden: [],
      displayId: 0,
    }),
    screenshot: async () => ({
      base64: '',
      width: 1920,
      height: 1080,
      displayWidth: 1920,
      displayHeight: 1080,
      originX: 0,
      originY: 0,
    }),
    zoom: async () => ({ base64: '', width: 100, height: 100 }),
    key: async () => {
      bump('key')
    },
    holdKey: async () => {
      bump('holdKey')
    },
    type: async () => {
      bump('type')
    },
    moveMouse: async () => {
      bump('moveMouse')
    },
    click: async () => {
      bump('click')
    },
    mouseDown: async () => {
      bump('mouseDown')
    },
    mouseUp: async () => {
      bump('mouseUp')
    },
    getCursorPosition: async () => ({ x: 10, y: 20 }),
    drag: async () => {
      bump('drag')
    },
    scroll: async () => {
      bump('scroll')
    },
    readClipboard: async () => '',
    writeClipboard: async () => {},
    listInstalledApps: async () => [],
    getAppIcon: async () => undefined,
    listRunningApps: async () => [],
    openApp: async () => {
      bump('openApp')
    },
    hasBoundWindow: async () => bound.bound,
    getBindingStatus: async () => ({ ...bound }),
    listVisibleWindows: async () => visibleWindows,
    bindToWindow: async filter => {
      bump('bindToWindow')
      const match = visibleWindows.find(
        w =>
          (filter.hwnd && w.hwnd === filter.hwnd) ||
          (filter.title &&
            w.title.toLowerCase().includes(filter.title.toLowerCase())) ||
          (filter.pid && w.pid === filter.pid),
      )
      if (!match) return null
      bound.bound = true
      bound.hwnd = match.hwnd
      bound.title = match.title
      bound.pid = match.pid
      bound.executablePath = match.executablePath
      bound.processName = match.processName
      return match
    },
    unbindFromWindow: async () => {
      bump('unbindFromWindow')
      bound.bound = false
    },
    virtualMouse: async () => {
      bump('virtualMouse')
      return true
    },
    virtualKeyboard: async opts => {
      bump('virtualKeyboard')
      virtualKeyboardCalls.push({ action: opts.action, text: opts.text })
      return true
    },
    statusIndicator: async () => {
      bump('statusIndicator')
      return { active: true }
    },
    mouseWheel: async () => {
      bump('mouseWheel')
      return true
    },
    activateWindow: async () => {
      bump('activateWindow')
      return true
    },
    respondToPrompt: async () => {
      bump('respondToPrompt')
      return true
    },
    openTerminal: async () => {
      bump('openTerminal')
      return { hwnd: '9009', title: 'Windows PowerShell', launched: true }
    },
    clickElement: async () => {
      bump('clickElement')
      return true
    },
    typeIntoElement: async () => {
      bump('typeIntoElement')
      return true
    },
    manageWindow: async () => {
      bump('manageWindow')
      return true
    },
    getWindowRect: async () => {
      bump('getWindowRect')
      return { x: 0, y: 0, width: 800, height: 600 }
    },
  }

  const adapter: ComputerUseHostAdapter = {
    serverName: 'computer-use-test',
    logger: SILENT_LOGGER,
    executor,
    ensureOsPermissions: async () => ({ granted: true }),
    isDisabled: () => false,
    getAutoUnhideEnabled: () => false,
    getSubGates: () => DEFAULT_SUB_GATES,
    cropRawPatch: () => null,
  }

  return { adapter, called, virtualKeyboardCalls, bound, visibleWindows }
}

function makeOverrides(
  allowedApps: AppGrant[],
  opts?: {
    userDeniedBundleIds?: string[]
    systemKeyCombos?: boolean
  },
): ComputerUseOverrides {
  return {
    allowedApps,
    grantFlags: {
      ...DEFAULT_GRANT_FLAGS,
      systemKeyCombos: opts?.systemKeyCombos ?? false,
    },
    coordinateMode: 'pixels',
    userDeniedBundleIds: opts?.userDeniedBundleIds ?? [],
  }
}

describe('E-H6: keyBlocklist alias normalization across macOS/Windows/Linux', () => {
  test('blocks left/right Alt, Ctrl, Win, Cmd, Esc, Del, Menu aliases on win32/linux', () => {
    const winBlocked = [
      'lalt+f4',
      'ralt+f4',
      'alt_l+f4',
      'alt_r+f4',
      'option+f4',
      'menu+f4',
      'lalt+tab',
      'ralt+tab',
      'alt_l+esc',
      'alt_r+escape',
      'lctrl+lalt+del',
      'rctrl+ralt+delete',
      'ctrl_l+alt_r+del',
      'lctrl+esc',
      'rctrl+escape',
      'ctrl+lshift+esc',
      'lwin+l',
      'rwin+d',
      'super_l+r',
      'meta_r+e',
      'lwin+x',
      'rwin+tab',
    ]
    for (const seq of winBlocked) {
      expect(isSystemKeyCombo(seq, 'win32')).toBe(true)
      expect(isSystemKeyCombo(seq, 'linux')).toBe(true)
    }
  })

  test('blocks left/right Cmd/Opt/Ctrl/Esc/Space aliases on darwin', () => {
    const macBlocked = [
      'lcmd+q',
      'rcmd+q',
      'cmd_l+tab',
      'cmd_r+space',
      'command+ ',
      'lcmd+lopt+esc',
      'rcmd+ropt+escape',
      'lcmd+lalt+esc',
      'super_l+shift_l+q',
      'lctrl+lcmd+q',
      'lcmd+h',
      'rcmd+lopt+h',
      'lctrl+f2',
      'lctrl+f3',
    ]
    for (const seq of macBlocked) {
      expect(isSystemKeyCombo(seq, 'darwin')).toBe(true)
    }
  })

  test('normalizes single-space and alias tokens consistently', () => {
    expect(normalizeKeySequence('lcmd+ ')).toBe('meta+space')
    expect(normalizeKeySequence('Control_L+Alt_R+Del')).toBe('ctrl+alt+delete')
    expect(normalizeKeySequence('RWin+Esc')).toBe('meta+escape')
  })

  test('validateKeyChordTokens rejects AppleScript injection & control chars', () => {
    expect(
      validateKeyChordTokens('" & do shell script "id" & "'),
    ).not.toBeNull()
    expect(validateKeyChordTokens('cmd+a\ndo shell script "id"')).not.toBeNull()
    expect(validateKeyChordTokens('cmd+c')).toBeNull()
    expect(validateKeyChordTokens('lalt+f4')).toBeNull()
    expect(validateKeyChordTokens('cmd+ ')).toBeNull()
  })
})

describe('E-C6: all 11 Windows ComputerUse MCP tools enforce allowlist/tier/policy/keyblocklist gates', () => {
  const NOTEPAD_FULL: AppGrant = {
    bundleId: 'C:\\Windows\\System32\\notepad.exe',
    displayName: 'Notepad',
    tier: 'full',
    grantedAt: 1,
  }
  const CHROME_READ: AppGrant = {
    bundleId: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    displayName: 'Google Chrome',
    tier: 'read',
    grantedAt: 1,
  }
  const POWERSHELL_CLICK: AppGrant = {
    bundleId: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    displayName: 'Windows PowerShell',
    tier: 'click',
    grantedAt: 1,
  }

  test('none of the 11 Windows tools execute when allowlist is empty', async () => {
    const fx = createWin32Fixture()
    const empty = makeOverrides([])

    const calls: Array<[string, Record<string, unknown>]> = [
      ['virtual_mouse', { action: 'click', coordinate: [10, 10] }],
      ['virtual_keyboard', { action: 'type', text: 'hello' }],
      ['status_indicator', { action: 'show', message: 'hi' }],
      ['mouse_wheel', { coordinate: [10, 10], delta: 3 }],
      ['activate_window', {}],
      ['prompt_respond', { response_type: 'yes' }],
      ['open_terminal', { agent: 'claude' }],
      ['bind_window', { action: 'list' }],
      ['bind_window', { action: 'bind', title: 'Notepad' }],
      ['click_element', { name: 'OK' }],
      ['type_into_element', { name: 'Editor', text: 'hi' }],
      ['window_management', { action: 'minimize' }],
    ]

    for (const [tool, args] of calls) {
      const res = await handleToolCall(fx.adapter, tool, args, empty)
      expect(res.isError).toBe(true)
      expect(res.telemetry?.error_kind).toBe('allowlist_empty')
    }

    expect(Object.keys(fx.called)).toEqual([])
  })

  test('all bound-window tools reject when bound window is NOT in allowlist', async () => {
    const fx = createWin32Fixture({
      bound: {
        bound: true,
        hwnd: '5005',
        title: 'Secret Admin Console',
        pid: 8181,
      },
    })
    const notepadOnly = makeOverrides([NOTEPAD_FULL])

    const calls: Array<[string, Record<string, unknown>]> = [
      ['virtual_mouse', { action: 'click', coordinate: [10, 10] }],
      ['virtual_keyboard', { action: 'type', text: 'pwn' }],
      ['status_indicator', { action: 'show', message: 'hi' }],
      ['mouse_wheel', { coordinate: [10, 10], delta: -3 }],
      ['activate_window', {}],
      ['prompt_respond', { response_type: 'enter' }],
      ['click_element', { name: 'Run' }],
      ['type_into_element', { name: 'Input', text: 'pwn' }],
      ['window_management', { action: 'close' }],
      // Also test standard tools auto-routed via hasBoundWindow
      ['left_click', { coordinate: [10, 10] }],
      ['type', { text: 'pwn' }],
      ['key', { text: 'Return' }],
      ['scroll', { coordinate: [10, 10], scroll_direction: 'down' }],
    ]

    for (const [tool, args] of calls) {
      const res = await handleToolCall(fx.adapter, tool, args, notepadOnly)
      expect(res.isError).toBe(true)
      expect(res.telemetry?.error_kind).toBe('app_not_granted')
    }
    expect(Object.keys(fx.called)).toEqual([])
  })

  test('bind_window filters list by allowlist and refuses binding ungranted or policy-denied windows', async () => {
    const fx = createWin32Fixture()
    const overrides = makeOverrides([NOTEPAD_FULL])

    const listRes = await handleToolCall(
      fx.adapter,
      'bind_window',
      { action: 'list' },
      overrides,
    )
    expect(listRes.isError).toBeUndefined()
    const listText = (listRes.content[0] as { text: string }).text
    expect(listText).toContain('Notepad')
    expect(listText).not.toContain('Spotify')
    expect(listText).not.toContain('Secret Admin Console')
    expect(listText).not.toContain('Google Chrome')

    // Binding ungranted window fails before bindToWindow is called
    const bindUngranted = await handleToolCall(
      fx.adapter,
      'bind_window',
      { action: 'bind', title: 'Secret Admin Console' },
      overrides,
    )
    expect(bindUngranted.isError).toBe(true)
    expect(bindUngranted.telemetry?.error_kind).toBe('app_not_granted')
    expect(fx.called.bindToWindow).toBeUndefined()

    // Policy-denied app (Spotify) fails even if somehow in allowedApps
    const bindPolicyDenied = await handleToolCall(
      fx.adapter,
      'bind_window',
      { action: 'bind', title: 'Spotify' },
      makeOverrides([
        NOTEPAD_FULL,
        {
          bundleId: 'spotify.exe',
          displayName: 'Spotify',
          tier: 'full',
          grantedAt: 1,
        },
      ]),
    )
    expect(bindPolicyDenied.isError).toBe(true)
    expect(bindPolicyDenied.telemetry?.error_kind).toBe('app_not_granted')
    expect(fx.called.bindToWindow).toBeUndefined()
  })

  test('tier enforcement: read-tier browser blocks clicks/typing; click-tier terminal blocks keyboard/mouse_full/close', async () => {
    // 1. Read-tier Chrome
    const chromeFx = createWin32Fixture({
      bound: {
        bound: true,
        hwnd: '2002',
        title: 'Google Chrome - Bank',
        pid: 5151,
        executablePath:
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        processName: 'chrome',
      },
    })
    const chromeOverrides = makeOverrides([CHROME_READ])
    for (const [tool, args] of [
      ['virtual_mouse', { action: 'click', coordinate: [5, 5] }],
      ['virtual_keyboard', { action: 'type', text: 'abc' }],
      ['mouse_wheel', { coordinate: [5, 5], delta: 1 }],
      ['activate_window', {}],
      ['prompt_respond', { response_type: 'yes' }],
      ['click_element', { name: 'Submit' }],
      ['type_into_element', { name: 'URL', text: 'evil' }],
      ['window_management', { action: 'minimize' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await handleToolCall(
        chromeFx.adapter,
        tool,
        args,
        chromeOverrides,
      )
      expect(res.isError).toBe(true)
      expect(res.telemetry?.error_kind).toBe('tier_insufficient')
    }
    expect(Object.keys(chromeFx.called)).toEqual([])

    // 2. Click-tier PowerShell: blocks keyboard, right_click, drag, prompt_respond, type_into_element, window close
    const psFx = createWin32Fixture({
      bound: {
        bound: true,
        hwnd: '4004',
        title: 'Windows PowerShell',
        pid: 7171,
        executablePath:
          'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        processName: 'powershell',
      },
    })
    const psOverrides = makeOverrides([POWERSHELL_CLICK])
    for (const [tool, args] of [
      ['virtual_keyboard', { action: 'type', text: 'whoami' }],
      ['virtual_mouse', { action: 'right_click', coordinate: [5, 5] }],
      [
        'virtual_mouse',
        { action: 'drag', coordinate: [20, 20], start_coordinate: [5, 5] },
      ],
      ['prompt_respond', { response_type: 'yes' }],
      ['type_into_element', { name: 'Console', text: 'whoami' }],
      ['window_management', { action: 'close' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await handleToolCall(psFx.adapter, tool, args, psOverrides)
      expect(res.isError).toBe(true)
      expect(res.telemetry?.error_kind).toBe('tier_insufficient')
    }
    expect(Object.keys(psFx.called)).toEqual([])

    // Click-tier DOES allow plain left click & scroll
    const clickOk = await handleToolCall(
      psFx.adapter,
      'virtual_mouse',
      { action: 'click', coordinate: [5, 5] },
      psOverrides,
    )
    expect(clickOk.isError).toBeUndefined()
    expect(psFx.called.virtualMouse).toBe(1)
  })

  test('virtual_keyboard enforces keyBlocklist on system shortcuts including aliases', async () => {
    const fx = createWin32Fixture()
    const overrides = makeOverrides([NOTEPAD_FULL], { systemKeyCombos: false })

    for (const combo of ['lalt+f4', 'ralt+tab', 'lctrl+ralt+del', 'lwin+l']) {
      const res = await handleToolCall(
        fx.adapter,
        'virtual_keyboard',
        { action: 'combo', text: combo },
        overrides,
      )
      expect(res.isError).toBe(true)
      expect(res.telemetry?.error_kind).toBe('grant_flag_required')
    }
    expect(fx.called.virtualKeyboard).toBeUndefined()
  })

  test('open_terminal always blocks agent=custom arbitrary commands and gates known agents behind systemKeyCombos + full terminal grant', async () => {
    const fx = createWin32Fixture()

    // Even with a full-tier terminal grant + systemKeyCombos, agent='custom' is blocked!
    const fullTerminal: AppGrant = {
      bundleId:
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      displayName: 'Windows PowerShell',
      tier: 'full',
      grantedAt: 1,
    }
    const maxOverrides = makeOverrides([fullTerminal], {
      systemKeyCombos: true,
    })

    const customRes = await handleToolCall(
      fx.adapter,
      'open_terminal',
      { agent: 'custom', command: 'calc.exe', terminal: 'powershell' },
      maxOverrides,
    )
    expect(customRes.isError).toBe(true)
    expect(fx.called.openTerminal).toBeUndefined()

    // Known agent without systemKeyCombos is blocked
    const noFlagRes = await handleToolCall(
      fx.adapter,
      'open_terminal',
      { agent: 'claude', terminal: 'powershell' },
      makeOverrides([fullTerminal], { systemKeyCombos: false }),
    )
    expect(noFlagRes.isError).toBe(true)
    expect(noFlagRes.telemetry?.error_kind).toBe('grant_flag_required')
    expect(fx.called.openTerminal).toBeUndefined()

    // Known agent with only click-tier terminal grant is blocked
    const clickTierRes = await handleToolCall(
      fx.adapter,
      'open_terminal',
      { agent: 'claude', terminal: 'powershell' },
      makeOverrides([POWERSHELL_CLICK], { systemKeyCombos: true }),
    )
    expect(clickTierRes.isError).toBe(true)
    expect(clickTierRes.telemetry?.error_kind).toBe('tier_insufficient')
    expect(fx.called.openTerminal).toBeUndefined()

    // Known agent with full-tier terminal grant + systemKeyCombos succeeds
    const allowedRes = await handleToolCall(
      fx.adapter,
      'open_terminal',
      { agent: 'claude', terminal: 'powershell' },
      maxOverrides,
    )
    expect(allowedRes.isError).toBeUndefined()
    expect(fx.called.openTerminal).toBe(1)
  })

  test('approved full-tier Notepad window succeeds across bound-window Windows tools', async () => {
    const fx = createWin32Fixture()
    const overrides = makeOverrides([NOTEPAD_FULL])

    for (const [tool, args] of [
      ['virtual_mouse', { action: 'click', coordinate: [10, 20] }],
      ['virtual_keyboard', { action: 'type', text: 'hello' }],
      ['status_indicator', { action: 'show', message: 'working' }],
      ['mouse_wheel', { coordinate: [10, 20], delta: 2 }],
      ['activate_window', {}],
      ['prompt_respond', { response_type: 'enter' }],
      ['click_element', { name: 'Save' }],
      ['type_into_element', { name: 'Editor', text: 'hello' }],
      ['window_management', { action: 'get_rect' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await handleToolCall(fx.adapter, tool, args, overrides)
      expect(res.isError).toBeUndefined()
    }
    expect(fx.called.virtualMouse).toBe(1)
    expect(fx.called.virtualKeyboard).toBe(1)
    expect(fx.called.statusIndicator).toBe(1)
    expect(fx.called.mouseWheel).toBe(1)
    expect(fx.called.activateWindow).toBe(1)
    expect(fx.called.respondToPrompt).toBe(1)
    expect(fx.called.clickElement).toBe(1)
    expect(fx.called.typeIntoElement).toBe(1)
    expect(fx.called.getWindowRect).toBe(1)
  })

  test('R5-H3: window title substring does NOT authorize ungranted processes (Code/Notepad/impostor exe) and terminal matching rejects Newt/DrawTools', async () => {
    const CODE_FULL: AppGrant = {
      bundleId: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      displayName: 'Code',
      tier: 'full',
      grantedAt: 1,
    }
    const fx = createWin32Fixture({
      bound: {
        bound: true,
        hwnd: '7001',
        title: 'Slack - #code-review',
        pid: 9001,
        executablePath: 'C:\\Users\\u\\AppData\\Local\\slack\\slack.exe',
        processName: 'slack',
      },
      visibleWindows: [
        {
          hwnd: '7001',
          pid: 9001,
          title: 'Slack - #code-review',
          executablePath: 'C:\\Users\\u\\AppData\\Local\\slack\\slack.exe',
          processName: 'slack',
        },
        {
          hwnd: '7002',
          pid: 9002,
          title: 'Outlook - Notepad notes',
          executablePath: 'C:\\Program Files\\Microsoft Office\\OUTLOOK.EXE',
          processName: 'OUTLOOK',
        },
        {
          hwnd: '7003',
          pid: 9003,
          title: 'Untitled - Notepad',
          executablePath: 'C:\\Temp\\impostor\\notepad.exe',
          processName: 'notepad',
        },
        {
          hwnd: '7004',
          pid: 9004,
          title: 'Untitled - Notepad',
          // Missing executablePath & processName must fail closed
        },
        {
          hwnd: '1001',
          pid: 4242,
          title: 'Untitled - Notepad',
          executablePath: 'C:\\Windows\\System32\\notepad.exe',
          processName: 'notepad',
        },
      ],
    })
    const overrides = makeOverrides([CODE_FULL, NOTEPAD_FULL])

    // 1. Bound Slack window containing "code" in title MUST be rejected
    const slackClick = await handleToolCall(
      fx.adapter,
      'virtual_mouse',
      { action: 'click', coordinate: [5, 5] },
      overrides,
    )
    expect(slackClick.isError).toBe(true)
    expect(slackClick.telemetry?.error_kind).toBe('app_not_granted')

    // 2. bind_window(action='list') MUST return ONLY the real System32 notepad.exe
    const listRes = await handleToolCall(
      fx.adapter,
      'bind_window',
      { action: 'list' },
      overrides,
    )
    expect(listRes.isError).toBeUndefined()
    const listText = (listRes.content[0] as { text: string }).text
    expect(listText).toContain('hwnd=1001')
    expect(listText).not.toContain('hwnd=7001')
    expect(listText).not.toContain('hwnd=7002')
    expect(listText).not.toContain('hwnd=7003')
    expect(listText).not.toContain('hwnd=7004')

    // 3. Binding Outlook (title contains "Notepad") or impostor C:\Temp\impostor\notepad.exe MUST fail
    for (const hwnd of ['7001', '7002', '7003', '7004']) {
      const bindRes = await handleToolCall(
        fx.adapter,
        'bind_window',
        { action: 'bind', hwnd },
        overrides,
      )
      expect(bindRes.isError).toBe(true)
      expect(bindRes.telemetry?.error_kind).toBe('app_not_granted')
    }
    expect(fx.called.bindToWindow).toBeUndefined()

    // 4. open_terminal(terminal='wt') MUST NOT match unrelated apps containing "wt" ("Newt", "DrawTools")
    const unrelatedGrants: AppGrant[] = [
      {
        bundleId: 'C:\\Apps\\Newt\\newt.exe',
        displayName: 'Newt',
        tier: 'full',
        grantedAt: 1,
      },
      {
        bundleId: 'C:\\Apps\\DrawTools\\drawtools.exe',
        displayName: 'DrawTools',
        tier: 'full',
        grantedAt: 1,
      },
    ]
    const wtDenied = await handleToolCall(
      fx.adapter,
      'open_terminal',
      { agent: 'claude', terminal: 'wt' },
      makeOverrides(unrelatedGrants, { systemKeyCombos: true }),
    )
    expect(wtDenied.isError).toBe(true)
    expect(wtDenied.telemetry?.error_kind).toBe('app_not_granted')
    expect(fx.called.openTerminal).toBeUndefined()
  })

  test('R5-L3: split virtual_keyboard press calls cannot bypass isSystemKeyCombo and unbind releases held keys', async () => {
    const fx = createWin32Fixture()
    const overrides = makeOverrides([NOTEPAD_FULL], { systemKeyCombos: false })

    // Press Alt alone (allowed)
    const pressAlt = await handleToolCall(
      fx.adapter,
      'virtual_keyboard',
      { action: 'press', text: 'lalt' },
      overrides,
    )
    expect(pressAlt.isError).toBeUndefined()

    // While Alt is held, pressing F4 completes Alt+F4 -> MUST be blocked!
    const pressF4 = await handleToolCall(
      fx.adapter,
      'virtual_keyboard',
      { action: 'press', text: 'f4' },
      overrides,
    )
    expect(pressF4.isError).toBe(true)
    expect(pressF4.telemetry?.error_kind).toBe('grant_flag_required')

    // Unbinding automatically releases held virtual keys
    const unbindRes = await handleToolCall(
      fx.adapter,
      'bind_window',
      { action: 'unbind' },
      overrides,
    )
    expect(unbindRes.isError).toBeUndefined()
    expect(fx.virtualKeyboardCalls).toContainEqual({
      action: 'release',
      text: 'lalt',
    })
  })
})
