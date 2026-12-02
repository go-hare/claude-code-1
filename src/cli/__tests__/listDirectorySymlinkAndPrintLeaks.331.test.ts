/**
 * Regression tests for:
 * - S6: `list_directory` symlink read-rule and working-directory bypass
 * - M7: `print` / `runHeadlessStreaming` listener & cleanup leak prevention
 */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { dispatchPrintControlExtra } from 'src/cli/printControlExtras.js'
import { runHeadlessStreaming } from 'src/cli/print/streamingSession.js'
import { StructuredIO } from 'src/cli/structuredIO.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import type { ToolPermissionContext } from 'src/Tool.js'
import { getCwd, runWithCwd } from 'src/utils/cwd.js'
import { statusListeners } from 'src/services/claudeAiLimits.js'
import { notifyPermissionModeChanged } from 'src/utils/sessionState.js'
import { createSessionHost } from 'src/utils/sessionHost.js'
import { createRootSession, runWithSession } from 'src/utils/sessionRoot.js'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

async function runListDirectory(
  pathToList: string,
  permissionContext: ToolPermissionContext,
): Promise<{ ok: boolean; error?: string; payload?: Record<string, unknown> }> {
  const deferred: Array<Promise<void>> = []
  let result: {
    ok: boolean
    error?: string
    payload?: Record<string, unknown>
  } = { ok: false, error: 'no_response' }

  const handled = dispatchPrintControlExtra(
    'list_directory',
    { subtype: 'list_directory', path: pathToList },
    {
      isRemoteTransport: false,
      getPermissionContext: () => permissionContext,
      defer: fn => {
        deferred.push(Promise.resolve().then(fn))
      },
      sendSuccess: payload => {
        result = { ok: true, payload }
      },
      sendError: message => {
        result = { ok: false, error: message }
      },
      errorMessage: err => (err instanceof Error ? err.message : String(err)),
    } as Parameters<typeof dispatchPrintControlExtra>[2],
  )

  expect(handled).toBe(true)
  await Promise.all(deferred)
  return result
}

describe('S6: list_directory rejects symlinks to Read-denied or outside-workspace directories', () => {
  test('symlink inside workspace pointing to Read-denied directory is rejected with read_rule', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cc-s6-list-dir-')))
    tempDirs.push(root)

    const workspace = join(root, 'workspace')
    const secretDir = join(workspace, 'secret')
    const allowedDir = join(workspace, 'public')
    mkdirSync(secretDir, { recursive: true })
    mkdirSync(allowedDir, { recursive: true })
    writeFileSync(join(secretDir, 'credentials.txt'), 'top-secret', 'utf8')
    writeFileSync(join(allowedDir, 'readme.txt'), 'hello', 'utf8')

    // Symlink inside workspace pointing to the Read-denied `secret` directory
    const symlinkToSecret = join(workspace, 'innocent-link')
    symlinkSync(secretDir, symlinkToSecret)

    // Symlink inside workspace pointing outside workspace (no deny rule)
    const outsideDir = join(root, 'outside')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'outside.txt'), 'nope', 'utf8')
    const symlinkToOutside = join(workspace, 'escape-link')
    symlinkSync(outsideDir, symlinkToOutside)

    const basePerm = getDefaultAppState().toolPermissionContext
    const permissionContext: ToolPermissionContext = {
      ...basePerm,
      additionalWorkingDirectories: new Map([
        [workspace, { path: workspace, source: 'session' as const }],
      ]),
      alwaysDenyRules: {
        ...basePerm.alwaysDenyRules,
        userSettings: [`Read(/${secretDir}/**)`],
      },
    }

    await runWithCwd(workspace, async () => {
      // Sanity check: normal non-denied directory succeeds
      const okRes = await runListDirectory(allowedDir, permissionContext)
      expect(okRes.ok).toBe(true)
      expect(
        (okRes.payload?.entries as Array<{ name: string }> | undefined)?.map(
          e => e.name,
        ),
      ).toContain('readme.txt')

      // Symlink to Read-denied directory MUST be rejected with read_rule!
      const deniedRes = await runListDirectory(
        symlinkToSecret,
        permissionContext,
      )
      expect(deniedRes.ok).toBe(false)
      expect(deniedRes.error).toContain('read_rule')

      // Symlink pointing outside allowed workspace MUST be rejected with invalid_path!
      const outsideRes = await runListDirectory(
        symlinkToOutside,
        permissionContext,
      )
      expect(outsideRes.ok).toBe(false)
      expect(outsideRes.error).toContain('invalid_path')
    })
  })

  test('symlink inside workspace pointing to Read-ask directory is rejected with read_rule', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cc-s6-ask-dir-')))
    tempDirs.push(root)

    const workspace = join(root, 'workspace')
    const askDir = join(workspace, 'sensitive')
    mkdirSync(askDir, { recursive: true })
    writeFileSync(join(askDir, 'key.pem'), 'private', 'utf8')
    const symlinkToAsk = join(workspace, 'link-to-sensitive')
    symlinkSync(askDir, symlinkToAsk)

    const basePerm = getDefaultAppState().toolPermissionContext
    const permissionContext: ToolPermissionContext = {
      ...basePerm,
      additionalWorkingDirectories: new Map([
        [workspace, { path: workspace, source: 'session' as const }],
      ]),
      alwaysAskRules: {
        ...basePerm.alwaysAskRules,
        userSettings: [`Read(/${askDir}/**)`],
      },
    }

    await runWithCwd(workspace, async () => {
      const res = await runListDirectory(symlinkToAsk, permissionContext)
      expect(res.ok).toBe(false)
      expect(res.error).toContain('read_rule')
    })
  })

  test('A-L2: intermediate ancestor symlink to canonical path failing screenNetworkPathG1 is rejected with unsupported_name', async () => {
    if (process.platform === 'linux') return

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cc-al2-screen-')))
    tempDirs.push(root)

    const workspace = join(root, 'workspace')
    // Canonical directory contains a `~\d` segment flagged by screenNetworkPathG1,
    // reached via an innocent ancestor symlink whose leaf `sub` is NOT itself a symlink.
    const tildeDir = join(workspace, 'short~1')
    const nestedSub = join(tildeDir, 'sub')
    mkdirSync(nestedSub, { recursive: true })
    writeFileSync(join(nestedSub, 'file.txt'), 'hi', 'utf8')

    const innocentParentLink = join(workspace, 'innocent-parent')
    symlinkSync(tildeDir, innocentParentLink)
    const viaAncestorLink = join(innocentParentLink, 'sub')

    const basePerm = getDefaultAppState().toolPermissionContext
    const permissionContext: ToolPermissionContext = {
      ...basePerm,
      additionalWorkingDirectories: new Map([
        [workspace, { path: workspace, source: 'session' as const }],
      ]),
    }

    await runWithCwd(workspace, async () => {
      const res = await runListDirectory(viaAncestorLink, permissionContext)
      expect(res.ok).toBe(false)
      expect(res.error).toContain('unsupported_name')
    })
  })
})

