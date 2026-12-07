import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  getAdditionalDirectoriesForClaudeMd,
  getIsInteractive,
  setAdditionalDirectoriesForClaudeMd,
  setIsInteractive,
} from '../../bootstrap/state.js'
import {
  applyLeftOutStartupAddDirs,
  pruneDeclinedAddDirsFromPermissionContext,
  whyAddedFoldersCannotBeLeftOut,
} from '../../cli/main/permissionsAndTools.js'
import {
  clearGitStatusPrefetchForTesting,
  GIT_STATUS_SLOW_WAIT_MS,
  GIT_STATUS_TIMEOUT_MS,
  getEffectiveGitStatusBudgetMs,
  getGitStatusWithBudget,
  isGitStatusSlowBackoffActive,
  prefetchGitStatusForCompaction,
} from '../../context.js'
import { filterRefusedMessagesForApi } from '../../query/queryHelpers.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../types/message.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
} from '../../Tool.js'
import { createUserMessage } from '../messages.js'
import { isModelRetired } from '../model/deprecation.js'
import { getModelOptions } from '../model/modelOptions.js'
import {
  AUTO_ALLOWED_SANDBOX_REASON,
  getAutoModeShellRerouteSource,
  hasAnySafetyCheck,
  PIPELINE_READ_ONLY_ALLOWLIST_REASON,
  POWERSHELL_READ_ONLY_ALLOWED_REASON,
  READ_ONLY_COMMAND_ALLOWED_REASON,
} from '../permissions/nhoGates.js'
import { setMdmSettingsCache } from '../settings/mdm/settings.js'
import {
  applyRemoteSettingsConsentFreeIfEligible,
  isSandboxedNonInteractiveRemoteSettingsSkip,
  resetRemoteSettingsStateForTesting,
  setManagedSourceClassification,
  setVerifiedRemoteSettingsForTesting,
} from '../settings/remoteSettingsState.js'
import {
  getPartlyAppliedManagedSources,
  getSettingsForSource,
  getSkippedManagedSources,
  runRemoteSettingsLoadCycle,
} from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import {
  areSameInodeDirectories,
  BASH_FAILURE_DIAGNOSTIC_HINTS,
  buildWindowsGitBashPwdTrackingCommand,
  getBashFailureDiagnosticHint,
  getWindowsGitBashPathHintLines,
  planWindowsBashCommandSplit,
} from '../shell/windowsBashCommandSplit.js'
import { buildSettingSourcesProperties } from '../status.js'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..')

