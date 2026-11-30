import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import { getBaseRenderOptions } from '../../utils/renderOptions.js'
import { TASK_STATUSES } from '../../utils/tasks.js'
import { validateUuid } from '../../utils/uuid.js'
import { registerApplyProjectSettingsCommand } from '../handlers/applyProjectSettings.js'
import { registerImportCommands } from '../handlers/importCli.js'
import { registerSandboxCommands } from '../handlers/sandbox.js'
import { createSortedHelpConfig } from './shared.js'

export function registerMaintenanceCommands(program: CommanderCommand): void {
  // Official 2.1.331 `claude purge [path]` + hidden `claude project purge [path]`
  {
    const registerPurgeCmd = (
      parent: CommanderCommand,
      isAlias: boolean,
    ): void => {
      const purgeDesc =
        "Delete a project's Claude Code data (transcripts, tasks, file history, and its entry in ~/.claude.json) from this computer only"
      const renameNotice = '`claude project purge` is now `claude purge`'
      parent
        .command('purge [path]', { hidden: isAlias })
        .description(isAlias ? `${renameNotice}. ${purgeDesc}` : purgeDesc)
        .allowExcessArguments(isAlias)
        .option(
          '--dry-run',
          'List what would be deleted without deleting anything',
        )
        .option('-y, --yes', 'Skip confirmation prompt')
        .option('-i, --interactive', 'Ask before deleting each item')
        .option(
          '--all',
          "Delete data for every project (can't be used with [path])",
        )
        .action(
          async (
            pathArg: string | undefined,
            opts: {
              dryRun?: boolean
              yes?: boolean
              interactive?: boolean
              all?: boolean
            },
          ) => {
            const { purgeProjectHandler, purgeStoppedByError } = await import(
              '../handlers/purgeProject.js'
            )
            await purgeProjectHandler(opts, pathArg, isAlias).catch(
              purgeStoppedByError,
            )
          },
        )
    }
    registerPurgeCmd(program, false)
    const projectCmd = program
      .command('project', { hidden: true })
      .description('`claude project purge` is now `claude purge`')
      .configureHelp(createSortedHelpConfig())
    registerPurgeCmd(projectCmd, true)
  }

  // Doctor command - check installation health
  program
    .command('doctor')
    .description(
      'Check the health of your Claude Code auto-updater. Note: The workspace trust dialog is skipped and stdio servers from .mcp.json are spawned for health checks. Only use this command in directories you trust.',
    )
    .action(async () => {
      const [{ doctorHandler }, { createRoot }] = await Promise.all([
        import('../handlers/util.js'),
        import('../../utils/inkRoot.js'),
      ])
      const root = await createRoot(getBaseRenderOptions(false))
      await doctorHandler(root)
    })

  // Official 2.1.331 hidden `claude apply-project-settings`, `claude sandbox`,
  // visible `claude import`, and hidden `claude import-conversations`.
  registerApplyProjectSettingsCommand(program)
  registerSandboxCommands(program)
  registerImportCommands(program)

  // claude up — run the project's CLAUDE.md "# claude up" setup instructions.
  if (process.env.USER_TYPE === 'ant') {
    program
      .command('up')
      .description(
        '[ANT-ONLY] Initialize or upgrade the local dev environment using the "# claude up" section of the nearest CLAUDE.md',
      )
      .action(async () => {
        const { up } = await import('../up.js')
        await up()
      })
  }

  // claude rollback (ant-only)
  // Rolls back to previous releases
  if (process.env.USER_TYPE === 'ant') {
    program
      .command('rollback [target]')
      .description(
        '[ANT-ONLY] Roll back to a previous release\n\nExamples:\n  claude rollback                                    Go 1 version back from current\n  claude rollback 3                                  Go 3 versions back from current\n  claude rollback 2.0.73-dev.20251217.t190658        Roll back to a specific version',
      )
      .option('-l, --list', 'List recent published versions with ages')
      .option('--dry-run', 'Show what would be installed without installing')
      .option(
        '--safe',
        'Roll back to the server-pinned safe version (set by oncall during incidents)',
      )
      .action(
        async (
          target?: string,
          options?: {
            list?: boolean
            dryRun?: boolean
            safe?: boolean
          },
        ) => {
          const { rollback } = await import('../rollback.js')
          await rollback(target, options)
        },
      )
  }

  // claude install
  program
    .command('install [target]')
    .description(
      'Install Claude Code native build. Use [target] to specify version (stable, latest, or specific version)',
    )
    .option('--force', 'Force installation even if already installed')
    .action(
      async (target: string | undefined, options: { force?: boolean }) => {
        const { installHandler } = await import('../handlers/util.js')
        await installHandler(target, options)
      },
    )

  // claude update — update claude to the latest version via npm or bun
  program
    .command('update')
    .alias('upgrade')
    .description(
      'Check for updates and install if available; package-manager installs update through the package manager',
    )
    .action(async () => {
      const { updateCCB } = await import('../updateCCB.js')
      await updateCCB()
    })

  // ant-only commands
  if (process.env.USER_TYPE === 'ant') {
    const validateLogId = (value: string) => {
      const maybeSessionId = validateUuid(value)
      if (maybeSessionId) return maybeSessionId
      return Number(value)
    }
    // claude log
    program
      .command('log')
      .description('[ANT-ONLY] Manage conversation logs.')
      .argument(
        '[number|sessionId]',
        'A number (0, 1, 2, etc.) to display a specific log, or the sesssion ID (uuid) of a log',
        validateLogId,
      )
      .action(async (logId: string | number | undefined) => {
        const { logHandler } = await import('../handlers/ant.js')
        await logHandler(logId)
      })

    // claude error
    program
      .command('error')
      .description(
        '[ANT-ONLY] View error logs. Optionally provide a number (0, -1, -2, etc.) to display a specific log.',
      )
      .argument(
        '[number]',
        'A number (0, 1, 2, etc.) to display a specific log',
        parseInt,
      )
      .action(async (number: number | undefined) => {
        const { errorHandler } = await import('../handlers/ant.js')
        await errorHandler(number)
      })

    // claude export
    program
      .command('export')
      .description('[ANT-ONLY] Export a conversation to a text file.')
      .usage('<source> <outputFile>')
      .argument(
        '<source>',
        'Session ID, log index (0, 1, 2...), or path to a .json/.jsonl log file',
      )
      .argument('<outputFile>', 'Output file path for the exported text')
      .addHelpText(
        'after',
        `
Examples:
  $ claude export 0 conversation.txt                Export conversation at log index 0
  $ claude export <uuid> conversation.txt           Export conversation by session ID
  $ claude export input.json output.txt             Render JSON log file to text
  $ claude export <uuid>.jsonl output.txt           Render JSONL session file to text`,
      )
      .action(async (source: string, outputFile: string) => {
        const { exportHandler } = await import('../handlers/ant.js')
        await exportHandler(source, outputFile)
      })

    const taskCmd = program
      .command('task')
      .description('[ANT-ONLY] Manage task list tasks')

    taskCmd
      .command('create <subject>')
      .description('Create a new task')
      .option('-d, --description <text>', 'Task description')
      .option('-l, --list <id>', 'Task list ID (defaults to "tasklist")')
      .action(
        async (
          subject: string,
          opts: { description?: string; list?: string },
        ) => {
          const { taskCreateHandler } = await import('../handlers/ant.js')
          await taskCreateHandler(subject, opts)
        },
      )

    taskCmd
      .command('list')
      .description('List all tasks')
      .option('-l, --list <id>', 'Task list ID (defaults to "tasklist")')
      .option('--pending', 'Show only pending tasks')
      .option('--json', 'Output as JSON')
      .action(
        async (opts: { list?: string; pending?: boolean; json?: boolean }) => {
          const { taskListHandler } = await import('../handlers/ant.js')
          await taskListHandler(opts)
        },
      )

    taskCmd
      .command('get <id>')
      .description('Get details of a task')
      .option('-l, --list <id>', 'Task list ID (defaults to "tasklist")')
      .action(async (id: string, opts: { list?: string }) => {
        const { taskGetHandler } = await import('../handlers/ant.js')
        await taskGetHandler(id, opts)
      })

    taskCmd
      .command('update <id>')
      .description('Update a task')
      .option('-l, --list <id>', 'Task list ID (defaults to "tasklist")')
      .option(
        '-s, --status <status>',
        `Set status (${TASK_STATUSES.join(', ')})`,
      )
      .option('--subject <text>', 'Update subject')
      .option('-d, --description <text>', 'Update description')
      .option('--owner <agentId>', 'Set owner')
      .option('--clear-owner', 'Clear owner')
      .action(
        async (
          id: string,
          opts: {
            list?: string
            status?: string
            subject?: string
            description?: string
            owner?: string
            clearOwner?: boolean
          },
        ) => {
          const { taskUpdateHandler } = await import('../handlers/ant.js')
          await taskUpdateHandler(id, opts)
        },
      )

    taskCmd
      .command('dir')
      .description('Show the tasks directory path')
      .option('-l, --list <id>', 'Task list ID (defaults to "tasklist")')
      .action(async (opts: { list?: string }) => {
        const { taskDirHandler } = await import('../handlers/ant.js')
        await taskDirHandler(opts)
      })

    // claude completion <shell>
    program
      .command('completion <shell>', { hidden: true })
      .description('Generate shell completion script (bash, zsh, or fish)')
      .option(
        '--output <file>',
        'Write completion script directly to a file instead of stdout',
      )
      .action(async (shell: string, opts: { output?: string }) => {
        const { completionHandler } = await import('../handlers/ant.js')
        await completionHandler(shell, opts, program)
      })
  }
}
