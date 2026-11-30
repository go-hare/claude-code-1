import type * as React from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { clearRefusalFallbackModelLatch } from '../../../bootstrap/state.js'
import type { useSetAppState } from '../../../state/AppState.js'
import type { GlobalConfig } from '../../../utils/config.js'
import { isBilledAsExtraUsage } from '../../../utils/extraUsage.js'
import {
  applyFastModeOnModelSwitch,
  clearFastModeCooldown,
  isFastModeEnabled,
  resolveFastModeAfterModelSwitch,
} from '../../../utils/fastMode.js'
import {
  isOpus1mMergeEnabled,
  modelDisplayString,
} from '../../../utils/model/model.js'
import { saveSessionModel } from '../../../utils/sessionStorage.js'
import type { SettingsJson } from '../../../utils/settings/types.js'
import type { ConfigSettingChange } from './types.js'

export function createPanelConfigChangeHandlers(params: {
  mainLoopModel: string | null
  globalConfig: GlobalConfig
  setGlobalConfig: (next: GlobalConfig) => void
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>
  setAppState: ReturnType<typeof useSetAppState>
  setChanges: React.Dispatch<React.SetStateAction<{ [key: string]: unknown }>>
  F: (patch: SettingsJson) => { error: Error | null }
  B: <K extends keyof SettingsJson>(
    key: K,
    value: SettingsJson[K],
  ) => { error: Error | null }
}): {
  onChangeMainModelConfig: (
    value: string | null,
    persistAsDefault?: boolean,
  ) => ConfigSettingChange | undefined
  onChangeVerbose: (value: boolean) => ConfigSettingChange | undefined
} {
  const {
    mainLoopModel,
    globalConfig,
    setGlobalConfig,
    setSettingsData,
    setAppState,
    setChanges,
    F,
    B,
  } = params

  function onChangeMainModelConfig(
    value: string | null,
    persistAsDefault = false,
  ): ConfigSettingChange | undefined {
    const previousModel = mainLoopModel
    clearRefusalFallbackModelLatch('model_pick')
    logEvent('tengu_config_model_changed', {
      from_model:
        previousModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      to_model:
        value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    let persistError: Error | null = null
    if (persistAsDefault) {
      const res = F({ model: value ?? undefined })
      persistError = res.error
      if (!persistError) {
        setSettingsData(prev => ({ ...prev, model: value ?? undefined }))
      }
    }
    saveSessionModel(value)
    // densable 2.1.218 #31 — Rft/uU/dU on `/config model=` path
    if (isFastModeEnabled()) {
      clearFastModeCooldown()
    }
    let fastSuffix = ''
    setAppState(prev => {
      const prevFast = !!prev.fastMode
      const nextFast = resolveFastModeAfterModelSwitch(value, prev.fastMode)
      const billed = isBilledAsExtraUsage(
        value,
        nextFast,
        isOpus1mMergeEnabled(),
      )
      const { nextFastMode, suffix } = applyFastModeOnModelSwitch(
        value,
        prev.fastMode,
        {
          billedAsExtraUsage: billed,
        },
      )
      fastSuffix = suffix
      return {
        ...prev,
        mainLoopModel: value,
        mainLoopModelForSession: null,
        ...(nextFastMode !== prevFast ? { fastMode: nextFastMode } : null),
      }
    })
    setChanges(prev => {
      const valStr = modelDisplayString(value) + fastSuffix
      if ('model' in prev) {
        const { model, ...rest } = prev
        return { ...rest, model: valStr }
      }
      return { ...prev, model: valStr }
    })
    if (persistError) {
      return {
        error: persistError,
        ...(fastSuffix ? { messageSuffix: fastSuffix } : {}),
      }
    }
    return fastSuffix ? { messageSuffix: fastSuffix } : undefined
  }

  function onChangeVerbose(value: boolean): ConfigSettingChange | undefined {
    const res = B('verbose', value)
    if (res.error) return { error: res.error }
    setSettingsData(prev => ({ ...prev, verbose: value }))
    setGlobalConfig({ ...globalConfig, verbose: value })

    // Update the app state for immediate UI feedback
    setAppState(prev => ({
      ...prev,
      verbose: value,
    }))
    setChanges(prev => {
      if ('verbose' in prev) {
        const { verbose, ...rest } = prev
        return rest
      }
      return { ...prev, verbose: value }
    })
    return undefined
  }

  return { onChangeMainModelConfig, onChangeVerbose }
}
