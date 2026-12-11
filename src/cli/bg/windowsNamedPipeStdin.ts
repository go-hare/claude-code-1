import { fstatSync } from 'node:fs'

export type UnconnectedStdinProbeResult = {
  isNamedPipeSocket: boolean
  hasUnpiped: boolean
  reason?: string
}

/**
 * Official 2.1.345 (#43) — detect an unconnected Windows named-pipe stdin so
 * `claude --bg` does not crash, `claude -p` warns and proceeds without stdin,
 * and `claude -p --input-format=stream-json` exits cleanly with an error.
 */
export function detectWindowsUnconnectedNamedPipeStdin(opts?: {
  platform?: NodeJS.Platform
  isTTY?: boolean
  fstatFn?: (fd: number) => { isSocket: () => boolean; isFIFO: () => boolean }
  readProbeFn?: (fd: number) => void
}): UnconnectedStdinProbeResult {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'win32') {
    return { isNamedPipeSocket: false, hasUnpiped: false }
  }
  const isTTY = opts?.isTTY ?? Boolean(process.stdin.isTTY)
  if (isTTY) {
    return { isNamedPipeSocket: false, hasUnpiped: false }
  }
  try {
    const fstatFn = opts?.fstatFn ?? ((fd: number) => fstatSync(fd))
    const st = fstatFn(0)
    const isNamedPipeSocket = st.isSocket() || st.isFIFO()
    if (!isNamedPipeSocket) {
      return { isNamedPipeSocket: false, hasUnpiped: false }
    }
    if (opts?.readProbeFn) {
      try {
        opts.readProbeFn(0)
      } catch (probeErr) {
        const code =
          probeErr && typeof probeErr === 'object' && 'code' in probeErr
            ? String((probeErr as { code?: unknown }).code)
            : ''
        if (
          code === 'ENOTCONN' ||
          code === 'EPIPE' ||
          code === 'EINVAL' ||
          code === 'EBADF' ||
          code === 'EOF'
        ) {
          return {
            isNamedPipeSocket: true,
            hasUnpiped: true,
            reason: code,
          }
        }
      }
    }
    return { isNamedPipeSocket: true, hasUnpiped: false }
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : ''
    if (
      code === 'ENOTCONN' ||
      code === 'EPIPE' ||
      code === 'EINVAL' ||
      code === 'EBADF' ||
      code === 'EOF' ||
      code === 'ENXIO'
    ) {
      return {
        isNamedPipeSocket: true,
        hasUnpiped: true,
        reason: code,
      }
    }
    return { isNamedPipeSocket: false, hasUnpiped: false }
  }
}

export function classifyUnconnectedNamedPipeStdinAction(
  args: readonly string[],
  probe: UnconnectedStdinProbeResult,
): 'none' | 'bg-ignore' | 'print-warn' | 'stream-json-error' {
  if (!probe.hasUnpiped) return 'none'
  const hasBg = args.includes('--bg') || args.includes('--background')
  if (hasBg) return 'bg-ignore'
  const hasPrint = args.includes('-p') || args.includes('--print')
  if (!hasPrint) return 'none'
  const hasStreamJsonInput = args.some((a, i) => {
    if (a === '--input-format=stream-json') return true
    return a === '--input-format' && args[i + 1] === 'stream-json'
  })
  return hasStreamJsonInput ? 'stream-json-error' : 'print-warn'
}
