import { jsonStringify } from '../slowOperations.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { logError } from '../log.js'
import { logAntError } from '../debug.js'
import type { Message, AttachmentMessage } from 'src/types/message.js'
import { isHumanTurn } from '../messagePredicates.js'
import { uniq } from '../array.js'
import { randomUUID } from 'crypto'
import type { ToolPermissionContext } from '../../Tool.js'
import { getRuleByContentsForToolName } from '../permissions/permissions.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { join } from 'path'
import { getFsImplementation, walkPermissionPaths } from '../fsOperations.js'
import {
  pathInAllowedWorkingPath,
  matchingRuleForInput,
} from '../permissions/filesystem.js'
import type { Attachment } from './types.js'

/**
 * Official 2.1.323 BN (#2194): mask picked file references (`@[...](claude-ref:...)`
 * / Google Docs links and spans between two picked files or after a picked file
 * and a link) so direct callers outside `processUserInput` do not trigger
 * `@file` / `/skill` / `ultrathink` / `workflow` extractions on picked text.
 */
export function maskPickedRefs(text: string): string {
  if (!text.includes('@[')) return text
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { maskPickedFileReferences } =
      require('../processUserInput/processUserInput.js') as typeof import('../processUserInput/processUserInput.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    return maskPickedFileReferences(text)
  } catch {
    return text
  }
}

export async function maybe<A>(
  label: string,
  f: () => Promise<A[]>,
): Promise<A[]> {
  const startTime = Date.now()
  try {
    const result = await f()
    const duration = Date.now() - startTime
    // Log only 5% of events to reduce volume
    if (Math.random() < 0.05) {
      // jsonStringify(undefined) returns undefined, so .length would throw
      const attachmentSizeBytes = result
        .filter(a => a !== undefined && a !== null)
        .reduce((total, attachment) => {
          return total + jsonStringify(attachment).length
        }, 0)
      logEvent('tengu_attachment_compute_duration', {
        label,
        duration_ms: duration,
        attachment_size_bytes: attachmentSizeBytes,
        attachment_count: result.length,
      } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    }
    return result
  } catch (e) {
    const duration = Date.now() - startTime
    // Log only 5% of events to reduce volume
    if (Math.random() < 0.05) {
      logEvent('tengu_attachment_compute_duration', {
        label,
        duration_ms: duration,
        error: true,
      } as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
    }
    logError(e)
    // For Ant users, log the full error to help with debugging
    logAntError(`Attachment error in ${label}`, e)

    return []
  }
}

type ToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  is_error?: boolean
}

function isToolResultBlock(b: unknown): b is ToolResultBlock {
  return (
    typeof b === 'object' &&
    b !== null &&
    (b as ToolResultBlock).type === 'tool_result' &&
    typeof (b as ToolResultBlock).tool_use_id === 'string'
  )
}

/**
 * Check whether a user message's content contains tool_result blocks.
 * This is more reliable than checking `toolUseResult === undefined` because
 * sub-agent tool result messages explicitly set `toolUseResult` to `undefined`
 * when `preserveToolUseResults` is false (the default for Explore agents).
 */
export function hasToolResultContent(content: unknown): boolean {
  return Array.isArray(content) && content.some(isToolResultBlock)
}

/**
 * Tools that succeeded (and never errored) since the previous real turn
 * boundary.  The memory selector uses this to suppress docs about tools
 * that are working — surfacing reference material for a tool the model
 * is already calling successfully is noise.
 *
 * Any error → tool excluded (model is struggling, docs stay available).
 * No result yet → also excluded (outcome unknown).
 *
 * tool_use lives in assistant content; tool_result in user content
 * (toolUseResult set, isMeta undefined).  Both are within the scan window.
 * Backward scan sees results before uses so we collect both by id and
 * resolve after.
 */
export function collectRecentSuccessfulTools(
  messages: ReadonlyArray<Message>,
  lastUserMessage: Message,
): readonly string[] {
  const useIdToName = new Map<string, string>()
  const resultByUseId = new Map<string, boolean>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (isHumanTurn(m) && m !== lastUserMessage) break
    if (m.type === 'assistant' && typeof m.message!.content !== 'string') {
      for (const block of m.message!.content as Array<{
        type: string
        id: string
        name: string
      }>) {
        if (block.type === 'tool_use') useIdToName.set(block.id, block.name)
      }
    } else if (
      m.type === 'user' &&
      'message' in m &&
      Array.isArray(m.message!.content)
    ) {
      for (const block of m.message!.content as Array<{ type: string }>) {
        if (isToolResultBlock(block)) {
          resultByUseId.set(block.tool_use_id, block.is_error === true)
        }
      }
    }
  }
  const failed = new Set<string>()
  const succeeded = new Set<string>()
  for (const [id, name] of useIdToName) {
    const errored = resultByUseId.get(id)
    if (errored === undefined) continue
    if (errored) {
      failed.add(name)
    } else {
      succeeded.add(name)
    }
  }
  return [...succeeded].filter(t => !failed.has(t))
}

