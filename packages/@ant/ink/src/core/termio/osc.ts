/**
 * OSC (Operating System Command) Types and Parser
 */

import { Buffer } from 'buffer'
import { spawn } from 'child_process'
import { readFileSync } from 'fs'
import { isAbsolute, win32 } from 'path'
import { logForDebugging } from '../../utils/debug.js'
import { hasInkActiveSessionAls, InkHostSlot } from '../instances.js'
import { envTerminalName } from '../terminalCapabilities.js'
import { BEL, ESC, ESC_TYPE, SEP } from './ansi.js'

/** densable Al() snapshot — injected; ink cannot import src/bootstrap. */
export type ClipboardAttacherCaps = {
  mux?: unknown
  tmuxSocket?: unknown
  ssh?: unknown
  /** densable Al().syncOutput — daemon attacher DEC 2026. */
  syncOutput?: boolean
  /** densable `nu()?.isVscodeTerm` — zm extra arm. */
  isVscodeTerm?: boolean
  /** densable `op()?.isGhosttyXtv` — Ghostty XTVERSION (SSH-safe). */
  isGhosttyXtv?: boolean
  /** densable `op()?.hyperlinks` — outer terminal OSC-8 hyperlink support. */
  hyperlinks?: boolean
  /** densable `nu()?.keyDialect` — `Wy()` / `gst(TERM)` `'st' | 'rxvt' | null`. */
  keyDialect?: 'st' | 'rxvt' | null
  /** densable `op()?.terminal` — outer terminal type for VTE OSC 52 guard. */
  terminal?: string | null
  /** Official 2.1.337 `bf()?.wtSession` — Windows Terminal attacher flag for AltGr auto mode. */
  wtSession?: boolean
  /** densable `op()?.printsUnknownSequences` — older VTE (< 5300) OSC 52 guard. */
  printsUnknownSequences?: boolean
}

type AttacherCapsGetter =
  | (() => ClipboardAttacherCaps | null | undefined)
  | null
type ClipboardHostPlatform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'
type LinuxCopyTool = 'wl-copy' | 'xclip' | 'xsel' | null | undefined

type OscHostState = {
  hasAttacherOverride: boolean
  attacherCapsGetter: AttacherCapsGetter
  clipboardHostPlatformCache: ClipboardHostPlatform | undefined
  linuxCopy: LinuxCopyTool
  waylandCopyGen: number
}

let defaultAttacherCapsGetter: AttacherCapsGetter = null

const oscHostSlot = new InkHostSlot<OscHostState>(() => ({
  hasAttacherOverride: false,
  attacherCapsGetter: null,
  clipboardHostPlatformCache: undefined,
  linuxCopy: undefined,
  waylandCopyGen: 0,
}))

/** Inject attacher caps (opened bg session) for h()/zue/p(). */
export function setClipboardAttacherCapsGetter(
  getter: AttacherCapsGetter,
): void {
  if (hasInkActiveSessionAls()) {
    const state = oscHostSlot.of()
    state.hasAttacherOverride = true
    state.attacherCapsGetter = getter
  } else {
    defaultAttacherCapsGetter = getter
    const state = oscHostSlot.peek()
    if (state) {
      state.hasAttacherOverride = false
      state.attacherCapsGetter = null
    }
  }
}

export function attacherCaps(): ClipboardAttacherCaps | null {
  const state = oscHostSlot.peek()
  const getter = state?.hasAttacherOverride
    ? state.attacherCapsGetter
    : defaultAttacherCapsGetter
  return getter?.() ?? null
}

/**
 * densable yn / lo — fire-and-capture subprocess without throwing.
 *
 * Uses spawn (not execFile) so stdout/stderr:'ignore' is real (Node execFile
 * has no effective stdio option; densable yn→execa passes stdout/stderr).
 * execa's default `windowsHide:!0` must be kept on this spawn (CREATE_NO_WINDOW).
 * Timeout via SIGKILL when exceeded.
 */
function execFileNoThrow(
  command: string,
  args: string[],
  options: {
    input?: string
    useCwd?: boolean
    timeout?: number
    /** densable yn opts for wl-copy dual-write — discard child stdio */
    stdout?: 'ignore' | 'pipe'
    stderr?: 'ignore' | 'pipe'
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const {
      input,
      timeout = 2000,
      stdout = 'pipe',
      stderr = 'pipe',
      useCwd,
    } = options
    const proc = spawn(command, args, {
      stdio: [
        input !== undefined ? 'pipe' : 'ignore',
        stdout === 'ignore' ? 'ignore' : 'pipe',
        stderr === 'ignore' ? 'ignore' : 'pipe',
      ],
      // densable yn → execa default windowsHide:!0 (CREATE_NO_WINDOW).
      // Without this, win32 `powershell` Set-Clipboard steals the console
      // title ("Windows PowerShell") after the REPL busy-title ticker stops.
      windowsHide: true,
      // densable yn useCwd — only pin cwd when callers opt in
      ...(useCwd ? { cwd: process.cwd() } : {}),
    })
    let out = ''
    let err = ''
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: out, stderr: err })
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(1)
    }, timeout)
    if (proc.stdout) {
      proc.stdout.on('data', (chunk: Buffer | string) => {
        out += typeof chunk === 'string' ? chunk : chunk.toString()
      })
    }
    if (proc.stderr) {
      proc.stderr.on('data', (chunk: Buffer | string) => {
        err += typeof chunk === 'string' ? chunk : chunk.toString()
      })
    }
    proc.on('error', () => finish(1))
    proc.on('close', code => finish(code ?? 1))
    if (input !== undefined && proc.stdin) {
      proc.stdin.write(input)
      proc.stdin.end()
    }
  })
}

