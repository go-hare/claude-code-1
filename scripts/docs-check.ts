#!/usr/bin/env bun
/**
 * 文档站体检。防止 docs/ 再次腐烂成和代码脱节的状态。
 *
 * 检查五件事：
 *  1. docs.json 导航引用的页面文件都存在
 *  2. 已发布页面里的 `代码路径` 引用都能解析到真实文件
 *  3. `路径:行号` 形式的引用行号没有越界
 *  4. 哪些文档文件不在导航里（孤儿页，仅提示不算失败）
 *  5. Feature flag 文档同步（scripts/defines.ts、生产源码调用点、feature-flags.mdx、CLAUDE.md）
 *
 * 用法:
 *   bun scripts/docs-check.ts                # 人读的报告
 *   bun scripts/docs-check.ts --quiet        # 只在有问题时输出
 *   bun scripts/docs-check.ts --update-flags # 自动刷新 feature-flags.mdx 的自动生成表后复核
 *
 * 退出码非 0 表示 1–3 或 5 里有失败项。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { DEFAULT_BUILD_FEATURES } from './defines.ts'

/** 冻结归档：不该跟随代码演进而改写。 */
const ARCHIVE_DIRS = new Set(['upstream-extraction', 'superpowers'])
const ASSET_DIRS = new Set(['images', 'logo', 'diagrams'])
const SKIP_SCAN_DIRS = new Set(['node_modules', 'dist', '.git', 'target'])

const FEATURE_FLAGS_DOC = 'docs/internals/feature-flags.mdx'
const CLAUDE_MD = 'CLAUDE.md'
const FLAGS_START_MARKER = '{/* AUTO-FEATURE-FLAGS:START */}'
const FLAGS_END_MARKER = '{/* AUTO-FEATURE-FLAGS:END */}'

/**
 * 有意提及"已不存在"的路径。这类引用是正文论点本身（"这个文件已被删除"），
 * 改写反而会让句子变错，所以从失效判定里豁免。
 */
const KNOWN_ABSENT = new Map([
  [
    'scripts/health-check.ts',
    '脚本不存在；`bun run health` 已从 package.json 删除。文档若仍提及该路径，记录的是历史坑',
  ],
  [
    'scripts/production-test.ts',
    '脚本不存在；`bun run test:production*` 已从 package.json 删除',
  ],
  [
    'src/migrations/migrateAutoUpdatesToSettings.ts',
    '已删除，逻辑并入 config.ts；auto-updater 页在说明这次搬迁',
  ],
  [
    'src/commands/ultraplan',
    'densable 2.1.222 #21 产品拆除；命令/对话框已删除，不是残留门',
  ],
  [
    'src/commands/ultraplan.tsx',
    'densable 2.1.222 #21 产品拆除；autofix-pr 页仍作历史模板对照',
  ],
  ['src/components/ultraplan', 'densable 2.1.222 #21 产品拆除'],
  [
    'src/utils/ultraplan',
    'densable 2.1.222 #21 产品拆除；ultracode/ultrareview keyword 迁到 workflowKeyword.ts',
  ],
])

const quiet = process.argv.includes('--quiet')
const updateFlags = process.argv.includes('--update-flags')
const out: string[] = []
const log = (line = '') => out.push(line)

type FeatureCallStats = {
  calls: number
  files: Set<string>
}

type DocFlagRow = {
  state: 'ON' | 'OFF'
  calls: number
  files: number
  desc: string
}

type ParsedFeatureFlagsDoc = {
  hasMarkers: boolean
  startIdx: number
  endIdx: number
  rows: Map<string, DocFlagRow>
  duplicates: string[]
  statedDefaultCount: number | null
  statedSectionOnCount: number | null
  statedSectionOffCount: number | null
}

function hasDeclareModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false
  return (
    ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword) ??
    false
  )
}

function collectBindingNames(
  name: ts.BindingName,
  tracked: ReadonlySet<string>,
  out: Set<string>,
): void {
  if (ts.isIdentifier(name)) {
    if (tracked.has(name.text)) out.add(name.text)
  } else if (
    ts.isObjectBindingPattern(name) ||
    ts.isArrayBindingPattern(name)
  ) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, tracked, out)
      }
    }
  }
}

