import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { constants as fsConstants } from 'fs'
import { lstat, mkdir, open } from 'fs/promises'
import { dirname, isAbsolute, join, normalize, sep as pathSep } from 'path'
import type { ToolUseContext } from '../Tool.js'
import type { Command } from '../types/command.js'
import type { EffortValue } from '../utils/effort.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { getBundledSkillsRoot } from '../utils/permissions/filesystem.js'
import type { HooksSettings } from '../utils/settings/types.js'

/**
 * Definition for a bundled skill that ships with the CLI.
 * These are registered programmatically at startup.
 */
export type BundledSkillDefinition = {
  name: string
  description: string
  aliases?: string[]
  whenToUse?: string
  argumentHint?: string
  /** Official menu/typeahead blurb (Fmr menuDescription). */
  menuDescription?: string
  allowedTools?: string[]
  getAllowedTools?: () => Promise<string[] | undefined>
  disallowedTools?: readonly string[]
  model?: string
  disableModelInvocation?: boolean
  userInvocable?: boolean
  isEnabled?: () => boolean
  requires?: { workspace?: boolean; ink?: boolean }
  background?: boolean
  getArgumentCompletions?: Command['getArgumentCompletions']
  /**
   * densable 2.1.218 `sdr` — first arg token → target command name
   * (`/design sync` → `design-sync`).
   */
  subcommands?: Record<string, string>
  /** densable `subcommandsBareOnly` — redirect only on a bare first token. */
  subcommandsBareOnly?: boolean
  /**
   * densable `survivesBundledKillSwitch` — still registered when
   * `disableBundledSkills` / `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` is on.
   */
  survivesBundledKillSwitch?: boolean
  hooks?: HooksSettings
  context?: 'inline' | 'fork'
  /**
   * densable `k_n` — dynamic fork vs inline. Copied onto the prompt command.
   */
  getContext?(args: string, context: ToolUseContext): 'inline' | 'fork'
  getEffort?(args: string, context: ToolUseContext): EffortValue | undefined
  getDefaultEffort?(
    args: string,
    context: ToolUseContext,
  ): { value?: EffortValue; notice?: string } | undefined
  agent?: string
  /** Shown while the skill prompt is running (default "running"). */
  progressMessage?: string
  /**
   * Additional reference files to extract to disk on first invocation.
   * Keys are relative paths (forward slashes, no `..`), values are content.
   * A function is resolved lazily on first invoke (gold Kwd).
   * When set, the skill prompt is prefixed with a "Base directory for this
   * skill: <dir>" line so the model can Read/Grep them on demand —
   * same contract as disk-based skills. The resolved dir (or null on
   * extract failure) is passed as the third argument to getPromptForCommand.
   */
  files?:
    | Record<string, string>
    | ((context: ToolUseContext) => Promise<Record<string, string>>)
  getPromptForCommand: (
    args: string,
    context: ToolUseContext,
    extractedDir?: string | null,
  ) => Promise<ContentBlockParam[]>
}

// Internal registry for bundled skills
const bundledSkills: Command[] = []
/** densable `bundledSkillKillSwitchSurvivors` — gold Foe(). */
const bundledSkillKillSwitchSurvivors = new WeakSet<Command>()

import { AbortError } from '../utils/errors.js'

/**
 * Official 2.1.336 #180 (`chunk-661zkt2s.js@29866`): race an async skill
 * loading/extraction promise against an AbortSignal so Stop ends the turn
 * immediately while built-in skills are still loading or extracting files.
 */
