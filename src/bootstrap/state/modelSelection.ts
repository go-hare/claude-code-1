import type { ModelSetting } from 'src/utils/model/model.js'
import type { ModelStrings } from 'src/utils/model/modelStrings.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
} from 'src/utils/sessionHost.js'

/**
 * Gets the model override set from the --model CLI flag or after the user
 * updates their configured model.
 */
export function getMainLoopModelOverride(): ModelSetting | undefined {
  return getBootstrapSession().modelSelection.mainLoopModelOverride() as
    | ModelSetting
    | undefined
}

export function getInitialMainLoopModel(): ModelSetting {
  return getBootstrapSession().modelSelection.initialMainLoopModel() as ModelSetting
}

export function setMainLoopModelOverride(
  model: ModelSetting | undefined,
): void {
  const { modelSelection } = getBootstrapSession()
  const latch = modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  if (latch?.carriedEffort !== undefined && model !== latch.fallbackModel) {
    clearCarriedEffortFromLatch('model_change')
  }
  modelSelection.overrideMainLoopModel(model)
  notifyRefusalLatchListeners(modelSelection)
}

export function setInitialMainLoopModel(model: ModelSetting): void {
  getBootstrapSession().modelSelection.replaceInitialMainLoopModel(model)
}

/** Official KVo  - session-resolved org default model. */
export function getResolvedOrgDefault(): string | null | undefined {
  return getBootstrapSession().modelSelection.resolvedOrgDefault() as
    | string
    | null
    | undefined
}

/** Official wgt  - set session-resolved org default model. */
export function setResolvedOrgDefault(model: string | null | undefined): void {
  getBootstrapSession().modelSelection.replaceResolvedOrgDefault(model)
}

/** densable `vxs`  - latched ANTHROPIC_DEFAULT_MODEL (undefined = read live env). */
export function getInitialEnvDefaultModel(): string | null | undefined {
  return getBootstrapSession().modelSelection.initialEnvDefaultModel() as
    | string
    | null
    | undefined
}

/** densable `Txs`  - latch ANTHROPIC_DEFAULT_MODEL at startup resolve. */
export function setInitialEnvDefaultModel(
  model: string | null | undefined,
): void {
  getBootstrapSession().modelSelection.replaceInitialEnvDefaultModel(model)
}

/** Session latch for Fable consent when no org/account consent key exists. */
export function getFableSessionFallbackConsented(): boolean {
  return getBootstrapSession().fableConsentSlots.fableConsentSessionFallback()
}

export function setFableSessionFallbackConsented(value: boolean): void {
  getBootstrapSession().fableConsentSlots.replaceFableConsentSessionFallback(
    value,
  )
}

/** Official Ryn  - mark that a refusal fallback switch occurred. */
export function markRefusalFallbackOccurred(): void {
  getBootstrapSession().modelSelection.markRefusalFallbackOccurred()
}

/** Official F7e  - whether a refusal fallback switch occurred this session. */
export function hasRefusalFallbackOccurred(): boolean {
  return getBootstrapSession().modelSelection.refusalFallbackOccurred()
}

/** Official X8o  - clear refusalFallbackOccurred. */
export function clearRefusalFallbackOccurred(): void {
  getBootstrapSession().modelSelection.forgetRefusalFallbackOccurred()
}

export type RefusalFallbackModelLatch = {
  fallbackModel: string
  previousOverride: ModelSetting | undefined
  previousAppStateModel?: ModelSetting | undefined
  previousModelForSession?: ModelSetting | undefined
  carriedEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
}

const carriedEffortEndBySlot = new WeakMap<object, string>()
const refusalLatchListenersBySlot = new WeakMap<object, Set<() => void>>()

function notifyRefusalLatchListeners(modelSelection: object): void {
  const listeners = refusalLatchListenersBySlot.get(modelSelection)
  if (!listeners) return
  for (const listener of listeners) {
    listener()
  }
}

/**
 * Official 2.1.332 #4: subscribe to changes in the session's refusal-fallback
 * model latch (and override updates) so the persistent footer notice updates
 * immediately when a flagged message switches models or `/model` clears it.
 */
