import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { UUID } from 'crypto'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { CompactionResult } from '../services/compact/compact.js'
import type { ScopedMcpServerConfig } from '../services/mcp/types.js'
import type { ToolUseContext } from '../Tool.js'
import type { EffortValue } from '../utils/effort.js'
import type { IDEExtensionInstallationStatus, IdeType } from '../utils/ide.js'
import type { SettingSource } from '../utils/settings/constants.js'
import type { HooksSettings } from '../utils/settings/types.js'
import type { ThemeName } from '../utils/theme.js'
import type { LogOption } from './logs.js'
import type { Message } from './message.js'
import type { PluginManifest } from './plugin.js'

export type LocalCommandResult =
  | {
      type: 'text'
      value: string
      level?: 'error'
      /** Official 2.1.328 (#677): display-only output excluded from model API messages. */
      isDisplayOnly?: boolean
      /** Official 2.1.328 (#677): model-visible isMeta messages emitted alongside display output. */
      metaMessages?: string[]
    }
  | {
      type: 'compact'
      compactionResult: CompactionResult
      displayText?: string
      displayTextIsHintOnly?: boolean
      displayRepeatsSummary?: boolean
    }
  | { type: 'skip' } // Skip messages
  /**
   * densable local command that seeds a follow-up model turn
   * (`/goal` set → `Xbn` prompt; `/ultrareview` headless launch).
   */
  | { type: 'query'; value: string; prompt?: string }

export type PromptCommand = {
  type: 'prompt'
  progressMessage: string
  contentLength: number // Length of command content in characters (used for token estimation)
  /**
   * densable createdBy — "dream-proposal" when frontmatter created_by or
   * improved_by is that token. Feeds skill_created_by telemetry (sit/roe).
   */
  createdBy?: 'dream-proposal'
  /**
   * densable contentHash — fingerprint of skill/command body for skill-watcher
   * change detection (JoS). Optional; missing treated as "".
   */
  contentHash?: string
  /**
   * densable `UP` — unqualified skill name for week-token map lookup.
   * When set on a prompt command, DZr keys tokens under this instead of `name`.
   */
  unqualifiedName?: string
  argNames?: string[]
  allowedTools?: string[]
  disallowedTools?: string[]
  /** Official Lto `e.getAllowedTools?.()` — async override of allowedTools. */
  getAllowedTools?(): Promise<string[] | undefined>
  model?: string
  source:
    | SettingSource
    | 'builtin'
    | 'mcp'
    | 'plugin'
    | 'bundled'
    | 'memoryStore'
  pluginInfo?: {
    pluginManifest: PluginManifest
    repository: string
    /** densable `ije` Vu `id` — same string as repository at the ije call. */
    id?: string
    /** densable 2.1.246 `serverPluginId` copy from LoadedPlugin. */
    serverPluginId?: string
    /** densable `ije` Vu — claude.ai synced plugin attestation. */
    officiallyAttested?: boolean
    marketplaceSource?: unknown
    npmResolution?: unknown
    home?: unknown
  }
  disableNonInteractive?: boolean
  // Hooks to register when this skill is invoked
  hooks?: HooksSettings
  // Base directory for skill resources (used to set CLAUDE_PLUGIN_ROOT environment variable for skill hooks)
  skillRoot?: string
  // Execution context: 'inline' (default) or 'fork' (run as sub-agent)
  // 'inline' = skill content expands into the current conversation
  // 'fork' = skill runs in a sub-agent with separate context and token budget
  context?: 'inline' | 'fork'
  /**
   * densable `k_n` — dynamic fork vs inline. When set, overrides static
   * `context` (`getContext?.(args, ctx) ?? context ?? "inline"`).
   */
  getContext?(args: string, context: ToolUseContext): 'inline' | 'fork'
  /**
   * densable `e.getEffort?.(args, ctx)` — skill/command pin. Le / fork
   * resolve `getEffort ?? getDefaultEffort?.value ?? effort`. User slash
   * shows `getDefaultEffort?.notice` only when getEffort is undefined.
   * Do not N9 from this hook (289 user-slash dropped that 247 site).
   */
  getEffort?(args: string, context: ToolUseContext): EffortValue | undefined
  getDefaultEffort?(
    args: string,
    context: ToolUseContext,
  ): { value?: EffortValue; notice?: string } | undefined
  /** densable `onUserTypedArgs` — user-slash typed-args persist hook. */
  onUserTypedArgs?(args: string, context: ToolUseContext): void
  /**
   * densable `argsMayContainSlashCommands` — first prompt owns its args;
   * stacked slash expansion (`kt`) does not peel nested `/skill` tokens.
   */
  argsMayContainSlashCommands?: boolean
  // Agent type to use when forked (e.g., 'Bash', 'general-purpose')
  // Only applicable when context is 'fork'
  agent?: string
  /**
   * densable 2.1.218: for `context: fork` skills, default true — fork runs as a
   * background agent and reports via task notification. Set frontmatter
   * `background: false` to keep the caller waiting in-line.
   */
  background?: boolean
  effort?: EffortValue
  // Glob patterns for file paths this skill applies to
  // When set, the skill is only visible after the model touches matching files
  paths?: string[]
  /**
   * densable `skillFile` (`Wme`/`Zko`) — original parsed frontmatter + optional
   * parse problem + absolute path, consumed by `skillPromptHook.ts` (`skill.prompt`).
   */
  skillFile?: {
    path?: string
    frontmatterAsWritten?: unknown
    frontmatterProblem?: string
  }
  /**
   * Official 2.1.328 (#664/#665): optional hook to format foreground `context: fork`
   * results (e.g. `/code-review` JSON findings → severity-badged list).
   */
  formatForegroundForkResult?(text: string): string
  getPromptForCommand(
    args: string,
    context: ToolUseContext,
  ): Promise<ContentBlockParam[]>
}

