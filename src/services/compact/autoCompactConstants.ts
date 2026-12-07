export const AUTOCOMPACT_THRASHING_PREFIX =
  'Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row.'

export const AUTOCOMPACT_THRASHING_MESSAGE = `${AUTOCOMPACT_THRASHING_PREFIX} A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh.`

/**
 * Official 2.1.335 (#70 `chunk-mr07s9dm.js@157000` `Sb`, `Tb = 3`):
 * Tailored thrashing error when instruction files (`CLAUDE.md`) dominate the window.
 */
export const AUTOCOMPACT_THRASHING_INSTRUCTIONS_ERROR = `${AUTOCOMPACT_THRASHING_PREFIX} Instruction files such as CLAUDE.md take up more of the context than anything else, and they are sent again after each compact. Shorten them, then send a new message. If it happens again, start a new session.`

export const THRASH_LARGEST_PART_DIVISOR = 3

/**
 * Official 2.1.336 (#135 `chunk-mr07s9dm.js@219398` `BRn`/`BE`/`T$r`/`zh`/`pc`):
 * User-visible warning line when automatic compaction gives up.
 */
export const AUTOCOMPACT_GAVE_UP_PREFIX = 'Could not compact'
export const AUTOCOMPACT_TRY_MANUAL_HINT = 'try /compact'
export const AUTOCOMPACT_MEDIA_TOO_LARGE_HINT =
  'attached media too large · /clear to start fresh'
