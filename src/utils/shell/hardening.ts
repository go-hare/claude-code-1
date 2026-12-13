/**
 * Official 2.1.323 `Nls` (#2024): harden bash/zsh shell options so non-default
 * zsh options (`EXTENDED_GLOB`, `BARE_GLOB_QUAL`, `BRACE_CCL`,
 * `MAGIC_EQUAL_SUBST`, `EQUALS`) cannot alter command parsing relative to how
 * permission checks evaluated the command.
 */
export function getShellOptionHardeningCommand(
  shellPath: string,
): string | null {
  if (process.env.CLAUDE_CODE_SHELL_PREFIX) {
    return '{ \\builtin shopt -u extglob || \\builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST NO_EQUALS; } >/dev/null 2>&1 || true'
  }
  if (shellPath.includes('bash')) {
    return '\\builtin shopt -u extglob 2>/dev/null || true'
  }
  if (shellPath.includes('zsh')) {
    return '\\builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST NO_EQUALS 2>/dev/null || true'
  }
  return null
}
