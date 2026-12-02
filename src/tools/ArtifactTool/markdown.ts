import { createHash } from 'crypto'
import { basename } from 'path'
import { marked, type Tokens } from 'marked'
import { type DefaultTreeAdapterTypes, parseFragment, serialize } from 'parse5'

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

export const HLJS_CSS_URL =
  'https://unpkg.com/@highlightjs/cdn-assets@11.10.0/styles/github.min.css'
export const HLJS_CSS_INTEGRITY =
  'sha384-eFTL69TLRZTkNfYZOLM+G04821K1qZao/4QLJbet1pP4tcF+fdXq/9CdqAbWRl/L'
export const HLJS_JS_URL =
  'https://unpkg.com/@highlightjs/cdn-assets@11.10.0/highlight.min.js'
export const HLJS_JS_INTEGRITY =
  'sha384-GdEWAbCjn+ghjX0gLx7/N1hyTVmPAjdC2OvoAA0RyNcAOhqwtT8qnbCxWle2+uJX'
export const MERMAID_JS_URL =
  'https://unpkg.com/mermaid@11.4.1/dist/mermaid.min.js'
export const MERMAID_JS_INTEGRITY =
  'sha384-rbtjAdnIQE/aQJGEgXrVUlMibdfTSa4PQju4HDhN3sR2PmaKFzhEafuePsl9H/9I'

const ALLOWED_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'input',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'u',
  'ul',
  'var',
  'wbr',
])

const DROP_WITH_SUBTREE_TAGS = new Set([
  'applet',
  'audio',
  'base',
  'button',
  'canvas',
  'embed',
  'form',
  'frame',
  'frameset',
  'head',
  'iframe',
  'link',
  'math',
  'meta',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'option',
  'plaintext',
  'portal',
  'script',
  'select',
  'source',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'track',
  'video',
  'xmp',
])

const GLOBAL_ALLOWED_ATTRS = new Set(['id', 'title', 'dir', 'lang', 'align'])
const CLASS_ALLOWED_TAGS = new Set([
  'code',
  'pre',
  'div',
  'span',
  'p',
  'table',
  'th',
  'td',
  'ul',
  'ol',
  'li',
])
const SAFE_CLASS_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9_+-]{0,63}$/
const SAFE_DIMENSION_RE = /^\d{1,5}%?$/
const SAFE_INT_RE = /^\d{1,5}$/
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/i

// Strip ASCII control characters and whitespace when checking URL schemes
// (browsers ignore control chars / tabs / newlines inside schemes).
function normalizeUrlForSchemeCheck(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code > 0x20 && code !== 0x7f) {
      out += raw[i]
    }
  }
  return out
}

