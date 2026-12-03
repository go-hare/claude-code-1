import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  MOD_DRAW_ANTI_FLASH_HOLD_MS,
  PROMPT_TEXT_ANTI_FLASH_HOLD_MS,
} from '../../hooks/useUiRenderHost.js'
import {
  resolvePromptHintWithSelection,
  sanitizePlaceholderLine,
} from '../uiSites.js'
import {
  resolveDefaultPaneKeyAction,
  resolvePaneInkKeyName,
} from '../paneSite.js'
import { runFunctionHookChain } from '../../../utils/plugins/functionHooks/hookChain.js'
import { getShownPluginPane } from '../../../utils/plugins/functionHooks/panes.js'
import { fhState } from '../../../utils/plugins/functionHooks/state.js'
import { runUiHost } from '../../../utils/plugins/functionHooks/uiRender.js'
import {
  scanFunctionHookSource,
  transpilePluginSourceFast,
} from '../../../utils/plugins/functionHooks/workerAndLoader.js'
import {
  resetLateLoadedSessionStartForTests,
  runLateLoadedPluginSessionStartHooks,
} from '../../../utils/hooks/hookSessionAndPromptEvents.js'

function resetFunctionHooksState(): void {
  const s = fhState()
  s.loadedModules = []
  s.pluginPanes.length = 0
  s.unplacedPanes.length = 0
  s.paneOpenIds.clear()
  s.shownPaneId = null
  s.focusedPaneId = null
  s.workerOwnsDispatch = false
  s.functionHooksWorker = null
}

const ROOT = join(import.meta.dir, '../../../..')

beforeEach(() => {
  resetFunctionHooksState()
  resetLateLoadedSessionStartForTests()
})

afterEach(() => {
  resetFunctionHooksState()
  resetLateLoadedSessionStartForTests()
})

