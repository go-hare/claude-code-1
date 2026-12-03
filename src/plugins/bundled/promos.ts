/**
 * Official 2.1.333 (#333/#334/#335, gold `chunk-6gwdgvw0.js`):
 * Built-in plugin `cc-plugin-promos` ("Extras") — owns `/radio` and `/stickers`.
 */

import { join } from 'path'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { distRoot } from '../../utils/distRoot.js'
import { leftoverFu } from '../../utils/plugins/functionHooksModules.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const PROMOS_PLUGIN_NAME = 'cc-plugin-promos'
export const PROMOS_PLUGIN_DISPLAY_NAME = 'Extras'
export const PROMOS_PLUGIN_SUMMARY = '/stickers and other extras'
export const PROMOS_PLUGIN_DESCRIPTION =
  'Commands that point to Anthropic extras'

export const RADIO_TEXT = {
  description: 'Listen to Claude FM lo-fi radio',
  url: 'https://clau.de/radio',
  opened: 'Opening Claude FM in your browser\u2026',
  unopened: "Couldn't open the browser. Listen at: https://clau.de/radio",
} as const

export const STICKERS_TEXT = {
  description: 'Check Claude Code sticker availability',
  title: 'Claude Code sticker pack',
  note: 'All claimed for now. Thanks for the love.',
} as const

const PROMOS_REGISTERED_PREFIX = 'cc-plugin-promos registered'

type PromosEngine = {
  command: {
    register: (spec: {
      name: string
      description: string
      isTerminalOnly?: boolean
    }) => Promise<unknown>
  }
  ui: {
    browse?: (opts: { url: string }) => Promise<{
      isOpened?: boolean
      isTimedOut?: boolean
    }>
  }
}

type PromosHookOn = {
  (
    event: 'session.start',
    handler: (
      $: PromosEngine,
      e: Record<string, unknown>,
      next: (e: Record<string, unknown>) => Promise<unknown>,
    ) => unknown,
  ): void
  (
    event: 'command.run',
    matcher: { command: string },
    handler: (
      $: PromosEngine,
      e: { presentation?: { isColorless?: boolean }; [key: string]: unknown },
      next: (e: Record<string, unknown>) => Promise<{ text?: string }>,
    ) => unknown,
  ): void
}

export function registerPromosHooks(on: unknown): void {
  const register = on as PromosHookOn
  register('session.start', async ($, e, next) => {
    await $.command
      .register({
        name: 'stickers',
        description: STICKERS_TEXT.description,
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    await $.command
      .register({
        name: 'radio',
        description: RADIO_TEXT.description,
        isTerminalOnly: true,
      })
      .catch(() => undefined)
    return next(e)
  })
  register('command.run', { command: 'stickers' }, async (_$, e, next) => {
    const out = await next(e)
    const note =
      e.presentation?.isColorless === true
        ? STICKERS_TEXT.note
        : `\x1b[2m${STICKERS_TEXT.note}\x1b[22m`
    return out?.text?.startsWith(`${PROMOS_REGISTERED_PREFIX} /stickers `)
      ? { ...out, text: `${STICKERS_TEXT.title}\n${note}` }
      : out
  })
  register('command.run', { command: 'radio' }, async ($, e, next) => {
    const out = await next(e)
    if (!out?.text?.startsWith(`${PROMOS_REGISTERED_PREFIX} /radio `)) {
      return out
    }
    const opened = await $.ui
      .browse?.({ url: RADIO_TEXT.url })
      .catch(() => undefined)
    const ok = opened?.isOpened === true && !opened.isTimedOut
    return { ...out, text: ok ? RADIO_TEXT.opened : RADIO_TEXT.unopened }
  })
}

export function isPromosPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerPromosBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: PROMOS_PLUGIN_NAME,
    displayName: PROMOS_PLUGIN_DISPLAY_NAME,
    summary: PROMOS_PLUGIN_SUMMARY,
    category: 'commands',
    description: PROMOS_PLUGIN_DESCRIPTION,
    isAvailable: isPromosPluginAvailable,
    hooksModule: leftoverFu(
      join(distRoot, 'vendor/claude-code-mods/mods/cc-plugin-promos'),
      {
        register: registerPromosHooks,
      },
      () => ({
        scan: {
          hooks: ['session.start', 'command.run'],
          calls: ['command.register', 'ui.browse'],
          runCommands: ['radio', 'stickers'],
          registers: { command: ['radio', 'stickers'] },
        },
        files: {},
      }),
    ),
  })
}
