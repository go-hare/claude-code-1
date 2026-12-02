import { createHash } from 'crypto'
import { dirname } from 'path'
import { HOOK_EVENTS } from 'src/entrypoints/agentSdkTypes.js'
import type { AppState } from 'src/state/AppState.js'
import { logEvent } from '../../services/analytics/index.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import type { HooksSettings } from '../settings/types.js'
import {
  addSessionHook,
  getSkillHookDraws,
  removeSessionHook,
} from './sessionHooks.js'

/** Upstream v2.1.304 `Idn = 1024`, `THr = 16384`, `Wt = 64`. */
export const MAX_SKILL_HOOKS_PER_SOURCE = 1024
export const MAX_SKILL_MATCHER_CHARS_PER_SOURCE = 16384
const MAX_UNFIT_SKILL_HOOK_TEXTS = 64

export type SkillHooksBoundsFailure = 'count' | 'characters' | 'matcher'

const SIMPLE_EXACT_MATCHER_RE = /^[a-zA-Z0-9_|, -]+$/
const CLOUD_ALLOWED_MATCHER_RE = /^[a-zA-Z0-9_|, -]+$/
const MAX_REGEX_GROUP_DEPTH = 16

type CharSetSummary = {
  any: boolean
  chars: Set<string>
}

function charSetWildcard(): CharSetSummary {
  return { any: true, chars: new Set() }
}

function charSetSingle(ch: string): CharSetSummary {
  return { any: false, chars: new Set([ch]) }
}

function charSetMerge(a: CharSetSummary, b: CharSetSummary): CharSetSummary {
  if (a.any || b.any) return charSetWildcard()
  const chars = new Set(a.chars)
  for (const c of b.chars) chars.add(c)
  return { any: false, chars }
}

function charSetsOverlap(a: CharSetSummary, b: CharSetSummary): boolean {
  if (a.any || b.any) return true
  for (const c of a.chars) {
    if (b.chars.has(c)) return true
  }
  return false
}

function summarizeCharClass(content: string): CharSetSummary {
  if (content.startsWith('^')) return charSetWildcard()
  const chars = new Set<string>()
  let i = 0
  while (i < content.length) {
    const ch = content[i]!
    if (ch === '\\' && i + 1 < content.length) {
      const next = content[i + 1]!
      if ('dDwWsSpP'.includes(next)) return charSetWildcard()
      chars.add(next)
      i += 2
      continue
    }
    if (i + 2 < content.length && content[i + 1] === '-') {
      const start = ch.charCodeAt(0)
      const end = content[i + 2]!.charCodeAt(0)
      if (end >= start && end - start <= 128) {
        for (let code = start; code <= end; code += 1) {
          chars.add(String.fromCharCode(code))
        }
        i += 3
        continue
      }
      return charSetWildcard()
    }
    chars.add(ch)
    i += 1
  }
  return { any: false, chars }
}

function readQuantifier(
  pattern: string,
  pos: number,
): {
  nextPos: number
  isRepeating: boolean
  isUnbounded: boolean
  isOptional: boolean
} | null {
  if (pos >= pattern.length) return null
  const ch = pattern[pos]!
  let nextPos = pos
  let isRepeating = false
  let isUnbounded = false
  let isOptional = false
  if (ch === '*') {
    nextPos = pos + 1
    isRepeating = true
    isUnbounded = true
    isOptional = true
  } else if (ch === '+') {
    nextPos = pos + 1
    isRepeating = true
    isUnbounded = true
  } else if (ch === '?') {
    nextPos = pos + 1
    isOptional = true
  } else if (ch === '{') {
    const m = /^\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}/.exec(pattern.slice(pos))
    if (!m) return null
    nextPos = pos + m[0].length
    const min = Number(m[1])
    const hasComma = m[2] !== undefined
    const max = hasComma
      ? m[2] === ''
        ? Number.POSITIVE_INFINITY
        : Number(m[2])
      : min
    isOptional = min === 0
    isRepeating = max > 1
    isUnbounded = !Number.isFinite(max) || max - min >= 2
  } else {
    return null
  }
  if (nextPos < pattern.length && pattern[nextPos] === '?') {
    nextPos += 1
  }
  return { nextPos, isRepeating, isUnbounded, isOptional }
}

/**
 * Static linear-time ReDoS analyzer for skill hook regex matchers.
 * Rejects:
 * - lookarounds (`(?=...)`, `(?!...)`, `(?<=...)`, `(?<!...)`) & backreferences (`\1`, `\k<...>`)
 * - nested quantifiers at any group nesting depth (`((a+))+`, `(?:(a+))+`, `(a{1,})+`, `(.+){2,}`)
 * - overlapping/nullable alternations under repetition (`(a|a)+`, `(a|ab)+`, `(|a)+`)
 * - adjacent overlapping unbounded quantifiers (`a+a+`, `.*.*`, `\w+\w+`, `a+a+a+a+b`)
 */
