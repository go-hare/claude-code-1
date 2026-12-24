/**
 * Official 2.1.348 (#508) & 2.1.347 (#596) — `--nested-model-access` policy
 * enforcement for self-hosted runner sessions.
 *
 * - #508: Disallow `--nested-model-access` under server-managed settings or
 *   Anthropic-managed git (governed git / `--use-anthropic-git-proxy`), as well
 *   as incompatible proxy/socket configurations.
 * - #596: Refuse an older Claude Code binary/version started inside a session
 *   with `--nested-model-access` and server-managed settings.
 */

export const MIN_NESTED_MODEL_ACCESS_VERSION = '2.1.347'

export type NestedModelAccessConfigCheckOpts = {
  nestedModelAccess: boolean
  nestedModelAllow?: readonly string[]
  useAnthropicGitProxy?: boolean
  proxyAuthorizationCommand?: string
  proxyAuthorizationFile?: string
  env?: NodeJS.ProcessEnv
}

export type SessionNestedModelAccessCheckOpts = {
  nestedModelAccess: boolean
  hasServerManagedSettings?: boolean
  hasAnthropicManagedGit?: boolean
  useAnthropicGitProxy?: boolean
}

export type SessionNestedModelAccessDecision =
  | { allowed: true }
  | {
      allowed: false
      reason: 'disabled' | 'server_managed_settings' | 'anthropic_managed_git'
      message: string
    }

export type NestedBinaryVersionCheckResult =
  | { allowed: true; detectedVersion: string }
  | {
      allowed: false
      reason: 'unparseable_version' | 'version_too_old'
      detectedVersion: string | null
      minVersion: string
      message: string
    }

/**
 * Parse a `major.minor.patch` semver tuple from a Claude Code version string
 * (e.g. `"2.1.347 (Claude Code)"` or `"2.1.358"`).
 */
export function parseClaudeSemver(
  raw: string | undefined | null,
): readonly [number, number, number] | null {
  if (!raw) return null
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemverTuples(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] - b[0]
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[2] - b[2]
}

/**
 * Parse `--nested-model-allow` / `SELF_HOSTED_RUNNER_NESTED_MODEL_ALLOW`
 * comma-separated model allowlist.
 */
export function parseNestedModelAllowList(
  raw: string | undefined,
): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : []
}

/**
 * Official 2.1.348 (#508): validate `--nested-model-access` startup flags.
 * Throws a descriptive error if combined with incompatible flags/env.
 */
export function validateNestedModelAccessConfig(
  opts: NestedModelAccessConfigCheckOpts,
): void {
  if (!opts.nestedModelAccess) return
  const env = opts.env ?? process.env
  if (opts.proxyAuthorizationCommand || opts.proxyAuthorizationFile) {
    throw new Error(
      '--nested-model-access cannot be combined with --proxy-authorization-command / --proxy-authorization-file: the runner might send nested model calls past that proxy. Remove one of the two.',
    )
  }
  if (env.ANTHROPIC_UNIX_SOCKET && env.ANTHROPIC_UNIX_SOCKET.trim() !== '') {
    throw new Error(
      "--nested-model-access cannot be used while ANTHROPIC_UNIX_SOCKET is set in the runner's environment: sessions would send their model calls through that socket, but the runner would send nested model calls straight to Anthropic's API. Unset ANTHROPIC_UNIX_SOCKET or turn off --nested-model-access.",
    )
  }
  if (opts.useAnthropicGitProxy) {
    throw new Error(
      '--nested-model-access cannot be used with Anthropic-managed git (--use-anthropic-git-proxy). Turn off --nested-model-access or omit --use-anthropic-git-proxy.',
    )
  }
  if (!opts.nestedModelAllow || opts.nestedModelAllow.length === 0) {
    throw new Error(
      '--nested-model-access needs a list of models: set --nested-model-allow <models> or SELF_HOSTED_RUNNER_NESTED_MODEL_ALLOW to the comma-separated ids that a nested Claude Code may use, for example <model-id>,<prefix>*.',
    )
  }
}

/**
 * Official 2.1.348 (#508): per-session gate for `--nested-model-access`.
 * Disallows nested model access when the session uses server-managed settings
 * or Anthropic-managed git (governed git / git mount / `--use-anthropic-git-proxy`).
 */
export function resolveSessionNestedModelAccess(
  opts: SessionNestedModelAccessCheckOpts,
): SessionNestedModelAccessDecision {
  if (!opts.nestedModelAccess) {
    return {
      allowed: false,
      reason: 'disabled',
      message: '--nested-model-access is off.',
    }
  }
  if (opts.hasServerManagedSettings) {
    return {
      allowed: false,
      reason: 'server_managed_settings',
      message:
        '--nested-model-access is disallowed under server-managed settings: nested model access cannot be granted when server-managed settings apply to this session.',
    }
  }
  if (opts.hasAnthropicManagedGit || opts.useAnthropicGitProxy) {
    return {
      allowed: false,
      reason: 'anthropic_managed_git',
      message:
        '--nested-model-access is disallowed under Anthropic-managed git: nested model access cannot be granted when the session uses Anthropic-managed git.',
    }
  }
  return { allowed: true }
}

/**
 * Official 2.1.347 (#596): when `--nested-model-access` and server-managed
 * settings are in play, refuse an older Claude Code binary/version started
 * inside the session.
 */
export function checkNestedClaudeBinaryVersion(opts: {
  nestedModelAccess: boolean
  hasServerManagedSettings: boolean
  binaryVersionOutput: string | undefined | null
  minVersion?: string
}): NestedBinaryVersionCheckResult {
  const minVersion = opts.minVersion ?? MIN_NESTED_MODEL_ACCESS_VERSION
  if (!opts.nestedModelAccess || !opts.hasServerManagedSettings) {
    return {
      allowed: true,
      detectedVersion: opts.binaryVersionOutput?.trim() || 'unchecked',
    }
  }
  const detected = parseClaudeSemver(opts.binaryVersionOutput)
  const required = parseClaudeSemver(minVersion)
  if (!detected || !required) {
    return {
      allowed: false,
      reason: 'unparseable_version',
      detectedVersion: opts.binaryVersionOutput?.trim() || null,
      minVersion,
      message: `Refusing nested Claude Code binary under --nested-model-access with server-managed settings: could not verify Claude Code version (minimum required: ${minVersion}). Update Claude Code.`,
    }
  }
  const detectedStr = `${detected[0]}.${detected[1]}.${detected[2]}`
  if (compareSemverTuples(detected, required) < 0) {
    return {
      allowed: false,
      reason: 'version_too_old',
      detectedVersion: detectedStr,
      minVersion,
      message: `Refusing older Claude Code ${detectedStr} under --nested-model-access with server-managed settings: Claude Code ${minVersion} or newer is required.`,
    }
  }
  return { allowed: true, detectedVersion: detectedStr }
}
