import { Event } from './event.js'

/** densable `_Yn` — Button/Select mount-settle window (ms). */
export const MOUNT_SETTLE_MS = 300

export type ClickMods = { shift: boolean; alt: boolean; ctrl: boolean }

/** densable `h0` — default SGR mods on ClickEvent. */
export const EMPTY_CLICK_MODS: ClickMods = {
  shift: false,
  alt: false,
  ctrl: false,
}

export type MouseClickResult = 'stray' | 'handled' | 'unhandled' | 'repeat'

/**
 * Mouse click event. Fired on left-button release without drag, only when
 * mouse tracking is enabled (i.e. inside <AlternateScreen>).
 *
 * Bubbles from the deepest hit node up through parentNode. Call
 * stopImmediatePropagation() to prevent ancestors' onClick from firing.
 *
 * densable `p9r`: hyperlinkUrl / isWindowActivation / allowDefault / dropAsStray.
 */
export class ClickEvent extends Event {
  /** 0-indexed screen column of the click */
  readonly col: number
  /** 0-indexed screen row of the click */
  readonly row: number
  /**
   * Click column relative to the current handler's Box (col - box.x).
   * Recomputed by dispatchClick before each handler fires, so an onClick
   * on a container sees coords relative to that container, not to any
   * child the click landed on.
   */
  localCol = 0
  /** Click row relative to the current handler's Box (row - box.y). */
  localRow = 0
  /**
   * True if the clicked cell has no visible content (unwritten in the
   * screen buffer — both packed words are 0). Handlers can check this to
   * ignore clicks on blank space to the right of text, so accidental
   * clicks on empty terminal space don't toggle state.
   */
  readonly cellIsBlank: boolean
  /** OSC 8 / plain-text URL under the click, if any. densable `hyperlinkUrl`. */
  readonly hyperlinkUrl: string | undefined
  /**
   * densable `isWindowActivation` — this press only brought the terminal
   * window back into focus (`yvf=400` grace after `Jhf()`).
   */
  readonly isWindowActivation: boolean
  /** densable `mods` — SGR Ir bits on the click (`hDn` 6th ctor arg). */
  readonly mods: ClickMods
  /** Official 2.1.336 (#200): left press immediately trailed a handled pointer press near the same cell. */
  trailsPointerPress = false
  /** densable `defaultAllowed` — handler called `allowDefault()`. */
  defaultAllowed = false
  /** densable `droppedAsStray` — handler called `dropAsStray()`. */
  droppedAsStray = false
  /**
   * densable `endsClickChain` — handler called `endClickChain()`.
   * Gold dispatchMouseClick: handled && endsClickChain → `"repeat"`.
   */
  endsClickChain = false

  constructor(
    col: number,
    row: number,
    cellIsBlank: boolean,
    hyperlinkUrl?: string,
    isWindowActivation = false,
    mods: ClickMods = EMPTY_CLICK_MODS,
  ) {
    super()
    this.col = col
    this.row = row
    this.cellIsBlank = cellIsBlank
    this.hyperlinkUrl = hyperlinkUrl
    this.isWindowActivation = isWindowActivation
    this.mods = mods
  }

  /** densable `allowDefault` — treat the click as unhandled (e.g. hyperlink). */
  allowDefault(): void {
    this.defaultAllowed = true
  }

  /** densable `dropAsStray` — discard this click (focus-activation / mount settle). */
  dropAsStray(): void {
    this.droppedAsStray = true
  }

  /** densable `endClickChain` — handled click also resets the multi-click chain. */
  endClickChain(): void {
    this.endsClickChain = true
  }
}
