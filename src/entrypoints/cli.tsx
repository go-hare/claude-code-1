#!/usr/bin/env bun
// Performance shim MUST be the first import — it replaces globalThis.performance
// with a JS-backed implementation before React/OTel capture the native reference.
// Without this, JSC's C++ Vector grows without bound in long-running sessions.
import '../utils/performanceShim.js';
import { feature } from 'bun:bundle';
import { expandTildeInEqualsPathFlags, isEnvTruthy } from '../utils/envUtils.js';
import { getStartupCwdError } from '../utils/startupCwd.js';
import { isForceInteractiveEnabled, consumeAgentViewRelaunch } from '../utils/residualFinalEnvGates.js';

export { expandTildeInEqualsPathFlags };

const expandedProcessArgv = expandTildeInEqualsPathFlags(process.argv);
if (expandedProcessArgv !== process.argv) {
  process.argv = expandedProcessArgv;
}

/**
 * Official 2.1.345 (#341): Prime fast-path credentials asynchronously during
 * startup without blocking the initial prompt mount.
 */
let fastPathCredentialsPrimed = false;
export function primeFastPathCredentials(): void {
  if (fastPathCredentialsPrimed) return;
  fastPathCredentialsPrimed = true;
  if (process.env.CLAUDE_CODE_SIMPLE === '1' || process.argv.includes('--bare')) {
    return;
  }
  queueMicrotask(() => {
    void import('../utils/auth.js')
      .then(m => {
        if (typeof m.getClaudeAIOAuthTokens === 'function') {
          m.getClaudeAIOAuthTokens();
        }
      })
      .catch(() => {
        // best-effort fast-path credential warm-up
      });
  });
}

// Runtime fallback for MACRO.* when not injected by build/dev defines.
// This happens when running cli.tsx directly (not via `bun run dev` or built dist/).
if (typeof globalThis.MACRO === 'undefined') {
  (globalThis as unknown as { MACRO: typeof MACRO }).MACRO = {
    VERSION: process.env.CLAUDE_CODE_VERSION || '2.7.312',
    BUILD_TIME: new Date().toISOString(),
    // Official densable embeds GIT_SHA; empty when not built via defines.
    GIT_SHA: process.env.GIT_SHA || process.env.SOURCE_COMMIT || '',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
    NATIVE_PACKAGE_URL: '',
    PACKAGE_URL: '',
    VERSION_CHANGELOG: '',
  };
}

// Official FORCE_INTERACTIVE densable.
let forceInteractiveEarly = isForceInteractiveEnabled();
if (forceInteractiveEarly) {
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    if (!stream.isTTY) {
      try {
        Object.defineProperty(stream, 'isTTY', {
          value: true,
          configurable: true,
        });
      } catch {
        // Best-effort dev-only override for nested bun launch on Windows.
      }
    }
  }
}

// densable: Windows must not resolve relative paths against a deleted cwd.
// eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
process.env.NoDefaultCurrentDirectoryInExePath = '1';

/**
 * Gold 334 (#80/#264): harden Windows startup on company PCs and machines with
 * security/EDR software by guarding early stdout/stderr pipe errors so transient
 * console handle errors never cause a silent exit with no output shortly after start.
 */
export function installWindowsEarlyStartupGuards(
  platform: NodeJS.Platform = process.platform,
  streams: {
    stdout?: { on?: (event: string, listener: (err: NodeJS.ErrnoException) => void) => unknown };
    stderr?: { on?: (event: string, listener: (err: NodeJS.ErrnoException) => void) => unknown };
  } = { stdout: process.stdout, stderr: process.stderr },
): boolean {
  if (platform !== 'win32') return false;
  const ignoreTransientStreamError = (err: NodeJS.ErrnoException) => {
    if (err && (err.code === 'EPIPE' || err.code === 'EAGAIN' || err.code === 'EINVAL' || err.code === 'EOF')) {
      return;
    }
  };
  streams.stdout?.on?.('error', ignoreTransientStreamError);
  streams.stderr?.on?.('error', ignoreTransientStreamError);
  return true;
}
installWindowsEarlyStartupGuards();

import {
  classifyUnconnectedNamedPipeStdinAction,
  detectWindowsUnconnectedNamedPipeStdin,
  type UnconnectedStdinProbeResult,
} from '../cli/bg/windowsNamedPipeStdin.js';

export {
  classifyUnconnectedNamedPipeStdinAction,
  detectWindowsUnconnectedNamedPipeStdin,
  type UnconnectedStdinProbeResult,
};

// #626: chalk's supports-color returns Math.min(parseInt(FORCE_COLOR, 10), 3)
// without a lower bound; negative values (e.g. FORCE_COLOR=-1) throw
// "The `level` option should be an integer from 0 to 3" at module load.
// Sanitize before any dynamic import initializes chalk.
export function sanitizeForceColorEnv(env: NodeJS.ProcessEnv = process.env): void {
  const raw = env.FORCE_COLOR;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed < 0) {
      env.FORCE_COLOR = '0';
    }
  }
}
sanitizeForceColorEnv();

