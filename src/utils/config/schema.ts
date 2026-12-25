import type { StoredCompanion } from '../../buddy/types.js'
import type { McpServerConfig } from '../../services/mcp/types.js'
import type {
  BillingType,
  ReferralEligibilityResponse,
} from '../../services/oauth/types.js'
import type { EDITOR_MODES, NOTIFICATION_CHANNELS } from '../configConstants.js'
import type { ImageDimensions } from '../imageResizer.js'
import type { ModelOption } from '../model/modelOptions.js'
import type { ThemeSetting } from '../theme.js'

// Image dimension info for coordinate mapping (only set when image was resized)
export type PastedContent = {
  id: number // Sequential numeric ID
  type: 'text' | 'image'
  content: string
  /**
   * densable qLr/pde `inline` — untitled paste; pde assigns a negative id.
   */
  inline?: boolean
  /**
   * densable `k1e` `slashNameOnly` — command-name paste; skipped unless
   * `k1e(e, true)`.
   */
  slashNameOnly?: boolean
  mediaType?: string // e.g., 'image/png', 'image/jpeg'
  filename?: string // Display name for images in attachment slot
  dimensions?: ImageDimensions
  sourcePath?: string // Original file path for images dragged onto the terminal
  /**
   * densable 2.1.224: paste store / history resolve miss — content aged out.
   * Placeholder stays in display; expand skips; submit strips non-image refs.
   */
  unavailable?: boolean
}

export interface HistoryEntry {
  display: string
  pastedContents: Record<number, PastedContent>
}

export type ReleaseChannel = 'stable' | 'latest' | 'rc'

export type ProjectConfig = {
  allowedTools: string[]
  mcpContextUris: string[]
  mcpServers?: Record<string, McpServerConfig>
  lastAPIDuration?: number
  lastAPIDurationWithoutRetries?: number
  lastToolDuration?: number
  lastCost?: number
  lastDuration?: number
  lastLinesAdded?: number
  lastLinesRemoved?: number
  lastTotalInputTokens?: number
  lastTotalOutputTokens?: number
  lastTotalCacheCreationInputTokens?: number
  lastTotalCacheReadInputTokens?: number
  lastTotalWebSearchRequests?: number
  lastFpsAverage?: number
  lastFpsLow1Pct?: number
  lastSessionId?: string
  lastModelUsage?: Record<
    string,
    {
      inputTokens: number
      outputTokens: number
      cacheReadInputTokens: number
      cacheCreationInputTokens: number
      webSearchRequests: number
      costUSD: number
    }
  >
  lastSessionMetrics?: Record<string, number>
  exampleFiles?: string[]
  exampleFilesGeneratedAt?: number

  // Trust dialog settings
  hasTrustDialogAccepted?: boolean

  hasCompletedProjectOnboarding?: boolean
  projectOnboardingSeenCount: number
  hasClaudeMdExternalIncludesApproved?: boolean
  hasClaudeMdExternalIncludesWarningShown?: boolean
  /**
   * densable `kp().hasUsedRemoteSession` — project-scoped. Set by ZCu when a
   * remote session is created with a GitHub source (project:true). Gates
   * tengu_neapolitan + analytics hasUsedRemoteSession.
   */
  hasUsedRemoteSession?: boolean
  // MCP server approval fields - migrated to settings but kept for backward compatibility
  enabledMcpjsonServers?: string[]
  disabledMcpjsonServers?: string[]
  enableAllProjectMcpServers?: boolean
  // List of disabled MCP servers (all scopes) - used for enable/disable toggle
  disabledMcpServers?: string[]
  // Opt-in list for built-in MCP servers that default to disabled
  enabledMcpServers?: string[]
  // Worktree session management
  activeWorktreeSession?: {
    originalCwd: string
    worktreePath: string
    worktreeName: string
    originalBranch?: string
    sessionId: string
    hookBased?: boolean
  }
  /** Spawn mode for `claude remote-control` multi-session. Set by first-run dialog or `w` toggle. */
  remoteControlSpawnMode?: 'same-dir' | 'worktree'
  /** Official 2.1.331: org-synced project memory read/write opt-ins (per directory). */
  orgMemoryRead?: boolean
  orgMemoryWrites?: boolean
  orgMemoryWritesAccount?: string
}

export const DEFAULT_PROJECT_CONFIG: ProjectConfig = {
  allowedTools: [],
  mcpContextUris: [],
  mcpServers: {},
  enabledMcpjsonServers: [],
  disabledMcpjsonServers: [],
  hasTrustDialogAccepted: false,
  projectOnboardingSeenCount: 0,
  hasClaudeMdExternalIncludesApproved: false,
  hasClaudeMdExternalIncludesWarningShown: false,
}

export type InstallMethod = 'local' | 'native' | 'global' | 'unknown'

type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

export type AccountInfo = {
  accountUuid: string
  emailAddress: string
  organizationUuid?: string
  organizationName?: string | null // added 4/23/2025, not populated for existing users
  organizationRole?: string | null
  workspaceRole?: string | null
  // Populated by /api/oauth/profile
  displayName?: string
  hasExtraUsageEnabled?: boolean
  billingType?: BillingType | null
  /**
   * densable pbr seat tier. Usage-based enterprise is
   * `enterprise_usage_based` (same token billingType may carry).
   */
  seatTier?: string | null
  accountCreatedAt?: string
  subscriptionCreatedAt?: string
}

// TODO: 'emacs' is kept for backward compatibility - remove after a few releases
type EditorMode = 'emacs' | (typeof EDITOR_MODES)[number]

