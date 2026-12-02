/**
 * Shared utilities for win32 Computer Use modules.
 * Single source of truth — no more duplication across files.
 */

import { spawn, spawnSync } from 'node:child_process'

/** Validate HWND is a pure numeric string — prevents PowerShell/Python injection. */
export function validateHwnd(hwnd: string): string {
  if (!/^\d+$/.test(hwnd)) {
    throw new Error(`Invalid HWND: "${hwnd}" — must be numeric`)
  }
  return hwnd
}

const WIN32_PS_MAX_BUFFER = 32 * 1024 * 1024

/**
 * Escape ASCII apostrophe AND Unicode single-quote delimiters recognized by
 * PowerShell's parser (`'`, `\u2018`, `\u2019`, `\u201a`, `\u201b`) by doubling
 * each quote character inside a single-quoted PowerShell literal.
 */
export function escapePowerShellSingleQuoted(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Null byte is not allowed in PowerShell string argument')
  }
  return value.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')
}

/**
 * Reject ASCII control characters (including NUL, CR, LF, ESC) in paths or
 * process identifiers interpolated into Windows automation commands.
 */
export function assertNoControlChars(value: string, label: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      throw new Error(`${label} must not contain control characters`)
    }
  }
  return value
}

/**
 * Encode an untrusted string into a PowerShell expression that decodes UTF-8
 * bytes from a pure Base64 literal (`[A-Za-z0-9+/=]`). Completely prevents
 * single-quote, Unicode smart-quote (`\u2018`-`\u201b`), and control-char breakout.
 */
export function psUtf8StringExpr(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Null byte is not allowed in PowerShell string argument')
  }
  const b64 = Buffer.from(value, 'utf8').toString('base64')
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`
}

function encodePsCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/** Run a PowerShell script synchronously via UTF-16LE -EncodedCommand, return stdout trimmed. */
export function ps(script: string): string {
  const encoded = encodePsCommand(script)
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: WIN32_PS_MAX_BUFFER,
      // LOCAL: suppress the conhost flash on Windows for headless PowerShell calls.
      windowsHide: true,
    },
  )
  if (result.error || result.status !== 0) return ''
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

/** Run a PowerShell script synchronously via UTF-16LE -EncodedCommand, return null on failure. */
export function runPs(script: string): string | null {
  try {
    const encoded = encodePsCommand(script)
    const result = spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: WIN32_PS_MAX_BUFFER,
        // LOCAL: suppress the conhost flash on Windows for headless PowerShell calls.
        windowsHide: true,
      },
    )
    if (result.error || result.status !== 0) return null
    return result.stdout ? result.stdout.toString('utf8').trim() : ''
  } catch {
    return null
  }
}

/** Run a PowerShell script asynchronously via UTF-16LE -EncodedCommand. */
export async function psAsync(script: string): Promise<string> {
  const encoded = encodePsCommand(script)
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        // LOCAL: suppress the conhost flash on Windows for headless PowerShell calls.
        windowsHide: true,
      },
    )
    const chunks: Buffer[] = []
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      chunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
      )
    })
    proc.stderr?.resume()
    proc.on('error', reject)
    proc.on('close', () => {
      resolve(Buffer.concat(chunks).toString('utf8').trim())
    })
  })
}

/** Get the system temp directory. */
export function getTmpDir(): string {
  return process.env.TEMP || process.env.TMP || '/tmp'
}

/** Virtual key code mapping — canonical, complete. */
export const VK_MAP: Record<string, number> = {
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  shift: 0x10,
  lshift: 0xa0,
  rshift: 0xa1,
  ctrl: 0x11,
  control: 0x11,
  lcontrol: 0xa2,
  rcontrol: 0xa3,
  alt: 0x12,
  option: 0x12,
  menu: 0x12,
  lalt: 0xa4,
  ralt: 0xa5,
  pause: 0x13,
  capslock: 0x14,
  escape: 0x1b,
  esc: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  insert: 0x2d,
  delete: 0x2e,
  win: 0x5b,
  meta: 0x5b,
  command: 0x5b,
  cmd: 0x5b,
  super: 0x5b,
  numlock: 0x90,
  scrolllock: 0x91,
  printscreen: 0x2c,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
}

export const MODIFIER_KEYS = new Set([
  'shift',
  'lshift',
  'rshift',
  'control',
  'ctrl',
  'lcontrol',
  'rcontrol',
  'alt',
  'option',
  'lalt',
  'ralt',
  'win',
  'meta',
  'command',
  'cmd',
  'super',
])