/**
 * densable `xsc` / `Ob` — truthy if binary is on PATH.
 * Prefer Bun.which when present; fall back to `which` for Node.
 */
async function commandOnPath(bin: string): Promise<boolean> {
  const bunWhich = (
    globalThis as { Bun?: { which?: (c: string) => string | null } }
  ).Bun?.which
  if (typeof bunWhich === 'function') {
    return Boolean(bunWhich(bin))
  }
  const { code } = await execFileNoThrow('which', [bin], { timeout: 2000 })
  return code === 0
}

/**
 * densable `Wt` / local `src/utils/platform.ts` `getPlatform` — clipboard
 * dispatch platform. Ink cannot import `src/*`; keep the densable algorithm
 * here (darwin→macos, win32→windows, linux+/proc/version microsoft|wsl→wsl).
 * Test override: `process.env.__CLAUDE_INK_PLATFORM_TEST__`.
 */
function getClipboardHostPlatform(): ClipboardHostPlatform {
  const testOverride = process.env['__CLAUDE_INK_PLATFORM_TEST__']
  if (
    testOverride === 'macos' ||
    testOverride === 'windows' ||
    testOverride === 'wsl' ||
    testOverride === 'linux' ||
    testOverride === 'unknown'
  ) {
    return testOverride
  }
  const state = oscHostSlot.of()
  if (state.clipboardHostPlatformCache !== undefined) {
    return state.clipboardHostPlatformCache
  }
  try {
    if (process.platform === 'darwin') {
      state.clipboardHostPlatformCache = 'macos'
      return state.clipboardHostPlatformCache
    }
    if (process.platform === 'win32') {
      state.clipboardHostPlatformCache = 'windows'
      return state.clipboardHostPlatformCache
    }
    if (process.platform === 'linux') {
      try {
        // densable Esc + local getPlatform: /proc/version microsoft|wsl → wsl
        const procVersion = readFileSync('/proc/version', {
          encoding: 'utf8',
        }).toLowerCase()
        if (procVersion.includes('microsoft') || procVersion.includes('wsl')) {
          state.clipboardHostPlatformCache = 'wsl'
          return state.clipboardHostPlatformCache
        }
      } catch {
        // not WSL / unreadable — fall through to linux
      }
      state.clipboardHostPlatformCache = 'linux'
      return state.clipboardHostPlatformCache
    }
    state.clipboardHostPlatformCache = 'unknown'
    return state.clipboardHostPlatformCache
  } catch {
    state.clipboardHostPlatformCache = 'unknown'
    return state.clipboardHostPlatformCache
  }
}

/** densable O3u — UTF-8 stdin → Set-Clipboard (windows + wsl) */
const POWERSHELL_SET_CLIPBOARD =
  '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'

/** densable OB_ — UTF-8 stdout ← Get-Clipboard -Raw (windows + wsl) */
const POWERSHELL_GET_CLIPBOARD =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw'

/** densable p — `Al()?.ssh ?? !!SSH_CONNECTION` (nullish, not Boolean-short). */
function isSshSession(): boolean {
  return Boolean(attacherCaps()?.ssh ?? !!process.env['SSH_CONNECTION'])
}

/** densable jn — UNC `//`/`\\` or NT `\??\` (LW / Dwe). */
const NT_OBJECT_PREFIX = /^[\\/]\?\?[\\/]/
function isUncOrNtObjectPath(path: string): boolean {
  return (
    /^[\\/]{2}/.test(path) ||
    NT_OBJECT_PREFIX.test(path) ||
    (path.includes('??') && NT_OBJECT_PREFIX.test(win32.normalize(path)))
  )
}

/**
 * densable T2 / jWe — named-pipe leaf. zVt=`LOCAL`.
 * Rejects `.`/`..`, trailing `.` or space, and `\\?\` mixed with `/`.
 */
function parseWindowsNamedPipeName(path: string): string | undefined {
  const match = /^[\\/]{2}[.?][\\/]pipe[\\/](?:(LOCAL)[\\/])?([^\\/]+)$/i.exec(
    path,
  )
  if (match === null || match[2] === '.' || match[2] === '..') return undefined
  if (/[. ]$/.test(match[2]!)) return undefined
  if (path.startsWith('\\\\?\\') && path.includes('/')) return undefined
  return match[1] === undefined ? match[2] : `LOCAL\\${match[2]}`
}

/** densable Tx — `!jn(e) || T2(e)!==undefined`. */
function isLocalSocketAddress(path: string): boolean {
  if (!isUncOrNtObjectPath(path)) return true
  return parseWindowsNamedPipeName(path) !== undefined
}

/**
 * densable h — attacher tmux socket (`-S`) or `$TMUX` (empty prefix).
 * When Al() is set, do not fall through to `$TMUX`.
 * `-S` only when N=`isAbsolute` and Tx=`isLocalSocketAddress`.
 */
function tmuxLoadBufferArgs(): string[] | null {
  const attacher = attacherCaps()
  if (attacher) {
    if (attacher.mux !== 'tmux' || !attacher.tmuxSocket) return null
    const socket = attacher.tmuxSocket
    if (typeof socket !== 'string') return null
    return isAbsolute(socket) && isLocalSocketAddress(socket)
      ? ['-S', socket]
      : null
  }
  return process.env['TMUX'] ? [] : null
}

/**
 * densable y5e — attacher mux wins; else $TMUX / $STY / $ZELLIJ.
 * When Al() is set, do not fall through to env (opened bg session).
 */
