export type InstallStatus =
  | 'success'
  | 'no_permissions'
  | 'install_failed'
  | 'in_progress'
  /** Newer version on registry; auto-install skipped (config/env). UI should prompt. */
  | 'available'

/** Official 2.1.328 failureHint values (see `KKt`). */
export type AutoUpdateFailureHint =
  | 'windows_running_exe_lock'
  | 'native_binary_missing'
  | 'registry_session_refused'

/** densable installGlobalPackage / Zfr outcome (status + optional failureHint). */
export type InstallOutcome = {
  status: InstallStatus
  failureHint?: AutoUpdateFailureHint
  probeDurationMs?: number
}

/**
 * densable npm/bun install stderr classifier (windows exe lock + permissions).
 */
export function classifyNpmInstallFailure(
  combinedOutput: string,
  platform: NodeJS.Platform = process.platform,
): InstallOutcome {
  if (
    platform === 'win32' &&
    /\b(?:claude|cli)\.exe\b/i.test(combinedOutput) &&
    (/\bEBUSY\b|resource busy or locked/i.test(combinedOutput) ||
      (/\bEPERM\b|operation not permitted/i.test(combinedOutput) &&
        /\b(?:rename|copyfile|unlink)\b[^\r\n]*\b(?:claude|cli)\.exe\b/i.test(
          combinedOutput,
        )))
  ) {
    return { status: 'install_failed', failureHint: 'windows_running_exe_lock' }
  }
  if (/\b(EACCES|EPERM|permission denied)\b/i.test(combinedOutput)) {
    return { status: 'no_permissions' }
  }
  if (/postinstall\] Native package "[^"]*" not found/.test(combinedOutput)) {
    return { status: 'install_failed', failureHint: 'native_binary_missing' }
  }
  return { status: 'install_failed' }
}
