import {
  isEnvDefinedFalsy,
  isEnvTruthy,
  stripDaemonForceColorFromEnv,
  shouldStripDaemonForceColor,
} from './envUtils.js'
import { getSettings_DEPRECATED } from './settings/settings.js'
import { getScreenReaderChildEnv } from './screenReaderGate.js'
import {
  getBootstrapSessionHost,
  HostSlot,
  ofDefaultHost,
} from './sessionHost.js'

/**
 * Env vars to strip from subprocess environments when running inside GitHub
 * Actions. This prevents prompt-injection attacks from exfiltrating secrets
 * via shell expansion (e.g., ${ANTHROPIC_API_KEY}) in Bash tool commands.
 *
 * The parent claude process keeps these vars (needed for API calls, lazy
 * credential reads). Only child processes (bash, shell snapshot, MCP stdio, LSP, hooks) are scrubbed.
 *
 * GITHUB_TOKEN / GH_TOKEN are intentionally NOT scrubbed — wrapper scripts
 * (gh.sh) need them to call the GitHub API. That token is job-scoped and
 * expires when the workflow ends.
 */
const GHA_SUBPROCESS_SCRUB = [
  // Anthropic auth — claude re-reads these per-request, subprocesses don't need them
  // densable R_s (2.1.227): includes ARTIFACTS + MEMORY tokens and FOUNDRY_AUTH_TOKEN
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_BEDROCK_MANTLE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_ARTIFACTS_API_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',

  // OTLP exporter headers — documented to carry Authorization=Bearer tokens
  // for monitoring backends; read in-process by OTEL SDK, subprocesses never need them
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',

  // CA certificate bundle overrides — if leaked, an attacker-controlled subprocess
  // could point these at a malicious CA bundle and MITM tooling (curl, git, pip,
  // node, cargo, etc.). All CA bundles are read in-process before subprocess spawn.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'GIT_SSL_CAINFO',
  'AWS_CA_BUNDLE',
  'CARGO_HTTP_CAINFO',
  'DENO_CERT',

  // Cloud provider creds — same pattern (lazy SDK reads)
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
  'AZURE_CLIENT_CERTIFICATE_PATH',

  // GitHub Actions OIDC — consumed by the action's JS before claude spawns;
  // leaking these allows minting an App installation token → repo takeover
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',

  // GitHub Actions artifact/cache API — cache poisoning → supply-chain pivot
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_RUNTIME_URL',

  // claude-code-action-specific duplicates — action JS consumes these during
  // prepare, before spawning claude. ALL_INPUTS contains anthropic_api_key as JSON.
  'ALL_INPUTS',
  'OVERRIDE_GITHUB_TOKEN',
  'DEFAULT_WORKFLOW_TOKEN',
  'SSH_SIGNING_KEY',
] as const

/**
 * 2.1.323 #2169 + 2.1.325 #2371/#2372 (SEA `JCe` / `U7r` / `hSe` / `Pt` / `B7r`):
 * Claude Code's own sign-in tokens, API keys, mTLS client key passphrase, and
 * host/runner credential env vars stripped from internal ripgrep, local git,
 * and sandbox runtime helper subprocesses.
 */
export const CLAUDE_AUTH_SUBPROCESS_STRIP_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_BEDROCK_MANTLE_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_OAUTH_CLIENT_ID',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_ARTIFACTS_API_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN',
  'CLAUDE_CODE_HFI_BEARER_TOKEN',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN',
  'AGENT_PROXY_AUTH_TOKEN',
  'CLAUDE_CODE_HOST_CREDS_FILE',
  'MCP_CLIENT_SECRET',
  'MCP_XAA_IDP_CLIENT_SECRET',
  'ENVIRONMENT_SERVICE_KEY',
  'SELF_HOSTED_RUNNER_POOL_SECRET',
  'SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET',
  'CLAUDE_BG_AUTH_SNAPSHOT_PATH',
  'CLAUDE_BG_SOCKET_TOKENS_PATH',
  'CLAUDE_BG_RV_AUTH',
  'CLAUDE_BG_PTY_AUTH',
  'CLAUDE_BG_CLAIM_AUTH',
] as const

const CLAUDE_AUTH_STRIP_UPPER = new Set<string>(
  CLAUDE_AUTH_SUBPROCESS_STRIP_VARS.flatMap(v => [v, `INPUT_${v}`]),
)

function hasNonEmptyEnvKeyCaseInsensitive(
  env: Record<string, string | undefined>,
  upperName: string,
): boolean {
  return Object.entries(env).some(
    ([k, v]) => Boolean(v) && k.toUpperCase() === upperName,
  )
}

