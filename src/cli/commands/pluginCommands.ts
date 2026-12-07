import {
  type Command as CommanderCommand,
  Option,
} from '@commander-js/extra-typings'
import {
  VALID_INSTALLABLE_SCOPES,
  VALID_UPDATE_SCOPES,
} from '../../services/plugins/pluginCliCommands.js'
import {
  pluginInitHandler,
  SCAFFOLD_COMPONENTS,
} from '../handlers/pluginScaffold.js'
import { createSortedHelpConfig } from './shared.js'

export function registerPluginCommands(program: CommanderCommand): void {
  // Hidden flag on all plugin/marketplace subcommands to target cowork_plugins.
  const coworkOption = () =>
    new Option('--cowork', 'Use cowork_plugins directory').hideHelp()
  const acceptCommandOption = () =>
    new Option(
      '--accept-command <sha256>',
      'Accept the marketplace-declared command (a command-source install, or the headersHelper that fetches the archive) whose sha256 a previous --json run reported as shownCommand.sha256; counts as -y for exactly that command, for that plugin and marketplace catalog, and nothing else. If either changed (a refresh that moved the catalog counts), the run refuses and reports the command again, to be shown to a person again',
    ).conflicts('yes')

  // Plugin command
  const pluginCmd = program
    .command('plugin')
    .alias('plugins')
    .description('Manage Claude Code plugins')
    .configureHelp(createSortedHelpConfig())

  // Official 2.1.331 `claude plugin init <name>` (alias `new`)
  pluginCmd
    .command('init <name>')
    .aliases(['new'])
    .description(
      'Scaffold a new plugin at ~/.claude/skills/<name>/ (auto-loads next session as <name>@skills-dir)',
    )
    .option('--description <text>', 'Manifest description')
    .option('--author <name>', 'Author name (default: git config user.name)')
    .option(
      '--author-email <email>',
      'Author email (default: git config user.email)',
    )
    .option(
      '--with <components...>',
      `Also scaffold: ${SCAFFOLD_COMPONENTS.join(', ')}`,
    )
    .option(
      '-f, --force',
      'Overwrite an existing .claude-plugin/ at the target',
    )
    .action(
      async (
        name: string,
        options: {
          description?: string
          author?: string
          authorEmail?: string
          with?: string[]
          force?: boolean
        },
      ) => {
        await pluginInitHandler(name, options)
      },
    )

  pluginCmd
    .command('validate <path>')
    .description(
      'Validate a plugin or marketplace manifest, or the skills, agents, and commands in a directory',
    )
    .option(
      '--strict',
      'Treat warnings as errors (exit 1). Use in CI to fail on unrecognized fields, missing metadata, and other issues that the runtime tolerates.',
    )
    .option('--json', 'Output the validation report as JSON (same exit codes)')
    .addOption(coworkOption())
    .addOption(
      new Option(
        '--profile <name>',
        'Also exit 1 when the plugin directory (the catalog that plugins are submitted to) would refuse a submission of the plugin on a check this command runs, such as a missing README, or when such a check could not be made: plugin.json lists more than 16 files for MCP servers or for hooks (16 of each are checked), or an MCP or hooks file is one these checks cannot use, such as one that is not valid JSON. With --strict, also fail on its warnings. The directory runs more checks.',
      ).choices(['directory']),
    )
    .action(
      async (
        manifestPath: string,
        options: {
          cowork?: boolean
          json?: boolean
          strict?: boolean
          profile?: string
        },
      ) => {
        const { pluginValidateHandler } = await import('../handlers/plugins.js')
        await pluginValidateHandler(manifestPath, options)
      },
    )

  // Official 2.1.331 `claude plugin tag [path]`
  pluginCmd
    .command('tag [path]')
    .description(
      'Create a {name}--v{version} git tag for a plugin release, validating that plugin.json and any enclosing marketplace entry agree',
    )
    .option('--push', 'Push the tag to --remote after creating it')
    .option('--dry-run', 'Print what would be tagged without creating it')
    .option(
      '-f, --force',
      'Skip the dirty-working-tree and tag-already-exists checks',
    )
    .option(
      '-m, --message <msg>',
      'Tag annotation message (use %s for the version)',
    )
    .option('--remote <name>', 'Remote to push to with --push', 'origin')
    .action(
      async (
        targetPath: string | undefined,
        options: {
          push?: boolean
          dryRun?: boolean
          force?: boolean
          message?: string
          remote?: string
        },
      ) => {
        const { pluginTagHandler } = await import('../handlers/pluginTag.js')
        await pluginTagHandler(targetPath, options)
      },
    )

  // Plugin list command
  pluginCmd
    .command('list')
    .description('List installed plugins')
    .option('--json', 'Output as JSON')
    .option(
      '--available',
      'Include available plugins from marketplaces (requires --json)',
    )
    .option(
      '--data-size [plugin]',
      "Measure each installed plugin's saved data directory, or only the named plugin's (requires --json)",
    )
    .addOption(
      new Option(
        '--locked-off',
        "Include built-in plugins your organization's settings turn off (requires --json)",
      ).hideHelp(),
    )
    .addOption(coworkOption())
    .action(
      async (options: {
        json?: boolean
        available?: boolean
        dataSize?: boolean | string
        lockedOff?: boolean
        cowork?: boolean
      }) => {
        const { pluginListHandler } = await import('../handlers/plugins.js')
        await pluginListHandler(options)
      },
    )

  // Official 2.1.331 `claude plugin eval [target]` + `claude plugin eval init [name]`
  const pluginEvalCmd = pluginCmd
    .command('eval [target]')
    .description(
      'Run eval cases (<eval dir>/**/case.yaml or prompt.md + graders/*.md; the eval dir is evals/ unless --eval-dir or the manifest says otherwise) against a plugin and report scored results.',
    )
    .option('--case <glob>', 'Filter cases by name glob')
    .option('--tag <tag...>', 'Filter cases by tag (repeatable)')
    .option('--runs <n>', 'Override per-case runs (default: case.runs ?? 3)')
    .option(
      '-j, --concurrency <n>',
      'Run up to <n> agent runs at once (1-8; default 1). Each run is a full claude child on your own credential, so they share one rate limit; results and the report keep case order',
    )
    .option('--model <model>', 'Override model for all cases')
    .option(
      '--judge-model <model>',
      'Override LLM-grader model (default: haiku)',
    )
    .option(
      '--max-cost-usd <usd>',
      'Optional hard cost ceiling; abort and report partial results if hit (exit 2)',
    )
    .option(
      '--output-dir <dir>',
      'Directory for aggregate-result.json (default: ./<eval dir>/results/<timestamp>/)',
    )
    .option(
      '--eval-dir <dir>',
      'Directory name (below the plugin) that holds the eval cases',
    )
    .option(
      '--json [path]',
      'Print the full run result (prompts, graders, per-run scores) as JSON to stdout, or write it to this .json file',
    )
    .option(
      '--threshold <0..1>',
      'Exit 1 if any case score is below this threshold (default: 1.0)',
    )
    .option(
      '--allow-tools <tools...>',
      'Operator grant for gated tools (Bash, Write, Edit, WebFetch, mcp__*). Supports Tool(pattern:*) syntax',
    )
    .option(
      '--disallow-tools <tools...>',
      'Built-in tools to keep from Claude in every case, even if granted (e.g. Agent TaskStop)',
    )
    .option(
      '--scaffold',
      "Run each case's scaffold_script (runs author-supplied bash as you; off by default)",
    )
    .option('--no-scaffold', 'Explicitly skip scaffold_script')
    .option(
      '--trust-plugin',
      "Assert that you trust this plugin's code and eval suite, and skip the first-run trust prompt (for CI)",
    )
    .option(
      '--ablation <mode>',
      'Run a no-plugin baseline arm and report the score delta (none | with-without)',
    )
    .option(
      '--mocks <mode>',
      'Mock stand-ins for MCP servers, from <eval dir>/mocks/ (record | off; default: record)',
    )
    .option(
      '--allow-real-servers',
      "With --mocks record: also start the plugin's REAL MCP server processes",
    )
    .option('--keep-temp', 'Keep scaffold directories for debugging')
    .option(
      '--verbose',
      'Log per-message trace events to the debug log (use --debug-file to read them)',
    )
    .option(
      '--report <path>',
      'Write the self-contained HTML report (scores, prompts, grader verdicts) to <path> instead of the results dir',
    )
    .option(
      '--publish-report',
      'Also require publishing the report to claude.ai',
    )
    .option(
      '--no-publish',
      'Keep the HTML report local only; skip publishing it to claude.ai',
    )
    .action(
      async (target: string | undefined, opts: Record<string, unknown>) => {
        const { ensurePluginEvalAvailable, pluginEvalHandler } = await import(
          '../handlers/pluginEval.js'
        )
        await ensurePluginEvalAvailable()
        if (
          opts.ablation !== undefined &&
          opts.ablation !== 'none' &&
          opts.ablation !== 'with-without'
        ) {
          console.error('--ablation must be "none" or "with-without"')
          process.exit(1)
        }
        await pluginEvalHandler(
          target,
          opts as Parameters<typeof pluginEvalHandler>[1],
        )
      },
    )

  pluginEvalCmd
    .command('init [name]')
    .description(
      'Author an eval suite under the eval dir (evals/ unless --eval-dir or the manifest says otherwise) via an interview that sources inputs and designs graders. Use --bare <name> for a blank single-case template.',
    )
    .option(
      '--bare',
      'Write a blank template (prompt.md + graders/criteria.md) instead of running the interview',
    )
    .option(
      '-i, --interactive',
      'Run the authoring interview (already the default in a terminal); requires an interactive terminal',
    )
    .addOption(new Option('--interview', 'Alias for --interactive').hideHelp())
    .option(
      '--eval-dir <dir>',
      'Directory (below the current directory) to write cases into (default: experimental.evals from the plugin.json in the current directory, else evals/)',
    )
    .action(
      async (
        name: string | undefined,
        opts: {
          bare?: boolean
          interactive?: boolean
          interview?: boolean
          evalDir?: string
        },
      ) => {
        const { ensurePluginEvalAvailable, pluginEvalInitHandler } =
          await import('../handlers/pluginEval.js')
        await ensurePluginEvalAvailable()
        await pluginEvalInitHandler(name, {
          bare: opts.bare,
          forceInteractive: Boolean(opts.interactive || opts.interview),
          evalDir:
            opts.evalDir ??
            (pluginEvalCmd.opts() as { evalDir?: string }).evalDir,
        })
      },
    )

  // Official 2.1.331 hidden `claude plugin test [dir]`
  pluginCmd
    .command('test [dir]', { hidden: true })
    .description("Run a mod's tests")
    .allowUnknownOption()
    .allowExcessArguments(true)
    .action(async (dir: string | undefined) => {
      const { pluginTestMain } = await import(
        '../../services/plugins/pluginTestRunner.js'
      )
      process.exitCode = await pluginTestMain(dir ? [dir] : [])
    })

  // #914: Plugin details command
  pluginCmd
    .command('details <name>')
    .description("Show a plugin's component inventory and projected token cost")
    .option('--json', 'Output as JSON')
    .addOption(coworkOption())
    .action(
      async (name: string, options: { json?: boolean; cowork?: boolean }) => {
        const { pluginDetailsHandler } = await import('../handlers/plugins.js')
        await pluginDetailsHandler(name, options)
      },
    )

  // Marketplace subcommands
  const marketplaceCmd = pluginCmd
    .command('marketplace')
    .description('Manage Claude Code marketplaces')
    .configureHelp(createSortedHelpConfig())

  marketplaceCmd
    .command('add <source>')
    .description('Add a marketplace from a URL, path, or GitHub repo')
    .addOption(coworkOption())
    .option(
      '--sparse <paths...>',
      'Limit checkout to specific directories via git sparse-checkout (for monorepos). Example: --sparse .claude-plugin plugins',
    )
    .option(
      '--scope <scope>',
      'Where to declare the marketplace: user (default), project, or local',
    )
    .option(
      '--claudeai',
      'Add the marketplace of this name that claude.ai hosts for you, by its listed name or its local name (see: claude plugin marketplace list)',
    )
    .addOption(
      new Option(
        '--from-link',
        'For a program adding a marketplace from an install link: adds it as the install link does, then prints one JSON line, {"name": "<marketplace>", "added": true|false}, or before failing {"refused": {"kind": "<kind>", "name": "<name>", "folder"?: "<path>", "requested"?: "<another spelling of name>"}}',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--resolve-only',
        'With --from-link (not with --sparse or --scope): adds nothing and prints one JSON line, {"existing": "<marketplace>"} naming the added marketplace --from-link would reuse for this source, or {"existing": null} when it would reuse none',
      ).hideHelp(),
    )
    .option(
      '--json',
      'Print one machine-readable result line as the last line on stdout (same exit codes)',
    )
    .action(
      async (
        source: string,
        options: {
          cowork?: boolean
          sparse?: string[]
          scope?: string
          claudeai?: boolean
          fromLink?: boolean
          resolveOnly?: boolean
          json?: boolean
        },
      ) => {
        const { marketplaceAddHandler } = await import('../handlers/plugins.js')
        await marketplaceAddHandler(source, options)
      },
    )

  marketplaceCmd
    .command('list')
    .description('List all configured marketplaces')
    .option('--json', 'Output as JSON')
    .addOption(coworkOption())
    .action(async (options: { json?: boolean; cowork?: boolean }) => {
      const { marketplaceListHandler } = await import('../handlers/plugins.js')
      await marketplaceListHandler(options)
    })

  marketplaceCmd
    .command('remove <name>')
    .alias('rm')
    .description('Remove a configured marketplace')
    .option(
      '--scope <scope>',
      'Remove the marketplace declaration from a specific settings scope: user, project, or local. Omit to remove it from every scope.',
    )
    .option(
      '--json',
      'Print one machine-readable result line as the last line on stdout (same exit codes)',
    )
    .addOption(coworkOption())
    .action(
      async (
        name: string,
        options: { cowork?: boolean; scope?: string; json?: boolean },
      ) => {
        const { marketplaceRemoveHandler } = await import(
          '../handlers/plugins.js'
        )
        await marketplaceRemoveHandler(name, options)
      },
    )

  marketplaceCmd
    .command('update [name]')
    .description(
      'Update marketplace(s) from their source - updates all if no name specified',
    )
    .option(
      '--json',
      'With a marketplace name: print one machine-readable result line as the last line on stdout (same exit codes)',
    )
    .addOption(coworkOption())
    .action(
      async (
        name: string | undefined,
        options: { cowork?: boolean; json?: boolean },
      ) => {
        const { marketplaceUpdateHandler } = await import(
          '../handlers/plugins.js'
        )
        await marketplaceUpdateHandler(name, options)
      },
    )

  // Plugin install command (+ densable 2.1.218 --config KEY=VALUE / BJy)
  // densable 2.1.229 #4: -y/--yes accepts command-source plugin install non-interactively
  pluginCmd
    .command('install <plugin>')
    .alias('i')
    .description(
      'Install a plugin from available marketplaces (use plugin@marketplace for specific marketplace)',
    )
    .option(
      '-s, --scope <scope>',
      'Installation scope: user, project, or local',
      'user',
    )
    .option(
      '--config <key=value>',
      'Set a plugin userConfig option (repeatable). Format: KEY=VALUE',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option(
      '-y, --yes',
      'Accept command-source plugin install without prompting',
    )
    .addOption(acceptCommandOption())
    .addOption(
      new Option(
        '--replace',
        "If this plugin is already installed from another marketplace, switch to this copy: install it, carry your plugin settings over, and uninstall the other. Only between Anthropic Directory and Anthropic's official marketplaces",
      ).hideHelp(),
    )
    .option(
      '--json',
      'Print one machine-readable result line on stdout instead of the human message (same exit codes; a marketplace-declared command is still shown and must be confirmed — pass -y when not interactive)',
    )
    .option(
      '--marketplace <source>',
      "Install <plugin> (its bare name) from the marketplace at this source: owner/repo, a git or https URL, or a path. A marketplace not added yet is added first, in user settings, under the same checks as 'plugin marketplace add'",
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: {
          scope?: string
          cowork?: boolean
          config?: string[]
          yes?: boolean
          acceptCommand?: string
          replace?: boolean
          json?: boolean
          marketplace?: string
        },
      ) => {
        const { pluginInstallHandler } = await import('../handlers/plugins.js')
        await pluginInstallHandler(plugin, options)
      },
    )

  // Plugin uninstall command
  pluginCmd
    .command('uninstall <plugin>')
    .alias('remove')
    .alias('rm')
    .description('Uninstall an installed plugin')
    .option(
      '-s, --scope <scope>',
      'Uninstall from scope: user, project, or local',
      'user',
    )
    .option(
      '--keep-data',
      "Preserve the plugin's persistent data directory (~/.claude/plugins/data/{id}/)",
    )
    .option(
      '--prune',
      'Also remove auto-installed dependencies that are no longer needed (requires -y in non-interactive contexts)',
    )
    .option(
      '-y, --yes',
      'Skip the --prune confirmation prompt (required when input or output is piped or redirected)',
    )
    .option(
      '--json',
      'Print one machine-readable result line on stdout instead of the human message (same exit codes; not with --prune)',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: {
          scope?: string
          cowork?: boolean
          keepData?: boolean
          prune?: boolean
          yes?: boolean
          json?: boolean
        },
      ) => {
        const { pluginUninstallHandler } = await import(
          '../handlers/plugins.js'
        )
        await pluginUninstallHandler(plugin, options)
      },
    )

  // Official 2.1.331 `claude plugin prune` (alias `autoremove`)
  pluginCmd
    .command('prune')
    .aliases(['autoremove'])
    .description('Remove auto-installed dependencies that are no longer needed')
    .option(
      '-s, --scope <scope>',
      'Prune at scope: user, project, or local',
      'user',
    )
    .option('--dry-run', 'List what would be removed without removing')
    .option(
      '-y, --yes',
      'Skip the confirmation prompt (required when input or output is piped or redirected)',
    )
    .addOption(coworkOption())
    .action(
      async (options: {
        scope?: string
        dryRun?: boolean
        yes?: boolean
        cowork?: boolean
      }) => {
        const { pluginPruneHandler } = await import(
          '../handlers/pluginPrune.js'
        )
        await pluginPruneHandler(options)
      },
    )

  // Plugin enable command
  pluginCmd
    .command('enable <plugin>')
    .description('Enable a disabled plugin')
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_INSTALLABLE_SCOPES.join(', ')} (default: auto-detect)`,
    )
    .option(
      '--json',
      'Print one machine-readable result line on stdout instead of the human message (same exit codes)',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: { scope?: string; cowork?: boolean; json?: boolean },
      ) => {
        const { pluginEnableHandler } = await import('../handlers/plugins.js')
        await pluginEnableHandler(plugin, options)
      },
    )

  // Plugin disable command
  pluginCmd
    .command('disable [plugin]')
    .description('Disable an enabled plugin')
    .option('-a, --all', 'Disable all enabled plugins')
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_INSTALLABLE_SCOPES.join(', ')} (default: auto-detect)`,
    )
    .option(
      '--json',
      'Print one machine-readable result line on stdout instead of the human message (same exit codes)',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string | undefined,
        options: {
          scope?: string
          cowork?: boolean
          all?: boolean
          json?: boolean
        },
      ) => {
        const { pluginDisableHandler } = await import('../handlers/plugins.js')
        await pluginDisableHandler(plugin, options)
      },
    )

  // Plugin update command
  // densable 2.1.229 #4: -y/--yes accepts command-source plugin update without prompting
  pluginCmd
    .command('update <plugin>')
    .description(
      'Update a plugin to the latest version (restart required to apply)',
    )
    .option(
      '-s, --scope <scope>',
      `Installation scope: ${VALID_UPDATE_SCOPES.join(', ')} (default: user)`,
    )
    .option(
      '-y, --yes',
      'Accept command-source plugin update without prompting',
    )
    .addOption(acceptCommandOption())
    .option(
      '--json',
      'Print one machine-readable result line on stdout instead of the human message (same exit codes; a marketplace-declared command is still shown and must be confirmed — pass -y when not interactive)',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: {
          scope?: string
          cowork?: boolean
          yes?: boolean
          acceptCommand?: string
          json?: boolean
        },
      ) => {
        const { pluginUpdateHandler } = await import('../handlers/plugins.js')
        await pluginUpdateHandler(plugin, options)
      },
    )

  // Plugin restore-set-aside command (#1960)
  pluginCmd
    .command('restore-set-aside <plugin>')
    .description(
      'Give a plugin id back the options and secrets set aside when a marketplace your organization declares replaced another source',
    )
    .option('--discard', 'Delete what is set aside instead of restoring it')
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: { discard?: boolean; cowork?: boolean },
      ) => {
        const { pluginRestoreSetAsideHandler } = await import(
          '../handlers/plugins.js'
        )
        await pluginRestoreSetAsideHandler(plugin, options)
      },
    )

  // Official 2.1.331 `claude plugin configure <plugin>`
  pluginCmd
    .command('configure <plugin>')
    .description(
      "Show a plugin's options and which are unset, or save values from stdin with --values-stdin",
    )
    .option('--json', 'Output as JSON')
    .option(
      '--values-stdin',
      'Read option values from stdin as a JSON object of single-line strings; options left out keep their values',
    )
    .addOption(coworkOption())
    .action(
      async (
        plugin: string,
        options: { json?: boolean; valuesStdin?: boolean; cowork?: boolean },
      ) => {
        // #392 (2.1.337): Check org-blocked policy BEFORE prompting/writing options.
        const { getOrgBlockedPluginRefusal } = await import(
          '../../utils/plugins/pluginPolicy.js'
        )
        const blocked = getOrgBlockedPluginRefusal(plugin)
        if (blocked !== null) {
          if (options.json) {
            process.stdout.write(
              `${JSON.stringify({ command: 'configure', outcome: 'failed', plugin, message: blocked })}\n`,
            )
          } else {
            process.stderr.write(`${blocked}\n`)
          }
          process.exitCode = 1
          return
        }
        const { pluginConfigureHandler } = await import(
          '../handlers/pluginConfigure.js'
        )
        await pluginConfigureHandler(plugin, options)
      },
    )
}
