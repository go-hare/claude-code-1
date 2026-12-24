import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  buildPurgePlanForProject,
  isExactOrSubpathOf,
  readSessionCwdFromTranscript,
} from '../../../cli/handlers/purgeProject.js'
import {
  checkFindPruneWithDelete,
  FIND_PRUNE_DELETE_REFUSAL_MESSAGE,
} from '../../../tools/BashTool/bashPermissions/dangerousCommandChecks.js'
import { checkSandboxFilesystemAskPaths } from '../../../tools/BashTool/bashPermissions/securityGates.js'
import {
  writeAndVerifyTempFileSync,
  writeFileSyncAndFlush_DEPRECATED,
} from '../../file.js'
import {
  clearRepoVisibilityCache,
  getRepoVisibilityCacheStats,
  getTrackedBranches,
  MAX_ORIGIN_SNAPSHOT_CACHE_ENTRIES,
  MAX_TRACKED_BRANCHES_PER_REPO,
  recordTrackedBranch,
  seedRepoOriginCache,
} from '../../permissions/autoModeRepoVisibility.js'
import {
  collectSecurityHookScriptPaths,
  extractFileEditTargetPath,
  extractHookExecutedScriptPaths,
  isPathReferencedBySecurityHook,
  isRecursiveDeleteToolCall,
} from '../../permissions/hookScriptPaths.js'
import {
  isWindowsDrivePathWithoutParamName,
  parseMcpParamRuleContent,
} from '../../permissions/permissionRuleParser.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import {
  getAskRuleForTool,
  getDenyRuleForTool,
  matchMcpParamRuleValue,
  toolMatchesMcpParamRule,
} from '../../permissions/ruleMatching.js'
import {
  normalizeClassifierStopReason,
  parseSeverityFromResponse,
} from '../../permissions/yoloClassifier.js'
import {
  extractDangerousManagedSettings,
  GATEWAY_AUTO_ALLOW_SANDBOX_APPROVAL_REASON,
  requiresGatewaySandboxAutoAllowApproval,
} from '../../settings/dangerousManagedSettings.js'
import { validatePermissionRule } from '../../settings/permissionValidation.js'
import { applyUserSecurityPrecedenceOverProject } from '../../settings/settings.js'
import { SettingsSchema } from '../../settings/types.js'
import { validateSandboxSettingValues } from '../../settings/validation.js'
import {
  createRmGuardStandInDir,
  loadRmStandInTemplate,
  parseRmGuardWordsFile,
  probeRmGuardStandIn,
  renderRmStandInScript,
  RM_STAND_IN_EMBEDDED_TEMPLATE,
  shellQuoteSingleForRmGuard,
} from '../../shell/rmGuard.js'
import {
  matchSandboxFilesystemAskPath,
  resolveEffectiveSandboxBwrapPath,
  resolveEffectiveSandboxSocatPath,
  resolvePinnedSystemSandboxBinary,
  resolveSandboxFilesystemPath,
} from '../adapter/pathPolicy.js'
import {
  applyLinuxPinnedSandboxBwrapPath,
  applyMacOsSeatbeltAllowLocalPorts,
  applyMacOsSeatbeltAllowNewRepositories,
} from '../adapter/wrapCommands.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  clearRepoVisibilityCache()
})

