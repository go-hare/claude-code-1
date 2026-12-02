import { basename } from 'path'
import React from 'react'
import { logError } from 'src/utils/log.js'
import { useDebounceCallback } from 'usehooks-ts'
import { KeyboardEvent } from '@anthropic/ink'
import type { ParsedKey } from '@anthropic/ink'
import {
  asReadableImagePath,
  getImageFromClipboard,
  isImageFilePath,
  PASTE_THRESHOLD,
  tryReadImageFromPath,
} from '../utils/imagePaste.js'
import type { ImageDimensions } from '../utils/imageResizer.js'
import { getPlatform } from '../utils/platform.js'
import {
  getActiveSessionFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
  type Session,
} from '../utils/sessionRoot.js'

const CLIPBOARD_CHECK_DEBOUNCE_MS = 50
/**
 * densable UZr only clears pending after paste actually finishes (finally /
 * maybeReplayReturn). Keep a high safety ceiling so slow image disk reads do
 * not free Enter early (review: 2s was too short for large screenshots).
 * Hung clipboard still must not swallow Enter forever.
 */
const PASTE_PENDING_SAFETY_MS = 30_000

type PasteHandlerProps = {
  onPaste?: (text: string) => void
  /** Official densable d7r: underlying KeyboardEvent handler after paste guards. */
  handleKeyDown: (event: KeyboardEvent) => void
  /** Official 2.1.328 #601 (`keepsImagePaths`): when true (e.g. `!` bash mode), keep pasted image paths as plain text instead of turning them into attachments. */
  keepsImagePaths?: () => boolean
  onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void
  /** Official 2.1.326 #147 (`onImageReadStart`): invoked synchronously when an async image paste begins so the caller can anchor cursor position before user types. */
  onImageReadStart?: () => void
}

/**
 * Official densable 2.1.210 `d7r`:
 *   { handleKeyDown, handlePaste, isPasting } = d7r({ onPaste, handleKeyDown, onImagePaste })
 *
 * - handlePaste(PasteEvent): bracketed paste → image paths / clipboard / onPaste
 * - handleKeyDown wraps typed keys: swallow return while pasting; large
 *   non-bracketed key payloads (>pkt=800) route as paste
 * - empty paste → clipboard image (macOS/WSL official; Windows LOCAL)
 * - mid-paste Enter deferred then replayed via `_()` after text paste
 *
 * Fork hardening: pastePending must never stick forever — that silently
 * swallows every subsequent Enter (onSubmit never runs).
 */
