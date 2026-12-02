/**
 * Official 2.1.323 #1966, #1967, #2184:
 * - #1966: TypeScript type checking of a plugin's TS hooks module in `claude plugin validate`
 *   (findings are warnings; `--strict` fails on them).
 * - #1967: Static analysis of `engine.create` hook `$` nouns (adds, adds unless there,
 *   withholds, replaces).
 * - #2184: Strict accepted-form validation for `engine.create` hooks in `claude plugin validate`.
 */
import * as fs from 'fs'
import { createRequire } from 'module'
import * as path from 'path'
import type * as TS from 'typescript'

export type ValidationError = {
  path: string
  message: string
  code?: string
}

const CORE_ENGINE_NOUNS_DEFAULT: readonly string[] = [
  'plugin',
  'state',
  'tool',
  'ui',
  'fs',
  'http',
  'log',
  'session',
  'settings',
  'command',
  'event',
  'decision',
  'flag',
]

const FORBIDDEN_VALUE_IDENTIFIERS = new Set(['undefined', 'NaN', 'Infinity'])
const ENGINE_PLUGIN_NOUN = 'plugin'
const ALLOWED_PLUGIN_PROPS = new Set(['root', 'name'])
const NEXT_ALLOWED_PROPS = new Set(['signal', 'is', 'event', 'origin'])
const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])

class EngineFormRefusal extends Error {
  readonly file: string
  readonly line: number
  readonly construct: string

  constructor(file: string, line: number, construct: string) {
    super(
      `engine.create hook is not written in the accepted form (${file}:${line}): ${construct}`,
    )
    this.name = 'EngineFormRefusal'
    this.file = file
    this.line = line
    this.construct = construct
  }
}

export type EngineCreateAnalysisResult =
  | {
      isInForm: true
      added: string[]
      addedUnlessThere: string[]
      withheld: string[] | 'everything'
    }
  | {
      isInForm: false
      file: string
      line: number
      part: string
      message: string
    }

const MAX_ENGINE_SCAN_SCOPE_DEPTH = 2000
const MAX_ENGINE_SCAN_AST_DEPTH = 2200
const MAX_PREPARSE_EXPR_NESTING = 512

/**
 * Fast O(n) pre-parse nesting scan for `(` / `[` delimiters (ignoring strings
 * and comments) so deeply nested expressions like `"(".repeat(4000)` are
 * rejected before TypeScript's recursive-descent parser stack-overflows.
 */
export function findExcessiveExprNestingLine(
  source: string,
  maxDepth: number = MAX_PREPARSE_EXPR_NESTING,
): number | undefined {
  let depth = 0
  let line = 1
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]!
    if (ch === '\n') {
      line += 1
      i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1
        i += 1
      }
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i += 1
      while (i < len && source[i] !== q) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1
          i += 2
          continue
        }
        if (source[i] === '\n') line += 1
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '(' || ch === '[') {
      depth += 1
      if (depth > maxDepth) return line
    } else if (ch === ')' || ch === ']') {
      if (depth > 0) depth -= 1
    }
    i += 1
  }
  return undefined
}

/**
 * Official 2.1.333 (#319): memoize TypeScript compiler loading and lib
 * SourceFile parsing across mod validations so `claude plugin validate` does
 * not reload the ~9 MB compiler or re-parse lib.*.d.ts on every module.
 */
let cachedTypeScriptModule: typeof TS | null | undefined
const cachedLibSourceFiles = new Map<string, TS.SourceFile>()

export function loadTypeScript(): typeof TS | undefined {
  if (cachedTypeScriptModule !== undefined) {
    return cachedTypeScriptModule ?? undefined
  }
  try {
    // Resolve dynamically at runtime so Bun's bundler does not inline the
    // ~9 MB TypeScript compiler into dist/cli.js or dist/functionHooksWorker.js.
    const spec = ['type', 'script'].join('')
    const loaded = createRequire(import.meta.url)(spec) as typeof TS
    cachedTypeScriptModule = loaded
    return loaded
  } catch {
    cachedTypeScriptModule = null
    return undefined
  }
}

export type ModRegistrationKind = 'command' | 'tool' | 'agent'

export type ModRegistrationSummary = {
  command: string[]
  tool: string[]
  agent: string[]
  /** Kinds where a `$.<kind>.register(...)` call exists without a statically spelled literal name. */
  unread: ModRegistrationKind[]
}

export type ModStaticAnalysis = {
  registers: ModRegistrationSummary
  mayTakePromptEnter: boolean
  notes: string[]
}

function extractStaticStringLiteral(
  ts: typeof TS,
  expr: TS.Expression,
): string | undefined {
  const unwrapped = unwrapParens(ts, expr)
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text
  }
  return undefined
}

function matcherPropertyAllowsAnyOf(
  ts: typeof TS,
  valueExpr: TS.Expression,
  targets: readonly string[],
): boolean {
  const unwrapped = unwrapParens(ts, valueExpr)
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return targets.includes(unwrapped.text)
  }
  if (ts.isRegularExpressionLiteral(unwrapped)) {
    try {
      const text = unwrapped.text
      const lastSlash = text.lastIndexOf('/')
      const pattern = text.slice(1, lastSlash)
      const flags = text.slice(lastSlash + 1)
      const re = new RegExp(pattern, flags)
      return targets.some(t => re.test(t))
    } catch {
      return true
    }
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.some(el =>
      ts.isSpreadElement(el)
        ? true
        : matcherPropertyAllowsAnyOf(ts, el, targets),
    )
  }
  // Dynamic or non-literal matcher expression: conservatively may match.
  return true
}

