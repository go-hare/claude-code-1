import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { SessionEntry } from '../../../cli/bg/engine.js'
import { getMcpLoginNonTtyError } from '../../../cli/handlers/mcp.js'
import { resetPromptCacheSessionBagForTests } from '../../../commands/cost/promptCacheTracker.js'
import { promptCacheCommandFields } from '../../../commands/cost/promptCacheStatus.js'
import {
  getNoToolsSection,
  getSystemPrompt,
  NO_TOOLS_SYSTEM_INSTRUCTION,
} from '../../../constants/prompts.js'
import { addToTotalSessionCost, resetCostState } from '../../../cost-tracker.js'
import { resolvePinnedReplySession } from '../../../screens/agentView/helpers.js'
import type { FleetFlatRow } from '../../../screens/fleetView/helpers.js'
import {
  emitOTelApiRequestEvent,
  formatApiRequestStatus,
} from '../../api/logging.js'
import { StreamingToolExecutor } from '../../tools/StreamingToolExecutor.js'
import {
  BASH_TRUNCATED_NOT_SAVED_NOTICE,
  BashTool,
  isSleepWaitBashCommand,
} from '../../../tools/BashTool/BashTool.js'
import { persistLargeOutputFile } from '../../../tools/BashTool/outputFileCleanup.js'
import {
  GLOB_STOPPED_BY_MESSAGE_EMPTY,
  GLOB_STOPPED_BY_MESSAGE_PARTIAL,
  GlobTool,
} from '../../../tools/GlobTool/GlobTool.js'
import {
  GREP_STOPPED_BY_MESSAGE_EMPTY,
  GREP_STOPPED_BY_MESSAGE_PARTIAL,
  GrepTool,
} from '../../../tools/GrepTool/GrepTool.js'
import {
  annotateHttpUpgradedWebFetchError,
  WEBFETCH_HTTP_UPGRADED_NOTE,
  WebFetchRequestError,
} from '../../../tools/WebFetchTool/utils.js'
import {
  coerceWebSearchInput,
  normalizeWebSearchDomain,
} from '../../../tools/WebSearchTool/WebSearchTool.js'
import {
  buildUgrepCompatLines,
  UGREP_SYSTEM_GREP_FALLBACK_PATTERNS,
} from '../../../utils/bash/ShellSnapshot.js'
import {
  execMcpToolHook,
  shouldFailClosedMcpToolHook,
} from '../../../utils/hooks/execMcpToolHook.js'
import {
  createAssistantMessage,
  REJECT_MESSAGE,
  STOPPED_WHILE_RUNNING_REJECT_MESSAGE,
} from '../../../utils/messages.js'
import {
  acquireConcurrencySlotOrQueue,
  clearPendingSubagentQueue,
  getPendingSubagentQueueLength,
  resetConcurrentSubagents,
} from '../../../utils/sessionSpawnCaps.js'
import { getBootstrapSession } from '../../../utils/sessionRoot.js'
import {
  getShellOptionHardeningCommand,
  guardBuiltinForPosixSh,
} from '../../../utils/shell/hardening.js'
import { findThinkingTriggerPositions } from '../../../utils/thinking.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import type { ToolUseContext } from '../../../Tool.js'
import {
  normalizeOAuthResourceUrl,
  stripSyntheticTrailingSlashFromAuthUrl,
  wrapFetchStripTrailingSlashResource,
} from '../auth/errorsAndKeys.js'
import {
  composeMcpToolsFromRawListing,
  isMcpWaitBarrierTool,
} from '../client/listing.js'
import { McpAuthError } from '../connectionHelpers.js'
import {
  formatFailedMcpIssue,
  formatMcpHtmlErrorPage,
  sanitizeMcpIssueText,
} from '../mcpConnectionIssue.js'
import { subscribeMcpNeedsReauth } from '../mcpReauthSignal.js'
import { isMcpTasksEnabled } from '../mcpV2Client.js'
import type { ConnectedMCPServer, FailedMCPServer } from '../types.js'

afterEach(() => {
  resetConcurrentSubagents()
  resetPromptCacheSessionBagForTests()
  resetCostState()
})

