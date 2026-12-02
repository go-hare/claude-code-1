/**
 * Pure session-lifecycle helpers delegated to by `AcpAgent` methods.
 *
 * Helpers exported here: getOrCreateAcpSession, teardownAcpSession,
 * replayAcpSessionHistory, applyAcpSessionMode, updateAcpConfigOption,
 * loadAcpForkSourceMessages.
 */
import { type UUID } from 'node:crypto'
import { dirname } from 'node:path'
import type {
  NewSessionRequest,
  NewSessionResponse,
} from '@agentclientprotocol/sdk'
import type { Message } from '../../../types/message.js'
import { deserializeMessages } from '../../../utils/conversationRecovery.js'
import {
  flushSessionStorageIfInitialized,
  getLastSessionLog,
} from '../../../utils/sessionStorage.js'
import { runCleanupFunctions } from '../../../utils/cleanupRegistry.js'
import { clearAllAsyncHooks } from '../../../utils/hooks/AsyncHookRegistry.js'
import { stopAllHookHeartbeatsForSession } from '../../../utils/hooks/hookHeartbeat.js'
import { resetHooksConfigSnapshot } from '../../../utils/hooks/hooksConfigSnapshot.js'
import type { PermissionMode } from '../../../types/permissions.js'
import { setOriginalCwd, switchSession } from '../../../bootstrap/state.js'
import type { SessionId } from '../../../types/ids.js'
import { replayHistoryMessages } from '../bridge.js'
import { computeSessionFingerprint } from '../utils.js'
import { createSessionHost } from '../../../utils/sessionHost.js'
import {
  createRootSession,
  runWithSession,
} from '../../../utils/sessionRoot.js'
import {
  resolveSessionFilePath,
  validateUuid,
} from '../../../utils/sessionStoragePortable.js'
import {
  rollbackAcpSessionEnv,
  syncAcpSharedBackendMode,
} from './createSessionMethod.js'
import { isPermissionMode } from './permissionMode.js'
import { syncSessionConfigState } from './internalAccessors.js'
import type { AcpAgentContext, AcpSession } from './sessionTypes.js'

// ── getOrCreateAcpSession ────────────────────────────────────────

export async function getOrCreateAcpSession(
  ctx: AcpAgentContext,
  params: {
    sessionId: string
    cwd: string
    mcpServers?: NewSessionRequest['mcpServers']
    _meta?: NewSessionRequest['_meta']
    // replay:true (default, session/load) streams the conversation history back
    // to the client via session/update. replay:false (session/resume) only
    // restores the in-process context — per session-setup.mdx the Agent MUST
    // NOT replay history when resuming.
    replay?: boolean
  },
): Promise<NewSessionResponse> {
  if (!validateUuid(params.sessionId)) {
    throw new Error('Invalid sessionId')
  }
  const shouldReplay = params.replay !== false
  const existingSession = ctx.sessions.get(params.sessionId)
  if (existingSession) {
    const fingerprint = computeSessionFingerprint({
      cwd: params.cwd,
      mcpServers: params.mcpServers as
        | Array<{ name: string; [key: string]: unknown }>
        | undefined,
    })
    if (fingerprint === existingSession.sessionFingerprint) {
      return runWithSession(existingSession.hostSession, async () => {
        const resolved = await resolveSessionFilePath(
          params.sessionId,
          params.cwd,
        )
        const projectDir = resolved ? dirname(resolved.filePath) : null
        if (params.cwd !== existingSession.cwd) {
          existingSession.cwd = params.cwd
          existingSession.hostSession.update({
            id: params.sessionId,
            project: {
              originalCwd: params.cwd,
              projectRoot: params.cwd,
              cwd: params.cwd,
            },
          })
          setOriginalCwd(params.cwd)
        } else if (existingSession.hostSession.id !== params.sessionId) {
          existingSession.hostSession.update({ id: params.sessionId })
        }
        existingSession.hostSession.identity.replaceProjectDir(projectDir)
        switchSession(params.sessionId as SessionId, projectDir)

        if (shouldReplay) {
          await ctx.replaySessionHistory(params)
        }

        return {
          sessionId: params.sessionId,
          modes: existingSession.modes,
          // Carry models over on reconnect so the client keeps its model selector
          // populated (standard clients gate supportsModelSelection on this field).
          models: existingSession.models,
          configOptions: existingSession.configOptions,
        }
      })
    }

    await ctx.teardownSession(params.sessionId)
  }

  const hostSession = createRootSession({
    host: createSessionHost(),
    id: params.sessionId,
    project: {
      originalCwd: params.cwd,
      projectRoot: params.cwd,
      cwd: params.cwd,
    },
  })

  return runWithSession(hostSession, async () => {
    // Locate the session file by sessionId. resolveSessionFilePath searches
    // the requested cwd's project dir first, then falls back to sibling git
    // worktrees — sessions created inside a repo (including from subdirectories
    // or ephemeral test envs nested in the repo) all persist under the same
    // parent project dir.
    const resolved = await resolveSessionFilePath(params.sessionId, params.cwd)
    const projectDir = resolved ? dirname(resolved.filePath) : null

    hostSession.identity.replaceProjectDir(projectDir)
    hostSession.costLedger.scopeTo(params.sessionId)
    switchSession(params.sessionId as SessionId, projectDir)
    setOriginalCwd(params.cwd)

    let initialMessages: Message[] | undefined
    if (resolved) {
      try {
        const log = await getLastSessionLog(params.sessionId as UUID)
        if (log && log.messages.length > 0) {
          initialMessages = deserializeMessages(log.messages)
        }
      } catch (err) {
        console.error('[ACP] Failed to load session history:', err)
      }
    }

    const response = await ctx.createSession(
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        _meta: params._meta,
      },
      {
        sessionId: params.sessionId,
        initialMessages,
        hostSession,
        projectDir,
      },
    )

    // Replay history to client if loaded. session/resume skips this block.
    if (shouldReplay && initialMessages && initialMessages.length > 0) {
      const session = ctx.sessions.get(params.sessionId)
      if (session) {
        await replayHistoryMessages(
          params.sessionId,
          initialMessages as unknown as Array<Record<string, unknown>>,
          ctx.conn,
          session.toolUseCache,
          ctx.getClientCapabilities(),
          session.cwd,
        )
      }
    }

    return {
      sessionId: response.sessionId,
      modes: response.modes,
      // createSession already returns models; pass it through. Same reason as above.
      models: response.models,
      configOptions: response.configOptions,
    }
  })
}

