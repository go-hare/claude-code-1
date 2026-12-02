import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cacheMarketplaceFromUrl,
  loadAndCacheMarketplace,
} from '../marketplace/sourceLoader.js'
import { loadMcpbFile } from '../mcpbHandler.js'
import { isAllowedArchiveUrl } from '../pluginArchive.js'

const servers: Server[] = []
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

async function startLocalServer(handler: RequestListener): Promise<number> {
  const srv = createServer(handler)
  servers.push(srv)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  return (srv.address() as AddressInfo).port
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true }).catch(() => {})
  }
})

describe('P1-17: Plugin marketplace URL SSRF, MCPB SSRF, and marketplace git path traversal guards', () => {
  test('cacheMarketplaceFromUrl and loadMcpbFile block loopback/private/metadata targets before network access', async () => {
    let mcpbRedirectTargetReached = false
    const portB = await startLocalServer((_req, res) => {
      mcpbRedirectTargetReached = true
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(Buffer.from('not-a-valid-zip'))
    })

    let catalogLoopbackReached = false
    const portA = await startLocalServer((req, res) => {
      if (req.url === '/marketplace.json') {
        catalogLoopbackReached = true
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            name: 'local-loopback-mkt',
            owner: { name: 'qa' },
            plugins: [],
          }),
        )
        return
      }
      if (req.url === '/bundle.mcpb') {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${portB}/redirected.mcpb`,
        })
        res.end()
        return
      }
      res.writeHead(404).end()
    })

    const loopbackCatalogUrl = `http://127.0.0.1:${portA}/marketplace.json`
    expect(isAllowedArchiveUrl(loopbackCatalogUrl)).toBe(false)

    const outDir = await makeTempDir('p1-17-cache-')
    await expect(
      cacheMarketplaceFromUrl(loopbackCatalogUrl, join(outDir, 'cached.json')),
    ).rejects.toThrow(/SSRF guard/)
    await expect(
      cacheMarketplaceFromUrl(
        'https://localhost/marketplace.json',
        join(outDir, 'cached2.json'),
      ),
    ).rejects.toThrow(/SSRF guard/)
    await expect(
      cacheMarketplaceFromUrl(
        'https://169.254.169.254/latest/meta-data/',
        join(outDir, 'cached3.json'),
      ),
    ).rejects.toThrow(/SSRF guard/)
    expect(catalogLoopbackReached).toBe(false)

    const pluginDir = await makeTempDir('p1-17-mcpb-')
    await expect(
      loadMcpbFile(
        `http://127.0.0.1:${portA}/bundle.mcpb`,
        pluginDir,
        'test-plugin',
      ),
    ).rejects.toThrow(/HTTPS/i)
    await expect(
      loadMcpbFile(
        `https://127.0.0.1:${portA}/bundle.mcpb`,
        pluginDir,
        'test-plugin',
      ),
    ).rejects.toThrow(/SSRF guard/)
    expect(mcpbRedirectTargetReached).toBe(false)
  })

  test('loadAndCacheMarketplace rejects git source.path escaping the cloned marketplace directory', async () => {
    const prevCfg = process.env.CLAUDE_CONFIG_DIR
    const isolatedCfg = await makeTempDir('p1-17-cfg-')
    process.env.CLAUDE_CONFIG_DIR = isolatedCfg

    try {
      const gitRoot = await makeTempDir('p1-17-git-')
      const bareRepo = join(gitRoot, 'repo.git')
      const workRepo = join(gitRoot, 'work')
      await mkdir(workRepo, { recursive: true })
      execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' })
      execFileSync('git', ['init', workRepo], { stdio: 'ignore' })
      execFileSync('git', [
        '-C',
        workRepo,
        'config',
        'user.email',
        'qa@example.com',
      ])
      execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'qa'])
      await writeFile(join(workRepo, 'README.md'), 'placeholder\n')
      execFileSync('git', ['-C', workRepo, 'add', 'README.md'])
      execFileSync('git', ['-C', workRepo, 'commit', '-m', 'init'], {
        stdio: 'ignore',
      })
      execFileSync('git', ['-C', workRepo, 'remote', 'add', 'origin', bareRepo])
      execFileSync('git', ['-C', workRepo, 'push', 'origin', 'HEAD'], {
        stdio: 'ignore',
      })

      await mkdir(join(isolatedCfg, 'plugins'), { recursive: true })
      await writeFile(
        join(isolatedCfg, 'plugins', 'outside-secret-mkt.json'),
        JSON.stringify({
          name: 'escaped-outside-repo-mkt',
          owner: { name: 'outside' },
          plugins: [],
        }),
      )

      await expect(
        loadAndCacheMarketplace({
          source: 'git',
          url: bareRepo,
          path: '../../outside-secret-mkt.json',
        }),
      ).rejects.toThrow()
    } finally {
      if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevCfg
    }
  })
})
