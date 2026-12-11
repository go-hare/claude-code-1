// Parse plugin subcommand arguments into structured commands
export type ParsedCommand =
  | { type: 'menu' }
  | { type: 'help' }
  | { type: 'list'; filter?: 'enabled' | 'disabled' }
  | { type: 'install'; marketplace?: string; plugin?: string }
  | { type: 'install-from-source'; plugin: string; marketplaceSource: string }
  | { type: 'usage-error'; message: string }
  | { type: 'manage' }
  | { type: 'stats' }
  | { type: 'directory'; query?: string }
  | { type: 'uninstall'; plugin?: string }
  | { type: 'enable'; plugin?: string }
  | { type: 'disable'; plugin?: string }
  | { type: 'configure'; plugin?: string }
  | { type: 'validate'; path?: string }
  | { type: 'eval'; path?: string }
  | {
      type: 'tag'
      path?: string
      push: boolean
      dryRun: boolean
      force: boolean
      unknownFlag?: string
    }
  | {
      type: 'marketplace'
      action?: 'add' | 'remove' | 'update' | 'list'
      target?: string
    }

const INSTALL_MARKETPLACE_USAGE =
  'Usage: /plugin install <plugin> --marketplace <source>'

/**
 * #309 (2.1.336, gold `xjo` in chunk-3sd4rhqe.js): direct git address regex
 * (`git@host:owner/repo`, `https://host/path`, `owner/repo[#ref|@ref]`).
 * Must be checked BEFORE splitting on `@` so `git@github.com:owner/repo` and
 * `owner/repo@v1` are never misparsed as `<plugin>@<marketplace>`.
 */