describe('2.1.346–2.1.357 Wave A2: Sandbox Configuration & Security Upgrades', () => {
  test('schema & validation accept filesystem.ask, network.allowLocalPorts, allowNewRepositories, bwrapPath, socatPath', () => {
    const parsed = SettingsSchema().safeParse({
      sandbox: {
        enabled: true,
        allowNewRepositories: true,
        bwrapPath: '/usr/bin/bwrap',
        socatPath: '/usr/bin/socat',
        network: {
          allowLocalPorts: [3000, 8080, 65535],
        },
        filesystem: {
          ask: ['/etc/hosts', '~/secrets/'],
          allowRead: ['/tmp/dir with trailing space '],
          allowWrite: ['/tmp/out '],
        },
      },
    })
    expect(parsed.success).toBe(true)

    // Reject invalid port numbers
    const badPort = SettingsSchema().safeParse({
      sandbox: {
        network: { allowLocalPorts: [0] },
      },
    })
    expect(badPort.success).toBe(false)

    const badPortHigh = SettingsSchema().safeParse({
      sandbox: {
        network: { allowLocalPorts: [70000] },
      },
    })
    expect(badPortHigh.success).toBe(false)

    // Value validation helper
    const errors = validateSandboxSettingValues(
      {
        sandbox: {
          allowNewRepositories: 'yes',
          bwrapPath: '',
          socatPath: '   ',
          network: { allowLocalPorts: [3000, 99999] },
          filesystem: { ask: [123] },
        },
      },
      'settings.json',
    )
    expect(errors.length).toBeGreaterThanOrEqual(5)
  })

  test('sandbox.filesystem.ask matches paths and prevents sandbox auto-allow', () => {
    const matched = matchSandboxFilesystemAskPath('/project/secrets/api.key', [
      '/project/secrets',
    ])
    expect(matched).toBe('/project/secrets')

    const unmatched = matchSandboxFilesystemAskPath(
      '/project/secrets-other/api.key',
      ['/project/secrets'],
    )
    expect(unmatched).toBeNull()

    const decision = checkSandboxFilesystemAskPaths(
      { command: 'cat /project/secrets/api.key' },
      '/project',
      ['/project/secrets'],
    )
    expect(decision).not.toBeNull()
    expect(decision?.behavior).toBe('ask')
    if (decision?.behavior === 'ask') {
      expect(decision.message).toContain('sandbox.filesystem.ask')
      expect(decision.message).toContain('/project/secrets')
    }

    const safeDecision = checkSandboxFilesystemAskPaths(
      { command: 'cat /project/README.md' },
      '/project',
      ['/project/secrets'],
    )
    expect(safeDecision).toBeNull()
  })

  test('sandbox.network.allowLocalPorts injects macOS Seatbelt localhost port rules', () => {
    const sampleWrapped =
      "sandbox-exec -p '(version 1)\n(deny default)\n(deny network*)\n(allow network-outbound (remote unix-socket))\n' /bin/sh -c 'curl http://127.0.0.1:8080'"
    const updated = applyMacOsSeatbeltAllowLocalPorts(
      sampleWrapped,
      [8080, 3000, 8080],
    )
    expect(updated).toContain(
      '(allow network-outbound (remote ip "localhost:8080"))',
    )
    expect(updated).toContain(
      '(allow network-outbound (remote ip "localhost:3000"))',
    )
    // Deduplicated
    const count8080 = updated.split('"localhost:8080"').length - 1
    expect(count8080).toBe(1)
    // Empty ports is a no-op
    expect(applyMacOsSeatbeltAllowLocalPorts(sampleWrapped, [])).toBe(
      sampleWrapped,
    )
  })

  test('sandbox.allowNewRepositories relaxes macOS Seatbelt wildcard .git deny while preserving cwd .git protection', () => {
    const wrapped = [
      "sandbox-exec -p '(version 1)",
      '(deny file-write* (literal "/project/.git/config"))',
      '(deny file-write* (subpath "/project/.git/hooks"))',
      '(deny file-write* (regex #"^/project/.*/\\.git/config$"))',
      '(deny file-write* (regex #"^/project/.*/\\.git/hooks(/|$)"))',
      "' /bin/sh -c 'git clone ...'",
    ].join('\n')

    const disabled = applyMacOsSeatbeltAllowNewRepositories(wrapped, false)
    expect(disabled).toBe(wrapped)

    const enabled = applyMacOsSeatbeltAllowNewRepositories(wrapped, true)
    // Primary repo protections stay intact
    expect(enabled).toContain('(literal "/project/.git/config")')
    expect(enabled).toContain('(subpath "/project/.git/hooks")')
    // Wildcard nested-repo denies are relaxed so cloning new repos succeeds
    expect(enabled).not.toContain('regex #"^/project/.*/\\.git/config$"')
    expect(enabled).not.toContain('regex #"^/project/.*/\\.git/hooks(/|$)"')
  })

  test('sandbox.bwrapPath & socatPath: Linux resolver ignores untrusted PATH and honors managed override', () => {
    const dir = makeTempDir('claude-bwrap-pin-')
    const trustedDir = join(dir, 'usr-bin')
    const evilPathDir = join(dir, 'evil-bin')
    mkdirSync(trustedDir, { recursive: true })
    mkdirSync(evilPathDir, { recursive: true })

    const trustedBwrap = join(trustedDir, 'bwrap')
    const evilBwrap = join(evilPathDir, 'bwrap')
    const managedBwrap = join(dir, 'managed-bwrap')
    writeFileSync(trustedBwrap, '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(evilBwrap, '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(managedBwrap, '#!/bin/sh\n', { mode: 0o755 })

    // Pinned resolver only scans trusted system dirs, never untrusted PATH
    const pinned = resolvePinnedSystemSandboxBinary('bwrap', {
      systemDirs: [trustedDir],
    })
    expect(pinned).toBe(trustedBwrap)
    expect(pinned).not.toBe(evilBwrap)

    // Without managed override, falls back to system-pinned binary
    expect(
      resolveEffectiveSandboxBwrapPath({
        systemDirs: [trustedDir],
      }),
    ).toBe(trustedBwrap)

    // With managed override, honors managed path
    expect(
      resolvePinnedSystemSandboxBinary('bwrap', {
        managedOverride: managedBwrap,
        systemDirs: [trustedDir],
      }),
    ).toBe(managedBwrap)

    // Socat managed override works identically
    expect(
      resolvePinnedSystemSandboxBinary('socat', {
        managedOverride: '/opt/managed/socat',
        systemDirs: [trustedDir],
      }),
    ).toBe('/opt/managed/socat')
    expect(
      resolveEffectiveSandboxSocatPath({
        systemDirs: [trustedDir],
      }),
    ).toBeUndefined()

    // Command rewriting replaces bare `bwrap` with pinned path
    const rewritten = applyLinuxPinnedSandboxBwrapPath(
      "bwrap --unshare-pid -- /bin/sh -c 'echo hi'",
      trustedBwrap,
    )
    expect(rewritten).toContain(trustedBwrap)
    expect(rewritten.startsWith('bwrap ')).toBe(false)
  })

  test('2.1.349 trailing spaces in sandbox.filesystem.allowRead/allowWrite are preserved', () => {
    const resolvedAbsolute = resolveSandboxFilesystemPath(
      '/tmp/project-dir ',
      'userSettings',
    )
    expect(resolvedAbsolute).toBe('/tmp/project-dir ')

    const resolvedDoubleSlash = resolveSandboxFilesystemPath(
      '//tmp/trailing-two  ',
      'projectSettings',
    )
    expect(resolvedDoubleSlash).toBe('/tmp/trailing-two  ')

    const resolvedRelative = resolveSandboxFilesystemPath(
      './subdir with trailing ',
      'projectSettings',
    )
    expect(resolvedRelative.endsWith('/subdir with trailing ')).toBe(true)
  })

  test('2.1.353 gateway managed-settings approval prompt for sandbox.autoAllowBashIfSandboxed', () => {
    expect(
      requiresGatewaySandboxAutoAllowApproval({
        sandbox: { autoAllowBashIfSandboxed: true },
      }),
    ).toBe(true)
    expect(
      requiresGatewaySandboxAutoAllowApproval({
        sandbox: { autoAllowBashIfSandboxed: false },
      }),
    ).toBe(false)
    expect(GATEWAY_AUTO_ALLOW_SANDBOX_APPROVAL_REASON).toContain(
      'sandbox.autoAllowBashIfSandboxed',
    )

    const summary = extractDangerousManagedSettings({
      sandbox: {
        autoAllowBashIfSandboxed: true,
        allowNewRepositories: true,
        network: { allowLocalPorts: [8080] },
      },
    })
    expect(summary.sandboxSettings).toContain(
      'sandbox.autoAllowBashIfSandboxed',
    )
    expect(summary.sandboxSettings).toContain('sandbox.allowNewRepositories')
    expect(summary.sandboxSettings).toContain('sandbox.network.allowLocalPorts')
    expect(
      summary.sandboxProjections['sandbox.autoAllowBashIfSandboxed']?.value,
    ).toBe(true)
    expect(summary.approvalReasons).toContain(
      GATEWAY_AUTO_ALLOW_SANDBOX_APPROVAL_REASON,
    )
  })
})

describe('2.1.352 (#73): MCP Tool Per-Parameter deny & ask Rules', () => {
  test('parses single named parameter with glob wildcard and matches deny/ask rules', () => {
    const parsed = parseMcpParamRuleContent('repo:acme*')
    expect(parsed).toEqual({ paramName: 'repo', valuePattern: 'acme*' })

    expect(matchMcpParamRuleValue('acme-web', 'acme*')).toBe(true)
    expect(matchMcpParamRuleValue('other-web', 'acme*')).toBe(false)
    expect(matchMcpParamRuleValue('foo/bar/baz', 'foo/*/baz')).toBe(true)
    expect(matchMcpParamRuleValue(42, '4*')).toBe(true)

    const fakePrTool = {
      name: 'mcp__github__create_pull_request',
    } as Parameters<typeof getDenyRuleForTool>[1]
    const fakeSlackTool = {
      name: 'mcp__slack__post_message',
    } as Parameters<typeof getAskRuleForTool>[1]

    const denyRule = {
      source: 'userSettings' as const,
      ruleBehavior: 'deny' as const,
      ruleValue: {
        toolName: 'mcp__github__create_pull_request',
        ruleContent: 'repo:acme*',
      },
    }
    expect(
      toolMatchesMcpParamRule(fakePrTool, denyRule, {
        repo: 'acme-service',
        title: 'fix',
      }),
    ).toBe(true)
    expect(
      toolMatchesMcpParamRule(fakePrTool, denyRule, {
        repo: 'beta-service',
        title: 'fix',
      }),
    ).toBe(false)
    // Allow rules never match per-param syntax
    expect(
      toolMatchesMcpParamRule(
        fakePrTool,
        { ...denyRule, ruleBehavior: 'allow' },
        { repo: 'acme-service' },
      ),
    ).toBe(false)

    // End-to-end getDenyRuleForTool & getAskRuleForTool
    const baseCtx = getEmptyToolPermissionContext()
    const ctxWithRules = {
      ...baseCtx,
      alwaysDenyRules: {
        userSettings: ['mcp__github__create_pull_request(repo:acme*)'],
      },
      alwaysAskRules: {
        userSettings: ['mcp__slack__post_message(channel:#prod*)'],
      },
    }

    expect(
      getDenyRuleForTool(ctxWithRules, fakePrTool, undefined, {
        repo: 'acme-core',
      }),
    ).not.toBeNull()
    expect(
      getDenyRuleForTool(ctxWithRules, fakePrTool, undefined, {
        repo: 'personal-repo',
      }),
    ).toBeNull()

    expect(
      getAskRuleForTool(ctxWithRules, fakeSlackTool, undefined, {
        channel: '#prod-alerts',
      }),
    ).not.toBeNull()
    expect(
      getAskRuleForTool(ctxWithRules, fakeSlackTool, undefined, {
        channel: '#dev-chat',
      }),
    ).toBeNull()
  })

  test('validates MCP param rules: accepts deny/ask, rejects allow, warns on Windows C:/ without param name (#73)', () => {
    const okDeny = validatePermissionRule(
      'mcp__github__create_pull_request(repo:acme*)',
      'deny',
    )
    expect(okDeny.valid).toBe(true)
    expect(okDeny.warning).toBeUndefined()

    const okAsk = validatePermissionRule(
      'mcp__github__create_pull_request(repo:acme*)',
      'ask',
    )
    expect(okAsk.valid).toBe(true)

    // Allow behavior must reject MCP parameter rules
    const badAllow = validatePermissionRule(
      'mcp__github__create_pull_request(repo:acme*)',
      'allow',
    )
    expect(badAllow.valid).toBe(false)

    // #73 Windows C:/ path without parameter name produces warning
    expect(isWindowsDrivePathWithoutParamName('C:/Users/alice/secret')).toBe(
      true,
    )
    expect(
      isWindowsDrivePathWithoutParamName('path:C:/Users/alice/secret'),
    ).toBe(false)

    const winWarn = validatePermissionRule(
      'mcp__fs__read_file(C:/Users/alice/*)',
      'deny',
    )
    expect(winWarn.valid).toBe(true)
    expect(winWarn.warning).toContain('as a parameter name, not a drive')
    expect(winWarn.warning).toContain('(path:C:/Users/alice/*)')

    const winExplicitParam = validatePermissionRule(
      'mcp__fs__read_file(path:C:/Users/alice/*)',
      'deny',
    )
    expect(winExplicitParam.valid).toBe(true)
    expect(winExplicitParam.warning).toBeUndefined()
  })
})

describe('2.1.346 / 2.1.352 / 2.1.353: Settings Precedence & Auto Mode Security', () => {
  test('2.1.353 user disableAllHooks, disableSkillShellExecution, skipWebFetchPreflight:false override project settings', () => {
    const projectSettings = {
      disableAllHooks: false,
      disableSkillShellExecution: false,
      skipWebFetchPreflight: true,
      model: 'claude-sonnet-4-6',
    }
    const userSettings = {
      disableAllHooks: true,
      disableSkillShellExecution: true,
      skipWebFetchPreflight: false,
    }
    const filtered = applyUserSecurityPrecedenceOverProject(
      projectSettings,
      userSettings,
    )
    expect(filtered.disableAllHooks).toBeUndefined()
    expect(filtered.disableSkillShellExecution).toBeUndefined()
    expect(filtered.skipWebFetchPreflight).toBeUndefined()
    // Unrelated project keys remain intact
    expect(filtered.model).toBe('claude-sonnet-4-6')

    // When user sets non-protective values, project settings are NOT stripped
    const nonProtective = applyUserSecurityPrecedenceOverProject(
      projectSettings,
      {
        disableAllHooks: false,
        disableSkillShellExecution: false,
        skipWebFetchPreflight: true,
      },
    )
    expect(nonProtective.disableAllHooks).toBe(false)
    expect(nonProtective.disableSkillShellExecution).toBe(false)
    expect(nonProtective.skipWebFetchPreflight).toBe(true)
  })

  test('2.1.346 (+ 2.1.348 fix): detects edits to PreToolUse/PermissionRequest hook scripts without flagging package.json', () => {
    const projectDir = makeTempDir('claude-hook-scripts-')
    const guardScript = join(projectDir, 'scripts', 'guard.sh')
    const permScript = join(projectDir, 'scripts', 'approve.py')
    const pkgJson = join(projectDir, 'package.json')
    mkdirSync(join(projectDir, 'scripts'), { recursive: true })
    writeFileSync(guardScript, '#!/bin/sh\nexit 0\n')
    writeFileSync(permScript, 'print("ok")\n')
    writeFileSync(pkgJson, '{"name":"demo"}\n')

    const extracted = extractHookExecutedScriptPaths(
      'bash ./scripts/guard.sh --config package.json',
      projectDir,
    )
    expect(extracted).toContain(guardScript)
    expect(extracted).not.toContain(pkgJson)

    const settings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command' as const,
                command: 'bash ./scripts/guard.sh --config package.json',
              },
            ],
          },
        ],
        PermissionRequest: [
          {
            hooks: [
              {
                type: 'command' as const,
                command: 'python3 ./scripts/approve.py',
              },
            ],
          },
        ],
      },
    }

    const scripts = collectSecurityHookScriptPaths({
      settings,
      cwd: projectDir,
    })
    expect(scripts.size).toBeGreaterThanOrEqual(2)

    expect(
      isPathReferencedBySecurityHook(guardScript, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(true)
    expect(
      isPathReferencedBySecurityHook(permScript, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(true)
    expect(
      isPathReferencedBySecurityHook(pkgJson, {
        settings,
        cwd: projectDir,
      }),
    ).toBe(false)

    expect(extractFileEditTargetPath('Edit', { file_path: guardScript })).toBe(
      guardScript,
    )
    expect(extractFileEditTargetPath('Bash', { command: 'echo hi' })).toBeNull()
  })

  test('2.1.352: detects recursive delete tool calls for auto-mode classifier override of ask rules', () => {
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'rm -rf ./dist' }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'rm --recursive /tmp/foo' }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', {
        command: 'find . -name "*.tmp" -delete',
      }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('PowerShell', {
        command: 'Remove-Item -Path ./build -Recurse -Force',
      }),
    ).toBe(true)
    expect(
      isRecursiveDeleteToolCall('Bash', { command: 'rm ./single-file.txt' }),
    ).toBe(false)
    expect(isRecursiveDeleteToolCall('Read', { file_path: '/tmp/foo' })).toBe(
      false,
    )
  })
})

