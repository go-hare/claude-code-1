#!/usr/bin/env bun
/**
 * 架构适应度护栏（Architecture Fitness Gate）
 *
 * 永久锁定核心架构红线，接入 CI（`bun run check:arch`）防止后续 PR 回退：
 *   [1] packages/* → src/ 跨界反向引用（静态值 + 静态类型 + 动态，含 .d.ts 与 workspace 自引）必须为 0
 *   [2] 32 大核心子域内部静态值循环依赖（Tarjan SCC）必须为 0 + 全库跨子域 SCC 数量与节点体积双重棘轮锁定（≤ [632, 37]）
 *   [3] 层间向上倒挂守卫（静态 + 动态全 0 违例）：
 *       - {src/utils, src/services, src/components, src/tools, src/commands, src/hooks, src/daemon, src/state} → src/cli 必须为 0
 *       - {src/utils, src/services, src/hooks, src/state} → src/commands 必须为 0
 *       - {src/utils, src/services, src/tools, src/components, src/hooks, src/commands, src/state} → src/screens 必须为 0
 *       - {src/services, src/tools, src/components, src/hooks, src/commands, src/state} → src/entrypoints 必须为 0
 *       - src/utils → src/entrypoints 严格棘轮锁定既有 7 条精确边（禁止新增任意静态或动态边）
 *       - src/state → {src/components, src/services} 必须为 0
 *       - src/state → {src/hooks, src/tasks} 严格棘轮锁定既有 5 条精确边（禁止新增任意静态或动态边）
 *       - src/utils → src/dialog 必须为 0
 *       - src/types → src/(非 types) 静态值与动态引用必须为 0
 *       - 非 UI {src/utils, src/services}/**\/*.ts → src/components 必须为 0
 *       - src/bootstrap → 除 src/bootstrap、src/types 及 3 个 L0 内核模块（sessionHost.ts / signal.ts / crypto.ts）外的所有 src/* 必须为 0
 *       - {src/utils, src/services}/**\/*.tsx → src/components 严格棘轮锁定既有 15 条精确边（禁止新增任意组件边）
 *       - 动态向上倒挂边已清零（0/0，禁止新增任何动态向上边）
 *   [4] 非测试源文件行数硬上限（< 5,000 行，覆盖 src/ 与 packages/ 全量 CODE_EXTS 及 packages/ Rust `.rs` 源码）
 *   [5] 全库残留 `Auto-generated ... stub` 标记必须为 0（覆盖 src/ 与 packages/ 全量 CODE_EXTS）
 *   [6] 全库手写生产代码嵌套 `any` 类型断言/satisfies（递归 AST 扫描，排除 `src/types/generated/`）必须为 0 + `[6b]` 手写生产 `AnyKeyword` 注解棘轮锁定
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
const RUST_EXTS = new Set(['.rs'])

const MAX_NON_TEST_FILE_LINES = 5000
/** 全库手写生产代码 AnyKeyword 注解上限棘轮（只允许持平或下降，禁止新增 `any` 注解） */
const MAX_PROD_ANY_KEYWORD_COUNT = 68
/** 全库跨子域静态 SCC 数量 + 各 SCC 节点体积双重降序棘轮上限（禁止数量增加或任一既有环膨胀） */
const MAX_GLOBAL_SRC_SCC_SIZES = [632, 37] as const
const AUTO_GENERATED_STUB_RE = /Auto-generated(?:\s+\w+)?\s+stub/i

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
 * 既有合法的 Ink JSX 渲染器边白名单（精确到 srcRel -> tgtRel 边，共 15 条：禁止新增任意组件依赖）。
 */
