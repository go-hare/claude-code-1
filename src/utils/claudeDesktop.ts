import { readdir, readFile, stat } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { expandEnvVarsInString } from '../services/mcp/envExpansion.js'
import {
  type McpServerConfig,
  type McpStdioServerConfig,
  McpStdioServerConfigSchema,
} from '../services/mcp/types.js'
import { getErrnoCode } from './errors.js'
import { safeParseJSON } from './json.js'
import { logError } from './log.js'
import { getPlatform, SUPPORTED_PLATFORMS } from './platform.js'

const CLAUDE_DESKTOP_CONFIG_FILENAME = 'claude_desktop_config.json'

/**
 * Official 2.1.333 (#237) `k` in `chunk-jsmv1wzj.js`: Windows Store / MSIX
 * package family names for the packaged Claude Desktop for Windows.
 */
export const CLAUDE_DESKTOP_MSIX_PACKAGES = [
  'Claude_pzs8sxrjxfjjc',
  'AnthropicPBC.Claude_fnn82j28hfe8t',
] as const

/**
 * Official 2.1.333 (#332) `g` in `chunk-jsmv1wzj.js`: detects Windows-style
 * paths (`\`, `C:/`, `-flag:C:/`, `%/`) in command/args/env values when
 * importing from Claude Desktop on WSL.
 */
export const WINDOWS_PATH_VALUE_RE =
  /\\|(?<![A-Za-z0-9])[A-Za-z]:\/|(?<![\w-])-[\w-]+:\/|%\//

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/**
 * Official 2.1.333 (#237) `KOe` — convert a Windows path like
 * `C:\Users\Alice` to its WSL `/mnt/c/Users/Alice` path.
 */
export function windowsPathToWslPath(winPath: string): string | undefined {
  const normalized = winPath.trim().replace(/\\/g, '/')
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized)
  if (!match) return undefined
  const drive = match[1]!.toLowerCase()
  const rest = match[2]!.replace(/\/+$/, '')
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`
}

/**
 * Official 2.1.333 (#237) `m(r)` (`chunk-jsmv1wzj.js`): look up the active
 * `claude_desktop_config.json` inside a Windows user directory mounted under
 * WSL. Packaged MSIX Claude Desktop locations (`AppData/Local/Claude-Data/<pkg>`
 * and `AppData/Local/Packages/<pkg>/LocalCache/Roaming/Claude`) take priority
 * over the legacy `AppData/Roaming/Claude` path when the package is installed.
 */
export async function findWindowsClaudeDesktopConfigInUserDir(
  userDir: string,
  existsFn: (p: string) => Promise<boolean> = pathExists,
): Promise<string | null> {
  const appDataLocal = join(userDir, 'AppData', 'Local')
  const candidates: string[] = []
  for (const pkg of CLAUDE_DESKTOP_MSIX_PACKAGES) {
    const pkgDir = join(appDataLocal, 'Packages', pkg)
    if (await existsFn(pkgDir)) {
      candidates.push(
        join(
          appDataLocal,
          'Claude-Data',
          pkg.toLowerCase(),
          CLAUDE_DESKTOP_CONFIG_FILENAME,
        ),
        join(
          pkgDir,
          'LocalCache',
          'Roaming',
          'Claude',
          CLAUDE_DESKTOP_CONFIG_FILENAME,
        ),
      )
    }
  }
  candidates.push(
    join(
      userDir,
      'AppData',
      'Roaming',
      'Claude',
      CLAUDE_DESKTOP_CONFIG_FILENAME,
    ),
  )
  for (const candidate of candidates) {
    if (await existsFn(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * Official 2.1.333 (#332) `chunk-jsmv1wzj.js`: return `true` when any command,
 * arg, or env value in a stdio server config looks like a Windows path or
 * references an unset environment variable on WSL.
 */
export function serverHasWindowsPathOrUnsetVar(
  config: McpStdioServerConfig,
  expandFn: (val: string) => {
    expanded: string
    missingVars: string[]
  } = expandEnvVarsInString,
): boolean {
  const values = [
    config.command,
    ...(config.args ?? []),
    ...Object.values(config.env ?? {}),
  ]
  return values.some(raw => {
    const { expanded, missingVars } = expandFn(raw)
    return (
      missingVars.length > 0 ||
      WINDOWS_PATH_VALUE_RE.test(raw) ||
      WINDOWS_PATH_VALUE_RE.test(expanded)
    )
  })
}

/**
 * Official 2.1.333 (#332) `chunk-e68q6xrj.js`: exact warning/error text when
 * WSL desktop import skips servers with Windows paths or unset variables.
 */
export function formatWslLeftOutServersMessage(
  leftOut: readonly string[],
): string {
  return `Couldn't import ${leftOut.join(', ')}: A value looks like a Windows path or uses an unset variable. Use \`claude mcp add\` with a Linux program and paths like /mnt/c/Users/you.`
}

