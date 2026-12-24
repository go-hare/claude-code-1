/**
 * Wave 357 (2.1.346–2.1.357) Lane A4 tests:
 * - CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP & CLAUDE_CONFIG_DIR literal ~ warning
 * - MEMORY.md 200-line / 25 KB limit warning + /status line
 * - /diff multi-repo tabs & #221 new-file extra blank line fix
 * - /code-review --stack, --include-nits, --include-pre-existing & #395 mistyped flag validation
 * - GlobalConfig reduceMotion & wheelScrollAccelerationEnabled defaults
 * - Self-hosted runner secret rotation, --hide-token-from-sandbox, /healthz, /metrics
 * - #329 setup-token unbroken line, #372 AskUserQuestion paste, #452 undo, #33 queued /clear, #294 account switch
 */
import { describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildPrompt,
  CODE_REVIEW_VALID_FLAGS,
  codeReview,
  formatUnknownCodeReviewFlagsError,
  parseCodeReviewArgs,
} from '../../commands/codeReview.js'
import { formatSetupTokenForTerminal } from '../../components/ConsoleOAuthFlow.js'
import {
  countFileLinesWithoutTrailingBlank,
  formatDiffRepoTabLabels,
  normalizeNewFileHunks,
  resolveDiffRepositories,
  turnDiffToDiffData,
} from '../../components/diff/DiffDialog.js'
import { sanitizeAskUserQuestionAnswerPaste } from '../../components/permissions/AskUserQuestionPermissionRequest/QuestionView.js'
import {
  isQueuedSlashCommand,
  shouldPopSingleQueuedCommand,
} from '../../components/PromptInput/promptInput/usePromptSubmit.js'
import {
  checkMemoryEntrypointLimit,
  formatMemoryEntrypointLimitWarning,
  getAutoMemoryEntrypointStartupWarning,
  MEMORY_ENTRYPOINT_WARN_MAX_BYTES,
  MEMORY_ENTRYPOINT_WARN_MAX_LINES,
} from '../../memdir/memdir.js'
import {
  createRunnerHealthState,
  observeSessionQueueWait,
  readLinuxMemorySnapshot,
  recordPollFailure,
  recordPollSuccess,
  renderPrometheusMetrics,
  setEnvironmentSecretExpiration,
  startHealthServer,
  updateLinuxMemoryMetrics,
} from '../../self-hosted-runner/healthMetrics.js'
import {
  createEnvironmentSecretRotator,
  formatRootHelp,
  parseRootArgs,
} from '../../self-hosted-runner/rootRunner.js'
import {
  applyHideTokenFromSandboxEnv,
  createSandboxStandinToken,
  SANDBOX_STANDIN_SESSION_TOKEN_PREFIX,
} from '../../self-hosted-runner/sessionChild.js'
import {
  evaluateSessionOwnerMismatch,
  isExpiredClaudeAiWithConfiguredFallback,
} from '../accountSwitch.js'
import {
  getDefaultWheelScrollAccelerationEnabled,
  GLOBAL_CONFIG_KEYS,
} from '../config/schema.js'
import {
  _getConfigForTesting,
  getUnexpandedClaudeConfigDirWarning,
  isRestoreConfigFromBackupEnabled,
  tryRestoreConfigFromBackup,
  warnIfUnexpandedClaudeConfigDir,
} from '../config/storage.js'
import { buildAutoMemoryLimitStatusLine } from '../status.js'

