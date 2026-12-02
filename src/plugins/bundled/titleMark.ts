/**
 * Official 2.1.333 (#333/#334, gold `chunk-88fmrgm8.js`):
 * Built-in plugin `cc-plugin-title-mark` ("Tab title mark").
 */

import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { registerBuiltinPlugin } from '../builtinPlugins.js'

export const TITLE_MARK_PLUGIN_NAME = 'cc-plugin-title-mark'
export const TITLE_MARK_PLUGIN_DISPLAY_NAME = 'Tab title mark'
export const TITLE_MARK_PLUGIN_SUMMARY = 'The busy mark in the tab title'
export const TITLE_MARK_PLUGIN_DESCRIPTION =
  "The mark before the terminal tab's title: turning while Claude works, still while it rests or waits on you"

const UNICODE_BUSY_MARKS = ['\u25D0', '\u25D1'] as const
const UNICODE_IDLE_MARKS = ['\u2733'] as const
const ASCII_BUSY_MARKS = ['>'] as const
const ASCII_IDLE_MARKS = ['*'] as const

export function markedTitle(input: {
  text: string
  status?: 'busy' | 'idle' | string
  showsStatus?: boolean
  isMultiplexed?: boolean
  isAsciiOnly?: boolean
}): { text: string; marks?: readonly string[] } {
  if (input.showsStatus) return { text: input.text }
  const isBusy = input.status === 'busy' && !input.isMultiplexed
  const busyMarks = input.isAsciiOnly ? ASCII_BUSY_MARKS : UNICODE_BUSY_MARKS
  const idleMarks = input.isAsciiOnly ? ASCII_IDLE_MARKS : UNICODE_IDLE_MARKS
  return { text: input.text, marks: isBusy ? busyMarks : idleMarks }
}

export function isTitleMarkPluginAvailable(): boolean {
  return !getIsNonInteractiveSession() && !process.env.CLAUDE_CODE_REMOTE
}

export function registerTitleMarkBuiltinPlugin(): void {
  registerBuiltinPlugin({
    name: TITLE_MARK_PLUGIN_NAME,
    displayName: TITLE_MARK_PLUGIN_DISPLAY_NAME,
    summary: TITLE_MARK_PLUGIN_SUMMARY,
    category: 'interface',
    description: TITLE_MARK_PLUGIN_DESCRIPTION,
    isAvailable: isTitleMarkPluginAvailable,
  })
}
