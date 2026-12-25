import {
  attacherCaps,
  getXtversionName,
  isGhosttyXtversion,
  Jk,
  type TerminalNotification,
} from '@anthropic/ink'
import { getGlobalConfig } from '../utils/config.js'
import { env } from '../utils/env.js'
import { execFileNoThrow } from '../utils/execFileNoThrow.js'
import { executeNotificationHooks } from '../utils/hooks.js'
import { logError } from '../utils/log.js'
import { getInitialSettings } from '../utils/settings/settings.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './analytics/index.js'

export type NotificationOptions = {
  message: string
  title?: string
  notificationType: string
  /** Official 2.1.353 (#253): optional session name included when local notification previews are enabled. */
  sessionName?: string
  /** Official 2.1.353 (#253): optional start of Claude's reply included when local notification previews are enabled. */
  replyPreview?: string
}

const DEFAULT_NOTIFICATION_PREVIEW_MAX_CHARS = 120

/**
 * Official 2.1.353 (#253): extract a clean single-line preview of the start of
 * Claude's reply for desktop notifications.
 */
export function extractReplyPreview(
  rawText: string | undefined,
  maxChars: number = DEFAULT_NOTIFICATION_PREVIEW_MAX_CHARS,
): string | undefined {
  if (!rawText) return undefined
  const collapsed = rawText
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI / control characters from desktop notification previews
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0 control characters
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return undefined
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/**
 * Official 2.1.353 (#253): format a local desktop notification with the session
 * name and the start of Claude's reply when `showNotificationPreviews` is on,
 * or hide both previews when the `/config` toggle is turned off.
 */
export function formatDesktopNotificationPayload(
  notif: NotificationOptions,
  options?: {
    showPreviews?: boolean
    sessionName?: string
    replyPreview?: string
  },
): NotificationOptions {
  const showPreviews = options?.showPreviews ?? true
  const baseTitle = notif.title || DEFAULT_TITLE
  if (!showPreviews) {
    return {
      message: notif.message,
      title: notif.title,
      notificationType: notif.notificationType,
    }
  }
  const sessionName = (options?.sessionName ?? notif.sessionName)?.trim()
  const replyPreview = extractReplyPreview(
    options?.replyPreview ?? notif.replyPreview,
  )
  const title = sessionName
    ? baseTitle.includes(sessionName)
      ? baseTitle
      : `${baseTitle} · ${sessionName}`
    : notif.title
  const message = replyPreview
    ? notif.message && !notif.message.includes(replyPreview)
      ? `${replyPreview}\n${notif.message}`
      : replyPreview
    : notif.message
  return {
    message,
    ...(title !== undefined ? { title } : {}),
    notificationType: notif.notificationType,
    ...(sessionName ? { sessionName } : {}),
    ...(replyPreview ? { replyPreview } : {}),
  }
}

export async function sendNotification(
  notif: NotificationOptions,
  terminal: TerminalNotification,
): Promise<void> {
  const config = getGlobalConfig()
  const channel = config.preferredNotifChannel
  const showPreviews =
    getInitialSettings().showNotificationPreviews ??
    config.showNotificationPreviews ??
    true

  await executeNotificationHooks(notif)

  const formattedNotif = formatDesktopNotificationPayload(notif, {
    showPreviews,
  })
  const methodUsed = await sendToChannel(channel, formattedNotif, terminal)

  logEvent('tengu_notification_method_used', {
    configured_channel:
      channel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    method_used:
      methodUsed as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    term: env.terminal as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

const DEFAULT_TITLE = 'Claude Code'

async function sendToChannel(
  channel: string,
  opts: NotificationOptions,
  terminal: TerminalNotification,
): Promise<string> {
  const title = opts.title || DEFAULT_TITLE

  try {
    switch (channel) {
      case 'auto':
        return sendAuto(opts, terminal)
      case 'iterm2':
        terminal.notifyITerm2(opts)
        return 'iterm2'
      case 'iterm2_with_bell':
        terminal.notifyITerm2(opts)
        terminal.notifyBell()
        return 'iterm2_with_bell'
      case 'kitty':
        terminal.notifyKitty({ ...opts, title, id: generateKittyId() })
        return 'kitty'
      case 'ghostty':
        terminal.notifyGhostty({ ...opts, title })
        return 'ghostty'
      case 'terminal_bell':
        terminal.notifyBell()
        return 'terminal_bell'
      case 'notifications_disabled':
        return 'disabled'
      default:
        return 'none'
    }
  } catch {
    return 'error'
  }
}

/**
 * Official 2.1.326 (#176) fallback auto-notification detection via XTVERSION
 * and tmux passthrough probe: enables desktop notifications inside tmux (when
 * allow-passthrough is not off) and to iTerm2/kitty/Ghostty over SSH when
 * TERM_PROGRAM is not forwarded.
 */
export function detectProbedNotificationChannel():
  | 'ghostty'
  | 'iterm2'
  | 'kitty'
  | undefined {
  if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg' && !attacherCaps()) {
    return undefined
  }
  if (Jk().tmuxPane?.passthrough === 'off') {
    return undefined
  }
  if (isGhosttyXtversion()) {
    return 'ghostty'
  }
  const xtversion = getXtversionName()?.toLowerCase()
  if (xtversion?.startsWith('iterm2')) {
    return 'iterm2'
  }
  return xtversion?.startsWith('kitty') ? 'kitty' : undefined
}

async function sendAuto(
  opts: NotificationOptions,
  terminal: TerminalNotification,
): Promise<string> {
  const title = opts.title || DEFAULT_TITLE
  const detectedTerminal = attacherCaps()?.terminal ?? env.terminal

  switch (detectedTerminal) {
    case 'Apple_Terminal': {
      const bellDisabled = await isAppleTerminalBellDisabled()
      if (bellDisabled) {
        terminal.notifyBell()
        return 'terminal_bell'
      }
      return 'no_method_available'
    }
    case 'iTerm.app':
      terminal.notifyITerm2(opts)
      return 'iterm2'
    case 'kitty':
      terminal.notifyKitty({ ...opts, title, id: generateKittyId() })
      return 'kitty'
    case 'ghostty':
      terminal.notifyGhostty({ ...opts, title })
      return 'ghostty'
    default: {
      const fallback = detectProbedNotificationChannel()
      if (fallback === 'iterm2') {
        terminal.notifyITerm2(opts)
        return 'iterm2'
      }
      if (fallback === 'kitty') {
        terminal.notifyKitty({ ...opts, title, id: generateKittyId() })
        return 'kitty'
      }
      if (fallback === 'ghostty') {
        terminal.notifyGhostty({ ...opts, title })
        return 'ghostty'
      }
      return 'no_method_available'
    }
  }
}

function generateKittyId(): number {
  return Math.floor(Math.random() * 10000)
}

async function isAppleTerminalBellDisabled(): Promise<boolean> {
  try {
    const detectedTerminal = attacherCaps()?.terminal ?? env.terminal
    if (detectedTerminal !== 'Apple_Terminal') {
      return false
    }

    // Official 2.1.337 (#330, `chunk-h1nkv09s.js` `_()`): skip `osascript` when
    // running under an attached session (`attacherCaps() !== null`) to avoid
    // triggering macOS Automation permission prompts; fall back to the
    // terminal's `Default Window Settings` profile from `defaults export`.
    const currentProfile = attacherCaps()
      ? undefined
      : (
          await execFileNoThrow('osascript', [
            '-e',
            'tell application "Terminal" to name of current settings of front window',
          ])
        ).stdout.trim()

    if (currentProfile === '') {
      return false
    }

    const defaultsOutput = await execFileNoThrow('defaults', [
      'export',
      'com.apple.Terminal',
      '-',
    ])

    if (defaultsOutput.code !== 0) {
      return false
    }

    // Lazy-load plist (~280KB with xmlbuilder+@xmldom) — only hit on
    // Apple_Terminal with auto-channel, which is a small fraction of users.
    const plist = await import('plist')
    const parsed = plist.parse(defaultsOutput.stdout)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed instanceof Date ||
      Buffer.isBuffer(parsed)
    ) {
      return false
    }
    const parsedDict = parsed as Record<string, unknown>
    const windowSettings = parsedDict['Window Settings'] as
      | Record<string, unknown>
      | undefined
    const profileName = currentProfile ?? parsedDict['Default Window Settings']
    const profileSettings =
      windowSettings && typeof profileName === 'string'
        ? (windowSettings[profileName] as Record<string, unknown> | undefined)
        : undefined

    if (!profileSettings || typeof profileSettings !== 'object') {
      return false
    }

    return profileSettings.Bell === false
  } catch (error) {
    logError(error)
    return false
  }
}