/**
 * The call signature for a local command implementation.
 */
export type LocalCommandCall = (
  args: string,
  context: LocalJSXCommandContext,
) => Promise<LocalCommandResult>

/**
 * Module shape returned by load() for lazy-loaded local commands.
 */
export type LocalCommandModule = {
  call: LocalCommandCall
}

type LocalCommand = {
  type: 'local'
  supportsNonInteractive: boolean
  load: () => Promise<LocalCommandModule>
}

export type LocalJSXCommandContext = ToolUseContext & {
  canUseTool?: CanUseToolFn
  setMessages: (updater: (prev: Message[]) => Message[]) => void
  options: {
    dynamicMcpConfig?: Record<string, ScopedMcpServerConfig>
    ideInstallationStatus: IDEExtensionInstallationStatus | null
    theme: ThemeName
  }
  onChangeAPIKey: () => void
  onChangeDynamicMcpConfig?: ToolUseContext['onChangeDynamicMcpConfig']
  onInstallIDEExtension?: (ide: IdeType) => void
  resume?: (
    sessionId: UUID,
    log: LogOption,
    entrypoint: ResumeEntrypoint,
  ) => Promise<void>
  /**
   * densable `dispatchedAsImmediate` — true when this local-jsx ran via the
   * mid-turn immediate path (`ARt` / REPL / handlePromptSubmit).
   */
  dispatchedAsImmediate?: boolean
  /**
   * densable REPL `presentation` (`"fullscreen"` | `"inline"`). `/diff` G0t
   * uses this as the first arg; VLe/ARt passes it as immediate()'s second arg.
   */
  presentation?: 'fullscreen' | 'inline'
  /**
   * densable `toggleDiffPanel` — fullscreen `/diff` toast path (Z6t/s8r).
   */
  toggleDiffPanel?: () => Promise<string>
  /**
   * densable `submissionOrigin` / WGw `t.submissionOrigin` (`bve` =
   * `kind==="human"`). Threaded from processUserInput.origin.
   */
  submissionOrigin?: { kind?: string }
  /**
   * densable `/cd` `Mt` — REPL wires `refreshActivePlugins`.
   * Optional: official `reloadPlugins?.()` no-ops when the host has no delegate.
   */
  reloadPlugins?: () => Promise<void>
  /**
   * densable Te/`le` — `--strict-mcp-config`. When true, `/cd` `Rt` skips
   * project `.mcp.json` / plugin MCP approval (same as startup Te).
   */
  strictMcpConfig?: boolean
  /**
   * densable `/cd` `p()` + set_cwd `ft` — retire the previous project's
   * additionalDirectories from the live permission context after relocate.
   */
  retireDepartedAdditionalDirectories?: (directories: string[]) => void
}

