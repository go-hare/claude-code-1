import { execFileNoThrow } from './execFileNoThrow.js'
import { getPlatform } from './platform.js'

/**
 * densable D / XCb — headless / no-auto-browser environment.
 * Login shows the sign-in URL immediately when this is true (no TTY, SSH,
 * or linux without DISPLAY/WAYLAND_DISPLAY). A concrete BROWSER command
 * (anything other than the literal "true") forces this off so the 3s
 * delay still runs.
 */
export function isHeadlessBrowserEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  stdout: { isTTY?: boolean | undefined } = process.stdout,
): boolean {
  if (!stdout.isTTY) return true
  if (env.BROWSER && env.BROWSER !== 'true') return false
  if (env.SSH_CONNECTION) return true
  return getPlatform() === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY
}

function validateUrl(url: string): void {
  let parsedUrl: URL

  try {
    parsedUrl = new URL(url)
  } catch (_error) {
    throw new Error(`Invalid URL format: ${url}`)
  }

  // Validate URL protocol for security
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `Invalid URL protocol: must use http:// or https://, got ${parsedUrl.protocol}`,
    )
  }
}

/**
 * Open a file or folder path using the system's default handler.
 * Uses `open` on macOS, `explorer` on Windows, `xdg-open` on Linux.
 */
export async function openPath(path: string): Promise<boolean> {
  try {
    const platform = process.platform
    if (platform === 'win32') {
      const { code } = await execFileNoThrow('explorer', [path])
      return code === 0
    }
    const command = platform === 'darwin' ? 'open' : 'xdg-open'
    const { code } = await execFileNoThrow(command, [path])
    return code === 0
  } catch (_) {
    return false
  }
}

export type BrowserOpenResult =
  | { ok: true }
  | {
      ok: false
      reason:
        | 'invalid_url'
        | 'no_display'
        | 'timeout'
        | 'opener_missing'
        | 'spawn_error'
        | 'nonzero_exit'
        | 'unknown'
      detail?: string
    }

/** Gold 334 `Psn` (#298, `chunk-pmxqqey7.js`): a foreground browser still running at timeout is not a failure. */
export function isBrowserOpenFailure(result: BrowserOpenResult): boolean {
  return !result.ok && result.reason !== 'timeout'
}

function classifyBrowserExecResult(result: {
  code: number
  stderr?: string
  error?: string
  timedOut?: boolean
}): BrowserOpenResult {
  if (result.code === 0) return { ok: true }
  const err = result.error ?? ''
  const detail =
    result.stderr || err.replace(/: .*/, '') || `exit ${result.code}`
  if (result.timedOut === true) {
    return { ok: false, reason: 'timeout', detail }
  }
  if (result.code === 127 || err.includes('ENOENT')) {
    return { ok: false, reason: 'opener_missing', detail }
  }
  if (err.includes('EACCES') || err.includes('EPERM')) {
    return { ok: false, reason: 'spawn_error', detail }
  }
  if (result.code > 0) {
    return { ok: false, reason: 'nonzero_exit', detail }
  }
  return { ok: false, reason: 'unknown', detail }
}

/**
 * Gold 334 `E$e` / `h` (#298, `chunk-pmxqqey7.js`): spawns `$BROWSER` or the
 * OS opener with `leftRunning: true` so a foreground `$BROWSER` is unref'd and
 * never killed after 10 minutes or when Claude Code exits.
 */
export async function openBrowserDetailed(
  url: string,
  options?: { timeout?: number },
): Promise<BrowserOpenResult> {
  try {
    validateUrl(url)
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid_url',
      detail: err instanceof Error ? err.message : String(err),
    }
  }
  try {
    const browserEnv = process.env.BROWSER
    const platform = process.platform
    if (
      !browserEnv &&
      getPlatform() === 'linux' &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY
    ) {
      return { ok: false, reason: 'no_display' }
    }
    const execOpts = {
      useCwd: true,
      leftRunning: true,
      ...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
    }
    if (platform === 'win32') {
      if (browserEnv) {
        return classifyBrowserExecResult(
          await execFileNoThrow(browserEnv, [`"${url}"`], {
            ...execOpts,
            windowsHide: false,
          }),
        )
      }
      return classifyBrowserExecResult(
        await execFileNoThrow('rundll32', ['url,OpenURL', url], {
          ...execOpts,
          windowsHide: false,
        }),
      )
    }
    const command = browserEnv || (platform === 'darwin' ? 'open' : 'xdg-open')
    return classifyBrowserExecResult(
      await execFileNoThrow(command, [url], execOpts),
    )
  } catch (err) {
    return {
      ok: false,
      reason: 'unknown',
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function openBrowser(url: string): Promise<boolean> {
  return (await openBrowserDetailed(url)).ok
}
