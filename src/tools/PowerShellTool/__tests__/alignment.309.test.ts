import { describe, expect, test } from 'bun:test'
import { getEmptyToolPermissionContext } from 'src/Tool.js'
import type { ToolPermissionContext, ToolUseContext } from 'src/Tool.js'
import type {
  ParsedCommandElement,
  ParsedPowerShellCommand,
} from 'src/utils/powershell/parser.js'
import { powershellToolHasPermission } from '../powershellPermissions.js'
import { isReadOnlyCommand } from '../readOnlyValidation.js'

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
})
