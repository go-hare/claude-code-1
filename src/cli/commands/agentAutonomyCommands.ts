import { feature } from 'bun:bundle'
import {
  type Command as CommanderCommand,
  Option,
} from '@commander-js/extra-typings'
import {
  getAnthropicApiKey,
  getClaudeAIOAuthTokens,
  isEnterpriseAdminConsoleSignIn,
} from '../../utils/auth.js'
import { parseCliEffortArg } from '../../utils/effort.js'
import { getAutoModeEnabledStateIfCached } from '../../utils/permissions/permissionSetup.js'
import { RESTRICTED_DISPATCH_OPTION_HELP } from '../../utils/restricted.js'
import { buildAgentsArgsFromOptsWithGlobals } from './shared.js'

/**
 * Official 2.1.336 (#154): `claude agents` must not wrongly suggest `/login`
 * in organizations managed in Anthropic's Enterprise Admin Console.
 */
export function formatAgentsAuthHint(hasCredentials: boolean): string | null {
  if (hasCredentials || isEnterpriseAdminConsoleSignIn()) {
    return null
  }
  return 'Not signed in. Press l to sign in, or run claude /login.'
}

export type UltrareviewCliOptions = {
  json?: boolean
  timeout?: string
  post?: boolean
  trustWorkspace?: boolean
  list?: string
  output?: string
  maxCost?: string
  reviewMd?: string
}

type UltrareviewCliDeps = {
  argv?: readonly string[]
  writeStdout?: (text: string) => void
  writeStderr?: (text: string) => void
  checkTrust?: typeof import('../../commands/review/ultrareviewHeadless.js')['checkUltrareviewWorkspaceTrust']
  checkOverage?: typeof import('../../commands/review/reviewRemote.js')['checkOverageGate']
  launchReview?: typeof import('../../commands/review/reviewRemote.js')['launchRemoteReview']
}

/**
 * Official 2.1.337 (`chunk-2jst2xv7.js@36102` + `chunk-3ta447nv.js` + `chunk-j75s9stj.js`):
 * Execute `claude ultrareview [target]` (instead of exiting silently after the
 * workspace trust check). Validates eval-only hidden options, enforces workspace
 * trust, checks the overage gate, and invokes `launchRemoteReview`.
 */
