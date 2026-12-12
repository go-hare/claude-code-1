import { feature } from 'bun:bundle'
import { isAbsolute } from 'path'
import {
  type Command as CommanderCommand,
  InvalidArgumentError,
  Option,
} from '@commander-js/extra-typings'
import { canUserConfigureAdvisor } from '../../utils/advisor.js'
import { parseCliEffortArg } from '../../utils/effort.js'
import { safeParseJSON } from '../../utils/json.js'
import { PERMISSION_MODES } from '../../utils/permissions/PermissionMode.js'
import { RESTRICTED_OPTION_HELP } from '../../utils/restricted.js'
import { THINKING_DISPLAY_CHOICES } from '../../utils/thinking.js'
import { registerCloudCliOptions } from '../cloudSession.js'

/**
 * Official 2.1.334 `Wn` (`chunk-j7dq9hkh.js`): parse `--instruction-dirs <json>`
 * as a JSON array of absolute, null-byte-free paths.
 */
export function parseInstructionDirsArg(raw: string): string[] {
  const parsed: unknown = safeParseJSON(raw, false)
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry): entry is string =>
        typeof entry === 'string' &&
        isAbsolute(entry) &&
        !entry.includes('\x00'),
    )
  ) {
    throw new InvalidArgumentError('Expected a JSON list of absolute paths.')
  }
  return parsed
}

/**
 * Official 2.1.337 (`chunk-8nvk2p5a.js@16551` `je`/`on`/`Ve`):
 * Display `'manual'` in CLI `--help` choices while accepting both `'manual'`
 * and `'default'` via `argParser`.
 */
export const CLI_DISPLAY_PERMISSION_MODES: readonly string[] =
  PERMISSION_MODES.map(mode => (mode === 'default' ? 'manual' : mode))

const CLI_ACCEPTED_PERMISSION_MODES: readonly string[] = [
  ...PERMISSION_MODES,
  'manual',
]

export function parsePermissionModeCliArg(value: string): string {
  if (!CLI_ACCEPTED_PERMISSION_MODES.includes(value)) {
    throw new InvalidArgumentError(
      `Allowed choices are ${CLI_DISPLAY_PERMISSION_MODES.join(', ')}.`,
    )
  }
  return value
}

