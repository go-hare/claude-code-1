import { useCallback, useContext, useRef, useSyncExternalStore } from 'react'
import {
  ClockContext,
  snapClockIntervalMs,
  subscribeScrollActivity,
} from '../components/ClockContext.js'
import TerminalFocusContext from '../components/TerminalFocusContext.js'
import type { DOMElement } from '../core/dom.js'
import { useTerminalViewport } from './use-terminal-viewport.js'

/** densable `eLe`. */
const noopSubscribe = (): (() => void) => () => {}

/**
 * densable `Ji` — keepAlive clock + viewport pause.
 * Official #315: recompute visibility when previously paused (e.g. after file
 * edits or scrolling back into view) and subscribe to scroll-activity wakeups
 * while off-screen so fullscreen spinners and elapsed timers never stay frozen.
 *
 * Gold: `Pt(v?r.subscribeKeepAlive:eLe, ()=>v?S.current=Math.max(S.current,Math.floor(r.now()/h)*h):S.current)`.
 */
export function useAnimationFrame(
  intervalMs: number | null = 16,
): [ref: (element: DOMElement | null) => void, time: number] {
  const clock = useContext(ClockContext)
  const [viewportRef, { isVisible }, recompute] = useTerminalViewport()
  const { terminalFocusState } = useContext(TerminalFocusContext)
  const prevFocusRef = useRef(terminalFocusState)
  let visible = isVisible
  if (prevFocusRef.current !== terminalFocusState || !visible) {
    prevFocusRef.current = terminalFocusState
    visible = recompute()
  }
  const active = !!clock && visible && intervalMs !== null
  const snapped = intervalMs === null ? null : snapClockIntervalMs(intervalMs)
  const lastRef = useRef(0)
  const pausedForViewport = !!clock && intervalMs !== null && !visible

  const subscribeViewportResume = useCallback(
    (onStoreChange: () => void) => {
      const handleResume = () => {
        if (recompute()) {
          clock?.resume?.()
          // Advance lastRef BEFORE notifying useSyncExternalStore so the
          // stale-closure getSnapshot() observes Object.is(prev, next) === false
          // and triggers a real re-render to flip `active` back to true.
          const step = Math.max(1, snapped ?? 1)
          const nowBucket =
            clock && snapped !== null
              ? Math.floor(clock.now() / snapped) * snapped
              : lastRef.current + step
          lastRef.current =
            nowBucket > lastRef.current ? nowBucket : lastRef.current + step
          onStoreChange()
        }
      }
      const unsubClock = subscribeScrollActivity(handleResume, clock)
      const unsubHost = clock?.subscribeScrollActivity
        ? subscribeScrollActivity(handleResume)
        : undefined
      return () => {
        unsubClock()
        unsubHost?.()
      }
    },
    [clock, recompute, snapped],
  )

  const subscribe =
    active && clock
      ? clock.subscribeKeepAlive
      : pausedForViewport
        ? subscribeViewportResume
        : noopSubscribe

  const time = useSyncExternalStore(subscribe, () => {
    if (active && clock && snapped !== null) {
      lastRef.current = Math.max(
        lastRef.current,
        Math.floor(clock.now() / snapped) * snapped,
      )
    }
    return lastRef.current
  })
  return [viewportRef, time]
}
