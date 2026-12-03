import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'
import { readPromptInputSourceTree } from '../PromptInput/__tests__/readPromptInputSourceTree.js'

const LAYOUT = join(
  fileURLToPath(new URL('.', import.meta.url)),
  '../FullscreenLayout.tsx',
)
const REPL = join(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../screens/REPL.tsx',
)

describe('densable 2.1.289 tot Ne bottom chrome', () => {
  test('idle typing is half screen; history-search/elicitation take rows-VCe', async () => {
    const src = await Bun.file(LAYOUT).text()
    expect(src).toContain('Ne=Zot()||XMn()?te-VCe:Math.floor(te/2)')
    expect(src).toContain("HISTORY_SEARCH_OVERLAY = 'history-search'")
    expect(src).toContain('elicitation-url')
    expect(src).toContain('Math.floor(terminalRows / 2)')
    expect(src).toContain(
      'Math.max(1, terminalRows - FULLSCREEN_BOTTOM_CHROME_ROWS)',
    )
    expect(src).toContain(
      'maxHeight={isInlineFull ? rawTerminalRows : bottomMaxHeight}',
    )
    expect(src).toContain('maxHeight={promptMaxHeight}')
    expect(src).not.toContain(
      'maxHeight={abovePrompt != null ? promptMaxHeight : bottomMaxHeight}',
    )
    expect(src).toContain(
      'computeFullscreenPromptMaxHeight(bottomMaxHeight, abovePromptHeight, terminalRows)',
    )
    expect(src).toContain('AbovePromptLeftoverContext')
    expect(src).toContain('leftoverOf')
    expect(src).toContain('leftoverYe')
    expect(src).toContain('leftoverChromeReduce')
    expect(src).toContain('leftoverListVisibleCountIdle')
    expect(src).toContain('leftoverChromeLatch')
    expect(src).toContain('leftoverOverflowHint')
    expect(src).toContain('leftoverListVisibleCountModal')
    expect(src).toContain('leftoverInnerWindow')
    expect(src).toContain('LeftoverModalHostContext')
    expect(src).toContain('LeftoverChromeSubscribeContext')
    expect(src).toContain('ut.reduce(SR')
    expect(src).toContain('<AbovePromptLeftoverContext value={leftoverYe}>')
    expect(src).not.toContain('useOpenListRows')
    expect(src).not.toContain('Math.round(h)')
    expect(src).toContain('subscribeLayout')
    expect(src).not.toContain(
      'maxHeight={Math.max(1, terminalRows - FULLSCREEN_BOTTOM_CHROME_ROWS)}',
    )
  })

  test('PromptInput maxVisibleLines uses promptChromeBudget + multi-row status line budget', async () => {
    const src = readPromptInputSourceTree()
    expect(src).toContain('const PROMPT_FOOTER_LINES = 5')
    expect(src).toContain(
      'Math.max(3, (promptChromeBudget ?? Math.floor(rows / 2)) - (PROMPT_FOOTER_LINES + extraStatusLineRows))',
    )
    expect(src).not.toContain('MIN_INPUT_VIEWPORT_LINES')
  })

  test('spinner is gold bJ scrollable after flexGrow; panes/todos stay tot.abovePrompt vh', async () => {
    const src = await Bun.file(REPL).text()
    const scrollable = src.lastIndexOf('scrollable={')
    const above = src.lastIndexOf('abovePrompt={')
    const bottom = src.lastIndexOf('bottom={')
    const spinner = src.lastIndexOf('<SpinnerWithVerb')
    expect(scrollable).toBeGreaterThan(0)
    expect(above).toBeGreaterThan(scrollable)
    expect(bottom).toBeGreaterThan(above)
    expect(spinner).toBeGreaterThan(scrollable)
    expect(spinner).toBeLessThan(above)
    const scrollChunk = src.slice(scrollable, above)
    expect(scrollChunk).toContain('<Box flexGrow={1} />')
    expect(scrollChunk.indexOf('<Box flexGrow={1} />')).toBeLessThan(
      scrollChunk.indexOf('<SpinnerWithVerb'),
    )
    // Official 2.1.331 focused spinner isolation: uses focusedIsLoading so main spinner state does not leak onto viewed subagents
    expect(scrollChunk).toContain('focusedIsLoading && !showSpinner')
    expect(scrollChunk).toContain('LeftoverMhrRetryRow')
    expect(scrollChunk).not.toContain('!hasRunningTeammates &&')
    const overlaysSrc = readFileSync(
      join(
        fileURLToPath(new URL('.', import.meta.url)),
        '../../screens/repl/ReplBottomOverlays.tsx',
      ),
      'utf8',
    )
    expect(src.slice(above, bottom)).toContain('<ReplAbovePromptSurveys')
    const surveysStart = overlaysSrc.indexOf(
      'export function ReplAbovePromptSurveys',
    )
    const prePromptStart = overlaysSrc.indexOf(
      'export function ReplBottomPrePromptOverlays',
    )
    expect(surveysStart).toBeGreaterThan(-1)
    expect(prePromptStart).toBeGreaterThan(surveysStart)
    expect(overlaysSrc.slice(surveysStart, prePromptStart)).toContain(
      '<PluginAbovePromptSite',
    )
    expect(src.slice(above, bottom)).toContain('<TaskListV2')
    expect(src.slice(above, bottom)).toContain(
      '<DialogHost variant="bottom" suppressReason={dialogSuppressReason} />',
    )
    expect(src.slice(above, bottom)).not.toContain('variant="inline"')
    expect(src.slice(scrollable, above)).toContain('variant="inline"')
    expect(src.slice(scrollable, above)).toContain(
      'scrollRegion={isFullscreenEnvEnabled() ? scrollPin : undefined}',
    )
    expect(src.slice(scrollable, above)).not.toContain(
      '<DialogHost variant="bottom" suppressReason={dialogSuppressReason} />',
    )
    expect(src.slice(bottom)).not.toContain('<DialogHost')
    expect(src.slice(bottom)).not.toContain('<SpinnerWithVerb')
    expect(src.slice(bottom)).not.toContain('<BriefIdleStatus')
    expect(src.slice(bottom)).not.toContain('<PluginAbovePromptSite')
    expect(src.slice(bottom)).not.toContain('<TaskListV2')
  })
})
