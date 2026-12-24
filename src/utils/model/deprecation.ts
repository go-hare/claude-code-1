/**
 * Model deprecation utilities
 *
 * Contains information about deprecated models and their retirement dates.
 */

import { isModelAlias } from './aliases.js'
import { firstPartyNameToCanonical } from './canonicalName.js'
import {
  isLegacyModelRemapEnabled,
  parseUserSpecifiedModel,
} from './parseUserModel.js'
import { type APIProvider, getAPIProvider } from './providers.js'

type DeprecationCopy =
  | { kind: 'none' }
  | { kind: 'remap'; remappedTo: string }
  | { kind: 'retirement'; retirementDate: string; isPast: boolean }

type DeprecatedModelInfo = {
  isDeprecated: true
  modelName: string
  retirementDate: string
  isPast: boolean
  copy: DeprecationCopy
}

type NotDeprecatedInfo = {
  isDeprecated: false
}

type DeprecationInfo = DeprecatedModelInfo | NotDeprecatedInfo

type DeprecationEntry = {
  /** Human-readable model name */
  modelName: string
  /** Retirement dates by provider (null = not deprecated for that provider) */
  retirementDates: Partial<Record<APIProvider, string | null>>
  /** Official 2.1.337 (#218 `uE.remappedTo`): legacy model remapped to a newer model on firstParty. */
  remappedTo?: string
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000

/**
 * Deprecated models and their retirement dates by provider (official 2.1.334 `DE`).
 * Keys are canonical model IDs.
 */
const DEPRECATED_MODELS: Record<string, DeprecationEntry> = {
  'claude-opus-4-1': {
    modelName: 'Claude Opus 4.1',
    remappedTo: 'Claude Opus',
    retirementDates: {
      firstParty: null,
      bedrock: 'January 8, 2027',
      vertex: 'September 14, 2026',
      foundry: 'August 5, 2026',
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-opus-4-0': {
    modelName: 'Claude Opus 4',
    remappedTo: 'Claude Opus',
    retirementDates: {
      firstParty: 'June 15, 2026',
      bedrock: 'May 31, 2026',
      vertex: 'September 14, 2026',
      foundry: 'June 15, 2026',
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-sonnet-4-5': {
    modelName: 'Claude Sonnet 4.5',
    retirementDates: {
      firstParty: 'November 30, 2026',
      bedrock: null,
      vertex: 'November 30, 2026',
      foundry: 'November 30, 2026',
      anthropicAws: 'November 30, 2026',
      anthropicGoogleCloud: 'November 30, 2026',
      mantle: null,
      gateway: null,
    },
  },
  'claude-sonnet-4-0': {
    modelName: 'Claude Sonnet 4',
    retirementDates: {
      firstParty: 'June 15, 2026',
      bedrock: 'October 14, 2026',
      vertex: 'September 14, 2026',
      foundry: 'June 15, 2026',
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-3-opus': {
    modelName: 'Claude 3 Opus',
    retirementDates: {
      firstParty: 'January 5, 2026',
      bedrock: 'January 15, 2026',
      vertex: 'January 5, 2026',
      foundry: 'January 5, 2026',
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-3-7-sonnet': {
    modelName: 'Claude 3.7 Sonnet',
    retirementDates: {
      firstParty: 'February 19, 2026',
      bedrock: 'April 28, 2026',
      vertex: 'May 11, 2026',
      foundry: 'February 19, 2026',
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-3-5-sonnet': {
    modelName: 'Claude 3.5 Sonnet',
    retirementDates: {
      firstParty: 'October 28, 2025',
      bedrock: null,
      vertex: null,
      foundry: null,
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
  'claude-3-5-haiku': {
    modelName: 'Claude 3.5 Haiku',
    retirementDates: {
      firstParty: 'February 19, 2026',
      bedrock: null,
      vertex: null,
      foundry: null,
      anthropicAws: null,
      anthropicGoogleCloud: null,
      mantle: null,
      gateway: null,
    },
  },
}

const LEGACY_REMAPPED_CANONICAL_KEYS = new Set([
  'claude-opus-4-0',
  'claude-opus-4-1',
])

function resolveAliasForDeprecation(modelId: string): string {
  const stripped = modelId
    .replace(/\[1m\]$/i, '')
    .trim()
    .toLowerCase()
  if (isModelAlias(stripped)) {
    return parseUserSpecifiedModel(stripped)
  }
  return modelId
}

function normalizeDeprecationCanonicalKey(modelId: string): string {
  const resolved = resolveAliasForDeprecation(modelId)
  const stripped = resolved
    .replace(/\[1m\]$/i, '')
    .trim()
    .toLowerCase()
  const canonical = firstPartyNameToCanonical(stripped)
  // Match canonical forms like "claude-opus-4" -> "claude-opus-4-0" and
  // "claude-sonnet-4" -> "claude-sonnet-4-0" (Foundry / Bedrock / 1P ids).
  if (canonical === 'claude-opus-4' || canonical === 'opus-4') {
    return 'claude-opus-4-0'
  }
  if (canonical === 'claude-sonnet-4' || canonical === 'sonnet-4') {
    return 'claude-sonnet-4-0'
  }
  if (
    !canonical.startsWith('claude-') &&
    Object.hasOwn(DEPRECATED_MODELS, `claude-${canonical}`)
  ) {
    return `claude-${canonical}`
  }
  return canonical
}

function isRetirementDatePast(retirementDate: string, nowMs: number): boolean {
  const utc = Date.parse(`${retirementDate} UTC`)
  const cutoff =
    Math.abs(nowMs - utc) >= ONE_DAY_MS ? utc : Date.parse(retirementDate)
  return cutoff < nowMs
}

/**
 * Check if a model is deprecated and get its deprecation info (official `Ba`).
 */
export function getDeprecatedModelInfo(
  modelId: string,
  nowMs: number = Date.now(),
  provider: APIProvider = getAPIProvider(),
): DeprecationInfo {
  const key = normalizeDeprecationCanonicalKey(modelId)
  const isRemapped =
    provider === 'firstParty' &&
    isLegacyModelRemapEnabled() &&
    LEGACY_REMAPPED_CANONICAL_KEYS.has(key)
  const direct = Object.hasOwn(DEPRECATED_MODELS, key)
    ? DEPRECATED_MODELS[key]
    : undefined
  if (direct) {
    const retirementDate = direct.retirementDates[provider]
    if (isRemapped && direct.remappedTo) {
      const isPast = retirementDate
        ? isRetirementDatePast(retirementDate, nowMs)
        : false
      return {
        isDeprecated: true,
        modelName: direct.modelName,
        retirementDate: retirementDate ?? '',
        isPast,
        copy: { kind: 'remap', remappedTo: direct.remappedTo },
      }
    }
    if (retirementDate) {
      const isPast = isRetirementDatePast(retirementDate, nowMs)
      return {
        isDeprecated: true,
        modelName: direct.modelName,
        retirementDate,
        isPast,
        copy: { kind: 'retirement', retirementDate, isPast },
      }
    }
    return { isDeprecated: false }
  }

  const lowercaseModelId = resolveAliasForDeprecation(modelId).toLowerCase()
  for (const [entryKey, value] of Object.entries(DEPRECATED_MODELS)) {
    const retirementDate = value.retirementDates[provider]
    if (!lowercaseModelId.includes(entryKey) || !retirementDate) {
      continue
    }
    const isPast = isRetirementDatePast(retirementDate, nowMs)
    return {
      isDeprecated: true,
      modelName: value.modelName,
      retirementDate,
      isPast,
      copy: { kind: 'retirement', retirementDate, isPast },
    }
  }

  return { isDeprecated: false }
}

/**
 * Official 2.1.337 `pU(e)` (#218): true when the model (after resolving
 * aliases) is retired for the current provider or legacy-remapped (`kind === 'remap'`).
 */
export function isModelRetired(
  modelId: string,
  nowMs: number = Date.now(),
  provider: APIProvider = getAPIProvider(),
): boolean {
  const info = getDeprecatedModelInfo(modelId, nowMs, provider)
  if (!info.isDeprecated) return false
  switch (info.copy.kind) {
    case 'remap':
      return true
    case 'retirement':
      return info.copy.isPast
    case 'none':
      return false
  }
}

/**
 * Get a deprecation warning message for a model, or null if not deprecated (official `B1a`).
 */
export function getModelDeprecationWarning(
  modelId: string | null,
  nowMs: number = Date.now(),
  provider: APIProvider = getAPIProvider(),
): string | null {
  if (!modelId) {
    return null
  }

  const info = getDeprecatedModelInfo(modelId, nowMs, provider)
  if (!info.isDeprecated) {
    return null
  }

  const verb = info.isPast ? 'was retired on' : 'will be retired on'
  return `⚠ ${info.modelName} ${verb} ${info.retirementDate}. Consider switching to a newer model.`
}
