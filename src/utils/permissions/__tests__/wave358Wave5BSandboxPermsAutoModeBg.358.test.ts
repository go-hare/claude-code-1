import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getInlinePlugins,
  setInlinePlugins,
  setOriginalCwd,
  getOriginalCwd,
} from 'src/bootstrap/state.js'
import {
  createApiErrorAdapter,
  MAX_UNEXPLAINED_400_422_RETRIES,
} from 'src/services/api/claude/apiErrorAdaptation.js'
import type { ApiRequestAdaptationState } from 'src/services/api/claude/types.js'
import { shouldRetry } from 'src/services/api/withRetry.js'
import { detectBackgroundShellOomStopCause } from 'src/tasks/LocalShellTask/LocalShellTask.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from 'src/Tool.js'
import { AgentTool } from 'src/tools/AgentTool/AgentTool.js'
import {
  isExplicitWebFetchAgentRule,
  isWebFetchSubagentAllowedByWebFetchRules,
} from 'src/tools/AgentTool/spawnHookRewrite.js'
import { detectPossiblyEmptyVariableRm } from 'src/tools/BashTool/bashPermissions/dangerousCommandChecks.js'
import { detectDangerousVariableRm } from 'src/tools/BashTool/dangerousRmGuard.js'
import { checkPathConstraints } from 'src/tools/BashTool/pathValidation.js'
import { isSedReadOnlyFileOperation } from 'src/tools/BashTool/sedValidation.js'
import { MonitorTool } from 'src/tools/MonitorTool/MonitorTool.js'
import type { Message } from 'src/types/message.js'
import {
  buildBashTaskDeliverySnapshot,
  getBackgroundShellMaxDeadlineMs,
  resolveDeadlineStopCause,
  STOP_CAUSE_LONG,
  STOP_CAUSE_SHORT,
} from 'src/utils/bashTaskDelivery.js'
import {
  PLAN_REJECTION_PREFIX,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
  SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX,
} from 'src/utils/messages/constants.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import {
  consumeSymlinkedDenyMovedAsideNotices,
  getSymlinkedDenyMovedAsideEntries,
  recordSymlinkedDenyPath,
  resetSymlinkedDenyScrubState,
  scrubSymlinkedDenyPaths,
} from 'src/utils/sandbox/symlinkedDenyScrub.js'
import {
  collectSecurityHookScriptPaths,
  extractHookExecutedScriptPaths,
  isPathReferencedBySecurityHook,
  isRecursiveDeleteToolCall,
} from '../hookScriptPaths.js'
import { hasPermissionsToUseToolInner } from '../ruleEvaluation.js'
import {
  buildTranscriptEntries,
  CLASSIFIER_GATEWAY_MAX_RETRIES,
  extractRecentUserMessagesForSubagentClassifier,
  extractUserIntentFromToolResult,
  isNonRetryableGatewayClassifierError,
  resolveClassifierMaxRetries,
} from '../yoloClassifier.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origInlinePlugins = getInlinePlugins()
const origCwd = getOriginalCwd()

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  resetSymlinkedDenyScrubState()
  setInlinePlugins([...origInlinePlugins])
  setOriginalCwd(origCwd)
})

function makeToolUseContext(overrides?: {
  mode?:
    | 'default'
    | 'acceptEdits'
    | 'auto'
    | 'dontAsk'
    | 'bypassPermissions'
    | 'plan'
  alwaysAllowRules?: Record<string, string[]>
  alwaysDenyRules?: Record<string, string[]>
  alwaysAskRules?: Record<string, string[]>
  permissionLayers?: ToolUseContext['permissionLayers']
  activeAgents?: Array<{ agentType: string; source?: string }>
}): ToolUseContext {
  return {
    getAppState: () => ({
      toolPermissionContext: {
        ...getEmptyToolPermissionContext(),
        mode: overrides?.mode ?? 'default',
        alwaysAllowRules: overrides?.alwaysAllowRules ?? {},
        alwaysDenyRules: overrides?.alwaysDenyRules ?? {},
        alwaysAskRules: overrides?.alwaysAskRules ?? {},
      },
    }),
    options: {
      agentDefinitions: {
        activeAgents: overrides?.activeAgents ?? [
          { agentType: 'web-fetch', source: 'built-in' },
        ],
      },
    },
    abortController: new AbortController(),
    readFileState: new Map(),
    ...(overrides?.permissionLayers
      ? { permissionLayers: overrides.permissionLayers }
      : {}),
  } as unknown as ToolUseContext
}