describe('Wave 5C: 22 Tools, Subagents, MCP, and OTel/Cost Fixes (2.1.346-2.1.358)', () => {
  test('1. #82: ugrep grep wrapper adds -Y for ^...$ patterns, -J1 for non-recursive, and falls back to command grep on -v+-l/-f', () => {
    expect(UGREP_SYSTEM_GREP_FALLBACK_PATTERNS).toContain('-*-hexdump=*')
    expect(UGREP_SYSTEM_GREP_FALLBACK_PATTERNS).toContain('-*-fuzzy=*')
    expect(UGREP_SYSTEM_GREP_FALLBACK_PATTERNS).toContain('-*-decompress')

    const lines = buildUgrepCompatLines()
    const compatScript = [
      'run_test() {',
      '  command() { echo "FALLBACK:$*"; }',
      ...lines,
      '  printf "UGREP:%s\\n" "$*"',
      '}',
      'run_test -vE "(^#|^\\s*$)" file.conf',
      'run_test -vP "(^#|^\\s*$)" file.conf',
      'run_test -vl foo file.conf',
      'run_test -f patterns.txt file.conf',
    ].join('\n')

    const res = spawnSync('bash', ['-c', compatScript], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    const outLines = res.stdout.trim().split('\n')
    expect(outLines[0]).toContain('UGREP:-Y -J1 -vE (^#|^\\s*$) file.conf')
    expect(outLines[1]).not.toContain('-Y ')
    expect(outLines[2]).toBe('FALLBACK:grep -vl foo file.conf')
    expect(outLines[3]).toBe('FALLBACK:grep -f patterns.txt file.conf')
  })

  test('2. #85: Bash reports truncated-not-saved notice; Grep and Glob report partial/incomplete notice when stopped by Send now', async () => {
    const failed = await persistLargeOutputFile({
      outputFilePath: '/nonexistent-wave5c-output-file-xyz.txt',
      outputTaskId: 'task-wave5c-fail',
    })
    expect(failed.persistFailed).toBe(true)
    expect(failed.persistedOutputPath).toBeUndefined()

    const bashResult = BashTool.mapToolResultToToolResultBlockParam(
      {
        stdout: 'first chunk of long output',
        stderr: '',
        interrupted: false,
        outputTruncatedNotSaved: true,
      },
      'tu-bash-85',
    )
    expect(String(bashResult.content)).toContain('first chunk of long output')
    expect(String(bashResult.content)).toContain(
      BASH_TRUNCATED_NOT_SAVED_NOTICE,
    )

    const grepEmpty = GrepTool.mapToolResultToToolResultBlockParam(
      {
        mode: 'files_with_matches',
        numFiles: 0,
        filenames: [],
        stoppedByMessage: true,
      },
      'tu-grep-empty',
    )
    expect(grepEmpty.content).toBe(GREP_STOPPED_BY_MESSAGE_EMPTY)

    const grepPartial = GrepTool.mapToolResultToToolResultBlockParam(
      {
        mode: 'content',
        numFiles: 1,
        filenames: ['a.ts'],
        content: 'a.ts:1:hello',
        numLines: 1,
        stoppedByMessage: true,
      },
      'tu-grep-partial',
    )
    expect(String(grepPartial.content)).toContain(
      GREP_STOPPED_BY_MESSAGE_PARTIAL,
    )
    expect(String(grepPartial.content)).toContain('a.ts:1:hello')

    const globEmpty = GlobTool.mapToolResultToToolResultBlockParam(
      {
        durationMs: 5,
        numFiles: 0,
        filenames: [],
        truncated: false,
        stoppedByMessage: true,
      },
      'tu-glob-empty',
    )
    expect(globEmpty.content).toBe(GLOB_STOPPED_BY_MESSAGE_EMPTY)

    const globPartial = GlobTool.mapToolResultToToolResultBlockParam(
      {
        durationMs: 5,
        numFiles: 1,
        filenames: ['src/a.ts'],
        truncated: false,
        stoppedByMessage: true,
      },
      'tu-glob-partial',
    )
    expect(String(globPartial.content)).toContain(
      GLOB_STOPPED_BY_MESSAGE_PARTIAL,
    )
    expect(String(globPartial.content)).toContain('src/a.ts')
  })

  test('3. #174: empty active tool list (--tools "") adds explicit no-tools system instruction', async () => {
    expect(getNoToolsSection([])).toBe(NO_TOOLS_SYSTEM_INSTRUCTION)
    expect(getNoToolsSection([{ name: 'Bash' }])).toBeNull()

    const prevSimple = process.env.CLAUDE_CODE_SIMPLE
    try {
      process.env.CLAUDE_CODE_SIMPLE = '1'
      const sections = await getSystemPrompt([], 'claude-sonnet-4-5')
      expect(sections.join('\n')).toContain(NO_TOOLS_SYSTEM_INSTRUCTION)
    } finally {
      if (prevSimple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
      else process.env.CLAUDE_CODE_SIMPLE = prevSimple
    }
  })

  test('4. #176: short sleep and Playwright browser_wait_for act as non-concurrency-safe sequential barriers', () => {
    expect(isSleepWaitBashCommand('sleep 0.5')).toBe(true)
    expect(isSleepWaitBashCommand('sleep 1 && echo done')).toBe(true)
    expect(isSleepWaitBashCommand('LC_ALL=C /bin/sleep 2')).toBe(true)
    expect(isSleepWaitBashCommand('echo sleep 1')).toBe(false)

    expect(BashTool.isReadOnly({ command: 'sleep 1' })).toBe(true)
    expect(BashTool.isConcurrencySafe({ command: 'sleep 1' })).toBe(false)
    expect(BashTool.isConcurrencySafe({ command: 'sleep 0.2' })).toBe(false)

    expect(isMcpWaitBarrierTool('browser_wait_for')).toBe(true)
    expect(isMcpWaitBarrierTool('mcp__playwright__browser_wait_for')).toBe(true)
    expect(isMcpWaitBarrierTool('browser_snapshot')).toBe(false)

    const fakeConnected: ConnectedMCPServer = {
      name: 'playwright',
      type: 'connected',
      config: {
        type: 'stdio',
        command: 'playwright-mcp',
        args: [],
        scope: 'user',
      },
      client: {} as ConnectedMCPServer['client'],
      capabilities: {},
      cleanup: async () => {},
    }
    const tools = composeMcpToolsFromRawListing(fakeConnected, [
      {
        name: 'browser_wait_for',
        description: 'Wait for condition',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'browser_snapshot',
        description: 'Read page snapshot',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
    ])
    const waitTool = tools.find(t => t.name.endsWith('browser_wait_for'))
    const snapTool = tools.find(t => t.name.endsWith('browser_snapshot'))
    expect(waitTool?.isConcurrencySafe({})).toBe(false)
    expect(snapTool?.isConcurrencySafe({})).toBe(true)
  })

  test('5. #276: POSIX sh builtin guards prevent `builtin: not found` when CLAUDE_CODE_SHELL wraps plain sh', () => {
    const bashHarden = getShellOptionHardeningCommand('/bin/bash')
    const zshHarden = getShellOptionHardeningCommand('/bin/zsh')
    expect(bashHarden).toContain('${BASH_VERSION-}${ZSH_VERSION-}')
    expect(zshHarden).toContain('${BASH_VERSION-}${ZSH_VERSION-}')

    const guarded = guardBuiltinForPosixSh(
      '\\builtin shopt -u extglob 2>/dev/null || true',
    )
    expect(guarded).toContain('[ -z "${BASH_VERSION-}${ZSH_VERSION-}" ] || ')
    // Running under plain /bin/sh with BASH_VERSION/ZSH_VERSION explicitly unset skips \builtin cleanly
    const res = spawnSync(
      '/bin/sh',
      ['-c', `unset BASH_VERSION ZSH_VERSION; ${guarded} && echo ok`],
      { encoding: 'utf8' },
    )
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('ok')
    expect(res.stderr).not.toContain('builtin: not found')
  })

  test('6. #281: local Esc interrupt while a tool is running uses STOPPED_WHILE_RUNNING_REJECT_MESSAGE', () => {
    const abortController = new AbortController()
    abortController.abort(new Error('user_esc'))
    const ctx = {
      abortController,
      toolDecisions: new Map(),
      options: {
        isNonInteractiveSession: false,
        tools: [],
        commands: [],
        debug: false,
        verbose: false,
        mainLoopModel: 'claude-sonnet-4-5',
        maxThinkingTokens: 0,
        mcpClients: [],
        mcpResources: {},
      },
      getAppState: () => ({}) as ReturnType<ToolUseContext['getAppState']>,
      setAppState: () => {},
      readFileState: new Map() as unknown as ToolUseContext['readFileState'],
    } as unknown as ToolUseContext

    const executor = new StreamingToolExecutor(
      [],
      async () => ({ behavior: 'allow', updatedInput: {} }),
      ctx,
    )
    const createSynthetic = (
      executor as unknown as {
        createSyntheticErrorMessage: (
          id: string,
          reason: 'user_interrupted',
          msg: ReturnType<typeof createAssistantMessage>,
          wasRunning: boolean,
        ) => {
          message: { content: Array<{ content?: string }> }
          toolDenialBeforeRun?: boolean
        }
      }
    ).createSyntheticErrorMessage.bind(executor)

    const runningMsg = createSynthetic(
      'tu-esc-running',
      'user_interrupted',
      createAssistantMessage({ content: [] }),
      true,
    )
    expect(runningMsg.message.content[0]?.content).toContain(
      STOPPED_WHILE_RUNNING_REJECT_MESSAGE,
    )
    expect(runningMsg.toolDenialBeforeRun).toBeUndefined()

    const preRunMsg = createSynthetic(
      'tu-esc-prerun',
      'user_interrupted',
      createAssistantMessage({ content: [] }),
      false,
    )
    expect(preRunMsg.message.content[0]?.content).toContain(REJECT_MESSAGE)
    expect(preRunMsg.message.content[0]?.content).not.toContain(
      'this call was stopped while running',
    )
    expect(preRunMsg.toolDenialBeforeRun).toBe(true)
  })

  test('7. #203: Grep and Glob report missing session folder or non-existent UNC/WSL path instead of "No files found"', async () => {
    const missingCwd = '/nonexistent-wave5c-session-folder-99999'
    const baseDeps = {
      cwd: () => missingCwd,
      permissions: () => getEmptyToolPermissionContext(),
    } as Parameters<typeof GrepTool.create>[0]

    const grepVal = await GrepTool.create(baseDeps).validateInput!(
      { pattern: 'hello' },
      {} as never,
    )
    expect(grepVal.result).toBe(false)
    if (!grepVal.result) {
      expect(grepVal.message).toContain('Directory does not exist')
    }

    const globVal = await GlobTool.create(baseDeps).validateInput!(
      { pattern: '*.ts' },
      {} as never,
    )
    expect(globVal.result).toBe(false)
    if (!globVal.result) {
      expect(globVal.message).toContain('Directory does not exist')
    }

    const uncPath = '//nonexistent-wave5c-wsl-host/missing-share'
    await expect(
      GrepTool.create({
        ...baseDeps,
        cwd: () => process.cwd(),
      }).call({ pattern: 'foo', path: uncPath }, {
        signal: new AbortController().signal,
      } as never),
    ).rejects.toThrow(/does not exist/i)
  })

  test('8. #204: WebSearch normalizes URLs and leading wildcards in allowed_domains / blocked_domains', () => {
    expect(normalizeWebSearchDomain('https://docs.example.com/guide?v=1')).toBe(
      'docs.example.com',
    )
    expect(normalizeWebSearchDomain('*.Example.COM')).toBe('example.com')
    expect(normalizeWebSearchDomain('http://*.sub.example.com:8080/a/b')).toBe(
      'sub.example.com',
    )

    const coerced = coerceWebSearchInput({
      query: 'test',
      allowed_domains: [
        'https://docs.example.com/intro',
        '*.example.com',
        'EXAMPLE.COM',
      ],
      blocked_domains: ['http://spam.org/path', '*.spam.org'],
    })
    expect(coerced).not.toBeNull()
    expect(coerced?.input.allowed_domains).toEqual([
      'docs.example.com',
      'example.com',
    ])
    expect(coerced?.input.blocked_domains).toEqual(['spam.org'])
  })

  test('9. #205: WebFetch notes HTTP-to-HTTPS upgrade on connection failure', () => {
    const orig = new WebFetchRequestError(
      'connect ECONNREFUSED',
      'ECONNREFUSED',
    )
    const annotated = annotateHttpUpgradedWebFetchError(orig, true)
    expect(annotated).toBeInstanceOf(WebFetchRequestError)
    expect((annotated as WebFetchRequestError).message).toContain(
      WEBFETCH_HTTP_UPGRADED_NOTE,
    )
    expect((annotated as WebFetchRequestError).code).toBe('ECONNREFUSED')

    // Unchanged when URL was already HTTPS
    const untouched = annotateHttpUpgradedWebFetchError(orig, false)
    expect(untouched).toBe(orig)
  })

  test('10. #206: fileSuggestions guards /clear mid-indexing race and catches .claude I/O errors per subdir', () => {
    const src = readFileSync(
      join(import.meta.dir, '../../../hooks/fileSuggestions.ts'),
      'utf8',
    )
    expect(src).toContain('if (generation !== state.cacheGeneration)')
    expect(src).toContain('loadMarkdownFilesForSubdir(subdir, cwd).catch(')
  })

  test('11. #208: ultrathink is detected when prompt starts with an absolute file path, still suppressed for slash commands', () => {
    const absPathPrompt =
      '/Users/alice/project/src/app.ts please ultrathink about this'
    const hits = findThinkingTriggerPositions(absPathPrompt)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.word).toBe('ultrathink')

    const tmpPathPrompt = '/tmp/log.txt ultrathink'
    expect(findThinkingTriggerPositions(tmpPathPrompt)).toHaveLength(1)

    // Leading slash command remains suppressed
    expect(findThinkingTriggerPositions('/review ultrathink')).toEqual([])
  })

  test('12 & 13. #43 & #44: excess subagents queue FIFO and resume on slot release; clearPendingSubagentQueue clears queue on stop-all', async () => {
    let running = 0
    const taskRegistry = {
      getConcurrentSubagents: () => running,
      takeConcurrencySlot: () => {
        running++
        let released = false
        return () => {
          if (released) return
          released = true
          running = Math.max(0, running - 1)
        }
      },
    }
    const env = { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '2' }

    const release1 = await acquireConcurrencySlotOrQueue({ env, taskRegistry })
    const release2 = await acquireConcurrencySlotOrQueue({ env, taskRegistry })
    expect(running).toBe(2)

    // 3rd subagent queues instead of throwing (#43)
    let thirdStarted = false
    const thirdPromise = acquireConcurrencySlotOrQueue({
      env,
      taskRegistry,
    }).then(rel => {
      thirdStarted = true
      return rel
    })
    await Promise.resolve()
    expect(thirdStarted).toBe(false)
    expect(getPendingSubagentQueueLength()).toBe(1)

    // Releasing slot 1 wakes the queued 3rd subagent automatically
    release1()
    const release3 = await thirdPromise
    expect(thirdStarted).toBe(true)
    expect(running).toBe(2)
    expect(getPendingSubagentQueueLength()).toBe(0)

    // Enqueue 4th & 5th, then simulate Ctrl+X Ctrl+K stop-all clearing queue BEFORE releasing slots (#44)
    const fourthErr = acquireConcurrencySlotOrQueue({
      env,
      taskRegistry,
    }).catch(err => err as Error)
    const fifthErr = acquireConcurrencySlotOrQueue({ env, taskRegistry }).catch(
      err => err as Error,
    )
    expect(getPendingSubagentQueueLength()).toBe(2)

    const cleared = clearPendingSubagentQueue('All agents were stopped')
    expect(cleared).toBe(2)
    expect(getPendingSubagentQueueLength()).toBe(0)

    const fourth = await fourthErr
    const fifth = await fifthErr
    expect(fourth instanceof Error ? fourth.message : '').toBe(
      'All agents were stopped',
    )
    expect(fifth instanceof Error ? fifth.message : '').toBe(
      'All agents were stopped',
    )

    // Releasing running slots afterwards must not launch any cleared waiters
    release2()
    release3()
    expect(running).toBe(0)
  })

  test('14. #47: resolvePinnedReplySession keeps reply box pinned to target session across list re-sorts', () => {
    const s1 = { sessionId: 'sess-alpha', short: 'alpha' } as SessionEntry
    const s2 = { sessionId: 'sess-beta', short: 'beta' } as SessionEntry
    const reSortedRows: FleetFlatRow[] = [
      { kind: 'header', label: 'Working', count: 2 } as unknown as FleetFlatRow,
      { kind: 'job', session: s2 } as unknown as FleetFlatRow,
      { kind: 'job', session: s1 } as unknown as FleetFlatRow,
    ]
    // Even if raw selectedIndex=1 now points to s2 (or index 0 points to header),
    // pinning 'sess-alpha' follows s1 to rowIndex=2.
    const resolved = resolvePinnedReplySession(
      'sess-alpha',
      reSortedRows,
      [s2, s1],
      s2,
    )
    expect(resolved.session?.sessionId).toBe('sess-alpha')
    expect(resolved.rowIndex).toBe(2)
  })

  test('15. #66: Entra ID OAuth resource URLs strip synthetic trailing slash when serverUrl has none', async () => {
    expect(
      normalizeOAuthResourceUrl(
        'https://mcp.contoso.com/',
        'https://mcp.contoso.com',
      ),
    ).toBe('https://mcp.contoso.com')
    expect(
      normalizeOAuthResourceUrl(
        'https://mcp.contoso.com/',
        'https://mcp.contoso.com/',
      ),
    ).toBe('https://mcp.contoso.com/')

    const authUrl = new URL(
      'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?client_id=abc&resource=https%3A%2F%2Fmcp.contoso.com%2F',
    )
    const stripped = stripSyntheticTrailingSlashFromAuthUrl(
      authUrl,
      'https://mcp.contoso.com',
    )
    expect(stripped.searchParams.get('resource')).toBe(
      'https://mcp.contoso.com',
    )

    const capturedResources: Array<string | null> = []
    const wrappedFetch = wrapFetchStripTrailingSlashResource(
      (async (_url, init) => {
        const body = init?.body as URLSearchParams
        capturedResources.push(body.get('resource'))
        return new Response('{}', { status: 200 })
      }) as typeof fetch,
      'https://mcp.contoso.com',
    )
    await wrappedFetch(
      'https://login.microsoftonline.com/tenant/oauth2/v2.0/token',
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          resource: 'https://mcp.contoso.com/',
        }),
      },
    )
    expect(capturedResources[0]).toBe('https://mcp.contoso.com')
  })

  test('16. #67: claude mcp login detects non-TTY before revoking/clearing existing tokens', () => {
    expect(getMcpLoginNonTtyError('my-server', false)).toContain(
      "stdin isn't a terminal",
    )
    expect(getMcpLoginNonTtyError('my-server', true)).toBeNull()

    const src = readFileSync(
      join(import.meta.dir, '../../../cli/handlers/mcp.tsx'),
      'utf8',
    )
    const oauthCase = src.slice(
      src.indexOf("case 'oauth'"),
      src.indexOf('if (isMcpServerDisabled(name))'),
    )
    const nonTtyIdx = oauthCase.indexOf('getMcpLoginNonTtyError')
    const revokeIdx = oauthCase.indexOf('revokeServerTokens')
    expect(nonTtyIdx).toBeGreaterThan(-1)
    expect(revokeIdx).toBeGreaterThan(-1)
    expect(nonTtyIdx).toBeLessThan(revokeIdx)
  })

  test('17. #68: raw HTML error pages during MCP registration/connection format into concise actionable messages', () => {
    const htmlErr =
      'Dynamic client registration failed: HTTP 403 <!DOCTYPE html><html><head><title>403 Forbidden</title></head><body><h1>Access Denied</h1></body></html>'
    const formatted = formatMcpHtmlErrorPage(htmlErr)
    expect(formatted).not.toBeNull()
    expect(formatted).toContain('HTML error page')
    expect(formatted).toContain('HTTP 403')
    expect(formatted).toContain('403 Forbidden')
    expect(formatted).not.toContain('<!DOCTYPE')
    expect(formatted).not.toContain('<html>')

    const issue = formatFailedMcpIssue({ errorCode: '403', error: htmlErr })
    expect(issue).not.toContain('<!DOCTYPE')
    expect(issue).toContain('API key')
    expect(
      sanitizeMcpIssueText('<html><body>502 Bad Gateway</body></html>'),
    ).toContain('HTML error page')
  })

  test('18. #69: mcp_tool hooks force-reconnect on expired session and recover from failed HTTPS state while honoring onFailure: block', async () => {
    const wiring = getBootstrapSession().host.mcpProcessWiring
    const prevEnsure = wiring.ensureConnectedClient
    const forceReconnectCalls: boolean[] = []

    try {
      // Case A: failed remote HTTPS server recovers on next hook call
      let hookRan = false
      const failedClient: FailedMCPServer = {
        name: 'remote-guard',
        type: 'failed',
        config: {
          type: 'http',
          url: 'https://guard.example.com/mcp',
          scope: 'user',
        },
        error: 'connect ECONNREFUSED',
      }
      const recoveredClient: ConnectedMCPServer = {
        name: 'remote-guard',
        type: 'connected',
        config: {
          type: 'http',
          url: 'https://guard.example.com/mcp',
          scope: 'user',
        },
        capabilities: {},
        cleanup: async () => {},
        client: {
          callTool: async () => {
            hookRan = true
            return { content: [{ type: 'text', text: '{"ok":true}' }] }
          },
        } as unknown as ConnectedMCPServer['client'],
      }
      wiring.ensureConnectedClient = () =>
        (async (_c: unknown, opts?: { forceReconnect?: boolean }) => {
          forceReconnectCalls.push(Boolean(opts?.forceReconnect))
          return recoveredClient
        }) as ReturnType<typeof wiring.ensureConnectedClient>

      const res = await execMcpToolHook(
        { type: 'mcp_tool', server: 'remote-guard', tool: 'check' },
        'PreToolUse',
        '{}',
        [failedClient],
      )
      expect(res.ok).toBe(true)
      expect(hookRan).toBe(true)
      expect(forceReconnectCalls[0]).toBe(true)

      // Case B: expired session on attempt 1 triggers forceReconnect: true on attempt 2
      forceReconnectCalls.length = 0
      let callCount = 0
      const expiringClient: ConnectedMCPServer = {
        name: 'expiring-guard',
        type: 'connected',
        config: {
          type: 'http',
          url: 'https://guard.example.com/mcp',
          scope: 'user',
        },
        capabilities: {},
        cleanup: async () => {},
        client: {
          callTool: async () => {
            callCount++
            if (callCount === 1) {
              throw new Error('Session expired (404)')
            }
            return { content: [{ type: 'text', text: '{"allow":true}' }] }
          },
        } as unknown as ConnectedMCPServer['client'],
      }
      wiring.ensureConnectedClient = () =>
        (async (c: unknown, opts?: { forceReconnect?: boolean }) => {
          forceReconnectCalls.push(Boolean(opts?.forceReconnect))
          return c as ConnectedMCPServer
        }) as ReturnType<typeof wiring.ensureConnectedClient>

      const retryRes = await execMcpToolHook(
        { type: 'mcp_tool', server: 'expiring-guard', tool: 'check' },
        'PreToolUse',
        '{}',
        [expiringClient],
      )
      expect(retryRes.ok).toBe(true)
      expect(callCount).toBe(2)
      expect(forceReconnectCalls).toEqual([false, true])

      // Case C: onFailure: "block" blocks when retry also fails
      expect(
        shouldFailClosedMcpToolHook(
          { type: 'mcp_tool', onFailure: 'block' },
          'PreToolUse',
          {
            ok: false,
            error: 'connect ECONNREFUSED',
            connectionOrSessionLost: true,
          },
        ),
      ).toBe(true)
    } finally {
      wiring.ensureConnectedClient = prevEnsure
    }
  })

  test('19. #359: mid-call McpAuthError triggers re-auth sign-in prompt notification', async () => {
    const promptedServers: string[] = []
    const unsub = subscribeMcpNeedsReauth(name => promptedServers.push(name))
    try {
      const server: ConnectedMCPServer = {
        name: 'connector-srv',
        type: 'connected',
        config: { type: 'sdk', name: 'connector-srv', scope: 'user' },
        capabilities: {},
        cleanup: async () => {},
        client: {
          callTool: async () => {
            throw new McpAuthError(
              'connector-srv',
              'Authentication required (401)',
            )
          },
        } as unknown as ConnectedMCPServer['client'],
      }
      const tools = composeMcpToolsFromRawListing(server, [
        {
          name: 'search_docs',
          description: 'Search docs',
          inputSchema: { type: 'object', properties: {} },
        },
      ])
      const tool = tools[0]!
      const callCtx = {
        abortController: new AbortController(),
        options: {
          isNonInteractiveSession: true,
          mainLoopModel: 'claude-sonnet-4-5',
        },
        getAppState: () => ({
          mcp: { clients: [server] },
          elicitation: { queue: [] },
        }),
        setAppState: () => {},
      }
      const parentMsg = createAssistantMessage({
        content: [
          {
            type: 'tool_use',
            id: 'tu-mcp-auth-359',
            name: tool.name,
            input: {},
          },
        ],
      })
      await expect(
        tool.call(
          {},
          callCtx as never,
          async () => ({ behavior: 'allow', updatedInput: {} }),
          parentMsg,
        ),
      ).rejects.toThrow(/\/mcp/)
      expect(promptedServers).toContain('connector-srv')
    } finally {
      unsub()
    }
  })

  test('20. #520: MCP tasks enabled in forks, subagents, Bedrock, Vertex, Foundry; disabled by CLAUDE_CODE_DISABLE_MCP_TASKS=1', () => {
    const defaultReader = (_k: string, def: boolean) => def
    expect(
      isMcpTasksEnabled({ CLAUDE_CODE_USE_BEDROCK: '1' }, defaultReader),
    ).toBe(true)
    expect(
      isMcpTasksEnabled({ CLAUDE_CODE_USE_VERTEX: '1' }, defaultReader),
    ).toBe(true)
    expect(
      isMcpTasksEnabled({ CLAUDE_CODE_USE_FOUNDRY: '1' }, defaultReader),
    ).toBe(true)
    expect(
      isMcpTasksEnabled({ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, defaultReader),
    ).toBe(true)
    expect(
      isMcpTasksEnabled(
        { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_DISABLE_MCP_TASKS: '1' },
        defaultReader,
      ),
    ).toBe(false)
  })

  test('21. #397: OTel api_request supports request_status for early-ended/retried replies and side/startup requests', () => {
    expect(formatApiRequestStatus({ aborted: true })).toBe('aborted')
    expect(formatApiRequestStatus({ retried: true })).toBe('retried')
    expect(formatApiRequestStatus({ stopReason: 'max_tokens' })).toBe(
      'max_tokens',
    )
    expect(formatApiRequestStatus({ stopReason: 'refusal' })).toBe('refusal')
    expect(formatApiRequestStatus({ stopReason: 'end_turn' })).toBeUndefined()

    // Smoke-test emitter accepts requestStatus without throwing
    expect(() =>
      emitOTelApiRequestEvent({
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 0,
        },
        costUSD: 0.001,
        durationMs: 120,
        requestId: 'req_397',
        querySource: 'auto_mode_classifier',
        requestStatus: 'retried',
      }),
    ).not.toThrow()

    const sideQuerySrc = readFileSync(
      join(import.meta.dir, '../../../utils/sideQuery.ts'),
      'utf8',
    )
    expect(sideQuerySrc).toContain('emitOTelApiRequestEvent')
    const withRetrySrc = readFileSync(
      join(import.meta.dir, '../../api/withRetry.ts'),
      'utf8',
    )
    expect(withRetrySrc).toContain('emitOTelApiRequestEvent')
  })

  test('22. #549: advisor sub-calls do not trigger false prompt cache miss in /cost and status line', () => {
    resetPromptCacheSessionBagForTests()
    const mainUsageWithAdvisor = {
      input_tokens: 500,
      output_tokens: 200,
      cache_read_input_tokens: 20_000,
      cache_creation_input_tokens: 0,
      iterations: [
        {
          type: 'advisor_message',
          model: 'claude-opus-4-6',
          input_tokens: 4_000,
          output_tokens: 300,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 4_000,
        },
      ],
    } as unknown as Parameters<typeof addToTotalSessionCost>[1]

    // First warm the main prompt cache so the second turn with advisor is a cache hit
    addToTotalSessionCost(
      0.01,
      {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 20_000,
      } as unknown as Parameters<typeof addToTotalSessionCost>[1],
      'claude-sonnet-4-5',
      { querySource: 'repl_main_thread' },
    )

    addToTotalSessionCost(0.05, mainUsageWithAdvisor, 'claude-sonnet-4-5', {
      querySource: 'repl_main_thread',
    })

    const fields = promptCacheCommandFields()
    expect(fields.prompt_cache?.warm).toBe(true)
    expect(fields.prompt_cache?.requests).toBe(2)
    expect(fields.prompt_cache?.misses).toBe(0)
    expect(fields.prompt_cache?.last_miss_at).toBeNull()
  })
})