const SPACE_BEFORE_PATH_RE = / (?=["']?(?:\/|[A-Za-z]:\\))/
const UNQUOTED_PATH_RE =
  /^(?:\/(?!\/)[^ \r\\/]*(?:\\.[^ \r\\/]*)*\/|[A-Za-z]:\\|\\\\)[^\r]*$/
const QUOTED_PATH_RE = /^(["'])(?:\/[^/\r]+\/|[A-Za-z]:\\|\\\\)[^\r]*\1$/
const UNESCAPED_SPACE_RE = /[^\\] /

export function splitPastedLinesForImages(pastedText: string): {
  lines: string[]
  imagePaths: string[]
} {
  const lines: string[] = []
  const imagePaths: string[] = []
  for (const rawLine of pastedText.split('\n')) {
    const parts = rawLine.split(SPACE_BEFORE_PATH_RE).filter(p => p.trim())
    if (
      parts.length > 1 &&
      !parts.every(part => {
        const trimmed = part.trim()
        return (
          QUOTED_PATH_RE.test(trimmed) ||
          (UNQUOTED_PATH_RE.test(trimmed) &&
            (!UNESCAPED_SPACE_RE.test(trimmed) || isImageFilePath(trimmed)))
        )
      })
    ) {
      lines.push(rawLine)
      continue
    }
    for (const part of parts) {
      lines.push(part)
      if (isImageFilePath(part)) {
        imagePaths.push(part)
      }
    }
  }
  return { lines, imagePaths }
}

const imageReadStartListenersBySession = new RootSessionSlot<
  Map<() => void, Session | undefined>
>(() => new Map())

function getImageReadStartListeners(): Map<() => void, Session | undefined> {
  return imageReadStartListenersBySession.of(getBootstrapSession())
}

/**
 * #147 (2.1.326): subscribe to synchronous notifications when an async image
 * read (clipboard or pasted file path) begins, so PromptInput can snapshot the
 * cursor anchor before subsequent keystrokes arrive.
 */
export function subscribeImageReadStart(listener: () => void): () => void {
  const listeners = getImageReadStartListeners()
  listeners.set(listener, getActiveSessionFromAls())
  return () => {
    listeners.delete(listener)
  }
}

function notifyImageReadStart(cb?: () => void): void {
  cb?.()
  for (const [listener, captured] of getImageReadStartListeners()) {
    if (captured !== undefined && getActiveSessionFromAls() !== captured) {
      runWithSession(captured, listener)
    } else {
      listener()
    }
  }
}

export function usePasteHandler({
  onPaste,
  handleKeyDown: innerHandleKeyDown,
  keepsImagePaths,
  onImagePaste,
  onImageReadStart,
}: PasteHandlerProps): {
  handleKeyDown: (event: KeyboardEvent) => void
  handlePaste: (event: { text: string; preventDefault: () => void }) => void
  isPasting: boolean
} {
  const [isPasting, setIsPasting] = React.useState(false)
  const isMountedRef = React.useRef(true)
  // Official d7r: l.current = paste pending; c.current = deferred return key modifiers
  const pastePendingRef = React.useRef(false)
  // Official 2.1.326 #143: preserve shift/meta/option/ctrl modifiers on a Return
  // key that arrived while paste was settling so Shift+Enter / Option+Enter adds
  // a newline instead of submitting the prompt.
  const deferredReturnRef = React.useRef<{
    ctrl: boolean
    meta: boolean
    shift: boolean
    option: boolean
    super: boolean
    fn: boolean
  } | null>(null)
  const pastePendingSinceRef = React.useRef(0)
  const safetyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  )
  const innerKeyDownRef = React.useRef(innerHandleKeyDown)
  innerKeyDownRef.current = innerHandleKeyDown

  // Official densable empty-paste → clipboard image: macOS / WSL.
  // LOCAL: also enable on native Windows — terminals often deliver empty
  // bracketed paste for Ctrl+V image, and imagePaste.ts has a win32 path.
  // Explicit image paste key remains alt+v on Windows (ctrl+v is system paste).
  const isMacOS = React.useMemo(() => getPlatform() === 'macos', [])
  const isWsl = React.useMemo(() => getPlatform() === 'wsl', [])
  const isWindows = React.useMemo(() => getPlatform() === 'windows', [])
  const isLinux = React.useMemo(() => getPlatform() === 'linux', [])
  const canClipboardImage = isMacOS || isWsl || isWindows || isLinux

  React.useEffect(() => {
    return () => {
      isMountedRef.current = false
      if (safetyTimerRef.current) {
        clearTimeout(safetyTimerRef.current)
        safetyTimerRef.current = null
      }
    }
  }, [])

  const clearSafetyTimer = React.useCallback(() => {
    if (safetyTimerRef.current) {
      clearTimeout(safetyTimerRef.current)
      safetyTimerRef.current = null
    }
  }, [])

  /** Always clear pending refs (even if unmounted); setState only when mounted. */
  const finishPaste = React.useCallback(() => {
    pastePendingRef.current = false
    deferredReturnRef.current = null
    pastePendingSinceRef.current = 0
    clearSafetyTimer()
    if (isMountedRef.current) {
      setIsPasting(false)
    }
  }, [clearSafetyTimer])

  const markPastePending = React.useCallback(() => {
    pastePendingRef.current = true
    pastePendingSinceRef.current = Date.now()
    clearSafetyTimer()
    // Hard upper bound so a hung clipboard/image path cannot swallow Enter forever.
    safetyTimerRef.current = setTimeout(() => {
      if (pastePendingRef.current) {
        pastePendingRef.current = false
        deferredReturnRef.current = null
        pastePendingSinceRef.current = 0
        if (isMountedRef.current) {
          setIsPasting(false)
        }
      }
    }, PASTE_PENDING_SAFETY_MS)
  }, [clearSafetyTimer])

  const checkClipboardForImageImpl = React.useCallback(() => {
    if (!onImagePaste) {
      finishPaste()
      return
    }
    if (!isMountedRef.current) {
      finishPaste()
      return
    }

    void getImageFromClipboard()
      .then(imageData => {
        if (imageData && isMountedRef.current) {
          onImagePaste(
            imageData.base64,
            imageData.mediaType,
            undefined,
            imageData.dimensions,
          )
        }
      })
      .catch(error => {
        if (isMountedRef.current) {
          logError(error as Error)
        }
      })
      .finally(() => {
        finishPaste()
      })
  }, [onImagePaste, finishPaste])

  const checkClipboardForImage = useDebounceCallback(
    checkClipboardForImageImpl,
    CLIPBOARD_CHECK_DEBOUNCE_MS,
  )

  /**
   * Official d7r `g(w)`:
   *   if (onPaste) onPaste(w)
   *   else innerHandleKeyDown(new KeyboardEvent({ sequence:w, name:undefined }))
   */
  const deliverText = React.useCallback(
    (text: string) => {
      if (onPaste) {
        onPaste(text)
        return
      }
      const pasteKey: ParsedKey = {
        kind: 'key',
        name: undefined,
        sequence: text,
        raw: text,
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        super: false,
        fn: false,
      }
      innerKeyDownRef.current(new KeyboardEvent(pasteKey))
    },
    [onPaste],
  )

  /**
   * Official d7r `_()`: after text paste, re-fire return if Enter arrived mid-paste.
   * Clears pastePending inside the timeout (same tick semantics as densable).
   */
  const maybeReplayReturn = React.useCallback(() => {
    clearSafetyTimer()
    if (isMountedRef.current) {
      setIsPasting(false)
    }
    // Defer so React state for the pasted text commits first.
    setTimeout(() => {
      // Official: l.current = !1 always; then if c.current → replay return with preserved modifiers (#143)
      pastePendingRef.current = false
      pastePendingSinceRef.current = 0
      if (!isMountedRef.current) {
        deferredReturnRef.current = null
        return
      }
      const deferred = deferredReturnRef.current
      if (!deferred) return
      deferredReturnRef.current = null
      const returnKey: ParsedKey = {
        kind: 'key',
        name: 'return',
        sequence: '\r',
        raw: '\r',
        ctrl: deferred.ctrl,
        meta: deferred.meta,
        shift: deferred.shift,
        option: deferred.option,
        super: deferred.super,
        fn: deferred.fn,
      }
      innerKeyDownRef.current(new KeyboardEvent(returnKey))
    }, 0)
  }, [clearSafetyTimer])

  const processPastedText = React.useCallback(
    (rawText: string) => {
      markPastePending()
      try {
        const pastedText = rawText.replace(/\[I$/, '').replace(/\[O$/, '')

        // Empty bracketed paste → clipboard image (macOS/WSL official; Windows LOCAL).
        if (pastedText.length === 0 && canClipboardImage && onImagePaste) {
          notifyImageReadStart(onImageReadStart)
          checkClipboardForImage()
          return
        }

        const { lines, imagePaths } = splitPastedLinesForImages(pastedText)

        // Official 2.1.328 #601 + Gold 334 #72 (`MVn`): when keepsImagePaths()
        // is true (e.g. `!` bash mode), or when none of the candidate paths is
        // readable (`asReadableImagePath` rejects URLs and relative paths like
        // `dir/foo.png`), deliver text synchronously and replay deferred Return.
        if (
          onImagePaste &&
          !keepsImagePaths?.() &&
          imagePaths.some(p => asReadableImagePath(p) !== null)
        ) {
          notifyImageReadStart(onImageReadStart)
          const isTempScreenshot =
            /\/TemporaryItems\/.*screencaptureui.*\/Screenshot/i.test(
              pastedText,
            )

          void Promise.all(
            imagePaths.map(imagePath => tryReadImageFromPath(imagePath)),
          )
            .then(results => {
              if (!isMountedRef.current) {
                finishPaste()
                return
              }

              const validImages = results.filter(
                (r): r is NonNullable<typeof r> => r !== null,
              )

              if (validImages.length > 0) {
                for (const imageData of validImages) {
                  const filename = basename(imageData.path)
                  onImagePaste(
                    imageData.base64,
                    imageData.mediaType,
                    filename,
                    imageData.dimensions,
                    imageData.path,
                  )
                }
                const nonImageLines = lines.filter(
                  line => !isImageFilePath(line),
                )
                if (nonImageLines.length > 0) {
                  deliverText(nonImageLines.join('\n'))
                }
                finishPaste()
              } else if (isTempScreenshot && isMacOS) {
                checkClipboardForImage()
              } else {
                try {
                  deliverText(pastedText)
                } finally {
                  finishPaste()
                }
              }
            })
            .catch(error => {
              if (isMountedRef.current) {
                logError(error as Error)
                try {
                  deliverText(pastedText)
                } finally {
                  finishPaste()
                }
              } else {
                finishPaste()
              }
            })
          return
        }

        // Official: g(x), _() — text paste may re-fire return that arrived mid-paste.
        // pastePending is cleared inside maybeReplayReturn's timeout (not here).
        try {
          deliverText(pastedText)
        } catch (error) {
          logError(error as Error)
          finishPaste()
          return
        }
        maybeReplayReturn()
      } catch (error) {
        logError(error as Error)
        finishPaste()
      }
    },
    [
      canClipboardImage,
      checkClipboardForImage,
      deliverText,
      finishPaste,
      isMacOS,
      keepsImagePaths,
      markPastePending,
      maybeReplayReturn,
      onImagePaste,
      onImageReadStart,
    ],
  )

  // Official d7r handlePaste S(w)
  const handlePaste = React.useCallback(
    (event: { text: string; preventDefault: () => void }) => {
      event.preventDefault()
      if (isMountedRef.current) {
        setIsPasting(true)
      }
      processPastedText(event.text)
    },
    [processPastedText],
  )

  // Official d7r handleKeyDown b(w):
  //   if (l.current && w.key === "return") { prevent; c.current = true; return }
  //   if ((onPaste||onImagePaste) && !ctrl && !meta && w.key.length > pkt && !defaultPrevented)
  //     → treat as paste
  //   else inner(w)
  const handleKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      // Stuck-pending safety: if async paste never finished, release Enter.
      if (
        pastePendingRef.current &&
        pastePendingSinceRef.current > 0 &&
        Date.now() - pastePendingSinceRef.current > PASTE_PENDING_SAFETY_MS
      ) {
        finishPaste()
      }

      // Official densable uses event.key === "return" (KeyboardEvent.key from fag).
      // 2.1.326 #143: capture modifier flags so Shift+Enter / Option+Enter right
      // after a paste replays as a newline rather than submitting the prompt.
      if (pastePendingRef.current && event.key === 'return') {
        event.preventDefault()
        deferredReturnRef.current = {
          ctrl: Boolean(event.ctrl),
          meta: Boolean(event.meta),
          shift: Boolean(event.shift),
          option: Boolean(event.meta),
          super: false,
          fn: false,
        }
        return
      }
      // Non-bracketed large payload → treat as paste (official pkt=800).
      if (
        (onPaste || onImagePaste) &&
        !event.ctrl &&
        !event.meta &&
        event.key.length > PASTE_THRESHOLD &&
        !event.defaultPrevented
      ) {
        event.preventDefault()
        if (isMountedRef.current) {
          setIsPasting(true)
        }
        processPastedText(event.key)
        return
      }
      innerHandleKeyDown(event)
    },
    [finishPaste, innerHandleKeyDown, onImagePaste, onPaste, processPastedText],
  )

  return {
    handleKeyDown,
    handlePaste,
    isPasting,
  }
}
