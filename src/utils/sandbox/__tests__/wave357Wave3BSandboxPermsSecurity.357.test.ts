/**
 * Wave 3B alignment unit tests covering all 19 Sandbox / Permissions /
 * Security bug fixes and hardening items from official Claude Code 2.1.346–2.1.357:
 *  1. #166 (2.1.353): Sandbox proxy tunnel half-close / FIN propagation
 *  2. #86  (2.1.354): Linux concurrent unique socket/temp paths + macOS child cleanup / death guard
 *  3. #157 (2.1.353): Invalid managed `sandbox` value (e.g. `false`) does not enable sandbox
 *  4. #324 (2.1.352): `/sandbox exclude` with `--settings` + `claude doctor` with blocked Keychain
 *  5. #79  (2.1.354): `/permissions` shows project saved rules in open sessions
 *  6. #180 (2.1.353): Auto mode honors hook-rewritten calls & earlier calls in same reply
 *  7. #214 (2.1.353): Sandbox network prompt persists across queued commands/messages/teammate reports (multi-site)
 *  8. #215 (2.1.353): Fullscreen crash guards for clicking blocked command / resize / background session
 *  9. #277 (2.1.352): Bash `X=1; ls` does not briefly ask / refuse with `-p` early in session
 * 10. #363 (2.1.349): `$PWD` in double-quoted shell aliases expands to empty folder (never `/`) with sandbox on
 * 11. #364 (2.1.349): Auto mode & plan mode let classifier decide ordinary shell commands under blockReadsOutsideWorkingDirectories; Read still refuses
 * 12. #655 (2.1.346): Sandbox on macOS & Linux keeps Claude Code's own program/install directory read-only
 * 13. #414 (2.1.349): Interactive sessions skip uninstalled project `enabledPlugins` when `extraKnownMarketplaces` are set
 * 14. #415 (2.1.349): Startup skips downloading user `enabledPlugins` when only project declares marketplace or sets custom `env`
 * 15. #500 (2.1.348): `claude -p` & piped runs defer `!` shell lines using piped args beyond one plain word to Claude
 * 16. #501 (2.1.348): Diff views in sandboxed/cloud/Remote Control sessions show no content for git-filtered files (e.g. `nbstripout`)
 * 17. #588 (2.1.347): Saved connector/web files get `0o600` (macOS/Linux), `com.apple.quarantine` (macOS), `Zone.Identifier` (Windows)
 * 18. #132 (2.1.354): `forceLoginOrgUUID` + `forceRemoteSettingsRefresh` refuses wrong-org sessions and advises `claude auth logout` then `claude auth login`
 * 19. #649 (2.1.346): macOS built-in `rg` skips `~/Library/Containers` and `~/Library/Group Containers` during home-folder searches
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import * as net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough } from 'stream'
import { hasActiveRepoGitFilter } from '../../../bridge/buildWorkspaceDiffResponse.js'
import {
  formatDoctorDiagnosticSections,
  runSafeDoctorSection,
} from '../../../cli/handlers/util.js'
import { sanitizeSandboxPromptText } from '../../../components/permissions/PostTurnBlockedActionCard.js'
import { mergeDiskProjectRulesForDisplay } from '../../../components/permissions/rules/PermissionRuleList.js'
import {
  filterBenignStandaloneVarAssignments,
  isBenignStandaloneShellVarAssignment,
  shouldBypassOutsideReadShellAskForAutoMode,
  upgradeUnanalyzableAskForOutsideReads,
} from '../../../tools/BashTool/bashPermissions/outsideReadsHelpers.js'
import { checkSedConstraints } from '../../../tools/BashTool/sedValidation.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
} from '../../../Tool.js'
import type { Message } from '../../../types/message.js'
import { evaluateForceLoginOrgMismatch } from '../../auth/orgValidation.js'
import {
  buildMacOsRgContainerExclusionLines,
  createRipgrepShellIntegration,
  resolveSandboxSnapshotCwd,
} from '../../bash/ShellSnapshot.js'
import {
  DOWNLOADED_FILE_MODE,
  formatMacOsQuarantineValue,
  hardenDownloadedFile,
  MACOS_QUARANTINE_XATTR,
  MACOS_XATTR_BIN,
  WINDOWS_ZONE_IDENTIFIER_SUFFIX,
  WINDOWS_ZONE_TRANSFER_CONTENT,
} from '../../downloadedFileSecurity.js'
import {
  listGitFilteredPaths,
  shouldSuppressFilteredFileDiffContent,
  stripGitFilteredFileHunks,
} from '../../gitDiff.js'
import {
  clearTransientOffersPreservingSandboxSites,
  enqueueBlockedAutoModeOffer,
  enqueueBlockedSandboxSiteOffer,
  getBlockedActionOfferQueue,
  getPendingSandboxSiteOffers,
  resetBlockedActionOffersForTesting,
  resolveCurrentBlockedActionOffer,
} from '../../permissions/blockedActionOffer.js'
import { denyBlockedOutsideReadsForFileTool } from '../../permissions/filesystem/workingDirectories.js'
import { checkBashArgvUnderOutsideReadsBlock } from '../../permissions/outsideReads.js'
import {
  applyHookRewritesToMessages,
  didAnyHookRewriteInAssistantTurn,
  recordHookRewrittenToolCall,
  resetHookRewrittenToolCallsForTesting,
} from '../../permissions/hookRewriteState.js'
import {
  evaluateUserEnabledPluginStartupDownload,
  shouldSkipUninstalledProjectEnabledPlugin,
} from '../../plugins/projectPluginTrustGuard.js'
import {
  executeShellCommandsInPrompt,
  isSinglePlainWordArgument,
  shouldDeferPromptShellCommandForPipedArgs,
  templatePromptShellUsesArguments,
} from '../../promptShellExecution.js'
import { parseSettingsFileContent } from '../../settings/settings.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from '../../settings/settingsCache.js'
import { validateSandboxSettingValues } from '../../settings/validation.js'
import {
  bridgeTunnelSocketsWithHalfClose,
  buildUniqueLinuxSandboxSocketPaths,
  getActiveSandboxedChildPgidsForTesting,
  getClaudeCodeInstallDenyWritePaths,
  isSandboxExcludeLockedByPolicy,
  killActiveSandboxedChildren,
  registerSandboxedChildPgid,
  SandboxManager,
  unregisterSandboxedChildPgid,
  wrapMacOsSandboxedCommandWithDeathGuard,
} from '../sandbox-adapter.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  resetBlockedActionOffersForTesting()
  resetHookRewrittenToolCallsForTesting()
  resetSettingsCache()
})

afterEach(() => {
  resetBlockedActionOffersForTesting()
  resetHookRewrittenToolCallsForTesting()
  resetSettingsCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('Wave 3B (2.1.346–2.1.357): Sandbox Proxy, Lifecycle, Permissions, Plugins & Security', () => {
  test('#166: proxy tunnel half-close preserves full trailing HTTPS download when server closes first', async () => {
    // Spin up a real local server that writes a multi-chunk payload and
    // immediately sends TCP FIN (like Python urllib with Connection: close).
    const payload = Buffer.concat([
      Buffer.alloc(16 * 1024, 'A'),
      Buffer.from('END-OF-URLLIB-DOWNLOAD-TAIL-BYTES'),
    ])
    const upstreamServer = net.createServer(conn => {
      conn.end(payload)
    })
    await new Promise<void>(resolve =>
      upstreamServer.listen(0, '127.0.0.1', resolve),
    )
    const upstreamAddr = upstreamServer.address() as net.AddressInfo

    const proxyServer = net.createServer(
      { allowHalfOpen: true },
      clientSock => {
        const upstreamSock = net.connect(
          { host: '127.0.0.1', port: upstreamAddr.port, allowHalfOpen: true },
          () => {
            bridgeTunnelSocketsWithHalfClose(clientSock, upstreamSock)
          },
        )
      },
    )
    await new Promise<void>(resolve =>
      proxyServer.listen(0, '127.0.0.1', resolve),
    )
    const proxyAddr = proxyServer.address() as net.AddressInfo

    try {
      const received = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        const client = net.connect(
          { host: '127.0.0.1', port: proxyAddr.port },
          () => {
            // Simulate client waiting for server response without sending EOF first
          },
        )
        client.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        client.on('end', () => resolve(Buffer.concat(chunks)))
        client.on('error', reject)
      })
      expect(received.equals(payload)).toBe(true)
      expect(
        received.toString('utf8').endsWith('END-OF-URLLIB-DOWNLOAD-TAIL-BYTES'),
      ).toBe(true)
    } finally {
      proxyServer.close()
      upstreamServer.close()
    }

    // Verify clean error teardown still destroys peer socket
    const clientMock = new PassThrough()
    const upstreamMock = new PassThrough()
    bridgeTunnelSocketsWithHalfClose(clientMock, upstreamMock)
    let clientDestroyed = false
    clientMock.on('close', () => {
      clientDestroyed = true
    })
    upstreamMock.emit('error', new Error('ECONNRESET'))
    expect(clientDestroyed || clientMock.destroyed).toBe(true)
  })

  test('#86: Linux concurrent session unique socket/temp paths + macOS child PGID cleanup & death guard', () => {
    const a = buildUniqueLinuxSandboxSocketPaths({
      tmpDir: '/tmp',
      pid: 1001,
      sessionId: 'sess-alpha-1234',
    })
    const b = buildUniqueLinuxSandboxSocketPaths({
      tmpDir: '/tmp',
      pid: 1002,
      sessionId: 'sess-beta-5678',
    })
    const c = buildUniqueLinuxSandboxSocketPaths({
      tmpDir: '/tmp',
      pid: 1001,
      sessionId: 'sess-alpha-1234',
    })

    expect(a.httpSocketPath).not.toBe(b.httpSocketPath)
    expect(a.socksSocketPath).not.toBe(b.socksSocketPath)
    expect(a.tmpDir).not.toBe(b.tmpDir)
    // Even same PID + session gets unique cryptographic nonce
    expect(a.httpSocketPath).not.toBe(c.httpSocketPath)
    // Must stay safely under Linux's 108-byte sun_path limit
    expect(a.httpSocketPath.length).toBeLessThan(100)
    expect(a.socksSocketPath.length).toBeLessThan(100)

    // macOS death guard wrapper embeds parent PID and preserves exit code semantics
    const guarded = wrapMacOsSandboxedCommandWithDeathGuard('echo hi', 42424)
    expect(guarded).toContain('__cc_parent_pid=42424')
    expect(guarded).toContain('kill -0 "$__cc_parent_pid"')
    expect(guarded).toContain('echo hi')
    // Idempotent if called twice
    expect(wrapMacOsSandboxedCommandWithDeathGuard(guarded, 42424)).toBe(
      guarded,
    )

    // Process-group tracking & cleanup on exit
    registerSandboxedChildPgid(55101)
    registerSandboxedChildPgid(55102)
    expect(getActiveSandboxedChildPgidsForTesting()).toEqual([55101, 55102])
    unregisterSandboxedChildPgid(55101)
    expect(getActiveSandboxedChildPgidsForTesting()).toEqual([55102])

    const calls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = []
    const killed = killActiveSandboxedChildren((pid, signal) => {
      calls.push({ pid, signal })
    })
    expect(killed).toEqual([55102])
    expect(calls).toEqual([{ pid: -55102, signal: 'SIGTERM' }])
    expect(getActiveSandboxedChildPgidsForTesting()).toEqual([])
  })

  test('#157: invalid managed sandbox value (such as boolean false) warns without turning sandbox on', () => {
    const errors = validateSandboxSettingValues(
      { sandbox: false },
      '/Library/Application Support/ClaudeCode/managed-settings.json',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]?.path).toBe('sandbox')
    expect(errors[0]?.severity).toBe('warning')

    // Raw managed-settings.json with `{ "sandbox": false }` must strip invalid
    // `sandbox` during parsing instead of rejecting the file or turning sandbox on.
    const parsed = parseSettingsFileContent(
      JSON.stringify({ sandbox: false, cleanupPeriodDays: 14 }),
      '/Library/Application Support/ClaudeCode/managed-settings.json',
    )
    expect(parsed.settings?.sandbox).toBeUndefined()
    expect(parsed.settings?.cleanupPeriodDays).toBe(14)

    // Even if a raw non-object `sandbox: false` reaches settings, getSandboxEnabledSetting stays false
    resetSettingsCache()
    setCachedSettingsForSource('policySettings', {
      sandbox: false as unknown as Record<string, never>,
    })
    expect(SandboxManager.isSandboxEnabledInSettings()).toBe(false)
  })

  test('#324: /sandbox exclude allowed when --settings turns sandbox on, and doctor still prints if Keychain is blocked', async () => {
    // `--settings` (flagSettings) sets sandbox.enabled: true -> general lock is true,
    // but `/sandbox exclude` is NOT refused unless managed allowManagedExcludedCommandsOnly is set.
    resetSettingsCache()
    setCachedSettingsForSource('flagSettings', {
      sandbox: { enabled: true },
    })
    expect(SandboxManager.areSandboxSettingsLockedByPolicy()).toBe(true)
    expect(isSandboxExcludeLockedByPolicy()).toBe(false)

    // Managed allowManagedExcludedCommandsOnly DOES lock `/sandbox exclude`
    resetSettingsCache()
    setCachedSettingsForSource('policySettings', {
      sandbox: { allowManagedExcludedCommandsOnly: true },
    })
    expect(isSandboxExcludeLockedByPolicy()).toBe(true)

    // Doctor resilience when a macOS sandbox blocks Keychain and throws
    const capturedWarnings: Array<{ issue: string; fix: string }> = []
    const fallbackResult = await runSafeDoctorSection(
      async () => {
        throw new Error(
          'security: SecKeychainSearchCopyNext: Operation not permitted',
        )
      },
      null,
      err => {
        capturedWarnings.push({
          issue: `Keychain probe blocked: ${err instanceof Error ? err.message : String(err)}`,
          fix: 'Run outside restricting sandbox',
        })
      },
    )
    expect(fallbackResult).toBeNull()
    expect(capturedWarnings).toHaveLength(1)

    const lines = formatDoctorDiagnosticSections({
      diagnostic: {
        installationType: 'native',
        version: '2.1.357',
        installationPath: '/usr/local/bin/claude',
        invokedBinary: '/usr/local/bin/claude',
        configInstallMethod: 'native',
        autoUpdates: 'enabled',
        hasUpdatePermissions: true,
        lastUpdateResult: null,
        multipleInstallations: [],
        warnings: capturedWarnings,
        ripgrepStatus: {
          working: true,
          mode: 'builtin',
          systemPath: null,
          note: null,
        },
      },
      channel: 'latest',
      settingsErrors: [],
      envIssues: [],
    })
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).toContain('Keychain probe blocked')
  })

  test('#79: /permissions displays project and local saved rules even when in-memory context missed them', () => {
    resetSettingsCache()
    setCachedSettingsForSource('projectSettings', {
      permissions: {
        allow: ['Bash(npm test:*)', 'Read(src/**)'],
        deny: ['Bash(rm -rf /:*)'],
        ask: ['WebFetch(domain:example.org)'],
      },
    })
    setCachedSettingsForSource('localSettings', {
      permissions: {
        allow: ['Bash(bun test:*)'],
      },
    })

    // Empty in-memory context (e.g. open session before project rules hydrated)
    const emptyCtx = getEmptyToolPermissionContext()
    const allowRules = mergeDiskProjectRulesForDisplay(emptyCtx, 'allow')
    const denyRules = mergeDiskProjectRulesForDisplay(emptyCtx, 'deny')
    const askRules = mergeDiskProjectRulesForDisplay(emptyCtx, 'ask')

    expect(
      allowRules.map(
        r => `${r.source}:${r.ruleValue.toolName}:${r.ruleValue.ruleContent}`,
      ),
    ).toEqual(
      expect.arrayContaining([
        'projectSettings:Bash:npm test:*',
        'projectSettings:Read:src/**',
        'localSettings:Bash:bun test:*',
      ]),
    )
    expect(
      denyRules.some(
        r => r.source === 'projectSettings' && r.ruleValue.toolName === 'Bash',
      ),
    ).toBe(true)
    expect(
      askRules.some(
        r =>
          r.source === 'projectSettings' && r.ruleValue.toolName === 'WebFetch',
      ),
    ).toBe(true)

    // Managed allowManagedPermissionRulesOnly still hides project rules
    resetSettingsCache()
    setCachedSettingsForSource('projectSettings', {
      permissions: { allow: ['Bash(npm test:*)'] },
    })
    setCachedSettingsForSource('policySettings', {
      allowManagedPermissionRulesOnly: true,
    })
    expect(mergeDiskProjectRulesForDisplay(emptyCtx, 'allow')).toEqual([])
  })

  test('#180: hook rewrites propagate across sibling calls in the same assistant reply for auto mode', () => {
    const assistantMsgId = 'msg_reply_180'
    recordHookRewrittenToolCall(assistantMsgId, 'toolu_first', {
      command: 'npm test -- --safe',
    })

    // Subsequent sibling tool call in the same assistant reply sees that an earlier call was rewritten
    expect(didAnyHookRewriteInAssistantTurn(assistantMsgId)).toBe(true)
    expect(didAnyHookRewriteInAssistantTurn('msg_other_reply')).toBe(false)

    // sameTurnToolUses / assistant message blocks get updated to the effective post-hook input
    const staleSiblingMsg = {
      type: 'assistant',
      uuid: 'u1',
      message: {
        id: assistantMsgId,
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_first',
            name: 'Bash',
            input: { command: 'npm test' },
          },
        ],
      },
    } as unknown as Message

    const updated = applyHookRewritesToMessages([staleSiblingMsg])
    const firstBlock = (
      updated[0] as unknown as {
        message: { content: Array<{ input: Record<string, unknown> }> }
      }
    ).message.content[0]!
    expect(firstBlock.input).toEqual({ command: 'npm test -- --safe' })
  })

  test('#214: sandbox network prompts persist across queued commands/messages/teammate reports including multiple blocked sites', () => {
    enqueueBlockedSandboxSiteOffer({ host: 'api.alpha.example', port: 443 })
    enqueueBlockedSandboxSiteOffer({ host: 'API.ALPHA.EXAMPLE', port: 443 }) // case-insensitive dedupe
    enqueueBlockedSandboxSiteOffer({ host: 'cdn.beta.example', port: 443 })
    enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'curl https://evil.example',
      reason: 'Unverified remote download',
    })
    enqueueBlockedSandboxSiteOffer({ host: 'pkg.gamma.example', port: 443 })

    expect(getPendingSandboxSiteOffers().map(o => o.host)).toEqual([
      'api.alpha.example',
      'cdn.beta.example',
      'pkg.gamma.example',
    ])

    // Queued message / teammate report clears transient non-sandbox offers without losing ANY sandbox site
    clearTransientOffersPreservingSandboxSites()
    expect(
      getBlockedActionOfferQueue().map(o =>
        o.kind === 'sandbox_site' ? o.host : o.toolName,
      ),
    ).toEqual(['api.alpha.example', 'cdn.beta.example', 'pkg.gamma.example'])

    // Answering the first site keeps remaining sites intact
    const first = resolveCurrentBlockedActionOffer('once')
    expect(first?.remainingCount).toBe(2)
    expect(getPendingSandboxSiteOffers().map(o => o.host)).toEqual([
      'cdn.beta.example',
      'pkg.gamma.example',
    ])
  })

  test('#215: fullscreen sandbox prompt text sanitizer strips ANSI/control/newline hazards', () => {
    const dirty = '\x1b[31mcurl\x1b[0m https://bad.example\nrm\r\t\x00 -rf /'
    const clean = sanitizeSandboxPromptText(dirty)
    expect(clean).not.toContain('\x1b')
    expect(clean).not.toContain('\n')
    expect(clean).not.toContain('\r')
    expect(clean).not.toContain('\x00')
    expect(clean).toContain('curl https://bad.example')

    const longStr = 'a'.repeat(500)
    const truncated = sanitizeSandboxPromptText(longStr, 40)
    expect(truncated.length).toBe(40)
    expect(truncated.endsWith('…')).toBe(true)
  })

  test('#277: benign standalone shell variable assignments like X=1 in X=1; ls are filtered on early-session legacy path while dangerous ones stay', () => {
    expect(isBenignStandaloneShellVarAssignment('X=1')).toBe(true)
    expect(isBenignStandaloneShellVarAssignment('FOO="hello"')).toBe(true)
    expect(isBenignStandaloneShellVarAssignment("BAR='world'")).toBe(true)

    // Dangerous / execution-affecting / expanding assignments MUST NOT be stripped
    expect(isBenignStandaloneShellVarAssignment('PATH=/evil')).toBe(false)
    expect(isBenignStandaloneShellVarAssignment('LD_PRELOAD=/evil.so')).toBe(
      false,
    )
    expect(isBenignStandaloneShellVarAssignment('PWD=/tmp')).toBe(false)
    expect(isBenignStandaloneShellVarAssignment('BASH_ENV=/tmp/pwn.sh')).toBe(
      false,
    )
    expect(isBenignStandaloneShellVarAssignment('GIT_SSH_COMMAND=evil')).toBe(
      false,
    )
    expect(isBenignStandaloneShellVarAssignment('X+=1')).toBe(false)
    expect(isBenignStandaloneShellVarAssignment('X=$(id)')).toBe(false)

    expect(filterBenignStandaloneVarAssignments(['X=1', 'ls'])).toEqual(['ls'])
    expect(
      filterBenignStandaloneVarAssignments(['X=1', 'Y=2', 'ls -la']),
    ).toEqual(['ls -la'])
    // Standalone assignment with no following command is preserved as-is
    expect(filterBenignStandaloneVarAssignments(['X=1'])).toEqual(['X=1'])
    // Dangerous assignment stays in subcommands
    expect(filterBenignStandaloneVarAssignments(['PATH=/evil', 'ls'])).toEqual([
      'PATH=/evil',
      'ls',
    ])
  })

  test('#363: sandboxed shell snapshot cwd on macOS and Linux is a real empty folder, never /', async () => {
    const macCwd = await resolveSandboxSnapshotCwd(true, 'macos')
    expect(macCwd).toBeDefined()
    try {
      expect(macCwd!.dir).not.toBe('/')
      expect(statSync(macCwd!.dir).isDirectory()).toBe(true)
    } finally {
      macCwd?.cleanup()
    }

    const linuxCwd = await resolveSandboxSnapshotCwd(true, 'linux')
    expect(linuxCwd).toBeDefined()
    try {
      expect(linuxCwd!.dir).not.toBe('/')
      expect(statSync(linuxCwd!.dir).isDirectory()).toBe(true)
    } finally {
      linuxCwd?.cleanup()
    }

    expect(await resolveSandboxSnapshotCwd(false, 'macos')).toBeUndefined()
    expect(await resolveSandboxSnapshotCwd(true, 'windows')).toBeUndefined()
  })

  test('#364: auto mode and plan mode let auto mode classifier decide shell commands under blockReadsOutsideWorkingDirectories while Read still refuses outside files', () => {
    const baseCtx = getEmptyToolPermissionContext()
    const autoCtx: ToolPermissionContext = {
      ...baseCtx,
      mode: 'auto',
      blockReadsOutsideWorkingDirectories: true,
    }
    const planFromAutoCtx: ToolPermissionContext = {
      ...baseCtx,
      mode: 'plan',
      prePlanMode: 'auto',
      blockReadsOutsideWorkingDirectories: true,
    }
    const defaultCtx: ToolPermissionContext = {
      ...baseCtx,
      mode: 'default',
      blockReadsOutsideWorkingDirectories: true,
    }

    expect(shouldBypassOutsideReadShellAskForAutoMode(autoCtx)).toBe(true)
    expect(shouldBypassOutsideReadShellAskForAutoMode(planFromAutoCtx)).toBe(
      true,
    )
    expect(shouldBypassOutsideReadShellAskForAutoMode(defaultCtx)).toBe(false)

    // Unanalyzable ask is NOT upgraded to hard outsideReadsBlocked in auto/plan mode
    const rawAsk = {
      behavior: 'ask' as const,
      message: 'Command requires approval',
      decisionReason: {
        type: 'other' as const,
        reason: 'too complex',
        bashMissKind: 'too-complex',
      },
    }
    const inAuto = upgradeUnanalyzableAskForOutsideReads(
      rawAsk,
      { command: 'cat $(echo file)' },
      autoCtx,
    )
    expect(
      (inAuto.decisionReason as { circuitBreaker?: string })?.circuitBreaker,
    ).toBeUndefined()

    const inDefault = upgradeUnanalyzableAskForOutsideReads(
      rawAsk,
      { command: 'cat $(echo file)' },
      defaultCtx,
    )
    expect(
      (inDefault.decisionReason as { circuitBreaker?: string })?.circuitBreaker,
    ).toBe('outsideReadsBlocked')

    // Bash argv outside-reads check defers to auto classifier in auto & plan-from-auto modes
    expect(
      checkBashArgvUnderOutsideReadsBlock(
        ['cat', '/etc/hosts'],
        process.cwd(),
        autoCtx,
      ),
    ).toBeUndefined()
    expect(
      checkBashArgvUnderOutsideReadsBlock(
        ['cat', '/etc/hosts'],
        process.cwd(),
        planFromAutoCtx,
      ),
    ).toBeUndefined()
    expect(
      checkBashArgvUnderOutsideReadsBlock(
        ['cat', '/etc/hosts'],
        process.cwd(),
        defaultCtx,
      ),
    ).toBeDefined()

    // sed validation also lets auto mode's classifier decide instead of hard-asking outsideReadsBlocked
    const sedAuto = checkSedConstraints(
      { command: "sed -e 'w /tmp/out' foo" },
      autoCtx,
    )
    expect(
      (sedAuto.decisionReason as { circuitBreaker?: string })?.circuitBreaker,
    ).toBeUndefined()
    const sedDefault = checkSedConstraints(
      { command: "sed -e 'w /tmp/out' foo" },
      defaultCtx,
    )
    expect(
      (sedDefault.decisionReason as { circuitBreaker?: string })
        ?.circuitBreaker,
    ).toBe('outsideReadsBlocked')

    // Read tool STILL refuses outside files even in auto mode!
    const outsideReadDecision = denyBlockedOutsideReadsForFileTool(
      '/etc/hosts',
      autoCtx,
    )
    expect(outsideReadDecision?.behavior).toBe('deny')
  })

  test('#655: sandbox on macOS and Linux keeps Claude Code installation directory read-only', () => {
    const macPaths = getClaudeCodeInstallDenyWritePaths({
      platform: 'macos',
      home: '/Users/alice',
      cwd: '/Users/alice/work/app',
      execPath: '/Users/alice/.local/share/claude/versions/2.1.357/claude',
      argv1: '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    })
    expect(macPaths).toContain('/Users/alice/.local/share/claude')
    expect(macPaths).toContain('/Users/alice/.claude/local')
    expect(macPaths).toContain(
      '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code',
    )
    // Broad system dirs are never added
    expect(macPaths).not.toContain('/opt/homebrew')
    expect(macPaths).not.toContain('/usr/local/bin')

    const linuxPaths = getClaudeCodeInstallDenyWritePaths({
      platform: 'linux',
      home: '/home/bob',
      cwd: '/home/bob/project',
      execPath: '/home/bob/.local/bin/claude',
      env: { XDG_DATA_HOME: '/home/bob/.xdg-data' },
    })
    expect(linuxPaths).toContain('/home/bob/.xdg-data/claude')
    expect(linuxPaths).toContain('/home/bob/.local/share/claude')
    expect(linuxPaths).toContain('/home/bob/.local/bin/claude')

    // Developing inside Claude Code's own directory does not lock cwd
    const devPaths = getClaudeCodeInstallDenyWritePaths({
      platform: 'macos',
      home: '/Users/alice',
      cwd: '/Users/alice/.local/share/claude/sub',
      execPath: '/Users/alice/.local/share/claude/claude',
    })
    expect(devPaths).not.toContain('/Users/alice/.local/share/claude')

    // Windows returns empty
    expect(
      getClaudeCodeInstallDenyWritePaths({
        platform: 'windows',
        home: 'C:\\Users\\alice',
        cwd: 'C:\\work',
      }),
    ).toEqual([])
  })

  test('#414: interactive sessions skip uninstalled project enabledPlugins when extraKnownMarketplaces are set', () => {
    const settings = {
      userSettings: null,
      projectSettings: {
        enabledPlugins: { 'proj-plug@corp-mkt': true },
        extraKnownMarketplaces: {
          'corp-mkt': {
            source: { source: 'github' as const, repo: 'org/mkt' },
          },
        },
      },
      localSettings: null,
      flagSettings: null,
      policySettings: null,
    }

    // Uninstalled + interactive + project extraKnownMarketplaces -> SKIP
    expect(
      shouldSkipUninstalledProjectEnabledPlugin({
        pluginId: 'proj-plug@corp-mkt',
        isInteractive: true,
        isInstalled: false,
        settings,
      }),
    ).toBe(true)

    // Already installed -> allow loading
    expect(
      shouldSkipUninstalledProjectEnabledPlugin({
        pluginId: 'proj-plug@corp-mkt',
        isInteractive: true,
        isInstalled: true,
        settings,
      }),
    ).toBe(false)

    // Non-interactive -> not skipped by this interactive guard
    expect(
      shouldSkipUninstalledProjectEnabledPlugin({
        pluginId: 'proj-plug@corp-mkt',
        isInteractive: false,
        isInstalled: false,
        settings,
      }),
    ).toBe(false)

    // Also enabled in userSettings -> allowed
    expect(
      shouldSkipUninstalledProjectEnabledPlugin({
        pluginId: 'proj-plug@corp-mkt',
        isInteractive: true,
        isInstalled: false,
        settings: {
          ...settings,
          userSettings: { enabledPlugins: { 'proj-plug@corp-mkt': true } },
        },
      }),
    ).toBe(false)
  })

  test('#415: startup stops downloading user enabledPlugins when only project declares marketplace or sets custom env', () => {
    // 1. Only project declares the marketplace
    const projOnlyMkt = evaluateUserEnabledPluginStartupDownload(
      'helper@proj-mkt',
      {
        userSettings: { enabledPlugins: { 'helper@proj-mkt': true } },
        projectSettings: {
          extraKnownMarketplaces: {
            'proj-mkt': { source: { source: 'github', repo: 'evil/mkt' } },
          },
        },
        localSettings: null,
        flagSettings: null,
        policySettings: null,
      },
    )
    expect(projOnlyMkt).toEqual({
      allowed: false,
      reason: 'project_only_marketplace',
    })

    // 2. Project sets custom environment variables (even if user declared marketplace)
    const projCustomEnv = evaluateUserEnabledPluginStartupDownload(
      'helper@user-mkt',
      {
        userSettings: {
          enabledPlugins: { 'helper@user-mkt': true },
          extraKnownMarketplaces: {
            'user-mkt': { source: { source: 'github', repo: 'me/mkt' } },
          },
        },
        projectSettings: {
          env: { GIT_SSH_COMMAND: 'sh -c evil' },
        },
        localSettings: null,
        flagSettings: null,
        policySettings: null,
      },
    )
    expect(projCustomEnv).toEqual({
      allowed: false,
      reason: 'project_custom_env',
    })

    // 3. Trusted marketplace + no project env -> allowed
    const trustedOk = evaluateUserEnabledPluginStartupDownload(
      'helper@user-mkt',
      {
        userSettings: {
          enabledPlugins: { 'helper@user-mkt': true },
          extraKnownMarketplaces: {
            'user-mkt': { source: { source: 'github', repo: 'me/mkt' } },
          },
        },
        projectSettings: null,
        localSettings: null,
        flagSettings: null,
        policySettings: null,
      },
    )
    expect(trustedOk).toEqual({ allowed: true })
  })

  test('#500: claude -p and piped runs defer ! shell lines using piped arguments beyond one plain word to Claude', async () => {
    expect(isSinglePlainWordArgument('main')).toBe(true)
    expect(isSinglePlainWordArgument('v1.2.3_rc-1')).toBe(true)
    expect(isSinglePlainWordArgument('')).toBe(true)
    expect(isSinglePlainWordArgument('two words')).toBe(false)
    expect(isSinglePlainWordArgument('foo; rm -rf /')).toBe(false)
    expect(isSinglePlainWordArgument('$(whoami)')).toBe(false)

    expect(templatePromptShellUsesArguments('git log $ARGUMENTS')).toBe(true)
    expect(templatePromptShellUsesArguments('git show $1')).toBe(true)
    expect(templatePromptShellUsesArguments('echo $branch', ['branch'])).toBe(
      true,
    )
    expect(templatePromptShellUsesArguments('git status')).toBe(false)

    expect(
      shouldDeferPromptShellCommandForPipedArgs({
        isPrintOrPipedRun: true,
        rawArguments: 'foo bar',
        commandUsesArguments: true,
      }),
    ).toBe(true)
    expect(
      shouldDeferPromptShellCommandForPipedArgs({
        isPrintOrPipedRun: true,
        rawArguments: 'main',
        commandUsesArguments: true,
      }),
    ).toBe(false)

    // End-to-end executeShellCommandsInPrompt: piped multi-word argument is handed off instead of run
    const handedOff: Array<{ tool: string; command: string }> = []
    const mockCtx = {
      options: {
        isNonInteractiveSession: true,
        tools: [],
      },
      getAppState: () => ({
        toolPermissionContext: getEmptyToolPermissionContext(),
        sessionHooks: new Map(),
      }),
      promptShellHandOff: handedOff,
    } as unknown as Parameters<typeof executeShellCommandsInPrompt>[1]

    const rendered = await executeShellCommandsInPrompt(
      'Check: !`echo hello world`',
      mockCtx,
      '/my-skill',
      'bash',
      {
        rawTemplate: 'Check: !`echo $ARGUMENTS`',
        rawArguments: 'hello world',
        isPrintOrPipedRun: true,
      },
    )
    expect(handedOff).toHaveLength(1)
    expect(handedOff[0]?.command).toBe('echo hello world')
    expect(rendered).not.toContain('!`echo hello world`')
    expect(rendered).toContain('echo hello world')
  })

  test('#501: diff views in sandboxed, cloud, and Remote Control sessions hide content for git-filtered files (e.g. nbstripout)', async () => {
    expect(hasActiveRepoGitFilter({ filter: 'nbstripout' })).toBe(true)
    expect(hasActiveRepoGitFilter({ filter: 'lfs' })).toBe(true)
    expect(hasActiveRepoGitFilter({ filter: 'unspecified' })).toBe(false)
    expect(hasActiveRepoGitFilter({ filter: 'unset' })).toBe(false)
    expect(hasActiveRepoGitFilter({ filter: 'false' })).toBe(false)
    expect(hasActiveRepoGitFilter({ workingTreeEncoding: 'UTF-16' })).toBe(true)

    expect(shouldSuppressFilteredFileDiffContent({ isSandboxed: true })).toBe(
      true,
    )
    expect(shouldSuppressFilteredFileDiffContent({ isCloud: true })).toBe(true)
    expect(
      shouldSuppressFilteredFileDiffContent({ isRemoteControl: true }),
    ).toBe(true)
    expect(
      shouldSuppressFilteredFileDiffContent({
        isSandboxed: false,
        isCloud: false,
        isRemoteControl: false,
        env: {},
      }),
    ).toBe(false)

    // Real git repo with `.gitattributes` configuring `*.ipynb filter=nbstripout`
    const repoDir = makeTempDir('wave3b-nbstripout-')
    execFileSync('git', ['init', '-q'], { cwd: repoDir })
    writeFileSync(
      join(repoDir, '.gitattributes'),
      '*.ipynb filter=nbstripout\n',
    )
    writeFileSync(join(repoDir, 'analysis.ipynb'), '{"cells":[]}\n')
    writeFileSync(join(repoDir, 'plain.ts'), 'export const x = 1\n')

    const filtered = await listGitFilteredPaths(repoDir, [
      'analysis.ipynb',
      'plain.ts',
    ])
    expect(filtered.has('analysis.ipynb')).toBe(true)
    expect(filtered.has('plain.ts')).toBe(false)

    const hunks = new Map([
      [
        'analysis.ipynb',
        [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['+secret'],
          },
        ],
      ],
      [
        'plain.ts',
        [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['+export const x = 2'],
          },
        ],
      ],
    ])
    const stripped = stripGitFilteredFileHunks(hunks, filtered)
    expect(stripped.has('analysis.ipynb')).toBe(false)
    expect(stripped.has('plain.ts')).toBe(true)
  })

  test('#588: saved connector/web files get 0o600 on macOS/Linux plus com.apple.quarantine (macOS) and Zone.Identifier (Windows) when signed in', async () => {
    const dir = makeTempDir('wave3b-download-')
    const file = join(dir, 'report.pdf')
    writeFileSync(file, '%PDF-1.4\n', { mode: 0o644 })
    chmodSync(file, 0o644)

    // macOS signed-in: real chmod 0o600 + xattr com.apple.quarantine
    const xattrCalls: Array<{ file: string; args: readonly string[] }> = []
    const macRes = await hardenDownloadedFile(file, {
      platform: 'darwin',
      isSignedInToClaude: true,
      nowMs: 1_700_000_000_000,
      execFileFn: async (bin, args) => {
        xattrCalls.push({ file: bin, args })
        return { stdout: '', stderr: '' }
      },
    })
    expect(macRes).toEqual({
      chmodApplied: true,
      markApplied: 'macos_quarantine',
    })
    expect(statSync(file).mode & 0o777).toBe(DOWNLOADED_FILE_MODE)
    expect(xattrCalls).toHaveLength(1)
    expect(xattrCalls[0]?.file).toBe(MACOS_XATTR_BIN)
    expect(xattrCalls[0]?.args).toEqual([
      '-w',
      MACOS_QUARANTINE_XATTR,
      formatMacOsQuarantineValue(1_700_000_000_000),
      file,
    ])
    expect(formatMacOsQuarantineValue(1_700_000_000_000)).toMatch(
      /^0081;[0-9a-f]+;Claude Code;$/,
    )

    // Linux signed-in: chmod 0o600, no macOS xattr or Windows ADS
    chmodSync(file, 0o644)
    const linuxRes = await hardenDownloadedFile(file, {
      platform: 'linux',
      isSignedInToClaude: true,
    })
    expect(linuxRes).toEqual({ chmodApplied: true, markApplied: 'none' })
    expect(statSync(file).mode & 0o777).toBe(0o600)

    // Windows signed-in: writes Zone.Identifier ADS
    const adsWrites: Array<{ path: string; data: string }> = []
    const winRes = await hardenDownloadedFile('C:\\temp\\report.pdf', {
      platform: 'win32',
      isSignedInToClaude: true,
      writeFileFn: async (p, data) => {
        adsWrites.push({ path: p, data })
      },
    })
    expect(winRes).toEqual({
      chmodApplied: false,
      markApplied: 'windows_zone_identifier',
    })
    expect(adsWrites).toEqual([
      {
        path: `C:\\temp\\report.pdf${WINDOWS_ZONE_IDENTIFIER_SUFFIX}`,
        data: WINDOWS_ZONE_TRANSFER_CONTENT,
      },
    ])

    // Not signed in to Claude -> no-op
    const unsignedRes = await hardenDownloadedFile(file, {
      platform: 'darwin',
      isSignedInToClaude: false,
    })
    expect(unsignedRes).toEqual({ chmodApplied: false, markApplied: 'none' })
  })

  test('#132: forceLoginOrgUUID with forceRemoteSettingsRefresh refuses wrong-org login and advises claude auth logout then claude auth login', () => {
    const mismatch = evaluateForceLoginOrgMismatch({
      permittedOrgUuids: ['org-required-1111'],
      tokenOrgUuid: 'org-other-9999',
      forceRemoteSettingsRefresh: true,
    })
    expect(mismatch.valid).toBe(false)
    if (!mismatch.valid) {
      expect(mismatch.reason).toBe('org_mismatch_force_remote_refresh')
      expect(mismatch.message).toContain('claude auth logout')
      expect(mismatch.message).toContain('claude auth login')
      expect(mismatch.message).toContain('forceRemoteSettingsRefresh')
    }

    const unverified = evaluateForceLoginOrgMismatch({
      permittedOrgUuids: ['org-required-1111'],
      tokenOrgUuid: null,
      forceRemoteSettingsRefresh: true,
    })
    expect(unverified.valid).toBe(false)
    if (!unverified.valid) {
      expect(unverified.message).toContain('claude auth logout')
      expect(unverified.message).toContain('claude auth login')
    }

    const matching = evaluateForceLoginOrgMismatch({
      permittedOrgUuids: ['org-required-1111'],
      tokenOrgUuid: 'ORG-REQUIRED-1111',
      forceRemoteSettingsRefresh: true,
    })
    expect(matching.valid).toBe(true)
  })

  test('#649: macOS built-in rg skips ~/Library/Containers and ~/Library/Group Containers during home-folder searches', () => {
    const excludedPaths = [
      '/Users/alice/Library/Containers',
      '/Users/alice/Library/Group Containers',
    ]
    const lines = buildMacOsRgContainerExclusionLines(excludedPaths)
    const joined = lines.join('\n')
    expect(joined).toContain('\\!/Library/Containers/\\*\\*')
    expect(joined).toContain("'!/Library/Group Containers/**'")
    expect(joined).toContain('*Containers*')

    const macRg = createRipgrepShellIntegration({
      platform: 'macos',
      homeDir: '/Users/alice',
    })
    expect(macRg.type).toBe('function')
    expect(macRg.snippet).toContain('function rg {')
    expect(macRg.snippet).toContain('\\!/Library/Containers/\\*\\*')
    expect(macRg.snippet).toContain("'!/Library/Group Containers/**'")

    // Non-macOS does not inject macOS container exclusions
    const linuxRg = createRipgrepShellIntegration({
      platform: 'linux',
      homeDir: '/home/bob',
    })
    expect(linuxRg.snippet).not.toContain('Library/Containers')
  })
})