export async function runUltrareviewCliAction(
  target: string | undefined,
  opts: UltrareviewCliOptions,
  extraArgs: readonly string[] = [],
  deps?: UltrareviewCliDeps,
): Promise<number> {
  const argv = deps?.argv ?? process.argv
  const writeStdout =
    deps?.writeStdout ?? ((text: string) => process.stdout.write(text))
  const writeStderr =
    deps?.writeStderr ?? ((text: string) => process.stderr.write(text))

  // Official 2.1.337 `chunk-3ta447nv.js`: reject eval-only options when not
  // running `claude ultrareview eval`, and validate eval flag incompatibilities.
  if (target !== 'eval') {
    const evalOnlyFlags: Array<[string, string | undefined]> = [
      ['--list', opts.list],
      ['--output', opts.output],
      ['--max-cost', opts.maxCost],
      ['--review-md', opts.reviewMd],
    ]
    for (const [flagName, flagValue] of evalOnlyFlags) {
      if (flagValue !== undefined) {
        writeStderr(`error: unknown option '${flagName}'\n`)
        return 1
      }
    }
  } else {
    const maxCostNum = opts.maxCost === undefined ? null : Number(opts.maxCost)
    if (
      maxCostNum !== null &&
      !(Number.isFinite(maxCostNum) && maxCostNum > 0)
    ) {
      writeStderr('--max-cost takes a number of US dollars above 0.\n')
      return 1
    }
    if (opts.list !== undefined && extraArgs.length > 0) {
      writeStderr(
        'Give the pull requests as arguments or with --list, not both.\n',
      )
      return 1
    }
    if (
      opts.json !== undefined ||
      opts.timeout !== undefined ||
      opts.post !== undefined ||
      opts.trustWorkspace !== undefined
    ) {
      writeStderr(
        "--json, --timeout, --post, --no-post and --trust-workspace don't work with eval. Leave them out.\n",
      )
      return 1
    }
    if (opts.list === '-') {
      writeStderr(
        '--list takes a file, not "-": put the list in a file, or give the pull requests as arguments.\n',
      )
      return 1
    }
  }

  const ultrareviewMod =
    deps?.checkTrust === undefined
      ? await import('../../commands/review/ultrareviewHeadless.js')
      : null
  const checkTrust =
    deps?.checkTrust ?? ultrareviewMod!.checkUltrareviewWorkspaceTrust
  const canPromptTrust =
    !opts.json && Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const trust = checkTrust({
    trustWorkspace: opts.trustWorkspace,
    argv,
    jsonMode: opts.json,
    canPrompt: canPromptTrust,
  })
  if (!trust.trusted) {
    if (trust.reason === 'prompt_required' && canPromptTrust) {
      const promptTrust =
        ultrareviewMod?.promptUltrareviewWorkspaceTrust ??
        (await import('../../commands/review/ultrareviewHeadless.js'))
          .promptUltrareviewWorkspaceTrust
      const accepted = await promptTrust({ folderPath: process.cwd() })
      if (!accepted) {
        writeStderr(
          "Ultrareview didn't start because this folder isn't trusted.\n",
        )
        return 1
      }
      const { saveCurrentProjectConfig } = await import('../../utils/config.js')
      const { setSessionTrustAccepted } = await import(
        '../../bootstrap/state.js'
      )
      saveCurrentProjectConfig(current => ({
        ...current,
        hasTrustDialogAccepted: true,
      }))
      setSessionTrustAccepted(true)
    } else {
      writeStderr(`${trust.message}\n`)
      return 1
    }
  }

  const shouldPost =
    !argv.includes('--no-post') && opts.post === true && argv.includes('--post')
  const parsedTimeout = opts.timeout !== undefined ? Number(opts.timeout) : NaN
  const timeoutMinutes =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 45

  const reviewRemoteMod =
    deps?.checkOverage && deps?.launchReview
      ? null
      : await import('../../commands/review/reviewRemote.js')
  const checkOverage = deps?.checkOverage ?? reviewRemoteMod!.checkOverageGate
  const launchReview = deps?.launchReview ?? reviewRemoteMod!.launchRemoteReview

  const gate = await checkOverage({ overageConfirmed: false })
  if (gate.kind !== 'proceed') {
    const reasonText =
      gate.kind === 'not-enabled'
        ? 'Free ultrareviews used. Enable Extra Usage at https://claude.ai/settings/billing to continue.'
        : gate.kind === 'blocked'
          ? gate.actionUrl
            ? `${gate.message}\n  → ${gate.actionUrl}`
            : gate.message
          : gate.kind === 'low-balance'
            ? `Balance too low to launch ultrareview ($${gate.available.toFixed(2)} available, $10 minimum). Top up at https://claude.ai/settings/billing`
            : `${gate.body || 'This review requires Extra Usage billing confirmation.'} Run /ultrareview in an interactive session to confirm.`
    if (opts.json) {
      writeStdout(`${JSON.stringify({ error: reasonText })}\n`)
    } else {
      writeStderr(`${reasonText}\n`)
    }
    return 1
  }

  const abortController = new AbortController()
  const onSigint = () => {
    abortController.abort()
  }
  process.once('SIGINT', onSigint)
  try {
    const minimalContext = {
      abortController,
    } as Parameters<typeof launchReview>[1]
    const effectiveTarget =
      target === 'eval' ? extraArgs.join(' ').trim() : (target ?? '').trim()
    const blocks = await launchReview(
      effectiveTarget,
      minimalContext,
      gate.billingNote ?? '',
      {
        invocation: 'claude ultrareview',
        skipTaskRegistration: true,
        applyFixesOnComplete: false,
      },
    )
    if (!blocks || blocks.length === 0) {
      const errMsg =
        'Ultrareview failed to launch the remote session. Check that this is a GitHub repo and try again.'
      if (opts.json) {
        writeStdout(`${JSON.stringify({ error: errMsg })}\n`)
      } else {
        writeStderr(`${errMsg}\n`)
      }
      return 1
    }
    const outputText = blocks
      .map(block =>
        block.type === 'text' && typeof block.text === 'string'
          ? block.text
          : '',
      )
      .filter(Boolean)
      .join('\n')
    const launched = outputText.includes('Ultrareview launched')
    if (!launched) {
      if (opts.json) {
        writeStdout(`${JSON.stringify({ error: outputText })}\n`)
      } else {
        writeStderr(`${outputText}\n`)
      }
      return 1
    }
    if (opts.json) {
      writeStdout(
        `${JSON.stringify({
          status: 'launched',
          target: effectiveTarget || null,
          post: shouldPost,
          timeoutMinutes,
          message: outputText,
        })}\n`,
      )
    } else {
      writeStdout(`${outputText}\n`)
    }
    return 0
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

export function registerAgentAutonomyCommands(program: CommanderCommand): void {
  // `claude ssh <host> [dir]` — registered here only so --help shows it.
  // The actual interactive flow is handled by early argv rewriting in main().
  // If commander reaches this action it means the argv rewrite didn't fire
  // (e.g. user ran `claude ssh` with no host) — just print usage.
  if (feature('SSH_REMOTE')) {
    program
      .command('ssh <host> [dir]')
      .description(
        'Run Claude Code on a remote host over SSH. Deploys the binary and ' +
          'tunnels API auth back through your local machine — no remote setup needed.',
      )
      .option(
        '--permission-mode <mode>',
        'Permission mode for the remote session',
      )
      .option(
        '--dangerously-skip-permissions',
        'Skip all permission prompts on the remote (dangerous)',
      )
      .option(
        '--remote-bin <command>',
        'Custom remote binary command (skips probe/deploy). ' +
          "Example: --remote-bin 'bun /path/to/project/dist/cli.js'",
      )
      .option(
        '--local',
        'e2e test mode — spawn the child CLI locally (skip ssh/deploy). ' +
          'Exercises the auth proxy and unix-socket plumbing without a remote host.',
      )
      .action(async () => {
        // Argv rewriting in main() should have consumed `ssh <host>` before
        // commander runs. Reaching here means host was missing or the
        // rewrite predicate didn't match.
        process.stderr.write(
          'Usage: claude ssh <user@host | ssh-config-alias> [dir]\n\n' +
            "Runs Claude Code on a remote Linux host. You don't need to install\n" +
            'anything on the remote or run `claude auth login` there — the binary is\n' +
            'deployed over SSH and API auth tunnels back through your local machine.\n',
        )
        process.exit(1)
      })
  }

  // Official: `claude agents` = Manage background agents (FleetView), not AgentTool defs.
  // AgentTool definition list remains available via the `/agents` slash command.
  // Fast-path in cli.tsx handles this when feature('BG_SESSIONS'); this is the
  // Commander fallback (full main load) so routing stays correct without the flag.
  program
    .command('agents')
    .description('Manage background agents')
    .option(
      '--setting-sources <sources>',
      'Comma-separated list of setting sources to load (user, project, local).',
    )
    .option('--cwd <path>', 'Scope session list to a directory')
    .option('--json', 'Output session list as JSON and exit')
    .option('--all', 'With --json: also include completed background sessions')
    .option(
      '--add-dir <path>',
      'Additional directories to allow tool access for (repeatable)',
    )
    .option('--settings <file>', 'Path to a settings JSON file')
    .addOption(new Option('--managed-settings <json>').hideHelp())
    .option(
      '--mcp-config <path>',
      'MCP config to forward to dispatched sessions',
    )
    .option(
      '--plugin-dir <path>',
      'Plugin directory to forward to dispatched sessions',
    )
    .addOption(
      new Option(
        '--plugin-dir-no-mcp <path>',
        "Like --plugin-dir but doesn't read this plugin's .mcp.json",
      ).hideHelp(),
    )
    .option(
      '--permission-mode <mode>',
      'Permission mode for dispatched sessions',
    )
    .addOption(new Option('--inherit-permission-mode <mode>').hideHelp())
    .option('--model <model>', 'Model for dispatched sessions')
    .option('--agent <agent>', 'Default agent for dispatched sessions')
    .addOption(
      // densable agents --effort: same YBn soft-parse as main CLI.
      new Option(
        '--effort <level>',
        'Effort level for dispatched sessions',
      ).argParser((rawValue: string) => {
        const { level, warning } = parseCliEffortArg(rawValue)
        if (warning !== undefined) {
          // densable YBn: soft-warn on stderr with trailing newline
          process.stderr.write(`Warning: ${warning}\n`)
        }
        return level
      }),
    )
    .option(
      '--dangerously-skip-permissions',
      'Skip permissions for dispatched sessions',
    )
    .option(
      '--allow-dangerously-skip-permissions',
      'Allow dangerously-skip-permissions for dispatched sessions',
    )
    .option(
      '--fallback-model <model>',
      'Fallback model for dispatched sessions',
    )
    .option('--strict-mcp-config', 'Strict MCP config for dispatched sessions')
    .option('--restricted', RESTRICTED_DISPATCH_OPTION_HELP)
    .allowUnknownOption(true)
    .action(async (_options, cmd: CommanderCommand) => {
      // #1883: Forward leading global flags via cmd.optsWithGlobals() so the
      // Commander fallback preserves options placed before `agents` just like
      // the cli.tsx fast-path.
      const mergedOpts = cmd.optsWithGlobals() as Record<string, unknown>
      const rawArgs = buildAgentsArgsFromOptsWithGlobals(
        mergedOpts,
        process.argv,
      )
      if (!mergedOpts.json) {
        const hasCreds = Boolean(
          getClaudeAIOAuthTokens()?.accessToken || getAnthropicApiKey(),
        )
        const authHint = formatAgentsAuthHint(hasCreds)
        if (authHint) {
          process.stderr.write(`${authHint}\n`)
        }
      }
      const { agentsMain } = await import('../agents.js')
      await agentsMain(rawArgs)
      // process.exit — mountFleetView's Ink TUI can leave event-loop handles
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    })

  program
    .command('ultrareview [target]')
    .usage('[target] [options]')
    .description(
      'Run a cloud-hosted multi-agent code review of the current branch (or a PR number / base branch) and print the findings',
    )
    .option(
      '--json',
      'Print the raw bugs.json payload instead of formatted findings',
    )
    .option(
      '--timeout <minutes>',
      'Maximum minutes to wait for the review to finish (default: 45)',
    )
    .option(
      '--post',
      "Post the finished review's findings to the PR as you (PR targets only; one plain comment, not a review)",
    )
    .option(
      '--no-post',
      'Do not post the findings to the PR (the default; accepted for parity with the /ultrareview and /code-review ultra flags)',
    )
    .option(
      '--trust-workspace',
      "Trust the current folder for this run only, without asking (for scripts and CI). Takes no value: put a PR number or base branch before it. Use it only on folders you trust: the folder's git configuration and Claude Code project settings can run programs",
    )
    .addOption(new Option('--list <file>').hideHelp())
    .addOption(new Option('--output <file>').hideHelp())
    .addOption(new Option('--max-cost <dollars>').hideHelp())
    .addOption(new Option('--review-md <file>').hideHelp())
    .action(async (target, opts, cmd) => {
      const exitCode = await runUltrareviewCliAction(
        target,
        opts,
        cmd.args.slice(1),
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(exitCode)
    })

  // Official 2.1.337 (`chunk-2jst2xv7.js@11818` `Lr`/`pi`): accept a new copy
  // of a pinned program (such as git or bwrap) that appeared earlier on PATH.
  program
    .command('accept-program [path]')
    .description(
      'Accept a new copy of a program Claude Code runs (such as git or bwrap) that appeared earlier on PATH. With no path, list what changed.',
    )
    .allowExcessArguments(false)
    .action(async (programPath: string | undefined) => {
      const { runAcceptProgramCommand } = await import(
        '../../utils/storedPrograms.js'
      )
      const { ok, text } = await runAcceptProgramCommand(programPath)
      if (ok) {
        process.stdout.write(`${text}\n`)
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(0)
      }
      process.stderr.write(`${text}\n`)
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    })

  if (feature('TRANSCRIPT_CLASSIFIER')) {
    // Skip when tengu_auto_mode_config.enabled === 'disabled' (circuit breaker).
    // Reads from disk cache — GrowthBook isn't initialized at registration time.
    if (getAutoModeEnabledStateIfCached() !== 'disabled') {
      const autoModeCmd = program
        .command('auto-mode')
        .description('Inspect or reset auto mode configuration')

      autoModeCmd
        .command('defaults')
        .description(
          'Print the default auto mode environment, allow, soft_deny, and hard_deny rules as JSON',
        )
        .option(
          '--label <prefix>',
          'Show only rules whose label starts with this prefix (case-insensitive)',
        )
        .action(async ({ label }: { label?: string }) => {
          const { autoModeDefaultsHandler } = await import(
            '../handlers/autoMode.js'
          )
          autoModeDefaultsHandler(label)
          process.exit(0)
        })

      autoModeCmd
        .command('config')
        .description(
          'Print the effective auto mode config as JSON: your settings where set, defaults otherwise',
        )
        .action(async () => {
          const { autoModeConfigHandler } = await import(
            '../handlers/autoMode.js'
          )
          autoModeConfigHandler()
          process.exit(0)
        })

      autoModeCmd
        .command('critique')
        .description('Get AI feedback on your custom auto mode rules')
        .option('--model <model>', 'Override which model is used')
        .action(async options => {
          const { autoModeCritiqueHandler } = await import(
            '../handlers/autoMode.js'
          )
          await autoModeCritiqueHandler(options)
          process.exit()
        })

      autoModeCmd
        .command('reset')
        .description(
          'Restore default auto mode configuration (removes autoMode from user settings)',
        )
        .option('-y, --yes', 'Skip confirmation prompt')
        .action(async (options: { yes?: boolean }) => {
          const { autoModeResetHandler } = await import(
            '../handlers/autoMode.js'
          )
          await autoModeResetHandler(options)
          process.exit(process.exitCode ?? 0)
        })
    }
  }

  // claude autonomy — CLI subcommands mirroring /autonomy slash command
  {
    const autonomyCmd = program
      .command('autonomy')
      .description('Inspect and manage automatic autonomy runs and flows')

    autonomyCmd
      .command('status')
      .description(
        'Print autonomy run, flow, team, pipe, and remote-control status',
      )
      .option(
        '--deep',
        'Include teams, pipes, daemon, and remote-control sections',
      )
      .action(async (options: { deep?: boolean }) => {
        const { autonomyStatusHandler } = await import(
          '../handlers/autonomy.js'
        )
        await autonomyStatusHandler(options)
        process.exit(0)
      })

    autonomyCmd
      .command('runs [limit]')
      .description('List recent autonomy runs')
      .action(async (limit?: string) => {
        const { autonomyRunsHandler } = await import('../handlers/autonomy.js')
        await autonomyRunsHandler(limit)
        process.exit(0)
      })

    autonomyCmd
      .command('flows [limit]')
      .description('List recent autonomy flows')
      .action(async (limit?: string) => {
        const { autonomyFlowsHandler } = await import('../handlers/autonomy.js')
        await autonomyFlowsHandler(limit)
        process.exit(0)
      })

    const flowCmd = autonomyCmd
      .command('flow <flowId>')
      .description('Inspect a single autonomy flow')
      .action(async (flowId: string) => {
        const { autonomyFlowHandler } = await import('../handlers/autonomy.js')
        await autonomyFlowHandler(flowId)
        process.exit(0)
      })

    flowCmd
      .command('cancel <flowId>')
      .description('Cancel a queued, waiting, or running autonomy flow')
      .action(async (flowId: string) => {
        const { autonomyFlowCancelHandler } = await import(
          '../handlers/autonomy.js'
        )
        await autonomyFlowCancelHandler(flowId)
        process.exit(0)
      })

    flowCmd
      .command('resume <flowId>')
      .description('Resume a waiting autonomy flow')
      .action(async (flowId: string) => {
        const { autonomyFlowResumeHandler } = await import(
          '../handlers/autonomy.js'
        )
        await autonomyFlowResumeHandler(flowId)
        process.exit(0)
      })
  }

  // Remote Control command — connect local environment to claude.ai/code.
  // cli.tsx still fast-paths when the verb is argv[0]. Global flags or
  // wrapper-injected options before the verb miss that path and land here.
  // Always hidden: isBridgeEnabled() at this point (before enableConfigs)
  // would throw inside isClaudeAISubscriber → getGlobalConfig and return
  // false via the try/catch — but not before paying ~65ms of side effects
  // (25ms settings Zod parse + 40ms sync `security` keychain subprocess).
  // The dynamic visibility never worked; the command was always hidden.
  // densable 2.1.248 #33: helpOption(false).allowUnknownOption().allowExcessArguments(true)
  // then C(Y(L)) refuse parent CLI flags that are not in the allow-list.
  if (feature('BRIDGE_MODE')) {
    program
      .command('remote-control', { hidden: true })
      .alias('rc')
      .description(
        'Connect your local environment for remote-control sessions via claude.ai/code',
      )
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments(true)
      .action(async (P, M) => {
        const L = M
        const {
          enterRemoteControl,
          rootOptionsRefusedMessage,
          rootOptionsRemoteControlRefuses,
          suppliedRootOptions,
        } = await import('../../entrypoints/remoteControlFlags.js')
        const refused = rootOptionsRemoteControlRefuses(suppliedRootOptions(L))
        if (refused.length > 0) {
          const { exitWithError } = await import('../../utils/process.js')
          return exitWithError(rootOptionsRefusedMessage(refused))
        }
        await enterRemoteControl(L.args, P, M)
      })
  }

  if (feature('KAIROS')) {
    program
      .command('assistant [sessionId]')
      .description(
        'Attach the REPL as a client to a running bridge session. Discovers sessions via API if no sessionId given.',
      )
      .action(() => {
        // Argv rewriting above should have consumed `assistant [id]`
        // before commander runs. Reaching here means a root flag came first
        // (e.g. `--debug assistant`) and the position-0 predicate
        // didn't match. Print usage like the ssh stub does.
        process.stderr.write(
          'Usage: claude assistant [sessionId]\n\n' +
            'Attach the REPL as a viewer client to a running bridge session.\n' +
            'Omit sessionId to discover and pick from available sessions.\n',
        )
        process.exit(1)
      })
  }
}