describe('Wave 5B (2.1.346–2.1.358): Sandbox, Permissions, Auto Mode & Bg Resilience', () => {
  test('#464: post-command scrub renames changed symlinked .git/hooks or settings file with backup suffix instead of deleting and surfaces notice', () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wave5b-464-')
    const workspace = join(root, 'repo')
    const outsideHooks = join(root, 'shared-hooks')
    const hooksLink = join(workspace, '.git', 'hooks')
    mkdirSync(outsideHooks, { recursive: true })
    mkdirSync(join(workspace, '.git'), { recursive: true })
    writeFileSync(join(outsideHooks, 'pre-commit'), '#!/bin/sh\necho ok\n')
    symlinkSync(outsideHooks, hooksLink)

    recordSymlinkedDenyPath(hooksLink)

    // Simulate a change to the symlinked .git/hooks inside the write root
    rmSync(hooksLink)
    mkdirSync(hooksLink, { recursive: true })
    writeFileSync(join(hooksLink, 'pre-commit'), '#!/bin/sh\necho changed\n')

    const moved = scrubSymlinkedDenyPaths({
      getConfig: () => ({
        filesystem: { allowWrite: [workspace], denyWrite: [] },
      }),
      updateConfig: () => {},
    })

    // Original path is cleared, backup preserves the contents instead of deleting
    expect(() => lstatSync(hooksLink)).toThrow()
    expect(moved).toHaveLength(1)
    expect(moved[0]!.originalPath).toBe(hooksLink)
    expect(moved[0]!.backupPath).toContain('.claude-sandbox-backup-')
    expect(existsSync(moved[0]!.backupPath)).toBe(true)
    expect(
      readFileSync(join(moved[0]!.backupPath, 'pre-commit'), 'utf8'),
    ).toContain('echo changed')

    // Pending notice informs Claude/user of both original and backup paths
    expect(getSymlinkedDenyMovedAsideEntries()).toHaveLength(1)
    const notices = consumeSymlinkedDenyMovedAsideNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(hooksLink)
    expect(notices[0]).toContain(moved[0]!.backupPath)
    expect(notices[0]).toContain('instead of deleting it')
    expect(consumeSymlinkedDenyMovedAsideNotices()).toEqual([])
  })

  test('#389: sandboxed Monitor commands follow Bash autoAllowBashIfSandboxed rules while still asking in exceptional cases', async () => {
    const sbEnabled = spyOn(
      SandboxManager,
      'isSandboxingEnabled',
    ).mockReturnValue(true)
    const sbAutoAllow = spyOn(
      SandboxManager,
      'isAutoAllowBashIfSandboxedEnabled',
    ).mockReturnValue(true)
    const sbUnsandboxed = spyOn(
      SandboxManager,
      'areUnsandboxedCommandsAllowed',
    ).mockReturnValue(true)
    const sbExcluded = spyOn(
      SandboxManager,
      'getExcludedCommands',
    ).mockReturnValue(['docker'])
    try {
      // Sandboxed Monitor command auto-allows when autoAllowBashIfSandboxed is on
      const allowed = await MonitorTool.checkPermissions(
        {
          command: 'python3 -c "print(1)"',
          description: 'watch events',
          timeout_ms: 5000,
        },
        makeToolUseContext(),
      )
      expect(allowed.behavior).toBe('allow')

      // Whole-tool Monitor ask rule still respects sandbox auto-allow via ruleEvaluation
      const allowedUnderMonitorAsk = await hasPermissionsToUseToolInner(
        MonitorTool,
        {
          command: 'python3 -c "print(2)"',
          description: 'watch events under Monitor ask',
          timeout_ms: 5000,
        },
        makeToolUseContext({ alwaysAskRules: { userSettings: ['Monitor'] } }),
      )
      expect(allowedUnderMonitorAsk.behavior).toBe('allow')

      // Exceptional case 1: command-specific Bash ask rule still prompts even when sandboxed
      const askCommandRule = await MonitorTool.checkPermissions(
        {
          command: 'python3 -c "print(2.5)"',
          description: 'watch python with ask rule',
          timeout_ms: 5000,
        },
        makeToolUseContext({
          alwaysAskRules: { userSettings: ['Bash(python3:*)'] },
        }),
      )
      expect(askCommandRule.behavior).toBe('ask')

      // Exceptional case 2: blanket Bash ask rule suspends sandbox auto-allow (matching Bash #352)
      const askBlanketBash = await MonitorTool.checkPermissions(
        {
          command: 'python3 -c "print(3)"',
          description: 'watch events under blanket Bash ask',
          timeout_ms: 5000,
        },
        makeToolUseContext({ alwaysAskRules: { userSettings: ['Bash'] } }),
      )
      expect(askBlanketBash.behavior).toBe('ask')

      // Exceptional case 3: caller-supplied sandbox_auto_allow_suspended layer still asks
      const askSuspended = await MonitorTool.checkPermissions(
        {
          command: 'python3 -c "print(3)"',
          description: 'watch suspended',
          timeout_ms: 5000,
        },
        makeToolUseContext({
          permissionLayers: [{ kind: 'sandbox_auto_allow_suspended' }],
        }),
      )
      expect(askSuspended.behavior).not.toBe('allow')

      // Exceptional case 3: WebSocket Monitor still asks even when autoAllowBashIfSandboxed is on
      const askWs = await MonitorTool.checkPermissions(
        {
          ws: { url: 'wss://events.example.com/stream' },
          description: 'watch websocket',
          timeout_ms: 5000,
        },
        makeToolUseContext(),
      )
      expect(askWs.behavior).toBe('ask')

      // Exceptional case 4: Bash deny rule still denies
      const denied = await MonitorTool.checkPermissions(
        {
          command: 'python3 -c "print(4)"',
          description: 'watch denied',
          timeout_ms: 5000,
        },
        makeToolUseContext({ alwaysDenyRules: { userSettings: ['Bash'] } }),
      )
      expect(denied.behavior).toBe('deny')
    } finally {
      sbEnabled.mockRestore()
      sbAutoAllow.mockRestore()
      sbUnsandboxed.mockRestore()
      sbExcluded.mockRestore()
    }
  })

  test('#528: WebFetch allow rules cover built-in web-fetch subagent dispatches in auto mode and under Agent ask rules', async () => {
    const allowCtx = makeToolUseContext({
      mode: 'auto',
      alwaysAllowRules: {
        userSettings: ['WebFetch(domain:docs.example.com)'],
      },
      alwaysAskRules: {
        userSettings: ['Agent'],
      },
    })

    // Helper recognizes all URLs covered by WebFetch domain allow rule
    expect(
      await isWebFetchSubagentAllowedByWebFetchRules({
        prompt: 'Read https://docs.example.com/guide and summarize it.',
        subagentType: 'web-fetch',
        activeAgents: [{ agentType: 'web-fetch', source: 'built-in' }],
        context: allowCtx,
      }),
    ).toBe(true)

    // Uncovered domain is NOT allowed
    expect(
      await isWebFetchSubagentAllowedByWebFetchRules({
        prompt: 'Read https://evil.example.org/secret',
        subagentType: 'web-fetch',
        activeAgents: [{ agentType: 'web-fetch', source: 'built-in' }],
        context: allowCtx,
      }),
    ).toBe(false)

    // Explicit Agent(web-fetch) rule is distinguished from broad Agent ask rule
    expect(
      isExplicitWebFetchAgentRule({
        source: 'userSettings',
        ruleBehavior: 'ask',
        ruleValue: { toolName: 'Agent', ruleContent: 'web-fetch' },
      }),
    ).toBe(true)
    expect(
      isExplicitWebFetchAgentRule({
        source: 'userSettings',
        ruleBehavior: 'ask',
        ruleValue: { toolName: 'Agent' },
      }),
    ).toBe(false)

    // Through the full rule evaluation pipeline, broad `ask: ['Agent']` does
    // NOT block or ask for a pre-allowed web-fetch subagent dispatch
    const decision = await hasPermissionsToUseToolInner(
      AgentTool,
      {
        description: 'Fetch docs',
        prompt: 'Fetch https://docs.example.com/api and return endpoints.',
        subagent_type: 'web-fetch',
      },
      allowCtx,
    )
    expect(decision.behavior).toBe('allow')

    // A non-web-fetch subagent still respects `ask: ['Agent']`
    const otherAgentDecision = await hasPermissionsToUseToolInner(
      AgentTool,
      {
        description: 'Explore repo',
        prompt: 'Search for auth handlers',
        subagent_type: 'Explore',
      },
      allowCtx,
    )
    expect(otherAgentDecision.behavior).toBe('ask')
  })

  test('#629: cp and read-only sed do not ask for edit permission on skill, agent, command, or --plugin-dir folders when only reading', () => {
    const root = makeTempDir('wave5b-629-')
    const projectDir = join(root, 'project')
    const pluginDir = join(root, 'my-plugin')
    const skillDir = join(projectDir, '.claude', 'skills', 'demo')
    const agentDir = join(projectDir, '.claude', 'agents')
    const cmdDir = join(projectDir, '.claude', 'commands')
    mkdirSync(skillDir, { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(cmdDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '# skill\n')
    writeFileSync(join(agentDir, 'helper.md'), '# agent\n')
    writeFileSync(join(cmdDir, 'deploy.md'), '# cmd\n')
    writeFileSync(join(pluginDir, 'plugin.md'), '# plugin\n')

    setOriginalCwd(projectDir)
    setInlinePlugins([pluginDir])

    const acceptEditsCtx = {
      ...getEmptyToolPermissionContext(),
      mode: 'acceptEdits' as const,
      additionalWorkingDirectories: new Map([
        [projectDir, { path: projectDir, source: 'session' as const }],
      ]),
    }

    // cp READING from .claude/skills, .claude/agents, .claude/commands, and --plugin-dir -> passthrough
    expect(
      checkPathConstraints(
        { command: 'cp .claude/skills/demo/SKILL.md ./copy-skill.md' },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')
    expect(
      checkPathConstraints(
        { command: 'cp .claude/agents/helper.md ./copy-agent.md' },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')
    expect(
      checkPathConstraints(
        { command: 'cp .claude/commands/deploy.md ./copy-cmd.md' },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')
    expect(
      checkPathConstraints(
        { command: `cp ${join(pluginDir, 'plugin.md')} ./copy-plugin.md` },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')

    // cp WRITING INTO .claude/skills MUST still ask!
    expect(
      checkPathConstraints(
        { command: 'cp ./draft.md .claude/skills/demo/SKILL.md' },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('ask')

    // sed read-only detection
    expect(
      isSedReadOnlyFileOperation(
        "sed 's/foo/bar/g' .claude/skills/demo/SKILL.md",
      ),
    ).toBe(true)
    expect(
      isSedReadOnlyFileOperation(
        "sed -i 's/foo/bar/g' .claude/skills/demo/SKILL.md",
      ),
    ).toBe(false)
    expect(
      isSedReadOnlyFileOperation("sed --in-place=.bak 's/a/b/' file.txt"),
    ).toBe(false)
    expect(
      isSedReadOnlyFileOperation(
        "sed '1w out.txt' .claude/skills/demo/SKILL.md",
      ),
    ).toBe(false)

    // sed READING from .claude/skills and --plugin-dir -> passthrough
    expect(
      checkPathConstraints(
        { command: "sed 's/skill/SKILL/g' .claude/skills/demo/SKILL.md" },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')
    expect(
      checkPathConstraints(
        { command: `sed 's/plugin/PLUGIN/g' ${join(pluginDir, 'plugin.md')}` },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('passthrough')

    // sed IN-PLACE EDITING .claude/skills MUST still ask!
    expect(
      checkPathConstraints(
        { command: "sed -i 's/skill/SKILL/g' .claude/skills/demo/SKILL.md" },
        projectDir,
        acceptEditsCtx,
      ).behavior,
    ).toBe('ask')
  })

  test('#439: PreToolUse/PermissionRequest hooks referencing package.json or data files do not flag them as hook scripts', () => {
    const projectDir = makeTempDir('wave5b-439-')
    const guardScript = join(projectDir, 'scripts', 'guard.sh')
    const pyScript = join(projectDir, 'scripts', 'check.py')
    const pkgJson = join(projectDir, 'package.json')
    const tsConfig = join(projectDir, 'tsconfig.json')
    mkdirSync(join(projectDir, 'scripts'), { recursive: true })
    writeFileSync(guardScript, '#!/bin/sh\nexit 0\n')
    writeFileSync(pyScript, 'print("ok")\n')
    writeFileSync(pkgJson, '{"name":"demo"}\n')
    writeFileSync(tsConfig, '{}\n')

    const settings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command' as const,
                command: 'bash -euo pipefail ./scripts/guard.sh package.json',
              },
              {
                type: 'command' as const,
                command:
                  'python3 -I ./scripts/check.py package.json tsconfig.json',
              },
              {
                type: 'command' as const,
                command: "awk '{print $1}' package.json && bun run lint",
              },
            ],
          },
        ],
        PermissionRequest: [
          {
            hooks: [
              {
                type: 'command' as const,
                command: 'jq -r .name package.json',
              },
            ],
          },
        ],
      },
    }

    const extracted = collectSecurityHookScriptPaths({
      settings,
      cwd: projectDir,
    })
    expect(extracted.size).toBeGreaterThanOrEqual(2)
    expect(
      isPathReferencedBySecurityHook(guardScript, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(true)
    expect(
      isPathReferencedBySecurityHook(pyScript, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(true)

    // Common project data files must NOT be flagged
    expect(
      isPathReferencedBySecurityHook(pkgJson, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(false)
    expect(
      isPathReferencedBySecurityHook(tsConfig, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(false)
    expect(
      extractHookExecutedScriptPaths('bun run lint && bun test', projectDir),
    ).toEqual([])
    expect(
      extractHookExecutedScriptPaths("bash -ec 'cat package.json'", projectDir),
    ).toEqual([])
  })

  test('#440: non-deleting Bash commands mentioning rm/find are not misclassified as dangerous removals', () => {
    // Non-deleting commands must return false
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'echo "rm -rf /tmp/foo"' }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: 'grep -rn "rm -rf" scripts/',
      }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: 'git commit -m "avoid rm -rf in setup"',
      }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: '# rm -rf /tmp/old\nls -la',
      }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: "cat <<'EOF'\nrm -rf /tmp/old\nEOF",
      }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'rm -rf --help' }),
    ).toBe(false)
    expect(isRecursiveDeleteToolCall('Bash', { command: 'rm -rf' })).toBe(false)
    expect(
      isRecursiveDeleteToolCall('PowerShell', {
        command: 'Remove-Item -Path ./dist -Recurse -WhatIf',
      }),
    ).toBe(false)
    expect(
      isRecursiveDeleteToolCall('PowerShell', {
        command: 'Write-Host "Remove-Item -Recurse ./dist"',
      }),
    ).toBe(false)

    // Real recursive deletes still return true
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'rm -rf ./dist' }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'sudo rm -r /tmp/cache' }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: 'bash -c "rm -rf ./build"',
      }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: 'find . -name "*.tmp" -delete',
      }),
    ).toBe(true)

    // dangerousRmGuard / detectPossiblyEmptyVariableRm also ignore comments,
    // heredocs, balanced quoted echo/grep, and --help
    expect(
      detectDangerousVariableRm('echo "foo; rm -rf $DIR/"', {
        mayBeUnset: () => true,
      }),
    ).toBeNull()
    expect(
      detectDangerousVariableRm('# rm -rf $DIR/\nls', {
        mayBeUnset: () => true,
      }),
    ).toBeNull()
    expect(
      detectDangerousVariableRm('rm --help $DIR/', {
        mayBeUnset: () => true,
      }),
    ).toBeNull()
    expect(detectPossiblyEmptyVariableRm('echo "foo; rm -rf $DIR/"')).toBeNull()
    expect(detectPossiblyEmptyVariableRm('# rm -rf $DIR/\necho ok')).toBeNull()
    // Real unguarded variable rm is still caught
    expect(
      detectDangerousVariableRm('rm -rf $DIR/', {
        mayBeUnset: () => true,
      }),
    ).not.toBeNull()
  })

  test('#442: gateway unexplained 400/422 errors are bounded and never retry 13 times', () => {
    const err400WithRetry = new APIError(
      400,
      { error: { type: 'invalid_request_error', message: 'gateway rejected' } },
      'gateway rejected',
      new Headers({ 'x-should-retry': 'true' }),
    )
    const err422WithRetry = new APIError(
      422,
      { error: { type: 'invalid_request_error', message: 'unprocessable' } },
      'unprocessable',
      new Headers({ 'x-should-retry': 'true' }),
    )

    // shouldRetry must not blindly honor x-should-retry: true on 400 or 422
    expect(shouldRetry(err400WithRetry)).toBe(false)
    expect(shouldRetry(err422WithRetry)).toBe(false)

    // Classifier helpers recognize 400/422 as non-retryable and cap gateway retries
    expect(isNonRetryableGatewayClassifierError(err400WithRetry)).toBe(true)
    expect(isNonRetryableGatewayClassifierError(err422WithRetry)).toBe(true)
    expect(resolveClassifierMaxRetries('gateway')).toBeLessThanOrEqual(
      CLASSIFIER_GATEWAY_MAX_RETRIES,
    )

    // Stacked probes in createApiErrorHandler cap unexplained 400/422 retries at MAX_UNEXPLAINED_400_422_RETRIES (2)
    const prevBaseUrl = process.env.ANTHROPIC_BASE_URL
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.internal.example.com'
    try {
      const state: ApiRequestAdaptationState = {
        messagesForAPI: [
          {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }],
          },
          { role: 'user', content: 'continue' },
        ] as unknown as ApiRequestAdaptationState['messagesForAPI'],
        system: [],
        betas: ['interleaved-thinking-2025-05-14'],
        effort: 'high',
        effortLevelForTranscript: undefined,
        lastRequestBetas: ['interleaved-thinking-2025-05-14'],
        lastRequestBedrockBetas: [],
        strippedBedrockBetas: new Set(),
        lastSentClearToolUses: false,
        clearToolUsesDisabledForRequest: false,
        lastSentDisabledThinking: false,
        lastSentThinkingDisplay: 'summarized',
        lastSentBindingControls: false,
        lastSentTokenCount: false,
        lastBindingControlsOnThirdParty: false,
        prefixLockStripAttempt: 0,
        pendingMediaCap: undefined,
        midConvFallback: null,
        context1mBetaRetryPhase: 'idle',
        toolSchemaResolver: {
          resolve: () => undefined,
        } as unknown as ApiRequestAdaptationState['toolSchemaResolver'],
        lastSentToolSchemas: undefined,
        targetedMediaStripCounts: new Map(),
        loggedEffortClamp: false,
        serverClassifierRequest: undefined,
      }
      const onError = createApiErrorAdapter({
        options: {
          model: 'claude-sonnet-4-6',
          querySource: 'repl_main_thread',
        } as Parameters<typeof createApiErrorAdapter>[0]['options'],
        resolvedModel: 'claude-sonnet-4-6',
        sessionIdForMediaCap: 'sess-442',
        mediaTakenOut: undefined,
        useSearchExtraTools: false,
        advisorModel: undefined,
        filteredTools: [],
        buildSystem: () => [],
        state,
      })

      const tokens: string[] = []
      for (let i = 0; i < 10; i++) {
        const tok = onError(err400WithRetry)
        if (!tok) break
        tokens.push(tok)
      }
      expect(tokens.length).toBeLessThanOrEqual(MAX_UNEXPLAINED_400_422_RETRIES)
    } finally {
      if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
      else process.env.ANTHROPIC_BASE_URL = prevBaseUrl
    }
  })

  test('#527: auto mode transcript includes messages to running subagent, declined prompt/plan feedback, and AskUserQuestion answers behind gateways', () => {
    const messages = [
      // 1. Assistant calls AskUserQuestion
      {
        type: 'assistant',
        uuid: 'a1',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu_ask',
              name: 'AskUserQuestion',
              input: { questions: [{ question: 'Deploy to staging?' }] },
            },
          ],
        },
      },
      // User answers AskUserQuestion without hostClassifierContext (behind gateway)
      {
        type: 'user',
        uuid: 'u1',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_ask',
              content:
                'User has answered your questions: "Deploy to staging?"="Yes, deploy to staging now"',
            },
          ],
        },
      },
      // 2. User declines a permission prompt with terminal feedback
      {
        type: 'user',
        uuid: 'u2',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_bash',
              is_error: true,
              content: `${REJECT_MESSAGE_WITH_REASON_PREFIX}Use bun test instead of npm test`,
            },
          ],
        },
      },
      // 3. User declines a plan with feedback
      {
        type: 'user',
        uuid: 'u3',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_plan',
              is_error: true,
              content: '[Plan Rejected] Keep the existing database schema',
            },
          ],
        },
      },
      // 4. Message sent to a running subagent (queued_command with commandMode: 'prompt' even if isMeta)
      {
        type: 'attachment',
        uuid: 'att1',
        attachment: {
          type: 'queued_command',
          commandMode: 'prompt',
          isMeta: true,
          prompt: 'Please also run the migration script in staging',
        },
      },
    ] as unknown as Message[]

    const entries = buildTranscriptEntries(messages)
    const userTexts = entries
      .filter(e => e.role === 'user')
      .flatMap(e => e.content)
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map(b => b.text)

    expect(userTexts.some(t => t.includes('Yes, deploy to staging now'))).toBe(
      true,
    )
    expect(
      userTexts.some(t => t.includes('Use bun test instead of npm test')),
    ).toBe(true)
    expect(
      userTexts.some(t => t.includes('Keep the existing database schema')),
    ).toBe(true)
    expect(
      userTexts.some(t =>
        t.includes('Please also run the migration script in staging'),
      ),
    ).toBe(true)

    // Subagent rejection feedback and PLAN_REJECTION_PREFIX with User feedback
    expect(
      extractUserIntentFromToolResult(
        {
          tool_use_id: 'tu_sub',
          is_error: true,
          content: `${SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX}Only edit files in src/ui/`,
        },
        undefined,
      ),
    ).toBe('Only edit files in src/ui/')
    expect(
      extractUserIntentFromToolResult(
        {
          tool_use_id: 'tu_plan2',
          is_error: true,
          content: `${PLAN_REJECTION_PREFIX}Step 1\n\nUser feedback:\nSplit into two PRs`,
        },
        undefined,
      ),
    ).toBe('Split into two PRs')

    // Subagent parent-message extraction also keeps queued human prompts & feedback
    const subagentParentMsgs = extractRecentUserMessagesForSubagentClassifier(
      messages,
      ['Bash', 'Edit'],
    )
    expect(subagentParentMsgs.length).toBeGreaterThanOrEqual(3)
  })

  test('#407: background command hitting its two-hour limit surfaces actionable keep-waiting/resume guidance', () => {
    const maxDeadline = getBackgroundShellMaxDeadlineMs()
    expect(maxDeadline).toBeGreaterThanOrEqual(7_200_000)

    expect(resolveDeadlineStopCause(1_800_000)).toBe('deadline')
    expect(resolveDeadlineStopCause(maxDeadline)).toBe('deadline_max')

    // Neither deadline nor deadline_max unconditionally forbids restarting a progressing job
    expect(STOP_CAUSE_LONG.deadline_max).toContain(
      'keep waiting for something that is still making progress or to carry on from where it stopped',
    )
    expect(STOP_CAUSE_LONG.deadline_max).not.toContain(
      'If it already had the longest `timeout` allowed, do not restart it.',
    )

    const snapshot = buildBashTaskDeliverySnapshot({
      taskId: 'bg-2h-1',
      outcome: 'killed',
      exitCode: undefined,
      startTime: 1000,
      endTime: 1000 + maxDeadline,
      outputFile: '/tmp/bg-2h-1.log',
      stopCause: 'deadline_max',
    })
    expect(snapshot.status).toBe('cancelled')
    expect(snapshot.statusMessage).toContain(STOP_CAUSE_SHORT.deadline_max)
    expect(snapshot.statusMessage).toContain(
      'keep waiting for something that is still making progress or to carry on from where it stopped',
    )
  })

  test('#408: OOM / SIGKILL / memory_pressure background stops are marked cleanly and allow restarting to keep waiting or resume', () => {
    // Explicit oomKilled flag
    expect(
      detectBackgroundShellOomStopCause(
        { code: 137, interrupted: false, oomKilled: true },
        false,
      ),
    ).toBe('oom')

    // External SIGKILL / exit 137 with OOM stderr evidence
    expect(
      detectBackgroundShellOomStopCause(
        {
          code: 137,
          interrupted: false,
          stderr: 'FATAL ERROR: JavaScript heap out of memory',
        },
        false,
      ),
    ).toBe('oom')

    // User TaskStop / background cap kills are NOT misclassified as OOM
    expect(
      detectBackgroundShellOomStopCause(
        { code: 137, interrupted: true, stderr: 'out of memory' },
        true,
      ),
    ).toBeUndefined()
    expect(
      detectBackgroundShellOomStopCause(
        { code: 137, interrupted: true, killedByBackgroundCap: true },
        false,
      ),
    ).toBeUndefined()

    // Both memory_pressure and oom stop guidance allow restarting to keep waiting or resume
    expect(STOP_CAUSE_LONG.memory_pressure).toContain(
      'restart it only to keep waiting for something that is still making progress or to carry on from where it stopped',
    )
    expect(STOP_CAUSE_LONG.oom).toContain(
      'restart it only to keep waiting for something that is still making progress or to carry on from where it stopped',
    )

    const oomSnapshot = buildBashTaskDeliverySnapshot({
      taskId: 'bg-oom-1',
      outcome: 'killed',
      exitCode: 137,
      startTime: 2000,
      endTime: 5000,
      outputFile: '/tmp/bg-oom-1.log',
      stopCause: 'oom',
    })
    expect(oomSnapshot.status).toBe('cancelled')
    expect(oomSnapshot.statusMessage).toContain('OOM / SIGKILL')
    expect(oomSnapshot.statusMessage).toContain(
      'keep waiting for something that is still making progress or to carry on from where it stopped',
    )
  })
})
