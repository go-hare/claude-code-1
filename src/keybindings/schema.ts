/**
 * Zod schema for keybindings.json configuration.
 * Used for validation and JSON schema generation.
 */

import { z } from 'zod/v4'
import { lazySchema } from '../utils/lazySchema.js'

/**
 * Valid context names where keybindings can be applied.
 */
export const KEYBINDING_CONTEXTS = [
  // densable 2.1.289 CUt (gold SEA ~185090465) — order matches e2o
  'Global',
  'Chat',
  'Autocomplete',
  'Confirmation',
  'Help',
  'ProactivityMenu',
  'Transcript',
  'HistorySearch',
  'Task',
  'ThemePicker',
  'Settings',
  'Tabs',
  'Attachments',
  'Footer',
  'AbovePrompt',
  'AbovePromptInput',
  'AbovePromptSelect',
  'Pane',
  'PaneField',
  'MessageSelector',
  'DiffDialog',
  'DiffPanel',
  'ModelPicker',
  'EffortSlider',
  'Select',
  'Plugin',
  'Scroll',
  'Agents',
  // fork — not gold CUt. defaultBindings + ConsoleOAuthFlow / MessageActions / EffortPanel.
  'FormField',
  'MessageActions',
  'EffortPanel',
] as const

/**
 * Human-readable descriptions for each keybinding context.
 */
export const KEYBINDING_CONTEXT_DESCRIPTIONS: Record<
  (typeof KEYBINDING_CONTEXTS)[number],
  string
> = {
  Global: 'Active everywhere, regardless of focus',
  Chat: 'When the chat input is focused',
  Autocomplete: 'When autocomplete menu is visible',
  Confirmation: 'When a confirmation/permission dialog is shown',
  Help: 'When the help overlay is open',
  ProactivityMenu: 'When the proactivity dialog is open',
  Transcript: 'When viewing the transcript',
  HistorySearch: 'When searching command history (ctrl+r)',
  Task: 'When a task/agent is running in the foreground',
  ThemePicker: 'When the theme picker is open',
  Settings: 'When the settings menu is open',
  Tabs: 'When tab navigation is active',
  Attachments: 'When navigating image attachments in a select dialog',
  Footer: 'When footer indicators are focused',
  AbovePrompt:
    "When a plugin's panel above the prompt, or a button in it, has keyboard focus",
  AbovePromptInput:
    "When a plugin's input field above the prompt has keyboard focus",
  AbovePromptSelect:
    "When a plugin's select above the prompt has keyboard focus",
  Pane: "When a plugin's pane or a clicked file has keyboard focus",
  PaneField:
    "When an input field or select in a plugin's pane has keyboard focus",
  MessageSelector: 'When the message selector (rewind) is open',
  DiffDialog: 'When the diff dialog is open',
  DiffPanel: 'When the diff sidebar panel is open',
  ModelPicker: 'When the model picker is open',
  EffortSlider: 'When the effort slider is open',
  Select: 'When a select/list component is focused',
  Plugin: 'When the plugin dialog is open',
  Scroll: 'When a scrollable view is focused (fullscreen layout)',
  Agents: 'When the agents view (`claude agents`) is open',
  // fork descriptions — not gold e2o
  FormField: 'When a form field (login/setup) is focused',
  MessageActions: 'When the message-actions cursor is active',
  EffortPanel: 'When the /effort slider is open',
}

/**
 * All valid keybinding action identifiers.
 */
