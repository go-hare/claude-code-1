/**
 * Official 2.1.337 (#399, `chunk-vsrs4wsk.js@46331` `H$s`/`x$s`/`O$s`) —
 * left-arrow empty-input gesture.
 *
 * Opens agent view on the FIRST press after emptying the prompt or navigating
 * prompt history (the old 2s editing-quiet `arm` confirmation was removed in
 * 2.1.337). Double-tap absorb (150ms repeat / 1000ms anchor) and attach-quiet
 * confirmation remain active.
 */

import { getOauthAccountInfo, getClaudeAIOAuthTokens } from './auth.js'

/** densable Dzs / T$s — arm window + notification timeout (ms) */
export const LEFT_ARROW_ARM_WINDOW_MS = 3000

/** @deprecated Removed in 2.1.337 (#399); retained as 0 for backward compat. */
export const LEFT_ARROW_EDITING_QUIET_MS = 0

/** densable Gt / er — double-tap / attach absorb window (ms) */
export const LEFT_ARROW_ABSORB_MS = 1000

/** densable wto / R$s — rapid repeat absorb window (ms) */
export const LEFT_ARROW_REPEAT_ABSORB_MS = 150

/** densable _3y / os — attach-quiet fire min after arm (ms) */
export const LEFT_ARROW_ATTACH_FIRE_MIN_MS = 150

export type LeftArrowGestureState = {
  absorbAnchorMs: number
  lastQualifiedLeftPressMs: number
  attachConfirmArmedAtMs: number
  absorbLogged: boolean
}

export type LeftArrowGestureDecision =
  | 'fire'
  | 'absorb'
  | 'reject'
  | 'attach-arm'
  | 'attach-absorb'

/** Official 2.1.337 `H$s()` */
export function createLeftArrowGestureState(): LeftArrowGestureState {
  return {
    absorbAnchorMs: 0,
    lastQualifiedLeftPressMs: 0,
    attachConfirmArmedAtMs: 0,
    absorbLogged: false,
  }
}

/**
 * Official 2.1.337 `x$s(state, nowMs, soloKeypress, attachQuiet, monotonicFloor)` (#399):
 * Fires immediately on first press after emptying prompt or moving through
 * history. Accepts an optional legacy 4th boolean `editingGuard` (ignored) for
 * callers using the older 6-arg signature.
 */
export function decideLeftArrowEmptyGesture(
  state: LeftArrowGestureState,
  nowMs: number,
  soloKeypress: boolean,
  _editingGuardOrAttachQuiet?: boolean,
  attachQuietParam?: boolean,
  monotonicFloor = 0,
): LeftArrowGestureDecision {
  if (soloKeypress !== true) return 'reject'

  const attachQuiet = attachQuietParam !== undefined ? attachQuietParam : false
  const isLive = (ts: number): boolean => ts !== 0 && ts >= monotonicFloor

  if (attachQuiet) {
    if (
      isLive(state.absorbAnchorMs) &&
      nowMs - state.absorbAnchorMs < LEFT_ARROW_ABSORB_MS
    ) {
      return 'attach-absorb'
    }
    if (
      isLive(state.attachConfirmArmedAtMs) &&
      nowMs - state.attachConfirmArmedAtMs <= LEFT_ARROW_ARM_WINDOW_MS
    ) {
      return nowMs - state.attachConfirmArmedAtMs >=
        LEFT_ARROW_ATTACH_FIRE_MIN_MS
        ? 'fire'
        : 'attach-absorb'
    }
    return 'attach-arm'
  }

  if (
    isLive(state.lastQualifiedLeftPressMs) &&
    nowMs - state.lastQualifiedLeftPressMs < LEFT_ARROW_REPEAT_ABSORB_MS
  ) {
    return 'absorb'
  }
  if (
    isLive(state.absorbAnchorMs) &&
    nowMs - state.absorbAnchorMs < LEFT_ARROW_ABSORB_MS
  ) {
    return 'absorb'
  }
  return 'fire'
}

