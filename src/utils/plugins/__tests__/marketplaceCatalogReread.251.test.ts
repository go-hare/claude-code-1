/**
 * densable 2.1.251 #27 — qFe delays `_gr`. Be is
 * `Pe!==void 0&&$Y(ke,Pe)===null`. `$Y`/`fke`/`zS` live on
 * reservedMarketplaceLoadRefusal.
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MARKETPLACE_CATALOG_REREAD_DELAYS_MS,
  rereadMarketplaceCatalogIfNull,
} from '../marketplaceCatalogReread.js'

describe('densable 2.1.251 #27 marketplace catalog re-read', () => {
  test('retries 30, 70, 150 while the catalog stays null and a registry entry exists', async () => {
    const sleeps: number[] = []
    const logs: string[] = []
    let reads = 0
    const catalog = await rereadMarketplaceCatalogIfNull({
      name: 'plugins',
      catalog: null,
      registryEntry: { source: { source: 'github', repo: 'acme/tools' } },
      read: async () => {
        reads += 1
        return reads < 3 ? null : { plugins: ['skill'] }
      },
      sleepMs: async ms => {
        sleeps.push(ms)
      },
      log: message => {
        logs.push(message)
      },
    })
    expect(sleeps).toEqual([...MARKETPLACE_CATALOG_REREAD_DELAYS_MS])
    expect(catalog).toEqual({ plugins: ['skill'] })
    expect(logs).toEqual([
      'Marketplace plugins: catalog readable again after a re-read (another process was refreshing it)',
    ])
  })

  test('does not re-read a catalog that is already present', async () => {
    let reads = 0
    const catalog = await rereadMarketplaceCatalogIfNull({
      name: 'plugins',
      catalog: { ok: true },
      registryEntry: { source: { source: 'github', repo: 'acme/tools' } },
      read: async () => {
        reads += 1
        return null
      },
      sleepMs: async () => {},
    })
    expect(catalog).toEqual({ ok: true })
    expect(reads).toBe(0)
  })

  test('does not re-read when $Y refuses the registry entry', async () => {
    let reads = 0
    const catalog = await rereadMarketplaceCatalogIfNull({
      name: 'claude-plugins-official',
      catalog: null,
      registryEntry: { source: null, installLocation: '/tmp/m' },
      read: async () => {
        reads += 1
        return { ok: true }
      },
      sleepMs: async () => {},
    })
    expect(catalog).toBeNull()
    expect(reads).toBe(0)
  })

  test('does not re-read when there is no registry entry', async () => {
    let reads = 0
    const catalog = await rereadMarketplaceCatalogIfNull({
      name: 'plugins',
      catalog: null,
      registryEntry: undefined,
      read: async () => {
        reads += 1
        return { ok: true }
      },
      sleepMs: async () => {},
    })
    expect(catalog).toBeNull()
    expect(reads).toBe(0)
  })

  test('skill-catalog preload calls the re-read; command paths do not', () => {
    const loaderDir = join(import.meta.dir, '../loader')
    const marketplacePlugins = readFileSync(
      join(loaderDir, 'marketplacePlugins.ts'),
      'utf8',
    )
    expect(marketplacePlugins).toContain('rereadMarketplaceCatalogIfNull')
    expect(marketplacePlugins).toContain('registryEntry')
    const allLoaderFiles = readdirSync(loaderDir)
      .filter(file => file.endsWith('.ts'))
      .sort()
      .map(file => readFileSync(join(loaderDir, file), 'utf8'))
      .join('\n')
    expect(allLoaderFiles).not.toContain('hasRegistryEntry')
    expect(allLoaderFiles).not.toContain('reservedMarketplaceLoadRefusal')
    const paths = readFileSync(
      join(import.meta.dir, '../pluginCommandPaths.ts'),
      'utf8',
    )
    expect(paths).not.toContain('rereadMarketplaceCatalogIfNull')
  })
})