describe('M7: headless streaming session cleans up process, queue, and settings listeners on teardown', () => {
  test('runHeadlessStreaming cleans up SIGINT, SIGTERM, rateLimit, and cleanupRegistry listeners on stream end', async () => {
    const session = createRootSession({
      host: createSessionHost(),
      id: 'm7-listener-leak-check',
      project: {
        originalCwd: getCwd(),
        projectRoot: getCwd(),
        cwd: getCwd(),
      },
    })

    await runWithSession(session, async () => {
      const rateLimitBefore = statusListeners.size

      const runOneSession = async (): Promise<{
        sigintWhileOpen: number
        sigtermWhileOpen: number
        sigintAfterClose: number
        sigtermAfterClose: number
      }> => {
        const input = new PassThrough()
        const structuredIO = new StructuredIO(input, false)
        let appState = getDefaultAppState()

        const stream = runHeadlessStreaming(
          structuredIO,
          [],
          [],
          [],
          [],
          async () => ({ behavior: 'allow', updatedInput: {} }),
          {},
          () => appState,
          updater => {
            appState = updater(appState)
          },
          [],
          {
            verbose: false,
            jsonSchema: undefined,
            permissionPromptToolName: undefined,
            allowedTools: undefined,
            thinkingConfig: undefined,
            maxTurns: undefined,
            maxBudgetUsd: undefined,
            taskBudget: undefined,
            systemPrompt: undefined,
            appendSystemPrompt: undefined,
            userSpecifiedModel: undefined,
            fallbackModel: undefined,
            outputFormat: 'stream-json',
            sessionMirror: true,
          },
        )

        const sigintWhileOpen = process.listenerCount('SIGINT')
        const sigtermWhileOpen = process.listenerCount('SIGTERM')

        // End input immediately so the session tears down cleanly
        input.end()
        for await (const _frame of stream) {
          // drain
        }

        return {
          sigintWhileOpen,
          sigtermWhileOpen,
          sigintAfterClose: process.listenerCount('SIGINT'),
          sigtermAfterClose: process.listenerCount('SIGTERM'),
        }
      }

      const run1 = await runOneSession()
      const run2 = await runOneSession()
      const run3 = await runOneSession()

      // Each session adds 1 SIGINT & 1 SIGTERM handler while active and removes them on teardown
      expect(run2.sigintWhileOpen).toBe(run1.sigintAfterClose + 1)
      expect(run2.sigtermWhileOpen).toBe(run1.sigtermAfterClose + 1)
      expect(run2.sigintAfterClose).toBe(run1.sigintAfterClose)
      expect(run2.sigtermAfterClose).toBe(run1.sigtermAfterClose)
      expect(run3.sigintAfterClose).toBe(run1.sigintAfterClose)
      expect(run3.sigtermAfterClose).toBe(run1.sigtermAfterClose)
      expect(statusListeners.size).toBe(rateLimitBefore)
      // Permission mode listener was cleared; firing must not throw or push to a closed stream
      expect(() => notifyPermissionModeChanged('plan')).not.toThrow()
    })
  })

  test('print.ts captures settingsChangeDetector.subscribe handle and cleans up in finally', () => {
    const printSrc = readFileSync(join(import.meta.dir, '../print.ts'), 'utf8')
    expect(printSrc).toContain(
      'const unsubscribeSettingsChange = settingsChangeDetector.subscribe(',
    )
    expect(printSrc).toContain('unsubscribeSettingsChange()')
  })
})
