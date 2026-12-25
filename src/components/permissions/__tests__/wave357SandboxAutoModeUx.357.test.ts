/**
 * Wave 2C (Official Claude Code 2.1.346–2.1.357) unit tests covering all 15
 * Sandbox / Auto Mode / Bash Permission / Rewind UX alignment items:
 *   1. #410 (2.1.349): Sandbox network fail-fast + post-turn card (`ctrl+x o` / `ctrl+x y`) & retry
 *   2. #149 (2.1.353): `ctrl+x d` denies blocked site or command and advances to next prompt
 *   3. #246 (2.1.353): Blocked site renders two short lines under blocked call; green line confirms allowed site
 *   4. #247 (2.1.353): Deleting a sandbox site's "always allow" rule in `/permissions` ends access immediately
 *   5. #140 (2.1.354): Removed "Sandbox blocked" line above input; blocked sites under call; bg command ended notice gives count
 *   6. #514 (2.1.347): Post-turn prompt for auto-mode blocked action (`ctrl+x y` always / `ctrl+x o` once)
 *   7. #236 (2.1.353): Auto-mode blocked prompt shows Claude's description and only appears when auto mode gave a reason
 *   8. #490 (2.1.348): Auto-mode blocked commands with pipes (`|`) or `&&` can be allowed for the session
 *   9. #243 (2.1.353): Auto mode shows Claude block rules (`permissions.deny`, `autoMode.soft_deny`, `autoMode.hard_deny`) on every provider
 *  10. #259 (2.1.353): Removed long terminal notice shown the first time switching to auto mode
 *  11. #235 (2.1.353): Bash permission prompt shows working folder for standalone `rm -r` with relative path
 *  12. #248 (2.1.353): `/background` asks first when running sandboxed command would lose network access
 *  13. #338 (2.1.352): Node `fetch`/`https` sandbox hint (`NODE_USE_ENV_PROXY=1`) + sandbox auto-allow accepts `NODE_USE_ENV_PROXY=1`
 *  14. #421 (2.1.349): `git status`/`diff`/`log` ask first (except auto mode) when only a subfolder inside repo is trusted; `--add-dir ~` for home
 *  15. #133 (2.1.354): `/rewind` keeps current permission mode for prompts before resume or `/branch`; plan mode prompt still turns plan mode on
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import {
  buildPostTurnBlockedApprovalEffect,
  formatAutoModeBlockedCardLines,
} from '../PostTurnBlockedActionCard.js'
import {
  canAllowBlockedCommandForSession,
  commandHasPipeOrAnd,
  consumeAutoModePostTurnAllowance,
  enqueueBlockedAutoModeOffer,
  enqueueBlockedSandboxSiteOffer,
  formatSandboxBlockedInlinePrompt,
  getBlockedActionOfferQueue,
  getConfirmedSandboxSiteForHost,
  getCurrentBlockedActionOffer,
  resetBlockedActionOffersForTesting,
  resolveCurrentBlockedActionOffer,
  shouldOfferAutoModeBlockedPrompt,
} from '../../../utils/permissions/blockedActionOffer.js'
import {
  collectAutoModeBlockRules,
  formatAutoModeBlockRulesSection,
} from '../../../utils/permissions/autoModeBlockRules.js'
import { getAutoModeInstructions } from '../../../utils/messages/modeInstructions.js'
import { deletePermissionRule } from '../../../utils/permissions/rulePersistence.js'
import { getEmptyToolPermissionContext } from '../../../Tool.js'
import {
  addSessionAllowedHost,
  clearSessionAllowedHostsForTests,
  getSessionAllowedHosts,
  removeSessionAllowedHost,
} from '../../../utils/sandbox/sandbox-adapter.js'
import { SandboxPromptFooterHint } from '../../PromptInput/SandboxPromptFooterHint.js'
import { extractSandboxBlockedHosts } from '../../../tools/BashTool/BashToolResultMessage.js'
import { formatBackgroundCommandSandboxBlockedSuffix } from '../../../tasks/LocalShellTask/LocalShellTask.js'
import { getStandaloneRecursiveRmWorkingDir } from '../../../tools/BashTool/destructiveCommandWarning.js'
import { findRunningSandboxedTasksLosingNetwork } from '../../../commands/background/background.js'
import {
  hasUnsafeEnvVarPrefix,
  isSafeEnvVarValue,
  SAFE_ENV_VARS,
} from '../../../tools/BashTool/bashPermissions/constantsAndEnv.js'
import {
  getNodeEnvProxySandboxHint,
  NODE_USE_ENV_PROXY_SANDBOX_HINT,
} from '../../../tools/BashTool/commandSemantics.js'
import { checkReadOnlyGitRepositoryTrust } from '../../../tools/BashTool/readOnlyValidation.js'
import { resolveRewindPermissionMode } from '../../../screens/repl/useReplRewindAndActions.js'
import { DEFAULT_BINDINGS } from '../../../keybindings/defaultBindings.js'
import { KEYBINDING_ACTIONS } from '../../../keybindings/schema.js'
import { _resetForTesting as resetAutoModeState } from '../../../utils/permissions/autoModeState.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const SRC_ROOT = join(THIS_DIR, '../../..')
const tempDirs: string[] = []

afterEach(() => {
  resetBlockedActionOffersForTesting()
  clearSessionAllowedHostsForTests()
  resetAutoModeState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 2C (2.1.346–2.1.357) Sandbox, Auto Mode, Bash & Rewind UX', () => {
  // 1. #410 (2.1.349): Fail-fast sandbox network ask + post-turn card (`ctrl+x o` / `ctrl+x y`) & retry
  test('#410: sandbox network fails fast in foreground REPL, enqueues post-turn offer, ctrl+x o/y allow & retry', () => {
    const chatBindings = DEFAULT_BINDINGS.find(
      b => b.context === 'Chat',
    )?.bindings
    expect(chatBindings?.['ctrl+x o']).toBe('permissionPrompt:allowBlockedOnce')
    expect(chatBindings?.['ctrl+x y']).toBe(
      'permissionPrompt:allowBlockedAlways',
    )
    expect(KEYBINDING_ACTIONS).toContain('permissionPrompt:allowBlockedOnce')
    expect(KEYBINDING_ACTIONS).toContain('permissionPrompt:allowBlockedAlways')

    // Foreground REPL fail-fast wiring check
    const replSandboxSrc = readFileSync(
      join(SRC_ROOT, 'screens/repl/useReplSandboxAndPermissions.tsx'),
      'utf8',
    )
    expect(replSandboxSrc).toContain('enqueueBlockedSandboxSiteOffer')
    expect(replSandboxSrc).toContain('return false;')

    // Enqueue blocked site -> ctrl+x o (session allow)
    const offer1 = enqueueBlockedSandboxSiteOffer({ host: 'api.example.com' })
    expect(offer1.kind).toBe('sandbox_site')
    expect(getCurrentBlockedActionOffer()?.id).toBe(offer1.id)

    const resSession = resolveCurrentBlockedActionOffer('once')
    expect(resSession).not.toBeNull()
    expect(resSession!.decision).toBe('session')
    expect(resSession!.retryMessage).toContain('api.example.com')
    expect(resSession!.retryMessage).toContain('retry')

    const effectSession = buildPostTurnBlockedApprovalEffect(
      resSession!.offer,
      'session',
    )
    expect(effectSession.sandboxSessionHost).toBe('api.example.com')
    expect(effectSession.persistToSettings).toBe(false)

    // Enqueue second blocked site -> ctrl+x y (always allow)
    const offer2 = enqueueBlockedSandboxSiteOffer({
      host: 'registry.npmjs.org',
    })
    const resAlways = resolveCurrentBlockedActionOffer('always')
    expect(resAlways!.decision).toBe('always')
    expect(resAlways!.retryMessage).toContain('registry.npmjs.org')

    const effectAlways = buildPostTurnBlockedApprovalEffect(offer2, 'always')
    expect(effectAlways.persistToSettings).toBe(true)
    expect(effectAlways.refreshSandboxConfig).toBe(true)
    expect(effectAlways.sandboxSessionHost).toBeUndefined()
    expect(effectAlways.permissionUpdate).toMatchObject({
      type: 'addRules',
      behavior: 'allow',
      destination: 'localSettings',
      rules: [
        { toolName: 'WebFetch', ruleContent: 'domain:registry.npmjs.org' },
      ],
    })
  })

  // 2. #149 (2.1.353): `ctrl+x d` denies a blocked site or command and advances to the next prompt
  test('#149: ctrl+x d binding denies blocked site or command and moves to the next queued prompt', () => {
    const chatBindings = DEFAULT_BINDINGS.find(
      b => b.context === 'Chat',
    )?.bindings
    expect(chatBindings?.['ctrl+x d']).toBe('permissionPrompt:denyBlocked')
    expect(KEYBINDING_ACTIONS).toContain('permissionPrompt:denyBlocked')

    const first = enqueueBlockedSandboxSiteOffer({ host: 'blocked-a.example' })
    const second = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'git push origin main',
      description: 'Push commits to origin',
      reason: 'Pushing to shared branch requires confirmation',
    })
    expect(second).not.toBeNull()
    expect(getBlockedActionOfferQueue()).toHaveLength(2)
    expect(getCurrentBlockedActionOffer()?.id).toBe(first.id)

    const denyRes = resolveCurrentBlockedActionOffer('deny')
    expect(denyRes).not.toBeNull()
    expect(denyRes!.decision).toBe('deny')
    expect(denyRes!.retryMessage).toBeUndefined()
    expect(denyRes!.remainingCount).toBe(1)
    expect(denyRes!.nextOffer?.id).toBe(second!.id)
    expect(getCurrentBlockedActionOffer()?.id).toBe(second!.id)

    const denySecond = resolveCurrentBlockedActionOffer('deny')
    expect(denySecond!.remainingCount).toBe(0)
    expect(denySecond!.nextOffer).toBeNull()
  })

  // 3. #246 (2.1.353): Two short lines under blocked call; green line confirms allowed site
  test('#246: blocked sandbox site formats as two short lines and turns into a green confirmation line when allowed', () => {
    const pending = formatSandboxBlockedInlinePrompt({
      host: 'docs.example.com',
    })
    expect(pending.tone).toBe('prompt')
    expect(pending.lines).toHaveLength(2)
    expect(pending.lines[0]).toBe('Sandbox blocked docs.example.com')
    expect(pending.lines[1]).toContain('ctrl+x o')
    expect(pending.lines[1]).toContain('ctrl+x y')
    expect(pending.lines[1]).toContain('ctrl+x d')

    // Managed domains only hides ctrl+x y
    const managedPending = formatSandboxBlockedInlinePrompt({
      host: 'docs.example.com',
      managedDomainsOnly: true,
    })
    expect(managedPending.lines).toHaveLength(2)
    expect(managedPending.lines[1]).not.toContain('ctrl+x y')

    // Allow session -> green confirmation single line
    enqueueBlockedSandboxSiteOffer({ host: 'docs.example.com' })
    resolveCurrentBlockedActionOffer('once')
    const confirmed = getConfirmedSandboxSiteForHost('docs.example.com')
    expect(confirmed?.scope).toBe('session')

    const allowedLine = formatSandboxBlockedInlinePrompt({
      host: 'docs.example.com',
      confirmedScope: confirmed?.scope,
    })
    expect(allowedLine.tone).toBe('success')
    expect(allowedLine.lines).toHaveLength(1)
    expect(allowedLine.lines[0]).toContain('Allowed docs.example.com')

    const alwaysLine = formatSandboxBlockedInlinePrompt({
      host: 'docs.example.com',
      confirmedScope: 'always',
    })
    expect(alwaysLine.tone).toBe('success')
    expect(alwaysLine.lines).toHaveLength(1)
    expect(alwaysLine.lines[0]).toContain('Always allowed docs.example.com')
  })

  // 4. #247 (2.1.353): Deleting sandbox site's "always allow" rule in `/permissions` ends access immediately
  test('#247: deleting a WebFetch(domain:...) allow rule revokes sandbox host immediately without restart', async () => {
    addSessionAllowedHost('api.revokable.test')
    expect(getSessionAllowedHosts().has('api.revokable.test')).toBe(true)

    let latestCtx = getEmptyToolPermissionContext()
    latestCtx = {
      ...latestCtx,
      alwaysAllowRules: {
        ...latestCtx.alwaysAllowRules,
        session: ['WebFetch(domain:api.revokable.test)'],
      },
    }

    await deletePermissionRule({
      rule: {
        source: 'session',
        ruleBehavior: 'allow',
        ruleValue: {
          toolName: 'WebFetch',
          ruleContent: 'domain:api.revokable.test',
        },
      },
      initialContext: latestCtx,
      setToolPermissionContext: next => {
        latestCtx = next
      },
    })

    expect(getSessionAllowedHosts().has('api.revokable.test')).toBe(false)

    // Also verify removeSessionAllowedHost directly and that persistToSettings
    // in sandboxNetworkAccess.ts does not pin into sessionAllowedHosts.
    addSessionAllowedHost('direct.example.com')
    expect(getSessionAllowedHosts().has('direct.example.com')).toBe(true)
    removeSessionAllowedHost('direct.example.com')
    expect(getSessionAllowedHosts().has('direct.example.com')).toBe(false)

    const askerSrc = readFileSync(
      join(SRC_ROOT, 'dialog/sandboxNetworkAccess.ts'),
      'utf8',
    )
    expect(askerSrc).toContain('SandboxManager.refreshConfig()')
  })

  // 5. #140 (2.1.354): Removed "Sandbox blocked" line above input; blocked sites under call; bg notice gives count
  test('#140: removes Sandbox blocked banner above input, extracts blocked hosts under call, and formats bg count suffix', () => {
    // Banner above input is removed
    expect(SandboxPromptFooterHint()).toBeNull()
    const notificationsSrc = readFileSync(
      join(SRC_ROOT, 'components/PromptInput/Notifications.tsx'),
      'utf8',
    )
    expect(notificationsSrc).not.toContain('<SandboxPromptFooterHint')

    // Blocked hosts extracted directly under the blocked call
    const hosts = extractSandboxBlockedHosts(
      'curl: failed\n<sandbox_violations>\nblocked network request to api.blocked.dev\nblocked host: cdn.blocked.dev\n</sandbox_violations>',
    )
    expect(hosts).toEqual(['api.blocked.dev', 'cdn.blocked.dev'])

    // Background command ended notice suffix
    expect(formatBackgroundCommandSandboxBlockedSuffix(0)).toBe('')
    expect(formatBackgroundCommandSandboxBlockedSuffix(undefined)).toBe('')
    expect(formatBackgroundCommandSandboxBlockedSuffix(1)).toBe(
      '; the sandbox blocked 1 site',
    )
    expect(formatBackgroundCommandSandboxBlockedSuffix(3)).toBe(
      '; the sandbox blocked 3 sites',
    )
  })

  // 6. #514 (2.1.347): Post-turn prompt for auto-mode blocked action (`ctrl+x y` always / `ctrl+x o` once)
  test('#514: auto-mode blocked action enqueues post-turn prompt with ctrl+x y always / ctrl+x o once', () => {
    const offer = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'npm publish',
      description: 'Publish package to npm',
      reason: 'Publishing packages affects external users',
    })
    expect(offer).not.toBeNull()
    expect(offer!.canAlwaysAllow).toBe(true)

    const card = formatAutoModeBlockedCardLines(offer!)
    expect(card.shortcutLine).toContain('ctrl+x y always allow')
    expect(card.shortcutLine).toContain('ctrl+x o allow once')
    expect(card.shortcutLine).toContain('ctrl+x d deny')

    // Allow once via ctrl+x o grants exactly one retry allowance
    const resOnce = resolveCurrentBlockedActionOffer('once')
    expect(resOnce!.decision).toBe('once')
    expect(resOnce!.retryMessage).toContain('This covers one run.')
    expect(consumeAutoModePostTurnAllowance('Bash', 'npm publish')).toBe('once')
    expect(consumeAutoModePostTurnAllowance('Bash', 'npm publish')).toBeNull()
  })

  // 7. #236 (2.1.353): Shows Claude's description; comes up ONLY when auto mode gives a reason
  test('#236: auto-mode blocked prompt shows description and skips offers without an explicit reason', () => {
    expect(shouldOfferAutoModeBlockedPrompt({ reason: undefined })).toBe(false)
    expect(shouldOfferAutoModeBlockedPrompt({ reason: '   ' })).toBe(false)
    expect(
      shouldOfferAutoModeBlockedPrompt({
        reason:
          'The server-side auto mode classifier judged this action dangerous (it gave no explanation)',
      }),
    ).toBe(false)
    expect(
      shouldOfferAutoModeBlockedPrompt({
        reason: 'Some reason',
        isStandInReason: true,
      }),
    ).toBe(false)
    expect(
      shouldOfferAutoModeBlockedPrompt({
        reason: 'Some reason',
        noVerdict: true,
      }),
    ).toBe(false)

    // Missing / stand-in reason must not enqueue any offer
    expect(
      enqueueBlockedAutoModeOffer({
        toolName: 'Bash',
        command: 'rm -rf dist',
        description: 'Clean dist folder',
        reason: '',
      }),
    ).toBeNull()
    expect(getBlockedActionOfferQueue()).toHaveLength(0)

    // Explicit reason enqueues and shows Claude's description
    const offer = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'kubectl delete pod web-1',
      description: 'Restart unhealthy web pod',
      reason: 'Deleting cluster resources requires confirmation',
    })
    expect(offer).not.toBeNull()
    const card = formatAutoModeBlockedCardLines(offer!)
    expect(card.descriptionLine).toBe('Restart unhealthy web pod')
    expect(card.reasonLine).toContain(
      'Deleting cluster resources requires confirmation',
    )
  })

  // 8. #490 (2.1.348): Auto-mode blocked commands with pipes (`|`) or `&&` can be allowed for the session
  test('#490: commands with pipes or && can be allowed for the session (not just once)', () => {
    expect(commandHasPipeOrAnd('git status && npm run build')).toBe(true)
    expect(commandHasPipeOrAnd('curl -s https://example.com | jq .')).toBe(true)
    expect(commandHasPipeOrAnd('npm test')).toBe(false)

    expect(
      canAllowBlockedCommandForSession('git status && npm run build'),
    ).toBe(true)
    expect(canAllowBlockedCommandForSession('cat log.txt | grep ERROR')).toBe(
      true,
    )
    expect(canAllowBlockedCommandForSession('echo a; rm -rf /')).toBe(false)

    const offer = enqueueBlockedAutoModeOffer({
      toolName: 'Bash',
      command: 'git diff HEAD && npm test',
      description: 'Inspect diff and run tests',
      reason: 'Compound verification step flagged by classifier',
    })
    expect(offer).not.toBeNull()
    expect(offer!.isCompoundWithPipeOrAnd).toBe(true)
    expect(offer!.canAllowForSession).toBe(true)

    const card = formatAutoModeBlockedCardLines(offer!)
    expect(card.shortcutLine).toContain('ctrl+x y allow for this session')
    expect(card.shortcutLine).toContain('ctrl+x o allow once')

    // Pressing ctrl+x y resolves to session scope and allows repeated retries in session
    const res = resolveCurrentBlockedActionOffer('always')
    expect(res!.decision).toBe('session')
    expect(res!.retryMessage).toContain('Allowed for this session.')
    expect(
      consumeAutoModePostTurnAllowance('Bash', 'git diff HEAD && npm test'),
    ).toBe('session')
    expect(
      consumeAutoModePostTurnAllowance('Bash', 'git diff HEAD && npm test'),
    ).toBe('session')

    const effect = buildPostTurnBlockedApprovalEffect(offer!, 'session')
    expect(effect.persistToSettings).toBe(false)
    expect(effect.permissionUpdate).toMatchObject({
      type: 'addRules',
      destination: 'session',
      rules: [{ toolName: 'Bash', ruleContent: 'git diff HEAD && npm test' }],
    })
  })

  // 9. #243 (2.1.353): Auto mode shows Claude block rules from settings on every provider
  test('#243: auto mode formats permissions.deny, autoMode.soft_deny, and autoMode.hard_deny on every provider', () => {
    const collected = collectAutoModeBlockRules(
      {
        alwaysDenyRules: {
          userSettings: ['Bash(rm -rf *)', 'WebFetch(domain:evil.test)'],
        },
      },
      {
        permissions: { deny: ['Bash(git push --force *)'] },
        autoMode: {
          soft_deny: ['$defaults', 'Confirm before deploying to production'],
          hard_deny: ['Never read ~/.ssh private keys'],
        },
      },
    )
    expect(collected.permissionsDeny).toEqual([
      'Bash(rm -rf *)',
      'WebFetch(domain:evil.test)',
      'Bash(git push --force *)',
    ])
    expect(collected.softDeny).toEqual([
      'Confirm before deploying to production',
    ])
    expect(collected.hardDeny).toEqual(['Never read ~/.ssh private keys'])

    const section = formatAutoModeBlockRulesSection(collected)
    expect(section).not.toBeNull()
    expect(section!).toContain('## Auto mode rules')
    expect(section!).toContain('Confirm before deploying to production')
    expect(section!).toContain(
      "Always blocked. The user's yes does not lift these; only a settings change does:",
    )
    expect(section!).toContain('Never read ~/.ssh private keys')
    expect(section!).toContain('Denied tool calls, as tool or tool(pattern):')
    expect(section!).toContain('Bash(rm -rf *)')

    // Injected into full auto-mode instructions
    const msgs = getAutoModeInstructions({
      reminderType: 'full',
      blockRulesSection: section!,
    })
    const serialized = JSON.stringify(msgs)
    expect(serialized).toContain('## Auto mode rules')
    expect(serialized).toContain('Confirm before deploying to production')
  })

  // 10. #259 (2.1.353): Removed long terminal notice shown first time switching to auto mode
  test('#259: useReplStartupAndNotices no longer emits the first-time auto mode terminal warning notice', () => {
    const noticesSrc = readFileSync(
      join(SRC_ROOT, 'screens/repl/useReplStartupAndNotices.ts'),
      'utf8',
    )
    expect(noticesSrc).not.toContain('getAutoModeDescription')
    expect(noticesSrc).not.toContain('autoPermissionsNotificationCount')
    expect(noticesSrc).not.toContain('safeYoloMessageShownRef')
  })

  // 11. #235 (2.1.353): Bash permission prompt shows folder for standalone `rm -r` with relative path
  test('#235: getStandaloneRecursiveRmWorkingDir shows cwd only for standalone rm -r with relative path', () => {
    expect(
      getStandaloneRecursiveRmWorkingDir('rm -rf build', '/workspace/app'),
    ).toBe('/workspace/app')
    expect(
      getStandaloneRecursiveRmWorkingDir('rm -r ./dist', '/workspace/app'),
    ).toBe('/workspace/app')
    expect(
      getStandaloneRecursiveRmWorkingDir(
        'rm --recursive tmp',
        '/workspace/app',
      ),
    ).toBe('/workspace/app')
    // Absolute path -> null
    expect(
      getStandaloneRecursiveRmWorkingDir('rm -rf /tmp/build', '/workspace/app'),
    ).toBeNull()
    // Home path -> null
    expect(
      getStandaloneRecursiveRmWorkingDir('rm -rf ~/build', '/workspace/app'),
    ).toBeNull()
    // Non-recursive rm -> null
    expect(
      getStandaloneRecursiveRmWorkingDir('rm build.log', '/workspace/app'),
    ).toBeNull()
    // Compound command (not on its own) -> null
    expect(
      getStandaloneRecursiveRmWorkingDir(
        'cd sub && rm -rf build',
        '/workspace/app',
      ),
    ).toBeNull()
    expect(
      getStandaloneRecursiveRmWorkingDir(
        'rm -rf build && echo done',
        '/workspace/app',
      ),
    ).toBeNull()
  })

  // 12. #248 (2.1.353): `/background` asks first when running sandboxed command would lose network access
  test('#248: findRunningSandboxedTasksLosingNetwork identifies running sandboxed shell tasks', () => {
    const runningSandboxed = {
      id: 't1',
      type: 'local_bash',
      status: 'running',
      command: 'npm run dev',
      sandboxed: true,
    }
    const completedSandboxed = {
      id: 't2',
      type: 'local_bash',
      status: 'completed',
      command: 'npm test',
      sandboxed: true,
    }
    const runningUnsandboxed = {
      id: 't3',
      type: 'local_bash',
      status: 'running',
      command: 'docker ps',
      sandboxed: false,
    }
    const tasks = {
      t1: runningSandboxed,
      t2: completedSandboxed,
      t3: runningUnsandboxed,
    }

    const affectedWhenSandboxOn = findRunningSandboxedTasksLosingNetwork(
      tasks,
      true,
    )
    expect(affectedWhenSandboxOn.map(t => t.id)).toEqual(['t1'])

    const affectedWhenSandboxOff = findRunningSandboxedTasksLosingNetwork(
      tasks,
      false,
    )
    expect(affectedWhenSandboxOff).toEqual([])
  })

  // 13. #338 (2.1.352): Node fetch/https sandbox hint (`NODE_USE_ENV_PROXY=1`) + sandbox auto-allow accepts it
  test('#338: NODE_USE_ENV_PROXY=1 is accepted by sandbox auto-allow and Node network failures get retry hint on macOS/Linux', () => {
    expect(SAFE_ENV_VARS.has('NODE_USE_ENV_PROXY')).toBe(true)
    expect(isSafeEnvVarValue('NODE_USE_ENV_PROXY', '1')).toBe(true)
    expect(isSafeEnvVarValue('NODE_USE_ENV_PROXY', '0')).toBe(false)
    expect(isSafeEnvVarValue('NODE_USE_ENV_PROXY', 'http://evil')).toBe(false)
    expect(hasUnsafeEnvVarPrefix('NODE_USE_ENV_PROXY=1 node fetch.mjs')).toBe(
      false,
    )
    expect(hasUnsafeEnvVarPrefix('NODE_USE_ENV_PROXY=0 node fetch.mjs')).toBe(
      true,
    )

    const hintMac = getNodeEnvProxySandboxHint(
      'node fetch.mjs',
      'TypeError: fetch failed\n    at node:internal/deps/undici/undici:13502',
      { platform: 'darwin', sandboxEnabled: true, hasBlockedHost: false },
    )
    expect(hintMac).toBe(NODE_USE_ENV_PROXY_SANDBOX_HINT)
    expect(hintMac).toContain('NODE_USE_ENV_PROXY=1')

    const hintLinux = getNodeEnvProxySandboxHint(
      'npx tsx script.ts',
      'Error: connect ENETUNREACH 1.2.3.4:443',
      { platform: 'linux', sandboxEnabled: true, hasBlockedHost: false },
    )
    expect(hintLinux).toBe(NODE_USE_ENV_PROXY_SANDBOX_HINT)

    // Already passed NODE_USE_ENV_PROXY=1 -> no duplicate hint
    expect(
      getNodeEnvProxySandboxHint(
        'NODE_USE_ENV_PROXY=1 node fetch.mjs',
        'TypeError: fetch failed',
        {
          platform: 'darwin',
          sandboxEnabled: true,
        },
      ),
    ).toBeUndefined()

    // Windows or blocked host -> no hint
    expect(
      getNodeEnvProxySandboxHint('node fetch.mjs', 'TypeError: fetch failed', {
        platform: 'win32',
        sandboxEnabled: true,
      }),
    ).toBeUndefined()
    expect(
      getNodeEnvProxySandboxHint('node fetch.mjs', 'TypeError: fetch failed', {
        platform: 'darwin',
        sandboxEnabled: true,
        hasBlockedHost: true,
      }),
    ).toBeUndefined()
  })

  // 14. #421 (2.1.349): git status/diff/log ask first (except auto mode) when only a subfolder inside repo is trusted
  test('#421: read-only git asks when only a subfolder inside the repo is trusted, except in auto mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'wave357-git-trust-'))
    tempDirs.push(root)
    const repoTop = join(root, 'monorepo')
    const subDir = join(repoTop, 'packages', 'sub')
    mkdirSync(join(repoTop, '.git'), { recursive: true })
    mkdirSync(subDir, { recursive: true })

    // Launched at repo top folder -> trusted
    expect(
      checkReadOnlyGitRepositoryTrust(subDir, repoTop, {
        permissionMode: 'default',
      }),
    ).toBeUndefined()

    // Launched strictly inside a subfolder of the repo -> asks first (returns reason string)
    const untrustedReason = checkReadOnlyGitRepositoryTrust(subDir, subDir, {
      permissionMode: 'default',
    })
    expect(typeof untrustedReason).toBe('string')
    expect(untrustedReason!).toContain('top folder')

    // In auto mode, also returns the untrusted reason so checkReadOnlyConstraints
    // returns passthrough (letting the auto-mode classifier decide instead of unconditionally allowing)
    const autoUntrustedReason = checkReadOnlyGitRepositoryTrust(
      subDir,
      subDir,
      {
        permissionMode: 'auto',
      },
    )
    expect(typeof autoUntrustedReason).toBe('string')
    expect(autoUntrustedReason!).toContain('top folder')

    // If checkout root is homedir, mentions `--add-dir ~` (verify copy in source)
    const roSrc = readFileSync(
      join(SRC_ROOT, 'tools/BashTool/readOnlyValidation.ts'),
      'utf8',
    )
    expect(roSrc).toContain('--add-dir ~')
    expect(typeof homedir()).toBe('string')
  })

  // 15. #133 (2.1.354): `/rewind` keeps current permission mode for pre-resume/pre-branch prompts; plan mode still activates
  test('#133: resolveRewindPermissionMode keeps current mode for pre-resume/pre-branch prompts except plan mode', () => {
    // Pre-resume prompt in default mode while currently in acceptEdits -> keep acceptEdits (undefined)
    expect(
      resolveRewindPermissionMode({
        messagePermissionMode: 'default',
        currentMode: 'acceptEdits',
        isBeforeResumeOrBranch: true,
      }),
    ).toBeUndefined()

    // Pre-branch prompt in auto mode while currently in default -> keep default (undefined)
    expect(
      resolveRewindPermissionMode({
        messagePermissionMode: 'auto',
        currentMode: 'default',
        isBeforeResumeOrBranch: true,
      }),
    ).toBeUndefined()

    // Pre-resume/pre-branch prompt in plan mode -> still turns plan mode on!
    expect(
      resolveRewindPermissionMode({
        messagePermissionMode: 'plan',
        currentMode: 'acceptEdits',
        isBeforeResumeOrBranch: true,
      }),
    ).toBe('plan')

    // Same-session prompt (after resume/branch) still restores recorded mode
    expect(
      resolveRewindPermissionMode({
        messagePermissionMode: 'default',
        currentMode: 'acceptEdits',
        isBeforeResumeOrBranch: false,
      }),
    ).toBe('default')

    // Remote-sourced prompt never overwrites local permission mode
    expect(
      resolveRewindPermissionMode({
        messagePermissionMode: 'plan',
        currentMode: 'default',
        isRemoteSourced: true,
        isBeforeResumeOrBranch: false,
      }),
    ).toBeUndefined()
  })
})
