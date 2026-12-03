import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { APIError } from '@anthropic-ai/sdk'
import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs'
import {
  formatAuthStatusJson,
  LoginNotSavedError,
  verifyOAuthLoginSaved,
} from '../../../cli/handlers/auth.js'
import {
  explainDesignSyncNoArtifactReason,
  resolveDesignSyncRoad,
} from '../../../tools/DesignSyncTool/DesignSyncTool.js'
import { execHelperCommandWithHardTimeout } from '../../../utils/auth/apiKey.js'
import {
  AWS_CREDENTIAL_EXPORT_TIMEOUT_MS,
  AuthRefreshProcessGuard,
  isAuthRefreshCompleted,
  patchGoogleAuthPluggableAuthHandler,
  shouldSuppressMacosDesktopGceMetadata,
} from '../../../utils/auth/cloudCredentials.js'
import {
  parseAwsProfileNames,
  readAwsLoginTokenFileFresh,
} from '../../../utils/aws.js'
import {
  dropLeftoverPolicyHints,
  hintFromRefusedPolicyBody,
  isPolicyLimitsAllowed,
  stripNonTransferableApiKeyDenials,
} from '../../../utils/policyLimitsCore.js'
import {
  NAMED_PIPE_WRITER_WAIT_MS,
  NamedPipeTimeoutError,
  readFileInRange,
} from '../../../utils/readFileInRange.js'
import {
  buildMacOsSandboxCommandCaFile,
  buildSandboxGitCaShellPrelude,
} from '../../../utils/sandbox/adapter/wrapCommands.js'
import {
  isDesktopCodeTabSession,
  mergeDynamicHostOtelHeaders,
  resolveDefaultOtelServiceName,
  resolveDynamicHostOtelAuthHeader,
  splitLogBatchByByteBudget,
  wrapLogExporterWithByteBounds,
} from '../../../utils/telemetry/instrumentation.js'
import { resolveRemoteSessionEffortLevel } from '../../../utils/teleport.js'
import {
  extractToolInputForTelemetry,
  isUserMessageToolForOtel,
  redactUserMessageToolInputForOtel,
} from '../../analytics/metadata.js'
import {
  emitMcpServerConnectionOtelEvent,
  isBuiltinMcpServerDisabledForAccount,
} from '../../mcp/connectionHelpers.js'
import { AuthCodeListener } from '../../oauth/auth-code-listener.js'
import { shouldRenderAsRateLimitErrorMessage } from '../../rateLimitMessages.js'
import {
  isRawAbortError,
  tryParseJsonStringBody,
} from '../claude/nonStreamingFallback.js'
import {
  DECOMPRESSION_ERROR_CODES,
  diagnoseBedrockRegionPrefixMismatch,
  extractBedrockRegionPrefix,
  formatBedrockRegionPrefixHint,
  isClientCertificate400Error,
  isThinkingDisabledRefusedError,
  replaceBedrockRegionPrefix,
} from '../errors.js'
import { logToolAssistantResponseEvent } from '../logging.js'
import { classifyUnexpectedBody } from '../unexpectedApiResponse.js'
import {
  clearDisabledThinkingRefused,
  hasReplayedThinkingBlocks,
  isDisabledThinkingRefused,
  isModelAllowedByAvailableModelsFallback,
  isUnexplained400Or422ForReplayedThinking,
  markDisabledThinkingRefused,
  ReplayedThinkingProbe,
  resolveAccessFallbackModel,
  resolveEnforcedAvailableModelsStepDown,
  resolveUnrecognizedGatewayModelRefusalFallback,
} from '../withRetry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
  clearDisabledThinkingRefused()
  dropLeftoverPolicyHints()
})

function makeApiError(
  status: number,
  message: string,
  errorBody?: Record<string, unknown>,
): APIError {
  return new APIError(status, errorBody, message, new Headers())
}

