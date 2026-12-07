/**
 * Official 2.1.335 (#23) `Bps` / `jps` / `Mo` / `Fo` / `Lo` / `Oo`
 * (`chunk-ban7p5s1.js@59500-64800`):
 *
 * Unwrap published/restored full-document HTML skeletons before republishing
 * WITHOUT silently dropping user edits to the built-in `<style>` block or
 * `<body>` attributes.
 */

const DOCTYPE = '<!doctype html>'
const HTML_OPEN = '<html'
const DOC_PREFIX = DOCTYPE + HTML_OPEN
const DOCTYPE_RE = /^<!doctype html>/i
const VIEWPORT_COVER_META =
  '<meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">'
const VIEWPORT_PLAIN_META =
  '<meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1">'
const HEAD_BODY_CLOSE_OPEN = '</head><body>\n'
const BODY_HTML_CLOSE = '\n</body></html>'
const LANG_RE = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/
const META_TOKEN_RE = /([^\t\n\f\r =,]+)[^=,]*[\t\n\f\r =]*([^\t\n\f\r =,]*)/g
const MAX_NESTING_LEVELS = 8

const SHARED_BUILTIN_ARTIFACT_STYLE =
  'body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#000}img{max-width:100%}[hidden]:not([hidden=until-found i]){display:none!important}'

/** Official 2.1.337 (`chunk-ban7p5s1.js@40520` `Ha`): plain built-in stylesheet (no viewport-fit=cover). */
export const DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE = `:root{color-scheme:light}${SHARED_BUILTIN_ARTIFACT_STYLE}`

/** Official 2.1.337 (`chunk-ban7p5s1.js@40520` `Ua`): default cover-mode built-in stylesheet with safe-area insets. */
export const DEFAULT_BUILTIN_ARTIFACT_STYLE = `:root{color-scheme:light;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}html{scroll-padding-top:env(safe-area-inset-top,0px)}${SHARED_BUILTIN_ARTIFACT_STYLE}`

/** Legacy compact stylesheet recognized during unwrap for backwards compatibility. */
const LEGACY_COMPACT_ARTIFACT_STYLE =
  'html,body{margin:0;padding:0;min-height:100%}'

const HOISTED_FRAME_COMMENT_RE =
  /^(?:\/?(?:frame-runtime|chart-runtime)\b|claude-(?:mermaid|hljs)-runtime-(?:begin|end)\b|artifact-frame\b|hoisted\b)/i

function isKnownHoistedFrameComment(comment: string): boolean {
  const trimmed = comment.trimEnd()
  if (
    !trimmed.startsWith('<!--') ||
    !trimmed.endsWith('-->') ||
    trimmed.length < 7
  ) {
    return false
  }
  const inner = trimmed.slice(4, -3)
  if (
    inner.startsWith('>') ||
    inner.startsWith('->') ||
    inner.includes('-->') ||
    inner.includes('--!>') ||
    inner.includes('<!--') ||
    inner.endsWith('<!-')
  ) {
    return false
  }
  return HOISTED_FRAME_COMMENT_RE.test(inner.trim())
}

export type UnwrapSkeletonResult = {
  body: string
  unwrapped: boolean
  lang?: string
  cover?: boolean
  hoistedCommentsDropped?: boolean
  preservedEditsReason?: 'edited_style' | 'edited_body_attrs' | 'edited_head'
}

function findTagClose(html: string, startIndex: number): number {
  let quote: string | null = null
  for (let i = startIndex; i < html.length; i++) {
    const ch = html[i]!
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i + 1
    }
  }
  return -1
}

function parseTagAttributes(
  html: string,
  start: number,
  end: number,
): Map<string, string> {
  const attrs = new Map<string, string>()
  const limit = end - 1
  let i = start
  for (;;) {
    while (i < limit && /[\t\n\f\r /]/.test(html[i]!)) i++
    if (i >= limit) return attrs
    let name = ''
    while (i < limit && !/[\t\n\f\r /=>]/.test(html[i]!)) {
      name += html[i]!.toLowerCase()
      i++
    }
    while (i < limit && /[\t\n\f\r ]/.test(html[i]!)) i++
    let value = ''
    if (i < limit && html[i] === '=') {
      i++
      while (i < limit && /[\t\n\f\r ]/.test(html[i]!)) i++
      const q = html[i]
      if (i < limit && (q === '"' || q === "'")) {
        const close = html.indexOf(q, i + 1)
        if (close < 0 || close >= limit) return attrs
        value = html.slice(i + 1, close)
        i = close + 1
      } else {
        const valStart = i
        while (i < limit && !/[\t\n\f\r >]/.test(html[i]!)) i++
        value = html.slice(valStart, i)
      }
    }
    if (name && !attrs.has(name)) {
      attrs.set(name, value)
    }
  }
}

export function hasViewportCover(content: string): boolean {
  let fit = ''
  for (const [, key = '', val = ''] of content.matchAll(META_TOKEN_RE)) {
    if (key.toLowerCase() === 'viewport-fit') {
      fit = val.toLowerCase()
    }
  }
  return fit === 'cover'
}

