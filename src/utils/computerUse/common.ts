import type { ComputerExecutor } from '@ant/computer-use-mcp'
import { normalizeNameForMCP } from '../../services/mcp/normalization.js'
import { env } from '../env.js'

export const COMPUTER_USE_MCP_SERVER_NAME = 'computer-use'

/**
 * Sentinel bundle ID for the frontmost gate. Claude Code is a terminal — it has
 * no window. This never matches a real `NSWorkspace.frontmostApplication`, so
 * the package's "host is frontmost" branch (mouse click-through exemption,
 * keyboard safety-net) is dead code for us. `prepareForAction`'s "exempt our
 * own window" is likewise a no-op — there is no window to exempt.
 */
export const CLI_HOST_BUNDLE_ID = 'com.anthropic.claude-code.cli-no-window'

/**
 * Fallback `env.terminal` → bundleId map for when `__CFBundleIdentifier` is
 * unset. Covers the macOS terminals we can distinguish — Linux entries
 * (konsole, gnome-terminal, xterm) are deliberately absent since
 * `createCliExecutor` is darwin-guarded.
 */
const TERMINAL_BUNDLE_ID_FALLBACK: Readonly<Record<string, string>> = {
  'iTerm.app': 'com.googlecode.iterm2',
  Apple_Terminal: 'com.apple.Terminal',
  ghostty: 'com.mitchellh.ghostty',
  kitty: 'net.kovidgoyal.kitty',
  WarpTerminal: 'dev.warp.Warp-Stable',
  vscode: 'com.microsoft.VSCode',
}

/**
 * Bundle ID of the terminal emulator we're running inside, so `prepareDisplay`
 * can exempt it from hiding and `captureExcluding` can keep it out of
 * screenshots. Returns null when undetectable (ssh, cleared env, unknown
 * terminal) — caller must handle the null case.
 *
 * `__CFBundleIdentifier` is set by LaunchServices when a .app bundle spawns a
 * process and is inherited by children. It's the exact bundleId, no lookup
 * needed — handles terminals the fallback table doesn't know about. Under
 * tmux/screen it reflects the terminal that started the SERVER, which may
 * differ from the attached client. That's harmless here: we exempt A
 * terminal window, and the screenshots exclude it regardless.
 */
export function getTerminalBundleId(): string | null {
  const cfBundleId = process.env.__CFBundleIdentifier
  if (cfBundleId) return cfBundleId
  return TERMINAL_BUNDLE_ID_FALLBACK[env.terminal ?? ''] ?? null
}

function detectCliScreenshotFiltering(): 'native' | 'none' {
  if (process.platform !== 'darwin') {
    return 'none'
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const swift = require('@ant/computer-use-swift') as {
      getSwiftScreenshotFiltering?: () => 'native' | 'none'
    }
    return swift.getSwiftScreenshotFiltering?.() === 'native'
      ? 'native'
      : 'none'
  } catch {
    return 'none'
  }
}

/**
 * Dynamic capabilities for CLI. `screenshotFiltering` is `'native'` only when
 * a native window-filtering Swift backend is actually loaded; fallback JS/JXA
 * backends report `'none'`. `hostBundleId` is added by `executor.ts`.
 */
export const CLI_CU_CAPABILITIES: Omit<
  ComputerExecutor['capabilities'],
  'hostBundleId'
> = {
  screenshotFiltering: detectCliScreenshotFiltering(),
  platform:
    process.platform === 'win32'
      ? 'win32'
      : process.platform === 'linux'
        ? 'linux'
        : 'darwin',
}

export function isComputerUseMCPServer(name: string): boolean {
  return normalizeNameForMCP(name) === COMPUTER_USE_MCP_SERVER_NAME
}