function uiKeyMatcherMayTakePromptEnter(
  ts: typeof TS,
  matcherArg: TS.Expression | undefined,
): boolean {
  if (matcherArg === undefined) return true
  const unwrapped = unwrapParens(ts, matcherArg)
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return true
  }
  let componentAllowsPrompt = true
  let requestIdAllowsPrompt = true
  let keyAllowsEnter = true

  for (const prop of unwrapped.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      // Spread or shorthand — conservatively assume it may match.
      continue
    }
    const keyName =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
        ? prop.name.text
        : undefined
    if (keyName === 'component') {
      componentAllowsPrompt = matcherPropertyAllowsAnyOf(ts, prop.initializer, [
        'Prompt',
      ])
    } else if (keyName === 'requestId') {
      requestIdAllowsPrompt = matcherPropertyAllowsAnyOf(ts, prop.initializer, [
        'site:prompt',
      ])
    } else if (keyName === 'key') {
      keyAllowsEnter = matcherPropertyAllowsAnyOf(ts, prop.initializer, [
        'return',
        'enter',
      ])
    }
  }

  return componentAllowsPrompt && requestIdAllowsPrompt && keyAllowsEnter
}

const REGISTER_KINDS: readonly ModRegistrationKind[] = [
  'command',
  'tool',
  'agent',
]

/**
 * Official 2.1.333 (#160, #315, #319, #321):
 * - Extracts literal names spelled at `$.command.register`, `$.tool.register`,
 *   and `$.agent.register`, marking kinds whose call may register dynamic/other
 *   names in `registers.unread`.
 * - Detects `on('ui.key', ...)` hooks that may take Enter in the prompt box.
 * - Uses a fast string pre-check so modules without `.register` or `ui.key`
 *   skip AST construction completely (#319).
 */
export function analyzeModRegistrationsAndPromptEnter(
  moduleLabel: string,
  source: string,
): ModStaticAnalysis {
  const registers: ModRegistrationSummary = {
    command: [],
    tool: [],
    agent: [],
    unread: [],
  }
  if (!source.includes('.register') && !source.includes('ui.key')) {
    return { registers, mayTakePromptEnter: false, notes: [] }
  }
  const ts = loadTypeScript()
  if (!ts) {
    return { registers, mayTakePromptEnter: false, notes: [] }
  }

  const sf = ts.createSourceFile(
    moduleLabel.endsWith('.tsx') || moduleLabel.endsWith('.jsx')
      ? moduleLabel
      : `${moduleLabel}.ts`,
    source,
    ts.ScriptTarget.Latest,
    true,
  )

  const spelled = {
    command: new Set<string>(),
    tool: new Set<string>(),
    agent: new Set<string>(),
  }
  const unread = new Set<ModRegistrationKind>()
  let mayTakePromptEnter = false

  const visit = (node: TS.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = unwrapParens(ts, node.expression)

      // Match `$.command.register(...)`, `$.tool.register(...)`, `$.agent.register(...)`
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.name.text === 'register' &&
        ts.isPropertyAccessExpression(unwrapParens(ts, expr.expression))
      ) {
        const outer = unwrapParens(
          ts,
          expr.expression,
        ) as TS.PropertyAccessExpression
        const kind = outer.name.text as ModRegistrationKind
        if (REGISTER_KINDS.includes(kind)) {
          const firstArg = node.arguments[0]
          let foundLiteral = false
          if (firstArg !== undefined) {
            const argUnwrapped = unwrapParens(ts, firstArg)
            if (ts.isObjectLiteralExpression(argUnwrapped)) {
              for (const prop of argUnwrapped.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  (ts.isIdentifier(prop.name) ||
                    ts.isStringLiteral(prop.name)) &&
                  prop.name.text === 'name'
                ) {
                  const lit = extractStaticStringLiteral(ts, prop.initializer)
                  if (lit !== undefined && lit.length > 0) {
                    spelled[kind].add(lit)
                    foundLiteral = true
                  }
                }
              }
            }
          }
          if (!foundLiteral) {
            unread.add(kind)
          }
        }
      }

      // Match `on('ui.key', ...)`
      if (node.arguments.length >= 2) {
        const firstArg = node.arguments[0]
        const eventName =
          firstArg !== undefined
            ? extractStaticStringLiteral(ts, firstArg)
            : undefined
        if (eventName === 'ui.key') {
          const matcherArg =
            node.arguments.length >= 3 ? node.arguments[1] : undefined
          if (uiKeyMatcherMayTakePromptEnter(ts, matcherArg)) {
            mayTakePromptEnter = true
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)

  registers.command = [...spelled.command].sort()
  registers.tool = [...spelled.tool].sort()
  registers.agent = [...spelled.agent].sort()
  registers.unread = REGISTER_KINDS.filter(k => unread.has(k))

  const notes: string[] = []
  for (const kind of REGISTER_KINDS) {
    if (registers[kind].length > 0) {
      notes.push(
        `${moduleLabel} spelled at $.${kind}.register: ${registers[kind].join(', ')}`,
      )
    }
  }
  if (registers.unread.length > 0) {
    notes.push(
      `${moduleLabel} may register what it does not spell at: ${registers.unread.map(k => `$.${k}`).join(', ')}`,
    )
  }
  if (mayTakePromptEnter) {
    notes.push(`${moduleLabel} may take Enter in the prompt box`)
  }

  return { registers, mayTakePromptEnter, notes }
}

function lineOf(sf: TS.SourceFile, node: TS.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function unwrapParens(ts: typeof TS, expr: TS.Expression): TS.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression
  }
  return cur
}

function isFunctionLike(
  ts: typeof TS,
  node: TS.Node | undefined,
): node is TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration {
  return (
    node !== undefined &&
    (ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node))
  )
}

function isNestedFunctionScope(ts: typeof TS, node: TS.Node): boolean {
  return (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  )
}

function walkWithinFn(
  ts: typeof TS,
  root: TS.Node,
  visit: (node: TS.Node) => void,
): void {
  const step = (node: TS.Node): void => {
    visit(node)
    ts.forEachChild(node, child => {
      if (isNestedFunctionScope(ts, child)) return
      step(child)
    })
  }
  ts.forEachChild(root, child => {
    if (isNestedFunctionScope(ts, child)) return
    step(child)
  })
}

