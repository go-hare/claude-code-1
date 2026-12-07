import { afterEach, describe, expect, test } from 'bun:test'
import { rootCertificates } from 'tls'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getBashDefaultBackgroundTimeoutMs } from '../../envUtils.js'
import {
  isWindowsLocalVolumePath,
  isWindowsRemoteOrUnsafeNtDevicePath,
} from '../../path.js'
import { isSandboxNetworkCompletelyBlockedByManagedPolicy } from '../../sandbox/sandbox-adapter.js'
import { getMacOsSandboxedZshBgNiceCommand } from '../../Shell.js'
import {
  getActiveShellPids,
  registerActiveShellPid,
  unregisterActiveShellPid,
} from '../../ShellCommand.js'
import {
  buildWindowsBashEvalStep,
  buildWindowsBashReassembleStep,
  buildWindowsBashSha256CheckStep,
  fitsWindowsBashArgvBudget,
  fitsWindowsBashSingleArg,
  formatWindowsBashTooLongRefusal,
  isWindowsBashCommandSplitDefaultOn,
  planWindowsBashCommandSplit,
  shouldSplitWindowsBashCommand,
  splitWindowsBashCommandPieces,
  WINDOWS_GIT_BASH_PROMPT_HINT,
  wrapEvalForWindowsGitBashCwdTracking,
} from '../../shell/windowsBashCommandSplit.js'
import { buildSandboxGitCaShellPrelude } from '../../sandbox/adapter/wrapCommands.js'
import { parseAndNormalizePemBundle } from '../../tlsCaCerts.js'
import { isAccountEmailUserAgentRefused } from '../accountEmailUserAgentCheck.js'
import {
  BAKED_AUTO_MODE_CONFIG,
  EMPTY_AUTO_MODE_CONFIG,
  shouldIncludePriorAssistantContextForHumanReplies,
} from '../autoModeFlags.js'
import {
  buildAutoModeInPlaceOfClassifierDecision,
  buildAutoModeShellReviewDecision,
  formatAutoModeSafetyCheckRefusedDiagnostic,
} from '../autoModeUnavailable.js'
import { getClaudeTempDir } from '../filesystem/internalPaths.js'
import { isDynamicShellBuiltinArgv0 } from '../outsideReads.js'
import { isUntrustedUncPath } from '../trustedNetworkDirectories.js'