function isFunctionLikeScope(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node) ||
    ts.isModuleDeclaration(node)
  )
}

function collectHoistedVars(
  root: ts.Node,
  tracked: ReadonlySet<string>,
  out: Set<string>,
): void {
  const walk = (node: ts.Node) => {
    if (node !== root && isFunctionLikeScope(node)) return
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      for (const decl of node.declarations) {
        collectBindingNames(decl.name, tracked, out)
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
}

function collectBlockLexicalDecls(
  statements: readonly ts.Statement[],
  tracked: ReadonlySet<string>,
  out: Set<string>,
): void {
  for (const stmt of statements) {
    if (hasDeclareModifier(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      if ((stmt.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0) {
        for (const decl of stmt.declarationList.declarations) {
          collectBindingNames(decl.name, tracked, out)
        }
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name &&
      tracked.has(stmt.name.text)
    ) {
      out.add(stmt.name.text)
    }
  }
}

/**
 * 使用 TypeScript AST 两遍扫描 src/ 与 packages/ 生产源码中的所有
 * `feature('FLAG')` 调用（支持 import 提升、别名与命名空间导入，跳过 type-only 导入与词法遮蔽，排除注释与测试）。
 */
function scanFeatureCallsites(roots: readonly string[]): {
  stats: Map<string, FeatureCallStats>
  totalCalls: number
} {
  const sourceFiles: string[] = []
  function collectSourceFiles(dir: string) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue
        collectSourceFiles(fullPath)
      } else if (
        /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(entry.name) &&
        !/\.d\.(ts|mts|cts)$/.test(entry.name) &&
        !/\.(test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(entry.name)
      ) {
        sourceFiles.push(fullPath)
      }
    }
  }
  for (const root of roots) collectSourceFiles(root)

  const stats = new Map<string, FeatureCallStats>()
  let totalCalls = 0

  for (const file of sourceFiles) {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('bun:bundle')) continue

    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)

    // Pass 1: 收集顶层 hoisted import { feature [as alias] } / import * as ns from 'bun:bundle'（跳过 type-only）
    const featureIdents = new Set<string>()
    const namespaceIdents = new Set<string>()
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.moduleSpecifier.text === 'bun:bundle' &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly &&
        stmt.importClause.namedBindings
      ) {
        if (ts.isNamedImports(stmt.importClause.namedBindings)) {
          for (const el of stmt.importClause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            const orig = el.propertyName ? el.propertyName.text : el.name.text
            if (orig === 'feature') featureIdents.add(el.name.text)
          }
        } else if (ts.isNamespaceImport(stmt.importClause.namedBindings)) {
          namespaceIdents.add(stmt.importClause.namedBindings.name.text)
        }
      }
    }
    if (featureIdents.size === 0 && namespaceIdents.size === 0) continue

    const tracked = new Set([...featureIdents, ...namespaceIdents])

    // Pass 2: 遍历 AST 统计未被局部声明/参数遮蔽的 feature('FLAG') 调用
    const visit = (node: ts.Node, shadowed: ReadonlySet<string>) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]!
        const isFeatureCall =
          (ts.isIdentifier(node.expression) &&
            featureIdents.has(node.expression.text) &&
            !shadowed.has(node.expression.text)) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            namespaceIdents.has(node.expression.expression.text) &&
            !shadowed.has(node.expression.expression.text) &&
            node.expression.name.text === 'feature')
        if (isFeatureCall && ts.isStringLiteralLike(arg0)) {
          const flag = arg0.text
          let entry = stats.get(flag)
          if (!entry) {
            entry = { calls: 0, files: new Set() }
            stats.set(flag, entry)
          }
          entry.calls++
          entry.files.add(file)
          totalCalls++
        }
      }

      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
      ) {
        if (ts.canHaveDecorators(node)) {
          for (const dec of ts.getDecorators(node) ?? []) visit(dec, shadowed)
        }
        if (
          (ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node)) &&
          ts.isComputedPropertyName(node.name)
        ) {
          visit(node.name, shadowed)
        }
        const paramAdded = new Set<string>()
        if (
          ts.isFunctionExpression(node) &&
          node.name &&
          tracked.has(node.name.text)
        ) {
          paramAdded.add(node.name.text)
        }
        for (const param of node.parameters) {
          collectBindingNames(param.name, tracked, paramAdded)
        }
        const paramShadowed =
          paramAdded.size > 0 ? new Set([...shadowed, ...paramAdded]) : shadowed
        for (const param of node.parameters) {
          visit(param, paramShadowed)
        }
        if (node.body) {
          const bodyAdded = new Set<string>()
          collectHoistedVars(node.body, tracked, bodyAdded)
          if (ts.isBlock(node.body)) {
            collectBlockLexicalDecls(node.body.statements, tracked, bodyAdded)
          }
          const bodyShadowed =
            bodyAdded.size > 0
              ? new Set([...paramShadowed, ...bodyAdded])
              : paramShadowed
          if (ts.isBlock(node.body)) {
            for (const stmt of node.body.statements) visit(stmt, bodyShadowed)
          } else {
            visit(node.body, bodyShadowed)
          }
        }
        return
      }

      if (ts.isClassStaticBlockDeclaration(node)) {
        const added = new Set<string>()
        collectHoistedVars(node.body, tracked, added)
        collectBlockLexicalDecls(node.body.statements, tracked, added)
        const next =
          added.size > 0 ? new Set([...shadowed, ...added]) : shadowed
        for (const stmt of node.body.statements) visit(stmt, next)
        return
      }

      if (ts.isBlock(node)) {
        const added = new Set<string>()
        collectBlockLexicalDecls(node.statements, tracked, added)
        const next =
          added.size > 0 ? new Set([...shadowed, ...added]) : shadowed
        for (const stmt of node.statements) visit(stmt, next)
        return
      }

      if (ts.isCaseBlock(node)) {
        const added = new Set<string>()
        for (const clause of node.clauses) {
          collectBlockLexicalDecls(clause.statements, tracked, added)
        }
        const next =
          added.size > 0 ? new Set([...shadowed, ...added]) : shadowed
        for (const clause of node.clauses) visit(clause, next)
        return
      }

      if (
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node)
      ) {
        let next = shadowed
        if (
          node.initializer &&
          ts.isVariableDeclarationList(node.initializer) &&
          (node.initializer.flags & ts.NodeFlags.BlockScoped) !== 0
        ) {
          const added = new Set<string>()
          for (const decl of node.initializer.declarations) {
            collectBindingNames(decl.name, tracked, added)
          }
          if (added.size > 0) next = new Set([...shadowed, ...added])
        }
        ts.forEachChild(node, child => visit(child, next))
        return
      }

      if (ts.isCatchClause(node)) {
        let next = shadowed
        if (node.variableDeclaration) {
          const added = new Set<string>()
          collectBindingNames(node.variableDeclaration.name, tracked, added)
          if (added.size > 0) next = new Set([...shadowed, ...added])
          visit(node.variableDeclaration, next)
        }
        visit(node.block, next)
        return
      }

      if (ts.isClassExpression(node)) {
        let next: ReadonlySet<string> = shadowed
        if (node.name && tracked.has(node.name.text)) {
          next = new Set([...shadowed, node.name.text])
        }
        ts.forEachChild(node, child => visit(child, next))
        return
      }

      if (ts.isModuleDeclaration(node)) {
        if (node.body && ts.isModuleBlock(node.body)) {
          const added = new Set<string>()
          collectHoistedVars(node.body, tracked, added)
          collectBlockLexicalDecls(node.body.statements, tracked, added)
          const next =
            added.size > 0 ? new Set([...shadowed, ...added]) : shadowed
          for (const stmt of node.body.statements) visit(stmt, next)
        } else if (node.body) {
          visit(node.body, shadowed)
        }
        return
      }

      ts.forEachChild(node, child => visit(child, shadowed))
    }

    const topShadowed = new Set<string>()
    collectHoistedVars(sf, tracked, topShadowed)
    collectBlockLexicalDecls(sf.statements, tracked, topShadowed)
    for (const stmt of sf.statements) visit(stmt, topShadowed)
  }

  return { stats, totalCalls }
}

