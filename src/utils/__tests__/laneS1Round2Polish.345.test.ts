import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
  setMainLoopModelOverride,
  setOriginalCwd,
  setProjectRoot,
  switchSession,
} from '../../bootstrap/state.js'
import { applyGatewayResumedSessionModel } from '../../cli/main/resumeLaunch.js'
import { clearConversation } from '../../commands/clear/conversation.js'
import { buildOverdueSessionStartInjections } from '../../query.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { checkArtifactActionPermissions } from '../../tools/ArtifactTool/permissions.js'
import {
  collectArtifactAssetsBySha256,
  resolveCombinedPublishFiles,
} from '../../tools/ArtifactTool/publishFilesPlan.js'
import type { Message } from '../../types/message.js'
import { createFileStateCacheWithSizeLimit } from '../fileStateCache.js'
import { createAttachmentMessage } from '../attachments.js'
import {
  captureHooksConfigSnapshot,
  getHookMatcherProjectRoot,
  getHooksConfigFromSnapshot,
  resetHooksConfigSnapshot,
} from '../hooks/hooksConfigSnapshot.js'
import {
  clearSessionStartHookState,
  consumeOverdueSessionStartHooks,
  deferSessionStartHooks,
  recordCapturedSessionStartResult,
} from '../hooks/hookSessionAndPromptEvents.js'
import {
  probeAndApplyThirdPartyTierDefaults,
  probeThirdPartyModelAvailability,
  type ThirdPartyLiveProbeClient,
} from '../model/thirdPartyModelUpgrade.js'
import { resolveSandboxRuntimeOnPath } from '../sandbox/adapter/diagnostics.js'
import * as settingsModule from '../settings/settings.js'
import * as mdmSettings from '../settings/mdm/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { isSafeWorktreeLoopOrSourceCommand } from '../Shell.js'

const SAVED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_ACCESS_KEY_ID',
  'AWS_REGION',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
] as const

const savedEnv: Record<string, string | undefined> = {}
function saveEnv(): void {
  for (const k of SAVED_ENV_KEYS) {
    savedEnv[k] = process.env[k]
  }
}
function restoreEnv(): void {
  for (const k of SAVED_ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = savedEnv[k]
    }
  }
}

