/**
 * Pure bg/AgentsView helpers aligned with official 2.1.207
 * (GCp / Vdt / Iia / IL_).
 */

import {
  type BackgroundSeed,
  type BackgroundSeedMessage,
  type BackgroundSeedNameSource,
  deriveBackgroundSeed,
  isSystemishUserText,
} from '../../utils/bgSessionHelpers.js'

export {
  type BackgroundSeed,
  type BackgroundSeedMessage,
  type BackgroundSeedNameSource,
  deriveBackgroundSeed,
  isSystemishUserText,
}

/** Official IL_ */
export const BG_FLAGS = ['--bg', '--background'] as const

/** Official hQr — APC error codes like ESTALLED:/ERESPAWNING: stay in stderr path. */
export const APC_ERROR_CODE_RE = /^E[A-Z]+:/

export type DetachAttachResult = {
  outcome: string
  viaApc?: boolean
  msg?: string
}

/**
 * Official GCp / shouldOpenAgentsViewOnDetach.
 * After a successful APC detach attach, open AgentsView when both stdio are TTY
 * and the message is not an E* error code.
 */
export function shouldOpenAgentsViewOnDetach(
  result: DetachAttachResult,
  stdoutIsTty: boolean,
  stdinIsTty: boolean,
): boolean {
  return (
    result.outcome === 'detached' &&
    result.viaApc === true &&
    (result.msg === undefined || !APC_ERROR_CODE_RE.test(result.msg)) &&
    stdoutIsTty === true &&
    stdinIsTty === true
  )
}

/**
 * Official Iia / stripBgFlags — drop `--bg` / `--background` before `--`,
 * keep argv after `--` intact.
 */
export function stripBgFlags(args: readonly string[]): string[] {
  const dd = args.indexOf('--')
  const head = dd >= 0 ? args.slice(0, dd) : [...args]
  const tail = dd >= 0 ? args.slice(dd) : []
  const filtered = head.filter(a => a !== '--bg' && a !== '--background')
  return dd >= 0 ? [...filtered, ...tail] : filtered
}

/**
 * Official Vdt / formatBgHints — post-spawn usage lines for bg sessions.
 */
export function formatBgHints(
  shortId: string,
  idleHint?: string,
  nameOrIntent?: string,
): string {
  const line = (cmd: string, desc: string) => `  ${cmd.padEnd(26)}${desc}`
  const header = [
    `backgrounded · ${shortId}`,
    nameOrIntent ? ` · ${nameOrIntent}` : '',
    idleHint ? ` ${idleHint}` : '',
  ].join('')
  return [
    header,
    line('claude agents', 'list sessions'),
    line(`claude attach ${shortId}`, 'open in this terminal'),
    line(`claude logs ${shortId}`, 'show recent output'),
    line(`claude stop ${shortId}`, 'stop this session'),
  ].join('\n')
}

/** Official $8q — empty left-arrow job needs copy. */
export const EMPTY_BG_PROMPT_NEEDS = 'send a prompt to start'

/** Official Y8q — empty left-arrow job detail. */
export const EMPTY_BG_IDLE_DETAIL = `(idle \u2014 ${EMPTY_BG_PROMPT_NEEDS})`

/**
 * Official Sj4 seed step: Vy6(messages) + optional haiku title fill.
 * Empty conversation → `{ intent: '' }` (still opens agents).
 */
export function seedForLeftArrow(
  messages: readonly BackgroundSeedMessage[],
  options?: {
    sessionTitle?: string | null
    sessionAiTitle?: string | null
    agentColor?: string
    /** Official Sj4 `z` — fill name when seed has none. */
    haikuTitle?: string | null
  },
): BackgroundSeed {
  const seed = deriveBackgroundSeed(messages, '', {
    sessionTitle: options?.sessionTitle,
    sessionAiTitle: options?.sessionAiTitle,
    agentColor: options?.agentColor,
  })
  if (seed === null) {
    return { intent: '' }
  }
  if (!seed.name && options?.haikuTitle) {
    return {
      ...seed,
      name: options.haikuTitle,
      nameSource: seed.nameSource ?? 'auto',
    }
  }
  return seed
}

/**
 * Official mOo / canBackgroundSession — pure gate over feature flags + seed.
 */
export function canBackgroundSession(
  messages: readonly BackgroundSeedMessage[],
  gates: {
    featureEnabled: boolean
    isBgSession: boolean
    skipHistory: boolean
    adoptDisabled: boolean
  },
  fallbackIntent = '',
  seedOptions?: Parameters<typeof deriveBackgroundSeed>[2],
): boolean {
  return (
    gates.featureEnabled &&
    !gates.isBgSession &&
    !gates.skipHistory &&
    !gates.adoptDisabled &&
    deriveBackgroundSeed(messages, fallbackIntent, seedOptions) !== null
  )
}