export function subscribeRefusalFallbackLatch(
  listener: () => void,
): () => void {
  const { modelSelection } = getBootstrapSession()
  let listeners = refusalLatchListenersBySlot.get(modelSelection)
  if (!listeners) {
    listeners = new Set()
    refusalLatchListenersBySlot.set(modelSelection, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Official 2.1.332 `Z6e` (#4): returns the active refusal-fallback model switch
 * when the current session model override still matches the latched fallback
 * model (until the user selects a model with `/model`).
 */
export function getActiveRefusalFallbackModel():
  | {
      previousModel: ModelSetting | undefined
      fallbackModel: string
    }
  | undefined {
  const { modelSelection } = getBootstrapSession()
  const latch = modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  const currentOverride = modelSelection.mainLoopModelOverride() as
    | ModelSetting
    | undefined
  if (latch === undefined || currentOverride !== latch.fallbackModel) {
    return undefined
  }
  return {
    previousModel: latch.previousAppStateModel,
    fallbackModel: latch.fallbackModel,
  }
}

function replaceLatchWithCarriedEffortTracking(
  modelSelection: ReturnType<typeof getBootstrapSession>['modelSelection'],
  next: RefusalFallbackModelLatch | undefined,
  endReason = 'superseded',
): void {
  const prev = modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  if (prev?.carriedEffort !== undefined && next?.carriedEffort === undefined) {
    carriedEffortEndBySlot.set(modelSelection, endReason)
  }
  if (next === undefined) {
    modelSelection.unlatchRefusalFallbackModel()
  } else {
    modelSelection.replaceRefusalFallbackModelLatch(next)
  }
  notifyRefusalLatchListeners(modelSelection)
}

/**
 * Official b$t  - set/update the refusal fallback model latch.
 * When already latched to the current override, only update fallbackModel.
 */
export function setRefusalFallbackModelLatch(
  latch: RefusalFallbackModelLatch,
): void {
  const session = getBootstrapSession()
  const cur = session.modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  const override = session.modelSelection.mainLoopModelOverride() as
    | ModelSetting
    | undefined
  if (cur && override === cur.fallbackModel) {
    const next: RefusalFallbackModelLatch = {
      ...cur,
      fallbackModel: latch.fallbackModel,
      ...(latch.carriedEffort !== undefined && {
        carriedEffort: latch.carriedEffort,
      }),
    }
    replaceLatchWithCarriedEffortTracking(session.modelSelection, next)
    return
  }
  replaceLatchWithCarriedEffortTracking(session.modelSelection, latch)
}

/** Official $Be / rke  - clear latch without restoring override. */
export function clearRefusalFallbackModelLatch(reason = 'model_pick'): void {
  replaceLatchWithCarriedEffortTracking(
    getBootstrapSession().modelSelection,
    undefined,
    reason,
  )
}

/** Official Qnr - clear only carriedEffort from the active refusal latch. */
export function clearCarriedEffortFromLatch(reason: string): void {
  const { modelSelection } = getBootstrapSession()
  const cur = modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  if (cur !== undefined) {
    replaceLatchWithCarriedEffortTracking(
      modelSelection,
      { ...cur, carriedEffort: undefined },
      reason,
    )
  }
}

/** Official pfi - consume and clear the recorded carriedEffort end reason. */
export function takeCarriedEffortEnd(): string | undefined {
  const { modelSelection } = getBootstrapSession()
  const reason = carriedEffortEndBySlot.get(modelSelection)
  carriedEffortEndBySlot.delete(modelSelection)
  return reason
}

/** Official Y8o  - read latch. */
export function getRefusalFallbackModelLatch():
  | RefusalFallbackModelLatch
  | undefined {
  return getBootstrapSession().modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
}

/**
 * Official J8o  - if latched, update previousOverride (user changed model
 * while latched).
 */
export function updateRefusalFallbackLatchPreviousOverride(
  previousOverride: ModelSetting | undefined,
): void {
  const session = getBootstrapSession()
  const cur = session.modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  if (!cur) return
  const next = {
    ...cur,
    previousOverride,
  }
  replaceLatchWithCarriedEffortTracking(session.modelSelection, next)
}

export type RefusalFallbackLatchResetResult = {
  appStateModel: ModelSetting | undefined
  forSessionValue: ModelSetting | undefined
  overrideValue: ModelSetting | undefined
  restoredToExplicitOverride: boolean
  fallbackModel: string
}

/**
 * Official JUa densable  - clear latch and restore mainLoopModelOverride when
 * it still equals the latched fallback model. Returns restore payload for
 * AppState rebinding (BMg denser consumer).
 */
export function consumeRefusalFallbackModelLatch():
  | RefusalFallbackLatchResetResult
  | undefined {
  const session = getBootstrapSession()
  const latch = session.modelSelection.refusalFallbackModelLatch() as
    | RefusalFallbackModelLatch
    | undefined
  replaceLatchWithCarriedEffortTracking(
    session.modelSelection,
    undefined,
    'unlatched',
  )
  const current = session.modelSelection.mainLoopModelOverride() as
    | ModelSetting
    | undefined
  if (!latch || current !== latch.fallbackModel) {
    return undefined
  }
  session.modelSelection.overrideMainLoopModel(latch.previousOverride)
  return {
    appStateModel: latch.previousAppStateModel,
    forSessionValue: latch.previousModelForSession,
    overrideValue: latch.previousOverride,
    restoredToExplicitOverride: latch.previousOverride !== undefined,
    fallbackModel: latch.fallbackModel,
  }
}

// You shouldn't use this directly. See src/utils/model/modelStrings.ts::getModelStrings()
export function getModelStrings(): ModelStrings | null {
  return getBootstrapSessionHost().modelStringsCache.modelStrings() as ModelStrings | null
}

// You shouldn't use this directly. See src/utils/model/modelStrings.ts
export function setModelStrings(modelStrings: ModelStrings): void {
  getBootstrapSessionHost().modelStringsCache.replaceModelStrings(modelStrings)
}

// Test utility function to reset model strings for re-initialization.
// Separate from setModelStrings because we only want to accept 'null' in tests.
export function resetModelStringsForTestingOnly() {
  getBootstrapSessionHost().modelStringsCache.invalidate()
}
