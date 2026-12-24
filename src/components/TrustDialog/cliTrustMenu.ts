/**
 * Official 2.1.352 (#349): Interactive folder trust menu for `claude remote-control`
 * and `claude ultrareview` that starts focused on No (index 0).
 */
import { emitKeypressEvents } from 'node:readline'
import {
  ACCESSING_CANCEL_LABEL,
  ACCESSING_CONFIRM_LABEL,
  ACCESSING_LAUNCH_WARNING,
  TRUST_DIALOG_SECURITY_GUIDE_URL,
} from './trustDialogCopy.js'

export type CliFolderTrustCommand = 'remote-control' | 'ultrareview'

export type CliFolderTrustMenuOption = {
  value: 'no' | 'yes'
  label: string
}

export const CLI_FOLDER_TRUST_MENU_OPTIONS: readonly CliFolderTrustMenuOption[] =
  [
    { value: 'no', label: ACCESSING_CANCEL_LABEL },
    { value: 'yes', label: ACCESSING_CONFIRM_LABEL },
  ] as const

export const CLI_FOLDER_TRUST_INITIAL_INDEX = 0

export type CliFolderTrustMenuConfig = {
  folderPath: string
  commandName: CliFolderTrustCommand
  options: readonly CliFolderTrustMenuOption[]
  initialIndex: number
  initialSelection: 'no'
  warning: string
  docsUrl: string
}

export function createCliFolderTrustMenuConfig(
  folderPath: string,
  commandName: CliFolderTrustCommand,
): CliFolderTrustMenuConfig {
  return {
    folderPath,
    commandName,
    options: CLI_FOLDER_TRUST_MENU_OPTIONS,
    initialIndex: CLI_FOLDER_TRUST_INITIAL_INDEX,
    initialSelection: 'no',
    warning: ACCESSING_LAUNCH_WARNING,
    docsUrl: TRUST_DIALOG_SECURITY_GUIDE_URL,
  }
}

export function applyCliFolderTrustMenuKey(
  selectedIndex: number,
  key: { name?: string; ctrl?: boolean; sequence?: string },
): { nextIndex: number; decision?: 'yes' | 'no' } {
  const count = CLI_FOLDER_TRUST_MENU_OPTIONS.length
  if (key.ctrl && key.name === 'c') {
    return { nextIndex: 0, decision: 'no' }
  }
  if (key.name === 'escape' || key.name === 'q') {
    return { nextIndex: 0, decision: 'no' }
  }
  if (key.name === 'up' || key.name === 'k') {
    return { nextIndex: (selectedIndex - 1 + count) % count }
  }
  if (key.name === 'down' || key.name === 'j' || key.name === 'tab') {
    return { nextIndex: (selectedIndex + 1) % count }
  }
  if (key.name === 'return' || key.name === 'enter') {
    const choice = CLI_FOLDER_TRUST_MENU_OPTIONS[selectedIndex]?.value ?? 'no'
    return { nextIndex: selectedIndex, decision: choice }
  }
  return { nextIndex: selectedIndex }
}

export async function promptCliFolderTrustMenu(opts: {
  folderPath: string
  commandName: CliFolderTrustCommand
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
}): Promise<boolean> {
  const stdin = opts.stdin ?? process.stdin
  const stdout = opts.stdout ?? process.stdout
  if (!stdin.isTTY || !stdout.isTTY) {
    return false
  }
  const config = createCliFolderTrustMenuConfig(
    opts.folderPath,
    opts.commandName,
  )
  return new Promise<boolean>(resolve => {
    let selectedIndex = config.initialIndex
    let renderedLines = 0
    const wasRaw = stdin.isRaw

    const render = () => {
      if (renderedLines > 0) {
        stdout.write(`\x1b[${renderedLines}A\x1b[J`)
      }
      const lines = [
        `Do you trust the files in this folder?`,
        `  ${config.folderPath}`,
        `${config.warning}`,
        `Security guide: ${config.docsUrl}`,
        ...config.options.map((opt, idx) =>
          idx === selectedIndex ? `❯ ${opt.label}` : `  ${opt.label}`,
        ),
      ]
      renderedLines = lines.length
      stdout.write(`${lines.join('\n')}\n`)
    }

    const cleanup = () => {
      stdin.off('keypress', onKeypress)
      if (typeof stdin.setRawMode === 'function') {
        try {
          stdin.setRawMode(Boolean(wasRaw))
        } catch {
          // ignore raw mode restore failure
        }
      }
      stdin.pause()
    }

    const onKeypress = (
      _str: string,
      key: { name?: string; ctrl?: boolean; sequence?: string } = {},
    ) => {
      const result = applyCliFolderTrustMenuKey(selectedIndex, key)
      selectedIndex = result.nextIndex
      if (result.decision !== undefined) {
        cleanup()
        resolve(result.decision === 'yes')
        return
      }
      render()
    }

    emitKeypressEvents(stdin)
    if (typeof stdin.setRawMode === 'function') {
      try {
        stdin.setRawMode(true)
      } catch {
        // ignore if raw mode unsupported
      }
    }
    stdin.resume()
    stdin.on('keypress', onKeypress)
    render()
  })
}
