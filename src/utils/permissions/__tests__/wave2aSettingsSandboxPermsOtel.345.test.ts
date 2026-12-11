import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  AUTO_MODE_BUILT_IN_SWITCHED_LINE,
  AUTO_MODE_SERVER_ENV_GUIDANCE,
  autoModeClassifierBillingNoticeCopy,
  CLASSIFIER_BILLING_NOTICE_ACK_PROMPT,
  CLASSIFIER_BILLING_NOTICE_CANCELLED,
  CLASSIFIER_BILLING_NOTICE_HELD,
} from '../../../services/api/autoModeServerFallbackNotice.js'
import { isClaudeAiSkillsSyncAllowedByTelemetryPolicy } from '../../../services/analytics/growthbook.js'
import { isClaudeAiSkillsSyncEnabled } from '../../../skills/loadSkillsDir.js'
import {
  detectHookDoubledBackslashesOnWindows,
  HOOK_DOUBLED_BACKSLASHES_DENY_MESSAGE,
  validateGitWorktreeBacklinkTrust,
  validateWindowsGitBashLinkWrite,
  WINDOWS_GIT_BASH_LINK_ASK_MESSAGE,
} from '../../../tools/BashTool/bashSecurity.js'
import {
  getProjectConfigEntryForPath,
  getProjectDirCandidateNamesForLookup,
  shortenProjectDirForEncryptedHome,
} from '../../config/project.js'
import {
  classifyStartupUnreadReason,
  sanitizeConfigFieldsAgainstDefaults,
} from '../../config/storage.js'
import { requiresFolderTrustForSession } from '../../config/trust.js'
import {
  expandTildeInEqualsPathFlags,
  parseEnvInt,
  parseEnvNumberWithUnit,
  parsePositiveEnvInt,
} from '../../envUtils.js'
import {
  AUTO_MODE_HOOK_UPDATED_INPUT_RETIREMENT_WARNING,
  AUTO_MODE_STOP_OWN_PROGRAMS_INSTRUCTION,
  _resetForTesting as resetAutoModeState,
  checkManagedDisableAutoModeOnEntry,
  getAutoModeStopProgramsInstruction,
  maybeWarnHookUpdatedInputUnderAutoMode,
  setAutoModeActive,
} from '../autoModeState.js'
import { shouldReevaluateQueuedToolUnderAutoMode } from '../permissionEvaluator.js'
import {
  isBrowserOrSimulatorMcpTool,
  shouldIgnoreAutoModeHookApproval,
  shouldWebFetchAllowRulesSkipAsk,
} from '../permissions.js'
import { isSandboxAutoAllowSuspended } from '../ruleMatching.js'
import {
  pruneDenyWriteInsideDenyRead,
  shouldHideSavedLoginFoldersInSandbox,
} from '../../sandbox/adapter/configConversion.js'
import {
  diagnoseLinuxSandboxStartupFailure,
  resolveSandboxRuntimeOnPath,
  SANDBOX_RUNTIME_REINSTALL_GUIDANCE,
} from '../../sandbox/adapter/diagnostics.js'
import {
  isMacosTccProtectedHomeSubdir,
  shouldSkipRecursiveHomeWatch,
} from '../../settings/changeDetector.js'
import { parseCommandOutputAsSettings } from '../../settings/mdm/settings.js'
import { MANAGED_SETTINGS_CONSENT_DEFAULTS } from '../../settings/remoteSettingsState.js'
import {
  beginPendingWrite,
  deferExternalRefresh,
  endPendingWrite,
  hasPendingWrite,
  readRulesDirEntriesSafe,
} from '../../settings/settings.js'
import {
  validateEffortAndLoginPolicyWarnings,
  validateSandboxSettingValues,
} from '../../settings/validation.js'
import {
  AwakeActiveTimeTracker,
  computeAwakeElapsedMs,
} from '../../telemetry/events.js'