export function raceSkillWorkWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(new AbortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new AbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * Gold Kwd / wireSkillFilesExtraction — wraps `getPromptForCommand` so bundled
 * `files` extract once on first invocation and prepend the base-dir header.
 */
export function wireSkillFilesExtraction(definition: BundledSkillDefinition): {
  skillRoot: string | undefined
  getPromptForCommand: BundledSkillDefinition['getPromptForCommand']
} {
  const { files } = definition
  let skillRoot: string | undefined
  let getPromptForCommand = definition.getPromptForCommand

  // Gold Kwd: wrap when files is a function, or a non-empty object.
  const filesIsFn = typeof files === 'function'
  if (files && (filesIsFn || Object.keys(files).length > 0)) {
    skillRoot = getBundledSkillExtractDir(definition.name)
    // Closure-local memoization: extract once per process.
    // Memoize the promise (not the result) so concurrent callers await
    // the same extraction instead of racing into separate writes.
    let cachedResolvedFiles: Record<string, string> | undefined
    let extractionPromise: Promise<string | null> | undefined
    const inner = definition.getPromptForCommand
    getPromptForCommand = async (args, ctx) => {
      if (ctx?.options?.isSkillPreload === true) {
        return inner(args, ctx, undefined)
      }
      const signal = ctx?.abortController?.signal
      if (signal?.aborted) {
        throw new AbortError()
      }
      const inflight = (extractionPromise ??= (async () => {
        const resolved =
          cachedResolvedFiles ?? (filesIsFn ? await files(ctx) : files)
        if (Object.keys(resolved).length > 0) {
          cachedResolvedFiles = resolved
        }
        return extractBundledSkillFiles(definition.name, resolved)
      })())
      let extractedDir: string | null
      try {
        extractedDir = await raceSkillWorkWithAbort(inflight, signal)
      } catch (e) {
        // Gold Kwd: reset memo so a later invoke can retry (keep in-flight on caller abort).
        if (!(e instanceof AbortError) && extractionPromise === inflight) {
          extractionPromise = undefined
          cachedResolvedFiles = undefined
        }
        throw e
      }
      if (signal?.aborted) {
        throw new AbortError()
      }
      const blocks = await raceSkillWorkWithAbort(
        inner(args, ctx, extractedDir),
        signal,
      )
      if (extractedDir === null) {
        // Gold Kwd retries extract next invoke (clears the promise).
        if (extractionPromise === inflight) extractionPromise = undefined
        return blocks
      }
      return prependBaseDir(blocks, extractedDir)
    }
  }

  return { skillRoot, getPromptForCommand }
}

/**
 * Register a bundled skill that will be available to the model.
 * Call this at module initialization or in an init function.
 *
 * Bundled skills are compiled into the CLI binary and available to all users.
 * They follow the same pattern as registerPostSamplingHook() for internal features.
 */
export function registerBundledSkill(definition: BundledSkillDefinition): void {
  const { skillRoot, getPromptForCommand } =
    wireSkillFilesExtraction(definition)

  const command: Command = {
    type: 'prompt',
    name: definition.name,
    description: definition.description,
    aliases: definition.aliases,
    hasUserSpecifiedDescription: true,
    allowedTools: definition.allowedTools ?? [],
    ...(definition.getAllowedTools !== undefined
      ? { getAllowedTools: definition.getAllowedTools }
      : {}),
    ...(definition.disallowedTools !== undefined
      ? { disallowedTools: [...definition.disallowedTools] }
      : {}),
    argumentHint: definition.argumentHint,
    menuDescription: definition.menuDescription,
    whenToUse: definition.whenToUse,
    model: definition.model,
    disableModelInvocation: definition.disableModelInvocation ?? false,
    userInvocable: definition.userInvocable ?? true,
    contentLength: 0, // Not applicable for bundled skills
    source: 'bundled',
    loadedFrom: 'bundled',
    hooks: definition.hooks,
    skillRoot,
    context: definition.context,
    ...(definition.background !== undefined
      ? { background: definition.background }
      : {}),
    ...(definition.requires !== undefined
      ? { requires: definition.requires }
      : {}),
    ...(definition.getArgumentCompletions !== undefined
      ? { getArgumentCompletions: definition.getArgumentCompletions }
      : {}),
    ...(definition.getContext !== undefined
      ? { getContext: definition.getContext }
      : {}),
    ...(definition.getEffort !== undefined
      ? { getEffort: definition.getEffort }
      : {}),
    ...(definition.getDefaultEffort !== undefined
      ? { getDefaultEffort: definition.getDefaultEffort }
      : {}),
    agent: definition.agent,
    isEnabled: definition.isEnabled,
    subcommands: definition.subcommands,
    subcommandsBareOnly: definition.subcommandsBareOnly,
    isHidden: !(definition.userInvocable ?? true),
    progressMessage: definition.progressMessage ?? 'running',
    getPromptForCommand,
  }
  bundledSkills.push(command)
  if (definition.survivesBundledKillSwitch) {
    bundledSkillKillSwitchSurvivors.add(command)
  }
}

/**
 * Get all registered bundled skills.
 * Returns a copy to prevent external mutation.
 */
export function getBundledSkills(): Command[] {
  if (isBundledSkillKillSwitchOn()) {
    return bundledSkills.filter(s => bundledSkillKillSwitchSurvivors.has(s))
  }
  return [...bundledSkills]
}

/** densable `Y2` — DISABLE_BUNDLED_SKILLS env or settings.disableBundledSkills. */
export function isBundledSkillKillSwitchOn(): boolean {
  let settingsDisable = false
  try {
    const { getInitialSettings } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/settings/settings.js') as typeof import('../utils/settings/settings.js')
    settingsDisable = getInitialSettings().disableBundledSkills === true
  } catch {
    // Settings optional at skill query.
  }
  try {
    const { isBundledSkillsDisabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
    return isBundledSkillsDisabled({
      settingsDisableBundledSkills: settingsDisable,
    })
  } catch {
    return (
      isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS) ||
      settingsDisable
    )
  }
}

/**
 * Clear bundled skills registry (for testing).
 */
export function clearBundledSkills(): void {
  bundledSkills.length = 0
}

/**
 * Deterministic extraction directory for a bundled skill's reference files.
 */
export function getBundledSkillExtractDir(skillName: string): string {
  return join(getBundledSkillsRoot(), skillName)
}

/**
 * Extract a bundled skill's reference files to disk so the model can
 * Read/Grep them on demand. Called lazily on first skill invocation.
 *
 * Returns the directory written to, or null if write failed (skill
 * continues to work, just without the base-directory prefix).
 */
async function extractBundledSkillFiles(
  skillName: string,
  files: Record<string, string>,
): Promise<string | null> {
  if (Object.keys(files).length === 0) return null
  const dir = getBundledSkillExtractDir(skillName)
  try {
    await writeSkillFiles(dir, files)
    return dir
  } catch (e) {
    logForDebugging(
      `Failed to extract bundled skill '${skillName}' to ${dir}: ${e instanceof Error ? e.message : String(e)}`,
    )
    return null
  }
}

async function writeSkillFiles(
  dir: string,
  files: Record<string, string>,
): Promise<void> {
  // Group by parent dir so we mkdir each subtree once, then write.
  const byParent = new Map<string, [string, string][]>()
  for (const [relPath, content] of Object.entries(files)) {
    const target = resolveSkillFilePath(dir, relPath)
    const parent = dirname(target)
    const entry: [string, string] = [target, content]
    const group = byParent.get(parent)
    if (group) group.push(entry)
    else byParent.set(parent, [entry])
  }
  await Promise.all(
    [...byParent].map(async ([parent, entries]) => {
      await mkdir(parent, { recursive: true, mode: 0o700 })
      await Promise.all(entries.map(([p, c]) => safeWriteFile(p, c)))
    }),
  )
}

// The per-process nonce in getBundledSkillsRoot() is the primary defense
// against pre-created symlinks/dirs. Explicit 0o700/0o600 modes keep the
// nonce subtree owner-only even on umask=0, so an attacker who learns the
// nonce via inotify on the predictable parent still can't write into it.
// O_NOFOLLOW|O_EXCL is belt-and-suspenders (O_NOFOLLOW only protects the
// final component); we deliberately do NOT unlink+retry on EEXIST — unlink()
// follows intermediate symlinks too. On EEXIST, gold Q7n `verify-content`
// opens O_RDONLY|O_NOFOLLOW|O_NONBLOCK, checks stat().isFile(), and accepts
// an identical regular file so partial-extract retries and second definitions
// sharing the per-process nonce dir don't permanently wedge.
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0
// On Windows, use string flags — numeric O_EXCL can produce EINVAL through libuv.
const SAFE_WRITE_FLAGS =
  process.platform === 'win32'
    ? 'wx'
    : fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      O_NOFOLLOW
const SAFE_READ_FLAGS =
  process.platform === 'win32'
    ? 'r'
    : fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK

async function safeWriteFile(p: string, content: string): Promise<void> {
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(p, SAFE_WRITE_FLAGS, 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
      await verifyExistingRegularFileContent(p, content, err)
      return
    }
    throw err
  }
  try {
    await fh.writeFile(content, 'utf8')
  } finally {
    await fh.close()
  }
}

