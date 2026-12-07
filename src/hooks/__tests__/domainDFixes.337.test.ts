import axios from 'axios'
import { describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  addClaudeAiHostedMarketplaceEntry,
  CLAUDEAI_KNOWN_MARKETPLACES_FILE,
  CLAUDEAI_MARKETPLACES_CACHE_FILE,
  readClaudeAiHostedMarketplaceCache,
  resolveClaudeAiMarketplaceWithColdSync,
} from '../../cli/handlers/plugins.js'
import advisorCommand from '../../commands/advisor/index.js'
import colorCommand from '../../commands/color/index.js'
import effortCommand, {
  getEffortArgumentCompletions,
} from '../../commands/effort/index.js'
import mcpCommand from '../../commands/mcp/index.js'
import modelCommand from '../../commands/model/index.js'
import { getPluginArgumentCompletions } from '../../commands/plugin/getPluginArgumentCompletions.js'
import pluginCommand from '../../commands/plugin/index.js'
import tuiCommand from '../../commands/tui/index.js'
import { applyClickablePathLinks } from '../../components/Markdown.js'
import {
  evaluateLiveMcpServerActionGuard,
  runSerializedMcpServerAction,
} from '../../components/mcp/utils/liveServerActionGuard.js'
import { StructuredDiffList as StructuredDiffListBase } from '../../components/StructuredDiff.js'
import { StructuredDiffList as StructuredDiffListReexport } from '../../components/StructuredDiffList.js'
import { adoptNewlyInstalledPlugins } from '../../screens/repl/useReplSessionLifecycle.js'
import {
  classifyBackgroundShellCommand,
  hasBackgroundAgentWaitingOnOwnCommandOrMonitor,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { LocalJSXCommandContext } from '../../types/command.js'
import { executeSessionStartHooks } from '../../utils/hooks/hookSessionAndPromptEvents.js'
import { createAheadOfRenderInputRouter } from '../../utils/plugins/functionHooks/runtimeWave337.js'
import {
  getLoadedFunctionHooksModules,
  setLoadedFunctionHooksModules,
} from '../../utils/plugins/functionHooksModules.js'
import {
  CLAUDEAI_MARKETPLACES_PARSER_VERSION,
  getSyncedMarketplacesCachePath,
  readSyncedMarketplacesCache,
  syncClaudeAiMarketplacesCatalog,
} from '../../utils/plugins/syncedPluginCloudSync.js'
import {
  fetchCommandArgumentSuggestions,
  resolveCommandArgSelection,
  shouldSubmitTypedInputOnCommandArgEnter,
} from '../useTypeahead.js'

function makeMcpContext(
  clients: Array<{ name: string; type: string }>,
): LocalJSXCommandContext {
  return {
    getAppState: () => ({
      mcp: { clients },
    }),
    setAppState: () => {},
    options: { mcpClients: clients },
  } as unknown as LocalJSXCommandContext
}

describe('Domain D adversarial review fixes (2.1.335-2.1.337)', () => {
  test('#2: multi-token Tab completions work for /mcp reconnect & /plugin subcommands, and single-arg commands do not re-suggest', async () => {
    const mcpCtx = makeMcpContext([
      { name: 'my-server', type: 'failed' },
      { name: 'my server', type: 'connected' },
      { name: 'other-srv', type: 'connected' },
      { name: 'off-srv', type: 'disabled' },
    ])

    // /mcp reconnect <space> completes MCP servers (NOT top-level reconnect/enable/disable)
    const afterReconnectSpace = await fetchCommandArgumentSuggestions(
      '/mcp reconnect ',
      mcpCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(afterReconnectSpace.map(s => s.displayText)).toContain('my-server')
    expect(afterReconnectSpace.map(s => s.displayText)).toContain('all')
    expect(afterReconnectSpace.map(s => s.displayText)).not.toContain(
      'reconnect',
    )
    expect(afterReconnectSpace.map(s => s.displayText)).not.toContain('off-srv')

    // /mcp reconnect my completes matching MCP servers with full replacement
    const afterReconnectMy = await fetchCommandArgumentSuggestions(
      '/mcp reconnect my',
      mcpCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(afterReconnectMy.map(s => s.displayText)).toContain('my-server')
    const myServerItem = afterReconnectMy.find(
      s => s.displayText === 'my-server',
    )
    expect(myServerItem?.metadata).toEqual({
      replacement: '/mcp reconnect my-server',
      partial: false,
    })

    // Multi-word server name slices off typed prefix so replacement does not duplicate "my"
    const afterReconnectMySpace = await fetchCommandArgumentSuggestions(
      '/mcp reconnect my ',
      mcpCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(afterReconnectMySpace.map(s => s.displayText)).toEqual(['server'])
    expect(afterReconnectMySpace[0]?.metadata).toEqual({
      replacement: '/mcp reconnect my server',
      partial: false,
    })

    // /mcp enable <space> suggests disabled servers
    const afterEnableSpace = await fetchCommandArgumentSuggestions(
      '/mcp enable ',
      mcpCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(afterEnableSpace.map(s => s.displayText)).toContain('off-srv')
    expect(afterEnableSpace.map(s => s.displayText)).not.toContain('my-server')

    // /plugin subcommand multi-token completions pass full rawArgs instead of currentToken
    const pluginListFlags = await fetchCommandArgumentSuggestions(
      '/plugin list ',
      pluginCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(pluginListFlags.map(s => s.displayText)).toEqual([
      '--enabled',
      '--disabled',
    ])
    expect(pluginListFlags[0]?.metadata).toEqual({
      replacement: '/plugin list --enabled',
      partial: false,
    })

    const pluginMarketActions = await fetchCommandArgumentSuggestions(
      '/plugin marketplace ',
      pluginCommand.getArgumentCompletions!,
      mcpCtx,
    )
    expect(pluginMarketActions.map(s => s.displayText)).toEqual([
      'add',
      'remove',
      'update',
      'list',
    ])
    expect(pluginMarketActions[1]?.metadata).toEqual({
      replacement: '/plugin marketplace remove ',
      partial: true,
    })

    // Direct multi-token check on getPluginArgumentCompletions for /plugin enable & marketplace remove
    const receivedArgs: string[] = []
    const spyPluginCompletions: NonNullable<
      typeof pluginCommand.getArgumentCompletions
    > = async raw => {
      receivedArgs.push(raw)
      return getPluginArgumentCompletions(raw)
    }
    await fetchCommandArgumentSuggestions(
      '/plugin enable ',
      spyPluginCompletions,
      mcpCtx,
    )
    await fetchCommandArgumentSuggestions(
      '/plugin marketplace remove ',
      spyPluginCompletions,
      mcpCtx,
    )
    expect(receivedArgs).toEqual(['enable ', 'marketplace remove '])

    // Single-arg commands MUST NOT re-suggest after a completed first argument
    expect(
      await fetchCommandArgumentSuggestions(
        '/model opus ',
        modelCommand.getArgumentCompletions!,
        mcpCtx,
      ),
    ).toEqual([])
    expect(
      await fetchCommandArgumentSuggestions(
        '/effort high ',
        effortCommand.getArgumentCompletions!,
        mcpCtx,
      ),
    ).toEqual([])
    expect(
      await fetchCommandArgumentSuggestions(
        '/advisor off ',
        advisorCommand.getArgumentCompletions!,
        mcpCtx,
      ),
    ).toEqual([])
    expect(
      await fetchCommandArgumentSuggestions(
        '/tui fullscreen ',
        tuiCommand.getArgumentCompletions!,
        mcpCtx,
      ),
    ).toEqual([])
    expect(
      await fetchCommandArgumentSuggestions(
        '/color blue ',
        colorCommand.getArgumentCompletions!,
        mcpCtx,
      ),
    ).toEqual([])
  })

  test('#2: command-arg highlight defaults to -1 when !shouldEnterTakeArgumentCompletion, and arrowing onto /plugin install accepts it on Enter', () => {
    const suggestions = [
      { id: 'command-arg-list', displayText: 'list' },
      { id: 'command-arg-install', displayText: 'install' },
    ]
    // Non-prompt command without enterTakesArgumentCompletion starts with no row highlighted (-1)
    expect(
      resolveCommandArgSelection({
        command: { type: 'local-jsx' },
        input: '/plugin ',
        prevInput: undefined,
        prevSuggestions: [],
        prevSelection: -1,
        newSuggestions: suggestions,
      }),
    ).toBe(-1)

    // Re-fetching for the exact same input preserves the user's arrowed row
    expect(
      resolveCommandArgSelection({
        command: { type: 'local-jsx' },
        input: '/plugin ',
        prevInput: '/plugin ',
        prevSuggestions: suggestions,
        prevSelection: 1,
        newSuggestions: suggestions,
      }),
    ).toBe(1)

    // Opt-in command highlights row 0 immediately
    expect(
      resolveCommandArgSelection({
        command: { type: 'local-jsx', enterTakesArgumentCompletion: true },
        input: '/custom ',
        prevInput: undefined,
        prevSuggestions: [],
        prevSelection: -1,
        newSuggestions: suggestions,
      }),
    ).toBe(0)

    // Enter WITHOUT arrowing on `/plugin ` submits bare `/plugin `
    expect(
      shouldSubmitTypedInputOnCommandArgEnter({
        command: { type: 'local-jsx' },
        input: '/plugin ',
        selectedSuggestion: -1,
        userArrowedThis: false,
      }),
    ).toBe(true)

    // Enter AFTER arrowing down to `install` on `/plugin ` MUST accept `install` (NOT submit bare `/plugin `)
    expect(
      shouldSubmitTypedInputOnCommandArgEnter({
        command: { type: 'local-jsx' },
        input: '/plugin ',
        selectedSuggestion: 1,
        userArrowedThis: true,
      }),
    ).toBe(false)
  })

  test('#3/#375/#383: applyClickablePathLinks links ANSI-colored inline code paths and does not abort blocks with OSC-8 links', () => {
    const input =
      'Check \x1b[34msrc/screens/REPL.tsx:467\x1b[39m and \x1b]8;;https://example.com\x07link\x1b]8;;\x07'
    const linked = applyClickablePathLinks(input, '/workspace', {
      checkExists: false,
    })

    // ANSI-colored inline code path IS matched, underlined, and OSC-8 linked
    expect(linked).toContain(
      '\x1b[34m\x1b]8;;file:///workspace/src/screens/REPL.tsx?in=%2Fworkspace#L467\x07\x1b[4msrc/screens/REPL.tsx:467\x1b[24m\x1b]8;;\x07\x1b[39m',
    )
    // Existing OSC-8 link is preserved intact
    expect(linked).toContain('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')

    // Path AFTER an OSC-8 link (with ST terminator) is still linked, while path INSIDE OSC-8 is skipped
    const mixed =
      '\x1b]8;;https://example.com\x1b\\src/inside.ts:1\x1b]8;;\x1b\\ then \x1b[36msrc/outside.ts:9\x1b[39m'
    const mixedLinked = applyClickablePathLinks(mixed, '/workspace', {
      checkExists: false,
    })
    expect(mixedLinked).toContain(
      '\x1b]8;;https://example.com\x1b\\src/inside.ts:1\x1b]8;;\x1b\\',
    )
    expect(mixedLinked).not.toContain('file:///workspace/src/inside.ts')
    expect(mixedLinked).toContain(
      'file:///workspace/src/outside.ts?in=%2Fworkspace#L9',
    )
  })

  test('#360: faithful 3-arg hasBackgroundAgentWaitingOnOwnCommandOrMonitor checks parked agent, startTime >= lastSubmitTime, and serve_or_watch', () => {
    const parked = {
      id: 'ag-1',
      type: 'local_agent',
      status: 'completed',
      keepaliveReasons: new Set(['agent:sub']),
    }
    const quietlyParked = {
      ...parked,
      id: 'ag-quiet',
      quietlyParked: true,
    }
    const childCmd = {
      id: 'sh-1',
      type: 'local_bash',
      isBackgrounded: true,
      status: 'running',
      agentId: 'ag-1',
      startTime: 5000,
      command: 'bun test',
    }
    const childServer = {
      ...childCmd,
      id: 'sh-dev',
      command: 'vite --port 3000',
    }
    const childMonitor = {
      id: 'mon-1',
      type: 'monitor_mcp',
      status: 'running',
      agentId: 'ag-1',
      startTime: 5000,
    }

    expect(classifyBackgroundShellCommand('vite --port 3000')).toBe(
      'serve_or_watch',
    )
    expect(classifyBackgroundShellCommand('tsc --watch')).toBe('serve_or_watch')
    expect(classifyBackgroundShellCommand('bun test')).toBe('other')

    // Valid parked agent + recent non-server bash command -> true
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parked, 'sh-1': childCmd } as never,
        4000,
      ),
    ).toBe(true)

    // Quietly parked agent -> false
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        {
          'ag-quiet': quietlyParked,
          'sh-1': { ...childCmd, agentId: 'ag-quiet' },
        } as never,
        4000,
      ),
    ).toBe(false)

    // Child started before lastSubmitTime -> false
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parked, 'sh-1': childCmd } as never,
        6000,
      ),
    ).toBe(false)

    // Dev server (`serve_or_watch`) -> false
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parked, 'sh-dev': childServer } as never,
        4000,
      ),
    ).toBe(false)

    // Monitor child -> true
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parked, 'mon-1': childMonitor } as never,
        4000,
      ),
    ).toBe(true)
  })

  test('#385: adoptNewlyInstalledPlugins runs SessionStart hooks ONLY for newly adopted plugin IDs', async () => {
    const order: string[] = []
    let capturedOwedResult: Array<{ pluginId: string; pluginName: string }> = []
    const appended: unknown[] = []

    await adoptNewlyInstalledPlugins({
      added: ['brand-new@mkt'],
      setAppState: () => {},
      sessionId: 'sess-1',
      agentType: undefined,
      model: 'claude-sonnet-4-6',
      messages: [],
      setMessages: updater => {
        const next = typeof updater === 'function' ? updater([]) : updater
        appended.push(...next)
      },
      refreshPlugins: (async () => {
        order.push('refresh')
        return {} as never
      }) as never,
      runSessionStartHooks: (async (
        _source: string,
        opts?: {
          newPluginsOnly?: {
            owed: (
              plugins: readonly { pluginId: string; pluginName: string }[],
            ) => Array<{ pluginId: string; pluginName: string }>
          }
        },
      ) => {
        order.push('hooks')
        expect(opts?.newPluginsOnly).toBeDefined()
        capturedOwedResult =
          opts?.newPluginsOnly?.owed([
            { pluginId: 'already-loaded@mkt', pluginName: 'already-loaded' },
            { pluginId: 'brand-new@mkt', pluginName: 'brand-new' },
          ]) ?? []
        return [{ uuid: 'hook-msg-1' }] as never
      }) as never,
    })

    expect(order).toEqual(['refresh', 'hooks'])
    expect(capturedOwedResult).toEqual([
      { pluginId: 'brand-new@mkt', pluginName: 'brand-new' },
    ])
    expect(appended).toHaveLength(1)
  })

  test('#52: --claudeai cold-sync default readCache reads synced hosted .marketplaces.json catalog', async () => {
    const tmpSyncedRoot = mkdtempSync(join(tmpdir(), 'claudeai-mkt-sync-'))
    try {
      // Cold cache: no .marketplaces.json yet -> returns null
      expect(await readClaudeAiHostedMarketplaceCache(tmpSyncedRoot)).toBeNull()

      let syncCalls = 0
      const resolved = await resolveClaudeAiMarketplaceWithColdSync(
        'corp-tools',
        {
          syncedRoot: tmpSyncedRoot,
          triggerSync: async () => {
            syncCalls++
            const bucketDir = join(tmpSyncedRoot, 'org-bucket-1')
            mkdirSync(bucketDir, { recursive: true })
            writeFileSync(
              join(bucketDir, CLAUDEAI_MARKETPLACES_CACHE_FILE),
              JSON.stringify({
                parserVersion: 1002,
                rows: [
                  {
                    id: 'mkt_123',
                    name: 'corp-tools',
                    display_name: 'Corp Tools Catalog',
                    source: { source: 'github', repo: 'acme/corp-tools' },
                  },
                ],
              }),
              'utf-8',
            )
          },
        },
      )

      expect(syncCalls).toBe(1)
      expect(resolved).toEqual({
        kind: 'ok',
        source: 'acme/corp-tools',
        syncedOnDemand: true,
      })

      // Warm cache now resolves by displayName too without re-triggering sync
      const resolvedByDisplay = await resolveClaudeAiMarketplaceWithColdSync(
        'Corp Tools Catalog',
        {
          syncedRoot: tmpSyncedRoot,
          triggerSync: async () => {
            syncCalls++
          },
        },
      )
      expect(syncCalls).toBe(1)
      expect(resolvedByDisplay).toEqual({
        kind: 'ok',
        source: 'acme/corp-tools',
        syncedOnDemand: false,
      })
    } finally {
      rmSync(tmpSyncedRoot, { recursive: true, force: true })
    }
  })

  test('#349: ManagePlugins MCP toggle wires live server guard and serialization', async () => {
    const src = readFileSync(
      join(process.cwd(), 'src/commands/plugin/ManagePlugins.tsx'),
      'utf-8',
    )
    expect(src).toContain('evaluateLiveMcpServerActionGuard')
    expect(src).toContain('runSerializedMcpServerAction')

    // Behavioral check: guard rejects removed / already-disabled server, serializer orders concurrent calls
    const liveClients = [{ name: 'srv-a', type: 'disabled' }] as never
    expect(
      evaluateLiveMcpServerActionGuard(liveClients, 'srv-missing', 'enable')
        .proceed,
    ).toBe(false)
    expect(
      evaluateLiveMcpServerActionGuard(liveClients, 'srv-a', 'disable').proceed,
    ).toBe(false)
    expect(
      evaluateLiveMcpServerActionGuard(liveClients, 'srv-a', 'enable').proceed,
    ).toBe(true)

    const trace: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(r => {
      releaseFirst = r
    })
    const p1 = runSerializedMcpServerAction('srv-a', 'enable', async () => {
      trace.push('start-1')
      await firstGate
      trace.push('end-1')
    })
    const p2 = runSerializedMcpServerAction('srv-a', 'disable', async () => {
      trace.push('start-2')
    })
    await Promise.resolve()
    expect(trace).toEqual(['start-1'])
    releaseFirst()
    await Promise.all([p1, p2])
    expect(trace).toEqual(['start-1', 'end-1', 'start-2'])
  })

  test('#374: ahead-of-render router dispatches to live focusedNow context/inputs/selectKeys when isAhead is true', () => {
    const events: string[] = []
    let ahead = true
    const buttonTarget = {
      plugin: 'demo',
      handle: 1,
      tag: 'Button',
      element: 'btn-1',
    }
    const inputTarget = {
      plugin: 'demo',
      handle: 2,
      tag: 'Input',
      element: 'inp-1',
    }
    const selectTarget = {
      plugin: 'demo',
      handle: 3,
      tag: 'Select',
      element: 'sel-1',
    }

    const inputRouter = createAheadOfRenderInputRouter({
      isAhead: () => ahead,
      contextNow: 'AbovePromptInput',
      focusedNow: inputTarget,
      contextRendered: 'AbovePrompt',
      focusedRendered: buttonTarget,
      handlers: {
        'abovePrompt:press': () => {
          events.push('fallback-press')
        },
      },
      inputs: {
        onAction: (action, target) => {
          if (action === 'abovePrompt:press' && target.tag === 'Input') {
            events.push(`input-submit:${target.element}`)
            return true
          }
          return false
        },
        onText: (text, target) => {
          events.push(`input-text:${target.element}:${text}`)
          return true
        },
      },
    })

    expect(inputRouter.activeContext).toBe('AbovePromptInput')
    expect(inputRouter.dispatchAction('abovePrompt:press')).toBe(true)
    expect(inputRouter.dispatchText('hi')).toBe(true)
    expect(events).toEqual(['input-submit:inp-1', 'input-text:inp-1:hi'])

    // When not ahead, routes to rendered button fallback
    ahead = false
    expect(inputRouter.dispatchAction('abovePrompt:press')).toBe(true)
    expect(events).toEqual([
      'input-submit:inp-1',
      'input-text:inp-1:hi',
      'fallback-press',
    ])

    // Select ahead-of-render routing
    const selectRouter = createAheadOfRenderInputRouter({
      isAhead: () => true,
      contextNow: 'AbovePromptSelect',
      focusedNow: selectTarget,
      contextRendered: 'AbovePrompt',
      focusedRendered: buttonTarget,
      selectKeys: {
        intercept: (key, target) => {
          events.push(`select-key:${target.element}:${key}`)
          return true
        },
      },
    })
    expect(selectRouter.dispatchSelectKey('a')).toBe(true)
    expect(events.at(-1)).toBe('select-key:sel-1:a')
  })

  test('P2: StructuredDiffList consolidated into single export with zero duplication', () => {
    expect(StructuredDiffListReexport).toBe(StructuredDiffListBase)
  })

  test('#52: syncClaudeAiMarketplacesCatalog fetches with ETag, atomically writes .marketplaces.json, handles 304/403, and hosted rows add without parseMarketplaceInput failure', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'claudeai-mkt-full-'))
    const tmpPluginsDir = mkdtempSync(join(tmpdir(), 'claudeai-plugins-dir-'))
    const seenIfNoneMatch: Array<string | undefined> = []
    let callNum = 0
    const getSpy = spyOn(axios, 'get').mockImplementation(
      async (_url, config) => {
        callNum++
        const headers = (config?.headers ?? {}) as Record<string, string>
        seenIfNoneMatch.push(headers['If-None-Match'])
        if (callNum === 1) {
          return {
            status: 200,
            headers: { etag: '"etag-v1"' },
            data: {
              marketplaces: [
                {
                  id: 'mkt_hosted_42',
                  name: 'acme-hosted',
                  display_name: 'Acme Hosted Tools',
                  scope: 'org',
                  source: { source: 'claudeai' },
                },
                {
                  name: 'acme-git',
                  display_name: 'Acme Git',
                  source: { source: 'github', repo: 'acme/git-plugins' },
                },
              ],
            },
          } as never
        }
        if (callNum === 2) {
          return { status: 304, headers: {}, data: null } as never
        }
        return { status: 403, headers: {}, data: null } as never
      },
    )
    try {
      const ctx = {
        base: 'https://api.anthropic.com',
        orgUUID: 'org-test-1',
        headers: {
          Authorization: 'Bearer test',
          'x-organization-uuid': 'org-test-1',
        },
      }
      // 1. Initial sync writes <syncedRoot>/<bucket>/.marketplaces.json atomically
      const changed1 = await syncClaudeAiMarketplacesCatalog({
        syncedRoot: tmpRoot,
        ctx,
      })
      expect(changed1).toBe(true)
      expect(seenIfNoneMatch[0]).toBeUndefined()

      const bucketDir = join(tmpRoot, 'org-test-1')
      const diskRaw = JSON.parse(
        readFileSync(getSyncedMarketplacesCachePath(bucketDir), 'utf-8'),
      ) as { parserVersion: number; etag: string; rows: unknown[] }
      expect(diskRaw.parserVersion).toBe(CLAUDEAI_MARKETPLACES_PARSER_VERSION)
      expect(diskRaw.etag).toBe('"etag-v1"')
      expect(diskRaw.rows).toHaveLength(2)

      // 2. Second sync sends If-None-Match and honors 304 Not Modified without rewriting
      const changed2 = await syncClaudeAiMarketplacesCatalog({
        syncedRoot: tmpRoot,
        ctx,
      })
      expect(changed2).toBe(false)
      expect(seenIfNoneMatch[1]).toBe('"etag-v1"')

      // 3. Hosted row without git source.url/source.repo resolves as hosted target (NOT source=name!)
      const resolvedHosted = await resolveClaudeAiMarketplaceWithColdSync(
        'Acme Hosted Tools',
        { syncedRoot: tmpRoot },
      )
      expect(resolvedHosted.kind).toBe('ok')
      if (resolvedHosted.kind === 'ok') {
        expect(resolvedHosted.hosted).toEqual({
          name: 'acme-hosted',
          localName: 'claudeai-acme-hosted',
          marketplaceId: 'mkt_hosted_42',
          displayName: 'Acme Hosted Tools',
          scope: 'org',
          organizationUuid: 'org-test-1',
        })
        const firstAdd = await addClaudeAiHostedMarketplaceEntry(
          resolvedHosted.hosted!,
          { pluginsDir: tmpPluginsDir },
        )
        expect(firstAdd).toEqual({
          name: 'claudeai-acme-hosted',
          alreadyAdded: false,
        })
        const secondAdd = await addClaudeAiHostedMarketplaceEntry(
          resolvedHosted.hosted!,
          { pluginsDir: tmpPluginsDir },
        )
        expect(secondAdd).toEqual({
          name: 'claudeai-acme-hosted',
          alreadyAdded: true,
        })
        const registry = JSON.parse(
          readFileSync(
            join(tmpPluginsDir, CLAUDEAI_KNOWN_MARKETPLACES_FILE),
            'utf-8',
          ),
        ) as Record<
          string,
          { source: { source: string; marketplaceId: string } }
        >
        expect(registry['claudeai-acme-hosted']?.source.source).toBe('claudeai')
        expect(registry['claudeai-acme-hosted']?.source.marketplaceId).toBe(
          'mkt_hosted_42',
        )
      }

      // 4. Denied (403) clears stale .marketplaces.json cache
      const changed3 = await syncClaudeAiMarketplacesCatalog({
        syncedRoot: tmpRoot,
        ctx,
      })
      expect(changed3).toBe(false)
      expect(await readSyncedMarketplacesCache(bucketDir)).toBeNull()
    } finally {
      getSpy.mockRestore()
      rmSync(tmpRoot, { recursive: true, force: true })
      rmSync(tmpPluginsDir, { recursive: true, force: true })
    }
  })

  test('#349: ManagePlugins renders processError visibly inside plugin-list view', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/commands/plugin/ManagePlugins.tsx'),
      'utf-8',
    )
    const listViewIdx = src.indexOf(
      '// Plugin list view (main management interface)',
    )
    expect(listViewIdx).toBeGreaterThan(-1)
    const listViewJsx = src.slice(listViewIdx)
    expect(listViewJsx).toContain('{processError && (')
    expect(listViewJsx).toContain('<Text color="error">{processError}</Text>')
  })

  test('#385: newPluginsOnly scopes mods session.start strictly to newly adopted mods, skips session-start latch, and mount baseline uses snapshotInstalledPluginIds', async () => {
    const prevMods = [...getLoadedFunctionHooksModules()]
    const calls: string[] = []
    try {
      setLoadedFunctionHooksModules([
        {
          name: 'existing-mod',
          pluginStorageId: 'existing-mod@mkt',
          patterns: ['session.start'],
          hooks: [
            {
              pattern: 'session.start',
              hook: async () => {
                calls.push('existing-mod')
                return {}
              },
            },
          ],
        },
        {
          name: 'new-mod',
          pluginStorageId: 'new-mod@mkt',
          patterns: ['session.start'],
          hooks: [
            {
              pattern: 'session.start',
              hook: async () => {
                calls.push('new-mod')
                return {}
              },
            },
          ],
        },
      ])

      for await (const _res of executeSessionStartHooks(
        'startup',
        'test-session-385',
        undefined,
        undefined,
        undefined,
        5000,
        undefined,
        undefined,
        {
          newPluginsOnly: {
            owed: plugins => plugins.filter(p => p.pluginId === 'new-mod@mkt'),
          },
        },
      )) {
        // drain generator
      }
      expect(calls).toEqual(['new-mod'])
    } finally {
      setLoadedFunctionHooksModules(prevMods)
    }

    // Verify sessionStart.ts skips beginSessionStartLatch when newPluginsOnly is set
    const sessionStartSrc = readFileSync(
      join(process.cwd(), 'src/utils/sessionStart.ts'),
      'utf-8',
    )
    expect(sessionStartSrc).toContain(
      "if (source !== 'compact' && !newPluginsOnly)",
    )

    // Verify mount baseline in useReplSessionLifecycle.tsx uses snapshotInstalledPluginIds directly
    const lifecycleSrc = readFileSync(
      join(process.cwd(), 'src/screens/repl/useReplSessionLifecycle.tsx'),
      'utf-8',
    )
    expect(lifecycleSrc).toContain(
      'createInstalledPluginsAdoptionWatcher(snapshotInstalledPluginIds())',
    )
    expect(lifecycleSrc).not.toContain('loadedIds.length > 0 ? loadedIds')
  })

  test('#360: classifyBackgroundShellCommand handles env vars, chains, npx/bunx, npm --prefix, next dev, vite, and -w/--watch flags', () => {
    // Dev servers & watchers -> 'serve_or_watch'
    expect(classifyBackgroundShellCommand('PORT=3000 NODE_ENV=dev vite')).toBe(
      'serve_or_watch',
    )
    expect(
      classifyBackgroundShellCommand('cd apps/web && npm --prefix web run dev'),
    ).toBe('serve_or_watch')
    expect(classifyBackgroundShellCommand('npx next dev -p 3001')).toBe(
      'serve_or_watch',
    )
    expect(classifyBackgroundShellCommand('bunx vite --host')).toBe(
      'serve_or_watch',
    )
    expect(classifyBackgroundShellCommand('jest --watch')).toBe(
      'serve_or_watch',
    )
    expect(classifyBackgroundShellCommand('vitest --watch')).toBe(
      'serve_or_watch',
    )
    expect(classifyBackgroundShellCommand('tsc --watch')).toBe('serve_or_watch')
    expect(classifyBackgroundShellCommand('tsc -w')).toBe('serve_or_watch')
    expect(classifyBackgroundShellCommand('npm -w packages/web run dev')).toBe(
      'serve_or_watch',
    )
    expect(
      classifyBackgroundShellCommand('uvicorn app.main:app --reload'),
    ).toBe('serve_or_watch')
    expect(classifyBackgroundShellCommand('python3 -m http.server 8000')).toBe(
      'serve_or_watch',
    )

    // Non-watcher finite commands -> 'other'
    expect(classifyBackgroundShellCommand('npm -w packages/web test')).toBe(
      'other',
    )
    expect(classifyBackgroundShellCommand('bun test')).toBe('other')
    expect(classifyBackgroundShellCommand('npm run build')).toBe('other')
    expect(classifyBackgroundShellCommand('tsc --noEmit')).toBe('other')
    expect(classifyBackgroundShellCommand('git status')).toBe('other')
  })

  test('#2: /effort completions filter by active model via getSupportedEffortLevels and /marketplace alias completes marketplace actions & names', async () => {
    // claude-sonnet-4-6 supports low/medium/high/max (NOT xhigh)
    const sonnetItems = await getEffortArgumentCompletions(
      '',
      'claude-sonnet-4-6',
    )
    const sonnetValues = sonnetItems.map(i => i.value)
    expect(sonnetValues).toContain('low')
    expect(sonnetValues).toContain('high')
    expect(sonnetValues).toContain('max')
    expect(sonnetValues).toContain('auto')
    expect(sonnetValues).not.toContain('xhigh')

    // claude-opus-4-7 supports xhigh
    const opus47Items = await getEffortArgumentCompletions(
      '',
      'claude-opus-4-7',
    )
    expect(opus47Items.map(i => i.value)).toContain('xhigh')
    expect(opus47Items.map(i => i.value)).toContain('auto')

    // /marketplace alias completes marketplace actions on empty args
    const marketplaceActions = await getPluginArgumentCompletions('', {
      invokedAs: 'marketplace',
    })
    expect(marketplaceActions.map(i => i.value)).toEqual([
      'add',
      'remove',
      'update',
      'list',
    ])
    const marketplacePrefix = await getPluginArgumentCompletions('rem', {
      invokedAs: 'marketplace',
    })
    expect(marketplacePrefix.map(i => i.value)).toEqual(['remove'])
  })

  test('#374 & #383: paneSite/abovePromptSite activate ahead-of-render keys and REPL/Sidebar wire immediate ctrl+x x + esc leave hint', () => {
    const paneSiteSrc = readFileSync(
      join(process.cwd(), 'src/components/pluginRaster/paneSite.tsx'),
      'utf-8',
    )
    expect(paneSiteSrc).toContain(
      'usePluginBandKeys(paneKeysBag, { isActive: true })',
    )

    const abovePromptSrc = readFileSync(
      join(process.cwd(), 'src/components/pluginRaster/abovePromptSite.tsx'),
      'utf-8',
    )
    expect(abovePromptSrc).toContain(
      'usePluginBandKeys(bandKeysBag, { isActive: true })',
    )

    const replSrc = readFileSync(
      join(process.cwd(), 'src/screens/REPL.tsx'),
      'utf-8',
    )
    expect(replSrc).toContain(
      "useKeybinding('pane:close', closePanelFileView, {",
    )
    expect(replSrc).toContain("context: 'Chat',")

    const sidebarSrc = readFileSync(
      join(process.cwd(), 'src/components/diff/ReplDiffSidebarController.tsx'),
      'utf-8',
    )
    expect(sidebarSrc).toContain('esc leave · ctrl+x x close')
  })
})
