import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeVisiblePaneTabs } from '../../../components/pluginRaster/drawingHelpers.js'
import { formatPluginUpdateUpToDateMessage } from '../../../services/plugins/pluginOperations.js'
import {
  classifyPluginLoadStatus,
  formatSingleInstallActivateSuffix,
} from '../activateAfterInstall.js'
import { runFunctionHookChain } from '../functionHooks/hookChain.js'
import {
  dropPluginPane,
  getPanesState,
  hasVisibleOrToggleablePluginPanel,
  resolveFullPanePlacement,
  scrollPluginPane,
  setPanesState,
  showPane,
} from '../functionHooks/panes.js'
import {
  closeAllHeldProcesses,
  closeHeldProcess,
  closeHeldProcessesForEnvironment,
  endHeldProcess,
  getActiveHeldProcessCount,
  openHeldProcess,
  PROCESS_ALLOWED_SIGNALS,
  PROCESS_QUEUE_MAX_BYTES,
  PROCESS_QUEUE_MAX_CALLS,
  PROCESS_SEND_MAX_BYTES,
  readHeldProcess,
  sendHeldProcess,
  signalHeldProcess,
  validateProcessOpenRequest,
  validateProcessReadArgs,
  validateProcessSendArgs,
  validateProcessSignalArgs,
} from '../functionHooks/processAndIo.js'
import {
  dispatchSessionStopHook,
  SESSION_STOP_HOP_SITE,
  SESSION_STOP_SOURCES,
  SESSION_STOP_VIAS,
} from '../functionHooks/promptAndSession.js'
import {
  CRITICAL_PATH_WAIT_REGISTERED_EVENT,
  CRITICAL_PATH_WAIT_TIMEOUT_MS,
  clearFullPaneClosedAt,
  clearPaneScrollOffset,
  createAheadOfRenderInputRouter,
  emitModToolActivityHeartbeat,
  getDeferredToastsBehindWarning,
  getFullPaneClosedAt,
  getPaneScrollOffset,
  getUiViewScrolledBack,
  LATE_REGISTER_BANNED_EVENTS,
  PluginCriticalPathCoordinator,
  recordDeferredToastBehindWarning,
  recordFullPaneClosedAt,
  releaseDeferredToastsAfterWarning,
  resetWave337RuntimeForTests,
  retainFocusHolderAcrossRedraw,
  setModToolActivityHeartbeat,
  setPaneScrollOffset,
  setUiViewScrolledBack,
  subscribeUiViewScrolledBack,
  validateLateSessionStartHooks,
} from '../functionHooks/runtimeWave337.js'
import {
  dispatchUiKeyEvent,
  isUnboundUiKeyChord,
  notifyUiViewScrolledBack,
} from '../functionHooks/uiRender.js'
import {
  buttonText,
  makeUiResolveTable,
  strayInButton,
} from '../functionHooks/uiResolve.js'
import {
  UI_BOX_OVERFLOW_Y_VALUES,
  uiRenderModPropsCheck,
  validateModBoxOverflowY,
} from '../functionHooks/uiValidation.js'
import { getLoadedFunctionHooksModules } from '../functionHooks/state.js'
import {
  loadFunctionHooksModules,
  setLoadedFunctionHooksModules,
} from '../functionHooks/workerAndLoader.js'
import {
  abortPendingHeadlessPluginFetches,
  scheduleHeadlessBackgroundPluginFetch,
} from '../headlessPluginInstall.js'
import { takeNewPluginsSessionStart } from '../installedPluginsManager.js'
import { parseSyncManifestClaimedSkills } from '../loader/skillsPlugins.js'
import {
  isSshAuthOrTransportFailure,
  NPM_REGISTRY_LOOKUP_TIMEOUT_MS,
  toGitHubHttpsFallbackUrl,
} from '../loader/sourceInstaller.js'
import {
  detectUtf8BomInText,
  loadPluginMcpServers,
  UTF8_BOM_JSON_ERROR_MESSAGE,
} from '../mcpPluginIntegration.js'
import {
  assertPluginHookCommandContained,
  isPluginRootContainmentError,
  PluginRootContainmentError,
  validatePluginRootContainment,
} from '../pathGuard.js'
import { detectManagedPluginEvalLockFailure } from '../pluginEval/runSuite.js'
import {
  extractDangerousManagedSettings,
  getOrgBlockedPluginRefusal,
  hasDangerousManagedSettings,
  isPluginOnlyManagedSettings,
  isPluginRequiredByOrganization,
  marketplaceUrlsMatchForTrust,
  normalizeMarketplaceUrlForTrust,
  resolvePluginEnabled,
} from '../pluginPolicy.js'
import {
  PLUGIN_BIN_FOLDER_WARNING_MESSAGE,
  validatePluginBinFolderWarning,
  validatePluginContents,
} from '../validatePlugin.js'