/** 提取 scripts/defines.ts 中各 DEFAULT_BUILD_FEATURES 行的尾注释，供 --update-flags 兜底。 */
function parseDefinesInlineComments(): Map<string, string> {
  const comments = new Map<string, string>()
  if (!existsSync('scripts/defines.ts')) return comments
  const text = readFileSync('scripts/defines.ts', 'utf8')
  const start = text.indexOf('export const DEFAULT_BUILD_FEATURES = [')
  const end = text.indexOf('] as const', start)
  if (start === -1 || end === -1) return comments
  const block = text.slice(start, end)
  for (const line of block.split('\n')) {
    const m = /^\s*'([^']+)',\s*\/\/\s*(.+?)\s*$/.exec(line)
    if (m) {
      comments.set(m[1]!, m[2]!.replace(/\|/g, '/'))
    }
  }
  return comments
}

function parseFeatureFlagsDoc(docText: string): ParsedFeatureFlagsDoc {
  const startIdx = docText.indexOf(FLAGS_START_MARKER)
  const endIdx = docText.indexOf(FLAGS_END_MARKER)
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return {
      hasMarkers: false,
      startIdx,
      endIdx,
      rows: new Map(),
      duplicates: [],
      statedDefaultCount: null,
      statedSectionOnCount: null,
      statedSectionOffCount: null,
    }
  }

  const block = docText.slice(startIdx + FLAGS_START_MARKER.length, endIdx)
  const rows = new Map<string, DocFlagRow>()
  const duplicates: string[] = []
  const rowRe =
    /^\|\s*`([^`]+)`\s*\|\s*`(ON|OFF)`\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(.*?)\s*\|$/

  for (const rawLine of block.split('\n')) {
    const m = rowRe.exec(rawLine.trim())
    if (!m) continue
    const flag = m[1]!
    const state = m[2] as 'ON' | 'OFF'
    const calls = Number(m[3])
    const files = Number(m[4])
    const desc = m[5]!
    if (rows.has(flag)) duplicates.push(flag)
    rows.set(flag, { state, calls, files, desc })
  }

  const summaryMatch = /共\s+\*\*(\d+)\*\*\s+个默认启用/.exec(block)
  const onHeaderMatch = /DEFAULT_BUILD_FEATURES，(\d+)\s*个/.exec(block)
  const offHeaderMatch = /（OFF，(\d+)\s*个）/.exec(block)

  return {
    hasMarkers: true,
    startIdx,
    endIdx,
    rows,
    duplicates,
    statedDefaultCount: summaryMatch ? Number(summaryMatch[1]) : null,
    statedSectionOnCount: onHeaderMatch ? Number(onHeaderMatch[1]) : null,
    statedSectionOffCount: offHeaderMatch ? Number(offHeaderMatch[1]) : null,
  }
}

function renderFeatureFlagsBlock(
  defaultFeatures: readonly string[],
  callStats: Map<string, FeatureCallStats>,
  totalCalls: number,
  existingRows: Map<string, DocFlagRow>,
  definesComments: Map<string, string>,
): string {
  const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const defaultSet = new Set(defaultFeatures)
  const onFlags = [...defaultSet].sort(compareAscii)
  const offFlags = [...callStats.keys()]
    .filter(f => !defaultSet.has(f))
    .sort(compareAscii)
  const liveOnCount = onFlags.filter(
    f => (callStats.get(f)?.calls ?? 0) > 0,
  ).length
  const zeroCallOnCount = onFlags.length - liveOnCount
  const liveUniqueCount = liveOnCount + offFlags.length
  const zeroCallNote =
    zeroCallOnCount > 0 ? `（其中 ${zeroCallOnCount} 个无生产调用点）` : ''

  const lines: string[] = [
    `> 统计快照：\`scripts/defines.ts\` 共 **${onFlags.length}** 个默认启用（ON）flag${zeroCallNote}；\`src/\` 与 \`packages/\` 生产代码共发现 **${liveUniqueCount}** 个独立 flag（${liveOnCount} ON + ${offFlags.length} OFF）、**${totalCalls}** 处 \`feature()\` 调用点。`,
    '',
    `### 默认启用（DEFAULT_BUILD_FEATURES，${onFlags.length} 个）`,
    '',
    '| Flag | 构建默认 | 调用点 | 文件数 | 说明 |',
    '|------|----------|--------|--------|------|',
  ]

  for (const flag of onFlags) {
    const stat = callStats.get(flag)
    const calls = stat?.calls ?? 0
    const files = stat?.files.size ?? 0
    const desc =
      existingRows.get(flag)?.desc ||
      definesComments.get(flag) ||
      '（待补充说明）'
    lines.push(`| \`${flag}\` | \`ON\` | ${calls} | ${files} | ${desc} |`)
  }

  lines.push(
    '',
    `### 默认关闭 / 内部 / 平台限定（OFF，${offFlags.length} 个）`,
    '',
    '| Flag | 构建默认 | 调用点 | 文件数 | 说明 |',
    '|------|----------|--------|--------|------|',
  )

  for (const flag of offFlags) {
    const stat = callStats.get(flag)
    const calls = stat?.calls ?? 0
    const files = stat?.files.size ?? 0
    const desc = existingRows.get(flag)?.desc || '（待补充说明）'
    lines.push(`| \`${flag}\` | \`OFF\` | ${calls} | ${files} | ${desc} |`)
  }

  return lines.join('\n')
}