// getSkillDiscoveryAttachment moved to skillSearch/prefetch.ts as
// getTurnZeroSkillDiscovery — keeps the 'skill_discovery' string literal inside
// a feature-gated module so it doesn't leak into external builds.

const CJK_BOUNDARY_CHARS = '\u3002\u3001\uFF1F\uFF01'

function isAsciiWordChar(str: string, index: number): boolean {
  const code = str.charCodeAt(index)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    code === 95 ||
    (code >= 97 && code <= 122)
  )
}

/**
 * Official 2.1.332 #17 (`M7o`): linear-time `@`-mention scanner replacing the
 * backtracking `/(^|[\s。、？！])@([^\s]+)\b/g` regex, which froze on prompts
 * containing `@` followed by a huge unbroken token (e.g. minified CSS with
 * embedded base64 fonts).
 */
function extractUnquotedAtMentions(
  masked: string,
  requireColon: boolean,
): string[] {
  const results: string[] = []
  const nonWs = /[^\s]+/y
  for (let i = masked.indexOf('@'); i !== -1; i = masked.indexOf('@', i + 1)) {
    const prev = masked.charAt(i - 1)
    if (prev.trim() !== '' && !CJK_BOUNDARY_CHARS.includes(prev)) continue
    nonWs.lastIndex = i
    const match = nonWs.exec(masked)
    if (!match) continue
    const token = match[0]
    i += token.length
    const colonIndex = requireColon ? token.indexOf(':', 2) : 0
    if (colonIndex === -1) continue
    let end = token.length
    while (
      end >= colonIndex + 2 &&
      isAsciiWordChar(token, end - 1) === isAsciiWordChar(token, end)
    ) {
      end--
    }
    if (end >= colonIndex + 2) {
      results.push(token.slice(1, end))
    }
  }
  return results
}

function extractQuotedAtMentions(masked: string): string[] {
  const quotedAtMentionRegex = /(?:^|[\s。、？！])@"([^"]+)"/g
  const matches: string[] = []
  let match: RegExpExecArray | null
  while ((match = quotedAtMentionRegex.exec(masked)) !== null) {
    if (match[1] && !match[1].endsWith(' (agent)')) {
      matches.push(match[1])
    }
  }
  return matches
}

export function extractAtMentionedFiles(content: string): string[] {
  const masked = maskPickedRefs(content)
  // Extract filenames mentioned with @ symbol, including line range syntax: @file.txt#L10-20
  // Also supports quoted paths for files with spaces: @"my/file with spaces.txt"
  const quotedMatches = extractQuotedAtMentions(masked)
  const regularMatches = extractUnquotedAtMentions(masked, false).filter(
    filename => !filename.startsWith('"'),
  )
  return uniq([...quotedMatches, ...regularMatches])
}

export function extractMcpResourceMentions(content: string): string[] {
  const masked = maskPickedRefs(content)
  // Extract MCP resources mentioned with @ symbol in format @server:uri
  const quotedResources = extractQuotedAtMentions(masked).filter(
    m => /\s/.test(m) && m.slice(1, -1).includes(':'),
  )
  return uniq([...quotedResources, ...extractUnquotedAtMentions(masked, true)])
}

