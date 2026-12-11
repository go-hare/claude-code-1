/**
 * densable 2.1.224 #5 — interactive REPL peer UDS drain + PRn gate + rSh hold UI.
 *
 * SEA rSh(e,t,r,n):
 *   sya → warning toast on hold
 *   n(UOo, …, {signal, queueBehind:!0}) for mode-mismatch | no-mode-asserted
 *   IRn → release toast (qqp delivers inside Kei/zqp; we deliver in onReleased)
 *   xRn mode getter; vPr policy/mode
 *
 * Dialog host: requestDialog(peerInboundApprovalSpec) queueBehind (densable n(UOo)).
 *
 * selfSent: densable UTf/zTf — kernel peer ancestry only. Never wire meta.selfSent
 * and never forgeable message.from === own socket path.
 */
import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import { useEffect, useRef } from 'react'
import type { RequestDialog } from '../dialog/requestDialog.js'
import { peerInboundApprovalSpec } from '../dialog/specs/jsuKinds.js'
import { useNotifications } from '../context/notifications.js'
import { useAppStateStore, useMessageQueue } from '../state/AppState.js'
import { logForDebugging } from '../utils/debug.js'
import {
  buildHeldPeerMessageToast,
  buildPeerInboundHoldPreview,
  buildReleasedPeerMessagesToast,
  formatPeerInboundExpiredNotice,
  resolvePeerInboundDialogTimeoutMs,
  shouldPromptPeerInboundApproval,
  UNIDENTIFIED_PEER_SESSION,
} from '../utils/peerInboundHoldUi.js'
import { isSettingSourceEnabled } from '../utils/settings/constants.js'
import { updateSettingsForSource } from '../utils/settings/settings.js'
import { jsonStringify } from '../utils/slowOperations.js'

export type UsePeerInboundUdsDrainOptions = {
  /** densable n(UOo) host — queueBehind on the DialogStore mailbox. */
  requestDialog: RequestDialog
}

/**
 * Wire UDS peer inbound drain + densable rSh n(UOo) hold surface.
 */