function muxFromAttacherOrEnv(): unknown {
  const attacher = attacherCaps()
  if (attacher) return attacher.mux
  if (process.env['TMUX']) return 'tmux'
  if (process.env['STY']) return 'screen'
  if (process.env['ZELLIJ']) return 'zellij'
  return null
}

/** @internal test-only — clear densable Wt cache for clipboard host */
export function _resetClipboardHostPlatformCache(): void {
  const state = oscHostSlot.peek()
  if (state) state.clipboardHostPlatformCache = undefined
}

/** @internal test-only densable Wt snapshot for clipboard */
export function _getClipboardHostPlatform(): ClipboardHostPlatform {
  return getClipboardHostPlatform()
}
import type { Action, Color, TabStatusAction } from './types.js'

export const OSC_PREFIX = ESC + String.fromCharCode(ESC_TYPE.OSC)

/** String Terminator (ESC \) - alternative to BEL for terminating OSC */
export const ST = ESC + '\\'

/** Generate an OSC sequence: ESC ] p1;p2;...;pN <terminator>
 * Uses ST terminator for Kitty (avoids beeps), BEL for others */
export function osc(...parts: (string | number)[]): string {
  const terminator = process.env.TERM_PROGRAM === 'kitty' ? ST : BEL
  return `${OSC_PREFIX}${parts.join(SEP)}${terminator}`
}

/**
 * Wrap an escape sequence for terminal multiplexer passthrough.
 * tmux and GNU screen intercept escape sequences; DCS passthrough
 * tunnels them to the outer terminal unmodified.
 *
 * tmux 3.3+ gates this behind `allow-passthrough` (default off). When off,
 * tmux silently drops the whole DCS — no junk, no worse than unwrapped OSC.
 * Users who want passthrough set it in their .tmux.conf; we don't mutate it.
 *
 * Do NOT wrap BEL: raw \x07 triggers tmux's bell-action (window flag);
 * wrapped \x07 is opaque DCS payload and tmux never sees the bell.
 */
export function wrapForMultiplexer(sequence: string): string {
  // densable rw — y5e mux, not raw $TMUX/$STY. screen doubles ESC.
  const mux = muxFromAttacherOrEnv()
  if (mux === 'tmux') {
    const escaped = sequence.replaceAll('\x1b', '\x1b\x1b')
    return `\x1bPtmux;${escaped}\x1b\\`
  }
  if (mux === 'screen') {
    const escaped = sequence.replaceAll('\x1b', '\x1b\x1b')
    return `\x1bP${escaped}\x1b\\`
  }
  return sequence
}

/**
 * Which path setClipboard() will take, based on env state. Synchronous so
 * callers can show an honest toast without awaiting the copy itself.
 *
 * - 'native': densable L3u native utility will run (pbcopy / powershell /
 *   powershell.exe / wl-copy|xclip|xsel dual-write) — high-confidence system
 *   clipboard write. tmux buffer may also be loaded as a bonus. linux is
 *   native only after Xws probe stored a tool string (densable dt).
 * - 'tmux-buffer': tmux load-buffer will run, but no native tool — paste
 *   with prefix+] works. System clipboard depends on tmux's set-clipboard
 *   option + outer terminal OSC 52 support; can't know from here.
 * - 'osc52': only the raw OSC 52 sequence will be written to stdout.
 *   Best-effort; iTerm2 disables OSC 52 by default.
 *
 * Native gating uses densable Wt() host (not darwin-only) and SSH_CONNECTION
 * specifically, not SSH_TTY — tmux panes inherit SSH_TTY forever even after
 * local reattach, but SSH_CONNECTION is in tmux's default update-environment
 * set and gets cleared. Must stay in sync with copyNative / setClipboard.
 */
export type ClipboardPath = 'native' | 'tmux-buffer' | 'osc52'

export function getClipboardPath(): ClipboardPath {
  // densable zue — native when !p(); else attacher/$TMUX → tmux-buffer; else osc52.
  if (!isSshSession()) {
    const host = getClipboardHostPlatform()
    if (host === 'macos' || host === 'windows' || host === 'wsl') {
      return 'native'
    }
    if (host === 'linux' && typeof oscHostSlot.peek()?.linuxCopy === 'string') {
      return 'native'
    }
  }
  if (tmuxLoadBufferArgs()) return 'tmux-buffer'
  return 'osc52'
}

/**
 * Load text into tmux's paste buffer via `tmux load-buffer`.
 * -w (tmux 3.2+) propagates to the outer terminal's clipboard via tmux's
 * own OSC 52 emission. -w is dropped for iTerm2: tmux's OSC 52 emission
 * crashes the iTerm2 session over SSH.
 *
 * Returns true if the buffer was loaded successfully.
 */
export async function tmuxLoadBuffer(text: string): Promise<boolean> {
  const prefix = tmuxLoadBufferArgs()
  if (!prefix) return false
  const opts = { input: text, useCwd: false, timeout: 2000 }
  const lcTerminal = process.env['LC_TERMINAL'] ?? 'unset'
  const server = prefix.length > 0 ? 'attacher socket' : '$TMUX'
  // densable W — try load-buffer -w, then retry without -w.
  const { code } = await execFileNoThrow(
    'tmux',
    [...prefix, 'load-buffer', '-w', '-'],
    opts,
  )
  logForDebugging(
    `clipboard: tmux load-buffer -w - → exit ${code} (server=${server} LC_TERMINAL=${lcTerminal})`,
  )
  if (code === 0) return true
  const retry = await execFileNoThrow(
    'tmux',
    [...prefix, 'load-buffer', '-'],
    opts,
  )
  logForDebugging(
    `clipboard: retry tmux load-buffer - → exit ${retry.code} (server=${server} LC_TERMINAL=${lcTerminal})`,
  )
  return retry.code === 0
}

