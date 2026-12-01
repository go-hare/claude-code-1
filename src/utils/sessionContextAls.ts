/**
 * Official 2.1.331 single-process multi-host `AsyncLocalStorage` context
 * (`p = new AsyncLocalStorage`, `Xye`, `Ayd` / `setSessionOverridesGetter`,
 * `n()`, `h()`, and `@21221655` safe edge fallback).
 *
 * Acyclic facade: re-exports the pure ALS store from `sessionAlsStore.ts`
 * and `runWithNewHostSession` from `sessionRoot.ts` for 100% export parity.
 */
export {
  acquireSharedBackendMode,
  createSafeAsyncLocalStorage,
  exitSessionContext,
  getActiveSessionFromAls,
  getActiveSubconversationFromAls,
  getSessionAlsStore,
  hasActiveSessionAls,
  isSharedBackend,
  type NewHostSessionOptions,
  type RootSessionAlsContext,
  runWithSession,
  runWithSubconversationContext,
  type SessionAlsContext,
  type SessionAlsStorage,
  sessionContextAls,
  setSharedBackendMode,
  type SubconversationAlsContext,
  type SubconversationStickyBetas,
} from './sessionAlsStore.js'
export { runWithNewHostSession } from './sessionRoot.js'