async function verifyExistingRegularFileContent(
  p: string,
  expected: string,
  originalError: unknown,
): Promise<void> {
  if (process.platform === 'win32') {
    const lst = await lstat(p).catch(() => null)
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      throw originalError
    }
  }
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(p, SAFE_READ_FLAGS)
  } catch {
    throw originalError
  }
  let existing: string
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      throw originalError
    }
    existing = await fh.readFile({ encoding: 'utf8' })
  } catch {
    throw originalError
  } finally {
    await fh.close()
  }
  if (existing !== expected) {
    throw originalError
  }
}

/** Normalize and validate a skill-relative path; throws on traversal. */
function resolveSkillFilePath(baseDir: string, relPath: string): string {
  const normalized = normalize(relPath)
  if (
    isAbsolute(normalized) ||
    normalized.split(pathSep).includes('..') ||
    normalized.split('/').includes('..')
  ) {
    throw new Error(`bundled skill file path escapes skill dir: ${relPath}`)
  }
  return join(baseDir, normalized)
}

function prependBaseDir(
  blocks: ContentBlockParam[],
  baseDir: string,
): ContentBlockParam[] {
  const prefix = `Base directory for this skill: ${baseDir}\n\n`
  if (blocks.length > 0 && blocks[0]!.type === 'text') {
    return [
      { type: 'text', text: prefix + blocks[0]!.text },
      ...blocks.slice(1),
    ]
  }
  return [{ type: 'text', text: prefix }, ...blocks]
}
