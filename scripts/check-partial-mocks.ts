#!/usr/bin/env bun
/**
 * 部分 mock 体检。防止测试套件再次被进程全局的 `mock.module` 污染。
 *
 * Bun 的 `mock.module` 是**进程全局**的（last-write-wins），不是 per-file 隔离。
 * 一个工厂如果返回的导出比真实模块少，同进程里任何 import 缺失导出的兄弟文件都会在
 * ESM link 阶段失败 —— bun 把它报成 "Unhandled error between tests"，那个文件的测试
 * 会**从总数里静默消失**，而不是显示为失败。即使导出齐全，被替换成假值也会让兄弟文件
 * 的断言错得莫名其妙。
 *
 * 本脚本使用 TypeScript AST 扫描全部测试文件的 `mock.module` 调用（含
 * `require.resolve(...)`、标识符工厂、`() => mockObj` / `() => fn()`、块体工厂、
 * live namespace spread 与 `afterAll` 假还原检测），并与 baseline 对比：
 *
 *   - 出现 `afterAll` 假还原（`fake-restore`）→ CRITICAL 错误，退出码 1
 *   - 出现 baseline 之外的新部分 mock / live namespace spread → 退出码 1（拦住新增污染）
 *   - baseline 里的条目已被修好 → 只提示，不失败（修东西的人不该被罚）
 *
 * 修法：`import * as realX from '...'` + `snapshotModuleExports`（见 tests/mocks/settings.ts），
 * 然后 `mock.module(spec, () => ({ ...realXSnap, 只覆盖需要的 }))`；
 * `afterAll` 必须用 `() => ({ ...realXSnap })` 或 `restore*Mock` 还原，绝不能再传假 mock。
 *
 * 用法:
 *   bun scripts/check-partial-mocks.ts            # 人读的报告
 *   bun scripts/check-partial-mocks.ts --quiet    # 只在有问题时输出
 *   bun scripts/check-partial-mocks.ts --update   # 把当前部分 mock 结果写回 baseline
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const BASELINE_PATH = join(ROOT, 'scripts', 'partial-mocks-baseline.json')
const SCAN_ROOTS = ['src', 'packages', 'tests']

const quiet = process.argv.includes('--quiet')
const update = process.argv.includes('--update')

type FindingKind =
  | 'partial'
  | 'live-namespace'
  | 'fake-restore'
  | 'missing-restore'

/** 进程级基础设施共享 mock（按 CLAUDE.md 规范无需逐文件 afterAll 还原） */
const EXEMPT_MISSING_RESTORE_TARGETS = new Set([
  'src/utils/log.ts',
  'src/utils/debug.ts',
])

type Finding = {
  /** 测试文件（仓库相对，正斜杠） */
  file: string
  /** 被 mock 的模块（仓库相对，正斜杠；bare module 为原始 specifier） */
  target: string
  /** 告警类别 */
  kind: FindingKind
  /** 源码里写的 specifier，可能有多个写法指向同一模块 */
  specs: string[]
  provided: number
  real: number
  missing: string[]
}

// ── tests/mocks 里的共享工厂 ───────────────────────────────────────
// 共享 mock 是 `mock.module(spec, sharedFn)` 的形式，字面量扫描看不到它，
// 但它污染面最大（一份不完整的共享 mock 会同时坑掉所有引用它的文件）。
// 这些工厂必须从真实模块派生，手列导出必然漂移。
const SHARED_MOCKS: ReadonlyArray<readonly [string, string, string]> = [
  ['tests/mocks/debug.ts', 'debugMock', 'src/utils/debug.ts'],
  ['tests/mocks/log.ts', 'logMock', 'src/utils/log.ts'],
  [
    'tests/mocks/growthbook.ts',
    'growthbookMock',
    'src/services/analytics/growthbook.ts',
  ],
  ['tests/mocks/auth.ts', 'authMock', 'src/utils/auth.ts'],
  [
    'tests/mocks/analytics.ts',
    'analyticsMock',
    'src/services/analytics/index.ts',
  ],
  ['tests/mocks/oauthSurface.ts', 'oauthConfigMock', 'src/constants/oauth.ts'],
  [
    'tests/mocks/oauthSurface.ts',
    'oauthClientMock',
    'src/services/oauth/client.ts',
  ],
  [
    'tests/mocks/oauthSurface.ts',
    'teleportApiMock',
    'src/utils/teleport/api.ts',
  ],
  ['tests/mocks/oauthSurface.ts', 'cronMock', 'src/utils/cron.ts'],
  [
    'tests/mocks/taskSurface.ts',
    'speculationMock',
    'src/services/PromptSuggestion/speculation.ts',
  ],
  [
    'tests/mocks/taskSurface.ts',
    'cleanupRegistryMock',
    'src/utils/cleanupRegistry.ts',
  ],
  [
    'tests/mocks/taskSurface.ts',
    'abortControllerMock',
    'src/utils/abortController.ts',
  ],
  ['tests/mocks/taskSurface.ts', 'xmlMock', 'src/constants/xml.ts'],
  [
    'tests/mocks/taskSurface.ts',
    'collapseReadSearchMock',
    'src/utils/collapseReadSearch.ts',
  ],
]