export function usePeerInboundUdsDrain(
  options: UsePeerInboundUdsDrainOptions,
): void {
  const store = useAppStateStore()
  const messageQueue = useMessageQueue()
  const { addNotification } = useNotifications()
  const requestDialogRef = useRef(options.requestDialog)
  requestDialogRef.current = options.requestDialog

  useEffect(() => {
    if (!feature('UDS_INBOX')) return

    /* eslint-disable @typescript-eslint/no-require-imports */
    const { drainInbox, setOnEnqueue } =
      require('../utils/udsMessaging.js') as typeof import('../utils/udsMessaging.js')
    const {
      gatePeerInboundQueuedCommand,
      setPeerInboundModeGetter,
      setPeerInboundHoldListeners,
      releaseHeldPeerInboundMessages,
      resolveHeldPeerInboundMessage,
      shouldHonorPeerFromMode,
      clearPeerInboundModeGetter,
      clearPeerInboundHoldBuffer,
      getPeerInboundAlwaysDeliverScopeForMessage,
      getPeerInboundCurrentModeClass,
      setPeerInboundAlwaysDeliver,
    } =
      require('../utils/crossSessionInbound.js') as typeof import('../utils/crossSessionInbound.js')
    type PermissionModeClass =
      import('../utils/crossSessionInbound.js').PermissionModeClass
    type HeldPeerInboundMessage =
      import('../utils/crossSessionInbound.js').HeldPeerInboundMessage
    type PeerInboundHoldCause =
      import('../utils/crossSessionInbound.js').PeerInboundHoldCause
    /* eslint-enable @typescript-eslint/no-require-imports */

    const controllers = new Map<
      object,
      { abort: AbortController; expired: () => boolean; superseded: boolean }
    >()

    const deliverReleased = (entries: HeldPeerInboundMessage[]): void => {
      for (const entry of entries) {
        const cmd = entry.message as {
          mode?: 'prompt'
          value?: string | unknown
          uuid?: string
          origin?: unknown
        }
        if (
          cmd &&
          typeof cmd === 'object' &&
          typeof cmd.value === 'string' &&
          cmd.mode === 'prompt'
        ) {
          messageQueue.enqueue({
            mode: 'prompt',
            value: cmd.value,
            uuid:
              typeof cmd.uuid === 'string' ? (cmd.uuid as never) : randomUUID(),
            origin: (cmd.origin as never) ?? { kind: 'peer' },
            skipSlashCommands: true,
            skipAttachments: true,
            isMeta: true,
          })
        }
      }
    }

    setPeerInboundHoldListeners({
      onHeld: (entry, size, cause: PeerInboundHoldCause) => {
        // densable sya → warning toast
        addNotification({
          key: `peer-inbound-held-${entry.heldAt}-${size}`,
          text: buildHeldPeerMessageToast(entry, size, cause),
          color: 'warning',
          priority: 'high',
        })

        // densable: dialog only when n is wired and cause is mode-mismatch | no-mode-asserted
        if (!shouldPromptPeerInboundApproval(cause)) return

        const d = buildPeerInboundHoldPreview(entry.message)
        const timeoutMs = resolvePeerInboundDialogTimeoutMs()
        const ac = new AbortController()
        let expired = false
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                expired = true
                ac.abort('expired')
              }, timeoutMs)
            : null

        const alwaysScope = getPeerInboundAlwaysDeliverScopeForMessage(
          entry.message,
        )
        const alwaysConfig = {
          scope: alwaysScope,
          sessionClass: getPeerInboundCurrentModeClass(),
        }
        const settingInConfig = isSettingSourceEnabled('userSettings')
        const payload = {
          fromAddress:
            d.address === UNIDENTIFIED_PEER_SESSION ? undefined : d.address,
          claimedName: d.claimedName || undefined,
          verifiedPeerPid: d.verifiedPeerPid,
          holdCause: cause,
          preview: d.dialogBody,
          settingInConfig,
          always: alwaysConfig,
        }

        // densable n(UOo, …, {signal, queueBehind:!0}).then → ctn
        const hold = { abort: ac, expired: () => expired, superseded: false }
        controllers.set(entry as object, hold)
        void requestDialogRef
          .current(peerInboundApprovalSpec, payload, {
            signal: ac.signal,
            queueBehind: true,
          })
          .then(k => {
            if (timer) clearTimeout(timer)
            controllers.delete(entry as object)
            if (hold.superseded) return
            // gold: cancelled + expired → expire; cancelled → deny
            if (k.behavior === 'cancelled') {
              const outcome = resolveHeldPeerInboundMessage(
                entry as HeldPeerInboundMessage,
                hold.expired() ? 'expire' : 'deny',
              )
              // Official 2.1.333 #155: emit notice when held message expires unanswered
              if (hold.expired() && outcome === 'dropped') {
                addNotification({
                  key: `peer-inbound-expired-${Date.now()}`,
                  text: formatPeerInboundExpiredNotice(),
                  color: 'warning',
                  priority: 'high',
                })
              }
              return
            }
            const outcome = resolveHeldPeerInboundMessage(
              entry as HeldPeerInboundMessage,
              k.behavior,
            )
            // gold: dropped ∧ approve → policy turned off while dialog was open
            if (outcome === 'dropped' && k.behavior === 'approve') {
              addNotification({
                key: `peer-inbound-dropped-approve-${Date.now()}`,
                text: 'That held message was NOT delivered: cross-session messaging was turned off (or set to refuse) while this prompt was open.',
                color: 'warning',
                priority: 'high',
              })
              return
            }
            // Official 2.1.332 #3: apply "Always deliver" choice on approve
            if (k.behavior !== 'approve' || outcome === 'gone') return
            if (k.always === 'session') {
              setPeerInboundAlwaysDeliver({
                scope: alwaysConfig.scope,
                madeIn: alwaysConfig.sessionClass,
              })
              addNotification({
                key: `peer-inbound-always-session-${Date.now()}`,
                text: `Always deliver is on for this session, for messages from ${alwaysConfig.scope === 'mine' ? 'any program running as you on this computer' : 'anyone'}. To turn it off, change "Always deliver in this session" in /config.`,
                color: 'warning',
                priority: 'high',
              })
            } else if (k.always === 'computer' && settingInConfig) {
              const res = updateSettingsForSource('userSettings', {
                crossSessionInbound: 'accept',
              })
              const saved = res.error === null
              if (saved) {
                releaseHeldPeerInboundMessages('policy-accepts')
              }
              addNotification({
                key: `peer-inbound-always-computer-${Date.now()}`,
                text: saved
                  ? 'Always deliver is on for every session on this computer. To turn it off, change "Messages from your other sessions" in /config.'
                  : "Couldn't save that setting, so later messages will still be held. Try again from /config.",
                color: 'warning',
                priority: 'high',
              })
            }
          })
          .catch(() => {
            if (timer) clearTimeout(timer)
            controllers.delete(entry as object)
            if (hold.superseded) return
            const outcome = resolveHeldPeerInboundMessage(
              entry as HeldPeerInboundMessage,
              hold.expired() ? 'expire' : 'deny',
            )
            if (hold.expired() && outcome === 'dropped') {
              addNotification({
                key: `peer-inbound-expired-${Date.now()}`,
                text: formatPeerInboundExpiredNotice(),
                color: 'warning',
                priority: 'high',
              })
            }
          })
      },
      onReleased: (entries, reason) => {
        // densable IRn: toast only (qqp already ran in zqp/Kei).
        // Local: deliver here; cancel only dialogs for released keys so a
        // concurrent hold's gGn is not clobbered.
        for (const entry of entries) {
          const hold = controllers.get(entry as object)
          if (hold) {
            hold.superseded = true
            hold.abort.abort('released')
            controllers.delete(entry as object)
          }
        }
        deliverReleased(entries as HeldPeerInboundMessage[])
        if (entries.length > 0) {
          addNotification({
            key: `peer-inbound-released-${Date.now()}`,
            text: buildReleasedPeerMessagesToast(entries.length, reason),
            color: 'warning',
            priority: 'high',
          })
        }
      },
    })

    setPeerInboundModeGetter(() => {
      const ctx = store.getState().toolPermissionContext
      return {
        mode: ctx.mode,
        isBypassPermissionsModeAvailable: ctx.isBypassPermissionsModeAvailable,
      }
    })

    // densable rSh: useEffect vPr("mode-changed") on [e,t] mode args
    let lastMode = store.getState().toolPermissionContext.mode
    let lastBypass =
      store.getState().toolPermissionContext.isBypassPermissionsModeAvailable
    const unsubMode = store.subscribe(() => {
      const ctx = store.getState().toolPermissionContext
      if (
        ctx.mode === lastMode &&
        ctx.isBypassPermissionsModeAvailable === lastBypass
      ) {
        return
      }
      lastMode = ctx.mode
      lastBypass = ctx.isBypassPermissionsModeAvailable
      releaseHeldPeerInboundMessages('mode-changed')
    })

    // densable: a=Ng().crossSessionInbound; useEffect vPr("policy-accepts")
    // Ng() = AppState.settings (applySettingsChange keeps it in sync).
    let lastPolicy = store.getState().settings?.crossSessionInbound
    const unsubPolicy = store.subscribe(() => {
      const next = store.getState().settings?.crossSessionInbound
      if (next === lastPolicy) return
      lastPolicy = next
      releaseHeldPeerInboundMessages('policy-accepts')
    })

    const enqueueUdsInboxMessages = (): void => {
      const entries = drainInbox()
      for (const entry of entries) {
        if (
          entry.message.type !== 'text' &&
          entry.message.type !== 'notification'
        ) {
          continue
        }
        const value =
          typeof entry.message.data === 'string'
            ? entry.message.data
            : entry.message.data !== undefined
              ? jsonStringify(entry.message.data)
              : ''
        if (!value) continue

        const meta = entry.message.meta
        const rawFromMode = meta?.fromMode
        const fromMode: PermissionModeClass | undefined =
          rawFromMode === 'bypass' || rawFromMode === 'prompting'
            ? rawFromMode
            : undefined
        const from =
          typeof entry.message.from === 'string'
            ? entry.message.from
            : 'unknown'
        // densable UTf + zTf/jTf: selfSent only when kernel peer pid's ancestors
        // include process.pid (SO_PEERCRED / LOCAL_PEERPID via Bun.ant.getPeerPid).
        // Never trust wire meta.selfSent; never key on forgeable message.from
        // (densable: from is sender-authored, reply routing only). Without peer-cred
        // (no Bun.ant here / Windows / unverifiable) leave selfSent unset — fail-closed.
        // densable F$E/O$E: copy mli pid onto origin so yr htt / zo.admit still
        // fire when the sender omitted `from`.
        const verifiedPeerPid =
          typeof entry.peerPid === 'number' && entry.peerPid > 0
            ? entry.peerPid
            : undefined
        // densable dOe — hop-chain from the envelope onto origin for yr/K2r.
        let hopChain: string[] | undefined
        try {
          const { parseCrossSessionHopChain } =
            require('../utils/crossSessionMessage.js') as typeof import('../utils/crossSessionMessage.js')
          hopChain = parseCrossSessionHopChain(value)
        } catch {
          hopChain = undefined
        }

        const command = {
          mode: 'prompt' as const,
          value,
          uuid: randomUUID(),
          origin: {
            kind: 'peer' as const,
            from,
            ...(fromMode !== undefined ? { fromMode } : {}),
            ...(verifiedPeerPid !== undefined ? { verifiedPeerPid } : {}),
            ...(hopChain !== undefined ? { hopChain } : {}),
            ...(typeof meta?.msg_id === 'string'
              ? { msg_id: meta.msg_id }
              : typeof entry.message.msg_id === 'string'
                ? { msg_id: entry.message.msg_id }
                : {}),
          },
          skipSlashCommands: true,
          skipAttachments: true,
          isMeta: true,
        }

        if (
          gatePeerInboundQueuedCommand(command, {
            honorFromMode: shouldHonorPeerFromMode(),
          }) !== 'accept'
        ) {
          continue
        }
        messageQueue.enqueue(command)
      }
    }

    setOnEnqueue(() => {
      enqueueUdsInboxMessages()
    })
    enqueueUdsInboxMessages()

    // densable 2.1.236 — deliver correlated [Cross-session idle notice] prompts.
    try {
      const {
        setIdleNoticeHandler,
        idleNoticeDisplayText,
        idleNoticeModelText,
      } =
        require('../utils/udsIdleNotify.js') as typeof import('../utils/udsIdleNotify.js')
      let heldToastSeq = 0
      setIdleNoticeHandler(notice => {
        const text = idleNoticeModelText(notice)
        if (!notice.modelVisible) {
          // densable hold: shown/logged to the user, not delivered to the model.
          // Match idleSubscribedLine hold copy: interactive → transcript toast.
          logForDebugging(
            `[Cross-session idle notice] held — only logged, not delivered to model: ${text}`,
          )
          heldToastSeq += 1
          addNotification({
            key: `peer-idle-notice-held-${Date.now()}-${heldToastSeq}`,
            text: idleNoticeDisplayText(notice),
            color: 'warning',
            priority: 'high',
          })
          return
        }
        messageQueue.enqueue({
          mode: 'prompt',
          value: text,
          uuid: randomUUID(),
          priority: 'later',
          origin: { kind: 'peer', from: 'peer_idle_notice' },
          skipSlashCommands: true,
          skipAttachments: true,
          isMeta: true,
        })
      })
    } catch {
      // optional when UDS idle notify module unavailable
    }

    // Official 2.1.339 (#35): deliver peer_session_ended receipts back to Claude
    // when a local peer session exits before reading a delivered message.
    try {
      const { setOnPeerMessageStatus } =
        require('../utils/peerReceipts.js') as typeof import('../utils/peerReceipts.js')
      const { formatPeerSessionEndedReceiptNotice } =
        require('../utils/messages/attachmentNormalizer.js') as typeof import('../utils/messages/attachmentNormalizer.js')
      const { getInitialSettings } =
        require('../utils/settings/settings.js') as typeof import('../utils/settings/settings.js')
      let receiptSeq = 0
      setOnPeerMessageStatus((status, destination, extra) => {
        if (
          status !== 'dropped' ||
          extra?.dropReason !== 'peer-session-ended'
        ) {
          return
        }
        if (getInitialSettings().remoteMessageReceipts === 'off') {
          return
        }
        const noticeText = formatPeerSessionEndedReceiptNotice({
          target: destination,
        })
        receiptSeq += 1
        addNotification({
          key: `peer-session-ended-${Date.now()}-${receiptSeq}`,
          text: noticeText,
          color: 'warning',
          priority: 'high',
        })
        messageQueue.enqueue({
          mode: 'prompt',
          value: noticeText,
          uuid: randomUUID(),
          priority: 'later',
          origin: { kind: 'peer', from: 'peer_session_ended' },
          skipSlashCommands: true,
          skipAttachments: true,
          isMeta: true,
        })
      })
    } catch {
      // optional when peerReceipts unavailable
    }

    return () => {
      setOnEnqueue(null)
      try {
        const { setIdleNoticeHandler } =
          require('../utils/udsIdleNotify.js') as typeof import('../utils/udsIdleNotify.js')
        setIdleNoticeHandler(null)
      } catch {
        // ignore
      }
      try {
        const { setOnPeerMessageStatus } =
          require('../utils/peerReceipts.js') as typeof import('../utils/peerReceipts.js')
        setOnPeerMessageStatus(null)
      } catch {
        // ignore
      }
      unsubMode()
      unsubPolicy()
      clearPeerInboundModeGetter()
      clearPeerInboundHoldBuffer()
      setPeerInboundHoldListeners({})
      for (const hold of controllers.values()) {
        hold.superseded = true
        hold.abort.abort('dispose')
      }
      controllers.clear()
    }
  }, [store, addNotification, messageQueue])
}