export function extractAgentMentions(content: string): string[] {
  const masked = maskPickedRefs(content)
  // Extract agent mentions in two formats:
  // 1. @agent-<agent-type> (legacy/manual typing)
  //    Example: "@agent-code-elegance-refiner" → "agent-code-elegance-refiner"
  // 2. @"<agent-type> (agent)" (from autocomplete selection)
  //    Example: '@"code-reviewer (agent)"' → "code-reviewer"
  // Supports colons, dots, and at-signs for plugin-scoped agents like "@agent-asana:project-status-updater"
  const results: string[] = []

  // Match quoted format: @"<type> (agent)"
  const quotedAgentRegex = /(^|[\s。、？！])@"([\w:.@-]+) \(agent\)"/g
  let match
  while ((match = quotedAgentRegex.exec(masked)) !== null) {
    if (match[2]) {
      results.push(match[2])
    }
  }

  // Match unquoted format: @agent-<type>
  // Official 2.1.339 (#29): strip trailing sentence period(s) (e.g. `@agent-foo.`)
  // so end-of-sentence agent mentions still resolve.
  const unquotedAgentRegex = /(^|[\s。、？！])@(agent-[\w:.@-]+)/g
  const unquotedMatches = masked.match(unquotedAgentRegex) || []
  for (const m of unquotedMatches) {
    const cleaned = m.slice(m.indexOf('@') + 1).replace(/\.+$/, '')
    if (cleaned && cleaned !== 'agent-') {
      results.push(cleaned)
    }
  }

  return uniq(results)
}

/**
 * Official 2.1.334 (#453) `I7o`: resolve an extracted `@`-mention against
 * registered agents without corrupting agent names that contain `"agent-"`
 * (e.g. `my-agent-helper` or `agent-reviewer`).
 *
 * Strips only a leading `agent-` prefix first; if no agent matches that
 * stripped name, falls back to matching the full unstripped mention name.
 */
export function resolveAgentByMention<T extends { agentType: string }>(
  agents: readonly T[],
  mention: string,
): T | undefined {
  const stripped = mention.replace(/^agent-/, '')
  return (
    agents.find(a => a.agentType === stripped) ??
    agents.find(a => a.agentType === mention)
  )
}

interface AtMentionedFileLines {
  filename: string
  lineStart?: number
  lineEnd?: number
}