// ── teardownAcpSession ───────────────────────────────────────────

export async function teardownAcpSession(
  ctx: AcpAgentContext,
  sessionId: string,
): Promise<void> {
  const session = ctx.sessions.get(sessionId)
  if (!session) return

  // Delete BEFORE awaiting flush/cleanup so concurrent prompt() or
  // getOrCreateSession() calls cannot grab a dying session.
  ctx.sessions.delete(sessionId)

  try {
    await runWithSession(session.hostSession, async () => {
      ctx.cancelSession(session)
      try {
        await flushSessionStorageIfInitialized()
      } catch {
        // Best-effort storage flush during teardown
      }
      try {
        await runCleanupFunctions()
      } catch {
        // Best-effort per-host cleanup drain (MCP child procs, cron locks, watchers, queue writers)
      }
      try {
        stopAllHookHeartbeatsForSession(sessionId)
      } catch {
        // Best-effort hook heartbeat cleanup
      }
      try {
        clearAllAsyncHooks()
      } catch {
        // Best-effort async hook cleanup
      }
      try {
        resetHooksConfigSnapshot()
      } catch {
        // Best-effort hooks config snapshot cleanup
      }
      session.hostSession.engineStore.reset()
    })
  } finally {
    rollbackAcpSessionEnv(ctx.ownerKey, session)
    syncAcpSharedBackendMode(ctx.ownerKey, ctx.sessions)
  }
}

// ── replayAcpSessionHistory ──────────────────────────────────────

/**
 * Load session history from disk and replay it to the ACP client.
 * Used when switching back to a session that is already in memory
 * (the client needs the conversation replayed to display it).
 */
export async function replayAcpSessionHistory(
  ctx: AcpAgentContext,
  params: {
    sessionId: string
    cwd: string
  },
): Promise<void> {
  if (!validateUuid(params.sessionId)) {
    throw new Error('Invalid sessionId')
  }
  const existingSession = ctx.sessions.get(params.sessionId)
  const hostSession =
    existingSession?.hostSession ??
    createRootSession({
      host: createSessionHost(),
      id: params.sessionId,
      project: {
        originalCwd: params.cwd,
        projectRoot: params.cwd,
        cwd: params.cwd,
      },
    })

  await runWithSession(hostSession, async () => {
    try {
      const log = await getLastSessionLog(params.sessionId as UUID)
      if (!log || log.messages.length === 0) return
      const messages = deserializeMessages(log.messages)
      if (messages.length === 0) return

      const session = ctx.sessions.get(params.sessionId)
      if (!session) return

      await replayHistoryMessages(
        params.sessionId,
        messages as unknown as Array<Record<string, unknown>>,
        ctx.conn,
        session.toolUseCache,
        ctx.getClientCapabilities(),
        session.cwd,
      )
    } catch (err) {
      console.error('[ACP] Failed to replay session history:', err)
    }
  })
}