// ── 0. 可选：--update-flags 自动刷新 feature-flags.mdx ──────────
const { stats: featureStats, totalCalls: totalFeatureCalls } =
  scanFeatureCallsites(['src', 'packages'])

if (updateFlags) {
  if (!existsSync(FEATURE_FLAGS_DOC)) {
    console.error(`错误：找不到 ${FEATURE_FLAGS_DOC}`)
    process.exit(1)
  }
  const docText = readFileSync(FEATURE_FLAGS_DOC, 'utf8')
  const parsed = parseFeatureFlagsDoc(docText)
  if (!parsed.hasMarkers) {
    console.error(
      `错误：${FEATURE_FLAGS_DOC} 缺少 ${FLAGS_START_MARKER} ... ${FLAGS_END_MARKER} 标记块`,
    )
    process.exit(1)
  }
  const definesComments = parseDefinesInlineComments()
  const rendered = renderFeatureFlagsBlock(
    DEFAULT_BUILD_FEATURES,
    featureStats,
    totalFeatureCalls,
    parsed.rows,
    definesComments,
  )
  const nextDocText =
    docText.slice(0, parsed.startIdx + FLAGS_START_MARKER.length) +
    '\n' +
    rendered +
    '\n' +
    docText.slice(parsed.endIdx)

  if (nextDocText !== docText) {
    writeFileSync(FEATURE_FLAGS_DOC, nextDocText, 'utf8')
    log(`已更新 ${FEATURE_FLAGS_DOC} 的 Feature Flags 自动校验表。`)
  } else {
    log(`${FEATURE_FLAGS_DOC} 的 Feature Flags 表已是最新，无需改写。`)
  }
  log()
}