describe('Lane 1 Wave 337 P0 & P1 Alignment Fixes', () => {
  describe('#216 Startup --add-dir leave-out cleanup & whyAddedFoldersCannotBeLeftOut', () => {
    afterEach(() => {
      setAdditionalDirectoriesForClaudeMd([])
    })

    test('whyAddedFoldersCannotBeLeftOut enforces official gates', () => {
      expect(
        whyAddedFoldersCannotBeLeftOut({
          onboardingShown: true,
          isStdinTty: true,
          flagEnabled: true,
        }),
      ).toBe('first_run')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          isStdinTty: true,
          flagEnabled: false,
        }),
      ).toBe('switched_off')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          prompt: 'hello',
          isStdinTty: true,
          flagEnabled: true,
        }),
      ).toBe('prompt_given')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          isStdinTty: false,
          flagEnabled: true,
        }),
      ).toBe('prompt_given')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          agentChosen: true,
          isStdinTty: true,
          flagEnabled: true,
        }),
      ).toBe('agent_chosen')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          remoteSession: true,
          isStdinTty: true,
          flagEnabled: true,
        }),
      ).toBe('remote_session')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          inWorktree: true,
          isStdinTty: true,
          flagEnabled: true,
        }),
      ).toBe('in_worktree')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          isStdinTty: true,
          flagEnabled: true,
          env: { CLAUDE_CODE_RELAUNCH_FOLDERS_LEFT_OUT: '/tmp/foo' },
        }),
      ).toBe('already_restarted')
      expect(
        whyAddedFoldersCannotBeLeftOut({
          isStdinTty: true,
          flagEnabled: true,
          env: {},
        }),
      ).toBeUndefined()
    })

    test('pruneDeclinedAddDirsFromPermissionContext & applyLeftOutStartupAddDirs strip declined dirs from permissions and CLAUDE.md', async () => {
      const baseCtx = getEmptyToolPermissionContext()
      const ctxWithDirs: ToolPermissionContext = {
        ...baseCtx,
        additionalWorkingDirectories: new Map([
          ['/tmp/kept-dir', { path: '/tmp/kept-dir', source: 'cliArg' }],
          [
            '/tmp/declined-dir',
            { path: '/tmp/declined-dir', source: 'cliArg' },
          ],
        ]),
      }
      setAdditionalDirectoriesForClaudeMd([
        '/tmp/kept-dir',
        '/tmp/declined-dir',
      ])

      const prunedOnly = pruneDeclinedAddDirsFromPermissionContext(
        ctxWithDirs,
        ['/tmp/declined-dir'],
        '/',
      )
      expect(prunedOnly.additionalWorkingDirectories.has('/tmp/kept-dir')).toBe(
        true,
      )
      expect(
        prunedOnly.additionalWorkingDirectories.has('/tmp/declined-dir'),
      ).toBe(false)

      const { toolPermissionContext: finalCtx } =
        await applyLeftOutStartupAddDirs({
          toolPermissionContext: ctxWithDirs,
          keptAddDirs: ['/tmp/kept-dir'],
          declinedDirs: ['/tmp/declined-dir'],
          baseCwd: '/',
        })

      expect(finalCtx.additionalWorkingDirectories.has('/tmp/kept-dir')).toBe(
        true,
      )
      expect(
        finalCtx.additionalWorkingDirectories.has('/tmp/declined-dir'),
      ).toBe(false)
      expect(getAdditionalDirectoriesForClaudeMd()).toEqual(['/tmp/kept-dir'])
    })

    test('AddedFolderTrustPrompt uses official cancel labels ("No, start without it" / "No, exit")', () => {
      const addDirSrc = readFileSync(
        join(REPO_ROOT, 'src/commands/add-dir/add-dir.tsx'),
        'utf8',
      )
      expect(addDirSrc).toContain("'No, start without it'")
      expect(addDirSrc).toContain("'No, exit'")
    })
  })

  describe('#217 Auto-mode shell review & acceptEdits fast-path hardening', () => {
    test('getAutoModeShellRerouteSource detects sandbox and readOnly allow reasons for Bash/Monitor/PowerShell', () => {
      expect(
        getAutoModeShellRerouteSource('Bash', {
          behavior: 'allow',
          decisionReason: {
            type: 'other',
            reason: AUTO_ALLOWED_SANDBOX_REASON,
          },
        }),
      ).toBe('sandbox')
      expect(
        getAutoModeShellRerouteSource('Bash', {
          behavior: 'allow',
          decisionReason: {
            type: 'other',
            reason: READ_ONLY_COMMAND_ALLOWED_REASON,
          },
        }),
      ).toBe('readOnly')
      expect(
        getAutoModeShellRerouteSource('PowerShell', {
          behavior: 'allow',
          decisionReason: {
            type: 'other',
            reason: POWERSHELL_READ_ONLY_ALLOWED_REASON,
          },
        }),
      ).toBe('readOnly')
      expect(
        getAutoModeShellRerouteSource('PowerShell', {
          behavior: 'allow',
          decisionReason: {
            type: 'other',
            reason: PIPELINE_READ_ONLY_ALLOWLIST_REASON,
          },
        }),
      ).toBe('readOnly')
      expect(
        getAutoModeShellRerouteSource('Monitor', {
          behavior: 'allow',
          decisionReason: {
            type: 'subcommandResults',
            reasons: new Map([
              [
                'git status',
                {
                  behavior: 'allow',
                  decisionReason: {
                    type: 'other',
                    reason: READ_ONLY_COMMAND_ALLOWED_REASON,
                  },
                },
              ],
            ]),
          },
        }),
      ).toBe('readOnly')
      expect(
        getAutoModeShellRerouteSource('Read', {
          behavior: 'allow',
          decisionReason: {
            type: 'other',
            reason: READ_ONLY_COMMAND_ALLOWED_REASON,
          },
        }),
      ).toBeUndefined()
    })

    test('hasAnySafetyCheck detects top-level and nested safetyCheck reasons', () => {
      expect(hasAnySafetyCheck({ type: 'safetyCheck', reason: 'risky' })).toBe(
        true,
      )
      expect(
        hasAnySafetyCheck({
          type: 'subcommandResults',
          reasons: new Map([
            [
              'rm -rf /tmp/x',
              {
                behavior: 'ask',
                decisionReason: { type: 'safetyCheck', reason: 'removal' },
              },
            ],
          ]),
        }),
      ).toBe(true)
      expect(hasAnySafetyCheck({ type: 'other', reason: 'ok' })).toBe(false)
    })

    test('powershellPermissions emits read-only allowlist pipeline reason', () => {
      const psSrc = readFileSync(
        join(REPO_ROOT, 'src/tools/PowerShellTool/powershellPermissions.ts'),
        'utf8',
      )
      expect(psSrc).toContain(PIPELINE_READ_ONLY_ALLOWLIST_REASON)
    })
  })

  describe('#218 Curated modelPicker.options retired filter & active-model preservation', () => {
    const savedDisableRemap = process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP

    afterEach(() => {
      if (savedDisableRemap === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP
      } else {
        process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP = savedDisableRemap
      }
      resetRemoteSettingsStateForTesting()
      resetSettingsCache()
    })

    test('isModelRetired treats legacy-remapped Opus models as retired unless remap opt-out is set', () => {
      delete process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP
      expect(
        isModelRetired(
          'claude-opus-4-1',
          Date.parse('2026-01-01'),
          'firstParty',
        ),
      ).toBe(true)
      expect(
        isModelRetired(
          'claude-opus-4-0',
          Date.parse('2026-01-01'),
          'firstParty',
        ),
      ).toBe(true)

      process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP = '1'
      expect(
        isModelRetired(
          'claude-opus-4-1',
          Date.parse('2026-01-01'),
          'firstParty',
        ),
      ).toBe(false)
      // Past retirement date still retired even with remap opt-out
      expect(
        isModelRetired(
          'claude-3-5-haiku',
          Date.parse('2026-06-01'),
          'firstParty',
        ),
      ).toBe(true)
    })

    test('applyCuratedModelPickerOptions filters retired models while preserving active model', () => {
      setVerifiedRemoteSettingsForTesting({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            { model: 'claude-3-5-sonnet-20241022', label: 'Retired 3.5' },
            { model: 'claude-sonnet-4-6', label: 'Curated Sonnet 4.6' },
          ],
        },
        model: 'claude-custom-active-model',
      })
      resetSettingsCache()

      const opts = getModelOptions(false)
      const values = opts.map(o => o.value)
      expect(values).not.toContain('claude-3-5-sonnet-20241022')
      expect(values).toContain('claude-sonnet-4-6')
      expect(values).toContain('claude-custom-active-model')
    })
  })

  describe('#219 Windows Git Bash path-hint, diagnostic hints, pwd -PW, inode check & credential scrub', () => {
    test('getWindowsGitBashPathHintLines emits official Git Bash path guidance on win32', () => {
      const winLines = getWindowsGitBashPathHintLines({
        platform: 'win32',
        flagEnabled: true,
        readToolName: 'Read',
        writeToolName: 'Write',
      })
      expect(winLines.length).toBe(2)
      expect(winLines[1]).toContain('Git Bash converts `/tmp/...` and `/c/...`')
      expect(winLines[1]).toContain('Read or Write')

      expect(
        getWindowsGitBashPathHintLines({
          platform: 'darwin',
          flagEnabled: true,
        }),
      ).toEqual([])
      expect(
        getWindowsGitBashPathHintLines({
          platform: 'win32',
          flagEnabled: false,
        }),
      ).toEqual([])
    })

    test('getBashFailureDiagnosticHint handles windows_path, no_output, no_exit_status, and exit_124', () => {
      expect(
        getBashFailureDiagnosticHint(
          "FileNotFoundError: [Errno 2] No such file or directory: '/tmp/data.csv'",
          { code: 1, platform: 'windows', flagEnabled: true },
        ),
      ).toBe(BASH_FAILURE_DIAGNOSTIC_HINTS.windows_path)
      expect(
        getBashFailureDiagnosticHint(
          "Error: ENOENT: no such file or directory, open '/c/Users/test/a.txt'",
          { code: 1, platform: 'windows', flagEnabled: true },
        ),
      ).toBe(BASH_FAILURE_DIAGNOSTIC_HINTS.windows_path)
      expect(
        getBashFailureDiagnosticHint('   ', {
          code: 1,
          noExitStatus: true,
          flagEnabled: true,
        }),
      ).toBe(BASH_FAILURE_DIAGNOSTIC_HINTS.no_exit_status)
      expect(
        getBashFailureDiagnosticHint('', { code: 124, flagEnabled: true }),
      ).toBe(BASH_FAILURE_DIAGNOSTIC_HINTS.exit_124)
      expect(
        getBashFailureDiagnosticHint('', { code: 1, flagEnabled: true }),
      ).toBe(BASH_FAILURE_DIAGNOSTIC_HINTS.no_output)
      expect(
        getBashFailureDiagnosticHint('normal error message', {
          code: 1,
          platform: 'windows',
          flagEnabled: true,
        }),
      ).toBeUndefined()
    })

    test('buildWindowsGitBashPwdTrackingCommand emits official pwd -PW with fallback', () => {
      const cmd = buildWindowsGitBashPwdTrackingCommand("'/tmp/cwd-1'")
      expect(cmd).toBe(
        "{ case ${PWD-} in /?|/?/*|//*) false;; esac && pwd -PW 2>/dev/null >| '/tmp/cwd-1' || pwd -P >| '/tmp/cwd-1'; }",
      )
    })

    test('areSameInodeDirectories matches same (dev, ino) and rejects zero or mismatched inodes', async () => {
      expect(
        await areSameInodeDirectories('c:\\repo', 'C:\\repo', async () => ({
          dev: 10n,
          ino: 42n,
        })),
      ).toBe(true)
      expect(
        await areSameInodeDirectories('c:\\a', 'c:\\b', async p => ({
          dev: 10n,
          ino: p === 'c:\\a' ? 42n : 43n,
        })),
      ).toBe(false)
      expect(
        await areSameInodeDirectories('c:\\a', 'c:\\b', async () => ({
          dev: 10n,
          ino: 0n,
        })),
      ).toBe(false)
    })

    test('planWindowsBashCommandSplit refuses credential_scrub commands', () => {
      const plan = planWindowsBashCommandSplit({
        quotedCommand: "'echo hi'",
        preludeParts: [],
        cwdTrackingPart: 'pwd -P >| /tmp/cwd',
        hasShellPrefix: false,
        hasStartupFiles: false,
        scrubCredentialEnv: true,
      })
      expect(plan.kind).toBe('refused')
      if (plan.kind === 'refused') {
        expect(plan.reason).toBe('credential_scrub')
      }
    })
  })

  describe('#376 Refused-message filtering strips orphaned tool_result blocks & stamps refusedMessageId', () => {
    test('filterRefusedMessagesForApi strips refused assistant, orphaned tool_result user msgs, and keeps non-orphaned blocks', () => {
      const userPrompt = createUserMessage({ content: 'do work' })
      const refusedAssistant = {
        type: 'assistant',
        uuid: '11111111-1111-4111-8111-111111111111',
        message: {
          id: 'msg_refused_1',
          role: 'assistant',
          stop_reason: 'refusal',
          content: [
            { type: 'text', text: 'partial' },
            { type: 'tool_use', id: 'toolu_orphan_1', name: 'Bash', input: {} },
            { type: 'tool_use', id: 'toolu_orphan_2', name: 'Read', input: {} },
          ],
        },
      } as unknown as AssistantMessage
      const orphanOnlyUser = createUserMessage({
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_orphan_1',
            content: 'cancelled',
            is_error: true,
          },
        ],
      })
      const mixedUser = createUserMessage({
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_orphan_2',
            content: 'cancelled',
            is_error: true,
          },
          { type: 'text', text: 'keep this user note' },
        ],
      })
      const taggedNudge = createUserMessage({
        content: 'nudge',
        isMeta: true,
        refusedMessageId: 'msg_refused_1',
        refusalRetry: true,
      })
      expect(taggedNudge.refusedMessageId).toBe('msg_refused_1')
      expect(taggedNudge.refusalRetry).toBe(true)

      const input: Message[] = [
        userPrompt,
        refusedAssistant,
        orphanOnlyUser,
        mixedUser,
        taggedNudge,
      ]
      const filtered = filterRefusedMessagesForApi(input)
      expect(filtered).toHaveLength(2)
      expect(filtered[0]).toBe(userPrompt)
      const keptMixed = filtered[1] as UserMessage
      expect(Array.isArray(keptMixed.message.content)).toBe(true)
      expect(keptMixed.message.content).toEqual([
        { type: 'text', text: 'keep this user note' },
      ])
    })
  })

  describe('#314 Compaction git status prefetch start, in-flight await & slow-folder backoff reset', () => {
    beforeEach(() => {
      clearGitStatusPrefetchForTesting()
    })
    afterEach(() => {
      clearGitStatusPrefetchForTesting()
    })

    test('getGitStatusWithBudget awaits in-flight prefetch and compaction resets slow-folder backoff', async () => {
      // Trigger slow-folder backoff via timeout
      const timedOutVal = await getGitStatusWithBudget(
        15,
        () =>
          new Promise(resolve => setTimeout(() => resolve('too-slow'), 200)),
      )
      expect(timedOutVal).toBeNull()
      expect(isGitStatusSlowBackoffActive()).toBe(true)
      expect(getEffectiveGitStatusBudgetMs()).toBe(GIT_STATUS_SLOW_WAIT_MS)

      // Start compaction prefetch -> resets slow backoff and warms in-flight promise
      let callCount = 0
      prefetchGitStatusForCompaction(async () => {
        callCount++
        await new Promise(resolve => setTimeout(resolve, 25))
        return 'Current branch: main'
      })
      expect(isGitStatusSlowBackoffActive()).toBe(false)
      expect(getEffectiveGitStatusBudgetMs()).toBe(GIT_STATUS_TIMEOUT_MS)

      // Calling with ifMissing: true preserves the in-flight prefetch without re-fetching
      prefetchGitStatusForCompaction(
        async () => {
          callCount++
          return 'duplicate'
        },
        { ifMissing: true },
      )
      expect(callCount).toBe(1)

      // getGitStatusWithBudget awaits the in-flight prefetch directly
      const awaited = await getGitStatusWithBudget(500)
      expect(awaited).toBe('Current branch: main')
      expect(callCount).toBe(1)
    })

    test('compactConversation initiates prefetchGitStatusForCompaction at start', () => {
      const compactSrc = readFileSync(
        join(REPO_ROOT, 'src/services/compact/compact.ts'),
        'utf8',
      )
      expect(compactSrc).toContain('prefetchGitStatusForCompaction()')
    })
  })

  describe('#127, #139, #196, #203 Settings, Status & Sandboxed Print Skip', () => {
    const savedEnv: Record<string, string | undefined> = {}
    let savedIsInteractive = false
    const envKeys = [
      'AWS_BEARER_TOKEN_BEDROCK',
      'ANTHROPIC_FOUNDRY_API_KEY',
      'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
      'SANDBOX_RUNTIME',
      'CLAUDE_CODE_SANDBOXED',
    ]

    beforeEach(() => {
      savedIsInteractive = getIsInteractive()
      for (const k of envKeys) {
        savedEnv[k] = process.env[k]
        delete process.env[k]
      }
      resetRemoteSettingsStateForTesting()
      setMdmSettingsCache(
        { settings: {}, errors: [] },
        { settings: {}, errors: [] },
      )
      resetSettingsCache()
      setIsInteractive(true)
    })

    afterEach(() => {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k]
        else process.env[k] = savedEnv[k]
      }
      resetRemoteSettingsStateForTesting()
      setMdmSettingsCache(
        { settings: {}, errors: [] },
        { settings: {}, errors: [] },
      )
      resetSettingsCache()
      setIsInteractive(savedIsInteractive)
    })

    test('#127 clears conflicting local credential keys in winner.env for custom 3P proxy base URLs', () => {
      process.env.AWS_BEARER_TOKEN_BEDROCK = 'secret-bedrock-token'
      process.env.ANTHROPIC_FOUNDRY_API_KEY = 'secret-foundry-key'
      process.env.ANTHROPIC_FOUNDRY_AUTH_TOKEN = 'secret-foundry-token'

      setVerifiedRemoteSettingsForTesting({
        env: {
          ANTHROPIC_BEDROCK_BASE_URL: 'https://proxy.corp.example/bedrock',
          ANTHROPIC_FOUNDRY_BASE_URL: 'https://proxy.corp.example/foundry',
        },
      })
      resetSettingsCache()

      const policy = getSettingsForSource('policySettings')
      expect(policy?.env?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe('1')
      expect(policy?.env?.AWS_BEARER_TOKEN_BEDROCK).toBe('')
      expect(policy?.env?.ANTHROPIC_FOUNDRY_API_KEY).toBe('')
      expect(policy?.env?.ANTHROPIC_FOUNDRY_AUTH_TOKEN).toBe('')
    })

    test('#139 & #196 partlyApplied only populated when remote leads; status shows Ignored managed setting & gates hooks/status line', () => {
      // When MDM leads (no remote), secondary sources are skipped, not partlyApplied
      setMdmSettingsCache(
        {
          settings: {
            forceLoginOrgUUID: 'org-1',
            allowedAdminConsoleOrgUUIDs: ['org-2'],
          },
          errors: [],
        },
        { settings: {}, errors: [] },
      )
      resetSettingsCache()
      getSettingsForSource('policySettings')
      expect(getPartlyAppliedManagedSources()).toEqual([])

      // Verify Ignored managed setting row in /status
      setManagedSourceClassification({ partlyApplied: ['mdm'], skipped: [] })
      setIsInteractive(true)
      const interactiveRows = buildSettingSourcesProperties()
      const ignoredRow = interactiveRows.find(
        r => r.label === 'Ignored managed setting',
      )
      expect(ignoredRow?.value).toBe(
        'allowedAdminConsoleOrgUUIDs, because forceLoginOrgUUID is also set on this computer and takes priority',
      )
      const partlyInteractive = interactiveRows.find(
        r => r.label === 'Partly applied sources',
      )
      expect(String(partlyInteractive?.value)).toContain('hooks, ')
      expect(String(partlyInteractive?.value)).toContain('status line or ')

      // Non-interactive gates "hooks, " and "status line or "
      setIsInteractive(false)
      const nonInteractiveRows = buildSettingSourcesProperties()
      const partlyNonInteractive = nonInteractiveRows.find(
        r => r.label === 'Partly applied sources',
      )
      expect(String(partlyNonInteractive?.value)).not.toContain('hooks, ')
      expect(String(partlyNonInteractive?.value)).not.toContain(
        'status line or ',
      )
      expect(getSkippedManagedSources()).toEqual([])
    })

    test('#203 skips Enterprise Admin Console remote settings fetch & consent in sandboxed print mode', async () => {
      process.env.SANDBOX_RUNTIME = '1'
      expect(
        isSandboxedNonInteractiveRemoteSettingsSkip({ isInteractive: false }),
      ).toBe(true)
      expect(
        isSandboxedNonInteractiveRemoteSettingsSkip({ isInteractive: true }),
      ).toBe(false)

      let fetchCalled = false
      const cycle = await runRemoteSettingsLoadCycle(
        async () => {
          fetchCalled = true
          return {
            ok: true,
            settings: { model: 'claude-sonnet-4-6' },
            isFirstPartyTrusted: true,
          }
        },
        { eligible: true, isInteractive: false },
      )
      expect(fetchCalled).toBe(false)
      expect(cycle.applied).toBe(false)
      expect(cycle.status.state).toBe('ineligible')

      const consent = applyRemoteSettingsConsentFreeIfEligible(
        { model: 'claude-sonnet-4-6' },
        { isFirstPartyTrusted: true, isInteractive: false },
      )
      expect(consent.applied).toBe(false)
      expect(consent.outcome).toBe('deferred_non_interactive')
    })
  })

  describe('#155 & #157 Bedrock verify sigv4 and auth --organization-gateway onboarding persistence', () => {
    test('#155 setupBedrockVerify passes authSchemePreference: ["sigv4"] to BedrockClient', () => {
      const verifySrc = readFileSync(
        join(REPO_ROOT, 'src/utils/bedrock/setupBedrockVerify.ts'),
        'utf8',
      )
      expect(verifySrc).toContain("authSchemePreference: ['sigv4']")
    })

    test('#157 auth handler persists hasCompletedOnboarding: true after --organization-gateway login', () => {
      const authSrc = readFileSync(
        join(REPO_ROOT, 'src/cli/handlers/auth.ts'),
        'utf8',
      )
      const gwIdx = authSrc.indexOf("finalState.state === 'done'")
      expect(gwIdx).toBeGreaterThan(-1)
      const snippet = authSrc.slice(gwIdx, gwIdx + 300)
      expect(snippet).toContain('hasCompletedOnboarding: true')
    })
  })
})