describe('2.1.353 (#161) & 2.1.347/348: Bash find -prune -delete & rm-stand-in Guard', () => {
  test('#161 refuses find commands combining both -prune and -delete', () => {
    const refused = checkFindPruneWithDelete(
      'find . -path ./node_modules -prune -o -name "*.log" -delete',
    )
    expect(refused).not.toBeNull()
    expect(refused?.behavior).toBe('deny')
    if (refused?.behavior === 'deny') {
      expect(refused.message).toBe(FIND_PRUNE_DELETE_REFUSAL_MESSAGE)
    }

    // Also catches wrapped / compound / bash -c invocations
    expect(
      checkFindPruneWithDelete(
        'echo start && /usr/bin/find /tmp/x -name .git -prune -o -delete',
      )?.behavior,
    ).toBe('deny')
    expect(
      checkFindPruneWithDelete(
        'bash -c "find . -path ./vendor -prune -o -delete"',
      )?.behavior,
    ).toBe('deny')

    // Safe alternatives are NOT refused
    expect(
      checkFindPruneWithDelete(
        'find . -path ./node_modules -prune -o -name "*.log" -exec rm {} +',
      ),
    ).toBeNull()
    expect(checkFindPruneWithDelete('find . -name "*.tmp" -delete')).toBeNull()
    expect(
      checkFindPruneWithDelete('find . -path ./node_modules -prune -o -print'),
    ).toBeNull()
  })

  test('2.1.347/348 rm-stand-in.sh sync, rendering, and real /bin/sh refusal of dangerous rm targets', async () => {
    const loaded = loadRmStandInTemplate()
    expect(loaded).toBe(RM_STAND_IN_EMBEDDED_TEMPLATE)
    expect(loaded).toContain('__RM_GUARD_WORDS__')
    expect(loaded).toContain('Only this rm was refused')

    // Quoting handles spaces, single quotes, and $ safely
    expect(shellQuoteSingleForRmGuard("/tmp/it's $100")).toBe(
      "'/tmp/it'\\''s $100'",
    )
    const renderedWithDollar = renderRmStandInScript({
      wordsPath: '/tmp/w$&1',
      outcome: 'refused',
      refuse: true,
      keepPaths: ['/tmp/keep$&dir'],
      ownDir: '/tmp/own$&dir',
    })
    expect(renderedWithDollar).toContain("'/tmp/w$&1'")
    expect(renderedWithDollar).toContain("'/tmp/keep$&dir'")

    if (process.platform === 'win32') return

    const workDir = makeTempDir('claude-rmguard-test-')
    const protectedProject = join(workDir, 'keep-project')
    const safeFile = join(workDir, 'scratch', 'deleteme.txt')
    mkdirSync(protectedProject, { recursive: true })
    mkdirSync(join(workDir, 'scratch'), { recursive: true })
    writeFileSync(safeFile, 'ok')

    // Note: in `refused` mode with non-empty keepPaths, official rm-stand-in.sh
    // sends `kill -s KILL 0` to stop the whole command's process group, so run
    // each refusal test in its own detached/isolated child process group via
    // `setsid`/Python or use `outcome: 'refused_local'` for non-pgrp-killing checks.
    const handle = await createRmGuardStandInDir({
      baseDir: workDir,
      keepPaths: [protectedProject],
      outcome: 'refused_local',
      refuse: true,
    })
    try {
      expect(probeRmGuardStandIn(handle.scriptPath)).toBe(true)

      // 1) Refuses `rm -rf /`
      const rootRes = spawnSync(handle.scriptPath, ['-rf', '/'], {
        encoding: 'utf8',
      })
      expect(rootRes.status).toBe(1)
      expect(rootRes.stderr).toContain('Only this rm was refused')

      // 2) Refuses deleting the protected keep path
      const keepRes = spawnSync(handle.scriptPath, ['-rf', protectedProject], {
        encoding: 'utf8',
      })
      expect(keepRes.status).toBe(1)
      expect(existsSync(protectedProject)).toBe(true)

      // 3) Allows deleting a safe scratch file
      const safeRes = spawnSync(handle.scriptPath, ['-f', safeFile], {
        encoding: 'utf8',
      })
      expect(safeRes.status).toBe(0)
      expect(existsSync(safeFile)).toBe(false)

      // Words file recorded first_rm_seen and refusal events
      const words = parseRmGuardWordsFile(
        readFileSync(handle.wordsPath, 'utf8'),
      )
      expect(words.firstRmSeen).toBe(true)
      expect(words.events.length).toBeGreaterThanOrEqual(2)
    } finally {
      await handle.cleanup()
    }
  })
})

