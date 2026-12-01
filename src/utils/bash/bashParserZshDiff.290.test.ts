import { beforeAll, describe, expect, test } from 'bun:test'
import { parseForSecurityFromAst } from './ast.js'
import { ensureParserInitialized, getParserModule } from './bashParser.js'

describe('bashParser v2.1.290 #78 zsh/bash differential guards', () => {
  beforeAll(async () => {
    await ensureParserInitialized()
  })
  const parse = (cmd: string) => getParserModule()?.parse(cmd)

  test('flags $\\\n (zshBraceDiff) as ERROR', () => {
    const tree = parse('echo $\\\nfoo')
    expect(tree?.type).toBe('ERROR')
  })

  test('flags $$[ / $${ / $$( (dollarOperandDiff) as ERROR', () => {
    expect(parse('echo $${foo}')?.type).toBe('ERROR')
    expect(parse('echo $$[1+1]')?.type).toBe('ERROR')
    expect(parse('echo $$(id)')?.type).toBe('ERROR')
  })

  test('flags [[( (zshCondParenDiff) as ERROR', () => {
    expect(parse('[[( -f foo )]]')?.type).toBe('ERROR')
  })

  test('flags divergent $[...] and $(\\\n( (zshMathDiff) outside quotes/heredocs as ERROR and rejects $[...] in security AST', () => {
    // Official 2.1.309 (#1126 `checkZshMathCloser`): balanced `$[1+2]` where bash and
    // zsh agree on the closer parses cleanly as `program` and is rejected as `too-complex`
    // by `parseForSecurityFromAst`, while divergent `$[...]` and `$(\n(` remain `ERROR`.
    const simpleBracket = parse('echo $[1+2]')
    expect(simpleBracket?.type).toBe('program')
    expect(parseForSecurityFromAst('echo $[1+2]', simpleBracket!).kind).toBe(
      'too-complex',
    )
    expect(parse('echo $[1+`id`]')?.type).toBe('ERROR')
    expect(parse('echo $(\\\n(1+2))')?.type).toBe('ERROR')
    expect(parse("echo '$[1+2]'")?.type).toBe('program')
  })

  test('parses normal bash commands as program', () => {
    expect(parse('echo $((1 + 2))')?.type).toBe('program')
    expect(parse('[[ -f foo ]] && echo ok')?.type).toBe('program')
  })
})