// Bugfix for corepack auto-pinning, which adds yarnpkg to peoples' package.jsons
// eslint-disable-next-line custom-rules/no-top-level-side-effects
process.env.COREPACK_ENABLE_AUTO_PIN = '0';

// Set max heap size for child processes in CCR environments (containers have 16GB)
// eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level, custom-rules/safe-env-boolean-check
if (process.env.CLAUDE_CODE_REMOTE === 'true') {
  // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
  const existing = process.env.NODE_OPTIONS || '';
  // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
  process.env.NODE_OPTIONS = existing ? `${existing} --max-old-space-size=8192` : '--max-old-space-size=8192';
}

// Harness-science L0 ablation baseline. Inlined here (not init.ts) because
// BashTool/AgentTool/PowerShellTool capture DISABLE_BACKGROUND_TASKS into
// module-level consts at import time — init() runs too late. feature() gate
// DCEs this entire block from external builds.
// eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
if (feature('ABLATION_BASELINE') && process.env.CLAUDE_CODE_ABLATION_BASELINE) {
  for (const k of [
    'CLAUDE_CODE_SIMPLE',
    'CLAUDE_CODE_DISABLE_THINKING',
    'DISABLE_INTERLEAVED_THINKING',
    'DISABLE_COMPACT',
    'DISABLE_AUTO_COMPACT',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
    'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
  ]) {
    // eslint-disable-next-line custom-rules/no-top-level-side-effects, custom-rules/no-process-env-top-level
    process.env[k] ??= '1';
  }
}

const AGENTS_PRE_VALUE_FLAGS = new Set([
  '--permission-mode',
  '--inherit-permission-mode',
  '--model',
  '--effort',
  '--agent',
  '--cwd',
  '--settings',
  '--managed-settings',
  '--setting-sources',
  '--add-dir',
  '--plugin-dir',
  '--plugin-dir-no-mcp',
  '--mcp-config',
  '--fallback-model',
  '--debug-file',
]);

const AGENTS_PRE_BOOL_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--verbose',
  '--debug',
  '-d',
  '--debug-to-stderr',
  '-d2e',
  '--strict-mcp-config',
  '--restricted',
]);

/**
 * #1883: Peel leading flags (e.g. --permission-mode, --dangerously-skip-permissions,
 * --model, --effort, --agent, --verbose, --debug, --cwd, ...) before the `agents`
 * subcommand positional so `claude --permission-mode plan --verbose agents` routes
 * to the agents fast path with all leading flags preserved.
 */
export function extractAgentsFastPathArgs(args: string[]): string[] | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return null;
    if (arg === 'agents') {
      return [...args.slice(0, i), ...args.slice(i + 1)];
    }
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    if (AGENTS_PRE_BOOL_FLAGS.has(flagName)) {
      continue;
    }
    if (AGENTS_PRE_VALUE_FLAGS.has(flagName)) {
      if (eqIdx > 0) {
        continue;
      }
      if (i + 1 < args.length) {
        i++;
        continue;
      }
      return null;
    }
    return null;
  }
  return null;
}

/**
 * Bootstrap entrypoint - checks for special flags before loading the full CLI.
 * All imports are dynamic to minimize module evaluation for fast paths.
 * Fast-path for --version has zero imports beyond this file.
 */
