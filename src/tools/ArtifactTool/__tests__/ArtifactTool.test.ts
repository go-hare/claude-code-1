import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { ArtifactTool } from '../ArtifactTool.js'

const TEST_DIR = join(tmpdir(), 'artifact-tool-test')
const TEST_FILE = join(TEST_DIR, 'report.html')
const MD_FILE = join(TEST_DIR, 'report.md')
const TXT_FILE = join(TEST_DIR, 'notes.txt')
const MISSING_FILE = join(TEST_DIR, 'does-not-exist.html')
const DIR_AS_FILE = TEST_DIR

const originalFetch = globalThis.fetch

function mockFetchSuccess(body: object): typeof fetch {
  return mock(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  ) as unknown as typeof fetch
}

describe('ArtifactTool.call', () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true })
    writeFileSync(TEST_FILE, '<h1>test report</h1>', 'utf8')
    writeFileSync(
      MD_FILE,
      '# MD Report\n\n| a | b |\n| - | - |\n| 1 | 2 |\n',
      'utf8',
    )
    writeFileSync(TXT_FILE, 'plain text content', 'utf8')
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'test-token'
    process.env.CLAUDE_ARTIFACTS_URL = 'https://example.test'
  })

  afterEach(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true })
    delete process.env.CLAUDE_ARTIFACTS_TOKEN
    delete process.env.CLAUDE_ARTIFACTS_URL
    globalThis.fetch = originalFetch
  })

  test('uploads existing HTML file and returns id/url/expiresAt', async () => {
    globalThis.fetch = mockFetchSuccess({
      id: 'abc123',
      url: 'https://example.test/7d/abc123.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })

    const result = await ArtifactTool.call({ file_path: TEST_FILE, ttl: 7 })

    expect(result.data).toMatchObject({
      id: 'abc123',
      url: 'https://example.test/7d/abc123.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })
    expect((result.data as { error?: string }).error).toBeUndefined()
  })

  test('passes hash through when overwriting', async () => {
    const fetchMock = mockFetchSuccess({
      id: 'stable-id',
      url: 'https://example.test/7d/stable-id.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })
    globalThis.fetch = fetchMock

    await ArtifactTool.call({ file_path: TEST_FILE, hash: 'stable-id', ttl: 7 })

    const calledUrl = (
      fetchMock as unknown as { mock: { calls: [string | URL | Request][] } }
    ).mock.calls[0][0]
    expect(calledUrl.toString()).toContain('hash=stable-id')
  })

  test('returns error when file does not exist (no HTTP call)', async () => {
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const result = await ArtifactTool.call({ file_path: MISSING_FILE, ttl: 7 })

    expect(fetchCalled).toBe(false)
    expect((result.data as { error?: string }).error).toContain(
      'does not exist',
    )
  })

  test('returns error when path is a directory', async () => {
    const result = await ArtifactTool.call({ file_path: DIR_AS_FILE, ttl: 7 })

    expect((result.data as { error?: string }).error).toContain(
      'not a regular file',
    )
  })

  test('returns error verbatim when backend rejects', async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'payload_too_large' }), {
          status: 200,
        }),
      ),
    ) as unknown as typeof fetch

    // Force the size guard to pass by writing a small file but having backend complain.
    const result = await ArtifactTool.call({ file_path: TEST_FILE, ttl: 7 })

    expect((result.data as { error?: string }).error).toContain(
      'payload_too_large',
    )
  })

  test('converts .md file to styled HTML before upload', async () => {
    const fetchMock = mockFetchSuccess({
      id: 'md-id',
      url: 'https://example.test/7d/md-id.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })
    globalThis.fetch = fetchMock

    const result = await ArtifactTool.call({ file_path: MD_FILE, ttl: 7 })

    expect(result.data).toMatchObject({ id: 'md-id' })
    expect((result.data as { error?: string }).error).toBeUndefined()

    const calls = (
      fetchMock as unknown as {
        mock: { calls: [string | URL | Request, RequestInit | undefined][] }
      }
    ).mock.calls
    expect(calls.length).toBe(1)
    const body = String(calls[0][1]?.body)
    expect(body.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(body).toContain('<h1>MD Report</h1>')
    expect(body).toContain('<table>')
    expect(body).toContain('<title>MD Report</title>')
    // Content-Type header must remain text/html — the Worker only accepts HTML.
    expect(calls[0][1]?.headers).toMatchObject({ 'Content-Type': 'text/html' })
  })

  test('rejects unsupported extension without calling fetch', async () => {
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const result = await ArtifactTool.call({ file_path: TXT_FILE, ttl: 7 })

    expect(fetchCalled).toBe(false)
    expect((result.data as { error?: string }).error).toContain(
      'Unsupported file extension',
    )
    expect((result.data as { error?: string }).error).toContain('.md')
  })
})

describe('ArtifactTool.mapToolResultToToolResultBlockParam', () => {
  test('page_data without islandPresent is the unreadable sentence', () => {
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      { id: '', url: '', expiresAt: '', page_data: { k: 1 } },
      'tu-1',
    )
    expect(mapped.content).toContain(
      'This record of a page-data read is unreadable',
    )
    expect(String(mapped.content)).not.toContain('Artifact uploaded')
    expect(String(mapped.content)).not.toContain('"k"')
  })

  test('thread_resolved false is JSON, not the upload fallback', () => {
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      {
        id: '',
        url: '',
        expiresAt: '',
        thread_resolved: false,
        not_authorized: true,
      },
      'tu-2',
    )
    expect(mapped.content).toContain('not_authorized')
    expect(String(mapped.content)).not.toContain('Artifact uploaded')
  })

  test('page read is raw result without Hg envelope', () => {
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      {
        id: '',
        url: '',
        expiresAt: '',
        read: {
          url: 'https://example.test/page',
          bytes: 18,
          code: 200,
          codeText: 'OK',
          result: '<html>page</html>',
          durationMs: 1,
          foreign: true,
          outside_writer: true,
        },
      },
      'tu-read',
    )
    expect(mapped.content).toBe('<html>page</html>')
    expect(String(mapped.content)).not.toContain(
      'artifact-content-authored-by-others',
    )
  })

  test('incomplete file_read is the unreadable sentence, not JSON', () => {
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      {
        id: '',
        url: '',
        expiresAt: '',
        file_read: {
          path: 'api/tokens.md',
          foreign: true,
          public_read: true,
        },
      },
      'tu-file',
    )
    expect(String(mapped.content)).toContain(
      'This record of a file read is unreadable',
    )
    expect(String(mapped.content)).not.toContain(
      '<artifact-content-authored-by-others/>',
    )
    expect(String(mapped.content)).not.toContain('"file_read"')
  })

  test('#136: artifact listing formats rows with title, url, updatedAt, and you opened lastViewedAt', () => {
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      {
        id: '',
        url: '',
        expiresAt: '',
        scope: 'all',
        total: 5,
        artifacts: [
          {
            title: 'Quarterly Revenue Deck',
            url: 'https://claude.ai/artifact/rev-deck',
            updatedAt: '2026-04-02T10:15:00Z',
            lastViewedAt: '2026-04-03T18:30:00Z',
            rel: 'mine',
          },
          {
            title: 'Shared Roadmap',
            url: 'https://claude.ai/artifact/roadmap',
            updatedAt: '2026-04-01T08:00:00Z',
            rel: 'shared',
          },
        ],
      },
      'tu-list-136',
    )
    const text = String(mapped.content)
    expect(text).toContain('Listed 2 of 5 artifact(s)')
    expect(text).toContain(
      '- (mine) Quarterly Revenue Deck — https://claude.ai/artifact/rev-deck — updated 2026-04-02 — you opened 2026-04-03T18:30:00Z',
    )
    expect(text).toContain(
      '- (shared) Shared Roadmap — https://claude.ai/artifact/roadmap — updated 2026-04-01',
    )
    expect(text).not.toContain(
      'Shared Roadmap — https://claude.ai/artifact/roadmap — updated 2026-04-01 — you opened',
    )
    expect(text).toContain('3 more not shown')
  })

  test('#136: artifact listing clips overlong lastViewedAt (>35 chars) and long titles (>50 rows)', () => {
    const longTitle = 'A'.repeat(200)
    const longViewedAt = '2026-04-03T18:30:00.123456789+00:00-extra-tail'
    const rows = Array.from({ length: 51 }, (_, idx) => ({
      title: idx === 0 ? longTitle : `Item ${idx}`,
      url: `https://claude.ai/artifact/item-${idx}`,
      ...(idx === 0 ? { lastViewedAt: longViewedAt } : {}),
    }))
    const mapped = ArtifactTool.mapToolResultToToolResultBlockParam(
      {
        id: '',
        url: '',
        expiresAt: '',
        artifacts: rows,
      },
      'tu-list-clip',
    )
    const text = String(mapped.content)
    const firstRow = text.split('\n')[1] ?? ''
    expect(firstRow).toContain(
      `${'A'.repeat(119)}… — https://claude.ai/artifact/item-0`,
    )
    expect(firstRow).not.toContain('A'.repeat(120))
    expect(firstRow).toContain(`— you opened ${longViewedAt.slice(0, 34)}…`)
    expect(firstRow).not.toContain(longViewedAt)
  })
})
