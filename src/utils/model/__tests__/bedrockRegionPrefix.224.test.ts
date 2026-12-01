/**
 * densable 2.1.224 #4 — ANTHROPIC_BEDROCK_REGION_PREFIX
 * SEA: Qcr / Upt / warn gold strings
 */
import { describe, expect, test } from 'bun:test'
import { getModelStrings as getModelStringsState } from 'src/bootstrap/state.js'
import {
  applyBedrockRegionPrefix,
  deriveBedrockRegionPrefixFromAwsRegion,
  formatBedrockRegionPrefixMismatchWarn,
  formatBedrockRegionPrefixNoDiscoveryWarn,
  getBedrockInferenceProfiles,
  resolveBedrockRegionPrefix,
} from '../bedrock.js'
import {
  ensureModelStringsInitialized,
  getProviderBoundRouteSnapshot,
  PROVIDER_BOUND_ROUTE_ENV_KEYS,
  resetProviderBoundCaches,
  resetProviderBoundCachesIfMoved,
} from '../modelStrings.js'

describe('densable 2.1.224 #4 deriveBedrockRegionPrefixFromAwsRegion (Upt)', () => {
  test('us-gov-* → us-gov', () => {
    expect(deriveBedrockRegionPrefixFromAwsRegion('us-gov-west-1')).toBe(
      'us-gov',
    )
  })
  test('us-* → us', () => {
    expect(deriveBedrockRegionPrefixFromAwsRegion('us-east-1')).toBe('us')
  })
  test('eu-* → eu', () => {
    expect(deriveBedrockRegionPrefixFromAwsRegion('eu-central-1')).toBe('eu')
  })
  test('ap-* → apac', () => {
    expect(deriveBedrockRegionPrefixFromAwsRegion('ap-northeast-1')).toBe(
      'apac',
    )
  })
  test('other → global', () => {
    expect(deriveBedrockRegionPrefixFromAwsRegion('sa-east-1')).toBe('global')
    expect(deriveBedrockRegionPrefixFromAwsRegion('')).toBe('global')
    expect(deriveBedrockRegionPrefixFromAwsRegion(undefined)).toBe('global')
  })
})

describe('densable 2.1.224 #4 resolveBedrockRegionPrefix (Qcr)', () => {
  test('env overrides AWS_REGION-derived prefix', () => {
    expect(
      resolveBedrockRegionPrefix('us-east-1', {
        ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
      }),
    ).toBe('eu')
    expect(
      resolveBedrockRegionPrefix('eu-west-1', {
        ANTHROPIC_BEDROCK_REGION_PREFIX: 'global',
      }),
    ).toBe('global')
  })

  test('us-gov AWS region always us-gov (env cannot override residency)', () => {
    expect(
      resolveBedrockRegionPrefix('us-gov-east-1', {
        ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
      }),
    ).toBe('us-gov')
  })

  test('unset env → Upt(AWS_REGION)', () => {
    expect(resolveBedrockRegionPrefix('ap-southeast-1', {})).toBe('apac')
    expect(resolveBedrockRegionPrefix('us-west-2', {})).toBe('us')
  })

  test('unknown env value falls through to Upt', () => {
    expect(
      resolveBedrockRegionPrefix('us-east-1', {
        ANTHROPIC_BEDROCK_REGION_PREFIX: 'not-a-prefix',
      }),
    ).toBe('us')
  })
})

