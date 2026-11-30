import { describe, expect, test } from 'bun:test'
import { readMainSourceTree } from '../../cli/__tests__/readMainSourceTree.js'
import { readAuthSubmodule } from './readAuthSourceTree.js'

describe('rereadManagedSettingsIfNeeded callers (#371)', () => {
  test('auth.ts calls rereadManagedSettingsIfNeeded in validateForceLoginOrg', () => {
    const authSrc = readAuthSubmodule('orgValidation.ts')
    expect(authSrc).toContain('rereadManagedSettingsIfNeeded')
    const fnIdx = authSrc.indexOf('export async function validateForceLoginOrg')
    expect(fnIdx).toBeGreaterThan(-1)
    const slice = authSrc.slice(fnIdx, fnIdx + 600)
    expect(slice).toContain('await rereadManagedSettingsIfNeeded()')
  })

  test('main.tsx calls rereadManagedSettingsIfNeeded after migrations and before initializeToolPermissionContext', () => {
    const mainSrc = readMainSourceTree()
    const matches = mainSrc.match(/await rereadManagedSettingsIfNeeded\(\)/g)
    expect(matches).not.toBeNull()
    expect(matches!.length).toBeGreaterThanOrEqual(2)
  })
})
