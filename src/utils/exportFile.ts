import { mkdirSync, writeFileSync } from 'fs'
import { dirname, extname, isAbsolute, resolve } from 'path'
import { type ClipboardPath, getClipboardPath } from '@anthropic/ink'
import { getOriginalCwd } from '../bootstrap/state.js'
import { getCwd } from './cwd.js'
import { isRemoteWorkspace } from './ultraplanKeyword.js'

export type ExportClipboardOutcome = ClipboardPath | 'none'

/**
 * Official 2.1.327 (#379) `v`: thrown when exporting in refuse mode to an
 * existing file so `/export <name>` keeps the existing file and tells the user
 * to run `/export` to overwrite it, and the dialog can prompt to overwrite.
 */
export class ExportFileExistsError extends Error {
  readonly filepath: string
  constructor(filepath: string) {
    super('the file already exists · run /export to overwrite it')
    this.name = 'ExportFileExistsError'
    this.filepath = filepath
  }
}

/**
 * Official 2.1.327 (#379) + 2.1.328 (#611): reject empty filenames (preventing
 * writing `.txt`), append `.txt` only when no extension is present, and resolve
 * relative to launch dir (in remote workspace) or current working directory.
 */
export function resolveExportFilePath(
  rawFilename: string,
  baseDir?: string,
): string {
  const trimmed = rawFilename.trim()
  if (!trimmed || trimmed === '.txt') {
    throw new Error("Filename can't be empty")
  }
  const finalFilename = extname(trimmed) === '' ? `${trimmed}.txt` : trimmed
  if (isAbsolute(finalFilename)) {
    return finalFilename
  }
  const dir = baseDir ?? (isRemoteWorkspace() ? getOriginalCwd() : getCwd())
  return resolve(dir, finalFilename)
}

/**
 * Official 2.1.327 (#379) `C`: atomic create-only (`flag: 'wx'`) when
 * `mode === 'refuse'` so existing files are never silently overwritten.
 */
export function writeExportFile(
  rawFilename: string,
  content: string,
  mode: 'refuse' | 'overwrite' = 'refuse',
  baseDir?: string,
): string {
  const filepath = resolveExportFilePath(rawFilename, baseDir)
  mkdirSync(dirname(filepath), { recursive: true })
  try {
    writeFileSync(filepath, content, {
      encoding: 'utf-8',
      flag: mode === 'refuse' ? 'wx' : 'w',
      flush: true,
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'EEXIST') {
      throw new ExportFileExistsError(filepath)
    }
    throw error
  }
  return filepath
}

/** Official 2.1.326 #177 (`VWn`): honest clipboard status for SSH/OSC 52/tmux/native. */
const EXPORT_CLIPBOARD_STATUS: Record<ExportClipboardOutcome, string> = {
  native: 'copied to clipboard',
  'tmux-buffer': 'copied to tmux buffer',
  osc52: "sent to your terminal's clipboard",
  none: 'not copied to clipboard',
}

const EXPORT_CLIPBOARD_HINT: Record<ExportClipboardOutcome, string> = {
  native: '',
  'tmux-buffer': ' · paste with prefix + ]',
  osc52: ' · if paste fails, /export to a file',
  none: ' · /export to a file instead',
}

/**
 * Official 2.1.326 #177 (`T` @338828500): format `/export` clipboard completion
 * message honestly over SSH / OSC 52 / tmux instead of always claiming
 * `"Conversation copied to clipboard"`.
 */
export function formatExportClipboardMessage(
  clipboardPath: ExportClipboardOutcome = getClipboardPath(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const isSsh = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY)
  const outcome: ExportClipboardOutcome =
    clipboardPath === 'native' && isSsh ? 'osc52' : clipboardPath
  return `Conversation ${EXPORT_CLIPBOARD_STATUS[outcome]}${EXPORT_CLIPBOARD_HINT[outcome]}`
}
