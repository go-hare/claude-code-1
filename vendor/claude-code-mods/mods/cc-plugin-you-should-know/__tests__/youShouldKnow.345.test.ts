import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as ysk from '../hooks/register.js'

type Handler = (
  api: Record<string, unknown>,
  event: Record<string, unknown>,
  next: (ev: Record<string, unknown>) => unknown,
) => unknown

function collectHandlers(): Map<string, Handler> {
  const handlers = new Map<string, Handler>()
  ysk.register(
    (event: string, filterOrHandler: unknown, maybeHandler?: unknown) => {
      const fn =
        typeof filterOrHandler === 'function' ? filterOrHandler : maybeHandler
      if (typeof fn === 'function') handlers.set(event, fn as Handler)
    },
  )
  return handlers
}

type UiNode = {
  type?: string
  props?: Record<string, unknown>
  children?: unknown[]
}

function findButton(
  node: unknown,
  predicate: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (!node || typeof node !== 'object') return undefined
  const n = node as UiNode
  if (n.type === 'Button' && n.props && predicate(n.props)) {
    return n.props
  }
  if (Array.isArray(n.children)) {
    for (const child of n.children) {
      const found = findButton(child, predicate)
      if (found) return found
    }
  }
  return undefined
}

function createHarness(initialStore: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>([
    ['seen', []],
    ['known', []],
    ['sessions', []],
    ...Object.entries(initialStore),
  ])
  const flagsRead: Array<{ name: string; fallback: unknown }> = []
  const telemetryLogs: unknown[] = []
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = []
  let forkCalls = 0
  let forkText =
    'learn: Async tool results can change cache reuse.\ntag: Heads up\nexplain:\n**Late tool results affect caching**\nCache writes can re-run when tool results land out of order.'

  const api = {
    session: {
      id: async () => 'sess-345',
      surfaces: async () => ['terminal'],
      version: async () => ({ base: '2.1.345' }),
    },
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => {
        store.set(k, v)
      },
    },
    state: {
      get: async () => ({ value: '', version: 1 }),
      set: async () => {},
    },
    env: { get: async () => undefined },
    flag: {
      value: async (name: string, fallback: unknown) => {
        flagsRead.push({ name, fallback })
        return fallback
      },
    },
    clock: {
      after: (ms: number, fn: () => void) => {
        const entry = { ms, fn, cancelled: false }
        timers.push(entry)
        return {
          cancel: () => {
            entry.cancelled = true
          },
        }
      },
    },
    prompt: {
      read: async () => ({ text: '' }),
      fill: async () => ({ isFilled: true }),
      submit: async () => {},
    },
    telemetry: {
      log: async (entry: unknown) => {
        telemetryLogs.push(entry)
      },
      mark: async () => {},
    },
    ui: {
      invalidate: () => {},
      log: () => {},
      toast: () => {},
      resolve: async () => ({
        Box: 'Box',
        Text: 'Text',
        Button: 'Button',
        Markdown: 'Markdown',
        Code: 'Code',
      }),
    },
    model: {
      fork: async () => {
        forkCalls++
        return { isAnswered: true, text: forkText }
      },
    },
  }

  return {
    api,
    store,
    flagsRead,
    telemetryLogs,
    timers,
    getForkCalls: () => forkCalls,
    setForkText: (t: string) => {
      forkText = t
    },
  }
}

