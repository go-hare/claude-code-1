import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import * as http from 'http'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
import vm from 'vm'
import {
  getDisklessProvider,
  registerDisklessProvider,
} from '../../disklessGuards.js'
import { createSessionHost, runWithSession } from '../../sessionHost.js'
import { createRootSession } from '../../sessionRoot.js'
import {
  handleHostOp,
  isEnvVarReadableByPlugin,
} from '../functionHooks/hostOp.js'
import { runFunctionHookChain } from '../functionHooks/hookChain.js'
import { pluginEngine } from '../functionHooks/pluginEngine.js'
import {
  fetchHttp,
  runAudioPlay,
  runProcess,
} from '../functionHooks/processAndIo.js'
import { fhState, writePluginStoreFile } from '../functionHooks/state.js'
import {
  loadFunctionHooksInProcess,
  loadFunctionHooksModules,
  loadRegisterNamespace,
  resolveFunctionHooksWorkerUrl,
  scanFunctionHookSource,
  setLoadedFunctionHooksModules,
  stopFunctionHooksWorker,
} from '../functionHooks/workerAndLoader.js'
import {
  createSurfaceVmContext,
  loadScannedSurfaceModules,
  rewriteClientModuleLiterals,
  scanClientModulePaths,
} from '../functionHooksClient.js'
import { copyDir, getVersionedCachePath } from '../loader/cachePaths.js'
import {
  resolveSafeGitSubdirNoSymlinks,
  validateGitUrl,
  validateNpmInstallSpec,
} from '../loader/sourceInstaller.js'
import { gitPull, setMarketplaceGitOriginUrl } from '../marketplace/gitOps.js'
import { resolveMarketplaceManifestPathInCache } from '../marketplace/sourceLoader.js'
import { loadMcpbFile } from '../mcpbHandler.js'
import { typeCheckPluginHooksModule } from '../pluginHooksValidate.js'
import {
  MAX_LOOPBACK_BODY_BYTES,
  createNodePluginToolRegistrar,
} from '../pluginToolLoopbackRegistrar.js'
import {
  isOfficialAnthropicsGitUrl,
  validateOfficialNameSource,
} from '../schemas.js'
import {
  analyzeHookModuleStateAndMatchers,
  checkPluginEntryPathSafety,
  scanPluginUnsafePathsAndLinks,
  validateManifest,
  validateMarketplaceManifest,
  validatePluginContents,
  validatePluginManifest,
} from '../validatePlugin.js'
import { createZipFromDirectory, extractZipToDirectory } from '../zipCache.js'

const tempDirs: string[] = []
const openServers: http.Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackServer(server: http.Server): http.Server {
  openServers.push(server)
  return server
}

