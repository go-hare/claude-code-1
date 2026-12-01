/**
 * densable xSl / G2e / Fhs — permission requestSource.
 *
 * Gold: xSl(toolUseContext) in gold-iK.txt; G2e/Fhs in gold-wide-nlg.txt.
 * Fhs/LUf sanitizer (WPi/zPi/oge) is not dumped — named arms fall back.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  formatPermissionSourceName,
  formatRequestSourceLabel,
  resolvePermissionRequestSource,
} from '../permissionRequestSource.js'

const root = join(import.meta.dir, '../../..')

describe('densable xSl (resolvePermissionRequestSource)', () => {
  test('forRemoteExecution → remote-agent', () => {
    expect(
      resolvePermissionRequestSource({ forRemoteExecution: true }),
    ).toEqual({ type: 'remote-agent' })
  })

  test('spawnedByWorkflowRunId matches local_workflow name', () => {
    expect(
      resolvePermissionRequestSource({
        spawnedByWorkflowRunId: 'run-1',
        taskRegistry: {
          all: () => ({
            a: {
              type: 'local_workflow',
              workflowRunId: 'run-1',
              workflowName: 'spec',
            },
          }),
        },
      }),
    ).toEqual({ type: 'workflow-agent', workflowName: 'spec' })
  })

  test('spawnedByWorkflowRunId without match still workflow-agent', () => {
    expect(
      resolvePermissionRequestSource({
        spawnedByWorkflowRunId: 'run-missing',
        taskRegistry: { all: () => ({}) },
      }),
    ).toEqual({ type: 'workflow-agent', workflowName: undefined })
  })

  test('teammate agentContext → subagent + agentName', () => {
    expect(
      resolvePermissionRequestSource({
        agentContext: { agentType: 'teammate', agentName: 'researcher' },
      }),
    ).toEqual({ type: 'subagent', agentName: 'researcher' })
  })

  test('subagent + not main session → displayName ?? subagentName', () => {
    expect(
      resolvePermissionRequestSource({
        agentContext: {
          agentType: 'subagent',
          displayName: 'Explore',
          subagentName: 'Explore',
        },
      }),
    ).toEqual({ type: 'subagent', agentName: 'Explore' })
    expect(
      resolvePermissionRequestSource({
        agentContext: {
          agentType: 'subagent',
          isMainSession: true,
          subagentName: 'Explore',
        },
      }),
    ).toBeUndefined()
  })

  test('does not read ALS — empty ctx is undefined', () => {
    expect(resolvePermissionRequestSource(undefined)).toBeUndefined()
    expect(resolvePermissionRequestSource({})).toBeUndefined()
  })
})

describe('densable G2e / Fhs', () => {
  test('Fhs (2.1.323 #2090) sanitizes valid names and rejects empty/control-only inputs', () => {
    expect(formatPermissionSourceName('spec')).toBe('spec')
    expect(formatPermissionSourceName('researcher')).toBe('researcher')
    expect(formatPermissionSourceName('\x1b[31mworker\x1b[0m\n')).toBe('worker')
    expect(
      formatPermissionSourceName('   \x00\x1b[31m\x1b[0m  '),
    ).toBeUndefined()
    expect(formatPermissionSourceName(undefined)).toBeUndefined()
  })

  test('G2e copy formats sanitized names and falls back when name is undefined', () => {
    expect(
      formatRequestSourceLabel({
        type: 'workflow-agent',
        workflowName: 'spec',
      }),
    ).toBe('from the "spec" workflow')
    expect(
      formatRequestSourceLabel({
        type: 'workflow-agent',
        workflowName: undefined,
      }),
    ).toBe('from a workflow')
    expect(
      formatRequestSourceLabel({ type: 'subagent', agentName: 'researcher' }),
    ).toBe('from the researcher agent')
    expect(
      formatRequestSourceLabel({ type: 'subagent', agentName: undefined }),
    ).toBe('from a subagent')
    expect(formatRequestSourceLabel({ type: 'remote-agent' })).toBe(
      'from a remote cloud agent',
    )
    expect(formatRequestSourceLabel(undefined)).toBeUndefined()
  })

  test('Cm passes requestSource + default srPrefix; G2e · from copy', () => {
    const dialog = readFileSync(
      join(root, 'src/components/permissions/PermissionDialog.tsx'),
      'utf8',
    )
    expect(dialog).toContain('requestSource={requestSource}')
    expect(dialog).toContain("const DEFAULT_SR_PREFIX = 'Permission Required:'")
    expect(dialog).toContain('srPrefix = DEFAULT_SR_PREFIX')
    expect(dialog).toContain('srPrefix={srPrefix ?? undefined}')

    const title = readFileSync(
      join(root, 'src/components/permissions/PermissionRequestTitle.tsx'),
      'utf8',
    )
    expect(title).toContain("{'· '}")
    expect(title).toContain('formatRequestSourceLabel')
  })
})
