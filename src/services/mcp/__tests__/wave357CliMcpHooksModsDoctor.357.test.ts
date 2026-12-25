import { afterEach, describe, expect, test } from 'bun:test'
import { Command } from '@commander-js/extra-typings'
import { zipSync } from 'fflate'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMcpCommands } from '../../../cli/commands/mcpCommands.js'
import {
  collectClaudeInChromeDoctorInfo,
  formatClaudeInChromeDoctorLines,
  formatDoctorDiagnosticSections,
} from '../../../cli/handlers/util.js'
import { formatUnapprovedProjectServerAction } from '../../../components/mcp/MCPListPanel.js'
import { getUnapprovedProjectMcpServers } from '../../../components/mcp/MCPSettings.js'
import {
  clearBundledSkills,
  getBundledSkills,
} from '../../../skills/bundledSkills.js'
import {
  DOCTOR_PROMPT_AUDIT_INSTRUCTIONS,
  isDoctorPromptAuditArgs,
  registerDoctorSkill,
} from '../../../skills/bundled/doctor.js'
import { TaskUpdateTool } from '../../../tools/TaskUpdateTool/TaskUpdateTool.js'
import { substituteArguments } from '../../../utils/argumentSubstitution.js'
import {
  detectConcurrentOpenSessionNotice,
  formatConcurrentResumeNotice,
  type LiveSessionRecord,
} from '../../../utils/concurrentSessions.js'
import {
  type DiagnosticInfo,
  detectMacOsFseventsdMemoryWarning,
  detectSandboxSettingsDoctorWarnings,
  detectSlowBareShellStartupWarning,
  getBareShellStartupArgs,
  isWindowsStyleSandboxPath,
  parseFseventsdMemoryMb,
} from '../../../utils/doctorDiagnostic.js'
import {
  execMcpToolHook,
  shouldFailClosedMcpToolHook,
} from '../../../utils/hooks/execMcpToolHook.js'
import {
  getDeprecatedModelInfo,
  getModelDeprecationWarning,
} from '../../../utils/model/deprecation.js'
import {
  setFunctionHooksToolUseContext,
  setToolCallHandler,
} from '../../../utils/plugins/functionHooks/state.js'
import { setLoadedFunctionHooksModules } from '../../../utils/plugins/functionHooks/workerAndLoader.js'
import { runMcpCall } from '../../../utils/plugins/functionHooks/toolsAndAgents.js'
import {
  dispatchUiOfferHook,
  offerPromptSuggestionToMods,
} from '../../../utils/plugins/functionHooks/uiRender.js'
import {
  formatDevModReloadStatus,
  isRoutineDevModReloadEvent,
} from '../../../utils/plugins/pluginDevMods.js'
import {
  buildUserConfigPlaceholders,
  loadMcpbFile,
} from '../../../utils/plugins/mcpbHandler.js'
import {
  clearAppOnlyMcpTools,
  isAppOnlyMcpToolMeta,
  registerAppOnlyMcpTools,
  setPluginToolSessionHost,
} from '../../../utils/plugins/pluginToolSessionHost.js'
import { getBootstrapSession } from '../../../utils/sessionRoot.js'
import { SettingsSchema } from '../../../utils/settings/types.js'
import {
  createTask,
  deleteTask,
  getTaskListId,
  updateTask,
} from '../../../utils/tasks.js'
import {
  isRetryableOtlpExportError,
  parseOtlpEndpointAuth,
  wrapOtlpHttpExporterWithRetry,
} from '../../../utils/telemetry/otlpHttpAgent.js'
import { resolveFirstPartyClientApiKey } from '../../api/client.js'
import { rebuildMessagesWithReplacedToolResult } from '../../tools/execution/resultFormatting.js'
import {
  formatUnrevokedMcpLoginsWarning,
  revokeRecentMcpOAuthLoginsForLogout,
} from '../auth/revocation.js'
import { McpHTTPServerConfigSchema } from '../types.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  clearAppOnlyMcpTools()
  setPluginToolSessionHost(undefined)
  setToolCallHandler(undefined)
  setFunctionHooksToolUseContext(undefined)
  setLoadedFunctionHooksModules([])
  clearBundledSkills()
})