describe('Round 2 Polish Lane S1 — Domain A & B P1 fixes + P2 guards (2.1.345)', () => {
  const origProjectRoot = getProjectRoot()
  const origCwd = getOriginalCwd()
  const origSessionId = getSessionId()

  afterEach(() => {
    setMainLoopModelOverride(null)
    setProjectRoot(origProjectRoot)
    setOriginalCwd(origCwd)
    switchSession(origSessionId, null)
    resetHooksConfigSnapshot()
    mdmSettings.clearMdmSettingsCache()
    resetSettingsCache()
    restoreEnv()
  })

  test('#306 P1: Bedrock live probe uses beta.messages.create(max_tokens:1) when countTokens is deleted and steps down on HTTP 400/403/404', async () => {
    const createCalls: Array<{
      model: string
      max_tokens: number
      messages: Array<{ role: 'user'; content: string }>
    }> = []

    const primaryId = 'us.anthropic.claude-sonnet-4-6-20260514-v1:0'
    const fallbackId = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'

    // Simulate @anthropic-ai/bedrock-sdk: client.beta.messages.countTokens is deleted (undefined)
    const bedrockClient: ThirdPartyLiveProbeClient = {
      beta: {
        messages: {
          create: async body => {
            createCalls.push(body)
            if (body.model === primaryId) {
              const err = Object.assign(new Error('Access denied'), {
                status: 403,
              })
              throw err
            }
            return { id: 'msg_ok' }
          },
        },
      },
    }

    const env: NodeJS.ProcessEnv = {
      AWS_ACCESS_KEY_ID: 'AKIA_TEST',
      AWS_REGION: 'us-east-1',
    }

    const unavailable = await probeThirdPartyModelAvailability(
      'bedrock',
      primaryId,
      {
        env,
        liveProbe: true,
        timeoutMs: 500,
        getClient: async () => bedrockClient,
      },
    )
    expect(unavailable).toBe(false)
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toEqual({
      model: primaryId,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    })

    // End-to-end step-down via probeAndApplyThirdPartyTierDefaults
    const results = await probeAndApplyThirdPartyTierDefaults('bedrock', {
      env,
      liveProbe: true,
      timeoutMs: 500,
      extraCandidatesByTier: {
        sonnet: [primaryId, fallbackId],
      },
      getClient: async () => bedrockClient,
    })
    expect(results.sonnet?.steppedDown).toBe(true)
    expect(results.sonnet?.modelId).toBe(fallbackId)
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(fallbackId)

    // Non-Bedrock client without countTokens also falls back to create() instead of swallowing TypeError
    const vertexNoCountTokensCalls: string[] = []
    const vertexWithoutCountTokens: ThirdPartyLiveProbeClient = {
      beta: {
        messages: {
          create: async body => {
            vertexNoCountTokensCalls.push(body.model)
            throw Object.assign(new Error('Not found'), { status: 404 })
          },
        },
      },
    }
    const vertexUnavailable = await probeThirdPartyModelAvailability(
      'vertex',
      'claude-sonnet-4-6',
      {
        env: { GCLOUD_PROJECT: 'proj-1', CLOUD_ML_REGION: 'us-east5' },
        liveProbe: true,
        timeoutMs: 500,
        getClient: async () => vertexWithoutCountTokens,
      },
    )
    expect(vertexUnavailable).toBe(false)
    expect(vertexNoCountTokensCalls).toEqual(['claude-sonnet-4-6'])
  })

  test('#308 P1: explicit --model override is never overwritten by resumed session gateway model', async () => {
    saveEnv()
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.internal'
    delete process.env.CLAUDE_CODE_USE_BEDROCK
    delete process.env.CLAUDE_CODE_USE_VERTEX
    delete process.env.CLAUDE_CODE_USE_FOUNDRY

    // Without override: gateway model from resumed session IS applied
    setMainLoopModelOverride(null)
    const stateNoOverride: AppState = {
      ...getDefaultAppState(),
      mainLoopModel: 'claude-sonnet-4-6',
    }
    applyGatewayResumedSessionModel(
      { sessionModel: 'gateway-custom-model-v2' },
      stateNoOverride,
    )
    expect(stateNoOverride.mainLoopModel).toBe('gateway-custom-model-v2')

    // With explicit --model CLI override: MUST NOT overwrite mainLoopModel
    setMainLoopModelOverride('explicit-cli-model')
    const stateWithOverride: AppState = {
      ...getDefaultAppState(),
      mainLoopModel: 'explicit-cli-model',
    }
    applyGatewayResumedSessionModel(
      { sessionModel: 'gateway-custom-model-v2' },
      stateWithOverride,
    )
    expect(stateWithOverride.mainLoopModel).toBe('explicit-cli-model')

    // Verify ResumeConversation.tsx guards its gateway model preservation identically
    const resumeScreenSrc = await Bun.file(
      join(import.meta.dir, '../../screens/ResumeConversation.tsx'),
    ).text()
    expect(resumeScreenSrc).toContain(
      'if (!getMainLoopModelOverride() && isCustomAnthropicBaseUrlProxy())',
    )
  })

  test('#314 P1: isSafeWorktreeLoopOrSourceCommand rejects quote, backtick, and backslash truncation bypasses', () => {
    const root = '/tmp/wt'
    const bypassCommands = [
      'for f in 1; do cd /tmp/wt"/../../outside"; done',
      "for f in 1; do cd /tmp/wt'/../../outside'; done",
      'for f in 1; do cd sub`printf /../../outside`; done',
      'for f in 1; do cd /tmp/wt\\ /../../outside; done',
      'for f in 1; do cd -P sub"/../../outside"; done',
      'for f in 1; do pushd sub"/../../outside"; done',
      "for f in 1; do pushd sub'/../../outside'; done",
      'for f in 1; do pushd sub`printf /../../outside`; done',
      'for f in 1; do pushd sub\\dir; done',
      'source sub"/../../evil.sh"',
      "source sub'/../../evil.sh'",
      'source sub`printf /../../evil.sh`',
      'source sub\\evil.sh',
      '. sub"/../../evil.sh"',
      ". sub'/../../evil.sh'",
      '. sub`printf /../../evil.sh`',
    ]
    for (const cmd of bypassCommands) {
      expect(isSafeWorktreeLoopOrSourceCommand(cmd, root)).toBe(false)
    }

    // Legitimate non-git loops/source remain allowed
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in *.ts; do echo "$f"; done',
        root,
      ),
    ).toBe(true)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd /tmp/wt/sub && ls; done',
        root,
      ),
    ).toBe(true)
    expect(
      isSafeWorktreeLoopOrSourceCommand('source ./scripts/env.sh', root),
    ).toBe(true)
  })

  test('#312 P1: annotateProjectHooksWithRoot stamps projectSettings root after /cd instead of stale getProjectRoot()', () => {
    const projectA = resolve('/tmp/project-a-312')
    const projectB = resolve('/tmp/project-b-312')
    setProjectRoot(projectA)
    setOriginalCwd(projectB)

    const projMatcher = {
      matcher: 'Bash',
      hooks: [
        { type: 'command' as const, command: 'echo "$CLAUDE_PROJECT_DIR"' },
      ],
    }
    const fakeProjectHooks = { PreToolUse: [projMatcher] }

    const sourceSpy = spyOn(
      settingsModule,
      'getSettingsForSource',
    ).mockImplementation(source => {
      if (source === 'projectSettings') {
        return { hooks: fakeProjectHooks }
      }
      return null
    })
    const mergedSpy = spyOn(
      settingsModule,
      'getSettings_DEPRECATED',
    ).mockReturnValue({
      hooks: fakeProjectHooks,
    })

    try {
      captureHooksConfigSnapshot()
      const hooks = getHooksConfigFromSnapshot()
      const annotatedMatcher = hooks?.PreToolUse?.[0]
      expect(annotatedMatcher).toBeDefined()
      expect(getHookMatcherProjectRoot(annotatedMatcher!)).toBe(projectB)
      expect(getHookMatcherProjectRoot(annotatedMatcher!)).not.toBe(projectA)
    } finally {
      sourceSpy.mockRestore()
      mergedSpy.mockRestore()
    }
  })

  test('#32 P1: ArtifactTool hardens published paths, enforces auxiliary Read deny/ask & edits+root in permissions, and paginates/propagates asset list errors', async () => {
    // 1. validateArtifactPublishedPath rejects Windows drive-relative paths & NUL bytes
    for (const badPath of [
      'C:index.html',
      'd:sub/app.js',
      'C:/evil.html',
      'foo\0bar.html',
      'index.html\0',
    ]) {
      const res = resolveCombinedPublishFiles({
        files: { [badPath]: '/tmp/file.html' },
        targetPath: 'index.html',
        isExistingArtifact: false,
        hasEdits: false,
      })
      expect(res.ok).toBe(false)
    }

    // 2. permissions.ts enforces auxiliary Read deny/ask and allows edits + root without top-level file_path
    const workDir = mkdtempSync(join(tmpdir(), 'artifact-perm-s1-work-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'artifact-perm-s1-outside-'))
    try {
      setOriginalCwd(workDir)
      const indexFile = join(workDir, 'index.html')
      const localSecret = join(workDir, 'secret.txt')
      const outsideSecret = join(outsideDir, 'outside.txt')
      writeFileSync(indexFile, '<html>ok</html>')
      writeFileSync(localSecret, 'top-secret')
      writeFileSync(outsideSecret, 'outside-secret')

      const makeCtx = (
        overrides: Partial<AppState['toolPermissionContext']> = {},
      ): ToolUseContext => {
        const appState: AppState = {
          ...getDefaultAppState(),
          toolPermissionContext: {
            ...getDefaultAppState().toolPermissionContext,
            mode: 'default',
            additionalWorkingDirectories: new Map([
              [workDir, { path: workDir, source: 'session' }],
            ]),
            ...overrides,
          },
        }
        return {
          getAppState: () => appState,
          toolUseId: 'tu-s1-test',
        } as unknown as ToolUseContext
      }

      // Auxiliary file with Read deny rule -> MUST return deny
      const denyRes = await checkArtifactActionPermissions(
        {
          action: 'publish',
          file_path: indexFile,
          files: { 'secret.txt': localSecret },
        },
        makeCtx({
          alwaysDenyRules: { userSettings: [`Read(/${localSecret})`] },
        }),
        workDir,
      )
      expect(denyRes.behavior).toBe('deny')

      // Auxiliary file with Read ask rule -> MUST return Read ask (not bypassed!)
      const askRes = await checkArtifactActionPermissions(
        {
          action: 'publish',
          file_path: indexFile,
          files: { 'secret.txt': localSecret },
        },
        makeCtx({
          alwaysAskRules: { userSettings: [`Read(/${localSecret})`] },
        }),
        workDir,
      )
      expect(askRes.behavior).toBe('ask')
      if (askRes.behavior === 'ask') {
        expect(askRes.message).toContain(localSecret)
      }

      // Auxiliary file outside working directory -> MUST trigger Read ask naming the outside file
      const outsideRes = await checkArtifactActionPermissions(
        {
          action: 'publish',
          file_path: indexFile,
          files: { 'outside.txt': outsideSecret },
        },
        makeCtx(),
        workDir,
      )
      expect(outsideRes.behavior).toBe('ask')
      if (outsideRes.behavior === 'ask') {
        expect(outsideRes.message).toContain(outsideSecret)
        expect(outsideRes.message).toMatch(/read/i)
      }

      // edits + root without top-level file_path -> MUST NOT be denied for missing file_path
      const rootEditsRes = await checkArtifactActionPermissions(
        {
          action: 'publish',
          root: workDir,
          edits: [{ old_string: 'ok', new_string: 'updated' }],
        },
        makeCtx({
          mode: 'acceptEdits',
        }),
        workDir,
      )
      expect(rootEditsRes.behavior).not.toBe('deny')
    } finally {
      rmSync(workDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }

    // 3. collectArtifactAssetsBySha256 paginates, propagates errors, and preserves sha256 collisions as string[]
    const requestedCursors: Array<string | undefined> = []
    const paginated = await collectArtifactAssetsBySha256({
      slug: 'test-slug',
      listAssets: async ({ after }) => {
        requestedCursors.push(after)
        if (!after) {
          return {
            kind: 'ok',
            assets: [
              { id: 'asset-1', sha256: 'sha-dup' },
              { id: 'asset-2', sha256: 'sha-p1' },
            ],
            next: 'cursor-2',
          }
        }
        return {
          kind: 'ok',
          assets: [
            { id: 'asset-3', sha256: 'sha-dup' },
            { id: 'asset-4', sha256: 'sha-p2' },
          ],
        }
      },
    })
    expect(requestedCursors).toEqual([undefined, 'cursor-2'])
    expect(paginated.kind).toBe('ok')
    if (paginated.kind === 'ok') {
      expect(paginated.bySha256.get('sha-p1')).toEqual(['asset-2'])
      expect(paginated.bySha256.get('sha-p2')).toEqual(['asset-4'])
      expect(paginated.bySha256.get('sha-dup')).toEqual(['asset-1', 'asset-3'])
    }

    const errored = await collectArtifactAssetsBySha256({
      slug: 'test-slug',
      listAssets: async () => ({
        kind: 'error',
        message: 'upstream 503 unavailable',
      }),
    })
    expect(errored).toEqual({
      kind: 'error',
      message: 'upstream 503 unavailable',
    })
  })

  test('#141b P1: buildOverdueSessionStartInjections deduplicates additionalContexts and /clear cleans old sessionId state', async () => {
    const existingAttachment = createAttachmentMessage({
      type: 'hook_additional_context',
      content: ['ctx-already-present'],
      hookName: 'SessionStart',
      toolUseID: 'SessionStart',
      hookEvent: 'SessionStart',
    }) as Message

    // Fully duplicate contexts -> nothing injected
    const dupOnly = buildOverdueSessionStartInjections(
      [{ additionalContexts: ['ctx-already-present'] }],
      [existingAttachment],
    )
    expect(dupOnly).toHaveLength(0)

    // Mixed duplicate + novel contexts (and internal duplicates) -> only novel injected once
    const mixed = buildOverdueSessionStartInjections(
      [
        { additionalContexts: ['ctx-already-present', 'ctx-novel-1'] },
        { additionalContexts: ['ctx-novel-1', 'ctx-novel-2'] },
      ],
      [existingAttachment],
    )
    expect(mixed).toHaveLength(2)
    expect(
      mixed.flatMap(m =>
        m.type === 'attachment' &&
        m.attachment &&
        'content' in m.attachment &&
        Array.isArray(m.attachment.content)
          ? m.attachment.content
          : [],
      ),
    ).toEqual(['ctx-novel-1', 'ctx-novel-2'])

    // /clear clears SessionStart hook state for prevSessionId BEFORE rotating session ID
    const oldSid = '11111111-1111-4111-8111-111111111111'
    switchSession(oldSid as ReturnType<typeof getSessionId>, null)
    clearSessionStartHookState(oldSid)
    recordCapturedSessionStartResult(oldSid, {
      additionalContexts: ['stale-from-old-session'],
    })
    deferSessionStartHooks(oldSid)

    let state = getDefaultAppState()
    await clearConversation({
      setMessages: () => {},
      readFileState: createFileStateCacheWithSizeLimit(10),
      getAppState: () => state,
      setAppState: updater => {
        state = updater(state)
      },
    })

    // Session ID rotated, and old session's captured/deferred/overdue state is completely purged
    expect(getSessionId()).not.toBe(oldSid)
    expect(consumeOverdueSessionStartHooks(oldSid)).toHaveLength(0)
    // Calling deferSessionStartHooks(oldSid) again finds NO capturedResults to re-queue
    deferSessionStartHooks(oldSid)
    expect(consumeOverdueSessionStartHooks(oldSid)).toHaveLength(0)
    clearSessionStartHookState(getSessionId())
  })

  test('#245 P2: permissionSetup does not overwrite valid cached MDM settings on retryable plutil timeout', async () => {
    const permSetupSrc = await Bun.file(
      join(import.meta.dir, '../permissions/permissionSetup.ts'),
    ).text()
    const autoEntryIdx = permSetupSrc.indexOf(
      'checkManagedDisableAutoModeOnEntry',
    )
    expect(autoEntryIdx).toBeGreaterThan(-1)
    const snippet = permSetupSrc.slice(autoEntryIdx, autoEntryIdx + 1000)
    expect(snippet).toContain('isRetryableMdmUnreadCause')
    expect(snippet).toContain('if (!hasRetryableMdmUnread)')
    expect(snippet).toContain('setMdmSettingsCache(mdm, hkcu)')
  })

  test('#356 P2: resolveSandboxRuntimeOnPath ignores an executable directory named srt', () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'srt-dir-probe-'))
    try {
      const srtDir = join(dir, 'srt')
      mkdirSync(srtDir)
      chmodSync(srtDir, 0o755) // executable directory, NOT a regular file
      const res = resolveSandboxRuntimeOnPath({
        env: { PATH: dir },
        homeDir: dir,
      })
      expect(res.found).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