function walkAll(
  ts: typeof TS,
  root: TS.Node,
  visit: (node: TS.Node) => void,
): void {
  const step = (node: TS.Node): void => {
    visit(node)
    ts.forEachChild(node, step)
  }
  ts.forEachChild(root, step)
}

function isIdentifierReference(ts: typeof TS, id: TS.Identifier): boolean {
  const parent = id.parent
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false
  if (ts.isPropertyAssignment(parent) && parent.name === id) return false
  if (ts.isMethodDeclaration(parent) && parent.name === id) return false
  if (ts.isBindingElement(parent) && parent.propertyName === id) return false
  if (ts.isBindingElement(parent) && parent.name === id) return false
  if (ts.isVariableDeclaration(parent) && parent.name === id) return false
  if (ts.isParameter(parent) && parent.name === id) return false
  if (ts.isFunctionDeclaration(parent) && parent.name === id) return false
  if (ts.isFunctionExpression(parent) && parent.name === id) return false
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent)) return false
  if (ts.isTypeReferenceNode(parent) || ts.isTypeAliasDeclaration(parent))
    return false
  return true
}

function collectIdentifierRefs(
  ts: typeof TS,
  fnBody: TS.Node,
  name: string,
): TS.Identifier[] {
  const refs: TS.Identifier[] = []
  walkAll(ts, fnBody, node => {
    if (
      ts.isIdentifier(node) &&
      node.text === name &&
      isIdentifierReference(ts, node)
    ) {
      refs.push(node)
    }
  })
  return refs
}

function collectDeclarationsOf(
  ts: typeof TS,
  fnNode: TS.Node,
  name: string,
): TS.Identifier[] {
  const decls: TS.Identifier[] = []
  walkAll(ts, fnNode, node => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      decls.push(node.name)
    }
  })
  return decls
}

function isWriteToIdentifier(ts: typeof TS, id: TS.Identifier): boolean {
  let cur: TS.Node = id
  while (
    cur.parent &&
    ((ts.isPropertyAccessExpression(cur.parent) &&
      cur.parent.expression === cur) ||
      (ts.isElementAccessExpression(cur.parent) &&
        cur.parent.expression === cur))
  ) {
    cur = cur.parent
  }
  const parent = cur.parent
  if (!parent) return false
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === cur &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true
  }
  if (
    ts.isPrefixUnaryExpression(parent) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return true
  }
  if (ts.isPostfixUnaryExpression(parent)) return true
  if (ts.isDeleteExpression(parent)) return true
  return false
}

function getPropertyKeyName(
  ts: typeof TS,
  prop: TS.ObjectLiteralElementLike,
  refuse: (node: TS.Node, msg: string) => never,
): string {
  if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
    refuse(prop, 'an accessor')
  }
  if (ts.isMethodDeclaration(prop)) {
    refuse(prop, 'a method')
  }
  if (ts.isShorthandPropertyAssignment(prop)) {
    const key = prop.name.text
    if (key === '__proto__') refuse(prop, 'a __proto__ key')
    if (key === 'then') refuse(prop, 'a then key')
    return key
  }
  if (!ts.isPropertyAssignment(prop)) {
    refuse(prop, 'a key that is not a plain name')
  }
  const name = prop.name
  if (ts.isComputedPropertyName(name)) {
    refuse(prop, 'a computed key')
  }
  let key: string | undefined
  if (ts.isIdentifier(name)) key = name.text
  else if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    key = name.text
  if (key === undefined) {
    refuse(prop, 'a key that is not a plain name')
  }
  if (key === '__proto__') refuse(prop, 'a __proto__ key')
  if (key === 'then') refuse(prop, 'a then key')
  return key
}

function isAllowedNounValue(
  ts: typeof TS,
  expr: TS.Expression,
  disallowedNames: ReadonlySet<string>,
): boolean {
  const e = unwrapParens(ts, expr)
  if (ts.isAwaitExpression(e)) {
    return isAllowedNounValue(ts, e.expression, disallowedNames)
  }
  if (
    ts.isObjectLiteralExpression(e) ||
    ts.isCallExpression(e) ||
    ts.isNewExpression(e)
  ) {
    return true
  }
  if (ts.isPropertyAccessExpression(e)) {
    let root: TS.Expression = e
    while (ts.isPropertyAccessExpression(root)) root = root.expression
    return !ts.isIdentifier(root) || !disallowedNames.has(root.text)
  }
  if (ts.isIdentifier(e)) {
    return (
      !FORBIDDEN_VALUE_IDENTIFIERS.has(e.text) && !disallowedNames.has(e.text)
    )
  }
  return false
}

function analyzeReturnedObjectLiteral(
  ts: typeof TS,
  obj: TS.ObjectLiteralExpression,
  isAllowedSpreadExpr: (expr: TS.Expression) => boolean,
  disallowedNames: ReadonlySet<string>,
  refuse: (node: TS.Node, msg: string) => never,
): { added: string[]; addedUnlessThere: string[] } {
  const added: string[] = []
  const addedUnlessThere: string[] = []
  const seen = new Set<string>()
  const spreadIdx = obj.properties.findIndex(p => ts.isSpreadAssignment(p))

  obj.properties.forEach((prop, idx) => {
    if (ts.isSpreadAssignment(prop)) {
      if (!isAllowedSpreadExpr(unwrapParens(ts, prop.expression))) {
        refuse(prop, 'a spread of anything but the value of next(e)')
      }
      if (idx !== spreadIdx) {
        refuse(prop, 'a spread of the value of next(e) more than once')
      }
      return
    }
    const key = getPropertyKeyName(ts, prop, refuse)
    if (seen.has(key)) {
      refuse(prop, `the key ${JSON.stringify(key)} written twice`)
    }
    seen.add(key)
    const valueExpr = ts.isShorthandPropertyAssignment(prop)
      ? prop.name
      : (prop as TS.PropertyAssignment).initializer
    if (!isAllowedNounValue(ts, valueExpr, disallowedNames)) {
      refuse(
        valueExpr,
        `the value of ${JSON.stringify(key)}, which is not an object, a name or a call`,
      )
    }
    if (spreadIdx !== -1 && idx < spreadIdx) {
      addedUnlessThere.push(key)
    } else {
      added.push(key)
    }
  })

  return { added, addedUnlessThere }
}