/** Official 2.1.337 `O$s(state, decision, nowMs)` — mutate gesture state after decision */
export function applyLeftArrowGestureDecision(
  state: LeftArrowGestureState,
  decision: LeftArrowGestureDecision,
  nowMs: number,
): void {
  switch (decision) {
    case 'fire':
      state.attachConfirmArmedAtMs = 0
      state.absorbAnchorMs = nowMs
      state.lastQualifiedLeftPressMs = nowMs
      state.absorbLogged = false
      return
    case 'absorb':
      if (
        nowMs - state.lastQualifiedLeftPressMs <
        LEFT_ARROW_REPEAT_ABSORB_MS
      ) {
        state.absorbAnchorMs = nowMs
      }
      state.lastQualifiedLeftPressMs = nowMs
      return
    case 'reject':
      return
    case 'attach-arm':
      state.attachConfirmArmedAtMs = nowMs
      return
    case 'attach-absorb':
      return
  }
}

/**
 * @deprecated Removed in 2.1.337 (#399): emptying the prompt no longer arms a
 * second-press confirmation; left arrow opens agent view on the first press.
 */
export function noteLeftArrowInputEmptied(
  _state: LeftArrowGestureState,
  _nowMs?: number,
): void {
  // Intentional no-op per 2.1.337 (#399).
}

/**
 * Official 2.1.337 (#393, `chunk-16y0z3na.js@36137`): refuse backgrounding /
 * moving a session via `←` or `/background` when `CLAUDE_CODE_OAUTH_TOKEN`
 * (from shell) or active session org/account differs from the saved `/login`
 * account, or when an opaque `CLAUDE_CODE_OAUTH_TOKEN` cannot be verified
 * against the saved `/login` org.
 */
export function checkLeftArrowOAuthOrgConflict(options?: {
  sessionId?: string
  env?: Record<string, string | undefined>
  envOrgUuid?: string
  envAccountUuid?: string
  savedOrgUuid?: string
  savedAccountUuid?: string
  liveProfile?: {
    organizationUuid?: string | null
    accountUuid?: string | null
  } | null
}): string | null {
  const env = options?.env ?? process.env
  const hasEnvOAuthToken = Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim())

  const activeOrg = (
    options?.envOrgUuid ??
    options?.liveProfile?.organizationUuid ??
    env.CLAUDE_CODE_ORGANIZATION_UUID ??
    env.CLAUDE_CODE_OAUTH_TOKEN_ORG_UUID ??
    env.ANTHROPIC_ORGANIZATION_UUID ??
    ''
  )
    .trim()
    .toLowerCase()

  const activeAccount = (
    options?.envAccountUuid ??
    options?.liveProfile?.accountUuid ??
    env.CLAUDE_CODE_ACCOUNT_UUID ??
    ''
  )
    .trim()
    .toLowerCase()

  if (!hasEnvOAuthToken && !activeOrg && !activeAccount) {
    return null
  }

  let oauthInfo: ReturnType<typeof getOauthAccountInfo>
  if (
    options?.savedOrgUuid === undefined ||
    options?.savedAccountUuid === undefined
  ) {
    try {
      oauthInfo = getOauthAccountInfo()
    } catch {
      oauthInfo = undefined
    }
  }
  const savedOrg = (
    options?.savedOrgUuid ??
    oauthInfo?.organizationUuid ??
    (
      getClaudeAIOAuthTokens() as
        | { organizationUuid?: string }
        | null
        | undefined
    )?.organizationUuid ??
    ''
  )
    .trim()
    .toLowerCase()

  const savedAccount = (
    options?.savedAccountUuid ??
    oauthInfo?.accountUuid ??
    ''
  )
    .trim()
    .toLowerCase()

  const buildError = (): string => {
    const id = options?.sessionId ?? 'current'
    return (
      `Error: Session ${id} belongs to an account and organization that Claude Code isn't signed in to with /login here.\n` +
      `To move it, start Claude Code without another sign-in (such as CLAUDE_CODE_OAUTH_TOKEN or a Console profile), sign in to that one with /login, then try again.`
    )
  }

  // Gold `chunk-16y0z3na.js@36137`: opaque CLAUDE_CODE_OAUTH_TOKEN cannot be
  // verified when either saved `/login` org or active org is missing.
  if (hasEnvOAuthToken && (!savedOrg || !activeOrg)) {
    return buildError()
  }

  if (savedOrg && activeOrg && activeOrg !== savedOrg) {
    return buildError()
  }

  if (savedAccount && activeAccount && activeAccount !== savedAccount) {
    return buildError()
  }

  return null
}

export const LEFT_ARROW_CONFIRM_HINT = 'Press ← again'
export const LEFT_ARROW_AGAIN_NOTIFICATION_KEY = 'left-arrow-again-for-agents'
export const LEFT_ARROW_ATTACH_HINT = 'Ambiguous ←, press again to detach'