/**
 * OSC 52 clipboard write: ESC ] 52 ; c ; <base64> BEL/ST
 * 'c' selects the clipboard (vs 'p' for primary selection on X11).
 *
 * When inside tmux ($TMUX set), `tmux load-buffer -w -` is the primary
 * path. tmux's buffer is always reachable — works over SSH, survives
 * detach/reattach, immune to stale env vars. The -w flag (tmux 3.2+) tells
 * tmux to also propagate to the outer terminal via its own OSC 52 path,
 * which tmux wraps correctly for the attached client. On older tmux, -w is
 * ignored and the buffer is still loaded. -w is dropped for iTerm2 (#22432)
 * because tmux's own OSC 52 emission (empty selection param: ESC]52;;b64)
 * crashes iTerm2 over SSH.
 *
 * After load-buffer succeeds, we ALSO return a DCS-passthrough-wrapped
 * OSC 52 for the caller to write to stdout. Our sequence uses explicit `c`
 * (not tmux's crashy empty-param variant), so it sidesteps the #22432 path.
 * With `allow-passthrough on` + an OSC-52-capable outer terminal, selection
 * reaches the system clipboard; with either off, tmux silently drops the
 * DCS and prefix+] still works. See Greg Smith's "free pony" in
 * https://anthropic.slack.com/archives/C07VBSHV7EV/p1773177228548119.
 *
 * If load-buffer fails entirely, fall through to raw OSC 52.
 *
 * Outside tmux, write raw OSC 52 to stdout (caller handles the write).
 *
 * Local (no SSH_CONNECTION): also shell out to a native clipboard utility.
 * OSC 52 and tmux -w both depend on terminal settings — iTerm2 disables
 * OSC 52 by default, VS Code shows a permission prompt on first use. Native
 * utilities (pbcopy/wl-copy/xclip/xsel/clip.exe) always work locally. Over
 * SSH these would write to the remote clipboard — OSC 52 is the right path there.
 *
 * Returns the sequence for the caller to write to stdout (raw OSC 52
 * outside tmux, DCS-wrapped inside).
 */
/**
 * densable `jCu=76` — GNU screen DCS passthrough chunk size for OSC 52 base64.
 * A single long OSC 52 inside one DCS is mis-parsed by screen and prints the
 * base64 payload into the terminal (2.1.219 #11). Chunk at 76 chars and
 * re-open DCS between segments.
 */
export const SCREEN_OSC52_B64_CHUNK = 76

/**
 * densable `$T` screen branch:
 *   `\x1bP` + `\x1b]52;c;` + chunks joined by `\x1b\\\x1bP` + BEL + `\x1b\\`
 * Each chunk is raw base64 (no ESC inside), so screen forwards cleanly.
 */
export function formatScreenOsc52Clipboard(b64: string): string {
  const chunks: string[] = []
  for (let i = 0; i < b64.length; i += SCREEN_OSC52_B64_CHUNK) {
    chunks.push(b64.slice(i, i + SCREEN_OSC52_B64_CHUNK))
  }
  // densable: `${JY}P${JY}]52;c;${i.join(`${Nas}${JY}P`)}${Oj}${Nas}`
  // JY=ESC, Nas=ST (\x1b\\), Oj=BEL
  return `${ESC}P${ESC}]52;c;${chunks.join(`${ST}${ESC}P`)}${BEL}${ST}`
}

/**
 * Official 2.1.296 (#502): VTE-based terminal detection matching
 * TerminalPlatform.isVteBasedTerminal(termType).
 */
export function isVteBasedTerminal(
  termType: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    Boolean(env.VTE_VERSION) &&
    (termType === 'vte-based' || termType === 'gnome-terminal') &&
    (env.TERM ?? '').trim().startsWith('xterm') &&
    !env.TMUX &&
    !env.STY &&
    env.ZELLIJ === undefined &&
    !env.XTERM_VERSION &&
    !env.ALACRITTY_WINDOW_ID &&
    !env.ALACRITTY_LOG &&
    !env.KITTY_WINDOW_ID &&
    !env.WEZTERM_PANE &&
    !env.INSIDE_EMACS &&
    !env.VIM_TERMINAL &&
    !env.NVIM
  )
}

/**
 * Official 2.1.296 (#502): older VTE (< 5300, e.g. MATE Terminal) prints
 * unknown OSC 52 sequences as stray `52;c;…` text on screen.
 */
export function hasUnknownSequencePrintingBug(
  termType: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isVteBasedTerminal(termType, env) &&
    Number.parseInt(env.VTE_VERSION ?? '', 10) < 5300
  )
}

/**
 * Official `pre()` — true when the terminal prints unknown CSI/OSC sequences
 * literally (VTE < 0.53).
 */
export function printsUnknownSequences(): boolean {
  return (
    attacherCaps()?.printsUnknownSequences ??
    hasUnknownSequencePrintingBug(envTerminalName())
  )
}