function isValidBaseUsage(
  ts: typeof TS,
  id: TS.Identifier,
  returnExpr: TS.Expression,
): boolean {
  const unwrappedReturn = unwrapParens(ts, returnExpr)
  if (id === unwrappedReturn) return true
  if (
    ts.isSpreadAssignment(id.parent) &&
    unwrapParens(ts, id.parent.expression) === id &&
    id.parent.parent === unwrappedReturn
  ) {
    return true
  }
  // Allow base.noun.method(...) or base.plugin.root / base.plugin.name
  const p1 = id.parent
  if (
    ts.isPropertyAccessExpression(p1) &&
    p1.expression === id &&
    !p1.questionDotToken
  ) {
    const p2 = p1.parent
    if (
      ts.isPropertyAccessExpression(p2) &&
      p2.expression === p1 &&
      !p2.questionDotToken
    ) {
      const noun = p1.name.text
      const prop = p2.name.text
      if (noun === ENGINE_PLUGIN_NOUN) {
        return ALLOWED_PLUGIN_PROPS.has(prop) && !isWriteToIdentifier(ts, id)
      }
      if (noun !== '__proto__' && prop !== '__proto__') {
        return (
          ts.isCallExpression(p2.parent) &&
          p2.parent.expression === p2 &&
          !p2.parent.questionDotToken
        )
      }
    }
  }
  return false
}

function extractReturnExpression(
  ts: typeof TS,
  fn: TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration,
  refuse: (node: TS.Node, msg: string) => never,
): TS.Expression {
  const body = fn.body
  if (!body) {
    refuse(fn, 'a hook with no body')
  }
  if (!ts.isBlock(body)) {
    return unwrapParens(ts, body)
  }
  const returns: TS.ReturnStatement[] = []
  walkWithinFn(ts, body, node => {
    if (ts.isReturnStatement(node)) returns.push(node)
  })
  const lastStmt = body.statements.at(-1)
  const earlierReturn = returns.find(r => r !== lastStmt)
  if (earlierReturn !== undefined) {
    refuse(
      earlierReturn,
      "a return that is not the one last statement of the hook's body",
    )
  }
  if (!lastStmt || !ts.isReturnStatement(lastStmt)) {
    refuse(lastStmt ?? body, 'a hook whose last statement is not its return')
  }
  if (!lastStmt.expression) {
    refuse(lastStmt, 'a return with no value')
  }
  return unwrapParens(ts, lastStmt.expression)
}

