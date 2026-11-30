import {
  exitScopedCwd,
  getCwdOverride,
  hasScopedCwd,
  runWithCwd,
} from '../utils/cwd.js'
import {
  exitSessionContext,
  getActiveSessionFromAls,
  getActiveSubconversationFromAls,
  runWithSession,
  runWithSubconversationContext,
  type Session,
  type SubconversationAlsContext,
} from '../utils/sessionRoot.js'
import type { CapturedCwdScope } from './types.js'

function runWithCapturedCwdScope<T>(
  cwdScope: CapturedCwdScope | undefined,
  fn: () => T,
): T {
  if (cwdScope === undefined) {
    return fn()
  }
  if (cwdScope.kind === 'exit') {
    return hasScopedCwd() ? exitScopedCwd(fn) : fn()
  }
  return runWithCwd(cwdScope.cwd, () => {
    const syncFromAls = (): void => {
      const updated = getCwdOverride()
      if (updated !== undefined) {
        cwdScope.cwd = updated
      }
    }
    try {
      const result = fn()
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        'then' in result &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        return Promise.resolve(result).finally(syncFromAls) as unknown as T
      }
      syncFromAls()
      return result
    } catch (err) {
      syncFromAls()
      throw err
    }
  })
}

export function runInCapturedSessionContext<T>(
  session: Session | undefined,
  subconversation: SubconversationAlsContext | undefined,
  cwdScope: CapturedCwdScope | undefined,
  fn: () => T,
): T {
  const runBody = (): T => runWithCapturedCwdScope(cwdScope, fn)
  if (session === undefined) {
    if (subconversation === undefined) {
      return runBody()
    }
    if (
      getActiveSessionFromAls() === undefined &&
      getActiveSubconversationFromAls() === subconversation
    ) {
      return runBody()
    }
    return exitSessionContext(() =>
      runWithSubconversationContext(subconversation, runBody),
    )
  }
  if (
    getActiveSessionFromAls() === session &&
    getActiveSubconversationFromAls() === subconversation
  ) {
    return runBody()
  }
  return runWithSession(session, () =>
    subconversation !== undefined
      ? runWithSubconversationContext(subconversation, runBody)
      : runBody(),
  )
}

/**
 * Bind an `AsyncGenerator` to a captured `Session` / `SubconversationAlsContext`
 * / `cwdAls` scope so every `.next()`, `.return()`, `.throw()`, and
 * `[Symbol.asyncDispose]()` resumption runs inside the engine's ALS stores —
 * even when an external caller iterates `for await (const msg of engine.submitMessage(...))`
 * outside `runWithSession(...)` or inside another tenant's `runWithCwd(...)`
 * (fixing the JS/V8/JSC caller-ALS generator resumption trap).
 */
export function bindGeneratorToSessionContext<
  T,
  TReturn = void,
  TNext = unknown,
>(
  createGen: () => AsyncGenerator<T, TReturn, TNext>,
  session: Session | undefined,
  subconversation?: SubconversationAlsContext,
  cwdScope?: CapturedCwdScope,
): AsyncGenerator<T, TReturn, TNext> {
  if (
    session === undefined &&
    subconversation === undefined &&
    cwdScope === undefined
  ) {
    return createGen()
  }
  const inner = runInCapturedSessionContext(
    session,
    subconversation,
    cwdScope,
    createGen,
  )
  const bound: AsyncGenerator<T, TReturn, TNext> = {
    next(...args: [] | [TNext]) {
      return runInCapturedSessionContext(
        session,
        subconversation,
        cwdScope,
        () => inner.next(...args),
      )
    },
    return(value: TReturn | PromiseLike<TReturn>) {
      return runInCapturedSessionContext(
        session,
        subconversation,
        cwdScope,
        () => inner.return(value),
      )
    },
    throw(e: unknown) {
      return runInCapturedSessionContext(
        session,
        subconversation,
        cwdScope,
        () => inner.throw(e),
      )
    },
    [Symbol.asyncIterator]() {
      return bound
    },
    async [Symbol.asyncDispose]() {
      await runInCapturedSessionContext(
        session,
        subconversation,
        cwdScope,
        () => inner.return(undefined as TReturn),
      )
    },
  }
  return bound
}

export function captureInitialBoundContext(configSession?: Session): {
  boundSession: Session | undefined
  boundSubconversation: SubconversationAlsContext | undefined
  boundCwd: CapturedCwdScope | undefined
} {
  const boundSession = configSession ?? getActiveSessionFromAls()
  const boundSubconversation =
    configSession !== undefined ? undefined : getActiveSubconversationFromAls()
  const inheritedScopedCwd =
    configSession !== undefined && getActiveSessionFromAls() !== configSession
      ? undefined
      : getCwdOverride()
  const boundCwd: CapturedCwdScope | undefined =
    inheritedScopedCwd !== undefined
      ? { kind: 'scoped', cwd: inheritedScopedCwd }
      : boundSession !== undefined
        ? { kind: 'exit' }
        : undefined
  return { boundSession, boundSubconversation, boundCwd }
}

export function resolveTurnAlsScope(bound: {
  boundSession: Session | undefined
  boundSubconversation: SubconversationAlsContext | undefined
  boundCwd: CapturedCwdScope | undefined
}): {
  session: Session | undefined
  subconversation: SubconversationAlsContext | undefined
  cwdScope: CapturedCwdScope | undefined
  alsScope: {
    runInScope: <T>(fn: () => T) => T
    bindGenerator: <T, TReturn = void, TNext = unknown>(
      createGen: () => AsyncGenerator<T, TReturn, TNext>,
    ) => AsyncGenerator<T, TReturn, TNext>
  }
} {
  const session = bound.boundSession ?? getActiveSessionFromAls()
  const subconversation =
    bound.boundSession !== undefined
      ? bound.boundSubconversation
      : (bound.boundSubconversation ?? getActiveSubconversationFromAls())
  const activeScopedCwd = getCwdOverride()
  const cwdScope: CapturedCwdScope | undefined =
    bound.boundCwd ??
    (activeScopedCwd !== undefined
      ? { kind: 'scoped', cwd: activeScopedCwd }
      : session !== undefined
        ? { kind: 'exit' }
        : undefined)
  const alsScope = {
    runInScope: <T>(fn: () => T): T =>
      runInCapturedSessionContext(session, subconversation, cwdScope, fn),
    bindGenerator: <T, TReturn = void, TNext = unknown>(
      createGen: () => AsyncGenerator<T, TReturn, TNext>,
    ): AsyncGenerator<T, TReturn, TNext> =>
      bindGeneratorToSessionContext(
        createGen,
        session,
        subconversation,
        cwdScope,
      ),
  }
  return { session, subconversation, cwdScope, alsScope }
}
