import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  clearBundledWorkflows,
  getBundledWorkflow,
  listBundledWorkflows,
  parseScript,
  resolveNamedWorkflow,
} from '@claude-code/workflow-engine'
import {
  __resetBundledWorkflowsInitForTests,
  initBundledWorkflows,
} from '../bundled/init.js'

afterEach(() => {
  clearBundledWorkflows()
  __resetBundledWorkflowsInitForTests()
})

describe('bundled deep-research workflow (2.1.207 IDd)', () => {
  test('initBundledWorkflows registers deep-research once (hidden, 218 #29)', () => {
    initBundledWorkflows()
    initBundledWorkflows()
    // densable 2.1.218: deep-research + code-review both hidden from model list
    expect(listBundledWorkflows()).toEqual([])
    expect(listBundledWorkflows({ includeHidden: true })).toEqual([
      'code-review',
      'deep-research',
    ])
    const script = getBundledWorkflow('deep-research')
    expect(script).toBeDefined()
    expect(script).toContain("name: 'deep-research'")
    expect(script).toContain('VOTES_PER_CLAIM')
    expect(script).toContain('URL_HOST_PATTERN')
  })

  test('script parses (meta + syntax) via engine parseScript', () => {
    initBundledWorkflows()
    const script = getBundledWorkflow('deep-research')!
    const parsed = parseScript(script)
    expect(parsed.meta).not.toBeNull()
    expect(parsed.meta!.name).toBe('deep-research')
    expect(parsed.meta!.description).toMatch(/Deep research/i)
    expect(parsed.meta!.phases?.map(p => p.title)).toEqual([
      'Scope',
      'Search',
      'Fetch',
      'Verify',
      'Synthesize',
    ])
  })

  test('resolveNamedWorkflow falls back to bundled when dir empty', async () => {
    initBundledWorkflows()
    const found = await resolveNamedWorkflow(
      '/tmp/nonexistent-workflow-dir-xyz',
      'deep-research',
    )
    expect(found).not.toBeNull()
    expect(found?.path).toBe('<bundled:deep-research>')
    expect(found?.content).toContain('MAX_FETCH')
  })
})

describe('bundled code-review workflow (2.1.207 CDd)', () => {
  test('registers hidden and resolves by name', async () => {
    initBundledWorkflows()
    expect(listBundledWorkflows()).not.toContain('code-review')
    const script = getBundledWorkflow('code-review')
    expect(script).toBeDefined()
    expect(script).toContain('name: "code-review"')
    expect(script).toContain('LEVEL_PARAMS')
    expect(script).toContain('CORRECTNESS_ANGLES')
    expect(script).toContain('verifyGroups')

    const found = await resolveNamedWorkflow(
      '/tmp/nonexistent-workflow-dir-xyz',
      'code-review',
    )
    expect(found?.path).toBe('<bundled:code-review>')
  })

  test('script parses meta + phases', () => {
    initBundledWorkflows()
    const script = getBundledWorkflow('code-review')!
    const parsed = parseScript(script)
    expect(parsed.meta).not.toBeNull()
    expect(parsed.meta!.name).toBe('code-review')
    expect(parsed.meta!.description).toMatch(/code review/i)
    expect(parsed.meta!.phases?.map(p => p.title)).toEqual([
      'Scope',
      'Find',
      'Verify',
      'Sweep',
      'Synthesize',
    ])
  })

  test('A-H5: bundled workflows are statically embedded for SEA binaries and copied by publish.ts', () => {
    const initSource = readFileSync(
      resolve(import.meta.dir, '../bundled/init.ts'),
      'utf8',
    )
    expect(initSource).toContain("with { type: 'macro' }")
    expect(initSource).toContain('deep-research.js')
    expect(initSource).toContain('code-review.js')
    // Must also load cleanly via synchronous CJS require() (used by commands.ts / main.tsx
    // under `bun run dev`), where Bun 1.3.x drops `with { type: 'text' }` on `.js` files.
    const initPath = resolve(import.meta.dir, '../bundled/init.ts')
    const cjsProbe = spawnSync(
      process.execPath,
      [
        '-e',
        `const m = require(${JSON.stringify(initPath)}); m.initBundledWorkflows(); console.log('CJS_INIT_OK');`,
      ],
      { encoding: 'utf8' },
    )
    expect(cjsProbe.status).toBe(0)
    expect(cjsProbe.stdout).toContain('CJS_INIT_OK')
    expect(cjsProbe.stderr).not.toContain('Top-level return')

    // Must not hard-require on-disk readFileSync when embedded source is present
    initBundledWorkflows()
    const embeddedDeep = getBundledWorkflow('deep-research')
    const embeddedReview = getBundledWorkflow('code-review')
    const diskDeep = readFileSync(
      resolve(import.meta.dir, '../bundled/deep-research.js'),
      'utf8',
    )
    const diskReview = readFileSync(
      resolve(import.meta.dir, '../bundled/code-review.js'),
      'utf8',
    )
    expect(embeddedDeep).toBe(diskDeep)
    expect(embeddedReview).toBe(diskReview)

    const publishSource = readFileSync(
      resolve(import.meta.dir, '../../../scripts/publish.ts'),
      'utf8',
    )
    expect(publishSource).toContain('copyBundledWorkflowsToPlatformPkg')

    // R1-M4: Verify every @go-hare/claude-code-* platform manifest actually
    // includes "workflow/" or "workflow/bundled" in its npm "files" array.
    const platformPkgsRoot = resolve(
      import.meta.dir,
      '../../../packages/@go-hare',
    )
    const platformDirs = readdirSync(platformPkgsRoot).filter(name =>
      name.startsWith('claude-code-'),
    )
    expect(platformDirs.length).toBeGreaterThanOrEqual(8)
    for (const dir of platformDirs) {
      const manifest = JSON.parse(
        readFileSync(resolve(platformPkgsRoot, dir, 'package.json'), 'utf8'),
      ) as { files?: string[] }
      const files = manifest.files ?? []
      const includesWorkflow = files.some(
        entry =>
          entry === 'workflow' ||
          entry === 'workflow/' ||
          entry === 'workflow/bundled' ||
          entry === 'workflow/bundled/',
      )
      expect(includesWorkflow).toBe(true)
    }
  })
})