/**
 * Official 2.1.327 `XUi` (#389): true when `parentEnv` carried the session's
 * `CLAUDE_CODE_OAUTH_TOKEN` but `childEnv` does not inherit either
 * `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`.
 */
export function shouldDropOAuthScopesForChild(
  parentEnv: Record<string, string | undefined>,
  childEnv: Record<string, string | undefined>,
): boolean {
  return (
    hasNonEmptyEnvKeyCaseInsensitive(parentEnv, 'CLAUDE_CODE_OAUTH_TOKEN') &&
    !hasNonEmptyEnvKeyCaseInsensitive(childEnv, 'CLAUDE_CODE_OAUTH_TOKEN') &&
    !hasNonEmptyEnvKeyCaseInsensitive(
      childEnv,
      'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    )
  )
}

/**
 * Official 2.1.327 `Nyo` (#389): when a child command does not receive the
 * session's `CLAUDE_CODE_OAUTH_TOKEN` (or refresh token), also strip its
 * `CLAUDE_CODE_OAUTH_SCOPES` so a nested `claude` running with its own token
 * is not refused by `forceLoginOrgUUID` scope checks.
 */
export function stripOAuthScopesIfTokenRemoved(
  parentEnv: Record<string, string | undefined>,
  childEnv: Record<string, string | undefined>,
): void {
  if (!shouldDropOAuthScopesForChild(parentEnv, childEnv)) return
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === 'CLAUDE_CODE_OAUTH_SCOPES') {
      delete childEnv[key]
    }
  }
}

/**
 * 2.1.323 #2169 + 2.1.325 #2371/#2372: Strip Claude Code's sign-in tokens,
 * API keys, and mTLS client key passphrase from an environment object for
 * internal helper subprocesses (ripgrep, internal git, sandbox helpers).
 */
export function stripClaudeAuthEnvVars(
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const hostAuthVar = base.CLAUDE_CODE_HOST_AUTH_ENV_VAR?.trim().toUpperCase()
  const out: NodeJS.ProcessEnv = { ...base }
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase()
    if (
      CLAUDE_AUTH_STRIP_UPPER.has(upper) ||
      (hostAuthVar !== undefined &&
        hostAuthVar.length > 0 &&
        (upper === hostAuthVar || upper === `INPUT_${hostAuthVar}`))
    ) {
      delete out[key]
    }
  }
  stripOAuthScopesIfTokenRemoved(base, out)
  return out
}

/**
 * 2.1.323 #2169 + 2.1.325 #2371/#2372: Environment for Claude Code's own
 * ripgrep, internal git, and sandbox helper subprocesses — always omits Claude
 * sign-in tokens, API keys, and mTLS client key passphrase regardless of
 * `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`.
 */
export function internalToolSubprocessEnv(
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const scrubbed = stripClaudeAuthEnvVars(subprocessEnv())
  if (!extra) return scrubbed
  return { ...scrubbed, ...extra }
}

/**
 * 2.1.325 #2371/#2372 (SEA `d3` / `g1(d3)`): Sanitized environment for sandbox
 * runtime helper programs (network bridge / socat / bwrap / rg probes),
 * stripping Claude sign-in tokens, API keys, and mTLS client key passphrase.
 */
export function sandboxHelperSubprocessEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return stripClaudeAuthEnvVars(base)
}

/**
 * Returns a copy of process.env with sensitive secrets stripped, for use when
 * spawning subprocesses (Bash tool, shell snapshot, MCP stdio servers, LSP
 * servers, shell hooks).
 *
 * Gated on CLAUDE_CODE_SUBPROCESS_ENV_SCRUB. claude-code-action sets this
 * automatically when `allowed_non_write_users` is configured — the flag that
 * exposes a workflow to untrusted content (prompt injection surface).
 */
// Registered by init.ts after the upstreamproxy module is dynamically imported
// in CCR sessions. Stays undefined in non-CCR startups so we never pull in the
// upstreamproxy module graph (upstreamproxy.ts + relay.ts) via a static import.
const upstreamProxyEnvHostSlot = new HostSlot<{
  getUpstreamProxyEnv: (() => Record<string, string>) | undefined
}>(() => ({
  getUpstreamProxyEnv: undefined,
}))

/**
 * Called from init.ts to wire up the proxy env function after the upstreamproxy
 * module has been lazily loaded. Must be called before any subprocess is spawned.
 */