describe('Wave 1B (2.1.331 -> 2.1.334): API Retries, Fallbacks & Errors', () => {
  test('#28 non-enforced availableModels allows step-down even when list names neither default nor older family model', () => {
    // Non-enforced availableModels allows step-down when list names neither current nor older family model
    expect(
      isModelAllowedByAvailableModelsFallback(
        'claude-sonnet-4-6',
        'claude-sonnet-4-5-20250929',
        {
          availableModels: ['claude-haiku-4-5-20251001'],
          isAvailableModelsEnforced: false,
          olderFamilyModels: ['claude-sonnet-4-5-20250929'],
        },
      ),
    ).toBe(true)

    // Enforced availableModels rejects models outside the list
    expect(
      isModelAllowedByAvailableModelsFallback(
        'claude-sonnet-4-6',
        'claude-sonnet-4-5-20250929',
        {
          availableModels: ['claude-haiku-4-5-20251001'],
          isAvailableModelsEnforced: true,
          olderFamilyModels: ['claude-sonnet-4-5-20250929'],
        },
      ),
    ).toBe(false)
  })

  test('#29 enforced older-model list steps down to next model in same family on GCP/Foundry', () => {
    const step = resolveEnforcedAvailableModelsStepDown('claude-opus-4-6', {
      provider: 'foundry',
      availableModels: [
        'claude-opus-4-6',
        'claude-opus-4-5',
        'claude-sonnet-4-5',
      ],
      isAvailableModelsEnforced: true,
    })
    expect(step).toBe('claude-opus-4-5')

    const viaResolver = resolveAccessFallbackModel({
      model: 'claude-opus-4-6',
      provider: 'anthropicGoogleCloud',
      availableModels: ['claude-opus-4-6', 'claude-opus-4-1'],
      isAvailableModelsEnforced: true,
    })
    expect(viaResolver).toBe('claude-opus-4-1')
  })

  test('#30 gateway custom-wording 4xx refusal steps down opus on Bedrock/GCP/Foundry', () => {
    const nextBedrock = resolveUnrecognizedGatewayModelRefusalFallback(
      {
        model: 'us.anthropic.claude-opus-4-6-v1',
        provider: 'bedrock',
      },
      makeApiError(
        400,
        'Custom gateway policy: model unavailable on this tenant',
      ),
    )
    expect(nextBedrock).toBeTruthy()
    expect(nextBedrock).not.toBe('us.anthropic.claude-opus-4-6-v1')

    const nextFoundry = resolveUnrecognizedGatewayModelRefusalFallback(
      {
        model: 'claude-opus-4-6',
        provider: 'foundry',
      },
      makeApiError(403, 'Gateway rejected requested deployment'),
    )
    expect(nextFoundry).toBeTruthy()
  })

  test('#38 non-streaming fallback JSON parse error and raw abort error helpers', () => {
    expect(
      classifyUnexpectedBody(
        new SyntaxError('JSON Parse error: Unexpected EOF'),
      ),
    ).toBe('not-json')
    expect(tryParseJsonStringBody('{"id":"msg_1","type":"message"}')).toEqual({
      id: 'msg_1',
      type: 'message',
    })
    expect(tryParseJsonStringBody('<html>502 Bad Gateway</html>')).toBe(
      '<html>502 Bad Gateway</html>',
    )
    const abortErr = new Error('The operation was aborted.')
    abortErr.name = 'AbortError'
    expect(isRawAbortError(abortErr)).toBe(true)
    expect(isRawAbortError(new Error('normal error'))).toBe(false)
  })

  test('#83 & #263 decompression error codes include Zlib/Brotli/Zstd/InvalidHTTPResponse', () => {
    expect(DECOMPRESSION_ERROR_CODES.has('ZlibError')).toBe(true)
    expect(DECOMPRESSION_ERROR_CODES.has('BrotliDecompressionError')).toBe(true)
    expect(DECOMPRESSION_ERROR_CODES.has('ZstdDecompressionError')).toBe(true)
    expect(DECOMPRESSION_ERROR_CODES.has('InvalidHTTPResponse')).toBe(true)
  })

  test('#212 & #428 detects HTTP 400 client certificate HTML error page', () => {
    expect(
      isClientCertificate400Error(
        makeApiError(
          400,
          '<html><head><title>400 No required SSL certificate was sent</title></head></html>',
        ),
      ),
    ).toBe(true)
    expect(
      isClientCertificate400Error(
        makeApiError(400, 'The SSL certificate error'),
      ),
    ).toBe(true)
    expect(
      isClientCertificate400Error(
        makeApiError(400, 'bad field', {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'bad field' },
        }),
      ),
    ).toBe(false)
    expect(
      isClientCertificate400Error(
        makeApiError(401, '400 No required SSL certificate was sent'),
      ),
    ).toBe(false)
  })

  test('#314 Bedrock region prefix mismatch diagnosis and guidance', () => {
    expect(extractBedrockRegionPrefix('eu.anthropic.claude-sonnet-4-6')).toBe(
      'eu',
    )
    expect(
      replaceBedrockRegionPrefix('eu.anthropic.claude-sonnet-4-6', 'us'),
    ).toBe('us.anthropic.claude-sonnet-4-6')

    const diagUnconfirmed = diagnoseBedrockRegionPrefixMismatch(
      'eu.anthropic.claude-sonnet-4-6',
    )
    expect(diagUnconfirmed).toEqual({ prefix: 'eu' })

    const diagListed = diagnoseBedrockRegionPrefixMismatch(
      'eu.anthropic.claude-sonnet-4-6-v1',
      ['global.anthropic.claude-sonnet-4-6-v1'],
    )
    expect(diagListed).toEqual({
      prefix: 'eu',
      listedAs: 'global.anthropic.claude-sonnet-4-6-v1',
    })

    const hint = formatBedrockRegionPrefixHint({
      diagnosis: diagUnconfirmed!,
      modelId: 'eu.anthropic.claude-sonnet-4-6',
      rawModel: 'eu.anthropic.claude-sonnet-4-6',
      fallbackSuggestionLine: ' Choose a different model.',
      isSessionModel: true,
      env: {},
    })
    expect(hint).toContain('eu.')
    expect(hint).toContain('global.anthropic.claude-sonnet-4-6')
    expect(hint).toContain('ANTHROPIC_BEDROCK_REGION_PREFIX=global')
  })

  test('#427 detects refused thinking:disabled and latches per host', () => {
    expect(
      isThinkingDisabledRefusedError(
        makeApiError(
          400,
          'thinking.type.disabled is not supported for this model',
        ),
      ),
    ).toBe(true)
    expect(
      isThinkingDisabledRefusedError(
        makeApiError(400, 'invalid_request_error: max_tokens too large'),
      ),
    ).toBe(false)

    expect(isDisabledThinkingRefused('https://api.example.com')).toBe(false)
    markDisabledThinkingRefused('https://api.example.com')
    expect(isDisabledThinkingRefused('https://api.example.com')).toBe(true)
    expect(isDisabledThinkingRefused('https://other.example.com')).toBe(false)
  })

  test('#433 ReplayedThinkingProbe retries unknown 400/422 then strips thinking, and respects disable env var', () => {
    const messagesWithThinking = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal', signature: 'sig' },
          { type: 'text', text: 'hello' },
        ],
      },
    ]
    expect(hasReplayedThinkingBlocks(messagesWithThinking)).toBe(true)
    expect(
      hasReplayedThinkingBlocks([
        { content: [{ type: 'text', text: 'hello' }] },
      ]),
    ).toBe(false)
    const gateway400 = makeApiError(400, 'Gateway error')
    const gateway422 = makeApiError(422, 'Unprocessable entity')
    expect(isUnexplained400Or422ForReplayedThinking(gateway400)).toBe(true)
    expect(isUnexplained400Or422ForReplayedThinking(gateway422)).toBe(true)
    expect(
      isUnexplained400Or422ForReplayedThinking(
        makeApiError(400, 'prompt is too long: 250000 tokens'),
      ),
    ).toBe(false)

    const acceptedBy = new Set<string>()
    const probe = new ReplayedThinkingProbe(
      acceptedBy,
      'claude-sonnet-4-6',
      undefined,
      {
        isFirstPartyDirect: () => false,
        env: {},
      },
    )
    expect(probe.nextStep(messagesWithThinking)).toBe('repeat')
    probe.take('repeat', gateway400)
    expect(probe.nextStep(messagesWithThinking)).toBe('strip')
    probe.take('strip', gateway400)
    expect(probe.nextStep(messagesWithThinking)).toBeUndefined()
    expect(probe.isRefusedToo(gateway422)).toBe(true)
    expect(probe.errorToShow(gateway422, true)).toBe(gateway400)

    const disabledProbe = new ReplayedThinkingProbe(
      new Set<string>(),
      'claude-sonnet-4-6',
      undefined,
      {
        isFirstPartyDirect: () => false,
        env: { CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE: '1' },
      },
    )
    expect(disabledProbe.nextStep(messagesWithThinking)).toBeUndefined()
  })
})