async function main(): Promise<void> {
  let args = process.argv.slice(2);

  // Official 2.1.345 (#267): expand --session-args-file set by self-hosted runner
  // before fast-paths or Commander run, validating --sdk-url & CLAUDE_CONFIG_DIR.
  if (args.some(a => a === '--session-args-file' || a.startsWith('--session-args-file='))) {
    const { expandSessionArgsFileInArgv } = await import('../self-hosted-runner/sessionChild.js');
    const expanded = expandSessionArgsFileInArgv(args, process.env);
    if (expanded.error) {
      console.error(expanded.error);
      process.exit(1);
    }
    args = expanded.argv;
    process.argv = [process.argv[0]!, process.argv[1]!, ...args];
  }

  // Official 2.1.345 (#43): handle Windows unconnected named-pipe stdin cleanly
  // across --bg, -p, and -p --input-format=stream-json.
  if (process.platform === 'win32' && !process.stdin.isTTY) {
    const stdinProbe = detectWindowsUnconnectedNamedPipeStdin();
    const action = classifyUnconnectedNamedPipeStdinAction(args, stdinProbe);
    if (action === 'bg-ignore') {
      try {
        process.stdin.on('error', () => {});
        process.stdin.pause();
        process.stdin.destroy();
      } catch {
        // ignore unconnected named pipe teardown errors on Windows
      }
      process.env.CLAUDE_CODE_UNCONNECTED_STDIN = '1';
    } else if (action === 'stream-json-error') {
      console.error('Error: stdin is an unconnected named pipe and cannot be read with --input-format=stream-json.');
      process.exit(1);
    } else if (action === 'print-warn') {
      console.error(
        'Warning: stdin is an unconnected named pipe on Windows and cannot be read; proceeding without stdin.',
      );
      try {
        process.stdin.on('error', () => {});
        process.stdin.pause();
      } catch {
        // ignore
      }
      process.env.CLAUDE_CODE_UNCONNECTED_STDIN = '1';
    }
  }

  // Official 2.1.326 #339: fast-path top-level `--gh-standin` argv validation.
  let ghStandinParsed: import('../self-hosted-runner/ghStandin.js').ParsedGhStandinArgs | undefined;
  if (args[0] === '--gh-standin') {
    const { parseGhStandinArgv } = await import('../self-hosted-runner/ghStandin.js');
    const parsed = parseGhStandinArgv(args);
    if (parsed === 'refused') {
      process.exitCode = 1;
      return;
    }
    ghStandinParsed = parsed;
  }

  // Official emO version path: --version/-v/-V, optional trailing --verbose → Commit SHA.
  // MACRO.VERSION / MACRO.GIT_SHA inlined at build time; zero module loading.
  if (
    (args.length === 1 || (args.length === 2 && args[1] === '--verbose')) &&
    (args[0] === '--version' || args[0] === '-v' || args[0] === '-V')
  ) {
    // Official zS(BUILD_REF_NAME) is empty in open densable; keep suffix empty.
    console.log(`${MACRO.VERSION} (Claude Code)`);
    if (args.length === 2) {
      const sha = typeof MACRO.GIT_SHA === 'string' && MACRO.GIT_SHA.length > 0 ? MACRO.GIT_SHA : '';
      if (sha) {
        console.log(`Commit: ${sha}`);
      }
    }
    return;
  }

  // densable `cku` — after --version (zero extra work on that path).
  const startupCwdError = getStartupCwdError();
  if (startupCwdError) {
    console.error(startupCwdError);
    process.exit(1);
  }

  // For all other paths, load the startup profiler
  const { profileCheckpoint } = await import('../utils/startupProfiler.js');
  // bun scripts/dev.ts pins spawn cwd + PWD to the repo so `src/` aliases
  // resolve. Do NOT process.chdir() here — later `src/` imports still consult
  // process.cwd(). createBootstrapSession reads CLAUDE_CODE_CALLER_CWD so
  // JSONL lands under ~/.claude/projects/<sanitize(options.cwd)>. Restore
  // PWD for child processes after the first `src/` import.
  {
    const callerCwd = process.env.CLAUDE_CODE_CALLER_CWD;
    if (callerCwd) {
      process.env.PWD = callerCwd;
    }
  }
  profileCheckpoint('cli_entry');

  // densable pinStorageV5FromEnv after cli_entry — skip --preload / --bg-spare.
  // Official UF default factory is qb (empty). Do not auto-call qF.
  {
    const { credentialsStoreFor, isHoverRestOn, pinCredentialsStore, pinStorageV5, pinStorageV5FromEnv } = await import(
      '../utils/storageV5/index.js'
    );
    const hoverRestSnapshot =
      args[0] !== '--preload' && args[0] !== '--bg-spare' && process.env.CLAUDE_CODE_HOVER_REST
        ? pinStorageV5FromEnv()
        : undefined;
    const pinned = pinStorageV5(hoverRestSnapshot);
    // densable A() && l !== void 0 — credentialsStoreFor (policy limits product-cut).
    if (isHoverRestOn() && pinned !== undefined) {
      pinCredentialsStore(credentialsStoreFor(pinned));
    }
  }

  // Fast-path for --dump-system-prompt: output the rendered system prompt and exit.
  // Used by prompt sensitivity evals to extract the system prompt at a specific commit.
  // Ant-only: eliminated from external builds via feature flag.
  if (feature('DUMP_SYSTEM_PROMPT') && args[0] === '--dump-system-prompt') {
    profileCheckpoint('cli_dump_system_prompt_path');
    const { enableConfigs } = await import('../utils/config.js');
    enableConfigs();
    const { getMainLoopModel } = await import('../utils/model/model.js');
    const modelIdx = args.indexOf('--model');
    const model = (modelIdx !== -1 && args[modelIdx + 1]) || getMainLoopModel();
    const { getSystemPrompt } = await import('../constants/prompts.js');
    const prompt = await getSystemPrompt([], model);
    console.log(prompt.join('\n'));
    return;
  }

  // Official 2.1.326 #339: dispatch `--gh-standin` fast-path after policy check.
  if (ghStandinParsed !== undefined) {
    profileCheckpoint('cli_gh_standin_path');
    const { loadFastPathPolicy } = await import('../utils/fastPathPolicy.js');
    const policyErr = await loadFastPathPolicy();
    if (policyErr) {
      const { exitWithError } = await import('../utils/process.js');
      exitWithError(policyErr);
    }
    const { ghStandinMain } = await import('../self-hosted-runner/ghStandin.js');
    process.exitCode = await ghStandinMain(ghStandinParsed);
    return;
  }

  if (args[0] === 'plugin' && args[1] === 'test') {
    const { pluginTestMain } = await import('../services/plugins/pluginTestRunner.js');
    process.exitCode = await pluginTestMain(args.slice(2));
    return;
  }

  // #193: `claude plugin install <plugin> --marketplace <source>`
  if (
    args[0] === 'plugin' &&
    (args[1] === 'install' || args[1] === 'i') &&
    args.slice(2).some(a => a === '--marketplace' || a.startsWith('--marketplace='))
  ) {
    profileCheckpoint('cli_plugin_install_marketplace_path');
    const { enableConfigs } = await import('../utils/config.js');
    enableConfigs();
    const { pluginInstallFromSourceFromCliArgs } = await import('../cli/handlers/plugins.js');
    await pluginInstallFromSourceFromCliArgs(args.slice(2));
    return;
  }

  if (process.argv[2] === '--eval-mock-server') {
    profileCheckpoint('cli_eval_mock_server_path');
    const { runEvalMockServer } = await import('../utils/plugins/pluginEval/evalMockServer.js');
    try {
      await runEvalMockServer(process.argv[3], process.argv[4]);
    } catch (error) {
      console.error(`--eval-mock-server: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (process.argv[2] === '--claude-in-chrome-mcp') {
    profileCheckpoint('cli_claude_in_chrome_mcp_path');
    const { runClaudeInChromeMcpServer } = await import('../utils/claudeInChrome/mcpServer.js');
    await runClaudeInChromeMcpServer();
    return;
  } else if (process.argv[2] === '--chrome-native-host') {
    profileCheckpoint('cli_chrome_native_host_path');
    const { runChromeNativeHost } = await import('../utils/claudeInChrome/chromeNativeHost.js');
    await runChromeNativeHost();
    return;
  } else if (feature('CHICAGO_MCP') && process.argv[2] === '--computer-use-mcp') {
    profileCheckpoint('cli_computer_use_mcp_path');
    const { runComputerUseMcpServer } = await import('../utils/computerUse/mcpServer.js');
    await runComputerUseMcpServer();
    return;
  }

  // Fast-path for `--acp` — ACP (Agent Client Protocol) agent mode over stdio.
  if (feature('ACP') && process.argv[2] === '--acp') {
    profileCheckpoint('cli_acp_path');
    const { runAcpAgent } = await import('../services/acp/entry.js');
    await runAcpAgent();
    return;
  }

  if (args[0] === 'weixin') {
    profileCheckpoint('cli_weixin_path');
    const { handleWeixinCli } = await import('@claude-code/weixin');
    const { enableConfigs } = await import('../utils/config.js');
    const { initializeAnalyticsSink } = await import('../services/analytics/sink.js');
    const { shutdownDatadog } = await import('../services/analytics/datadog.js');
    const { shutdown1PEventLogging } = await import('../services/analytics/firstPartyEventLogger.js');
    const { logForDebugging } = await import('../utils/debug.js');
    const { CHANNEL_PERMISSION_REQUEST_METHOD, ChannelPermissionRequestParamsSchema } = await import(
      '../services/mcp/channelNotification.js'
    );
    await handleWeixinCli(
      args.slice(1),
      {
        enableConfigs,
        initializeAnalyticsSink,
        shutdownDatadog,
        shutdown1PEventLogging,
        logForDebugging,
        registerPermissionHandler(server, handler) {
          // v2 setNotificationHandler: method string + params schema
          server.setNotificationHandler(
            CHANNEL_PERMISSION_REQUEST_METHOD,
            { params: ChannelPermissionRequestParamsSchema() },
            async params => handler(params),
          );
        },
      },
      MACRO.VERSION,
    );
    return;
  }

  // Official emO order: --daemon-worker → --bg-pty-host → --bg-spare.
  // Fast-path for `--daemon-worker=<kind>` (internal — supervisor spawns this).
  // Official: loadFastPathPolicy then runDaemonWorker.
  if (args[0] === '--daemon-worker' || args[0]?.startsWith('--daemon-worker=')) {
    if (!feature('DAEMON')) {
      console.error(
        'Error: --daemon-worker requires DAEMON feature to be enabled. Set FEATURE_DAEMON=1 or add DAEMON to DEFAULT_BUILD_FEATURES.',
      );
      process.exitCode = 1;
      return;
    }
    const { loadFastPathPolicy } = await import('../utils/fastPathPolicy.js');
    const policyErr = await loadFastPathPolicy();
    if (policyErr) {
      process.stderr.write(`${policyErr}\n`);
    }
    const kind = args[0] === '--daemon-worker' ? args[1] : args[0].split('=')[1];
    const { runDaemonWorker } = await import('../daemon/workerRegistry.js');
    await runDaemonWorker(kind);
    return;
  }

  // Fast-path for `--bg-pty-host` (internal — daemon spawns this as PTY host).
  if (args[0] === '--bg-pty-host') {
    const { runPtyHost } = await import('../daemon/ptyHost.js');
    await runPtyHost(args.slice(1));
    return;
  }

  // Official HmO: `--bg-spare <claimSock>` — pre-warmed claim host.
  if (args[0] === '--bg-spare') {
    const { runBgSpare } = await import('../daemon/bgSpare.js');
    await runBgSpare(args.slice(1));
    return;
  }

  // Fast-path for `claude [leading-flags...] agents` — agent view dashboard (#1883)
  const agentsFastPathArgs = feature('BG_SESSIONS') ? extractAgentsFastPathArgs(args) : null;
  if (agentsFastPathArgs !== null) {
    const { getAgentViewDisabledReason } = await import('../utils/residualUiEnvGates.js');
    let settingsDisableAgentView = false;
    try {
      const { enableConfigs } = await import('../utils/config.js');
      enableConfigs();
      const { getInitialSettings } = await import('../utils/settings/settings.js');
      settingsDisableAgentView = getInitialSettings().disableAgentView === true;
    } catch {
      // Settings optional before full init.
    }
    const agentViewDisabledReason = getAgentViewDisabledReason(process.env, settingsDisableAgentView);
    if (agentViewDisabledReason) {
      // Official oUn densable — env or settings.disableAgentView
      console.error(`Agent view ${agentViewDisabledReason}.`);
      process.exitCode = 1;
      return;
    }
    // Official GRi — one-shot CLAUDE_CODE_AGENT_VIEW_RELAUNCH flag (consumed).
    const agentViewRelaunch = consumeAgentViewRelaunch();
    if (agentViewRelaunch) {
      // denser fleetview analytics still blocked; keep debug breadcrumb only
      const { logForDebugging } = await import('../utils/debug.js');
      logForDebugging('[agents] relaunch=true via CLAUDE_CODE_AGENT_VIEW_RELAUNCH');
    }
    // enableConfigs already attempted above for settings.disableAgentView; ensure configs on.
    try {
      const { enableConfigs } = await import('../utils/config.js');
      enableConfigs();
    } catch {
      // already enabled or unavailable
    }
    const { agentsMain } = await import('../cli/agents.js');
    await agentsMain(agentsFastPathArgs);
    // process.exit (not return) — FleetView/Ink can leave event-loop handles
    // that prevent natural exit (blank TTY hang after Esc).
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(0);
  }

  // Fast-path for `claude remote-control` (also accepts legacy `claude remote` / `claude sync` / `claude bridge`):
  // serve local machine as bridge environment.
  // feature() must stay inline for build-time dead code elimination;
  // isBridgeEnabled() checks the runtime GrowthBook gate.
  if (
    feature('BRIDGE_MODE') &&
    (args[0] === 'remote-control' ||
      args[0] === 'rc' ||
      args[0] === 'remote' ||
      args[0] === 'sync' ||
      args[0] === 'bridge')
  ) {
    profileCheckpoint('cli_bridge_path');
    // Official emO: loadFastPathPolicy before bridge gates (fatal on error).
    const { loadFastPathPolicy } = await import('../utils/fastPathPolicy.js');
    {
      const policyErr = await loadFastPathPolicy();
      if (policyErr) {
        const { exitWithError } = await import('../utils/process.js');
        exitWithError(policyErr);
      }
    }

    if (args.slice(1).some(a => a === '--help' || a === '-h')) {
      const { printRemoteControlHelp } = await import('../bridge/bridgeMain.js');
      await printRemoteControlHelp();
      return;
    }

    // densable 2.1.248 #33 — gold R: m() then g() then y()/bridgeMain.
    // Verb-first only (args[0]); flags before the verb go to commander.
    const { enterRemoteControl } = await import('./remoteControlFlags.js');
    await enterRemoteControl(args.slice(1));
    return;
  }

  // Fast-path for `claude daemon [subcommand]`: unified daemon + session management.
  // Handles both supervisor (start/stop) and background session (bg/attach/logs/kill)
  // subcommands under one namespace.
  if ((feature('DAEMON') || feature('BG_SESSIONS')) && args[0] === 'daemon') {
    profileCheckpoint('cli_daemon_path');
    // Official emO: ensureFastPathSettingsLoaded (not full policy fatal) then sinks.
    const { ensureFastPathSettingsLoaded } = await import('../utils/fastPathPolicy.js');
    await ensureFastPathSettingsLoaded();
    const { setShellIfWindows } = await import('../utils/windowsPaths.js');
    setShellIfWindows();
    const { initSinks } = await import('../utils/sinks.js');
    initSinks();
    const { registerAgentsViewOpener } = await import('../daemon/bg/agentsViewOpener.js');
    registerAgentsViewOpener(async () => {
      const { agentsMain } = await import('../cli/agents.js');
      await agentsMain([]);
    });
    const { daemonMain } = await import('../daemon/main.js');
    await daemonMain(args.slice(1));
    return;
  }

  // Fast-path for `claude autonomy ...`: state inspection/management commands
  // do not need the full interactive CLI bootstrap. The full Commander path
  // imports main.tsx and runs root preAction initialization before the autonomy
  // action; under coverage/CI that leaves unrelated handles around simple
  // state-only subprocess calls.
  if (args[0] === 'autonomy') {
    profileCheckpoint('cli_autonomy_path');
    const { getAutonomyCommandText } = await import('../cli/handlers/autonomy.js');
    const text = await getAutonomyCommandText(args.slice(1).join(' '));
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(`${text}\n`, error => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    process.exit(0);
  }

  // Fast-path for `--bg`/`--background` shortcut → daemon bg.
  // Official Iia/emO: loadFastPathPolicy before handleBgStart.
  // densable 2.1.289: disableAgentView / CLAUDE_CODE_DISABLE_AGENT_VIEW also
  // rejects --bg/--background (fleetGateRejected breadth), not only `claude agents`.
  // 2.1.299 #674/#675: scan root flags stopping at `--` and skipping option values
  // so `claude mcp add x -- cmd --background` or `claude -- --bg` is not hijacked.
  const hasBgCandidate = args.includes('--bg') || args.includes('--background');
  if (feature('BG_SESSIONS') && hasBgCandidate && (await import('../cli/bg.js')).hasBackgroundFlag(args)) {
    const { formatInitializeConflictError } = await import('../cli/promptAfterListOption.js');
    const initConflict = formatInitializeConflictError(args);
    if (initConflict) {
      console.error(initConflict);
      process.exit(1);
    }
    profileCheckpoint('cli_daemon_path');
    {
      const { getAgentViewDisabledReason } = await import('../utils/residualUiEnvGates.js');
      let settingsDisableAgentView = false;
      try {
        const { enableConfigs } = await import('../utils/config.js');
        enableConfigs();
        const { getInitialSettings } = await import('../utils/settings/settings.js');
        settingsDisableAgentView = getInitialSettings().disableAgentView === true;
      } catch {
        // Settings optional before full init.
      }
      const agentViewDisabledReason = getAgentViewDisabledReason(process.env, settingsDisableAgentView);
      if (agentViewDisabledReason) {
        console.error(`Agent view ${agentViewDisabledReason}.`);
        process.exitCode = 1;
        return;
      }
    }
    const { loadFastPathPolicy } = await import('../utils/fastPathPolicy.js');
    {
      const policyErr = await loadFastPathPolicy();
      if (policyErr) {
        const { exitWithError } = await import('../utils/process.js');
        exitWithError(policyErr);
      }
    }
    const { setShellIfWindows } = await import('../utils/windowsPaths.js');
    setShellIfWindows();
    const bg = await import('../cli/bg.js');
    await bg.handleBgStart(args);
    return;
  }

  // densable emO top-level `claude rm <id>` (gJ_) — primary product path for #28.
  // Also keep deprecated ps/logs/attach/kill → daemon <sub>.
  // Official 2.1.328 ($zi / backgroundSessionVerbIndex): scan past leading root
  // options so `claude --debug attach <id>` hits the bg fast-path.
  if (feature('BG_SESSIONS')) {
    const BG_VERB_CANDIDATES = new Set(['ps', 'logs', 'stop', 'attach', 'kill', 'rm', 'respawn']);
    if (args.some(a => BG_VERB_CANDIDATES.has(a))) {
      let verbIdx = args[0] === 'ps' ? 0 : -1;
      if (verbIdx === -1) {
        const { backgroundSessionVerbIndex } = await import('../cli/bg.js');
        verbIdx = backgroundSessionVerbIndex(args, {
          behindRootOptions: process.env.CLAUDE_CODE_SESSION_KIND !== 'bg',
        });
      }
      if (verbIdx !== -1) {
        const bgVerb = args[verbIdx]!;
        const bgRestArgs = args.slice(verbIdx + 1);
        const { formatInitializeConflictError } = await import('../cli/promptAfterListOption.js');
        const initConflict = formatInitializeConflictError(args);
        if (initConflict) {
          console.error(initConflict);
          process.exit(1);
        }
        const isRm = bgVerb === 'rm';
        const isRespawn = bgVerb === 'respawn';
        const isStop = bgVerb === 'stop';
        if (bgVerb === 'ps') {
          console.error(`[deprecated] Use: claude daemon status${bgRestArgs[0] ? ' ' + bgRestArgs[0] : ''}`);
        }
        profileCheckpoint('cli_daemon_path');
        // Official emO bg path: loadFastPathPolicy (warn-only for logs/stop/kill/rm style).
        const { loadFastPathPolicy } = await import('../utils/fastPathPolicy.js');
        {
          const policyErr = await loadFastPathPolicy();
          const warnOnly =
            bgVerb === 'logs' ||
            bgVerb === 'stop' ||
            bgVerb === 'kill' ||
            bgVerb === 'ps' ||
            bgVerb === 'rm' ||
            bgVerb === 'respawn';
          if (policyErr) {
            if (warnOnly) {
              process.stderr.write(`${policyErr}\n`);
            } else {
              const { exitWithError } = await import('../utils/process.js');
              exitWithError(policyErr);
            }
          }
        }
        const { setShellIfWindows } = await import('../utils/windowsPaths.js');
        setShellIfWindows();
        const { initSinks } = await import('../utils/sinks.js');
        initSinks();
        if (isRm) {
          // Official 2.1.337 `qHc`: forward full bgRestArgs so --discard-unpushed
          // and --force-remove-worktree flags are preserved.
          const bg = await import('../cli/bg.js');
          await bg.rmHandler(bgRestArgs[0], bgRestArgs.slice(1));
          // densable process.exit after analytics drain; exitCode already set by handler
          process.exit(process.exitCode ?? 0);
        }
        if (isRespawn) {
          // densable cEr — top-level `claude respawn <id>|--all` (not a second attach)
          const bg = await import('../cli/bg.js');
          await bg.respawnHandler(bgRestArgs[0]);
          process.exit(process.exitCode ?? 0);
        }
        if (isStop) {
          // Official 2.1.335 (#27): top-level `claude stop <id>` uses confirmed job stop.
          const bg = await import('../cli/bg.js');
          await bg.stopBgJobHandler(bgRestArgs[0]);
          process.exit(process.exitCode ?? 0);
        }
        const { registerAgentsViewOpener } = await import('../daemon/bg/agentsViewOpener.js');
        registerAgentsViewOpener(async () => {
          const { agentsMain } = await import('../cli/agents.js');
          await agentsMain([]);
        });
        const { daemonMain } = await import('../daemon/main.js');
        await daemonMain([bgVerb === 'ps' ? 'status' : bgVerb, ...bgRestArgs]);
        return;
      }
    }
  }

  // densable 2.1.224 #1: `claude self-hosted-runner` — no feature gate in SEA dispatch.
  // Order matches densable: orchestrator|setup|doctor|code-sign|decode-token|root.
  if (args[0] === 'self-hosted-runner') {
    profileCheckpoint('cli_self_hosted_runner_path');
    const { selfHostedRunnerCliMain } = await import('../self-hosted-runner/main.js');
    await selfHostedRunnerCliMain(args.slice(1));
    return;
  }

  // Official 2.1.353 (#260): `claude self-hosted-agent-proxy` (Linux) — Claude Tag support.
  if (args[0] === 'self-hosted-agent-proxy') {
    const { selfHostedAgentProxyCliMain } = await import('../self-hosted-runner/agentProxy.js');
    const code = await selfHostedAgentProxyCliMain(args.slice(1));
    if (code !== 0) process.exitCode = code;
    return;
  }

  // Fast-path for --worktree --tmux: exec into tmux before loading full CLI.
  // Official 2.1.334 (#527): stop at `--` and skip option values via
  // eagerFindCliArg so `--tmux` / `--worktree` after `--` or as another flag's
  // value are not misread as flags.
  let hasTmuxWorktreeFlags = false;
  if (args.includes('--tmux') || args.includes('--tmux=classic')) {
    const { eagerFindCliArg } = await import('../utils/pipedHelpDetection.js');
    hasTmuxWorktreeFlags =
      eagerFindCliArg(a => a === '--tmux' || a === '--tmux=classic', args) !== -1 &&
      eagerFindCliArg(a => a === '-w' || a === '--worktree' || a.startsWith('--worktree='), args) !== -1;
  }
  if (hasTmuxWorktreeFlags) {
    const { formatInitializeConflictError } = await import('../cli/promptAfterListOption.js');
    const initConflict = formatInitializeConflictError(args);
    if (initConflict) {
      console.error(initConflict);
      process.exit(1);
    }
    profileCheckpoint('cli_tmux_worktree_fast_path');
    const { enableConfigs } = await import('../utils/config.js');
    enableConfigs();
    const { isWorktreeModeEnabled } = await import('../utils/worktreeModeEnabled.js');
    if (isWorktreeModeEnabled()) {
      const { execIntoTmuxWorktree } = await import('../utils/worktree.js');
      const result = await execIntoTmuxWorktree(args);
      if (result.handled) {
        return;
      }
      // If not handled (e.g., error), fall through to normal CLI
      if (result.error) {
        const { exitWithError } = await import('../utils/process.js');
        exitWithError(result.error);
      }
    }
  }

  // Redirect common update flag mistakes to the update subcommand
  if (args.length === 1 && (args[0] === '--update' || args[0] === '--upgrade')) {
    process.argv = [process.argv[0]!, process.argv[1]!, 'update'];
  }

  // --bare: set SIMPLE early so gates fire during module eval / commander
  // option building (not just inside the action handler).
  if (args.includes('--bare')) {
    process.env.CLAUDE_CODE_SIMPLE = '1';
  }

  // Official 2.1.331: --safe-mode sets CLAUDE_CODE_SAFE_MODE=1 early.
  if (args.includes('--safe-mode')) {
    process.env.CLAUDE_CODE_SAFE_MODE = '1';
  }

  // Official 2.1.331: --ignore-persisted-trust sets CLAUDE_CODE_IGNORE_PERSISTED_TRUST=1 early.
  if (args.includes('--ignore-persisted-trust')) {
    process.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST = '1';
  }

  // Official 2.1.331 `Fo` / `Do`: when a retired subcommand word like `config`
  // or `migrate-installer` is invoked non-interactively, emit the official
  // redirect hint instead of starting a session.
  if (args.length > 0 && !process.stdout.isTTY && (args[0] === 'config' || args[0] === 'migrate-installer')) {
    const { getCommandWordHint } = await import('../cli/handlers/cliSubcommandHint.js');
    const hint = getCommandWordHint(args[0]!);
    if (hint) {
      console.error(
        `"${args[0]}" isn't a Claude Code command, so this would have started a session.\n${hint}. To start a session, run this at a terminal. If you trust this folder, add -p and a prompt instead: -p runs the folder's hooks and settings.`,
      );
      process.exitCode = 0;
      return;
    }
  }

  // Official emO full path: earlyInput first, then fire MDM + keychain
  // prefetch *before* main import so subprocesses overlap module eval.
  // main.tsx still starts them at top-level (idempotent no-ops if already fired).
  // Official 2.1.326 #173: skip raw-mode stdin capture for `claude --help | less`
  // so arrow keys and `q` stay with the pager.
  const { shouldSkipEarlyInputForPipedHelp } = await import('../cli/promptAfterListOption.js');
  if (!shouldSkipEarlyInputForPipedHelp(args)) {
    const { startCapturingEarlyInput } = await import('../utils/earlyInput.js');
    startCapturingEarlyInput();
  }
  const { startKeychainPrefetch } = await import('../utils/secureStorage/keychainPrefetch.js');
  startKeychainPrefetch();
  primeFastPathCredentials();
  // Official 2.1.326 #244: head-start Bash shell snapshot creation early at startup
  // when shell snapshots are enabled and not running a one-shot CLI subcommand or help.
  const NON_SESSION_SUBCOMMANDS = new Set([
    'auth',
    'mcp',
    'plugin',
    'plugins',
    'doctor',
    'update',
    'upgrade',
    'install',
    'uninstall',
    'setup-token',
    'purge',
    'project',
    'gateway',
    'sandbox',
    'import-conversations',
    'edit-hook',
    'workspace-trust',
    'worktree-hook',
    'apply-project-settings',
    'migrate-installer',
    'config',
    'help',
  ]);
  if (
    !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_SHELL_HEAD_START) &&
    !isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE) &&
    !args.includes('--help') &&
    !args.includes('-h') &&
    (args.length === 0 || !NON_SESSION_SUBCOMMANDS.has(args[0]!))
  ) {
    void import('../utils/Shell.js')
      .then(({ startBashSnapshotHeadStart }) => {
        startBashSnapshotHeadStart();
      })
      .catch(() => {
        // Non-fatal head-start
      });
  }
  profileCheckpoint('cli_before_main_import');
  const { main: cliMain } = await import('../main.jsx');
  profileCheckpoint('cli_after_main_import');
  // Official 2.1.345 (#65): apply CLAUDE_CODE_JIT_POLICY_AFTER_STARTUP once
  // startup/fast-path dispatch finishes and main CLI modules are loaded.
  if (process.env.CLAUDE_CODE_JIT_POLICY_AFTER_STARTUP) {
    const { setJitPolicyAfterStartup } = await import('../utils/plugins/functionHooksModules.js');
    setJitPolicyAfterStartup();
  }
  await cliMain();
  profileCheckpoint('cli_after_main_complete');
}

// eslint-disable-next-line custom-rules/no-top-level-side-effects
if (process.env.CLAUDE_CODE_CLI_SKIP_MAIN !== '1') {
  await main();
}