// ── 1. 导航完整性 ────────────────────────────────────────────────
const config = await Bun.file('docs.json').json()
const navPages: string[] = []
function collectPages(group: { pages?: unknown[] }) {
  for (const page of group.pages ?? []) {
    if (typeof page === 'string') navPages.push(page)
    else collectPages(page as { pages?: unknown[] })
  }
}
for (const group of config.navigation.groups) collectPages(group)

const resolvePage = (page: string) =>
  ['.mdx', '.md'].map(ext => page + ext).find(existsSync)

const missingPages = navPages.filter(page => !resolvePage(page))

// ── 收集文件 ────────────────────────────────────────────────────
// 引用检查只针对「已发布」页面。未收录进导航的文档多是带日期的审计稿、任务规格和
// 设计计划——和 upstream-extraction/ 一样属于历史记录，不该跟着代码漂移。
const docFiles: string[] = []
function walk(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (!ARCHIVE_DIRS.has(entry.name) && !ASSET_DIRS.has(entry.name))
        walk(path)
    } else if (/\.mdx?$/.test(entry.name)) {
      docFiles.push(path)
    }
  }
}
walk('docs')

const publishedFiles = navPages
  .map(resolvePage)
  .filter((f): f is string => Boolean(f))

// ── 2 & 3. 路径与行号引用 ───────────────────────────────────────
const PATH_REF =
  /`((?:src|packages|scripts|tests|vendor)\/[A-Za-z0-9_@./-]*?)(?::(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*))?`/g

