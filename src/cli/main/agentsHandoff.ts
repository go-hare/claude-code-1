import { feature } from 'bun:bundle'
import { launchRepl } from '../../replLauncher.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import type { PermissionMode } from '../../utils/permissions/PermissionMode.js'

export type ReplHandoffLauncher = {
  handleAgentsHandoffResult: (
    replResult: Awaited<ReturnType<typeof launchRepl>>,
  ) => Promise<void>
  launchReplWithAgentsHandoff: (
    targetRoot: Parameters<typeof launchRepl>[0],
    appProps: Parameters<typeof launchRepl>[1],
    replProps: Parameters<typeof launchRepl>[2],
    runner: Parameters<typeof launchRepl>[3],
  ) => Promise<void>
}

export function createReplHandoffLauncher(
  permissionMode: PermissionMode,
): ReplHandoffLauncher {
  const handleAgentsHandoffResult = async (
    replResult: Awaited<ReturnType<typeof launchRepl>>,
  ): Promise<void> => {
    // Official Sj4: left-arrow → seed (Vy6) + A8q job dir + ky6 spawn → FleetView.
    if (replResult.type === 'agents') {
      if (feature('BG_SESSIONS')) {
        // Official Lj_: unmount REPL ink → setImmediate → createRoot/mountFleetView.
        // Yield so AlternateScreen cleanup / instance map settle before next root.
        await new Promise<void>(resolve => setImmediate(resolve))
        // Official AgentView open→attach: after handoff unmount, Windows re-asserts
        // raw mode + stdin.ref (App teardown still unrefs even with handoffRawMode).
        if (process.platform === 'win32' && process.stdin.isTTY) {
          process.stdin.setRawMode(true)
          process.stdin.ref()
        }
        const {
          openAgentsViaLeftArrow,
          clearBridgeSessionMetaAfterQpeHandoff,
        } = await import('../bg/leftArrowAgents.js')
        // Official aAf: forward full left-arrow payload
        // (via/partial/boundary/checkpoint/replyOnResume/abortAfterFlush).
        // densable qpe already ran vHy → skip second fork; yHy analog mounts fleet.
        const handoff =
          replResult.alreadyOpened ??
          (await openAgentsViaLeftArrow(replResult.messages, {
            via: replResult.via,
            confirmedInterstitial: replResult.confirmedInterstitial,
            deferWaitMs: replResult.deferWaitMs,
            deferCapFired: replResult.deferCapFired,
            inflightCount: replResult.inflightCount,
            inflightKinds: replResult.inflightKinds,
            restartableCount: replResult.restartableCount,
            partialChars: replResult.partialChars,
            partialText: replResult.partialText,
            boundaryUuid: replResult.boundaryUuid,
            agentsCount: replResult.agentsCount,
            checkpoint: replResult.checkpoint,
            liveMonitorSlugs: replResult.liveMonitorSlugs,
            sessionPermissionRules: replResult.sessionPermissionRules,
            memoryToggledOff: replResult.memoryToggledOff,
            replyOnResume: replResult.replyOnResume,
            abortAfterFlush: replResult.abortAfterFlush,
            requireSavedTranscript: true,
          }))
        // densable kEo: qpe vHy already cleared wXr; unmount cleanup may
        // have rewritten it. Re-clear before FleetView so the parent cannot
        // reattach the child's rit session (228 #5).
        clearBridgeSessionMetaAfterQpeHandoff(replResult.alreadyOpened)
        const { renderAgentView } = await import('../../screens/AgentView.js')
        const { formatLeftArrowResumeHint } = await import(
          '../../screens/fleetView/helpers.js'
        )
        // densable Rdt(M) — demote session permission mode into inherited bag for Fleet.
        const { demoteInheritedPermissionMode } = await import(
          '../../screens/fleetView/fleetDispatchDefaults.js'
        )
        const leftArrowDispatchDefaults =
          demoteInheritedPermissionMode(permissionMode)
        let fleetResult: {
          resumeHintRequested?: boolean
          forkSessionId?: string
        } = {}
        if (!handoff.ok) {
          process.stderr.write(`${handoff.error}\n`)
          // Still open fleet view without origin (matches empty-open fallback).
          // Daemon may not have been ensured (spawn fail path) — let AgentView ensure.
          fleetResult = await renderAgentView({
            enteredViaLeftArrow: true,
            dispatchDefaults: leftArrowDispatchDefaults,
          })
        } else {
          // Official CLAUDE_AGENTS_SELECT / initialJobId = short; isOrigin uses it.
          process.env.CLAUDE_AGENTS_SELECT = handoff.short
          // openAgentsViaLeftArrow already ran ensureDaemonRunning.
          // Skip second ensure (densable agentsMain pattern; no dual KF).
          fleetResult = await renderAgentView({
            enteredViaLeftArrow: true,
            currentSessionId: handoff.sessionId,
            restoreSessionId: handoff.short,
            daemonAlreadyEnsured: true,
            dispatchDefaults: leftArrowDispatchDefaults,
          })
        }
        // densable: originSpawn.resumeHintRequested + transcriptMaterialized → stderr resume line
        if (fleetResult.resumeHintRequested && fleetResult.forkSessionId) {
          process.stderr.write(
            `${formatLeftArrowResumeHint(fleetResult.forkSessionId)}\n`,
          )
        }
        // Left-arrow REPL → Agents is a one-way handoff (REPL already unmounted).
        // Force exit so Ink refresh intervals / raw-mode handles cannot hang the TTY.
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(0)
      }
      await gracefulShutdown(0)
    }
  }

  const launchReplWithAgentsHandoff = async (
    targetRoot: Parameters<typeof launchRepl>[0],
    appProps: Parameters<typeof launchRepl>[1],
    replProps: Parameters<typeof launchRepl>[2],
    runner: Parameters<typeof launchRepl>[3],
  ): Promise<void> => {
    const replResult = await launchRepl(targetRoot, appProps, replProps, runner)
    await handleAgentsHandoffResult(replResult)
  }

  return {
    handleAgentsHandoffResult,
    launchReplWithAgentsHandoff,
  }
}
