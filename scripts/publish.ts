#!/usr/bin/env bun
/**
 * Publish script — builds and publishes @go-hare/claude-code packages.
 *
 * Usage:
 *   bun run scripts/publish.ts                    # build current platform + publish platform pkg
 *   bun run scripts/publish.ts --build-only       # build binary only (no publish)
 *   bun run scripts/publish.ts --publish-only     # publish pre-built packages
 *   bun run scripts/publish.ts --platform darwin-arm64  # target specific platform
 *   bun run scripts/publish.ts --with-main        # also publish the main @go-hare/claude-code pkg
 *   bun run scripts/publish.ts --main-only        # publish only the main package (staging)
 *   bun run scripts/publish.ts --dry-run          # npm publish --dry-run
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { join, resolve } from 'path'
import { DEFAULT_BUILD_FEATURES, getMacroDefines } from './defines.ts'

const ROOT = resolve(import.meta.dir, '..')

const args = process.argv.slice(2)
const buildOnly = args.includes('--build-only')
const publishOnly = args.includes('--publish-only')
const dryRun = args.includes('--dry-run')
const withMain = args.includes('--with-main')
const mainOnly = args.includes('--main-only')
const platformIdx = args.indexOf('--platform')
const platformArg =
  platformIdx >= 0 ? args[platformIdx + 1] : process.env.TARGET_PLATFORM

interface PlatformInfo {
  bunTarget: string
  binaryName: string
  pkgDir: string
  ripgrepDir: string
  audioCaptureDir: string
}

const PLATFORMS: Record<string, PlatformInfo> = {
  'darwin-arm64': {
    bunTarget: 'bun-darwin-arm64',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-darwin-arm64',
    ripgrepDir: 'arm64-darwin',
    audioCaptureDir: 'arm64-darwin',
  },
  'darwin-x64': {
    bunTarget: 'bun-darwin-x64',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-darwin-x64',
    ripgrepDir: 'x64-darwin',
    audioCaptureDir: 'x64-darwin',
  },
  'linux-x64': {
    bunTarget: 'bun-linux-x64',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-linux-x64',
    ripgrepDir: 'x64-linux',
    audioCaptureDir: 'x64-linux',
  },
  'linux-arm64': {
    bunTarget: 'bun-linux-arm64',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-linux-arm64',
    ripgrepDir: 'arm64-linux',
    audioCaptureDir: 'arm64-linux',
  },
  'linux-x64-musl': {
    bunTarget: 'bun-linux-x64-musl',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-linux-x64-musl',
    ripgrepDir: 'x64-linux',
    audioCaptureDir: 'x64-linux',
  },
  'linux-arm64-musl': {
    bunTarget: 'bun-linux-arm64-musl',
    binaryName: 'claude',
    pkgDir: 'packages/@go-hare/claude-code-linux-arm64-musl',
    ripgrepDir: 'arm64-linux',
    audioCaptureDir: 'arm64-linux',
  },
  'win32-x64': {
    bunTarget: 'bun-windows-x64',
    binaryName: 'claude.exe',
    pkgDir: 'packages/@go-hare/claude-code-win32-x64',
    ripgrepDir: 'x64-win32',
    audioCaptureDir: 'x64-win32',
  },
  'win32-arm64': {
    bunTarget: 'bun-windows-arm64',
    binaryName: 'claude.exe',
    pkgDir: 'packages/@go-hare/claude-code-win32-arm64',
    ripgrepDir: 'arm64-win32',
    audioCaptureDir: 'arm64-win32',
  },
}

function getCurrentPlatform(): string {
  return `${process.platform}-${process.arch}`
}

function buildBinary(platformKey: string): string {
  const info = PLATFORMS[platformKey]
  if (!info) {
    console.error(`Unknown platform: ${platformKey}`)
    console.error(`Supported: ${Object.keys(PLATFORMS).join(', ')}`)
    process.exit(1)
  }

  const outdir = process.env.CLAUDE_BUILD_OUTDIR || 'dist'
  rmSync(outdir, { recursive: true, force: true })
  mkdirSync(outdir, { recursive: true })

  const envFeatures = Object.keys(process.env)
    .filter(k => k.startsWith('FEATURE_'))
    .map(k => k.replace('FEATURE_', ''))
  const features = [...new Set([...DEFAULT_BUILD_FEATURES, ...envFeatures])]

  const defines = {
    ...getMacroDefines(),
    'process.env.NODE_ENV': JSON.stringify('production'),
  }
  const defineArgs = Object.entries(defines).flatMap(([k, v]) => [
    '-d',
    `${k}:${v}`,
  ])
  const featureArgs = features.flatMap(name => ['--feature', name])

  const outFile = join(outdir, info.binaryName)
  const workerOutFile = join(outdir, 'functionHooksWorker.js')
  const isCurrentPlatform = platformKey === getCurrentPlatform()
  const targetArgs = isCurrentPlatform ? [] : ['--target', info.bunTarget]
  const executablePathArgs = process.env.BUN_COMPILE_EXECUTABLE_PATH
    ? ['--compile-executable-path', process.env.BUN_COMPILE_EXECUTABLE_PATH]
    : []

  console.log(`\nBuilding for ${platformKey} (target: ${info.bunTarget})...`)
  const result = Bun.spawnSync(
    [
      'bun',
      'build',
      'src/entrypoints/cli.tsx',
      'src/utils/plugins/functionHooksWorker.ts',
      '--compile',
      '--outfile',
      outFile,
      ...targetArgs,
      ...executablePathArgs,
      ...defineArgs,
      ...featureArgs,
    ],
    { stdio: ['inherit', 'inherit', 'inherit'] },
  )

  if (result.exitCode !== 0) {
    console.error(`Compile failed for ${platformKey}`)
    process.exit(1)
  }

  const workerResult = Bun.spawnSync(
    [
      'bun',
      'build',
      'src/utils/plugins/functionHooksWorker.ts',
      '--target',
      'bun',
      '--outfile',
      workerOutFile,
      ...defineArgs,
      ...featureArgs,
    ],
    { stdio: ['inherit', 'inherit', 'inherit'] },
  )

  if (workerResult.exitCode !== 0) {
    console.error(`Worker bundle failed for ${platformKey}`)
    process.exit(1)
  }

  console.log(`Compiled: ${outFile} (+ ${workerOutFile})`)
  return outFile
}

function copyToPlatformPkg(binaryPath: string, platformKey: string): void {
  const info = PLATFORMS[platformKey]
  const pkgDir = join(ROOT, info.pkgDir)
  const dest = join(pkgDir, info.binaryName)

  if (!existsSync(pkgDir)) {
    console.error(`Platform package dir not found: ${pkgDir}`)
    process.exit(1)
  }

  copyFileSync(binaryPath, dest)
  if (!platformKey.startsWith('win32')) chmodSync(dest, 0o755)
  console.log(`Copied binary to ${dest}`)
}

function copyFunctionHooksWorkerToPlatformPkg(
  workerPath: string,
  platformKey: string,
): void {
  const info = PLATFORMS[platformKey]
  if (!info || !existsSync(workerPath)) return

  const dest = join(ROOT, info.pkgDir, 'functionHooksWorker.js')
  if (resolve(workerPath) === resolve(dest)) return
  copyFileSync(workerPath, dest)
  console.log(`Copied functionHooksWorker.js to ${dest}`)
}

function copyAudioCaptureToPlatformPkg(platformKey: string): void {
  const info = PLATFORMS[platformKey]
  if (!info) return

  const addonName = 'audio-capture.node'
  const src = join(
    ROOT,
    'vendor',
    'audio-capture',
    info.audioCaptureDir,
    addonName,
  )
  const destDir = join(
    ROOT,
    info.pkgDir,
    'vendor',
    'audio-capture',
    info.audioCaptureDir,
  )
  const dest = join(destDir, addonName)

  if (!existsSync(src)) {
    console.warn(`Vendored audio-capture not found at ${src}, skipping.`)
    return
  }
  if (resolve(src) === resolve(dest)) {
    console.log(`Vendored audio-capture already present at ${dest}`)
    return
  }

  mkdirSync(destDir, { recursive: true })
  copyFileSync(src, dest)
  console.log(`Copied audio-capture to ${dest}`)
}

function copyRipgrepToPlatformPkg(platformKey: string): void {
  const info = PLATFORMS[platformKey]
  const binaryName = platformKey.startsWith('win32') ? 'rg.exe' : 'rg'
  const ripgrepDir = info.ripgrepDir

  if (!ripgrepDir) {
    console.warn(`No vendored ripgrep configured for ${platformKey}, skipping.`)
    return
  }

  const destDir = join(ROOT, info.pkgDir, 'vendor', 'ripgrep', ripgrepDir)
  const dest = join(destDir, binaryName)
  const sourceCandidates = [
    join(ROOT, 'vendor', 'ripgrep', ripgrepDir, binaryName),
    join(ROOT, 'src', 'utils', 'vendor', 'ripgrep', ripgrepDir, binaryName),
    dest,
  ]
  const src = sourceCandidates.find(candidate => existsSync(candidate))
  if (!src) {
    console.warn(
      `Vendored ripgrep not found for ${platformKey}: ${sourceCandidates.join(', ')}`,
    )
    return
  }

  if (resolve(src) === resolve(dest)) {
    console.log(`Vendored ripgrep already present at ${dest}`)
    return
  }

  mkdirSync(destDir, { recursive: true })
  copyFileSync(src, dest)
  if (!platformKey.startsWith('win32')) chmodSync(dest, 0o755)
  console.log(`Copied ripgrep to ${dest}`)
}

function copyBundledWorkflowsToPlatformPkg(platformKey: string): void {
  const info = PLATFORMS[platformKey]
  if (!info) return

  const srcDir = join(ROOT, 'src', 'workflow', 'bundled')
  const destDir = join(ROOT, info.pkgDir, 'workflow', 'bundled')
  const files = ['deep-research.js', 'code-review.js']
  let copied = 0
  for (const filename of files) {
    const src = join(srcDir, filename)
    if (!existsSync(src)) {
      console.warn(`Bundled workflow not found at ${src}, skipping.`)
      continue
    }
    mkdirSync(destDir, { recursive: true })
    copyFileSync(src, join(destDir, filename))
    copied++
  }
  if (copied > 0) {
    // Verify the platform package manifest publishes workflow/bundled assets.
    const pkgJsonPath = join(ROOT, info.pkgDir, 'package.json')
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        files?: unknown
      }
      const pkgFiles = Array.isArray(pkg.files) ? pkg.files : []
      const hasWorkflowEntry = pkgFiles.some(
        entry =>
          entry === 'workflow' ||
          entry === 'workflow/' ||
          entry === 'workflow/bundled' ||
          entry === 'workflow/bundled/',
      )
      if (!hasWorkflowEntry) {
        console.error(
          `Platform package manifest ${pkgJsonPath} is missing "workflow/" or "workflow/bundled" in "files"`,
        )
        process.exit(1)
      }
    }
    console.log(`Copied ${copied} bundled workflow(s) to ${destDir}`)
  }
}

function copyClipboardImageToPlatformPkg(platformKey: string): void {
  // Only arm64 macOS has a vendored NSPasteboard helper today.
  if (platformKey !== 'darwin-arm64') return

  const info = PLATFORMS[platformKey]
  const binaryName = 'arm64-darwin'
  const src = join(ROOT, 'vendor', 'clipboard-image', binaryName)
  if (!existsSync(src)) {
    console.warn(`Vendored clipboard-image not found at ${src}, skipping.`)
    return
  }

  const destDir = join(ROOT, info.pkgDir, 'vendor', 'clipboard-image')
  const dest = join(destDir, binaryName)
  mkdirSync(destDir, { recursive: true })
  copyFileSync(src, dest)
  chmodSync(dest, 0o755)
  console.log(`Copied clipboard-image to ${dest}`)
}

const PE_MACHINE_X64 = 0x8664
const PE_MACHINE_ARM64 = 0xaa64

function readPeMachine(filePath: string): number | null {
  try {
    const buf = readFileSync(filePath)
    if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
      return null
    }
    const peOffset = buf.readUInt32LE(0x3c)
    if (
      peOffset + 6 > buf.length ||
      buf[peOffset] !== 0x50 ||
      buf[peOffset + 1] !== 0x45 ||
      buf[peOffset + 2] !== 0x00 ||
      buf[peOffset + 3] !== 0x00
    ) {
      return null
    }
    return buf.readUInt16LE(peOffset + 4)
  } catch {
    return null
  }
}

function copyWinSandboxToPlatformPkg(platformKey: string): void {
  if (!platformKey.startsWith('win32')) return

  const info = PLATFORMS[platformKey]
  if (!info) return

  const binaryName = 'srt-win.exe'
  const destDir = join(ROOT, info.pkgDir, 'vendor', 'win-sandbox')
  const dest = join(destDir, binaryName)
  const targetDir = join(ROOT, 'packages', 'win-sandbox-native', 'target')
  const expectedMachine =
    platformKey === 'win32-arm64' ? PE_MACHINE_ARM64 : PE_MACHINE_X64

  const archCandidates =
    platformKey === 'win32-arm64'
      ? [
          join(targetDir, 'aarch64-pc-windows-msvc', 'release', binaryName),
          join(targetDir, 'aarch64-pc-windows-gnullvm', 'release', binaryName),
          join(ROOT, 'vendor', 'win-sandbox', 'arm64-win32', binaryName),
        ]
      : [
          join(targetDir, 'x86_64-pc-windows-msvc', 'release', binaryName),
          join(targetDir, 'x86_64-pc-windows-gnu', 'release', binaryName),
          join(targetDir, 'x86_64-pc-windows-gnullvm', 'release', binaryName),
          join(ROOT, 'vendor', 'win-sandbox', 'x64-win32', binaryName),
        ]

  const sourceCandidates = [
    ...archCandidates,
    join(targetDir, 'release', binaryName),
    join(ROOT, 'dist', 'vendor', 'win-sandbox', binaryName),
    dest,
  ]
  const src = sourceCandidates.find(candidate => existsSync(candidate))
  if (!src) {
    console.warn(
      `Vendored win-sandbox-native (${binaryName}) not found for ${platformKey}, skipping.`,
    )
    return
  }

  const actualMachine = readPeMachine(src)
  if (actualMachine !== expectedMachine) {
    console.error(
      `PE architecture mismatch for ${platformKey} at ${src}: expected COFF Machine 0x${expectedMachine.toString(16)}, got ${actualMachine === null ? 'non-PE/invalid' : `0x${actualMachine.toString(16)}`}`,
    )
    process.exit(1)
  }

  if (resolve(src) === resolve(dest)) {
    console.log(`Vendored win-sandbox-native already present at ${dest}`)
    return
  }

  mkdirSync(destDir, { recursive: true })
  copyFileSync(src, dest)
  console.log(`Copied win-sandbox-native to ${dest}`)
}

/**
 * Fields that belong only to the monorepo workspace root.
 * Shipping them on the npm tarball confuses arborist (workspace/link
 * resolution) and can crash installs with:
 *   TypeError: Cannot read properties of null (reading 'edgesOut')
 * `'exports'` is also stripped because the published main tarball only ships
 * CLI wrapper files (`bin/claude.exe`, `install.cjs`, `cli-wrapper.cjs`) and
 * does not include `./src/...` TypeScript entrypoints.
 */