const ALLOWED_TSX_TO_COMPONENT_EDGES = new Set([
  'src/services/mcpServerApproval.tsx -> src/components/MCPServerApprovalDialog.tsx',
  'src/services/mcpServerApproval.tsx -> src/components/MCPServerMultiselectDialog.tsx',
  'src/utils/claudeInChrome/toolRendering.tsx -> src/components/MessageResponse.tsx',
  'src/utils/computerUse/toolRendering.tsx -> src/components/MessageResponse.tsx',
  'src/utils/exportRenderer.tsx -> src/components/Messages.tsx',
  'src/utils/preflightChecks.tsx -> src/components/Spinner.tsx',
  'src/utils/processUserInput/processBashCommand.tsx -> src/components/BashModeProgress.tsx',
  'src/utils/statusNoticeDefinitions.tsx -> src/components/LogoV2/ChannelsNotice.tsx',
  'src/utils/statusNoticeDefinitions.tsx -> src/components/LogoV2/EmergencyTip.tsx',
  'src/utils/statusNoticeDefinitions.tsx -> src/components/LogoV2/GuestPassesUpsell.tsx',
  'src/utils/statusNoticeDefinitions.tsx -> src/components/PluginRasterPanes.tsx',
  'src/utils/statusNoticeDefinitions.tsx -> src/components/hooks/useUiRenderHost.ts',
  'src/utils/swarm/It2SetupPrompt.tsx -> src/components/CustomSelect/index.ts',
  'src/utils/swarm/It2SetupPrompt.tsx -> src/components/Spinner.tsx',
  'src/utils/teleport.tsx -> src/components/TeleportError.tsx',
])

/**
 * 既有 src/utils → src/entrypoints 精确静态边白名单（共 7 条，均为 SDK schema/type 导出；禁止新增）。
 */
const ALLOWED_UTILS_TO_ENTRYPOINTS_EDGES = new Set([
  'src/utils/hooks/hookEvents.ts -> src/entrypoints/sdk/coreTypes.ts',
  'src/utils/hooks/registerFrontmatterHooks.ts -> src/entrypoints/agentSdkTypes.ts',
  'src/utils/hooks/registerSkillHooks.ts -> src/entrypoints/agentSdkTypes.ts',
  'src/utils/plugins/functionHooks/constants.ts -> src/entrypoints/sdk/coreSchemas.ts',
  'src/utils/settings/types.ts -> src/entrypoints/sandboxTypes.ts',
  'src/utils/status.tsx -> src/entrypoints/agentSdkTypes.ts',
  'src/utils/teammateMailbox.ts -> src/entrypoints/sdk/coreSchemas.ts',
])

/**
 * 既有 src/state → {src/hooks, src/tasks} 精确静态边白名单（共 5 条；禁止新增）。
 */