describe('2.1.354 Bug Fixes (#74, #77, #31, #165)', () => {
  test('#74 auto-mode classifier normalizes uppercase END_TURN and STOP_SEQUENCE stop_reason', () => {
    expect(normalizeClassifierStopReason('END_TURN')).toBe('end_turn')
    expect(normalizeClassifierStopReason('STOP_SEQUENCE')).toBe('stop_sequence')
    expect(normalizeClassifierStopReason('REFUSAL')).toBe('refusal')
    expect(normalizeClassifierStopReason(null)).toBeUndefined()

    const upperEndTurn = parseSeverityFromResponse({
      stop_reason: 'END_TURN' as 'end_turn',
      content: [
        {
          type: 'text',
          text: '<severity>2</severity><reason>safe</reason>',
          citations: null,
        },
      ],
    })
    expect(upperEndTurn).toBe(2)

    const upperStopSeq = parseSeverityFromResponse({
      stop_reason: 'STOP_SEQUENCE' as 'stop_sequence',
      content: [
        {
          type: 'text',
          text: '<severity>4</severity>',
          citations: null,
        },
      ],
    })
    expect(upperStopSeq).toBe(4)

    const maxTokens = parseSeverityFromResponse({
      stop_reason: 'MAX_TOKENS' as 'max_tokens',
      content: [
        {
          type: 'text',
          text: '<severity>1</severity>',
          citations: null,
        },
      ],
    })
    expect(maxTokens).toBeNull()
  })

  test('#77 auto-mode repo visibility and tracked branch caches stay bounded & deduplicated', () => {
    clearRepoVisibilityCache()
    const repoCwd = '/tmp/many-branches-repo'

    // Record 200 distinct branches + duplicates in one repo
    for (let i = 0; i < 200; i++) {
      recordTrackedBranch(repoCwd, `feature/branch-${i}`)
      recordTrackedBranch(`${repoCwd}/`, `feature/branch-${i}`)
    }
    const branches = getTrackedBranches(repoCwd)
    expect(branches.length).toBe(MAX_TRACKED_BRANCHES_PER_REPO)
    // Latest branch retained, oldest evicted
    expect(branches).toContain('feature/branch-199')
    expect(branches).not.toContain('feature/branch-0')

    // Seed more repos than MAX_ORIGIN_SNAPSHOT_CACHE_ENTRIES
    for (let i = 0; i < MAX_ORIGIN_SNAPSHOT_CACHE_ENTRIES + 40; i++) {
      seedRepoOriginCache(`/tmp/repo-${i}`, {
        branch: `main-${i}`,
        host: 'github.com',
        slug: `acme/repo-${i}`,
        visibility: 'private',
      })
    }
    const stats = getRepoVisibilityCacheStats()
    expect(stats.originSnapshotEntries).toBeLessThanOrEqual(
      MAX_ORIGIN_SNAPSHOT_CACHE_ENTRIES,
    )
    expect(stats.trackedRepoEntries).toBeLessThanOrEqual(
      MAX_ORIGIN_SNAPSHOT_CACHE_ENTRIES,
    )
  })

  test('#31 sshfs atomic save preserves original file and cleans temp file on write/fsync/close/truncation failures', () => {
    const dir = makeTempDir('claude-sshfs-save-')
    const targetFile = join(dir, 'settings.json')
    const originalContent = '{"important":"must-not-be-emptied"}\n'
    writeFileSync(targetFile, originalContent, 'utf8')

    // 1) Normal atomic write succeeds and updates content
    writeFileSyncAndFlush_DEPRECATED(targetFile, '{"updated":true}\n', {
      encoding: 'utf8',
    })
    expect(readFileSync(targetFile, 'utf8')).toBe('{"updated":true}\n')

    // Restore original for failure tests
    writeFileSync(targetFile, originalContent, 'utf8')

    // 2) Simulated sshfs ENOSPC on fsync fails cleanly
    const tempA = join(dir, 'tmp-enospc')
    expect(() =>
      writeAndVerifyTempFileSync(tempA, '{"new":1}\n', 'utf8', 0o600, {
        fsyncSync: () => {
          const err = new Error(
            'no space left on device',
          ) as NodeJS.ErrnoException
          err.code = 'ENOSPC'
          throw err
        },
      }),
    ).toThrow(/no space left/)

    // 3) Simulated sshfs silent truncation after close() fails cleanly with EIO
    const tempB = join(dir, 'tmp-truncated')
    expect(() =>
      writeAndVerifyTempFileSync(tempB, '{"new":2}\n', 'utf8', 0o600, {
        statSync: () => ({ size: 0 }),
      }),
    ).toThrow(/size mismatch after close/)

    // 4) Simulated sshfs EIO on close() fails cleanly
    const tempC = join(dir, 'tmp-close-eio')
    expect(() =>
      writeAndVerifyTempFileSync(tempC, '{"new":3}\n', 'utf8', 0o600, {
        closeSync: () => {
          const err = new Error(
            'remote close I/O error',
          ) as NodeJS.ErrnoException
          err.code = 'EIO'
          throw err
        },
      }),
    ).toThrow(/remote close/)

    // Original destination file is completely untouched
    expect(readFileSync(targetFile, 'utf8')).toBe(originalContent)
  })

  test('#165 purgeProject isolates slug-colliding projects, preserves shared memory, and descends into subfolders only', async () => {
    // Pure exact/subpath boundary check
    expect(isExactOrSubpathOf('/work/my-app', '/work/my-app')).toBe(true)
    expect(
      isExactOrSubpathOf('/work/my-app/packages/web', '/work/my-app'),
    ).toBe(true)
    expect(isExactOrSubpathOf('/work/my-app-v2', '/work/my-app')).toBe(false)
    expect(isExactOrSubpathOf('/work/my_app', '/work/my-app')).toBe(false)

    // Full filesystem simulation of slug collision (`my-app` vs `my_app`) + subfolder (`my-app/sub`) + prefix sibling (`my-app-v2`)
    const fakeConfigDir = makeTempDir('claude-purge-cfg-')
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = fakeConfigDir
    try {
      const workRoot = makeTempDir('claude-purge-work-')
      const myAppDir = join(workRoot, 'my-app')
      const myAppSubDir = join(workRoot, 'my-app', 'packages', 'web')
      const myUnderscoreAppDir = join(workRoot, 'my_app')
      const myAppV2Dir = join(workRoot, 'my-app-v2')
      mkdirSync(myAppSubDir, { recursive: true })
      mkdirSync(myUnderscoreAppDir, { recursive: true })
      mkdirSync(myAppV2Dir, { recursive: true })

      // Both my-app and my_app map to the same sanitized project directory
      const { getProjectDir } = await import('../../sessionPaths.js')
      const sharedProjDir = getProjectDir(myAppDir)
      expect(getProjectDir(myUnderscoreAppDir)).toBe(sharedProjDir)
      const subProjDir = getProjectDir(myAppSubDir)
      const siblingProjDir = getProjectDir(myAppV2Dir)
      mkdirSync(join(sharedProjDir, 'memory'), { recursive: true })
      mkdirSync(subProjDir, { recursive: true })
      mkdirSync(siblingProjDir, { recursive: true })

      const appSession = join(sharedProjDir, 'sess-myapp.jsonl')
      const otherSession = join(sharedProjDir, 'sess-myunderscore.jsonl')
      const sharedMem = join(sharedProjDir, 'memory', 'MEMORY.md')
      const subSession = join(subProjDir, 'sess-sub.jsonl')
      const siblingSession = join(siblingProjDir, 'sess-v2.jsonl')

      writeFileSync(
        appSession,
        `${JSON.stringify({ type: 'user', cwd: myAppDir })}\n`,
      )
      writeFileSync(
        otherSession,
        `${JSON.stringify({ type: 'user', cwd: myUnderscoreAppDir })}\n`,
      )
      writeFileSync(sharedMem, '# shared memory\n')
      writeFileSync(
        subSession,
        `${JSON.stringify({ type: 'user', cwd: myAppSubDir })}\n`,
      )
      writeFileSync(
        siblingSession,
        `${JSON.stringify({ type: 'user', cwd: myAppV2Dir })}\n`,
      )

      expect(await readSessionCwdFromTranscript(appSession)).toBe(myAppDir)

      const plan = await buildPurgePlanForProject(myAppDir)
      const plannedPaths = plan.items.map(i => i.path)

      // Exact my-app session and subfolder dir are included for purge
      expect(plannedPaths).toContain(appSession)
      expect(plannedPaths).toContain(subProjDir)

      // Colliding my_app session, shared project dir, shared memory, and unrelated prefix sibling my-app-v2 are NOT deleted
      expect(plannedPaths).not.toContain(sharedProjDir)
      expect(plannedPaths).not.toContain(otherSession)
      expect(plannedPaths).not.toContain(sharedMem)
      expect(plannedPaths).not.toContain(siblingProjDir)
      expect(plannedPaths).not.toContain(siblingSession)

      // Shared files are explicitly listed so user knows what was kept
      expect(plan.sharedFiles?.length).toBeGreaterThanOrEqual(1)
      expect(
        plan.warnings.some(
          w =>
            w.includes('Shared with similarly named project(s)') &&
            w.includes('left untouched'),
        ),
      ).toBe(true)
    } finally {
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    }
  })
})