export function checkUnsafeSkillMatcher(pattern: string): string | undefined {
  let pos = 0
  const len = pattern.length

  type BranchInfo = {
    unsafe: string | undefined
    hasQuantifier: boolean
    nullable: boolean
    firstChars: CharSetSummary
  }

  const parseAlternation = (depth: number): BranchInfo => {
    if (depth > MAX_REGEX_GROUP_DEPTH) {
      return {
        unsafe: 'excessive regex group nesting depth',
        hasQuantifier: false,
        nullable: false,
        firstChars: charSetWildcard(),
      }
    }
    const branches: BranchInfo[] = []
    while (true) {
      const branch = parseSequence(depth)
      if (branch.unsafe) return branch
      branches.push(branch)
      if (pos < len && pattern[pos] === '|') {
        pos += 1
        continue
      }
      break
    }
    let hasQuantifier = false
    let nullable = false
    let firstChars: CharSetSummary = { any: false, chars: new Set() }
    for (const b of branches) {
      if (b.hasQuantifier) hasQuantifier = true
      if (b.nullable) nullable = true
      firstChars = charSetMerge(firstChars, b.firstChars)
    }
    return {
      unsafe: undefined,
      hasQuantifier,
      nullable,
      firstChars,
    }
  }

  const parseSequence = (depth: number): BranchInfo => {
    let hasQuantifier = false
    let allNullable = true
    let seqFirstChars: CharSetSummary = { any: false, chars: new Set() }
    let prevUnbounded: CharSetSummary | null = null

    while (pos < len) {
      const ch = pattern[pos]!
      if (ch === ')' || ch === '|') break

      let atomHasQuantifier = false
      let atomNullable = false
      let atomFirstChars: CharSetSummary = charSetWildcard()
      let atomBranches: BranchInfo[] | null = null

      if (ch === '^' || ch === '$') {
        pos += 1
        atomNullable = true
        atomFirstChars = { any: false, chars: new Set() }
      } else if (ch === '\\') {
        if (pos + 1 >= len) {
          return {
            unsafe: 'dangling escape',
            hasQuantifier: false,
            nullable: false,
            firstChars: charSetWildcard(),
          }
        }
        const esc = pattern[pos + 1]!
        if ((esc >= '1' && esc <= '9') || esc === 'k') {
          return {
            unsafe: 'backreference is not allowed in skill matchers',
            hasQuantifier: false,
            nullable: false,
            firstChars: charSetWildcard(),
          }
        }
        pos += 2
        if (esc === 'b' || esc === 'B') {
          atomNullable = true
          atomFirstChars = { any: false, chars: new Set() }
        } else if ('dDwWsSpP'.includes(esc)) {
          if (esc === 'p' || esc === 'P') {
            const braceEnd = pattern.indexOf('}', pos)
            if (braceEnd !== -1) pos = braceEnd + 1
          }
          atomFirstChars = charSetWildcard()
        } else if (esc === 'x') {
          pos += 2
          atomFirstChars = charSetWildcard()
        } else if (esc === 'u') {
          if (pattern[pos] === '{') {
            const braceEnd = pattern.indexOf('}', pos)
            if (braceEnd !== -1) pos = braceEnd + 1
          } else {
            pos += 4
          }
          atomFirstChars = charSetWildcard()
        } else {
          atomFirstChars = charSetSingle(esc)
        }
      } else if (ch === '[') {
        pos += 1
        const start = pos
        if (pos < len && pattern[pos] === '^') pos += 1
        if (pos < len && pattern[pos] === ']') pos += 1
        while (pos < len && pattern[pos] !== ']') {
          if (pattern[pos] === '\\' && pos + 1 < len) {
            pos += 2
          } else {
            pos += 1
          }
        }
        const body = pattern.slice(start, pos)
        if (pos < len && pattern[pos] === ']') pos += 1
        atomFirstChars = summarizeCharClass(body)
      } else if (ch === '(') {
        pos += 1
        if (pos < len && pattern[pos] === '?') {
          const next1 = pattern[pos + 1]
          const next2 = pattern[pos + 2]
          if (
            next1 === '=' ||
            next1 === '!' ||
            (next1 === '<' && (next2 === '=' || next2 === '!'))
          ) {
            return {
              unsafe: 'lookaround is not allowed in skill matchers',
              hasQuantifier: false,
              nullable: false,
              firstChars: charSetWildcard(),
            }
          }
          if (next1 === ':') {
            pos += 2
          } else if (next1 === '<') {
            const endName = pattern.indexOf('>', pos + 2)
            if (endName !== -1) pos = endName + 1
          } else {
            // Modifier group e.g. (?i:...)
            const colon = pattern.indexOf(':', pos + 1)
            if (colon !== -1 && colon < pos + 8) pos = colon + 1
          }
        }
        // Parse branches individually so we can check overlapping alternation
        // when this group itself is repeated.
        const groupBranches: BranchInfo[] = []
        while (true) {
          const b = parseSequence(depth + 1)
          if (b.unsafe) return b
          groupBranches.push(b)
          if (pos < len && pattern[pos] === '|') {
            pos += 1
            continue
          }
          break
        }
        if (pos < len && pattern[pos] === ')') {
          pos += 1
        }
        atomBranches = groupBranches
        atomFirstChars = { any: false, chars: new Set() }
        for (const b of groupBranches) {
          if (b.hasQuantifier) atomHasQuantifier = true
          if (b.nullable) atomNullable = true
          atomFirstChars = charSetMerge(atomFirstChars, b.firstChars)
        }
      } else if (ch === '.') {
        pos += 1
        atomFirstChars = charSetWildcard()
      } else {
        pos += 1
        atomFirstChars = charSetSingle(ch)
      }

      const quant = readQuantifier(pattern, pos)
      if (quant) {
        pos = quant.nextPos
        // Nested quantifier: quantified expression inside a repeated group
        if (quant.isRepeating && atomHasQuantifier) {
          return {
            unsafe: 'nested quantifier is not allowed in skill matchers',
            hasQuantifier: true,
            nullable: true,
            firstChars: charSetWildcard(),
          }
        }
        // Overlapping or nullable alternation under repetition: e.g. (a|a)+, (a|ab)+, (|a)+
        if (quant.isRepeating && atomBranches && atomBranches.length >= 2) {
          for (let i = 0; i < atomBranches.length; i += 1) {
            if (atomBranches[i]!.nullable) {
              return {
                unsafe:
                  'nullable alternation under quantifier is not allowed in skill matchers',
                hasQuantifier: true,
                nullable: true,
                firstChars: charSetWildcard(),
              }
            }
            for (let j = i + 1; j < atomBranches.length; j += 1) {
              if (
                charSetsOverlap(
                  atomBranches[i]!.firstChars,
                  atomBranches[j]!.firstChars,
                )
              ) {
                return {
                  unsafe:
                    'overlapping alternation under quantifier is not allowed in skill matchers',
                  hasQuantifier: true,
                  nullable: true,
                  firstChars: charSetWildcard(),
                }
              }
            }
          }
        }
        if (quant.isRepeating || quant.isUnbounded) {
          hasQuantifier = true
        }
        if (quant.isOptional) {
          atomNullable = true
        }
        if (quant.isUnbounded) {
          if (prevUnbounded && charSetsOverlap(prevUnbounded, atomFirstChars)) {
            return {
              unsafe:
                'adjacent overlapping quantifiers are not allowed in skill matchers',
              hasQuantifier: true,
              nullable: true,
              firstChars: charSetWildcard(),
            }
          }
          prevUnbounded = atomFirstChars
        } else if (!atomNullable) {
          prevUnbounded = null
        }
      } else {
        if (atomHasQuantifier) hasQuantifier = true
        if (!atomNullable) {
          prevUnbounded = null
        }
      }

      if (allNullable) {
        seqFirstChars = charSetMerge(seqFirstChars, atomFirstChars)
      }
      if (!atomNullable) {
        allNullable = false
      }
    }

    return {
      unsafe: undefined,
      hasQuantifier,
      nullable: allNullable,
      firstChars: seqFirstChars,
    }
  }

  const parsed = parseAlternation(0)
  return parsed.unsafe
}