export function registerUpstreamProxyEnvFn(
  fn: (() => Record<string, string>) | undefined,
): void {
  upstreamProxyEnvHostSlot.of(getBootstrapSessionHost()).getUpstreamProxyEnv =
    fn
}

/**
 * Official kVt densable accessor — injected upstream-proxy env for subprocesses.
 * Falls back to the process-default host's boot registration when unset on an
 * isolated host. Returns {} when proxy is disabled or not registered (non-CCR).
 */
export function getRegisteredUpstreamProxyEnv(): Record<string, string> {
  const fn =
    upstreamProxyEnvHostSlot.peek(getBootstrapSessionHost())
      ?.getUpstreamProxyEnv ??
    ofDefaultHost(upstreamProxyEnvHostSlot).getUpstreamProxyEnv
  return fn?.() ?? {}
}

/** Test helper: clear the current host's registered upstream proxy env callback. */
export function resetUpstreamProxyEnvFnForTests(): void {
  upstreamProxyEnvHostSlot.of(getBootstrapSessionHost()).getUpstreamProxyEnv =
    undefined
}

/**
 * Returns true when the subprocess environment should be scrubbed of sensitive
 * secrets. Equivalent to official uP1() / isScrubEnabled logic.
 *
 * Three paths to scrubbing:
 * 1. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is truthy → always scrub (GHA mode)
 * 2. CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is explicitly falsy → never scrub
 * 3. Neither — check CLAUDE_CODE_ENTRYPOINT; local-agent auto-scrubs
 */
function shouldScrubSubprocessEnv(): boolean {
  const envVar = process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
  if (isEnvTruthy(envVar)) return true
  if (isEnvDefinedFalsy(envVar)) return false
  return process.env.CLAUDE_CODE_ENTRYPOINT === 'local-agent'
}

export function subprocessEnv(): NodeJS.ProcessEnv {
  // CCR upstreamproxy: inject HTTPS_PROXY + CA bundle vars so curl/gh/python
  // in agent subprocesses route through the local relay. Returns {} when the
  // proxy is disabled or not registered (non-CCR), so this is a no-op outside
  // CCR containers.
  const proxyEnv = getRegisteredUpstreamProxyEnv()
  // Official FXe — propagate CLAUDE_AX_SCREEN_READER=1 when screen-reader mode is on.
  const screenReaderEnv = getScreenReaderChildEnv()
  const settingsEnv = getSettings_DEPRECATED()?.env ?? {}
  const stripForceColor = shouldStripDaemonForceColor(settingsEnv)
  // Official 2.1.328 `@285188211` (#442): strip CLAUDE_CODE_RETRY_WATCHDOG from
  // Bash/tool/hook child subprocesses so nested `claude -p` invocations do not
  // inherit the parent self-hosted session's rate-limit wait policy.
  const hasRetryWatchdog = Object.keys(process.env).some(
    k => k.toUpperCase() === 'CLAUDE_CODE_RETRY_WATCHDOG',
  )

  if (!shouldScrubSubprocessEnv()) {
    if (
      Object.keys(proxyEnv).length === 0 &&
      Object.keys(screenReaderEnv).length === 0 &&
      !stripForceColor &&
      !hasRetryWatchdog
    ) {
      return process.env
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...proxyEnv,
      ...screenReaderEnv,
    }
    if (stripForceColor) {
      stripDaemonForceColorFromEnv(env, settingsEnv)
    }
    if (hasRetryWatchdog) {
      for (const k of Object.keys(env)) {
        if (k.toUpperCase() === 'CLAUDE_CODE_RETRY_WATCHDOG') {
          delete env[k]
        }
      }
    }
    return env
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...proxyEnv,
    ...screenReaderEnv,
  }
  if (stripForceColor) {
    stripDaemonForceColorFromEnv(env, settingsEnv)
  }
  if (hasRetryWatchdog) {
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === 'CLAUDE_CODE_RETRY_WATCHDOG') {
        delete env[k]
      }
    }
  }
  for (const k of GHA_SUBPROCESS_SCRUB) {
    delete env[k]
    // GitHub Actions auto-creates INPUT_<NAME> for `with:` inputs, duplicating
    // secrets like INPUT_ANTHROPIC_API_KEY. No-op for vars that aren't action inputs.
    delete env[`INPUT_${k}`]
  }
  // Official 2.1.327 (#389) `Nyo`: drop CLAUDE_CODE_OAUTH_SCOPES whenever the
  // session's OAuth token was removed so nested `claude` runs with its own token.
  stripOAuthScopesIfTokenRemoved(process.env, env)
  return env
}
