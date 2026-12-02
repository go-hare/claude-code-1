import { afterEach, describe, expect, test } from 'bun:test'
import axios from 'axios'
import { mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createEmbeddedHost } from '../../entrypoints/sdk/embeddedHost.js'
import { TaskCreateTool } from '../../tools/TaskCreateTool/TaskCreateTool.js'
import { getLatestVersionFromGcs } from '../autoUpdater.js'
import { registerSession } from '../concurrentSessions.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { getPlan, getPlanFilePath, writePlanFileContained } from '../plans.js'
import {
  claimTask,
  deleteTask,
  getTask,
  getTaskListId,
  listTasks,
  updateTask,
} from '../tasks.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('P1-16: createEmbeddedHost({ diskless: true }) zero $CLAUDE_CONFIG_DIR leaks', () => {
  test('TaskCreateTool/tasks CRUD, plan writes/reads, and registerSession keep $CLAUDE_CONFIG_DIR completely empty in diskless sessions', async () => {
    const configDir = makeTempDir('diskless-p1-16-')
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    getClaudeConfigHomeDir.cache.clear()

    try {
      const host = createEmbeddedHost({ diskless: true })
      const session = host.createSession({
        sessionId: '22222222-2222-4222-8222-222222222222',
      })

      await session.run(async () => {
        expect(isDisklessActive()).toBe(true)

        const created = await session.executeTool(TaskCreateTool, {
          subject: 'Audit diskless task',
          description: 'Must remain purely in memory',
        })
        expect(created.data).toEqual({
          task: { id: '1', subject: 'Audit diskless task' },
        })

        const listId = getTaskListId()
        const fetched = await getTask(listId, '1')
        expect(fetched?.subject).toBe('Audit diskless task')

        const claimed = await claimTask(listId, '1', 'agent-1', {
          checkAgentBusy: true,
        })
        expect(claimed.success).toBe(true)

        const updated = await updateTask(listId, '1', { status: 'completed' })
        expect(updated?.status).toBe('completed')

        const listed = await listTasks(listId)
        expect(listed).toHaveLength(1)

        const deleted = await deleteTask(listId, '1')
        expect(deleted).toBe(true)
        expect(await listTasks(listId)).toEqual([])

        const planPath = getPlanFilePath()
        await writePlanFileContained(planPath, '# In-memory diskless plan\n')
        expect(getPlan()).toBe('# In-memory diskless plan\n')

        const registered = await registerSession()
        expect(registered).toBe(false)
      })

      expect(readdirSync(configDir)).toEqual([])
      await host.dispose()
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      getClaudeConfigHomeDir.cache.clear()
    }
  })
})

describe('P2-2: autoUpdater getLatestVersionFromGcs redirect hardening', () => {
  test('attaches maxRedirects: 5 and beforeRedirect blocking HTTPS->HTTP downgrade and stripping cross-origin credentials', async () => {
    const axiosDefaults = (
      axios as unknown as { defaults: { adapter: unknown } }
    ).defaults
    const origAdapter = axiosDefaults.adapter
    let capturedBeforeRedirect:
      | ((
          options: Record<string, unknown>,
          responseDetails: {
            headers: Record<string, string>
            statusCode: number
          },
        ) => void)
      | undefined
    let capturedMaxRedirects: unknown

    const prevEssential = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC

    axiosDefaults.adapter = async (config: Record<string, unknown>) => {
      capturedBeforeRedirect =
        config.beforeRedirect as typeof capturedBeforeRedirect
      capturedMaxRedirects = config.maxRedirects
      return {
        data: '2.1.331\n',
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    }

    try {
      const version = await getLatestVersionFromGcs('latest', {
        sleepFn: async () => {},
      })
      expect(version).toBe('2.1.331')
      expect(capturedMaxRedirects).toBe(5)
      expect(typeof capturedBeforeRedirect).toBe('function')

      const crossOriginHeaders: Record<string, string> = {
        Authorization: 'Bearer secret',
        Cookie: 'sid=1',
        'User-Agent': 'claude-updater',
      }
      const crossOriginOpts: Record<string, unknown> = {
        href: 'https://cdn.claude.ai/releases/latest',
        headers: crossOriginHeaders,
        auth: 'user:pass',
      }
      capturedBeforeRedirect!(crossOriginOpts, {
        headers: {},
        statusCode: 302,
      })
      expect(crossOriginHeaders.Authorization).toBeUndefined()
      expect(crossOriginHeaders.Cookie).toBeUndefined()
      expect(crossOriginHeaders['User-Agent']).toBe('claude-updater')
      expect(crossOriginOpts.auth).toBeUndefined()

      expect(() =>
        capturedBeforeRedirect!(
          { href: 'http://cdn.claude.ai/releases/latest' },
          { headers: {}, statusCode: 302 },
        ),
      ).toThrow(/downgrade/i)

      expect(() =>
        capturedBeforeRedirect!(
          { href: 'file:///etc/passwd' },
          { headers: {}, statusCode: 302 },
        ),
      ).toThrow(/disallowed scheme/i)
    } finally {
      axiosDefaults.adapter = origAdapter
      if (prevEssential === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
      } else {
        process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = prevEssential
      }
    }
  })
})