export function registerRootOptions(program: CommanderCommand): void {
  program
    .name('claude')
    .description(
      `Claude Code - starts an interactive session by default, use -p/--print for non-interactive output`,
    )
    .argument('[prompt]', 'Your prompt', String)
    // Subcommands inherit helpOption via commander's copyInheritedSettings —
    // setting it once here covers mcp, plugin, auth, and all other subcommands.
    .helpOption('-h, --help', 'Display help for command')
    .option(
      '-d, --debug [filter]',
      "Enable debug mode with optional category filtering (e.g., --debug=hooks,mcp or --debug='!hooks,!mcp')",
      (_value: string | true) => {
        // If value is provided, it will be the filter string
        // If not provided but flag is present, value will be true
        // The actual filtering is handled in debug.ts by parsing process.argv
        return true
      },
    )
    .addOption(
      new Option(
        '--debug-to-stderr',
        '(deprecated) Enable debug mode (to stderr)',
      )
        .argParser(Boolean)
        .hideHelp()
        .implies({ debug: true }),
    )
    .option(
      '--debug-file <path>',
      'Write debug logs to a specific file path (implicitly enables debug mode)',
      () => true,
    )
    .option(
      '--verbose',
      'Override verbose mode setting from config',
      () => true,
    )
    .option(
      '-p, --print',
      'Print response and exit (useful for pipes). Note: The workspace trust dialog is skipped when Claude is run with the -p mode. Only use this flag in directories you trust.',
      () => true,
    )
    .option(
      '--bare',
      'Minimal mode: skip hooks, LSP, plugin sync, attribution, auto-memory, background prefetches, keychain reads, and CLAUDE.md auto-discovery. Sets CLAUDE_CODE_SIMPLE=1. Anthropic auth is strictly ANTHROPIC_API_KEY or apiKeyHelper via --settings (OAuth and keychain are never read). 3P providers (Bedrock/Vertex/Foundry) use their own credentials. Skills still resolve via /skill-name. Explicitly provide context via: --system-prompt[-file], --append-system-prompt[-file], --add-dir (CLAUDE.md dirs), --mcp-config, --settings, --agents, --plugin-dir.',
      () => true,
    )
    .option(
      '--safe-mode',
      'Start with all customizations (CLAUDE.md, skills, installed plugins, hooks, MCP servers, custom commands and agents, output styles, workflows, custom themes, keybindings, and more) disabled — useful for troubleshooting a broken configuration. Admin-managed (policy) settings and the hooks of managed plugins still apply. Auth, model selection, built-in tools and plugins, and permissions work normally. Sets CLAUDE_CODE_SAFE_MODE=1.',
      () => true,
    )
    .addOption(
      new Option(
        '--init',
        'Run Setup hooks with init trigger, then continue',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--init-only',
        'Run Setup and SessionStart:startup hooks, then exit',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--maintenance',
        'Run Setup hooks with maintenance trigger, then continue',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--output-format <format>',
        'Output format (only works with --print): "text" (default), "json" (single result), or "stream-json" (realtime streaming)',
      ).choices(['text', 'json', 'stream-json']),
    )
    .addOption(
      new Option(
        '--json-schema <schema>',
        'JSON Schema for structured output validation (only works with --print). ' +
          'Example: {"type":"object","properties":{"name":{"type":"string"}},"required":["name"]}',
      ).argParser(String),
    )
    .option(
      '--include-hook-events',
      'Include all hook lifecycle events in the output stream (only works with --output-format=stream-json)',
      () => true,
    )
    .option(
      '--include-partial-messages',
      'Include partial message chunks as they arrive (only works with --print and --output-format=stream-json)',
      () => true,
    )
    .option(
      '--forward-subagent-text',
      'Forward subagent text and thinking blocks as assistant/user messages with parent_tool_use_id set (only works with --print and --output-format=stream-json)',
      () => true,
    )
    .addOption(
      new Option(
        '--session-mirror',
        'Emit transcript_mirror frames on stdout (SDK-internal; set by ProcessTransport when sessionStore is configured)',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--await-claim',
        'Start as a pre-warmed spare for an SDK host: boot with host-level options in a neutral directory, skip session-scoped start-up work, and wait for a claim_session control request that binds the process to its session (SDK-internal; requires --print with stream-json input and output)',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--input-format <format>',
        'Input format (only works with --print): "text" (default), or "stream-json" (realtime streaming input)',
      ).choices(['text', 'stream-json']),
    )
    .addOption(
      new Option(
        '--await-initialize',
        'Read the initialize control request from stdin during startup so its launch-scoped fields (plugins) apply exactly like their command-line flags. Pass it only from the process that writes that request as the first stdin line at spawn (only works with --input-format=stream-json)',
      ).hideHelp(),
    )
    .option(
      '--mcp-debug',
      '[DEPRECATED. Use --debug instead] Enable MCP debug mode (shows MCP server errors)',
      () => true,
    )
    .option(
      '--dangerously-skip-permissions',
      'Bypass all permission checks. Recommended only for sandboxes with no internet access.',
      () => true,
    )
    .option(
      '--allow-dangerously-skip-permissions',
      'Enable bypassing all permission checks as an option, without it being enabled by default. Recommended only for sandboxes with no internet access.',
      () => true,
    )
    .addOption(
      new Option(
        '--thinking <mode>',
        'Thinking mode: enabled (equivalent to adaptive), disabled',
      )
        .choices(['enabled', 'adaptive', 'disabled'])
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--thinking-display <display>',
        'How thinking content appears in the response',
      )
        .choices([...THINKING_DISPLAY_CHOICES])
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--max-thinking-tokens <tokens>',
        '[DEPRECATED. Use --thinking instead for newer models] Maximum number of thinking tokens (only works with --print)',
      )
        .argParser(Number)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--max-turns <turns>',
        'Maximum number of agentic turns in non-interactive mode. This will early exit the conversation after the specified number of turns. (only works with --print)',
      )
        .argParser(Number)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--max-budget-usd <amount>',
        'Maximum dollar amount to spend on API calls (only works with --print)',
      ).argParser(value => {
        const amount = Number(value)
        if (isNaN(amount) || amount <= 0) {
          throw new Error(
            '--max-budget-usd must be a positive number greater than 0',
          )
        }
        return amount
      }),
    )
    .addOption(
      new Option(
        '--task-budget <tokens>',
        'API-side task budget in tokens (output_config.task_budget)',
      )
        .argParser(value => {
          const tokens = Number(value)
          if (isNaN(tokens) || tokens <= 0 || !Number.isInteger(tokens)) {
            throw new Error('--task-budget must be a positive integer')
          }
          return tokens
        })
        .hideHelp(),
    )
    .option(
      '--replay-user-messages',
      'Re-emit user messages from stdin back on stdout for acknowledgment (only works with --input-format=stream-json and --output-format=stream-json)',
      () => true,
    )
    .addOption(
      new Option(
        '--prompt-suggestions [value]',
        'Turn on prompt suggestions. In print/SDK mode, sends a prompt_suggestion message after each turn with a predicted next user prompt',
      )
        .choices(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'])
        .preset('true')
        .argParser((value: string) => {
          const lower = value.toLowerCase()
          return (
            lower !== 'false' &&
            lower !== '0' &&
            lower !== 'no' &&
            lower !== 'off'
          )
        }),
    )
    .addOption(
      new Option(
        '--enable-auth-status',
        'Enable auth status messages in SDK mode',
      )
        .default(false)
        .hideHelp(),
    )
    .option(
      '--allowedTools, --allowed-tools <tools...>',
      'Comma or space-separated list of tool names to allow (e.g. "Bash(git:*) Edit")',
    )
    .option(
      '--tools <tools...>',
      'Specify the list of available tools from the built-in set. Use "" to disable all tools, "default" to use the default set, or specify tool names (e.g. "Bash,Edit,Read").',
    )
    .option('--restricted', RESTRICTED_OPTION_HELP)
    .option(
      '--disallowedTools, --disallowed-tools <tools...>',
      'Comma or space-separated list of tool names to deny (e.g. "Bash(git:*) Edit")',
    )
    .option(
      '--mcp-config <configs...>',
      'Load MCP servers from JSON files or strings (space-separated)',
    )
    .addOption(
      new Option(
        '--permission-prompt-tool <tool>',
        'MCP tool to use for permission prompts (only works with --print)',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--permission-prompts <target>',
        'Who answers permission prompts with --print: "host" (the SDK host or --permission-prompt-tool) or "none" (nobody: anything that would prompt is denied automatically; the permission mode still decides everything else)',
      )
        .choices(['host', 'none'] as const)
        .default('host'),
    )
    .addOption(
      new Option(
        '--system-prompt <prompt>',
        'System prompt to use for the session',
      ).argParser(String),
    )
    .addOption(
      new Option(
        '--system-prompt-file <file>',
        'Read system prompt from a file',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--append-system-prompt <prompt>',
        'Append a system prompt to the default system prompt',
      ).argParser(String),
    )
    .addOption(
      new Option(
        '--append-system-prompt-file <file>',
        'Read system prompt from a file and append to the default system prompt',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--system-prompt-snapshot <on|off>',
        "Record the system prompt once per conversation and reuse it verbatim on every request and resume. on (the default, except under --bare outside cloud and background sessions): the prompt is rendered on the conversation's first request — a --system-prompt or --append-system-prompt included — sent, and recorded; every later request and resume sends the record as-is, even when a later launch passes different text, until the conversation is compacted. off: never record; the prompt is rendered fresh every request (for iterating on prompt text).",
      )
        .choices(['on', 'off'])
        .argParser((w: string) => {
          if (w !== 'on' && w !== 'off') {
            throw new InvalidArgumentError('Allowed choices are on, off.')
          }
          return w === 'on'
        }),
    )
    .addOption(
      new Option(
        '--append-subagent-system-prompt <prompt>',
        "Append a system prompt to every Task-tool subagent's system prompt, propagated to nested subagents (only works with --print). Implies CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT=1.",
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--append-subagent-system-prompt-file <file>',
        "Read a system prompt from a file and append it to every Task-tool subagent's system prompt (only works with --print)",
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--plan-mode-instructions <instructions>',
        'Custom workflow body for plan mode. Replaces the default code-implementation phases in the plan-mode system reminder; the read-only enforcement preamble and ExitPlanMode protocol footer are always kept.',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--permission-mode <mode>',
        'Permission mode to use for the session',
      )
        .choices(CLI_DISPLAY_PERMISSION_MODES)
        .argParser(parsePermissionModeCliArg),
    )
    .addOption(
      new Option(
        '--inherit-permission-mode <mode>',
        'Permission mode carried from a parent session, used only when nothing else configures one',
      )
        .argParser(parsePermissionModeCliArg)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--exclude-dynamic-system-prompt-sections',
        'Move per-machine sections (cwd, env info, memory paths, git status) from the system prompt into the first user message. Improves cross-user prompt-cache reuse. Only applies with the default system prompt (ignored with --system-prompt).',
      ).default(false),
    )
    .option(
      '-c, --continue',
      'Continue the most recent conversation in the current directory',
      () => true,
    )
    .option(
      '-r, --resume [value]',
      'Resume a conversation by session ID or name, or open interactive picker with optional search term',
      value => value || true,
    )
    .option(
      '--fork-session',
      'When resuming, create a new session ID instead of reusing the original (use with --resume or --continue)',
      () => true,
    )
    .addOption(
      new Option(
        '--watch-artifact <artifact>',
        'Watch a Claude artifact (id or URL) in this session and hear about new versions and comments',
      ).hideHelp(),
    )
    .addOption(
      new Option('--watch-artifact-no-autoreact <artifact>').hideHelp(),
    )
    .option(
      '--reply-on-resume',
      'When resuming, immediately query if the loaded transcript ends in a user-role message (set by /background mid-turn so the fork continues the in-flight turn)',
      () => true,
    )
    .addOption(
      new Option(
        '--prefill <text>',
        'Pre-fill the prompt input with text without submitting it',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--deep-link-origin',
        'Signal that this session was launched from a deep link',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--deep-link-repo <slug>',
        'Repo slug the deep link ?repo= parameter resolved to the current cwd',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--deep-link-last-fetch <ms>',
        'FETCH_HEAD mtime in epoch ms, precomputed by the deep link trampoline',
      )
        .argParser(v => {
          const n = Number(v)
          return Number.isFinite(n) ? n : undefined
        })
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--prefill-b64 <b64>',
        'Base64url-encoded --prefill value (deep-link shell-safe launch paths)',
      )
        .argParser((v: string) => Buffer.from(v, 'base64url').toString('utf8'))
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--deep-link-cwd-b64 <b64>',
        'Base64url-encoded working directory (deep-link shell-safe launch paths)',
      )
        .argParser((v: string) => Buffer.from(v, 'base64url').toString('utf8'))
        .hideHelp(),
    )
    .option(
      '--from-pr [value]',
      'Resume a session linked to a PR by PR number/URL, or open interactive picker with optional search term',
      value => value || true,
    )
    .option(
      '--no-session-persistence',
      'Disable session persistence - sessions will not be saved to disk and cannot be resumed (only works with --print)',
    )
    .addOption(
      new Option(
        '--resume-session-at <message id>',
        'When resuming, only messages up to and including the assistant message with <message.id> (use with --resume in print mode)',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--resume-drops-turn <message id>',
        'With --resume-session-at in print mode: declare the prompt uuid of the turn the truncating resume intends to discard; the resume is refused if the discarded range contains anything not attributable to that turn (absorbed queued messages, task notifications, content from other turns). Ignored outside print mode, like --resume-session-at.',
      )
        .argParser(String)
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--rewind-files <user-message-id>',
        'Restore files to state at the specified user message and exit (requires --resume)',
      ).hideHelp(),
    )
    // @[MODEL LAUNCH]: Update the example model ID in the --model help text.
    .option(
      '--model <model>',
      `Model for the current session. Provide an alias for the latest model (e.g. 'sonnet' or 'opus') or a model's full name (e.g. 'claude-sonnet-4-6').`,
    )
    .addOption(
      new Option(
        '--include-unsupported-models',
        'Offer models your account can use that this version of Claude Code does not know',
      ).hideHelp(),
    )
    .addOption(
      // densable YBn: soft-warn unknown --effort; accept cH + med alias + ultracode.
      // Help lists cH only (densable); ultracode is a XLr alias, not EffortLevel.
      new Option(
        '--effort <level>',
        `Effort level for the current session (low, medium, high, xhigh, max)`,
      ).argParser((rawValue: string) => {
        const { level, warning } = parseCliEffortArg(rawValue)
        if (warning !== undefined) {
          // densable YBn: soft-warn on stderr with trailing newline
          process.stderr.write(`Warning: ${warning}\n`)
        }
        return level
      }),
    )
    .addOption(
      new Option('--fast-mode <on|off>')
        .argParser((k: string) => (k === 'on' || k === 'off' ? k : undefined))
        .hideHelp(),
    )
    .addOption(
      new Option(
        '--launch-model-request <model>',
        'Original model request carried across background handoff or wake (default or family alias)',
      ).hideHelp(),
    )
    .option(
      '--agent <agent>',
      `Agent for the current session. Overrides the 'agent' setting.`,
    )
    .option(
      '--betas <betas...>',
      'Beta headers to include in API requests (API key users only)',
    )
    .option(
      '--fallback-model <model>',
      'Models to fall back to when the main model is busy or unavailable (comma-separated, in order). The main model is tried again at the start of each turn.',
    )
    .addOption(
      new Option(
        '--workload <tag>',
        'Workload tag for billing-header attribution (cc_workload). Process-scoped; set by SDK daemon callers that spawn subprocesses for cron work. (only works with --print)',
      ).hideHelp(),
    )
    .option(
      '--allow-account-switch',
      'When resuming, let your claude.ai account continue a session that was started with another account or an API key',
    )
    .option(
      '--settings <file-or-json>',
      'Path to a settings JSON file or a JSON string to load additional settings from',
    )
    .option(
      '--client-data-url <url>',
      'URL for a signed configuration document. Claude Code exits if it cannot load it or it does not cover the selected model. Setting CLAUDE_CODE_CLIENT_DATA_URL instead keeps the URL out of the process list',
    )
    .addOption(
      new Option(
        '--allow-other-models',
        'With --client-data-url: start on a model the document has no entry for, applying none of its per-model client data, instead of exiting. CLAUDE_CODE_ALLOW_OTHER_MODELS=1 does the same',
      ).hideHelp(),
    )
    .option(
      '--managed-settings <json>',
      'Policy-tier settings JSON from a spawning parent process (SDK use only)',
    )
    .addOption(
      new Option(
        '--managed-settings-in-initialize',
        'Read the managed settings from the managedSettings field of the initialize control request instead of --managed-settings, and exit if they cannot be used (SDK use only; requires --await-initialize)',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--host-auth-is-org-sign-in',
        'The ANTHROPIC_AUTH_TOKEN this host manages is an Anthropic organization sign-in that it obtained itself (desktop hosts only)',
      ).hideHelp(),
    )
    .option(
      '--add-dir <directories...>',
      'Additional directories to allow tool access to',
    )
    .addOption(
      new Option(
        '--project-config-root <dir>',
        'Read project settings, .mcp.json and the .claude config trees (commands, agents, skills, workflows, routines, output-styles; --routine is refused with this flag) from this directory rather than the working directory (for a session a host starts in a worktree of it)',
      ).hideHelp(),
    )
    .option(
      '--ide',
      'Automatically connect to IDE on startup if exactly one valid IDE is available',
      () => true,
    )
    .option(
      '--strict-mcp-config',
      'Only use MCP servers from --mcp-config, ignoring all other MCP configurations',
      () => true,
    )
    .option(
      '--session-id <uuid>',
      'Use a specific session ID for the conversation (must be a valid UUID)',
    )
    .option(
      '-n, --name <name>',
      'Set a display name for this session (shown in /resume and terminal title)',
    )
    .option(
      '--agents <json-or-file>',
      `JSON object defining custom agents, or with --print the path to a file that holds one (e.g. '{"reviewer": {"description": "Reviews code", "prompt": "You are a code reviewer"}}')`,
    )
    .option(
      '--setting-sources <sources>',
      'Comma-separated list of setting sources to load (user, project, local).',
    )
    .addOption(
      new Option(
        '--ignore-persisted-trust',
        'Honor no persisted workspace trust record in this process (set by an IDE host for a folder nobody trusted)',
      ).hideHelp(),
    )
    // gh-33508: <paths...> (variadic) consumed everything until the next
    // --flag. `claude --plugin-dir /path mcp add --transport http` swallowed
    // `mcp` and `add` as paths, then choked on --transport as an unknown
    // top-level option. Single-value + collect accumulator means each
    // --plugin-dir takes exactly one arg; repeat the flag for multiple dirs.
    .option(
      '--plugin-dir <path>',
      'Load a plugin from a directory or .zip for this session only; a folder of plugins loads each child (repeatable: --plugin-dir A --plugin-dir B.zip)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    // densable --plugin-dir-no-mcp: like --plugin-dir but engine will not read
    // this plugin's .mcp.json (caller owns its MCP connections)
    .option(
      '--plugin-dir-no-mcp <path>',
      "Like --plugin-dir but the engine will not read this plugin's .mcp.json (caller owns its MCP connections)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      '--plugin-url <url>',
      'Fetch a plugin .zip from a URL for this session only (repeatable: --plugin-url A --plugin-url B)',
      (val: string, prev: string[]) => [
        ...prev,
        ...val.split(/\s+/).filter(Boolean),
      ],
      [] as string[],
    )
    .option(
      '--disable-slash-commands',
      'Disable all skills and commands',
      () => true,
    )
    .option('--chrome', 'Enable Claude in Chrome integration')
    .option('--no-chrome', 'Disable Claude in Chrome integration')
    .option(
      '--file <specs...>',
      'File resources to download at startup. Format: file_id:relative_path (e.g., --file file_abc:doc.txt file_def:img.png)',
    )
    .version(
      `${MACRO.VERSION} (Claude Code)`,
      '-v, --version',
      'Output the version number',
    )

  // Worktree flags
  program.option(
    '-w, --worktree [name]',
    'Create a new git worktree for this session (optionally specify a name)',
  )
  program.option(
    '--tmux',
    'Create a tmux session for the worktree (requires --worktree). Uses iTerm2 native panes when available; use --tmux=classic for traditional tmux.',
  )

  if (canUserConfigureAdvisor()) {
    program.addOption(
      new Option(
        '--advisor <model>',
        'Enable the server-side advisor tool with the specified model (alias or full ID).',
      ).hideHelp(),
    )
  }

  program.addOption(
    new Option(
      '--autocompact <auto|tokens>',
      'Auto-compact window size (auto, or at least 100k tokens)',
    ).argParser((raw: string) => {
      const trimmed = raw.trim().toLowerCase()
      if (trimmed === 'auto') return 'auto'
      const match = /^(\d+)(k)?$/.exec(trimmed)
      if (match) {
        const base = Number(match[1])
        const tokens = match[2] === 'k' || base < 10_000 ? base * 1000 : base
        if (Number.isFinite(tokens) && tokens >= 100_000) {
          return tokens
        }
      }
      throw new Error(
        "It must be 'auto', or at least 100k (e.g. 500k, 200000, or 200 as shorthand)",
      )
    }),
  )

  if (process.env.USER_TYPE === 'ant') {
    program.addOption(
      new Option(
        '--delegate-permissions',
        '[ANT-ONLY] Alias for --permission-mode auto.',
      ).implies({
        permissionMode: 'auto',
      }),
    )
    program.addOption(
      new Option(
        '--dangerously-skip-permissions-with-classifiers',
        '[ANT-ONLY] Deprecated alias for --permission-mode auto.',
      )
        .hideHelp()
        .implies({ permissionMode: 'auto' }),
    )
    program.addOption(
      new Option(
        '--afk',
        '[ANT-ONLY] Deprecated alias for --permission-mode auto.',
      )
        .hideHelp()
        .implies({ permissionMode: 'auto' }),
    )
    program.addOption(
      new Option(
        '--tasks [id]',
        '[ANT-ONLY] Tasks mode: watch for tasks and auto-process them. Optional id is used as both the task list ID and agent ID (defaults to "tasklist").',
      )
        .argParser(String)
        .hideHelp(),
    )
    program.option(
      '--agent-teams',
      '[ANT-ONLY] Force Claude to use multi-agent mode for solving problems',
      () => true,
    )
  }

  if (feature('TRANSCRIPT_CLASSIFIER')) {
    program.addOption(
      new Option(
        '--enable-auto-mode',
        '(deprecated) Opt in to auto mode',
      ).hideHelp(),
    )
  }

  program.addOption(
    new Option('--proactivity <level>')
      .choices(['ask', 'default', 'proactive'])
      .hideHelp(),
  )
  program.addOption(new Option('--agents-view-if-allowed').hideHelp())
  program.addOption(
    new Option(
      '--bg, --background',
      'Start the session in the background and return immediately. Prints the id that `claude attach`, `logs`, `stop` and `rm` take; `claude agents` lists them. With --resume <session-id>, continues that session in the background under the same ID, or starts a copy and says so when the session is already running',
    ),
  )

  if (feature('PROACTIVE') || feature('KAIROS')) {
    program.addOption(
      new Option('--proactive', 'Start in proactive autonomous mode'),
    )
  }

  if (feature('UDS_INBOX')) {
    program.addOption(
      new Option(
        '--messaging-socket-path <path>',
        'Unix domain socket path for the UDS messaging server (defaults to a tmp path)',
      ),
    )
  }

  if (feature('KAIROS') || feature('KAIROS_BRIEF')) {
    program.addOption(
      new Option(
        '--brief',
        'Enable SendUserMessage tool for agent-to-user communication',
      ),
    )
  }
  if (feature('KAIROS')) {
    program.addOption(
      new Option(
        '--assistant',
        'Force assistant mode (Agent SDK daemon use)',
      ).hideHelp(),
    )
  }
  // Official --ax-screen-reader (wbc/zBn). Gate reads process.argv; full Ink
  // onRenderScreenReader remains denser.
  program.addOption(
    new Option(
      '--ax-screen-reader',
      'Render screen-reader friendly output (flat text, no decorative borders or animations)',
    ),
  )
  program.addOption(
    new Option(
      '--channels <servers...>',
      'MCP servers whose channel notifications (inbound push) should register this session. Space-separated server names.',
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--dangerously-load-development-channels <servers...>',
      'Load channel servers not on the approved allowlist. For local channel development only. Shows a confirmation dialog at startup.',
    ).hideHelp(),
  )

  // Teammate identity options (set by leader when spawning tmux teammates)
  // These replace the CLAUDE_CODE_* environment variables
  program.addOption(
    new Option('--agent-id <id>', 'Teammate agent ID').hideHelp(),
  )
  program.addOption(
    new Option('--agent-name <name>', 'Teammate display name').hideHelp(),
  )
  program.addOption(
    new Option(
      '--team-name <name>',
      'Team name for swarm coordination',
    ).hideHelp(),
  )
  program.addOption(
    new Option('--agent-color <color>', 'Teammate UI color').hideHelp(),
  )
  program.addOption(
    new Option(
      '--plan-mode-required',
      'Require plan mode before implementation',
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--parent-session-id <id>',
      'Parent session ID for analytics correlation',
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--lead-verify-key <time.key>',
      "When the teammate was launched, then the public key that checks the team lead's messages",
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--teammate-mode <mode>',
      'How to run teammates: "tmux", "iterm2", "in-process", or "auto"',
    )
      .choices(['auto', 'tmux', 'iterm2', 'in-process'])
      .hideHelp(),
  )
  program.addOption(
    new Option(
      '--agent-type <type>',
      'Custom agent type for this teammate',
    ).hideHelp(),
  )

  // Enable SDK URL for all builds but hide from help
  program.addOption(
    new Option(
      '--sdk-url <url>',
      'Use remote WebSocket endpoint for SDK I/O streaming (only with -p and stream-json format)',
    ).hideHelp(),
  )
  program.addOption(new Option('--runner-declares <names>').hideHelp())
  program.addOption(
    new Option(
      '--hold-repository-while-parked',
      "Sent by a host on a spare that names a --project-config-root. This build keeps that checkout's own MCP servers, the plugins made from its .claude/skills folders or enabled from a marketplace its settings declare, its main agent's servers, every stdio server, the settings hook handlers for session and tool events, and the credential helpers its settings name waiting until the claim. An older build that would not exits on this unknown option instead of starting. Changes nothing else (SDK-internal; requires --await-claim)",
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--session-began-as-copy <value>',
      'Sent by the server. 1 means that the session began as a copy of another, so --resume in print mode does not continue the last turn of the session it was copied from, and does not run a tool call that a hook deferred in it; any other value is ignored. Means the same as CLAUDE_CODE_SESSION_BEGAN_AS_COPY=1; either one is enough.',
    ).hideHelp(),
  )
  program.addOption(
    new Option(
      '--initialize-fields <names>',
      'Read these fields of the initialize control request in place of their flags, by comma: settings for --settings, disallowedTools for --disallowedTools. Exit if one cannot be used (SDK use only; requires --await-initialize)',
    )
      .argParser((raw: string, prev: string[] = []) => [
        ...prev,
        ...raw
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
      ])
      .hideHelp(),
  )
  program.addOption(
    new Option(
      '--instruction-dirs <json>',
      'Load instruction files from these added directories, given as a JSON list of absolute paths. A path that is not also an added directory loads nothing (SDK use only)',
    )
      .argParser(parseInstructionDirsArg)
      .hideHelp(),
  )
  // Enable teleport/remote flags for all builds but keep them undocumented until GA
  program.addOption(
    new Option(
      '--teleport [session]',
      'Resume a teleport session, optionally specify session ID',
    ),
  )
  // Official 2.1.325 #2347: `--desktop` handoff flag
  program.addOption(
    new Option('--desktop', 'Continue this session in Claude Desktop'),
  )
  // densable 2.1.283 `--cloud` public; `--remote` hidden alias @192115985
  registerCloudCliOptions(program)
  if (feature('BRIDGE_MODE')) {
    program.addOption(
      new Option(
        '--remote-control [name]',
        'Start an interactive session with Remote Control enabled (optionally named)',
      ).argParser(value => value || true),
    )
    program.addOption(
      new Option('--rc [name]', 'Alias for --remote-control')
        .argParser(value => value || true)
        .hideHelp(),
    )
  }
  program.option(
    '--remote-control-session-name-prefix <prefix>',
    'Prefix for auto-generated Remote Control session names (default: hostname)',
  )

  if (feature('HARD_FAIL')) {
    program.addOption(
      new Option(
        '--hard-fail',
        'Crash on logError calls instead of silently logging',
      ).hideHelp(),
    )
  }
}
