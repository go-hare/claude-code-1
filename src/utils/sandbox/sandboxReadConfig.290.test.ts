import { describe, expect, test } from 'bun:test'
import {
  SandboxManager as BaseSandboxManager,
  type SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getAllowedSettingSources,
  setAllowedSettingSources,
} from '../../bootstrap/state.js'
import { getPlatform } from '../platform.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { getFsReadConfig } from './adapter/configConversion.js'
import { clearFsReadConfigMemoForTests } from './adapter/hostState.js'

describe('#88 & #90 sandbox-adapter getFsReadConfig Linux/WSL glob & memoization', () => {
  test('sandbox-adapter.ts contains fsReadConfigMemo, Linux/WSL glob short-circuit, and try/catch fallback', () => {
    const adapterDir = join(import.meta.dir, 'adapter')
    const src = [
      readFileSync(join(import.meta.dir, 'sandbox-adapter.ts'), 'utf8'),
      ...readdirSync(adapterDir)
        .filter(f => f.endsWith('.ts'))
        .sort()
        .map(f => readFileSync(join(adapterDir, f), 'utf8')),
    ].join('\n')
    expect(src).toContain('fsReadConfigMemo')
    expect(src).toContain("platform === 'linux' || platform === 'wsl'")
    expect(src).toContain('hasGlobCharacters(stripTrailingGlob(p))')
    expect(src).toContain('buildRawFsReadConfig')
    expect(src).toContain(
      '[sandbox] getFsReadConfig threw; falling back to raw deny lists',
    )
  })

  test('short-circuits Linux/WSL glob denyRead rules without calling BaseSandboxManager.getFsReadConfig and memoizes per config', () => {
    const origGetConfig = BaseSandboxManager.getConfig
    const origGetFsReadConfig = BaseSandboxManager.getFsReadConfig
    const hadPlatformCache = getPlatform.cache.has(undefined)
    const origPlatformCache = getPlatform.cache.get(undefined)
    const origConfigDir = process.env.CLAUDE_CONFIG_DIR
    const origSources = [...getAllowedSettingSources()]
    const cleanConfigDir = mkdtempSync(join(tmpdir(), 'sbx-read-cfg-'))

    try {
      process.env.CLAUDE_CONFIG_DIR = cleanConfigDir
      setAllowedSettingSources(['userSettings'])
      resetSettingsCache()
      clearFsReadConfigMemoForTests()

      const globCfg: SandboxRuntimeConfig = {
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: {
          denyRead: ['**/.env', '/etc/secrets/**'],
          allowRead: ['/workspace/public/**'],
          allowWrite: ['.'],
          denyWrite: [],
        },
      }
      let baseCalls = 0
      BaseSandboxManager.getConfig = () => globCfg
      BaseSandboxManager.getFsReadConfig = () => {
        baseCalls += 1
        throw new Error(
          'BaseSandboxManager.getFsReadConfig must not run on Linux/WSL glob short-circuit',
        )
      }

      // Linux short-circuit + memoization
      getPlatform.cache.set(undefined, 'linux')
      const linuxFirst = getFsReadConfig()
      expect(baseCalls).toBe(0)
      expect(linuxFirst).toEqual({
        denyOnly: ['**/.env', '/etc/secrets'],
        allowWithinDeny: ['/workspace/public'],
      })
      const linuxSecond = getFsReadConfig()
      expect(linuxSecond).toBe(linuxFirst)
      expect(baseCalls).toBe(0)

      // WSL short-circuit after memo reset
      clearFsReadConfigMemoForTests()
      getPlatform.cache.set(undefined, 'wsl')
      const wslResult = getFsReadConfig()
      expect(baseCalls).toBe(0)
      expect(wslResult).toEqual({
        denyOnly: ['**/.env', '/etc/secrets'],
        allowWithinDeny: ['/workspace/public'],
      })

      // Non-glob config on Linux calls BaseSandboxManager.getFsReadConfig and falls back cleanly on throw
      clearFsReadConfigMemoForTests()
      getPlatform.cache.set(undefined, 'linux')
      const literalCfg: SandboxRuntimeConfig = {
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: {
          denyRead: ['/etc/secrets/**'],
          allowRead: ['/workspace/public/**'],
          allowWrite: ['.'],
          denyWrite: [],
        },
      }
      BaseSandboxManager.getConfig = () => literalCfg
      const fallbackResult = getFsReadConfig()
      expect(baseCalls).toBe(1)
      expect(fallbackResult).toEqual({
        denyOnly: ['/etc/secrets'],
        allowWithinDeny: ['/workspace/public'],
      })
    } finally {
      BaseSandboxManager.getConfig = origGetConfig
      BaseSandboxManager.getFsReadConfig = origGetFsReadConfig
      if (hadPlatformCache && origPlatformCache !== undefined) {
        getPlatform.cache.set(undefined, origPlatformCache)
      } else {
        getPlatform.cache.delete(undefined)
      }
      clearFsReadConfigMemoForTests()
      if (origConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = origConfigDir
      }
      setAllowedSettingSources(origSources)
      resetSettingsCache()
      rmSync(cleanConfigDir, { recursive: true, force: true })
    }
  })
})