const ALLOWED_STATE_TO_HOOKS_OR_TASKS_EDGES = new Set([
  'src/state/AppState.tsx -> src/hooks/useSettingsChange.ts',
  'src/state/AppState.tsx -> src/hooks/useTasksV2.ts',
  'src/state/leftoverIhrStore.tsx -> src/hooks/useTerminalSize.ts',
  'src/state/onChangeAppState.ts -> src/tasks/LocalAgentTask/LocalAgentTask.tsx',
  'src/state/selectors.ts -> src/tasks/InProcessTeammateTask/types.ts',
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

function isTestFile(name: string): boolean {
  return (
    name.includes('.test.') ||
    name.includes('.spec.') ||
    name.endsWith('.runner.ts')
  )
}

function isDtsFile(name: string): boolean {
  return (
    name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')
  )
}

function walkProdFiles(
  dir: string,
  exts: Set<string>,
  out: string[],
  includeDts = false,
): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (dir === PACKAGES_ROOT && entry.name === '@go-hare') continue
      walkProdFiles(join(dir, entry.name), exts, out, includeDts)
    } else if (entry.isFile()) {
      if (isTestFile(entry.name)) continue
      if (!includeDts && isDtsFile(entry.name)) continue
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
  anyKeywordCount: number
}

function containsAnyKeyword(node: ts.Node): boolean {
  if (node.kind === ts.SyntaxKind.AnyKeyword) return true
  let found = false
  const walk = (child: ts.Node): void => {
    if (found) return
    if (child.kind === ts.SyntaxKind.AnyKeyword) {
      found = true
      return
    }
    ts.forEachChild(child, walk)
  }
  ts.forEachChild(node, walk)
  return found
}

export function extractModuleEdges(
  filePath: string,
  content: string,
): ModuleEdges {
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
  let anyKeywordCount = 0

  const createRequireIdents = new Set<string>(['createRequire'])
  const moduleNsIdents = new Set<string>()
  const requireAliasIdents = new Set<string>()

  const isModuleBuiltinSpec = (spec: string): boolean =>
    spec === 'module' || spec === 'node:module'

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue
      const spec = stmt.moduleSpecifier.text
      const clause = stmt.importClause
      if (!clause) {
        staticValueSpecs.push(spec)
        continue
      }
      if (clause.isTypeOnly) {
        staticTypeSpecs.push(spec)
        continue
      }
      if (isModuleBuiltinSpec(spec)) {
        if (clause.name) {
          moduleNsIdents.add(clause.name.text)
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            moduleNsIdents.add(clause.namedBindings.name.text)
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue
              const orig = el.propertyName ? el.propertyName.text : el.name.text
              if (orig === 'createRequire') {
                createRequireIdents.add(el.name.text)
              }
            }
          }
        }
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

  const unwrapExpr = (expr: ts.Expression): ts.Expression => {
    let cur = expr
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression
    }
    return cur
  }

  const isRequireModuleCall = (raw: ts.Expression): boolean => {
    const expr = unwrapExpr(raw)
    if (!ts.isCallExpression(expr) || expr.arguments.length < 1) return false
    const arg0 = expr.arguments[0]
    if (
      !arg0 ||
      (!ts.isStringLiteral(arg0) && !ts.isNoSubstitutionTemplateLiteral(arg0))
    ) {
      return false
    }
    if (!isModuleBuiltinSpec(arg0.text)) return false
    const callee = unwrapExpr(expr.expression)
    return ts.isIdentifier(callee) && callee.text === 'require'
  }

  const isCreateRequireCall = (raw: ts.Expression): boolean => {
    const expr = unwrapExpr(raw)
    if (!ts.isCallExpression(expr)) return false
    const callee = unwrapExpr(expr.expression)
    if (ts.isIdentifier(callee) && createRequireIdents.has(callee.text)) {
      return true
    }
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'createRequire'
    ) {
      const recv = unwrapExpr(callee.expression)
      if (ts.isIdentifier(recv) && moduleNsIdents.has(recv.text)) {
        return true
      }
      if (isRequireModuleCall(recv)) {
        return true
      }
    }
    return false
  }

  const collectAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      if (isRequireModuleCall(init)) {
        if (ts.isIdentifier(node.name)) {
          moduleNsIdents.add(node.name.text)
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue
            const orig =
              el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : el.name.text
            if (orig === 'createRequire') {
              createRequireIdents.add(el.name.text)
            }
          }
        }
      } else if (isCreateRequireCall(init) && ts.isIdentifier(node.name)) {
        requireAliasIdents.add(node.name.text)
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      isCreateRequireCall(node.right)
    ) {
      requireAliasIdents.add(node.left.text)
    }
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sf)

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      anyKeywordCount++
    }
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
        const expr = unwrapExpr(node.expression)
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
        const isRequireOrAlias =
          ts.isIdentifier(expr) &&
          (expr.text === 'require' || requireAliasIdents.has(expr.text))
        const isRequireResolve =
          ts.isPropertyAccessExpression(expr) &&
          expr.name.text === 'resolve' &&
          ((ts.isIdentifier(expr.expression) &&
            (expr.expression.text === 'require' ||
              requireAliasIdents.has(expr.expression.text))) ||
            isCreateRequireCall(expr.expression))
        if (
          expr.kind === ts.SyntaxKind.ImportKeyword ||
          isRequireOrAlias ||
          isRequireResolve ||
          isCreateRequireCall(expr) ||
          isMetaRequire
        ) {
          dynamicSpecs.push(firstArg.text)
        }
      }
    } else if (
      (ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isSatisfiesExpression(node)) &&
      containsAnyKeyword(node.type)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      asAnyLines.push(line)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return {
    staticValueSpecs,
    staticTypeSpecs,
    dynamicSpecs,
    asAnyLines,
    anyKeywordCount,
  }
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

function isPackageBackImport(fromFile: string, spec: string): boolean {
  if (
    spec === '@go-hare/claude-code' ||
    spec.startsWith('@go-hare/claude-code/')
  ) {
    return true
  }
  return isUnderSrcRoot(resolveAnyPath(fromFile, spec))
}

function classifyUpwardEdge(
  srcRel: string,
  tgtRel: string,
  isDynamic = false,
): string | null {
  const srcParts = srcRel.split('/')
  const srcTop = `${srcParts[0]}/${srcParts[1]}`
  const tgtParts = tgtRel.split('/')
  const tgtTop = `${tgtParts[0]}/${tgtParts[1]}`
  const isTsx = srcRel.endsWith('.tsx')
  const pair = `${srcRel} -> ${tgtRel}`

  if (
    (srcTop === 'src/utils' ||
      srcTop === 'src/services' ||
      srcTop === 'src/components' ||
      srcTop === 'src/tools' ||
      srcTop === 'src/commands' ||
      srcTop === 'src/hooks' ||
      srcTop === 'src/daemon' ||
      srcTop === 'src/state') &&
    tgtTop === 'src/cli'
  ) {
    return `${srcTop} -> src/cli`
  }
  if (
    (srcTop === 'src/utils' ||
      srcTop === 'src/services' ||
      srcTop === 'src/hooks' ||
      srcTop === 'src/state') &&
    tgtTop === 'src/commands'
  ) {
    return `${srcTop} -> src/commands`
  }
  if (
    (srcTop === 'src/utils' ||
      srcTop === 'src/services' ||
      srcTop === 'src/tools' ||
      srcTop === 'src/components' ||
      srcTop === 'src/hooks' ||
      srcTop === 'src/commands' ||
      srcTop === 'src/state') &&
    tgtTop === 'src/screens'
  ) {
    return `${srcTop} -> src/screens`
  }
  if (
    (srcTop === 'src/services' ||
      srcTop === 'src/tools' ||
      srcTop === 'src/components' ||
      srcTop === 'src/hooks' ||
      srcTop === 'src/commands' ||
      srcTop === 'src/state') &&
    tgtTop === 'src/entrypoints'
  ) {
    return `${srcTop} -> src/entrypoints`
  }
  if (srcTop === 'src/utils' && tgtTop === 'src/entrypoints') {
    if (isDynamic || !ALLOWED_UTILS_TO_ENTRYPOINTS_EDGES.has(pair)) {
      return isDynamic
        ? 'src/utils -> src/entrypoints'
        : 'new src/utils -> src/entrypoints'
    }
  }
  if (
    srcTop === 'src/state' &&
    (tgtTop === 'src/components' || tgtTop === 'src/services')
  ) {
    return `src/state -> ${tgtTop}`
  }
  if (
    srcTop === 'src/state' &&
    (tgtTop === 'src/hooks' || tgtTop === 'src/tasks')
  ) {
    if (isDynamic || !ALLOWED_STATE_TO_HOOKS_OR_TASKS_EDGES.has(pair)) {
      return isDynamic ? `src/state -> ${tgtTop}` : `new src/state -> ${tgtTop}`
    }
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
    if (!ALLOWED_TSX_TO_COMPONENT_EDGES.has(pair)) {
      return `new TSX ${srcTop} -> src/components`
    }
  }
  if (
    srcTop === 'src/bootstrap' &&
    tgtTop !== 'src/bootstrap' &&
    tgtTop !== 'src/types' &&
    !ALLOWED_BOOTSTRAP_TO_UTILS.has(tgtRel)
  ) {
    return `src/bootstrap -> ${tgtTop}`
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
  walkProdFiles(PACKAGES_ROOT, CODE_EXTS, pkgFiles, true)
  pkgFiles.sort()

  const pkgRustFiles: string[] = []
  walkProdFiles(PACKAGES_ROOT, RUST_EXTS, pkgRustFiles)
  pkgRustFiles.sort()

  const srcSet = new Set(srcFiles)

  // Parse all src/ production files once
  const srcEdges = new Map<string, ModuleEdges>()
  const oversizedFiles: Array<{ rel: string; lines: number }> = []
  const stubFiles: string[] = []
  const asAnyViolations: Array<{ rel: string; line: number }> = []
  let totalProdAnyKeywords = 0

  for (const fp of srcFiles) {
    const content = readFileSync(fp, 'utf8')
    const edges = extractModuleEdges(fp, content)
    srcEdges.set(fp, edges)
    const rel = toPosix(relative(ROOT, fp))
    const lines = countLines(content)
    if (lines >= MAX_NON_TEST_FILE_LINES) {
      oversizedFiles.push({ rel, lines })
    }
    if (AUTO_GENERATED_STUB_RE.test(content)) {
      stubFiles.push(rel)
    }
    if (!rel.startsWith('src/types/generated/')) {
      totalProdAnyKeywords += edges.anyKeywordCount
      for (const line of edges.asAnyLines) {
        asAnyViolations.push({ rel, line })
      }
    }
  }

  // [1] packages/* → src/ (static value + static type + dynamic, incl. .d.ts & workspace self-imports) + oversized/stub/as-any checks
  const pkgBackImports: Array<{ rel: string; kind: string; spec: string }> = []
  for (const fp of pkgFiles) {
    if (!statSync(fp).isFile()) continue
    const content = readFileSync(fp, 'utf8')
    const rel = toPosix(relative(ROOT, fp))
    const dts = isDtsFile(rel)
    if (!dts) {
      const lines = countLines(content)
      if (lines >= MAX_NON_TEST_FILE_LINES) {
        oversizedFiles.push({ rel, lines })
      }
      if (AUTO_GENERATED_STUB_RE.test(content)) {
        stubFiles.push(rel)
      }
    }
    const {
      staticValueSpecs,
      staticTypeSpecs,
      dynamicSpecs,
      asAnyLines,
      anyKeywordCount,
    } = extractModuleEdges(fp, content)
    if (!dts) {
      totalProdAnyKeywords += anyKeywordCount
      for (const line of asAnyLines) {
        asAnyViolations.push({ rel, line })
      }
    }
    for (const spec of staticValueSpecs) {
      if (isPackageBackImport(fp, spec)) {
        pkgBackImports.push({ rel, kind: 'static', spec })
      }
    }
    for (const spec of staticTypeSpecs) {
      if (isPackageBackImport(fp, spec)) {
        pkgBackImports.push({ rel, kind: 'type', spec })
      }
    }
    for (const spec of dynamicSpecs) {
      if (isPackageBackImport(fp, spec)) {
        pkgBackImports.push({ rel, kind: 'dynamic', spec })
      }
    }
  }

  // [4-rust] packages/* Rust `.rs` 源码行数硬上限检查
  for (const fp of pkgRustFiles) {
    if (!statSync(fp).isFile()) continue
    const content = readFileSync(fp, 'utf8')
    const rel = toPosix(relative(ROOT, fp))
    const lines = countLines(content)
    if (lines >= MAX_NON_TEST_FILE_LINES) {
      oversizedFiles.push({ rel, lines })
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

  // [3] Upward layer-inversion checks (static = 0 + ratchets, dynamic = strict ratchet)
  const layerViolations: string[] = []
  const observedDynamicUpward = new Set<string>()
  const observedStaticRatchet = new Set<string>()
  for (const fp of srcFiles) {
    const srcRel = toPosix(relative(ROOT, fp))

    for (const tgt of globalAdj.get(fp) ?? []) {
      const tgtRel = toPosix(relative(ROOT, tgt))
      const pair = `${srcRel} -> ${tgtRel}`
      if (
        ALLOWED_UTILS_TO_ENTRYPOINTS_EDGES.has(pair) ||
        ALLOWED_STATE_TO_HOOKS_OR_TASKS_EDGES.has(pair)
      ) {
        observedStaticRatchet.add(pair)
      }
      const rule = classifyUpwardEdge(srcRel, tgtRel, false)
      if (rule) {
        layerViolations.push(`[${rule}] ${pair}`)
      }
    }

    for (const tgt of dynamicAdj.get(fp) ?? []) {
      const tgtRel = toPosix(relative(ROOT, tgt))
      const rule = classifyUpwardEdge(srcRel, tgtRel, true)
      if (rule) {
        const pair = `${srcRel} -> ${tgtRel}`
        observedDynamicUpward.add(pair)
        if (!ALLOWED_DYNAMIC_UPWARD_EDGES.has(pair)) {
          layerViolations.push(`[dynamic ${rule}] ${pair}`)
        }
      }
    }
  }

  const globalSccs = findSccs(srcFiles, globalAdj).sort(
    (a, b) => b.length - a.length,
  )
  const globalSccSizes = globalSccs.map(c => c.length)
  const globalSccViolations: string[] = []
  if (globalSccs.length > MAX_GLOBAL_SRC_SCC_SIZES.length) {
    globalSccViolations.push(
      `SCC 数量超上限: ${globalSccs.length} > ${MAX_GLOBAL_SRC_SCC_SIZES.length}`,
    )
  }
  for (let i = 0; i < globalSccs.length; i++) {
    const cap = MAX_GLOBAL_SRC_SCC_SIZES[i]
    if (cap !== undefined && globalSccs[i]!.length > cap) {
      globalSccViolations.push(
        `第 #${i + 1} 大 SCC 体积膨胀: ${globalSccs[i]!.length} > ${cap}`,
      )
    }
  }

  const staleDynamicRatchet = [...ALLOWED_DYNAMIC_UPWARD_EDGES]
    .filter(pair => !observedDynamicUpward.has(pair))
    .sort()
  const allStaticRatchetEdges = [
    ...ALLOWED_UTILS_TO_ENTRYPOINTS_EDGES,
    ...ALLOWED_STATE_TO_HOOKS_OR_TASKS_EDGES,
  ]
  const staleStaticRatchet = allStaticRatchetEdges
    .filter(pair => !observedStaticRatchet.has(pair))
    .sort()
  const anyKeywordRatchetExcess = Math.max(
    0,
    totalProdAnyKeywords - MAX_PROD_ANY_KEYWORD_COUNT,
  )

  const totalErrors =
    pkgBackImports.length +
    subsystemCycles.reduce((acc, s) => acc + s.cycles.length, 0) +
    globalSccViolations.length +
    layerViolations.length +
    oversizedFiles.length +
    stubFiles.length +
    asAnyViolations.length +
    (anyKeywordRatchetExcess > 0 ? 1 : 0)

  if (!QUIET || totalErrors > 0) {
    console.log(
      `架构适应度体检 — src 生产文件 ${srcFiles.length} 个 · packages 源码文件 ${pkgFiles.length} 个 (+ ${pkgRustFiles.length} Rust) · 护栏子域 ${ZERO_SCC_SUBSYSTEMS.length} 个\n`,
    )
    console.log(
      `[1] packages/* → src/ 跨界反向引用 (静态值+类型+动态, 含 .d.ts): ${pkgBackImports.length}`,
    )
    for (const hit of pkgBackImports) {
      console.log(`      ✗ [${hit.kind}] ${hit.rel} → ${hit.spec}`)
    }

    const totalSubCycles = subsystemCycles.reduce(
      (acc, s) => acc + s.cycles.length,
      0,
    )
    console.log(
      `[2] ${ZERO_SCC_SUBSYSTEMS.length} 大核心子域内部静态值循环 (SCC): ${totalSubCycles} · 全库跨子域 SCC 棘轮: ${globalSccs.length}/${MAX_GLOBAL_SRC_SCC_SIZES.length} (体积 [${globalSccSizes.join(', ')}] ≤ [${MAX_GLOBAL_SRC_SCC_SIZES.join(', ')}])`,
    )
    for (const s of subsystemCycles) {
      for (const c of s.cycles) {
        console.log(`      ✗ ${s.dir} (${c.length} 文件): ${c.join(' ↔ ')}`)
      }
    }
    for (const msg of globalSccViolations) {
      console.log(`      ✗ ${msg}`)
    }
    if (globalSccViolations.length > 0) {
      for (const c of globalSccs) {
        const sample = c
          .slice(0, 5)
          .map(p => toPosix(relative(ROOT, p)))
          .join(' ↔ ')
        console.log(`      ✗ [global SCC ${c.length} 文件] ${sample}`)
      }
    }

    console.log(
      `[3] 层间向上倒挂依赖违例 (静态棘轮 ${observedStaticRatchet.size}/${allStaticRatchetEdges.length}, 动态棘轮 ${observedDynamicUpward.size}/${ALLOWED_DYNAMIC_UPWARD_EDGES.size}): ${layerViolations.length}`,
    )
    for (const v of layerViolations) {
      console.log(`      ✗ ${v}`)
    }
    if (staleStaticRatchet.length > 0) {
      console.log(
        `      ℹ 静态层间棘轮可收缩（已清理 ${staleStaticRatchet.length} 条）：`,
      )
      for (const pair of staleStaticRatchet) {
        console.log(`        - ${pair}`)
      }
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
      `[4] 非测试单文件超过 ${MAX_NON_TEST_FILE_LINES} 行上限 (TS/JS + Rust): ${oversizedFiles.length}`,
    )
    for (const f of oversizedFiles) {
      console.log(`      ✗ ${f.rel} (${f.lines} 行)`)
    }

    console.log(`[5] 残留 Auto-generated stub 标记: ${stubFiles.length}`)
    for (const f of stubFiles) {
      console.log(`      ✗ ${f}`)
    }

    console.log(
      `[6] 手写生产代码嵌套 any 断言/satisfies (递归 AST): ${asAnyViolations.length}`,
    )
    for (const hit of asAnyViolations) {
      console.log(`      ✗ ${hit.rel}:${hit.line}`)
    }
    console.log(
      `[6b] 手写生产代码 AnyKeyword 注解棘轮: ${totalProdAnyKeywords} ≤ ${MAX_PROD_ANY_KEYWORD_COUNT}`,
    )
    if (anyKeywordRatchetExcess > 0) {
      console.log(
        `      ✗ 生产代码 AnyKeyword 注解数超出棘轮上限: ${totalProdAnyKeywords} > ${MAX_PROD_ANY_KEYWORD_COUNT}`,
      )
    } else if (totalProdAnyKeywords < MAX_PROD_ANY_KEYWORD_COUNT) {
      console.log(
        `      ℹ AnyKeyword 棘轮可收缩（当前 ${totalProdAnyKeywords} < 上限 ${MAX_PROD_ANY_KEYWORD_COUNT}）`,
      )
    }

    console.log(
      totalErrors === 0
        ? '\n通过：全部 6 项架构红线均为 0 违例。'
        : `\n失败：发现 ${totalErrors} 项架构红线违例。`,
    )
  }

  process.exit(totalErrors === 0 ? 0 : 1)
}

if (import.meta.main) {
  main()
}
