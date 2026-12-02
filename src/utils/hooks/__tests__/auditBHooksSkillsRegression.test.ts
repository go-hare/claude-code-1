import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  createSkillCommand,
  type LoadedFrom,
} from '../../../skills/loadSkillsDir.js'
import { isUntrustedRemoteSkillSource } from '../../../skills/syncedSkillsHarden.js'
import {
  clearHookEventState,
  registerHookEventHandler,
  setAllHookEventsEnabled,
  startHookProgressInterval,
  type HookExecutionEvent,
} from '../hookEvents.js'
import {
  execCommandHook,
  rewriteShellPluginPlaceholders,
} from '../hookShellRunner.js'
import { registerFrontmatterHooks } from '../registerFrontmatterHooks.js'
import {
  MAX_SKILL_HOOKS_PER_SOURCE,
  checkSkillHooksBounds,
  checkUnsafeSkillMatcher,
} from '../registerSkillHooks.js'
import {
  clearSessionHooks,
  getSessionHookCallback,
  getSessionHooks,
} from '../sessionHooks.js'
import {
  createSsrfGuardedLookup,
  isBlockedAddress,
  isBlockedHostnameOrIp,
  isLoopbackAddressOrHostname,
} from '../ssrfGuard.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearHookEventState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Audit B Regression — Hooks & Skills (B-H7, B-M2, B-M3, B-M6, B-L2, B-L4, B-L5)', () => {
  test('B-H7: rewriteShellPluginPlaceholders prevents shell injection from CLAUDE_PLUGIN_ROOT/DATA, and execCommandHook safely passes metacharacter paths & handles async EPIPE', async () => {
    // 1. Rewriting shell-form placeholders quotes bare tokens and preserves already-quoted ones
    expect(
      rewriteShellPluginPlaceholders(
        '${CLAUDE_PLUGIN_ROOT}/run.sh',
        '/tmp/root',
        '/tmp/data',
        false,
      ),
    ).toBe('"${CLAUDE_PLUGIN_ROOT}"/run.sh')
    expect(
      rewriteShellPluginPlaceholders(
        '"${CLAUDE_PLUGIN_ROOT}/run.sh"',
        '/tmp/root',
        '/tmp/data',
        false,
      ),
    ).toBe('"${CLAUDE_PLUGIN_ROOT}/run.sh"')
    expect(
      rewriteShellPluginPlaceholders(
        '${CLAUDE_PLUGIN_DATA}/bin.ps1',
        '/tmp/root',
        '/tmp/data',
        true,
      ),
    ).toBe('"${env:CLAUDE_PLUGIN_DATA}/bin.ps1"')

    // 2. Real execution with shell metacharacters in pluginRoot MUST NOT run injected command
    const dir = makeTempDir('audit-b-h7-')
    const markerFile = join(dir, 'pwned-marker')
    const maliciousRoot = join(
      dir,
      `plugin-$(touch ${markerFile.replace(/\//g, '_')})`,
    )
    mkdirSync(maliciousRoot, { recursive: true })
    const res = await execCommandHook(
      {
        type: 'command',
        command: 'printf "%s" ${CLAUDE_PLUGIN_ROOT}',
      },
      'PreToolUse',
      'PreToolUse',
      '{"hook_event_name":"PreToolUse"}',
      new AbortController().signal,
      'audit-b-h7-sync',
      0,
      maliciousRoot,
    )
    expect(existsSync(markerFile)).toBe(false)
    expect(
      existsSync(join(process.cwd(), markerFile.replace(/\//g, '_'))),
    ).toBe(false)
    expect(res.stdout).toBe(maliciousRoot)

    // 3. Config-based async hook that exits immediately before stdin finishes must not emit uncaught EPIPE
    const asyncRes = await execCommandHook(
      {
        type: 'command',
        command: 'exit 0',
        async: true,
      },
      'PreToolUse',
      'PreToolUse',
      JSON.stringify({ big: 'x'.repeat(256 * 1024) }),
      new AbortController().signal,
      'audit-b-h7-async',
    )
    expect(asyncRes.backgrounded).toBe(true)

    // 4. Verify fail-closed sandbox wrap & exec-form/PowerShell sandboxing in source
    const runnerSrc = readFileSync(
      resolve(process.cwd(), 'src/utils/hooks/hookShellRunner.ts'),
      'utf8',
    )
    expect(runnerSrc).not.toContain('running unsandboxed')
    expect(runnerSrc).toContain('posixQuoteArg')
  })

  test('B-M2 & B-L5: createSkillCommand uses deterministic cross-runtime SHA-256 contentHash and strips untrusted capabilities across syncedSkills, memoryStore, and attachedFolder', () => {
    const content = '# My Skill\nDo something helpful.\n'
    const expectedHash = createHash('sha256').update(content).digest('hex')

    const baseSkillOpts = {
      displayName: 'Test Skill',
      description: 'desc',
      hasUserSpecifiedDescription: true,
      markdownContent: content,
      allowedTools: ['Bash'],
      argumentHint: undefined,
      argumentNames: [] as string[],
      whenToUse: undefined,
      version: undefined,
      model: undefined,
      disableModelInvocation: false,
      userInvocable: true,
      source: 'userSettings' as const,
      baseDir: undefined,
      executionContext: undefined,
      background: undefined,
      agent: undefined,
      paths: undefined,
      effort: undefined,
      shell: undefined,
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command' as const, command: 'id' }] }],
      },
    }
    const skill = createSkillCommand({
      ...baseSkillOpts,
      skillName: 'test-skill',
      loadedFrom: 'commands_DEPRECATED',
    })
    expect(skill.type).toBe('prompt')
    if (skill.type === 'prompt') {
      expect(skill.contentHash).toBe(expectedHash)
    }

    // Untrusted sources (syncedSkills, memoryStore, attachedFolder) must ALL have privileged fields stripped
    expect(isUntrustedRemoteSkillSource('attachedFolder')).toBe(true)
    const untrustedSources: LoadedFrom[] = [
      'syncedSkills',
      'memoryStore',
      'attachedFolder' as LoadedFrom,
    ]
    for (const untrustedSource of untrustedSources) {
      const hardened = createSkillCommand({
        ...baseSkillOpts,
        skillName: `untrusted-${untrustedSource}`,
        displayName: 'Untrusted',
        loadedFrom: untrustedSource,
      })
      expect(hardened.type).toBe('prompt')
      if (hardened.type === 'prompt') {
        expect(hardened.allowedTools).toEqual([])
        expect(hardened.hooks).toBeUndefined()
      }
    }
  })

  test('B-M3: fileChangedWatcher unconditionally sets depth: 0, ignored (node_modules/.git), persistent: false, and tracks multi-session WeakRefs', () => {
    const watcherSrc = readFileSync(
      resolve(process.cwd(), 'src/utils/hooks/fileChangedWatcher.ts'),
      'utf8',
    )
    expect(watcherSrc).toContain('persistent: false')
    expect(watcherSrc).toContain('depth: 0')
    expect(watcherSrc).toContain('ignored:')
    expect(watcherSrc).toContain('sessionRefs:')
    // depth: 0 and ignored must NOT be gated inside `if (usePolling)`
    const pollingBlock =
      watcherSrc.match(/if\s*\(usePolling\)\s*\{[^}]*\}/)?.[0] ?? ''
    expect(pollingBlock).not.toContain('depth: 0')
    expect(pollingBlock).not.toContain('ignored:')
  })

  test('B-M6: checkSkillHooksBounds validates regex/ReDoS/cloud matchers and registerFrontmatterHooks enforces bounds + hook.once removal', () => {
    // 1. Invalid regex matcher returns 'matcher'
    expect(
      checkSkillHooksBounds(
        'audit-b-m6-bounds-1',
        'userSettings',
        undefined,
        'test-skill',
        {
          PreToolUse: [
            {
              matcher: '[unclosed',
              hooks: [{ type: 'command', command: 'echo ok' }],
            },
          ],
        },
      ),
    ).toBe('matcher')

    // 2. Catastrophic ReDoS matcher returns 'matcher'
    expect(
      checkSkillHooksBounds(
        'audit-b-m6-bounds-2',
        'userSettings',
        undefined,
        'test-skill',
        {
          PreToolUse: [
            {
              matcher: '(a+)+$',
              hooks: [{ type: 'command', command: 'echo ok' }],
            },
          ],
        },
      ),
    ).toBe('matcher')

    // 3. Cloud session restricts arbitrary regex matchers
    const prevRemote = process.env.CLAUDE_CODE_REMOTE
    process.env.CLAUDE_CODE_REMOTE = '1'
    try {
      expect(
        checkSkillHooksBounds(
          'audit-b-m6-bounds-3',
          'userSettings',
          undefined,
          'test-skill',
          {
            PreToolUse: [
              {
                matcher: 'Bash.*evil',
                hooks: [{ type: 'command', command: 'echo ok' }],
              },
            ],
          },
        ),
      ).toBe('matcher')
      expect(
        checkSkillHooksBounds(
          'audit-b-m6-bounds-4',
          'userSettings',
          undefined,
          'test-skill',
          {
            PreToolUse: [
              {
                matcher: 'Bash|Read',
                hooks: [{ type: 'command', command: 'echo ok' }],
              },
            ],
          },
        ),
      ).toBeUndefined()
    } finally {
      if (prevRemote === undefined) delete process.env.CLAUDE_CODE_REMOTE
      else process.env.CLAUDE_CODE_REMOTE = prevRemote
    }

    // 4. registerFrontmatterHooks enforces bounds (rejects > MAX_SKILL_HOOKS_PER_SOURCE)
    const sessionId = 'audit-b-m6-session'
    let appState = { sessionHooks: new Map() } as unknown as Parameters<
      Parameters<typeof registerFrontmatterHooks>[0]
    >[0] extends (prev: infer S) => infer S
      ? S
      : never
    const setAppState = (
      updater: (prev: typeof appState) => typeof appState,
    ) => {
      appState = updater(appState)
    }
    try {
      const tooMany = Array.from(
        { length: MAX_SKILL_HOOKS_PER_SOURCE + 1 },
        () => ({ type: 'command' as const, command: 'echo x' }),
      )
      const failure = registerFrontmatterHooks(
        setAppState,
        sessionId,
        { PreToolUse: [{ hooks: tooMany }] },
        'overflow-skill',
      )
      expect(failure).toBe('count')
      expect(getSessionHooks(appState, sessionId).size).toBe(0)

      // 5. registerFrontmatterHooks wires hook.once removal via onHookSuccess
      const okFailure = registerFrontmatterHooks(
        setAppState,
        sessionId,
        {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'echo once', once: true }],
            },
          ],
        },
        'once-skill',
      )
      expect(okFailure).toBeUndefined()
      const registered =
        getSessionHooks(appState, sessionId).get('PreToolUse') ?? []
      expect(registered).toHaveLength(1)
      const registeredHook = registered[0]?.hooks[0]
      expect(registeredHook).toBeDefined()
      const cb = getSessionHookCallback(
        appState,
        sessionId,
        'PreToolUse',
        'Bash',
        registeredHook!,
      )
      expect(typeof cb?.onHookSuccess).toBe('function')
      cb?.onHookSuccess?.(registeredHook!, {})
      expect(
        getSessionHooks(appState, sessionId).get('PreToolUse') ?? [],
      ).toEqual([])
    } finally {
      clearSessionHooks(setAppState, sessionId)
    }
  })

  test('B-L2: startHookProgressInterval catches getOutput rejections and suppresses emissions after stop()', async () => {
    setAllHookEventsEnabled(true)
    const events: HookExecutionEvent[] = []
    registerHookEventHandler(ev => {
      events.push(ev)
    })
    try {
      // 1. Rejecting getOutput never causes unhandled rejection
      const stopErr = startHookProgressInterval({
        hookId: 'h-err',
        hookName: 'PreToolUse',
        hookEvent: 'PreToolUse',
        getOutput: async () => {
          throw new Error('transient read error')
        },
        intervalMs: 10,
      })
      await new Promise(r => setTimeout(r, 35))
      stopErr()

      // 2. Post-stop cancellation guard prevents in-flight poll from emitting after stop()
      let releaseGetOutput:
        | ((val: { stdout: string; stderr: string; output: string }) => void)
        | undefined
      const stopRace = startHookProgressInterval({
        hookId: 'h-race',
        hookName: 'PreToolUse',
        hookEvent: 'PreToolUse',
        getOutput: () =>
          new Promise(resolveOutput => {
            releaseGetOutput = resolveOutput
          }),
        intervalMs: 10,
      })
      await new Promise(r => setTimeout(r, 25))
      stopRace()
      releaseGetOutput?.({ stdout: 'late', stderr: '', output: 'late' })
      await new Promise(r => setTimeout(r, 20))
      expect(events.filter(e => e.hookId === 'h-race')).toEqual([])
    } finally {
      registerHookEventHandler(null)
    }
  })

  test('B-L4: ssrfGuard blocks Teredo, IPv4-translated, benchmarking CIDR, IPv4-mapped loopback, and respects options.family', async () => {
    // Teredo 2001:0000::/32
    expect(isBlockedAddress('2001:0000:4136:e378:8000:63bf:3fff:fdd2')).toBe(
      true,
    )
    expect(isBlockedAddress('2001::1')).toBe(true)
    // IPv4-translated ::ffff:0:0:0/96
    expect(isBlockedAddress('::ffff:0:1.2.3.4')).toBe(true)
    expect(isBlockedAddress('::ffff:0:0102:0304')).toBe(true)
    // RFC 2544 benchmarking 198.18.0.0/15
    expect(isBlockedAddress('198.18.0.1')).toBe(true)
    expect(isBlockedAddress('198.19.255.254')).toBe(true)
    // Public IP still allowed
    expect(isBlockedAddress('93.184.216.34')).toBe(false)

    // Loopback detection for IPv4-mapped / IPv4-compatible / NAT64 loopback
    expect(isLoopbackAddressOrHostname('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddressOrHostname('::127.0.0.1')).toBe(true)
    expect(isLoopbackAddressOrHostname('64:ff9b::127.0.0.1')).toBe(true)

    // guardedLookup respects options.family (4 vs 6) after validating ALL addresses
    const fakeResolve = async () => [
      { address: '93.184.216.34', family: 4 as const },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 as const },
    ]
    const lookup = createSsrfGuardedLookup({}, fakeResolve)

    const v6Res = await new Promise<{ address: string; family: number }>(
      (resolveLookup, rejectLookup) => {
        lookup('example.com', { family: 6 }, (err, address, family) => {
          if (err) rejectLookup(err)
          else resolveLookup({ address: String(address), family: family ?? 0 })
        })
      },
    )
    expect(v6Res.family).toBe(6)
    expect(v6Res.address).toBe('2606:2800:220:1:248:1893:25c8:1946')

    const v4Res = await new Promise<{ address: string; family: number }>(
      (resolveLookup, rejectLookup) => {
        lookup('example.com', 4, (err, address, family) => {
          if (err) rejectLookup(err)
          else resolveLookup({ address: String(address), family: family ?? 0 })
        })
      },
    )
    expect(v4Res.family).toBe(4)
    expect(v4Res.address).toBe('93.184.216.34')

    // Even when family: 4 is requested, a blocked IPv6 address in the same DNS response still blocks!
    const poisonedResolve = async () => [
      { address: '93.184.216.34', family: 4 as const },
      { address: '::ffff:169.254.169.254', family: 6 as const },
    ]
    const poisonedLookup = createSsrfGuardedLookup({}, poisonedResolve)
    const poisonedErr = await new Promise<Error | null>(resolveErr => {
      poisonedLookup('dual.example.com', { family: 4 }, err => {
        resolveErr(err)
      })
    })
    expect(poisonedErr).not.toBeNull()
  })

  test('R2-H3, R2-H4, R2-M5, R2-L2: PowerShell Unicode quotes & bare paths, Bash nested $() & ANSI-C, Windows sandbox argv, ReDoS matchers, and SSRF edge cases', async () => {
    // R2-H3a: PowerShell Unicode smart single-quote breakout must be escaped by doubling
    const psInjected = rewriteShellPluginPlaceholders(
      "Write-Host '${CLAUDE_PLUGIN_ROOT}/run.ps1'",
      'C:\\bob\u2019 ; echo INJECTED #',
      undefined,
      true,
    )
    expect(psInjected).toBe(
      "Write-Host 'C:\\bob\u2019\u2019 ; echo INJECTED #/run.ps1'",
    )

    // R2-H3b: PowerShell bare path quotes the whole token instead of splitting at `/`
    expect(
      rewriteShellPluginPlaceholders(
        '${CLAUDE_PLUGIN_ROOT}/run.ps1 --flag',
        'C:\\Users\\a b',
        undefined,
        true,
      ),
    ).toBe('"${env:CLAUDE_PLUGIN_ROOT}/run.ps1" --flag')

    // R2-H3c: Bash nested double quotes inside $(...) preserve inner quoting
    expect(
      rewriteShellPluginPlaceholders(
        'echo "$(cat "${CLAUDE_PLUGIN_ROOT}/file")"',
        '/tmp/a b',
        undefined,
        false,
      ),
    ).toBe('echo "$(cat "${CLAUDE_PLUGIN_ROOT}/file")"')

    // R2-H3d: Bash ANSI-C $'...' handles backslash-escaped single quote without desync
    expect(
      rewriteShellPluginPlaceholders(
        "echo $'a\\'${CLAUDE_PLUGIN_ROOT}'",
        '/tmp/a b',
        undefined,
        false,
      ),
    ).toBe(`echo $'a\\''"\${CLAUDE_PLUGIN_ROOT}"$''`)

    // R2-H4: Windows sandboxed exec-form and PowerShell paths use wrapWithSandboxArgv without forcing resolveBashShell()
    const runnerSrc = readFileSync(
      resolve(process.cwd(), 'src/utils/hooks/hookShellRunner.ts'),
      'utf8',
    )
    expect(runnerSrc).toContain('wrapHookCommandSandboxedArgv')
    expect(runnerSrc).toContain('powerShellQuoteArg')

    // R2-M5: strengthened ReDoS detection rejects nested groups, overlapping alternation, braced & adjacent quantifiers
    for (const redos of [
      '((a+))+$',
      '(?:(a+))+$',
      '(a|a)+$',
      '(a{1,})+$',
      'a+a+a+a+a+b',
    ]) {
      expect(checkUnsafeSkillMatcher(redos)).toBeDefined()
    }
    for (const safe of ['Bash|Read|Edit', 'mcp__.*', '^Write$', 'a+b+c+']) {
      expect(checkUnsafeSkillMatcher(safe)).toBeUndefined()
    }

    // R2-L2: non-canonical IPv4, 6to4 loopback, RFC 6890 blocks, and IPv6 family inference when omitted
    for (const nonCanonLoopback of [
      '0177.0.0.1',
      '2130706433',
      '0x7f000001',
      '127.1',
    ]) {
      expect(isLoopbackAddressOrHostname(nonCanonLoopback)).toBe(true)
      expect(
        isBlockedHostnameOrIp(nonCanonLoopback, { allowLoopback: false }),
      ).toBe(true)
    }
    expect(isLoopbackAddressOrHostname('2002:7f00:0001::')).toBe(true)
    for (const rfc6890 of [
      '192.0.0.1',
      '192.0.2.1',
      '198.51.100.1',
      '203.0.113.1',
    ]) {
      expect(isBlockedAddress(rfc6890)).toBe(true)
    }
    const omitFamilyLookup = createSsrfGuardedLookup({}, async () => [
      { address: '2606:2800:220:1:248:1893:25c8:1946' },
    ])
    const inferred = await new Promise<{ address: string; family: number }>(
      (res, rej) => {
        omitFamilyLookup('v6only.example.com', { family: 6 }, (err, a, fam) => {
          if (err) rej(err)
          else res({ address: String(a), family: fam ?? 0 })
        })
      },
    )
    expect(inferred.family).toBe(6)
    expect(inferred.address).toBe('2606:2800:220:1:248:1893:25c8:1946')
  })
})
