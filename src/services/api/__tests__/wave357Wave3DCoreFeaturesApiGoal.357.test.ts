import { APIError } from '@anthropic-ai/sdk/error'
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  getOptionalApiFeaturesDisabledUntilClear,
  markOptionalApiFeaturesDisabledUntilClear,
  resetRequestLatches,
} from '../../../bootstrap/state/requestAndLatches.js'
import { runPluginPrune } from '../../../cli/handlers/pluginPrune.js'
import { enforcePrintSessionOwnerMatch } from '../../../cli/print/sessionBootstrap.js'
import {
  GOAL_SYSTEM_MESSAGE,
  MAX_GOAL_CONDITION_LENGTH,
} from '../../../commands/goal.js'
import { checkUltrareviewWorkspaceTrust } from '../../../commands/review/ultrareviewHeadless.js'
import { getVisibleAgentTasks } from '../../../components/CoordinatorAgentStatus.js'
import {
  applyCliFolderTrustMenuKey,
  CLI_FOLDER_TRUST_INITIAL_INDEX,
  CLI_FOLDER_TRUST_MENU_OPTIONS,
  createCliFolderTrustMenuConfig,
} from '../../../components/TrustDialog/cliTrustMenu.js'
import {
  ACCESSING_LAUNCH_WARNING,
  buildLaunchTrustDialogSummary,
  TRUST_DIALOG_SECURITY_GUIDE_URL,
} from '../../../components/TrustDialog/trustDialogCopy.js'
import { buildMemoryLines } from '../../../memdir/memdir.js'
import {
  hasQueuedSubagentMessage,
  isBackgroundCommandForSubagentMessageEnabled,
  maybeMoveForegroundCommandForSubagentMessage,
  SUBAGENT_MESSAGE_BACKGROUND_MIN_AGE_MS,
} from '../../../tasks/LocalShellTask/LocalShellTask.js'
import { ARTIFACT_PUBLISH_MAX_BYTES } from '../../../tools/ArtifactTool/ArtifactTool.js'
import { inputSchema as artifactInputSchema } from '../../../tools/ArtifactTool/artifactInputSchemas.js'
import { isAutobackgroundingAllowed } from '../../../tools/BashTool/BashTool.js'
import { isAutobackgroundingAllowed as isPwshAutobackgroundingAllowed } from '../../../tools/PowerShellTool/PowerShellTool.js'
import {
  CLAUDE_PLAN_TO_CONSOLE_API_KEY_NOTICE,
  evaluateSessionOwnerMismatch,
  isClaudePlanToConsoleApiKeySwitch,
} from '../../../utils/accountSwitch.js'
import {
  AUTO_MEMORY_DESCRIPTION,
  AUTO_MEMORY_SECTION_HEADER,
  getClaudeMds,
} from '../../../utils/claudemd.js'
import { GOAL_STOP_LIMIT_UNFINISHED_GUIDANCE } from '../../../utils/hooks/execPromptHook.js'
import { hookResponseSchema } from '../../../utils/hooks/hookHelpers.js'
import { isPanelListTask } from '../../../utils/panelIdleSummary.js'
import { wipePlainTextCredentialsFile } from '../../../utils/secureStorage/plainTextStorage.js'
import { addBetaLLMResponseAttributes } from '../../../utils/telemetry/betaSessionTracing.js'
import {
  isWebFetchAgentInboundMessage,
  isWebFetchLocalAgentTask,
} from '../../../utils/webFetchAgentHelpers.js'
import { resolveSummaryWriterModel } from '../../AgentSummary/agentSummary.js'
import { filterArtifactsByTitleSearch } from '../../artifactAutoReact/listFrames.js'
import { isBackgroundedCommandEmptySuccess } from '../../tools/toolHooks.js'
import {
  decideUnexplained400Recovery,
  isUnexplained400EligibleProvider,
} from '../claude/apiErrorAdaptation.js'
import {
  BEDROCK_LONG_WAIT_TIMEOUT_MS,
  BEDROCK_REDUCED_MAX_RETRIES,
  getBedrockLongRequestMaxRetries,
  getExtraBodyInferenceGeo,
  getNonstreamingFallbackTimeoutMs,
  isHaiku45Model,
  resolveSmallTaskModelWithInferenceGeo,
} from '../claude/requestParams.js'
import {
  getGatewayRequestClassHeader,
  REQUEST_CLASS_HEADER,
  resolveGatewayRequestClass,
} from '../client.js'

