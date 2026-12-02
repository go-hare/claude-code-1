/**
 * Gated Windows ComputerUse MCP tool handlers (`virtual_mouse`,
 * `virtual_keyboard`, `status_indicator`, `mouse_wheel`, `activate_window`,
 * `prompt_respond`, `open_terminal`, `bind_window`, `click_element`,
 * `type_into_element`, `window_management`).
 *
 * Extracted from `toolCalls.ts` to keep modules modular and under the file
 * line-count budget while sharing the exact same gate callbacks.
 */

import {
  extractCanonicalModifiers,
  isSystemKeyCombo,
  validateKeyChordTokens,
} from './keyBlocklist.js'
import type {
  ComputerUseHostAdapter,
  ComputerUseOverrides,
  CuSubGates,
} from './types.js'
import {
  filterVisibleWindowsByAllowlist,
  verifyBoundWindowGate,
  verifyTerminalLaunchGate,
  verifyWindowCandidateForBind,
  type Win32GateActionKind,
} from './win32Gates.js'

interface HeldVirtualKeyState {
  heldMods: Set<string>
  rawKeys: Set<string>
}

const heldVirtualKeysByExecutor = new WeakMap<
  ComputerUseHostAdapter['executor'],
  Map<string, HeldVirtualKeyState>
>()

function getHeldVirtualKeyState(
  executor: ComputerUseHostAdapter['executor'],
  hwndKey: string,
): HeldVirtualKeyState {
  let byHwnd = heldVirtualKeysByExecutor.get(executor)
  if (!byHwnd) {
    byHwnd = new Map()
    heldVirtualKeysByExecutor.set(executor, byHwnd)
  }
  let state = byHwnd.get(hwndKey)
  if (!state) {
    state = { heldMods: new Set(), rawKeys: new Set() }
    byHwnd.set(hwndKey, state)
  }
  return state
}

async function releaseTrackedVirtualKeys(
  adapter: ComputerUseHostAdapter,
  hwndKey?: string,
): Promise<void> {
  const byHwnd = heldVirtualKeysByExecutor.get(adapter.executor)
  if (!byHwnd) return
  const targets =
    hwndKey !== undefined
      ? ([byHwnd.get(hwndKey)].filter(Boolean) as HeldVirtualKeyState[])
      : [...byHwnd.values()]
  const keysToRelease = new Set<string>()
  for (const state of targets) {
    for (const k of state.rawKeys) {
      keysToRelease.add(k)
    }
    state.heldMods.clear()
    state.rawKeys.clear()
  }
  if (hwndKey !== undefined) {
    byHwnd.delete(hwndKey)
  } else {
    byHwnd.clear()
  }
  if (adapter.executor.virtualKeyboard && keysToRelease.size > 0) {
    for (const key of keysToRelease) {
      try {
        await adapter.executor.virtualKeyboard({ action: 'release', text: key })
      } catch {
        // Best-effort cleanup on unbind/rebind
      }
    }
  }
}

export type Win32ToolErrorKind =
  | 'allowlist_empty'
  | 'app_not_granted'
  | 'tier_insufficient'
  | 'feature_unavailable'
  | 'state_conflict'
  | 'grant_flag_required'
  | 'launch_failed'
  | 'element_not_found'
  | 'bad_args'

export interface Win32HandlerDeps<TResult> {
  errorResult: (text: string, errorKind?: Win32ToolErrorKind) => TResult
  okText: (text: string) => TResult
  runInputActionGates: (
    adapter: ComputerUseHostAdapter,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
    actionKind: Win32GateActionKind,
  ) => Promise<TResult | null>
}

function requireNumber(
  args: Record<string, unknown>,
  key: string,
): number | Error {
  const v = args[key]
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    return new Error(`"${key}" must be a finite number.`)
  }
  return v
}

