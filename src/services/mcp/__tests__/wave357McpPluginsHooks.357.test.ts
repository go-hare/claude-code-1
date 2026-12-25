import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getTotalInputTokens,
  getTotalOutputTokens,
  resetCostState,
} from '../../../bootstrap/state.js'
import { aggregateDeduplicatedUsageStats } from '../../../commands/usage/index.js'
import {
  addToTotalSessionCost,
  deduplicateResponseUsageEntries,
  resetCountedResponseUsage,
} from '../../../cost-tracker.js'
import {
  buildClaudeApiPrompt,
  processSkillFiles,
  processSkillMarkdown,
} from '../../../skills/bundled/claudeApi.js'
import * as claudeApiContent from '../../../skills/bundled/claudeApiContent.js'
import {
  PLUGIN_AUTHORING_FILES,
  PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS,
} from '../../../skills/bundled/goldSkillMarkdown.js'
import {
  getExternalClaudeMdIncludes,
  isExternalIncludePath,
} from '../../../utils/claudemd.js'
import {
  claimSessionCronWindow,
  isActiveSessionCronWindow,
  readSessionCronWindowOwnerSync,
} from '../../../utils/cronScheduler.js'
import {
  isMcpToolHookConnectionOrSessionLostError,
  shouldFailClosedMcpToolHook,
} from '../../../utils/hooks/execMcpToolHook.js'
import {
  extractUserPromptSubmitAttachments,
  type UserPromptSubmitHookAttachment,
} from '../../../utils/hooks/hookSessionAndPromptEvents.js'
import { detectDelistedPlugins } from '../../../utils/plugins/pluginBlocklist.js'
import {
  formatPluginUninstallCleanupWarning,
  type DeletePluginOptionsResult,
} from '../../../utils/plugins/pluginOptionsStorage.js'
import {
  applyManagedPluginRedirects,
  filterNonSecretPluginOptions,
  isPluginCoveredByRedirect,
  parseManagedPluginRedirects,
  resolvePluginRedirectTarget,
} from '../../../utils/plugins/pluginRedirects.js'
import {
  PLUGIN_BIN_FOLDER_WARNING_MESSAGE,
  pluginValidationOutcome,
  validatePluginBinFolderWarning,
  validatePluginContents,
} from '../../../utils/plugins/validatePlugin.js'
import {
  DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  LOW_MEMORY_MAX_CONCURRENT_SUBAGENTS,
  LOW_MEMORY_SUBAGENT_CAP_THRESHOLD_BYTES,
  resolveMaxConcurrentSubagents,
} from '../../../utils/sessionSpawnCaps.js'
import { shouldSkipBuiltinInDisableAll } from '../../plugins/pluginOperations.js'
import {
  DEFAULT_BACKGROUND_MCP_MAX_RESULT_CHARS,
  persistBackgroundMcpResultIfNeeded,
  resolveBackgroundMcpMaxResultSizeChars,
} from '../clientHelpers.js'
import {
  clampToolInputNestingDepth,
  coerceMcpToolInputForSchema,
  MAX_TOOL_INPUT_NESTING_DEPTH,
  TOOL_INPUT_DEPTH_CLAMP_MARKER,
} from '../mcpToolSchema.js'
import {
  MCP_GET_REDACTED_VALUE,
  redactMcpEnvValueForGet,
  redactMcpHeaderValueForGet,
} from '../utils.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Wave 2.1.346-2.1.357 Lane A3: Bundled Assets, MCP, Hooks, Plugins, Subagent Cap & Bug Fixes', () => {
  describe('1. Bundled skills & types sync (2.1.357)', () => {
    test('syncs claude-code.d.ts.txt and tools-external.d.ts.txt to 2.1.357', () => {
      const ccDts = PLUGIN_AUTHORING_FILES['types/claude-code.d.ts']!
      expect(ccDts).toContain('attachments?:')
      expect(ccDts).toContain('by default 64, or 32')
      expect(ccDts.length).toBeGreaterThan(1_060_000)

      const toolsDts = PLUGIN_AUTHORING_FILES['types/tools-external.d.ts']!
      expect(toolsDts).toBe(PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS)
      expect(toolsDts.length).toBeGreaterThan(140_000)
    })

    test('wires Rust SDK & C# Managed Agents READMEs and updates model vars to Opus 5.6 / Sonnet 5.6', () => {
      expect(claudeApiContent.SKILL_MODEL_VARS.OPUS_ID).toBe('claude-opus-5-6')
      expect(claudeApiContent.SKILL_MODEL_VARS.OPUS_NAME).toBe(
        'Claude Opus 5.6',
      )
      expect(claudeApiContent.SKILL_MODEL_VARS.PREV_OPUS_NAME).toBe(
        'Claude Opus 5.5',
      )
      expect(claudeApiContent.SKILL_MODEL_VARS.SONNET_ID).toBe(
        'claude-sonnet-5-6',
      )
      expect(claudeApiContent.SKILL_MODEL_VARS.SONNET_NAME).toBe(
        'Claude Sonnet 5.6',
      )
      expect(claudeApiContent.SKILL_MODEL_VARS.PREV_SONNET_NAME).toBe(
        'Claude Sonnet 5.5',
      )

      expect(
        claudeApiContent.SKILL_FILES['rust/claude-api/README.md'],
      ).toContain('# Claude API - Rust')
      expect(
        claudeApiContent.SKILL_FILES['rust/managed-agents/README.md'],
      ).toContain('# Managed Agents - Rust')
      expect(
        claudeApiContent.SKILL_FILES['csharp/managed-agents/README.md'],
      ).toContain('# Managed Agents - C#')

      const processedPrompt = processSkillMarkdown(
        claudeApiContent.SKILL_PROMPT,
        claudeApiContent.SKILL_MODEL_VARS,
      )
      expect(processedPrompt).toContain('claude-opus-5-6')
      expect(processedPrompt.match(/\{\{\w+\}\}/g)).toBeNull()

      const rustPrompt = buildClaudeApiPrompt(
        'rust',
        '',
        claudeApiContent,
        true,
      )
      expect(rustPrompt).toContain('## Detected Language: rust')
      expect(rustPrompt).toContain('rust/claude-api/README.md')
      expect(rustPrompt).toContain('claude-opus-5-6')

      const allProcessed = processSkillFiles(claudeApiContent)
      for (const [rel, text] of Object.entries(allProcessed)) {
        if (!rel.endsWith('.md')) continue
        expect(text.match(/\{\{\w+\}\}/g), rel).toBeNull()
      }
    })
  })

  describe('2. claude mcp get secret redaction (2.1.346)', () => {
    test('redacts secret headers and env values while keeping non-secret values readable', () => {
      const rawHeaders = {
        Authorization: 'Bearer sk-live-secret',
        'X-API-Key': 'key-123',
        'X-Custom-Secret': 'shh',
        'X-Auth-Token': 'tok-456',
        'X-Custom-Bearer': 'Bearer inline-token',
        'Content-Type': 'application/json',
        'X-Workspace': 'engineering',
      }
      const headers = Object.fromEntries(
        Object.entries(rawHeaders).map(([k, v]) => [
          k,
          redactMcpHeaderValueForGet(k, v),
        ]),
      )
      expect(headers.Authorization).toBe(MCP_GET_REDACTED_VALUE)
      expect(headers['X-API-Key']).toBe(MCP_GET_REDACTED_VALUE)
      expect(headers['X-Custom-Secret']).toBe(MCP_GET_REDACTED_VALUE)
      expect(headers['X-Auth-Token']).toBe(MCP_GET_REDACTED_VALUE)
      expect(headers['X-Custom-Bearer']).toBe(MCP_GET_REDACTED_VALUE)
      expect(headers['Content-Type']).toBe('application/json')
      expect(headers['X-Workspace']).toBe('engineering')

      const rawEnv = {
        GITHUB_TOKEN: 'ghp_secret',
        API_KEY: 'sk-ant-123',
        DB_PASSWORD: 'hunter2',
        CLIENT_SECRET: 'xyz',
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      }
      const env = Object.fromEntries(
        Object.entries(rawEnv).map(([k, v]) => [
          k,
          redactMcpEnvValueForGet(k, v),
        ]),
      )
      expect(env.GITHUB_TOKEN).toBe(MCP_GET_REDACTED_VALUE)
      expect(env.API_KEY).toBe(MCP_GET_REDACTED_VALUE)
      expect(env.DB_PASSWORD).toBe(MCP_GET_REDACTED_VALUE)
      expect(env.CLIENT_SECRET).toBe(MCP_GET_REDACTED_VALUE)
      expect(env.NODE_ENV).toBe('production')
      expect(env.LOG_LEVEL).toBe('info')
    })
  })

  describe('3. Background MCP tool results > 50,000 chars saved to file (2.1.346)', () => {
    test('defaults to 50,000 chars and respects anthropic/maxResultSizeChars annotation', () => {
      expect(DEFAULT_BACKGROUND_MCP_MAX_RESULT_CHARS).toBe(50_000)
      expect(resolveBackgroundMcpMaxResultSizeChars(undefined)).toBe(50_000)
      expect(
        resolveBackgroundMcpMaxResultSizeChars({
          'anthropic/maxResultSizeChars': 120_000,
        }),
      ).toBe(120_000)
      expect(
        resolveBackgroundMcpMaxResultSizeChars({
          'anthropic/maxResultSizeChars': -1,
        }),
      ).toBe(50_000)
    })

    test('persists oversized background MCP result to disk and returns concise file-path summary', async () => {
      const small = { content: [{ type: 'text', text: 'a'.repeat(1_000) }] }
      const smallOut = await persistBackgroundMcpResultIfNeeded(small, {
        serverName: 'analytics',
        toolName: 'query',
      })
      expect(smallOut).toBe(small)

      const payload = 'x'.repeat(55_000)
      const large = { content: [{ type: 'text', text: payload }] }
      const persisted = await persistBackgroundMcpResultIfNeeded(large, {
        serverName: 'analytics',
        toolName: 'query',
      })
      expect(persisted).not.toBe(large)
      const summaryText = persisted.content[0]!.text
      expect(summaryText.length).toBeLessThan(payload.length)
      expect(summaryText).toContain('saved to ')

      const match = summaryText.match(/saved to (\S+?)\.?(?:\n|$)/)
      expect(match?.[1]).toBeDefined()
      if (match?.[1]) {
        const savedPath = match[1].replace(/\.$/, '')
        const diskContent = await readFile(savedPath, 'utf8')
        expect(diskContent).toBe(payload)
        await rm(savedPath, { force: true }).catch(() => {})
      }

      // Raising threshold via anthropic/maxResultSizeChars keeps 55k inline
      const raisedOut = await persistBackgroundMcpResultIfNeeded(large, {
        serverName: 'analytics',
        toolName: 'query',
        maxResultSizeChars: resolveBackgroundMcpMaxResultSizeChars({
          'anthropic/maxResultSizeChars': 100_000,
        }),
      })
      expect(raisedOut).toBe(large)
    })
  })

  describe('4. mcp_tool hook fail-closed + onFailure: continue (2.1.353)', () => {
    test('detects connection/session loss and blocks by default unless onFailure is continue', () => {
      expect(
        isMcpToolHookConnectionOrSessionLostError(
          "MCP server 'guard' not connected",
        ),
      ).toBe(true)
      expect(
        isMcpToolHookConnectionOrSessionLostError(
          new Error('Invalid session ID: session expired'),
        ),
      ).toBe(true)
      expect(
        isMcpToolHookConnectionOrSessionLostError(
          new Error('Validation failed: invalid input'),
        ),
      ).toBe(false)

      const lostResult = {
        ok: false,
        error: "MCP server 'guard' not connected",
        connectionOrSessionLost: true,
      }

      // Official 2.1.354 (#128): mcp_tool hooks retry instead of blocking by
      // default; only block when "onFailure": "block" is set.
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool' },
          'PreToolUse',
          lostResult,
        ),
      ).toBe(false)
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'block' },
          'PreToolUse',
          lostResult,
        ),
      ).toBe(true)
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'block' },
          'UserPromptSubmit',
          lostResult,
        ),
      ).toBe(true)

      // Explicit onFailure: 'continue' does not block
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'continue' },
          'PreToolUse',
          lostResult,
        ),
      ).toBe(false)

      // Non-blocking / Stop events do not trap the session even with onFailure: 'block'
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'block' },
          'SessionStart',
          lostResult,
        ),
      ).toBe(false)
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'block' },
          'Stop',
          lostResult,
        ),
      ).toBe(false)
    })
  })

  describe('5. UserPromptSubmit hook attachments input field (2.1.348)', () => {
    test('extracts image (with file_path) and document (without file_path) attachments cleanly', () => {
      const extracted: UserPromptSubmitHookAttachment[] =
        extractUserPromptSubmitAttachments([
          { type: 'text', text: 'Please inspect @./foo.ts' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
            file_path: '/tmp/pasted-1.png',
          },
          {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: 'BBB',
            },
            file_path: '/tmp/should-be-omitted.pdf',
          },
        ])

      expect(extracted).toEqual([
        {
          type: 'image',
          media_type: 'image/png',
          file_path: '/tmp/pasted-1.png',
        },
        {
          type: 'document',
          media_type: 'application/pdf',
        },
      ])
      expect(extractUserPromptSubmitAttachments([])).toEqual([])
      expect(extractUserPromptSubmitAttachments(undefined)).toEqual([])
    })
  })

  describe('6. Concurrent subagent cap 20 -> 64 (32 on <= 4 GiB RAM) (2.1.349)', () => {
    test('uses 64 on > 4 GiB RAM, 32 on <= 4 GiB RAM, and honors CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', () => {
      expect(DEFAULT_MAX_CONCURRENT_SUBAGENTS).toBe(64)
      expect(LOW_MEMORY_MAX_CONCURRENT_SUBAGENTS).toBe(32)
      expect(LOW_MEMORY_SUBAGENT_CAP_THRESHOLD_BYTES).toBe(
        4 * 1024 * 1024 * 1024,
      )
      expect(resolveMaxConcurrentSubagents({}, 16 * 1024 * 1024 * 1024)).toBe(
        64,
      )
      expect(resolveMaxConcurrentSubagents({}, 4 * 1024 * 1024 * 1024)).toBe(32)
      expect(resolveMaxConcurrentSubagents({}, 2 * 1024 * 1024 * 1024)).toBe(32)
      expect(
        resolveMaxConcurrentSubagents(
          { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '12' },
          16 * 1024 * 1024 * 1024,
        ),
      ).toBe(12)
    })
  })

  describe('7. Plugins upgrades & retired design commands (2.1.346, 2.1.349, 2.1.352, 2.1.353)', () => {
    test('pluginRedirects migrates enabled state & non-secret options, protects against forceRemoveDeletedPlugins', () => {
      const redirects = parseManagedPluginRedirects({
        'foo@public-mkt': 'foo@org-vetted',
        'bar@public-mkt': { target: 'bar-safe@org-vetted' },
        'self@mkt': 'self@mkt',
        invalid: 'x@y',
      })
      expect(redirects).toEqual({
        'foo@public-mkt': 'foo@org-vetted',
        'bar@public-mkt': 'bar-safe@org-vetted',
      })
      expect(resolvePluginRedirectTarget('foo@public-mkt', redirects)).toBe(
        'foo@org-vetted',
      )
      expect(isPluginCoveredByRedirect('foo@public-mkt', redirects)).toBe(true)

      // Cycle protection
      expect(
        resolvePluginRedirectTarget('a@m', { 'a@m': 'b@m', 'b@m': 'a@m' }),
      ).toBeUndefined()

      // Non-secret filtering
      expect(
        filterNonSecretPluginOptions(
          { region: 'us-east-1', api_key: 'secret', customSecretField: 'x' },
          new Set(['customSecretField']),
        ),
      ).toEqual({ region: 'us-east-1' })

      // Redirect migration preserves enabled state & non-secret options only
      let written: Record<string, unknown> | undefined
      const result = applyManagedPluginRedirects({
        redirects,
        readUserSettings: () => ({
          enabledPlugins: { 'foo@public-mkt': true },
          pluginConfigs: {
            'foo@public-mkt': {
              options: {
                endpoint: 'https://api.internal',
                apiToken: 'do-not-copy',
              },
            },
          },
        }),
        writeUserSettings: patch => {
          written = patch
        },
      })
      expect(result.redirected).toEqual([
        {
          from: 'foo@public-mkt',
          to: 'foo@org-vetted',
          preservedEnabled: true,
          copiedNonSecretOptionKeys: ['endpoint'],
        },
      ])
      expect(
        (written?.enabledPlugins as Record<string, unknown>)?.[
          'foo@org-vetted'
        ],
      ).toBe(true)
      expect(
        (written?.enabledPlugins as Record<string, unknown>)?.[
          'foo@public-mkt'
        ],
      ).toBeUndefined()
      expect(
        (
          written?.pluginConfigs as Record<
            string,
            { options?: Record<string, unknown> }
          >
        )?.['foo@org-vetted']?.options,
      ).toEqual({ endpoint: 'https://api.internal' })

      // 2.1.353: detectDelistedPlugins skips redirected plugin so forceRemoveDeletedPlugins won't wipe it
      const delisted = detectDelistedPlugins(
        {
          version: 2,
          plugins: {
            'foo@public-mkt': [],
            'removed@public-mkt': [],
          },
        },
        {
          name: 'public-mkt',
          owner: { name: 'owner' },
          plugins: [],
          forceRemoveDeletedPlugins: true,
        },
        'public-mkt',
        redirects,
      )
      expect(delisted).toEqual(['removed@public-mkt'])
    })

    test('claude plugin disable --all skips default-on @builtin plugins', () => {
      expect(shouldSkipBuiltinInDisableAll('cc-plugin-platform@builtin')).toBe(
        true,
      )
      expect(shouldSkipBuiltinInDisableAll('policy@builtin')).toBe(true)
      expect(shouldSkipBuiltinInDisableAll('my-plugin@marketplace')).toBe(false)
    })

    test('claude plugin validate reports bin/ files as informational note so --strict passes', async () => {
      const dir = await makeTempDir('wave357-bin-note-')
      await mkdir(join(dir, '.claude-plugin'), { recursive: true })
      await mkdir(join(dir, 'bin'), { recursive: true })
      await writeFile(
        join(dir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'bin-note-plugin', version: '1.0.0' }),
        'utf8',
      )
      await writeFile(
        join(dir, 'bin', 'tool.sh'),
        '#!/bin/sh\necho ok\n',
        'utf8',
      )

      const binRes = await validatePluginBinFolderWarning(dir)
      expect(binRes).not.toBeNull()
      expect(binRes!.warnings).toEqual([])
      expect(binRes!.notes).toContain(PLUGIN_BIN_FOLDER_WARNING_MESSAGE)

      const allResults = await validatePluginContents(dir)
      const outcome = pluginValidationOutcome(allResults, { strict: true })
      expect(outcome.hasWarnings).toBe(false)
      expect(outcome.allSuccess).toBe(true)
    })

    test('claude plugin uninstall formats warning with cleanup instructions when options/secrets remain', () => {
      const clean: DeletePluginOptionsResult = {
        optionsCleanupFailed: false,
        secretsCleanupFailed: false,
        warnings: [],
      }
      expect(
        formatPluginUninstallCleanupWarning('demo@mkt', clean),
      ).toBeUndefined()

      const failed: DeletePluginOptionsResult = {
        optionsCleanupFailed: true,
        secretsCleanupFailed: true,
        warnings: ['opt err', 'sec err'],
      }
      const msg = formatPluginUninstallCleanupWarning('demo@mkt', failed)
      expect(msg).toBeDefined()
      expect(msg).toContain('pluginConfigs.demo@mkt')
      expect(msg).toContain('keychain')
    })

    test('retires /design-login, /design-consent, /design-revoke from src/commands.ts', async () => {
      const commandsSrc = await readFile(
        join(import.meta.dir, '../../../commands.ts'),
        'utf8',
      )
      expect(commandsSrc).not.toContain("from './commands/design-login/")
      expect(commandsSrc).not.toContain("from './commands/design-consent/")
      expect(commandsSrc).not.toContain("from './commands/design-revoke/")
    })
  })

  describe('8. #96 CLAUDE.md symlink imports outside project', () => {
    test('isExternalIncludePath and getExternalClaudeMdIncludes detect symlinked external imports', async () => {
      const outsideDir = await makeTempDir('wave357-claudemd-outside-')
      const outsideFile = join(outsideDir, 'shared-rules.md')
      await writeFile(outsideFile, '# Shared external rules\n', 'utf8')

      const inProjectDir = join(
        process.cwd(),
        '.tmp-wave357-symlink-test-' + Math.random().toString(36).slice(2, 8),
      )
      tempDirs.push(inProjectDir)
      await mkdir(inProjectDir, { recursive: true })
      const linkPath = join(inProjectDir, 'linked-rules.md')
      await symlink(outsideFile, linkPath)

      const localFile = join(inProjectDir, 'local-rules.md')
      await writeFile(localFile, '# Local rules\n', 'utf8')

      expect(isExternalIncludePath(localFile)).toBe(false)
      expect(isExternalIncludePath(outsideFile)).toBe(true)
      expect(isExternalIncludePath(linkPath)).toBe(true)

      const externals = getExternalClaudeMdIncludes([
        {
          path: linkPath,
          type: 'Project',
          content: '# Shared external rules',
          parent: join(inProjectDir, 'CLAUDE.md'),
        },
        {
          path: localFile,
          type: 'Project',
          content: '# Local rules',
          parent: join(inProjectDir, 'CLAUDE.md'),
        },
      ])
      expect(externals).toEqual([
        {
          path: linkPath,
          parent: join(inProjectDir, 'CLAUDE.md'),
        },
      ])
    })
  })

  describe('9. #172 Deeply nested tool input JSON guard', () => {
    test('iteratively clamps extreme nesting depth without stack overflow', () => {
      // Build 300-level deep object (well above MAX_TOOL_INPUT_NESTING_DEPTH=64)
      let deep: Record<string, unknown> = { leaf: 'ok' }
      for (let i = 0; i < 300; i++) {
        deep = { next: deep }
      }

      const { value: clamped, clamped: wasClamped } =
        clampToolInputNestingDepth(deep)
      expect(wasClamped).toBe(true)
      expect(MAX_TOOL_INPUT_NESTING_DEPTH).toBe(64)

      // Walk depth and confirm it stops at MAX_TOOL_INPUT_NESTING_DEPTH
      let cur: unknown = clamped
      let depth = 0
      while (cur && typeof cur === 'object' && 'next' in cur) {
        cur = (cur as { next: unknown }).next
        depth++
      }
      expect(depth).toBe(MAX_TOOL_INPUT_NESTING_DEPTH)
      expect(cur).toBe(TOOL_INPUT_DEPTH_CLAMP_MARKER)
      expect(() => JSON.stringify(clamped)).not.toThrow()

      // Normal shallow input is untouched (reference identity preserved)
      const shallow = { count: '42', nested: { a: [1, 2, 3] } }
      expect(clampToolInputNestingDepth(shallow)).toEqual({
        value: shallow,
        clamped: false,
      })

      // coerceMcpToolInputForSchema applies depth clamping automatically
      const coerced = coerceMcpToolInputForSchema(
        { count: '42', payload: deep },
        {
          properties: {
            count: { type: 'integer' },
            payload: { type: 'object' },
          },
        },
      )
      expect(coerced.count).toBe(42)
      expect(JSON.stringify(coerced)).toContain(TOOL_INPUT_DEPTH_CLAMP_MARKER)
    })
  })

  describe('10. #90 /usage Stats response token deduplication', () => {
    beforeEach(() => {
      resetCostState()
      resetCountedResponseUsage()
    })

    test('deduplicateResponseUsageEntries and aggregateDeduplicatedUsageStats count each response once', () => {
      const entries = [
        // Streaming chunks for msg_1 (3 duplicate rows, output grows from 10 -> 50 -> 120)
        {
          messageId: 'msg_1',
          usage: {
            input_tokens: 1000,
            output_tokens: 10,
            cache_read_input_tokens: 500,
          },
        },
        {
          messageId: 'msg_1',
          usage: {
            input_tokens: 1000,
            output_tokens: 50,
            cache_read_input_tokens: 500,
          },
        },
        {
          messageId: 'msg_1',
          usage: {
            input_tokens: 1000,
            output_tokens: 120,
            cache_read_input_tokens: 500,
          },
        },
        // Duplicate requestId for req_2
        {
          requestId: 'req_2',
          usage: {
            input_tokens: 200,
            output_tokens: 80,
            cache_creation_input_tokens: 100,
          },
        },
        {
          requestId: 'req_2',
          usage: {
            input_tokens: 200,
            output_tokens: 80,
            cache_creation_input_tokens: 100,
          },
        },
      ]

      const unique = deduplicateResponseUsageEntries(entries)
      expect(unique).toHaveLength(2)

      const totals = aggregateDeduplicatedUsageStats(entries)
      expect(totals).toEqual({
        responseCount: 2,
        inputTokens: 1200,
        outputTokens: 200,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 100,
      })
    })

    test('addToTotalSessionCost deduplicates repeated messageId calls (counts once, delta on growth)', () => {
      const makeUsage = (input: number, output: number) => ({
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: null,
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: null,
        iterations: null,
        speed: null,
      })

      addToTotalSessionCost(0.01, makeUsage(500, 40), 'claude-sonnet-5-6', {
        messageId: 'msg_dup_1',
      })
      // Identical repeat should add 0
      const dupCost = addToTotalSessionCost(
        0.01,
        makeUsage(500, 40),
        'claude-sonnet-5-6',
        { messageId: 'msg_dup_1' },
      )
      expect(dupCost).toBe(0)
      expect(getTotalInputTokens()).toBe(500)
      expect(getTotalOutputTokens()).toBe(40)

      // Progressive final chunk with higher output_tokens adds only the delta (+60)
      addToTotalSessionCost(0.025, makeUsage(500, 100), 'claude-sonnet-5-6', {
        messageId: 'msg_dup_1',
      })
      expect(getTotalInputTokens()).toBe(500)
      expect(getTotalOutputTokens()).toBe(100)
    })
  })

  describe('11. #48 /loop & reminders cross-window last-writer-wins claim', () => {
    test('only the window last written in is active; dead owner allows takeover', async () => {
      const claimDir = await makeTempDir('wave357-cron-claim-')
      const sessionId = 'session-two-windows'

      // Before any claim, both windows default to active (single-window compat)
      expect(
        isActiveSessionCronWindow(sessionId, 'win-A', { dir: claimDir }),
      ).toBe(true)

      // Window A claims session
      await claimSessionCronWindow(sessionId, 'win-A', {
        dir: claimDir,
        pid: 11111,
        now: 1000,
      })
      expect(
        readSessionCronWindowOwnerSync(sessionId, { dir: claimDir })?.windowId,
      ).toBe('win-A')
      expect(
        isActiveSessionCronWindow(sessionId, 'win-A', {
          dir: claimDir,
          isPidAlive: () => true,
        }),
      ).toBe(true)
      expect(
        isActiveSessionCronWindow(sessionId, 'win-B', {
          dir: claimDir,
          isPidAlive: () => true,
        }),
      ).toBe(false)

      // User writes in Window B -> last-writer-wins flips ownership to Window B
      await claimSessionCronWindow(sessionId, 'win-B', {
        dir: claimDir,
        pid: 22222,
        now: 2000,
      })
      expect(
        isActiveSessionCronWindow(sessionId, 'win-A', {
          dir: claimDir,
          isPidAlive: () => true,
        }),
      ).toBe(false)
      expect(
        isActiveSessionCronWindow(sessionId, 'win-B', {
          dir: claimDir,
          isPidAlive: () => true,
        }),
      ).toBe(true)

      // If Window B's process dies, Window A can take over
      expect(
        isActiveSessionCronWindow(sessionId, 'win-A', {
          dir: claimDir,
          isPidAlive: pid => pid !== 22222,
        }),
      ).toBe(true)
    })
  })
})