const SHARED_MOCK_EXPORT_NAMES = new Set(
  SHARED_MOCKS.map(([, exportName]) => exportName),
)

// ── 收集测试文件 ──────────────────────────────────────────────────
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) {
      continue
    }
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(test|spec)\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

// ── specifier → 文件路径 ──────────────────────────────────────────
function resolveSpec(spec: string, fromFile: string): string | null {
  let base: string
  if (spec.startsWith('.')) {
    base = resolve(dirname(fromFile), spec)
  } else if (SCAN_ROOTS.some(r => spec.startsWith(`${r}/`))) {
    base = resolve(ROOT, spec)
  } else {
    return null // bare module（bun:bundle / axios / ...）不在导出面体检范围
  }

  const stripped = base.replace(/\.(m|c)?(js|jsx|ts|tsx)$/, '')
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx']) {
    const p = stripped + ext
    if (existsSync(p) && statSync(p).isFile()) return p
  }
  if (existsSync(base) && statSync(base).isFile()) return base
  return null
}

const realExportCache = new Map<string, string[] | null>()
async function realExports(path: string): Promise<string[] | null> {
  const cached = realExportCache.get(path)
  if (cached !== undefined) return cached
  let names: string[] | null = null
  try {
    const mod = (await import(path)) as Record<string, unknown>
    names = Object.keys(mod).filter(k => k !== 'default' && k !== '__esModule')
  } catch {
    // 真实模块 import 不起来（缺 build define、需要 mock 的副作用等）：跳过而非误报
    names = null
  }
  realExportCache.set(path, names)
  return names
}

const rel = (p: string) => relative(ROOT, p).replace(/\\/g, '/')

// ── AST 工具函数 ──────────────────────────────────────────────────
function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression
    } else if (ts.isAsExpression(cur)) {
      cur = cur.expression
    } else if (ts.isSatisfiesExpression(cur)) {
      cur = cur.expression
    } else if (ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression
    } else if (ts.isNonNullExpression(cur)) {
      cur = cur.expression
    } else {
      return cur
    }
  }
}

function isMockModuleCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'mock' &&
    node.expression.name.text === 'module'
  )
}

function extractStringLiteral(expr: ts.Expression): string | null {
  const u = unwrapExpr(expr)
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return u.text
  }
  return null
}

/**
 * 提取 `mock.module(arg0, ...)` 第一个参数的模块 specifier：
 *   - 字符串字面量 / 无插值模板字符串
 *   - `require.resolve('...')` / `import.meta.resolve('...')`
 *   - 顶层 `const SPEC = '...'` 或 `const SPEC = require.resolve('...')`
 */
function extractModuleSpec(
  arg: ts.Expression,
  topVars: Map<string, ts.Expression>,
  depth = 0,
): string | null {
  if (depth > 3) return null
  const u = unwrapExpr(arg)
  const direct = extractStringLiteral(u)
  if (direct !== null) return direct

  if (
    ts.isCallExpression(u) &&
    u.arguments.length >= 1 &&
    ts.isPropertyAccessExpression(u.expression) &&
    u.expression.name.text === 'resolve'
  ) {
    const recv = u.expression.expression
    const isRequireResolve = ts.isIdentifier(recv) && recv.text === 'require'
    const isImportMetaResolve =
      ts.isMetaProperty(recv) &&
      recv.keywordToken === ts.SyntaxKind.ImportKeyword
    if (isRequireResolve || isImportMetaResolve) {
      return extractModuleSpec(u.arguments[0]!, topVars, depth + 1)
    }
  }

  if (ts.isIdentifier(u)) {
    const init = topVars.get(u.text)
    if (init) return extractModuleSpec(init, topVars, depth + 1)
  }

  return null
}

function collectBlockReturns(body: ts.Block): ts.Expression[] {
  const rets: ts.Expression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node) && node.expression) {
      rets.push(node.expression)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(body, visit)
  return rets
}

type ObjectLiteralInfo = {
  hasSpread: boolean
  spreadIdents: string[]
  spreadCallIdents: string[]
  keys: string[]
}

