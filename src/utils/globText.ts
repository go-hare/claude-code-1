/**
 * densable C1e — true when command text has unquoted glob metacharacters.
 *
 * Extracted into a pure leaf module to break the
 * `bash/ast.ts ↔ worktreeGitIsolation.ts` cycle.
 */
export function hasUnquotedGlobInText(e: string): boolean {
  let single = false
  let double = false
  let backtick = false
  let atWordStart = true
  let i = 0
  while (i < e.length) {
    const s = e[i]!
    if (backtick) {
      if (
        s === '\\' &&
        (e[i + 1] === '`' || e[i + 1] === '\\' || e[i + 1] === '$')
      ) {
        i += 2
      } else {
        if (s === '`') backtick = false
        i++
      }
    } else if (single) {
      if (s === "'") single = false
      i++
    } else if (double) {
      if (
        s === '\\' &&
        (e[i + 1] === '"' || e[i + 1] === '\\' || e[i + 1] === '`')
      ) {
        i += 2
      } else if (s === '`') {
        backtick = true
        i++
      } else {
        if (s === '"') double = false
        i++
      }
    } else if (s === '\\' && i + 1 < e.length) {
      if (e[i + 1] !== '\n') atWordStart = false
      i += 2
    } else if (s === '#' && atWordStart) {
      while (i < e.length && e[i] !== '\n') i++
      atWordStart = true
    } else if (s === '`') {
      backtick = true
      atWordStart = false
      i++
    } else {
      if (s === '*' || s === '?' || s === '[') return true
      if (s === "'") single = true
      else if (s === '"') double = true
      atWordStart =
        s === ' ' ||
        s === '\t' ||
        s === '\n' ||
        s === ';' ||
        s === '|' ||
        s === '&' ||
        s === '(' ||
        s === ')' ||
        s === '<' ||
        s === '>'
      i++
    }
  }
  return false
}
