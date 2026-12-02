#!/usr/bin/env bun
/**
 * 构建产物完整性检查脚本
 *
 * 检查 Bun.build({ splitting: true }) 输出的 dist/ 目录中是否存在：
 * 1. 引用了不存在的 chunk 文件（断链）
 * 2. 通过 __require() 或 import() 引用的第三方模块（非 Node.js 内置），在生产环境中会找不到
 * 3. 缺失的静态 import 依赖（跨 chunk 引用目标不存在）
 *
 * 用法：
 *   bun scripts/check-bundle-integrity.ts          # 检查当前 dist/
 *   bun scripts/check-bundle-integrity.ts ./dist    # 指定目录
 */

import { existsSync, readdirSync } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import ts from 'typescript'

// ─── 从 package.json 读取 dependencies 作为白名单 ────────────────
const __dirname = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(
  await readFile(join(__dirname, '..', 'package.json'), 'utf-8'),
)
const PKG_DEPS = new Set(Object.keys(pkg.dependencies ?? {}))

// ─── Node.js 内置模块白名单（显式固定列表；勿使用 Bun 运行时的 node:module builtinModules，因为 Bun 会混入 ws / undici） ──
const NODE_BUILTINS = new Set([
  '_http_agent',
  '_http_client',
  '_http_common',
  '_http_incoming',
  '_http_outgoing',
  '_http_server',
  '_stream_duplex',
  '_stream_passthrough',
  '_stream_readable',
  '_stream_transform',
  '_stream_wrap',
  '_stream_writable',
  '_tls_common',
  '_tls_wrap',
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'repl',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'sys',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
  'node:sea',
  'node:sqlite',
  'node:test',
])

function isNodeBuiltin(mod: string): boolean {
  if (NODE_BUILTINS.has(mod)) return true
  if (mod.startsWith('node:')) {
    return NODE_BUILTINS.has(mod.slice(5))
  }
  return false
}

// Bun 专用模块（仅在 Bun 运行时可用，Node.js 环境会失败）
const BUN_MODULES = new Set([
  'bun',
  'bun:ffi',
  'bun:jsc',
  'bun:sqlite',
  'bun:test',
  'bun:wrap',
])

function isBunOnlyModule(mod: string): boolean {
  return BUN_MODULES.has(mod) || mod.startsWith('bun:')
}

// macOS JXA / native 框架（通过 ObjC.import，非真正的 require）
const NATIVE_FRAMEWORKS = new Set([
  'AppKit',
  'CoreGraphics',
  'Foundation',
  'UIKit',
])

// ─── 模式 ──────────────────────────────────────────────────────────
// 匹配 import { ... } from "./chunk-xxxxx.js" 或 import"./chunk-xxxxx.js"
const STATIC_IMPORT_RE = /(?:from\s+|import\s+)"(\.\/[^"]+\.js)"/g
// 匹配 __require("xxx")
const REQUIRE_RE = /__require\("([^"]+)"\)/g
// 匹配 createRequire(...) 绑定的别名（如 var require2 = createRequire(import.meta.url)、req = createRequire(...)、nodeRequire = createRequire(...)）
const CREATE_REQUIRE_ALIAS_DEF_RE =
  /\b([A-Za-z_$][\w$]*)\s*=\s*(?:[\w$]+\.)?createRequire\s*\(/g

function buildNodeRequireRe(content: string): RegExp {
  const aliases = new Set<string>(['nodeRequire'])
  for (const m of content.matchAll(CREATE_REQUIRE_ALIAS_DEF_RE)) {
    if (m[1]) aliases.add(m[1])
  }
  const escaped = [...aliases].map(a =>
    a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  )
  return new RegExp(
    `\\b(?:${escaped.join('|')})\\(\\s*["']([^"']+)["']\\s*\\)`,
    'g',
  )
}

function findImportLine(lines: string[], mod: string): number {
  const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:from\\s+|import\\s+)["']${escaped}["']`)
  for (let idx = 0; idx < lines.length; idx++) {
    if (re.test(lines[idx]!)) return idx + 1
  }
  return 1
}

function findDynamicImportLine(lines: string[], mod: string): number {
  const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`import\\s*\\(\\s*["']${escaped}["']\\s*\\)`)
  for (let idx = 0; idx < lines.length; idx++) {
    if (re.test(lines[idx]!)) return idx + 1
  }
  return 1
}

