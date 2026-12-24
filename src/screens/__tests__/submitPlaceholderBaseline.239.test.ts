/**
 * densable PKe placeholder gate (239 SEA):
 *   Rkg = Ckg && kkg !== void 0 && _Rc.length <= kkg
 * Tip: placeholderText while go && baseline != null && !dismissed && displayed.length <= baseline.
 * Windows yank-bug deferred path must not clear the echo before Messages catches up.
 * Mid-turn compact must not resurrect echo (dismiss latch). Over DEFERRED_CAP,
 * bridge uses deferred!==capped (length stays capped at 500).
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const replDir = join(import.meta.dir, '../repl')
const replSrc = [
  readFileSync(join(import.meta.dir, '../REPL.tsx'), 'utf8'),
  ...readdirSync(replDir)
    .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
    .sort()
    .map(f => readFileSync(join(replDir, f), 'utf8')),
].join('\n')
const messagesSrc = readFileSync(
  join(import.meta.dir, '../../components/Messages.tsx'),
  'utf8',
)

describe('densable PKe / 2.1.328 Tje submit placeholder baseline', () => {
  test('snapshots baseline at setUserInputOnProcessing and evaluates against deferred snapshot in Messages', () => {
    expect(replSrc).toContain(
      'setPlaceholderBaseline(messagesRef.current.length)',
    )
    expect(replSrc).toContain('placeholderBaseline={')
    expect(replSrc).toContain('placeholderText={')
    expect(messagesSrc).toContain('placeholderBaseline !== undefined')
    expect(messagesSrc).toContain(
      'renderedMessages.length <= placeholderBaseline',
    )
    expect(replSrc).not.toContain('setUserMessagePending')
    expect(replSrc).not.toContain('userMessagePendingRef')
  })

  test('applies useDeferredValue inside Messages (Tje) without passing redundant messages prop on live source', () => {
    expect(messagesSrc).toContain('useDeferredValue(sourceMessages)')
    expect(messagesSrc).toContain(
      'selectDeferredMessages(deferredMessages, sourceMessages, shouldDefer)',
    )
    expect(messagesSrc).toContain(
      'isMainPrompt && !showStreamingText && innerProps.isLoading',
    )
    // 2.1.150 / 2.1.328 defers the full list without a 500-message cap.
    expect(replSrc).not.toContain('const DEFERRED_CAP')
    expect(replSrc).not.toContain('cappedMessages')
  })

  test('latches echo dismissed after first past-baseline render (compact-safe)', () => {
    expect(messagesSrc).toContain('placeholderDismissedRef')
    expect(messagesSrc).toContain('!placeholderDismissedRef.current')
    expect(messagesSrc).toContain(
      'renderedMessages.length > placeholderBaseline',
    )
  })

  test('swarm mailbox soft-fail uses post-turn blocked-site offer, not tip sandbox queue (updated 2.1.349 #410)', () => {
    expect(replSrc).toContain('enqueueBlockedSandboxSiteOffer(')
    // Mailbox soft-fail must not enqueue tip sandbox-permission UI
    expect(replSrc).not.toContain(
      "If we couldn't send via mailbox, fall back to local handling",
    )
    expect(replSrc).not.toContain('resolvePromise: resolveShouldAllowHost')
    // densable: tip sandbox queue offline (_Zt keeps worker-sandbox only)
    expect(replSrc).not.toContain('sandboxPermissionRequestQueue')
    expect(replSrc).not.toContain('sandboxBridgeCleanupRef')
    expect(replSrc).not.toContain("'sandbox-permission'")
  })

  test('msf sandbox needs follows DialogStore FRr top (not K8c invent)', () => {
    // densable wrs / open.at(-1) — not open.find(kind) (queueBehind bottom)
    expect(replSrc).toContain('useTopDialog')
    expect(replSrc).toContain('topDialog?.kind !== SANDBOX_NETWORK_ACCESS_KIND')
    expect(replSrc).toContain("emitBgNeedsInput(null, 'sandbox')")
    expect(replSrc).toContain('topDialog?.id')
    expect(replSrc).toContain('topSandboxHost')
    expect(replSrc).not.toContain(
      'open.find(d => d.kind === SANDBOX_NETWORK_ACCESS_KIND)',
    )
    // densable Sye bag (uio sandbox via pendingSandboxRequest), not analog tab ternary
    expect(replSrc).toContain(
      'pendingSandboxRequest: Boolean(pendingSandboxRequest)',
    )
    expect(replSrc).toContain('resolveSessionPromptStatus')
    expect(replSrc).not.toContain("sessionStatus !== 'waiting'")
  })
})
