/**
 * Official 2.1.334 (`vh` in chunk-0t7v6vfg.js): hold-and-replay key queue for
 * async key interceptors (`askKeys` / `ui.key`).
 *
 * Pure `@ant/ink` primitive with zero imports from `src/`. Host consumers
 * register askers via `AppContext.askKeys(asker)`. When an asker intercepts a
 * key and resolves without consuming it (`pass()`), the original key is
 * replayed directly through `root.dispatch(entry)` without re-entering
 * `KeyHold.takes()`. Subsequent keys arriving while an ask is in flight are
 * queued in FIFO order unless a way-out key releases the hold immediately.
 */

import { AsyncResource } from 'async_hooks'
import type { ParsedKey } from './parse-keypress.js'

/** Official 2.1.334 `rks = 50` ms hold budget per asked key. */
export const KEY_HOLD_TIMEOUT_MS = 50

export type KeyHoldKey = {
  readonly name: string
  readonly key: string
  readonly sequence: string
  readonly ctrl: boolean
  readonly shift: boolean
  readonly meta: boolean
  readonly superKey: boolean
  readonly parsed: ParsedKey
}

export type KeyHoldCallbacks = {
  readonly signal: AbortSignal
  /** Release the held key. If `ranAction` returns `true`, skip default dispatch. */
  readonly pass: (ranAction?: () => boolean) => void
  /** Mark the held key as consumed by `by` (prevents default dispatch). */
  readonly take: (by?: string) => boolean
  /** Run `fn` once the held key (and any queued keys) have finished landing. */
  readonly onceLanded: (fn: () => void) => void
}

export type KeyHoldAsker = {
  /** Current focus seat identifier, or `undefined` when this asker is inactive. */
  seat(): string | undefined
  /** Escape-hatch keys that immediately bypass and release any active hold. */
  isWayOut(key: KeyHoldKey): boolean
  /**
   * Decide whether to intercept `key`. Return `undefined` to let the key pass
   * synchronously, or return an async callback receiving `{ signal, pass, take, onceLanded }`.
   */
  askFor(
    key: KeyHoldKey,
  ): ((callbacks: KeyHoldCallbacks) => Promise<unknown>) | undefined
  onTaken?: (by?: string) => void
  setTimeout?: (fn: () => void, ms: number) => () => void
}

export type KeyHoldTimedEntry = {
  readonly soloKeypress: boolean
  readonly arrivedAt: number
}

export type KeyHoldRoot<TEntry extends KeyHoldTimedEntry> = {
  keyOf(entry: TEntry): KeyHoldKey | undefined
  replay(entry: TEntry, fn: () => void): void
  dispatch(entry: TEntry): void
  takesFirst?: (key: KeyHoldKey) => boolean
}

type ActiveHold<TEntry extends KeyHoldTimedEntry> = {
  readonly pressed: TEntry
  readonly asker: KeyHoldAsker
  readonly seat: string | undefined
  readonly abort: AbortController
  readonly disarm: () => void
  takenBy?: string
}

function defaultSetTimeout(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms)
  if (typeof id === 'object' && id !== null && 'unref' in id) {
    ;(id as { unref?: () => void }).unref?.()
  }
  return () => clearTimeout(id)
}

export class KeyHold<TEntry extends KeyHoldTimedEntry> {
  readonly root: KeyHoldRoot<TEntry>
  readonly askers = new Set<KeyHoldAsker>()

  private active: ActiveHold<TEntry> | undefined
  private lastSettled: ActiveHold<TEntry> | undefined
  private queue: TEntry[] = []
  private afterQueue: Array<() => void> = []
  private landedQueue: Array<() => void> = []

  constructor(root: KeyHoldRoot<TEntry>) {
    this.root = root
  }

  /**
   * Offer `entry` to the hold queue. Returns `true` if `KeyHold` took
   * responsibility for dispatching (or suppressing) `entry`, `false` if the
   * caller should dispatch `entry` synchronously right now.
   */
  takes(entry: TEntry): boolean {
    if (this.active === undefined) {
      return this.tryAsk(entry)
    }
    const key = this.root.keyOf(entry)
    if (key !== undefined && this.root.takesFirst?.(key) === true) {
      return true
    }
    const activeAskers = [...this.askers].filter(a => a.seat() !== undefined)
    if (
      activeAskers.length === 0 ||
      (key !== undefined && activeAskers.some(a => a.isWayOut(key)))
    ) {
      this.release()
      this.root.replay(entry, () => this.root.dispatch(entry))
    } else {
      this.queue.push(entry)
    }
    return true
  }