function analyzeEngineCreateFunction(
  ts: typeof TS,
  sf: TS.SourceFile,
  moduleName: string,
  fn: TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration,
): Extract<EngineCreateAnalysisResult, { isInForm: true }> {
  const refuse = (node: TS.Node, construct: string): never => {
    throw new EngineFormRefusal(moduleName, lineOf(sf, node), construct)
  }

  const [firstParam, eventParam, nextParam] = fn.parameters
  if (firstParam && ts.isIdentifier(firstParam.name)) {
    const firstRefs = collectIdentifierRefs(
      ts,
      fn.body ?? fn,
      firstParam.name.text,
    )
    if (firstRefs[0] !== undefined) {
      return refuse(firstRefs[0], `a use of ${firstParam.name.text}`)
    }
  }

  const paramNames = new Set<string>()
  for (const p of fn.parameters) {
    if (ts.isIdentifier(p.name)) paramNames.add(p.name.text)
  }

  // Validate event param: no redeclaration, no writes
  const eventName =
    eventParam && ts.isIdentifier(eventParam.name)
      ? eventParam.name.text
      : undefined
  if (eventParam && eventName !== undefined) {
    const dupDecls = collectDeclarationsOf(ts, fn, eventName).filter(
      d => d !== eventParam.name,
    )
    if (dupDecls[0] !== undefined) {
      refuse(dupDecls[0], `"${eventName}" declared a second time in the hook`)
    }
    for (const ref of collectIdentifierRefs(ts, fn.body ?? fn, eventName)) {
      if (isWriteToIdentifier(ts, ref)) {
        refuse(ref, `a write to ${eventName}`)
      }
    }
  }

  const returnExpr = extractReturnExpression(ts, fn, refuse)

  // Case 1: no `next` parameter → must return an object literal, withholds everything
  if (
    eventName === undefined ||
    nextParam === undefined ||
    !ts.isIdentifier(nextParam.name)
  ) {
    if (!ts.isObjectLiteralExpression(returnExpr)) {
      return refuse(
        returnExpr,
        'a hook with no next that returns anything but an object literal',
      )
    }
    const objResult = analyzeReturnedObjectLiteral(
      ts,
      returnExpr,
      () => false,
      paramNames,
      refuse,
    )
    return {
      isInForm: true,
      ...objResult,
      withheld: 'everything',
    }
  }

  // Case 2: `next` parameter is present
  const nextName = nextParam.name.text
  const dupNextDecls = collectDeclarationsOf(ts, fn, nextName).filter(
    d => d !== nextParam.name,
  )
  if (dupNextDecls[0] !== undefined) {
    refuse(dupNextDecls[0], `"${nextName}" declared a second time in the hook`)
  }

  const isNextCall = (node: TS.Node | undefined): boolean => {
    if (!node || !ts.isCallExpression(node) || node.questionDotToken) {
      return false
    }
    return (
      ts.isIdentifier(node.expression) &&
      node.expression.text === nextName &&
      node.arguments.length === 1 &&
      ts.isIdentifier(node.arguments[0]!) &&
      node.arguments[0]!.text === eventName
    )
  }

  const isAwaitNextCall = (node: TS.Node | undefined): boolean => {
    if (!node) return false
    const u = ts.isExpression(node) ? unwrapParens(ts, node) : node
    return ts.isAwaitExpression(u) && isNextCall(unwrapParens(ts, u.expression))
  }

  const isAllowedNextPropAccess = (id: TS.Identifier): boolean =>
    ts.isPropertyAccessExpression(id.parent) &&
    id.parent.expression === id &&
    NEXT_ALLOWED_PROPS.has(id.parent.name.text)

  const nextRefs = collectIdentifierRefs(ts, fn.body ?? fn, nextName).filter(
    ref => !isAllowedNextPropAccess(ref),
  )
  const [firstNextRef, secondNextRef] = nextRefs
  if (firstNextRef === undefined) {
    refuse(nextParam, 'a next parameter the hook never calls')
  }
  if (secondNextRef !== undefined) {
    refuse(secondNextRef, `${nextName} called or used more than once`)
  }

  const nextCallNode = firstNextRef.parent
  if (!isNextCall(nextCallNode)) {
    refuse(
      firstNextRef,
      `${nextName} used as anything but ${nextName}(${eventName})`,
    )
  }

  // Check if `await next(e)` is bound in a top-level `const` declaration in fn body
  let boundBase: { name: string; withheld: string[] } | undefined
  if (fn.body && ts.isBlock(fn.body)) {
    for (const stmt of fn.body.statements) {
      if (
        ts.isVariableStatement(stmt) &&
        (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
        stmt.declarationList.declarations.length === 1
      ) {
        const decl = stmt.declarationList.declarations[0]!
        if (decl.initializer && isAwaitNextCall(decl.initializer)) {
          if (ts.isIdentifier(decl.name)) {
            const dup = collectDeclarationsOf(ts, fn, decl.name.text).filter(
              d => d !== decl.name,
            )
            if (dup[0] !== undefined) {
              refuse(
                dup[0],
                `"${decl.name.text}" declared a second time in the hook`,
              )
            }
            boundBase = { name: decl.name.text, withheld: [] }
          } else if (ts.isObjectBindingPattern(decl.name)) {
            const lastEl = decl.name.elements.at(-1)
            if (
              !lastEl ||
              !lastEl.dotDotDotToken ||
              !ts.isIdentifier(lastEl.name)
            ) {
              return refuse(
                decl.name,
                'a destructure of next(e) with no plain rest',
              )
            }
            const restIdent = lastEl.name
            const dupRest = collectDeclarationsOf(
              ts,
              fn,
              restIdent.text,
            ).filter(d => d !== restIdent)
            if (dupRest[0] !== undefined) {
              return refuse(
                dupRest[0],
                `"${restIdent.text}" declared a second time in the hook`,
              )
            }
            const withheld: string[] = []
            for (const el of decl.name.elements.slice(0, -1)) {
              if (
                el.dotDotDotToken ||
                el.propertyName !== undefined ||
                el.initializer !== undefined ||
                !ts.isIdentifier(el.name) ||
                el.name.text === '__proto__'
              ) {
                return refuse(
                  el,
                  'a key in the destructure of next(e) that is not a plain name',
                )
              }
              const keyIdent = el.name
              const dupKey = collectDeclarationsOf(
                ts,
                fn,
                keyIdent.text,
              ).filter(d => d !== keyIdent)
              if (dupKey[0] !== undefined) {
                return refuse(
                  dupKey[0],
                  `"${keyIdent.text}" declared a second time in the hook`,
                )
              }
              const withheldRefs = collectIdentifierRefs(
                ts,
                fn.body,
                keyIdent.text,
              )
              if (withheldRefs[0] !== undefined) {
                return refuse(
                  withheldRefs[0],
                  `a read of ${keyIdent.text}, which the hook withholds`,
                )
              }
              withheld.push(keyIdent.text)
            }
            boundBase = { name: restIdent.text, withheld }
          } else {
            refuse(
              decl.name,
              'a binding of next(e) that is not a name or a destructure',
            )
          }
          break
        }
      }
    }
  }

  // Verify `next(e)` is either bound via the single const or directly returned / spread in return
  if (boundBase === undefined) {
    const directReturn =
      nextCallNode === returnExpr ||
      (ts.isAwaitExpression(nextCallNode.parent) &&
        (nextCallNode.parent === returnExpr ||
          (ts.isSpreadAssignment(nextCallNode.parent.parent) &&
            nextCallNode.parent.parent.parent === returnExpr)))
    if (!directReturn) {
      refuse(
        firstNextRef,
        `${nextName}(${eventName}) anywhere but as await ${nextName}(${eventName}) in the hook's one const or its return`,
      )
    }
  } else {
    // Check all references to boundBase.name
    for (const ref of collectIdentifierRefs(
      ts,
      fn.body ?? fn,
      boundBase.name,
    )) {
      if (!isValidBaseUsage(ts, ref, returnExpr)) {
        refuse(
          ref,
          `a use of ${boundBase.name} other than the return, ${boundBase.name}.noun.event(...), ${boundBase.name}.plugin.root and ${boundBase.name}.plugin.name`,
        )
      }
    }
  }

  const withheld = boundBase?.withheld ?? []
  const isSpreadTarget = boundBase
    ? (expr: TS.Expression): boolean =>
        ts.isIdentifier(expr) && expr.text === boundBase.name
    : (expr: TS.Expression): boolean => isAwaitNextCall(expr)

  if (
    isSpreadTarget(returnExpr) ||
    (boundBase === undefined && isNextCall(returnExpr))
  ) {
    return {
      isInForm: true,
      added: [],
      addedUnlessThere: [],
      withheld,
    }
  }

  if (!ts.isObjectLiteralExpression(returnExpr)) {
    return refuse(returnExpr, 'a return of anything but the forms above')
  }

  const disallowed = new Set(paramNames)
  if (boundBase !== undefined) disallowed.add(boundBase.name)

  const objResult = analyzeReturnedObjectLiteral(
    ts,
    returnExpr,
    isSpreadTarget,
    disallowed,
    refuse,
  )

  if (!returnExpr.properties.some(p => ts.isSpreadAssignment(p))) {
    return refuse(
      returnExpr,
      'a return with no spread of the value of next(e); to withhold everything, leave next out of the parameters',
    )
  }

  const overlap = [...objResult.added, ...objResult.addedUnlessThere].find(k =>
    withheld.includes(k),
  )
  if (overlap !== undefined) {
    refuse(returnExpr, `${JSON.stringify(overlap)} both withheld and written`)
  }

  return {
    isInForm: true,
    ...objResult,
    withheld,
  }
}

/**
 * Official 2.1.323 #1967 & #2184 (`PQt`): analyze `on("engine.create", ...)`
 * in a plugin hooks module source file. Returns `undefined` when the module
 * registers no `engine.create` hook.
 */
export function analyzeEngineCreateHookInSource(
  moduleName: string,
  source: string,
): EngineCreateAnalysisResult | undefined {
  const ts = loadTypeScript()
  if (!ts) return undefined

  const excessiveLine = findExcessiveExprNestingLine(source)
  if (excessiveLine !== undefined) {
    return {
      isInForm: false,
      file: moduleName,
      line: excessiveLine,
      part: 'scope-depth',
      message: `${moduleName}:${excessiveLine}: code nested too deep to scan (more than ${MAX_PREPARSE_EXPR_NESTING} nested expression levels)`,
    }
  }

  let sf: TS.SourceFile
  try {
    sf = ts.createSourceFile(moduleName, source, ts.ScriptTarget.Latest, true)
  } catch (err) {
    if (err instanceof RangeError) {
      return {
        isInForm: false,
        file: moduleName,
        line: 1,
        part: 'scope-depth',
        message: `${moduleName}:1: code nested too deep to scan`,
      }
    }
    throw err
  }

  // Iterative scope-depth AND total AST-depth check before recursive AST walks
  // to prevent stack overflow from deeply nested expressions like `((((1))))`.
  {
    const stack: Array<{
      node: TS.Node
      scopeDepth: number
      astDepth: number
    }> = [{ node: sf, scopeDepth: 0, astDepth: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()!
      const isScope =
        isFunctionLike(ts, current.node) ||
        ts.isBlock(current.node) ||
        ts.isForStatement(current.node) ||
        ts.isForInStatement(current.node) ||
        ts.isForOfStatement(current.node) ||
        ts.isWhileStatement(current.node) ||
        ts.isDoStatement(current.node) ||
        ts.isSwitchStatement(current.node) ||
        ts.isCatchClause(current.node)
      const nextScopeDepth = isScope
        ? current.scopeDepth + 1
        : current.scopeDepth
      const nextAstDepth = current.astDepth + 1
      if (
        nextScopeDepth > MAX_ENGINE_SCAN_SCOPE_DEPTH ||
        nextAstDepth > MAX_ENGINE_SCAN_AST_DEPTH
      ) {
        const line =
          sf.getLineAndCharacterOfPosition(current.node.getStart(sf)).line + 1
        return {
          isInForm: false,
          file: moduleName,
          line,
          part: 'scope-depth',
          message:
            nextScopeDepth > MAX_ENGINE_SCAN_SCOPE_DEPTH
              ? `${moduleName}:${line}: code nested too deep to scan (more than ${MAX_ENGINE_SCAN_SCOPE_DEPTH} scopes)`
              : `${moduleName}:${line}: code nested too deep to scan (more than ${MAX_ENGINE_SCAN_AST_DEPTH} AST levels)`,
        }
      }
      ts.forEachChild(current.node, child => {
        stack.push({
          node: child,
          scopeDepth: nextScopeDepth,
          astDepth: nextAstDepth,
        })
      })
    }
  }

  // Collect top-level named function bindings for `on("engine.create", myHook)`
  const topLevelFns = new Map<
    string,
    TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration
  >()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topLevelFns.set(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          isFunctionLike(ts, unwrapParens(ts, decl.initializer))
        ) {
          topLevelFns.set(
            decl.name.text,
            unwrapParens(ts, decl.initializer) as
              | TS.ArrowFunction
              | TS.FunctionExpression,
          )
        }
      }
    }
  }

  // Find all `on("engine.create", ...)` calls
  const calls: TS.CallExpression[] = []
  walkAll(ts, sf, node => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'on' &&
      node.arguments.length >= 2
    ) {
      const first = node.arguments[0]!
      if (
        (ts.isStringLiteral(first) ||
          ts.isNoSubstitutionTemplateLiteral(first)) &&
        first.text === 'engine.create'
      ) {
        calls.push(node)
      }
    }
  })

  if (calls.length === 0) return undefined

  try {
    if (calls.length > 1) {
      throw new EngineFormRefusal(
        moduleName,
        lineOf(sf, calls[1]!),
        'a second engine.create hook',
      )
    }
    const call = calls[0]!
    if (call.arguments.length >= 3) {
      throw new EngineFormRefusal(
        moduleName,
        lineOf(sf, call.arguments[1]!),
        'a matcher on the hook',
      )
    }
    const hookArg = unwrapParens(ts, call.arguments.at(-1)!)
    let fn:
      | TS.ArrowFunction
      | TS.FunctionExpression
      | TS.FunctionDeclaration
      | undefined
    if (ts.isIdentifier(hookArg)) {
      fn = topLevelFns.get(hookArg.text)
      if (!fn) {
        throw new EngineFormRefusal(
          moduleName,
          lineOf(sf, hookArg),
          'a hook that is not a function, inline or by name',
        )
      }
    } else if (isFunctionLike(ts, hookArg)) {
      fn = hookArg
    } else {
      throw new EngineFormRefusal(
        moduleName,
        lineOf(sf, call),
        'a hook that is not a function, inline or by name',
      )
    }
    return analyzeEngineCreateFunction(ts, sf, moduleName, fn)
  } catch (err) {
    if (err instanceof EngineFormRefusal) {
      return {
        isInForm: false,
        file: err.file,
        line: err.line,
        part: err.construct,
        message: err.message,
      }
    }
    throw err
  }
}