describe('Wave 1B (2.1.331 -> 2.1.334): Auth, Cloud Credentials & Helpers', () => {
  test('#9 verifyOAuthLoginSaved throws actionable LoginNotSavedError for lock file and full disk', async () => {
    await expect(
      verifyOAuthLoginSaved(
        {
          success: false,
          fault: { at: 'lock', code: 'ELOCKED' },
          landedToken: { accessToken: 'tok-1' },
        },
        {
          configDir: '/tmp/claude-cfg',
          readBack: async () => null,
        },
      ),
    ).rejects.toThrow(LoginNotSavedError)

    try {
      await verifyOAuthLoginSaved(
        {
          success: false,
          fault: { at: 'file', code: 'ENOSPC' },
          landedToken: { accessToken: 'tok-1' },
        },
        {
          configDir: '/tmp/claude-cfg',
          readBack: async () => null,
        },
      )
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(LoginNotSavedError)
      expect((err as Error).message).toContain('is full (ENOSPC)')
    }

    // If read-back confirms the token actually landed, does not throw
    await expect(
      verifyOAuthLoginSaved(
        {
          success: false,
          fault: { at: 'file', code: 'EIO' },
          landedToken: { accessToken: 'tok-landed' },
        },
        {
          readBack: async () => ({
            claudeAiOauth: { accessToken: 'tok-landed' },
          }),
        },
      ),
    ).resolves.toBeUndefined()
  })

  test('#40 execHelperCommandWithHardTimeout terminates past deadline without hanging', async () => {
    const start = Date.now()
    const res = await execHelperCommandWithHardTimeout('sleep 30', {
      shell: true,
      timeoutMs: 120,
      forceKillAfterMs: 100,
    })
    const elapsed = Date.now() - start
    expect(res.failed).toBe(true)
    expect(res.timedOut).toBe(true)
    expect(elapsed).toBeLessThan(3_000)
  })

  test('#120 & #215 awsCredentialExport 10-minute timeout constant and AuthRefreshProcessGuard', () => {
    expect(AWS_CREDENTIAL_EXPORT_TIMEOUT_MS).toBe(10 * 60 * 1000)

    const makeFakeProc = () => ({
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => true,
    })

    const okGuard = new AuthRefreshProcessGuard(makeFakeProc(), {
      timeoutMs: 60_000,
    })
    try {
      expect(isAuthRefreshCompleted(0, okGuard)).toBe(true)
      expect(isAuthRefreshCompleted(1, okGuard)).toBe(false)
    } finally {
      okGuard.settle()
    }

    const timeoutGuard = new AuthRefreshProcessGuard(makeFakeProc(), {
      timeoutMs: 60_000,
    })
    try {
      timeoutGuard.kill('timeout')
      // Even if exit code is 0, a timed-out/canceled refresh is NOT completed
      expect(isAuthRefreshCompleted(0, timeoutGuard)).toBe(false)
    } finally {
      timeoutGuard.settle()
    }

    const cancelGuard = new AuthRefreshProcessGuard(makeFakeProc(), {
      timeoutMs: 60_000,
    })
    try {
      cancelGuard.kill('abort')
      expect(isAuthRefreshCompleted(0, cancelGuard)).toBe(false)
    } finally {
      cancelGuard.settle()
    }
  })

  test('#254 & #265 macOS Desktop GCE metadata suppression and PluggableAuthHandler patch', () => {
    expect(
      shouldSuppressMacosDesktopGceMetadata({
        platform: 'darwin',
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      }),
    ).toBe(true)
    expect(
      shouldSuppressMacosDesktopGceMetadata({
        platform: 'darwin',
        env: {
          CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
          GCE_METADATA_HOST: 'metadata.internal:8080',
        },
      }),
    ).toBe(false)
    expect(
      shouldSuppressMacosDesktopGceMetadata({
        platform: 'linux',
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      }),
    ).toBe(false)

    // Idempotent runtime patch succeeds cleanly
    expect(() => patchGoogleAuthPluggableAuthHandler()).not.toThrow()
    expect(() => patchGoogleAuthPluggableAuthHandler()).not.toThrow()
  })

  test('#284 & #518 readAwsLoginTokenFileFresh and parseAwsProfileNames filtering', async () => {
    const dir = makeTempDir('aws-profiles-')
    const configText = `
[default]
region = us-east-1

[profile dev-role]
region = us-west-2

[services my-custom-svc]
s3 =
  endpoint_url = http://localhost:4566

[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
`
    const credsText = `
[default]
aws_access_key_id = AKIA...

[prod-creds]
aws_access_key_id = AKIA...
`
    expect(parseAwsProfileNames(configText, credsText)).toEqual([
      'default',
      'dev-role',
      'prod-creds',
    ])

    // Fresh token file read reads directly from disk (no shared-ini cache) and rejects when absent
    const loginSession = 'arn:aws:sts::123456789012:assumed-role/dev/user'
    const tokenHash = createHash('sha256')
      .update(Buffer.from(loginSession, 'utf8'))
      .digest('hex')
    const tokenPath = join(dir, `${tokenHash}.json`)
    const tokenPayload = {
      accessToken: {
        accessKeyId: 'ASIA123',
        secretAccessKey: 'secret123',
        sessionToken: 'sess123',
        accountId: '123456789012',
        expiresAt: '2099-01-01T00:00:00Z',
      },
      clientId: 'cli-1',
      refreshToken: 'ref-1',
      dpopKey: 'dpop-1',
    }
    writeFileSync(tokenPath, JSON.stringify(tokenPayload))
    const loaded = await readAwsLoginTokenFileFresh(loginSession, {
      cacheDir: dir,
    })
    expect(loaded.accessToken.accessKeyId).toBe('ASIA123')
    await expect(
      readAwsLoginTokenFileFresh('nonexistent-session', {
        cacheDir: dir,
      }),
    ).rejects.toThrow()
  })

  test('#501 AuthCodeListener rejects immediately when sign-in page onReady fails', async () => {
    const listener = new AuthCodeListener()
    await listener.start()
    try {
      await expect(
        listener.waitForAuthorization('state-123', async () => {
          throw new Error('Could not open sign-in page')
        }),
      ).rejects.toThrow('Could not open sign-in page')
    } finally {
      listener.close()
    }
  })

  test('#506 formatAuthStatusJson preserves Hebrew/Arabic folder names without reversing and escapes bidi control chars', () => {
    const hebrewDir = '/Users/dev/פרויקט/.claude/projects'
    const arabicDir = '/Users/dev/مشروع/.claude'
    const formatted = formatAuthStatusJson({
      loggedIn: true,
      projectsDirectory: hebrewDir,
      configDirectory: `${arabicDir}\u202e`,
    })
    // Logical order of Hebrew & Arabic characters is preserved verbatim
    expect(formatted).toContain(hebrewDir)
    expect(formatted).toContain('/Users/dev/مشروع/.claude')
    // Invisible bidi override char is escaped to \u202e
    expect(formatted).toContain('\\u202e')
    expect(formatted).not.toContain('\u202e')
    const reparsed = JSON.parse(formatted) as Record<string, unknown>
    expect(reparsed.projectsDirectory).toBe(hebrewDir)
  })
})

