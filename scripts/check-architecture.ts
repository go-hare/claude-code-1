#!/usr/bin/env bun
/**
 * 架构适应度护栏（Architecture Fitness Gate）
 *
 * 永久锁定核心架构红线，接入 CI（`bun run check:arch`）防止后续 PR 回退：
 *   [1] packages/* → src/ 跨界反向引用（静态值 + 静态类型 + 动态）必须为 0
 *   [2] 32 大核心子域内部静态值循环依赖（Tarjan SCC）必须为 0 + 全库跨子域 SCC 严格棘轮锁定（≤ 2）
 *   [3] 层间向上倒挂守卫（静态 + 动态全 0 违例）：
 *       - {src/utils, src/services, src/components, src/tools, src/commands, src/hooks} → src/cli 必须为 0
 *       - {src/utils, src/services, src/hooks} → src/commands 必须为 0
 *       - src/state → {src/components, src/services} 必须为 0
 *       - src/utils → src/dialog 必须为 0
 *       - src/types → src/(非 types) 静态值与动态引用必须为 0
 *       - 非 UI {src/utils, src/services}/**\/*.ts → src/components 必须为 0
 *       - src/bootstrap → src/utils 仅允许 3 个 L0 内核模块（sessionHost.ts / signal.ts / crypto.ts）
 *       - {src/utils, src/services}/**\/*.tsx → src/components 严格棘轮锁定既有 9 个 Ink JSX 渲染器
 *       - 动态向上倒挂边已清零（0/0，禁止新增任何动态向上边）
 *   [4] 非测试源文件行数硬上限（< 5,000 行，覆盖 src/ 与 packages/ 全量 CODE_EXTS）
 *   [5] 全库残留 `Auto-generated stub` 标记必须为 0（覆盖 src/ 与 packages/ 全量 CODE_EXTS）
 *   [6] 全库手写生产代码 `as any` / `as any[]`（AST 扫描，排除 `src/types/generated/`）必须为 0
 *
 * 用法：
 *   bun run check:arch
 *   bun run scripts/check-architecture.ts --quiet
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'

const ROOT = resolve(import.meta.dirname, '..')
const SRC_ROOT = join(ROOT, 'src')
const PACKAGES_ROOT = join(ROOT, 'packages')
const QUIET = process.argv.includes('--quiet')

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  'target',
  '__tests__',
  '__mocks__',
  'fixtures',
])

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])

const MAX_NON_TEST_FILE_LINES = 5000
const MAX_GLOBAL_SRC_SCCS = 2

const ZERO_SCC_SUBSYSTEMS = [
  'src/bootstrap',
  'src/bridge',
  'src/cli',
  'src/commands',
  'src/components',
  'src/daemon',
  'src/dialog',
  'src/engine',
  'src/hooks',
  'src/query',
  'src/queryEngine',
  'src/remote',
  'src/screens',
  'src/self-hosted-runner',
  'src/services',
  'src/skills',
  'src/state',
  'src/tasks',
  'src/tools',
  'src/utils/auth',
  'src/utils/bash',
  'src/utils/collapseReadSearch',
  'src/utils/hooks',
  'src/utils/model',
  'src/utils/permissions',
  'src/utils/plugins',
  'src/utils/sandbox',
  'src/utils/sessionStorage',
  'src/utils/settings',
  'src/utils/storageV5',
  'src/utils/worktree',
  'src/workflow',
] as const

const ALLOWED_BOOTSTRAP_TO_UTILS = new Set([
  'src/utils/sessionHost.ts',
  'src/utils/signal.ts',
  // 2-line L0 leaf providing the package.json "browser" swap point for node:crypto
  'src/utils/crypto.ts',
])

/**
 * 既有合法的 Ink JSX 渲染器白名单（棘轮锁定，共 9 个：禁止新增任何 utils/services → components 依赖）。
 */
const ALLOWED_TSX_TO_COMPONENTS = new Set([
  'src/services/mcpServerApproval.tsx',
  'src/utils/claudeInChrome/toolRendering.tsx',
  'src/utils/computerUse/toolRendering.tsx',
  'src/utils/exportRenderer.tsx',
  'src/utils/preflightChecks.tsx',
  'src/utils/processUserInput/processBashCommand.tsx',
  'src/utils/statusNoticeDefinitions.tsx',
  'src/utils/swarm/It2SetupPrompt.tsx',
  'src/utils/teleport.tsx',
])

/**
 * 动态向上倒挂依赖白名单（已全部清零，严格锁死为 0：禁止新增任何动态向上边）。
 */