describe('Wave 2A — Settings, Config, Sandbox, Permissions, OTel & Wave 1 Hookups (2.1.339–2.1.345)', () => {
  afterEach(() => {
    resetAutoModeState()
  })

  test('#6 & #208: auto mode built-in safety check retirement copy & billing notice acknowledgment constants', () => {
    const gwCopy = autoModeClassifierBillingNoticeCopy({
      gatewayHost: 'gw.corp',
    })
    expect(gwCopy.title).toBe(AUTO_MODE_BUILT_IN_SWITCHED_LINE)
    expect(gwCopy.paragraphs.join(' ')).toContain(AUTO_MODE_SERVER_ENV_GUIDANCE)
    expect(gwCopy.paragraphs.join(' ')).toContain('extra requests to Claude')
    expect(CLASSIFIER_BILLING_NOTICE_HELD).toBe(
      'Held at the classifier billing notice',
    )
    expect(CLASSIFIER_BILLING_NOTICE_CANCELLED).toBe(
      'Cancelled at the classifier billing notice',
    )
    expect(CLASSIFIER_BILLING_NOTICE_ACK_PROMPT).toContain(
      'Enter continues in auto mode',
    )
  })

  test('#7, #49, #245, #252: auto mode hook retirement warning, mid-reply re-eval, live disableAutoMode & stop-own-programs prompt', async () => {
    const w1 = maybeWarnHookUpdatedInputUnderAutoMode({
      mode: 'auto',
      provider: 'firstParty',
      hasUpdatedInput: true,
    })
    expect(w1).toBe(AUTO_MODE_HOOK_UPDATED_INPUT_RETIREMENT_WARNING)
    // One-time latch per session
    expect(
      maybeWarnHookUpdatedInputUnderAutoMode({
        mode: 'auto',
        provider: 'firstParty',
        hasUpdatedInput: true,
      }),
    ).toBeNull()

    expect(
      shouldReevaluateQueuedToolUnderAutoMode({
        previousMode: 'default',
        currentMode: 'auto',
        toolName: 'Edit',
        provider: 'firstParty',
      }),
    ).toBe(true)

    setAutoModeActive(true)
    expect(getAutoModeStopProgramsInstruction()).toBe(
      AUTO_MODE_STOP_OWN_PROGRAMS_INSTRUCTION,
    )

    let refreshed = false
    const entryCheck = await checkManagedDisableAutoModeOnEntry({
      refreshManagedSettings: async () => {
        refreshed = true
      },
      readPolicyDisableAutoMode: () => 'disable',
    })
    expect(refreshed).toBe(true)
    expect(entryCheck.disabled).toBe(true)
    expect(getAutoModeStopProgramsInstruction()).toBeUndefined()
  })

  test('#16: encrypted Linux home long project dir shortened to <=143 bytes with dual lookup', () => {
    const longName = '-home-alice-' + 'very-long-segment-'.repeat(15)
    expect(Buffer.byteLength(longName, 'utf8')).toBeGreaterThan(143)
    const shortened = shortenProjectDirForEncryptedHome(longName)
    expect(Buffer.byteLength(shortened, 'utf8')).toBeLessThanOrEqual(143)
    expect(getProjectDirCandidateNamesForLookup(longName)).toEqual([
      longName,
      shortened,
    ])
    expect(getProjectDirCandidateNamesForLookup('short-proj')).toEqual([
      'short-proj',
    ])
  })

  test('#26: numeric env vars parse SI multipliers (64k -> 64000) and ignore durations (60s)', () => {
    expect(parseEnvNumberWithUnit('64k')).toBe(64_000)
    expect(parseEnvNumberWithUnit('64K')).toBe(64_000)
    expect(parseEnvNumberWithUnit('1.5m')).toBe(1_500_000)
    expect(parseEnvInt('64k', 100)).toBe(64_000)
    expect(parsePositiveEnvInt('64k')).toBe(64_000)
    expect(parseEnvNumberWithUnit('60s')).toBeUndefined()
    expect(parseEnvInt('60s', 123)).toBe(123)
    expect(parsePositiveEnvInt('60s')).toBeUndefined()
    expect(parsePositiveEnvInt('10ms')).toBeUndefined()
  })

  test('#27: tilde expanded in --flag=~/... CLI arguments', () => {
    const out = expandTildeInEqualsPathFlags(
      [
        'node',
        'cli',
        '--settings=~/settings.json',
        '--debug-file=~/debug.log',
        '--model=opus',
      ],
      '/Users/tester',
    )
    expect(out[2]).toBe('--settings=/Users/tester/settings.json')
    expect(out[3]).toBe('--debug-file=/Users/tester/debug.log')
    expect(out[4]).toBe('--model=opus')
  })

  test('#41 & #154: Windows cloud-drive read faults classified as unread fault & invalid ~/.claude.json keys fall back per key', () => {
    expect(classifyStartupUnreadReason(null, 'EBUSY', 'win32')).toBe('fault')
    expect(classifyStartupUnreadReason(null, 'ENOTCONN', 'win32')).toBe('fault')
    expect(classifyStartupUnreadReason(null, 'EPERM', 'win32')).toBe('fault')
    expect(classifyStartupUnreadReason(null, 'ENOENT', 'win32')).toBeUndefined()

    const sanitized = sanitizeConfigFieldsAgainstDefaults(
      {
        numStartups: 'corrupted',
        projects: 'not-an-object',
        customValid: 'kept',
      },
      { numStartups: 0, autoCompactEnabled: true },
    ) as Record<string, unknown>
    expect(sanitized.numStartups).toBe(0)
    expect(sanitized.projects).toBeUndefined()
    expect(sanitized.customValid).toBe('kept')
  })

  test('#47 & #330: macOS TCC-protected home subdirs skipped and home dir recursive watch avoided', () => {
    expect(
      isMacosTccProtectedHomeSubdir(
        '/Users/alice/Documents/work',
        '/Users/alice',
        'darwin',
      ),
    ).toBe(true)
    expect(
      isMacosTccProtectedHomeSubdir(
        '/Users/alice/Desktop',
        '/Users/alice',
        'darwin',
      ),
    ).toBe(true)
    expect(
      isMacosTccProtectedHomeSubdir(
        '/Users/alice/code/app',
        '/Users/alice',
        'darwin',
      ),
    ).toBe(false)
    expect(
      isMacosTccProtectedHomeSubdir(
        '/Users/alice/Documents',
        '/Users/alice',
        'linux',
      ),
    ).toBe(false)
    expect(shouldSkipRecursiveHomeWatch('/Users/alice', '/Users/alice')).toBe(
      true,
    )
    expect(
      shouldSkipRecursiveHomeWatch('/Users/alice/repo', '/Users/alice'),
    ).toBe(false)
  })

  test('#62: managed settings startup consent defaults to cancel-first "No, exit Claude Code"', () => {
    expect(MANAGED_SETTINGS_CONSENT_DEFAULTS.cancelFirst).toBe(true)
    expect(MANAGED_SETTINGS_CONSENT_DEFAULTS.initialFocus).toBe('cancel')
    expect(MANAGED_SETTINGS_CONSENT_DEFAULTS.cancelLabel).toBe(
      'No, exit Claude Code',
    )
  })

  test('#152 & #357: mistyped maxEffortLevel / forceLoginMethod & invalid managed sandbox settings emit explicit diagnostics', () => {
    const warnings = validateEffortAndLoginPolicyWarnings(
      {
        maxEffortLevel: 'ultra-mega',
        forceLoginMethod: 'invalid-method',
        modelSettings: {
          'claude-opus-5': { maxEffortLevel: 'bogus' },
        },
      },
      '/etc/claude/managed-settings.json',
    )
    expect(warnings.some(w => w.path === 'maxEffortLevel')).toBe(true)
    expect(
      warnings.some(w =>
        w.message.includes(
          'maxEffortLevel for one or more models under modelSettings',
        ),
      ),
    ).toBe(true)
    expect(
      warnings.some(
        w =>
          w.path === 'forceLoginMethod' &&
          w.message.includes('sign-in restriction'),
      ),
    ).toBe(true)

    const sbErrors = validateSandboxSettingValues(
      {
        sandbox: {
          enabled: 'yes',
          credentials: { preset: 'invalid' },
        },
      },
      '/etc/claude/managed-settings.json',
    )
    expect(sbErrors.some(e => e.path === 'sandbox.enabled')).toBe(true)
    expect(sbErrors.some(e => e.path === 'sandbox.credentials.preset')).toBe(
      true,
    )
  })

  test('#166, #294, #351, #352: browser/sim MCP check, webFetchAllowRulesSkipAsk, skill/command/agent hook approval ignore & sandbox auto-allow suspension', () => {
    expect(isBrowserOrSimulatorMcpTool('mcp__playwright__click')).toBe(true)
    expect(isBrowserOrSimulatorMcpTool('mcp__ios-simulator__tap')).toBe(true)
    expect(isBrowserOrSimulatorMcpTool('mcp__github__list_issues')).toBe(false)

    expect(shouldIgnoreAutoModeHookApproval('auto', 'skill')).toBe(true)
    expect(shouldIgnoreAutoModeHookApproval('auto', 'command')).toBe(true)
    expect(shouldIgnoreAutoModeHookApproval('auto', 'agent')).toBe(true)
    expect(shouldIgnoreAutoModeHookApproval('auto', 'userSettings')).toBe(false)
    expect(shouldIgnoreAutoModeHookApproval('auto', 'plugin')).toBe(false)
    expect(shouldIgnoreAutoModeHookApproval('default', 'skill')).toBe(false)

    expect(shouldWebFetchAllowRulesSkipAsk()).toBe(false)

    expect(
      isSandboxAutoAllowSuspended({
        mode: 'auto',
        alwaysAskRules: {},
      } as never),
    ).toBe(true)
    expect(
      isSandboxAutoAllowSuspended({
        mode: 'default',
        alwaysAskRules: { userSettings: ['Bash'] },
      } as never),
    ).toBe(true)
    expect(
      isSandboxAutoAllowSuspended({
        mode: 'default',
        alwaysAskRules: { userSettings: ['WebFetch'] },
      } as never),
    ).toBe(false)
  })

  test('#201 (Wave 1 hookup): syncClaudeAiSkills decoupled from DISABLE_TELEMETRY / DO_NOT_TRACK', () => {
    expect(
      isClaudeAiSkillsSyncAllowedByTelemetryPolicy({
        DISABLE_TELEMETRY: '1',
        DO_NOT_TRACK: '1',
      }),
    ).toBe(true)
    expect(
      isClaudeAiSkillsSyncEnabled({
        DISABLE_TELEMETRY: '1',
        DO_NOT_TRACK: '1',
      }),
    ).toBe(true)
    expect(
      isClaudeAiSkillsSyncEnabled({
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      }),
    ).toBe(false)
  })

  test('#221: pending-write guard defers external refresh until endPendingWrite', () => {
    let refreshed = 0
    beginPendingWrite('/tmp/settings.json')
    expect(hasPendingWrite('/tmp/settings.json')).toBe(true)
    expect(
      deferExternalRefresh('/tmp/settings.json', () => {
        refreshed++
      }),
    ).toBe(true)
    expect(refreshed).toBe(0)
    endPendingWrite('/tmp/settings.json')
    expect(hasPendingWrite('/tmp/settings.json')).toBe(false)
    expect(refreshed).toBe(1)
  })

  test('#223 & #354: macOS MDM Settings key unwrapped while ignoring nested cleanupPeriodDays / desktopSessionCleanupPeriodDays', () => {
    const parsed = parseCommandOutputAsSettings(
      JSON.stringify({
        Settings: {
          model: 'claude-sonnet-5-5',
          cleanupPeriodDays: 7,
          desktopSessionCleanupPeriodDays: 14,
        },
      }),
      'mdm:plist',
    )
    expect(parsed.settings.model).toBe('claude-sonnet-5-5')
    expect(parsed.settings.cleanupPeriodDays).toBeUndefined()

    const topLevelCleanup = parseCommandOutputAsSettings(
      JSON.stringify({
        cleanupPeriodDays: 30,
        Settings: { model: 'claude-sonnet-5-5', cleanupPeriodDays: 7 },
      }),
      'mdm:plist',
    )
    expect(topLevelCleanup.settings.cleanupPeriodDays).toBe(30)
  })

  test('#238 & #249: Windows case-insensitive & slash-normalized project trust lookup; IS_DEMO / bg do not bypass trust', () => {
    const projects = {
      'C:/Users/Alice/MyRepo': { hasTrustDialogAccepted: true },
    }
    expect(
      getProjectConfigEntryForPath(
        projects as never,
        'c:\\users\\alice\\myrepo',
      )?.hasTrustDialogAccepted,
    ).toBe(true)
    expect(
      requiresFolderTrustForSession({ isDemo: true, alreadyTrusted: false }),
    ).toBe(true)
    expect(
      requiresFolderTrustForSession({
        isBgSession: true,
        alreadyTrusted: false,
      }),
    ).toBe(true)
    expect(
      requiresFolderTrustForSession({ isDemo: true, alreadyTrusted: true }),
    ).toBe(false)
  })

  test('#243, #246, #247, #248, #331, #356, #359: sandbox diagnostics, credential preset, Desktop exceptions, Linux bwrap denyWrite pruning & PATH runtime probe', () => {
    const diag = diagnoseLinuxSandboxStartupFailure({
      whichBin: name => (name === 'socat' ? null : '/usr/bin/bwrap'),
    })
    expect(diag?.cause).toBe('missing_socat')

    expect(
      shouldHideSavedLoginFoldersInSandbox({
        settings: { sandbox: { enabled: true } },
        env: {},
      }),
    ).toBe(true)
    expect(
      shouldHideSavedLoginFoldersInSandbox({
        settings: {
          sandbox: { enabled: true, credentials: { preset: 'none' } },
        },
        env: {},
      }),
    ).toBe(false)
    // #247 Desktop pauses login hiding unless telemetry off or 3P with own sandbox
    expect(
      shouldHideSavedLoginFoldersInSandbox({
        settings: { sandbox: { enabled: true } },
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      }),
    ).toBe(false)
    expect(
      shouldHideSavedLoginFoldersInSandbox({
        settings: { sandbox: { enabled: true } },
        env: {
          CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
          DISABLE_TELEMETRY: '1',
        },
      }),
    ).toBe(true)
    // #359 Desktop allowedWorkspaceFolders-only keeps saved logins readable
    expect(
      shouldHideSavedLoginFoldersInSandbox({
        settings: {},
        env: {
          CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
          DISABLE_TELEMETRY: '1',
        },
        enabledOnlyByAllowedWorkspaceFolders: true,
      }),
    ).toBe(false)

    // #331 Linux bwrap prunes denyWrite inside denyRead
    const pruned = pruneDenyWriteInsideDenyRead(
      ['/home/u/.ssh/config', '/home/u/.gitconfig'],
      ['/home/u/.ssh'],
    )
    expect(pruned).toEqual(['/home/u/.gitconfig'])

    // #356 PATH probe + --prefix ~/.npm-global guidance
    const missing = resolveSandboxRuntimeOnPath({
      env: { PATH: '/nonexistent' },
      homeDir: '/home/u',
      existsFn: () => false,
    })
    expect(missing.found).toBe(false)
    expect(missing.guidance).toBe(SANDBOX_RUNTIME_REINSTALL_GUIDANCE)
    expect(missing.guidance).toContain('--prefix ~/.npm-global')
  })

  test('#250, #258, #259: worktree backlink trust, Windows hook doubled backslashes & Git Bash .lnk/system file ask', () => {
    const doubled = detectHookDoubledBackslashesOnWindows(
      'rm C:\\temp\\foo.txt',
      'rm C:\\\\temp\\\\foo.txt',
      'win32',
    )
    expect(doubled.blocked).toBe(true)
    if (doubled.blocked) {
      expect(doubled.message).toBe(HOOK_DOUBLED_BACKSLASHES_DENY_MESSAGE)
    }

    const lnkAsk = validateWindowsGitBashLinkWrite(
      {
        originalCommand: 'rm ./shortcut.lnk',
        baseCommand: 'rm',
        unquotedContent: 'rm ./shortcut.lnk',
        fullyUnquotedContent: 'rm ./shortcut.lnk',
        fullyUnquotedPreStrip: 'rm ./shortcut.lnk',
        unquotedKeepQuoteChars: 'rm ./shortcut.lnk',
      },
      'win32',
    )
    expect(lnkAsk.behavior).toBe('ask')
    if (lnkAsk.behavior === 'ask') {
      expect(lnkAsk.message).toBe(WINDOWS_GIT_BASH_LINK_ASK_MESSAGE)
    }

    // #250: non-git command passes through
    const nonGit = validateGitWorktreeBacklinkTrust({
      originalCommand: 'echo hello',
      baseCommand: 'echo',
      unquotedContent: 'echo hello',
      fullyUnquotedContent: 'echo hello',
      fullyUnquotedPreStrip: 'echo hello',
      unquotedKeepQuoteChars: 'echo hello',
    })
    expect(nonGit.behavior).toBe('passthrough')
  })

  test('#313: unreadable/broken symlink in ~/.claude/rules does not drop sibling rules', async () => {
    const res = await readRulesDirEntriesSafe({
      dirPath: '/home/u/.claude/rules',
      readdirFn: async () => [
        { name: 'broken.md', isSymbolicLink: () => true },
        { name: 'good.md', isSymbolicLink: () => false },
      ],
      statFn: async p => {
        if (p.endsWith('broken.md')) {
          throw new Error('EACCES: permission denied')
        }
        return { isFile: () => true, isDirectory: () => false }
      },
    })
    expect(res.unreadableRules).toEqual(['/home/u/.claude/rules/broken.md'])
    expect(res.readableEntries).toEqual(['/home/u/.claude/rules/good.md'])
  })

  test('#335: OTel active time excludes OS sleep gaps via monotonic vs wall-clock delta', () => {
    const res = computeAwakeElapsedMs({
      wallStartMs: 1_000,
      wallEndMs: 601_000, // 600s wall clock (computer slept ~595s)
      monotonicStartNs: 0n,
      monotonicEndNs: 5_000_000_000n, // 5s awake
    })
    expect(res.sleepDetected).toBe(true)
    expect(res.awakeElapsedMs).toBe(5_000)
    expect(res.clockJumpMs).toBe(595_000)

    let wall = 10_000
    let mono = 0n
    const tracker = new AwakeActiveTimeTracker({
      nowWall: () => wall,
      nowMono: () => mono,
    })
    wall += 3_000
    mono += 3_000_000_000n
    const sample = tracker.sampleAndReset()
    expect(sample.sleepDetected).toBe(false)
    expect(sample.awakeElapsedMs).toBe(3_000)
  })
})
