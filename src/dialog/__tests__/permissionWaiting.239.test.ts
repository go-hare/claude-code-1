/**
 * densable waitingFor / y2A — Host open-stack status text.
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  clearPermissionConfirms,
  registerPermissionConfirm,
} from '../permissionConfirmRegistry.js'
import {
  GOLD_Y2A_WAITING,
  resolveHostWaitingFor,
  resolveSessionPromptStatus,
} from '../permissionWaiting.js'
import type { ToolUseConfirm } from '../../components/permissions/PermissionRequest.js'
import { PERMISSION_ASK_USER_QUESTION_KIND } from '../specs/permissionKinds.js'
import { GOAL_PROPOSAL_KIND } from '../specs/jsuKinds.js'

const replSrc = readFileSync(
  join(import.meta.dir, '../../screens/REPL.tsx'),
  'utf8',
)
const terminalStatusSrc = readFileSync(
  join(import.meta.dir, '../../screens/repl/useReplTerminalStatus.ts'),
  'utf8',
)
const startupNoticesSrc = readFileSync(
  join(import.meta.dir, '../../screens/repl/useReplStartupAndNotices.ts'),
  'utf8',
)
const messagesSrc = readFileSync(
  join(import.meta.dir, '../../components/Messages.tsx'),
  'utf8',
)

function fakeConfirm(partial: {
  toolUseID: string
  toolName: string
  input?: Record<string, unknown>
}): ToolUseConfirm {
  return {
    toolUseID: partial.toolUseID,
    tool: {
      name: partial.toolName,
      userFacingName: () => partial.toolName,
    },
    input: partial.input ?? {},
  } as unknown as ToolUseConfirm
}

describe('resolveHostWaitingFor (densable y2A)', () => {
  beforeEach(() => clearPermissionConfirms())
  afterEach(() => clearPermissionConfirms())

  test('y2A exact strings', () => {
    expect(GOLD_Y2A_WAITING[PERMISSION_ASK_USER_QUESTION_KIND]).toBe(
      'input needed',
    )
    expect(resolveHostWaitingFor(PERMISSION_ASK_USER_QUESTION_KIND, {})).toBe(
      'input needed',
    )
    expect(resolveHostWaitingFor(GOAL_PROPOSAL_KIND, {})).toBe('goal proposal')
    expect(resolveHostWaitingFor('refusal_fallback_prompt', {})).toBe(
      'dialog open',
    )
    expect(resolveHostWaitingFor('sandbox_network_access', {})).toBe(
      'sandbox request',
    )
    expect(resolveHostWaitingFor('mcp_url_elicitation', {})).toBe(
      'input needed',
    )
    expect(resolveHostWaitingFor('mcp_elicitation', {})).toBe('input needed')
    expect(resolveHostWaitingFor('mcp_elicitation_waiting', {})).toBe(
      'input needed',
    )
    expect(resolveHostWaitingFor('it2_setup', {})).toBe('input needed')
    expect(resolveHostWaitingFor('auto_mode_server_fallback', {})).toBe(
      'dialog open',
    )
  })

  test('soft NMs → dialog open; GSn kind is product-cut', () => {
    expect(resolveHostWaitingFor('managed_settings_security', {})).toBe(
      undefined,
    )
    expect(resolveHostWaitingFor('cost_threshold', {})).toBe('dialog open')
  })

  test('permission_* P1u approve via registry', () => {
    registerPermissionConfirm(
      fakeConfirm({
        toolUseID: 'tu-1',
        toolName: 'Bash',
        input: { command: 'ls -la' },
      }),
    )
    expect(
      resolveHostWaitingFor('permission_bash', {
        requestId: 'tu-1',
        toolName: 'Bash',
      }),
    ).toBe('approve Bash: ls -la')
  })

  test('ExitPlanMode → approve plan', () => {
    expect(
      resolveHostWaitingFor('permission_exit_plan_mode_v2', {
        toolName: 'ExitPlanModeV2',
      }),
    ).toBe('approve plan')
  })

  test('ask is never approve AskUserQuestion', () => {
    expect(
      resolveHostWaitingFor(PERMISSION_ASK_USER_QUESTION_KIND, {
        toolName: 'AskUserQuestion',
      }),
    ).toBe('input needed')
  })
})

describe('REPL Host waitingFor wiring', () => {
  test('uses resolveHostWaitingFor / y2A', () => {
    expect(terminalStatusSrc).toContain('resolveHostWaitingFor')
    expect(terminalStatusSrc).toContain('hostWaiting')
    expect(terminalStatusSrc).not.toContain('toolUseConfirmQueue.length > 0')
  })

  test('tab/PID waitingFor is Sye (Fen/iCr), not analog ternary', () => {
    expect(terminalStatusSrc).toContain('resolveSessionPromptStatus')
    expect(terminalStatusSrc).toContain(
      'const sessionStatus: TabStatusKind = sessionPrompt.status',
    )
    expect(terminalStatusSrc).toContain(
      'const waitingFor = sessionPrompt.waitingFor',
    )
    expect(replSrc).toContain('updateTranscript(getMainThreadAgentId()')
    expect(terminalStatusSrc).toContain('subscribeSessionWorking')
    expect(terminalStatusSrc).not.toContain("sessionStatus !== 'waiting'")
  })

  test('Messages has no toolUseConfirmQueue prop', () => {
    expect(messagesSrc).not.toContain('toolUseConfirmQueue')
    expect(replSrc).toContain('suppressMessageAnimation={')
    expect(replSrc).not.toContain('toolUseConfirmQueue={')
  })

  test('DialogHost owns P1u permission bg emit (not REPL queue)', () => {
    const hostSrc = readFileSync(
      join(import.meta.dir, '../DialogHost.tsx'),
      'utf8',
    )
    expect(hostSrc).toContain('resolveHostWaitingFor')
    expect(hostSrc).toContain("emitBgNeedsInput(label, 'permission'")
    expect(replSrc).not.toMatch(/emitBgNeedsInput\([^)]*['"]permission['"]/)
    expect(startupNoticesSrc).not.toMatch(
      /emitBgNeedsInput\([^)]*['"]permission['"]/,
    )
    expect(startupNoticesSrc).toContain('ensureBgNeedsPermissionBridge()')
  })
})

describe('densable Sye session prompt status', () => {
  const base = {
    queuedElicitation: false,
    topDialogWaitingFor: undefined as string | undefined,
    pendingWorkerRequest: false,
    pendingSandboxRequest: false,
    isShowingLocalJSXCommand: false,
    isResponseStreaming: false,
    isLoading: false,
    isQueryActive: false,
    delegatedActive: false,
  }

  test('uio order: elicitation, dialog, worker, sandbox, jsx', () => {
    expect(
      resolveSessionPromptStatus({ ...base, queuedElicitation: true })
        .waitingFor,
    ).toBe('input needed')
    expect(
      resolveSessionPromptStatus({
        ...base,
        topDialogWaitingFor: 'approve Bash',
      }).waitingFor,
    ).toBe('approve Bash')
    expect(
      resolveSessionPromptStatus({ ...base, pendingWorkerRequest: true })
        .waitingFor,
    ).toBe('worker request')
    expect(
      resolveSessionPromptStatus({ ...base, pendingSandboxRequest: true })
        .waitingFor,
    ).toBe('sandbox request')
    expect(
      resolveSessionPromptStatus({
        ...base,
        isShowingLocalJSXCommand: true,
      }).waitingFor,
    ).toBe('dialog open')
    expect(
      resolveSessionPromptStatus({
        ...base,
        isShowingLocalJSXCommand: true,
        isResponseStreaming: true,
      }).waitingFor,
    ).toBeUndefined()
  })

  test('busy/idle/working when not waiting', () => {
    expect(resolveSessionPromptStatus({ ...base, isLoading: true })).toEqual({
      status: 'busy',
      waitingFor: undefined,
      working: false,
    })
    expect(
      resolveSessionPromptStatus({ ...base, isQueryActive: true }),
    ).toEqual({
      status: 'idle',
      waitingFor: undefined,
      working: true,
    })
  })
})