export async function setClipboard(text: string): Promise<string> {
  const b64 = Buffer.from(text, 'utf8').toString('base64')
  const ssh = isSshSession()
  const host = getClipboardHostPlatform()
  let nativeCopied = false

  // Official 2.1.296: probe Linux clipboard tool before copyNative so
  // nativeCopied accurately reflects whether a native tool handled the copy.
  if (!ssh) {
    if (host === 'linux' && typeof oscHostSlot.peek()?.linuxCopy !== 'string') {
      await probeLinuxClipboardTool()
    }
    nativeCopied = copyNative(text)
  }
  await tmuxLoadBuffer(text)

  const mux = muxFromAttacherOrEnv()
  const caps = attacherCaps()
  const term = caps?.terminal !== undefined ? caps.terminal : envTerminalName()
  const printsUnknown =
    caps?.printsUnknownSequences ??
    hasUnknownSequencePrintingBug(envTerminalName())
  const suppressOsc52 =
    (nativeCopied &&
      (host === 'linux' || host === 'wsl') &&
      isVteBasedTerminal(term)) ||
    printsUnknown
  const emit = suppressOsc52
    ? 'none(vte)'
    : mux === 'tmux'
      ? 'raw+dcs'
      : mux === 'screen'
        ? 'dcs'
        : 'raw'
  logForDebugging(
    `clipboard: setClipboard mux=${mux ?? 'none'} ssh=${ssh} native=${nativeCopied} predicted=${getClipboardPath()} emit=${emit} bytes=${text.length}`,
  )
  if (suppressOsc52) return ''
  if (mux === 'tmux') {
    const inner = `${ESC}]52;c;${b64}${BEL}`
    return inner + wrapForMultiplexer(inner)
  }
  if (mux === 'screen') {
    return formatScreenOsc52Clipboard(b64)
  }
  return osc(OSC.CLIPBOARD, 'c', b64)
}

/**
 * densable Xws / jt / YZb — probe once which Linux native clipboard tool
 * is available. Env-gated (not fire-and-write): WAYLAND_DISPLAY first,
 * then DISPLAY. Login calls this (Vo) while the URL is visible.
 */
export async function probeLinuxClipboardTool(): Promise<void> {
  const state = oscHostSlot.of()
  // densable Xws: only on Wt()==="linux" (not wsl)
  if (
    getClipboardHostPlatform() !== 'linux' ||
    typeof state.linuxCopy === 'string'
  ) {
    return
  }
  if (process.env['WAYLAND_DISPLAY'] && (await commandOnPath('wl-copy'))) {
    state.linuxCopy = 'wl-copy'
    return
  }
  if (process.env['DISPLAY']) {
    if (await commandOnPath('xclip')) {
      state.linuxCopy = 'xclip'
      return
    }
    if (await commandOnPath('xsel')) {
      state.linuxCopy = 'xsel'
      return
    }
  }
  state.linuxCopy = null
}

/**
 * Official 2.1.328 (#598) `t9r`: spawn a Linux clipboard helper (`wl-copy`,
 * `xclip`, `xsel`) detached in its own process group so Ctrl+Z (`SIGTSTP`)
 * sent to Claude Code's foreground process group does not suspend the helper
 * and freeze paste requests in other apps.
 */
export function spawnDetachedClipboardCopy(
  command: string,
  args: string[],
  timeoutMs = 5000,
  input = '',
  spawnFn: typeof spawn = spawn,
): Promise<number | null> {
  return new Promise(resolve => {
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawnFn(command, args, {
        cwd: undefined,
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    proc.once('exit', code => finish(code))
    proc.once('close', code => finish(code))
    proc.once('error', () => finish(null))
    const stdin = proc.stdin as
      | {
          on?: (event: string, listener: () => void) => unknown
          write?: (chunk: string) => unknown
          end?: (chunk?: string) => unknown
        }
      | null
      | undefined
    if (stdin) {
      stdin.on?.('error', () => {})
      if (stdin.write) {
        if (input) stdin.write(input)
        stdin.end?.()
      } else {
        stdin.end?.(input)
      }
    }
    proc.unref?.()
  })
}

const LINUX_CLIPBOARD_ARGS: Record<
  'wl-copy' | 'xclip' | 'xsel',
  [string[], string[]]
> = {
  'wl-copy': [[], ['--primary']],
  xclip: [
    ['-selection', 'clipboard'],
    ['-selection', 'primary'],
  ],
  xsel: [
    ['--clipboard', '--input'],
    ['--primary', '--input'],
  ],
}

/**
 * Official 2.1.328 (#598) `Z`: sequential CLIPBOARD then PRIMARY copy via
 * detached subprocesses (`t9r`), with generation check so a newer copy aborts
 * a stale primary write.
 */
async function copyLinuxClipboardAndPrimary(
  tool: 'wl-copy' | 'xclip' | 'xsel',
  text: string,
): Promise<void> {
  const state = oscHostSlot.of()
  const gen = ++state.waylandCopyGen
  const [clipArgs, primaryArgs] = LINUX_CLIPBOARD_ARGS[tool]
  await spawnDetachedClipboardCopy(tool, clipArgs, 2000, text)
  if (gen !== state.waylandCopyGen) return
  await spawnDetachedClipboardCopy(tool, primaryArgs, 2000, text)
}

/**
 * densable L3u — shell out to a native clipboard utility as OSC 52 safety net.
 * Only called when not in an SSH session (over SSH, these would write to
 * the remote machine's clipboard — OSC 52 is the right path there).
 * Fire-and-forget at call site; official 2.1.328 (#598): Linux dual-writes
 * CLIPBOARD then PRIMARY using detached helpers so Ctrl+Z never freezes paste.
 */
function copyNative(text: string): boolean {
  const opts = { input: text, useCwd: false, timeout: 2000 }
  // densable L3u: switch(Wt()) — not process.platform
  switch (getClipboardHostPlatform()) {
    case 'macos':
      void execFileNoThrow('pbcopy', [], opts)
      return true
    case 'linux': {
      const state = oscHostSlot.of()
      if (state.linuxCopy === null) return false
      if (typeof state.linuxCopy !== 'string') {
        void probeLinuxClipboardTool().then(() => {
          if (typeof state.linuxCopy === 'string') copyNative(text)
        })
        return false
      }
      void copyLinuxClipboardAndPrimary(state.linuxCopy, text)
      return true
    }
    case 'wsl': {
      // densable L3u wsl: powershell.exe + O3u → Windows host clipboard
      void execFileNoThrow(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SET_CLIPBOARD],
        opts,
      )
      return true
    }
    case 'windows': {
      // densable L3u windows: powershell + O3u (SEA has no clip.exe)
      void execFileNoThrow(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SET_CLIPBOARD],
        opts,
      )
      return true
    }
  }
  return false
}