function extractObjectLiteralInfo(
  obj: ts.ObjectLiteralExpression,
): ObjectLiteralInfo | null {
  let hasSpread = false
  const spreadIdents: string[] = []
  const spreadCallIdents: string[] = []
  const keys: string[] = []

  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      hasSpread = true
      const se = unwrapExpr(prop.expression)
      if (ts.isIdentifier(se)) {
        spreadIdents.push(se.text)
      } else if (ts.isCallExpression(se) && ts.isIdentifier(se.expression)) {
        spreadCallIdents.push(se.expression.text)
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      keys.push(prop.name.text)
    } else if (
      ts.isPropertyAssignment(prop) ||
      ts.isMethodDeclaration(prop) ||
      ts.isGetAccessorDeclaration(prop) ||
      ts.isSetAccessorDeclaration(prop)
    ) {
      if (
        ts.isIdentifier(prop.name) ||
        ts.isStringLiteral(prop.name) ||
        ts.isNumericLiteral(prop.name)
      ) {
        keys.push(prop.name.text)
      } else if (!hasSpread) {
        // 计算属性键且无 spread：宁可跳过也不误报
        return null
      }
    }
  }

  return { hasSpread, spreadIdents, spreadCallIdents, keys }
}

type FileSymbols = {
  /** `import * as realX` 与 `const realX = await import(...)` 等 live namespace */
  namespaceImports: Set<string>
  /** 从 `tests/mocks/*` 导入的本地标识符 → 导出名 */
  sharedMockImports: Map<string, string>
  /** 已传给 `snapshotModuleExports(x)` / `snapshotExports(x)` 的标识符 */
  snapshotted: Set<string>
  /** `const xSnap = snapshotModuleExports(...)` 得到的快照变量 */
  snapshotVars: Set<string>
  /** 顶层 `const`/`let`/`var` 声明 */
  topVars: Map<string, ts.Expression>
  /** 顶层 `function` 声明 */
  topFns: Map<string, ts.FunctionDeclaration>
}

function isSharedMockImportSpec(spec: string, fromFile: string): boolean {
  if (/(?:^|\/)tests\/mocks\//.test(spec)) return true
  if (spec.startsWith('.')) {
    const resolved = rel(resolve(dirname(fromFile), spec))
    if (resolved.startsWith('tests/mocks/')) return true
  }
  return false
}

function collectFileSymbols(sf: ts.SourceFile, filePath: string): FileSymbols {
  const namespaceImports = new Set<string>()
  const sharedMockImports = new Map<string, string>()
  const snapshotted = new Set<string>()
  const snapshotVars = new Set<string>()
  const topVars = new Map<string, ts.Expression>()
  const topFns = new Map<string, ts.FunctionDeclaration>()

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text
      const isShared = isSharedMockImportSpec(spec, filePath)
      const clause = stmt.importClause
      if (clause?.name && isShared) {
        sharedMockImports.set(clause.name.text, 'default')
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaceImports.add(clause.namedBindings.name.text)
        } else if (ts.isNamedImports(clause.namedBindings) && isShared) {
          for (const el of clause.namedBindings.elements) {
            sharedMockImports.set(
              el.name.text,
              el.propertyName?.text ?? el.name.text,
            )
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          topVars.set(decl.name.text, decl.initializer)
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topFns.set(stmt.name.text, stmt)
    }
  }

  const scanNodes = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = unwrapExpr(node.initializer)
      if (
        ts.isAwaitExpression(init) &&
        ts.isCallExpression(init.expression) &&
        init.expression.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        namespaceImports.add(node.name.text)
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'snapshotModuleExports' ||
        node.expression.text === 'snapshotExports')
    ) {
      const firstArg = node.arguments[0]
      if (firstArg) {
        const u = unwrapExpr(firstArg)
        if (ts.isIdentifier(u)) {
          snapshotted.add(u.text)
        }
      }
      if (
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name)
      ) {
        snapshotVars.add(node.parent.name.text)
      }
    }
    ts.forEachChild(node, scanNodes)
  }
  scanNodes(sf)

  return {
    namespaceImports,
    sharedMockImports,
    snapshotted,
    snapshotVars,
    topVars,
    topFns,
  }
}

/**
 * 解析传给 `mock.module(spec, factory)` 第二个参数的工厂表达式，
 * 返回其产出的所有本地对象字面量（支持内联箭头/块体、顶层标识符、
 * `() => objIdent`、`() => fn()`、`function factory() { return {...} }`）。
 * 解析到 `tests/mocks/*` 共享工厂或 `snapshotModuleExports` 快照时返回空数组（已安全）。
 */