  /** Abort and flush any active hold without asking further queued keys. */
  release(): void {
    this.cancelHold(this.active, false)
  }

  after(fn: () => void, by?: string): boolean {
    const hold =
      this.active ?? (by === undefined ? undefined : this.lastSettled)
    const takenBySame = by !== undefined && hold?.takenBy === by
    const list = by === undefined ? this.afterQueue : this.landedQueue
    if (hold === undefined || takenBySame) return false
    list.push(AsyncResource.bind(fn))
    return true
  }

  private tryAsk(entry: TEntry): boolean {
    const key = entry.soloKeypress ? this.root.keyOf(entry) : undefined
    if (key === undefined) return false
    for (const asker of this.askers) {
      if (asker.isWayOut(key)) continue
      const run = asker.askFor(key)
      if (!run) continue
      if (this.root.takesFirst?.(key) === true) return true
      const abort = new AbortController()
      const schedule = asker.setTimeout ?? defaultSetTimeout
      const hold: ActiveHold<TEntry> = {
        pressed: entry,
        asker,
        seat: asker.seat(),
        abort,
        disarm: schedule(
          () => this.cancelHold(hold, true),
          KEY_HOLD_TIMEOUT_MS,
        ),
      }
      const take = (by = ''): boolean => {
        if (hold.takenBy === undefined) {
          hold.takenBy = hold === this.active ? by : undefined
        } else if (hold.takenBy === '' && by !== '') {
          hold.takenBy = by
        }
        return hold.takenBy === by
      }
      const pass = AsyncResource.bind((ranAction?: () => boolean) => {
        this.settle(hold, true, ranAction)
      })
      const onceLanded = (fn: () => void): void => {
        this.landedQueue.push(fn)
      }
      this.active = hold
      let runPromise: Promise<unknown>
      try {
        runPromise = Promise.resolve(
          run({ signal: abort.signal, pass, take, onceLanded }),
        )
      } catch (err) {
        runPromise = Promise.reject(err)
      }
      void runPromise
        .then(() => {
          // If the promise returned without calling pass(), treat as consumed
          // only if it didn't already settle via pass().
          if (hold === this.active && hold.takenBy === undefined) {
            take('')
          }
        })
        .catch(() => {})
        .then(() => pass())
      return true
    }
    return false
  }

  private cancelHold(
    hold: ActiveHold<TEntry> | undefined,
    allowQueueAsk = true,
  ): void {
    if (hold === undefined) return
    if (hold.takenBy === undefined) {
      hold.abort.abort()
    }
    this.settle(hold, allowQueueAsk)
  }

  private settle(
    hold: ActiveHold<TEntry> | undefined,
    allowQueueAsk: boolean,
    ranAction: () => boolean = () => false,
  ): void {
    if (hold === undefined || hold !== this.active) return
    hold.disarm()
    this.active = undefined
    this.lastSettled = hold
    let dispatchedAny = false
    const dispatchDirect = (entry: TEntry): void => {
      dispatchedAny = true
      this.root.dispatch(entry)
    }
    this.root.replay(hold.pressed, () => {
      const seatChanged =
        hold.seat !== undefined && !this.seats().includes(hold.seat)
      if (seatChanged) {
        this.queue = []
      }
      if (hold.takenBy !== undefined || seatChanged || ranAction()) {
        const notify = new Set(this.askers)
        notify.add(hold.asker)
        for (const a of notify) {
          a.onTaken?.(hold.takenBy)
        }
      } else {
        dispatchDirect(hold.pressed)
      }
    })
    while (this.active === undefined) {
      const next = this.queue.shift()
      if (next === undefined) {
        this.lastSettled = undefined
        for (const fn of this.afterQueue.splice(0)) {
          this.root.replay(hold.pressed, fn)
        }
        for (const fn of this.landedQueue.splice(0)) {
          fn()
        }
        return
      }
      const canAskQueued =
        allowQueueAsk &&
        this.afterQueue.length === 0 &&
        Date.now() - next.arrivedAt < KEY_HOLD_TIMEOUT_MS
      this.root.replay(next, () => {
        if (
          !dispatchedAny &&
          hold.seat !== undefined &&
          this.seats().some(s => s !== hold.seat)
        ) {
          for (const a of this.askers) {
            a.onTaken?.()
          }
        } else if (!(canAskQueued && this.tryAsk(next))) {
          dispatchDirect(next)
        }
      })
    }
  }

  private seats(): string[] {
    const out: string[] = []
    for (const asker of this.askers) {
      const seat = asker.seat()
      if (seat !== undefined) out.push(seat)
    }
    return out
  }
}