const ALLOWED_DYNAMIC_UPWARD_EDGES = new Set<string>([])

function countLines(content: string): number {
  return (
    (content.match(/\n/g)?.length ?? 0) +
    (content.length > 0 && !content.endsWith('\n') ? 1 : 0)
  )
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function isTestOrDts(name: string): boolean {
  return (
    name.endsWith('.d.ts') ||
    name.endsWith('.d.mts') ||
    name.endsWith('.d.cts') ||
    name.includes('.test.') ||
    name.includes('.spec.')
  )
}

function walkProdFiles(dir: string, exts: Set<string>, out: string[]): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkProdFiles(join(dir, entry.name), exts, out)
    } else if (entry.isFile()) {
      if (isTestOrDts(entry.name)) continue
      if (!exts.has(extname(entry.name))) continue
      out.push(join(dir, entry.name))
    }
  }
}

type ModuleEdges = {
  staticValueSpecs: string[]
  staticTypeSpecs: string[]
  dynamicSpecs: string[]
  asAnyLines: number[]
}

function isAnyCastType(typeNode: ts.TypeNode): boolean {
  return (
    typeNode.kind === ts.SyntaxKind.AnyKeyword ||
    (ts.isArrayTypeNode(typeNode) &&
      typeNode.elementType.kind === ts.SyntaxKind.AnyKeyword)
  )
}

function extractModuleEdges(filePath: string, content: string): ModuleEdges {
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
  )
  const staticValueSpecs: string[] = []
  const staticTypeSpecs: string[] = []
  const dynamicSpecs: string[] = []
  const asAnyLines: number[] = []

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue
      const spec = stmt.moduleSpecifier.text
      const clause = stmt.importClause
      if (!clause) {
        // side-effect import: `import './foo.js'`
        staticValueSpecs.push(spec)
        continue
      }
      if (clause.isTypeOnly) {
        staticTypeSpecs.push(spec)
        continue
      }
      const hasDefault = Boolean(clause.name)
      const bindings = clause.namedBindings
      let hasValueBinding = hasDefault
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) {
          hasValueBinding = true
        } else if (ts.isNamedImports(bindings)) {
          if (bindings.elements.some(el => !el.isTypeOnly)) {
            hasValueBinding = true
          }
        }
      }
      if (hasValueBinding) {
        staticValueSpecs.push(spec)
      } else {
        staticTypeSpecs.push(spec)
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
        continue
      }
      const spec = stmt.moduleSpecifier.text
      if (stmt.isTypeOnly) {
        staticTypeSpecs.push(spec)
        continue
      }
      const clause = stmt.exportClause
      if (!clause || ts.isNamespaceExport(clause)) {
        staticValueSpecs.push(spec)
      } else if (ts.isNamedExports(clause)) {
        if (clause.elements.some(el => !el.isTypeOnly)) {
          staticValueSpecs.push(spec)
        } else {
          staticTypeSpecs.push(spec)
        }
      }
    }
  }

  // Walk AST for `import('...')`, `require('...')`, `import.meta.require('...')`,
  // `import x = require('...')`, and `import('...').Type`
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      const spec = node.moduleReference.expression.text
      if (node.isTypeOnly) {
        staticTypeSpecs.push(spec)
      } else {
        staticValueSpecs.push(spec)
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      staticTypeSpecs.push(node.argument.literal.text)
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0]
      if (
        firstArg &&
        (ts.isStringLiteral(firstArg) ||
          ts.isNoSubstitutionTemplateLiteral(firstArg))
      ) {
        const expr = node.expression
        const isMetaRequire =
          (ts.isPropertyAccessExpression(expr) &&
            ts.isMetaProperty(expr.expression) &&
            expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
            expr.name.text === 'require') ||
          (ts.isElementAccessExpression(expr) &&
            ts.isMetaProperty(expr.expression) &&
            expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
            ts.isStringLiteral(expr.argumentExpression) &&
            expr.argumentExpression.text === 'require')
        if (
          expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require') ||
          isMetaRequire
        ) {
          dynamicSpecs.push(firstArg.text)
        }
      }
    } else if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      isAnyCastType(node.type)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      asAnyLines.push(line)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return { staticValueSpecs, staticTypeSpecs, dynamicSpecs, asAnyLines }
}