function resolveFactoryObjects(
  expr: ts.Expression,
  symbols: FileSymbols,
  depth = 0,
  seen = new Set<string>(),
): ts.ObjectLiteralExpression[] {
  if (depth > 4) return []
  const u = unwrapExpr(expr)

  if (ts.isObjectLiteralExpression(u)) {
    return [u]
  }
  if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
    if (ts.isBlock(u.body)) {
      return collectBlockReturns(u.body).flatMap(ret =>
        resolveValueObjects(ret, symbols, depth + 1, seen),
      )
    }
    return resolveValueObjects(u.body, symbols, depth + 1, seen)
  }
  if (ts.isIdentifier(u)) {
    if (
      symbols.sharedMockImports.has(u.text) ||
      symbols.snapshotVars.has(u.text)
    ) {
      return []
    }
    if (seen.has(u.text)) return []
    const nextSeen = new Set(seen)
    nextSeen.add(u.text)

    const fn = symbols.topFns.get(u.text)
    if (fn?.body) {
      return collectBlockReturns(fn.body).flatMap(ret =>
        resolveValueObjects(ret, symbols, depth + 1, nextSeen),
      )
    }
    const init = symbols.topVars.get(u.text)
    if (init) {
      return resolveFactoryObjects(init, symbols, depth + 1, nextSeen)
    }
    return []
  }
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) {
    const callee = u.expression.text
    if (symbols.sharedMockImports.has(callee)) return []
    if (seen.has(callee)) return []
    const nextSeen = new Set(seen)
    nextSeen.add(callee)

    const fn = symbols.topFns.get(callee)
    if (fn?.body) {
      return collectBlockReturns(fn.body).flatMap(ret =>
        resolveFactoryObjects(ret, symbols, depth + 1, nextSeen),
      )
    }
    const init = symbols.topVars.get(callee)
    if (init) {
      const initU = unwrapExpr(init)
      if (ts.isArrowFunction(initU) || ts.isFunctionExpression(initU)) {
        const rets = ts.isBlock(initU.body)
          ? collectBlockReturns(initU.body)
          : [initU.body]
        return rets.flatMap(ret =>
          resolveFactoryObjects(ret, symbols, depth + 1, nextSeen),
        )
      }
    }
  }
  return []
}

function resolveValueObjects(
  expr: ts.Expression,
  symbols: FileSymbols,
  depth = 0,
  seen = new Set<string>(),
): ts.ObjectLiteralExpression[] {
  if (depth > 4) return []
  const u = unwrapExpr(expr)

  if (ts.isObjectLiteralExpression(u)) {
    return [u]
  }
  if (ts.isIdentifier(u)) {
    if (
      symbols.sharedMockImports.has(u.text) ||
      symbols.snapshotVars.has(u.text)
    ) {
      return []
    }
    if (seen.has(u.text)) return []
    const nextSeen = new Set(seen)
    nextSeen.add(u.text)

    const init = symbols.topVars.get(u.text)
    if (init) {
      return resolveValueObjects(init, symbols, depth + 1, nextSeen)
    }
    return []
  }
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) {
    const callee = u.expression.text
    if (symbols.sharedMockImports.has(callee)) return []
    if (seen.has(callee)) return []
    const nextSeen = new Set(seen)
    nextSeen.add(callee)

    const fn = symbols.topFns.get(callee)
    if (fn?.body) {
      return collectBlockReturns(fn.body).flatMap(ret =>
        resolveValueObjects(ret, symbols, depth + 1, nextSeen),
      )
    }
    const init = symbols.topVars.get(callee)
    if (init) {
      return resolveFactoryObjects(init, symbols, depth + 1, nextSeen)
    }
  }
  return []
}

function collectActiveMockIdents(
  factory: ts.Expression,
  symbols: FileSymbols,
  out: Set<string>,
): void {
  const u = unwrapExpr(factory)
  if (ts.isIdentifier(u)) {
    out.add(u.text)
  } else if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
    const rets = ts.isBlock(u.body) ? collectBlockReturns(u.body) : [u.body]
    for (const r of rets) {
      const ru = unwrapExpr(r)
      if (ts.isIdentifier(ru)) {
        out.add(ru.text)
      } else if (ts.isCallExpression(ru) && ts.isIdentifier(ru.expression)) {
        out.add(ru.expression.text)
      }
    }
  }
  // 顺便记录工厂返回的对象里通过 `...fooMock()` 展开的假 mock 名称
  for (const obj of resolveFactoryObjects(factory, symbols)) {
    const info = extractObjectLiteralInfo(obj)
    if (!info) continue
    for (const callee of info.spreadCallIdents) {
      out.add(callee)
    }
  }
}