function isValidSkillHookMatcher(matcher: string | undefined): boolean {
  if (!matcher || matcher === '*') {
    return true
  }
  if (SIMPLE_EXACT_MATCHER_RE.test(matcher)) {
    return true
  }
  if (checkUnsafeSkillMatcher(matcher) !== undefined) {
    return false
  }
  if (
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
    !CLOUD_ALLOWED_MATCHER_RE.test(matcher)
  ) {
    return false
  }
  try {
    // Validate regex syntax so malformed patterns are rejected up front
    new RegExp(matcher)
    return true
  } catch {
    return false
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
}

function hashSkillHookText(skillName: string, hooks: HooksSettings): string {
  return createHash('sha256')
    .update(`${skillName}\0${stableStringify(hooks)}`)
    .digest('hex')
}

export function checkSkillHooksBounds(
  sessionId: string,
  sourceKind: string,
  sourceId: string | undefined,
  skillName: string,
  hooks: HooksSettings,
): SkillHooksBoundsFailure | undefined {
  const draws = getSkillHookDraws(sessionId)
  const key = sourceId ?? sourceKind
  let entry = draws.get(key)
  if (!entry) {
    entry = { hooks: 0, characters: 0, texts: new Map(), unfitTexts: 0 }
    draws.set(key, entry)
  }

  const textHash = hashSkillHookText(skillName, hooks)
  if (entry.texts.has(textHash)) {
    return entry.texts.get(textHash)
  }

  let hooksAsked = 0
  let charsAsked = 0
  let hasInvalidMatcher = false
  for (const matchers of Object.values(hooks)) {
    if (!matchers) continue
    for (const matcher of matchers) {
      const count = Math.max(1, matcher.hooks.length)
      hooksAsked += count
      charsAsked += (matcher.matcher?.length ?? 0) * count
      if (!hasInvalidMatcher && !isValidSkillHookMatcher(matcher.matcher)) {
        hasInvalidMatcher = true
      }
    }
  }

  let failure: SkillHooksBoundsFailure | undefined
  if (entry.characters + charsAsked > MAX_SKILL_MATCHER_CHARS_PER_SOURCE) {
    failure = 'characters'
  } else if (entry.hooks + hooksAsked > MAX_SKILL_HOOKS_PER_SOURCE) {
    failure = 'count'
  } else if (hasInvalidMatcher) {
    failure = 'matcher'
  }

  if (failure !== undefined) {
    if (entry.unfitTexts === MAX_UNFIT_SKILL_HOOK_TEXTS) {
      return failure
    }
    entry.unfitTexts++
  }

  entry.texts.set(textHash, failure)
  logEvent('tengu_skill_hooks_bounds_checked', {
    outcome: failure ?? 'fits',
    source_kind: sourceKind,
    hooks_asked: hooksAsked,
    characters_asked: charsAsked,
    hooks_drawn_before: entry.hooks,
    characters_drawn_before: entry.characters,
    hooks_bound: MAX_SKILL_HOOKS_PER_SOURCE,
    characters_bound: MAX_SKILL_MATCHER_CHARS_PER_SOURCE,
  } as never)

  if (failure === undefined) {
    entry.hooks += hooksAsked
    entry.characters += charsAsked
    return undefined
  }

  logForDebugging(
    `Skill '${skillName}' registers none of its hooks and grants no tools (${failure}): the skills of one source hold at most ${MAX_SKILL_HOOKS_PER_SOURCE} hooks and ${MAX_SKILL_MATCHER_CHARS_PER_SOURCE} characters of matchers in a session, and a cloud session tests some matchers only`,
    { level: 'warn' },
  )
  return failure
}

/**
 * Registers hooks from a skill's frontmatter as session hooks.
 *
 * Hooks are registered as session-scoped hooks that persist for the duration
 * of the session. If a hook has `once: true`, it will be automatically removed
 * after its first successful execution.
 *
 * @param setAppState - Function to update the app state
 * @param sessionId - The current session ID
 * @param hooks - The hooks settings from the skill's frontmatter
 * @param skillName - The name of the skill (for logging)
 * @param skillRoot - The base directory of the skill (for CLAUDE_PLUGIN_ROOT env var)
 */
export function registerSkillHooks(
  setAppState: (updater: (prev: AppState) => AppState) => void,
  sessionId: string,
  hooks: HooksSettings,
  skillName: string,
  skillRoot?: string,
  options?: {
    sourceKind?: string
    sourceId?: string
  },
): SkillHooksBoundsFailure | undefined {
  const sourceKind = options?.sourceKind ?? 'skill'
  const sourceId =
    options?.sourceId ??
    (skillRoot !== undefined ? dirname(skillRoot) : undefined)
  const boundsFailure = checkSkillHooksBounds(
    sessionId,
    sourceKind,
    sourceId,
    skillName,
    hooks,
  )
  if (boundsFailure !== undefined) {
    return boundsFailure
  }

  let registeredCount = 0

  for (const eventName of HOOK_EVENTS) {
    const matchers = hooks[eventName]
    if (!matchers) continue

    for (const matcher of matchers) {
      for (const hook of matcher.hooks) {
        // For once: true hooks, use onHookSuccess callback to remove after execution
        const onHookSuccess = hook.once
          ? () => {
              logForDebugging(
                `Removing one-shot hook for event ${eventName} in skill '${skillName}'`,
              )
              removeSessionHook(setAppState, sessionId, eventName, hook, {
                skillRoot,
              })
            }
          : undefined

        addSessionHook(
          setAppState,
          sessionId,
          eventName,
          matcher.matcher || '',
          hook,
          onHookSuccess,
          skillRoot,
        )
        registeredCount++
      }
    }
  }

  if (registeredCount > 0) {
    logForDebugging(
      `Registered ${registeredCount} hooks from skill '${skillName}'`,
    )
  }
  return undefined
}