const deadPaths = new Map<string, Set<string>>()
const badLines: Array<{
  ref: string
  actual: number
  reason: string
  file: string
}> = []
let refCount = 0

for (const file of publishedFiles) {
  const text = await Bun.file(file).text()
  for (const match of text.matchAll(PATH_REF)) {
    refCount++
    const path = match[1].replace(/\/$/, '')
    const lineSpec = match[2]
    if (!existsSync(path)) {
      if (KNOWN_ABSENT.has(path)) continue
      if (!deadPaths.has(path)) deadPaths.set(path, new Set())
      deadPaths.get(path)?.add(file)
      continue
    }
    if (!lineSpec) continue
    const contents = await Bun.file(path)
      .text()
      .catch(() => null)
    if (contents === null) continue // 目录带行号，跳过
    const total = contents.split('\n').length
    for (const segment of lineSpec.split(',')) {
      const endpoints = segment.split('-').map(Number)
      const hasNonPositive = endpoints.some(n => n < 1)
      const hasOverflow = endpoints.some(n => n > total)
      const isInverted = endpoints.length === 2 && endpoints[0]! > endpoints[1]!
      if (hasNonPositive || hasOverflow || isInverted) {
        const reason = hasNonPositive
          ? '行号须 >= 1'
          : isInverted
            ? '行号范围倒序'
            : `该文件仅 ${total} 行`
        badLines.push({
          ref: `${path}:${segment}`,
          actual: total,
          reason,
          file,
        })
      }
    }
  }
}

// ── 4. 孤儿页 ───────────────────────────────────────────────────
const navSet = new Set(navPages)
const orphans = docFiles.filter(f => !navSet.has(f.replace(/\.mdx?$/, '')))

// ── 5. Feature flag 文档同步检查 ────────────────────────────────
const flagErrors: string[] = []
const flagWarnings: string[] = []
const flagCountDrifts: string[] = []
let claudeMdCountMismatch = false

const defaultFeatureList: readonly string[] = DEFAULT_BUILD_FEATURES
const defaultFeatureSet = new Set(defaultFeatureList)
const expectedDefaultCount = defaultFeatureSet.size

if (defaultFeatureList.length !== defaultFeatureSet.size) {
  flagErrors.push(
    `scripts/defines.ts 的 DEFAULT_BUILD_FEATURES 存在重复条目（数组 ${defaultFeatureList.length} 项，去重后 ${defaultFeatureSet.size} 项）`,
  )
}

const zeroCallDefaultFlags = [...defaultFeatureSet]
  .filter(f => (featureStats.get(f)?.calls ?? 0) === 0)
  .sort()
const liveDefaultCount = expectedDefaultCount - zeroCallDefaultFlags.length
for (const flag of zeroCallDefaultFlags) {
  flagWarnings.push(
    `DEFAULT_BUILD_FEATURES 中的 ${flag} 在 src/ 与 packages/ 生产代码中无任何 feature() 调用点`,
  )
}

const codeOffFlags = new Set(
  [...featureStats.keys()].filter(f => !defaultFeatureSet.has(f)),
)