function isSafeLinkUrl(raw: string): boolean {
  const normalized = normalizeUrlForSchemeCheck(raw)
  if (!normalized) return false
  if (
    normalized.startsWith('//') ||
    normalized.startsWith('\\') ||
    normalized.startsWith('/\\')
  ) {
    return false
  }
  if (normalized.startsWith('#')) return true
  const colonIdx = normalized.indexOf(':')
  if (colonIdx === -1) return true
  const firstDelimiter = normalized.search(/[/?#]/)
  if (firstDelimiter !== -1 && colonIdx > firstDelimiter) {
    // Relative path with a colon after a slash/query/hash
    return true
  }
  const scheme = normalized.slice(0, colonIdx + 1).toLowerCase()
  return scheme === 'http:' || scheme === 'https:' || scheme === 'mailto:'
}

function isSafeImageUrl(raw: string): boolean {
  const normalized = normalizeUrlForSchemeCheck(raw)
  if (!normalized) return false
  if (
    normalized.startsWith('//') ||
    normalized.startsWith('\\') ||
    normalized.startsWith('/\\')
  ) {
    return false
  }
  if (SAFE_DATA_IMAGE_RE.test(raw.trim())) return true
  const colonIdx = normalized.indexOf(':')
  if (colonIdx === -1) return true
  const firstDelimiter = normalized.search(/[/?#]/)
  if (firstDelimiter !== -1 && colonIdx > firstDelimiter) {
    return true
  }
  const scheme = normalized.slice(0, colonIdx + 1).toLowerCase()
  return scheme === 'http:' || scheme === 'https:'
}

function isElementNode(
  node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node && 'attrs' in node
}

function isTextNode(
  node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.TextNode {
  return node.nodeName === '#text'
}

function sanitizeElementAttrs(
  tag: string,
  attrs: DefaultTreeAdapterTypes.Element['attrs'],
  parentTag?: string,
): DefaultTreeAdapterTypes.Element['attrs'] {
  if (tag === 'input') {
    const out: DefaultTreeAdapterTypes.Element['attrs'] = [
      { name: 'type', value: 'checkbox' },
      { name: 'disabled', value: '' },
    ]
    if (attrs.some(a => !a.namespace && a.name.toLowerCase() === 'checked')) {
      out.push({ name: 'checked', value: '' })
    }
    return out
  }

  const out: DefaultTreeAdapterTypes.Element['attrs'] = []
  let hasBlankTarget = false

  for (const attr of attrs) {
    if (attr.namespace) continue
    const name = attr.name.toLowerCase()
    if (name.startsWith('on') || name === 'style') continue

    if (GLOBAL_ALLOWED_ATTRS.has(name)) {
      if (name === 'dir') {
        const lower = attr.value.toLowerCase()
        if (lower === 'ltr' || lower === 'rtl' || lower === 'auto') {
          out.push({ name, value: lower })
        }
      } else if (name === 'align') {
        const lower = attr.value.toLowerCase()
        if (
          lower === 'left' ||
          lower === 'right' ||
          lower === 'center' ||
          lower === 'justify'
        ) {
          out.push({ name, value: lower })
        }
      } else {
        out.push({ name, value: attr.value })
      }
      continue
    }

    if (name === 'class' && CLASS_ALLOWED_TAGS.has(tag)) {
      const tokens = attr.value.split(/\s+/).filter(t => {
        if (!SAFE_CLASS_TOKEN_RE.test(t)) return false
        const lower = t.toLowerCase()
        // Never allow bare `mermaid` class (which mermaid.run() renders directly
        // outside our fenced `<pre><code class="language-mermaid">` hoist).
        if (lower === 'mermaid') return false
        // Restrict `language-*` (including `language-mermaid`) on `<code>` to
        // fenced code blocks nested directly inside `<pre>`.
        if (tag === 'code') {
          return parentTag === 'pre' && lower.startsWith('language-')
        }
        return true
      })
      if (tokens.length > 0) {
        out.push({ name: 'class', value: tokens.join(' ') })
      }
      continue
    }

    if (tag === 'a') {
      if (name === 'href' && isSafeLinkUrl(attr.value)) {
        out.push({ name: 'href', value: attr.value.trim() })
      } else if (name === 'target') {
        const lower = attr.value.toLowerCase()
        if (lower === '_blank' || lower === '_self') {
          out.push({ name: 'target', value: lower })
          if (lower === '_blank') hasBlankTarget = true
        }
      } else if (name === 'rel') {
        out.push({ name: 'rel', value: 'noopener noreferrer' })
      }
      continue
    }

    if (tag === 'img') {
      if (name === 'src' && isSafeImageUrl(attr.value)) {
        out.push({ name: 'src', value: attr.value.trim() })
      } else if (name === 'alt') {
        out.push({ name: 'alt', value: attr.value })
      } else if (
        (name === 'width' || name === 'height') &&
        SAFE_DIMENSION_RE.test(attr.value.trim())
      ) {
        out.push({ name, value: attr.value.trim() })
      } else if (name === 'loading') {
        const lower = attr.value.toLowerCase()
        if (lower === 'lazy' || lower === 'eager') {
          out.push({ name: 'loading', value: lower })
        }
      }
      continue
    }

    if (tag === 'th' || tag === 'td') {
      if (
        (name === 'colspan' || name === 'rowspan') &&
        SAFE_INT_RE.test(attr.value.trim())
      ) {
        out.push({ name, value: attr.value.trim() })
      } else if (name === 'scope') {
        const lower = attr.value.toLowerCase()
        if (
          lower === 'row' ||
          lower === 'col' ||
          lower === 'rowgroup' ||
          lower === 'colgroup'
        ) {
          out.push({ name: 'scope', value: lower })
        }
      }
      continue
    }

    if (tag === 'ol') {
      if (name === 'start' && SAFE_INT_RE.test(attr.value.trim())) {
        out.push({ name: 'start', value: attr.value.trim() })
      } else if (name === 'reversed') {
        out.push({ name: 'reversed', value: '' })
      } else if (name === 'type' && /^[1aAiI]$/.test(attr.value.trim())) {
        out.push({ name: 'type', value: attr.value.trim() })
      }
      continue
    }

    if (tag === 'details' && name === 'open') {
      out.push({ name: 'open', value: '' })
      continue
    }

    if (tag === 'time' && name === 'datetime') {
      out.push({ name: 'datetime', value: attr.value })
    }
  }

  if (hasBlankTarget && !out.some(a => a.name === 'rel')) {
    out.push({ name: 'rel', value: 'noopener noreferrer' })
  }
  return out
}

function sanitizeChildren(
  parent: DefaultTreeAdapterTypes.ParentNode,
  parentTag?: string,
): DefaultTreeAdapterTypes.ChildNode[] {
  const result: DefaultTreeAdapterTypes.ChildNode[] = []
  for (const child of parent.childNodes) {
    if (isTextNode(child)) {
      child.parentNode = parent
      result.push(child)
      continue
    }
    if (!isElementNode(child)) {
      // Strip comments and non-element nodes
      continue
    }
    if (child.namespaceURI !== HTML_NAMESPACE) {
      // Drop foreign namespace subtrees (SVG, MathML)
      continue
    }
    const tag = child.tagName.toLowerCase()
    if (DROP_WITH_SUBTREE_TAGS.has(tag)) {
      continue
    }
    if (!ALLOWED_TAGS.has(tag)) {
      // Unwrap unknown non-active elements, preserving sanitized inner content
      const unwrapped = sanitizeChildren(child, parentTag)
      for (const node of unwrapped) {
        node.parentNode = parent
        result.push(node)
      }
      continue
    }
    if (tag === 'input') {
      const typeAttr = child.attrs.find(
        a => !a.namespace && a.name.toLowerCase() === 'type',
      )
      if (!typeAttr || typeAttr.value.trim().toLowerCase() !== 'checkbox') {
        continue
      }
    }
    child.attrs = sanitizeElementAttrs(tag, child.attrs, parentTag)
    child.childNodes = sanitizeChildren(child, tag)
    child.parentNode = parent
    result.push(child)
  }
  return result
}

/**
 * Sanitize an HTML fragment via HTML5 DOM parsing (`parse5`) using a strict
 * element and attribute allowlist to prevent stored XSS.
 */
export function sanitizeMarkdownHtml(rawHtml: string): string {
  const fragment = parseFragment(rawHtml)
  fragment.childNodes = sanitizeChildren(fragment)
  return serialize(fragment)
}

const INIT_BOOTSTRAP_SCRIPT = `
(function () {
  // Hoist mermaid fence blocks out of <pre><code> before hljs touches them,
  // otherwise highlight.js would mangle the diagram source as if it were JS.
  document.querySelectorAll('pre code.language-mermaid').forEach(function (code) {
    var pre = code.parentElement;
    var div = document.createElement('div');
    div.className = 'mermaid';
    div.textContent = code.textContent;
    pre.replaceWith(div);
  });
  if (window.mermaid) {
    window.mermaid.initialize({ startOnLoad: false, theme: 'default', securityLevel: 'strict' });
    window.mermaid.run();
  }
  if (window.hljs) {
    window.hljs.highlightAll();
  }
})();
`

const INIT_SCRIPT_SHA256 = createHash('sha256')
  .update(INIT_BOOTSTRAP_SCRIPT, 'utf8')
  .digest('base64')

/**
 * Convert a Markdown string into a complete HTML document with a neutral,
 * minimal stylesheet (one Claude-Orange accent). Used by the artifact tool
 * to accept .md files alongside .html.
 */
export function markdownToHtml(md: string, filename?: string): string {
  const rawBody = marked.parse(md, {
    async: false,
    gfm: true,
    breaks: false,
  }) as string
  const body = sanitizeMarkdownHtml(rawBody)
  const title = extractTitle(md) ?? fallbackTitle(filename)
  return wrapDocument(body, title)
}

function extractTitle(md: string): string | undefined {
  for (const token of marked.lexer(md)) {
    if (token.type === 'heading' && (token as Tokens.Heading).depth === 1) {
      return (token as Tokens.Heading).text
    }
  }
  return undefined
}

function fallbackTitle(filename?: string): string {
  if (!filename) return 'Artifact'
  return basename(filename).replace(/\.(md|markdown)$/i, '') || 'Artifact'
}

function wrapDocument(body: string, title: string): string {
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${INIT_SCRIPT_SHA256}' ${MERMAID_JS_URL} ${HLJS_JS_URL}`,
    `style-src 'unsafe-inline' ${HLJS_CSS_URL}`,
    'img-src https: data:',
    'font-src https: data:',
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${HLJS_CSS_URL}" integrity="${HLJS_CSS_INTEGRITY}" crossorigin="anonymous" referrerpolicy="no-referrer">
<style>
:root { --accent: #D77757; }
body { font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 800px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
h1 { border-bottom: 2px solid var(--accent); padding-bottom: .3rem; }
h2 { margin-top: 1.5em; }
img { max-width: 100%; }
pre { background: #f6f6f6; padding: .75rem 1rem; border-radius: 4px; overflow-x: auto; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
pre code { background: none; padding: 0; }
.hljs { background: transparent; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; }
th, td { border: 1px solid #ddd; padding: 6px 10px; text-align: left; }
th { background: #f6f6f6; }
blockquote { border-left: 3px solid var(--accent); margin: 0; padding: .25rem 1rem; color: #555; }
a { color: var(--accent); }
.mermaid { text-align: center; margin: 1em 0; }
</style>
</head>
<body>
${body}
<script src="${MERMAID_JS_URL}" integrity="${MERMAID_JS_INTEGRITY}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="${HLJS_JS_URL}" integrity="${HLJS_JS_INTEGRITY}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script>${INIT_BOOTSTRAP_SCRIPT}</script>
</body>
</html>`
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"]/g,
    c =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
      })[c] as string,
  )
}