describe('Wave 357 Item 1: CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP & CLAUDE_CONFIG_DIR ~ warning', () => {
  test('restores damaged config from newest valid backup in non-interactive throwOnInvalid mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wave357-cfg-'))
    const origRestoreEnv = process.env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP
    const origConfigDir = process.env.CLAUDE_CONFIG_DIR
    try {
      const configDir = join(dir, 'claude-cfg')
      const backupDir = join(configDir, 'backups')
      mkdirSync(backupDir, { recursive: true })
      process.env.CLAUDE_CONFIG_DIR = configDir
      process.env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP = '1'

      const configFile = join(dir, '.claude.json')
      // Corrupt primary file
      writeFileSync(configFile, '{"numStartups": broken json!!!', 'utf8')
      // Older valid backup + newer corrupt backup -> must pick the valid one
      writeFileSync(
        join(backupDir, '.claude.json.backup.1700000001000'),
        JSON.stringify({ numStartups: 42, theme: 'light' }),
        'utf8',
      )
      writeFileSync(
        join(backupDir, '.claude.json.backup.1700000002000'),
        '{not valid json',
        'utf8',
      )

      expect(isRestoreConfigFromBackupEnabled()).toBe(true)
      const restored = _getConfigForTesting(
        configFile,
        () => ({ numStartups: 0, theme: 'dark' }),
        true,
      )
      expect(restored.numStartups).toBe(42)
      expect(restored.theme).toBe('light')

      // Direct helper returns backup path
      writeFileSync(configFile, '{damaged', 'utf8')
      const direct = tryRestoreConfigFromBackup(configFile, () => ({
        numStartups: 0,
      }))
      expect(direct.restored).toBe(true)
      if (direct.restored) {
        expect(direct.config.numStartups).toBe(42)
        expect(direct.backupPath).toContain('.claude.json.backup.1700000001000')
      }
    } finally {
      if (origRestoreEnv === undefined) {
        delete process.env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP
      } else {
        process.env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP = origRestoreEnv
      }
      if (origConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = origConfigDir
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('emits startup warning when CLAUDE_CONFIG_DIR begins with literal ~', () => {
    expect(
      getUnexpandedClaudeConfigDirWarning({ CLAUDE_CONFIG_DIR: '~/.claude' }),
    ).toContain("~ isn't expanded")
    expect(
      getUnexpandedClaudeConfigDirWarning({ CLAUDE_CONFIG_DIR: '~' }),
    ).toContain('CLAUDE_CONFIG_DIR needs a full path')
    expect(
      getUnexpandedClaudeConfigDirWarning({
        CLAUDE_CONFIG_DIR: '/Users/alice/.claude',
      }),
    ).toBeNull()

    const emitted: string[] = []
    const warn = warnIfUnexpandedClaudeConfigDir(
      { CLAUDE_CONFIG_DIR: '~/.claude-work' },
      line => emitted.push(line),
    )
    expect(warn).not.toBeNull()
    expect(emitted.length).toBe(1)
    expect(emitted[0]).toContain('CLAUDE_CONFIG_DIR')
  })
})

describe('Wave 357 Item 2: MEMORY.md 200-line / 25 KB limit warning & /status line', () => {
  test('detects >200 lines and >25KB (25*1024 bytes) and formats startup + /status warnings', () => {
    expect(MEMORY_ENTRYPOINT_WARN_MAX_LINES).toBe(200)
    expect(MEMORY_ENTRYPOINT_WARN_MAX_BYTES).toBe(25 * 1024)

    const okContent = Array.from({ length: 200 }, (_, i) => `- item ${i}`).join(
      '\n',
    )
    expect(checkMemoryEntrypointLimit(okContent).exceedsLimit).toBe(false)

    const overLines = Array.from({ length: 205 }, (_, i) => `- item ${i}`).join(
      '\n',
    )
    const lineStatus = checkMemoryEntrypointLimit(overLines)
    expect(lineStatus.exceedsLines).toBe(true)
    expect(lineStatus.exceedsBytes).toBe(false)
    expect(formatMemoryEntrypointLimitWarning(lineStatus)).toContain(
      '205 lines',
    )

    const overBytes = 'x'.repeat(25 * 1024 + 10)
    const byteStatus = checkMemoryEntrypointLimit(overBytes)
    expect(byteStatus.exceedsLines).toBe(false)
    expect(byteStatus.exceedsBytes).toBe(true)
    expect(formatMemoryEntrypointLimitWarning(byteStatus)).toContain(
      'MEMORY.md',
    )

    const dir = mkdtempSync(join(tmpdir(), 'wave357-mem-'))
    try {
      writeFileSync(join(dir, 'MEMORY.md'), overLines, 'utf8')
      const startupWarn = getAutoMemoryEntrypointStartupWarning(dir)
      const statusLine = buildAutoMemoryLimitStatusLine(dir)
      expect(startupWarn).toContain('200-line / 25KB')
      expect(statusLine).toBe(startupWarn)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Wave 357 Item 3: /diff multi-repo tabs & #221 new-file line count fix', () => {
  test('resolves multi-repo tabs and keeps long / same-basename repo names distinct', () => {
    const labels = formatDiffRepoTabLabels([
      '/workspace/team-a/service',
      '/workspace/team-b/service',
      '/workspace/very-long-organization-prefix-frontend',
      '/workspace/very-long-organization-prefix-backend',
    ])
    expect(labels.map(t => t.label)).toEqual([
      'team-a/service',
      'team-b/service',
      expect.stringContaining('frontend'),
      expect.stringContaining('backend'),
    ])
    expect(new Set(labels.map(t => t.label)).size).toBe(4)

    const repos = resolveDiffRepositories(
      '/repo/main/sub',
      ['/repo/other/pkg', '/not-a-repo'],
      dir =>
        dir.startsWith('/repo/main')
          ? '/repo/main'
          : dir.startsWith('/repo/other')
            ? '/repo/other'
            : null,
    )
    expect(repos.map(r => r.rootDir)).toEqual(['/repo/main', '/repo/other'])
  })

  test('#221: does not count an extra blank line for newly created files', () => {
    expect(countFileLinesWithoutTrailingBlank('line1\nline2\n')).toBe(2)
    expect(countFileLinesWithoutTrailingBlank('line1\nline2')).toBe(2)
    expect(countFileLinesWithoutTrailingBlank('')).toBe(0)

    const syntheticNewFileHunks = [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 3,
        lines: ['+const a = 1', '+const b = 2', '+'],
      },
    ]
    const norm = normalizeNewFileHunks(syntheticNewFileHunks, true)
    expect(norm.trailingBlankLineTrimmed).toBe(1)
    expect(norm.hunks[0]?.lines).toEqual(['+const a = 1', '+const b = 2'])
    expect(norm.hunks[0]?.newLines).toBe(2)

    const diffData = turnDiffToDiffData({
      turnIndex: 1,
      userPromptPreview: 'create file',
      timestamp: new Date().toISOString(),
      files: new Map([
        [
          'new.ts',
          {
            filePath: 'new.ts',
            isNewFile: true,
            linesAdded: 3,
            linesRemoved: 0,
            hunks: syntheticNewFileHunks,
          },
        ],
      ]),
      stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 0 },
    })
    expect(diffData.files[0]?.linesAdded).toBe(2)
    expect(diffData.stats?.linesAdded).toBe(2)
  })
})

describe('Wave 357 Item 4: /code-review --stack & #395 mistyped flag validation', () => {
  test('parses --stack, --include-nits, --include-pre-existing, --comment and reflects in prompt', () => {
    const parsed = parseCodeReviewArgs(
      'high --stack --include-nits --include-pre-existing --comment 123',
    )
    expect(parsed.level).toBe('high')
    expect(parsed.stack).toBe(true)
    expect(parsed.includeNits).toBe(true)
    expect(parsed.includePreExisting).toBe(true)
    expect(parsed.comment).toBe(true)
    expect(parsed.target).toBe('123')
    expect(parsed.unknownFlags).toEqual([])
    expect(parsed.unknownFlagsError).toBeUndefined()

    const prompt = buildPrompt(
      parsed.level,
      parsed.target,
      parsed.comment,
      parsed.fix,
      '',
      '',
      '',
      undefined,
      undefined,
      false,
      '',
      {
        stack: parsed.stack,
        includeNits: parsed.includeNits,
        includePreExisting: parsed.includePreExisting,
      },
    )
    expect(prompt).toContain('--stack')
    expect(prompt).toContain('--include-nits')
    expect(prompt).toContain('--include-pre-existing')
  })

  test('#395: names mistyped flag (e.g. --fixx) alongside valid flags and rejects in getPromptForCommand', async () => {
    const parsed = parseCodeReviewArgs('--fixx src/a.ts')
    expect(parsed.unknownFlags).toEqual(['--fixx'])
    expect(parsed.unknownFlagsError).toContain('--fixx')
    for (const validFlag of CODE_REVIEW_VALID_FLAGS) {
      expect(parsed.unknownFlagsError).toContain(validFlag)
    }
    expect(formatUnknownCodeReviewFlagsError(['--fixx', '--stak'])).toContain(
      '--fixx, --stak',
    )

    await expect(
      codeReview.getPromptForCommand('--fixx', {
        options: { tools: [], commands: [] },
      } as never),
    ).rejects.toThrow('--fixx')
  })
})

describe('Wave 357 Item 5 (config schema): reduceMotion & wheelScrollAccelerationEnabled', () => {
  test('schema registers keys and defaults wheelScrollAccelerationEnabled false in Terminal.app, Ghostty, Rex', () => {
    expect(GLOBAL_CONFIG_KEYS).toContain('reduceMotion')
    expect(GLOBAL_CONFIG_KEYS).toContain('wheelScrollAccelerationEnabled')
    expect(
      getDefaultWheelScrollAccelerationEnabled({
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(false)
    expect(
      getDefaultWheelScrollAccelerationEnabled({ TERM_PROGRAM: 'ghostty' }),
    ).toBe(false)
    expect(
      getDefaultWheelScrollAccelerationEnabled({ TERM_PROGRAM: 'Rex' }),
    ).toBe(false)
    expect(
      getDefaultWheelScrollAccelerationEnabled({ TERM_PROGRAM: 'iTerm.app' }),
    ).toBe(true)
  })
})

describe('Wave 357 Item 6: Self-Hosted Runner upgrades (rotation, --hide-token-from-sandbox, /healthz, /metrics)', () => {
  test('secret rotation re-reads --environment-secret-file without restart on change or auth failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wave357-rot-'))
    try {
      const secretPath = join(dir, 'env-secret')
      writeFileSync(secretPath, 'sk-ant-env-initial\n', 'utf8')
      const rotatedValues: string[] = []
      const rotator = createEnvironmentSecretRotator({
        initialSecret: 'sk-ant-env-initial',
        secretFile: secretPath,
        onRotated: next => rotatedValues.push(next),
      })

      const first = await rotator.checkForRotation()
      expect(first.rotated).toBe(false)

      // Update file content + force read (simulating auth failure / file rotation)
      writeFileSync(secretPath, 'sk-ant-env-rotated-v2\n', 'utf8')
      const second = await rotator.checkForRotation({ forceRead: true })
      expect(second.rotated).toBe(true)
      expect(second.secret).toBe('sk-ant-env-rotated-v2')
      expect(rotator.getCurrentSecret()).toBe('sk-ant-env-rotated-v2')
      expect(rotatedValues).toEqual(['sk-ant-env-rotated-v2'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('--hide-token-from-sandbox parses flag and replaces raw session token with stand-in (non-Windows)', () => {
    const parsed = parseRootArgs(['--hide-token-from-sandbox'])
    expect(parsed.hideTokenFromSandbox).toBe(true)
    expect(
      parseRootArgs(['--hide-token-from-sandbox', 'false'])
        .hideTokenFromSandbox,
    ).toBe(false)
    expect(formatRootHelp()).toContain('--hide-token-from-sandbox')

    const rawToken = 'sk-ant-real-session-secret-token'
    const standin = createSandboxStandinToken('sess-123')
    expect(standin.startsWith(SANDBOX_STANDIN_SESSION_TOKEN_PREFIX)).toBe(true)
    expect(standin).not.toContain(rawToken)

    const masked = applyHideTokenFromSandboxEnv(
      {
        CLAUDE_CODE_SESSION_ACCESS_TOKEN: rawToken,
        ANTHROPIC_AUTH_TOKEN: rawToken,
        PATH: '/usr/bin',
      },
      { enabled: true, sessionId: 'sess-123', rawToken, platform: 'linux' },
    )
    expect(masked.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN).toBe(standin)
    expect(masked.env.ANTHROPIC_AUTH_TOKEN).toBe(standin)
    expect(masked.env.CLAUDE_CODE_HIDE_TOKEN_FROM_SANDBOX).toBe('1')

    // Windows is not supported -> unchanged
    const winResult = applyHideTokenFromSandboxEnv(
      { CLAUDE_CODE_SESSION_ACCESS_TOKEN: rawToken },
      { enabled: true, sessionId: 'sess-123', rawToken, platform: 'win32' },
    )
    expect(winResult.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN).toBe(rawToken)
  })

  test('GET /healthz includes connected + last_error and GET /metrics exposes low-memory, queue wait, and secret expiry', async () => {
    const state = createRunnerHealthState({
      runnerId: 'runner-wave357',
      version: '2.1.357',
      clientLabel: 'host-1',
      capacity: 2,
    })

    // Linux low-memory snapshot calculation (cgroup min vs /proc/meminfo)
    const snap = readLinuxMemorySnapshot({
      platform: 'linux',
      lowThresholdBytes: 512 * 1024 * 1024,
      readTextSync: path => {
        if (path === '/proc/meminfo')
          return 'MemTotal: 8000000 kB\nMemAvailable: 2097152 kB\n'
        if (path === '/sys/fs/cgroup/memory.max')
          return String(1024 * 1024 * 1024)
        if (path === '/sys/fs/cgroup/memory.current')
          return String(800 * 1024 * 1024)
        throw new Error('ENOENT')
      },
    })
    expect(snap).not.toBeNull()
    expect(snap!.availableBytes).toBe(224 * 1024 * 1024)
    expect(snap!.isLowMemory).toBe(true)

    updateLinuxMemoryMetrics(state, snap!)
    observeSessionQueueWait(state, 3.5)
    setEnvironmentSecretExpiration(state, 1893456000)
    recordPollFailure(state, '502 Bad Gateway')

    const server = startHealthServer(0, state, () => {}, '127.0.0.1')
    try {
      await new Promise<void>(resolve => {
        if (server.listening) resolve()
        else server.once('listening', () => resolve())
      })
      const port = state.listeningOn!

      const h1 = (await (
        await fetch(`http://127.0.0.1:${port}/healthz`)
      ).json()) as {
        connected: boolean
        last_error: string | null
      }
      expect(h1.connected).toBe(false)
      expect(h1.last_error).toBe('502 Bad Gateway')

      recordPollSuccess(state)
      const h2 = (await (
        await fetch(`http://127.0.0.1:${port}/healthz`)
      ).json()) as {
        connected: boolean
        last_error: string | null
      }
      expect(h2.connected).toBe(true)
      expect(h2.last_error).toBeNull()

      const metricsText = await (
        await fetch(`http://127.0.0.1:${port}/metrics`)
      ).text()
      expect(metricsText).toContain(
        'claude_code_self_hosted_runner_session_queue_wait_seconds_count 1',
      )
      expect(metricsText).toContain(
        'claude_code_self_hosted_runner_session_queue_wait_seconds_sum 3.5',
      )
      expect(metricsText).toContain(
        'claude_code_self_hosted_runner_environment_secret_expiration_timestamp_seconds 1893456000',
      )
      expect(metricsText).toContain(
        `claude_code_self_hosted_runner_memory_available_bytes ${224 * 1024 * 1024}`,
      )
      expect(metricsText).toContain(
        'claude_code_self_hosted_runner_memory_low 1',
      )

      // Direct render also omits secret expiry when null (e.g. work order)
      setEnvironmentSecretExpiration(state, null)
      const rendered = renderPrometheusMetrics(state)
      expect(rendered).not.toContain(
        'environment_secret_expiration_timestamp_seconds 1893456000',
      )
    } finally {
      server.close()
    }
  })
})

describe('Wave 357 Bug Fixes: #329, #372, #33, #294', () => {
  test('#329: setup-token formats token without mid-token line breaks', () => {
    const longToken = `sk-ant-oat01-${'a'.repeat(140)}`
    expect(formatSetupTokenForTerminal(longToken)).toBe(longToken)
    expect(
      formatSetupTokenForTerminal(
        `${longToken.slice(0, 40)}\n${longToken.slice(40)}`,
      ),
    ).toBe(longToken)
    expect(formatSetupTokenForTerminal(longToken)).not.toContain('\n')
  })

  test('#372: AskUserQuestion multi-line paste preserves newlines without replacement char', () => {
    expect(
      sanitizeAskUserQuestionAnswerPaste(
        'line 1\r\nline 2\rline 3\uFFFD\nline 4',
      ),
    ).toBe('line 1\nline 2\nline 3\nline 4')
  })

  test('#33: Up-arrow after queued /clear + message keeps slash command separate', () => {
    expect(isQueuedSlashCommand({ value: '/clear', mode: 'prompt' })).toBe(true)
    expect(isQueuedSlashCommand({ value: 'ls -la', mode: 'bash' })).toBe(false)
    expect(isQueuedSlashCommand({ value: 'fix the bug', mode: 'prompt' })).toBe(
      false,
    )
    expect(
      shouldPopSingleQueuedCommand([
        { value: '/clear', mode: 'prompt' },
        { value: 'fix the bug', mode: 'prompt' },
      ]),
    ).toBe(true)
    expect(
      shouldPopSingleQueuedCommand([
        { value: 'first note', mode: 'prompt' },
        { value: 'second note', mode: 'prompt' },
      ]),
    ).toBe(false)
  })

  test('#294: expired claude.ai OAuth with configured Console API key/profile does not falsely trigger account mismatch', () => {
    const claudeAiSession = {
      authKind: 'claudeai' as const,
      accountUuid: 'acct-1',
      organizationUuid: 'org-1',
    }
    const apiKeyFallback = {
      authKind: 'apiKey' as const,
      organizationUuid: 'org-console',
    }

    expect(
      isExpiredClaudeAiWithConfiguredFallback({
        sessionOwner: claudeAiSession,
        currentOwner: apiKeyFallback,
        claudeAiLoginExpired: true,
        hasConfiguredApiKeyOrProfile: true,
      }),
    ).toBe(true)

    const suppressed = evaluateSessionOwnerMismatch({
      sessionId: 'sess-294',
      sessionOwner: claudeAiSession,
      currentOwner: apiKeyFallback,
      claudeAiLoginExpired: true,
      hasConfiguredApiKeyOrProfile: true,
    })
    expect(suppressed.mismatch).toBe(false)
    if (!suppressed.mismatch) {
      expect(suppressed.suppressedReason).toBe('expired_claudeai_with_fallback')
    }

    // Active (non-expired) mismatch still triggers account-switch protection
    const realMismatch = evaluateSessionOwnerMismatch({
      sessionId: 'sess-294',
      sessionOwner: claudeAiSession,
      currentOwner: apiKeyFallback,
      claudeAiLoginExpired: false,
      hasConfiguredApiKeyOrProfile: true,
    })
    expect(realMismatch.mismatch).toBe(true)
  })

  test('#452: PromptInput creates discrete immediate undo boundaries on paste, completion, and history pick and keeps undo live after dialogs', () => {
    const pasteSrc = readFileSync(
      join(
        import.meta.dir,
        '../../components/PromptInput/promptInput/usePromptPasteAndTruncation.tsx',
      ),
      'utf8',
    )
    const histSrc = readFileSync(
      join(
        import.meta.dir,
        '../../components/PromptInput/promptInput/usePromptHistoryAndTypeahead.tsx',
      ),
      'utf8',
    )
    const actionsSrc = readFileSync(
      join(
        import.meta.dir,
        '../../components/PromptInput/promptInput/usePromptActionsAndKeybindings.tsx',
      ),
      'utf8',
    )
    const promptSrc = readFileSync(
      join(import.meta.dir, '../../components/PromptInput/PromptInput.tsx'),
      'utf8',
    )

    expect(pasteSrc).toContain('{ immediate: true }')
    expect(histSrc).toContain('!isKeystroke ? { immediate: true } : undefined')
    expect(histSrc).toContain('handleTypeaheadInputChange')
    expect(actionsSrc).toContain('const previousState = undo();')
    expect(actionsSrc).not.toContain('if (canUndo) {')
    expect(promptSrc).not.toContain('onUndo: canUndo')
  })
})