if (!existsSync(FEATURE_FLAGS_DOC)) {
  flagErrors.push(`缺少文档文件 ${FEATURE_FLAGS_DOC}`)
} else {
  const docText = readFileSync(FEATURE_FLAGS_DOC, 'utf8')
  const parsed = parseFeatureFlagsDoc(docText)

  if (!parsed.hasMarkers) {
    flagErrors.push(
      `${FEATURE_FLAGS_DOC} 缺少有效的 ${FLAGS_START_MARKER} ... ${FLAGS_END_MARKER} 标记块`,
    )
  } else {
    for (const dup of parsed.duplicates) {
      flagErrors.push(`${FEATURE_FLAGS_DOC} 表格中重复出现 flag: ${dup}`)
    }

    // 5a. DEFAULT_BUILD_FEATURES (ON) 双向校验
    for (const flag of defaultFeatureSet) {
      const row = parsed.rows.get(flag)
      if (!row) {
        flagErrors.push(
          `DEFAULT_BUILD_FEATURES 中的 ${flag} 未记录在 ${FEATURE_FLAGS_DOC}`,
        )
      } else if (row.state !== 'ON') {
        flagErrors.push(
          `${flag} 在 scripts/defines.ts 中默认 ON，但 ${FEATURE_FLAGS_DOC} 标注为 ${row.state}`,
        )
      }
    }

    for (const [flag, row] of parsed.rows) {
      if (row.state === 'ON' && !defaultFeatureSet.has(flag)) {
        flagErrors.push(
          `${FEATURE_FLAGS_DOC} 将 ${flag} 标注为默认 ON，但 scripts/defines.ts 的 DEFAULT_BUILD_FEATURES 中不存在`,
        )
      }
    }

    // 5b. 生产代码 OFF flags 双向校验
    for (const flag of codeOffFlags) {
      const row = parsed.rows.get(flag)
      if (!row) {
        flagErrors.push(
          `生产代码中的默认关闭 flag ${flag} 未记录在 ${FEATURE_FLAGS_DOC}`,
        )
      } else if (row.state !== 'OFF') {
        flagErrors.push(
          `${flag} 不在 DEFAULT_BUILD_FEATURES 中，但 ${FEATURE_FLAGS_DOC} 标注为 ${row.state}`,
        )
      }
    }

    for (const [flag, row] of parsed.rows) {
      if (row.state === 'OFF' && !codeOffFlags.has(flag)) {
        flagErrors.push(
          `${FEATURE_FLAGS_DOC} 列出了 OFF flag ${flag}，但 src/ 与 packages/ 生产代码中已无对应 feature() 调用`,
        )
      }
    }

    // 5c. 计数声明校验
    if (parsed.statedDefaultCount !== expectedDefaultCount) {
      flagErrors.push(
        `${FEATURE_FLAGS_DOC} 摘要声明的默认启用数量 (${parsed.statedDefaultCount ?? '缺失'}) 与 scripts/defines.ts (${expectedDefaultCount}) 不一致`,
      )
    }
    if (parsed.statedSectionOnCount !== expectedDefaultCount) {
      flagErrors.push(
        `${FEATURE_FLAGS_DOC} 默认启用节标题数量 (${parsed.statedSectionOnCount ?? '缺失'}) 与 scripts/defines.ts (${expectedDefaultCount}) 不一致`,
      )
    }
    if (parsed.statedSectionOffCount !== codeOffFlags.size) {
      flagErrors.push(
        `${FEATURE_FLAGS_DOC} 默认关闭节标题数量 (${parsed.statedSectionOffCount ?? '缺失'}) 与生产代码 OFF flag 数 (${codeOffFlags.size}) 不一致`,
      )
    }

    // 5d. 非阻塞调用点快照漂移提示（不计入失败，避免无关 PR 改调用点被拦截）
    for (const [flag, row] of parsed.rows) {
      const stat = featureStats.get(flag)
      const actualCalls = stat?.calls ?? 0
      const actualFiles = stat?.files.size ?? 0
      if (row.calls !== actualCalls || row.files !== actualFiles) {
        flagCountDrifts.push(
          `${flag}: 文档 ${row.calls} 次/${row.files} 文件 → 实际 ${actualCalls} 次/${actualFiles} 文件`,
        )
      }
    }
  }
}

