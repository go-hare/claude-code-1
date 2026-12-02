import { describe, expect, test } from 'bun:test'
import {
  HLJS_CSS_INTEGRITY,
  HLJS_CSS_URL,
  HLJS_JS_INTEGRITY,
  HLJS_JS_URL,
  markdownToHtml,
  MERMAID_JS_INTEGRITY,
  MERMAID_JS_URL,
  sanitizeMarkdownHtml,
} from '../markdown.js'

describe('markdownToHtml', () => {
  test('wraps body in a full HTML document', () => {
    const out = markdownToHtml('# Hello')
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(out).toContain('<html')
    expect(out).toContain('</html>')
    expect(out).toContain('<style>')
  })

  test('extracts H1 as <title>', () => {
    const out = markdownToHtml('# Hello World\n\nbody')
    expect(out).toContain('<title>Hello World</title>')
    expect(out).toContain('<h1>Hello World</h1>')
  })

  test('renders GFM tables', () => {
    const md = ['| A | B |', '| - | - |', '| 1 | 2 |'].join('\n')
    const out = markdownToHtml(md)
    expect(out).toContain('<table>')
    expect(out).toContain('<th>A</th>')
    expect(out).toContain('<td>1</td>')
  })

  test('preserves fenced code language class', () => {
    const md = '```ts\nconst x = 1\n```'
    const out = markdownToHtml(md)
    expect(out).toContain('class="language-ts"')
    expect(out).toContain('<pre>')
  })

  test('passes through inline raw HTML', () => {
    const out = markdownToHtml('<strong>raw</strong>')
    expect(out).toContain('<strong>raw</strong>')
  })

  test('renders blockquotes', () => {
    const out = markdownToHtml('> quoted')
    expect(out).toContain('<blockquote>')
  })

  test('falls back to basename when no H1 present', () => {
    const out = markdownToHtml('just body text', '/tmp/My Report.md')
    expect(out).toContain('<title>My Report</title>')
  })

  test('falls back to default when no H1 and no filename', () => {
    const out = markdownToHtml('just body text')
    expect(out).toContain('<title>Artifact</title>')
  })

  test('strips .markdown suffix in fallback title', () => {
    const out = markdownToHtml('body', '/x/foo.markdown')
    expect(out).toContain('<title>foo</title>')
  })

  test('escapes HTML in title to prevent injection', () => {
    const out = markdownToHtml('# Title <script>alert(1)</script>')
    // Title tag must not contain a literal <script>
    const titleMatch = out.match(/<title>([\s\S]*?)<\/title>/)
    expect(titleMatch).not.toBeNull()
    expect(titleMatch![1]).not.toContain('<script>')
    expect(titleMatch![1]).toContain('&lt;script&gt;')
  })

  test('embeds pinned highlight.js and mermaid via unpkg CDN with SRI and strict securityLevel', () => {
    const out = markdownToHtml('body')
    expect(out).toContain(HLJS_JS_URL)
    expect(out).toContain(HLJS_CSS_URL)
    expect(out).toContain(MERMAID_JS_URL)
    // Exact pinned version — never unpinned major-only @11
    expect(out).not.toContain('mermaid@11/dist/mermaid.min.js')
    // Verified SHA-384 SRI integrity & crossorigin attributes
    expect(out).toContain(`integrity="${HLJS_CSS_INTEGRITY}"`)
    expect(out).toContain(`integrity="${HLJS_JS_INTEGRITY}"`)
    expect(out).toContain(`integrity="${MERMAID_JS_INTEGRITY}"`)
    expect(out).toContain('crossorigin="anonymous"')
    // Mermaid securityLevel must be strict (never loose)
    expect(out).toContain("securityLevel: 'strict'")
    expect(out).not.toContain("securityLevel: 'loose'")
    // Strict Content-Security-Policy meta tag
    expect(out).toContain('http-equiv="Content-Security-Policy"')
    expect(out).toContain("object-src 'none'")
    expect(out).toContain("base-uri 'none'")
    // Init script must run after both libraries load.
    expect(out).toContain('hljs.highlightAll()')
    expect(out).toContain('mermaid.initialize(')
    expect(out).toContain('language-mermaid')
    const mermaidIdx = out.indexOf(MERMAID_JS_URL)
    const hljsIdx = out.indexOf(HLJS_JS_URL)
    const initIdx = out.indexOf('hljs.highlightAll')
    expect(mermaidIdx).toBeGreaterThan(0)
    expect(hljsIdx).toBeGreaterThan(mermaidIdx)
    expect(initIdx).toBeGreaterThan(hljsIdx)
  })

  test('E-H5: sanitizes stored XSS payloads (script, event handlers, javascript: URLs, svg/iframe)', () => {
    const xssMd = [
      '# Report',
      '',
      '<script>alert("xss1")</script>',
      '',
      '<img src="x" onerror="alert(2)">',
      '',
      '<a href="javascript:alert(3)" onclick="alert(4)">bad link</a>',
      '',
      '<a href="&#106;avascript:alert(5)">entity link</a>',
      '',
      '<a href="java&#x09;script:alert(6)">tab link</a>',
      '',
      '[md js link](javascript:alert(7))',
      '',
      '[md data link](data:text/html,<script>alert(8)</script>)',
      '',
      '<svg onload="alert(9)"><script>alert(10)</script></svg>',
      '',
      '<iframe srcdoc="<script>alert(11)</script>"></iframe>',
      '',
      '<object data="evil.swf"></object>',
      '',
      '<embed src="evil.swf">',
      '',
      '<style>body { background: url("javascript:alert(12)"); }</style>',
      '',
      '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">',
      '',
      '<div class="mermaid" onmouseover="alert(13)">diagram text</div>',
      '',
      '[safe link](https://example.com/docs)',
      '![safe img](https://example.com/pic.png)',
    ].join('\n')

    const out = markdownToHtml(xssMd)
    // Extract just the rendered markdown body (before our pinned CDN scripts)
    const bodyStart = out.indexOf('<body>') + '<body>'.length
    const firstScript = out.indexOf('<script src=')
    const renderedBody = out.slice(bodyStart, firstScript)

    expect(renderedBody).not.toContain('<script')
    expect(renderedBody).not.toContain('alert(')
    expect(renderedBody).not.toContain('onerror')
    expect(renderedBody).not.toContain('onclick')
    expect(renderedBody).not.toContain('onload')
    expect(renderedBody).not.toContain('onmouseover')
    expect(renderedBody).not.toContain('javascript:')
    expect(renderedBody).not.toContain('data:text/html')
    expect(renderedBody).not.toContain('data:image/svg+xml')
    expect(renderedBody).not.toContain('<svg')
    expect(renderedBody).not.toContain('<iframe')
    expect(renderedBody).not.toContain('<object')
    expect(renderedBody).not.toContain('<embed')
    expect(renderedBody).not.toContain('<style')
    expect(renderedBody).not.toContain('class="mermaid"')

    // Markdown links with javascript:/data: had their href stripped
    expect(renderedBody).toContain('<a>md js link</a>')
    expect(renderedBody).toContain('<a>md data link</a>')

    // Legitimate safe content preserved
    expect(renderedBody).toContain('href="https://example.com/docs"')
    expect(renderedBody).toContain('src="https://example.com/pic.png"')
  })

  test('E-H5: sanitizeMarkdownHtml preserves GFM task checkboxes and safe formatting while stripping dangerous inputs', () => {
    const clean = sanitizeMarkdownHtml(
      '<ul><li><input type="checkbox" checked disabled onclick="evil()">Done</li><li><input type="text" value="steal"></li></ul>',
    )
    expect(clean).toContain('type="checkbox"')
    expect(clean).toContain('disabled=""')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('type="text"')
  })

  test('R5-L1: rejects backslash protocol-relative URLs and restricts mermaid/language classes to <pre><code>', () => {
    const clean = sanitizeMarkdownHtml(
      [
        '<a href="\\\\evil.com/phish">bs1</a>',
        '<a href="/\\evil.com/phish">bs2</a>',
        '<img src="\\\\evil.com/x.png" alt="bad1">',
        '<img src="/\\evil.com/x.png" alt="bad2">',
        '<code class="mermaid">graph TD; A-->B</code>',
        '<code class="language-mermaid">graph TD; A-->B</code>',
        '<pre><code class="language-mermaid">graph TD; A-->B</code></pre>',
        '<pre><code class="mermaid">graph TD; A-->B</code></pre>',
      ].join('\n'),
    )
    expect(clean).not.toContain('evil.com')
    expect(clean).not.toContain('class="mermaid"')
    // Standalone inline <code> outside <pre> must not retain language-mermaid
    expect(clean).toContain('<code>graph TD; A--&gt;B</code>')
    // Fenced <pre><code class="language-mermaid"> is preserved
    expect(clean).toContain(
      '<pre><code class="language-mermaid">graph TD; A--&gt;B</code></pre>',
    )
  })
})