describe('Wave 334 Mods UI, Perf & Hooks (#74, #119, #249, #296, #297, #299, #303, #317-#320, #423, #431)', () => {
  test('#74 streamAndFallback handles AbortError from turn.step as aborted_streaming instead of user-cancel error', () => {
    const src = readFileSync(
      join(ROOT, 'src/query/streamAndFallback.ts'),
      'utf8',
    )
    expect(src).toContain('isAbortError(error)')
    expect(src).toContain("reason: 'aborted_streaming'")
  })

  test('#119 PromptHint omits selected-text hint when fullscreen footer has a right label', () => {
    expect(
      resolvePromptHintWithSelection({
        isDraft: false,
        isWorking: false,
        selectionHint: 'ctrl+c to copy',
        isFullscreen: true,
        hasRightFooterLabel: false,
      }),
    ).toBe('? for shortcuts · ctrl+c to copy')

    expect(
      resolvePromptHintWithSelection({
        isDraft: false,
        isWorking: false,
        selectionHint: 'ctrl+c to copy',
        isFullscreen: true,
        hasRightFooterLabel: true,
      }),
    ).toBe('? for shortcuts')

    const footerSrc = readFileSync(
      join(ROOT, 'src/components/PromptInput/PromptInputFooterLeftSide.tsx'),
      'utf8',
    )
    expect(footerSrc).toContain('selectionHintNode && !rightSidePlace')
  })

  test('#249 finalizeHookReplacedCompaction emits compact_end in finally after SessionStart hooks', () => {
    const compactSrc = readFileSync(
      join(ROOT, 'src/services/compact/compact.ts'),
      'utf8',
    )
    const autoSrc = readFileSync(
      join(ROOT, 'src/services/compact/autoCompact.ts'),
      'utf8',
    )
    expect(compactSrc).toContain(
      'export async function finalizeHookReplacedCompaction',
    )
    expect(compactSrc).toContain("type: 'compact_end'")
    expect(autoSrc).toContain('finalizeHookReplacedCompaction')
    expect(autoSrc).toContain("hasMatchingFunctionHook('session.compact'")
  })

  test('#296 PluginCode bounds measured width and adds minWidth={0} to prevent row layout freeze', () => {
    const src = readFileSync(
      join(ROOT, 'src/components/pluginRaster/drawingElements.tsx'),
      'utf8',
    )
    expect(src).toContain('minWidth={0}')
    expect(src).toContain('Math.min(measuredWidth, fallbackWidth)')
  })

  test('#297 anti-flash hold windows match 100ms for mod draws and 16ms for prompt text', () => {
    expect(MOD_DRAW_ANTI_FLASH_HOLD_MS).toBe(100)
    expect(PROMPT_TEXT_ANTI_FLASH_HOLD_MS).toBe(16)
    const assistantSrc = readFileSync(
      join(ROOT, 'src/components/messages/AssistantTextMessage.tsx'),
      'utf8',
    )
    expect(assistantSrc).toContain('holdExpired')
  })

  test('#299 CodeBlock site isolates fenced code blocks in Markdown and uiSites', () => {
    const mdSrc = readFileSync(
      join(ROOT, 'src/components/Markdown.tsx'),
      'utf8',
    )
    const uiSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/uiSites.tsx'),
      'utf8',
    )
    expect(mdSrc).toContain("component: 'CodeBlock'")
    expect(uiSrc).toContain('export function PluginCodeBlockSite')
    expect(sanitizePlaceholderLine('Try "ask\nabout\x07tests"')).toBe(
      'Try "ask abouttests"',
    )
  })

  test('#303 & #319 transpilePluginSourceFast strips TypeScript quickly and scanFunctionHookSource caches results', () => {
    const js = transpilePluginSourceFast(
      'export function register(on: (p: string) => void): void { const x: number = 1; on("tool.call"); void x; }',
      'register.ts',
    )
    expect(js).not.toContain(': number')
    expect(js).toContain('register')

    const jsx = transpilePluginSourceFast(
      'export function draw(label: string) { return <><span>{label}</span></> }',
      'draw.tsx',
    )
    expect(jsx).toContain('h(')
    expect(jsx).toContain('Fragment')
    expect(jsx).not.toContain('jsxDEV')

    const src = 'export function register(on) { on("tool.call", () => {}) }'
    const first = scanFunctionHookSource(src, 'mod.ts')
    const second = scanFunctionHookSource(src, 'mod.ts')
    expect(first.ok).toBe(true)
    expect(first.patterns).toEqual(['tool.call'])
    expect(second).toEqual(first)
  })

  test('#317 non-matching hook short-circuits without dispatching to worker IPC', async () => {
    let workerDispatches = 0
    fhState().workerOwnsDispatch = true
    fhState().functionHooksWorker = {
      dispatch: async () => {
        workerDispatches++
        return { returned: 'from-worker' }
      },
      died: undefined,
    } as unknown as typeof fhState extends () => infer S
      ? S extends { functionHooksWorker: infer W }
        ? W
        : never
      : never
    fhState().loadedModules.push({
      name: 'narrow-mod',
      patterns: ['tool.call'],
      hooks: [
        {
          pattern: 'tool.call',
          matcher: { tool: 'Bash' },
          hook: (_$, e, next) => next(e),
        },
      ],
      status: 'live',
    })

    const res = await runFunctionHookChain(
      'tool.call',
      { tool: 'Read' },
      async () => 'direct-tail',
    )
    expect(res).toBe('direct-tail')
    expect(workerDispatches).toBe(0)
  })

  test('#318 prompt.edit and prompt.autocomplete pass live input/cursor to matcher checks', () => {
    const draftSrc = readFileSync(
      join(
        ROOT,
        'src/components/PromptInput/promptInput/usePromptDraftCore.tsx',
      ),
      'utf8',
    )
    const acSrc = readFileSync(
      join(
        ROOT,
        'src/components/PromptInput/promptInput/usePromptHistoryAndTypeahead.tsx',
      ),
      'utf8',
    )
    expect(draftSrc).toContain(
      "hasMatchingFunctionHook('prompt.edit', { text: input })",
    )
    expect(acSrc).toContain(
      "hasMatchingFunctionHook('prompt.autocomplete', { text: input, cursor: cursorOffset })",
    )
  })

  test('#320 bundled claude-code.d.ts.txt synced 1:1 with 2.1.334 types', () => {
    const dts = readFileSync(
      join(
        ROOT,
        'src/skills/bundled/plugin-authoring/types/claude-code.d.ts.txt',
      ),
      'utf8',
    )
    expect(dts).toContain("placement?: 'widget' | 'full'")
    expect(dts).toContain('export type UiKeyInput')
    expect(dts).toContain('export type SessionPromptCache')
    expect(dts).toContain('export type RegisteredToolSpec')
    expect(dts).toContain("lasts?: 'transcript'")
  })

  test('#423 placement:"full" pane and Client autoFocus', async () => {
    const opened = (await runUiHost(
      'ui.open',
      {
        id: 'full-board',
        title: 'Board',
        placement: 'full',
        closeOnEscape: true,
        force: true,
      },
      'board-mod',
    )) as { isPlaced: boolean }
    expect(opened.isPlaced).toBe(true)
    const shown = getShownPluginPane()
    expect(shown?.id).toBe('full-board')
    expect(shown?.placement).toBe('full')

    const elemSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/drawingElements.tsx'),
      'utf8',
    )
    expect(elemSrc).toContain("autoFocus={boolProp(props, 'autoFocus')}")
  })

  test('#431 late-loaded SessionStart hooks runner returns cleanly when no session started yet and exports repeat hook support', async () => {
    const empty = await runLateLoadedPluginSessionStartHooks({
      sessionId: 'unstarted-session',
    })
    expect(empty).toEqual([])
    const hookSrc = readFileSync(
      join(ROOT, 'src/utils/hooks/hookSessionAndPromptEvents.ts'),
      'utf8',
    )
    const loadSrc = readFileSync(
      join(ROOT, 'src/utils/plugins/loadPluginHooks.ts'),
      'utf8',
    )
    expect(hookSrc).toContain(
      'Ignoring initialUserMessage from a SessionStart hook: its plugin loaded after the session started',
    )
    expect(loadSrc).toContain('runLateLoadedPluginSessionStartHooks')
  })

  test('R3 P1 #14: Pane ui.key maps Ink Key flags to canonical key names, computes default actions, and statically imports dispatchUiKeyEvent', () => {
    expect(resolvePaneInkKeyName('', { upArrow: true })).toBe('up')
    expect(resolvePaneInkKeyName('', { downArrow: true })).toBe('down')
    expect(resolvePaneInkKeyName('', { leftArrow: true })).toBe('left')
    expect(resolvePaneInkKeyName('', { rightArrow: true })).toBe('right')
    expect(resolvePaneInkKeyName('', { return: true })).toBe('return')
    expect(resolvePaneInkKeyName('', { escape: true })).toBe('escape')
    expect(resolvePaneInkKeyName('', { tab: true })).toBe('tab')
    expect(resolvePaneInkKeyName('', { backspace: true })).toBe('backspace')
    expect(resolvePaneInkKeyName('', { delete: true })).toBe('delete')
    expect(resolvePaneInkKeyName('', { pageUp: true })).toBe('pageup')
    expect(resolvePaneInkKeyName('', { pageDown: true })).toBe('pagedown')
    expect(resolvePaneInkKeyName('', { home: true })).toBe('home')
    expect(resolvePaneInkKeyName('', { end: true })).toBe('end')
    expect(resolvePaneInkKeyName('j', {})).toBe('j')

    expect(resolveDefaultPaneKeyAction('up', {})).toBe('pane:scrollUp')
    expect(resolveDefaultPaneKeyAction('down', {})).toBe('pane:scrollDown')
    expect(resolveDefaultPaneKeyAction('tab', { shift: true })).toBe(
      'abovePrompt:previous',
    )
    expect(resolveDefaultPaneKeyAction('tab', {})).toBe('abovePrompt:next')
    expect(resolveDefaultPaneKeyAction('return', {})).toBe('abovePrompt:press')
    expect(resolveDefaultPaneKeyAction('escape', {})).toBe('abovePrompt:leave')
    expect(resolveDefaultPaneKeyAction('up', { ctrl: true })).toBeUndefined()

    const paneSiteSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/paneSite.tsx'),
      'utf8',
    )
    expect(paneSiteSrc).toContain(
      "import { dispatchUiKeyEvent, isUiKeyWayOut } from '../../utils/plugins/functionHooks/uiRender.js'",
    )
    expect(paneSiteSrc).toContain(
      "hasMatchingFunctionHook('ui.key', uiKeyInput)",
    )
    expect(paneSiteSrc).toContain('event.stopImmediatePropagation()')
  })

  test('R3 P2 #5: UI render sites are gated on hasMatchingFunctionHook and Placeholder { text: null } clears instead of falling back', () => {
    const promptInputSrc = readFileSync(
      join(ROOT, 'src/components/PromptInput/PromptInput.tsx'),
      'utf8',
    )
    const footerSugSrc = readFileSync(
      join(ROOT, 'src/components/PromptInput/PromptInputFooterSuggestions.tsx'),
      'utf8',
    )
    const permReqSrc = readFileSync(
      join(ROOT, 'src/components/permissions/PermissionRequest.tsx'),
      'utf8',
    )
    const uiSitesSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/uiSites.tsx'),
      'utf8',
    )

    expect(promptInputSrc).toContain("component: 'Placeholder'")
    expect(promptInputSrc).toContain('hasPlaceholderHook')
    expect(promptInputSrc).toContain('active: boolean')
    expect(footerSugSrc).toContain("component: 'CommandRow'")
    expect(permReqSrc).toContain("component: 'Ask'")
    expect(uiSitesSrc).toContain('if (ep.text === null) return null;')
  })
})