type DiffTool = 'terminal' | 'auto'

export type OutputStyle = string

export type GlobalConfig = {
  /**
   * @deprecated Use settings.apiKeyHelper instead.
   */
  apiKeyHelper?: string
  projects?: Record<string, ProjectConfig>
  numStartups: number
  installMethod?: InstallMethod
  autoUpdates?: boolean
  // Flag to distinguish protection-based disabling from user preference
  autoUpdatesProtectedForNative?: boolean
  // Session count when Doctor was last shown
  doctorShownAtSession?: number
  userID?: string
  theme: ThemeSetting
  hasCompletedOnboarding?: boolean
  // Tracks the last version that reset onboarding, used with MIN_VERSION_REQUIRING_ONBOARDING_RESET
  lastOnboardingVersion?: string
  // Tracks the last version for which release notes were seen, used for managing release notes
  lastReleaseNotesSeen?: string
  // Timestamp when changelog was last fetched (content stored in ~/.claude/cache/changelog.md)
  changelogLastFetched?: number
  // @deprecated - Migrated to ~/.claude/cache/changelog.md. Keep for migration support.
  cachedChangelog?: string
  mcpServers?: Record<string, McpServerConfig>
  // claude.ai MCP connectors that have successfully connected at least once.
  // Used to gate "connector unavailable" / "needs auth" startup notifications:
  // a connector the user has actually used is worth flagging when it breaks,
  // but an org-configured connector that's been needs-auth since day one is
  // something the user has demonstrably ignored and shouldn't nag about.
  claudeAiMcpEverConnected?: string[]
  preferredNotifChannel: NotificationChannel
  /**
   * @deprecated. Use the Notification hook instead (docs/hooks.md).
   */
  customNotifyCommand?: string
  verbose: boolean
  customApiKeyResponses?: {
    approved?: string[]
    rejected?: string[]
  }
  primaryApiKey?: string // Primary API key for the user when no environment variable is set, set via oauth (TODO: rename)
  /**
   * Workspace API key saved via /login UI (sk-ant-api03-*).
   * Stored in plaintext — file should be gitignored and chmod 600.
   * ANTHROPIC_API_KEY env var takes precedence when both are present.
   */
  workspaceApiKey?: string
  hasAcknowledgedCostThreshold?: boolean
  /** densable classifier billing notice ack timestamp (H5t / lcn). */
  autoModeClassifierBillingNoticeAcknowledgedAt?: number
  hasSeenUndercoverAutoNotice?: boolean // ant-only: whether the one-time auto-undercover explainer has been shown
  hasSeenUltraplanTerms?: boolean // ant-only: whether the one-time CCR terms notice has been shown in the ultraplan launch dialog
  hasResetAutoModeOptInForDefaultOffer?: boolean // ant-only: one-shot migration guard, re-prompts churned auto-mode users
  oauthAccount?: AccountInfo
  /** Official 2.1.339 (#3): Remembered "don't ask again" account-switch moves keyed by source owner key -> target owner keys. */
  approvedAccountMoves?: Record<string, string[]>
  iterm2KeyBindingInstalled?: boolean // Legacy - keeping for backward compatibility
  editorMode?: EditorMode
  bypassPermissionsModeAccepted?: boolean
  hasUsedBackslashReturn?: boolean
  autoCompactEnabled: boolean // Controls whether auto-compact is enabled
  autoScrollEnabled: boolean // Auto-scroll the conversation view to bottom (fullscreen mode only)
  showTurnDuration: boolean // Controls whether to show turn duration message (e.g., "Cooked for 1m 6s")
  /** densable bvr `externalEditorContext` — last response in $EDITOR / IDE. */
  externalEditorContext?: boolean
  /** densable bvr `timestamps` persist. Default false. */
  showMessageTimestamps?: boolean
  /** densable bvr `defaultToAgentsView`. Default false. */
  defaultToAgentsView?: boolean
  /**
   * densable tip gate — set true on first Agents/FleetView open
   * (`!le().hasOpenedAgentsView` then Ae stamp).
   */
  hasOpenedAgentsView?: boolean
  /**
   * densable tip gate — read by agents-view-multiclauding tip alongside
   * hasOpenedAgentsView. Gold 2.1.289 CLI SEA has **no** stamp writer for this
   * key (only tip OR-read); first fleet open stamps `hasOpenedAgentsView` alone.
   * Keep the key for tip parity / cross-surface readers — do not invent a CLI
   * producer.
   */
  hasUsedAgentsFleet?: boolean
  /** densable bvr `leftArrowOpensAgents`. Default true when the row is shown. */
  leftArrowOpensAgents?: boolean
  /**
   * @deprecated Use settings.env instead.
   */
  env: { [key: string]: string } // Environment variables to set for the CLI
  hasSeenTasksHint?: boolean // Whether the user has seen the tasks hint
  hasUsedStash?: boolean // Whether the user has used the stash feature (Ctrl+S)
  hasUsedBackgroundTask?: boolean // Whether the user has backgrounded a task (Ctrl+B)
  /**
   * densable `At().hasRemoteEnvironment` — global. True when the org has ≥1
   * environment_providers entry (synced in fetchEnvironments) or after a
   * non-bundle CCR session create (ZCu global:true when seed_bundle is null).
   * Gates tengu_neapolitan with hasUsedRemoteSession.
   */
  hasRemoteEnvironment?: boolean
  queuedCommandUpHintCount?: number // Counter for how many times the user has seen the queued command up hint
  diffTool?: DiffTool // Which tool to use for displaying diffs (terminal or vscode)

  // Terminal setup state tracking
  iterm2SetupInProgress?: boolean
  iterm2BackupPath?: string // Path to the backup file for iTerm2 preferences
  appleTerminalBackupPath?: string // Path to the backup file for Terminal.app preferences
  appleTerminalSetupInProgress?: boolean // Whether Terminal.app setup is currently in progress

  // Key binding setup tracking
  shiftEnterKeyBindingInstalled?: boolean // Whether Shift+Enter key binding is installed (for iTerm2 or VSCode)
  optionAsMetaKeyInstalled?: boolean // Whether Option as Meta key is installed (for Terminal.app)

  // IDE configurations
  autoConnectIde?: boolean // Whether to automatically connect to IDE on startup if exactly one valid IDE is available
  autoInstallIdeExtension?: boolean // Whether to automatically install IDE extensions when running from within an IDE

  // IDE dialogs
  hasIdeOnboardingBeenShown?: Record<string, boolean> // Map of terminal name to whether IDE onboarding has been shown
  ideHintShownCount?: number // Number of times the /ide command hint has been shown
  hasIdeAutoConnectDialogBeenShown?: boolean // Whether the auto-connect IDE dialog has been shown

  tipsHistory: {
    [tipId: string]: number // Key is tipId, value is the numStartups when tip was last shown
  }
  /**
   * densable 2.1.217 `tipLifetimeShownCounts` — cumulative show count per tip id
   * (bumped only when tipsHistory is written for a new startup).
   */
  tipLifetimeShownCounts?: {
    [tipId: string]: number
  }
  /**
   * densable 2.1.247 `Ohe` / `pluginSuggestionShownCounts` — reader only.
   * This SEA has no write site.
   */
  pluginSuggestionShownCounts?: {
    [pluginId: string]: number
  }

  // /buddy companion soul — bones regenerated from userId on read. See src/buddy/.
  companion?: StoredCompanion
  companionMuted?: boolean

  // Feedback survey tracking
  feedbackSurveyState?: {
    lastShownTime?: number
  }

  /**
   * densable `ar().hasSeenAutoDefaultNudge` — IDE auto-default nudge latch
   * (vscodeSdkMcp Fjc). Once true, further nudge events are ignored.
   */
  hasSeenAutoDefaultNudge?: boolean
  /** densable `hasSeenAutoModeOutsideReadPrompt` — first auto-mode outside-read Yes/Block latch. */
  hasSeenAutoModeOutsideReadPrompt?: boolean
  /** Official 2.1.336 (#189, chunk-vjatfz3s.js): account/device IDs that answered the one-time lower auto-compact window prompt. */
  lowerAutoWindowAnsweredBy?: string[]
  /** Official 2.1.336 (#189, chunk-vjatfz3s.js): account/device IDs shown the one-time lower auto-compact window dialog. */
  lowerAutoWindowAskedOf?: string[]
  /** Official 2.1.336 (#189, chunk-vjatfz3s.js): account/device IDs where first try occurred for the lower auto-compact window prompt. */
  lowerAutoWindowTriedOn?: string[]
  /** Official 2.1.336 (#189, chunk-vjatfz3s.js): account/device IDs shown the lower auto-compact window notice line. */
  lowerAutoWindowToldTo?: string[]
  /** Official 2.1.336 (#189, chunk-vjatfz3s.js): model profile settings keys kept at their prior auto-compact window. */
  lowerAutoWindowKeptProfiles?: string[]
  /** Official 2.1.335 (#80, chunk-kmv5s1pf.js): per-account/device choice for computer-use first-use consent. */
  computerUseChoices?: Record<string, 'on' | 'off'>
  /** Legacy/fallback boolean flag for computer-use first-use consent. */
  computerUseFirstUseAccepted?: boolean
  /** Official 2.1.328: user accepted Code Mode caveats dialog. */
  codeModeCaveatsAcceptedV1?: boolean
  /** Official 2.1.328: user accepted Code Mode auto-mode safety check caveat. */
  codeModeAutoModeCaveatAcceptedV1?: boolean

  // Transcript share prompt tracking ("Don't ask again")
  transcriptShareDismissed?: boolean

  // Official: dismiss cold-start 'claude daemon install' prompt forever
  daemonInstallPromptDismissed?: boolean

  /**
   * Official fleetViewGroupMode — Agents View grouping: state | directory | group.
   * Persisted across `claude agents` opens (Ctrl+S cycles).
   */
  fleetViewGroupMode?: 'state' | 'directory' | 'group'

  // Memory usage tracking
  memoryUsageCount: number // Number of times user has added to memory

  // Sonnet-1M configs
  hasShownS1MWelcomeV2?: Record<string, boolean> // Whether the Sonnet-1M v2 welcome message has been shown per org
  // Cache of Sonnet-1M subscriber access per org - key is org ID
  // hasAccess means "hasAccessAsDefault" but the old name is kept for backward
  // compatibility.
  s1mAccessCache?: Record<
    string,
    { hasAccess: boolean; hasAccessNotAsDefault?: boolean; timestamp: number }
  >
  // Cache of Sonnet-1M PayG access per org - key is org ID
  // hasAccess means "hasAccessAsDefault" but the old name is kept for backward
  // compatibility.
  s1mNonSubscriberAccessCache?: Record<
    string,
    { hasAccess: boolean; hasAccessNotAsDefault?: boolean; timestamp: number }
  >

  // Guest passes eligibility cache per org - key is org ID
  passesEligibilityCache?: Record<
    string,
    ReferralEligibilityResponse & { timestamp: number }
  >

  // Grove config cache per account - key is account UUID
  groveConfigCache?: Record<
    string,
    { grove_enabled: boolean; timestamp: number }
  >

  // Guest passes upsell tracking
  passesUpsellSeenCount?: number // Number of times the guest passes upsell has been shown
  hasVisitedPasses?: boolean // Whether the user has visited /passes command
  // Official 2.1.336 (#183) per-org cached guest pass counts for upsell refresh
  passesLastSeenByOrg?: Record<
    string,
    { remaining: number; limit: number | null }
  >
  passesLastSeenRemaining?: number // Last seen remaining_passes count — reset upsell when it increases

  // Overage credit grant upsell tracking (keyed by org UUID — multi-org users).
  // Inlined shape (not import()) because config.ts is in the SDK build surface
  // and the SDK bundler can't resolve CLI service modules.
  overageCreditGrantCache?: Record<
    string,
    {
      info: {
        available: boolean
        eligible: boolean
        granted: boolean
        amount_minor_units: number | null
        currency: string | null
      }
      timestamp: number
    }
  >
  overageCreditUpsellSeenCount?: number // Number of times the overage credit upsell has been shown
  hasVisitedExtraUsage?: boolean // Whether the user has visited /extra-usage — hides credit upsells

  // Display language preference
  preferredLanguage?: 'auto' | 'en' | 'zh' // auto = follow system locale, en = English, zh = 中文

  // Voice mode notice tracking
  voiceNoticeSeenCount?: number // Number of times the voice-mode-available notice has been shown
  voiceLangHintShownCount?: number // Number of times the /voice dictation-language hint has been shown
  voiceLangHintLastLanguage?: string // Resolved STT language code when the hint was last shown — reset count when it changes
  voiceFooterHintSeenCount?: number // Number of sessions the "hold X to speak" footer hint has been shown
  /** densable leftover Fqe `cDt` / `vqe` / `ore` */
  feedbackDraftsTurnOffPromptDeclines?: number

  // densable 2.1.239 tengu_willow_crate REPL diff sidebar (not in GLOBAL_CONFIG_KEYS)
  diffSidebarOpen?: boolean
  diffSidebarBaseMode?: 'session' | 'uncommitted' | 'branch'

  // Opus 1M merge notice tracking
  opus1mMergeNoticeSeenCount?: number // Number of times the opus-1m-merge notice has been shown

  // Experiment enrollment notice tracking (keyed by experiment id)
  experimentNoticesSeenCount?: Record<string, number>

  // OpusPlan experiment config
  hasShownOpusPlanWelcome?: Record<string, boolean> // Whether the OpusPlan welcome message has been shown per org

  // Queue usage tracking
  promptQueueUseCount: number // Number of times use has used the prompt queue

  // Btw usage tracking
  btwUseCount: number // Number of times user has used /btw

  // Plan mode usage tracking
  lastPlanModeUse?: number // Timestamp of last plan mode usage

  // Subscription notice tracking
  subscriptionNoticeCount?: number // Number of times the subscription notice has been shown
  hasAvailableSubscription?: boolean // Cached result of whether user has a subscription available
  subscriptionUpsellShownCount?: number // Number of times the subscription upsell has been shown (deprecated)
  recommendedSubscription?: string // Cached config value from Statsig (deprecated)

  // Todo feature configuration
  todoFeatureEnabled: boolean // Whether the todo feature is enabled
  showExpandedTodos?: boolean // Whether to show todos expanded, even when empty
  showSpinnerTree?: boolean // Whether to show the teammate spinner tree instead of pills

  // First start time tracking
  firstStartTime?: string // ISO timestamp when Claude Code was first started on this machine
  // densable mzo — CLI version at first start (string MACRO.VERSION, not MACRO blob)
  firstStartVersion?: string

  messageIdleNotifThresholdMs: number // How long the user has to have been idle to get a notification that Claude is done generating

  githubActionSetupCount?: number // Number of times the user has set up the GitHub Action
  slackAppInstallCount?: number // Number of times the user has clicked to install the Slack app

  // File checkpointing configuration
  fileCheckpointingEnabled: boolean

  // Terminal progress bar configuration (OSC 9;4)
  terminalProgressBarEnabled: boolean

  // Terminal tab status indicator (OSC 21337). When on, emits a colored
  // dot + status text to the tab sidebar and drops the spinner prefix
  // from the title (the dot makes it redundant).
  showStatusInTerminalTab?: boolean

  // Push-notification toggles (set via /config). Default off — explicit opt-in required.
  taskCompleteNotifEnabled?: boolean
  inputNeededNotifEnabled?: boolean
  agentPushNotifEnabled?: boolean
  /** Official 2.1.353 (#253): show session name + start of Claude's reply in local desktop notifications (default true). */
  showNotificationPreviews?: boolean
  pushNotifUpsellSeenCount?: number
  remoteControlUpsellSeenCount?: number
  hasUsedRemoteControl?: boolean

  // Claude Code usage tracking
  claudeCodeFirstTokenDate?: string // ISO timestamp of the user's first Claude Code OAuth token

  // Model switch callout tracking (ant-only)
  modelSwitchCalloutDismissed?: boolean // Whether user chose "Don't show again"
  modelSwitchCalloutLastShown?: number // Timestamp of last shown (don't show for 24h)
  modelSwitchCalloutVersion?: string

  // Effort callout tracking - shown once for Opus 4.6 users
  effortCalloutDismissed?: boolean // v1 - legacy, read to suppress v2 for Pro users who already saw it
  effortCalloutV2Dismissed?: boolean

  // Remote callout tracking - shown once before first bridge enable
  remoteDialogSeen?: boolean

  /**
   * densable remoteControlReadyPushKey / remoteControlReadyPushCount (#31).
   * Impression counter for RC "session ready" push (tengu_kairos_ready_nudge).
   * Key resets the counter when GrowthBook rotates impressionKey.
   */
  remoteControlReadyPushKey?: string
  remoteControlReadyPushCount?: number

  // Cross-process backoff for initReplBridge's oauth_expired_unrefreshable skip.
  // `expiresAt` is the dedup key — content-addressed, self-clears when /login
  // replaces the token. `failCount` caps false positives: transient refresh
  // failures (auth server 5xx, lock errors) get 3 retries before backoff kicks
  // in, mirroring useReplBridge's MAX_CONSECUTIVE_INIT_FAILURES. Dead-token
  // accounts cap at 3 config writes; healthy+transient-blip self-heals in ~210s.
  bridgeOauthDeadExpiresAt?: number
  bridgeOauthDeadFailCount?: number

  // Desktop upsell startup dialog tracking
  desktopUpsellSeenCount?: number // Total showings (max 3)
  desktopUpsellDismissed?: boolean // "Don't ask again" picked

  // Official fullscreen TUI upsell (Npf / Ufn=3)
  fullscreenUpsellSeenCount?: number // times the fullscreen renderer upsell was shown

  /**
   * densable 2.1.236 GAP #5 fullscreen boot canary — pending PID → boot stamp.
   * Cleared on healthy settle; `died:"render_error"` marks unrecoverable start.
   */
  fullscreenBootPending?: Record<
    string,
    {
      startedAt: number
      version: string
      host: string
      platform: string
      died?: 'render_error'
    }
  >
  /** densable fullscreenBootStrikes — same-version crash strikes before sticky. */
  fullscreenBootStrikes?: {
    count: number
    version: string
  }
  /**
   * densable fullscreenAutoDisabled — sticky auto-disable for VERSION.
   * Cleared by `/tui fullscreen` (FJi) or version bump.
   */
  fullscreenAutoDisabled?: {
    version: string
    at: number
    strikes: number
  }

  // Resume-return dialog tracking (tengu_gleaming_fair / CBp)
  resumeReturnDismissed?: boolean // "Don't ask me again" picked

  /** Gold #1292 — capped (256) list of seen security warning keys. */
  seenSecurityWarnings?: string[]

  // /config Dynamic workflow size guideline (official workflowSizeGuideline)
  // 'unrestricted' | 'small' | 'medium' | 'large' | positive agent cap number
  workflowSizeGuideline?: 'unrestricted' | 'small' | 'medium' | 'large' | number

  // Official 2.1.340 (#167): Computer Use app execution mode (macOS 15+ defaults to background)
  computerUseAppMode?: 'background' | 'foreground'

  // Opus 4.5 Pro migration tracking
  opusProMigrationComplete?: boolean
  opusProMigrationTimestamp?: number

  // Sonnet 4.5 1m migration tracking
  sonnet1m45MigrationComplete?: boolean

  // Opus 4.0/4.1 → current Opus migration (shows one-time notif)
  legacyOpusMigrationTimestamp?: number

  // Sonnet 4.5 → 4.6 migration (pro/max/team premium)
  sonnet45To46MigrationTimestamp?: number

  // Cached statsig gate values
  cachedStatsigGates: {
    [gateName: string]: boolean
  }

  // Cached statsig dynamic configs
  cachedDynamicConfigs?: { [configName: string]: unknown }

  // Cached GrowthBook feature values
  cachedGrowthBookFeatures?: { [featureName: string]: unknown }

  // Local GrowthBook overrides (ant-only, set via /config Gates tab).
  // Checked after env-var overrides but before the real resolved value.
  growthBookOverrides?: { [featureName: string]: unknown }

  // Emergency tip tracking - stores the last shown tip to prevent re-showing
  lastShownEmergencyTip?: string

  // File picker gitignore behavior
  respectGitignore: boolean // Whether file picker should respect .gitignore files (default: true). Note: .ignore files are always respected

  // Copy command behavior
  copyFullResponse: boolean // Whether /copy always copies the full response instead of showing the picker

  // Fullscreen in-app text selection behavior
  copyOnSelect?: boolean // Auto-copy to clipboard on mouse-up (undefined → true; lets cmd+c "work" via no-op)

  // GitHub repo path mapping for teleport directory switching
  // Key: "owner/repo" (lowercase), Value: array of absolute paths where repo is cloned
  githubRepoPaths?: Record<string, string[]>

  // Terminal emulator to launch for claude-cli:// deep links. Captured from
  // TERM_PROGRAM during interactive sessions since the deep link handler runs
  // headless (LaunchServices/xdg) with no TERM_PROGRAM set.
  deepLinkTerminal?: string

  // iTerm2 it2 CLI setup
  iterm2It2SetupComplete?: boolean // Whether it2 setup has been verified
  preferTmuxOverIterm2?: boolean // User preference to always use tmux over iTerm2 split panes

  // Skill usage tracking for autocomplete ranking
  skillUsage?: Record<string, { usageCount: number; lastUsedAt: number }>
  pluginUsage?: Record<
    string,
    { usageCount: number; lastUsedAt: number; lastUsedNumStartups?: number }
  >
  /**
   * densable 2.1.223 `codeReviewLastEffort` — last effort level the user typed
   * on `/code-review` (or alias `/review`). Reused when no level is given.
   */
  codeReviewLastEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /**
   * densable 2.1.289 `codeReviewLastMaxFindings` — last `--max-findings` the user
   * typed on `/code-review`. Reused until `--max-findings default` clears it.
   * `all` = no cap; number = report up to n.
   */
  codeReviewLastMaxFindings?: number | 'all'
  // Official marketplace auto-install tracking
  officialMarketplaceAutoInstallAttempted?: boolean // Whether auto-install was attempted
  officialMarketplaceAutoInstalled?: boolean // Whether auto-install succeeded
  officialMarketplaceAutoInstallFailReason?:
    | 'policy_blocked'
    | 'git_unavailable'
    | 'gcs_unavailable'
    | 'unknown' // Reason for failure if applicable
  officialMarketplaceAutoInstallRetryCount?: number // Number of retry attempts
  officialMarketplaceAutoInstallLastAttemptTime?: number // Timestamp of last attempt
  officialMarketplaceAutoInstallNextRetryTime?: number // Earliest time to retry again

  // Claude in Chrome settings
  hasCompletedClaudeInChromeOnboarding?: boolean // Whether Claude in Chrome onboarding has been shown
  claudeInChromeDefaultEnabled?: boolean // Whether Claude in Chrome is enabled by default (undefined means platform default)
  cachedChromeExtensionInstalled?: boolean // Cached result of whether Chrome extension is installed
  /**
   * densable `chromeInstallUpsellDismissed` — dont_ask_again on install upsell.
   */
  chromeInstallUpsellDismissed?: boolean

  // Chrome extension pairing state (persisted across sessions)
  chromeExtension?: {
    pairedDeviceId?: string
    pairedDeviceName?: string
  }

  // LSP plugin recommendation preferences
  lspRecommendationDisabled?: boolean // Disable all LSP plugin recommendations
  lspRecommendationNeverPlugins?: string[] // Plugin IDs to never suggest
  lspRecommendationIgnoredCount?: number // Track ignored recommendations (stops after 5)

  // Claude Code hint protocol state (<claude-code-hint /> tags from CLIs/SDKs).
  // Nested by hint type so future types (docs, mcp, ...) slot in without new
  // top-level keys.
  claudeCodeHints?: {
    // Plugin IDs the user has already been prompted for. Show-once semantics:
    // recorded regardless of yes/no response, never re-prompted. Capped at
    // 100 entries to bound config growth — past that, hints stop entirely.
    plugin?: string[]
    // User chose "don't show plugin installation hints again" from the dialog.
    disabled?: boolean
  }

  // Permission explainer configuration
  permissionExplainerEnabled?: boolean // Enable Haiku-generated explanations for permission requests (default: true)

  // Teammate spawn mode: 'auto' | 'tmux' | 'iterm2' | 'windows-terminal' | 'in-process'
  teammateMode?: 'auto' | 'tmux' | 'iterm2' | 'windows-terminal' | 'in-process' // How to spawn teammates (default: 'auto')
  // Official 2.1.331: mirror local sessions to claude.ai as view-only
  autoUploadSessions?: boolean

  // PR status footer configuration (feature-flagged via GrowthBook)
  prStatusFooterEnabled?: boolean // Show PR review status in footer (default: true)

  // Tmux live panel visibility (ant-only, toggled via Enter on tmux pill)
  tungstenPanelVisible?: boolean

  // Cached org-level fast mode status from the API.
  // Used to detect cross-session changes and notify users.
  penguinModeOrgEnabled?: boolean

  // Epoch ms when background refreshes last ran (fast mode, quota, passes, client data).
  // Used with tengu_cicada_nap_ms to throttle API calls
  startupPrefetchedAt?: number

  // Run Remote Control at startup (requires BRIDGE_MODE)
  // undefined = use default (see getRemoteControlAtStartup() for precedence)
  remoteControlAtStartup?: boolean
  /**
   * densable 2.1.289 `remoteHomeSettingsMode` — GlobalConfig, not settings.json.
   * `forward` | `keep_local`. Absent = unanswered (gold `_k` default omits it).
   */
  remoteHomeSettingsMode?: 'forward' | 'keep_local'

  /**
   * densable multi-env Remote Control server list (OWs / qpn / jpn).
   * Array of {dir, name?, spawnMode?, ...} or legacy single object with dir.
   * Managed by addRemoteControlServer / removeRemoteControlServer.
   */
  remoteControl?:
    | Array<{
        dir: string
        name?: string
        spawnMode?: 'same-dir' | 'worktree'
        capacity?: number
        permissionMode?: string
        sandbox?: boolean
        createSessionOnStart?: boolean
      }>
    | {
        dir: string
        name?: string
        spawnMode?: 'same-dir' | 'worktree'
        capacity?: number
        permissionMode?: string
        sandbox?: boolean
        createSessionOnStart?: boolean
      }

  // Cached extra usage disabled reason from the last API response
  // undefined = no cache, null = extra usage enabled, string = disabled reason.
  cachedExtraUsageDisabledReason?: string | null

  /**
   * Official 2.1.319 (#1728): persists server refusal of product feedback for a
   * principal so Claude-drafted feedback, surveys, and /feedback stay hidden
   * across restarts (7-day TTL).
   */
  feedbackRefusedByServer?: {
    principal: string
    at: number
  }

  /**
   * Official 2.1.321 (#1940): tracks saved `claude-fable-5-1` -> `fable`
   * model pick migration on Team/Enterprise plans.
   */
  fable51OrgPickMoveDone?: boolean
  fable51OrgPickMoveWaitingSince?: number

  /**
   * Official `cachedUsageUtilization` (`V0a` / `K0a` / `I`).
   * Last-known `/api/oauth/usage` snapshot for `/usage` seed when headers
   * are empty. Write debounce 5m; read TTL 1h; account mismatch clears.
   */
  cachedUsageUtilization?: {
    fetchedAtMs: number
    accountUuid?: string
    utilization: {
      five_hour?: {
        utilization: number | null
        resets_at: string | null
      } | null
      seven_day?: {
        utilization: number | null
        resets_at: string | null
      } | null
      seven_day_oauth_apps?: {
        utilization: number | null
        resets_at: string | null
      } | null
      seven_day_opus?: {
        utilization: number | null
        resets_at: string | null
      } | null
      seven_day_sonnet?: {
        utilization: number | null
        resets_at: string | null
      } | null
      cinder_cove?: {
        utilization: number | null
        resets_at: string | null
      } | null
      extra_usage?: {
        is_enabled: boolean
        monthly_limit: number | null
        used_credits: number | null
        utilization: number | null
        currency?: string | null
        disabled_reason?: string | null
      } | null
      limits?: Array<{
        kind: string
        group: string
        percent: number
        resets_at: string | null
        scope?: {
          model?: { display_name: string } | null
          surface?: { display_name: string } | null
        } | null
      }> | null
    }
  }

  // Official Fable 5 overage consent (fableOverageConsentV2) keyed by
  // organizationUuid or `acct:${accountUuid}`.
  fableOverageConsentV2?: { [key: string]: boolean }

  // Auto permissions notification tracking (ant-only)
  autoPermissionsNotificationCount?: number // Number of times the auto permissions notification has been shown

  // Speculation configuration (ant-only)
  speculationEnabled?: boolean // Whether speculation is enabled (default: true)

  // Client data for server-side experiments (fetched during bootstrap).
  clientDataCache?: Record<string, unknown> | null
  /**
   * densable `le().clientDataCacheSlots` — keyed leftoverQrr slots (`nWe` / `Sw`).
   * Gold persist is `oXo` merge on bootstrap; logout clears (`TZt`).
   */
  clientDataCacheSlots?: Record<
    string,
    {
      data: Record<string, unknown> | null
      model?: string
      at?: number
      entrypoint?: string | null
      org?: string | null
    }
  > | null

  // Additional model options for the model picker (fetched during bootstrap).
  additionalModelOptionsCache?: ModelOption[]

  /**
   * Official 2.1.196 org_model_default cache from bootstrap.
   * When set, /model shows "Org default" and may override user model selection.
   */
  orgModelDefaultCache?: {
    name: string
    updated_at: string
    data_source: string
    override_user_selection: boolean
    default_effort_level?: string | null
    override_user_effort?: boolean | null
    orgUuid?: string
  } | null

  /**
   * densable modelAccessCache from bootstrap `model_access`.
   * Drives S8t org maxEffortLevel clamp (firstParty/gateway).
   */
  modelAccessCache?: Array<{
    apiName: string
    entitled: boolean
    maxEffortLevel?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  }>

  /**
   * densable launch-effort pin release flags (p0e / St / N9).
   * false/absent = still pinned to catalog default for that family;
   * true = user changed effort — pin released (persists across CLI restarts).
   */
  unpinOpus47LaunchEffort?: boolean
  unpinOpus48LaunchEffort?: boolean
  unpinFable5LaunchEffort?: boolean

  /**
   * densable 2.1.224 #28 `replBridgePlaceholders` — server session ids minted
   * by this machine that may still be live on the server after the owner
   * process died. Swept (ULp) after each RC mint to archive untouched orphans.
   * Key: cse_* / session_* id; value: owner pid + procStart + createdAt.
   */
  replBridgePlaceholders?: Record<
    string,
    {
      pid: number
      procStart?: string
      createdAt: number
    }
  >

  /** Last-seen org_model_default.updated_at (suppresses repeat clear/notice). */
  lastSeenOrgDefaultUpdatedAt?: string

  /**
   * densable ICy / UCy / `cr().agentLastUsed` — Fleet template last-used
   * timestamps (ms). Persisted via saveGlobalConfig (St analog). Not a
   * settings UI key.
   */
  agentLastUsed?: Record<string, number>

  // Disk cache for /api/claude_code/organizations/metrics_enabled.
  // Org-level settings change rarely; persisting across processes avoids a
  // cold API call on every `claude -p` invocation.
  metricsStatusCache?: {
    enabled: boolean
    timestamp: number
  }

  // Version of the last-applied migration set. When equal to
  // CURRENT_MIGRATION_VERSION, runMigrations() skips all sync migrations
  // (avoiding 11× saveGlobalConfig lock+re-read on every startup).
  migrationVersion?: number

  /**
   * Official 2.1.328 (`chunk@308207798.js @18373`): declined Bedrock/Vertex
   * model upgrade keys per tier (`{ [tier]: "<fromKey>-><toKey>" }`).
   */
  bedrockDeclinedUpgrades?: Record<string, string>
  vertexDeclinedUpgrades?: Record<string, string>

  /**
   * Official 2.1.353: reduce animations/motion. When undefined, honors OS
   * Reduce Motion setting (macOS / Linux GNOME). Explicit false disables.
   */
  reduceMotion?: boolean
  /**
   * Official 2.1.352: wheel scroll acceleration in fullscreen. When undefined,
   * defaults to false in Terminal.app, Ghostty, and Rex; true elsewhere.
   */
  wheelScrollAccelerationEnabled?: boolean

  /**
   * densable `pluginPanes` — dock/inline room from pane grip `keepRoom` (`iL`/`T4`)
   * + asked latch soft persist (`mL` / `keepAsked` / `keptAsked`).
   */
  pluginPanes?: {
    dockColumns?: number | null
    inlineRows?: number | null
    /** densable `pluginPanes.asked` — max 64 `{plugin,id}` rows. */
    asked?: Array<{ plugin: string; id: string }>
  }
}