const tempDirs: string[] = []
const initialPanesState = getPanesState()

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await closeAllHeldProcesses()
  resetWave337RuntimeForTests()
  setModToolActivityHeartbeat(undefined)
  setLoadedFunctionHooksModules([])
  setPanesState(initialPanesState)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Wave 1B (2.1.335–2.1.337) — Mods Runtime & Worker Protocol', () => {
  test('#8: on() inside running session.start validates banned events & propagates live hooks', async () => {
    expect(LATE_REGISTER_BANNED_EVENTS).toEqual([
      'engine.create',
      'plugin.register',
      'session.start',
    ])

    // Static scan validation (gold nNi)
    expect(() =>
      validateLateSessionStartHooks(
        { pluginName: 'mod-late', scan: { hooks: ['tool.call', 'ui.render'] } },
        ['tool.call'],
      ),
    ).not.toThrow()

    expect(() =>
      validateLateSessionStartHooks(
        { pluginName: 'mod-late', scan: { hooks: ['tool.call'] } },
        ['ui.render'],
      ),
    ).toThrow(/did not see/)

    for (const banned of LATE_REGISTER_BANNED_EVENTS) {
      expect(() =>
        validateLateSessionStartHooks({ pluginName: 'mod-late' }, [banned]),
      ).toThrow(/is for register\(\)/)
    }

    // End-to-end: real plugin registers late hook inside session.start and fires it!
    const dir = await makeTempDir('wave337-late-on-')
    await mkdir(join(dir, 'hooks'), { recursive: true })
    await writeFile(
      join(dir, 'hooks', 'register.ts'),
      `
export function register(on) {
  on('session.start', () => {
    on('tool.call', async (_engine, input, next) => {
      const res = await next(input);
      return { ...res, lateTagged: true };
    });
  });
}
`,
      'utf8',
    )
    const prevSameThread = process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    process.env.CLAUDE_CODE_HOOKS_SAME_THREAD = '1'
    try {
      await loadFunctionHooksModules([
        {
          name: 'late-mod',
          path: dir,
          source: 'late-mod@local',
        },
      ])
      const modules = getLoadedFunctionHooksModules()
      expect(modules).toHaveLength(1)

      // Run session.start -> registers late tool.call hook on live engine
      await runFunctionHookChain(
        'session.start',
        { source: 'startup' },
        async v => v,
      )
      expect(modules[0]!.patterns).toContain('tool.call')

      // Newly registered hook fires immediately
      const toolRes = await runFunctionHookChain(
        'tool.call',
        { toolName: 'Bash' },
        async v => v,
      )
      expect((toolRes as { lateTagged?: boolean }).lateTagged).toBe(true)
    } finally {
      if (prevSameThread === undefined) {
        delete process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
      } else {
        process.env.CLAUDE_CODE_HOOKS_SAME_THREAD = prevSameThread
      }
    }
  })

  test('#9: session.stop pinned source & via contract and dispatcher', async () => {
    expect(SESSION_STOP_SOURCES).toEqual(['user', 'session', 'system'])
    expect(SESSION_STOP_VIAS).toEqual(['terminal', 'client'])
    expect(
      SESSION_STOP_HOP_SITE.checkArgument?.(
        { isTurnRunning: true, source: 'system', via: 'terminal' },
        { isTurnRunning: true, source: 'user', via: 'terminal' },
      ),
    ).toBeDefined()
    expect(
      SESSION_STOP_HOP_SITE.checkArgument?.(
        { isTurnRunning: true, source: 'user', via: 'client' },
        { isTurnRunning: true, source: 'user', via: 'client' },
      ),
    ).toBeUndefined()

    const seen: Array<{
      source?: string
      via?: string
      isTurnRunning: boolean
    }> = []
    setLoadedFunctionHooksModules([
      {
        name: 'stop-watcher',
        root: '/tmp/stop-watcher.js',
        patterns: ['session.stop'],
        hooks: [
          {
            pattern: 'session.stop',
            hook: (
              _engine: unknown,
              input: unknown,
              next: (v: unknown) => Promise<unknown>,
            ) => {
              const rec = input as {
                source?: string
                via?: string
                isTurnRunning: boolean
              }
              seen.push(rec)
              return next(input)
            },
          },
        ],
      },
    ])

    await dispatchSessionStopHook({
      isTurnRunning: true,
      source: 'user',
      via: 'client',
    })
    expect(seen).toEqual([
      { isTurnRunning: true, source: 'user', via: 'client' },
    ])
  })

  test('#4: parseSyncManifestClaimedSkills fails closed on corrupt JSON & CLAUDE_PLUGIN_ROOT containment rejects ../', async () => {
    expect(parseSyncManifestClaimedSkills('{not valid json')).toBe('claim-all')

    const claimed = parseSyncManifestClaimedSkills(
      JSON.stringify({
        skills: [{ name: 'alpha' }],
        staleDirs: ['beta'],
        pendingClaims: ['gamma'],
      }),
    )
    expect(claimed).not.toBe('claim-all')
    if (claimed !== 'claim-all') {
      expect(claimed.has('alpha')).toBe(true)
      expect(claimed.has('beta')).toBe(true)
      expect(claimed.has('gamma')).toBe(true)
    }

    const pluginRoot = '/tmp/my-plugin-root'
    expect(
      validatePluginRootContainment(
        pluginRoot,
        '"${CLAUDE_PLUGIN_ROOT}/hooks/run.sh"',
      ).ok,
    ).toBe(true)
    const escape = validatePluginRootContainment(
      pluginRoot,
      '"${CLAUDE_PLUGIN_ROOT}/../../etc/passwd"',
    )
    expect(escape.ok).toBe(false)
    expect(() =>
      assertPluginHookCommandContained(
        pluginRoot,
        'bash "${CLAUDE_PLUGIN_ROOT}/../outside.sh"',
      ),
    ).toThrow(/escapes CLAUDE_PLUGIN_ROOT/)

    // #4 deep regression: ALL 13+ adversarial containment bypass vectors must fail
    // with PluginRootContainmentError (code === 'PLUGIN_ROOT_CONTAINMENT').
    const adversarialPayloads = [
      'sh "$CLAUDE_PLUGIN_ROOT"/../escape.sh',
      'sh "${CLAUDE_PLUGIN_ROOT}"/../evil.sh',
      "sh '$CLAUDE_PLUGIN_ROOT'/../evil.sh",
      'sh "$CLAUDE_PLUGIN_DATA"/../evil.sh',
      'sh "${CLAUDE_PLUGIN_DATA}"/../evil.sh',
      'sh --script="$CLAUDE_PLUGIN_ROOT"/../evil.sh',
      'sh $CLAUDE_PLUGIN_ROOT/\\.\\./evil.sh',
      'sh \\.\\./evil.sh',
      'sh "$CLAUDE_PLUGIN_ROOT"/\\.\\./evil.sh',
      'bash -c \'cat "$CLAUDE_PLUGIN_ROOT"/../secret\'',
      "bash -c 'sh ../evil.sh'",
      'eval \'sh "$CLAUDE_PLUGIN_ROOT"/../evil.sh\'',
      'sh $CLAUDE_PLUGIN_ROOT:../evil.sh',
      'sh ${CLAUDE_PLUGIN_ROOT}/${x:-}/../evil.sh',
      'sh $CLAUDE_PLUGIN_ROOT/$EMPTY/../evil.sh',
      'R=$CLAUDE_PLUGIN_ROOT; $R/../evil.sh',
      'sh "$(dirname "$CLAUDE_PLUGIN_ROOT")"/evil.sh',
      'sh `dirname $CLAUDE_PLUGIN_ROOT`/evil.sh',
      'sh "$(cd "$CLAUDE_PLUGIN_ROOT" && cd .. && pwd)"/evil.sh',
      'sh "${CLAUDE_PLUGIN_ROOT}\\..\\evil.sh"',
    ]
    for (const bypassCmd of adversarialPayloads) {
      const check = validatePluginRootContainment(pluginRoot, bypassCmd)
      expect(check.ok).toBe(false)
      let caught: unknown
      try {
        assertPluginHookCommandContained(pluginRoot, bypassCmd)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(PluginRootContainmentError)
      expect(isPluginRootContainmentError(caught)).toBe(true)
      if (isPluginRootContainmentError(caught)) {
        expect(caught.code).toBe('PLUGIN_ROOT_CONTAINMENT')
      }
    }

    // Legitimate commands inside plugin root remain allowed
    for (const legitimateCmd of [
      'sh "$CLAUDE_PLUGIN_ROOT"/scripts/run.sh',
      'node ${CLAUDE_PLUGIN_ROOT}/bin/check.js --flag',
      'PATH="$CLAUDE_PLUGIN_ROOT/bin:$PATH" node "$CLAUDE_PLUGIN_ROOT/index.js"',
      'sh -c \'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.js --msg "hello"\'',
      'VERSION="$(cat "$CLAUDE_PLUGIN_ROOT/version.txt")" node "$CLAUDE_PLUGIN_ROOT/run.js"',
    ]) {
      const valid = validatePluginRootContainment(pluginRoot, legitimateCmd)
      expect(valid.ok).toBe(true)
    }

    const validQuoted = validatePluginRootContainment(
      pluginRoot,
      'sh "$CLAUDE_PLUGIN_ROOT"/scripts/run.sh',
    )
    expect(validQuoted.ok).toBe(true)
    if (validQuoted.ok) {
      expect(validQuoted.resolvedPaths).toContain(
        `${pluginRoot}/scripts/run.sh`,
      )
    }
  })

  test('#4 + #13 regression: skillRoot containment blocks traversal in cloud sessions & Windows overlength hook result matches official kQo', async () => {
    const {
      buildWindowsOverlengthHookResult,
      execCommandHook,
      WINDOWS_HOOK_OVERLENGTH_MESSAGE,
    } = await import('../../hooks/hookShellRunner.js')

    const prevRemote = process.env.CLAUDE_CODE_REMOTE
    process.env.CLAUDE_CODE_REMOTE = '1'
    try {
      let caught: unknown
      try {
        await execCommandHook(
          { type: 'command', command: 'sh "$CLAUDE_PLUGIN_ROOT"/../evil.sh' },
          'PreToolUse',
          'skill-hook',
          '{}',
          new AbortController().signal,
          'hook-skill-1',
          undefined,
          undefined, // no pluginRoot — only skillRoot!
          undefined,
          '/tmp/my-skill-root',
        )
      } catch (err) {
        caught = err
      }
      expect(isPluginRootContainmentError(caught)).toBe(true)
    } finally {
      if (prevRemote === undefined) {
        delete process.env.CLAUDE_CODE_REMOTE
      } else {
        process.env.CLAUDE_CODE_REMOTE = prevRemote
      }
    }

    // #13 kQo: blocking PreToolUse returns status 2; UserPromptSubmit emits JSON block
    const preToolRes = buildWindowsOverlengthHookResult(
      { type: 'command', command: 'echo x' },
      'PreToolUse',
    )
    expect(preToolRes.status).toBe(2)
    expect(preToolRes.stderr).toBe(WINDOWS_HOOK_OVERLENGTH_MESSAGE)

    const promptRes = buildWindowsOverlengthHookResult(
      { type: 'command', command: 'echo x' },
      'UserPromptSubmit',
    )
    expect(promptRes.status).toBe(2)
    expect(JSON.parse(promptRes.stdout)).toEqual({
      decision: 'block',
      reason: WINDOWS_HOOK_OVERLENGTH_MESSAGE,
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        suppressOriginalPrompt: true,
      },
    })

    // Non-blocking / continue / async hooks return status 1 + spawnFailed
    const continueRes = buildWindowsOverlengthHookResult(
      { type: 'command', command: 'echo x', onFailure: 'continue' },
      'PreToolUse',
    )
    expect(continueRes.status).toBe(1)
    expect(continueRes.spawnFailed).toBe(true)

    const notifRes = buildWindowsOverlengthHookResult(
      { type: 'command', command: 'echo x' },
      'Notification',
    )
    expect(notifRes.status).toBe(1)
    expect(notifRes.spawnFailed).toBe(true)
  })

  test('#41: PluginCriticalPathCoordinator tracks ui.ask/waiting-pane yield & orphan sweep', () => {
    expect(CRITICAL_PATH_WAIT_TIMEOUT_MS).toBe(60_000)
    expect(CRITICAL_PATH_WAIT_REGISTERED_EVENT).toBe(
      'critical_path_wait_registered',
    )
    const coord = new PluginCriticalPathCoordinator()
    expect(coord.givesWay()).toBe(false)

    coord.beginUserDecision()
    expect(coord.userDecisionPending).toBe(true)
    expect(coord.givesWay()).toBe(true)
    coord.endUserDecision()
    expect(coord.userDecisionPending).toBe(false)
    expect(coord.givesWay()).toBe(false)

    // Nested prompt blocking yields when state is requires_action and refcount is matched
    coord.setState('requires_action')
    coord.setMainLoopRefcount(1)
    coord.notifyNestedPromptBlocking('p-1')
    expect(coord.waitingOnUser).toBe(true)
    expect(coord.givesWay()).toBe(true)
    coord.notifyNestedPromptUnblocking('p-1')
    expect(coord.givesWay()).toBe(false)
    coord.setMainLoopRefcount(0)
    coord.setState('idle')

    // Critical path wait blocking & orphan sweep
    coord.notifyCriticalPathWaitBlocking('w-1')
    expect(coord.givesWay()).toBe(true)
    const swept = coord.sweepOrphanedCriticalPathWaits()
    expect(swept).toBe(1)
    expect(coord.givesWay()).toBe(false)

    // Refused lead tracking
    const leadA = { id: 'lead-42' }
    const leadB = { id: 'lead-99' }
    coord.markRefusedLead(leadA)
    expect(coord.isSlimOnceRefused(leadA)).toBe(true)
    expect(coord.isSlimOnceRefused(leadB)).toBe(false)
  })

  test('#62: placement="full" unasked retention, fullPaneClosedAt, toast deferral, and empty-panel guard', () => {
    const emptyState = getPanesState()
    expect(
      resolveFullPanePlacement(emptyState, { id: 'pane-new' }, 'unasked'),
    ).toEqual({})
    expect(
      resolveFullPanePlacement(
        {
          ...emptyState,
          open: [
            {
              id: 'pane-full',
              plugin: 'mod',
              title: 'Full',
              placement: 'full',
            },
          ],
          focusedId: 'pane-full',
        },
        { id: 'pane-full' },
        'terminal',
      ),
    ).toEqual({ placement: 'full', terminalSeat: 'seated' })

    expect(getFullPaneClosedAt('pane-1')).toBeUndefined()
    recordFullPaneClosedAt('pane-1', 12345)
    expect(getFullPaneClosedAt('pane-1')).toBe(12345)
    clearFullPaneClosedAt('pane-1')
    expect(getFullPaneClosedAt('pane-1')).toBeUndefined()

    recordDeferredToastBehindWarning(
      { plugin: 'demo', key: 't1', text: 'hello' },
      { isFullscreen: false, hasActiveWarning: true },
    )
    expect(getDeferredToastsBehindWarning()).toHaveLength(1)
    const released = releaseDeferredToastsAfterWarning()
    expect(released).toHaveLength(1)
    expect(getDeferredToastsBehindWarning()).toHaveLength(0)

    expect(
      hasVisibleOrToggleablePluginPanel({
        isCollapsed: false,
        hasAbovePromptRows: false,
        hasOpenPanes: false,
        hasPanelContent: false,
      }),
    ).toBe(false)
    expect(
      hasVisibleOrToggleablePluginPanel({
        isCollapsed: false,
        hasAbovePromptRows: true,
        hasOpenPanes: false,
        hasPanelContent: true,
      }),
    ).toBe(true)
  })

  test('#133: $.process.{open,send,end,read,signal,close} real child lifecycle & caps + view.isScrolledBack boolean flip', async () => {
    expect(PROCESS_SEND_MAX_BYTES).toBe(4 * 1024 * 1024)
    expect(PROCESS_QUEUE_MAX_CALLS).toBe(256)
    expect(PROCESS_QUEUE_MAX_BYTES).toBe(16 * 1024 * 1024)
    expect(PROCESS_ALLOWED_SIGNALS.length).toBe(10)

    // Validation caps (return undefined when valid, error string when invalid)
    expect(validateProcessOpenRequest({ argv: [] })).toBeDefined()
    expect(
      validateProcessSendArgs({
        token: 'hch_test',
        text: 'a'.repeat(PROCESS_SEND_MAX_BYTES + 1),
      }),
    ).toBeDefined()
    expect(
      validateProcessReadArgs({ token: 'hch_test', as: 'invalid' as 'text' }),
    ).toBeDefined()
    expect(
      validateProcessSignalArgs({
        token: 'hch_test',
        signal: 'SIGKILL',
        to: 'child',
      }),
    ).toBeUndefined()
    expect(
      validateProcessSignalArgs({
        token: 'hch_test',
        signal: 'SIGBOGUS',
        to: 'child',
      }),
    ).toBeDefined()

    // Real held child process round-trip (cat echoes stdin until EOF)
    const envKey = 'test-env-proc'
    const opened = await openHeldProcess(
      { argv: ['/bin/cat'], cwd: tmpdir() },
      'test-mod',
      envKey,
    )
    expect(typeof opened.token).toBe('string')
    expect(opened.token.startsWith('hch_')).toBe(true)
    expect(opened.subject.argv).toEqual(['/bin/cat'])
    expect(getActiveHeldProcessCount()).toBe(1)

    await sendHeldProcess(
      { token: opened.token, text: 'hello-wave-337\n' },
      envKey,
    )
    await endHeldProcess({ token: opened.token }, envKey)

    let collected = ''
    let exitCode: number | null | undefined
    for (let i = 0; i < 16; i++) {
      const piece = await readHeldProcess(
        { token: opened.token, as: 'text' },
        envKey,
      )
      if ('text' in piece && typeof piece.text === 'string') {
        collected += piece.text
      } else if ('exit' in piece) {
        exitCode = piece.exit.code
        break
      }
    }
    expect(collected).toBe('hello-wave-337\n')
    expect(exitCode).toBe(0)
    await closeHeldProcess({ token: opened.token }, envKey)
    expect(getActiveHeldProcessCount()).toBe(0)

    // Auto-close on environment unload
    const sleeper = await openHeldProcess(
      { argv: ['/bin/sleep', '30'], cwd: tmpdir() },
      'test-mod',
      envKey,
    )
    expect(getActiveHeldProcessCount()).toBe(1)
    await signalHeldProcess(
      { token: sleeper.token, signal: 'SIGTERM', to: 'child' },
      envKey,
    )
    await closeHeldProcessesForEnvironment(envKey)
    expect(getActiveHeldProcessCount()).toBe(0)

    // view.isScrolledBack boolean-flip-only listener notification
    const flips: boolean[] = []
    const unsub = subscribeUiViewScrolledBack(v => flips.push(v))
    try {
      expect(getUiViewScrolledBack()).toBeUndefined()
      setUiViewScrolledBack(false) // initial undefined -> false
      setUiViewScrolledBack(false) // no flip
      expect(flips).toEqual([false])
      notifyUiViewScrolledBack(true) // flip false -> true
      notifyUiViewScrolledBack(true) // no flip
      notifyUiViewScrolledBack(false) // flip true -> false
      expect(flips).toEqual([false, true, false])
    } finally {
      unsub()
    }
  })

  test('#182: mod tool activity heartbeat callback fires on emission', () => {
    const events: Array<{ op: string; plugin?: string }> = []
    setModToolActivityHeartbeat(evt =>
      events.push({ op: evt.op, plugin: evt.plugin }),
    )
    emitModToolActivityHeartbeat('tool.call', 'my-mod')
    expect(events).toEqual([{ op: 'tool.call', plugin: 'my-mod' }])
  })

  test('#308: Box overflowY="scroll" single-per-tree, unbound chords in ui.key, and Progress validation', async () => {
    expect(UI_BOX_OVERFLOW_Y_VALUES.has('scroll')).toBe(true)
    expect(validateModBoxOverflowY('scroll')).toBeUndefined()
    expect(validateModBoxOverflowY('auto')).toBeDefined()

    // Single overflowY="scroll" per tree passes; two fails
    const oneScrollTree = {
      type: 'Box',
      props: { overflowY: 'scroll' },
      children: [{ type: 'Text', props: {}, children: ['row'] }],
    }
    expect(uiRenderModPropsCheck(oneScrollTree)).toBeUndefined()

    const twoScrollTree = {
      type: 'Box',
      props: {},
      children: [
        { type: 'Box', props: { overflowY: 'scroll' }, children: [] },
        { type: 'Box', props: { overflowY: 'scroll' }, children: [] },
      ],
    }
    expect(uiRenderModPropsCheck(twoScrollTree)).toMatch(/overflowY/)

    // Unbound chords delivered whole to ui.key
    expect(isUnboundUiKeyChord('ctrl+x c')).toBe(true)
    expect(isUnboundUiKeyChord('ctrl+c')).toBe(false)
    const receivedKeys: string[] = []
    setLoadedFunctionHooksModules([
      {
        name: 'key-mod',
        root: '/tmp/key-mod.js',
        patterns: ['ui.key'],
        hooks: [
          {
            pattern: 'ui.key',
            hook: (_engine: unknown, input: unknown) => {
              const k = (input as { key?: string }).key
              if (k) receivedKeys.push(k)
              return { handled: true }
            },
          },
        ],
      },
    ])
    const keyRes = await dispatchUiKeyEvent({
      key: 'ctrl+x c',
      component: 'Prompt',
      requestId: 'req-1',
    })
    expect(keyRes.consumed).toBe(true)
    expect(keyRes.isUnboundChord).toBe(true)
    expect(receivedKeys).toEqual(['ctrl+x c'])

    // Progress element in uiResolve: valid leaf with label, rejects children
    const uiTable = makeUiResolveTable('terminal', 'test-mod')
    expect(() => uiTable.Progress?.({ label: 'Indexing' })).not.toThrow()
    expect(() =>
      uiTable.Progress?.({ label: 'Indexing', children: ['bad child'] }),
    ).toThrow(/children/)
  })

  test('#310: Button picture cards allow Box/Image/still Svg and refuse interactive Svg or scrolling/blurred/absolute/negative-margin Box', () => {
    const validCard = [
      {
        type: 'Box',
        props: { flexDirection: 'row' },
        children: [
          {
            type: 'Image',
            props: { src: '/tmp/a.png', alt: 'Chart' },
            children: [],
          },
          { type: 'Text', props: {}, children: ['Summary'] },
        ],
      },
    ]
    expect(strayInButton(validCard)).toBeUndefined()
    expect(buttonText(validCard, true)).toContain('Chart')
    expect(buttonText(validCard, true)).toContain('Summary')

    // Refuses interactive Svg
    expect(
      strayInButton([
        { type: 'Svg', props: { isInteractive: true }, children: [] },
      ]),
    ).toBe('an interactive <Svg>')

    // Refuses scrolling Box
    expect(
      strayInButton([
        { type: 'Box', props: { overflowY: 'scroll' }, children: [] },
      ]),
    ).toBeDefined()

    // Refuses blurred / absolute / negative margin Box
    expect(
      strayInButton([{ type: 'Box', props: { blur: true }, children: [] }]),
    ).toBeDefined()
    expect(
      strayInButton([
        { type: 'Box', props: { position: 'absolute' }, children: [] },
      ]),
    ).toBeDefined()
    expect(
      strayInButton([{ type: 'Box', props: { marginTop: -1 }, children: [] }]),
    ).toBeDefined()
  })

  test('#374: ahead-of-render input router (Hwe) & focus holder retention across redraws (Phd)', () => {
    const prevTarget = {
      plugin: 'mod-a',
      element: 'Button' as const,
      key: 'btn-save',
    }
    const prevTargets = [prevTarget]
    const nextTargets = [
      { plugin: 'mod-a', element: 'Button' as const, key: 'btn-cancel' },
      { plugin: 'mod-a', element: 'Button' as const, key: 'btn-save' },
    ]
    const retained = retainFocusHolderAcrossRedraw(
      { holder: prevTarget, index: 1 },
      prevTargets,
      nextTargets,
    )
    expect(retained.kept).toBe(true)
    expect(retained.indexNow).toBe(1)
    expect(retained.holderNow?.key).toBe('btn-save')

    const log: string[] = []
    const liveInput = {
      plugin: 'mod-a',
      element: 'Input' as const,
      key: 'input-live',
    }
    const staleInput = {
      plugin: 'mod-a',
      element: 'Input' as const,
      key: 'input-stale',
    }
    const router = createAheadOfRenderInputRouter({
      isAhead: () => true,
      contextNow: 'PluginInput',
      focusedNow: liveInput,
      contextRendered: 'PluginInput',
      focusedRendered: staleInput,
      inputs: {
        onText: (txt, target) => {
          log.push(`text:${target.key}:${txt}`)
          return true
        },
      },
    })
    expect(router.dispatchText('abc')).toBe(true)
    expect(log).toEqual(['text:input-live:abc'])
  })

  test('#384: per-pane scroll offset persistence across tab switches & +N more overflow counter', () => {
    setPaneScrollOffset('pane-a', 14)
    expect(getPaneScrollOffset('pane-a')).toBe(14)

    setPanesState({
      ...getPanesState(),
      open: [
        {
          id: 'pane-a',
          plugin: 'mod-a',
          title: 'Alpha',
          placement: 'widget',
        },
        {
          id: 'pane-b',
          plugin: 'mod-b',
          title: 'Beta',
          placement: 'widget',
        },
      ],
      shownId: 'pane-a',
      focusedId: 'pane-a',
    })
    setPaneScrollOffset('pane-a', 9)
    setPaneScrollOffset('pane-b', 3)
    showPane('pane-b')
    expect(getPaneScrollOffset('pane-b')).toBe(3)
    showPane('pane-a')
    expect(getPaneScrollOffset('pane-a')).toBe(9)
    scrollPluginPane('down')
    dropPluginPane('pane-a')
    clearPaneScrollOffset('pane-a')

    const tabs = [
      { id: '1', title: 'Diagnostics Overview' },
      { id: '2', title: 'Performance Profiler' },
      { id: '3', title: 'Network Inspector' },
      { id: '4', title: 'Memory Timeline' },
    ]
    const layout = computeVisiblePaneTabs({
      open: tabs,
      shownId: '3',
      columns: 36,
    })
    expect(layout.overflowCount).toBeGreaterThan(0)
    expect(layout.overflowLabel).toMatch(/^\+\d+ more$/)
    expect(layout.visible.some(t => t.id === '3')).toBe(true)
  })
})