describe('Wave 1B (2.1.331 -> 2.1.334): OpenTelemetry & MCP OTEL', () => {
  test('#5 & #107 SendUserMessage & Cowork message tool OTEL assistant_response and tool_input redaction', () => {
    const briefTool = { name: 'SendUserMessage' }
    const coworkTool = {
      name: 'mcp__cowork__send_user_message',
      mcpInfo: {
        source: 'sdk',
        serverName: 'cowork',
        toolName: 'send_user_message',
      },
    }
    expect(isUserMessageToolForOtel(briefTool)).toBe(true)
    expect(isUserMessageToolForOtel(coworkTool)).toBe(true)
    expect(isUserMessageToolForOtel({ name: 'Bash' })).toBe(false)

    // With response logging OFF, tool_input shows only length
    const redacted = redactUserMessageToolInputForOtel(
      briefTool,
      { message: 'Secret reply to user', status: 'normal' },
      { OTEL_LOG_ASSISTANT_RESPONSES: '0' },
    ) as Record<string, unknown>
    expect(redacted.message).toBe('<20 chars; not recorded>')
    expect(redacted.status).toBe('normal')

    // With OTEL_LOG_ASSISTANT_RESPONSES=1, tool_input keeps full text
    const unredacted = redactUserMessageToolInputForOtel(
      coworkTool,
      { message: 'Visible reply' },
      { OTEL_LOG_ASSISTANT_RESPONSES: '1' },
    ) as Record<string, unknown>
    expect(unredacted.message).toBe('Visible reply')

    // extractToolInputForTelemetry respects OTEL_LOG_TOOL_DETAILS + redaction
    const prevDetails = process.env.OTEL_LOG_TOOL_DETAILS
    process.env.OTEL_LOG_TOOL_DETAILS = '1'
    try {
      const jsonOff = extractToolInputForTelemetry(
        { message: 'Hello world' },
        briefTool,
        { OTEL_LOG_ASSISTANT_RESPONSES: '0' },
      )
      expect(jsonOff).toContain('<11 chars; not recorded>')
      expect(jsonOff).not.toContain('Hello world')
    } finally {
      if (prevDetails === undefined) delete process.env.OTEL_LOG_TOOL_DETAILS
      else process.env.OTEL_LOG_TOOL_DETAILS = prevDetails
    }

    // #5: logToolAssistantResponseEvent returns true only when response logging is on
    expect(
      logToolAssistantResponseEvent({
        tool: briefTool,
        toolUseID: 'tu_1',
        input: { message: 'Hello user!' },
        assistantMessage: {
          uuid: '00000000-0000-0000-0000-000000000001',
          requestId: 'req-1',
        },
        env: { OTEL_LOG_ASSISTANT_RESPONSES: '0' },
      }),
    ).toBe(false)
    expect(
      logToolAssistantResponseEvent({
        tool: coworkTool,
        toolUseID: 'tu_2',
        input: { message: 'Hello cowork user!' },
        assistantMessage: {
          uuid: '00000000-0000-0000-0000-000000000002',
          requestId: 'req-2',
        },
        env: { OTEL_LOG_ASSISTANT_RESPONSES: '1' },
      }),
    ).toBe(true)
  })

  test('#70 suppresses failed mcp_server_connection OTEL event for built-in server disabled for account', () => {
    const config = {
      type: 'http' as const,
      url: 'https://api.anthropic.com/mcp/artifacts',
      scope: 'dynamic' as const,
    }
    expect(
      isBuiltinMcpServerDisabledForAccount({
        name: 'claude-artifacts',
        type: 'failed',
        errorCode: '404',
        config,
      }),
    ).toBe(true)
    expect(
      emitMcpServerConnectionOtelEvent('claude-artifacts', config, {
        status: 'failed',
        durationMs: 42,
        errorCode: '404',
        error: 'Not available for this account right now',
      }),
    ).toBe(false)

    // Non-builtin server still emits failed event
    expect(
      emitMcpServerConnectionOtelEvent('my-custom-mcp', config, {
        status: 'failed',
        durationMs: 42,
        errorCode: '404',
        error: 'Not found',
      }),
    ).toBe(true)
  })

  test('#106 default OTEL service.name is claude-code-desktop for Desktop Code tab sessions', () => {
    expect(
      isDesktopCodeTabSession({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }),
    ).toBe(true)
    expect(
      resolveDefaultOtelServiceName({
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      }),
    ).toBe('claude-code-desktop')
    expect(
      resolveDefaultOtelServiceName({
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p',
      }),
    ).toBe('claude-code-desktop')
    // Cowork & CLI keep claude-code
    expect(
      resolveDefaultOtelServiceName({
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
        CLAUDE_CODE_IS_COWORK: '1',
      }),
    ).toBe('claude-code')
    expect(
      resolveDefaultOtelServiceName({ CLAUDE_CODE_ENTRYPOINT: 'cli' }),
    ).toBe('claude-code')
  })

  test('#239 byte-bounded OTEL log batching splits large batches and drops when pending budget exceeded', async () => {
    const makeRec = (len: number) =>
      ({
        body: 'claude_code.assistant_response',
        attributes: { response: 'x'.repeat(len) },
      }) as unknown as ReadableLogRecord

    const chunks = splitLogBatchByByteBudget(
      [makeRec(600), makeRec(600), makeRec(600)],
      1000,
    )
    expect(chunks.length).toBe(3)

    // Slow exporter holding pending bytes triggers drop on second large batch
    let resolveSlow!: (r: { code: ExportResultCode }) => void
    const slowExporter = {
      export(
        _logs: ReadableLogRecord[],
        cb: (r: { code: ExportResultCode }) => void,
      ) {
        resolveSlow = cb
      },
      async forceFlush() {},
      async shutdown() {},
    }
    const wrapped = wrapLogExporterWithByteBounds(slowExporter, {
      maxPendingBytes: 1500,
      softMaxBatchBytes: 5000,
    })

    const firstDone = new Promise<{ code: ExportResultCode }>(res =>
      wrapped.export([makeRec(1000)], res),
    )
    const secondDone = await new Promise<{
      code: ExportResultCode
      error?: Error
    }>(res => wrapped.export([makeRec(1000)], res))
    expect(secondDone.code).toBe(ExportResultCode.FAILED)
    expect(secondDone.error?.message).toContain('byte budget exceeded')

    resolveSlow({ code: ExportResultCode.SUCCESS })
    expect((await firstDone).code).toBe(ExportResultCode.SUCCESS)
  })

  test('#447 OTLP/HTTP headers follow renewed Desktop host sign-in token dynamically', () => {
    const env: NodeJS.ProcessEnv = {
      CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'ANTHROPIC_AUTH_TOKEN',
      ANTHROPIC_AUTH_TOKEN: 'token-v1',
    }
    expect(resolveDynamicHostOtelAuthHeader(env)).toBe('Bearer token-v1')
    const staticHeaders = {
      Authorization: 'Bearer token-v1',
      'X-Team': 'eng',
    }

    // Token is renewed mid-session
    env.ANTHROPIC_AUTH_TOKEN = 'token-v2-renewed'
    const merged = mergeDynamicHostOtelHeaders(staticHeaders, true, env)
    expect(merged.Authorization).toBe('Bearer token-v2-renewed')
    expect(merged['X-Team']).toBe('eng')
  })
})

