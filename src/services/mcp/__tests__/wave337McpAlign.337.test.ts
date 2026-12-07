/**
 * Behavioral regression tests for Wave 2C MCP 2.1.335–2.1.337 1:1 alignment:
 * #1, #38, #46, #55, #77, #80, #87, #143, #311, #337, #349, #397.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildCustomConnectorAddUrl,
  hasSecretInUrl,
  isLocalPrivateOrIpv6Url,
  MCP_ADD_WEB_LOCAL_ADDRESS_ERROR,
  validateMcpAddWebInputs,
} from '../mcpAddWeb.js'
import {
  COMPUTER_USE_FIRST_USE_OPTIONS,
  COMPUTER_USE_FIRST_USE_TITLE,
  COMPUTER_USE_FIRST_USE_WARNINGS,
  isComputerUseGrandfathered,
  needsComputerUseFirstUseConsent,
} from '../../../components/mcp/ComputerUseFirstUseDialog.js'
import { planMcpInlineToggle } from '../../../commands/mcp/mcp.js'
import {
  evaluateLiveMcpServerActionGuard,
  resetSerializedMcpServerActionsForTests,
  runSerializedMcpServerAction,
} from '../../../components/mcp/utils/liveServerActionGuard.js'
import {
  computeRefreshMarginSeconds,
  computeTokenReceivedAt,
  ServedSignInsTracker,
  UnrefreshedTokenMarginTracker,
} from '../auth.js'
import {
  buildMcpServerHookDetails,
  isBuiltInHostAnthropicMcpServer,
} from '../client/errorsAndKeys.js'
import {
  isBuiltInArtifactsMcpServer,
  projectEnterpriseAdminConsoleMcpPolicy,
} from '../config.js'
import type { MCPServerConnection } from '../types.js'

const srcRoot = join(import.meta.dir, '../../..')

describe('Wave 2C MCP 2.1.335–2.1.337 alignment', () => {
  describe('#1 claude mcp add --web validation & gate', () => {
    test('rejects when feature flag is off with local config guidance', () => {
      const res = validateMcpAddWebInputs({
        name: 'my-mcp',
        url: 'https://mcp.example.com/mcp',
        featureEnabled: false,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toBe('feature_disabled')
        expect(res.message).toContain('--transport http')
      }
    })

    test('rejects unsupported flags', () => {
      const res = validateMcpAddWebInputs({
        name: 'my-mcp',
        url: 'https://mcp.example.com/mcp',
        featureEnabled: true,
        unsupportedOptions: ['--header', '--env'],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toBe('unsupported_option')
        expect(res.message).toContain('--header, --env')
      }
    })

    test('validates name length, trim, and hidden characters', () => {
      expect(
        validateMcpAddWebInputs({
          name: ' leading',
          url: 'https://mcp.example.com/mcp',
          featureEnabled: true,
        }).ok,
      ).toBe(false)
      expect(
        validateMcpAddWebInputs({
          name: 'a'.repeat(129),
          url: 'https://mcp.example.com/mcp',
          featureEnabled: true,
        }).ok,
      ).toBe(false)
      expect(
        validateMcpAddWebInputs({
          name: 'ok\u200bname',
          url: 'https://mcp.example.com/mcp',
          featureEnabled: true,
        }).ok,
      ).toBe(false)
    })

    test('rejects local, private, .local, and IPv6 addresses', () => {
      for (const bad of [
        'https://localhost/mcp',
        'https://foo.local/mcp',
        'https://127.0.0.1/mcp',
        'https://10.0.0.1/mcp',
        'https://192.168.1.5/mcp',
        'https://[::1]/mcp',
        'http://127.0.0.1:8080/mcp',
      ]) {
        const res = validateMcpAddWebInputs({
          name: 'srv',
          url: bad,
          featureEnabled: true,
        })
        expect(res.ok).toBe(false)
        if (!res.ok) {
          expect(res.reason).toBe('local_address')
          expect(res.message).toBe(MCP_ADD_WEB_LOCAL_ADDRESS_ERROR)
        }
      }
      expect(isLocalPrivateOrIpv6Url(new URL('https://mcp.example.com'))).toBe(
        false,
      )
    })

    test('rejects secrets in URL query or path', () => {
      const res = validateMcpAddWebInputs({
        name: 'srv',
        url: 'https://mcp.example.com/mcp?api_key=supersecret123',
        featureEnabled: true,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.reason).toBe('secret_in_url')
        expect(res.message).toContain('browser history')
      }
      expect(
        hasSecretInUrl(
          'https://mcp.example.com/mcp?token=abc',
          new URL('https://mcp.example.com/mcp?token=abc'),
        ),
      ).toBe(true)
    })

    test('accepts valid HTTPS public URL and builds handoff link', () => {
      const res = validateMcpAddWebInputs({
        name: 'sentry',
        url: 'https://mcp.sentry.dev/mcp',
        featureEnabled: true,
      })
      expect(res.ok).toBe(true)
      const handoff = buildCustomConnectorAddUrl(
        'sentry',
        'https://mcp.sentry.dev/mcp',
      )
      expect(handoff).toContain('claude.ai/customize/connectors')
      expect(handoff).toContain('modal=add-custom-connector')
      expect(handoff).toContain('connectorName=sentry')
      expect(handoff).toContain(
        'connectorUrl=https%3A%2F%2Fmcp.sentry.dev%2Fmcp',
      )
    })
  })

  describe('#38 ElicitationDialog optional empty string with minLength', () => {
    test('unsets optional field with minLength and always clears validation error', () => {
      const src = readFileSync(
        join(srcRoot, 'components/mcp/ElicitationDialog.tsx'),
        'utf8',
      )
      expect(src).toContain(
        "const hasMinLength = 'minLength' in schema && Boolean(schema.minLength);",
      )
      expect(src).toContain(
        "setField(fieldName, hasMinLength ? undefined : '');",
      )
      expect(src).toContain('updateValidationError(fieldName);')
    })
  })

  describe('#46 /context deferred MCP tools respect tool-search refusal', () => {
    test('analyzeContext tags mcp_tools_deferred with kind deferred and gates on toolSearch enabled', () => {
      const analyzeSrc = readFileSync(
        join(srcRoot, 'utils/analyzeContext.ts'),
        'utf8',
      )
      expect(analyzeSrc).toContain("id: 'mcp_tools_deferred'")
      expect(analyzeSrc).toContain("kind: 'deferred'")
      expect(analyzeSrc).toContain('!isToolSearchSessionLatchedOff()')
      const ctxSrc = readFileSync(
        join(srcRoot, 'commands/context/context-noninteractive.ts'),
        'utf8',
      )
      expect(ctxSrc).toContain("cat.id === 'mcp_tools_deferred'")
    })
  })

  describe('#55 MCP OAuth half-lifetime refresh margin & UnrefreshedTokenMarginTracker', () => {
    test('5-minute token gets 150s half-lifetime margin; 60s token clamps to 30s; 1h token keeps 300s', () => {
      const now = 1_700_000_000_000
      expect(
        computeRefreshMarginSeconds({
          receivedAt: now,
          expiresAt: now + 300_000,
        }),
      ).toBe(150)
      expect(
        computeRefreshMarginSeconds({
          receivedAt: now,
          expiresAt: now + 40_000,
        }),
      ).toBe(30)
      expect(
        computeRefreshMarginSeconds({
          receivedAt: now,
          expiresAt: now + 3_600_000,
        }),
      ).toBe(300)
      expect(computeRefreshMarginSeconds({ expiresAt: now + 300_000 })).toBe(
        300,
      )
    })

    test('computeTokenReceivedAt only records receivedAt for tokens < 600s', () => {
      expect(computeTokenReceivedAt(300)).toBeNumber()
      expect(computeTokenReceivedAt(599)).toBeNumber()
      expect(computeTokenReceivedAt(600)).toBeUndefined()
      expect(computeTokenReceivedAt(3600)).toBeUndefined()
      expect(computeTokenReceivedAt(undefined)).toBeUndefined()
    })

    test('UnrefreshedTokenMarginTracker falls back to 300s when token refused or refresh failed', () => {
      const tracker = new UnrefreshedTokenMarginTracker()
      const now = 1_700_000_000_000
      const entry = {
        accessToken: 'tok-5min',
        receivedAt: now,
        expiresAt: now + 300_000,
      }
      tracker.noteServed('tok-5min')
      expect(tracker.marginSeconds(entry)).toBe(150)

      tracker.noteRefused('tok-5min')
      expect(tracker.marginSeconds(entry)).toBe(300)

      const entry2 = {
        accessToken: 'tok-5min-2',
        receivedAt: now,
        expiresAt: now + 300_000,
      }
      tracker.noteServed('tok-5min-2')
      tracker.noteRefreshFailed('tok-5min-2')
      expect(tracker.marginSeconds(entry2)).toBe(300)
    })
  })

  describe('#77 & #397 Enterprise Admin Console localStdioEnabled & built-in Artifacts exemption', () => {
    test('#77 localStdioEnabled === false projects wildcard serverUrl allowlist + allowManagedMcpServersOnly', () => {
      const projected = projectEnterpriseAdminConsoleMcpPolicy({
        localStdioEnabled: false,
      })
      expect(projected).toEqual({
        strictPluginOnlyCustomization: ['mcp'],
        allowedMcpServers: [{ serverUrl: '*' }],
        allowManagedMcpServersOnly: true,
      })

      const allowed = projectEnterpriseAdminConsoleMcpPolicy({
        localStdioEnabled: true,
      })
      expect(allowed).toEqual({
        strictPluginOnlyCustomization: ['mcp'],
      })
    })

    test('#397 identifies built-in claude-artifacts server for allowedMcpServers exemption', () => {
      expect(isBuiltInArtifactsMcpServer('claude-artifacts')).toBe(true)
      expect(isBuiltInArtifactsMcpServer('my-custom-server')).toBe(false)
      expect(
        isBuiltInArtifactsMcpServer('artifacts', {
          type: 'http',
          url: 'https://claude.ai/mcp',
          built_in: true,
        } as unknown as Parameters<typeof isBuiltInArtifactsMcpServer>[1]),
      ).toBe(true)
    })
  })

  describe('#80 ComputerUseFirstUseDialog on macOS', () => {
    test('has exact gold title, 3 warning paragraphs, options, and macOS gate', () => {
      expect(COMPUTER_USE_FIRST_USE_TITLE).toBe('Turn on computer use?')
      expect(COMPUTER_USE_FIRST_USE_WARNINGS).toHaveLength(3)
      expect(COMPUTER_USE_FIRST_USE_WARNINGS[0]).toContain(
        'even if your device is locked',
      )
      expect(COMPUTER_USE_FIRST_USE_WARNINGS[1]).toContain(
        'changing or deleting files anywhere',
      )
      expect(COMPUTER_USE_FIRST_USE_WARNINGS[2]).toContain(
        'tricked by websites and docs',
      )
      expect(COMPUTER_USE_FIRST_USE_OPTIONS.map(o => o.value)).toEqual([
        'not_now',
        'turn_off',
        'turn_on',
      ])
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          alreadyAccepted: false,
        }),
      ).toBe(true)
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          alreadyAccepted: true,
        }),
      ).toBe(false)
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'linux',
          alreadyAccepted: false,
        }),
      ).toBe(false)
    })

    test('#80 grandfathers pre-2.1.335 users with computer-use in project enabledMcpServers and respects explicit turn-off', () => {
      // Fresh user: no choices, no enabled project -> needs consent
      expect(
        isComputerUseGrandfathered({
          projects: { '/tmp/a': { enabledMcpServers: ['github'] } as never },
        }),
      ).toBe(false)
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          config: {
            projects: { '/tmp/a': { enabledMcpServers: ['github'] } as never },
          },
        }),
      ).toBe(true)

      // Pre-2.1.335 existing user: computer-use already enabled in a project, no computerUseChoices yet -> grandfathered!
      const grandfatheredConfig = {
        projects: {
          '/tmp/existing': {
            enabledMcpServers: ['computer-use'],
          } as never,
        },
      }
      expect(isComputerUseGrandfathered(grandfatheredConfig)).toBe(true)
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          config: grandfatheredConfig,
        }),
      ).toBe(false)

      // Explicitly turned off overrides grandfathering -> requires consent again
      const turnedOffConfig = {
        userID: 'u1',
        computerUseChoices: { u1: 'off' as const },
        projects: {
          '/tmp/existing': {
            enabledMcpServers: ['computer-use'],
          } as never,
        },
      }
      expect(isComputerUseGrandfathered(turnedOffConfig)).toBe(false)
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          config: turnedOffConfig,
        }),
      ).toBe(true)

      // Explicitly turned on via computerUseChoices -> does not re-prompt
      expect(
        needsComputerUseFirstUseConsent('computer-use', {
          platform: 'darwin',
          config: {
            userID: 'u1',
            computerUseChoices: { u1: 'on' as const },
          },
        }),
      ).toBe(false)
    })

    test('#80 gates /mcp enable computer-use and /mcp enable all behind first-use consent dialog before toggling', () => {
      const cuDisabled = {
        name: 'computer-use',
        type: 'disabled',
        config: { type: 'stdio', command: 'cu' },
      } as unknown as MCPServerConnection
      const cuConnected = {
        name: 'computer-use',
        type: 'connected',
        config: { type: 'stdio', command: 'cu' },
      } as unknown as MCPServerConnection
      const ghDisabled = {
        name: 'github',
        type: 'disabled',
        config: { type: 'stdio', command: 'gh' },
      } as unknown as MCPServerConnection

      // /mcp enable computer-use when consent needed -> returns consent plan, NOT direct toggle
      const singleNeedsConsent = planMcpInlineToggle({
        action: 'enable',
        target: 'computer-use',
        clients: [cuDisabled, ghDisabled],
        needsConsent: name => name === 'computer-use',
      })
      expect(singleNeedsConsent.kind).toBe('consent')
      if (singleNeedsConsent.kind === 'consent') {
        expect(singleNeedsConsent.mode).toBe('single')
        if (singleNeedsConsent.mode === 'single') {
          expect(singleNeedsConsent.server.name).toBe('computer-use')
        }
      }

      // /mcp enable computer-use when grandfathered -> direct toggle
      const singleGrandfathered = planMcpInlineToggle({
        action: 'enable',
        target: 'computer-use',
        clients: [cuDisabled],
        needsConsent: () => false,
      })
      expect(singleGrandfathered.kind).toBe('toggle')

      // /mcp enable all when computer-use is disabled & needs consent -> returns consent plan for all
      const allNeedsConsent = planMcpInlineToggle({
        action: 'enable',
        target: 'all',
        clients: [cuDisabled, ghDisabled],
        needsConsent: name => name === 'computer-use',
      })
      expect(allNeedsConsent.kind).toBe('consent')
      if (
        allNeedsConsent.kind === 'consent' &&
        allNeedsConsent.mode === 'all'
      ) {
        expect(allNeedsConsent.servers.map(s => s.name)).toEqual([
          'computer-use',
          'github',
        ])
      }

      // /mcp enable all when computer-use is already connected -> direct toggle for other disabled servers
      const allCuAlreadyEnabled = planMcpInlineToggle({
        action: 'enable',
        target: 'all',
        clients: [cuConnected, ghDisabled],
        needsConsent: name => name === 'computer-use',
      })
      expect(allCuAlreadyEnabled.kind).toBe('toggle')
      if (
        allCuAlreadyEnabled.kind === 'toggle' &&
        allCuAlreadyEnabled.mode === 'all'
      ) {
        expect(allCuAlreadyEnabled.servers.map(s => s.name)).toEqual(['github'])
      }

      // /mcp disable never prompts first-use consent
      const disableCu = planMcpInlineToggle({
        action: 'disable',
        target: 'computer-use',
        clients: [cuConnected],
        needsConsent: () => true,
      })
      expect(disableCu.kind).toBe('toggle')

      // Verify MCPToggle renders ComputerUseFirstUseDialog when pendingConsent is set
      const mcpCmdSrc = readFileSync(
        join(srcRoot, 'commands/mcp/mcp.tsx'),
        'utf8',
      )
      expect(mcpCmdSrc).toContain(
        '<ComputerUseFirstUseDialog onAnswer={handleConsentAnswer} />',
      )
    })
  })

  describe('#87 /mcp enable and /mcp disable require explicit server or all', () => {
    test('argumentHint requires (<server>|all) and bare enable/disable falls through to MCPSettings', () => {
      const idxSrc = readFileSync(
        join(srcRoot, 'commands/mcp/index.ts'),
        'utf8',
      )
      expect(idxSrc).toContain(
        "argumentHint: '[reconnect|enable|disable (<server>|all)]'",
      )
      const cmdSrc = readFileSync(join(srcRoot, 'commands/mcp/mcp.tsx'), 'utf8')
      expect(cmdSrc).toContain('if (target)')
      expect(cmdSrc).toContain('return <MCPSettings onComplete={onDone} />;')
    })
  })

  describe('#143 Non-blocking fire-and-forget _startOrAuthSse on HTTP 202', () => {
    test('NonBlockingInitSseStreamableHTTPTransport is exported and wired in connectTransports', () => {
      const src = readFileSync(
        join(srcRoot, 'services/mcp/client/connectTransports.ts'),
        'utf8',
      )
      expect(src).toContain(
        'export class NonBlockingInitSseStreamableHTTPTransport extends StreamableHTTPClientTransport',
      )
      expect(src).toContain("method === 'notifications/initialized'")
      expect(src).toContain('new NonBlockingInitSseStreamableHTTPTransport(')
    })
  })

  describe('#311 built_in on MCP server hook details', () => {
    test('stamps built_in: true only for host-provided Anthropic built-in servers', () => {
      expect(
        isBuiltInHostAnthropicMcpServer({
          dataFlowServerGiven: { type: 'anthropic' },
          serverProvenance: 'desktop',
        }),
      ).toBe(true)
      expect(
        isBuiltInHostAnthropicMcpServer({
          dataFlowServerGiven: { type: 'anthropic' },
          serverProvenance: 'user',
        }),
      ).toBe(false)
      expect(
        buildMcpServerHookDetails({
          serverName: 'claude-artifacts',
          toolName: 'publish',
          scope: 'dynamic',
          dataFlowServerGiven: { type: 'anthropic' },
          serverProvenance: 'vscode',
        }),
      ).toEqual({
        mcp_server: {
          name: 'claude-artifacts',
          scope: 'dynamic',
          built_in: true,
        },
      })
      expect(
        buildMcpServerHookDetails({
          serverName: 'custom',
          toolName: 'run',
        }),
      ).toEqual({
        mcp_server: { name: 'custom' },
      })
    })
  })

  describe('#337 ServedSignInsTracker preserves concurrent session sign-in', () => {
    test('refuses clearing stored token when another session wrote a newer access token', () => {
      const tracker = new ServedSignInsTracker()
      tracker.served('srv|https://a', 100, 'old-access', 'old-refresh')
      expect(
        tracker.canClearStoredToken('srv|https://a', {
          accessToken: 'old-access',
          refreshToken: 'old-refresh',
        }),
      ).toBe(true)
      expect(
        tracker.canClearStoredToken('srv|https://a', {
          accessToken: 'new-access-from-vscode',
          refreshToken: 'old-refresh',
        }),
      ).toBe(false)
      tracker.recordClear('srv|https://a', 200)
      expect(tracker.wasClearedAtOrAfter('srv|https://a', 150)).toBe(true)
      expect(tracker.wasClearedAtOrAfter('srv|https://a', 250)).toBe(false)
    })
  })

  describe('#349 Stale-server guard & action serialization in /mcp', () => {
    test('guards against removed server, already-in-state, and changed URL', () => {
      const liveClients = [
        {
          name: 'srv',
          type: 'connected',
          config: { type: 'http', url: 'https://new.example.com/mcp' },
        },
      ] as unknown as MCPServerConnection[]

      expect(
        evaluateLiveMcpServerActionGuard(liveClients, 'missing', 'enable')
          .proceed,
      ).toBe(false)
      const alreadyEnabled = evaluateLiveMcpServerActionGuard(
        liveClients,
        'srv',
        'enable',
      )
      expect(alreadyEnabled.proceed).toBe(false)
      if (!alreadyEnabled.proceed) {
        expect(alreadyEnabled.reason).toBe('already-in-state')
      }

      const urlChanged = evaluateLiveMcpServerActionGuard(
        liveClients,
        'srv',
        'clear-auth',
        { type: 'http', url: 'https://old.example.com/mcp' },
      )
      expect(urlChanged.proceed).toBe(false)
      if (!urlChanged.proceed) {
        expect(urlChanged.reason).toBe('config-changed')
      }

      const validDisable = evaluateLiveMcpServerActionGuard(
        liveClients,
        'srv',
        'disable',
      )
      expect(validDisable.proceed).toBe(true)
    })

    test('serializes concurrent actions per server name', async () => {
      resetSerializedMcpServerActionsForTests()
      const order: string[] = []
      const p1 = runSerializedMcpServerAction('srv', 'enable', async () => {
        order.push('enable:start')
        await new Promise(r => setTimeout(r, 20))
        order.push('enable:end')
        return 'enabled'
      })
      const p2 = runSerializedMcpServerAction('srv', 'disable', async () => {
        order.push('disable:start')
        order.push('disable:end')
        return 'disabled'
      })
      expect(await Promise.all([p1, p2])).toEqual(['enabled', 'disabled'])
      expect(order).toEqual([
        'enable:start',
        'enable:end',
        'disable:start',
        'disable:end',
      ])
    })
  })
})
