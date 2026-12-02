import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentSideConnection } from '@agentclientprotocol/sdk'
import {
  canonicalizePath,
  getProjectDir,
  isResolvedSessionFileContained,
  resolveSessionFilePath,
} from '../../../utils/sessionStoragePortable.js'
import { AcpAgent } from '../agent/AcpAgent.js'

const tempDirs: string[] = []
let origConfigDir: string | undefined

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeConn(): AgentSideConnection {
  return {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  } as unknown as AgentSideConnection
}

beforeEach(() => {
  origConfigDir = process.env.CLAUDE_CONFIG_DIR
})

afterEach(() => {
  if (origConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = origConfigDir
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Auditor D — C1: ACP session path traversal and delete containment', () => {
  test('extMethod("session/delete") and unstable_deleteSession reject traversal sessionIds and never delete external .jsonl files', async () => {
    const root = makeTempDir('acp-c1-delete-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const canonWork = await canonicalizePath(workDir)
    const projectDir = getProjectDir(canonWork)
    mkdirSync(projectDir, { recursive: true })

    // External .jsonl file outside ~/.claude/projects/
    const victimFile = join(root, 'victim.jsonl')
    writeFileSync(victimFile, '{"precious":true}\n', 'utf8')

    const agent = new AcpAgent(makeConn())

    for (const badId of [
      '../../../victim',
      '../../victim',
      '../victim',
      '..\\..\\victim',
      'a/b',
      'a\\b',
      'bad\0id',
      '..',
      '.',
      '',
    ]) {
      await expect(
        agent.extMethod('session/delete', { sessionId: badId }),
      ).rejects.toThrow()
      await expect(
        agent.unstable_deleteSession({ sessionId: badId }),
      ).rejects.toThrow()
    }
    expect(existsSync(victimFile)).toBe(true)
    expect(readFileSync(victimFile, 'utf8')).toBe('{"precious":true}\n')

    // Symlink inside projectDir pointing to victim.jsonl must NOT be unlinked or traverse
    const symlinkSid = randomUUID()
    symlinkSync(victimFile, join(projectDir, `${symlinkSid}.jsonl`))
    await agent.extMethod('session/delete', { sessionId: symlinkSid })
    expect(existsSync(victimFile)).toBe(true)
    expect(readFileSync(victimFile, 'utf8')).toBe('{"precious":true}\n')

    // Valid UUID regular file inside projectDir IS cleanly deleted
    const validSid = randomUUID()
    const validFile = join(projectDir, `${validSid}.jsonl`)
    writeFileSync(
      validFile,
      `${JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: validSid,
        cwd: canonWork,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'deletable' },
      })}\n`,
      'utf8',
    )
    expect(existsSync(validFile)).toBe(true)
    const res = await agent.extMethod('session/delete', { sessionId: validSid })
    expect(res).toEqual({})
    expect(existsSync(validFile)).toBe(false)
  })

  test('loadSession, unstable_resumeSession, and unstable_forkSession reject traversal sessionIds', async () => {
    const root = makeTempDir('acp-c1-lifecycle-')
    const configDir = join(root, 'config')
    const workDir = join(root, 'work')
    mkdirSync(configDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configDir

    const agent = new AcpAgent(makeConn())
    for (const badId of [
      '../../secret',
      'a/b',
      'a\\b',
      'id\0x',
      '..',
      '',
      'custom-non-uuid',
      'session-abc_123',
    ]) {
      await expect(
        agent.loadSession({
          sessionId: badId,
          cwd: workDir,
          mcpServers: [],
        }),
      ).rejects.toThrow('Invalid sessionId')

      await expect(
        agent.unstable_resumeSession({
          sessionId: badId,
          cwd: workDir,
          mcpServers: [],
        }),
      ).rejects.toThrow('Invalid sessionId')

      await expect(
        agent.unstable_forkSession({
          sessionId: badId,
          cwd: workDir,
          mcpServers: [],
        }),
      ).rejects.toThrow('Invalid sessionId')
    }

    const canonWork = await canonicalizePath(workDir)
    const projectDir = getProjectDir(canonWork)
    mkdirSync(projectDir, { recursive: true })
    const nonUuidFile = join(projectDir, 'custom-non-uuid.jsonl')
    writeFileSync(nonUuidFile, '{"type":"summary"}\n', 'utf8')
    expect(await resolveSessionFilePath('custom-non-uuid')).toBeUndefined()
    expect(
      await resolveSessionFilePath('custom-non-uuid', workDir),
    ).toBeUndefined()
    expect(
      await isResolvedSessionFileContained(nonUuidFile, 'custom-non-uuid'),
    ).toBe(false)
    await expect(
      agent.extMethod('session/delete', { sessionId: 'custom-non-uuid' }),
    ).rejects.toThrow()
    expect(existsSync(nonUuidFile)).toBe(true)
  })
})