// 5e. CLAUDE.md 中的 DEFAULT_BUILD_FEATURES 数量一致性校验
if (existsSync(CLAUDE_MD)) {
  const claudeText = readFileSync(CLAUDE_MD, 'utf8')
  const countPatterns: Array<{ label: string; re: RegExp }> = [
    {
      label: 'Runtime & Build 段',
      re: /Build 默认启用\s+(\d+)\s+个\s+feature/g,
    },
    {
      label: 'Feature Flag System 段',
      re: /\*\*Build 默认 features\*\*：\*\*(\d+)\s+个\*\*/g,
    },
    {
      label: 'Feature Flag System 统计口径段',
      re: /`DEFAULT_BUILD_FEATURES`（当前 \*\*(\d+)\s+个\*\*）/g,
    },
    {
      label: 'Working with This Codebase 段',
      re: /`DEFAULT_BUILD_FEATURES`（(\d+)\s+个默认\s+ON）/g,
    },
  ]
  for (const { label, re } of countPatterns) {
    const matches = [...claudeText.matchAll(re)]
    if (matches.length === 0) {
      claudeMdCountMismatch = true
      flagErrors.push(
        `${CLAUDE_MD} (${label}) 未匹配到 DEFAULT_BUILD_FEATURES 数量声明（文档措辞或校验正则已漂移）`,
      )
      continue
    }
    for (const match of matches) {
      const stated = Number(match[1])
      if (stated !== expectedDefaultCount) {
        claudeMdCountMismatch = true
        flagErrors.push(
          `${CLAUDE_MD} (${label}) 声明默认启用 ${stated} 个 feature，与 scripts/defines.ts (${expectedDefaultCount}) 不一致`,
        )
      }
    }
  }
}

// ── 报告 ────────────────────────────────────────────────────────
const failures =
  missingPages.length + deadPaths.size + badLines.length + flagErrors.length

log(
  `文档体检 — 导航 ${navPages.length} 页 · 已发布页引用 ${refCount} 处 · ` +
    `豁免 ${KNOWN_ABSENT.size} 条已知缺失 · Feature Flags 定义 ${expectedDefaultCount} ON / 生产代码活跃 ${liveDefaultCount} ON + ${codeOffFlags.size} OFF (${totalFeatureCalls} 处调用)`,
)
log()

log(`[1] 导航引用的缺失页面: ${missingPages.length}`)
for (const page of missingPages) log(`      ✗ ${page}`)

log(`[2] 解析不到的代码路径: ${deadPaths.size}`)
for (const [path, files] of [...deadPaths].sort()) {
  log(`      ✗ ${path}`)
  for (const file of files) log(`          ← ${file}`)
}

log(`[3] 无效或越界的行号引用: ${badLines.length}`)
for (const { ref, reason, file } of badLines) {
  log(`      ✗ ${ref} (${reason}) ← ${file}`)
}

log(`[4] 未收录进导航的文档: ${orphans.length}（不计为失败）`)
if (!quiet) for (const file of orphans) log(`      ○ ${file}`)

log(`[5] Feature flag 文档同步检查: ${flagErrors.length}`)
for (const err of flagErrors) log(`      ✗ ${err}`)
if (flagErrors.length > 0) {
  log(
    `      → 修复提示: 运行 \`bun scripts/docs-check.ts --update-flags\` 同步 ${FEATURE_FLAGS_DOC}`,
  )
  if (claudeMdCountMismatch) {
    log(
      `      → 另请同步更新 ${CLAUDE_MD} 中的 DEFAULT_BUILD_FEATURES 数量 (${expectedDefaultCount})`,
    )
  }
}
if (flagWarnings.length > 0) {
  log(`      ⚠ 告警 (${flagWarnings.length}，不计为失败):`)
  for (const warn of flagWarnings) log(`          · ${warn}`)
}
if (!quiet && flagCountDrifts.length > 0) {
  log(
    `      ○ 调用点快照有 ${flagCountDrifts.length} 处变动（不计为失败，可运行 --update-flags 刷新）:`,
  )
  for (const drift of flagCountDrifts) log(`          · ${drift}`)
}

log()
log(
  failures === 0
    ? '通过：无失效引用，Feature flag 文档已同步。'
    : `失败：${failures} 项需要修复。`,
)

if (!quiet || failures > 0) console.log(out.join('\n'))
process.exit(failures > 0 ? 1 : 0)