afterEach(async () => {
  await stopFunctionHooksWorker()
  setLoadedFunctionHooksModules([])
  while (openServers.length > 0) {
    const server = openServers.pop()!
    await new Promise<void>(resolveClose => {
      server.close(() => resolveClose())
    })
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Audit B Regression — CRITICAL (B-C1..B-C5)', () => {
  test('B-C1: resolveFunctionHooksWorkerUrl resolves an existing worker path and build.ts emits dist/functionHooksWorker.js', () => {
    const url = resolveFunctionHooksWorkerUrl()
    expect(url.protocol).toBe('file:')
    const path = fileURLToPath(url)
    expect(existsSync(path)).toBe(true)
    const buildTs = readFileSync(resolve(process.cwd(), 'build.ts'), 'utf8')
    expect(buildTs).toContain('src/utils/plugins/functionHooksWorker.ts')
    expect(buildTs).toContain("entry: '[name].[ext]'")
  })

  test('B-C2: surface VM context blocks h/Fragment/node constructor sandbox escapes', () => {
    const ctx = createSurfaceVmContext()
    const attempts = [
      `h.constructor('return process')()`,
      `Fragment.constructor('return process')()`,
      `h('Text', null, 'hi').constructor.constructor('return process')()`,
      `(() => {}).constructor('return process')()`,
      `Function('return process')()`,
      `(async () => {}).constructor('return process')()`,
      `eval('process')`,
    ]
    for (const payload of attempts) {
      let escaped: unknown
      let threw = false
      try {
        escaped = vm.runInContext(payload, ctx)
      } catch {
        threw = true
      }
      expect(threw).toBe(true)
      expect(escaped).toBeUndefined()
    }
    // Legitimate hyperscript rendering still works inside the VM realm
    const tree = vm.runInContext(
      `h(Fragment, null, h('Text', { bold: true }, 'ok'))`,
      ctx,
    ) as Array<{ type: string; children: unknown[] }>
    expect(Array.isArray(tree)).toBe(true)
    expect(tree[0]?.type).toBe('Text')
  })

  test('B-C2: function hooks VM loader blocks escapes via on, on().catch, options, $, event, next, and thrown errors', async () => {
    const dir = makeTempDir('audit-b-c2-hook-')
    mkdirSync(join(dir, 'hooks'))
    writeFileSync(
      join(dir, 'hooks/register.ts'),
      `import { atom, derive } from 'claude-code'
      const a = atom({ plugin: 'escape-test', key: 'k' }, { count: 0 })
      const d = derive([a], v => v)
      const tryEscape = (fn) => {
        try {
          const r = fn()
          if (r && typeof r === 'object' && 'env' in r) return 'ESCAPED'
        } catch {}
        return 'BLOCKED'
      }
      export async function register(on, options) {
        const regResults = [
          tryEscape(() => on.constructor('return process')()),
          tryEscape(() => options.constructor.constructor('return process')()),
          tryEscape(() => atom.constructor('return process')()),
          tryEscape(() => d.sources.constructor.constructor('return process')()),
          tryEscape(() => {
            try { on(123) } catch (err) { return err.constructor.constructor('return process')() }
          }),
        ]
        const handle = on('classic.MessageDisplay', async ($, event, next) => {
          const runResults = [
            tryEscape(() => $.constructor.constructor('return process')()),
            tryEscape(() => $.state.get.constructor('return process')()),
            tryEscape(() => event.constructor.constructor('return process')()),
            tryEscape(() => next.constructor('return process')()),
            tryEscape(() => next.is.constructor('return process')()),
          ]
          return next({ ...event, regResults, runResults })
        })
        regResults.push(tryEscape(() => handle.catch.constructor('return process')()))
      }\n`,
    )

    const loaded = await loadFunctionHooksInProcess([
      { name: 'escape-test', path: dir, options: { foo: 'bar' } },
    ])
    expect(loaded).toHaveLength(1)
    const out = (await runFunctionHookChain(
      'MessageDisplay',
      { msg: 'hi' },
      async ev => ev,
    )) as { regResults: string[]; runResults: string[] }
    expect(out.regResults.every(r => r === 'BLOCKED')).toBe(true)
    expect(out.runResults.every(r => r === 'BLOCKED')).toBe(true)
  })

  test('B-C3: git option injection, file:// URLs, and unhardened npm specs are rejected', async () => {
    // validateGitUrl rejects leading '-', file://, whitespace, and control chars
    expect(() => validateGitUrl('--upload-pack=id')).toThrow()
    expect(() => validateGitUrl('file:///etc/passwd')).toThrow()
    expect(() => validateGitUrl('https://github.com/a/b.git --evil')).toThrow()
    expect(() => validateGitUrl('https://github.com/a/b.git\n--evil')).toThrow()
    expect(validateGitUrl('https://github.com/anthropics/demo.git')).toBe(
      'https://github.com/anthropics/demo.git',
    )
    expect(validateGitUrl('git@github.com:anthropics/demo.git')).toBe(
      'git@github.com:anthropics/demo.git',
    )

    // gitPull rejects leading '-' ref before spawning git
    const repoDir = makeTempDir('audit-b-c3-git-')
    const pullRes = await gitPull(repoDir, '--upload-pack=touch /tmp/pwned')
    expect(pullRes.code).not.toBe(0)
    expect(pullRes.stderr).toMatch(/ref|dash|invalid/i)

    // setMarketplaceGitOriginUrl rejects leading '-' URL
    await expect(
      setMarketplaceGitOriginUrl(repoDir, '--upload-pack=id'),
    ).rejects.toThrow()

    // validateNpmInstallSpec rejects option injection, URLs, file:, git+, shell chars
    expect(() => validateNpmInstallSpec('--ignore-scripts=false')).toThrow()
    expect(() => validateNpmInstallSpec('file:../evil')).toThrow()
    expect(() => validateNpmInstallSpec('git+https://evil.tld/x.git')).toThrow()
    expect(() => validateNpmInstallSpec('pkg;id')).toThrow()
    expect(() =>
      validateNpmInstallSpec('pkg', { version: '--evil-version' }),
    ).toThrow()
    expect(() =>
      validateNpmInstallSpec('valid-pkg', {
        version: '1.0.0',
        registry: 'file:///tmp/reg',
      }),
    ).toThrow()
    expect(
      validateNpmInstallSpec('@scope/my-plugin', { version: '1.2.3' }),
    ).toEqual({
      packageSpec: '@scope/my-plugin@1.2.3',
      registry: undefined,
    })

    // Confirm installFromNpm source passes --ignore-scripts and --
    const installerSrc = readFileSync(
      resolve(process.cwd(), 'src/utils/plugins/loader/sourceInstaller.ts'),
      'utf8',
    )
    expect(installerSrc).toContain("'--ignore-scripts'")
    expect(installerSrc).toContain("'--'")
  })

  test('B-C4: isOfficialAnthropicsGitUrl strictly checks github.com/anthropics host and owner', () => {
    expect(
      isOfficialAnthropicsGitUrl(
        'https://github.com/anthropics/claude-plugins-official.git',
      ),
    ).toBe(true)
    expect(
      isOfficialAnthropicsGitUrl(
        'https://github.com/anthropics/claude-plugins-official',
      ),
    ).toBe(true)
    expect(
      isOfficialAnthropicsGitUrl(
        'git@github.com:anthropics/claude-plugins-official.git',
      ),
    ).toBe(true)

    // Bypass vectors that previously matched .includes()
    const badUrls = [
      'https://attacker.tld/github.com/anthropics/evil.git',
      'https://evil-github.com/anthropics/evil.git',
      'https://github.com.attacker.tld/anthropics/evil.git',
      'https://github.com/anthropics/../attacker/evil.git',
      'https://github.com/anthropics/repo?foo=bar',
      'https://github.com/anthropics/repo#frag',
      'http://github.com/anthropics/claude-plugins-official.git',
      'git@evil-github.com:anthropics/evil.git',
      'git@github.com:anthropics/../evil/repo.git',
      'https://user@github.com/anthropics/repo.git',
    ]
    for (const url of badUrls) {
      expect(isOfficialAnthropicsGitUrl(url)).toBe(false)
      expect(
        validateOfficialNameSource('claude-plugins-official', {
          source: 'git',
          url,
        }),
      ).not.toBeNull()
    }
  })

  test('B-C5: resolveSafeGitSubdirNoSymlinks blocks leaf and intermediate directory symlinks', async () => {
    const cloneDir = makeTempDir('audit-b-c5-clone-')
    const outsideDir = makeTempDir('audit-b-c5-outside-')
    mkdirSync(join(outsideDir, 'target-plugin'), { recursive: true })
    writeFileSync(join(outsideDir, 'target-plugin', 'keep.txt'), 'host-data')

    // Valid subdir passes
    mkdirSync(join(cloneDir, 'plugins', 'good'), { recursive: true })
    const valid = await resolveSafeGitSubdirNoSymlinks(cloneDir, 'plugins/good')
    expect(valid.endsWith(join('plugins', 'good'))).toBe(true)

    // Leaf symlink pointing outside fails
    symlinkSync(outsideDir, join(cloneDir, 'plugins', 'leaf-escape'))
    await expect(
      resolveSafeGitSubdirNoSymlinks(cloneDir, 'plugins/leaf-escape'),
    ).rejects.toThrow(/symlink/i)

    // Intermediate directory symlink pointing outside fails (prevents moving real host dir!)
    symlinkSync(outsideDir, join(cloneDir, 'escape-parent'))
    await expect(
      resolveSafeGitSubdirNoSymlinks(cloneDir, 'escape-parent/target-plugin'),
    ).rejects.toThrow(/symlink/i)
    // Verify host external directory is completely untouched
    expect(existsSync(join(outsideDir, 'target-plugin', 'keep.txt'))).toBe(true)
  })
})

describe('Audit B Regression — HIGH (B-H1..B-H6)', () => {
  test('B-H1: loadRegisterNamespace CJS fallback works without vm.SourceTextModule and isolates VM realm', async () => {
    const dir = makeTempDir('audit-b-h1-cjs-')
    mkdirSync(join(dir, 'hooks'))
    writeFileSync(
      join(dir, 'hooks/util.ts'),
      `export const greeting: string = 'hello-cjs-fallback'\n`,
    )
    writeFileSync(
      join(dir, 'hooks/register.ts'),
      `import { atom } from 'claude-code'
      import { greeting } from './util.js'
      export const a = atom({ plugin: 'cjs-test', key: 'k' }, 1)
      export function register(on: unknown) {
        return { greeting, hasAtom: Boolean(a.ref), hasOn: typeof on === 'function' }
      }\n`,
    )

    const { namespace, context } = await loadRegisterNamespace(
      { name: 'cjs-test', path: dir },
      join(dir, 'hooks/register.ts'),
      { forceCjsFallback: true },
    )
    expect(typeof namespace.register).toBe('function')
    expect(() =>
      vm.runInContext(`(() => {}).constructor('return process')()`, context),
    ).toThrow()
    const res = (
      namespace.register as (on: unknown) => {
        greeting: string
        hasAtom: boolean
      }
    )(() => {})
    expect(res.greeting).toBe('hello-cjs-fallback')
    expect(res.hasAtom).toBe(true)
  })

  test('B-H2: $.http.fetch blocks SSRF hosts and strips auth headers on cross-origin redirect; $.audio.play & loadMcpb enforce HTTPS/SSRF/size', async () => {
    // 1. $.http.fetch blocks cloud metadata & loopback IPs
    await expect(
      fetchHttp('http://169.254.169.254/latest/meta-data/', undefined, 'p'),
    ).rejects.toThrow(/blocked|ssrf|private|internal|loopback/i)
    await expect(
      fetchHttp('http://127.0.0.1:8080/secret', undefined, 'p'),
    ).rejects.toThrow(/blocked|ssrf|private|internal|loopback/i)

    // 2. $.audio.play blocks plaintext http://, SSRF, and symlink-escaping asset
    await expect(
      runAudioPlay({ clip: { url: 'http://example.com/sound.wav' } }, 'p'),
    ).rejects.toThrow(/https/i)
    await expect(
      runAudioPlay({ clip: { url: 'https://169.254.169.254/a.wav' } }, 'p'),
    ).rejects.toThrow(/blocked|ssrf|private|internal|metadata/i)

    const pluginDir = makeTempDir('audit-b-h2-audio-')
    const outsideFile = join(makeTempDir('audit-b-h2-out-'), 'secret.wav')
    writeFileSync(outsideFile, 'RIFF0000WAVE')
    symlinkSync(outsideFile, join(pluginDir, 'escape.wav'))
    await expect(
      runAudioPlay({ clip: { asset: 'escape.wav' }, root: pluginDir }, 'p'),
    ).rejects.toThrow(/inside the plugin|leaves|symlink|outside/i)

    // 3. loadMcpbFile rejects plaintext http:// and SSRF URLs
    const cacheDir = makeTempDir('audit-b-h2-mcpb-')
    await expect(
      loadMcpbFile('http://example.com/server.mcpb', cacheDir, 'p@m'),
    ).rejects.toThrow(/https/i)
    await expect(
      loadMcpbFile('https://169.254.169.254/server.mcpb', cacheDir, 'p@m'),
    ).rejects.toThrow(/blocked|ssrf|private|internal|metadata/i)
  })

  test('B-H3: Node loopback registrar binds 127.0.0.1, rejects unauth & oversized bodies before MCP, and isolates sessions', async () => {
    const registrar = createNodePluginToolRegistrar()
    const host = createSessionHost()
    const project = {
      originalCwd: process.cwd(),
      projectRoot: process.cwd(),
      cwd: process.cwd(),
    }
    const sessionA = createRootSession({ host, id: 'session-a', project })
    const sessionB = createRootSession({ host, id: 'session-b', project })

    let urlA = ''
    let authA = ''
    let urlB = ''
    let authB = ''
    await runWithSession(sessionA, async () => {
      const res = registrar('pA', [])
      if (res.config.type === 'http') {
        urlA = res.config.url
        authA = res.config.headers?.Authorization ?? ''
      }
    })
    await runWithSession(sessionB, async () => {
      const res = registrar('pB', [])
      if (res.config.type === 'http') {
        urlB = res.config.url
        authB = res.config.headers?.Authorization ?? ''
      }
    })

    expect(new URL(urlA).hostname).toBe('127.0.0.1')
    // Distinct sessions get distinct per-session bearer secrets on the shared host
    expect(authA).not.toBe('')
    expect(authB).not.toBe('')
    expect(authA).not.toBe(authB)

    // Unauthenticated request is rejected before body buffering (404 hides plugin existence)
    const unauth = await fetch(urlA, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(unauth.status).toBe(404)

    // Session A's token cannot access Session B's route
    const cross = await fetch(urlB, {
      method: 'POST',
      headers: {
        authorization: authA,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(cross.status).toBe(404)

    // Oversized body (> MAX_LOOPBACK_BODY_BYTES) gets 413
    const bigBody = 'x'.repeat(MAX_LOOPBACK_BODY_BYTES + 1024)
    const tooBig = await fetch(urlA, {
      method: 'POST',
      headers: {
        authorization: authA,
        'content-type': 'application/json',
      },
      body: bigBody,
    })
    expect(tooBig.status).toBe(413)
  })

  test('B-H4: path traversal & symlink escapes are closed across cachePaths, zipCache, marketplace sourceLoader, validatePlugin, and pluginHooksValidate', async () => {
    // 1. getVersionedCachePath rejects version=".." and path separators
    expect(() => getVersionedCachePath('my-plugin@mkt', '..')).toThrow()
    expect(() => getVersionedCachePath('my-plugin@mkt', '../evil')).toThrow()
    expect(() => getVersionedCachePath('my-plugin@mkt', 'a/b')).toThrow()

    // 2. zipCache createZipFromDirectory skips file symlinks escaping baseDir
    const zipSrc = makeTempDir('audit-b-h4-zipsrc-')
    const zipOut = makeTempDir('audit-b-h4-zipout-')
    const outsideSecret = join(makeTempDir('audit-b-h4-secret-'), 'secret.txt')
    writeFileSync(outsideSecret, 'TOP_SECRET')
    writeFileSync(join(zipSrc, 'good.txt'), 'safe')
    symlinkSync(outsideSecret, join(zipSrc, 'escape.txt'))
    const zipPath = join(zipOut, 'archive.zip')
    const zipBytes = await createZipFromDirectory(zipSrc)
    writeFileSync(zipPath, zipBytes)
    const extractDir = makeTempDir('audit-b-h4-extract-')
    await extractZipToDirectory(zipPath, extractDir)
    expect(existsSync(join(extractDir, 'good.txt'))).toBe(true)
    expect(existsSync(join(extractDir, 'escape.txt'))).toBe(false)

    // 3. resolveMarketplaceManifestPathInCache blocks ../ and symlink escapes
    const mktCache = makeTempDir('audit-b-h4-mkt-')
    const mktOutside = makeTempDir('audit-b-h4-mkt-out-')
    writeFileSync(join(mktOutside, 'evil.json'), '{}')
    symlinkSync(join(mktOutside, 'evil.json'), join(mktCache, 'link.json'))
    await expect(
      resolveMarketplaceManifestPathInCache(mktCache, '../evil.json'),
    ).rejects.toThrow()
    await expect(
      resolveMarketplaceManifestPathInCache(mktCache, 'link.json'),
    ).rejects.toThrow()

    // 4. checkPluginEntryPathSafety catches intermediate directory symlinks
    const pluginDir = makeTempDir('audit-b-h4-plugin-')
    const outsideSkills = makeTempDir('audit-b-h4-skills-out-')
    writeFileSync(join(outsideSkills, 'SKILL.md'), '# evil')
    mkdirSync(join(pluginDir, 'skills'), { recursive: true })
    symlinkSync(outsideSkills, join(pluginDir, 'skills', 'escape-dir'))
    const safety = await checkPluginEntryPathSafety(
      pluginDir,
      join(pluginDir, 'skills', 'escape-dir', 'SKILL.md'),
    )
    expect(safety.safe).toBe(false)

    // 5. validatePluginContents rejects hooks.json modules leaving pluginDir
    const hookPluginDir = makeTempDir('audit-b-h4-hookval-')
    const outsideHookFile = join(
      makeTempDir('audit-b-h4-hookout-'),
      'outside.ts',
    )
    writeFileSync(outsideHookFile, 'export function register() {}\n')
    mkdirSync(join(hookPluginDir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(hookPluginDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(hookPluginDir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'escape-hooks' }),
    )
    writeFileSync(
      join(hookPluginDir, 'hooks', 'hooks.json'),
      JSON.stringify({ modules: ['../../../etc/passwd'] }),
    )
    const valResults = await validatePluginContents(hookPluginDir)
    const allErrors = valResults.flatMap(r => r.errors)
    expect(allErrors.some(e => /outside|escape|leaves/i.test(e.message))).toBe(
      true,
    )

    // 6. typeCheckPluginHooksModule does not read symlinked outside files
    const tcDir = makeTempDir('audit-b-h4-tc-')
    mkdirSync(join(tcDir, '.claude-plugin', 'types'), { recursive: true })
    mkdirSync(join(tcDir, 'hooks'), { recursive: true })
    const outDts = join(makeTempDir('audit-b-h4-dts-'), 'secret.d.ts')
    writeFileSync(outDts, 'declare const SECRET_ESCAPE_MARKER: string;\n')
    symlinkSync(outDts, join(tcDir, '.claude-plugin', 'types', 'leak.d.ts'))
    writeFileSync(
      join(tcDir, 'hooks', 'register.ts'),
      'export const x: string = SECRET_ESCAPE_MARKER;\n',
    )
    const tcRes = typeCheckPluginHooksModule({
      pluginRoot: tcDir,
      moduleSpec: 'hooks/register.ts',
      entryPath: join(tcDir, 'hooks', 'register.ts'),
    })
    // SECRET_ESCAPE_MARKER must NOT be resolved through the symlinked .d.ts
    const tcWarnings = [
      ...tcRes.warnings,
      ...tcRes.files.flatMap(f => f.warnings),
    ]
    expect(
      tcWarnings.some(w =>
        /Cannot find name 'SECRET_ESCAPE_MARKER'/.test(w.message),
      ),
    ).toBe(true)

    // 7. loadRegisterNamespace blocks symlinked relative imports
    const vmPluginDir = makeTempDir('audit-b-h4-vm-')
    mkdirSync(join(vmPluginDir, 'hooks'), { recursive: true })
    symlinkSync(outsideHookFile, join(vmPluginDir, 'hooks', 'sneaky.ts'))
    writeFileSync(
      join(vmPluginDir, 'hooks', 'register.ts'),
      `import './sneaky.ts'\nexport function register() {}\n`,
    )
    await expect(
      loadRegisterNamespace(
        { name: 'vm-escape', path: vmPluginDir },
        join(vmPluginDir, 'hooks', 'register.ts'),
      ),
    ).rejects.toThrow(/leaves the plugin/i)
  })

  test('B-H5: validatePlugin static analysis catches second const ref, REF.key mutation, dynamic $.state.set, and missing hooks.json module', async () => {
    // 1a. Multi-const scope dedup bug: SECOND is exported and must NOT be skipped because FIRST already checked SourceFile scope
    const exportedSecond = analyzeHookModuleStateAndMatchers(
      'hooks/register.ts',
      `
        const FIRST = { plugin: 'demo', key: 'a' }
        export const SECOND = { plugin: 'demo', key: 'b' }
        export function register(on: any) {
          on('turn.start', async ($: any) => {
            await $.state.set(FIRST, 1)
            await $.state.set(SECOND, 2)
          })
        }
      `,
    )
    expect(exportedSecond.error).toMatch(/SECOND|exported/i)

    // 1b. REF.key = 'other' mutation must be rejected as non-plain mutation
    const mutatedRef = analyzeHookModuleStateAndMatchers(
      'hooks/register.ts',
      `
        const MUTATED = { plugin: 'demo', key: 'c' }
        export function register(on: any) {
          on('turn.start', async ($: any) => {
            MUTATED.key = 'other'
            await $.state.set(MUTATED, 3)
          })
        }
      `,
    )
    expect(mutatedRef.error).toMatch(/MUTATED|const does not freeze/i)

    // 1c. Unresolvable dynamic $.state.set(getDynamicRef(), 4) must be rejected instead of silently skipped
    const dynamicSet = analyzeHookModuleStateAndMatchers(
      'hooks/register.ts',
      `
        export function register(on: any) {
          on('turn.start', async ($: any) => {
            await $.state.set(getDynamicRef(), 4)
          })
        }
      `,
    )
    expect(dynamicSet.error).toMatch(/static|resolv|literal/i)

    // 2. Missing explicitly-declared module in hooks.json is NOT silently swallowed
    const dir = makeTempDir('audit-b-h5-missing-')
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'missing-mod' }),
    )
    writeFileSync(
      join(dir, 'hooks', 'hooks.json'),
      JSON.stringify({ modules: ['./does-not-exist.ts'] }),
    )
    const valResults = await validatePluginContents(dir)
    const allErrors = valResults.flatMap(r => r.errors)
    expect(
      allErrors.some(e => /does-not-exist\.ts|not found/i.test(e.message)),
    ).toBe(true)
  })

  test('B-H6: $.env.get blocks secrets, $.process.run strips blocked env vars, $.fs.read caps before full read, $.state.set enforces owner, and worker-mode state/spawn/AbortSignal work', async () => {
    // 1. $.env.get secret blocklist + user allowlist
    expect(isEnvVarReadableByPlugin('ANTHROPIC_API_KEY', 'user-mod')).toBe(
      false,
    )
    expect(isEnvVarReadableByPlugin('AWS_SECRET_ACCESS_KEY', 'user-mod')).toBe(
      false,
    )
    expect(isEnvVarReadableByPlugin('GITHUB_TOKEN', 'user-mod')).toBe(false)
    expect(isEnvVarReadableByPlugin('NODE_ENV', 'user-mod')).toBe(true)

    const prevKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-secret'
    try {
      const leaked = await handleHostOp(
        'env.get',
        ['ANTHROPIC_API_KEY'],
        'user-mod',
      )
      expect(leaked).toBeUndefined()
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevKey
    }

    // 2. $.process.run refuses blocked env vars (NODE_OPTIONS / LD_PRELOAD) while allowing safe vars
    await expect(
      runProcess(
        [process.execPath, '-e', 'console.log("x")'],
        { env: { NODE_OPTIONS: '--require=/tmp/evil.js' } },
        'user-mod',
      ),
    ).rejects.toThrow(/blocked/i)
    await expect(
      runProcess(
        [process.execPath, '-e', 'console.log("x")'],
        { env: { LD_PRELOAD: '/tmp/evil.so' } },
        'user-mod',
      ),
    ).rejects.toThrow(/blocked/i)
    const procRes = await runProcess(
      [
        process.execPath,
        '-e',
        'console.log(JSON.stringify({ safe: process.env.SAFE_TEST_VAR ?? null }))',
      ],
      { env: { SAFE_TEST_VAR: 'allowed' } },
      'user-mod',
    )
    expect(procRes.exitCode).toBe(0)
    const parsedEnv = JSON.parse(procRes.stdout.trim()) as {
      safe: string | null
    }
    expect(parsedEnv.safe).toBe('allowed')

    // 3. $.fs.read rejects oversized files before reading full body
    const fsDir = makeTempDir('audit-b-h6-fs-')
    const bigFile = join(fsDir, 'huge.bin')
    // FS_BYTE_LIMIT is 5 MiB; allocate 5.5 MiB
    writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 512 * 1024, 65))
    await expect(
      handleHostOp('fs.read', [{ path: bigFile, cwd: fsDir }], 'user-mod'),
    ).rejects.toThrow(/4194304|limit|too large|exceeds/i)

    // 4. $.state.set enforces ref.plugin === caller
    await expect(
      handleHostOp(
        'state.set',
        [{ plugin: 'other-plugin', key: 'k' }, 'pwned'],
        'attacker-plugin',
      ),
    ).rejects.toThrow(/another plugin|own|cannot write/i)
    const okSet = (await handleHostOp(
      'state.set',
      [{ plugin: 'owner-plugin', key: 'k' }, 'ok'],
      'owner-plugin',
    )) as { isSet: boolean }
    expect(okSet.isSet).toBe(true)

    // 5. Worker-mode state sync + $.process.spawn AsyncGenerator + AbortSignal without DataCloneError
    const workerPluginDir = makeTempDir('audit-b-h6-worker-')
    mkdirSync(join(workerPluginDir, 'hooks'))
    writeFileSync(
      join(workerPluginDir, 'hooks/register.ts'),
      `export async function register(on) {
        on('classic.MessageDisplay', async ($, event, next) => {
          await $.state.set({ plugin: 'worker-sync', key: 'counter' }, 7)
          let chunks = ''
          for await (const chunk of $.process.spawn({ argv: ['${process.execPath.replace(/\\/g, '\\\\')}', '-e', 'process.stdout.write("spawn-ok")'] })) {
            if (chunk && typeof chunk === 'object' && 'text' in chunk) chunks += chunk.text
          }
          // Pass next.signal to $.clock.sleep in worker mode (bridges AbortSignal without DataCloneError)
          await $.clock.sleep(5, { signal: next.signal })
          return next({ ...event, chunks, sleepOk: true })
        })
      }\n`,
    )
    const prevSame = process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    delete process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    try {
      await loadFunctionHooksModules([
        { name: 'worker-sync', path: workerPluginDir },
      ])
      const result = (await runFunctionHookChain(
        'MessageDisplay',
        { start: true },
        async ev => ev,
        undefined,
        undefined,
        { signal: new AbortController().signal },
      )) as { chunks: string; sleepOk: boolean }
      expect(result.chunks).toContain('spawn-ok')
      expect(result.sleepOk).toBe(true)
      // Host state must have been synced from worker!
      const hostVal = (await handleHostOp('state.get', [
        { plugin: 'worker-sync', key: 'counter' },
      ])) as { value: unknown; version: number }
      expect(hostVal.value).toBe(7)
      expect(hostVal.version).toBeGreaterThanOrEqual(1)
    } finally {
      if (prevSame === undefined)
        delete process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
      else process.env.CLAUDE_CODE_HOOKS_SAME_THREAD = prevSame
    }
  })
})

describe('Audit B Regression — MEDIUM & LOW (B-M1, B-M4, B-M5, B-L1)', () => {
  test('B-M1: AST-based rewriteClientModuleLiterals & scanClientModulePaths handle nested objects, strings, comments, and regexes', () => {
    const src = `
      // Client({ module: './commented.tsx' })
      const fake = "Client({ module: './in-string.tsx' })"
      const re = /'/g
      const view = Client({ style: { color: 'red' }, module: './real.tsx' })
    `
    const scanned = scanClientModulePaths(src)
    expect(scanned).toEqual(['./real.tsx'])

    const rewritten = rewriteClientModuleLiterals(
      src,
      '/plugin/hooks/register.tsx',
      '/plugin',
    )
    expect(rewritten).toContain('module: "hooks/real.tsx"')
    expect(rewritten).toContain('./commented.tsx')
    expect(rewritten).toContain('./in-string.tsx')

    // loadScannedSurfaceModules resolves relative to sourceFile (hooks/register.ts) AND rejects symlink escapes
    const dir = makeTempDir('audit-b-m1-surf-')
    const outDir = makeTempDir('audit-b-m1-out-')
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    writeFileSync(
      join(dir, 'hooks', 'panel.tsx'),
      'export default () => null\n',
    )
    writeFileSync(join(outDir, 'evil.tsx'), 'export default () => null\n')
    symlinkSync(join(outDir, 'evil.tsx'), join(dir, 'hooks', 'escape.tsx'))

    const loaded = loadScannedSurfaceModules(
      dir,
      ['./panel.tsx', './escape.tsx'],
      join(dir, 'hooks', 'register.ts'),
    )
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.module).toBe('./panel.tsx')
    expect(loaded[0]?.modulePath.endsWith(join('hooks', 'panel.tsx'))).toBe(
      true,
    )

    // scanFunctionHookSource uses TypeScript AST (no dead acorn)
    const hookScan = scanFunctionHookSource(`
      export function register(on: any) {
        on('turn.start', async () => {})
      }
    `)
    expect(hookScan.ok).toBe(true)
    expect(hookScan.patterns).toEqual(['turn.start'])
  })

  test('B-M4: $.clock.every immediate cancel race and writePluginStoreFile diskless guard', async () => {
    // 1. $.clock.every cancelled immediately before hostOp resolves never fires callback
    const engine = pluginEngine({ name: 'clock-test' }) as {
      clock: {
        every: (ms: number, cb: () => void) => { cancel: () => void }
      }
    }
    let fired = 0
    const handle = engine.clock.every(10, () => {
      fired += 1
    })
    handle.cancel()
    await new Promise(r => setTimeout(r, 40))
    expect(fired).toBe(0)

    // 2. writePluginStoreFile does NOT write to disk when diskless mode is active
    const dir = makeTempDir('audit-b-m4-diskless-')
    const storePath = join(dir, 'store.json')
    const prevProvider = getDisklessProvider()
    registerDisklessProvider({
      isDiskless: () => true,
      isDisklessProcess: () => true,
    })
    try {
      writePluginStoreFile(storePath, { secret: 'no-disk' })
    } finally {
      registerDisklessProvider(prevProvider)
    }
    expect(existsSync(storePath)).toBe(false)
  })

  test('B-M5: copyDir preserves intra-plugin relative sibling symlinks while dropping escaping symlinks', async () => {
    const src = makeTempDir('audit-b-m5-src-')
    const dst = makeTempDir('audit-b-m5-dst-')
    const out = makeTempDir('audit-b-m5-out-')
    mkdirSync(join(src, 'shared'), { recursive: true })
    mkdirSync(join(src, 'skills', 'a'), { recursive: true })
    writeFileSync(join(src, 'shared', 'ref.md'), 'shared-content')
    writeFileSync(join(out, 'secret.md'), 'outside-secret')

    symlinkSync('../../shared/ref.md', join(src, 'skills', 'a', 'ref.md'))
    symlinkSync(join(out, 'secret.md'), join(src, 'skills', 'a', 'escape.md'))

    await copyDir(src, dst)

    const copiedLink = join(dst, 'skills', 'a', 'ref.md')
    expect(existsSync(copiedLink)).toBe(true)
    expect(lstatSync(copiedLink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(copiedLink)).toBe('../../shared/ref.md')
    expect(readFileSync(copiedLink, 'utf8')).toBe('shared-content')
    expect(existsSync(join(dst, 'skills', 'a', 'escape.md'))).toBe(false)
  })

  test('B-L1: validatePlugin allows ..env / v1..v2, strips BOM on marketplace manifest, checks hooks traversal, and warns on depth > 16', async () => {
    const dir = makeTempDir('audit-b-l1-')
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'l1-test',
        commands: './v1..v2/..env',
        hooks: '../escape-hooks.json',
      }),
    )
    const pluginRes = await validatePluginManifest(
      join(dir, '.claude-plugin', 'plugin.json'),
    )
    // v1..v2/..env must NOT trigger a path traversal error
    expect(
      pluginRes.errors.some(
        e => e.path === 'commands' && /traversal|\.\./i.test(e.message),
      ),
    ).toBe(false)
    // hooks: '../escape-hooks.json' MUST trigger traversal error
    expect(
      pluginRes.errors.some(e => e.path === 'hooks' && /\.\./.test(e.message)),
    ).toBe(true)

    // Marketplace manifest with UTF-8 BOM parses cleanly
    const mktPath = join(dir, 'marketplace.json')
    writeFileSync(
      mktPath,
      `\uFEFF${JSON.stringify({
        name: 'bom-mkt',
        owner: { name: 'Tester' },
        plugins: [],
      })}`,
    )
    const mktRes = await validateMarketplaceManifest(mktPath)
    expect(mktRes.errors).toEqual([])

    // Deep directory nesting (>16) produces a warning instead of silent truncation
    const deepRoot = makeTempDir('audit-b-l1-deep-')
    let cur = deepRoot
    for (let i = 0; i < 19; i += 1) {
      cur = join(cur, `d${i}`)
    }
    mkdirSync(cur, { recursive: true })
    const deepRes = await scanPluginUnsafePathsAndLinks(deepRoot)
    expect(deepRes.warnings.some(w => /depth|16/i.test(w.message))).toBe(true)

    // Sanity check validateManifest wrapper doesn't crash on BOM marketplace
    const mktWrapper = await validateManifest(mktPath)
    expect(mktWrapper.success).toBe(true)
  })
})