/**
 * densable `Ksn` — read native clipboard/primary selection text.
 * Used by middle-click (linux primary) and right-click paste (linux/wsl/windows).
 * SSH returns "" (OSC 52 path owns remote sessions).
 *
 * @param selection densable default "clipboard"; "primary" for linux middle-click
 */
export async function readNativeClipboard(
  selection: 'clipboard' | 'primary' = 'clipboard',
): Promise<string> {
  // densable: if(Wsn())return""
  if (isSshSession()) return ''
  const opts = { useCwd: false, timeout: 2000 }
  switch (getClipboardHostPlatform()) {
    case 'macos': {
      const r = await execFileNoThrow('pbpaste', [], opts)
      return r.code === 0 ? r.stdout : ''
    }
    case 'windows':
    case 'wsl': {
      // densable: powershell.exe on wsl, powershell on windows + OB_
      const bin =
        getClipboardHostPlatform() === 'wsl' ? 'powershell.exe' : 'powershell'
      const r = await execFileNoThrow(
        bin,
        ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_GET_CLIPBOARD],
        opts,
      )
      if (r.code !== 0) return ''
      // densable: replace \r\n → \n, strip one trailing \n
      return r.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '')
    }
    case 'linux': {
      // densable: try wl-paste → xclip → xsel (primary vs clipboard args)
      const primary = selection === 'primary'
      const candidates: Array<[string, string[]]> = [
        [
          'wl-paste',
          primary ? ['--primary', '--no-newline'] : ['--no-newline'],
        ],
        ['xclip', ['-selection', primary ? 'primary' : 'clipboard', '-o']],
        ['xsel', [primary ? '--primary' : '--clipboard', '--output']],
      ]
      for (const [cmd, args] of candidates) {
        const r = await execFileNoThrow(cmd, args, opts)
        if (r.code === 0) return r.stdout
      }
      return ''
    }
    default:
      return ''
  }
}

/** @internal test-only */
export function _resetLinuxCopyCache(): void {
  const state = oscHostSlot.peek()
  if (state) {
    state.linuxCopy = undefined
    state.waylandCopyGen = 0
    state.clipboardHostPlatformCache = undefined
  }
  if (hasInkActiveSessionAls()) {
    const active = oscHostSlot.of()
    active.hasAttacherOverride = true
    active.attacherCapsGetter = null
  } else {
    defaultAttacherCapsGetter = null
    if (state) {
      state.hasAttacherOverride = false
      state.attacherCapsGetter = null
    }
  }
}

/** @internal test-only densable kDe snapshot */
export function _getLinuxCopyTool(): LinuxCopyTool {
  return oscHostSlot.peek()?.linuxCopy
}

/** @internal test-only — pin densable kDe so dt() linux native can be asserted. */
export function _setLinuxCopyToolForTesting(tool: LinuxCopyTool): void {
  oscHostSlot.of().linuxCopy = tool
}

/** @internal test-only densable D3u snapshot */
export function _getWaylandCopyGen(): number {
  return oscHostSlot.peek()?.waylandCopyGen ?? 0
}

/**
 * OSC command numbers
 */
export const OSC = {
  SET_TITLE_AND_ICON: 0,
  SET_ICON: 1,
  SET_TITLE: 2,
  SET_COLOR: 4,
  SET_CWD: 7,
  HYPERLINK: 8,
  ITERM2: 9, // iTerm2 proprietary sequences
  SET_FG_COLOR: 10,
  SET_BG_COLOR: 11,
  SET_CURSOR_COLOR: 12,
  POINTER_SHAPE: 22, // XTerm/kitty/Ghostty/foot OSC 22 mouse pointer shape
  CLIPBOARD: 52,
  KITTY: 99, // Kitty notification protocol
  RESET_COLOR: 104,
  RESET_FG_COLOR: 110,
  RESET_BG_COLOR: 111,
  RESET_CURSOR_COLOR: 112,
  SEMANTIC_PROMPT: 133,
  GHOSTTY: 777, // Ghostty notification protocol
  PROGRAM_STATUS: 7501, // Program Status Protocol
  TAB_STATUS: 21337, // Tab status extension
} as const

/**
 * Parse an OSC sequence into an action
 *
 * @param content - The sequence content (without ESC ] and terminator)
 */