export function startsWithArtifactDoctype(html: string): boolean {
  return DOCTYPE_RE.test(html) && html.startsWith(HTML_OPEN, DOCTYPE.length)
}

/**
 * Official `Mo(e, s)`: strip trailing whitespace, hoisted HTML comments,
 * `</html>`, and `</body>` cleanly, returning the exact body end index.
 */
export function stripClosingBodyAndHtml(
  html: string,
  bodyStart: number,
): { bodyEnd: number; commentsDropped: boolean } | null {
  let commentsDropped = false
  let end = html.length
  let seenHtmlClose = false
  for (;;) {
    while (end > bodyStart && '\t\n\f\r '.includes(html[end - 1]!)) {
      end--
    }
    if (html.endsWith('-->', end)) {
      const open = html.lastIndexOf('<!--', end - 7)
      if (open < bodyStart) return null
      const comment = html.slice(open, end)
      if (!isKnownHoistedFrameComment(comment)) return null
      commentsDropped = true
      end = open
    } else if (
      !seenHtmlClose &&
      end - bodyStart >= 7 &&
      html.endsWith('</html>', end)
    ) {
      seenHtmlClose = true
      end -= 7
    } else if (
      seenHtmlClose &&
      end - bodyStart >= 7 &&
      html.endsWith('</body>', end)
    ) {
      const bodyEnd = end - 7
      if (commentsDropped) {
        const danglingOpen = html.lastIndexOf('<!--', bodyEnd)
        if (
          danglingOpen >= bodyStart &&
          html.lastIndexOf('-->', bodyEnd) < danglingOpen + 4
        ) {
          return null
        }
      }
      return { bodyEnd, commentsDropped }
    } else {
      return null
    }
  }
}

/**
 * Official `jps(e)` with built-in style & body-attribute edit preservation (#23):
 * Unwraps a restored full-document skeleton ONLY when the built-in `<style>`
 * matches an expected built-in stylesheet (or is empty) AND `<body>` has no
 * user-added attributes (such as `class="..."`, `style="..."`, `data-*`).
 * If the user edited the built-in `<style>` or `<body>` attributes after
 * restoring the missing source file, returns `unwrapped: false` with the
 * intact HTML so republishing preserves those edits instead of dropping them.
 */
export function unwrapPublishedHtmlSkeleton(
  html: string,
  opts?: { knownBuiltInStyles?: readonly string[] },
): UnwrapSkeletonResult {
  if (!startsWithArtifactDoctype(html)) {
    return { body: html, unwrapped: false }
  }
  const normalized = html.startsWith(DOCTYPE)
    ? html
    : DOCTYPE + html.slice(DOCTYPE.length)

  const headMatch = normalized.match(
    /^<!doctype html><html(?=[\t\n\f\r >])([^>]*)><head(?=[\t\n\f\r >])[^>]*>/,
  )
  if (headMatch?.[1] === undefined) {
    return { body: html, unwrapped: false }
  }
  const htmlTagClose = DOC_PREFIX.length + headMatch[1].length + 1
  if (
    findTagClose(normalized, DOC_PREFIX.length) !== htmlTagClose ||
    findTagClose(normalized, htmlTagClose + 5) !== headMatch[0].length
  ) {
    return { body: html, unwrapped: false }
  }

  const headCloseIdx = normalized.indexOf('</head><body', headMatch[0].length)
  if (headCloseIdx === -1) {
    return { body: html, unwrapped: false }
  }

  const headInner = normalized.slice(headMatch[0].length, headCloseIdx)
  const headParts = headInner.match(
    /^<meta[\t\n\f\r ]+charset="?utf8"?(?=[\t\n\f\r >"])[^>]*>(<meta[\t\n\f\r ]+name="?viewport"?(?=[\t\n\f\r >"])[^>]*>)<style(?:[\t\n\f\r ][^>]*)?>([\s\S]*)<\/style>$/,
  )
  if (
    headParts?.[1] === undefined ||
    headParts[2] === undefined ||
    /<\/style/i.test(headParts[2])
  ) {
    return { body: html, unwrapped: false, preservedEditsReason: 'edited_head' }
  }

  // Validate each head tag closes cleanly (no injected tags/attributes spanning `>`).
  let cursor = headMatch[0].length
  for (const prefix of ['<meta', '<meta', '<style']) {
    const close = normalized.indexOf('>', cursor + prefix.length) + 1
    if (
      !normalized.startsWith(prefix, cursor) ||
      findTagClose(normalized, cursor + prefix.length) !== close
    ) {
      return {
        body: html,
        unwrapped: false,
        preservedEditsReason: 'edited_head',
      }
    }
    cursor = close
  }

  // Check if user edited the built-in <style> tag or its content (#23).
  const styleContent = headParts[2]
  const allowedStyles = opts?.knownBuiltInStyles ?? [
    '',
    DEFAULT_BUILTIN_ARTIFACT_STYLE,
    DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE,
    LEGACY_COMPACT_ARTIFACT_STYLE,
  ]
  const styleTagSlice = normalized.slice(
    headMatch[0].length + headInner.indexOf('<style'),
    headCloseIdx,
  )
  const styleHasAttrs = /^<style[\t\n\f\r ]+[^>]+>/.test(styleTagSlice)
  if (
    styleHasAttrs ||
    !allowedStyles.some(known => known.trim() === styleContent.trim())
  ) {
    return {
      body: html,
      unwrapped: false,
      preservedEditsReason: 'edited_style',
    }
  }

  // Check if user edited <body> attributes (#23).
  const bodyAttrStart = headCloseIdx + 12 // length of '</head><body'
  const bodyTagClose = findTagClose(normalized, bodyAttrStart)
  if (bodyTagClose < 0) {
    return { body: html, unwrapped: false }
  }
  const bodyAttrSlice = normalized.slice(bodyAttrStart, bodyTagClose - 1)
  if (!/^(?:[\t\n\f\r ][^>]*)?$/.test(bodyAttrSlice)) {
    return { body: html, unwrapped: false }
  }
  if (bodyAttrSlice.trim().length > 0) {
    return {
      body: html,
      unwrapped: false,
      preservedEditsReason: 'edited_body_attrs',
    }
  }

  let bodyStart = bodyTagClose
  if (normalized[bodyStart] === '\n') bodyStart++
  const closing = stripClosingBodyAndHtml(normalized, bodyStart)
  if (!closing) {
    return { body: html, unwrapped: false }
  }
  let bodyEnd = closing.bodyEnd
  if (bodyEnd > bodyStart && normalized[bodyEnd - 1] === '\n') {
    bodyEnd--
  }

  const langMatch = headMatch[1].match(/[\t\n\f\r ]lang="([^"]*)"/)?.[1]
  const viewportAttrs = parseTagAttributes(headParts[1], 5, headParts[1].length)
  return {
    body: normalized.slice(bodyStart, bodyEnd),
    unwrapped: true,
    ...(langMatch !== undefined && LANG_RE.test(langMatch)
      ? { lang: langMatch }
      : {}),
    cover: hasViewportCover(viewportAttrs.get('content') ?? ''),
    ...(closing.commentsDropped ? { hoistedCommentsDropped: true } : {}),
  }
}

