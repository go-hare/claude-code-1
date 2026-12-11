import type { Command } from '../../commands.js'

/**
 * Official 2.1.345 (#349): primary command renamed from `/release-notes` to
 * `/changelog` (shows what's new since your last update and supports search);
 * `/release-notes` remains registered as an alias.
 */
const releaseNotes: Command = {
  description: "View what's new in Claude Code (or search the changelog)",
  name: 'changelog',
  aliases: ['release-notes'],
  argumentHint: '[search query]',
  type: 'local',
  supportsNonInteractive: true,
  load: () => import('./release-notes.js'),
}

export default releaseNotes
