import { describe, expect, test } from 'bun:test'
import { getEmptyToolPermissionContext } from 'src/Tool.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/Tool.js'
import {
  ARG_GATED_CMDLETS,
  NEVER_SUGGEST,
} from 'src/utils/powershell/dangerousCmdlets.js'
import type {
  ParsedCommandElement,
  ParsedPowerShellCommand,
} from 'src/utils/powershell/parser.js'
import { extractPrefixFromElement } from 'src/utils/powershell/staticPrefix.js'
import { powershellToolHasPermission } from '../powershellPermissions.js'
import {
  hasUnsafePopLocationArgs,
  hasUnsafePushLocationArgs,
  hasUnsafeSetLocationArgs,
  isReadOnlyCommand,
} from '../readOnlyValidation.js'

function makeContext(
  overrides: Partial<ToolPermissionContext> = {},
): ToolUseContext {
  return {
    getAppState: () => ({
      toolPermissionContext: {
        ...getEmptyToolPermissionContext(),
        mode: 'default',
        ...overrides,
      },
    }),
  } as unknown as ToolUseContext
}

function makeParsedSingleCommand(
  name: string,
  args: string[],
  elementTypes: NonNullable<ParsedCommandElement['elementTypes']>,
  nameType: 'cmdlet' | 'application' | 'unknown' = 'cmdlet',
): ParsedPowerShellCommand {
  const text = [name, ...args].join(' ')
  return {
    valid: true,
    errors: [],
    variables: [],
    hasStopParsing: false,
    originalCommand: text,
    statements: [
      {
        statementType: 'PipelineAst',
        text,
        redirections: [],
        commands: [
          {
            name,
            nameType,
            elementType: 'CommandAst',
            args,
            elementTypes,
            text,
          },
        ],
      },
    ],
  }
}

