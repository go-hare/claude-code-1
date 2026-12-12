/**
 * Official 2.1.328 `class Kh` (`InputGate` @307106586) — drops early accidental
 * commit/confirmation keys right after a gated dialog or menu paints, while
 * honoring `wantEveryKey` opt-outs (e.g. search inputs / ThemePicker).
 */
import type { DOMElement, InputGateWait } from './dom.js'
import {
  isMultiCharTextEvent,
  type KeyboardEvent,
} from './events/keyboard-event.js'

const EARLY_KEY_WINDOW_MS = 700
const REPEAT_DROPPED_WINDOW_MS = 1000
const TYPING_NO_RE = /^("\P{Cc}|(paste|backspace|delete|left|right|return)$)/u
const MOVE_KEY_RE = /^(up|down|"[jk]+"|ctrl\+[np])$/

export type InputGateKeyEventLike = KeyboardEvent & {
  holdAccept?: () => void
}

export type InputGateWaitExtended = InputGateWait & {
  isOverPane?: () => boolean
  isBoundToMove?: (event: InputGateKeyEventLike) => boolean
}

export type InputGateNoOptionExtended = NonNullable<DOMElement['no']> & {
  isOnHeldRow?: () => boolean
  isOverPaneOnly?: boolean
}

export const INPUT_GATE_OTHER = 'other'
export const INPUT_GATE_WAY_OUT = 'way out'

function goBackDoneSentinel(): void {}

function setWaitDropped(
  wait: InputGateWait,
  dropped: string | null | undefined,
  detail?: unknown,
): void {
  if (dropped !== undefined || wait.dropped !== undefined) {
    wait.dropped = dropped
    wait.onChange(dropped, detail)
  }
}

/** Official `Zu` — walk ancestors for the enclosing wait frame and question node. */
function findGate(node: DOMElement): {
  frame?: DOMElement
  question?: DOMElement
} {
  let question: DOMElement | undefined
  for (let cur: DOMElement | undefined = node; cur; cur = cur.parentNode) {
    if (question === undefined && cur.no) {
      question = cur
    }
    if (cur.wait) {
      const waitExt = cur.wait as InputGateWaitExtended
      const noExt = question?.no as InputGateNoOptionExtended | undefined
      if (noExt?.isOverPaneOnly && !waitExt.isOverPane?.()) {
        question = undefined
      }
      return {
        frame: cur,
        question: question ?? (cur.wait.isMenu ? undefined : cur),
      }
    }
  }
  return {}
}

/** Official `bT` — latest `firstFrame.writtenAt` along node's ancestor chain. */
function latestFirstFrameWrittenAt(node: DOMElement): number {
  let latest = Number.NEGATIVE_INFINITY
  for (let cur: DOMElement | undefined = node; cur; cur = cur.parentNode) {
    latest = Math.max(latest, cur.firstFrame?.writtenAt ?? latest)
  }
  return latest
}

/** Official `zM` — printable character or multi-char text event. */
export function isPrintableKeyboardEvent(event: KeyboardEvent): boolean {
  return (
    isMultiCharTextEvent(event) || (!event.ctrl && [...event.key].length === 1)
  )
}

/** Official `ICo(event, true)` — digit/space/comma shortcut key when `key` was cleared. */
export function shortcutKeyForInputGate(event: KeyboardEvent): string {
  return event.key === '' && /^[0-9 ,]$/.test(event.shortcutKey)
    ? event.shortcutKey
    : ''
}

export class InputGate {
  private readonly wantsEveryKey: (owner: unknown) => boolean
  private last = {
    input: '',
    at: Number.NEGATIVE_INFINITY,
    runFrom: 0,
  }
  private lastFrame: DOMElement | undefined
  /** Official 2.1.337 (`class Qh` `outlastedNo` / `droppedMoveAt`). */
  private outlastedNo: DOMElement | undefined
  private readonly droppedMoveAt = new Set<unknown>()
  /** Official 2.1.339 (#19): timestamp when terminal control / focus was handed back. */
  private handedBackAt = Number.NEGATIVE_INFINITY

  constructor(wantsEveryKey: (owner: unknown) => boolean = () => false) {
    this.wantsEveryKey = wantsEveryKey
  }

  /**
   * Official 2.1.339 (#19): record when terminal/session focus was handed back
   * (e.g. SIGCONT resume, external editor exit, Windows bg PTY attach) so keys
   * or clicks immediately after handback aren't falsely treated as stale bursts.
   */
  noteHandedBack(at: number): void {
    this.handedBackAt = Math.max(this.handedBackAt, at)
    this.last = {
      input: '',
      at: Number.NEGATIVE_INFINITY,
      runFrom: at,
    }
    this.lastFrame = undefined
  }

  /**
   * Official 2.1.339 (#19): stamp a concrete draw timestamp on a newly opened
   * menu/list/form node so `firstFrame.writtenAt` does not stay at `Infinity`.
   */
  noteDrawn(node: DOMElement, at: number): void {
    if (
      !node.firstFrame ||
      !Number.isFinite(node.firstFrame.writtenAt) ||
      at < node.firstFrame.writtenAt
    ) {
      node.firstFrame = { writtenAt: at }
    }
  }

  /**
   * Official 2.1.339 (#19): check whether an input arriving at `at` is ahead
   * of `target`'s first frame draw window. Returns `false` only when no
   * ancestor has a `firstFrame` (`-Infinity`), keeping `+Infinity` (newly
   * mounted dialog awaiting its first flush) gated until drawn.
   */
  aheadOfFrame(target: DOMElement, at: number): boolean {
    const writtenAt = latestFirstFrameWrittenAt(target)
    if (writtenAt === Number.NEGATIVE_INFINITY) {
      return false
    }
    return at < writtenAt + EARLY_KEY_WINDOW_MS
  }

  /**
   * Official 2.1.339 (#19): resolve effective arrival timestamp for InputGate
   * from optional `pressedAt` and fallback `arrivedAt`.
   */
  asArrivedAt(pressedAt: number | undefined, arrivedAt: number): number {
    if (pressedAt !== undefined && Number.isFinite(pressedAt)) {
      return pressedAt
    }
    return arrivedAt
  }

  /** Official 2.1.339 (#19): return whether a click at `at` on `target` would be dropped. */
  isDroppedClick(target: DOMElement, at: number): boolean {
    const { frame, question } = findGate(target)
    if (!frame?.wait || this.wantsEveryKey(frame.wait.owner ?? null)) {
      return false
    }
    if (!question) return false
    return this.aheadOfFrame(question, at)
  }

  /** Official 2.1.339 (#19): run `fn` after key-burst accounting settles. */
  afterKeys(at: number, fn: () => void): void {
    if (at >= this.handedBackAt) {
      this.last = { ...this.last, at: Math.max(at, this.last.at) }
    }
    fn()
  }

  drops(
    target: DOMElement,
    input: string,
    at: number,
    detail?: unknown,
    keyEvent?: InputGateKeyEventLike,
  ): boolean {
    const { frame, question } = findGate(target)
    const wait = frame?.wait as InputGateWaitExtended | undefined
    const noExt = question?.no as InputGateNoOptionExtended | undefined
    const onHeldRow =
      wait !== undefined &&
      this.droppedMoveAt.has(wait.owner) &&
      noExt?.isOnHeldRow?.() === true
    if (keyEvent && wait && onHeldRow) {
      keyEvent.holdAccept = () => setWaitDropped(wait, null, detail)
    }

    const burstWindow =
      wait?.dropped === undefined
        ? EARLY_KEY_WINDOW_MS
        : REPEAT_DROPPED_WINDOW_MS
    const inBurst =
      at >= this.handedBackAt &&
      this.last.at >= this.handedBackAt &&
      at - this.last.at < burstWindow
    const sameInputInBurst = inBurst && input === this.last.input
    const runFrom = !inBurst
      ? at
      : frame === this.lastFrame
        ? this.last.runFrom
        : Number.NEGATIVE_INFINITY

    this.last = { input, at: Math.max(at, this.last.at), runFrom }
    this.lastFrame = frame

    if (
      !wait ||
      input === INPUT_GATE_OTHER ||
      this.wantsEveryKey(wait.owner ?? null)
    ) {
      return false
    }

    const isBoundToMove =
      keyEvent !== undefined && wait.isBoundToMove?.(keyEvent) === true
    const heldReturnOrOutlasted =
      (question !== undefined &&
        question === this.outlastedNo &&
        question.no?.isBeingTyped() === false) ||
      (keyEvent?.name === 'return' && onHeldRow)
    const isAheadOrHeld =
      question !== undefined &&
      (heldReturnOrOutlasted || this.aheadOfFrame(question, runFrom))
    const { dropped } = wait
    const isEscapeOrWayOutOrNo =
      input === 'escape' ||
      input === INPUT_GATE_WAY_OUT ||
      (input === question?.no?.key && dropped !== null)

    this.outlastedNo =
      isEscapeOrWayOutOrNo && isAheadOrHeld && question?.no
        ? question
        : undefined

    if (input === INPUT_GATE_WAY_OUT) {
      wait.dropped = undefined
      wait.onChange(undefined)
    }
    if (isEscapeOrWayOutOrNo) {
      return false
    }

    const consecutiveReturn = sameInputInBurst && input === 'return'
    if (!question) {
      setWaitDropped(wait, undefined)
      wait.dropped = consecutiveReturn ? input : undefined
      return consecutiveReturn
    }

    // Official 2.1.340 (#133): rapid back-to-back pastes when no prior input
    // was dropped must not be dropped as an accidental duplicate burst.
    if (input === 'paste' && wait.dropped === undefined && !isAheadOrHeld) {
      return false
    }

    const goBack =
      wait.goBack === goBackDoneSentinel && !inBurst ? undefined : wait.goBack
    const confirmsOrNavigates =
      input === 'down' || input === 'click' || input === dropped
    const noteDroppedMove = (): void => {
      const moveKey = keyEvent?.ctrl ? `ctrl+${keyEvent.name}` : input
      if ((MOVE_KEY_RE.test(moveKey) || isBoundToMove) && wait.isOverPane?.()) {
        this.droppedMoveAt.add(wait.owner)
      }
    }

    if (
      isAheadOrHeld ||
      consecutiveReturn ||
      (dropped !== undefined && (inBurst || !confirmsOrNavigates)) ||
      (dropped === undefined && goBack !== undefined && input.startsWith('"'))
    ) {
      if (question.no?.isBeingTyped() && TYPING_NO_RE.test(input)) {
        wait.dropped = null
        wait.onChange(undefined)
        return false
      }
      noteDroppedMove()
      setWaitDropped(
        wait,
        !heldReturnOrOutlasted && (dropped === undefined || dropped === input)
          ? input
          : null,
        input === 'click' ? input : detail,
      )
      return true
    }

    setWaitDropped(wait, undefined)
    wait.goBack = undefined

    if (input === 'down' && dropped !== undefined) {
      noteDroppedMove()
      wait.goBack = question.no?.goTo()
      return wait.goBack !== undefined
    }

    if (goBack && (input === 'up' || (input === 'down' && sameInputInBurst))) {
      if (input === 'up') goBack()
      wait.goBack = goBackDoneSentinel
      return true
    }

    return false
  }

  /** Official 2.1.336 (`noteTakenPress`): record a pointer press taken by a DualInk target. */
  noteTakenPress(target: DOMElement, at: number): void {
    const { frame, question } = findGate(target)
    const inDroppedWindow =
      frame?.wait?.dropped !== undefined &&
      at - this.last.at < REPEAT_DROPPED_WINDOW_MS
    if (
      !frame ||
      (question && (inDroppedWindow || this.aheadOfFrame(question, at)))
    ) {
      this.drops(target, frame ? 'click' : this.last.input, at)
    }
  }

  noteStrayText(target: DOMElement): void {
    const { frame, question } = findGate(target)
    if (
      frame?.wait &&
      question &&
      !this.wantsEveryKey(frame.wait.owner ?? null)
    ) {
      setWaitDropped(frame.wait, null)
    }
  }
}
