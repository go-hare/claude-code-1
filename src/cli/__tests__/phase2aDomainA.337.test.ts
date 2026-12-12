import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Command as CommanderCommand } from '@commander-js/extra-typings'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  registerAgentAutonomyCommands,
  runUltrareviewCliAction,
} from '../commands/agentAutonomyCommands.js'
import {
  AGENTS_FILE_REQUIRES_PRINT_ERROR,
  getSessionFallbackModelChain,
  isInlineJsonAgentsArg,
  resolveAgentsCliInput,
  resolveCliFallbackModelChain,
  setSessionFallbackModelChain,
} from '../main/defaultAction.js'
import {
  CLI_DISPLAY_PERMISSION_MODES,
  parsePermissionModeCliArg,
  registerRootOptions,
} from '../main/rootOptions.js'
import { stripProtectedExtraBodyFields } from '../../services/api/claude/requestParams.js'
import { createParamsFromContext } from '../../services/api/claude/requestParamsBuilder.js'
import type { ApiRequestAdaptationState } from '../../services/api/claude/types.js'
import { getAnthropicClient } from '../../services/api/client.js'
import {
  checkPinnedFoundryKeyOffItsResource,
  refusePinnedFoundryKeyOffItsResource,
  resetPinnedFoundryKeyStateForTests,
} from '../../utils/auth/foundryPinnedKey.js'
import {
  isAutoModeAllowlistedTool,
  shouldClassifyAskUserQuestionInAutoMode,
} from '../../utils/permissions/classifierDecision.js'
import { resetSessionHostForTests } from '../../utils/sessionHost.js'
import {
  acceptStoredProgramPath,
  getPendingProgramNotices,
  getStoredProgramPath,
  isStoredProgramSupported,
  recordStoredProgramNotice,
  resetStoredProgramsStateForTests,
  resolveAndPinStoredPrograms,
  runAcceptProgramCommand,
} from '../../utils/storedPrograms.js'
import {
  buildSystemPromptSnapshotKey,
  getSystemPromptSnapshot,
  invalidateSystemPromptSnapshot,
  isSystemPromptSnapshotEnabled,
  recordOrReplaySystemPromptSnapshot,
  setSystemPromptSnapshotOption,
} from '../../utils/systemPromptSnapshot.js'

const REPO_ROOT = join(import.meta.dir, '../../..')

const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'CLAUDE_CODE_USE_FOUNDRY',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION',
  'CLAUDE_CODE_EXTRA_BODY',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_SESSION_KIND',
] as const

let tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  if (!('MACRO' in globalThis)) {
    ;(globalThis as Record<string, unknown>).MACRO = { VERSION: '2.1.337' }
  }
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  resetSessionHostForTests()
  resetPinnedFoundryKeyStateForTests()
  resetStoredProgramsStateForTests()
  invalidateSystemPromptSnapshot()
  setSystemPromptSnapshotOption(undefined)
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const prev = savedEnv[key]
    if (prev === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prev
    }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs = []
  resetSessionHostForTests()
})