export function isFullHtmlDocument(html: string): boolean {
  return (
    startsWithArtifactDoctype(html) ||
    /^\s*(?:<!doctype\s+html\b|<html(?=[\t\n\f\r >]))/i.test(html)
  )
}

/**
 * Official `Oo(e, s, o)`: wrap a body fragment in the canonical published
 * artifact skeleton (`Ha` when `cover === false`, `Ua` with safe-area insets
 * when `cover !== false`).
 */
export function wrapPublishedHtmlSkeleton(
  body: string,
  opts?: { lang?: string; cover?: boolean; style?: string },
): string {
  const langAttr =
    opts?.lang !== undefined && LANG_RE.test(opts.lang)
      ? ` lang="${opts.lang}"`
      : ''
  const isCover = opts?.cover !== false
  const meta = isCover ? VIEWPORT_COVER_META : VIEWPORT_PLAIN_META
  const defaultStyle = isCover
    ? DEFAULT_BUILTIN_ARTIFACT_STYLE
    : DEFAULT_BUILTIN_ARTIFACT_PLAIN_STYLE
  const style = `<style>${opts?.style ?? defaultStyle}</style>`
  return `${DOC_PREFIX}${langAttr}><head>${meta}${style}${HEAD_BODY_CLOSE_OPEN}${body}${BODY_HTML_CLOSE}`
}

/**
 * Official `Bps` / `Fo`: prepare HTML content for republishing, unwrapping
 * up to `MAX_NESTING_LEVELS` unmodified built-in wrappers while leaving any
 * document with user-edited `<style>` or `<body>` attributes intact.
 */
export function prepareHtmlForRepublish(
  html: string,
  opts?: { knownBuiltInStyles?: readonly string[] },
): UnwrapSkeletonResult {
  let current = html
  let unwrapped = false
  let lang: string | undefined
  let cover: boolean | undefined
  let hoistedCommentsDropped = false
  let preservedEditsReason: UnwrapSkeletonResult['preservedEditsReason']

  for (let depth = 0; depth < MAX_NESTING_LEVELS; depth++) {
    const res = unwrapPublishedHtmlSkeleton(current, opts)
    if (!res.unwrapped) {
      if (res.preservedEditsReason !== undefined) {
        preservedEditsReason = res.preservedEditsReason
      }
      break
    }
    unwrapped = true
    current = res.body
    lang = res.lang ?? lang
    cover = res.cover ?? cover
    if (res.hoistedCommentsDropped) hoistedCommentsDropped = true
  }

  return {
    body: current,
    unwrapped,
    ...(lang !== undefined ? { lang } : {}),
    ...(cover !== undefined ? { cover } : {}),
    ...(hoistedCommentsDropped ? { hoistedCommentsDropped: true } : {}),
    ...(preservedEditsReason !== undefined ? { preservedEditsReason } : {}),
  }
}