function isFakeMockIdentifier(
  name: string,
  symbols: FileSymbols,
  activeMockIdents: Set<string>,
): boolean {
  if (symbols.snapshotVars.has(name)) return false
  const importedName = symbols.sharedMockImports.get(name)
  if (importedName !== undefined) {
    if (/^restore/i.test(importedName)) return false
    if (
      SHARED_MOCK_EXPORT_NAMES.has(importedName) ||
      /Mock$/i.test(importedName) ||
      activeMockIdents.has(name)
    ) {
      return true
    }
    return false
  }
  return activeMockIdents.has(name)
}

/**
 * 检测 `afterAll` 中的假还原：`mock.module(spec, mockVar)`、`() => mockVar`、
 * `() => mockVar()` 或 `() => ({ ...mockVar() })` 误传了假 mock 而非快照/restore 函数。
 */
function detectFakeRestore(
  factory: ts.Expression,
  symbols: FileSymbols,
  activeMockIdents: Set<string>,
): string | null {
  const u = unwrapExpr(factory)
  if (ts.isIdentifier(u)) {
    if (isFakeMockIdentifier(u.text, symbols, activeMockIdents)) {
      return u.text
    }
    return null
  }
  if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
    const rets = ts.isBlock(u.body) ? collectBlockReturns(u.body) : [u.body]
    for (const r of rets) {
      const ru = unwrapExpr(r)
      if (ts.isIdentifier(ru)) {
        if (isFakeMockIdentifier(ru.text, symbols, activeMockIdents)) {
          return ru.text
        }
      } else if (ts.isCallExpression(ru) && ts.isIdentifier(ru.expression)) {
        if (
          isFakeMockIdentifier(ru.expression.text, symbols, activeMockIdents)
        ) {
          return `${ru.expression.text}()`
        }
      } else if (ts.isObjectLiteralExpression(ru)) {
        const info = extractObjectLiteralInfo(ru)
        if (!info) continue
        for (const callee of info.spreadCallIdents) {
          if (isFakeMockIdentifier(callee, symbols, activeMockIdents)) {
            return `...${callee}()`
          }
        }
        for (const ident of info.spreadIdents) {
          if (isFakeMockIdentifier(ident, symbols, activeMockIdents)) {
            return `...${ident}`
          }
        }
      }
    }
  }
  return null
}

function isTrustedModuleSpread(
  info: ObjectLiteralInfo,
  symbols: FileSymbols,
): boolean {
  for (const name of info.spreadIdents) {
    if (
      symbols.snapshotVars.has(name) ||
      /snap(?:shot)?$/i.test(name) ||
      (/^real/i.test(name) && !symbols.namespaceImports.has(name))
    ) {
      return true
    }
  }
  for (const callee of info.spreadCallIdents) {
    if (
      symbols.sharedMockImports.has(callee) ||
      callee === 'snapshotModuleExports' ||
      callee === 'snapshotExports' ||
      callee === 'require'
    ) {
      return true
    }
  }
  return false
}

// ── 扫描 ──────────────────────────────────────────────────────────
const files = SCAN_ROOTS.flatMap(r =>
  existsSync(join(ROOT, r)) ? walk(join(ROOT, r)) : [],
)

/** key = `${kind}\u0000${file}\u0000${target}`，同一对多次 mock 只记最严重的一次 */
const byKey = new Map<string, Finding>()

function recordFinding(finding: Finding): void {
  const key = `${finding.kind}\u0000${finding.file}\u0000${finding.target}`
  const prev = byKey.get(key)
  if (!prev) {
    byKey.set(key, finding)
    return
  }
  for (const s of finding.specs) {
    if (!prev.specs.includes(s)) prev.specs.push(s)
  }
  if (finding.missing.length > prev.missing.length) {
    prev.provided = finding.provided
    prev.real = finding.real
    prev.missing = finding.missing
  }
}

