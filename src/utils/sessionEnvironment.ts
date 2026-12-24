import { mkdir, readdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import { getSessionId } from '../bootstrap/state.js'
import { logForDebugging } from './debug.js'
import { getClaudeConfigHomeDir } from './envUtils.js'
import { errorMessage, getErrnoCode } from './errors.js'
import { getPlatform } from './platform.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

class HostSessionEnvironmentState {
  // Cache states:
  // undefined = not yet loaded (need to check disk)
  // null = checked disk, no files exist (don't check again)
  // string = loaded and cached (use cached value)
  sessionEnvScript: string | null | undefined
  sessionEnvOwner: string | undefined
}

const hostSessionEnvSlot = new HostSlot<HostSessionEnvironmentState>(
  () => new HostSessionEnvironmentState(),
)

function getHostSessionEnvState(): HostSessionEnvironmentState {
  return hostSessionEnvSlot.of(getBootstrapSessionHost())
}

function getSessionEnvDirPathNoMkdir(sessionIdOverride?: string): string {
  return join(
    getClaudeConfigHomeDir(),
    'session-env',
    sessionIdOverride ?? getSessionId(),
  )
}

export async function getSessionEnvDirPath(
  sessionIdOverride?: string,
): Promise<string> {
  const sessionEnvDir = getSessionEnvDirPathNoMkdir(sessionIdOverride)
  await mkdir(sessionEnvDir, { recursive: true })
  return sessionEnvDir
}

export async function getHookEnvFilePath(
  hookEvent: 'Setup' | 'SessionStart' | 'CwdChanged' | 'FileChanged',
  hookIndex: number,
  envFileSessionId?: string,
): Promise<string> {
  const prefix = hookEvent.toLowerCase()
  return join(
    await getSessionEnvDirPath(envFileSessionId),
    `${prefix}-hook-${hookIndex}.sh`,
  )
}

/**
 * Official 2.1.354 (#70): best-effort variant of `getHookEnvFilePath` for
 * `SessionStart`, `Setup`, `CwdChanged`, and `FileChanged` hooks. When the
 * config directory is read-only (`EROFS` / `EACCES` / `EPERM`), log and return
 * `undefined` instead of throwing and skipping the hook.
 */
export async function tryGetHookEnvFilePath(
  hookEvent: 'Setup' | 'SessionStart' | 'CwdChanged' | 'FileChanged',
  hookIndex: number,
  envFileSessionId?: string,
): Promise<string | undefined> {
  try {
    return await getHookEnvFilePath(hookEvent, hookIndex, envFileSessionId)
  } catch (e: unknown) {
    logForDebugging(
      `Failed to prepare CLAUDE_ENV_FILE for ${hookEvent} hook (config folder may be read-only): ${errorMessage(e)}`,
    )
    return undefined
  }
}

export async function clearCwdEnvFiles(): Promise<void> {
  try {
    const dir = getSessionEnvDirPathNoMkdir()
    const files = await readdir(dir)
    await Promise.all(
      files
        .filter(
          f =>
            (f.startsWith('filechanged-hook-') ||
              f.startsWith('cwdchanged-hook-')) &&
            HOOK_ENV_REGEX.test(f),
        )
        .map(f => writeFile(join(dir, f), '')),
    )
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code !== 'ENOENT') {
      logForDebugging(`Failed to clear cwd env files: ${errorMessage(e)}`)
    }
  }
}

export function invalidateSessionEnvCache(): void {
  logForDebugging('Invalidating session environment cache')
  const state = getHostSessionEnvState()
  state.sessionEnvScript = undefined
  state.sessionEnvOwner = undefined
}