describe('Wave 1B (2.1.331 -> 2.1.334): Named Pipe, Effort, RateLimitMsg, Sandbox CA & DesignSync', () => {
  test('#10 readFileInRange times out cleanly on an unwrited named pipe (FIFO)', async () => {
    expect(NAMED_PIPE_WRITER_WAIT_MS).toBe(20_000)
    if (process.platform === 'win32') return

    const dir = makeTempDir('fifo-timeout-')
    const fifoPath = join(dir, 'locked.env')
    execFileSync('mkfifo', [fifoPath])

    const start = Date.now()
    await expect(
      readFileInRange(fifoPath, 0, undefined, undefined, undefined, {
        polledPipe: { writerWaitMs: 60 },
      }),
    ).rejects.toThrow(NamedPipeTimeoutError)
    expect(Date.now() - start).toBeLessThan(2_000)
  })

  test('#44 resolveRemoteSessionEffortLevel preserves --effort even when CLAUDE_CODE_EFFORT_LEVEL matches it', () => {
    expect(
      resolveRemoteSessionEffortLevel({
        cliEffort: 'high',
        envEffort: 'high',
      }),
    ).toBe('high')
    expect(
      resolveRemoteSessionEffortLevel({
        cliEffort: 'max',
        envEffort: 'low',
      }),
    ).toBe('max')
    expect(
      resolveRemoteSessionEffortLevel({
        cliEffort: undefined,
        envEffort: 'unset',
      }),
    ).toBeUndefined()
  })

  test('#51 replies starting with "You\'ve used" or "You\'ve hit your" only render as rate-limit error when isApiError=true', () => {
    expect(
      shouldRenderAsRateLimitErrorMessage(
        "You've used a clean architecture pattern here.",
        false,
      ),
    ).toBe(false)
    expect(
      shouldRenderAsRateLimitErrorMessage(
        "You've hit your testing target for this module.",
        false,
      ),
    ).toBe(false)
    expect(
      shouldRenderAsRateLimitErrorMessage(
        "You've hit your 5-hour limit · resets 3pm",
        true,
      ),
    ).toBe(true)
  })

  test('#441 macOS sandbox corporate CA file & GIT_CONFIG_SYSTEM shell prelude', async () => {
    const dir = makeTempDir('sandbox-ca-')
    const fakeSystemCa = join(dir, 'system.pem')
    const fakeCorpPem = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBfjCCASWgAwIBAgIUAoR681k5lFL6zGnPRFMQyjcPq+YwCgYIKoZIzj0EAwIw',
      'FTETMBEGA1UEAwwKVGVzdENvcnBDQTAeFw0yNjEyMDMwMjE3MTVaFw0zNjExMzAw',
      'MjE3MTVaMBUxEzARBgNVBAMMClRlc3RDb3JwQ0EwWTATBgcqhkjOPQIBBggqhkjO',
      'PQMBBwNCAATQdaSMOfNDVGm1cmC0x/IMoul5OPfIIV4v9p5dwqIy23zNjorPog9A',
      '9NVnvYmmM1s6gbGjh/hd2dEn5pj47F9go1MwUTAdBgNVHQ4EFgQUzgQ3pOKfbmUx',
      'oxdiQjMu5AxN9tUwHwYDVR0jBBgwFoAUzgQ3pOKfbmUxoxdiQjMu5AxN9tUwDwYD',
      'VR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiAuldH+4tjgT2mFyScBPAqv',
      'dl5oS3UBjrYQRS5Alg+z6wIgfSvhWBETfQSWY+xX988/7rveBuhsqtmPqY7YKvvN',
      'llQ=',
      '-----END CERTIFICATE-----',
    ].join('\n')
    const fakeSystemPem = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBhzCCAS2gAwIBAgIUMUcAqyQFeLAmfYRTBSyqVKtIkQwwCgYIKoZIzj0EAwIw',
      'GTEXMBUGA1UEAwwOVGVzdFN5c3RlbVJvb3QwHhcNMjYxMjAzMDIxNzE1WhcNMzYx',
      'MTMwMDIxNzE1WjAZMRcwFQYDVQQDDA5UZXN0U3lzdGVtUm9vdDBZMBMGByqGSM49',
      'AgEGCCqGSM49AwEHA0IABLiXaNhyR7D+mJ/W3tYKTFoW7yysgfH1KMX0OtIFOc0F',
      '6jM/cL0PBOAritrHFBz3w996ao6yl28j2uD/UiE3arujUzBRMB0GA1UdDgQWBBTK',
      'qm3Ho+HQunVfOg/B3mkTC5hmQzAfBgNVHSMEGDAWgBTKqm3Ho+HQunVfOg/B3mkT',
      'C5hmQzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIGCDxfgTH8xr',
      '/oNUdWEuHpW6biHY5r4Yydlp1TuuZ1SwAiEA54rHPlJrvkQpOy+H9FMwdcsNuYyt',
      '6/WdnZz6RhOipGE=',
      '-----END CERTIFICATE-----',
      '',
    ].join('\n')
    writeFileSync(fakeSystemCa, fakeSystemPem)

    // Non-macOS returns undefined
    expect(
      await buildMacOsSandboxCommandCaFile({
        extraCaPemBlocks: [fakeCorpPem],
        platform: 'linux',
        systemCaPath: fakeSystemCa,
        outputDir: dir,
      }),
    ).toBeUndefined()

    // macOS with corporate CA writes merged PEM + gitconfig and builds shell prelude
    const result = await buildMacOsSandboxCommandCaFile({
      extraCaPemBlocks: [fakeCorpPem],
      platform: 'macos',
      systemCaPath: fakeSystemCa,
      systemGitConfigPath: join(dir, 'nonexistent-gitconfig'),
      outputDir: dir,
    })
    expect(result).toBeDefined()
    expect(result!.privateCertCount).toBe(1)
    expect(result!.totalCertCount).toBe(2)

    const prelude = buildSandboxGitCaShellPrelude(result!)
    expect(prelude).toBeTruthy()
    expect(prelude).toContain('GIT_SSL_CAINFO+x')
    expect(prelude).toContain(
      `export GIT_CONFIG_SYSTEM=${result!.gitConfigPath}`,
    )
  })

  test('#451 API-key process denial of allow_design_sync does not poison signed-in session', () => {
    const stripped = stripNonTransferableApiKeyDenials(
      {
        allow_design_sync: { allowed: false },
        allow_web_fetch: { allowed: false },
      },
      'key',
    )
    expect(stripped.allow_design_sync).toBeUndefined()
    expect(stripped.allow_web_fetch).toEqual({ allowed: false })

    // Foreign cache written by an API-key process must NOT deny allow_design_sync
    hintFromRefusedPolicyBody(
      { restrictions: { allow_design_sync: { allowed: false } } },
      { stampKind: 'key' },
    )
    expect(
      isPolicyLimitsAllowed('allow_design_sync', {
        eligible: true,
        restrictions: null,
      }),
    ).toBe(true)
  })

  test('#553 /design-sync explains why session cannot publish and succeeds when artifact toolSet is available (even with telemetry off)', () => {
    const cloudReason = explainDesignSyncNoArtifactReason({
      inCloud: true,
      isDrivenFromElsewhere: false,
      hasTools: false,
      hasBuiltIn: false,
    })
    expect(cloudReason.reason).toBe('cloud_session')
    expect(cloudReason.why).toContain('cloud session')

    const orgDenied = explainDesignSyncNoArtifactReason({
      inCloud: false,
      isDrivenFromElsewhere: false,
      organizationDeniedArtifacts: true,
      hasTools: false,
      hasBuiltIn: false,
    })
    expect(orgDenied.reason).toBe('organization_denied')
    expect(orgDenied.why).toContain('organization does not allow artifacts')

    const roadWithArtifact = resolveDesignSyncRoad({
      inCloud: false,
      isDrivenFromElsewhere: false,
      hasTools: false,
      isConnecting: false,
      hasBuiltIn: true,
      mayHaveTypesIfStartedNow: false,
      toolSet: 'builtin',
    })
    expect(roadWithArtifact).toEqual({ to: 'artifact', toolSet: 'builtin' })

    const roadNowhereRepo = resolveDesignSyncRoad(
      {
        inCloud: false,
        isDrivenFromElsewhere: true,
        hasTools: false,
        isConnecting: false,
        hasBuiltIn: false,
        mayHaveTypesIfStartedNow: false,
        toolSet: null,
      },
      { hasRepoArtifactJson: true },
    )
    expect(roadNowhereRepo.to).toBe('nowhere')
    if (roadNowhereRepo.to === 'nowhere') {
      expect(roadNowhereRepo.reason).toBe('driven_from_elsewhere')
      expect(roadNowhereRepo.prompt).toContain('.design-sync/artifact.json')
    }
  })
})