const MAIN_PKG_STRIP_FIELDS = [
  'workspaces',
  'exports',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'overrides',
  'resolutions',
  'packageManager',
  'lint-staged',
] as const

/**
 * Scripts that only make sense in the monorepo checkout.
 * Keep postinstall (binary placement) for consumers.
 */
const MAIN_PKG_STRIP_SCRIPTS = [
  'build',
  'build:compile',
  'dev',
  'dev:inspect',
  'prepublishOnly',
  'lint',
  'lint:fix',
  'format',
  'check',
  'check:fix',
  'prepare',
  'test',
  'check:bundle',
  'check:unused',
  'docs:dev',
  'typecheck',
  'precheck',
  'rcs',
] as const

/**
 * Publish the monorepo root as a clean consumer package.
 *
 * Must NOT run `npm publish` from the live monorepo root: even with a
 * temporarily rewritten package.json, arborist/npm may still see workspace
 * state and ship monorepo fields (observed on 2.7.3: workspaces still on
 * registry after in-place strip + bare `npm publish`). Always stage a
 * throwaway directory with only consumer files.
 */
function publishMainPackage(): void {
  const dryRunFlag = dryRun ? ['--dry-run'] : []
  const staging = join(ROOT, '.publish-main-staging')
  console.log(
    `\nPublishing main package from staging${dryRun ? ' (dry-run)' : ''}...`,
  )

  rmSync(staging, { recursive: true, force: true })
  mkdirSync(join(staging, 'bin'), { recursive: true })

  try {
    const original = readFileSync(join(ROOT, 'package.json'), 'utf8')
    const pkg = JSON.parse(original) as Record<string, unknown>

    for (const key of MAIN_PKG_STRIP_FIELDS) {
      delete pkg[key]
    }

    if (pkg.scripts && typeof pkg.scripts === 'object') {
      const scripts = { ...(pkg.scripts as Record<string, string>) }
      for (const name of MAIN_PKG_STRIP_SCRIPTS) {
        delete scripts[name]
      }
      // Consumer postinstall only — never husky/prepublish monorepo hooks.
      pkg.scripts = {
        postinstall: scripts.postinstall ?? 'node install.cjs',
      }
    }

    if (
      pkg.optionalDependencies &&
      typeof pkg.optionalDependencies === 'object'
    ) {
      const optionalDeps = {
        ...(pkg.optionalDependencies as Record<string, string>),
      }
      delete optionalDeps['doubaoime-asr']
      pkg.optionalDependencies = optionalDeps
    }

    pkg.files = [
      'bin/claude.exe',
      'install.cjs',
      'cli-wrapper.cjs',
      'README.md',
    ]

    if (
      pkg.workspaces ||
      pkg.exports ||
      pkg.dependencies ||
      pkg['lint-staged']
    ) {
      console.error(
        'Internal error: staged main package.json still has monorepo-only fields',
      )
      process.exit(1)
    }

    writeFileSync(
      join(staging, 'package.json'),
      `${JSON.stringify(pkg, null, 2)}\n`,
    )

    for (const rel of [
      'install.cjs',
      'cli-wrapper.cjs',
      'README.md',
    ] as const) {
      const src = join(ROOT, rel)
      if (!existsSync(src)) {
        console.error(`Missing ${rel} for main package publish`)
        process.exit(1)
      }
      copyFileSync(src, join(staging, rel))
    }
    if (process.platform !== 'win32') {
      chmodSync(join(staging, 'cli-wrapper.cjs'), 0o755)
    }

    const binStub = join(ROOT, 'bin', 'claude.exe')
    if (!existsSync(binStub)) {
      console.error('Missing bin/claude.exe stub for main package publish')
      process.exit(1)
    }
    copyFileSync(binStub, join(staging, 'bin', 'claude.exe'))
    if (process.platform !== 'win32') {
      chmodSync(join(staging, 'bin', 'claude.exe'), 0o755)
    }

    const result = Bun.spawnSync(
      ['npm', 'publish', '--access', 'public', ...dryRunFlag],
      { cwd: staging, stdio: ['inherit', 'inherit', 'inherit'] },
    )

    if (result.exitCode !== 0) {
      console.error('Publish failed for main @go-hare/claude-code')
      process.exit(1)
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function publishPkg(pkgDir: string): void {
  if (resolve(pkgDir) === resolve(ROOT)) {
    publishMainPackage()
    return
  }

  const dryRunFlag = dryRun ? ['--dry-run'] : []
  console.log(`\nPublishing ${pkgDir}${dryRun ? ' (dry-run)' : ''}...`)

  const result = Bun.spawnSync(
    ['npm', 'publish', '--access', 'public', ...dryRunFlag],
    { cwd: pkgDir, stdio: ['inherit', 'inherit', 'inherit'] },
  )

  if (result.exitCode !== 0) {
    console.error(`Publish failed for ${pkgDir}`)
    process.exit(1)
  }
}

function main() {
  if (mainOnly) {
    if (buildOnly) {
      console.error('--main-only cannot be combined with --build-only')
      process.exit(1)
    }
    publishMainPackage()
    console.log('\nDone.')
    return
  }

  const targetPlatform = platformArg || getCurrentPlatform()

  if (!publishOnly) {
    const outdir = process.env.CLAUDE_BUILD_OUTDIR || 'dist'
    const binaryPath = buildBinary(targetPlatform)
    if (!process.env.CLAUDE_BUILD_OUTDIR) {
      copyToPlatformPkg(binaryPath, targetPlatform)
      copyFunctionHooksWorkerToPlatformPkg(
        join(outdir, 'functionHooksWorker.js'),
        targetPlatform,
      )
      copyRipgrepToPlatformPkg(targetPlatform)
      copyAudioCaptureToPlatformPkg(targetPlatform)
      copyBundledWorkflowsToPlatformPkg(targetPlatform)
      copyClipboardImageToPlatformPkg(targetPlatform)
      copyWinSandboxToPlatformPkg(targetPlatform)
    }
    console.log(`\nBuild complete for ${targetPlatform}.`)
  }

  if (!buildOnly) {
    const info = PLATFORMS[targetPlatform]
    if (!info) {
      console.error(`Unknown platform: ${targetPlatform}`)
      process.exit(1)
    }
    if (publishOnly) {
      const outdir = process.env.CLAUDE_BUILD_OUTDIR || 'dist'
      copyFunctionHooksWorkerToPlatformPkg(
        join(outdir, 'functionHooksWorker.js'),
        targetPlatform,
      )
      copyRipgrepToPlatformPkg(targetPlatform)
      copyAudioCaptureToPlatformPkg(targetPlatform)
      copyBundledWorkflowsToPlatformPkg(targetPlatform)
      copyClipboardImageToPlatformPkg(targetPlatform)
      copyWinSandboxToPlatformPkg(targetPlatform)
    }
    publishPkg(join(ROOT, info.pkgDir))

    if (withMain) {
      publishPkg(ROOT)
    }
  }

  console.log('\nDone.')
}

main()