// ── applyAcpSessionMode ──────────────────────────────────────────

export function applyAcpSessionMode(
  sessions: ReadonlyMap<string, AcpSession>,
  sessionId: string,
  modeId: string,
): void {
  if (!isPermissionMode(modeId)) {
    throw new Error(`Invalid mode: ${modeId}`)
  }
  const session = sessions.get(sessionId)
  if (session) {
    runWithSession(session.hostSession, () => {
      if (
        modeId === 'bypassPermissions' &&
        !session.appState.toolPermissionContext.isBypassPermissionsModeAvailable
      ) {
        throw new Error(`Mode not available: ${modeId}`)
      }
      const isAvailable = session.modes.availableModes.some(
        mode => mode.id === modeId,
      )
      if (!isAvailable) {
        throw new Error(`Mode not available: ${modeId}`)
      }

      session.modes = { ...session.modes, currentModeId: modeId }
      const prev = session.appState.toolPermissionContext
      const nextMode = modeId as PermissionMode
      let next = { ...prev, mode: nextMode }
      if (prev.mode !== 'plan' && nextMode === 'plan') {
        next = { ...next, prePlanMode: prev.mode }
      } else if (prev.mode === 'plan' && nextMode !== 'plan') {
        next = { ...next, prePlanMode: undefined }
      }
      session.appState.toolPermissionContext = next
    })
  }
}

// ── updateAcpConfigOption ────────────────────────────────────────

export async function updateAcpConfigOption(
  ctx: AcpAgentContext,
  sessionId: string,
  configId: string,
  value: string,
): Promise<void> {
  const session = ctx.sessions.get(sessionId)
  if (!session) return

  await runWithSession(session.hostSession, async () => {
    syncSessionConfigState(session, configId, value)

    session.configOptions = session.configOptions.map(o =>
      o.id === configId && typeof o.currentValue === 'string'
        ? { ...o, currentValue: value }
        : o,
    )

    await ctx.conn.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: session.configOptions,
      },
    })
  })
}

// ── loadAcpForkSourceMessages ────────────────────────────────────

/**
 * Load the source session's persisted messages for forkSession inside an
 * isolated ALS Session context so concurrent sessions are never clobbered.
 */
export async function loadAcpForkSourceMessages(
  sessions: ReadonlyMap<string, AcpSession>,
  params: {
    sessionId: string
    cwd: string
  },
): Promise<{ initialMessages: Message[] | undefined }> {
  if (!validateUuid(params.sessionId)) {
    throw new Error('Invalid sessionId')
  }
  const existingSource = sessions.get(params.sessionId)
  if (existingSource) {
    return runWithSession(existingSource.hostSession, async () => {
      let initialMessages: Message[] | undefined
      try {
        const log = await getLastSessionLog(params.sessionId as UUID)
        if (log && log.messages.length > 0) {
          initialMessages = deserializeMessages(log.messages)
        }
      } catch (err) {
        console.error('[ACP] fork source load failed:', err)
      }
      return { initialMessages }
    })
  }

  const tempHostSession = createRootSession({
    host: createSessionHost(),
    id: params.sessionId,
    project: {
      originalCwd: params.cwd,
      projectRoot: params.cwd,
      cwd: params.cwd,
    },
  })

  return runWithSession(tempHostSession, async () => {
    let initialMessages: Message[] | undefined
    try {
      const resolved = await resolveSessionFilePath(
        params.sessionId,
        params.cwd,
      )
      tempHostSession.identity.replaceProjectDir(
        resolved ? dirname(resolved.filePath) : null,
      )
      const log = await getLastSessionLog(params.sessionId as UUID)
      if (log && log.messages.length > 0) {
        initialMessages = deserializeMessages(log.messages)
      }
    } catch (err) {
      console.error('[ACP] fork source load failed:', err)
    }
    return { initialMessages }
  })
}
