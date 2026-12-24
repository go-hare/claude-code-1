/**
 * Detects potentially destructive bash commands and returns a warning string
 * for display in the permission dialog. This is purely informational — it
 * doesn't affect permission logic or auto-approval.
 */

type DestructivePattern = {
  pattern: RegExp
  warning: string
}

const DESTRUCTIVE_PATTERNS: DestructivePattern[] = [
  // Git — data loss / hard to reverse
  {
    pattern: /\bgit\s+reset\s+--hard\b/,
    warning: 'Note: may discard uncommitted changes',
  },
  {
    pattern: /\bgit\s+push\b[^;&|\n]*[ \t](--force|--force-with-lease|-f)\b/,
    warning: 'Note: may overwrite remote history',
  },
  {
    pattern:
      /\bgit\s+clean\b(?![^;&|\n]*(?:-[a-zA-Z]*n|--dry-run))[^;&|\n]*-[a-zA-Z]*f/,
    warning: 'Note: may permanently delete untracked files',
  },
  {
    pattern: /\bgit\s+checkout\s+(--\s+)?\.[ \t]*($|[;&|\n])/,
    warning: 'Note: may discard all working tree changes',
  },
  {
    pattern: /\bgit\s+restore\s+(--\s+)?\.[ \t]*($|[;&|\n])/,
    warning: 'Note: may discard all working tree changes',
  },
  {
    pattern: /\bgit\s+stash[ \t]+(drop|clear)\b/,
    warning: 'Note: may permanently remove stashed changes',
  },
  {
    pattern:
      /\bgit\s+branch\s+(-D[ \t]|--delete\s+--force|--force\s+--delete)\b/,
    warning: 'Note: may force-delete a branch',
  },

  // Git — safety bypass
  {
    pattern: /\bgit\s+(commit|push|merge)\b[^;&|\n]*--no-verify\b/,
    warning: 'Note: may skip safety hooks',
  },
  {
    pattern: /\bgit\s+commit\b[^;&|\n]*--amend\b/,
    warning: 'Note: may rewrite the last commit',
  },

  // File deletion (dangerous paths already handled by checkDangerousRemovalPaths)
  // Official 2.1.326 #142 (`lAn`): use `[ \t]*` instead of `\s*` after
  // `[;&|\n]` to prevent catastrophic backtracking on very long commands.
  {
    pattern:
      /(^|[;&|\n][ \t]*)rm[ \t]+-[a-zA-Z]*[rR][a-zA-Z]*f|(^|[;&|\n][ \t]*)rm[ \t]+-[a-zA-Z]*f[a-zA-Z]*[rR]/,
    warning: 'Note: may recursively force-remove files',
  },
  {
    pattern: /(^|[;&|\n][ \t]*)rm[ \t]+-[a-zA-Z]*[rR]/,
    warning: 'Note: may recursively remove files',
  },
  {
    pattern: /(^|[;&|\n][ \t]*)rm[ \t]+-[a-zA-Z]*f/,
    warning: 'Note: may force-remove files',
  },

  // Database
  {
    pattern: /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b/i,
    warning: 'Note: may drop or truncate database objects',
  },
  {
    pattern: /\bDELETE\s+FROM\s+\w+[ \t]*(;|"|'|\n|$)/i,
    warning: 'Note: may delete all rows from a database table',
  },

  // Infrastructure
  {
    pattern: /\bkubectl\s+delete\b/,
    warning: 'Note: may delete Kubernetes resources',
  },
  {
    pattern: /\bterraform\s+destroy\b/,
    warning: 'Note: may destroy Terraform infrastructure',
  },
]

const MAX_DESTRUCTIVE_SCAN_LEN = 10_000

/**
 * Checks if a bash command matches known destructive patterns.
 * Returns a human-readable warning string, or null if no destructive pattern is detected.
 */
export function getDestructiveCommandWarning(command: string): string | null {
  // Official 2.1.326 #142 (`lAn`): cap scanned length to 10,000 chars so
  // huge commands never freeze the session during regex matching.
  const scanned =
    command.length > MAX_DESTRUCTIVE_SCAN_LEN
      ? command.slice(0, MAX_DESTRUCTIVE_SCAN_LEN)
      : command
  for (const { pattern, warning } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(scanned)) {
      return warning
    }
  }
  return null
}

const COMPOUND_OR_META_RE = /[;&|\n\r<>`]|(?:\$\()/

function tokenizeSimpleShellWords(command: string): string[] | null {
  const words: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let hasToken = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        current += command[i + 1]!
        i++
      } else if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]!
      hasToken = true
      i++
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        words.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (quote !== null) return null
  if (hasToken) words.push(current)
  return words
}

function isRelativeRmOperand(operand: string): boolean {
  if (!operand) return false
  if (
    operand.startsWith('/') ||
    operand.startsWith('~') ||
    operand.startsWith('$') ||
    /^[A-Za-z]:[\\/]/.test(operand)
  ) {
    return false
  }
  return true
}

/**
 * Official 2.1.353 (#235): For a standalone `rm -r` command with at least one
 * relative path operand (e.g., `rm -rf build`), return the folder the command
 * runs in so the Bash permission prompt can show it clearly.
 */
export function getStandaloneRecursiveRmWorkingDir(
  command: string,
  cwd: string,
): string | null {
  const trimmed = command.trim()
  if (!trimmed || trimmed.length > MAX_DESTRUCTIVE_SCAN_LEN) return null
  if (COMPOUND_OR_META_RE.test(trimmed)) return null

  const words = tokenizeSimpleShellWords(trimmed)
  if (!words || words.length < 3) return null

  const exe = words[0]!
  if (exe !== 'rm' && exe !== '/bin/rm' && exe !== '/usr/bin/rm') {
    return null
  }

  let hasRecursive = false
  let endOfFlags = false
  const operands: string[] = []

  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!
    if (!endOfFlags && arg === '--') {
      endOfFlags = true
      continue
    }
    if (!endOfFlags && arg.startsWith('-') && arg.length > 1) {
      if (arg === '--recursive') {
        hasRecursive = true
      } else if (!arg.startsWith('--') && /[rR]/.test(arg.slice(1))) {
        hasRecursive = true
      }
      continue
    }
    operands.push(arg)
  }

  if (!hasRecursive || operands.length === 0) return null
  if (!operands.some(isRelativeRmOperand)) return null
  return cwd
}