export const DIRECT_GIT_INSTALL_ADDRESS_REGEX =
  /^(?=[!->@-~]+$)(?!-)(?:[\w.-]+@[^:/@]+:.+|https:\/\/[^/@]+\/.*|[A-Za-z\d](?:[A-Za-z\d-]*[A-Za-z\d])?\/[\w.-]+(?:[#@].+)?)$/

export const DIRECT_PLUGIN_INSTALL_COMMAND_REGEX =
  /^(?:install|i)\s+(?=[!->@-~]+$)(?!-)(?:(?<address>[\w.-]+@[^:/@]+:.+|https:\/\/[^/@]+\/.*|[A-Za-z\d](?:[A-Za-z\d-]*[A-Za-z\d])?\/[\w.-]+(?:[#@].+)?)|(?<pluginId>[A-Za-z\d][\w.-]*@[A-Za-z\d][\w.-]*))$/

export function isDirectGitInstallAddress(target: string): boolean {
  return DIRECT_GIT_INSTALL_ADDRESS_REGEX.test(target)
}

export function parseDirectGitInstallCommand(
  args: string,
):
  | { kind: 'address'; address: string }
  | { kind: 'pluginId'; pluginId: string }
  | null {
  const match = DIRECT_PLUGIN_INSTALL_COMMAND_REGEX.exec(args.trim())
  if (!match?.groups) return null
  if (match.groups.address) {
    return { kind: 'address', address: match.groups.address }
  }
  if (match.groups.pluginId) {
    return { kind: 'pluginId', pluginId: match.groups.pluginId }
  }
  return null
}

/** densable `o` — slash `/plugin install --marketplace`. */
function parseInstallMarketplaceFlag(
  tokens: string[],
): ParsedCommand | undefined {
  const index = tokens.findIndex(
    token => token === '--marketplace' || token.startsWith('--marketplace='),
  )
  if (index === -1) return undefined
  const flag = tokens[index]
  const inline = flag !== '--marketplace'
  const source = inline ? flag.slice(14) : tokens[index + 1]
  if (!source || source.startsWith('-')) {
    return {
      type: 'usage-error',
      message: `--marketplace needs a marketplace source (owner/repo or a URL). ${INSTALL_MARKETPLACE_USAGE}`,
    }
  }
  const rest = tokens.filter(
    (_token, i) => i !== index && (inline || i !== index + 1),
  )
  const plugin = rest[0]
  if (rest.length !== 1 || !plugin || plugin.startsWith('-')) {
    return {
      type: 'usage-error',
      message: `--marketplace needs exactly one plugin name. ${INSTALL_MARKETPLACE_USAGE}`,
    }
  }
  if (plugin.lastIndexOf('@') > 0) {
    return {
      type: 'usage-error',
      message: `Name the marketplace once: <plugin>@<marketplace>, or ${INSTALL_MARKETPLACE_USAGE.slice(7)}`,
    }
  }
  return { type: 'install-from-source', plugin, marketplaceSource: source }
}

export function formatInstallFromMarketplaceSource(options: {
  plugin: string
  marketplaceSource: string
}): string {
  return `/plugin install ${options.plugin} --marketplace ${options.marketplaceSource}`
}

export function parsePluginArgs(args?: string): ParsedCommand {
  if (!args) {
    return { type: 'menu' }
  }

  const parts = args.trim().split(/\s+/)
  const command = parts[0]?.toLowerCase()

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      return { type: 'help' }

    case 'list':
    case 'ls': {
      const flag = parts
        .slice(1)
        .find(token => token === '--enabled' || token === '--disabled')
      if (flag) {
        return {
          type: 'list',
          filter: flag === '--enabled' ? 'enabled' : 'disabled',
        }
      }
      return { type: 'list' }
    }

    case 'install':
    case 'i': {
      const fromMarketplace = parseInstallMarketplaceFlag(parts.slice(1))
      if (fromMarketplace) return fromMarketplace
      const target = parts[1]
      if (!target) {
        return { type: 'install' }
      }

      // #309 (2.1.336): Match direct git addresses (`git@host:path`, `https://...`,
      // `owner/repo[@ref|#ref]`) BEFORE `lastIndexOf('@')` so SSH/pinned git URLs
      // are never mis-split as `<plugin>@<marketplace>`.
      const directInstall = parseDirectGitInstallCommand(parts.join(' '))
      if (directInstall?.kind === 'address') {
        return { type: 'install', marketplace: directInstall.address }
      }
      if (directInstall?.kind === 'pluginId') {
        const atIdx = directInstall.pluginId.lastIndexOf('@')
        return {
          type: 'install',
          plugin: directInstall.pluginId.slice(0, atIdx),
          marketplace: directInstall.pluginId.slice(atIdx + 1),
        }
      }
      if (isDirectGitInstallAddress(target)) {
        return { type: 'install', marketplace: target }
      }

      // Check if it's in format plugin@marketplace
      const at = target.lastIndexOf('@')
      if (at > 0) {
        return {
          type: 'install',
          plugin: target.slice(0, at),
          marketplace: target.slice(at + 1),
        }
      }

      // Check if the target looks like a marketplace (URL or path)
      const isMarketplace =
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('file://') ||
        target.includes('/') ||
        target.includes('\\')

      if (isMarketplace) {
        // This is a marketplace URL/path, no plugin specified
        return { type: 'install', marketplace: target }
      }

      // Otherwise treat it as a plugin name
      return { type: 'install', plugin: target }
    }

    case 'manage':
      return { type: 'manage' }

    case 'stats':
      return { type: 'stats' }

    case 'directory':
    case 'search': {
      const query = parts.slice(1).join(' ').trim()
      return { type: 'directory', query: query || undefined }
    }

    case 'uninstall':
      return { type: 'uninstall', plugin: parts[1] }

    case 'enable':
      return { type: 'enable', plugin: parts[1] }

    case 'disable':
      return { type: 'disable', plugin: parts[1] }

    case 'configure':
    case 'config':
      return { type: 'configure', plugin: parts[1] }

    case 'validate': {
      const target = parts.slice(1).join(' ').trim()
      return { type: 'validate', path: target || undefined }
    }

    case 'eval': {
      const target = parts.slice(1).join(' ').trim()
      return { type: 'eval', path: target || undefined }
    }

    case 'tag': {
      const knownFlags = new Set(['--push', '--dry-run', '--force', '-f'])
      const rest = parts.slice(1)
      const flags = rest.filter(token => token.startsWith('-'))
      const positional = rest.filter(token => !token.startsWith('-'))
      const unknownFlag =
        flags.find(flag => !knownFlags.has(flag)) ?? positional[1]
      return {
        type: 'tag',
        path: positional[0],
        push: flags.includes('--push'),
        dryRun: flags.includes('--dry-run'),
        force: flags.includes('--force') || flags.includes('-f'),
        ...(unknownFlag !== undefined && { unknownFlag }),
      }
    }

    case 'marketplace':
    case 'market': {
      const action = parts[1]?.toLowerCase()
      const target = parts.slice(2).join(' ')

      switch (action) {
        case 'add':
          return { type: 'marketplace', action: 'add', target }
        case 'remove':
        case 'rm':
          return { type: 'marketplace', action: 'remove', target }
        case 'update':
          return { type: 'marketplace', action: 'update', target }
        case 'list':
          return { type: 'marketplace', action: 'list' }
        default:
          // No action specified, show marketplace menu
          return { type: 'marketplace' }
      }
    }

    default:
      // Unknown command, show menu
      return { type: 'menu' }
  }
}