export function parseOSC(content: string): Action | null {
  const semicolonIdx = content.indexOf(';')
  const command = semicolonIdx >= 0 ? content.slice(0, semicolonIdx) : content
  const data = semicolonIdx >= 0 ? content.slice(semicolonIdx + 1) : ''

  const commandNum = parseInt(command, 10)

  // Window/icon title
  if (commandNum === OSC.SET_TITLE_AND_ICON) {
    return { type: 'title', action: { type: 'both', title: data } }
  }
  if (commandNum === OSC.SET_ICON) {
    return { type: 'title', action: { type: 'iconName', name: data } }
  }
  if (commandNum === OSC.SET_TITLE) {
    return { type: 'title', action: { type: 'windowTitle', title: data } }
  }

  // Hyperlinks (OSC 8)
  if (commandNum === OSC.HYPERLINK) {
    const parts = data.split(';')
    const paramsStr = parts[0] ?? ''
    const url = parts.slice(1).join(';')

    if (url === '') {
      return { type: 'link', action: { type: 'end' } }
    }

    const params: Record<string, string> = {}
    if (paramsStr) {
      for (const pair of paramsStr.split(':')) {
        const eqIdx = pair.indexOf('=')
        if (eqIdx >= 0) {
          params[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1)
        }
      }
    }

    return {
      type: 'link',
      action: {
        type: 'start',
        url,
        params: Object.keys(params).length > 0 ? params : undefined,
      },
    }
  }

  // Tab status (OSC 21337)
  if (commandNum === OSC.TAB_STATUS) {
    return { type: 'tabStatus', action: parseTabStatus(data) }
  }

  return { type: 'unknown', sequence: `\x1b]${content}` }
}

/**
 * Parse an XParseColor-style color spec into an RGB Color.
 * Accepts `#RRGGBB` and `rgb:R/G/B` (1–4 hex digits per component, scaled
 * to 8-bit). Returns null on parse failure.
 */
export function parseOscColor(spec: string): Color | null {
  const hex = spec.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  if (hex) {
    return {
      type: 'rgb',
      r: parseInt(hex[1]!, 16),
      g: parseInt(hex[2]!, 16),
      b: parseInt(hex[3]!, 16),
    }
  }
  const rgb = spec.match(
    /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i,
  )
  if (rgb) {
    // XParseColor: N hex digits → value / (16^N - 1), scale to 0-255
    const scale = (s: string) =>
      Math.round((parseInt(s, 16) / (16 ** s.length - 1)) * 255)
    return {
      type: 'rgb',
      r: scale(rgb[1]!),
      g: scale(rgb[2]!),
      b: scale(rgb[3]!),
    }
  }
  return null
}

/**
 * Parse OSC 21337 payload: `key=value;key=value;...` with `\;` and `\\`
 * escapes inside values. Bare key or `key=` clears that field; unknown
 * keys are ignored.
 */
function parseTabStatus(data: string): TabStatusAction {
  const action: TabStatusAction = {}
  for (const [key, value] of splitTabStatusPairs(data)) {
    switch (key) {
      case 'indicator':
        action.indicator = value === '' ? null : parseOscColor(value)
        break
      case 'status':
        action.status = value === '' ? null : value
        break
      case 'status-color':
        action.statusColor = value === '' ? null : parseOscColor(value)
        break
    }
  }
  return action
}

/** Split `k=v;k=v` honoring `\;` and `\\` escapes. Yields [key, unescapedValue]. */
function* splitTabStatusPairs(data: string): Generator<[string, string]> {
  let key = ''
  let val = ''
  let inVal = false
  let esc = false
  for (const c of data) {
    if (esc) {
      if (inVal) val += c
      else key += c
      esc = false
    } else if (c === '\\') {
      esc = true
    } else if (c === ';') {
      yield [key, val]
      key = ''
      val = ''
      inVal = false
    } else if (c === '=' && !inVal) {
      inVal = true
    } else if (inVal) {
      val += c
    } else {
      key += c
    }
  }
  if (key || inVal) yield [key, val]
}

// Output generators

/** Start a hyperlink (OSC 8). Auto-assigns an id= param derived from the URL
 *  so terminals group wrapped lines of the same link together (the spec says
 *  cells with matching URI *and* nonempty id are joined; without an id each
 *  wrapped line is a separate link — inconsistent hover, partial tooltips).
 *  Empty url = close sequence (empty params per spec). */
export function link(url: string, params?: Record<string, string>): string {
  if (!url) return LINK_END
  const p = { id: osc8Id(url), ...params }
  const paramStr = Object.entries(p)
    .map(([k, v]) => `${k}=${v}`)
    .join(':')
  return osc(OSC.HYPERLINK, paramStr, url)
}

