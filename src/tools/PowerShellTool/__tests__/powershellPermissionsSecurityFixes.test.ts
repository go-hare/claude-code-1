import { describe, expect, test } from 'bun:test'
import type { ToolPermissionContext } from 'src/Tool.js'
import { getEmptyToolPermissionContext } from 'src/Tool.js'
import { isOutsideReadsBlockedReason } from 'src/utils/permissions/outsideReads.js'
import type { ParsedPowerShellCommand } from 'src/utils/powershell/parser.js'
import { powershellToolHasPermission } from '../powershellPermissions.js'

function makeToolUseContext(toolPermissionContext: ToolPermissionContext) {
  return {
    getAppState: () => ({ toolPermissionContext }),
    abortController: new AbortController(),
    options: { isNonInteractiveSession: false },
  } as never
}

function makeInvalidParse(
  message = 'parser unavailable',
): ParsedPowerShellCommand {
  return {
    valid: false,
    errors: [{ message, extent: null }],
    statements: [],
    hasUsingStatements: false,
    hasScriptRequirements: false,
    hasBackgroundJob: false,
    rawCommand: '',
  } as unknown as ParsedPowerShellCommand
}

describe('E-M1 (PowerShell): parse-failed exact allow cannot bypass subcommand deny or blockReadsOutsideWorkingDirectories', () => {
  test('!parsed.valid exact allow does NOT bypass subcommand deny rule', async () => {
    const cmd = 'Get-Process; Invoke-Expression evil'
    const ctx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: { userSettings: [`PowerShell(${cmd})`] },
      alwaysDenyRules: { userSettings: ['PowerShell(Invoke-Expression:*)'] },
    }
    const res = await powershellToolHasPermission(
      { command: cmd },
      makeToolUseContext(ctx),
      makeInvalidParse(),
    )
    expect(res.behavior).toBe('deny')
  })

  test('!parsed.valid exact allow does NOT bypass Remove-Item dangerous-removal hard-deny', async () => {
    const cmd = 'Remove-Item /'
    const ctx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: { userSettings: [`PowerShell(${cmd})`] },
    }
    const res = await powershellToolHasPermission(
      { command: cmd },
      makeToolUseContext(ctx),
      makeInvalidParse(),
    )
    expect(res.behavior).toBe('deny')
  })

  test('!parsed.valid exact allow does NOT bypass blockReadsOutsideWorkingDirectories', async () => {
    const cmd = 'Get-Process'
    const ctx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      blockReadsOutsideWorkingDirectories: true,
      alwaysAllowRules: { userSettings: [`PowerShell(${cmd})`] },
    }
    const res = await powershellToolHasPermission(
      { command: cmd },
      makeToolUseContext(ctx),
      makeInvalidParse(),
    )
    expect(res.behavior).toBe('ask')
    expect(
      isOutsideReadsBlockedReason(
        res.decisionReason as { type?: string; circuitBreaker?: string },
      ),
    ).toBe(true)
  })

  test('!parsed.valid exact allow does NOT bypass subcommand ask rule, and still allows clean exact command', async () => {
    const compoundCmd = 'Get-Process; Start-Sleep 1'
    const askCtx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: { userSettings: [`PowerShell(${compoundCmd})`] },
      alwaysAskRules: { userSettings: ['PowerShell(Start-Sleep:*)'] },
    }
    const askRes = await powershellToolHasPermission(
      { command: compoundCmd },
      makeToolUseContext(askCtx),
      makeInvalidParse(),
    )
    expect(askRes.behavior).toBe('ask')
    expect(askRes.decisionReason?.type).toBe('rule')

    const cleanCmd = 'Get-Process'
    const allowCtx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: { userSettings: [`PowerShell(${cleanCmd})`] },
    }
    const allowRes = await powershellToolHasPermission(
      { command: cleanCmd },
      makeToolUseContext(allowCtx),
      makeInvalidParse(),
    )
    expect(allowRes.behavior).toBe('allow')
  })

  test('R5-H5: parse-failed dot-source without space and Remove-Item colon-bound -Path:/ -LiteralPath:/ cannot bypass deny', async () => {
    const iexDenyCtx: ToolPermissionContext = {
      ...getEmptyToolPermissionContext(),
      alwaysDenyRules: { userSettings: ['PowerShell(Invoke-Expression:*)'] },
    }

    // 1. Dot-source without whitespace before quoted cmdlet/alias must still trigger deny
    for (const cmd of [
      ".'Invoke-Expression' evil",
      '."iex" evil',
      "&'Invoke-Expression' evil",
      '&"iex" evil',
    ]) {
      const res = await powershellToolHasPermission(
        { command: cmd },
        makeToolUseContext(iexDenyCtx),
        makeInvalidParse(),
      )
      expect(res.behavior).toBe('deny')
    }

    // Relative ./script must NOT have its leading dot stripped
    const relScriptRes = await powershellToolHasPermission(
      { command: './Invoke-Expression.ps1' },
      makeToolUseContext(iexDenyCtx),
      makeInvalidParse(),
    )
    expect(relScriptRes.behavior).not.toBe('deny')

    // 2. Colon-bound -Path:/ and -LiteralPath:/ on Remove-Item must still trigger dangerous-removal hard-deny
    const emptyCtx = getEmptyToolPermissionContext()
    for (const cmd of [
      'Remove-Item -Path:/',
      'Remove-Item -LiteralPath:/',
      'Remove-Item -Path:"/"',
      "Remove-Item -LiteralPath:'/'",
      'Remove-Item -lp:/',
      'Remove-Item -p:/',
    ]) {
      const res = await powershellToolHasPermission(
        { command: cmd },
        makeToolUseContext(emptyCtx),
        makeInvalidParse(),
      )
      expect(res.behavior).toBe('deny')
    }
  })
})
