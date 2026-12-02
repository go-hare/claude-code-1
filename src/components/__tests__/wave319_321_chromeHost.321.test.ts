import { describe, expect, test } from 'bun:test'
import {
  BROWSER_TOOL_VERBS,
  isClaudeInChromeToolName,
} from '../../dialog/permissionBrowser.js'
import {
  isChromeMcpReadOnlyTool,
  isHostProvidedBrowserMcpToolName,
} from '../../utils/claudeInChrome/chromeMcpReadOnly.js'

describe('Wave 319-321 Group 3: Claude in Chrome Host Integration', () => {
  test('#1820: shortcuts_list and shortcuts_execute are absent from host read-only and verb tables', () => {
    expect(
      isChromeMcpReadOnlyTool('mcp__claude-in-chrome__shortcuts_list', {}),
    ).toBe(false)
    expect('shortcuts_execute' in BROWSER_TOOL_VERBS).toBe(false)
  })

  test('#1949: host-provided Chrome/Browser/Preview/remote-devices prefixes are recognized', () => {
    for (const fq of [
      'mcp__claude-in-chrome__read_page',
      'mcp__Claude_in_Chrome__read_page',
      'mcp__Claude_Browser__read_page',
      'mcp__Claude_Preview__read_page',
      'mcp__remote-devices__Claude_in_Chrome__read_page',
      'mcp__remote-devices__Claude_Browser__read_page',
    ]) {
      expect(isHostProvidedBrowserMcpToolName(fq)).toBe(true)
      expect(isClaudeInChromeToolName(fq)).toBe(true)
    }
    expect(isHostProvidedBrowserMcpToolName('mcp__slack__post_message')).toBe(
      false,
    )
  })
})