function requireString(
  args: Record<string, unknown>,
  key: string,
): string | Error {
  const v = args[key]
  if (typeof v !== 'string') {
    return new Error(`"${key}" must be a string.`)
  }
  return v
}

function extractCoordinate(
  args: Record<string, unknown>,
  paramName: string = 'coordinate',
): [number, number] | Error {
  const coord = args[paramName]
  if (coord === undefined) {
    return new Error(`${paramName} is required`)
  }
  if (!Array.isArray(coord) || coord.length !== 2) {
    return new Error(`${paramName} must be an array of length 2`)
  }
  const [x, y] = coord
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    y < 0
  ) {
    return new Error(
      `${paramName} must be a tuple of finite non-negative numbers`,
    )
  }
  return [x, y]
}

export function createWin32ToolHandlers<TResult>(
  deps: Win32HandlerDeps<TResult>,
) {
  const { errorResult, okText, runInputActionGates } = deps

  async function handleVirtualMouse(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.virtualMouse) {
      return errorResult(
        'virtual_mouse is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const action = requireString(args, 'action')
    if (action instanceof Error) return errorResult(action.message, 'bad_args')
    const coord = extractCoordinate(args)
    if (coord instanceof Error) return errorResult(coord.message, 'bad_args')
    const validActions = new Set([
      'click',
      'double_click',
      'right_click',
      'move',
      'drag',
      'down',
      'up',
    ])
    if (!validActions.has(action)) {
      return errorResult(
        `Invalid action "${action}". Valid: ${[...validActions].join(', ')}`,
        'bad_args',
      )
    }
    let startCoord: [number, number] | undefined
    if (args.start_coordinate !== undefined) {
      const sc = extractCoordinate(args, 'start_coordinate')
      if (sc instanceof Error) return errorResult(sc.message, 'bad_args')
      startCoord = sc
    }

    const actionKind: Win32GateActionKind =
      action === 'move'
        ? 'mouse_position'
        : action === 'click' || action === 'double_click'
          ? 'mouse'
          : 'mouse_full'

    const boundDenial = await verifyBoundWindowGate(
      adapter,
      overrides,
      actionKind,
    )
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      actionKind,
    )
    if (gate) return gate

    const ok = await adapter.executor.virtualMouse({
      action: action as
        | 'click'
        | 'double_click'
        | 'right_click'
        | 'move'
        | 'drag'
        | 'down'
        | 'up',
      x: coord[0],
      y: coord[1],
      startX: startCoord?.[0],
      startY: startCoord?.[1],
    })
    if (!ok) {
      return errorResult('No window is currently bound.', 'bad_args')
    }
    const desc: Record<string, string> = {
      click: `Click at (${coord[0]},${coord[1]})`,
      double_click: `Double-click at (${coord[0]},${coord[1]})`,
      right_click: `Right-click at (${coord[0]},${coord[1]})`,
      move: `Moved to (${coord[0]},${coord[1]})`,
      drag: `Dragged ${startCoord ? `(${startCoord[0]},${startCoord[1]})` : 'current'} → (${coord[0]},${coord[1]})`,
      down: `Button down at (${coord[0]},${coord[1]})`,
      up: `Button up at (${coord[0]},${coord[1]})`,
    }
    return okText(desc[action] ?? action)
  }

  async function handleVirtualKeyboard(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.virtualKeyboard) {
      return errorResult(
        'virtual_keyboard is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const action = requireString(args, 'action')
    if (action instanceof Error) return errorResult(action.message, 'bad_args')
    const text = requireString(args, 'text')
    if (text instanceof Error) return errorResult(text.message, 'bad_args')

    const validActions = new Set(['type', 'combo', 'press', 'release', 'hold'])
    if (!validActions.has(action)) {
      return errorResult(
        `Invalid action "${action}". Valid: ${[...validActions].join(', ')}`,
        'bad_args',
      )
    }

    let duration: number | undefined
    if (args.duration !== undefined) {
      if (
        typeof args.duration !== 'number' ||
        !Number.isFinite(args.duration) ||
        args.duration < 0 ||
        args.duration > 100
      ) {
        return errorResult(
          'duration must be a number between 0 and 100',
          'bad_args',
        )
      }
      duration = args.duration
    }
    let repeat: number | undefined
    if (args.repeat !== undefined) {
      if (
        typeof args.repeat !== 'number' ||
        !Number.isInteger(args.repeat) ||
        args.repeat < 1 ||
        args.repeat > 100
      ) {
        return errorResult(
          'repeat must be an integer between 1 and 100',
          'bad_args',
        )
      }
      repeat = args.repeat
    }

    const boundDenial = await verifyBoundWindowGate(
      adapter,
      overrides,
      'keyboard',
    )
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const bindingStatus = await adapter.executor.getBindingStatus?.()
    const hwndKey =
      bindingStatus?.bound && bindingStatus.hwnd
        ? bindingStatus.hwnd
        : '__default__'
    const heldState = getHeldVirtualKeyState(adapter.executor, hwndKey)

    if (action !== 'type') {
      const tokenErr = validateKeyChordTokens(text)
      if (tokenErr) return errorResult(tokenErr, 'bad_args')
      if (action !== 'release' && !overrides.grantFlags.systemKeyCombos) {
        const platform = adapter.executor.capabilities.platform
        const cumulativeSeq =
          heldState.heldMods.size > 0
            ? [...heldState.heldMods, text].join('+')
            : text
        if (
          isSystemKeyCombo(text, platform) ||
          isSystemKeyCombo(cumulativeSeq, platform)
        ) {
          return errorResult(
            `"${cumulativeSeq}" is a system-level shortcut. Request the \`systemKeyCombos\` grant via request_access to use it.`,
            'grant_flag_required',
          )
        }
      }
    }

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'keyboard',
    )
    if (gate) return gate

    const ok = await adapter.executor.virtualKeyboard({
      action: action as 'type' | 'combo' | 'press' | 'release' | 'hold',
      text,
      duration,
      repeat,
    })

    if (!ok) {
      return errorResult(
        'No window is currently bound. Use open_application or bind_window first.',
        'bad_args',
      )
    }

    if (action === 'press') {
      heldState.rawKeys.add(text)
      for (const mod of extractCanonicalModifiers(text)) {
        heldState.heldMods.add(mod)
      }
    } else if (action === 'release') {
      const lower = text.toLowerCase()
      for (const existing of [...heldState.rawKeys]) {
        if (existing.toLowerCase() === lower) {
          heldState.rawKeys.delete(existing)
        }
      }
      for (const mod of extractCanonicalModifiers(text)) {
        heldState.heldMods.delete(mod)
      }
    }

    const desc: Record<string, string> = {
      type: `Typed "${text.length > 40 ? text.slice(0, 40) + '...' : text}"`,
      combo: `Sent ${text}`,
      press: `Pressed ${text} (holding)`,
      release: `Released ${text}`,
      hold: `Held ${text} for ${duration ?? 1}s`,
    }

    return okText(`${desc[action]}${repeat && repeat > 1 ? ` ×${repeat}` : ''}`)
  }

  async function handleStatusIndicator(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
  ): Promise<TResult> {
    if (!adapter.executor.statusIndicator) {
      return errorResult(
        'status_indicator is only available on Windows.',
        'feature_unavailable',
      )
    }
    const action = requireString(args, 'action')
    if (action instanceof Error) return errorResult(action.message, 'bad_args')
    if (!['show', 'hide', 'status'].includes(action)) {
      return errorResult(
        `Invalid action "${action}". Valid: show, hide, status.`,
        'bad_args',
      )
    }
    const message = typeof args.message === 'string' ? args.message : undefined
    if (action === 'show' && !message) {
      return errorResult("'show' requires a message parameter.", 'bad_args')
    }
    if (overrides.allowedApps.length === 0) {
      return errorResult(
        'No applications are granted for this session. Call request_access first.',
        'allowlist_empty',
      )
    }
    if (
      action !== 'status' ||
      (await adapter.executor.hasBoundWindow?.()) === true
    ) {
      const boundDenial = await verifyBoundWindowGate(
        adapter,
        overrides,
        'mouse_position',
      )
      if (boundDenial)
        return errorResult(boundDenial.text, boundDenial.errorKind)
    }

    const result = await adapter.executor.statusIndicator(
      action as 'show' | 'hide' | 'status',
      message,
    )
    if (action === 'status') {
      return okText(
        result.active
          ? 'Indicator is active on the bound window.'
          : 'Indicator is not active (no window bound).',
      )
    }
    if (action === 'show') {
      return okText(`Indicator showing: "${message}"`)
    }
    return okText('Indicator hidden.')
  }

  async function handleMouseWheel(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.mouseWheel) {
      return errorResult(
        'mouse_wheel is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const coord = extractCoordinate(args)
    if (coord instanceof Error) return errorResult(coord.message, 'bad_args')
    const delta = requireNumber(args, 'delta')
    if (delta instanceof Error) {
      return errorResult(
        'delta is required (positive=up, negative=down).',
        'bad_args',
      )
    }
    const boundDenial = await verifyBoundWindowGate(adapter, overrides, 'mouse')
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'mouse',
    )
    if (gate) return gate

    const horizontal = args.direction === 'horizontal'
    const ok = await adapter.executor.mouseWheel(
      coord[0],
      coord[1],
      delta,
      horizontal,
    )
    if (!ok) {
      return errorResult(
        'No window is currently bound. Use open_application or bind_window first.',
        'bad_args',
      )
    }
    return okText(
      `Mouse wheel: ${horizontal ? 'horizontal' : 'vertical'} scroll ${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)} click(s) at (${coord[0]},${coord[1]}).`,
    )
  }

  async function handleActivateWindow(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.activateWindow) {
      return errorResult(
        'activate_window is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const clickX =
      typeof args.click_x === 'number' && Number.isFinite(args.click_x)
        ? args.click_x
        : undefined
    const clickY =
      typeof args.click_y === 'number' && Number.isFinite(args.click_y)
        ? args.click_y
        : undefined

    const boundDenial = await verifyBoundWindowGate(adapter, overrides, 'mouse')
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'mouse',
    )
    if (gate) return gate

    const ok = await adapter.executor.activateWindow(clickX, clickY)
    if (!ok) {
      return errorResult(
        'No window is currently bound. Use open_application or bind_window first.',
        'bad_args',
      )
    }
    return okText('Window activated and focused. Ready for input.')
  }

  async function handlePromptRespond(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.respondToPrompt) {
      return errorResult(
        'prompt_respond is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const responseType = requireString(args, 'response_type')
    if (responseType instanceof Error)
      return errorResult(responseType.message, 'bad_args')

    const validTypes = new Set([
      'yes',
      'no',
      'enter',
      'escape',
      'select',
      'type',
    ])
    if (!validTypes.has(responseType)) {
      return errorResult(
        `Invalid response_type "${responseType}". Valid: ${[...validTypes].join(', ')}`,
        'bad_args',
      )
    }

    if (
      responseType === 'select' &&
      (typeof args.arrow_count !== 'number' ||
        !Number.isInteger(args.arrow_count) ||
        args.arrow_count < 0 ||
        args.arrow_count > 50)
    ) {
      return errorResult(
        "'select' requires arrow_count integer (0-50).",
        'bad_args',
      )
    }
    if (responseType === 'type' && typeof args.text !== 'string') {
      return errorResult("'type' requires text parameter.", 'bad_args')
    }

    const boundDenial = await verifyBoundWindowGate(
      adapter,
      overrides,
      'keyboard',
    )
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'keyboard',
    )
    if (gate) return gate

    const ok = await adapter.executor.respondToPrompt({
      responseType: responseType as
        | 'yes'
        | 'no'
        | 'enter'
        | 'escape'
        | 'select'
        | 'type',
      arrowDirection:
        args.arrow_direction === 'up' || args.arrow_direction === 'down'
          ? args.arrow_direction
          : undefined,
      arrowCount:
        typeof args.arrow_count === 'number' ? args.arrow_count : undefined,
      text: typeof args.text === 'string' ? args.text : undefined,
    })

    if (!ok) {
      return errorResult(
        'No window is currently bound. Use open_application or bind_window first.',
        'bad_args',
      )
    }

    const descriptions: Record<string, string> = {
      yes: "Sent 'y' + Enter.",
      no: "Sent 'n' + Enter.",
      enter: 'Sent Enter.',
      escape: 'Sent Escape.',
      select: `Navigated ${args.arrow_direction ?? 'down'} ${args.arrow_count ?? 1} time(s) + Enter.`,
      type: `Typed "${args.text}" + Enter.`,
    }

    return okText(
      `Prompt responded: ${descriptions[responseType] ?? responseType}. Take a screenshot to verify.`,
    )
  }

  async function handleOpenTerminal(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
  ): Promise<TResult> {
    if (!adapter.executor.openTerminal) {
      return errorResult(
        'open_terminal is only available on Windows.',
        'feature_unavailable',
      )
    }
    const agent = requireString(args, 'agent')
    if (agent instanceof Error) return errorResult(agent.message, 'bad_args')

    const validAgents = new Set(['claude', 'codex', 'gemini', 'custom'])
    if (!validAgents.has(agent)) {
      return errorResult(
        `Invalid agent "${agent}". Valid: claude, codex, gemini, custom.`,
        'bad_args',
      )
    }
    if (agent === 'custom' && typeof args.command !== 'string') {
      return errorResult(
        "agent='custom' requires 'command' parameter.",
        'bad_args',
      )
    }

    const terminal =
      args.terminal === 'wt' ||
      args.terminal === 'powershell' ||
      args.terminal === 'cmd'
        ? args.terminal
        : undefined
    const command = typeof args.command === 'string' ? args.command : undefined

    const terminalDenial = verifyTerminalLaunchGate(
      { agent, command, terminal },
      overrides,
    )
    if (terminalDenial) {
      return errorResult(terminalDenial.text, terminalDenial.errorKind)
    }

    const result = await adapter.executor.openTerminal({
      agent: agent as 'claude' | 'codex' | 'gemini' | 'custom',
      command,
      terminal,
      workingDirectory:
        typeof args.working_directory === 'string'
          ? args.working_directory
          : undefined,
    })

    if (!result) {
      return errorResult(
        'Failed to open terminal. Windows Terminal (wt.exe) may not be installed.',
        'launch_failed',
      )
    }

    if (!result.launched) {
      return okText(
        `Terminal opened (hwnd=${result.hwnd}, "${result.title}") but no command was sent. Window is now bound.`,
      )
    }

    const agentNames: Record<string, string> = {
      claude: 'Claude Code',
      codex: 'Codex',
      gemini: 'Gemini',
      custom: args.command as string,
    }

    return okText(
      `Terminal opened and ${agentNames[agent] ?? agent} launched.\n` +
        `Window: hwnd=${result.hwnd} "${result.title}"\n` +
        `Command: '${agent === 'custom' ? args.command : agent}' + Enter\n` +
        `Status: bound to this terminal. Take a screenshot to verify the agent started.`,
    )
  }

  async function handleBindWindow(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
  ): Promise<TResult> {
    const action = requireString(args, 'action')
    if (action instanceof Error) return errorResult(action.message, 'bad_args')

    if (overrides.allowedApps.length === 0) {
      return errorResult(
        'No applications are granted for this session. Call request_access first.',
        'allowlist_empty',
      )
    }

    switch (action) {
      case 'list': {
        if (!adapter.executor.listVisibleWindows) {
          return errorResult(
            'bind_window is only available on Windows.',
            'feature_unavailable',
          )
        }
        const allWindows = await adapter.executor.listVisibleWindows()
        const windows = filterVisibleWindowsByAllowlist(allWindows, overrides)
        if (windows.length === 0) {
          return okText(
            'No visible windows matching granted applications were found.',
          )
        }
        const lines = windows.map(
          w => `hwnd=${w.hwnd} pid=${w.pid} "${w.title}"`,
        )
        return okText(
          `Visible windows (${windows.length}):\n${lines.join('\n')}`,
        )
      }
      case 'status': {
        if (!adapter.executor.getBindingStatus) {
          return errorResult(
            'bind_window is only available on Windows.',
            'feature_unavailable',
          )
        }
        const status = await adapter.executor.getBindingStatus()
        if (!status || !status.bound) {
          return okText(
            "No window is currently bound. Use bind_window(action='list') to see available windows, then bind_window(action='bind', title='...') to bind.",
          )
        }
        const statusDenial = verifyWindowCandidateForBind(
          {
            hwnd: status.hwnd,
            title: status.title,
            executablePath: status.executablePath,
            processName: status.processName,
          },
          overrides,
        )
        if (statusDenial) {
          return errorResult(statusDenial.text, statusDenial.errorKind)
        }
        let text = `Bound to: hwnd=${status.hwnd}`
        if (status.title) text += ` "${status.title}"`
        if (status.pid) text += ` pid=${status.pid}`
        if (status.rect)
          text += ` rect=(${status.rect.x},${status.rect.y} ${status.rect.width}x${status.rect.height})`
        return okText(text)
      }
      case 'bind': {
        if (!adapter.executor.bindToWindow) {
          return errorResult(
            'bind_window is only available on Windows.',
            'feature_unavailable',
          )
        }
        const title = typeof args.title === 'string' ? args.title : undefined
        const hwnd = typeof args.hwnd === 'string' ? args.hwnd : undefined
        const pid = typeof args.pid === 'number' ? args.pid : undefined
        if (!title && !hwnd && !pid) {
          return errorResult(
            'Specify at least one of: title, hwnd, or pid.',
            'bad_args',
          )
        }
        if (adapter.executor.listVisibleWindows) {
          const visible = await adapter.executor.listVisibleWindows()
          const candidate = hwnd
            ? visible.find(w => w.hwnd === hwnd)
            : title
              ? visible.find(w =>
                  w.title.toLowerCase().includes(title.toLowerCase()),
                )
              : visible.find(w => w.pid === pid)
          if (!candidate) {
            return errorResult(
              `No window found matching: ${[title && `title="${title}"`, hwnd && `hwnd=${hwnd}`, pid && `pid=${pid}`].filter(Boolean).join(', ')}. Use bind_window(action='list') to see available windows.`,
              'element_not_found',
            )
          }
          const denial = verifyWindowCandidateForBind(
            {
              hwnd: candidate.hwnd,
              title: candidate.title,
              executablePath: candidate.executablePath,
              processName: candidate.processName,
            },
            overrides,
          )
          if (denial) return errorResult(denial.text, denial.errorKind)
        } else {
          const preDenial = verifyWindowCandidateForBind(
            { hwnd, title },
            overrides,
          )
          if (preDenial) return errorResult(preDenial.text, preDenial.errorKind)
        }
        const prevStatus = await adapter.executor.getBindingStatus?.()
        const prevHwnd = prevStatus?.bound ? prevStatus.hwnd : undefined
        if (prevHwnd) {
          await releaseTrackedVirtualKeys(adapter, prevHwnd)
        }
        const result = await adapter.executor.bindToWindow({ hwnd, title, pid })
        if (!result) {
          return errorResult(
            `No window found matching: ${[title && `title="${title}"`, hwnd && `hwnd=${hwnd}`, pid && `pid=${pid}`].filter(Boolean).join(', ')}. Use bind_window(action='list') to see available windows.`,
            'element_not_found',
          )
        }
        const postDenial = verifyWindowCandidateForBind(
          {
            hwnd: result.hwnd,
            title: result.title,
            executablePath: result.executablePath,
            processName: result.processName,
          },
          overrides,
        )
        if (postDenial) {
          await adapter.executor.unbindFromWindow?.()
          return errorResult(postDenial.text, postDenial.errorKind)
        }
        return okText(
          `Bound to window: hwnd=${result.hwnd} pid=${result.pid} "${result.title}". All subsequent screenshot/click/type operations target this window.`,
        )
      }
      case 'unbind': {
        if (!adapter.executor.unbindFromWindow) {
          return errorResult(
            'bind_window is only available on Windows.',
            'feature_unavailable',
          )
        }
        await releaseTrackedVirtualKeys(adapter)
        await adapter.executor.unbindFromWindow()
        return okText(
          'Window binding released. Operations now target the full screen.',
        )
      }
      default:
        return errorResult(
          `Unknown bind_window action "${action}". Valid: list, bind, unbind, status.`,
          'bad_args',
        )
    }
  }

  async function handleClickElement(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.clickElement) {
      return errorResult(
        'click_element is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const name = typeof args.name === 'string' ? args.name : undefined
    const role = typeof args.role === 'string' ? args.role : undefined
    const automationId =
      typeof args.automationId === 'string' ? args.automationId : undefined
    if (!name && !role && !automationId) {
      return errorResult(
        'At least one of name, role, or automationId is required.',
        'bad_args',
      )
    }
    const boundDenial = await verifyBoundWindowGate(adapter, overrides, 'mouse')
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'mouse',
    )
    if (gate) return gate

    const ok = await adapter.executor.clickElement({ name, role, automationId })
    if (!ok) {
      return errorResult(
        `Element not found: ${[name && `name="${name}"`, role && `role=${role}`, automationId && `id=${automationId}`].filter(Boolean).join(', ')}. Take a screenshot to see current GUI elements.`,
        'element_not_found',
      )
    }
    return okText(
      `Clicked element: ${[name && `"${name}"`, role, automationId].filter(Boolean).join(' ')}`,
    )
  }

  async function handleTypeIntoElement(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    if (!adapter.executor.typeIntoElement) {
      return errorResult(
        'type_into_element is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }
    const text = requireString(args, 'text')
    if (text instanceof Error) return errorResult(text.message, 'bad_args')
    const name = typeof args.name === 'string' ? args.name : undefined
    const role = typeof args.role === 'string' ? args.role : undefined
    const automationId =
      typeof args.automationId === 'string' ? args.automationId : undefined

    const boundDenial = await verifyBoundWindowGate(
      adapter,
      overrides,
      'keyboard',
    )
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      'keyboard',
    )
    if (gate) return gate

    const ok = await adapter.executor.typeIntoElement(
      { name, role, automationId },
      text,
    )
    if (!ok) {
      return errorResult(
        `Could not type into element: ${[name && `name="${name}"`, role && `role=${role}`, automationId && `id=${automationId}`].filter(Boolean).join(', ')}. The element was not found or doesn't support text input.`,
        'element_not_found',
      )
    }
    return okText(
      `Typed ${text.length} chars into: ${[name && `"${name}"`, role, automationId].filter(Boolean).join(' ')}`,
    )
  }

  async function handleWindowManagement(
    adapter: ComputerUseHostAdapter,
    args: Record<string, unknown>,
    overrides: ComputerUseOverrides,
    subGates: CuSubGates,
  ): Promise<TResult> {
    const action = requireString(args, 'action')
    if (action instanceof Error) return errorResult(action.message, 'bad_args')

    const VALID_ACTIONS = new Set([
      'minimize',
      'maximize',
      'restore',
      'close',
      'focus',
      'move_offscreen',
      'move_resize',
      'get_rect',
    ])
    if (!VALID_ACTIONS.has(action)) {
      return errorResult(
        `Unknown window_management action "${action}". Valid: ${[...VALID_ACTIONS].join(', ')}`,
        'bad_args',
      )
    }

    if (!adapter.executor.manageWindow) {
      return errorResult(
        'window_management is only available on Windows with a bound window.',
        'feature_unavailable',
      )
    }

    const actionKind: Win32GateActionKind =
      action === 'get_rect'
        ? 'mouse_position'
        : action === 'close'
          ? 'mouse_full'
          : 'mouse'
    const boundDenial = await verifyBoundWindowGate(
      adapter,
      overrides,
      actionKind,
    )
    if (boundDenial) return errorResult(boundDenial.text, boundDenial.errorKind)

    const gate = await runInputActionGates(
      adapter,
      overrides,
      subGates,
      actionKind,
    )
    if (gate) return gate

    if (action === 'get_rect') {
      if (!adapter.executor.getWindowRect) {
        return errorResult(
          'getWindowRect not available.',
          'feature_unavailable',
        )
      }
      const rect = await adapter.executor.getWindowRect()
      if (!rect) {
        return errorResult(
          'No window is currently bound. Call open_application first.',
          'bad_args',
        )
      }
      return okText(
        `Window rect: x=${rect.x}, y=${rect.y}, width=${rect.width}, height=${rect.height}`,
      )
    }

    if (action === 'move_resize') {
      const x =
        typeof args.x === 'number' && Number.isFinite(args.x)
          ? args.x
          : undefined
      const y =
        typeof args.y === 'number' && Number.isFinite(args.y)
          ? args.y
          : undefined
      if (x === undefined || y === undefined) {
        return errorResult(
          'move_resize requires finite x and y parameters.',
          'bad_args',
        )
      }
      const width =
        typeof args.width === 'number' && Number.isFinite(args.width)
          ? args.width
          : undefined
      const height =
        typeof args.height === 'number' && Number.isFinite(args.height)
          ? args.height
          : undefined
      const ok = await adapter.executor.manageWindow(action, {
        x,
        y,
        width,
        height,
      })
      if (!ok) {
        return errorResult(
          'No window is currently bound. Call open_application first.',
          'bad_args',
        )
      }
      return okText(
        width && height
          ? `Moved window to (${x}, ${y}) and resized to ${width}×${height}.`
          : `Moved window to (${x}, ${y}).`,
      )
    }

    const ok = await adapter.executor.manageWindow(action)
    if (!ok) {
      return errorResult(
        'No window is currently bound. Call open_application first.',
        'bad_args',
      )
    }

    const descriptions: Record<string, string> = {
      minimize: 'Window minimized (ShowWindow SW_MINIMIZE).',
      maximize: 'Window maximized (ShowWindow SW_MAXIMIZE).',
      restore: 'Window restored (ShowWindow SW_RESTORE).',
      close:
        'Window closed (SendMessage WM_CLOSE). The window binding has been released.',
      focus: 'Window brought to front (SetForegroundWindow).',
      move_offscreen:
        'Window moved offscreen (-32000,-32000). Still usable via SendMessage/PrintWindow.',
    }

    return okText(descriptions[action] ?? `Action "${action}" completed.`)
  }

  return {
    handleVirtualMouse,
    handleVirtualKeyboard,
    handleStatusIndicator,
    handleMouseWheel,
    handleActivateWindow,
    handlePromptRespond,
    handleOpenTerminal,
    handleBindWindow,
    handleClickElement,
    handleTypeIntoElement,
    handleWindowManagement,
  }
}