export type ResumeEntrypoint =
  | 'cli_flag'
  | 'slash_command_picker'
  | 'slash_command_session_id'
  | 'slash_command_title'
  | 'fork'

export type CommandResultDisplay = 'skip' | 'system' | 'user' | 'displayOnly'

/**
 * Callback when a command completes.
 * @param result - Optional user-visible message to display
 * @param options - Optional configuration for command completion
 * @param options.display - How to display the result: 'skip' | 'system' | 'user' | 'displayOnly' (default: 'user')
 * @param options.shouldQuery - If true, send messages to the model after command completes
 * @param options.metaMessages - Additional messages to insert as isMeta (model-visible but hidden)
 */
export type LocalJSXCommandOnDone = (
  result?: string,
  options?: {
    display?: CommandResultDisplay
    shouldQuery?: boolean
    metaMessages?: string[]
    nextInput?: string
    submitNextInput?: boolean
    /** Override the args shown in the command breadcrumb (e.g. truncated). Full args still reach metaMessages. */
    displayArgs?: string
  },
) => void

/**
 * The call signature for a local JSX command implementation.
 */
export type LocalJSXCommandCall = (
  onDone: LocalJSXCommandOnDone,
  context: ToolUseContext & LocalJSXCommandContext,
  args: string,
) => Promise<React.ReactNode>

/**
 * Module shape returned by load() for lazy-loaded commands.
 */
export type LocalJSXCommandModule = {
  call: LocalJSXCommandCall
}

type LocalJSXCommand = {
  type: 'local-jsx'
  /**
   * Lazy-load the command implementation.
   * Returns a module with a call() function.
   * This defers loading heavy dependencies until the command is invoked.
   */
  load: () => Promise<LocalJSXCommandModule>
}

/**
 * Declares which auth/provider environments a command is available in.
 *
 * This is separate from `isEnabled()`:
 *   - `availability` = who can use this (auth/provider requirement, static)
 *   - `isEnabled()`  = is this turned on right now (GrowthBook, platform, env vars)
 *
 * Commands without `availability` are available everywhere.
 * Commands with `availability` are only shown if the user matches at least one
 * of the listed auth types. See meetsAvailabilityRequirement() in commands.ts.
 *
 * Example: `availability: ['claude-ai', 'console']` shows the command to
 * claude.ai subscribers and direct Console API key users (api.anthropic.com),
 * but hides it from Bedrock/Vertex/Foundry users and custom base URL users.
 */
export type CommandAvailability =
  // claude.ai OAuth subscriber (Pro/Max/Team/Enterprise via claude.ai)
  | 'claude-ai'
  // Console API key user (direct api.anthropic.com, not via claude.ai OAuth)
  | 'console'

