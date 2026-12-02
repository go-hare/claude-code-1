import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'
import { createHash } from 'crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  _resetPolicyLimitsForTesting,
  clearPolicyLimitsCache,
  getPolicyDenyKind,
  isPolicyAllowed,
  isRemotePolicyAllowed,
  loadPolicyLimits,
  refreshPolicyLimits,
} from '../index.js'
import { PolicyLimitsResponseSchema } from '../types.js'
import {
  isPolicyEnforcedOrHintedByRefusedCache,
  isPolicyLimitsAllowed,
  leftoverBuildHipaaStamp,
  leftoverHashPrincipalDescriptor,
  leftoverPolicyLimitsDp,
  leftoverPolicyLimitsDs,
  leftoverPolicyLimitsHost,
  leftoverPolicyLimitsPrincipal,
  leftoverPolicyLimitsRh,
  leftoverTaintsInclude,
  POLICY_LIMITS_CACHE_TTL_MS,
  recordPolicyLimitsSettledWithoutVerdict,
  REQUIRE_TRUSTED_DEVICES,
  verifyDiskPolicyCache,
} from '../../../utils/policyLimitsCore.js'

const savedEnv = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK,
  CLAUDE_CODE_USE_VERTEX: process.env.CLAUDE_CODE_USE_VERTEX,
  CLAUDE_CODE_USE_FOUNDRY: process.env.CLAUDE_CODE_USE_FOUNDRY,
  CLAUDE_CODE_USE_OPENAI: process.env.CLAUDE_CODE_USE_OPENAI,
  CLAUDE_CODE_USE_GEMINI: process.env.CLAUDE_CODE_USE_GEMINI,
  CLAUDE_CODE_USE_GROK: process.env.CLAUDE_CODE_USE_GROK,
  ANTHROPIC_UNIX_SOCKET: process.env.ANTHROPIC_UNIX_SOCKET,
}

const tempDirs: string[] = []
const spies: Array<{ mockRestore: () => void }> = []
let prevMacro: unknown

function makeTempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-limits-sec-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  prevMacro = (globalThis as Record<string, unknown>).MACRO
  ;(globalThis as Record<string, unknown>).MACRO ??= { VERSION: '2.1.331-test' }
  const dir = makeTempConfigDir()
  process.env.CLAUDE_CONFIG_DIR = dir
  process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-test-account-alpha-1234567890'
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.CLAUDE_CODE_USE_BEDROCK
  delete process.env.CLAUDE_CODE_USE_VERTEX
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  delete process.env.CLAUDE_CODE_USE_OPENAI
  delete process.env.CLAUDE_CODE_USE_GEMINI
  delete process.env.CLAUDE_CODE_USE_GROK
  delete process.env.ANTHROPIC_UNIX_SOCKET
  _resetPolicyLimitsForTesting()
})