describe('cc-plugin-you-should-know 2.1.345 alignment (#174 & #255)', () => {
  const spies: Array<{ mockRestore: () => void }> = []

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()!.mockRestore()
    }
  })

  test('register.ts remains pure JavaScript compatible with SourceTextModule', () => {
    const src = readFileSync(
      join(import.meta.dir, '../hooks/register.ts'),
      'utf8',
    )
    expect(src.startsWith('// @ts-nocheck')).toBe(true)
    const transpiler = new Bun.Transpiler({ loader: 'js' })
    expect(() => transpiler.transformSync(src)).not.toThrow()
  })

  describe('#174 dismissal follow-up survey gated to ~1-in-5 (ASKED_CHANCE)', () => {
    test('exposes ASKED_CHANCE (~0.2), ASKED_MS (20000), and REWRITE_DIRECTIONS', () => {
      expect(ysk.ASKED_CHANCE).toBeCloseTo(0.2, 5)
      expect(ysk.ASKED_MS).toBe(20000)
      expect(ysk.REWRITE_DIRECTIONS).toEqual({
        simpler_words: 'in simpler words',
        less_detail: 'with less detail',
        more_detail: 'in more detail',
      })
      expect(ysk.shouldAskAfterDismiss(() => 0.19)).toBe(true)
      expect(ysk.shouldAskAfterDismiss(() => 0.2)).toBe(false)
      expect(ysk.shouldAskAfterDismiss(() => 0.85)).toBe(false)
    })

    test('offer Dismiss skips the follow-up survey when roll >= ASKED_CHANCE', async () => {
      spies.push(spyOn(Math, 'random').mockReturnValue(0.6))
      const handlers = collectHandlers()
      const uiRender = handlers.get('ui.render')!
      const h = createHarness({
        sessions: [
          {
            id: 'sess-345',
            tag: 'Heads up',
            view: {
              kind: 'offer',
              line: 'Important note.',
              shownAt: Date.now() - 5000,
            },
          },
        ],
      })

      const tree = await uiRender(
        h.api,
        {
          surface: 'terminal',
          component: 'AbovePrompt',
          props: { isWorking: false, maxRows: 8, bodyColumns: 80 },
        },
        () => null,
      )
      const dismissBtn = findButton(
        tree,
        p => p.hotkey === '0' && p.role === 'dismiss',
      )
      expect(dismissBtn).toBeDefined()
      ;(dismissBtn!.onPress as () => void)()
      await new Promise(resolve => setTimeout(resolve, 25))

      const sessions = h.store.get('sessions') as Array<{
        id: string
        view?: { kind: string }
      }>
      expect(sessions.find(s => s.id === 'sess-345')?.view).toBeUndefined()
      expect(h.timers.length).toBe(0)
    })

    test('offer Dismiss shows the asked feedback row when roll < ASKED_CHANCE', async () => {
      spies.push(spyOn(Math, 'random').mockReturnValue(0.05))
      const handlers = collectHandlers()
      const uiRender = handlers.get('ui.render')!
      const h = createHarness({
        sessions: [
          {
            id: 'sess-345',
            tag: 'Heads up',
            view: {
              kind: 'offer',
              line: 'Important note.',
              shownAt: Date.now() - 5000,
            },
          },
        ],
      })

      const tree = await uiRender(
        h.api,
        {
          surface: 'terminal',
          component: 'AbovePrompt',
          props: { isWorking: false, maxRows: 8, bodyColumns: 80 },
        },
        () => null,
      )
      const dismissBtn = findButton(
        tree,
        p => p.hotkey === '0' && p.role === 'dismiss',
      )
      expect(dismissBtn).toBeDefined()
      ;(dismissBtn!.onPress as () => void)()
      await new Promise(resolve => setTimeout(resolve, 25))

      const sessions = h.store.get('sessions') as Array<{
        id: string
        view?: { kind: string; line: string }
      }>
      expect(sessions.find(s => s.id === 'sess-345')?.view?.kind).toBe('asked')
      expect(h.timers.length).toBe(1)
      expect(h.timers[0]!.ms).toBe(ysk.ASKED_MS)
      expect(h.store.get('unansweredReadsInARow')).toBe(1)

      // Answering negatively on the 1-in-5 follow-up survey must NOT double-count
      // unansweredReadsInARow (already incremented on initial dismiss).
      const askedTree = await uiRender(
        h.api,
        {
          surface: 'terminal',
          component: 'AbovePrompt',
          props: { isWorking: false, maxRows: 8, bodyColumns: 80 },
        },
        () => null,
      )
      const notRelevantBtn = findButton(askedTree, p => p.hotkey === '2')
      expect(notRelevantBtn).toBeDefined()
      ;(notRelevantBtn!.onPress as () => void)()
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(h.store.get('unansweredReadsInARow')).toBe(1)
    })

    test('explained card Dismiss also obeys ASKED_CHANCE gating', async () => {
      spies.push(spyOn(Math, 'random').mockReturnValue(0.75))
      const handlers = collectHandlers()
      const uiRender = handlers.get('ui.render')!
      const h = createHarness({
        sessions: [
          {
            id: 'sess-345',
            tag: 'You should know',
            view: {
              kind: 'explained',
              line: 'Explained topic.',
              text: '**Title**\nPlain explanation.',
              iteration: 1,
              shownAt: Date.now() - 3000,
            },
          },
        ],
      })

      const tree = await uiRender(
        h.api,
        {
          surface: 'terminal',
          component: 'AbovePrompt',
          props: {
            isWorking: false,
            hasSurvey: false,
            maxRows: 8,
            bodyColumns: 80,
          },
        },
        () => null,
      )
      const dismissBtn = findButton(
        tree,
        p => p.hotkey === '0' && p.role === 'dismiss',
      )
      expect(dismissBtn).toBeDefined()
      ;(dismissBtn!.onPress as () => void)()
      await new Promise(resolve => setTimeout(resolve, 25))

      const sessions = h.store.get('sessions') as Array<{
        id: string
        view?: { kind: string }
      }>
      expect(sessions.find(s => s.id === 'sess-345')?.view).toBeUndefined()
      expect(h.timers.length).toBe(0)
    })
  })

  describe('#255 pacing constants, tengu_crispy_llama flag, and quiet-spell backoff', () => {
    test('uses official tengu_crispy_llama flag and exposes pacing constants', async () => {
      expect(ysk.OWN_LINES_FLAG).toBe('tengu_crispy_llama')
      expect(ysk.CHECK_EVERY).toBe(6)
      expect(ysk.CHECKS_KEPT).toBe(3)
      expect(ysk.CLEAR_AFTER_PROMPTS).toBe(2)

      const handlers = collectHandlers()
      const turnStep = handlers.get('turn.step')!
      const h = createHarness()

      const gen = turnStep(
        h.api,
        { index: 6, turnId: 'turn-1' },
        async function* () {},
      ) as AsyncIterable<unknown>
      for await (const _ of gen) {
        // drain
      }
      await new Promise(resolve => setTimeout(resolve, 30))

      expect(h.flagsRead.some(f => f.name === 'tengu_crispy_llama')).toBe(true)
      expect(h.getForkCalls()).toBe(1)

      const sessions = h.store.get('sessions') as Array<{
        id: string
        lastShownAttempt?: number
      }>
      expect(
        typeof sessions.find(s => s.id === 'sess-345')?.lastShownAttempt,
      ).toBe('number')
    })

    test('suppresses follow-up checks during post-offer quiet gap and after dismissal', async () => {
      spies.push(spyOn(Math, 'random').mockReturnValue(0.9))
      const handlers = collectHandlers()
      const turnStep = handlers.get('turn.step')!
      const uiRender = handlers.get('ui.render')!
      const h = createHarness()

      // First offer shown at step 6
      for await (const _ of turnStep(
        h.api,
        { index: 6, turnId: 'turn-1' },
        async function* () {},
      ) as AsyncIterable<unknown>) {
        // drain
      }
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(h.getForkCalls()).toBe(1)

      // Dismiss the offer -> records unansweredReadsInARow=1 and lastWentUnanswered
      const tree = await uiRender(
        h.api,
        {
          surface: 'terminal',
          component: 'AbovePrompt',
          props: { isWorking: false, maxRows: 8, bodyColumns: 80 },
        },
        () => null,
      )
      const dismissBtn = findButton(
        tree,
        p => p.hotkey === '0' && p.role === 'dismiss',
      )
      ;(dismissBtn!.onPress as () => void)()
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(h.store.get('unansweredReadsInARow')).toBe(1)
      expect(typeof h.store.get('lastWentUnanswered')).toBe('number')

      // Next turn's step 6 must NOT fork because quiet spell is active
      h.setForkText(
        'learn: Another candidate note.\ntag: You should know\nexplain:\n**Title**\nBody.',
      )
      for await (const _ of turnStep(
        h.api,
        { index: 6, turnId: 'turn-2' },
        async function* () {},
      ) as AsyncIterable<unknown>) {
        // drain
      }
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(h.getForkCalls()).toBe(1)
    })

    test('isQuiet grows exponentially with unanswered reads and resets on markAnswered', async () => {
      const t0 = 1_700_000_000_000
      expect(ysk.quietDurationMs(0)).toBe(0)
      expect(ysk.quietDurationMs(1)).toBe(ysk.QUIET_BASE_MS)
      expect(ysk.quietDurationMs(2)).toBe(ysk.QUIET_BASE_MS * 2)
      expect(ysk.quietDurationMs(3)).toBe(ysk.QUIET_BASE_MS * 4)
      expect(ysk.quietDurationMs(100)).toBe(ysk.QUIET_MAX_MS)

      // Active quiet spell after 1 unanswered note
      expect(
        ysk.isQuiet(
          { unansweredReadsInARow: 1, lastWentUnanswered: t0 },
          t0 + ysk.QUIET_BASE_MS - 1,
        ),
      ).toBe(true)
      expect(
        ysk.isQuiet(
          { unansweredReadsInARow: 1, lastWentUnanswered: t0 },
          t0 + ysk.QUIET_BASE_MS,
        ),
      ).toBe(false)

      // Post-offer minimum gap after lastShownAttempt
      expect(
        ysk.isQuiet({ lastShownAttempt: t0 }, t0 + ysk.MIN_OFFER_GAP_MS - 1),
      ).toBe(true)
      expect(
        ysk.isQuiet({ lastShownAttempt: t0 }, t0 + ysk.MIN_OFFER_GAP_MS),
      ).toBe(false)

      // markAnswered clears unanswered streak and unblocks quiet spell
      const map = new Map<string, unknown>([
        ['unansweredReadsInARow', 3],
        ['lastWentUnanswered', t0],
      ])
      const store = {
        get: async (k: string) => map.get(k),
        set: async (k: string, v: unknown) => {
          map.set(k, v)
        },
      }
      await ysk.markAnswered(store, t0 + 1000)
      expect(map.get('unansweredReadsInARow')).toBe(0)
      expect(map.get('lastAnswered')).toBe(t0 + 1000)
      expect(
        ysk.isQuiet(
          {
            unansweredReadsInARow: map.get('unansweredReadsInARow'),
            lastWentUnanswered: map.get('lastWentUnanswered'),
            lastAnswered: map.get('lastAnswered'),
          },
          t0 + 2000,
        ),
      ).toBe(false)
    })
  })
})