describe('#1158 Set-Location / cd targeting CWD with extra args prompts', () => {
  test('Set-Location . with extra non-safe arg prompts for approval', async () => {
    const result = await powershellToolHasPermission(
      {
        command:
          'Set-Location . -ErrorAction SilentlyContinue -OutVariable foo',
      },
      makeContext(),
    )
    expect(result.behavior).toBe('ask')
  }, 20_000)

  test('cd . with extra positional arg prompts for approval', async () => {
    const result = await powershellToolHasPermission(
      { command: 'cd . extraArg' },
      makeContext(),
    )
    expect(result.behavior).toBe('ask')
  }, 20_000)

  test('parsed AST: Set-Location . with common/extra flags prompts and is not read-only', async () => {
    const command =
      'Set-Location . -ErrorAction SilentlyContinue -OutVariable foo'
    const parsed = makeParsedSingleCommand(
      'Set-Location',
      ['.', '-ErrorAction', 'SilentlyContinue', '-OutVariable', 'foo'],
      [
        'StringConstant',
        'StringConstant',
        'Parameter',
        'StringConstant',
        'Parameter',
        'StringConstant',
      ],
    )
    expect(isReadOnlyCommand(command, parsed)).toBe(false)
    const result = await powershellToolHasPermission(
      { command },
      makeContext(),
      parsed,
    )
    expect(result.behavior).toBe('ask')
  })

  test('parsed AST: cd . with extra positional arg prompts and is not read-only', async () => {
    const command = 'cd . extraArg'
    const parsed = makeParsedSingleCommand(
      'cd',
      ['.', 'extraArg'],
      ['StringConstant', 'StringConstant', 'StringConstant'],
      'unknown',
    )
    expect(isReadOnlyCommand(command, parsed)).toBe(false)
    const result = await powershellToolHasPermission(
      { command },
      makeContext(),
      parsed,
    )
    expect(result.behavior).toBe('ask')
  })

  test('parsed AST: Set-Location -Path . with extra positional arg prompts', async () => {
    const command = 'Set-Location -Path . extraArg'
    const parsed = makeParsedSingleCommand(
      'Set-Location',
      ['-Path', '.', 'extraArg'],
      ['StringConstant', 'Parameter', 'StringConstant', 'StringConstant'],
    )
    expect(isReadOnlyCommand(command, parsed)).toBe(false)
    const result = await powershellToolHasPermission(
      { command },
      makeContext(),
      parsed,
    )
    expect(result.behavior).toBe('ask')
  })

  test('parsed AST: plain Set-Location . and Set-Location -Path . remain allowed', async () => {
    const plainParsed = makeParsedSingleCommand(
      'Set-Location',
      ['.'],
      ['StringConstant', 'StringConstant'],
    )
    expect(isReadOnlyCommand('Set-Location .', plainParsed)).toBe(true)
    const plainRes = await powershellToolHasPermission(
      { command: 'Set-Location .' },
      makeContext(),
      plainParsed,
    )
    expect(plainRes.behavior).toBe('allow')

    const pathParsed = makeParsedSingleCommand(
      'Set-Location',
      ['-Path', '.'],
      ['StringConstant', 'Parameter', 'StringConstant'],
    )
    expect(isReadOnlyCommand('Set-Location -Path .', pathParsed)).toBe(true)
    const pathRes = await powershellToolHasPermission(
      { command: 'Set-Location -Path .' },
      makeContext(),
      pathParsed,
    )
    expect(pathRes.behavior).toBe('allow')
  })

  test('parsed AST: explicit deny rule still beats Set-Location extra-args ask', async () => {
    const command = 'Set-Location . -OutVariable foo'
    const parsed = makeParsedSingleCommand(
      'Set-Location',
      ['.', '-OutVariable', 'foo'],
      ['StringConstant', 'StringConstant', 'Parameter', 'StringConstant'],
    )
    const result = await powershellToolHasPermission(
      { command },
      makeContext({
        alwaysDenyRules: { userSettings: ['PowerShell(Set-Location:*)'] },
      }),
      parsed,
    )
    expect(result.behavior).toBe('deny')
  })

  test('[H1] exact-command allow rule is honored without infinite re-prompt while wildcard prefix rule still prompts', async () => {
    const command = 'Set-Location . -OutVariable foo'
    const parsed = makeParsedSingleCommand(
      'Set-Location',
      ['.', '-OutVariable', 'foo'],
      ['StringConstant', 'StringConstant', 'Parameter', 'StringConstant'],
    )

    // Wildcard prefix rule `PowerShell(Set-Location:*)` must STILL prompt
    const wildcardRes = await powershellToolHasPermission(
      { command },
      makeContext({
        alwaysAllowRules: { userSettings: ['PowerShell(Set-Location:*)'] },
      }),
      parsed,
    )
    expect(wildcardRes.behavior).toBe('ask')

    // Explicit exact-command allow rule (as suggested by suggestionForExactCommand) is honored
    const exactRes = await powershellToolHasPermission(
      { command },
      makeContext({
        alwaysAllowRules: {
          userSettings: [`PowerShell(${command})`],
        },
      }),
      parsed,
    )
    expect(exactRes.behavior).toBe('allow')

    // Explicit deny rule still beats exact-command allow rule
    const denyBeatsExact = await powershellToolHasPermission(
      { command },
      makeContext({
        alwaysAllowRules: {
          userSettings: [`PowerShell(${command})`],
        },
        alwaysDenyRules: { userSettings: ['PowerShell(Set-Location:*)'] },
      }),
      parsed,
    )
    expect(denyBeatsExact.behavior).toBe('deny')
  })

  test('[H2] location cmdlets and aliases are in ARG_GATED_CMDLETS / NEVER_SUGGEST and extractPrefixFromElement returns null', async () => {
    for (const canonical of ['set-location', 'push-location', 'pop-location']) {
      expect(ARG_GATED_CMDLETS.has(canonical)).toBe(true)
      expect(NEVER_SUGGEST.has(canonical)).toBe(true)
    }
    for (const alias of ['cd', 'sl', 'chdir', 'pushd', 'popd']) {
      expect(NEVER_SUGGEST.has(alias)).toBe(true)
    }

    const cases: Array<[string, 'cmdlet' | 'unknown', string[]]> = [
      ['Set-Location', 'cmdlet', ['.']],
      ['Push-Location', 'cmdlet', ['.']],
      ['Pop-Location', 'cmdlet', []],
      ['cd', 'unknown', ['.']],
      ['sl', 'unknown', ['.']],
      ['chdir', 'unknown', ['.']],
      ['pushd', 'unknown', ['.']],
      ['popd', 'unknown', []],
    ]
    for (const [name, nameType, args] of cases) {
      const prefix = await extractPrefixFromElement({
        name,
        nameType,
        elementType: 'CommandAst',
        args,
        text: [name, ...args].join(' '),
        elementTypes: [
          'StringConstant',
          ...args.map(() => 'StringConstant' as const),
        ],
      })
      expect(prefix).toBeNull()
    }
  })

  test('[M2] Set-Location ArrayLiteralAst (Set-Location a, b), splatting, and dynamic args prompt', async () => {
    // ArrayLiteralAst: `Set-Location a, b` -> elementTypes[1] === 'Other'
    const arrayCmd = 'Set-Location a, b'
    const arrayParsed = makeParsedSingleCommand(
      'Set-Location',
      ['a, b'],
      ['StringConstant', 'Other'],
    )
    expect(isReadOnlyCommand(arrayCmd, arrayParsed)).toBe(false)
    const arrayRes = await powershellToolHasPermission(
      { command: arrayCmd },
      makeContext(),
      arrayParsed,
    )
    expect(arrayRes.behavior).toBe('ask')

    // Standalone hasUnsafeSetLocationArgs without elementTypes:
    // rejects unquoted comma list, splatting, dynamic variables, colon subexpressions
    expect(
      hasUnsafeSetLocationArgs({
        name: 'Set-Location',
        nameType: 'cmdlet',
        elementType: 'CommandAst',
        args: ['a, b'],
        text: 'Set-Location a, b',
      }),
    ).toBe(true)
    expect(
      hasUnsafeSetLocationArgs({
        name: 'Set-Location',
        nameType: 'cmdlet',
        elementType: 'CommandAst',
        args: ['@params'],
        text: 'Set-Location @params',
      }),
    ).toBe(true)
    expect(
      hasUnsafeSetLocationArgs({
        name: 'Set-Location',
        nameType: 'cmdlet',
        elementType: 'CommandAst',
        args: ['$x'],
        text: 'Set-Location $x',
      }),
    ).toBe(true)
    expect(
      hasUnsafeSetLocationArgs({
        name: 'Set-Location',
        nameType: 'cmdlet',
        elementType: 'CommandAst',
        args: ['-Path:$(whoami)'],
        text: 'Set-Location -Path:$(whoami)',
      }),
    ).toBe(true)
    expect(
      hasUnsafeSetLocationArgs({
        name: 'Set-Location',
        nameType: 'cmdlet',
        elementType: 'CommandAst',
        args: ['-Path', '$x'],
        elementTypes: ['StringConstant', 'Parameter', 'Variable'],
        text: 'Set-Location -Path $x',
      }),
    ).toBe(true)
  })

  test('[M2] Push-Location / pushd and Pop-Location / popd safe vs unsafe args', async () => {
    // Unsafe pushd variants prompt and are not read-only
    const pushOutVar = makeParsedSingleCommand(
      'pushd',
      ['.', '-OutVariable', 'foo'],
      ['StringConstant', 'StringConstant', 'Parameter', 'StringConstant'],
      'unknown',
    )
    expect(isReadOnlyCommand('pushd . -OutVariable foo', pushOutVar)).toBe(
      false,
    )
    expect(
      (
        await powershellToolHasPermission(
          { command: 'pushd . -OutVariable foo' },
          makeContext(),
          pushOutVar,
        )
      ).behavior,
    ).toBe('ask')

    const pushExtraArg = makeParsedSingleCommand(
      'pushd',
      ['.', 'extraArg'],
      ['StringConstant', 'StringConstant', 'StringConstant'],
      'unknown',
    )
    expect(isReadOnlyCommand('pushd . extraArg', pushExtraArg)).toBe(false)
    expect(
      (
        await powershellToolHasPermission(
          { command: 'pushd . extraArg' },
          makeContext(),
          pushExtraArg,
        )
      ).behavior,
    ).toBe('ask')

    // Safe pushd with -Path / -LP / -PSPath + -StackName is allowed
    const pushSafe = makeParsedSingleCommand(
      'Push-Location',
      ['-LP', '.', '-StackName', 'work'],
      [
        'StringConstant',
        'Parameter',
        'StringConstant',
        'Parameter',
        'StringConstant',
      ],
    )
    expect(
      hasUnsafePushLocationArgs(pushSafe.statements[0]!.commands[0]!),
    ).toBe(false)
    expect(
      isReadOnlyCommand('Push-Location -LP . -StackName work', pushSafe),
    ).toBe(true)

    // Pop-Location: optional -StackName allowed, positional args rejected
    const popSafe = makeParsedSingleCommand(
      'popd',
      ['-StackName', 'work'],
      ['StringConstant', 'Parameter', 'StringConstant'],
      'unknown',
    )
    expect(hasUnsafePopLocationArgs(popSafe.statements[0]!.commands[0]!)).toBe(
      false,
    )
    expect(isReadOnlyCommand('popd -StackName work', popSafe)).toBe(true)

    const popPositional = makeParsedSingleCommand(
      'popd',
      ['extraArg'],
      ['StringConstant', 'StringConstant'],
      'unknown',
    )
    expect(
      hasUnsafePopLocationArgs(popPositional.statements[0]!.commands[0]!),
    ).toBe(true)
    expect(isReadOnlyCommand('popd extraArg', popPositional)).toBe(false)
    expect(
      (
        await powershellToolHasPermission(
          { command: 'popd extraArg' },
          makeContext(),
          popPositional,
        )
      ).behavior,
    ).toBe('ask')
  })

  test('[M2] bare cd - and -LiteralPath aliases -LP / -PSPath are accepted', async () => {
    // Bare `cd -` with and without elementTypes
    expect(
      hasUnsafeSetLocationArgs({
        name: 'cd',
        nameType: 'unknown',
        elementType: 'CommandAst',
        args: ['-'],
        text: 'cd -',
      }),
    ).toBe(false)
    const cdDashParsed = makeParsedSingleCommand(
      'cd',
      ['-'],
      ['StringConstant', 'StringConstant'],
      'unknown',
    )
    expect(isReadOnlyCommand('cd -', cdDashParsed)).toBe(true)
    expect(
      (
        await powershellToolHasPermission(
          { command: 'cd -' },
          makeContext(),
          cdDashParsed,
        )
      ).behavior,
    ).toBe('allow')

    // -LP and -PSPath aliases for -LiteralPath
    for (const flag of ['-LP', '-PSPath']) {
      const cmd = `Set-Location ${flag} .`
      const parsed = makeParsedSingleCommand(
        'Set-Location',
        [flag, '.'],
        ['StringConstant', 'Parameter', 'StringConstant'],
      )
      expect(hasUnsafeSetLocationArgs(parsed.statements[0]!.commands[0]!)).toBe(
        false,
      )
      expect(isReadOnlyCommand(cmd, parsed)).toBe(true)
      expect(
        (
          await powershellToolHasPermission(
            { command: cmd },
            makeContext(),
            parsed,
          )
        ).behavior,
      ).toBe('allow')
    }
  })
})