describe('Wave 1B (2.1.335–2.1.337) — Plugins CLI, Policy, Validation, MCP, Eval & Lifecycle', () => {
  test('#10, #40, #78, #186, #392: policy resolution, plugin-only managed settings, ?query URL trust, org-blocked refusal', () => {
    // #40 & #10
    expect(resolvePluginEnabled('demo@mkt', false, { 'demo@mkt': true })).toBe(
      true,
    )
    expect(resolvePluginEnabled('demo@mkt', true, { 'demo@mkt': false })).toBe(
      false,
    )
    expect(
      isPluginRequiredByOrganization('demo@mkt', undefined, {
        'demo@mkt': true,
      }),
    ).toBe(true)
    expect(isPluginRequiredByOrganization('demo@mkt', 'required', {})).toBe(
      true,
    )

    // #78: enabledPlugins alone is NOT a dangerous managed setting
    expect(
      isPluginOnlyManagedSettings({
        enabledPlugins: { 'demo@mkt': true },
      }),
    ).toBe(true)
    expect(
      hasDangerousManagedSettings({
        enabledPlugins: { 'demo@mkt': true },
      }),
    ).toBe(false)
    const dangerous = extractDangerousManagedSettings({
      enabledPlugins: { 'demo@mkt': true },
      apiKeyHelper: '/usr/local/bin/get-key',
    })
    expect(dangerous.shellSettings).toContain('apiKeyHelper')
    expect(
      isPluginOnlyManagedSettings({
        enabledPlugins: { 'demo@mkt': true },
        apiKeyHelper: '/usr/local/bin/get-key',
      }),
    ).toBe(false)

    // #186: normalize ?query and #fragment on marketplace URLs for trust comparison
    expect(
      normalizeMarketplaceUrlForTrust(
        'https://Example.COM/market/index.json?token=abc#top',
      ),
    ).toBe('https://example.com/market/index.json')
    expect(
      marketplaceUrlsMatchForTrust(
        'https://example.com/mkt.json?ref=main',
        'https://example.com/mkt.json',
      ),
    ).toBe(true)

    // #392: org-blocked refusal
    expect(
      getOrgBlockedPluginRefusal('evil@mkt', { 'evil@mkt': false }),
    ).toContain('blocked')
    expect(
      getOrgBlockedPluginRefusal('good@mkt', { 'good@mkt': true }),
    ).toBeNull()
  })

  test('#134 / 2.1.346: claude plugin validate reports files in bin/ folder as an informational note (not a warning under --strict)', async () => {
    const dir = await makeTempDir('wave337-bin-warn-')
    await mkdir(join(dir, '.claude-plugin'), { recursive: true })
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'bin-test', version: '1.0.0' }),
      'utf8',
    )
    await writeFile(
      join(dir, 'bin', 'helper.sh'),
      '#!/bin/sh\necho hi\n',
      'utf8',
    )

    const binRes = await validatePluginBinFolderWarning(dir)
    expect(binRes).not.toBeNull()
    expect(binRes!.warnings).toEqual([])
    expect(binRes!.notes).toContain(PLUGIN_BIN_FOLDER_WARNING_MESSAGE)

    const results = await validatePluginContents(dir)
    expect(
      results.some(
        r =>
          r.warnings.length === 0 &&
          (r.notes ?? []).includes(PLUGIN_BIN_FOLDER_WARNING_MESSAGE),
      ),
    ).toBe(true)
  })

  test('#149: plugin .mcp.json UTF-8 BOM & per-server schema validation record mcp-config-invalid errors', async () => {
    const dir = await makeTempDir('wave337-mcp-bom-')
    const bomText = '\uFEFF{"mcpServers":{}}'
    expect(detectUtf8BomInText(bomText)).toBe(UTF8_BOM_JSON_ERROR_MESSAGE)

    await writeFile(join(dir, '.mcp.json'), bomText, 'utf8')
    const plugin = {
      name: 'demo',
      path: dir,
      source: 'demo@mkt',
      repository: 'demo@mkt',
      enabled: true,
      manifest: { name: 'demo', version: '1.0.0' },
    }
    const bomErrors: Array<{ type: string; validationError?: string }> = []
    await loadPluginMcpServers(plugin, bomErrors as never)
    expect(bomErrors).toHaveLength(1)
    expect(bomErrors[0]?.type).toBe('mcp-config-invalid')
    expect(bomErrors[0]?.validationError).toBe(UTF8_BOM_JSON_ERROR_MESSAGE)

    // Per-server invalid config records serverName + validationError
    await writeFile(
      join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          broken: { type: 'stdio' },
        },
      }),
      'utf8',
    )
    const schemaErrors: Array<{
      type: string
      serverName?: string
      validationError?: string
    }> = []
    await loadPluginMcpServers(plugin, schemaErrors as never)
    expect(schemaErrors.some(e => e.type === 'mcp-config-invalid')).toBe(true)
  })

  test('#150, #184, #187: GitHub SSH->HTTPS fallback, refreshFailed/notChecked wording, npm timeout constant', () => {
    expect(
      toGitHubHttpsFallbackUrl('git@github.com:anthropics/demo-plugin.git'),
    ).toBe('https://github.com/anthropics/demo-plugin.git')
    expect(
      toGitHubHttpsFallbackUrl('ssh://git@github.com/anthropics/demo-plugin'),
    ).toBe('https://github.com/anthropics/demo-plugin.git')
    expect(toGitHubHttpsFallbackUrl('https://gitlab.com/a/b.git')).toBeNull()
    expect(isSshAuthOrTransportFailure('Permission denied (publickey).')).toBe(
      true,
    )

    const failedMsg = formatPluginUpdateUpToDateMessage({
      pluginName: 'demo',
      version: '1.0.0',
      refreshFailed: true,
    })
    expect(failedMsg.notChecked).toBe(true)
    expect(failedMsg.refreshFailed).toBe(true)
    expect(failedMsg.message).not.toContain('already at the latest version')

    const policyMsg = formatPluginUpdateUpToDateMessage({
      pluginName: 'demo',
      version: '1.0.0',
      refreshRefusedByPolicy: true,
    })
    expect(policyMsg.notChecked).toBe(true)
    expect(policyMsg.refreshRefusedByPolicy).toBe(true)

    expect(NPM_REGISTRY_LOOKUP_TIMEOUT_MS).toBeGreaterThan(0)
    expect(NPM_REGISTRY_LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
  })

  test('#165: claude plugin eval managed-required/disabled local-copy failure', () => {
    const reqFailure = detectManagedPluginEvalLockFailure({
      targetPluginNames: ['corp-mod'],
      pluginDirs: ['/tmp/local/corp-mod'],
      loadedPlugins: [],
      loadWarnings: [
        {
          type: 'managed-plugin-locked',
          name: 'corp-mod',
          plugin_enabled: true,
        },
      ],
    })
    expect(reqFailure).toContain(
      'enabledPlugins in managed settings requires corp-mod',
    )

    const disFailure = detectManagedPluginEvalLockFailure({
      targetPluginNames: ['corp-mod'],
      pluginDirs: ['/tmp/local/corp-mod'],
      loadedPlugins: [],
      loadWarnings: [
        {
          type: 'managed-plugin-locked',
          name: 'corp-mod',
          plugin_enabled: false,
        },
      ],
    })
    expect(disFailure).toContain(
      'enabledPlugins in managed settings turns off corp-mod',
    )

    expect(
      detectManagedPluginEvalLockFailure({
        targetPluginNames: ['local-only'],
        pluginDirs: ['/tmp/local/local-only'],
        loadedPlugins: [{ name: 'local-only', path: '/tmp/local/local-only' }],
        loadWarnings: [],
      }),
    ).toBeNull()
  })

  test('#199: partly-loaded vs load-failed classification & exact wording', () => {
    expect(
      classifyPluginLoadStatus('demo@mkt', new Set(['demo@mkt']), [
        {
          type: 'mcp-config-invalid',
          source: 'demo@mkt',
          plugin: 'demo',
          serverName: 's1',
          validationError: 'bad',
        },
      ]),
    ).toBe('partly-loaded')

    expect(
      classifyPluginLoadStatus('demo@mkt', new Set(), [
        {
          type: 'generic-error',
          source: 'demo@mkt',
          plugin: 'demo',
          error: 'fatal',
        },
      ]),
    ).toBe('load-failed')

    expect(formatSingleInstallActivateSuffix('partly-loaded')).toBe(
      " Part of the plugin didn't load. See /plugin for details.",
    )
    expect(formatSingleInstallActivateSuffix('load-failed')).toBe(
      " The plugin couldn't be loaded — see /plugin for details.",
    )
  })

  test('#89 & #385: non-blocking headless background fetch handle & SessionStart newly installed plugin adoption', async () => {
    let sawAbort = false
    const handle = scheduleHeadlessBackgroundPluginFetch(async signal => {
      await new Promise<void>(resolve => {
        signal.addEventListener(
          'abort',
          () => {
            sawAbort = true
            resolve()
          },
          { once: true },
        )
      })
    })
    expect(handle.started).toBe(true)
    await Promise.resolve()
    abortPendingHeadlessPluginFetches()
    await handle.promise
    expect(sawAbort).toBe(true)

    const adopted = takeNewPluginsSessionStart(
      new Set(['existing@mkt']),
      new Set(['existing@mkt', 'added-by-hook@mkt']),
    )
    expect(adopted).toEqual(['added-by-hook@mkt'])
  })
})