export function parseAtMentionedFileLines(
  mention: string,
): AtMentionedFileLines {
  // Parse mentions like "file.txt#L10-20", "file.txt#heading", or just "file.txt"
  // Supports line ranges (#L10, #L10-20) and strips non-line-range fragments (#heading)
  const match = mention.match(/^([^#]+)(?:#L(\d+)(?:-(\d+))?)?(?:#[^#]*)?$/)

  if (!match) {
    return { filename: mention }
  }

  const [, filename, lineStartStr, lineEndStr] = match
  const lineStart = lineStartStr ? parseInt(lineStartStr, 10) : undefined
  const lineEnd = lineEndStr ? parseInt(lineEndStr, 10) : lineStart

  return { filename: filename ?? mention, lineStart, lineEnd }
}

export function createAttachmentMessage(
  attachment: Attachment,
): AttachmentMessage<Attachment> {
  return {
    attachment,
    type: 'attachment',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
  } as unknown as AttachmentMessage<Attachment>
}

function hasReadDenyRules(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return (
    getRuleByContentsForToolName(
      toolPermissionContext,
      FILE_READ_TOOL_NAME,
      'deny',
    ).size > 0
  )
}

/**
 * SEA `KMr` + `f_n` (#53): filter `@`-mention directory listing entries
 * against Read deny rules (and symlink landings for non-file/non-dir entries),
 * scanning at most 10,000 entries and returning at most 1,000 names.
 */
export function filterAtMentionDirEntries(
  entries: ReadonlyArray<{
    name: string
    isFile: () => boolean
    isDirectory: () => boolean
  }>,
  dirPath: string,
  toolPermissionContext: ToolPermissionContext,
): string[] {
  const MAX_DIR_SCAN = 10_000
  const MAX_DIR_ENTRIES = 1000
  const names: string[] = []
  const limit = Math.min(entries.length, MAX_DIR_SCAN)
  let scanned = 0
  while (scanned < limit && names.length < MAX_DIR_ENTRIES) {
    const entry = entries[scanned]!
    scanned++
    const entryPath = join(dirPath, entry.name)
    if (isFileReadDenied(entryPath, toolPermissionContext)) {
      continue
    }
    if (!entry.isFile() && !entry.isDirectory()) {
      const walked = walkPermissionPaths(entryPath)
      if (
        walked.unresolved ||
        walked.paths.some(
          p =>
            isFileReadDenied(p, toolPermissionContext) ||
            (toolPermissionContext.restricted &&
              !pathInAllowedWorkingPath(p, toolPermissionContext)),
        ) ||
        isSymlinkOutsideProjectWithoutReadAllow(
          entryPath,
          walked.paths,
          toolPermissionContext,
        )
      ) {
        continue
      }
    }
    names.push(entry.name)
  }
  if (scanned < entries.length) {
    names.push(`\u2026 and ${entries.length - scanned} more entries`)
  }
  return names
}

export function isFileReadDenied(
  filePath: string,
  toolPermissionContext: ToolPermissionContext,
): boolean {
  // densable IG raw spelling, then gold vge/wge: when any Read deny exists,
  // walk symlink landings (bge) so IDE/open/@/changed-file attachments
  // cannot leak a denied target through a link.
  if (
    matchingRuleForInput(filePath, toolPermissionContext, 'read', 'deny') !==
    null
  ) {
    return true
  }
  if (
    toolPermissionContext.restricted &&
    !pathInAllowedWorkingPath(filePath, toolPermissionContext)
  ) {
    return true
  }
  if (!hasReadDenyRules(toolPermissionContext)) {
    return false
  }
  // densable vge: a failed symlink walk (bge → undefined) drops the
  // attachment. An unresolved hop must not fall open to the raw spelling.
  const walked = walkPermissionPaths(filePath)
  if (walked.unresolved) return true
  return walked.paths.some(
    pathToCheck =>
      matchingRuleForInput(
        pathToCheck,
        toolPermissionContext,
        'read',
        'deny',
      ) !== null,
  )
}

/**
 * Official 2.1.354 (#134): `@`-mentions leave out symlinks that lead outside
 * the project (allowed working directories) unless a `Read` allow rule covers
 * the resolved target file.
 */
export function isSymlinkOutsideProjectWithoutReadAllow(
  absolutePath: string,
  walkedPaths: readonly string[],
  toolPermissionContext: ToolPermissionContext,
): boolean {
  const outsideLandings = walkedPaths.filter(
    p =>
      p !== absolutePath &&
      !pathInAllowedWorkingPath(p, toolPermissionContext, [p]),
  )
  if (outsideLandings.length === 0) {
    return false
  }
  const spellingInside = pathInAllowedWorkingPath(
    absolutePath,
    toolPermissionContext,
    [absolutePath],
  )
  const fs = getFsImplementation()
  let leafIsSymlink = false
  if (!spellingInside) {
    try {
      leafIsSymlink = fs.lstatSync(absolutePath).isSymbolicLink()
    } catch {
      leafIsSymlink = false
    }
  }
  if (!spellingInside && !leafIsSymlink) {
    return false
  }
  // Check the final resolved landing (plus any outside spelling that resolves
  // to the exact same realpath, e.g. `/var/...` vs `/private/var/...` on macOS)
  // so an intermediate hop cannot authorize a different final target while
  // either canonical or symlink-ancestor spellings of the target work in rules.
  const finalLanding = walkedPaths[walkedPaths.length - 1]
  if (
    finalLanding === undefined ||
    pathInAllowedWorkingPath(finalLanding, toolPermissionContext, [
      finalLanding,
    ])
  ) {
    return false
  }
  let realFinal: string
  try {
    realFinal = fs.realpathSync(finalLanding)
  } catch {
    realFinal = finalLanding
  }
  const finalSpellings = new Set<string>([finalLanding, realFinal])
  for (const candidate of outsideLandings) {
    try {
      if (fs.realpathSync(candidate) === realFinal) {
        finalSpellings.add(candidate)
      }
    } catch {
      // Ignore unresolvable intermediate spellings
    }
  }
  for (const spelling of finalSpellings) {
    if (
      matchingRuleForInput(spelling, toolPermissionContext, 'read', 'allow') !==
      null
    ) {
      return false
    }
  }
  return true
}