function osc8Id(url: string): string {
  let h = 0
  for (let i = 0; i < url.length; i++)
    h = ((h << 5) - h + url.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/** End a hyperlink (OSC 8) */
export const LINK_END = osc(OSC.HYPERLINK, '', '')

// iTerm2 OSC 9 subcommands

/** iTerm2 OSC 9 subcommand numbers */
export const ITERM2 = {
  NOTIFY: 0,
  BADGE: 2,
  PROGRESS: 4,
} as const

/** Progress operation codes (for use with ITERM2.PROGRESS) */
export const PROGRESS = {
  CLEAR: 0,
  SET: 1,
  ERROR: 2,
  INDETERMINATE: 3,
} as const

/**
 * Clear iTerm2 progress bar sequence (OSC 9;4;0;BEL)
 * Uses BEL terminator since this is for cleanup (not runtime notification)
 * and we want to ensure it's always sent regardless of terminal type.
 */
export const CLEAR_ITERM2_PROGRESS = `${OSC_PREFIX}${OSC.ITERM2};${ITERM2.PROGRESS};${PROGRESS.CLEAR};${BEL}`

/**
 * Clear terminal title sequence (OSC 0 with empty string + BEL).
 * Uses BEL terminator for cleanup — safe on all terminals.
 */
export const CLEAR_TERMINAL_TITLE = `${OSC_PREFIX}${OSC.SET_TITLE_AND_ICON};${BEL}`

/** Clear all three OSC 21337 tab-status fields. Used on exit. */
export const CLEAR_TAB_STATUS = osc(
  OSC.TAB_STATUS,
  'indicator=;status=;status-color=',
)

/**
 * Gate for emitting OSC 21337 (tab-status indicator). Ant-only while the
 * spec is unstable. Terminals that don't recognize it discard silently, so
 * emission is safe unconditionally — we don't gate on terminal detection
 * since support is expected across several terminals.
 *
 * Callers must wrap output with wrapForMultiplexer() so tmux/screen
 * DCS-passthrough carries the sequence to the outer terminal.
 */
export function supportsTabStatus(): boolean {
  return process.env.USER_TYPE === 'ant'
}

/**
 * Emit an OSC 21337 tab-status sequence. Omitted fields are left unchanged
 * by the receiving terminal; `null` sends an empty value to clear.
 * `;` and `\` in status text are escaped per the spec.
 */
export function tabStatus(fields: TabStatusAction): string {
  const parts: string[] = []
  const rgb = (c: Color) =>
    c.type === 'rgb'
      ? `#${[c.r, c.g, c.b].map(n => n.toString(16).padStart(2, '0')).join('')}`
      : ''
  if ('indicator' in fields)
    parts.push(`indicator=${fields.indicator ? rgb(fields.indicator) : ''}`)
  if ('status' in fields)
    parts.push(
      `status=${fields.status?.replaceAll('\\', '\\\\').replaceAll(';', '\\;') ?? ''}`,
    )
  if ('statusColor' in fields)
    parts.push(
      `status-color=${fields.statusColor ? rgb(fields.statusColor) : ''}`,
    )
  return osc(OSC.TAB_STATUS, parts.join(';'))
}

// ============================================================================
// Program Status Protocol (OSC 7501)
// ============================================================================

export type ProgramStatusState = 'working' | 'blocked' | 'done' | 'clear'

export type ProgramStatusOptions = {
  state: ProgramStatusState
  id?: string
  kind?: string
  progress?: number
  title?: string
  msg?: string
}

const PROGRAM_STATUS_MSG_MAX = 2048
const PROGRAM_STATUS_TITLE_MAX = 192
const PROGRAM_STATUS_ID_MAX = 32

export function sanitizeProgramStatusId(id: string): string | undefined {
  const sanitized = id
    .replace(/[^A-Za-z0-9_.+-]/g, '-')
    .slice(0, PROGRAM_STATUS_ID_MAX)
  return sanitized.length > 0 ? sanitized : undefined
}

function encodeProgramStatusField(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').slice(0, maxLen)
  return Buffer.from(collapsed).toString('base64')
}

/** Emit an OSC 7501 Program Status Protocol sequence. */
export function programStatus(options: ProgramStatusOptions): string {
  const parts: string[] = [`state=${options.state}`, 'app=claude-code']
  if (options.id !== undefined) parts.push(`id=${options.id}`)
  if (options.state === 'blocked' && options.kind) {
    parts.push(`kind=${options.kind}`)
  }
  if (
    (options.state === 'working' || options.state === 'blocked') &&
    options.progress !== undefined &&
    Number.isFinite(options.progress)
  ) {
    const clamped = Math.min(100, Math.max(0, Math.round(options.progress)))
    parts.push(`progress=${clamped}`)
  }
  if (options.title) {
    parts.push(
      `title=${encodeProgramStatusField(options.title, PROGRAM_STATUS_TITLE_MAX)}`,
    )
  }
  if (options.msg) {
    parts.push(
      `msg=${encodeProgramStatusField(options.msg, PROGRAM_STATUS_MSG_MAX)}`,
    )
  }
  return osc(OSC.PROGRAM_STATUS, parts.join(':'))
}

export const CLEAR_PROGRAM_STATUS = osc(OSC.PROGRAM_STATUS, 'state=clear')

export function clearProgramStatusForId(id: string): string {
  return osc(OSC.PROGRAM_STATUS, `state=clear:id=${id}`)
}

// ============================================================================
// Mouse Pointer Shape (OSC 22) — Official 2.1.353 (#152)
// ============================================================================

export type PointerShape = 'default' | 'pointer'

/**
 * Official 2.1.353 (#152): OSC 22 pointer shape escape sequence.
 * Uses ST terminator (`ESC \`) supported by Ghostty, kitty, and foot.
 */
export function setPointerShapeSeq(shape: PointerShape): string {
  if (printsUnknownSequences()) return ''
  return `${OSC_PREFIX}${OSC.POINTER_SHAPE};${shape}${ST}`
}

/**
 * Official 2.1.353 (#152): Ghostty, kitty, and foot support OSC 22 hand pointer
 * shapes over buttons and links in fullscreen mode.
 */
export function supportsPointerShapes(opts?: {
  xtversion?: string | null
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = opts?.env ?? process.env
  const xtv = (opts?.xtversion ?? '').trim().toLowerCase()
  if (
    xtv === 'ghostty' ||
    xtv.startsWith('ghostty ') ||
    xtv === 'kitty' ||
    xtv.startsWith('kitty ') ||
    xtv.startsWith('kitty(') ||
    xtv === 'foot' ||
    xtv.startsWith('foot ') ||
    xtv.startsWith('foot(')
  ) {
    return true
  }
  if (env.TMUX || env.STY) {
    return false
  }
  const termProgram = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  if (termProgram === 'ghostty' || termProgram === 'kitty') {
    return true
  }
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (
    term === 'xterm-ghostty' ||
    term.includes('kitty') ||
    term === 'foot' ||
    term.startsWith('foot-') ||
    Boolean(env.KITTY_WINDOW_ID)
  ) {
    return true
  }
  return false
}
