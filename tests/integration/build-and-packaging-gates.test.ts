import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extractModuleEdges } from '../../scripts/check-architecture'
import { isBunCompiledVirtualPath } from '../../src/utils/bundledMode'
import { resolveBundledRipgrep } from '../../src/utils/ripgrep'

const REPO_ROOT = resolve(import.meta.dir, '../..')

describe('POSIX & Windows compiled binary detection (P0-5)', () => {
  test('detects /$bunfs/ virtual paths on macOS and Linux --compile binaries', () => {
    expect(isBunCompiledVirtualPath('/$bunfs/root/claude')).toBe(true)
    expect(isBunCompiledVirtualPath('file:///$bunfs/root/claude')).toBe(true)
    expect(isBunCompiledVirtualPath('/tmp/nested/$bunfs/root/cli.js')).toBe(
      true,
    )
    expect(isBunCompiledVirtualPath('B:/~BUN/root/claude.exe')).toBe(true)
    expect(isBunCompiledVirtualPath('/Users/dev/project/dist/cli.js')).toBe(
      false,
    )
  })

  test('resolveBundledRipgrep never dispatches stock Bun binary as rg unless embedded rg exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rg-bundled-gate-'))
    try {
      const fakeClaude = join(dir, 'claude-bin')
      writeFileSync(
        fakeClaude,
        '#!/bin/sh\necho "2.7.311 (Claude Code)"\nexit 0\n',
      )
      chmodSync(fakeClaude, 0o755)

      const fakeVendorRg = join(dir, 'rg')
      writeFileSync(fakeVendorRg, '#!/bin/sh\necho "ripgrep 15.0.1"\n')
      chmodSync(fakeVendorRg, 0o755)

      const prevEnv = process.env.CLAUDE_CODE_EMBEDDED_RG
      delete process.env.CLAUDE_CODE_EMBEDDED_RG
      try {
        const resolved = resolveBundledRipgrep(
          [fakeVendorRg],
          'darwin',
          fakeClaude,
        )
        expect(resolved.mode).toBe('builtin')
        expect(resolved.command).toBe(fakeVendorRg)
        expect(resolved.argv0).toBeUndefined()

        const embeddedExecutable = join(dir, 'claude-sea')
        writeFileSync(
          embeddedExecutable,
          '#!/bin/sh\necho "ripgrep 14.1.1"\nexit 0\n',
        )
        chmodSync(embeddedExecutable, 0o755)
        const embeddedResolved = resolveBundledRipgrep(
          [fakeVendorRg],
          'linux',
          embeddedExecutable,
        )
        expect(embeddedResolved.mode).toBe('embedded')
        expect(embeddedResolved.command).toBe(embeddedExecutable)
        expect(embeddedResolved.argv0).toBe('rg')

        process.env.CLAUDE_CODE_EMBEDDED_RG = '1'
        const forcedEmbedded = resolveBundledRipgrep(
          [fakeVendorRg],
          'darwin',
          fakeClaude,
        )
        expect(forcedEmbedded.mode).toBe('embedded')
        expect(forcedEmbedded.argv0).toBe('rg')
      } finally {
        if (prevEnv === undefined) delete process.env.CLAUDE_CODE_EMBEDDED_RG
        else process.env.CLAUDE_CODE_EMBEDDED_RG = prevEnv
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Architecture gate createRequire tracking (P2-5)', () => {
  test('extractModuleEdges tracks createRequire aliases, namespace imports, and inline calls', () => {
    const sample = `
      import { createRequire as makeReq } from 'node:module'
      import * as nodeMod from 'module'
      const req1 = makeReq(import.meta.url)
      const req2 = nodeMod.createRequire(import.meta.url)
      const { createRequire: cjsCreate } = require('node:module')
      const req3 = cjsCreate(__filename)
      req1('src/cli/secret.js')
      req2.resolve('../upward/target.js')
      req3('@go-hare/claude-code/sdk')
      require('module').createRequire(import.meta.url)('src/screens/REPL.js')
    `
    const edges = extractModuleEdges('/repo/packages/foo/index.ts', sample)
    expect(edges.dynamicSpecs).toContain('src/cli/secret.js')
    expect(edges.dynamicSpecs).toContain('../upward/target.js')
    expect(edges.dynamicSpecs).toContain('@go-hare/claude-code/sdk')
    expect(edges.dynamicSpecs).toContain('src/screens/REPL.js')
  })
})

describe('NPM packaging & platform manifests (P0-3, P0-4, P1-29)', () => {
  test('root package.json points bin.claude to executable cli-wrapper.cjs and bin/claude.exe has shebang', () => {
    const rootPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { bin: Record<string, string> }
    expect(rootPkg.bin.claude).toBe('cli-wrapper.cjs')

    const wrapperPath = join(REPO_ROOT, 'cli-wrapper.cjs')
    expect(existsSync(wrapperPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(wrapperPath).mode & 0o111).toBeGreaterThan(0)
    }
    const stubContent = readFileSync(
      join(REPO_ROOT, 'bin', 'claude.exe'),
      'utf8',
    )
    expect(stubContent.startsWith('#!/bin/sh\n')).toBe(true)
  })

  test('all 8 @go-hare/claude-code-* platform manifests ship functionHooksWorker.js, vendor/, and workflow/', () => {
    const platforms = [
      'darwin-arm64',
      'darwin-x64',
      'linux-x64',
      'linux-arm64',
      'linux-x64-musl',
      'linux-arm64-musl',
      'win32-x64',
      'win32-arm64',
    ]
    for (const plat of platforms) {
      const pkgJsonPath = join(
        REPO_ROOT,
        'packages',
        '@go-hare',
        `claude-code-${plat}`,
        'package.json',
      )
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        files: string[]
      }
      expect(pkg.files).toContain('functionHooksWorker.js')
      expect(pkg.files).toContain('vendor/')
      expect(pkg.files).toContain('workflow/')
    }

    const publishSrc = readFileSync(
      join(REPO_ROOT, 'scripts', 'publish.ts'),
      'utf8',
    )
    for (const dir of [
      'arm64-darwin',
      'x64-darwin',
      'x64-linux',
      'arm64-linux',
      'x64-win32',
      'arm64-win32',
    ]) {
      expect(publishSrc).toContain(`ripgrepDir: '${dir}'`)
      expect(publishSrc).toContain(`audioCaptureDir: '${dir}'`)
    }
    expect(publishSrc).toContain("'dependencies'")
    expect(publishSrc).toContain("'lint-staged'")
    expect(publishSrc).toContain("delete optionalDeps['doubaoime-asr']")
  })
})