// ---------------------------------------------------------------------------
// #1: claude ultrareview [target] real handler
// ---------------------------------------------------------------------------
describe('#1 claude ultrareview [target] real handler', () => {
  test('refuses untrusted workspace without launching review', async () => {
    let launched = false
    let stderr = ''
    const code = await runUltrareviewCliAction(
      '42',
      { trustWorkspace: false },
      [],
      {
        argv: ['node', 'claude', 'ultrareview', '42'],
        writeStderr: text => {
          stderr += text
        },
        checkTrust: () => ({
          trusted: false,
          reason: 'workspace_not_trusted',
          message: 'Workspace is not trusted.',
        }),
        checkOverage: async () => ({ kind: 'proceed', billingNote: '' }),
        launchReview: async () => {
          launched = true
          return null
        },
      },
    )
    expect(code).toBe(1)
    expect(launched).toBe(false)
    expect(stderr).toContain('Workspace is not trusted.')
  })

  test('invokes launchRemoteReview with target and prints launch result', async () => {
    let capturedTarget: string | undefined
    let capturedInvocation: string | undefined
    let stdout = ''
    const code = await runUltrareviewCliAction(
      '123',
      { trustWorkspace: true, timeout: '30', post: true },
      [],
      {
        argv: [
          'node',
          'claude',
          'ultrareview',
          '123',
          '--post',
          '--trust-workspace',
        ],
        writeStdout: text => {
          stdout += text
        },
        checkTrust: () => ({ trusted: true }),
        checkOverage: async () => ({
          kind: 'proceed',
          billingNote: 'Included',
        }),
        launchReview: async (args, _ctx, _note, options) => {
          capturedTarget = args
          capturedInvocation = options?.invocation
          return [
            {
              type: 'text',
              text: 'Ultrareview launched for PR #123 (~10–20 min, runs in the cloud).',
            },
          ]
        },
      },
    )
    expect(code).toBe(0)
    expect(capturedTarget).toBe('123')
    expect(capturedInvocation).toBe('claude ultrareview')
    expect(stdout).toContain('Ultrareview launched for PR #123')
  })

  test('supports --json output and --no-post overriding --post', async () => {
    let stdout = ''
    const code = await runUltrareviewCliAction(
      'main',
      { json: true, post: true, timeout: '60', trustWorkspace: true },
      [],
      {
        argv: [
          'node',
          'claude',
          'ultrareview',
          'main',
          '--post',
          '--no-post',
          '--json',
        ],
        writeStdout: text => {
          stdout += text
        },
        checkTrust: () => ({ trusted: true }),
        checkOverage: async () => ({ kind: 'proceed', billingNote: '' }),
        launchReview: async () => [
          {
            type: 'text',
            text: 'Ultrareview launched for feature -> main.',
          },
        ],
      },
    )
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout) as {
      status: string
      target: string
      post: boolean
      timeoutMinutes: number
      message: string
    }
    expect(parsed.status).toBe('launched')
    expect(parsed.target).toBe('main')
    expect(parsed.post).toBe(false)
    expect(parsed.timeoutMinutes).toBe(60)
  })

  test('rejects eval-only flags when target is not eval', async () => {
    let stderr = ''
    const code = await runUltrareviewCliAction('42', { list: 'prs.txt' }, [], {
      writeStderr: text => {
        stderr += text
      },
    })
    expect(code).toBe(1)
    expect(stderr).toContain("error: unknown option '--list'")
  })

  test('rejects incompatible flags under eval target', async () => {
    let stderr = ''
    const code = await runUltrareviewCliAction(
      'eval',
      { json: true },
      ['101'],
      {
        writeStderr: text => {
          stderr += text
        },
      },
    )
    expect(code).toBe(1)
    expect(stderr).toContain("don't work with eval")
  })

  test('returns exit code 1 when overage gate blocks launch', async () => {
    let stderr = ''
    const code = await runUltrareviewCliAction('42', {}, [], {
      writeStderr: text => {
        stderr += text
      },
      checkTrust: () => ({ trusted: true }),
      checkOverage: async () => ({
        kind: 'not-enabled',
      }),
      launchReview: async () => {
        throw new Error('should not launch')
      },
    })
    expect(code).toBe(1)
    expect(stderr).toContain('Enable Extra Usage')
  })
})