export type ReadClaudeDesktopMcpServersResult = {
  servers: Record<string, McpServerConfig>
  leftOut: string[]
  configPath?: string
}

export async function getClaudeDesktopConfigPath(): Promise<string> {
  const platform = getPlatform()

  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    throw new Error(
      `Unsupported platform: ${platform} - Claude Desktop integration only works on macOS and WSL.`,
    )
  }

  if (platform === 'macos') {
    return join(
      homedir(),
      'Library',
      'Application Support',
      'Claude',
      CLAUDE_DESKTOP_CONFIG_FILENAME,
    )
  }

  if (platform === 'linux') {
    const xdgConfigHome =
      process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
    return join(xdgConfigHome, 'Claude', CLAUDE_DESKTOP_CONFIG_FILENAME)
  }

  // First, try USERPROFILE environment variable if available
  const userProfileWsl = process.env.USERPROFILE
    ? windowsPathToWslPath(process.env.USERPROFILE)
    : undefined

  if (userProfileWsl && (await pathExists(userProfileWsl))) {
    const found = await findWindowsClaudeDesktopConfigInUserDir(userProfileWsl)
    if (found) {
      return found
    }
  } else {
    // Fallback: scan /mnt/c/Users
    try {
      const usersDir = '/mnt/c/Users'
      const userDirs = await readdir(usersDir, { withFileTypes: true })
      for (const user of userDirs) {
        if (
          user.name === 'Public' ||
          user.name === 'Default' ||
          user.name === 'Default User' ||
          user.name === 'All Users'
        ) {
          continue
        }
        const found = await findWindowsClaudeDesktopConfigInUserDir(
          join(usersDir, user.name),
        )
        if (found) {
          return found
        }
      }
    } catch (dirError) {
      logError(dirError)
    }
  }

  throw new Error(
    'Could not find Claude Desktop config file in Windows. Make sure Claude Desktop is installed on Windows.',
  )
}

export async function readClaudeDesktopMcpServers(options?: {
  platform?: string
  configPath?: string
}): Promise<ReadClaudeDesktopMcpServersResult> {
  const platform = options?.platform ?? getPlatform()
  if (
    !SUPPORTED_PLATFORMS.includes(
      platform as (typeof SUPPORTED_PLATFORMS)[number],
    )
  ) {
    throw new Error(
      'Unsupported platform - Claude Desktop integration only works on macOS and WSL.',
    )
  }
  try {
    const configPath =
      options?.configPath ?? (await getClaudeDesktopConfigPath())

    let configContent: string
    try {
      configContent = await readFile(configPath, { encoding: 'utf8' })
    } catch (e: unknown) {
      const code = getErrnoCode(e)
      if (code === 'ENOENT') {
        return { servers: {}, leftOut: [] }
      }
      throw e
    }

    const config = safeParseJSON(configContent)

    if (!config || typeof config !== 'object') {
      return { servers: {}, leftOut: [] }
    }

    const mcpServers = (config as Record<string, unknown>).mcpServers
    if (!mcpServers || typeof mcpServers !== 'object') {
      return { servers: {}, leftOut: [] }
    }

    const servers: Record<string, McpServerConfig> = {}
    const leftOut: string[] = []

    for (const [name, serverConfig] of Object.entries(
      mcpServers as Record<string, unknown>,
    )) {
      if (!serverConfig || typeof serverConfig !== 'object') {
        continue
      }

      const result = McpStdioServerConfigSchema().safeParse(serverConfig)

      if (!result.success) {
        continue
      }
      if (platform === 'wsl' && serverHasWindowsPathOrUnsetVar(result.data)) {
        leftOut.push(name)
      } else {
        servers[name] = result.data
      }
    }

    return { servers, leftOut, configPath }
  } catch (error) {
    logError(error)
    return { servers: {}, leftOut: [] }
  }
}

/**
 * Official 2.1.334 (#504) `function O(h)` (`chunk-e68q6xrj.js @37400`):
 * resolve a collision-free name when importing Claude Desktop MCP servers so
 * renaming a colliding server never collides with another server in the same
 * Claude Desktop config (e.g. existing `foo` + incoming `foo` & `foo_1`).
 */
export function resolveDesktopImportServerName(
  serverName: string,
  existingServers: Readonly<Record<string, unknown>>,
  incomingServers: Readonly<Record<string, unknown>>,
  allocatedNames?: ReadonlySet<string>,
): string {
  if (
    existingServers[serverName] === undefined &&
    !allocatedNames?.has(serverName)
  ) {
    return serverName
  }
  let counter = 1
  while (
    existingServers[`${serverName}_${counter}`] !== undefined ||
    incomingServers[`${serverName}_${counter}`] !== undefined ||
    allocatedNames?.has(`${serverName}_${counter}`)
  ) {
    counter++
  }
  return `${serverName}_${counter}`
}