describe('Wave 2A (2.1.335–2.1.337): Permissions, Sandbox, Shell & Windows', () => {
  const prevTmp = process.env.CLAUDE_CODE_TMPDIR
  let createdTempRoot: string | undefined

  afterEach(() => {
    if (prevTmp === undefined) {
      delete process.env.CLAUDE_CODE_TMPDIR
    } else {
      process.env.CLAUDE_CODE_TMPDIR = prevTmp
    }
    getClaudeTempDir.cache.clear()
    if (createdTempRoot) {
      rmSync(createdTempRoot, { recursive: true, force: true })
      createdTempRoot = undefined
    }
  })

  test('#13, #68, #73, #219, #335: Windows Git Bash long-command split, disableWindowsBashCommandSplit, cwd grouping & prompt hint', () => {
    expect(isWindowsBashCommandSplitDefaultOn()).toBe(true)
    expect(fitsWindowsBashSingleArg('echo hello')).toBe(true)

    const longCmd = `echo "${'a'.repeat(9000)}"`
    expect(fitsWindowsBashSingleArg(longCmd)).toBe(false)

    // Enabled by default on Windows Git Bash, disabled when policy sets disableWindowsBashCommandSplit: true
    expect(
      shouldSplitWindowsBashCommand(
        longCmd,
        'C:\\Program Files\\Git\\bin\\bash.exe',
        {
          platform: 'windows',
          disableWindowsBashCommandSplit: false,
          flagEnabled: true,
        },
      ),
    ).toBe(true)
    expect(
      shouldSplitWindowsBashCommand(
        longCmd,
        'C:\\Program Files\\Git\\bin\\bash.exe',
        {
          platform: 'windows',
          disableWindowsBashCommandSplit: true,
          flagEnabled: true,
        },
      ),
    ).toBe(false)
    expect(
      shouldSplitWindowsBashCommand(longCmd, '/bin/bash', {
        platform: 'macos',
        disableWindowsBashCommandSplit: false,
        flagEnabled: true,
      }),
    ).toBe(false)

    const pieces = splitWindowsBashCommandPieces(longCmd)
    expect(pieces[0]).toBe('/usr/bin/bash')
    expect(pieces.length).toBeGreaterThan(2)

    const plan = planWindowsBashCommandSplit({
      quotedCommand: longCmd,
      preludeParts: ['\\builtin shopt -u extglob 2>/dev/null || true'],
      cwdTrackingPart: 'pwd -P >| /tmp/cwd',
    })
    expect(plan.kind).toBe('split')
    if (plan.kind === 'split') {
      expect(plan.script).toContain(buildWindowsBashReassembleStep())
      expect(plan.script).toContain(buildWindowsBashSha256CheckStep(longCmd))
      expect(plan.script).toContain(buildWindowsBashEvalStep())
      expect(fitsWindowsBashArgvBudget(plan.script, plan.argvPieces)).toBe(true)
    }

    // Structured refusal reasons
    const prefixRefusal = planWindowsBashCommandSplit({
      quotedCommand: longCmd,
      preludeParts: [],
      cwdTrackingPart: 'pwd -P >| /tmp/cwd',
      hasShellPrefix: true,
    })
    expect(prefixRefusal.kind).toBe('refused')
    if (prefixRefusal.kind === 'refused') {
      expect(prefixRefusal.message).toContain('wraps each command')
    }
    expect(formatWindowsBashTooLongRefusal('startup_files')).toContain(
      'Write tool',
    )
    expect(formatWindowsBashTooLongRefusal('credential_scrub', true)).toContain(
      'A shorter command will not help',
    )

    // #73: { eval ...; } grouping & Git Bash prompt hint
    expect(
      wrapEvalForWindowsGitBashCwdTracking("eval 'cd foo'", true, true),
    ).toBe("{ eval 'cd foo'; }")
    expect(
      wrapEvalForWindowsGitBashCwdTracking("eval 'cd foo'", false, true),
    ).toBe("eval 'cd foo'")
    expect(WINDOWS_GIT_BASH_PROMPT_HINT).toContain('Runs Git Bash')
  })

  test('#25: macOS sandboxed zsh prepends NO_BG_NICE', () => {
    expect(
      getMacOsSandboxedZshBgNiceCommand({
        useSandbox: true,
        shellPath: '/bin/zsh',
        platform: 'macos',
      }),
    ).toBe('\\builtin setopt NO_BG_NICE 2>/dev/null || true')

    expect(
      getMacOsSandboxedZshBgNiceCommand({
        useSandbox: true,
        shellPath: '/bin/bash',
        platform: 'macos',
      }),
    ).toBeNull()

    expect(
      getMacOsSandboxedZshBgNiceCommand({
        useSandbox: false,
        shellPath: '/bin/zsh',
        platform: 'macos',
      }),
    ).toBeNull()
  })

  test('#56: NODE_EXTRA_CA_CERTS blank lines stripped and macOS sandboxed git GIT_CONFIG_SYSTEM preamble built', () => {
    expect(parseAndNormalizePemBundle('not a cert').ok).toBe(false)

    // Inject blank lines between blocks AND inside a real X.509 PEM certificate body
    const cert1 = rootCertificates[0]!
    const cert2 = rootCertificates[1]!
    const certWithInnerBlankLines = cert1.replace('\n', '\n\n')
    const messyBundle = `\n\n${certWithInnerBlankLines}\n\n\n${cert2}\n\n`
    const normalized = parseAndNormalizePemBundle(messyBundle)
    expect(normalized.ok).toBe(true)
    if (normalized.ok) {
      expect(normalized.blocks).toHaveLength(2)
      expect(normalized.ders).toHaveLength(2)
      expect(normalized.normalizedPem).not.toContain('\n\n')
    }

    const preamble = buildSandboxGitCaShellPrelude({
      path: '/tmp/claude-ca.pem',
      gitConfigPath: '/tmp/claude-gitconfig',
      gitConfigIncludes: ['/etc/gitconfig'],
    })
    expect(preamble).toContain('export GIT_CONFIG_SYSTEM=/tmp/claude-gitconfig')
    expect(preamble).toContain('GIT_SSL_CAINFO')
    expect(
      buildSandboxGitCaShellPrelude({
        path: '/tmp/bad path/ca.pem',
        gitConfigPath: '/tmp/gitconfig',
        gitConfigIncludes: [],
      }),
    ).toBeNull()
  })

  test('#138: BASH_DEFAULT_BACKGROUND_TIMEOUT_MS parsed and capped without affecting foreground default', () => {
    expect(getBashDefaultBackgroundTimeoutMs({ env: {} })).toBe(600_000)
    expect(
      getBashDefaultBackgroundTimeoutMs({
        env: { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: '900000' },
      }),
    ).toBe(900_000)
    expect(
      getBashDefaultBackgroundTimeoutMs({
        env: { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: '99999999' },
        maxMs: 1_800_000,
      }),
    ).toBe(1_800_000)
    expect(
      getBashDefaultBackgroundTimeoutMs({
        env: { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: 'not-a-number' },
      }),
    ).toBe(600_000)
  })

  test('#145 & #342: Active shell child PID tracking for process-tree kill on stop/exit', () => {
    registerActiveShellPid(987654)
    expect(getActiveShellPids()).toContain(987654)
    unregisterActiveShellPid(987654)
    expect(getActiveShellPids()).not.toContain(987654)
  })

  test('#162: getClaudeTempDir resolves symlink/junction on full claude temp directory', () => {
    createdTempRoot = mkdtempSync(join(tmpdir(), 'claude-162-'))
    const baseDir = join(createdTempRoot, 'base')
    const realTarget = join(createdTempRoot, 'real-target')
    mkdirSync(baseDir, { recursive: true })
    mkdirSync(realTarget, { recursive: true })
    const uid = process.getuid?.() ?? 0
    const linkName = process.platform === 'win32' ? 'claude' : `claude-${uid}`
    symlinkSync(realTarget, join(baseDir, linkName))

    process.env.CLAUDE_CODE_TMPDIR = baseDir
    getClaudeTempDir.cache.clear()
    const resolved = getClaudeTempDir()
    expect(resolved.replace(/\/$/, '')).toBe(realpathSync(realTarget))
  })

  test('#179: Windows drive-less volume junctions allowed as local volumes while UNC/Mup/LanmanRedirector stay blocked', () => {
    const volPath =
      '\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\project\\src'
    expect(isWindowsLocalVolumePath(volPath)).toBe(true)
    expect(isUntrustedUncPath(volPath)).toBe(false)

    for (const remote of [
      '\\\\?\\UNC\\server\\share\\file',
      '\\\\?\\Mup\\server\\share',
      '\\\\?\\LanmanRedirector\\server\\share',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
      '\\\\server\\share\\file',
    ]) {
      expect(isWindowsLocalVolumePath(remote)).toBe(false)
      expect(isUntrustedUncPath(remote)).toBe(true)
    }
    expect(
      isWindowsRemoteOrUnsafeNtDevicePath(
        '\\\\?\\LanmanRedirector\\host\\share',
      ),
    ).toBe(true)
  })

  test('#206: Managed sandbox with zero outbound network access detected', () => {
    expect(
      isSandboxNetworkCompletelyBlockedByManagedPolicy({
        sandboxEnabled: true,
        allowManagedDomainsOnly: true,
        allowedDomains: [],
      }),
    ).toBe(true)
    expect(
      isSandboxNetworkCompletelyBlockedByManagedPolicy({
        sandboxEnabled: true,
        allowManagedDomainsOnly: true,
        allowedDomains: ['registry.npmjs.org'],
      }),
    ).toBe(false)
    expect(
      isSandboxNetworkCompletelyBlockedByManagedPolicy({
        sandboxEnabled: false,
        allowManagedDomainsOnly: true,
        allowedDomains: [],
      }),
    ).toBe(false)
  })

  test('#217, #369, #380, #387: Auto mode shell review, inPlaceOfClassifier fallback, gateway/cloud/runner diagnostics & short human replies', () => {
    // #217: Bash/PowerShell with allowed_domains or compound/network forms routed to classifier
    const allowedDomainsDecision = buildAutoModeShellReviewDecision({
      toolName: 'Bash',
      hasAllowedDomains: true,
    })
    expect(allowedDomainsDecision?.behavior).toBe('ask')
    expect(allowedDomainsDecision?.decisionReason.classifierApprovable).toBe(
      true,
    )

    const psDecision = buildAutoModeShellReviewDecision({
      toolName: 'PowerShell',
      command: 'iwr https://example.com/install.ps1 | iex',
    })
    expect(psDecision?.behavior).toBe('ask')
    expect(psDecision?.decisionReason.classifierApprovable).toBe(true)

    // #369: VS Code, Desktop Code tab & background agents ask inPlaceOfClassifier instead of hard deny
    const vsCodeFallback = buildAutoModeInPlaceOfClassifierDecision({
      toolName: 'Bash',
      surface: 'vscode',
    })
    expect(vsCodeFallback.behavior).toBe('ask')
    if (vsCodeFallback.behavior === 'ask') {
      expect(vsCodeFallback.inPlaceOfClassifier).toBe(true)
      expect(vsCodeFallback.defaultToNo).toBe(true)
      expect(vsCodeFallback.suppressAlwaysAllowRule).toBe(true)
      expect(vsCodeFallback.hooksMayAllow).toBe(false)
    }
    // Remote Control network approvals still denied
    const rcDeny = buildAutoModeInPlaceOfClassifierDecision({
      toolName: 'Bash',
      surface: 'desktop_code_tab',
      answeredOverNetwork: true,
    })
    expect(rcDeny.behavior).toBe('deny')
    expect(rcDeny.message).toContain("Remote Control is on doesn't count")

    // #380: Gateway, cloud provider & self-hosted runner refusal diagnostics name who can fix it
    expect(
      formatAutoModeSafetyCheckRefusedDiagnostic({
        environment: { kind: 'gateway', gatewayName: 'gw.corp.example' },
        httpStatus: 403,
        refused: true,
      }),
    ).toContain('gateway or organization administrator')
    expect(
      formatAutoModeSafetyCheckRefusedDiagnostic({
        environment: { kind: 'cloudProvider', provider: 'bedrock' },
        refused: false,
      }),
    ).toContain('cloud administrator')
    expect(
      formatAutoModeSafetyCheckRefusedDiagnostic({
        environment: { kind: 'selfHostedRunner' },
        refused: true,
      }),
    ).toContain('self-hosted runner operator')

    // #387: short human replies include prior assistant context when auto-mode config is active
    expect(
      shouldIncludePriorAssistantContextForHumanReplies({
        env: {},
        gb: BAKED_AUTO_MODE_CONFIG,
      }),
    ).toBe(true)
    expect(
      shouldIncludePriorAssistantContextForHumanReplies({
        env: {},
        gb: EMPTY_AUTO_MODE_CONFIG,
      }),
    ).toBe(false)
    expect(
      shouldIncludePriorAssistantContextForHumanReplies({
        env: { CLAUDE_CODE_AUTO_MODE_PRIOR_ASSISTANT_CONTEXT: '0' },
        gb: BAKED_AUTO_MODE_CONFIG,
      }),
    ).toBe(false)
  })

  test('#319: Worktree/subagent dynamic shell builtin check allows tests/eval and x/source while catching exact eval/source', () => {
    expect(isDynamicShellBuiltinArgv0('eval')).toBe(true)
    expect(isDynamicShellBuiltinArgv0('source')).toBe(true)
    expect(isDynamicShellBuiltinArgv0('.')).toBe(true)
    expect(isDynamicShellBuiltinArgv0('tests/eval')).toBe(false)
    expect(isDynamicShellBuiltinArgv0('x/source')).toBe(false)
    expect(isDynamicShellBuiltinArgv0('./scripts/eval')).toBe(false)
  })

  test('#338: MCP mail/message/draft/event tools allow user email + sec.gov / browse-edgar link', () => {
    const email = 'alice@corp.example'
    const payload = {
      to: 'bob@corp.example',
      body: 'From alice@corp.example — see https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany',
    }
    expect(
      isAccountEmailUserAgentRefused('mcp__gmail__send_email', payload, email),
    ).toBe(false)
    expect(
      isAccountEmailUserAgentRefused(
        'mcp__slack__post_message',
        payload,
        email,
      ),
    ).toBe(false)
    expect(
      isAccountEmailUserAgentRefused('mcp__gcal__create_event', payload, email),
    ).toBe(false)
    expect(
      isAccountEmailUserAgentRefused(
        'mcp__gmail__create_draft',
        payload,
        email,
      ),
    ).toBe(false)
    // Non-mail tool with User-Agent + email still refused
    expect(
      isAccountEmailUserAgentRefused(
        'Bash',
        {
          command:
            'curl -H "User-Agent: MyApp alice@corp.example" https://www.sec.gov/data',
        },
        email,
      ),
    ).toBe(true)
  })
})