// ---------------------------------------------------------------------------
// #2: --permission-mode manual & --inherit-permission-mode manual + Help Surface
// ---------------------------------------------------------------------------
describe('#2 --permission-mode manual and CLI help surface', () => {
  test('accepts both manual and default for --permission-mode and --inherit-permission-mode', () => {
    const parse = (args: string[]) => {
      const program = new CommanderCommand().exitOverride()
      registerRootOptions(program)
      program.parse(args, { from: 'user' })
      return program.opts() as Record<string, unknown>
    }

    expect(parse(['--permission-mode', 'manual']).permissionMode).toBe('manual')
    expect(parse(['--permission-mode', 'default']).permissionMode).toBe(
      'default',
    )
    expect(
      parse(['--inherit-permission-mode', 'manual']).inheritPermissionMode,
    ).toBe('manual')
    expect(
      parse(['--inherit-permission-mode', 'default']).inheritPermissionMode,
    ).toBe('default')
  })

  test('rejects unknown permission mode displaying manual in allowed choices', () => {
    expect(CLI_DISPLAY_PERMISSION_MODES).toContain('manual')
    expect(CLI_DISPLAY_PERMISSION_MODES).not.toContain('default')
    expect(() => parsePermissionModeCliArg('nonexistent')).toThrow(
      /Allowed choices are .*\bmanual\b/,
    )
  })

  test('help includes --exclude-dynamic-system-prompt-sections, --system-prompt-snapshot, and updated auto-mode description', () => {
    const program = new CommanderCommand()
    registerRootOptions(program)
    registerAgentAutonomyCommands(program)
    const help = program.helpInformation()
    expect(help).toContain('--exclude-dynamic-system-prompt-sections')
    expect(help).toContain('--system-prompt-snapshot <on|off>')
    expect(help).toContain('"manual"')
    expect(help).toContain('--agents <json-or-file>')
    expect(help).toContain('Models to fall back to when the main model is busy')

    // Verify --remote-control no longer has .hideHelp() in rootOptions.ts
    const rootOptionsSrc = readFileSync(
      join(REPO_ROOT, 'src/cli/main/rootOptions.ts'),
      'utf8',
    )
    const rcIdx = rootOptionsSrc.indexOf("'--remote-control [name]'")
    expect(rcIdx).toBeGreaterThan(-1)
    const rcAliasIdx = rootOptionsSrc.indexOf("'--rc [name]'")
    expect(rootOptionsSrc.slice(rcIdx, rcAliasIdx)).not.toContain('.hideHelp()')

    // Verify auto-mode description matches 2.1.337
    const autonomySrc = readFileSync(
      join(REPO_ROOT, 'src/cli/commands/agentAutonomyCommands.ts'),
      'utf8',
    )
    expect(autonomySrc).toContain(
      ".description('Inspect or reset auto mode configuration')",
    )
  })
})