afterEach(() => {
  while (spies.length > 0) {
    spies.pop()?.mockRestore()
  }
  _resetPolicyLimitsForTesting()
  if (prevMacro === undefined) {
    delete (globalThis as Record<string, unknown>).MACRO
  } else {
    ;(globalThis as Record<string, unknown>).MACRO = prevMacro
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('E-C1: compliance_taints/core_skills wiring and HTTP 404 fail-closed', () => {
  test('PolicyLimitsResponseSchema parses compliance_taints and core_skills', () => {
    const parsed = PolicyLimitsResponseSchema().parse({
      restrictions: { allow_web_fetch: { allowed: false } },
      compliance_taints: ['hipaa', 'zdr'],
      core_skills: [{ name: 'core-1' }],
    })
    expect(parsed.compliance_taints).toEqual(['hipaa', 'zdr'])
    expect(parsed.core_skills).toEqual([{ name: 'core-1' }])
  })

  test('loadPolicyLimits wires compliance_taints & core_skills, persists stamp, hydrates from verified disk cache, and clears on refresh', async () => {
    const getSpy = spyOn(axios, 'get').mockResolvedValueOnce({
      status: 200,
      data: {
        restrictions: {
          allow_memory_sync: { allowed: true },
        },
        compliance_taints: ['hipaa'],
        core_skills: ['hipaa-safe-skill'],
      },
    } as never)
    spies.push(getSpy)

    await loadPolicyLimits()

    expect(leftoverTaintsInclude('hipaa')).toBe(true)
    expect(leftoverPolicyLimitsHost().complianceTaints).toEqual(['hipaa'])
    expect(leftoverPolicyLimitsHost().verdict?.coreSkills()).toEqual([
      'hipaa-safe-skill',
    ])
    // HIPAA hardBlockUnder overrides explicit restrictions.allow_memory_sync.allowed === true
    expect(isPolicyAllowed('allow_memory_sync')).toBe(false)
    expect(isPolicyAllowed('allow_workflows')).toBe(false)

    // Verify disk cache & HIPAA stamp were persisted
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    const stampPath = `${cachePath}.stamp.json`
    expect(existsSync(cachePath)).toBe(true)
    expect(existsSync(stampPath)).toBe(true)
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as {
      v: number
      identity: string
      sha: string
      hipaa_seen: string[]
    }
    const principal = leftoverPolicyLimitsPrincipal()
    expect(principal).not.toBeNull()
    const expectedIdentity = leftoverHashPrincipalDescriptor(
      principal!.descriptor,
    )
    expect(stamp.v).toBe(1)
    expect(stamp.identity).toBe(expectedIdentity)
    expect(stamp.hipaa_seen).toContain(expectedIdentity)

    // Reset in-memory state and verify verified disk hydration restores compliance_taints & core_skills
    _resetPolicyLimitsForTesting()
    expect(leftoverPolicyLimitsHost().sessionCache).toBeNull()
    expect(leftoverPolicyLimitsHost().complianceTaints).toEqual([])

    expect(isPolicyAllowed('allow_memory_sync')).toBe(false)
    expect(leftoverTaintsInclude('hipaa')).toBe(true)
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(true)
    expect(leftoverPolicyLimitsHost().verdict?.coreSkills()).toEqual([
      'hipaa-safe-skill',
    ])

    // Switch account & refresh -> clears previous HIPAA compliance_taints
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-test-account-beta-9876543210'
    getSpy.mockResolvedValueOnce({
      status: 200,
      data: {
        restrictions: {},
        compliance_taints: [],
      },
    } as never)
    await refreshPolicyLimits()
    expect(leftoverTaintsInclude('hipaa')).toBe(false)
    expect(leftoverPolicyLimitsHost().complianceTaints).toEqual([])
    expect(isPolicyAllowed('allow_memory_sync')).toBe(true)
  })

  test('HTTP 404 fails closed without setting sessionCache={}, preserves onCacheMiss deny/hold, and surfaces route_missing', async () => {
    spies.push(
      spyOn(axios, 'get').mockResolvedValue({
        status: 404,
        data: { error: 'Not Found' },
      } as never),
    )

    await loadPolicyLimits()

    const host = leftoverPolicyLimitsHost()
    expect(host.sessionCache).toBeNull()
    expect(host.sessionAttributed).toBe(false)
    expect(host.lastFetchOutcome?.success).toBe(false)
    expect(host.lastFetchOutcome?.httpStatus).toBe(404)

    // onCacheMiss: 'deny' policies MUST fail closed
    expect(isPolicyAllowed('allow_remote_control')).toBe(false)
    expect(isPolicyAllowed('allow_product_feedback')).toBe(false)
    expect(isPolicyAllowed('allow_cobalt_plinth')).toBe(false)
    expect(isPolicyAllowed('allow_plugin_directory_search')).toBe(false)
    expect(isRemotePolicyAllowed('allow_remote_control')).toBe(false)
    expect(getPolicyDenyKind('allow_remote_control')).toBe('cache_miss')

    // onCacheMiss: 'hold' policies MUST also fail closed on 404
    expect(isPolicyAllowed('allow_projects_tool')).toBe(false)
    expect(isPolicyAllowed('allow_team_onboarding')).toBe(false)
    expect(isPolicyAllowed('allow_repo_visibility_probe')).toBe(false)

    // route_missing diagnostic is reachable and produces 404 proxy guidance
    expect(leftoverPolicyLimitsRh('allow_remote_control')).toBe('route_missing')
    const reason = leftoverPolicyLimitsDp(
      'allow_remote_control',
      'Remote Control',
      'is',
    )
    expect(reason).toContain('404')
    expect(reason).toContain('/api/claude_code/policy_limits')
  })

  test('HTTP 404 with pre-existing HIPAA disk cache preserves file and latches HIPAA hints fail-closed', async () => {
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    writeFileSync(
      cachePath,
      JSON.stringify({
        restrictions: { allow_web_fetch: { allowed: false } },
        compliance_taints: ['hipaa'],
      }),
    )

    spies.push(
      spyOn(axios, 'get').mockResolvedValue({
        status: 404,
        data: { error: 'Not Found' },
      } as never),
    )

    await loadPolicyLimits()

    expect(existsSync(cachePath)).toBe(true)
    expect(leftoverPolicyLimitsHost().sessionCache).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)
    expect(leftoverTaintsInclude('hipaa')).toBe(true)
    expect(isPolicyAllowed('allow_web_fetch')).toBe(false)
    expect(isPolicyAllowed('allow_remote_control')).toBe(false)
    expect(isPolicyAllowed('allow_projects_tool')).toBe(false)
    const reason = leftoverPolicyLimitsDp(
      'allow_remote_control',
      'Remote Control',
      'is',
    )
    expect(reason).toContain('404')
  })
})

describe('E-H3: policyLimitsCore principal hashing, onFailOpenVerdict, stale hint & disk verification', () => {
  test('H3-1: settledWithoutVerdictFor uses SHA-256 principal hash consistently across leftoverSettledWithoutVerdict and leftoverVwe', () => {
    const host = leftoverPolicyLimitsHost()
    host.sessionCache = null
    host.hipaaEvidenceLoaded = true
    host.hipaaEvidence = { seen: [], incomplete: false, ruledOut: [] }

    const principal = leftoverPolicyLimitsPrincipal()
    expect(principal).not.toBeNull()
    const hashed = leftoverHashPrincipalDescriptor(principal!.descriptor)

    // Raw descriptor must NOT match after alignment
    host.settledWithoutVerdictFor = principal!.descriptor
    expect(
      isPolicyLimitsAllowed('allow_projects_tool', { eligible: true }),
    ).toBe(false)
    expect(host.verdict?.autoDefaultVerdictState()).toBe('pending')

    // Recording via canonical helper stores SHA-256 hash, so both helpers agree
    recordPolicyLimitsSettledWithoutVerdict()
    expect(host.settledWithoutVerdictFor).toBe(hashed)
    expect(
      isPolicyLimitsAllowed('allow_projects_tool', { eligible: true }),
    ).toBe(true)
    expect(host.verdict?.autoDefaultVerdictState()).toBe('unobtainable')
  })

  test('H3-2: isPolicyLimitsAllowed enforces onFailOpenVerdict: deny when failOpenVerdict is true even with non-null sessionCache', () => {
    const host = leftoverPolicyLimitsHost()
    host.sessionCache = {}
    host.sessionAttributed = true
    host.failOpenVerdict = true

    expect(
      isPolicyLimitsAllowed('allow_plugin_directory_search', {
        eligible: true,
      }),
    ).toBe(false)
    expect(
      isPolicyLimitsAllowed('allow_connector_suggest', {
        eligible: true,
      }),
    ).toBe(false)
    expect(leftoverPolicyLimitsRh('allow_plugin_directory_search')).toBe(
      'cache_miss',
    )

    // With failOpenVerdict = false (authoritative verdict), both are allowed
    host.failOpenVerdict = false
    expect(
      isPolicyLimitsAllowed('allow_plugin_directory_search', {
        eligible: true,
      }),
    ).toBe(true)
    expect(
      isPolicyLimitsAllowed('allow_connector_suggest', {
        eligible: true,
      }),
    ).toBe(true)
  })

  test('H3-3: stale hintedEnforcedKeys cannot override explicit server denial or attributed sessionCache', () => {
    const host = leftoverPolicyLimitsHost()
    host.hintedEnforcedKeys = [REQUIRE_TRUSTED_DEVICES]
    host.sessionAttributed = true

    // Explicit server denial { allowed: false }
    host.sessionCache = { [REQUIRE_TRUSTED_DEVICES]: { allowed: false } }
    expect(
      isPolicyEnforcedOrHintedByRefusedCache(REQUIRE_TRUSTED_DEVICES, {
        eligible: true,
      }),
    ).toBe(false)

    // Attributed empty server response {}
    host.sessionCache = {}
    expect(
      isPolicyEnforcedOrHintedByRefusedCache(REQUIRE_TRUSTED_DEVICES, {
        eligible: true,
      }),
    ).toBe(false)

    // Unattributed / null cache still honors refused-cache hint
    host.sessionCache = null
    host.sessionAttributed = false
    expect(
      isPolicyEnforcedOrHintedByRefusedCache(REQUIRE_TRUSTED_DEVICES, {
        eligible: true,
      }),
    ).toBe(true)
  })

  test('H3-4: disk cache adoption verifies principal digest, body sha, and TTL, and never sets sessionAttributed=true on unverified cache', () => {
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    const stampPath = `${cachePath}.stamp.json`

    // 1. Unstamped disk cache -> NOT adopted, sessionAttributed stays false, HIPAA hint latched
    const body = JSON.stringify({
      restrictions: { allow_web_fetch: { allowed: false } },
      compliance_taints: ['hipaa'],
    })
    writeFileSync(cachePath, body)
    expect(verifyDiskPolicyCache(body, cachePath)).toEqual({
      verified: false,
      reason: 'stamp_absent',
    })
    expect(leftoverPolicyLimitsDs()).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionCache).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)
    expect(leftoverTaintsInclude('hipaa')).toBe(true)

    // 2. Wrong-principal stamp -> refused (principal_mismatch)
    _resetPolicyLimitsForTesting()
    const bodySha = createHash('sha256').update(body, 'utf8').digest('hex')
    const otherStamp = leftoverBuildHipaaStamp({
      principal: { kind: 'key', descriptor: 'key:other-account' },
      bodySha,
      confirmedAt: Date.now(),
      bodyTaints: [],
      previous: { seen: [], incomplete: false, ruledOut: [] },
    })
    writeFileSync(stampPath, JSON.stringify(otherStamp))
    expect(verifyDiskPolicyCache(body, cachePath)).toEqual({
      verified: false,
      reason: 'principal_mismatch',
    })
    expect(leftoverPolicyLimitsDs()).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)

    // 3. Expired stamp (> TTL) -> refused (expired)
    _resetPolicyLimitsForTesting()
    const currentPrincipal = leftoverPolicyLimitsPrincipal()!
    const expiredStamp = leftoverBuildHipaaStamp({
      principal: currentPrincipal,
      bodySha,
      confirmedAt: Date.now() - POLICY_LIMITS_CACHE_TTL_MS - 60_000,
      bodyTaints: ['hipaa'],
      previous: { seen: [], incomplete: false, ruledOut: [] },
    })
    writeFileSync(stampPath, JSON.stringify(expiredStamp))
    expect(verifyDiskPolicyCache(body, cachePath)).toEqual({
      verified: false,
      reason: 'expired',
    })
    expect(leftoverPolicyLimitsDs()).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)

    // 4. Tampered body -> refused (sha_mismatch)
    _resetPolicyLimitsForTesting()
    const validStamp = leftoverBuildHipaaStamp({
      principal: currentPrincipal,
      bodySha,
      confirmedAt: Date.now(),
      bodyTaints: ['hipaa'],
      previous: { seen: [], incomplete: false, ruledOut: [] },
    })
    writeFileSync(stampPath, JSON.stringify(validStamp))
    const tamperedBody = JSON.stringify({ restrictions: {} })
    writeFileSync(cachePath, tamperedBody)
    expect(verifyDiskPolicyCache(tamperedBody, cachePath)).toEqual({
      verified: false,
      reason: 'sha_mismatch',
    })
    expect(leftoverPolicyLimitsDs()).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)

    // 5. Valid stamp + matching body + matching principal + within TTL -> adopted & attributed
    _resetPolicyLimitsForTesting()
    writeFileSync(cachePath, body)
    writeFileSync(stampPath, JSON.stringify(validStamp))
    expect(verifyDiskPolicyCache(body, cachePath).verified).toBe(true)
    const adopted = leftoverPolicyLimitsDs()
    expect(adopted).toEqual({ allow_web_fetch: { allowed: false } })
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(true)
    expect(leftoverPolicyLimitsHost().complianceTaints).toEqual(['hipaa'])
  })

  test('clearPolicyLimitsCache resets complianceTaints and unlinks disk cache', async () => {
    const host = leftoverPolicyLimitsHost()
    host.complianceTaints = ['hipaa', 'zdr']
    host.sessionCache = { allow_web_fetch: { allowed: false } }
    host.sessionAttributed = true
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    writeFileSync(cachePath, JSON.stringify({ restrictions: {} }))

    await clearPolicyLimitsCache()

    expect(leftoverPolicyLimitsHost().complianceTaints).toEqual([])
    expect(leftoverPolicyLimitsHost().sessionCache).toBeNull()
    expect(leftoverPolicyLimitsHost().sessionAttributed).toBe(false)
    expect(existsSync(cachePath)).toBe(false)
  })

  test('R5-H6: clean non-HIPAA account with no disk HIPAA stamp allows onCacheMiss=hold features after transient network error instead of falsely denying before loading disk stamp', () => {
    // Fresh session after a transient network error settles without verdict:
    // no cache on disk, no HIPAA stamp on disk, hipaaEvidenceLoaded starts false
    _resetPolicyLimitsForTesting()
    recordPolicyLimitsSettledWithoutVerdict()
    expect(leftoverPolicyLimitsHost().hipaaEvidenceLoaded).toBe(false)

    // Clean non-HIPAA account must load the absent disk stamp (setting hipaaEvidenceLoaded=true)
    // and hold open `allow_projects_tool` / `allow_team_onboarding` / `allow_repo_visibility_probe`
    expect(isPolicyAllowed('allow_projects_tool')).toBe(true)
    expect(leftoverPolicyLimitsHost().hipaaEvidenceLoaded).toBe(true)
    expect(isPolicyAllowed('allow_team_onboarding')).toBe(true)
    expect(isPolicyAllowed('allow_repo_visibility_probe')).toBe(true)

    // Conversely, if a HIPAA stamp IS present on disk for this principal, hold-open features MUST deny!
    _resetPolicyLimitsForTesting()
    recordPolicyLimitsSettledWithoutVerdict()
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    const stampPath = `${cachePath}.stamp.json`
    const currentPrincipal = leftoverPolicyLimitsPrincipal()!
    const hipaaStamp = leftoverBuildHipaaStamp({
      principal: currentPrincipal,
      bodySha: createHash('sha256').update('{}', 'utf8').digest('hex'),
      confirmedAt: Date.now(),
      bodyTaints: ['hipaa'],
      previous: { seen: [], incomplete: false, ruledOut: [] },
    })
    writeFileSync(stampPath, JSON.stringify(hipaaStamp))
    expect(isPolicyAllowed('allow_projects_tool')).toBe(false)
  })

  test('R5-M3: fetchPolicyLimits auth-error catch returns httpStatus and hedged 401 does not abort in-flight hedge attempt', async () => {
    const { _fetchPolicyLimitsForTesting, _fetchWithRetryForTesting } =
      await import('../index.js')
    const axios401 = Object.assign(new Error('Unauthorized'), {
      isAxiosError: true,
      response: { status: 401, data: {} },
    })

    // 1. Direct fetchPolicyLimits auth catch carries httpStatus: 401
    const spy1 = spyOn(axios, 'get').mockRejectedValueOnce(axios401)
    try {
      const res = await _fetchPolicyLimitsForTesting()
      expect(res.success).toBe(false)
      if (!res.success) {
        expect(res.skipRetry).toBe(true)
        expect(res.httpStatus).toBe(401)
      }
    } finally {
      spy1.mockRestore()
    }

    // 2. End-to-end hedge: attempt 1 fails with 401 AFTER hedge attempt 2 is in flight;
    //    because httpStatus === 401, attempt 2 is NOT aborted and its 200 wins!
    let callNum = 0
    const spy2 = spyOn(axios, 'get').mockImplementation((() => {
      callNum++
      if (callNum === 1) {
        return new Promise((_, reject) =>
          setTimeout(() => reject(axios401), 25),
        )
      }
      return new Promise(resolve =>
        setTimeout(
          () =>
            resolve({
              status: 200,
              data: {
                restrictions: { allow_projects_tool: { allowed: true } },
              },
            }),
          45,
        ),
      )
    }) as never)
    try {
      const hedgedRes = await _fetchWithRetryForTesting(undefined, {
        hedge: true,
        hedgeDelayMs: 10,
      })
      expect(callNum).toBe(2)
      expect(hedgedRes.success).toBe(true)
    } finally {
      spy2.mockRestore()
    }
  })

  test('R5-M4: isPolicyEnforcedOrHintedByRefusedCache adopts verified disk policy cache before loadPolicyLimits runs', () => {
    _resetPolicyLimitsForTesting()
    const cachePath = join(process.env.CLAUDE_CONFIG_DIR!, 'policy-limits.json')
    const stampPath = `${cachePath}.stamp.json`
    const body = JSON.stringify({
      restrictions: {
        [REQUIRE_TRUSTED_DEVICES]: { allowed: true },
      },
    })
    const bodySha = createHash('sha256').update(body, 'utf8').digest('hex')
    const currentPrincipal = leftoverPolicyLimitsPrincipal()!
    const validStamp = leftoverBuildHipaaStamp({
      principal: currentPrincipal,
      bodySha,
      confirmedAt: Date.now(),
      bodyTaints: [],
      previous: { seen: [], incomplete: false, ruledOut: [] },
    })
    writeFileSync(cachePath, body)
    writeFileSync(stampPath, JSON.stringify(validStamp))

    // sessionCache starts null before loadPolicyLimits()
    expect(leftoverPolicyLimitsHost().sessionCache).toBeNull()
    expect(
      isPolicyEnforcedOrHintedByRefusedCache(REQUIRE_TRUSTED_DEVICES),
    ).toBe(true)
    expect(leftoverPolicyLimitsHost().sessionCache).toEqual({
      [REQUIRE_TRUSTED_DEVICES]: { allowed: true },
    })
  })
})