function wrapNounLines(prefix: string, items: string[], suffix = ''): string[] {
  if (items.length === 0) return []
  const maxWidth = 700 - prefix.length - suffix.length
  const lines: string[] = []
  for (const item of items) {
    const last = lines.at(-1)
    if (last === undefined || last.length + item.length + 2 > maxWidth) {
      lines.push(item)
    } else {
      lines[lines.length - 1] = `${last}, ${item}`
    }
  }
  return lines.map(line => `${prefix}: ${line}${suffix}`)
}

const USER_TIER_WITHHOLD_SUFFIX =
  ' (in the user tier, the fold refuses this and unloads the module)'
const REPLACE_REFUSE_SUFFIX = ' (the fold refuses this and unloads the module)'

/**
 * Official 2.1.323 #1967 (`Xja`): format human-readable notes describing the
 * `$` nouns an `engine.create` hook adds, adds-unless-there, withholds, or replaces.
 */
export function formatEngineCreateNounNotes(
  analysis: Extract<EngineCreateAnalysisResult, { isInForm: true }>,
  coreNouns: readonly string[] = CORE_ENGINE_NOUNS_DEFAULT,
): string[] {
  const isCoreOrPlugin = (noun: string): boolean =>
    noun === ENGINE_PLUGIN_NOUN || coreNouns.includes(noun)
  const added = analysis.added.filter(n => !isCoreOrPlugin(n))
  const replaced = analysis.added.filter(isCoreOrPlugin)
  const addedUnlessThere = analysis.addedUnlessThere
  const withheld =
    analysis.withheld === 'everything'
      ? ['everything beneath it']
      : analysis.withheld.filter(n => n !== ENGINE_PLUGIN_NOUN)

  return [
    ...(added.length > 0 || addedUnlessThere.length > 0
      ? wrapNounLines('adds to $', added)
      : ['adds to $: nothing']),
    ...wrapNounLines("adds to $ unless it's there", addedUnlessThere),
    ...(withheld.length > 0
      ? wrapNounLines('withholds from $', withheld, USER_TIER_WITHHOLD_SUFFIX)
      : ['withholds from $: nothing']),
    ...wrapNounLines('replaces on $', replaced, REPLACE_REFUSE_SUFFIX),
  ]
}