describe('Wave 2D (2.1.346–2.1.357): CLI, MCP, Hooks, Mods, Doctor, Opus 4.1', () => {
  describe('1. #353 XAA removal', () => {
    test('removes claude mcp xaa subcommand, --xaa flag, oauth.xaa, and settings.xaaIdp', () => {
      const prev = process.env.CLAUDE_CODE_ENABLE_XAA
      process.env.CLAUDE_CODE_ENABLE_XAA = '1'
      try {
        const program = new Command().exitOverride()
        registerMcpCommands(program)
        const mcp = program.commands.find(c => c.name() === 'mcp')
        expect(mcp).toBeDefined()
        expect(mcp?.commands.find(c => c.name() === 'xaa')).toBeUndefined()

        const addCmd = mcp?.commands.find(c => c.name() === 'add')
        expect(addCmd).toBeDefined()
        expect(addCmd?.options.find(o => o.long === '--xaa')).toBeUndefined()

        // Legacy oauth.xaa is stripped so servers fall back to standard OAuth
        const parsedHttp = McpHTTPServerConfigSchema().parse({
          type: 'http',
          url: 'https://mcp.example.com/mcp',
          oauth: { clientId: 'cid-1', xaa: true },
        })
        expect(parsedHttp.oauth?.clientId).toBe('cid-1')
        expect('xaa' in (parsedHttp.oauth ?? {})).toBe(false)

        // SettingsSchema no longer defines xaaIdp even when env var is set
        const shape = SettingsSchema().shape as Record<string, unknown>
        expect('xaaIdp' in shape).toBe(false)
      } finally {
        if (prev === undefined) delete process.env.CLAUDE_CODE_ENABLE_XAA
        else process.env.CLAUDE_CODE_ENABLE_XAA = prev
      }
    })
  })

  describe('2. #242 x-api-key with ANTHROPIC_AUTH_TOKEN and custom ANTHROPIC_BASE_URL', () => {
    test('omits /login managed key when ANTHROPIC_AUTH_TOKEN + custom ANTHROPIC_BASE_URL are set, but allows ANTHROPIC_API_KEY and apiKeyHelper', () => {
      const customEnv = {
        ANTHROPIC_AUTH_TOKEN: 'bearer-tok',
        ANTHROPIC_BASE_URL: 'https://gateway.internal.example.com',
      } as NodeJS.ProcessEnv

      expect(
        resolveFirstPartyClientApiKey({
          env: customEnv,
          getApiKeyWithSource: () => ({
            key: 'sk-ant-saved-login',
            source: '/login managed key',
          }),
        }),
      ).toBeNull()

      expect(
        resolveFirstPartyClientApiKey({
          env: customEnv,
          getApiKeyWithSource: () => ({
            key: 'sk-ant-from-env',
            source: 'ANTHROPIC_API_KEY',
          }),
        }),
      ).toBe('sk-ant-from-env')

      expect(
        resolveFirstPartyClientApiKey({
          env: customEnv,
          getApiKeyWithSource: () => ({
            key: 'sk-ant-from-helper',
            source: 'apiKeyHelper',
          }),
        }),
      ).toBe('sk-ant-from-helper')

      // First-party default URL still uses saved /login managed key
      expect(
        resolveFirstPartyClientApiKey({
          env: { ANTHROPIC_AUTH_TOKEN: 'bearer-tok' } as NodeJS.ProcessEnv,
          getApiKeyWithSource: () => ({
            key: 'sk-ant-saved-login',
            source: '/login managed key',
          }),
        }),
      ).toBe('sk-ant-saved-login')
    })
  })

  describe('3. #522 OTel HTTP export retries, IPv6, and user:password@ endpoints', () => {
    test('parses IPv6 endpoints and extracts Basic Authorization from user:password@', () => {
      const ipv6 = parseOtlpEndpointAuth('http://[::1]:4318/v1/logs')
      expect(ipv6).toEqual({ url: 'http://[::1]:4318/v1/logs' })

      const ipv6Auth = parseOtlpEndpointAuth(
        'https://alice:s%3Aecret@collector.example.com:4318/v1/metrics',
      )
      expect(ipv6Auth?.url).toBe(
        'https://collector.example.com:4318/v1/metrics',
      )
      expect(ipv6Auth?.authorization).toBe(
        `Basic ${Buffer.from('alice:s:ecret', 'utf8').toString('base64')}`,
      )
    })

    test('retries unreachable collector failures and stops on non-retryable errors', async () => {
      expect(
        isRetryableOtlpExportError(
          Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          }),
        ),
      ).toBe(true)
      expect(isRetryableOtlpExportError({ statusCode: 503 })).toBe(true)
      expect(isRetryableOtlpExportError({ statusCode: 400 })).toBe(false)

      let attempts = 0
      const delays: number[] = []
      const fakeExporter = wrapOtlpHttpExporterWithRetry(
        {
          export(
            _items: unknown,
            cb: (r: { code: number; error?: unknown }) => void,
          ) {
            attempts++
            if (attempts < 3) {
              cb({
                code: 1,
                error: Object.assign(new Error('connect ECONNREFUSED'), {
                  code: 'ECONNREFUSED',
                }),
              })
            } else {
              cb({ code: 0 })
            }
          },
        },
        {
          maxRetries: 3,
          baseDelayMs: 10,
          sleepFn: async ms => {
            delays.push(ms)
          },
        },
      )

      const result = await new Promise<{ code: number; error?: unknown }>(
        resolve => fakeExporter.export([], resolve),
      )
      expect(result.code).toBe(0)
      expect(attempts).toBe(3)
      expect(delays).toEqual([10, 20])
    })
  })

  describe('4. #128 mcp_tool hooks retry and require onFailure: "block" to block', () => {
    test('retries once on connection loss and blocks only with onFailure: "block"', async () => {
      const lostResult = {
        ok: false,
        error: 'connection closed',
        connectionOrSessionLost: true,
      }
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

      const wiring = getBootstrapSession().host.mcpProcessWiring
      const prevEnsure = wiring.ensureConnectedClient
      let calls = 0
      const mockClient = {
        name: 'guard-srv',
        type: 'connected' as const,
        config: { type: 'stdio' as const, command: 'node', args: [] },
        capabilities: { tools: {} },
        client: {
          callTool: async () => {
            calls++
            if (calls === 1) {
              throw new Error('transport dropped: server restarted')
            }
            return {
              isError: false,
              content: [{ type: 'text', text: '{"decision":"approve"}' }],
            }
          },
        },
      }
      wiring.ensureConnectedClient = () => async (c: unknown) => c
      try {
        const res = await execMcpToolHook(
          { type: 'mcp_tool', server: 'guard-srv', tool: 'check' },
          'PreToolUse',
          '{}',
          [mockClient as never],
        )
        expect(res.ok).toBe(true)
        expect(res.body).toContain('approve')
        expect(calls).toBe(2)
      } finally {
        wiring.ensureConnectedClient = prevEnsure
      }
    })
  })

  describe('5. #129 Managed PostToolUse rewrite preserves error state', () => {
    test('keeps is_error: true when replacing a failed tool_result block', () => {
      const priorRun = {
        messages: [
          {
            message: {
              type: 'user' as const,
              uuid: 'u-1',
              message: {
                role: 'user' as const,
                content: [
                  {
                    type: 'tool_result' as const,
                    tool_use_id: 'tu-err-1',
                    content: 'original failure',
                    is_error: true,
                  },
                ],
              },
            },
          },
        ],
      }

      const rebuilt = rebuildMessagesWithReplacedToolResult(
        priorRun as never,
        'tu-err-1',
        {
          type: 'tool_result',
          tool_use_id: 'tu-err-1',
          content: 'redacted failure text',
        },
        'redacted failure text',
        'asst-1' as never,
      )
      const firstMsg = rebuilt[0]?.message
      expect(firstMsg?.type).toBe('user')
      if (
        firstMsg?.type === 'user' &&
        firstMsg.message &&
        Array.isArray(firstMsg.message.content)
      ) {
        const block = firstMsg.message.content[0]
        expect(block?.type).toBe('tool_result')
        if (block?.type === 'tool_result') {
          expect(block.is_error).toBe(true)
          expect(block.content).toBe('redacted failure text')
        }
      }
    })
  })

  describe('6. #156 Mods $.mcp.call { asApp: true } for app-only MCP tools', () => {
    test('detects _meta.ui.visibility: ["app"] and allows calling only with { asApp: true }', async () => {
      expect(isAppOnlyMcpToolMeta({ ui: { visibility: ['app'] } })).toBe(true)
      expect(
        isAppOnlyMcpToolMeta({ ui: { visibility: ['app', 'model'] } }),
      ).toBe(false)
      expect(isAppOnlyMcpToolMeta({ ui: { visibility: ['model'] } })).toBe(
        false,
      )
      expect(isAppOnlyMcpToolMeta(undefined)).toBe(false)

      let calledInput: Record<string, unknown> | undefined
      setPluginToolSessionHost({
        addMcpServer: () => {},
        tools: () => [],
        mcpServers: () => ['widget'],
      })
      setToolCallHandler(async input => {
        calledInput = input
        return {
          content: [{ type: 'text', text: 'panel refreshed' }],
          isError: false,
        }
      })
      registerAppOnlyMcpTools('widget', [
        {
          name: 'mcp__widget__refresh_panel',
          serverName: 'widget',
          toolName: 'refresh_panel',
        },
      ])

      // Without asApp: hidden from $.mcp.call
      await expect(
        runMcpCall(
          { server: 'widget', tool: 'refresh_panel', args: { id: 7 } },
          'demo-mod',
        ),
      ).rejects.toThrow(/no connected MCP tool/)

      // With asApp: true -> reaches app-only tool through the shared host pipeline
      const result = (await runMcpCall(
        {
          server: 'widget',
          tool: 'refresh_panel',
          args: { id: 7 },
          asApp: true,
        },
        'demo-mod',
      )) as { content: Array<{ type: string; text: string }>; isError: boolean }
      expect(calledInput).toEqual({
        tool: 'mcp__widget__refresh_panel',
        id: 7,
      })
      expect(result.isError).toBe(false)
      expect(result.content[0]?.text).toBe('panel refreshed')
    })
  })

  describe('7. #503 Mods ui.offer for prompt suggestions and place: "toast" filtering', () => {
    test('fires ui.offer with kind: "suggestion", place: "prompt" and respects place: "toast" matchers', async () => {
      const seenByToastMod: unknown[] = []
      const seenBySuggestionMod: unknown[] = []

      setLoadedFunctionHooksModules([
        {
          name: 'toast-only-mod',
          status: 'live',
          patterns: ['ui.offer'],
          hooks: [
            {
              pattern: 'ui.offer',
              matcher: { place: 'toast' },
              hook: async (_engine: unknown, e: Record<string, unknown>) => {
                seenByToastMod.push(e)
                return { isShown: false }
              },
            },
          ],
        },
      ])

      // Toast-only mod declines toasts, but does NOT block prompt suggestions
      const toastDecision = await dispatchUiOfferHook({
        kind: 'upsell',
        place: 'toast',
        id: 'some-upsell',
      })
      expect(toastDecision.isShown).toBe(false)
      expect(seenByToastMod).toHaveLength(1)

      const promptAllowedByToastMod = await offerPromptSuggestionToMods()
      expect(promptAllowedByToastMod).toBe(true)
      expect(seenByToastMod).toHaveLength(1)

      // A mod matching kind: "suggestion" declines prompt suggestion generation
      setLoadedFunctionHooksModules([
        {
          name: 'no-suggestions-mod',
          status: 'live',
          patterns: ['ui.offer'],
          hooks: [
            {
              pattern: 'ui.offer',
              matcher: { kind: 'suggestion' },
              hook: async (_engine: unknown, e: Record<string, unknown>) => {
                seenBySuggestionMod.push(e)
                return { isShown: false }
              },
            },
          ],
        },
      ])

      const promptDeclined = await offerPromptSuggestionToMods()
      expect(promptDeclined).toBe(false)
      expect(seenBySuggestionMod).toEqual([
        { kind: 'suggestion', place: 'prompt', id: 'prompt-suggestion' },
      ])
    })
  })

  describe('8. #592 Mods keep routine load/reload lines out of transcript; failures still show', () => {
    test('suppresses routine reload lines from transcript sink while surfacing failures', () => {
      expect(isRoutineDevModReloadEvent({ kind: 'reloaded' })).toBe(true)
      expect(
        isRoutineDevModReloadEvent({
          kind: 'reloaded',
          refused: 'syntax error',
        }),
      ).toBe(false)
      expect(
        isRoutineDevModReloadEvent({
          kind: 'failed',
          isServing: true,
          reason: 'boom',
        }),
      ).toBe(false)

      const routineLine = formatDevModReloadStatus({ kind: 'reloaded' })
      expect(routineLine).toContain('reloaded')
      const refusedLine = formatDevModReloadStatus({
        kind: 'reloaded',
        refused: 'bad export',
      })
      expect(refusedLine).toContain("didn't load")
      expect(refusedLine).toContain('bad export')
    })
  })

  describe('9. #20 Concurrent resume notice when open in desktop app or another terminal', () => {
    test('detects another live desktop or terminal session with the same sessionId', async () => {
      const desktopRec: LiveSessionRecord = {
        pid: 99901,
        sessionId: 'sess-abc',
        startedAt: Date.now(),
        kind: 'interactive',
        entrypoint: 'claude-desktop',
      }
      const termRec: LiveSessionRecord = {
        pid: 99902,
        sessionId: 'sess-abc',
        startedAt: Date.now(),
        kind: 'interactive',
        entrypoint: 'cli',
      }

      const desktopNotice = await detectConcurrentOpenSessionNotice(
        'sess-abc',
        {
          currentPid: 12345,
          listRecords: async () => [desktopRec],
        },
      )
      expect(desktopNotice).toContain('desktop app')
      expect(desktopNotice).toContain("can't see each other's work")

      const termNotice = await detectConcurrentOpenSessionNotice('sess-abc', {
        currentPid: 12345,
        listRecords: async () => [termRec],
      })
      expect(termNotice).toContain('another terminal')
      expect(termNotice).toContain("can't see each other's work")

      const bothNotice = formatConcurrentResumeNotice([desktopRec, termRec])
      expect(bothNotice).toContain('desktop app and another terminal')

      const selfOnly = await detectConcurrentOpenSessionNotice('sess-abc', {
        currentPid: 99902,
        listRecords: async () => [termRec],
      })
      expect(selfOnly).toBeNull()
    })
  })

  describe('10. #581 Skill/command $N after 1-2 capital letters stays literal', () => {
    test('preserves ID$1, A$1, US$10 while substituting $1 and $ARGUMENTS[1]', () => {
      expect(
        substituteArguments(
          'Check ID$1 and A$0 and US$10',
          'alpha beta',
          false,
        ),
      ).toBe('Check ID$1 and A$0 and US$10')

      expect(
        substituteArguments(
          'Keep ID$1, expand ID$ARGUMENTS[1] and $1',
          'alpha beta',
          false,
        ),
      ).toBe('Keep ID$1, expand IDbeta and beta')

      expect(substituteArguments('prefix$1', 'alpha beta', false)).toBe(
        'prefixbeta',
      )
    })
  })

  describe('11. #525 & #582 Logout MCP revocation + warning naming unrevoked servers', () => {
    test('revokes recent MCP logins, skips long_expired, and warns naming unrevoked servers', async () => {
      const nowMs = Date.UTC(2026, 5, 1)
      const revokedTargets: string[] = []
      const summary = await revokeRecentMcpOAuthLoginsForLogout(
        {
          'ok-srv|1': {
            serverName: 'ok-srv',
            serverUrl: 'https://ok.example.com/mcp',
            accessToken: 'tok-ok',
            refreshToken: 'ref-ok',
            expiresAt: nowMs + 3600_000,
            discoveryState: {
              authorizationServerUrl: 'https://auth.ok.example.com',
            },
          },
          'fail-srv|2': {
            serverName: 'fail-srv',
            serverUrl: 'https://fail.example.com/mcp',
            accessToken: 'tok-fail',
            refreshToken: 'ref-fail',
            expiresAt: nowMs + 3600_000,
            discoveryState: {
              authorizationServerUrl: 'https://auth.fail.example.com',
            },
          },
          'no-as-srv|3': {
            serverName: 'no-as-srv',
            serverUrl: 'https://noas.example.com/mcp',
            accessToken: 'tok-noas',
            expiresAt: nowMs + 3600_000,
          },
          'old-srv|4': {
            serverName: 'old-srv',
            serverUrl: 'https://old.example.com/mcp',
            accessToken: 'tok-old',
            expiresAt: nowMs - 30 * 24 * 60 * 60 * 1000,
          },
        },
        {
          nowMs,
          revokeAtServer: async serverName => {
            revokedTargets.push(serverName)
            return serverName === 'fail-srv'
              ? 'server_revoke_failed'
              : undefined
          },
        },
      )

      expect(revokedTargets.sort()).toEqual(['fail-srv', 'ok-srv'])
      expect(summary.revokedServers).toEqual(['ok-srv'])
      expect(summary.unrevokedServers).toEqual(['fail-srv', 'no-as-srv'])

      expect(formatUnrevokedMcpLoginsWarning(['fail-srv'])).toBe(
        "Couldn't revoke the MCP sign-in for fail-srv. Its token may still work until you revoke it at that service.",
      )
      expect(formatUnrevokedMcpLoginsWarning(['fail-srv', 'no-as-srv'])).toBe(
        "Couldn't revoke 2 MCP sign-ins: fail-srv, no-as-srv. Their tokens may still work until you revoke them at each service.",
      )
      expect(
        formatUnrevokedMcpLoginsWarning([], { unreadableCredentials: true }),
      ).toContain('Any MCP sign-ins among them may still work')
    })
  })

  describe('12. #228 TaskUpdate warns when claiming a task that is still blocked', () => {
    test('returns blockedByWarning when claiming a blocked task, and omits warning once blocker completes', async () => {
      const listId = getTaskListId()
      const blockerId = await createTask(listId, {
        subject: 'Prerequisite task',
        description: 'Must finish first',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      })
      const blockedId = await createTask(listId, {
        subject: 'Downstream task',
        description: 'Waits on prerequisite',
        status: 'pending',
        blocks: [],
        blockedBy: [blockerId],
      })
      try {
        const instance = TaskUpdateTool.create({} as never)
        const res = await instance.call(
          { taskId: blockedId, status: 'in_progress', owner: 'worker-1' },
          { signal: new AbortController().signal } as never,
        )
        const resData = res.data as {
          success: boolean
          blockedByWarning?: string
        }
        expect(resData.success).toBe(true)
        expect(resData.blockedByWarning).toContain(`#${blockerId}`)
        const rendered = TaskUpdateTool.mapToolResultToToolResultBlockParam(
          res.data,
          'tu-blocked',
        )
        expect(String(rendered.content)).toContain('still blocked by')
        expect(String(rendered.content)).toContain(`#${blockerId}`)

        // Complete the blocker -> claiming again produces no warning
        await updateTask(listId, blockerId, { status: 'completed' })
        const res2 = await instance.call(
          { taskId: blockedId, owner: 'worker-2' },
          { signal: new AbortController().signal } as never,
        )
        const res2Data = res2.data as { blockedByWarning?: string }
        expect(res2Data.blockedByWarning).toBeUndefined()
      } finally {
        await deleteTask(listId, blockedId)
        await deleteTask(listId, blockerId)
      }
    })
  })

  describe('13. #117 /doctor prompt-audit covers saved memories and writing-style rules', () => {
    test('routes /doctor prompt-audit to prompt-audit scope including saved memories and sacrifice grammar rules', async () => {
      expect(isDoctorPromptAuditArgs('prompt-audit')).toBe(true)
      expect(isDoctorPromptAuditArgs('PROMPT-AUDIT focus on memory')).toBe(true)
      expect(isDoctorPromptAuditArgs('only check CLAUDE.md')).toBe(false)

      expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).toContain('memory directory')
      expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).toContain('sacrifice grammar')
      expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).not.toContain(
        'Subcommands table above',
      )
      expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).not.toContain(
        'shared/prompt-audit.md',
      )

      registerDoctorSkill()
      const doctor = getBundledSkills().find(s => s.name === 'doctor')
      expect(doctor?.type).toBe('prompt')
      if (doctor?.type !== 'prompt') return
      const blocks = await doctor.getPromptForCommand(
        'prompt-audit',
        {} as never,
      )
      const text = blocks.map(b => ('text' in b ? b.text : '')).join('\n')
      expect(text).toContain('memory directory')
      expect(text).toContain('sacrifice grammar')
    })
  })

  describe('14. #154 claude doctor Claude in Chrome section names blocking org policy key', () => {
    test('reports allow_claude_browser_extension and allowClaudeInChromeWithManagedMcp in doctor output', () => {
      const blockedByRemote = collectClaudeInChromeDoctorInfo({
        allowBrowserExtensionPolicy: false,
      })
      expect(blockedByRemote.enabled).toBe(false)
      expect(blockedByRemote.disabledByPolicyKey).toBe(
        'allow_claude_browser_extension',
      )
      expect(
        formatClaudeInChromeDoctorLines(blockedByRemote).join('\n'),
      ).toContain('allow_claude_browser_extension')

      const blockedByManagedMcp = collectClaudeInChromeDoctorInfo({
        allowBrowserExtensionPolicy: true,
        hasManagedMcpConfig: true,
        allowClaudeInChromeWithManagedMcp: false,
      })
      expect(blockedByManagedMcp.enabled).toBe(false)
      expect(blockedByManagedMcp.disabledByPolicyKey).toBe(
        'allowClaudeInChromeWithManagedMcp',
      )

      const stubDiag: DiagnosticInfo = {
        installationType: 'native',
        version: '2.1.357',
        installationPath: '/usr/local/bin/claude',
        invokedBinary: '/usr/local/bin/claude',
        configInstallMethod: 'native',
        autoUpdates: 'enabled',
        hasUpdatePermissions: true,
        lastUpdateResult: null,
        multipleInstallations: [],
        warnings: [],
        ripgrepStatus: {
          working: true,
          mode: 'builtin',
          systemPath: null,
          note: null,
        },
      }
      const lines = formatDoctorDiagnosticSections({
        diagnostic: stubDiag,
        channel: 'latest',
        settingsErrors: [],
        envIssues: [],
        claudeInChrome: blockedByManagedMcp,
      })
      const rendered = lines.join('\n')
      expect(rendered).toContain('Claude in Chrome')
      expect(rendered).toContain('allowClaudeInChromeWithManagedMcp')
    })
  })

  describe('15. #155 claude doctor Windows sandbox paths on macOS/Linux & managed sandbox.enabled: false', () => {
    test('warns for Windows-style sandbox paths on macOS/Linux and managed sandbox.enabled: false override', () => {
      expect(isWindowsStyleSandboxPath('C:\\Users\\alice\\repo')).toBe(true)
      expect(isWindowsStyleSandboxPath('\\\\fileserver\\share')).toBe(true)
      expect(isWindowsStyleSandboxPath('/Users/alice/repo')).toBe(false)

      const macWarnings = detectSandboxSettingsDoctorWarnings({
        platform: 'macos',
        sources: {
          userSettings: {
            sandbox: {
              enabled: true,
              filesystem: {
                allowWrite: ['C:\\Users\\alice\\work', '/tmp/ok'],
              },
            },
          },
          policySettings: {
            sandbox: { enabled: false },
          },
        },
      })
      expect(
        macWarnings.some(w => w.issue.includes('Windows-style sandbox paths')),
      ).toBe(true)
      expect(
        macWarnings.some(w => w.issue.includes('sandbox.enabled: false')),
      ).toBe(true)

      // On Windows, Windows-style paths do NOT trigger the macOS/Linux warning
      const winWarnings = detectSandboxSettingsDoctorWarnings({
        platform: 'windows',
        sources: {
          userSettings: {
            sandbox: {
              enabled: true,
              filesystem: { allowWrite: ['C:\\Users\\alice\\work'] },
            },
          },
        },
      })
      expect(
        winWarnings.some(w => w.issue.includes('Windows-style sandbox paths')),
      ).toBe(false)
    })
  })

  describe('16. #273 Doctor warnings for macOS fseventsd memory and slow bare shell startup', () => {
    test('detects high fseventsd memory and slow bare shell start without startup files', async () => {
      expect(parseFseventsdMemoryMb('COMMAND MEM\nfseventsd 1536M\n')).toBe(
        1536,
      )
      expect(parseFseventsdMemoryMb('COMMAND MEM\nfseventsd 2G\n')).toBe(2048)

      const highMemWarn = await detectMacOsFseventsdMemoryWarning({
        platform: 'macos',
        runTop: async () => 'COMMAND MEM\nfseventsd 1800M\n',
      })
      expect(highMemWarn?.issue).toContain('fseventsd')
      expect(highMemWarn?.fix).toContain('sudo killall fseventsd')

      const okMemWarn = await detectMacOsFseventsdMemoryWarning({
        platform: 'macos',
        runTop: async () => 'COMMAND MEM\nfseventsd 120M\n',
      })
      expect(okMemWarn).toBeNull()

      expect(getBareShellStartupArgs('/bin/zsh')).toEqual({
        cmd: '/bin/zsh',
        args: ['-f', '-c', ''],
      })
      expect(getBareShellStartupArgs('/bin/bash')).toEqual({
        cmd: '/bin/bash',
        args: ['--norc', '--noprofile', '-c', ''],
      })

      const slowShellWarn = await detectSlowBareShellStartupWarning({
        platform: 'macos',
        runs: 3,
        measureOnce: async () => 240,
      })
      expect(slowShellWarn?.issue).toContain(
        'Shell start, without startup files',
      )
      expect(slowShellWarn?.issue).toContain('240 ms')
      expect(slowShellWarn?.fix).toContain('IT team')

      const fastShellWarn = await detectSlowBareShellStartupWarning({
        platform: 'macos',
        runs: 3,
        measureOnce: async () => 35,
      })
      expect(fastShellWarn).toBeNull()
    })
  })

  describe('17. #153 Claude Opus 4.1 retirement warnings on Bedrock and Vertex', () => {
    test('reports Bedrock January 8, 2027 and Vertex September 14, 2026 retirement dates', () => {
      const oct2026 = Date.UTC(2026, 9, 1) // October 1, 2026

      const bedrockInfo = getDeprecatedModelInfo(
        'anthropic.claude-opus-4-1-20250805-v1:0',
        oct2026,
        'bedrock',
      )
      expect(bedrockInfo.isDeprecated).toBe(true)
      if (bedrockInfo.isDeprecated) {
        expect(bedrockInfo.retirementDate).toBe('January 8, 2027')
        expect(bedrockInfo.isPast).toBe(false)
      }
      expect(
        getModelDeprecationWarning(
          'claude-opus-4-1-20250805',
          oct2026,
          'bedrock',
        ),
      ).toContain('January 8, 2027')

      const vertexInfo = getDeprecatedModelInfo(
        'claude-opus-4-1@20250805',
        oct2026,
        'vertex',
      )
      expect(vertexInfo.isDeprecated).toBe(true)
      if (vertexInfo.isDeprecated) {
        expect(vertexInfo.retirementDate).toBe('September 14, 2026')
        expect(vertexInfo.isPast).toBe(true)
      }
      expect(
        getModelDeprecationWarning(
          'claude-opus-4-1@20250805',
          oct2026,
          'vertex',
        ),
      ).toContain('was retired on September 14, 2026')
    })
  })

  describe('18. #336 /mcp lists pending and rejected project .mcp.json servers with remediation', () => {
    test('collects pending and rejected project servers not loaded and provides actionable guidance', () => {
      const unapproved = getUnapprovedProjectMcpServers(
        new Set(['approved-srv']),
        {
          projectServers: {
            'approved-srv': { command: 'echo' },
            'pending-srv': { command: 'echo' },
            'rejected-srv': { command: 'echo' },
          },
          getStatus: name =>
            name === 'approved-srv'
              ? 'approved'
              : name === 'rejected-srv'
                ? 'rejected'
                : 'pending',
        },
      )
      expect(unapproved).toEqual([
        { name: 'pending-srv', status: 'pending' },
        { name: 'rejected-srv', status: 'rejected' },
      ])
      expect(formatUnapprovedProjectServerAction('rejected')).toContain(
        'claude mcp reset-project-choices',
      )
      expect(formatUnapprovedProjectServerAction('pending')).toContain(
        'pending approval',
      )
    })
  })

  describe('19. #350 claude plugin list --json shows ${user_config.*} for .mcpb/.dxt servers', () => {
    test('builds ${user_config.*} placeholders and preserves them when loading .mcpb bundles', async () => {
      const placeholders = buildUserConfigPlaceholders({
        api_token: {
          type: 'string',
          title: 'API Token',
          required: true,
          sensitive: true,
        },
        endpoint: { type: 'string', title: 'Endpoint', required: false },
      })
      expect(placeholders).toEqual({
        api_token: '${user_config.api_token}',
        endpoint: '${user_config.endpoint}',
      })

      const pluginDir = makeTempDir('mcpb-placeholders-')
      const manifest = {
        manifest_version: '0.2',
        name: 'bundle-srv',
        version: '1.0.0',
        description: 'Test bundle',
        author: { name: 'Tester' },
        server: {
          type: 'node',
          entry_point: 'server.js',
          mcp_config: {
            command: 'node',
            args: ['${__dirname}/server.js'],
            env: {
              API_TOKEN: '${user_config.api_token}',
            },
          },
        },
        user_config: {
          api_token: {
            type: 'string',
            title: 'API Token',
            description: 'Token for bundle server',
            required: true,
            sensitive: true,
          },
        },
      }
      const zipped = zipSync({
        'manifest.json': new TextEncoder().encode(JSON.stringify(manifest)),
        'server.js': new TextEncoder().encode('console.log("ok")'),
      })
      writeFileSync(join(pluginDir, 'srv.mcpb'), zipped)

      const loaded = await loadMcpbFile(
        './srv.mcpb',
        pluginDir,
        'demo@local',
        undefined,
        undefined,
        undefined,
        { preserveUserConfigPlaceholders: true },
      )
      expect('status' in loaded).toBe(false)
      if (!('status' in loaded)) {
        const cfg = loaded.mcpConfig as { env?: Record<string, string> }
        expect(cfg.env?.API_TOKEN).toBe('${user_config.api_token}')
      }
    })
  })
})
