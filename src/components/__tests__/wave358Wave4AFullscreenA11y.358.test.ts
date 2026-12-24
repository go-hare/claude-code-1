/**
 * Wave 4A (2.1.347–2.1.354) UI, permissions, contrast & VoiceOver a11y tests.
 * Covers:
 *   #23/#150 Transcript image thumbnails (iTerm2 3.7.9+, Ghostty, kitty; click to enlarge; env/3P/tmux gates)
 *   #116     Sandbox permission prompts clickable choices in fullscreen mode
 *   #489     Theme contrast parity between src/utils/theme.ts and @ant/ink
 *   #571     Expanded hit targets on scrollbars, panel close buttons, and slider arrows
 *   #572     Screen reader headings & quotes, `/` & `@` suggestion counts, macOS Terminal finished reply readout
 *   #430     Note field on permission prompts in screen reader mode (select option, then press Tab)
 *   #226     VoiceOver permission mode announcements in macOS Terminal (Shift+Tab, plan approval, all edits)
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { marked } from 'marked'
import {
  clearScreenReaderAnnouncements,
  drainScreenReaderAnnouncements,
  takeScreenReaderAnnouncementHoldMs,
} from '../../../packages/@ant/ink/src/core/screenReaderAnnounce.js'
import { getTheme as getInkTheme } from '../../../packages/@ant/ink/src/theme/theme-types.js'
import { resolveScreenReaderTabNoteTarget } from '../CustomSelect/select.js'
import { resolveUserImageThumbnailProtocol } from '../messages/UserImageMessage.js'
import { formatTypeaheadSuggestionCountAnnouncement } from '../../hooks/useTypeahead.js'
import { formatToken } from '../../utils/markdown.js'
import {
  announceFinishedReplyForVoiceOver,
  announcePermissionModeChange,
  extractFinishedAssistantReplyText,
  formatPermissionModeAnnouncement,
  isMacOsTerminalEnv,
} from '../../utils/screenReaderAnnouncements.js'
import { getTheme as getSrcTheme } from '../../utils/theme.js'

const SRC_ROOT = join(import.meta.dir, '../..')

afterEach(() => {
  clearScreenReaderAnnouncements()
})

describe('Wave 4A UI: #23 & #150 UserImageMessage fullscreen thumbnails', () => {
  test('resolveUserImageThumbnailProtocol honors Ghostty, kitty, iTerm2 3.7.9+, tmux, 3P, and CLAUDE_CODE_IMAGE_THUMBNAILS=0', () => {
    expect(
      resolveUserImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBe('kitty')

    expect(
      resolveUserImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'iTerm2 3.7.9',
        isTmux: false,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBe('iterm')

    expect(
      resolveUserImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'iTerm2 3.7.9',
        isTmux: true,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBeNull()

    expect(
      resolveUserImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: false,
        xtversion: 'kitty(0.35.0)',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBeNull()

    expect(
      resolveUserImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: { CLAUDE_CODE_IMAGE_THUMBNAILS: '0' },
      }),
    ).toBeNull()
  })

  test('UserImageMessage wires click-to-enlarge toggle on thumbnail placeholder box', () => {
    const src = readFileSync(
      join(SRC_ROOT, 'components/messages/UserImageMessage.tsx'),
      'utf8',
    )
    expect(src).toContain('resolveUserImageThumbnailProtocol')
    expect(src).toContain('setEnlarged(prev => !prev)')
    expect(src).toContain('click to enlarge')
  })
})

describe('Wave 4A UI: #116 SandboxPermissionRequest clickable choices in fullscreen', () => {
  test('SandboxPermissionRequest exposes full-width clickable Select with hover tint and stable options', () => {
    const src = readFileSync(
      join(SRC_ROOT, 'components/permissions/SandboxPermissionRequest.tsx'),
      'utf8',
    )
    expect(src).toContain('hoverStyle="tint"')
    expect(src).toContain('declineValue="no"')
    expect(src).toContain('stopsAtLastRow')
    expect(src).toContain('React.useMemo')
    expect(src).toContain('width="100%"')
  })
})

describe('Wave 4A UI: #489 Theme contrast parity', () => {
  test('src/utils/theme.ts stays in sync with @ant/ink high-contrast tokens', () => {
    for (const name of [
      'light',
      'light-daltonized',
      'dark',
      'dark-daltonized',
    ] as const) {
      const srcTheme = getSrcTheme(name)
      const inkTheme = getInkTheme(name)
      expect(srcTheme.inactive).toBe(inkTheme.inactive)
      expect(srcTheme.inactiveShimmer).toBe(inkTheme.inactiveShimmer)
      expect(srcTheme.permission).toBe(inkTheme.permission)
      expect(srcTheme.warning).toBe(inkTheme.warning)
      expect(srcTheme.error).toBe(inkTheme.error)
      expect(srcTheme.success).toBe(inkTheme.success)
    }
  })
})

describe('Wave 4A UI: #571 expanded hit targets on scrollbars, close buttons, and slider arrows', () => {
  test('scrollbars, panel close buttons, and effort slider arrows carry expanded hitSlop', () => {
    const selectSrc = readFileSync(
      join(SRC_ROOT, 'components/CustomSelect/select.tsx'),
      'utf8',
    )
    const diffPanelSrc = readFileSync(
      join(SRC_ROOT, 'components/diff/ReplDiffPanel.tsx'),
      'utf8',
    )
    const pluginChromeSrc = readFileSync(
      join(SRC_ROOT, 'components/pluginRaster/chromeComponents.tsx'),
      'utf8',
    )
    const modelPickerSrc = readFileSync(
      join(SRC_ROOT, 'components/ModelPicker.tsx'),
      'utf8',
    )
    const effortPanelSrc = readFileSync(
      join(SRC_ROOT, 'components/EffortPanel/EffortPanel.tsx'),
      'utf8',
    )

    expect(selectSrc).toContain('hitSlop={{ left: 1, right: 1 }}')
    expect(diffPanelSrc).toContain('hitSlop={{ left: 1, right: 1, bottom: 1 }}')
    expect(pluginChromeSrc).toContain(
      'hitSlop={{ left: 1, right: 1, bottom: 1 }}',
    )
    expect(modelPickerSrc).toContain('hitSlop={{ left: 1, right: 1 }}')
    expect(modelPickerSrc).toContain(
      "onDecrease={() => handleCycleEffort('left')}",
    )
    expect(effortPanelSrc).toContain('hitSlop={{ left: 1, right: 1 }}')
    expect(effortPanelSrc).toContain('hitSlop={{ top: 1, bottom: 1 }}')
  })
})

describe('Wave 4A A11y: #572 headings, quotes, `/` & `@` counts, and macOS Terminal finished reply readout', () => {
  test('headings and quotes announce what they are in screen reader mode', () => {
    const headingTokens = marked.lexer('# Title\n\n## Details\n')
    const srH1 = formatToken(headingTokens[0]!, 'dark', 0, null, null, null, {
      screenReader: true,
    })
    const srH2 = formatToken(headingTokens[1]!, 'dark', 0, null, null, null, {
      screenReader: true,
    })
    expect(srH1.trim()).toBe('Heading 1: Title')
    expect(srH2.trim()).toBe('Heading 2: Details')

    const normalH1 = formatToken(
      headingTokens[0]!,
      'dark',
      0,
      null,
      null,
      null,
      { screenReader: false },
    )
    expect(normalH1).not.toContain('Heading 1:')

    const quoteTokens = marked.lexer('> Important note\n')
    const srQuote = formatToken(quoteTokens[0]!, 'dark', 0, null, null, null, {
      screenReader: true,
    })
    expect(srQuote.trim()).toBe('Quote: Important note')

    const mdSrc = readFileSync(
      join(SRC_ROOT, 'components/Markdown.tsx'),
      'utf8',
    )
    expect(mdSrc).toContain('screenReader: isScreenReader')
    expect(mdSrc).toContain('`Quote: ${body}`')
  })

  test('`/` and `@` typeahead suggestions announce how many suggestions are available', () => {
    expect(formatTypeaheadSuggestionCountAnnouncement(1, 'command')).toBe(
      '1 suggestion',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(5, 'command')).toBe(
      '5 suggestions',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(0, 'command')).toBe(
      'No suggestions',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(3, 'file')).toBe(
      '3 suggestions',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(1, 'directory')).toBe(
      '1 suggestion',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(2, 'agent')).toBe(
      '2 suggestions',
    )
    expect(formatTypeaheadSuggestionCountAnnouncement(2, 'none')).toBeNull()
  })

  test('VoiceOver in macOS Terminal queues a held announcement when an assistant reply finishes', () => {
    expect(isMacOsTerminalEnv({ TERM_PROGRAM: 'Apple_Terminal' })).toBe(true)
    expect(isMacOsTerminalEnv({ TERM_PROGRAM: 'ghostty' })).toBe(false)

    const turnMessages = [
      { type: 'user', message: { content: 'hi' } },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'internal' },
            { type: 'text', text: 'Done refactoring.' },
          ],
        },
      },
    ]
    expect(extractFinishedAssistantReplyText(turnMessages)).toBe(
      'Done refactoring.',
    )

    // Non-Apple_Terminal skips duplicate reply announcement
    expect(
      announceFinishedReplyForVoiceOver(turnMessages, {
        isScreenReader: true,
        env: { TERM_PROGRAM: 'iTerm.app' },
      }),
    ).toBeNull()
    expect(drainScreenReaderAnnouncements()).toEqual([])

    // Apple_Terminal + screen reader announces with hold
    const spoken = announceFinishedReplyForVoiceOver(turnMessages, {
      isScreenReader: true,
      env: { TERM_PROGRAM: 'Apple_Terminal' },
    })
    expect(spoken).toBe('Done refactoring.')
    expect(drainScreenReaderAnnouncements()).toEqual(['Done refactoring.'])
    expect(takeScreenReaderAnnouncementHoldMs({})).toBeGreaterThan(0)
  })
})

describe('Wave 4A A11y: #430 permission prompt note field in screen reader mode', () => {
  test('resolveScreenReaderTabNoteTarget selects option by typed digit or focus for Tab note entry', () => {
    const options = [
      { label: 'Yes', value: 'yes' },
      { label: 'Yes, allow for session', value: 'yes-session' },
      { label: 'No', value: 'no' },
    ]
    // Typed "1" selects Yes; typed "3" selects No
    expect(
      resolveScreenReaderTabNoteTarget(options, '1', 'yes-session')?.value,
    ).toBe('yes')
    expect(resolveScreenReaderTabNoteTarget(options, '3', 'yes')?.value).toBe(
      'no',
    )
    // Empty typed falls back to focused option
    expect(resolveScreenReaderTabNoteTarget(options, '', 'no')?.value).toBe(
      'no',
    )
    // Headings are skipped in 1-based numbering
    const withHeading = [
      { label: 'Choices', value: 'h', heading: true },
      ...options,
    ]
    expect(
      resolveScreenReaderTabNoteTarget(withHeading, '1', undefined)?.value,
    ).toBe('yes')

    const selectSrc = readFileSync(
      join(SRC_ROOT, 'components/CustomSelect/select.tsx'),
      'utf8',
    )
    expect(selectSrc).toContain(
      "event.key === 'tab' && !event.shift && onInputModeToggle",
    )
    expect(selectSrc).toContain(
      'select an option, then press Tab to add a note',
    )
  })
})

describe('Wave 4A A11y: #226 VoiceOver permission mode announcements in macOS Terminal', () => {
  test('announces permission mode transitions with hold when screen reader mode is active', () => {
    expect(formatPermissionModeAnnouncement('acceptEdits')).toBe(
      'Permission mode: Accept edits',
    )
    expect(formatPermissionModeAnnouncement('plan')).toBe(
      'Permission mode: Plan',
    )
    expect(formatPermissionModeAnnouncement('bypassPermissions')).toBe(
      'Permission mode: Bypass Permissions',
    )

    // No-op when screen reader mode is off or mode did not change
    expect(
      announcePermissionModeChange('default', 'acceptEdits', {
        isScreenReader: false,
      }),
    ).toBeNull()
    expect(
      announcePermissionModeChange('plan', 'plan', { isScreenReader: true }),
    ).toBeNull()
    expect(drainScreenReaderAnnouncements()).toEqual([])

    // Announces with hold on transition
    const msg = announcePermissionModeChange('plan', 'acceptEdits', {
      isScreenReader: true,
    })
    expect(msg).toBe('Permission mode: Accept edits')
    expect(drainScreenReaderAnnouncements()).toEqual([
      'Permission mode: Accept edits',
    ])
    expect(takeScreenReaderAnnouncementHoldMs({})).toBeGreaterThan(0)
  })

  test('Shift+Tab, plan approval, all-edits approval, and Ink Apple_Terminal rewrite are all wired', () => {
    const keybindingsSrc = readFileSync(
      join(
        SRC_ROOT,
        'components/PromptInput/promptInput/usePromptActionsAndKeybindings.tsx',
      ),
      'utf8',
    )
    const exitPlanSrc = readFileSync(
      join(
        SRC_ROOT,
        'components/permissions/ExitPlanModePermissionRequest/ExitPlanModePermissionRequest.tsx',
      ),
      'utf8',
    )
    const filePermSrc = readFileSync(
      join(
        SRC_ROOT,
        'components/permissions/FilePermissionDialog/useFilePermissionDialog.ts',
      ),
      'utf8',
    )
    const inkSrc = readFileSync(
      join(SRC_ROOT, '../packages/@ant/ink/src/core/ink.tsx'),
      'utf8',
    )

    expect(keybindingsSrc).toContain(
      'announcePermissionModeChange(toolPermissionContext.mode, nextMode)',
    )
    expect(exitPlanSrc).toContain("announcePermissionModeChange('plan', mode)")
    expect(exitPlanSrc).toContain(
      "announcePermissionModeChange('plan', keepContextMode)",
    )
    expect(exitPlanSrc).toContain(
      "announcePermissionModeChange('plan', standardMode)",
    )
    expect(filePermSrc).toContain(
      "announcePermissionModeChange(toolPermissionContext.mode, 'acceptEdits')",
    )
    expect(inkSrc).toContain("process.env.TERM_PROGRAM === 'Apple_Terminal'")
  })
})