/**
 * Factory for a fresh default GlobalConfig. Used instead of deep-cloning a
 * shared constant — the nested containers (arrays, records) are all empty, so
 * a factory gives fresh refs at zero clone cost.
 */
export function createDefaultGlobalConfig(): GlobalConfig {
  return {
    numStartups: 0,
    installMethod: undefined,
    autoUpdates: undefined,
    theme: 'dark',
    preferredNotifChannel: 'auto',
    showNotificationPreviews: true,
    verbose: false,
    editorMode: 'normal',
    autoCompactEnabled: true,
    autoScrollEnabled: true,
    showTurnDuration: true,
    externalEditorContext: false,
    showMessageTimestamps: false,
    defaultToAgentsView: false,
    hasOpenedAgentsView: false,
    hasUsedAgentsFleet: false,
    leftArrowOpensAgents: true,
    hasSeenTasksHint: false,
    hasUsedStash: false,
    hasUsedBackgroundTask: false,
    queuedCommandUpHintCount: 0,
    diffTool: 'auto',
    customApiKeyResponses: {
      approved: [],
      rejected: [],
    },
    env: {},
    tipsHistory: {},
    tipLifetimeShownCounts: {},
    memoryUsageCount: 0,
    promptQueueUseCount: 0,
    btwUseCount: 0,
    todoFeatureEnabled: true,
    showExpandedTodos: false,
    messageIdleNotifThresholdMs: 60000,
    autoConnectIde: false,
    autoInstallIdeExtension: true,
    fileCheckpointingEnabled: true,
    terminalProgressBarEnabled: true,
    cachedStatsigGates: {},
    cachedDynamicConfigs: {},
    cachedGrowthBookFeatures: {},
    respectGitignore: true,
    copyFullResponse: false,
    // densable p0e: launch pins active until N9
    unpinOpus47LaunchEffort: false,
    unpinOpus48LaunchEffort: false,
    unpinFable5LaunchEffort: false,
    // densable At().hasRemoteEnvironment — synced from fetchEnvironments + ZCu
    hasRemoteEnvironment: false,
  }
}