function resolveToKnownFile(
  fromFile: string,
  spec: string,
  knownFiles: Set<string>,
): string | null {
  let base: string
  if (spec.startsWith('src/')) {
    base = normalize(join(ROOT, spec))
  } else if (spec.startsWith('.')) {
    base = normalize(join(dirname(fromFile), spec))
  } else {
    return null
  }

  const cands: string[] = []
  if (/\.(m|c)?jsx?$/.test(base)) {
    const stem = base.replace(/\.(m|c)?jsx?$/, '')
    cands.push(
      `${stem}.ts`,
      `${stem}.tsx`,
      base,
      join(stem, 'index.ts'),
      join(stem, 'index.tsx'),
      join(stem, 'index.js'),
      join(stem, 'index.jsx'),
    )
  } else {
    cands.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}.mjs`,
      `${base}.cjs`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
      join(base, 'index.js'),
      join(base, 'index.jsx'),
    )
  }

  for (const c of cands) {
    if (knownFiles.has(c)) return c
  }
  return null
}

function resolveAnyPath(fromFile: string, spec: string): string | null {
  if (spec.startsWith('src/')) {
    return normalize(join(ROOT, spec))
  }
  if (spec.startsWith('.')) {
    return normalize(join(dirname(fromFile), spec))
  }
  return null
}

function isUnderSrcRoot(resolved: string | null): boolean {
  return Boolean(
    resolved &&
      (resolved === SRC_ROOT ||
        resolved.startsWith(`${SRC_ROOT}/`) ||
        resolved.startsWith(`${SRC_ROOT}\\`)),
  )
}

function classifyUpwardEdge(srcRel: string, tgtRel: string): string | null {
  const srcParts = srcRel.split('/')
  const srcTop = `${srcParts[0]}/${srcParts[1]}`
  const tgtParts = tgtRel.split('/')
  const tgtTop = `${tgtParts[0]}/${tgtParts[1]}`
  const isTsx = srcRel.endsWith('.tsx')

  if (
    (srcTop === 'src/utils' ||
      srcTop === 'src/services' ||
      srcTop === 'src/components' ||
      srcTop === 'src/tools' ||
      srcTop === 'src/commands' ||
      srcTop === 'src/hooks') &&
    tgtTop === 'src/cli'
  ) {
    return `${srcTop} -> src/cli`
  }
  if (
    (srcTop === 'src/utils' ||
      srcTop === 'src/services' ||
      srcTop === 'src/hooks') &&
    tgtTop === 'src/commands'
  ) {
    return `${srcTop} -> src/commands`
  }
  if (
    srcTop === 'src/state' &&
    (tgtTop === 'src/components' || tgtTop === 'src/services')
  ) {
    return `src/state -> ${tgtTop}`
  }
  if (srcTop === 'src/utils' && tgtTop === 'src/dialog') {
    return 'src/utils -> src/dialog'
  }
  if (srcTop === 'src/types' && tgtTop !== 'src/types') {
    return `src/types -> ${tgtTop}`
  }
  if (
    (srcTop === 'src/utils' || srcTop === 'src/services') &&
    tgtTop === 'src/components'
  ) {
    if (!isTsx) {
      return `non-UI ${srcTop} -> src/components`
    }
    if (!ALLOWED_TSX_TO_COMPONENTS.has(srcRel)) {
      return `new TSX ${srcTop} -> src/components`
    }
  }
  if (
    srcTop === 'src/bootstrap' &&
    tgtTop === 'src/utils' &&
    !ALLOWED_BOOTSTRAP_TO_UTILS.has(tgtRel)
  ) {
    return 'src/bootstrap -> src/utils'
  }
  return null
}

function findSccs(nodes: string[], adj: Map<string, Set<string>>): string[][] {
  let index = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const sccs: string[][] = []

  const strongconnect = (v: string): void => {
    indices.set(v, index)
    lowlink.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = []
      while (true) {
        const w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length > 1) {
        sccs.push(comp.sort())
      }
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) {
      strongconnect(v)
    }
  }
  return sccs
}

function main(): void {
  const srcFiles: string[] = []
  walkProdFiles(SRC_ROOT, CODE_EXTS, srcFiles)
  srcFiles.sort()

  const pkgFiles: string[] = []
  walkProdFiles(PACKAGES_ROOT, CODE_EXTS, pkgFiles)
  pkgFiles.sort()

  const srcSet = new Set(srcFiles)

  // Parse all src/ production files once
  const srcEdges = new Map<string, ModuleEdges>()
  const oversizedFiles: Array<{ rel: string; lines: number }> = []
  const stubFiles: string[] = []
  const asAnyViolations: Array<{ rel: string; line: number }> = []

  for (const fp of srcFiles) {
    const content = readFileSync(fp, 'utf8')
    const edges = extractModuleEdges(fp, content)
    srcEdges.set(fp, edges)
    const rel = toPosix(relative(ROOT, fp))
    const lines = countLines(content)
    if (lines >= MAX_NON_TEST_FILE_LINES) {
      oversizedFiles.push({ rel, lines })
    }
    if (content.includes('Auto-generated stub')) {
      stubFiles.push(rel)
    }
    if (!rel.startsWith('src/types/generated/')) {
      for (const line of edges.asAnyLines) {
        asAnyViolations.push({ rel, line })
      }
    }
  }

  // [1] packages/* → src/ (static value + static type + dynamic) + oversized/stub/as-any checks
  const pkgBackImports: Array<{ rel: string; kind: string; spec: string }> = []
  for (const fp of pkgFiles) {
    if (!statSync(fp).isFile()) continue
    const content = readFileSync(fp, 'utf8')
    const rel = toPosix(relative(ROOT, fp))
    const lines = countLines(content)
    if (lines >= MAX_NON_TEST_FILE_LINES) {
      oversizedFiles.push({ rel, lines })
    }
    if (content.includes('Auto-generated stub')) {
      stubFiles.push(rel)
    }
    const { staticValueSpecs, staticTypeSpecs, dynamicSpecs, asAnyLines } =
      extractModuleEdges(fp, content)
    for (const line of asAnyLines) {
      asAnyViolations.push({ rel, line })
    }
    for (const spec of staticValueSpecs) {
      if (isUnderSrcRoot(resolveAnyPath(fp, spec))) {
        pkgBackImports.push({ rel, kind: 'static', spec })
      }
    }
    for (const spec of staticTypeSpecs) {
      if (isUnderSrcRoot(resolveAnyPath(fp, spec))) {
        pkgBackImports.push({ rel, kind: 'type', spec })
      }
    }
    for (const spec of dynamicSpecs) {
      if (isUnderSrcRoot(resolveAnyPath(fp, spec))) {
        pkgBackImports.push({ rel, kind: 'dynamic', spec })
      }
    }
  }

  // Build resolved static-value and dynamic adjacency maps across src/
  const globalAdj = new Map<string, Set<string>>()
  const dynamicAdj = new Map<string, Set<string>>()
  for (const fp of srcFiles) {
    const edges = srcEdges.get(fp)!
    const staticTgts = new Set<string>()
    for (const spec of edges.staticValueSpecs) {
      const resolved = resolveToKnownFile(fp, spec, srcSet)
      if (resolved && resolved !== fp) {
        staticTgts.add(resolved)
      }
    }
    globalAdj.set(fp, staticTgts)

    const dynTgts = new Set<string>()
    for (const spec of edges.dynamicSpecs) {
      const resolved = resolveToKnownFile(fp, spec, srcSet)
      if (resolved && resolved !== fp) {
        dynTgts.add(resolved)
      }
    }
    dynamicAdj.set(fp, dynTgts)
  }

  // [2] 32 core subsystems internal static-value SCC = 0
  const subsystemCycles: Array<{ dir: string; cycles: string[][] }> = []
  for (const relDir of ZERO_SCC_SUBSYSTEMS) {
    const absDir = join(ROOT, relDir)
    const members = srcFiles.filter(
      fp => fp.startsWith(`${absDir}/`) || fp.startsWith(`${absDir}\\`),
    )
    const memberSet = new Set(members)
    const subAdj = new Map<string, Set<string>>()
    for (const fp of members) {
      const filtered = new Set<string>()
      for (const tgt of globalAdj.get(fp) ?? []) {
        if (memberSet.has(tgt)) filtered.add(tgt)
      }
      subAdj.set(fp, filtered)
    }
    const sccs = findSccs(members, subAdj)
    if (sccs.length > 0) {
      subsystemCycles.push({
        dir: relDir,
        cycles: sccs.map(c => c.map(p => toPosix(relative(ROOT, p)))),
      })
    }
  }

  // [3] Upward layer-inversion checks (static = 0, dynamic = strict ratchet)
  const layerViolations: string[] = []
  const observedDynamicUpward = new Set<string>()
  for (const fp of srcFiles) {
    const srcRel = toPosix(relative(ROOT, fp))

    for (const tgt of globalAdj.get(fp) ?? []) {
      const tgtRel = toPosix(relative(ROOT, tgt))
      const rule = classifyUpwardEdge(srcRel, tgtRel)
      if (rule) {
        layerViolations.push(`[${rule}] ${srcRel} -> ${tgtRel}`)
      }
    }

    for (const tgt of dynamicAdj.get(fp) ?? []) {
      const tgtRel = toPosix(relative(ROOT, tgt))
      const rule = classifyUpwardEdge(srcRel, tgtRel)
      if (rule) {
        const pair = `${srcRel} -> ${tgtRel}`
        observedDynamicUpward.add(pair)
        if (!ALLOWED_DYNAMIC_UPWARD_EDGES.has(pair)) {
          layerViolations.push(`[dynamic ${rule}] ${pair}`)
        }
      }
    }
  }

  const globalSccs = findSccs(srcFiles, globalAdj)
  const globalSccOverflow = Math.max(0, globalSccs.length - MAX_GLOBAL_SRC_SCCS)

  const staleDynamicRatchet = [...ALLOWED_DYNAMIC_UPWARD_EDGES]
    .filter(pair => !observedDynamicUpward.has(pair))
    .sort()

  const totalErrors =
    pkgBackImports.length +
    subsystemCycles.reduce((acc, s) => acc + s.cycles.length, 0) +
    globalSccOverflow +
    layerViolations.length +
    oversizedFiles.length +
    stubFiles.length +
    asAnyViolations.length

  if (!QUIET || totalErrors > 0) {
    console.log(
      `架构适应度体检 — src 生产文件 ${srcFiles.length} 个 · packages 源码文件 ${pkgFiles.length} 个 · 护栏子域 ${ZERO_SCC_SUBSYSTEMS.length} 个\n`,
    )
    console.log(
      `[1] packages/* → src/ 跨界反向引用 (静态值+类型+动态): ${pkgBackImports.length}`,
    )
    for (const hit of pkgBackImports) {
      console.log(`      ✗ [${hit.kind}] ${hit.rel} → ${hit.spec}`)
    }

    const totalSubCycles = subsystemCycles.reduce(
      (acc, s) => acc + s.cycles.length,
      0,
    )
    console.log(
      `[2] ${ZERO_SCC_SUBSYSTEMS.length} 大核心子域内部静态值循环 (SCC): ${totalSubCycles} · 全库跨子域 SCC 棘轮: ${globalSccs.length}/${MAX_GLOBAL_SRC_SCCS}`,
    )
    for (const s of subsystemCycles) {
      for (const c of s.cycles) {
        console.log(`      ✗ ${s.dir} (${c.length} 文件): ${c.join(' ↔ ')}`)
      }
    }
    if (globalSccOverflow > 0) {
      for (const c of globalSccs) {
        const sample = c
          .slice(0, 5)
          .map(p => toPosix(relative(ROOT, p)))
          .join(' ↔ ')
        console.log(`      ✗ [global SCC ${c.length} 文件] ${sample}`)
      }
    }

    console.log(
      `[3] 层间向上倒挂依赖违例 (动态棘轮 ${observedDynamicUpward.size}/${ALLOWED_DYNAMIC_UPWARD_EDGES.size}): ${layerViolations.length}`,
    )
    for (const v of layerViolations) {
      console.log(`      ✗ ${v}`)
    }
    if (staleDynamicRatchet.length > 0) {
      console.log(
        `      ℹ 动态棘轮可收缩（已清理 ${staleDynamicRatchet.length} 条）：`,
      )
      for (const pair of staleDynamicRatchet) {
        console.log(`        - ${pair}`)
      }
    }

    console.log(
      `[4] 非测试单文件超过 ${MAX_NON_TEST_FILE_LINES} 行上限: ${oversizedFiles.length}`,
    )
    for (const f of oversizedFiles) {
      console.log(`      ✗ ${f.rel} (${f.lines} 行)`)
    }

    console.log(`[5] 残留 Auto-generated stub 标记: ${stubFiles.length}`)
    for (const f of stubFiles) {
      console.log(`      ✗ ${f}`)
    }

    console.log(
      `[6] 手写生产代码 as any / as any[] (AST): ${asAnyViolations.length}`,
    )
    for (const hit of asAnyViolations) {
      console.log(`      ✗ ${hit.rel}:${hit.line}`)
    }

    console.log(
      totalErrors === 0
        ? '\n通过：全部 6 项架构红线均为 0 违例。'
        : `\n失败：发现 ${totalErrors} 项架构红线违例。`,
    )
  }

  process.exit(totalErrors === 0 ? 0 : 1)
}

main()