const REPO_ROOT = join(import.meta.dir, '../../../..')

function makeApi400(message = 'bad request'): APIError {
  return new APIError(400, { message }, message, new Headers())
}

describe('Wave 3D — Core Features, API Recovery, /goal, Artifact, Trust & Account Switch (2.1.346–2.1.357)', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = [
    'CLAUDE_CODE_EXTRA_BODY',
    'OTEL_LOG_ASSISTANT_RESPONSES',
    'ENABLE_BETA_TRACING_DETAILED',
    'BETA_TRACING_ENDPOINT',
    'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
    'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
    'CLAUDE_CODE_RETRY_WATCHDOG',
    'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
    'CLAUDE_CODE_GATEWAY_HINT_HEADERS',
    'ANTHROPIC_BASE_URL',
    'TMUX',
    'ITERM_SESSION_ID',
    'CLAUDE_CODE_TEAM_NAME',
  ]

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
      delete savedEnv[key]
    }
    resetRequestLatches()
  })

  function setEnv(key: string, val: string | undefined): void {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key]
    }
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
  }

  test('#496: MEMORY.md is no longer framed as strict override instructions and notes strict rules belong in CLAUDE.md', () => {
    const autoOnly = getClaudeMds([
      {
        path: '/tmp/memory/MEMORY.md',
        type: 'AutoMem',
        content: '- user prefers concise answers',
      },
    ])
    expect(autoOnly).not.toContain(
      'IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.',
    )
    expect(autoOnly).toContain(AUTO_MEMORY_DESCRIPTION)
    expect(autoOnly).toContain(AUTO_MEMORY_SECTION_HEADER)
    expect(autoOnly).toContain('CLAUDE.md')

    const combined = getClaudeMds([
      {
        path: '/repo/CLAUDE.md',
        type: 'Project',
        content: 'Always run bun test',
      },
      {
        path: '/tmp/memory/MEMORY.md',
        type: 'AutoMem',
        content: '- remember project owner',
      },
    ])
    const overrideIdx = combined.indexOf('MUST follow them exactly as written')
    const autoHeaderIdx = combined.indexOf(AUTO_MEMORY_SECTION_HEADER)
    const memIdx = combined.indexOf('/tmp/memory/MEMORY.md')
    expect(overrideIdx).toBeGreaterThanOrEqual(0)
    expect(autoHeaderIdx).toBeGreaterThan(overrideIdx)
    expect(memIdx).toBeGreaterThan(autoHeaderIdx)

    const memLines = buildMemoryLines('auto memory', '/tmp/memory/').join('\n')
    expect(memLines).toContain('strict rules belong in `CLAUDE.md`')
  })

  test('#412: long sleep commands are allowed to run and auto-background on Bash and PowerShell', () => {
    expect(isAutobackgroundingAllowed('sleep 60')).toBe(true)
    expect(isAutobackgroundingAllowed('sleep 300 && echo done')).toBe(true)
    expect(isPwshAutobackgroundingAllowed('Start-Sleep 60')).toBe(true)
    expect(isPwshAutobackgroundingAllowed('sleep 60')).toBe(true)

    const bashSrc = readFileSync(
      join(REPO_ROOT, 'src/tools/BashTool/BashTool.tsx'),
      'utf8',
    )
    expect(bashSrc).not.toContain(
      'const sleepPattern = detectBlockedSleepPattern(',
    )
  })

  test('#344: foreground commands over 1 minute old move to background when a subagent has a message (including Bedrock/Vertex/Foundry & telemetry off, excluding -p and self-hosted runners)', () => {
    expect(SUBAGENT_MESSAGE_BACKGROUND_MIN_AGE_MS).toBe(60_000)

    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: false,
        isSelfHostedRunner: false,
        disableBackgroundTasks: false,
        env: {
          CLAUDE_CODE_USE_BEDROCK: '1',
          DISABLE_TELEMETRY: '1',
        },
      }),
    ).toBe(true)
    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: true,
        isSelfHostedRunner: false,
        disableBackgroundTasks: false,
        env: {},
      }),
    ).toBe(false)
    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: false,
        isSelfHostedRunner: true,
        disableBackgroundTasks: false,
        env: {},
      }),
    ).toBe(false)
    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: false,
        env: { CLAUDE_CODE_SELF_HOSTED_RUNNER: '1' },
      }),
    ).toBe(false)
    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: false,
        isSelfHostedRunner: false,
        env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
      }),
    ).toBe(false)

    const subagentTasks = {
      agent1: {
        id: 'agent1',
        type: 'local_agent',
        status: 'completed',
      },
    } as unknown as Parameters<typeof hasQueuedSubagentMessage>[1]
    expect(
      hasQueuedSubagentMessage(
        [
          {
            value: '<task-notification/>',
            mode: 'task-notification',
            taskId: 'agent1',
          } as Parameters<typeof hasQueuedSubagentMessage>[0][number],
        ],
        subagentTasks,
      ),
    ).toBe(true)

    // Under 60 seconds: does not move
    let bgCalled = false
    const now = 200_000
    const mockState = {
      tasks: {
        sh1: {
          id: 'sh1',
          type: 'local_bash',
          status: 'running',
          isBackgrounded: false,
          toolUseId: 'tu-1',
          startTime: now - 30_000,
          shellCommand: {
            status: 'running',
            background: () => {
              bgCalled = true
              return true
            },
          },
        },
        agent1: { id: 'agent1', type: 'local_agent', status: 'completed' },
      },
    } as unknown as ReturnType<
      Parameters<
        typeof maybeMoveForegroundCommandForSubagentMessage
      >[0]['getAppState']
    >
    const movedTooYoung = maybeMoveForegroundCommandForSubagentMessage({
      toolUseId: 'tu-1',
      agentId: undefined,
      getAppState: () => mockState,
      setAppState: () => {},
      now,
      queuedCommands: [
        {
          value: '<task-notification/>',
          mode: 'task-notification',
          taskId: 'agent1',
        } as Parameters<typeof hasQueuedSubagentMessage>[0][number],
      ],
      isNonInteractive: false,
      isSelfHostedRunner: false,
      disableBackgroundTasks: false,
    })
    expect(movedTooYoung).toBe(false)
    expect(bgCalled).toBe(false)
  })

  test('#345 & #413: PostToolUse sees empty success for commands/sleeps moved to background, avoided when CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1', () => {
    expect(
      isBackgroundedCommandEmptySuccess('Bash', {
        stdout: '',
        stderr: '',
        interrupted: false,
        backgroundTaskId: 'b123',
        backgroundedToDeliverMessage: true,
      }),
    ).toBe(true)
    expect(
      isBackgroundedCommandEmptySuccess('Bash', {
        stdout: '',
        stderr: '',
        interrupted: false,
        backgroundTaskId: 'b124',
        timedOutAfterMs: 120_000,
      }),
    ).toBe(true)
    expect(
      isBackgroundedCommandEmptySuccess('Bash', {
        stdout: 'ok',
        stderr: '',
        interrupted: false,
      }),
    ).toBe(false)

    expect(
      isBackgroundCommandForSubagentMessageEnabled({
        isNonInteractive: false,
        isSelfHostedRunner: false,
        env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
      }),
    ).toBe(false)
  })

  test('#113: /goal accepts up to 8,000 characters, prompts stopping promptly, and supports unfinished stop-rule reporting', () => {
    expect(MAX_GOAL_CONDITION_LENGTH).toBe(8000)
    expect(GOAL_SYSTEM_MESSAGE('all tests pass')).toContain('stop right away')
    expect(GOAL_STOP_LIMIT_UNFINISHED_GUIDANCE).toContain(
      'or stop after 20 turns',
    )
    expect(GOAL_STOP_LIMIT_UNFINISHED_GUIDANCE).toContain('"unfinished": true')

    const parsed = hookResponseSchema().safeParse({
      ok: true,
      unfinished: true,
      reason: 'Reached the 20-turn limit; two integration tests remain.',
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.unfinished).toBe(true)
    }

    const attachmentMsgSrc = readFileSync(
      join(REPO_ROOT, 'src/components/messages/AttachmentMessage.tsx'),
      'utf8',
    )
    expect(attachmentMsgSrc).toContain('Goal ended by its own stop rule')
  })

  test('#130: Bedrock requests with betas off or after failed stream wait up to 15 min and retry less unless watchdog set; CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000 undoes it', () => {
    expect(BEDROCK_LONG_WAIT_TIMEOUT_MS).toBe(900_000)
    expect(BEDROCK_REDUCED_MAX_RETRIES).toBe(2)

    expect(
      getNonstreamingFallbackTimeoutMs({
        provider: 'bedrock',
        afterFailedStream: true,
        env: {},
      }),
    ).toBe(900_000)
    expect(
      getBedrockLongRequestMaxRetries({
        provider: 'bedrock',
        afterFailedStream: true,
        env: {},
      }),
    ).toBe(2)

    // Betas off on Bedrock also applies
    expect(
      getBedrockLongRequestMaxRetries({
        provider: 'bedrock',
        afterFailedStream: false,
        betasOff: true,
        env: {},
      }),
    ).toBe(2)

    // CLAUDE_CODE_RETRY_WATCHDOG disables the reduced retry cap
    expect(
      getBedrockLongRequestMaxRetries({
        provider: 'bedrock',
        afterFailedStream: true,
        env: { CLAUDE_CODE_RETRY_WATCHDOG: '1' },
      }),
    ).toBeUndefined()

    // CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000 undoes both wait and reduced retry cap
    expect(
      getNonstreamingFallbackTimeoutMs({
        provider: 'bedrock',
        afterFailedStream: true,
        env: { CLAUDE_STREAM_IDLE_TIMEOUT_MS: '300000' },
      }),
    ).toBe(300_000)
    expect(
      getBedrockLongRequestMaxRetries({
        provider: 'bedrock',
        afterFailedStream: true,
        env: { CLAUDE_STREAM_IDLE_TIMEOUT_MS: '300000' },
      }),
    ).toBeUndefined()
  })

  test('#585: unexplained 400 behind gateways and on Bedrock/Vertex/Foundry retries once, then turns off optional API features until /clear', () => {
    expect(isUnexplained400EligibleProvider('gateway', {})).toBe(true)
    expect(isUnexplained400EligibleProvider('bedrock', {})).toBe(true)
    expect(isUnexplained400EligibleProvider('vertex', {})).toBe(true)
    expect(isUnexplained400EligibleProvider('foundry', {})).toBe(true)
    expect(
      isUnexplained400EligibleProvider('firstParty', {
        ANTHROPIC_BASE_URL: 'https://proxy.example.com',
      }),
    ).toBe(true)
    expect(isUnexplained400EligibleProvider('firstParty', {})).toBe(false)

    const err = makeApi400('Unknown bad request')
    expect(
      decideUnexplained400Recovery({
        error: err,
        provider: 'bedrock',
        phase: 'none',
      }),
    ).toBe('retry_once')
    expect(
      decideUnexplained400Recovery({
        error: err,
        provider: 'bedrock',
        phase: 'retried_once',
      }),
    ).toBe('disable_optional_features')
    expect(
      decideUnexplained400Recovery({
        error: err,
        provider: 'bedrock',
        phase: 'disabled_optional_features',
      }),
    ).toBe('none')

    expect(getOptionalApiFeaturesDisabledUntilClear()).toBe(false)
    markOptionalApiFeaturesDisabledUntilClear()
    expect(getOptionalApiFeaturesDisabledUntilClear()).toBe(true)
    resetRequestLatches()
    expect(getOptionalApiFeaturesDisabledUntilClear()).toBe(false)
  })

  test('#135: status summaries and --bg names send inference_geo from CLAUDE_CODE_EXTRA_BODY and fall back from Haiku 4.5 to session model', () => {
    expect(
      getExtraBodyInferenceGeo({
        CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ inference_geo: 'us' }),
      }),
    ).toBe('us')
    expect(isHaiku45Model('claude-haiku-4-5-20251001')).toBe(true)
    expect(isHaiku45Model('claude-sonnet-5-6')).toBe(false)

    const swapped = resolveSmallTaskModelWithInferenceGeo({
      smallModel: 'claude-haiku-4-5-20251001',
      sessionModel: 'claude-opus-5-6',
      env: { CLAUDE_CODE_EXTRA_BODY: '{"inference_geo":"us"}' },
    })
    expect(swapped).toEqual({ model: 'claude-opus-5-6', inferenceGeo: 'us' })

    const keptWithoutGeo = resolveSmallTaskModelWithInferenceGeo({
      smallModel: 'claude-haiku-4-5-20251001',
      sessionModel: 'claude-opus-5-6',
      env: {},
    })
    expect(keptWithoutGeo).toEqual({
      model: 'claude-haiku-4-5-20251001',
      inferenceGeo: undefined,
    })

    setEnv('CLAUDE_CODE_EXTRA_BODY', '{"inference_geo":"us"}')
    expect(
      resolveSummaryWriterModel({
        decision: { mode: 'short', source: 'default' },
        agentModel: 'claude-sonnet-5-6',
        getSmallFastModelImpl: () => 'claude-haiku-4-5-20251001',
      }),
    ).toBe('claude-sonnet-5-6')
  })

  test('#136: detailed beta tracing omits response.model_output when OTEL_LOG_ASSISTANT_RESPONSES=0 and keeps it when unset or 1', () => {
    setEnv('ENABLE_BETA_TRACING_DETAILED', '1')
    setEnv('BETA_TRACING_ENDPOINT', 'https://trace.example.test/v1/traces')

    // Unset -> keeps response.model_output
    setEnv('OTEL_LOG_ASSISTANT_RESPONSES', undefined)
    const attrsUnset: Record<string, string | number | boolean> = {}
    addBetaLLMResponseAttributes(attrsUnset, { modelOutput: 'hello world' })
    expect(attrsUnset['response.model_output']).toBe('hello world')

    // 1 -> keeps response.model_output
    setEnv('OTEL_LOG_ASSISTANT_RESPONSES', '1')
    const attrsOne: Record<string, string | number | boolean> = {}
    addBetaLLMResponseAttributes(attrsOne, { modelOutput: 'hello world' })
    expect(attrsOne['response.model_output']).toBe('hello world')

    // 0 -> omits response.model_output
    setEnv('OTEL_LOG_ASSISTANT_RESPONSES', '0')
    const attrsZero: Record<string, string | number | boolean> = {}
    addBetaLLMResponseAttributes(attrsZero, { modelOutput: 'hello world' })
    expect(attrsZero['response.model_output']).toBeUndefined()
  })

  test('#591: gateway hint header x-claude-code-request-class sends subagent for teammates in tmux or iTerm2 panes', () => {
    expect(REQUEST_CLASS_HEADER).toBe('x-claude-code-request-class')

    expect(
      resolveGatewayRequestClass({
        isTeammate: true,
        env: { TMUX: '/tmp/tmux-1000/default,123,0' },
      }),
    ).toBe('subagent')
    expect(
      resolveGatewayRequestClass({
        isTeammate: false,
        env: {
          ITERM_SESSION_ID: 'w0t0p0:ABC',
          CLAUDE_CODE_TEAM_NAME: 'my-team',
        },
      }),
    ).toBe('subagent')
    expect(
      resolveGatewayRequestClass({
        isTeammate: false,
        env: {},
      }),
    ).toBe('main')

    const hdr = getGatewayRequestClassHeader({
      provider: 'gateway',
      isTeammate: true,
      env: { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', TMUX: '1' },
    })
    expect(hdr).toEqual({ 'x-claude-code-request-class': 'subagent' })
  })

  test('#523: Artifact tool supports searching artifacts by title', () => {
    const parsed = artifactInputSchema().safeParse({
      action: 'list',
      search: 'quarterly revenue',
    })
    expect(parsed.success).toBe(true)

    const rows = [
      {
        title: 'Q4 Quarterly Revenue Dashboard',
        url: 'https://claude.ai/artifact/a1',
      },
      { title: 'Quarterly Budget', url: 'https://claude.ai/artifact/a2' },
      {
        title: 'Revenue Forecast (Quarterly)',
        url: 'https://claude.ai/artifact/a3',
      },
    ]
    const matched = filterArtifactsByTitleSearch(rows, 'quarterly revenue')
    expect(matched.map(r => r.url)).toEqual([
      'https://claude.ai/artifact/a1',
      'https://claude.ai/artifact/a3',
    ])
  })

  test('#351: Artifact tool allows publishing pages and files up to 32 MiB', () => {
    expect(ARTIFACT_PUBLISH_MAX_BYTES).toBe(32 * 1024 * 1024)
    expect(ARTIFACT_PUBLISH_MAX_BYTES).toBe(33_554_432)
  })

  test('#524: warning is returned when removing a marketplace or running claude plugin prune cannot delete saved options or secrets', async () => {
    const pruneOutput = await runPluginPrune('user', {
      yes: true,
      loadInstalled: () => ({
        version: 2,
        plugins: {
          'orphan@mkt': [
            {
              scope: 'user',
              installPath: '/tmp/orphan',
              version: '1.0.0',
              autoInstalled: true,
            },
          ],
        },
      }),
      uninstallOp: async () => ({
        success: true,
        message: 'Successfully uninstalled plugin: orphan (scope: user)',
        pluginId: 'orphan@mkt',
        pluginName: 'orphan',
        scope: 'user',
        warnings: [
          'Its saved options and secrets could not be deleted for orphan@mkt.',
        ],
      }),
    })
    expect(pruneOutput).toContain('Removed 1 auto-installed plugin: orphan')
    expect(pruneOutput).toContain(
      'Warning: Its saved options and secrets could not be deleted for orphan@mkt.',
    )

    const mktMgrSrc = readFileSync(
      join(REPO_ROOT, 'src/utils/plugins/marketplaceManager.ts'),
      'utf8',
    )
    expect(mktMgrSrc).toContain('formatPluginUninstallCleanupWarning')
  })

  test('#499: signing out in a container mounting .credentials.json wipes the file in place on EBUSY', () => {
    let writtenPath: string | undefined
    let writtenPayload: string | undefined
    const ebusy = Object.assign(new Error('resource busy'), { code: 'EBUSY' })

    const ok = wipePlainTextCredentialsFile('/root/.claude/.credentials.json', {
      unlinkSync: () => {
        throw ebusy
      },
      writeInPlace: (path, payload) => {
        writtenPath = path
        writtenPayload = payload
      },
    })
    expect(ok).toBe(true)
    expect(writtenPath).toBe('/root/.claude/.credentials.json')
    expect(writtenPayload).toBe('{}')
  })

  test('#249: web-fetch stays hidden from subagent prompt rows and suppresses separate "Message from @web-fetch" lines', () => {
    const webFetchTask = {
      id: 'wf-1',
      type: 'local_agent',
      agentType: 'web-fetch',
      status: 'running',
      startTime: 1,
    }
    const normalTask = {
      id: 'gp-1',
      type: 'local_agent',
      agentType: 'general-purpose',
      status: 'running',
      startTime: 2,
    }
    expect(isWebFetchLocalAgentTask(webFetchTask)).toBe(true)
    expect(isWebFetchLocalAgentTask(normalTask)).toBe(false)
    expect(isPanelListTask(webFetchTask)).toBe(false)
    const visible = getVisibleAgentTasks({
      'wf-1': webFetchTask,
      'gp-1': normalTask,
    } as unknown as Parameters<typeof getVisibleAgentTasks>[0])
    expect(visible.map(t => t.id)).toEqual(['gp-1'])

    expect(
      isWebFetchAgentInboundMessage(
        { fromName: 'web-fetch' },
        'fetched summary',
      ),
    ).toBe(true)
    expect(
      isWebFetchAgentInboundMessage(
        undefined,
        '<agent-message from="web-fetch">summary</agent-message>',
      ),
    ).toBe(true)
    expect(
      isWebFetchAgentInboundMessage(
        { fromName: 'Explore' },
        '<agent-message from="Explore">done</agent-message>',
      ),
    ).toBe(false)
  })

  test('#245: launch folder trust dialog shows only folder/repo, one warning, and docs link without listing rules/hooks/settings', () => {
    const repoSummary = buildLaunchTrustDialogSummary({
      cwdPath: '/work/repo/packages/app',
      findCanonicalGitRoot: () => '/work/repo',
      findGitRoot: () => '/work/repo',
    })
    expect(repoSummary).toEqual({
      targetPath: '/work/repo',
      isRepository: true,
      warning: ACCESSING_LAUNCH_WARNING,
      docsUrl: TRUST_DIALOG_SECURITY_GUIDE_URL,
    })

    const trustDialogSrc = readFileSync(
      join(REPO_ROOT, 'src/components/TrustDialog/TrustDialog.tsx'),
      'utf8',
    )
    expect(trustDialogSrc).toContain('buildLaunchTrustDialogSummary')
    expect(trustDialogSrc).not.toContain('Trusting this folder loads')
    expect(trustDialogSrc).not.toContain('This folder pre-approves')
  })

  test('#349: folder trust question in claude remote-control and claude ultrareview is a menu that starts on No', () => {
    const rcConfig = createCliFolderTrustMenuConfig(
      '/work/app',
      'remote-control',
    )
    const urConfig = createCliFolderTrustMenuConfig('/work/app', 'ultrareview')
    expect(rcConfig.initialIndex).toBe(CLI_FOLDER_TRUST_INITIAL_INDEX)
    expect(rcConfig.initialSelection).toBe('no')
    expect(rcConfig.options[0]?.value).toBe('no')
    expect(urConfig.initialSelection).toBe('no')
    expect(CLI_FOLDER_TRUST_MENU_OPTIONS[1]?.value).toBe('yes')

    // Pressing Enter immediately chooses No; pressing Down then Enter chooses Yes
    expect(applyCliFolderTrustMenuKey(0, { name: 'return' })).toEqual({
      nextIndex: 0,
      decision: 'no',
    })
    const moved = applyCliFolderTrustMenuKey(0, { name: 'down' })
    expect(moved).toEqual({ nextIndex: 1 })
    expect(
      applyCliFolderTrustMenuKey(moved.nextIndex, { name: 'return' }),
    ).toEqual({
      nextIndex: 1,
      decision: 'yes',
    })

    const promptNeeded = checkUltrareviewWorkspaceTrust({
      isTrusted: () => false,
      canPrompt: true,
    })
    expect(promptNeeded).toEqual({
      trusted: false,
      reason: 'prompt_required',
      message: 'Workspace trust confirmation required.',
    })
  })

  test('#497: claude -p stops before a Claude plan chat continues on a Console API key unless --fork-session or --allow-account-switch is passed', () => {
    const claudePlanOwner = {
      authKind: 'claudeai' as const,
      accountUuid: 'acct-1',
      organizationUuid: 'org-1',
    }
    const consoleApiKeyOwner = {
      authKind: 'apiKey' as const,
      workspaceName: 'console-org',
    }
    expect(
      isClaudePlanToConsoleApiKeySwitch(claudePlanOwner, consoleApiKeyOwner),
    ).toBe(true)

    // Blocked in print mode even if interactive approvedAccountMoves existed
    const blocked = evaluateSessionOwnerMismatch({
      sessionId: 'sess-1',
      sessionOwner: claudePlanOwner,
      currentOwner: consoleApiKeyOwner,
      isPrintMode: true,
      allowAccountSwitch: false,
      config: {
        approvedAccountMoves: {
          'claudeai:acct-1:org-1': ['apiKey:default'],
        },
      },
    })
    expect(blocked.mismatch).toBe(true)
    if (blocked.mismatch) {
      expect(blocked.bypassed).toBe(false)
      expect(blocked.interactiveNotice).toBe(
        CLAUDE_PLAN_TO_CONSOLE_API_KEY_NOTICE,
      )
      expect(blocked.printGuidance).toContain('--allow-account-switch')
      expect(blocked.printGuidance).toContain('--fork-session')
    }

    // Allowed with --allow-account-switch
    const allowedBySwitch = enforcePrintSessionOwnerMatch({
      sessionId: 'sess-1',
      hydratedOwner: claudePlanOwner,
      currentOwner: consoleApiKeyOwner,
      allowAccountSwitch: true,
      forkSession: false,
    })
    expect(allowedBySwitch.allowed).toBe(true)

    // Allowed with --fork-session
    const allowedByFork = enforcePrintSessionOwnerMatch({
      sessionId: 'sess-1',
      hydratedOwner: claudePlanOwner,
      currentOwner: consoleApiKeyOwner,
      allowAccountSwitch: false,
      forkSession: true,
    })
    expect(allowedByFork.allowed).toBe(true)
  })
})