describe('densable 2.1.224 #4 apply + warn gold', () => {
  test('applyBedrockRegionPrefix rewrites us→eu', () => {
    expect(
      applyBedrockRegionPrefix(
        'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
        'eu',
      ),
    ).toBe('eu.anthropic.claude-sonnet-4-5-20250929-v1:0')
  })

  test('no-discovery warn gold', () => {
    const msg = formatBedrockRegionPrefixNoDiscoveryWarn('eu', 'us')
    expect(msg).toContain('ANTHROPIC_BEDROCK_REGION_PREFIX=eu')
    expect(msg).toContain('without an availability check')
    expect(msg).toContain('eu.*')
    expect(msg).toContain('us.*.')
  })

  test('mismatch warn gold', () => {
    const msg = formatBedrockRegionPrefixMismatchWarn('eu', [
      'claude-sonnet-4-5',
    ])
    expect(msg).toContain('ANTHROPIC_BEDROCK_REGION_PREFIX=eu')
    expect(msg).toContain('1 model(s) resolved to a different prefix')
    expect(msg).toContain('claude-sonnet-4-5')
    expect(msg).toContain('not a residency guarantee')
  })
})

describe('[M4] PROVIDER_BOUND_ROUTE_ENV_KEYS & mid-flight Bedrock route-change retry', () => {
  test('ANTHROPIC_BEDROCK_REGION_PREFIX is tracked and invalidates provider-bound route caches', () => {
    expect(PROVIDER_BOUND_ROUTE_ENV_KEYS).toContain(
      'ANTHROPIC_BEDROCK_REGION_PREFIX',
    )
    const before = getProviderBoundRouteSnapshot({
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: 'us-east-1',
      ANTHROPIC_BEDROCK_REGION_PREFIX: 'us',
    })
    const moved = resetProviderBoundCachesIfMoved(before, {
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: 'us-east-1',
      ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
    })
    expect(moved).toBe(true)
  })

  test('ensureModelStringsInitialized retries once when Bedrock route changes mid-flight instead of leaving state null', async () => {
    const prevUseBedrock = process.env.CLAUDE_CODE_USE_BEDROCK
    const prevAwsRegion = process.env.AWS_REGION
    const prevPrefix = process.env.ANTHROPIC_BEDROCK_REGION_PREFIX
    const prevHostManaged = process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST

    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    process.env.AWS_REGION = 'us-east-1'
    process.env.ANTHROPIC_BEDROCK_REGION_PREFIX = 'us'
    delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
    resetProviderBoundCaches()
    getBedrockInferenceProfiles.cache.clear()

    let resolveFirstFetch!: (profiles: string[]) => void
    const firstFetch = new Promise<string[]>(resolve => {
      resolveFirstFetch = resolve
    })
    getBedrockInferenceProfiles.cache.set(undefined, firstFetch)

    try {
      const initPromise = ensureModelStringsInitialized()

      // Route changes mid-flight while the first Bedrock discovery is in flight
      process.env.ANTHROPIC_BEDROCK_REGION_PREFIX = 'eu'
      getBedrockInferenceProfiles.cache.set(
        undefined,
        Promise.resolve([
          'eu.anthropic.claude-sonnet-4-6',
          'us.anthropic.claude-sonnet-4-6',
        ]),
      )
      resolveFirstFetch(['us.anthropic.claude-sonnet-4-6'])

      await initPromise
      const state = getModelStringsState()
      expect(state).not.toBeNull()
      expect(state?.sonnet46).toBe('eu.anthropic.claude-sonnet-4-6')
    } finally {
      if (prevUseBedrock === undefined) {
        delete process.env.CLAUDE_CODE_USE_BEDROCK
      } else {
        process.env.CLAUDE_CODE_USE_BEDROCK = prevUseBedrock
      }
      if (prevAwsRegion === undefined) {
        delete process.env.AWS_REGION
      } else {
        process.env.AWS_REGION = prevAwsRegion
      }
      if (prevPrefix === undefined) {
        delete process.env.ANTHROPIC_BEDROCK_REGION_PREFIX
      } else {
        process.env.ANTHROPIC_BEDROCK_REGION_PREFIX = prevPrefix
      }
      if (prevHostManaged === undefined) {
        delete process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
      } else {
        process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = prevHostManaged
      }
      getBedrockInferenceProfiles.cache.clear()
      resetProviderBoundCaches()
    }
  })
})
