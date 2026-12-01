/**
 * densable bp.legacyDialogFocus + uQc / oIA / zIr (239 SEA).
 */
import { describe, expect, test, beforeEach } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { readPromptInputSourceTree } from '../../components/PromptInput/__tests__/readPromptInputSourceTree.js'
import {
  clearLegacyDialogFocus,
  getDialogSuppressReason,
  getLegacyDialogFocus,
  legacyFocusForUqc,
  resetLegacyDialogFocusForTests,
  setLegacyDialogFocus,
  UQC_FOCUS_ALLOWLIST_FOR_TEST,
} from '../legacyDialogFocus.js'
import {
  resetPromptInputCursorStoreForTests,
  setPromptInputStoreActive,
} from '../../utils/promptInputCursorStore.js'
import { getModalChromeVisibility } from '../DialogHost.js'

const replSrc = readFileSync(
  join(import.meta.dir, '../../screens/REPL.tsx'),
  'utf8',
)
const dialogElicitationSrc = readFileSync(
  join(import.meta.dir, '../../screens/repl/useReplDialogAndElicitation.ts'),
  'utf8',
)
const sessionLifecycleSrc = readFileSync(
  join(import.meta.dir, '../../screens/repl/useReplSessionLifecycle.tsx'),
  'utf8',
)
const bottomOverlaysSrc = readFileSync(
  join(import.meta.dir, '../../screens/repl/ReplBottomOverlays.tsx'),
  'utf8',
)
const draftControllerSrc = readFileSync(
  join(import.meta.dir, '../../utils/promptDraftController.ts'),
  'utf8',
)

beforeEach(() => {
  resetLegacyDialogFocusForTests()
  resetPromptInputCursorStoreForTests()
})

describe('legacyDialogFocus (densable uQc / oIA)', () => {
  test('uQc sets and clears focus', () => {
    expect(getLegacyDialogFocus()).toBe(null)
    setLegacyDialogFocus('message-selector')
    expect(getLegacyDialogFocus()).toBe('message-selector')
    clearLegacyDialogFocus()
    expect(getLegacyDialogFocus()).toBe(null)
  })

  test('setState is a no-op when focus unchanged', () => {
    setLegacyDialogFocus('elicitation')
    setLegacyDialogFocus('elicitation')
    expect(getLegacyDialogFocus()).toBe('elicitation')
  })
})

describe('legacyFocusForUqc (gold _Zt allowlist)', () => {
  test('passes gold _Zt focus through; tip SUPERSET stays out of uQc', () => {
    expect(legacyFocusForUqc('message-selector')).toBe('message-selector')
    expect(legacyFocusForUqc('left-arrow-confirm')).toBe('left-arrow-confirm')
    expect(legacyFocusForUqc('elicitation')).toBe('elicitation')
    expect(legacyFocusForUqc('worker-sandbox-permission')).toBe(
      'worker-sandbox-permission',
    )
    expect(legacyFocusForUqc('effort-callout')).toBe(null)
    expect(legacyFocusForUqc('prompt')).toBe(null)
    expect(legacyFocusForUqc(undefined)).toBe(null)
    expect(legacyFocusForUqc(null)).toBe(null)
  })

  test('allowlist covers gold _Zt returns', () => {
    for (const id of [
      'message-selector',
      'left-arrow-confirm',
      'worker-sandbox-permission',
      'elicitation',
      'ultraplan-choice',
      'ultraplan-launch',
      'remote-callout',
      'fullscreen-upsell',
      'lsp-recommendation',
      'plugin-hint',
    ]) {
      expect(UQC_FOCUS_ALLOWLIST_FOR_TEST.has(id)).toBe(true)
      expect(legacyFocusForUqc(id)).toBe(id)
    }
    for (const id of [
      'prompt',
      'effort-callout',
      'desktop-upsell',
      'model-switch',
      'undercover-callout',
      'search-extra-tools-hint',
    ]) {
      expect(UQC_FOCUS_ALLOWLIST_FOR_TEST.has(id)).toBe(false)
      expect(legacyFocusForUqc(id)).toBe(null)
    }
  })

  test('Host-owned / unknown stay out of uQc (else dQc self-suppresses)', () => {
    expect(legacyFocusForUqc('tool-permission')).toBe(null)
    expect(legacyFocusForUqc('managed-settings')).toBe(null)
    expect(legacyFocusForUqc('peer_inbound_approval')).toBe(null)
    expect(legacyFocusForUqc('future-host-kind')).toBe(null)
    setLegacyDialogFocus(legacyFocusForUqc('tool-permission'))
    expect(getDialogSuppressReason()).toBe(null)
    setPromptInputStoreActive(true)
    expect(getDialogSuppressReason()).toBe('typing')
  })
})