export const KEYBINDING_ACTIONS = [
  // App-level actions (Global context)
  'app:interrupt',
  'app:exit',
  'app:toggleTodos',
  'app:toggleTranscript',
  'app:toggleBrief',
  // densable 2.1.239 tengu_willow_crate — official default chord is unset
  'app:toggleReplTab',
  'app:toggleDiffNoiseFilter',
  'app:diffFileListUp',
  'app:diffFileListDown',
  'app:toggleDiffPreSession',
  'app:cycleDiffBase',
  'app:toggleTeammatePreview',
  'app:toggleTerminal',
  'app:redraw',
  'app:globalSearch',
  'app:quickOpen',
  // History navigation
  'history:search',
  'history:previous',
  'history:next',
  // Chat input actions
  'chat:cancel',
  'chat:killAgents',
  'chat:cycleMode',
  'chat:modelPicker',
  'chat:fastMode',
  'chat:thinkingToggle',
  'chat:submit',
  'chat:queueSubmit',
  'chat:sendNow',
  'chat:newline',
  'chat:clearScreen',
  'chat:undo',
  'chat:externalEditor',
  'chat:stash',
  'chat:clearInput',
  'chat:imagePaste',
  'chat:messageActions',
  // fork MESSAGE_ACTIONS cursor (not gold Mxe)
  'messageActions:prev',
  'messageActions:next',
  'messageActions:top',
  'messageActions:bottom',
  'messageActions:prevUser',
  'messageActions:nextUser',
  'messageActions:escape',
  'messageActions:ctrlc',
  'messageActions:enter',
  'messageActions:c',
  'messageActions:p',
  // densable 2.1.289 AbovePrompt band collapse + focus ring (gold l$ / Go)
  'abovePrompt:toggle',
  'abovePrompt:focus',
  'abovePrompt:next',
  'abovePrompt:previous',
  'abovePrompt:press',
  'abovePrompt:leave',
  'abovePrompt:highlightNext',
  'abovePrompt:highlightPrevious',
  // densable Pane scroll / room / close (defaults already use these)
  'pane:scrollUp',
  'pane:scrollDown',
  'pane:pageUp',
  'pane:pageDown',
  'pane:top',
  'pane:bottom',
  'pane:grow',
  'pane:shrink',
  'pane:close',
  'pane:next',
  'pane:previous',
  // Autocomplete menu actions
  'autocomplete:accept',
  'autocomplete:dismiss',
  'autocomplete:previous',
  'autocomplete:next',
  // Confirmation dialog actions
  'confirm:yes',
  'confirm:no',
  'confirm:previous',
  'confirm:next',
  'confirm:nextField',
  'confirm:previousField',
  'confirm:cycleMode',
  'confirm:toggle',
  'confirm:toggleExplanation',
  // Official 2.1.347–2.1.353 (#410, #149, #514): post-turn blocked site/action shortcuts
  'permissionPrompt:allowBlockedAlways',
  'permissionPrompt:allowBlockedOnce',
  'permissionPrompt:denyBlocked',
  // Tabs navigation actions
  'tabs:next',
  'tabs:previous',
  // Transcript viewer actions
  'transcript:toggleShowAll',
  'transcript:exit',
  // History search actions
  'historySearch:next',
  'historySearch:accept',
  'historySearch:cancel',
  'historySearch:execute',
  'historySearch:cycleScope',
  // Task/agent actions
  'task:background',
  // Theme picker actions
  'theme:toggleSyntaxHighlighting',
  // Help menu actions
  'help:dismiss',
  // densable 2.1.289 Mxe — ProactivityMenu
  'proactivityMenu:previousMode',
  'proactivityMenu:nextMode',
  // Attachment navigation (select dialog image attachments)
  'attachments:next',
  'attachments:previous',
  'attachments:remove',
  'attachments:exit',
  // Footer indicator actions
  'footer:up',
  'footer:down',
  'footer:next',
  'footer:previous',
  'footer:openSelected',
  'footer:clearSelection',
  'footer:close',
  // Message selector (rewind) actions
  'messageSelector:up',
  'messageSelector:down',
  'messageSelector:top',
  'messageSelector:bottom',
  'messageSelector:select',
  // Diff dialog actions
  'diff:dismiss',
  'diff:previousSource',
  'diff:nextSource',
  'diff:back',
  'diff:viewDetails',
  'diff:previousFile',
  'diff:nextFile',
  // Model picker actions (ant-only)
  'modelPicker:decreaseEffort',
  'modelPicker:increaseEffort',
  'modelPicker:thisSessionOnly',
  // Effort panel actions (slash /effort without args)
  'effortPanel:decrease',
  'effortPanel:increase',
  'effortPanel:home',
  'effortPanel:end',
  'effortPanel:confirm',
  'effortPanel:thisSessionOnly',
  'effortPanel:cancel',
  // densable 2.1.289 EffortSlider aliases (same handlers as effortPanel:*)
  'effortSlider:decreaseEffort',
  'effortSlider:increaseEffort',
  'effortSlider:toggleUltracode',
  'effortSlider:thisSessionOnly',
  // Select component actions (distinct from confirm: to avoid collisions)
  'select:next',
  'select:previous',
  'select:accept',
  'select:cancel',
  // Plugin dialog actions
  'plugin:toggle',
  'plugin:install',
  // Permission dialog actions
  'permission:toggleDebug',
  // Settings config panel actions
  'settings:search',
  'settings:retry',
  'settings:periodDay',
  'settings:periodWeek',
  'settings:close',
  'select:previousValue',
  'select:nextValue',
  // Voice actions
  'voice:pushToTalk',
  // densable ScrollBox context (defaultBindings already host these)
  'scroll:pageUp',
  'scroll:pageDown',
  'scroll:lineUp',
  'scroll:lineDown',
  'scroll:top',
  'scroll:bottom',
  'selection:copy',
  'selection:clear',
  // densable 2.1.239 #30 — Scroll selection extend (after selection:copy/clear)
  'selection:extendLeft',
  'selection:extendRight',
  'selection:extendUp',
  'selection:extendDown',
  'selection:extendLineStart',
  'selection:extendLineEnd',
  // densable 2.1.289 Mxe — Agents CUt
  'agents:switchView',
  'agents:togglePin',
  'agents:find',
  'agents:nextGroup',
  'agents:previousGroup',
  'agents:rename',
  'agents:setGroup',
] as const