function findUnguardedImportMetaDirLines(
  filePath: string,
  content: string,
): number[] {
  if (!content.includes('import.meta.dir')) return []
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const hitLines: number[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'dir' &&
      ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    ) {
      const parent = node.parent
      const guarded =
        ts.isTypeOfExpression(parent) ||
        (ts.isBinaryExpression(parent) &&
          parent.left === node &&
          (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) ||
        (ts.isConditionalExpression(parent) && parent.condition === node) ||
        (ts.isIfStatement(parent) && parent.expression === node)
      if (!guarded) {
        const line =
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        hitLines.push(line)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hitLines
}

function findRelativeWorkerTargets(
  filePath: string,
  content: string,
): Array<{ line: number; spec: string }> {
  if (!content.includes('Worker')) return []
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  )
  const hits: Array<{ line: number; spec: string }> = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      const callee = node.expression
      const isWorkerCtor =
        (ts.isIdentifier(callee) && callee.text === 'Worker') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Worker')
      if (isWorkerCtor) {
        const arg0 = node.arguments[0]!
        let relSpec: string | undefined
        if (
          ts.isStringLiteral(arg0) ||
          ts.isNoSubstitutionTemplateLiteral(arg0)
        ) {
          if (arg0.text.startsWith('./') || arg0.text.startsWith('../')) {
            relSpec = arg0.text
          }
        } else if (
          ts.isNewExpression(arg0) &&
          ts.isIdentifier(arg0.expression) &&
          arg0.expression.text === 'URL' &&
          arg0.arguments &&
          arg0.arguments.length >= 2
        ) {
          const urlArg = arg0.arguments[0]!
          const baseArg = arg0.arguments[1]!
          const isImportMetaUrl =
            ts.isPropertyAccessExpression(baseArg) &&
            baseArg.name.text === 'url' &&
            ts.isMetaProperty(baseArg.expression) &&
            baseArg.expression.keywordToken === ts.SyntaxKind.ImportKeyword
          if (
            isImportMetaUrl &&
            (ts.isStringLiteral(urlArg) ||
              ts.isNoSubstitutionTemplateLiteral(urlArg)) &&
            (urlArg.text.startsWith('./') || urlArg.text.startsWith('../'))
          ) {
            relSpec = urlArg.text
          }
        }
        if (relSpec) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          hits.push({ line, spec: relSpec })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

function hasAnyRipgrepBinary(ripgrepRoot: string): boolean {
  if (!existsSync(ripgrepRoot)) return false
  for (const entry of readdirSync(ripgrepRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const subdir = join(ripgrepRoot, entry.name)
    if (existsSync(join(subdir, 'rg')) || existsSync(join(subdir, 'rg.exe'))) {
      return true
    }
  }
  return false
}

interface Finding {
  type:
    | 'broken-chunk-ref'
    | 'broken-worker-ref'
    | 'missing-artifact'
    | 'third-party-require'
    | 'third-party-import'
    | 'third-party-static-import'
    | 'third-party-node-require'
    | 'bun-import-meta-dir'
    | 'optional-native-import'
    | 'bun-runtime-only'
  severity: 'error' | 'warning'
  file: string
  line: number
  module: string
  snippet: string
}

async function main() {
  const distDir = resolve(process.argv[2] || './dist')

  console.log(`\n🔍 检查构建产物完整性: ${distDir}\n`)

  // 1. 列出所有 chunk 文件
  let files: string[]
  try {
    files = (await readdir(distDir)).filter(f => f.endsWith('.js'))
  } catch {
    console.error(`❌ 无法读取目录: ${distDir}`)
    console.error('   请先运行 bun run build')
    process.exit(1)
  }

  const fileSet = new Set(files)
  console.log(`📦 找到 ${files.length} 个 JS 文件\n`)

  const findings: Finding[] = []

  const requiredFiles = [
    'functionHooksWorker.js',
    'workflow/bundled/deep-research.js',
    'workflow/bundled/code-review.js',
  ]
  for (const reqRel of requiredFiles) {
    if (!existsSync(join(distDir, reqRel))) {
      findings.push({
        type: 'missing-artifact',
        severity: 'error',
        file: reqRel,
        line: 1,
        module: reqRel,
        snippet: `Missing required build artifact: ${reqRel}`,
      })
    }
  }
  const ripgrepRoot = join(distDir, 'vendor', 'ripgrep')
  if (!hasAnyRipgrepBinary(ripgrepRoot)) {
    findings.push({
      type: 'missing-artifact',
      severity: 'error',
      file: 'vendor/ripgrep',
      line: 1,
      module: 'vendor/ripgrep',
      snippet: 'Missing vendored ripgrep binary under dist/vendor/ripgrep/',
    })
  }

  const transpiler = new Bun.Transpiler({ loader: 'js' })
  // 2. 逐文件扫描
  for (const file of files) {
    const filePath = join(distDir, file)
    const content = await readFile(filePath, 'utf-8')
    const lines = content.split('\n')
    const nodeRequireRe = buildNodeRequireRe(content)
    for (const dependency of transpiler.scanImports(
      content.replace(/^#![^\r\n]*/, ''),
    )) {
      const mod = dependency.path
      if (dependency.kind === 'import-statement') {
        if (mod.startsWith('.') || isNodeBuiltin(mod) || PKG_DEPS.has(mod)) {
          continue
        }
        const bunOnly = isBunOnlyModule(mod)
        findings.push({
          type: bunOnly ? 'bun-runtime-only' : 'third-party-static-import',
          severity: bunOnly ? 'warning' : 'error',
          file,
          line: findImportLine(lines, mod),
          module: mod,
          snippet: mod,
        })
        continue
      }
      // 2c. AST-level check for dynamic import("...") — avoids false positives
      // on diagnostic/template strings like `import("{0}")` inside bundled tools.
      if (dependency.kind === 'dynamic-import') {
        if (mod.startsWith('./') || mod.startsWith('../')) continue
        if (NATIVE_FRAMEWORKS.has(mod)) continue
        if (isNodeBuiltin(mod) || PKG_DEPS.has(mod)) continue
        const lineNum = findDynamicImportLine(lines, mod)
        const snippet = (lines[lineNum - 1] ?? mod).trim().slice(0, 120)
        if (isBunOnlyModule(mod)) {
          findings.push({
            type: 'bun-runtime-only',
            severity: 'warning',
            file,
            line: lineNum,
            module: mod,
            snippet,
          })
          continue
        }
        if (mod === '@napi-rs/keyring') {
          findings.push({
            type: 'optional-native-import',
            severity: 'warning',
            file,
            line: lineNum,
            module: mod,
            snippet,
          })
          continue
        }
        findings.push({
          type: 'third-party-import',
          severity: 'error',
          file,
          line: lineNum,
          module: mod,
          snippet,
        })
      }
    }

    // 2e. AST 检查未受保护的 Bun 专用 `import.meta.dir`（Node.js 下为 undefined）
    for (const lineNum of findUnguardedImportMetaDirLines(filePath, content)) {
      findings.push({
        type: 'bun-import-meta-dir',
        severity: 'error',
        file,
        line: lineNum,
        module: 'import.meta.dir',
        snippet: (lines[lineNum - 1] ?? 'import.meta.dir').trim().slice(0, 120),
      })
    }

    for (const workerHit of findRelativeWorkerTargets(filePath, content)) {
      const resolvedTarget = resolve(dirname(filePath), workerHit.spec)
      if (!existsSync(resolvedTarget)) {
        findings.push({
          type: 'broken-worker-ref',
          severity: 'error',
          file,
          line: workerHit.line,
          module: workerHit.spec,
          snippet: (lines[workerHit.line - 1] ?? workerHit.spec)
            .trim()
            .slice(0, 120),
        })
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const lineNum = i + 1

      // 2a. 检查静态 chunk 引用是否断链
      const staticImportMatches = line.matchAll(STATIC_IMPORT_RE)
      for (const m of staticImportMatches) {
        const ref = m[1]
        // 提取文件名部分（去掉 ./）
        const refFile = ref.replace(/^\.\//, '')
        if (!fileSet.has(refFile)) {
          findings.push({
            type: 'broken-chunk-ref',
            severity: 'error',
            file,
            line: lineNum,
            module: ref,
            snippet: line.trim().slice(0, 120),
          })
        }
      }

      // 2b. 检查 __require 中的第三方模块
      const requireMatches = line.matchAll(REQUIRE_RE)
      for (const m of requireMatches) {
        const mod = m[1]
        // 跳过 ObjC.import（JXA 语法，不是真正的 require）
        if (NATIVE_FRAMEWORKS.has(mod)) continue
        if (isNodeBuiltin(mod) || PKG_DEPS.has(mod)) continue
        if (isBunOnlyModule(mod)) {
          findings.push({
            type: 'bun-runtime-only',
            severity: 'warning',
            file,
            line: lineNum,
            module: mod,
            snippet: line.trim().slice(0, 120),
          })
          continue
        }
        // 第三方模块 — 在生产环境（全局 npm install）中找不到
        findings.push({
          type: 'third-party-require',
          severity: 'error',
          file,
          line: lineNum,
          module: mod,
          snippet: line.trim().slice(0, 120),
        })
      }

      // 2d. 检查 createRequire 绑定的别名（如 nodeRequire / require2 / req）中的第三方模块
      const nodeRequireMatches = line.matchAll(nodeRequireRe)
      for (const m of nodeRequireMatches) {
        const mod = m[1]
        if (NATIVE_FRAMEWORKS.has(mod)) continue
        if (isNodeBuiltin(mod) || PKG_DEPS.has(mod)) continue
        if (isBunOnlyModule(mod)) {
          findings.push({
            type: 'bun-runtime-only',
            severity: 'warning',
            file,
            line: lineNum,
            module: mod,
            snippet: line.trim().slice(0, 120),
          })
          continue
        }
        findings.push({
          type: 'third-party-node-require',
          severity: 'error',
          file,
          line: lineNum,
          module: mod,
          snippet: line.trim().slice(0, 120),
        })
      }
    }
  }

  // 3. 汇总报告
  const errors = findings.filter(f => f.severity === 'error')
  const warnings = findings.filter(f => f.severity === 'warning')

  // 按 type 分组
  const brokenRefs = errors.filter(f => f.type === 'broken-chunk-ref')
  const brokenWorkerRefs = errors.filter(f => f.type === 'broken-worker-ref')
  const missingArtifacts = errors.filter(f => f.type === 'missing-artifact')
  const thirdPartyRequires = errors.filter(
    f => f.type === 'third-party-require',
  )
  const thirdPartyImports = errors.filter(f => f.type === 'third-party-import')
  const thirdPartyNodeRequires = errors.filter(
    f => f.type === 'third-party-node-require',
  )
  const bunImportMetaDir = errors.filter(f => f.type === 'bun-import-meta-dir')
  const bunRuntimeOnly = warnings.filter(f => f.type === 'bun-runtime-only')

  if (missingArtifacts.length > 0) {
    console.log('❌ 缺失必需构建产物:')
    for (const f of missingArtifacts) {
      console.log(`   ${f.module} — ${f.snippet}`)
    }
    console.log()
  }

  if (brokenWorkerRefs.length > 0) {
    console.log('❌ 断裂的 Worker 相对路径引用:')
    for (const f of brokenWorkerRefs) {
      console.log(`   ${f.file}:${f.line} → ${f.module}`)
    }
    console.log()
  }

  if (brokenRefs.length > 0) {
    console.log('❌ 断裂的 chunk 引用（引用了不存在的文件）:')
    for (const f of brokenRefs) {
      console.log(`   ${f.file}:${f.line} → ${f.module}`)
    }
    console.log()
  }

  if (thirdPartyRequires.length > 0) {
    console.log('❌ 通过 __require() 引用的第三方模块（生产环境会找不到）:')
    const grouped = groupByModule(thirdPartyRequires)
    for (const [mod, items] of grouped) {
      console.log(`   "${mod}" — 出现 ${items.length} 次:`)
      for (const f of items.slice(0, 5)) {
        console.log(`     ${f.file}:${f.line}`)
      }
      if (items.length > 5) console.log(`     ... 还有 ${items.length - 5} 处`)
    }
    console.log()
  }

  for (const finding of errors.filter(
    f => f.type === 'third-party-static-import',
  )) {
    console.log(
      `Unbundled static import "${finding.module}" (${finding.file}:${finding.line}).`,
    )
  }

  if (thirdPartyImports.length > 0) {
    console.log('❌ 通过 import() 动态引用的第三方模块（生产环境会找不到）:')
    const grouped = groupByModule(thirdPartyImports)
    for (const [mod, items] of grouped) {
      console.log(`   "${mod}" — 出现 ${items.length} 次:`)
      for (const f of items.slice(0, 5)) {
        console.log(`     ${f.file}:${f.line}`)
      }
      if (items.length > 5) console.log(`     ... 还有 ${items.length - 5} 处`)
    }
    console.log()
  }

  if (thirdPartyNodeRequires.length > 0) {
    console.log(
      '❌ 通过 nodeRequire() 引用的第三方模块（绕过打包，生产环境会找不到）:',
    )
    const grouped = groupByModule(thirdPartyNodeRequires)
    for (const [mod, items] of grouped) {
      console.log(`   "${mod}" — 出现 ${items.length} 次:`)
      for (const f of items.slice(0, 5)) {
        console.log(`     ${f.file}:${f.line}`)
      }
      if (items.length > 5) console.log(`     ... 还有 ${items.length - 5} 处`)
    }
    console.log()
  }

  if (bunImportMetaDir.length > 0) {
    console.log(
      '❌ 未受保护的 Bun 专用 import.meta.dir（Node.js 下为 undefined）:',
    )
    for (const f of bunImportMetaDir) {
      console.log(`   ${f.file}:${f.line} — ${f.snippet}`)
    }
    console.log()
  }

  if (bunRuntimeOnly.length > 0) {
    console.log('⚠️  Bun 运行时专用模块（Node.js 环境会失败）:')
    const grouped = groupByModule(bunRuntimeOnly)
    for (const [mod, items] of grouped) {
      console.log(`   "${mod}" — 出现 ${items.length} 次`)
    }
    console.log()
  }

  for (const finding of warnings.filter(
    f => f.type === 'optional-native-import',
  )) {
    console.log(
      `Optional native dependency "${finding.module}" is not bundled; the vault falls back to encrypted file storage (${finding.file}:${finding.line}).`,
    )
  }

  // 4. 总结
  console.log('─'.repeat(50))
  if (errors.length === 0 && warnings.length === 0) {
    console.log('✅ 构建产物完整性检查通过，未发现问题。')
  } else {
    console.log(`📊 总计: ${errors.length} 个错误, ${warnings.length} 个警告`)
    if (errors.length > 0) {
      console.log(
        `\n💡 修复建议:
   - 第三方模块问题：在 build.ts 中通过 external 选项排除，或确保它们被正确打包到 chunk 中
   - 断链问题：检查 build 时是否有文件被意外删除或构建不完整
   - Bun 专用模块：确保运行时使用 bun 而非 node`,
      )
    }
  }

  process.exit(errors.length > 0 ? 1 : 0)
}

function groupByModule(items: Finding[]): Map<string, Finding[]> {
  const map = new Map<string, Finding[]>()
  for (const item of items) {
    const list = map.get(item.module) || []
    list.push(item)
    map.set(item.module, list)
  }
  // 按出现次数降序
  return new Map([...map.entries()].sort((a, b) => b[1].length - a[1].length))
}

main().catch(err => {
  console.error('Fatal error:', err)
  process.exit(2)
})