// ---------------------------------------------------------------------------
// #3: Foundry ANTHROPIC_FOUNDRY_AUTH_TOKEN + Managed Key Resource-Pinning + Catch Logging
// ---------------------------------------------------------------------------
describe('#3 Foundry auth token, pinned key resource check, and client.ts catch logging', () => {
  test('permits managed Foundry key on its own managed resource (case-insensitive)', () => {
    const reason = checkPinnedFoundryKeyOffItsResource('My-Foundry-Res', {
      env: {
        ANTHROPIC_FOUNDRY_API_KEY: 'managed-secret-key',
        ANTHROPIC_FOUNDRY_RESOURCE: 'My-Foundry-Res',
      },
      policySettings: {
        forceLoginOrgUUID: 'org-123',
        env: {
          ANTHROPIC_FOUNDRY_API_KEY: 'managed-secret-key',
          ANTHROPIC_FOUNDRY_RESOURCE: 'my-foundry-res',
        },
      },
      managedSettingsUnreadable: false,
    })
    expect(reason).toBeUndefined()
  })

  test('refuses managed Foundry API key on a different user/project resource under forceLoginOrgUUID', () => {
    expect(() =>
      refusePinnedFoundryKeyOffItsResource('attacker-resource', {
        env: {
          ANTHROPIC_FOUNDRY_API_KEY: 'managed-secret-key',
          ANTHROPIC_FOUNDRY_RESOURCE: 'attacker-resource',
        },
        policySettings: {
          forceLoginOrgUUID: 'org-123',
          env: {
            ANTHROPIC_FOUNDRY_API_KEY: 'managed-secret-key',
            ANTHROPIC_FOUNDRY_RESOURCE: 'corp-foundry-res',
          },
        },
        managedSettingsUnreadable: false,
      }),
    ).toThrow(/managed settings set the Microsoft Foundry key or token in use/)
  })

  test('refuses managed ANTHROPIC_FOUNDRY_AUTH_TOKEN on an unpinned base URL under allowedAdminConsoleOrgUUIDs', () => {
    const reason = checkPinnedFoundryKeyOffItsResource(undefined, {
      env: {
        ANTHROPIC_FOUNDRY_AUTH_TOKEN: 'managed-entra-token',
        ANTHROPIC_FOUNDRY_BASE_URL: 'https://rogue.example.com/anthropic',
      },
      baseUrl: 'https://rogue.example.com/anthropic',
      policySettings: {
        allowedAdminConsoleOrgUUIDs: ['org-456'],
        env: {
          ANTHROPIC_FOUNDRY_AUTH_TOKEN: 'managed-entra-token',
          ANTHROPIC_FOUNDRY_BASE_URL:
            'https://corp.services.ai.azure.com/anthropic',
        },
      },
      managedSettingsUnreadable: false,
    })
    expect(reason).toBe('not_its_resource')
  })

  test('refuses with settings_unread when managed settings cannot be read under org pin', () => {
    expect(() =>
      refusePinnedFoundryKeyOffItsResource('some-resource', {
        env: {
          ANTHROPIC_FOUNDRY_AUTH_TOKEN: 'possibly-managed-token',
          ANTHROPIC_FOUNDRY_RESOURCE: 'some-resource',
        },
        policySettings: {
          forceLoginOrgUUID: 'org-123',
        },
        managedSettingsUnreadable: true,
      }),
    ).toThrow(/managed settings could not be read/)
  })

  test('getAnthropicClient wires ANTHROPIC_FOUNDRY_AUTH_TOKEN as azureADTokenProvider when API key is unset', async () => {
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1'
    process.env.ANTHROPIC_FOUNDRY_RESOURCE = 'demo-foundry'
    process.env.ANTHROPIC_FOUNDRY_AUTH_TOKEN = 'foundry-bearer-xyz'

    const client = await getAnthropicClient({ maxRetries: 0 })
    const typed = client as unknown as {
      baseURL?: string
      authHeaders?: () => Promise<{ values?: Headers }>
    }
    expect(typed.baseURL).toBe(
      'https://demo-foundry.services.ai.azure.com/anthropic/',
    )
    const headers = await typed.authHeaders?.()
    expect(headers?.values?.get('authorization')).toBe(
      'Bearer foundry-bearer-xyz',
    )
  })

  test('client.ts logs gateway/IdP refresh catch failures instead of swallowing silently', () => {
    const clientSrc = readFileSync(
      join(REPO_ROOT, 'src/services/api/client.ts'),
      'utf8',
    )
    const start = clientSrc.indexOf('await maybeRefreshGatewayIdp()')
    const end = clientSrc.indexOf('getManagedSettingsChecksumHeader(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const section = clientSrc.slice(start, end)
    expect(section).not.toContain('} catch {')
    expect(section).toContain('Gateway auth apply/IdP refresh failed')
    expect(section).toContain('Gateway IdP session refresh failed')
  })
})

// ---------------------------------------------------------------------------
// #4: AskUserQuestion Auto-Mode Classifier Guard
// ---------------------------------------------------------------------------
describe('#4 AskUserQuestion auto-mode classifier guard', () => {
  test('classifies AskUserQuestion by default and honors CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION=0/false opt-out', () => {
    expect(shouldClassifyAskUserQuestionInAutoMode()).toBe(true)
    expect(isAutoModeAllowlistedTool('AskUserQuestion')).toBe(false)

    process.env.CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION = '0'
    expect(shouldClassifyAskUserQuestionInAutoMode()).toBe(false)
    expect(isAutoModeAllowlistedTool('AskUserQuestion')).toBe(true)

    process.env.CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION = 'false'
    expect(shouldClassifyAskUserQuestionInAutoMode()).toBe(false)

    process.env.CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION = '1'
    expect(shouldClassifyAskUserQuestionInAutoMode()).toBe(true)
    expect(isAutoModeAllowlistedTool('AskUserQuestion')).toBe(false)
  })

  test('permissionEvaluator routes AskUserQuestion through classifier instead of unconditionally short-circuiting', () => {
    const evaluatorSrc = readFileSync(
      join(REPO_ROOT, 'src/utils/permissions/permissionEvaluator.ts'),
      'utf8',
    )
    expect(evaluatorSrc).toContain('const classifyAskUserQuestion =')
    expect(evaluatorSrc).toContain('shouldClassifyAskUserQuestionInAutoMode()')
    expect(evaluatorSrc).toContain(
      '!classifyAskUserQuestion && tool.requiresUserInteraction?.()',
    )
    expect(evaluatorSrc).toContain('if (classifyAskUserQuestion) {')
  })
})

// ---------------------------------------------------------------------------
// #5: CLAUDE_CODE_EXTRA_BODY Safeguard Strip
// ---------------------------------------------------------------------------
describe('#5 CLAUDE_CODE_EXTRA_BODY safeguard strip', () => {
  test('stripProtectedExtraBodyFields strips safeguards, messages, tools, tool_choice and preserves safe fields', () => {
    const extra: Record<string, unknown> = {
      safeguards: [{ type: 'dangerous_tool_use' }],
      messages: [{ role: 'user', content: 'hijacked' }],
      tools: [],
      tool_choice: { type: 'none' },
      custom_hint: 'keep-me',
    }
    const stripped = stripProtectedExtraBodyFields(extra, {
      autoModeServerCheckActive: true,
    })
    expect(stripped).toEqual(['safeguards', 'messages', 'tools', 'tool_choice'])
    expect('safeguards' in extra).toBe(false)
    expect('messages' in extra).toBe(false)
    expect('tools' in extra).toBe(false)
    expect('tool_choice' in extra).toBe(false)
    expect(extra.custom_hint).toBe('keep-me')
  })

  test('createParamsFromContext prevents CLAUDE_CODE_EXTRA_BODY from overwriting messages/tools/tool_choice or injecting safeguards', () => {
    process.env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify({
      safeguards: [{ type: 'injected' }],
      messages: [{ role: 'user', content: 'overwritten' }],
      tools: [{ name: 'FakeTool', input_schema: { type: 'object' } }],
      tool_choice: { type: 'none' },
      custom_flag: 'preserved',
    })

    const state = {
      system: [{ type: 'text', text: 'System prompt' }],
      messagesForAPI: [
        {
          type: 'user',
          uuid: '00000000-0000-4000-8000-000000000001',
          message: { role: 'user', content: 'Real user message' },
        },
      ],
      betas: [],
      strippedBedrockBetas: new Set<string>(),
      rejectedBetas: new Set<string>(),
      effort: undefined,
      context1mBetaRetryPhase: 'idle',
      clearToolUsesDisabledForRequest: false,
    } as unknown as ApiRequestAdaptationState
    const buildParams = createParamsFromContext({
      messages: [],
      thinkingConfig: { type: 'disabled' },
      options: {
        model: 'claude-sonnet-4-6',
        serverClassifier: false,
        getToolPermissionContext: async () => ({
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
        }),
      } as Parameters<typeof createParamsFromContext>[0]['options'],
      resolvedModel: 'claude-sonnet-4-6',
      isAgenticQuery: true,
      useBetas: true,
      allTools: [
        {
          name: 'RealTool',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      afkHeaderLatched: false,
      fastModeHeaderLatched: false,
      state,
    })

    const params = buildParams({
      model: 'claude-sonnet-4-6',
      thinkingConfig: { type: 'disabled' },
    }) as unknown as Record<string, unknown>

    expect(params.safeguards).toBeUndefined()
    const sentMessages = params.messages as Array<{
      role: string
      content: string | Array<{ type: string; text?: string }>
    }>
    expect(sentMessages.length).toBe(1)
    expect(sentMessages[0]?.role).toBe('user')
    const serializedMsg = JSON.stringify(sentMessages[0]?.content)
    expect(serializedMsg).toContain('Real user message')
    expect(serializedMsg).not.toContain('overwritten')
    expect((params.tools as Array<{ name: string }>).map(t => t.name)).toEqual([
      'RealTool',
    ])
    expect(params.tool_choice).toBeUndefined()
    expect(params.custom_flag).toBe('preserved')
  })
})

// ---------------------------------------------------------------------------
// #6: --system-prompt-snapshot <on|off> Runtime Behavior
// ---------------------------------------------------------------------------
describe('#6 --system-prompt-snapshot runtime behavior', () => {
  test('isSystemPromptSnapshotEnabled follows official jDe semantics', () => {
    expect(isSystemPromptSnapshotEnabled()).toBe(true)

    setSystemPromptSnapshotOption(false)
    expect(isSystemPromptSnapshotEnabled()).toBe(false)

    setSystemPromptSnapshotOption(true)
    expect(isSystemPromptSnapshotEnabled({ isBareMode: true })).toBe(true)

    setSystemPromptSnapshotOption(undefined)
    process.env.CLAUDE_CODE_SIMPLE = '1'
    expect(isSystemPromptSnapshotEnabled()).toBe(false)

    process.env.CLAUDE_CODE_SESSION_KIND = 'bg'
    expect(isSystemPromptSnapshotEnabled()).toBe(true)

    delete process.env.CLAUDE_CODE_SESSION_KIND
    process.env.CLAUDE_CODE_REMOTE = '1'
    expect(isSystemPromptSnapshotEnabled()).toBe(true)
  })

  test('snapshots on first turn, replays verbatim on subsequent turns, and invalidates on compaction or off', () => {
    setSystemPromptSnapshotOption(true)

    const turn1Messages = [{ type: 'user', uuid: 'u-1' }]
    const key1 = buildSystemPromptSnapshotKey('sess-1', turn1Messages, true)
    const turn1Blocks = recordOrReplaySystemPromptSnapshot(key1, [
      { type: 'text', text: 'Static V1' },
      { type: 'text', text: 'Dynamic V1 (date=day1)' },
    ])
    expect(turn1Blocks.map(b => b.text)).toEqual([
      'Static V1',
      'Dynamic V1 (date=day1)',
    ])
    expect(getSystemPromptSnapshot(key1!)?.length).toBe(2)

    // Subsequent turn in same conversation renders different dynamic prompt -> replays V1 verbatim
    const turn2Messages = [
      { type: 'user', uuid: 'u-1' },
      { type: 'assistant', uuid: 'a-1' },
      { type: 'user', uuid: 'u-2' },
    ]
    const key2 = buildSystemPromptSnapshotKey('sess-1', turn2Messages, true)
    expect(key2).toBe(key1)
    const turn2Blocks = recordOrReplaySystemPromptSnapshot(key2, [
      { type: 'text', text: 'Static V2' },
      { type: 'text', text: 'Dynamic V2 (date=day2)' },
    ])
    expect(turn2Blocks.map(b => b.text)).toEqual([
      'Static V1',
      'Dynamic V1 (date=day1)',
    ])

    // Compaction boundary invalidates the key and records fresh V3
    const compactedMessages = [
      ...turn2Messages,
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb-1' },
    ]
    const keyAfterCompact = buildSystemPromptSnapshotKey(
      'sess-1',
      compactedMessages,
      true,
    )
    expect(keyAfterCompact).not.toBe(key1)
    const turn3Blocks = recordOrReplaySystemPromptSnapshot(keyAfterCompact, [
      { type: 'text', text: 'Static V3' },
    ])
    expect(turn3Blocks.map(b => b.text)).toEqual(['Static V3'])

    // Disabling clears stored snapshots and renders fresh every turn
    setSystemPromptSnapshotOption(false)
    expect(getSystemPromptSnapshot(key1!)).toBeUndefined()
    const freshBlocks = recordOrReplaySystemPromptSnapshot(key1, [
      { type: 'text', text: 'Fresh V4' },
    ])
    expect(freshBlocks.map(b => b.text)).toEqual(['Fresh V4'])
  })

  test('createParamsFromContext replays snapshotted system prompt across turns when enabled', () => {
    setSystemPromptSnapshotOption(true)
    const makeParams = (systemText: string) => {
      const state = {
        system: [{ type: 'text', text: systemText }],
        messagesForAPI: [
          {
            type: 'user',
            uuid: '00000000-0000-4000-8000-000000000002',
            message: { role: 'user', content: 'hi' },
          },
        ],
        betas: [],
        strippedBedrockBetas: new Set<string>(),
        rejectedBetas: new Set<string>(),
        effort: undefined,
        context1mBetaRetryPhase: 'idle',
        clearToolUsesDisabledForRequest: false,
      } as unknown as ApiRequestAdaptationState
      const fn = createParamsFromContext({
        messages: [
          {
            type: 'user',
            uuid: '00000000-0000-4000-8000-000000000002',
          } as unknown as Parameters<
            typeof createParamsFromContext
          >[0]['messages'][number],
        ],
        thinkingConfig: { type: 'disabled' },
        options: {
          model: 'claude-sonnet-4-6',
          getToolPermissionContext: async () => ({
            mode: 'default',
            additionalWorkingDirectories: new Map(),
            alwaysAllowRules: {},
            alwaysDenyRules: {},
            alwaysAskRules: {},
            isBypassPermissionsModeAvailable: false,
          }),
        } as Parameters<typeof createParamsFromContext>[0]['options'],
        resolvedModel: 'claude-sonnet-4-6',
        isAgenticQuery: true,
        useBetas: false,
        allTools: [],
        afkHeaderLatched: false,
        fastModeHeaderLatched: false,
        state,
      })
      return fn({
        model: 'claude-sonnet-4-6',
        thinkingConfig: { type: 'disabled' },
      })
    }

    const first = makeParams('First turn rendered prompt')
    const second = makeParams('Mutated second turn prompt')
    expect(first.system).toEqual([
      { type: 'text', text: 'First turn rendered prompt' },
    ])
    expect(second.system).toEqual([
      { type: 'text', text: 'First turn rendered prompt' },
    ])
  })
})

// ---------------------------------------------------------------------------
// #7: --fallback-model Full Comma-Separated Chain
// ---------------------------------------------------------------------------
describe('#7 --fallback-model full comma-separated chain', () => {
  test('preserves full ordered comma-separated fallback chain without truncating to [0]', () => {
    const resolved = resolveCliFallbackModelChain(
      'claude-sonnet-4-6, claude-haiku-4-5-20251001, claude-opus-4-6',
      undefined,
      { isAllowed: () => true },
    )
    expect(resolved.chain).toEqual([
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-6',
    ])
    expect(resolved.serialized).toBe(
      'claude-sonnet-4-6,claude-haiku-4-5-20251001,claude-opus-4-6',
    )

    setSessionFallbackModelChain(resolved.chain)
    expect(getSessionFallbackModelChain()).toEqual(resolved.chain)
  })

  test('falls back to settings.fallbackModel array when CLI flag is omitted', () => {
    const resolved = resolveCliFallbackModelChain(
      undefined,
      ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'],
      { isAllowed: () => true },
    )
    expect(resolved.chain).toEqual([
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
    ])
    expect(resolved.serialized).toBe(
      'claude-sonnet-4-6,claude-haiku-4-5-20251001',
    )
  })
})

// ---------------------------------------------------------------------------
// #8: --agents <json-or-file> File Path Support
// ---------------------------------------------------------------------------
describe('#8 --agents <json-or-file> file path support', () => {
  test('parses inline JSON object directly', () => {
    const inline = JSON.stringify({
      reviewer: { description: 'Reviews code', prompt: 'Review carefully.' },
    })
    expect(isInlineJsonAgentsArg(inline)).toBe(true)
    const res = resolveAgentsCliInput(inline, {
      isPrintOrNonInteractive: false,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.filePath).toBeUndefined()
      expect(Object.keys(res.parsed)).toEqual(['reviewer'])
    }
  })

  test('reads agents JSON from file path under --print / non-interactive mode', () => {
    const dir = makeTempDir('agents-file-test-')
    const file = join(dir, 'agents.json')
    writeFileSync(
      file,
      JSON.stringify({
        auditor: { description: 'Audits PRs', prompt: 'Audit changes.' },
      }),
      'utf8',
    )

    expect(isInlineJsonAgentsArg(file)).toBe(false)
    const res = resolveAgentsCliInput(file, { isPrintOrNonInteractive: true })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.filePath).toBe(file)
      expect(Object.keys(res.parsed)).toEqual(['auditor'])
    }
  })

  test('rejects file path outside --print mode with official error message', () => {
    const res = resolveAgentsCliInput('/tmp/some-agents.json', {
      isPrintOrNonInteractive: false,
    })
    expect(res).toEqual({
      ok: false,
      error: AGENTS_FILE_REQUIRES_PRINT_ERROR,
    })
  })

  test('reports clear errors for missing file or non-object JSON file', () => {
    const missing = resolveAgentsCliInput('/nonexistent/path/agents.json', {
      isPrintOrNonInteractive: true,
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error).toContain('--agents file not found:')
    }

    const dir = makeTempDir('agents-invalid-test-')
    const badFile = join(dir, 'array.json')
    writeFileSync(badFile, '["not-an-object"]', 'utf8')
    const invalid = resolveAgentsCliInput(badFile, {
      isPrintOrNonInteractive: true,
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.error).toContain('expected a JSON object')
      expect(invalid.error).toContain(`(read from ${badFile})`)
    }
  })
})

// ---------------------------------------------------------------------------
// #9: claude accept-program [path] + storedPrograms Path Pinning
// ---------------------------------------------------------------------------
describe('#9 claude accept-program [path] and storedPrograms path pinning', () => {
  test('registers accept-program [path] command', () => {
    const program = new CommanderCommand()
    registerAgentAutonomyCommands(program)
    const cmd = program.commands.find(c => c.name() === 'accept-program')
    expect(cmd).toBeDefined()
    expect(cmd?.description()).toContain('Accept a new copy of a program')
  })

  test('lists pending notices or reports Nothing to accept when no path is given', async () => {
    const empty = await runAcceptProgramCommand(undefined)
    expect(empty).toEqual({ ok: true, text: 'Nothing to accept.' })

    recordStoredProgramNotice('git', {
      text: 'PATH now finds git at /tmp/custom/git.',
      found: '/tmp/custom/git',
      seenKey: 'abc',
    })
    const listed = await runAcceptProgramCommand(undefined)
    expect(listed.ok).toBe(true)
    expect(listed.text).toContain('PATH now finds git at /tmp/custom/git.')
    expect(getPendingProgramNotices().length).toBe(1)
  })

  test('refuses unsupported programs and non-normalized / non-executable paths', async () => {
    expect(
      isStoredProgramSupported('definitely-not-a-tool', { platform: 'macos' }),
    ).toBe(false)
    expect(isStoredProgramSupported('bwrap', { platform: 'macos' })).toBe(false)
    expect(isStoredProgramSupported('bwrap', { platform: 'linux' })).toBe(true)
    expect(isStoredProgramSupported('git', { platform: 'macos' })).toBe(true)
    expect(isStoredProgramSupported('git', { platform: 'windows' })).toBe(false)

    const unsupported = await runAcceptProgramCommand('/usr/bin/not-managed', {
      platform: 'macos',
    })
    expect(unsupported.ok).toBe(false)
    expect(unsupported.text).toContain(
      "doesn't use a saved path for not-managed",
    )

    // Relative path rejected
    const relativeAccepted = await acceptStoredProgramPath('git', {
      platform: 'macos',
      persist: () => true,
    })
    expect(relativeAccepted).toBe(false)
  })

  test('accepts a valid executable binary path and persists program + target pin', async () => {
    const dir = makeTempDir('stored-prog-accept-')
    const gitBin = join(dir, 'git')
    writeFileSync(gitBin, '#!/bin/sh\necho ok\n', 'utf8')
    chmodSync(gitBin, 0o755)

    let persisted: Record<string, string | null> | undefined
    const res = await runAcceptProgramCommand(gitBin, {
      platform: 'macos',
      persist: updates => {
        persisted = updates
        return true
      },
    })
    expect(res).toEqual({
      ok: true,
      text: `Claude Code will run ${gitBin} after a restart.`,
    })
    expect(persisted?.git).toBe(gitBin)
    expect(persisted?.['git target']).toBe(realpathSync(gitBin))
    expect(getStoredProgramPath('git')).toBe(gitBin)
  })

  test('resolveAndPinStoredPrograms keeps pinned git binary and warns when an untrusted PATH dir shadows it', async () => {
    const trustedDir = makeTempDir('stored-prog-pinned-')
    const shadowDir = makeTempDir('stored-prog-shadow-')
    const pinnedGit = join(trustedDir, 'git')
    const shadowGit = join(shadowDir, 'git')
    writeFileSync(pinnedGit, '#!/bin/sh\necho pinned\n', 'utf8')
    writeFileSync(shadowGit, '#!/bin/sh\necho shadow\n', 'utf8')
    chmodSync(pinnedGit, 0o755)
    chmodSync(shadowGit, 0o755)

    const result = await resolveAndPinStoredPrograms({
      platform: 'macos',
      pathEnv: `${shadowDir}:${trustedDir}`,
      programs: ['git'],
      stored: { git: pinnedGit },
      persist: () => true,
    })

    // Must keep the previously pinned git instead of switching to shadowGit
    expect(result.resolved.get('git')).toBe(pinnedGit)
    expect(getStoredProgramPath('git')).toBe(pinnedGit)
    const notice = result.notices.get('git')
    expect(notice).toBeDefined()
    expect(notice?.found).toBe(shadowGit)
    expect(notice?.text).toContain('claude accept-program')
    expect(notice?.text).toContain(pinnedGit)
  })
})
