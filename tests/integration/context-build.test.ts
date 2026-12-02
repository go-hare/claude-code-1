import { describe, expect, test } from 'bun:test'
import type { ToolUseContext } from '../../src/Tool'
import {
  getLargeMemoryFiles,
  isMemoryFilePath,
  type MemoryFileInfo,
  stripHtmlComments,
} from '../../src/utils/claudemd'
import { buildEffectiveSystemPrompt } from '../../src/utils/systemPrompt'

const emptyToolUseContext: Pick<ToolUseContext, 'options'> = {
  options: {} as ToolUseContext['options'],
}

// ─── CLAUDE.md Integration with System Prompt ─────────────────────────

describe('Context build: CLAUDE.md + system prompt integration', () => {
  test('buildEffectiveSystemPrompt passes through default prompt', () => {
    const result = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: emptyToolUseContext,
      customSystemPrompt: undefined,
      defaultSystemPrompt: ['You are Claude.'],
      appendSystemPrompt: undefined,
    })
    const joined = Array.from(result).join('')
    expect(joined).toBe('You are Claude.')
  })

  test('buildEffectiveSystemPrompt handles empty prompts', () => {
    const result = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: emptyToolUseContext,
      customSystemPrompt: undefined,
      defaultSystemPrompt: [],
      appendSystemPrompt: undefined,
    })
    const joined = Array.from(result).join('')
    expect(joined).toBe('')
  })

  test('buildEffectiveSystemPrompt with overrideSystemPrompt replaces everything', () => {
    const result = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: emptyToolUseContext,
      customSystemPrompt: undefined,
      defaultSystemPrompt: ['Default'],
      appendSystemPrompt: undefined,
      overrideSystemPrompt: 'Override',
    })
    const joined = Array.from(result).join('')
    expect(joined).toBe('Override')
  })

  test('buildEffectiveSystemPrompt with customSystemPrompt replaces default', () => {
    const result = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: emptyToolUseContext,
      customSystemPrompt: 'Custom',
      defaultSystemPrompt: ['Default'],
      appendSystemPrompt: undefined,
    })
    const joined = Array.from(result).join('')
    expect(joined).toBe('Custom')
  })

  test('buildEffectiveSystemPrompt with appendSystemPrompt includes both', () => {
    const result = buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: undefined,
      toolUseContext: emptyToolUseContext,
      customSystemPrompt: undefined,
      defaultSystemPrompt: ['Main prompt'],
      appendSystemPrompt: 'Appended',
    })
    const joined = Array.from(result).join('')
    expect(joined).toContain('Main prompt')
    expect(joined).toContain('Appended')
    expect(joined.indexOf('Main prompt')).toBeLessThan(
      joined.indexOf('Appended'),
    )
  })
})

// ─── CLAUDE.md Discovery with Real File System ───────────────────────

describe('Context build: CLAUDE.md file system integration', () => {
  test('strips HTML comments from CLAUDE.md content', () => {
    const input = '<!-- this is a comment -->Actual content'
    const { content, stripped } = stripHtmlComments(input)
    expect(content).toBe('Actual content')
    expect(stripped).toBe(true)
  })

  test('preserves code blocks when stripping HTML comments', () => {
    const input = '```\n<!-- not a real comment -->\n```\nReal text'
    const { content } = stripHtmlComments(input)
    expect(content).toContain('<!-- not a real comment -->')
    expect(content).toContain('Real text')
  })

  test('isMemoryFilePath correctly identifies CLAUDE.md paths', () => {
    expect(isMemoryFilePath('/project/CLAUDE.md')).toBe(true)
    expect(isMemoryFilePath('/project/CLAUDE.local.md')).toBe(true)
    expect(isMemoryFilePath('/project/.claude/rules/file.md')).toBe(true)
    expect(isMemoryFilePath('/project/README.md')).toBe(false)
    expect(isMemoryFilePath('/project/src/index.ts')).toBe(false)
  })
})

// ─── Large Memory File Filtering ──────────────────────────────────────

describe('Context build: large memory file filtering', () => {
  test('getLargeMemoryFiles returns empty for empty input', () => {
    expect(getLargeMemoryFiles([])).toEqual([])
  })

  test('getLargeMemoryFiles returns empty when all files are small', () => {
    const files: MemoryFileInfo[] = [
      { path: '/a/CLAUDE.md', type: 'Project', content: 'small' },
      { path: '/b/CLAUDE.md', type: 'Project', content: 'also small' },
    ]
    expect(getLargeMemoryFiles(files)).toEqual([])
  })
})