for (const file of files) {
  const src = readFileSync(file, 'utf8')
  if (!src.includes('mock.module')) continue

  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const symbols = collectFileSymbols(sf, file)
  const fileRel = rel(file)

  const mockCalls: Array<{ node: ts.CallExpression; inAfterAll: boolean }> = []
  const restoredViaHelpers = new Set<string>()
  const afterAllHelperNames = new Set<string>()

  const markSettingsRestored = (callNode: ts.CallExpression): void => {
    const defaultTarget = resolveSpec('src/utils/settings/settings.js', file)
    if (defaultTarget) restoredViaHelpers.add(rel(defaultTarget))
    const arg2 = callNode.arguments[2]
    if (arg2) {
      const u2 = unwrapExpr(arg2)
      if (ts.isArrayLiteralExpression(u2)) {
        for (const el of u2.elements) {
          if (ts.isExpression(el)) {
            const s = extractModuleSpec(el, symbols.topVars)
            if (s) {
              const t = resolveSpec(s, file)
              if (t) restoredViaHelpers.add(rel(t))
            }
          }
        }
      }
    }
  }

  // Pass 1: find all top-level helper functions/arrows invoked inside afterAll(...)
  // so their own bodies are treated as inAfterAll on Pass 2 (and never misclassified
  // as active mock setup calls).
  const collectAfterAllHelpers = (node: ts.Node, inAfterAll: boolean): void => {
    let nextInAfterAll = inAfterAll
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'afterAll'
    ) {
      nextInAfterAll = true
      const cb = node.arguments[0]
      if (cb) {
        const ucb = unwrapExpr(cb)
        if (
          ts.isIdentifier(ucb) &&
          (symbols.topFns.has(ucb.text) || symbols.topVars.has(ucb.text))
        ) {
          afterAllHelperNames.add(ucb.text)
        }
      }
    }
    if (
      inAfterAll &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression)
    ) {
      const calleeName = node.expression.text
      if (calleeName === 'restoreSettingsMockWith') {
        markSettingsRestored(node)
      } else if (
        (symbols.topFns.has(calleeName) || symbols.topVars.has(calleeName)) &&
        !afterAllHelperNames.has(calleeName)
      ) {
        afterAllHelperNames.add(calleeName)
        const fn = symbols.topFns.get(calleeName)
        if (fn?.body) collectAfterAllHelpers(fn.body, true)
        const init = symbols.topVars.get(calleeName)
        if (init) collectAfterAllHelpers(init, true)
      }
    }
    ts.forEachChild(node, child =>
      collectAfterAllHelpers(child, nextInAfterAll),
    )
  }
  collectAfterAllHelpers(sf, false)

  // Pass 2: collect all mock.module() calls with accurate inAfterAll classification.
  const collectCalls = (node: ts.Node, inAfterAll: boolean): void => {
    let nextInAfterAll = inAfterAll
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'afterAll'
    ) {
      nextInAfterAll = true
    } else if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      afterAllHelperNames.has(node.name.text)
    ) {
      nextInAfterAll = true
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      afterAllHelperNames.has(node.name.text)
    ) {
      nextInAfterAll = true
    }
    if (isMockModuleCall(node)) {
      mockCalls.push({ node, inAfterAll })
    }
    ts.forEachChild(node, child => collectCalls(child, nextInAfterAll))
  }
  collectCalls(sf, false)

  const activeMockIdents = new Set<string>()
  const mockedRepoTargets = new Map<string, string[]>()
  const restoredRepoTargets = new Set<string>(restoredViaHelpers)
  for (const { node, inAfterAll } of mockCalls) {
    if (inAfterAll) continue
    const factory = node.arguments[1]
    if (factory) {
      collectActiveMockIdents(factory, symbols, activeMockIdents)
    }
  }

  for (const { node, inAfterAll } of mockCalls) {
    const [arg0, arg1] = node.arguments
    if (!arg0 || !arg1) continue

    const spec = extractModuleSpec(arg0, symbols.topVars)
    if (!spec) continue

    const target = resolveSpec(spec, file)
    const targetRel = target ? rel(target) : spec

    if (target) {
      if (inAfterAll) {
        restoredRepoTargets.add(targetRel)
      } else {
        const specs = mockedRepoTargets.get(targetRel) ?? []
        if (!specs.includes(spec)) specs.push(spec)
        mockedRepoTargets.set(targetRel, specs)
      }
    }

    // 1) CRITICAL: afterAll 假还原检测（含 bare module 与仓库模块）
    if (inAfterAll) {
      const fakeName = detectFakeRestore(arg1, symbols, activeMockIdents)
      if (fakeName) {
        recordFinding({
          file: fileRel,
          target: targetRel,
          kind: 'fake-restore',
          specs: [spec],
          provided: -1,
          real: -1,
          missing: [
            `afterAll 中将假 mock \`${fakeName}\` 当作还原传给 mock.module（应改用 snapshot 或 restore*Mock）`,
          ],
        })
      }
    }

    if (!target) continue

    // 2) 工厂导出面与 live namespace spread 检查
    const objs = resolveFactoryObjects(arg1, symbols)
    for (const obj of objs) {
      const info = extractObjectLiteralInfo(obj)
      if (!info) continue

      if (info.hasSpread) {
        // 先检查是否误 spread 了未快照的 live namespace。
        // `import * as realX` / `await import(...)` 的 binding 在 mock 注册后会指回 mock，
        // 直接 spread 它会把 override 折进"还原"里，等于永久留下假实现。
        let hasLiveNamespaceLeak = false
        for (const name of info.spreadIdents) {
          if (
            !symbols.namespaceImports.has(name) ||
            symbols.snapshotted.has(name)
          ) {
            continue
          }
          hasLiveNamespaceLeak = true
          recordFinding({
            file: fileRel,
            target: targetRel,
            kind: 'live-namespace',
            specs: [`spread of live namespace \`${name}\``],
            provided: -1,
            real: -1,
            missing: [`${name} 未经 snapshotModuleExports 快照`],
          })
        }
        // 仅当 spread 来自可信模块快照 / 共享工厂（*Snap / snapshotModuleExports / sharedMock() / 非 live namespace real*）
        // 时才跳过导出完整性检查；任意 `{ ...foo }` 不得绕过导出面体检。
        if (hasLiveNamespaceLeak || isTrustedModuleSpread(info, symbols)) {
          continue
        }
      }

      const real = await realExports(target)
      if (!real) continue

      const missing = real.filter(k => !info.keys.includes(k))
      if (missing.length === 0) continue

      recordFinding({
        file: fileRel,
        target: targetRel,
        kind: 'partial',
        specs: [spec],
        provided: info.keys.length,
        real: real.length,
        missing,
      })
    }
  }

  // 3) 顶层 mock.module() 缺少 afterAll 还原检测（排除 log/debug 基础设施 mock）
  for (const [targetRel, specs] of mockedRepoTargets) {
    if (EXEMPT_MISSING_RESTORE_TARGETS.has(targetRel)) continue
    if (restoredRepoTargets.has(targetRel)) continue
    recordFinding({
      file: fileRel,
      target: targetRel,
      kind: 'missing-restore',
      specs,
      provided: -1,
      real: -1,
      missing: [
        '缺少 afterAll(() => mock.module(..., () => ({ ...snap }))) 还原',
      ],
    })
  }
}