const KNOWN_KEYBINDING_ACTIONS = new Set<string>(KEYBINDING_ACTIONS)

/**
 * densable 2.1.246 I — known action or any `command:` prefix (regex is
 * validated separately). Unknown names are ignored so defaults keep working.
 */
export function isKnownKeybindingAction(action: string): boolean {
  return KNOWN_KEYBINDING_ACTIONS.has(action) || action.startsWith('command:')
}

/**
 * Schema for a single keybinding block.
 */
export const KeybindingBlockSchema = lazySchema(() =>
  z
    .object({
      context: z
        .enum(KEYBINDING_CONTEXTS)
        .describe(
          'UI context where these bindings apply. Global bindings work everywhere.',
        ),
      bindings: z
        .record(
          z
            .string()
            .describe('Keystroke pattern (e.g., "ctrl+k", "shift+tab")'),
          z
            .union([
              z.enum(KEYBINDING_ACTIONS),
              z
                .string()
                .regex(/^command:[a-zA-Z0-9:\-_]+$/)
                .describe(
                  'Command binding (e.g., "command:help", "command:compact"). Executes the slash command as if typed.',
                ),
              z.null().describe('Set to null to unbind a default shortcut'),
            ])
            .describe(
              'Action to trigger, command to invoke, or null to unbind',
            ),
        )
        .describe('Map of keystroke patterns to actions'),
    })
    .describe('A block of keybindings for a specific context'),
)

/**
 * Schema for the entire keybindings.json file.
 * Uses object wrapper format with optional $schema and $docs metadata.
 */
export const KeybindingsSchema = lazySchema(() =>
  z
    .object({
      $schema: z
        .string()
        .optional()
        .describe('JSON Schema URL for editor validation'),
      $docs: z.string().optional().describe('Documentation URL'),
      bindings: z
        .array(KeybindingBlockSchema())
        .describe('Array of keybinding blocks by context'),
    })
    .describe(
      'Claude Code keybindings configuration. Customize keyboard shortcuts by context.',
    ),
)

/**
 * TypeScript types derived from the schema.
 */
export type KeybindingsSchemaType = z.infer<
  ReturnType<typeof KeybindingsSchema>
>