describe('zIr (legacy + IW.active)', () => {
  test('none when idle', () => {
    expect(getDialogSuppressReason()).toBe(null)
  })

  test('legacy-dialog wins over typing', () => {
    setPromptInputStoreActive(true)
    setLegacyDialogFocus('message-selector')
    expect(getDialogSuppressReason()).toBe('legacy-dialog')
  })

  test('typing when IW.active and no legacy focus', () => {
    setPromptInputStoreActive(true)
    expect(getDialogSuppressReason()).toBe('typing')
  })

  test('RPs suppressed for either zIr arm', () => {
    setLegacyDialogFocus('elicitation')
    expect(
      getModalChromeVisibility({
        hasOpenDialogs: true,
        suppressReason: getDialogSuppressReason(),
      }),
    ).toBe('suppressed')
    clearLegacyDialogFocus()
    setPromptInputStoreActive(true)
    expect(
      getModalChromeVisibility({
        hasOpenDialogs: true,
        suppressReason: getDialogSuppressReason(),
      }),
    ).toBe('suppressed')
  })
})

describe('REPL densable uQc sync', () => {
  test('useLayoutEffect mirrors via legacyFocusForUqc (not raw focusedInputDialog)', () => {
    expect(dialogElicitationSrc).toContain(
      'setLegacyDialogFocus(legacyFocusForUqc(focusedInputDialog))',
    )
    expect(dialogElicitationSrc).not.toContain(
      'setLegacyDialogFocus(focusedInputDialog ?? null)',
    )
    expect(dialogElicitationSrc).toContain(
      'return () => setLegacyDialogFocus(null)',
    )
    expect(draftControllerSrc).toContain('setPromptInputStoreActive')
  })

  test('gold _Zt overlay router: elicitation Be.queue, As/Ur/vr/ly order', () => {
    const start = dialogElicitationSrc.indexOf(
      'function getFocusedInputDialog()',
    )
    const end = dialogElicitationSrc.indexOf(
      'const focusedInputDialog = getFocusedInputDialog()',
      start,
    )
    const zt = dialogElicitationSrc.slice(start, end)
    expect(zt).toMatch(
      /if\s*\(\s*allowDialogsWithAnimation\s*&&\s*elicitation\.queue\[0\][\s\S]{0,120}return 'elicitation'/,
    )
    expect(zt).toContain('if (isBgSession())')
    expect(zt).toContain('viewingAgentTaskId != null')
    // Single-host: no Host peek / tip queue → focused tool-permission
    expect(zt).not.toContain("return 'tool-permission'")
    expect(zt).not.toContain("return 'managed-settings'")
    expect(zt).not.toContain('isPermissionPromptDialog(topDialogKind)')
    expect(zt).not.toContain('isManagedSettingsSecurityDialog(topDialogKind)')
    expect(zt).not.toContain('toolUseConfirmQueue[0]) return')
    // Gold As() exits whole function — no SUPERSET after bg
    const bg = zt.indexOf('if (isBgSession())')
    const bgBlock = zt.slice(
      bg,
      zt.indexOf('if (allowDialogsWithAnimation && showFullscreenUpsell)'),
    )
    expect(bgBlock).toContain('return undefined')
    const fs = zt.indexOf(
      'if (allowDialogsWithAnimation && showFullscreenUpsell)',
    )
    const remote = zt.indexOf(
      'if (allowDialogsWithAnimation && showRemoteCallout)',
      fs,
    )
    const lsp = zt.indexOf(
      'if (allowDialogsWithAnimation && lspRecommendation && !viewingAgent)',
      remote,
    )
    const plugin = zt.indexOf(
      'if (allowDialogsWithAnimation && hintRecommendation && !viewingAgent)',
      lsp,
    )
    expect(fs).toBeGreaterThan(-1)
    expect(remote).toBeGreaterThan(fs)
    expect(lsp).toBeGreaterThan(remote)
    expect(plugin).toBeGreaterThan(lsp)
    expect(zt).toContain("return 'fullscreen-upsell'")
    expect(zt).toContain("return 'remote-callout'")
    expect(zt).toContain("return 'lsp-recommendation'")
    expect(zt).toContain("return 'plugin-hint'")
    expect(zt).toContain("if (pke.kind !== 'none') return undefined")
    expect(zt).toContain("return 'left-arrow-confirm'")
    expect(zt).toContain('leftArrowConfirm')
    expect(zt).not.toContain("return 'prompt'")
    expect(zt).not.toContain("return 'effort-callout'")
    expect(zt).not.toContain('tip SUPERSET extras')
    expect(dialogElicitationSrc).toContain('function getTipNonGoldOverlay()')
    expect(dialogElicitationSrc).toContain(
      'const tipOverlay = getTipNonGoldOverlay()',
    )
    expect(dialogElicitationSrc).toContain(
      'if (hasOpenDialogs || hasBlockingOpenDialogs) return undefined',
    )
    expect(sessionLifecycleSrc).toContain("setPke({ kind: 'shutting-down' })")
    // densable wZt: onDone:()=>{} + Qn clear; no onBeforeExit (iwg is wO0/TTc)
    expect(sessionLifecycleSrc).toContain('onDone={() => {}}')
    expect(sessionLifecycleSrc).toContain(
      "const clearPke = () => setPke({ kind: 'none' })",
    )
    expect(sessionLifecycleSrc).not.toContain(
      "onBeforeExit={() => setPke({ kind: 'shutting-down' })}",
    )
    expect(sessionLifecycleSrc).not.toContain(
      "prev.kind === 'shutting-down' ? prev : { kind: 'none' }",
    )
    expect(dialogElicitationSrc).toContain(
      'const anyInputOverlay = focusedInputDialog ?? tipOverlay',
    )
    // densable yMe — nHt | Fe | Be only
    expect(dialogElicitationSrc).toContain('hasBlockingOpenDialogs ||')
    expect(replSrc).toContain('leftArrowConfirm != null')
    expect(replSrc).toContain("pke.kind === 'dialog'")
    expect(dialogElicitationSrc).toContain(
      'workerSandboxPermissions.queue[0] ||',
    )
    expect(dialogElicitationSrc).toContain('elicitation.queue[0]')
    expect(dialogElicitationSrc).not.toContain(
      'toolUseConfirmQueue[0] ||\n      promptQueue[0]',
    )
    expect(bottomOverlaysSrc).toContain('<ElicitationDialog')
    expect(bottomOverlaysSrc).toContain("focusedInputDialog === 'elicitation'")
  })

  test('Host permission side-effects bind open-stack, not focused peek', () => {
    expect(replSrc).toContain('hostPermissionOpen')
    expect(replSrc).toContain('const isPaused = viewingAgentTaskId != null')
    expect(replSrc).not.toContain("focusedInputDialog === 'tool-permission'")
    const promptSrc = readPromptInputSourceTree()
    expect(promptSrc).toContain('useHasBlockingOpenDialogs')
    expect(promptSrc).toContain('hostBlocksKeys')
  })

  test('REPL derives IW.active from store; controller owns nQt (no keystroke tear)', () => {
    // densable 289: nQt/active lives in PromptDraftController #y. REPL only
    // reads store.active — no parallel React timer writing the store, and no
    // setPromptInputStoreActive inside a keystroke setter (old tear).
    expect(replSrc).not.toContain('useDialogSuppressReason')
    expect(dialogElicitationSrc).not.toContain('useDialogSuppressReason')
    // densable 251 jx: Host park → suppressReason, not 239 typing-only zIr.
    expect(dialogElicitationSrc).toContain(
      'hostParkToSuppressReason(hostParkMode)',
    )
    expect(dialogElicitationSrc).toContain(
      'const modalChrome = hostDialogVisibility',
    )
    expect(replSrc).toContain('getPromptInputCursorState().active')
    expect(replSrc).not.toContain(
      'setPromptInputStoreActive(isPromptInputActive)',
    )
    expect(replSrc).not.toContain('setPromptInputStoreActive(active)')
  })
})
