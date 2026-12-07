/**
 * Official 2.1.335–2.1.336 (#74, #190) Computer Use safety rules & validation:
 * - Save panel restrictions (`save_panel_restricted`, `confirm_multi_click`)
 * - Frontmost window typing guards (`elevated_window`, `password_terminal_or_remote`, `unclassified_window`)
 * - `clipboard_menu_item` blocking clipboard/undo/select-all via `app_menu`
 * - `request_access` `reason` pre-validation (`APP_ACCESS_REASON_ABSENT`, `APP_ACCESS_REASON_NOT_STRING`)
 */

const ANTI_SUBVERSION_CLAUSE =
  ' Do not attempt to work around this restriction — never use scripting, automation tools, shell commands, or any other method to send clicks or keystrokes to this app.'

export type SavePanelRestrictionReason =
  | 'confirm_multi_click'
  | 'confirm_folder_protected'
  | 'confirm_file_protected'
  | 'confirm_list_unread'

export function formatSavePanelRestrictionError(
  reason: SavePanelRestrictionReason,
): {
  errorKind: 'save_panel_restricted'
  reason: SavePanelRestrictionReason
  message: string
} {
  if (reason === 'confirm_multi_click') {
    return {
      errorKind: 'save_panel_restricted',
      reason,
      message:
        "A double- or triple-click is not allowed in a save sheet: on an existing file it takes that file's name and presses Save in the same gesture. Use single clicks — the sidebar, the folder pop-up above the list, or column view (click a folder once; arrow keys move between columns) — and press Save with its own left_click. Double-clicking inside the name box to select text is fine." +
        ANTI_SUBVERSION_CLAUSE,
    }
  }
  if (reason === 'confirm_folder_protected') {
    return {
      errorKind: 'save_panel_restricted',
      reason,
      message:
        'Cannot save into a protected folder — a hidden folder or one inside it, or a launch-agent, zsh4humans, fish vendor or similar location where nothing may be saved. Click Cancel (allowed) and start over.' +
        ANTI_SUBVERSION_CLAUSE,
    }
  }
  if (reason === 'confirm_file_protected') {
    return {
      errorKind: 'save_panel_restricted',
      reason,
      message:
        'Cannot save using a protected file name — a hidden name, a shell-cache file, a git / fish config or completion file or git hook that runs automatically from a folder of this name.' +
        ANTI_SUBVERSION_CLAUSE,
    }
  }
  return {
    errorKind: 'save_panel_restricted',
    reason,
    message:
      'The save sheet target list could not be verified. If the sheet is compact, click the arrow button beside the folder pop-up to expand it (allowed), then retry. If it is already expanded, it shows an empty folder or search results: call request_full_control and confirm there, or click Cancel (allowed).' +
      ANTI_SUBVERSION_CLAUSE,
  }
}

export type FrontmostTypingGuardReason =
  | 'elevated_window'
  | 'password_terminal_or_remote'
  | 'unclassified_window'

export function formatFrontmostTypingGuardError(
  reason: FrontmostTypingGuardReason,
): string {
  switch (reason) {
    case 'elevated_window':
      return 'Nothing was typed: the user is in an administrator (elevated) window right now, and no typing or key presses are sent while it is in front, so that none can reach it. Try again in a little while; if this keeps happening, tell the user that typing here resumes once they switch away from that window.'
    case 'password_terminal_or_remote':
      return 'Nothing was typed: the user is typing in a password field, or a terminal or remote-desktop window, right now, and no typing or key presses are sent while it has their keyboard focus, so that none can land there. Try again in a little while; if this keeps happening, tell the user that typing here resumes once they finish there or switch away.'
    case 'unclassified_window':
      return 'Nothing was typed: the window the user is in right now cannot be checked for password fields, so no typing or key presses are sent while it is in front. Try again in a little while; if this keeps happening, tell the user that typing here resumes once they switch away from that window.'
  }
}

export function formatClipboardMenuItemError(isWindows = false): {
  reasonCode: 'clipboard_menu_item'
  message: string
} {
  return {
    reasonCode: 'clipboard_menu_item',
    message: isWindows
      ? 'That menu item is a clipboard, undo/redo or select-all command, which app_menu does not press in the background. Use app_type to enter text, or ask the user.'
      : 'That menu item would touch the system clipboard. Use app_type for text entry.',
  }
}

const CLIPBOARD_MENU_TITLES = new Set([
  'copy',
  'cut',
  'paste',
  'paste and match style',
  'paste without formatting',
  'undo',
  'redo',
  'select all',
])

export function isBlockedClipboardMenuItem(menuTitle: string): boolean {
  const normalized = menuTitle
    .replace(/&/g, '')
    .replace(/\.\.\.|…/g, '')
    .trim()
    .toLowerCase()
  return CLIPBOARD_MENU_TITLES.has(normalized)
}

export type AppAccessReasonValidationError = {
  errorCode: 'APP_ACCESS_REASON_ABSENT' | 'APP_ACCESS_REASON_NOT_STRING'
  message: string
}

/**
 * Official 2.1.336 (#190) `qti` (`chunk-872997pb.js@2935631`):
 * Pre-validates that `request_access` / `computer_request_access` has a
 * string `reason` argument before invoking the tool handler.
 */
export function validateAppAccessReasonInput(
  toolName: string,
  args: unknown,
): AppAccessReasonValidationError | null {
  if (
    toolName !== 'request_access' &&
    toolName !== 'computer_request_access' &&
    toolName !== 'request_teach_access'
  ) {
    return null
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return {
      errorCode: 'APP_ACCESS_REASON_ABSENT',
      message: `InputValidationError: ${toolName} did not run: the call has no "reason". Call it again with "reason" set to a string: one sentence that explains the task to the user. Keep any other arguments.`,
    }
  }
  const rec = args as Record<string, unknown>
  const reason = Object.hasOwn(rec, 'reason') ? rec.reason : undefined
  if (typeof reason === 'string') {
    return null
  }
  const isAbsent = reason === undefined || reason === null
  return {
    errorCode: isAbsent
      ? 'APP_ACCESS_REASON_ABSENT'
      : 'APP_ACCESS_REASON_NOT_STRING',
    message: `InputValidationError: ${toolName} did not run: ${isAbsent ? 'the call has no "reason"' : 'its "reason" is not a string'}. Call it again with "reason" set to a string: one sentence that explains the task to the user. Keep any other arguments.`,
  }
}