for (const [mockPath, exportName, realPath] of SHARED_MOCKS) {
  const abs = join(ROOT, mockPath)
  if (!existsSync(abs)) continue
  let provided: string[]
  try {
    const mod = (await import(abs)) as Record<string, unknown>
    const factory = mod[exportName]
    if (typeof factory !== 'function') continue
    provided = Object.keys((factory as () => object)())
  } catch {
    continue
  }
  const real = await realExports(join(ROOT, realPath))
  if (!real) continue
  const missing = real.filter(k => !provided.includes(k))
  if (missing.length === 0) continue
  recordFinding({
    file: mockPath,
    target: realPath,
    kind: 'partial',
    specs: [`${exportName}()`],
    provided: provided.length,
    real: real.length,
    missing,
  })
}

const allFindings = [...byKey.values()].sort(
  (a, b) =>
    b.missing.length - a.missing.length ||
    a.file.localeCompare(b.file) ||
    a.target.localeCompare(b.target),
)

const fakeRestores = allFindings.filter(f => f.kind === 'fake-restore')
const missingRestores = allFindings.filter(f => f.kind === 'missing-restore')
const findings = allFindings.filter(
  f => f.kind !== 'fake-restore' && f.kind !== 'missing-restore',
)

// ── baseline 对比 ─────────────────────────────────────────────────
type Baseline = { known: string[]; missingRestore?: string[] }
const keyOf = (f: Finding) => `${f.file} -> ${f.target}`