export type CommandBase = {
  availability?: CommandAvailability[]
  /**
   * Allows a local/local-jsx command to execute when it arrives over the
   * Remote Control bridge. Only use for commands that do not require local
   * interactive Ink UI and can safely complete headlessly.
   */
  bridgeSafe?: boolean
  /**
   * Optional per-invocation validation for bridge-delivered slash commands.
   * Return a user-facing rejection reason when specific arguments are unsafe
   * to run headlessly over Remote Control.
   */
  getBridgeInvocationError?: (args: string) => string | undefined
  description: string
  hasUserSpecifiedDescription?: boolean
  /** Defaults to true. Only set when the command has conditional enablement (feature flags, env checks, etc). */
  isEnabled?: () => boolean
  /** Defaults to false. Only set when the command should be hidden from typeahead/help. */
  isHidden?: boolean
  name: string
  aliases?: string[]
  /**
   * densable 2.1.218 `sdr` / `eu(...).subcommands`: map first arg token → target
   * command name (e.g. code-review `ultra` → `ultrareview`). Resolved before
   * command dispatch so `/code-review ultra` launches the cloud path.
   */
  subcommands?: Record<string, string>
  /**
   * densable `subcommandsBareOnly` — redirect only when the first token is
   * the whole args string (`/design consent`, not `/design consent extra`).
   */
  subcommandsBareOnly?: boolean
  isMcp?: boolean
  argumentHint?: string // Hint text for command arguments (displayed in gray after command)
  /**
   * densable getArgumentCompletions — `/config key=value` gps host.
   */
  getArgumentCompletions?: (
    args: string,
    context: LocalJSXCommandContext,
  ) => Promise<
    Array<{
      value: string
      description?: string
      isFinal?: boolean
      appendSpace?: boolean
    }>
  >
  /**
   * Official 2.1.335 (#2, `chunk-bd03k70m.js` `ait`): when true, pressing Enter
   * accepts the highlighted argument completion even without arrowing first.
   * When omitted/false on non-prompt commands (`/model`, `/effort`, `/mcp`,
   * `/advisor`, `/tui`, `/color`, `/plugin`, `/config`), Enter executes the
   * user's typed text unless they explicitly arrowed onto a suggestion.
   */
  enterTakesArgumentCompletion?: boolean
  /** Official menu/typeahead blurb (Fmr menuDescription). Distinct from whenToUse. */
  menuDescription?: string
  /** Official 2.1.307 (#1088): short listing description for skills/commands. */
  listingDescription?: string
  whenToUse?: string // From the "Skill" spec. Detailed usage scenarios for when to use this command
  version?: string // Version of the command/skill
  disableModelInvocation?: boolean // Whether to disable this command from being invoked by models
  userInvocable?: boolean // Whether users can invoke this skill by typing /skill-name
  loadedFrom?:
    | 'commands_DEPRECATED'
    | 'skills'
    | 'plugin'
    | 'managed'
    | 'bundled'
    | 'mcp'
    | 'syncedSkills' // densable 2.1.228 #12 — claude.ai synced skills
    | 'memoryStore' // densable sN loadedFrom:"memoryStore"
  kind?: 'workflow' // Distinguishes workflow-backed commands (badged in autocomplete)
  /**
   * densable 2.1.234 ARt — if true (or `(args)=>true`), command executes
   * immediately without waiting for a stop point (bypasses queue). May be a
   * predicate of the invocation args (e.g. /add-dir path always, dialog only
   * when fullscreen; /config empty-args needs RVr).
   */
  immediate?:
    | boolean
    | ((args: string, presentation?: 'fullscreen' | 'inline') => boolean)
  isSensitive?: boolean // If true, args are redacted from the conversation history
  /** Defaults to `name`. Only override when the displayed name differs (e.g. plugin prefix stripping). */
  userFacingName?: () => string
  /** densable `requires` — e.g. `{ workspace?: boolean; ink?: boolean }`. */
  requires?: { workspace?: boolean; ink?: boolean }
  /**
   * densable 2.1.248 FleetView `Lc` — when set, AgentsView slash dispatch calls
   * this instead of free-form intent / normal load(). Host injects exit /
   * relaunch / login / setError / setInfo. Tip SEA: update/exit/login.
   */
  fleetHostCall?: (
    host: FleetHostCallContext,
    args: string,
  ) => void | Promise<void>
}

/** densable FleetView slash host bag (`exit`/`relaunch`/`login`/`setError`/`setInfo`). */
export type FleetHostCallContext = {
  exit: () => void
  relaunch: () => void | Promise<void>
  login: () => void
  setError: (message: string | null) => void
  setInfo: (message: string | null) => void
  storageV5?: unknown
}

export type Command = CommandBase &
  (PromptCommand | LocalCommand | LocalJSXCommand)

/**
 * Resolves the user-visible name, falling back to `cmd.name` when not overridden.
 * Accepts a structural pick (name + optional userFacingName) so callers like
 * syncedSkillsHarden can pass narrow Pick<Command, …> without full CommandBase.
 */
export function getCommandName(
  cmd: Pick<CommandBase, 'name'> & Partial<Pick<CommandBase, 'userFacingName'>>,
): string {
  const name = cmd.userFacingName?.() ?? cmd.name
  return name || ''
}

/** Resolves whether the command is enabled, defaulting to true. */
export function isCommandEnabled(
  cmd: Pick<CommandBase, 'name'> &
    Partial<Pick<CommandBase, 'isEnabled' | 'userFacingName'>>,
): boolean {
  return cmd.isEnabled?.() ?? true
}