export type HooksModuleTypeCheckResult = {
  files: Array<{
    filePath: string
    warnings: ValidationError[]
  }>
  warnings: ValidationError[]
  notes: string[]
}

/**
 * Official 2.1.323 #1966: TypeScript type-checking of a plugin's `.ts`/`.tsx`
 * hooks module for `claude plugin validate`. Findings are emitted as warnings
 * so plain validate warns while `--strict` fails on them.
 */
export function typeCheckPluginHooksModule(options: {
  pluginRoot: string
  moduleSpec: string
  entryPath: string
  dependencies?: unknown
}): HooksModuleTypeCheckResult {
  const { pluginRoot, moduleSpec, entryPath, dependencies } = options
  const ext = path.extname(entryPath).toLowerCase()
  if (!TS_EXTENSIONS.has(ext)) {
    return { files: [], warnings: [], notes: [] }
  }

  if (dependencies !== undefined) {
    if (!Array.isArray(dependencies)) {
      return {
        files: [],
        warnings: [],
        notes: [
          `[${moduleSpec}] types: not checked (the manifest's dependencies are not a list of plugins, so the contracts the mod is typed against are not known)`,
        ],
      }
    }
    if (dependencies.length > 0) {
      return {
        files: [],
        warnings: [],
        notes: [
          `[${moduleSpec}] types: not checked (the mod names dependencies, whose contracts are laid as links out of the mod's folder; validate reads nothing outside it)`,
        ],
      }
    }
  }

  const ts = loadTypeScript()
  if (!ts) {
    return {
      files: [],
      warnings: [
        {
          path: `modules.${moduleSpec}`,
          message: 'not type-checked: this runtime cannot run the check',
        },
      ],
      notes: [],
    }
  }

  const resolvedRoot = path.resolve(pluginRoot)
  let realRoot: string
  try {
    realRoot = fs.realpathSync(resolvedRoot)
  } catch {
    realRoot = resolvedRoot
  }
  const resolvedEntry = path.resolve(entryPath)
  const rootPrefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`
  const realRootPrefix = realRoot.endsWith(path.sep)
    ? realRoot
    : `${realRoot}${path.sep}`

  const isLexicallyWithin = (
    resolved: string,
    base: string,
    basePrefix: string,
  ): boolean => resolved === base || resolved.startsWith(basePrefix)

  const isRealPathWithin = (
    filePath: string,
    base: string,
    basePrefix: string,
    realBase: string,
    realBasePrefix: string,
  ): boolean => {
    const resolved = path.resolve(filePath)
    if (
      !isLexicallyWithin(resolved, base, basePrefix) &&
      !isLexicallyWithin(resolved, realBase, realBasePrefix)
    ) {
      return false
    }
    try {
      const realTarget = fs.realpathSync(resolved)
      return isLexicallyWithin(realTarget, realBase, realBasePrefix)
    } catch (err: unknown) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // Non-existent target: still verify its closest existing ancestor
        // directory does not escape via symlink.
        let cur = path.dirname(resolved)
        while (
          isLexicallyWithin(cur, base, basePrefix) ||
          isLexicallyWithin(cur, realBase, realBasePrefix)
        ) {
          try {
            const realCur = fs.realpathSync(cur)
            return isLexicallyWithin(realCur, realBase, realBasePrefix)
          } catch (parentErr: unknown) {
            const pCode =
              parentErr && typeof parentErr === 'object' && 'code' in parentErr
                ? (parentErr as { code?: unknown }).code
                : undefined
            if (pCode !== 'ENOENT' && pCode !== 'ENOTDIR') {
              return false
            }
            const next = path.dirname(cur)
            if (next === cur) break
            cur = next
          }
        }
        return false
      }
      // Fail closed on ELOOP / EACCES / EPERM / unknown errors
      return false
    }
  }

  const isInsidePluginRoot = (filePath: string): boolean =>
    isRealPathWithin(
      filePath,
      resolvedRoot,
      rootPrefix,
      realRoot,
      realRootPrefix,
    )

  if (!isInsidePluginRoot(resolvedEntry)) {
    return {
      files: [],
      warnings: [
        {
          path: `modules.${moduleSpec}`,
          message: `not type-checked: entry path leaves the plugin's folder`,
        },
      ],
      notes: [],
    }
  }

  // Collect ambient `.claude-plugin/types/*.d.ts` if present inside the plugin folder
  const rootFiles = [resolvedEntry]
  const typesDir = path.join(resolvedRoot, '.claude-plugin', 'types')
  if (isInsidePluginRoot(typesDir)) {
    try {
      for (const name of fs.readdirSync(typesDir)) {
        if (name.endsWith('.d.ts')) {
          const candidate = path.join(typesDir, name)
          if (isInsidePluginRoot(candidate)) {
            rootFiles.push(candidate)
          }
        }
      }
    } catch {
      // No generated types directory — check the module standalone
    }
  }

  const compilerOptions: TS.CompilerOptions = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    allowJs: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
    allowImportingTsExtensions: true,
    types: [],
  }

  const host = ts.createCompilerHost(compilerOptions)
  const origFileExists = host.fileExists.bind(host)
  const origReadFile = host.readFile.bind(host)
  const origDirectoryExists = host.directoryExists?.bind(host)
  const origGetDirectories = host.getDirectories?.bind(host)
  const origRealpath = host.realpath?.bind(host)
  const defaultLibPath = path.resolve(ts.getDefaultLibFilePath(compilerOptions))
  const tsLibDir = path.dirname(defaultLibPath)
  let realTsLibDir: string
  try {
    realTsLibDir = fs.realpathSync(tsLibDir)
  } catch {
    realTsLibDir = tsLibDir
  }
  const tsLibPrefix = tsLibDir.endsWith(path.sep)
    ? tsLibDir
    : `${tsLibDir}${path.sep}`
  const realTsLibPrefix = realTsLibDir.endsWith(path.sep)
    ? realTsLibDir
    : `${realTsLibDir}${path.sep}`

  const isAllowedRead = (fileName: string): boolean => {
    const resolved = path.resolve(fileName)
    return (
      isInsidePluginRoot(resolved) ||
      isRealPathWithin(
        resolved,
        tsLibDir,
        tsLibPrefix,
        realTsLibDir,
        realTsLibPrefix,
      )
    )
  }

  host.fileExists = fileName =>
    isAllowedRead(fileName) && origFileExists(fileName)
  host.readFile = fileName =>
    isAllowedRead(fileName) ? origReadFile(fileName) : undefined
  host.directoryExists = dirName =>
    isAllowedRead(dirName) &&
    (origDirectoryExists ? origDirectoryExists(dirName) : false)
  host.getDirectories = dirName =>
    isAllowedRead(dirName) && origGetDirectories
      ? origGetDirectories(dirName).filter(child =>
          isAllowedRead(path.join(dirName, child)),
        )
      : []
  host.realpath = fileName => {
    if (!isAllowedRead(fileName)) return fileName
    const real = origRealpath ? origRealpath(fileName) : fileName
    return isAllowedRead(real) ? real : fileName
  }
  // Official 2.1.333 (#319): reuse parsed TypeScript standard lib SourceFiles
  // across mod validations in `claude plugin validate`.
  const origGetSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (
    fileName,
    languageVersion,
    onError,
    shouldCreateNew,
  ) => {
    const resolved = path.resolve(fileName)
    if (
      isRealPathWithin(
        resolved,
        tsLibDir,
        tsLibPrefix,
        realTsLibDir,
        realTsLibPrefix,
      )
    ) {
      const cached = cachedLibSourceFiles.get(resolved)
      if (cached) return cached
      const parsed = origGetSourceFile(
        fileName,
        languageVersion,
        onError,
        shouldCreateNew,
      )
      if (parsed) cachedLibSourceFiles.set(resolved, parsed)
      return parsed
    }
    return origGetSourceFile(
      fileName,
      languageVersion,
      onError,
      shouldCreateNew,
    )
  }

  try {
    const program = ts.createProgram(rootFiles, compilerOptions, host)
    const diagnostics = [
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics(),
    ]

    const byFile = new Map<string, ValidationError[]>()
    const unlocated: ValidationError[] = []

    for (const diag of diagnostics) {
      const message = ts.flattenDiagnosticMessageText(diag.messageText, '\n')
      if (diag.file && diag.start !== undefined) {
        if (!isInsidePluginRoot(diag.file.fileName)) continue
        const pos = diag.file.getLineAndCharacterOfPosition(diag.start)
        const filePath = path.resolve(diag.file.fileName)
        const list = byFile.get(filePath) ?? []
        list.push({
          path: `line ${pos.line + 1}, column ${pos.character + 1}`,
          message,
        })
        byFile.set(filePath, list)
      } else {
        unlocated.push({
          path: `modules.${moduleSpec}`,
          message,
        })
      }
    }

    return {
      files: [...byFile.entries()].map(([filePath, warnings]) => ({
        filePath,
        warnings,
      })),
      warnings: unlocated,
      notes: [],
    }
  } catch (err) {
    return {
      files: [],
      warnings: [
        {
          path: `modules.${moduleSpec}`,
          message: `not type-checked: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      notes: [],
    }
  }
}
