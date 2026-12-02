import { chmodSync, existsSync, rmSync } from 'fs'
import { cp, mkdir, readdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { getMacroDefines } from './scripts/defines.ts'
import { DEFAULT_BUILD_FEATURES } from './scripts/defines.ts'

const outdir = process.env.CLAUDE_BUILD_OUTDIR || 'dist'

// Step 1: Clean output directory
rmSync(outdir, { recursive: true, force: true })

// Collect FEATURE_* env vars → Bun.build features
const envFeatures = Object.keys(process.env)
  .filter(k => k.startsWith('FEATURE_'))
  .map(k => k.replace('FEATURE_', ''))
const features = [...new Set([...DEFAULT_BUILD_FEATURES, ...envFeatures])]

const result = await Bun.build({
  entrypoints: [
    'src/entrypoints/cli.tsx',
    'src/utils/plugins/functionHooksWorker.ts',
  ],
  outdir,
  naming: {
    entry: '[name].[ext]',
  },
  target: 'node',
  splitting: true,
  sourcemap: 'linked',
  define: {
    ...getMacroDefines(),
    // React production mode — eliminates _debugStack Error objects
    // (6,889 objects × ~1.7KB = 12MB in development builds) and removes
    // prop-type / key warnings not useful in a production CLI tool.
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  features,
})

if (!result.success) {
  console.error('Build failed:')
  for (const log of result.logs) {
    console.error(log)
  }
  process.exit(1)
}

// Step 3: Post-process — replace Bun-only `import.meta.require` with Node.js compatible version
const files = await readdir(outdir)
const IMPORT_META_REQUIRE = 'var __require = import.meta.require;'
const COMPAT_REQUIRE = `var __require = typeof import.meta.require === "function" ? import.meta.require : (await import("module")).createRequire(import.meta.url);`

let patched = 0
for (const file of files) {
  if (!file.endsWith('.js')) continue
  const filePath = join(outdir, file)
  const content = await readFile(filePath, 'utf-8')
  if (content.includes(IMPORT_META_REQUIRE)) {
    await writeFile(
      filePath,
      content.replaceAll(IMPORT_META_REQUIRE, COMPAT_REQUIRE),
    )
    patched++
  }
}

// Also patch unguarded globalThis.Bun destructuring from third-party deps
// (e.g. @anthropic-ai/sandbox-runtime) so Node.js doesn't crash at import time.
let bunPatched = 0
const BUN_DESTRUCTURE = /var \{([^}]+)\} = globalThis\.Bun;?/g
const BUN_DESTRUCTURE_SAFE =
  'var {$1} = typeof globalThis.Bun !== "undefined" ? globalThis.Bun : {};'
for (const file of files) {
  if (!file.endsWith('.js')) continue
  const filePath = join(outdir, file)
  const content = await readFile(filePath, 'utf-8')
  BUN_DESTRUCTURE.lastIndex = 0
  if (BUN_DESTRUCTURE.test(content)) {
    BUN_DESTRUCTURE.lastIndex = 0
    await writeFile(
      filePath,
      content.replace(BUN_DESTRUCTURE, BUN_DESTRUCTURE_SAFE),
    )
    bunPatched++
  }
}
BUN_DESTRUCTURE.lastIndex = 0

console.log(
  `Bundled ${result.outputs.length} files to ${outdir}/ (patched ${patched} for import.meta.require, ${bunPatched} for Bun destructure)`,
)

// Step 4: Copy native .node addon files (audio-capture) and vendored binaries (ripgrep)
const audioCaptureDir = join(outdir, 'vendor', 'audio-capture')
await cp('vendor/audio-capture', audioCaptureDir, { recursive: true })
console.log(`Copied vendor/audio-capture/ → ${audioCaptureDir}/`)

const ripgrepDir = join(outdir, 'vendor', 'ripgrep')
let copiedRipgrep = false
for (const ripgrepSrc of ['vendor/ripgrep', 'src/utils/vendor/ripgrep']) {
  if (existsSync(ripgrepSrc)) {
    await cp(ripgrepSrc, ripgrepDir, { recursive: true, force: true })
    console.log(`Copied ${ripgrepSrc}/ → ${ripgrepDir}/`)
    copiedRipgrep = true
  }
}
if (!copiedRipgrep) {
  console.warn(
    'Warning: neither vendor/ripgrep/ nor src/utils/vendor/ripgrep/ found; skipping vendored ripgrep copy',
  )
}

const clipboardImageDir = join(outdir, 'vendor', 'clipboard-image')
await cp('vendor/clipboard-image', clipboardImageDir, { recursive: true })
console.log(`Copied vendor/clipboard-image/ → ${clipboardImageDir}/`)

const bundledWorkflowDir = join(outdir, 'workflow', 'bundled')
await mkdir(bundledWorkflowDir, { recursive: true })
for (const script of ['deep-research.js', 'code-review.js']) {
  const srcScript = join('src', 'workflow', 'bundled', script)
  if (existsSync(srcScript)) {
    await cp(srcScript, join(bundledWorkflowDir, script))
  }
}
console.log(`Copied src/workflow/bundled/*.js → ${bundledWorkflowDir}/`)

const claudeCodeModsSrc = 'vendor/claude-code-mods'
const claudeCodeModsDir = join(outdir, 'vendor', 'claude-code-mods')
if (existsSync(claudeCodeModsSrc)) {
  await cp(claudeCodeModsSrc, claudeCodeModsDir, { recursive: true })
  console.log(`Copied ${claudeCodeModsSrc}/ → ${claudeCodeModsDir}/`)
}

// Copy optional win-sandbox-native Windows PE binary (`srt-win.exe`) ONLY — never
// ship non-Windows macOS/Linux `srt-win` binaries into `dist/vendor/win-sandbox/`.
const winSandboxDir = join(outdir, 'vendor', 'win-sandbox')
const staleNonPeBin = join(winSandboxDir, 'srt-win')
if (existsSync(staleNonPeBin)) {
  rmSync(staleNonPeBin, { force: true })
}
const isWinArm64 = process.platform === 'win32' && process.arch === 'arm64'
const winSandboxCandidates = isWinArm64
  ? [
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'aarch64-pc-windows-msvc',
        'release',
        'srt-win.exe',
      ),
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'aarch64-pc-windows-gnullvm',
        'release',
        'srt-win.exe',
      ),
      join('vendor', 'win-sandbox', 'arm64-win32', 'srt-win.exe'),
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'release',
        'srt-win.exe',
      ),
    ]
  : [
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'x86_64-pc-windows-msvc',
        'release',
        'srt-win.exe',
      ),
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'x86_64-pc-windows-gnu',
        'release',
        'srt-win.exe',
      ),
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'x86_64-pc-windows-gnullvm',
        'release',
        'srt-win.exe',
      ),
      join('vendor', 'win-sandbox', 'x64-win32', 'srt-win.exe'),
      join(
        'packages',
        'win-sandbox-native',
        'target',
        'release',
        'srt-win.exe',
      ),
    ]
const srcPath = winSandboxCandidates.find(candidate => existsSync(candidate))
if (srcPath && existsSync(srcPath)) {
  const header = await readFile(srcPath)
  const hasPeMzMagic =
    header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a
  if (!hasPeMzMagic) {
    console.warn(
      `Skipping invalid non-PE win-sandbox-native binary at ${srcPath} (missing MZ header)`,
    )
  } else {
    const destPath = join(winSandboxDir, 'srt-win.exe')
    await mkdir(winSandboxDir, { recursive: true })
    await cp(srcPath, destPath)
    console.log(`Copied win-sandbox-native → ${destPath}`)
  }
}

// Step 5: Generate cli-bun and cli-node executable entry points
const cliBun = join(outdir, 'cli-bun.js')
const cliNode = join(outdir, 'cli-node.js')

await writeFile(cliBun, '#!/usr/bin/env bun\nimport "./cli.js"\n')

await writeFile(cliNode, '#!/usr/bin/env node\nimport "./cli.js"\n')

// Make both executable
chmodSync(cliBun, 0o755)
chmodSync(cliNode, 0o755)

console.log(`Generated ${cliBun} (shebang: bun) and ${cliNode} (shebang: node)`)
