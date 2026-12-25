import React, { createContext, useContext, useEffect, useState } from 'react';
import { FRAME_INTERVAL_MS } from '../core/constants.js';
import { InkHostSlot } from '../core/instances.js';
import { useTerminalFocus } from '../hooks/use-terminal-focus.js';

export type Clock = {
  subscribeKeepAlive: (onChange: () => void) => () => void;
  subscribeFollower: (onChange: () => void) => () => void;
  now: () => number;
  setTickInterval: (ms: number) => void;
  setTimeout: (callback: () => void, ms: number) => () => void;
  /** Official #315: ensure the clock interval resumes cleanly after pause/scroll/edits. */
  resume?: () => void;
  isRunning?: () => boolean;
  /** Per-clock scroll activity channel so separate Ink instances stay isolated. */
  notifyScrollActivity?: () => void;
  subscribeScrollActivity?: (listener: () => void) => () => void;
};

const scrollActivityHostSlot = new InkHostSlot<Set<() => void>>(() => new Set());

/**
 * Official #315: notify paused viewport animations (e.g. fullscreen spinners
 * and elapsed timers) when ScrollBox scrolls or layout reflows so timers
 * scrolled away and back resume immediately.
 */
export function notifyScrollActivity(clock?: Clock | null): void {
  if (clock?.notifyScrollActivity) {
    clock.notifyScrollActivity();
    return;
  }
  const listeners = scrollActivityHostSlot.peek();
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeScrollActivity(listener: () => void, clock?: Clock | null): () => void {
  if (clock?.subscribeScrollActivity) {
    return clock.subscribeScrollActivity(listener);
  }
  const listeners = scrollActivityHostSlot.of();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** densable `Lo` — floor for `KTt` when alt-screen full-repaint is on. */
const ALT_SCREEN_MIN_ANIM_MS = 480;

/**
 * densable `KTt` then `Math.ceil(KTt(o)/Vh)*Vh`.
 * Gold: `a.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT?Math.max(o,Lo):o`.
 */
export function snapClockIntervalMs(intervalMs: number): number {
  const stepped = process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT
    ? Math.max(intervalMs, ALT_SCREEN_MIN_ANIM_MS)
    : intervalMs;
  return Math.ceil(stepped / FRAME_INTERVAL_MS) * FRAME_INTERVAL_MS;
}

export function createClock(tickIntervalMs: number): Clock {
  const subscribers = new Map<() => void, boolean>();
  const scrollListeners = new Set<() => void>();
  let keepAliveCount = 0;
  let interval: ReturnType<typeof setInterval> | null = null;
  let activeTickIntervalMs = tickIntervalMs;
  let currentTickIntervalMs = tickIntervalMs;
  // densable `l` — stamped at construction (`performance.now()`).
  const origin = performance.now();
  // densable `i` — last tick snapshot while the interval is live.
  let tickTime = 0;

  function tick(): void {
    tickTime = performance.now() - origin;
    for (const onChange of subscribers.keys()) {
      onChange();
    }
  }

  // 2.1.326 #242: O(1) keepAlive tracking & avoid restarting an unchanged interval
  // so idle sessions have zero active timers and active sessions avoid timer churn.
  function updateInterval(): void {
    if (keepAliveCount > 0) {
      if (interval !== null && activeTickIntervalMs === currentTickIntervalMs) {
        return;
      }
      if (interval !== null) {
        clearInterval(interval);
      } else {
        tickTime = performance.now() - origin;
      }
      activeTickIntervalMs = currentTickIntervalMs;
      interval = setInterval(tick, currentTickIntervalMs);
      interval.unref?.();
    } else if (interval !== null) {
      clearInterval(interval);
      interval = null;
    }
  }

  // densable `f` — gold Clock inner helper (not a public bind).
  function f(onChange: () => void, keepAlive: boolean): () => void {
    const prev = subscribers.get(onChange);
    if (prev !== undefined) {
      if (prev) keepAliveCount--;
    }
    subscribers.set(onChange, keepAlive);
    if (keepAlive) keepAliveCount++;
    updateInterval();
    return () => {
      const wasKeepAlive = subscribers.get(onChange);
      if (wasKeepAlive !== undefined) {
        if (wasKeepAlive) keepAliveCount--;
        subscribers.delete(onChange);
        updateInterval();
      }
    };
  }

  return {
    subscribeKeepAlive(onChange) {
      return f(onChange, true);
    },
    subscribeFollower(onChange) {
      return f(onChange, false);
    },
    now() {
      if (interval !== null) return tickTime;
      return performance.now() - origin;
    },
    setTickInterval(ms) {
      if (ms === currentTickIntervalMs) return;
      currentTickIntervalMs = ms;
      updateInterval();
    },
    setTimeout(callback, ms) {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    resume() {
      tickTime = performance.now() - origin;
      updateInterval();
      if (keepAliveCount > 0) {
        tick();
      }
    },
    isRunning() {
      return interval !== null;
    },
    notifyScrollActivity() {
      for (const listener of scrollListeners) {
        listener();
      }
    },
    subscribeScrollActivity(listener: () => void) {
      scrollListeners.add(listener);
      return () => {
        scrollListeners.delete(listener);
      };
    },
  };
}

export const ClockContext = createContext<Clock | null>(null);

/** densable `rn` — REPL `lr=rn()` is the Xj clock. */
export function useClock(): Clock {
  const clock = useContext(ClockContext);
  if (!clock) {
    throw new Error('useClock must be used within a ClockProvider');
  }
  return clock;
}

const BLURRED_TICK_INTERVAL_MS = FRAME_INTERVAL_MS * 2;

// Own component so App.tsx doesn't re-render when the clock is created.
// The clock value is stable (created once via useState), so the provider
// never causes consumer re-renders on its own.
export function ClockProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const [clock] = useState(() => createClock(FRAME_INTERVAL_MS));
  const focused = useTerminalFocus();

  useEffect(() => {
    clock.setTickInterval(focused ? FRAME_INTERVAL_MS : BLURRED_TICK_INTERVAL_MS);
  }, [clock, focused]);

  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>;
}