if (update) {
  const payload: Baseline = {
    known: findings.map(keyOf).sort(),
    missingRestore: missingRestores.map(keyOf).sort(),
  }
  await Bun.write(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`)
  console.log(
    `baseline 已更新：${payload.known.length} 条已知部分 mock、${payload.missingRestore?.length ?? 0} 条已知未还原 mock → ${rel(BASELINE_PATH)}`,
  )
  if (fakeRestores.length > 0) {
    console.log(
      `警告：另有 ${fakeRestores.length} 条 CRITICAL [fake-restore] 不可写入 baseline，必须直接修复。`,
    )
    process.exit(1)
  }
  process.exit(0)
}

let known = new Set<string>()
let knownMissingRestore = new Set<string>()
if (existsSync(BASELINE_PATH)) {
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline
  known = new Set(parsed.known ?? [])
  knownMissingRestore = new Set(parsed.missingRestore ?? [])
}

const currentKeys = new Set(findings.map(keyOf))
const added = findings.filter(f => !known.has(keyOf(f)))
const fixed = [...known].filter(k => !currentKeys.has(k)).sort()

const currentMissingRestoreKeys = new Set(missingRestores.map(keyOf))
const addedMissingRestore = missingRestores.filter(
  f => !knownMissingRestore.has(keyOf(f)),
)
const fixedMissingRestore = [...knownMissingRestore]
  .filter(k => !currentMissingRestoreKeys.has(k))
  .sort()

const out: string[] = []

if (fakeRestores.length > 0) {
  out.push(
    `CRITICAL [fake-restore] 发现 ${fakeRestores.length} 条 afterAll 假还原——会把假 mock 永久留给后续测试：\n`,
  )
  for (const f of fakeRestores) {
    out.push(`  ${f.file}`)
    out.push(`    mock: ${f.specs.join(' , ')}  →  ${f.target}`)
    out.push(`    ${f.missing[0]}`)
    out.push('')
  }
  out.push(
    '修法：afterAll 中使用 `restore*Mock`（如 `restoreAuthMock` / `restoreAnalyticsMock`）或预先 `snapshotModuleExports(realMod)` 得到的快照 `() => ({ ...snap })`。',
  )
  out.push('')
}

if (added.length > 0) {
  out.push(`新增部分 mock（${added.length} 条）——会污染整个测试进程：\n`)
  for (const f of added) {
    out.push(`  ${f.file}`)
    out.push(`    mock: ${f.specs.join(' , ')}  →  ${f.target}`)
    if (f.kind === 'live-namespace') {
      // live namespace spread：导出面不缺，缺的是快照
      out.push(`    ${f.missing[0]}`)
    } else {
      out.push(
        `    提供 ${f.provided}/${f.real} 个导出，缺 ${f.missing.length} 个：`,
      )
      out.push(
        `      ${f.missing.slice(0, 8).join(', ')}${f.missing.length > 8 ? ` …（另 ${f.missing.length - 8} 个）` : ''}`,
      )
    }
    out.push('')
  }
  out.push('修法：spread 真实导出快照，只覆盖需要改的那几个。')
  out.push("  import * as realX from '...'")
  out.push("  import { snapshotModuleExports } from 'tests/mocks/settings.js'")
  out.push('  const xSnap = snapshotModuleExports(realX)')
  out.push('  mock.module(spec, () => ({ ...xSnap, 只覆盖需要的 }))')
  out.push('')
  out.push(
    '如果真实模块 import 不进来（重型传递依赖 / 副作用），改成 mock 更底层的依赖，',
  )
  out.push('或按真实签名补齐缺失导出。')
}

if (addedMissingRestore.length > 0) {
  out.push(
    `新增未在 afterAll 还原的 mock.module（${addedMissingRestore.length} 条）——会跨文件污染同进程测试：\n`,
  )
  for (const f of addedMissingRestore) {
    out.push(`  ${f.file}`)
    out.push(`    mock: ${f.specs.join(' , ')}  →  ${f.target}`)
    out.push(`    ${f.missing[0]}`)
    out.push('')
  }
  out.push(
    '修法：在 afterAll 中用预先 `snapshotModuleExports(realMod)` 得到的快照 `mock.module(spec, () => ({ ...snap }))` 或 `restore*Mock` 还原。',
  )
  out.push('')
}

if (fixed.length > 0) {
  out.push(`已修好 ${fixed.length} 条部分 mock（baseline 可收缩）：`)
  for (const k of fixed) out.push(`  ${k}`)
  out.push('')
  out.push('跑 `bun run check:mocks -- --update` 把它们从 baseline 里摘掉。')
}

if (fixedMissingRestore.length > 0) {
  out.push(
    `已修好 ${fixedMissingRestore.length} 条未还原 mock（missingRestore baseline 可收缩）：`,
  )
  for (const k of fixedMissingRestore) out.push(`  ${k}`)
  out.push('')
  out.push('跑 `bun run check:mocks -- --update` 把它们从 baseline 里摘掉。')
}

if (
  fakeRestores.length === 0 &&
  added.length === 0 &&
  addedMissingRestore.length === 0 &&
  fixed.length === 0 &&
  fixedMissingRestore.length === 0 &&
  !quiet
) {
  out.push(
    `部分 mock 体检：${findings.length} 条已知部分 mock，${missingRestores.length} 条棘轮锁定未还原 mock，无新增。`,
  )
}

if (out.length > 0) console.log(out.join('\n'))

process.exit(
  fakeRestores.length > 0 || added.length > 0 || addedMissingRestore.length > 0
    ? 1
    : 0,
)
