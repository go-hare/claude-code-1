import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearCodeModeVmSession,
  executeCodeModeScript,
  resetCodeModeRuntimeStateForTests,
} from '../executor.js'
import {
  instrumentCodeModeLoops,
  markCodeModeRawLiterals,
  transformCodeModeScript,
} from '../executor/loopInstrumentation.js'

afterEach(() => {
  clearCodeModeVmSession()
  resetCodeModeRuntimeStateForTests()
})

describe('Code Mode loopInstrumentation comment lookbehind regressions (P1-8)', () => {
  test('block and line comments before statement braces do not misclassify blocks as object literals', async () => {
    const withBlockComment = `
      const a = await Promise.resolve(1);
      if (a > 0) /* comment */ {
        switch (a) {
          case 1:
            return 'ok';
        }
      }
    `
    const withLineComment = `
      const a = await Promise.resolve(1);
      if (a > 0) // comment ending with /
      {
        switch (a) {
          case 1:
            return 'ok-line';
        }
      }
    `

    const blockRes = await executeCodeModeScript({
      code: withBlockComment,
      invokeTool: async () => ({}),
    })
    expect(blockRes.result).toContain('ok')
    expect(blockRes.result).not.toContain('SyntaxError')

    const lineRes = await executeCodeModeScript({
      code: withLineComment,
      invokeTool: async () => ({}),
    })
    expect(lineRes.result).toContain('ok-line')
    expect(lineRes.result).not.toContain('SyntaxError')
  })

  test('comments before division do not misclassify division as regex literal or skip budget/raw-literal transforms', () => {
    const rawMarker = '__cm_raw'
    const checkFn = '__cm_budget_chk'

    const codeNoComment = `const v = await Promise.resolve(1);\nconst res = (v / 2) + ([1, 2, 3].map(n => { return n * 2 }).length / 2);\nreturn res;`
    const codeWithBlockComment = `const v = await Promise.resolve(1);\nconst res = (v /* note */ / 2) + ([1, 2, 3].map(n => { return n * 2 }).length / 2);\nreturn res;`
    const codeWithLineComment = `const v = await Promise.resolve(1);\nconst res = (v // note /\n/ 2) + ([1, 2, 3].map(n => { return n * 2 }).length / 2);\nreturn res;`

    const countOccurrences = (haystack: string, needle: string): number =>
      haystack.split(needle).length - 1

    const expectedChecks = countOccurrences(
      transformCodeModeScript(codeNoComment, rawMarker, checkFn),
      `${checkFn}()`,
    )
    expect(expectedChecks).toBe(2)

    expect(
      countOccurrences(
        transformCodeModeScript(codeWithBlockComment, rawMarker, checkFn),
        `${checkFn}()`,
      ),
    ).toBe(expectedChecks)

    expect(
      countOccurrences(
        transformCodeModeScript(codeWithLineComment, rawMarker, checkFn),
        `${checkFn}()`,
      ),
    ).toBe(expectedChecks)

    const rawLitSource = `const x = (1 /* note */ / 2) + ([{ raw: 'echo hi' }].length / 2);`
    const rawMarked = markCodeModeRawLiterals(rawLitSource, rawMarker)
    expect(rawMarked).toContain(`${rawMarker}({ raw: 'echo hi' })`)

    const returnCommentRaw = `function f() { return /* note */ { raw: '-la' }; }`
    expect(markCodeModeRawLiterals(returnCommentRaw, rawMarker)).toContain(
      `${rawMarker}({ raw: '-la' })`,
    )

    const memberDotComment = `const x = obj . /* note */ while (1);`
    expect(instrumentCodeModeLoops(memberDotComment, checkFn)).not.toContain(
      `${checkFn}()`,
    )
  })
})