export async function getSessionEnvironmentScript(): Promise<string | null> {
  const state = getHostSessionEnvState()
  const owner = getSessionId()
  if (state.sessionEnvScript !== undefined && state.sessionEnvOwner === owner) {
    return state.sessionEnvScript
  }

  const scripts: string[] = []

  // Check for CLAUDE_ENV_FILE passed from parent process (e.g., HFI trajectory runner)
  // This allows venv/conda activation to persist across shell commands
  const envFile = process.env.CLAUDE_ENV_FILE
  if (envFile) {
    try {
      const envScript = (await readFile(envFile, 'utf8')).trim()
      if (envScript) {
        scripts.push(envScript)
        logForDebugging(
          `Session environment loaded from CLAUDE_ENV_FILE: ${envFile} (${envScript.length} chars)`,
        )
      }
    } catch (e: unknown) {
      const code = getErrnoCode(e)
      if (code !== 'ENOENT') {
        logForDebugging(`Failed to read CLAUDE_ENV_FILE: ${errorMessage(e)}`)
      }
    }
  }

  // Load hook environment files from session directory without mkdir so a
  // read-only config folder never throws when reading session environment.
  const sessionEnvDir = getSessionEnvDirPathNoMkdir(owner)
  try {
    const files = await readdir(sessionEnvDir)
    // We are sorting the hook env files by the order in which they are listed
    // in the settings.json file so that the resulting env is deterministic
    const hookFiles = files
      .filter(f => HOOK_ENV_REGEX.test(f))
      .sort(sortHookEnvFiles)

    for (const file of hookFiles) {
      const filePath = join(sessionEnvDir, file)
      try {
        const content = (await readFile(filePath, 'utf8')).trim()
        if (content) {
          scripts.push(content)
        }
      } catch (e: unknown) {
        const code = getErrnoCode(e)
        if (code !== 'ENOENT') {
          logForDebugging(
            `Failed to read hook file ${filePath}: ${errorMessage(e)}`,
          )
        }
      }
    }

    if (hookFiles.length > 0) {
      logForDebugging(
        `Session environment loaded from ${hookFiles.length} hook file(s)`,
      )
    }
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code !== 'ENOENT') {
      logForDebugging(
        `Failed to load session environment from hooks: ${errorMessage(e)}`,
      )
    }
  }

  if (scripts.length === 0) {
    logForDebugging('No session environment scripts found')
    state.sessionEnvScript = null
    state.sessionEnvOwner = owner
    return state.sessionEnvScript
  }

  state.sessionEnvScript = scripts.join('\n')
  state.sessionEnvOwner = owner
  logForDebugging(
    `Session environment script ready (${state.sessionEnvScript.length} chars total)`,
  )
  return state.sessionEnvScript
}

const PLAIN_ASSIGNMENT_RE =
  /^(?:\s*(?:#.*)?|(?:export +|declare -x +)?([A-Za-z_]\w*)=((?:[\w@%+=:,./-]|'[^'\0]*'|"(?:[^"\\$`\0]|\\[^\0])*")*))$/
const QUOTED_PART_RE = /'([^']*)'|"((?:[^"\\]|\\.)*)"/g
const PATH_SEP_RE = /[/\\]/

/**
 * #521 SEA E7i: Parse CLAUDE_ENV_FILE / hook env scripts as plain KEY=VAL
 * assignments so PowerShell commands can inherit them on Windows/POSIX.
 * Returns an empty Map if any non-comment line is not a plain assignment.
 */
export async function getSessionEnvironmentVariables(): Promise<
  Map<string, string>
> {
  const script = await getSessionEnvironmentScript()
  const vars = new Map<string, string>()
  for (const line of script?.split('\n') ?? []) {
    const match = PLAIN_ASSIGNMENT_RE.exec(line.trimEnd())
    if (match === null) {
      logForDebugging('Session environment is not all plain assignments')
      return new Map()
    }
    const [, name, rawVal] = match
    if (name === undefined || rawVal === undefined) continue
    const val = rawVal.replace(
      QUOTED_PART_RE,
      (_m, single: string | undefined, dbl: string | undefined) =>
        single ?? dbl?.replace(/\\([$`"\\])/g, '$1') ?? '',
    )
    if (getPlatform() === 'windows' && PATH_SEP_RE.test(val)) {
      vars.delete(name)
    } else {
      vars.set(name, val)
    }
  }
  return vars
}

const HOOK_ENV_PRIORITY: Record<string, number> = {
  setup: 0,
  sessionstart: 1,
  cwdchanged: 2,
  filechanged: 3,
}
const HOOK_ENV_REGEX =
  /^(setup|sessionstart|cwdchanged|filechanged)-hook-(\d+)\.sh$/

function sortHookEnvFiles(a: string, b: string): number {
  const aMatch = a.match(HOOK_ENV_REGEX)
  const bMatch = b.match(HOOK_ENV_REGEX)
  const aType = aMatch?.[1] || ''
  const bType = bMatch?.[1] || ''
  if (aType !== bType) {
    return (HOOK_ENV_PRIORITY[aType] ?? 99) - (HOOK_ENV_PRIORITY[bType] ?? 99)
  }
  const aIndex = parseInt(aMatch?.[2] || '0', 10)
  const bIndex = parseInt(bMatch?.[2] || '0', 10)
  return aIndex - bIndex
}