export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = createDefaultGlobalConfig()

export const GLOBAL_CONFIG_KEYS = [
  'apiKeyHelper',
  'installMethod',
  'autoUpdates',
  'autoUpdatesProtectedForNative',
  'theme',
  'verbose',
  'preferredNotifChannel',
  'showNotificationPreviews',
  'shiftEnterKeyBindingInstalled',
  'editorMode',
  'hasUsedBackslashReturn',
  'autoCompactEnabled',
  'autoScrollEnabled',
  'showTurnDuration',
  'externalEditorContext',
  'showMessageTimestamps',
  'diffTool',
  'env',
  'tipsHistory',
  'todoFeatureEnabled',
  'showExpandedTodos',
  'messageIdleNotifThresholdMs',
  'autoConnectIde',
  'autoInstallIdeExtension',
  'fileCheckpointingEnabled',
  'terminalProgressBarEnabled',
  'showStatusInTerminalTab',
  'taskCompleteNotifEnabled',
  'inputNeededNotifEnabled',
  'agentPushNotifEnabled',
  'pushNotifUpsellSeenCount',
  'remoteControlUpsellSeenCount',
  'respectGitignore',
  'claudeInChromeDefaultEnabled',
  'hasCompletedClaudeInChromeOnboarding',
  'lspRecommendationDisabled',
  'lspRecommendationNeverPlugins',
  'lspRecommendationIgnoredCount',
  'copyFullResponse',
  'copyOnSelect',
  'leftArrowOpensAgents',
  'defaultToAgentsView',
  'hasOpenedAgentsView',
  'hasUsedAgentsFleet',
  'permissionExplainerEnabled',
  'prStatusFooterEnabled',
  'remoteControlAtStartup',
  'remoteHomeSettingsMode',
  'remoteDialogSeen',
  'reduceMotion',
  'wheelScrollAccelerationEnabled',
] as const

const WHEEL_SCROLL_ACCEL_OFF_TERM_PROGRAMS = new Set([
  'apple_terminal',
  'ghostty',
  'rex',
])

/**
 * Official 2.1.352: `wheelScrollAccelerationEnabled` defaults to `false` in
 * Terminal.app (`Apple_Terminal`), Ghostty, and Rex, and `true` elsewhere.
 */
export function getDefaultWheelScrollAccelerationEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const termProgram = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  if (WHEEL_SCROLL_ACCEL_OFF_TERM_PROGRAMS.has(termProgram)) {
    return false
  }
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (term.includes('ghostty')) {
    return false
  }
  return true
}

// Shared test-mode in-memory config singletons
export const TEST_GLOBAL_CONFIG_FOR_TESTING: GlobalConfig = {
  ...DEFAULT_GLOBAL_CONFIG,
  autoUpdates: false,
}

export const TEST_PROJECT_CONFIG_FOR_TESTING: ProjectConfig = {
  ...DEFAULT_PROJECT_CONFIG,
}
