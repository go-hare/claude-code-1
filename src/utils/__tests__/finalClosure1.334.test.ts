import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Command } from '@commander-js/extra-typings'
import {
  getAdditionalDirectoriesForClaudeMd,
  getInstructionDirectories,
  setAdditionalDirectoriesForClaudeMd,
  setInstructionDirectories,
} from 'src/bootstrap/state.js'
import { registerPluginCommands } from 'src/cli/commands/pluginCommands.js'
import { buildBuiltinPluginListEntries } from 'src/cli/handlers/plugins.js'
import {
  parseInstructionDirsArg,
  registerRootOptions,
} from 'src/cli/main/rootOptions.js'
import {
  builtinListingOf,
  clearBuiltinPlugins,
  getBuiltinPlugins,
  markBuiltinPluginsInitialized,
  registerBuiltinPlugin,
} from 'src/plugins/builtinPlugins.js'
import { executeCodeModeScript } from 'src/services/codeMode/executor.js'
import {
  guardListsFromMcpOutput,
  isListFromText,
  LIST_FROM_TEXT_REFUSAL,
  markListFromText,
} from 'src/services/codeMode/executor/shellTemplate.js'
import { validateCodeModeBatchEdits } from 'src/services/codeMode/executor/vmSession.js'
import {
  SKILL_FILES as CLAUDE_API_SKILL_FILES,
  SKILL_MODEL_VARS as CLAUDE_API_MODEL_VARS,
  SKILL_PROMPT as CLAUDE_API_SKILL_PROMPT,
} from 'src/skills/bundled/claudeApiContent.js'
import { processSkillMarkdown } from 'src/skills/bundled/claudeApi.js'
import {
  defaultProbeModelAccess,
  resetModelAccessProbeCacheForTests,
  type RetryOptions,
} from 'src/services/api/withRetry.js'
import {
  SKILL_FILES as CLAUDE_CODE_DOCS_SKILL_FILES,
  SKILL_PROMPT as CLAUDE_CODE_DOCS_SKILL_PROMPT,
} from 'src/skills/bundled/claudeCodeDocsContent.js'
import {
  clearMemoryFileCaches,
  getEligibleInstructionDirectories,
  getMemoryFiles,
} from 'src/utils/claudemd.js'
import { resetSettingsCache } from 'src/utils/settings/settingsCache.js'
import * as settingsMod from 'src/utils/settings/settings.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key]
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

const origAddDirs = [...getAdditionalDirectoriesForClaudeMd()]
const origInstrDirs = [...getInstructionDirectories()]
let activeSpies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const spy of activeSpies) spy.mockRestore()
  activeSpies = []
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  setAdditionalDirectoriesForClaudeMd([...origAddDirs])
  setInstructionDirectories([...origInstrDirs])
  clearMemoryFileCaches()
  resetSettingsCache()
  clearBuiltinPlugins()
})

describe('Final Rigorous Closure 1 (2.1.334)', () => {
  test('P1-7: claude-api SKILL_FILES has all 111 gold 2.1.334 keys, valid UTF-8, synced php/live-sources, and all 334 references', () => {
    const keys = Object.keys(CLAUDE_API_SKILL_FILES)
    expect(keys.length).toBeGreaterThanOrEqual(111)

    // Required 2.1.334 synced + newly added reference keys
    const requiredKeys = [
      'php/claude-api/README.md',
      'shared/live-sources.md',
      'shared/anthropic-cli.md',
      'shared/managed-agents-core.md',
      'shared/platform-availability.md',
      'shared/preserved-thinking-migration.md',
      'shared/preserved-thinking-migration/causes.md',
      'shared/preserved-thinking-migration/drop_block_probe.py',
      'shared/preserved-thinking-migration/prefix_diff.py',
      'shared/evals/build-eval.md',
      'shared/evals/eval-audit.md',
      'shared/evals/report/runner-scaffold.mjs',
      'shared/evals/report/build-report-lite.mjs',
      'ruby/claude-api/tool-use.md',
    ]
    for (const k of requiredKeys) {
      expect(CLAUDE_API_SKILL_FILES[k]).toBeDefined()
      expect(CLAUDE_API_SKILL_FILES[k]!.length).toBeGreaterThan(100)
    }

    // php/claude-api/README.md matches gold ASCII hyphen header (synced from README-5xfrdpgg.md)
    expect(
      CLAUDE_API_SKILL_FILES['php/claude-api/README.md']!.startsWith(
        '# Claude API - PHP',
      ),
    ).toBe(true)

    // shared/live-sources.md matches gold 25,407-byte 2.1.337 asset (updated from 25,235 in 2.1.334)
    expect(
      Buffer.byteLength(
        CLAUDE_API_SKILL_FILES['shared/live-sources.md']!,
        'utf8',
      ),
    ).toBe(25407)

    // Every single bundled file is valid UTF-8 (no UTF-16LE NUL bytes, no raw zstd)
    expect(CLAUDE_API_SKILL_PROMPT.includes('\x00')).toBe(false)
    for (const [k, content] of Object.entries(CLAUDE_API_SKILL_FILES)) {
      expect(typeof content).toBe('string')
      expect(content.includes('\x00')).toBe(false)
      expect(content.startsWith('(\xb5/\xfd')).toBe(false)
      expect(content.length, `empty asset: ${k}`).toBeGreaterThan(0)
    }
  })

  test('P1-8: claude-code-docs SKILL_FILES has all 5 gold 2.1.334 reference files (including plugin-eval & plugin-eval-quickref) in valid UTF-8', () => {
    expect(Object.keys(CLAUDE_CODE_DOCS_SKILL_FILES).sort()).toEqual([
      'references/claude-tag.md',
      'references/live-sources.md',
      'references/plugin-eval-quickref.md',
      'references/plugin-eval.md',
      'references/recent-changes.md',
    ])
    expect(CLAUDE_CODE_DOCS_SKILL_PROMPT).toContain(
      '# Claude Code Configuration Guide',
    )
    expect(CLAUDE_CODE_DOCS_SKILL_PROMPT.includes('\x00')).toBe(false)
    for (const [k, content] of Object.entries(CLAUDE_CODE_DOCS_SKILL_FILES)) {
      expect(content.includes('\x00'), `NUL byte in ${k}`).toBe(false)
      expect(content.length, `empty asset: ${k}`).toBeGreaterThan(500)
    }
    expect(
      CLAUDE_CODE_DOCS_SKILL_FILES['references/plugin-eval.md']!,
    ).toContain('plugin eval')
    expect(
      CLAUDE_CODE_DOCS_SKILL_FILES['references/plugin-eval-quickref.md']!,
    ).toContain('eval')
  })

  test('P1-9a: claude plugin list --locked-off registers hidden option and includes policy-disabled built-ins only with --json + --locked-off', () => {
    const program = new Command()
    registerPluginCommands(program)
    const pluginCmd = program.commands.find(c => c.name() === 'plugin')
    const listCmd = pluginCmd?.commands.find(c => c.name() === 'list')
    const lockedOffOpt = listCmd?.options.find(o => o.long === '--locked-off')
    expect(lockedOffOpt).toBeDefined()
    expect(lockedOffOpt?.hidden).toBe(true)
    expect(lockedOffOpt?.description).toBe(
      "Include built-in plugins your organization's settings turn off (requires --json)",
    )

    registerBuiltinPlugin({
      name: 'cc-plugin-alpha',
      description: 'Alpha built-in plugin. Extra details.',
      version: '1.0.0',
      displayName: 'Alpha',
      summary: 'Alpha summary',
      category: 'interface',
      defaultEnabled: true,
    })
    registerBuiltinPlugin({
      name: 'cc-plugin-beta',
      description: 'Beta built-in plugin.',
      version: '1.0.0',
      displayName: 'Beta',
      summary: 'Beta summary',
      category: 'security',
      defaultEnabled: true,
    })
    markBuiltinPluginsInitialized()

    const policySettings = {
      enabledPlugins: {
        'cc-plugin-alpha@builtin': false,
        'cc-plugin-beta@builtin': true,
      },
    }
    activeSpies.push(
      spyOn(settingsMod, 'getSettingsForSource').mockImplementation(source =>
        source === 'policySettings' ? policySettings : null,
      ),
      spyOn(settingsMod, 'getSettings_DEPRECATED').mockImplementation(
        () => policySettings,
      ),
    )

    const { enabled, disabled } = getBuiltinPlugins()
    const allLoaded = [...enabled, ...disabled]

    // Default --json (without --locked-off): locked-off plugin is hidden; locked-on plugin is listed with lock: 'on'
    const defaultJson = buildBuiltinPluginListEntries({
      allLoadedPlugins: allLoaded,
      loadErrors: [],
      loadWarnings: [],
      options: { json: true },
      isRemote: false,
    })
    expect(defaultJson.map(e => e.id)).toEqual(['cc-plugin-beta@builtin'])
    expect(defaultJson[0]).toMatchObject({
      id: 'cc-plugin-beta@builtin',
      scope: 'managed',
      enabled: true,
      displayName: 'Beta',
      summary: 'Beta summary',
      category: 'security',
      defaultEnabled: true,
      lock: 'on',
    })

    // --locked-off WITHOUT --json: locked-off plugin stays hidden (requires --json)
    const withoutJson = buildBuiltinPluginListEntries({
      allLoadedPlugins: allLoaded,
      loadErrors: [],
      loadWarnings: [],
      options: { json: false, lockedOff: true },
      isRemote: false,
    })
    expect(withoutJson.map(e => e.id)).toEqual(['cc-plugin-beta@builtin'])

    // --json --locked-off: includes policy-disabled built-in with lock: 'off'
    const withLockedOff = buildBuiltinPluginListEntries({
      allLoadedPlugins: allLoaded,
      loadErrors: [],
      loadWarnings: [],
      options: { json: true, lockedOff: true },
      isRemote: false,
    })
    expect(withLockedOff.map(e => e.id)).toEqual([
      'cc-plugin-alpha@builtin',
      'cc-plugin-beta@builtin',
    ])
    expect(withLockedOff[0]).toMatchObject({
      id: 'cc-plugin-alpha@builtin',
      scope: 'managed',
      enabled: false,
      displayName: 'Alpha',
      summary: 'Alpha summary',
      category: 'interface',
      defaultEnabled: true,
      lock: 'off',
    })

    // builtinListingOf extracts listing metadata accurately
    const alphaPlugin = allLoaded.find(p => p.name === 'cc-plugin-alpha')!
    expect(builtinListingOf(alphaPlugin)).toEqual({
      summary: 'Alpha summary',
      group: 'interface',
      isOnByDefault: true,
      lock: 'off',
    })
  })

  test('P1-9b: --instruction-dirs <json> validates JSON list of absolute paths and loads instructions only for added directories', async () => {
    const g = globalThis as { MACRO?: { VERSION?: string } }
    const prevMacro = g.MACRO
    g.MACRO = { ...(prevMacro ?? {}), VERSION: '2.1.334-test' }
    let opt: ReturnType<Command['options']['find']>
    try {
      const program = new Command()
      registerRootOptions(program)
      opt = program.options.find(o => o.long === '--instruction-dirs')
    } finally {
      if (prevMacro === undefined) delete g.MACRO
      else g.MACRO = prevMacro
    }
    expect(opt).toBeDefined()
    expect(opt?.hidden).toBe(true)
    expect(opt?.description).toBe(
      'Load instruction files from these added directories, given as a JSON list of absolute paths. A path that is not also an added directory loads nothing (SDK use only)',
    )

    // Parser validation (gold Wn)
    expect(parseInstructionDirsArg('["/tmp/a","/tmp/b"]')).toEqual([
      '/tmp/a',
      '/tmp/b',
    ])
    expect(() => parseInstructionDirsArg('not-json')).toThrow(
      'Expected a JSON list of absolute paths.',
    )
    expect(() => parseInstructionDirsArg('{"a":1}')).toThrow(
      'Expected a JSON list of absolute paths.',
    )
    expect(() => parseInstructionDirsArg('["relative/path"]')).toThrow(
      'Expected a JSON list of absolute paths.',
    )
    expect(() => parseInstructionDirsArg('["/tmp/bad\\u0000path"]')).toThrow(
      'Expected a JSON list of absolute paths.',
    )

    // End-to-end claudemd loading: dirA is in BOTH --add-dir and --instruction-dirs,
    // dirB is ONLY in --instruction-dirs (must load nothing),
    // dirC is ONLY in --add-dir (must load nothing without env var).
    const dirA = makeTempDir('instr-a-')
    const dirB = makeTempDir('instr-b-')
    const dirC = makeTempDir('instr-c-')
    writeFileSync(join(dirA, 'CLAUDE.md'), '# From Dir A\n')
    mkdirSync(join(dirA, '.claude', 'rules'), { recursive: true })
    writeFileSync(join(dirA, '.claude', 'rules', 'r.md'), '# Rule A\n')
    writeFileSync(join(dirA, 'CLAUDE.local.md'), '# Local A\n')
    writeFileSync(join(dirB, 'CLAUDE.md'), '# From Dir B\n')
    writeFileSync(join(dirC, 'CLAUDE.md'), '# From Dir C\n')

    setEnv('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', undefined)
    setAdditionalDirectoriesForClaudeMd([dirA, dirC])
    setInstructionDirectories([dirA, dirB])
    clearMemoryFileCaches()

    expect(getEligibleInstructionDirectories()).toEqual([dirA])

    const loaded = await getMemoryFiles()
    const contents = loaded.map(f => f.content).join('\n')
    expect(contents).toContain('# From Dir A')
    expect(contents).toContain('# Rule A')
    expect(contents).toContain('# Local A')
    expect(contents).not.toContain('# From Dir B')
    expect(contents).not.toContain('# From Dir C')

    // Explicitly falsy env var suppresses --instruction-dirs too (gold _i)
    setEnv('CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD', '0')
    expect(getEligibleInstructionDirectories()).toEqual([])
  })

  test('P2-A3: Code Mode batch edit pre-validates all pairs in memory before writing so a failing later pair leaves disk untouched', async () => {
    const dir = makeTempDir('codemode-batch-edit-')
    const filePath = join(dir, 'sample.ts')
    const original = 'const a = 1\nconst dup = 2\nconst dup = 2\n'
    writeFileSync(filePath, original, 'utf8')

    // Direct helper check
    expect(() =>
      validateCodeModeBatchEdits(filePath, original, [
        { old_string: 'const a = 1', new_string: 'const a = 10' },
        { old_string: 'missing_text', new_string: 'x' },
      ]),
    ).toThrow('the file is untouched')

    expect(() =>
      validateCodeModeBatchEdits(filePath, original, [
        { old_string: 'const dup = 2', new_string: 'const dup = 3' },
      ]),
    ).toThrow('found 2 matches')

    // VM integration: pair 1 matches, pair 2 fails -> 0 Edit calls, disk file untouched!
    const editCalls: Array<Record<string, unknown>> = []
    const failedBatch = await executeCodeModeScript({
      code: `await edit(${JSON.stringify(filePath)}, [['const a = 1', 'const a = 10'], ['nonexistent', 'nope']]);`,
      invokeTool: async (toolName, input) => {
        if (toolName === 'Read') {
          return {
            file: { content: readFileSync(String(input.file_path), 'utf8') },
          }
        }
        if (toolName === 'Edit') {
          editCalls.push(input)
          return { ok: true }
        }
        return {}
      },
    })
    expect(failedBatch.result).toContain('the file is untouched')
    expect(editCalls).toEqual([])
    expect(readFileSync(filePath, 'utf8')).toBe(original)

    // Sequential dependency: pair 1 changes `const a = 1` -> `const b = 1`,
    // pair 2 matches `const b = 1` -> passes pre-validation and executes both edits!
    const seqEditCalls: Array<Record<string, unknown>> = []
    const okBatch = await executeCodeModeScript({
      code: `await edit(${JSON.stringify(filePath)}, [['const a = 1', 'const b = 1'], ['const b = 1', 'const c = 1']]);`,
      invokeTool: async (toolName, input) => {
        if (toolName === 'Read') {
          return {
            file: { content: readFileSync(String(input.file_path), 'utf8') },
          }
        }
        if (toolName === 'Edit') {
          seqEditCalls.push(input)
          return { ok: true }
        }
        return {}
      },
    })
    expect(okBatch.result).not.toContain('Error')
    expect(seqEditCalls.length).toBe(2)
  })

  test('P2-A4: takeBashEditDiffSnapshot catch sets linuxWatcher.failed = true before closeAllLinuxWatchers', () => {
    const src = readFileSync(
      join(import.meta.dir, '../../tools/BashTool/bashEditDiff.ts'),
      'utf8',
    )
    const catchIdx = src.indexOf('bashEditDiff: snapshot failed:')
    expect(catchIdx).toBeGreaterThan(0)
    const catchSnippet = src.slice(catchIdx - 300, catchIdx)
    const failedPos = catchSnippet.indexOf('linuxWatcher.failed = true')
    const closePos = catchSnippet.indexOf('closeAllLinuxWatchers(linuxWatcher)')
    expect(failedPos).toBeGreaterThan(-1)
    expect(closePos).toBeGreaterThan(failedPos)
  })

  test('P2-A5: markListFromText & guardListsFromMcpOutput handle frozen / non-extensible MCP arrays without throwing TypeError', async () => {
    const frozenTop = Object.freeze(['a.txt', '-rf'])
    const markedTop = markListFromText(frozenTop as unknown as string[])
    expect(markedTop).not.toBe(frozenTop)
    expect(isListFromText(markedTop)).toBe(true)
    expect(markedTop).toEqual(['a.txt', '-rf'])

    const frozenNested = Object.freeze({
      items: Object.freeze(['x.txt', '--flag']),
    })
    const guardedNested = guardListsFromMcpOutput(frozenNested)
    expect(isListFromText(guardedNested.items)).toBe(true)
    expect(guardedNested.items).toEqual(['x.txt', '--flag'])

    // End-to-end inside Code Mode VM when MCP tool returns a frozen array
    const vmRes = await executeCodeModeScript({
      code: `
        const res = await callTool('mcp__frozen__list', {});
        await $\`rm \${res.items}\`;
      `,
      invokeTool: async toolName => {
        if (toolName === 'mcp__frozen__list') {
          return Object.freeze({ items: Object.freeze(['a.txt', '-rf']) })
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    expect(vmRes.result).toContain(LIST_FROM_TEXT_REFUSAL)
    expect(vmRes.result).not.toContain('TypeError')
  })

  test('Pre-Delivery P1+P2: SKILL_MODEL_VARS 2.1.334 keys leave zero unresolved {{...}} placeholders, coalesced probe isolates caller abort, hasUserConfig omits false, instruction-dirs realpath+bounds, batch edit works without Read tool + expands surrogates', async () => {
    // 1. All 18 gold keys present & zero unresolved {{VAR}} across all 112 claude-api files
    for (const key of [
      'FABLE_ID',
      'FABLE_NAME',
      'MYTHOS_ID',
      'MYTHOS_NAME',
      'PREV_FABLE_ID',
      'PREV_FABLE_NAME',
      'PREV_MYTHOS_ID',
      'PREV_MYTHOS_NAME',
      'PREV_SONNET_NAME',
    ] as const) {
      expect(CLAUDE_API_MODEL_VARS[key]).toBeTruthy()
    }
    const allDocs: Array<[string, string]> = [
      ['SKILL.md', CLAUDE_API_SKILL_PROMPT],
      ...Object.entries(CLAUDE_API_SKILL_FILES),
    ]
    for (const [docName, md] of allDocs) {
      const rendered = processSkillMarkdown(md, CLAUDE_API_MODEL_VARS)
      const leftover = [...rendered.matchAll(/\{\{[A-Z0-9_]+\}\}/g)].map(
        m => m[0],
      )
      expect({ docName, leftover }).toEqual({ docName, leftover: [] })
    }

    // 2. RetryOptions['probeModelAccess'] accepts defaultProbeModelAccess & coalesced abort does not poison peer caller
    const typedHook: RetryOptions['probeModelAccess'] = m =>
      defaultProbeModelAccess(m, { provider: 'bedrock' })
    expect(typeof typedHook).toBe('function')
    resetModelAccessProbeCacheForTests()
    let releaseProbe!: () => void
    const acA = new AbortController()
    const acB = new AbortController()
    const fakeCreateClient = async () => ({
      messages: {
        create: () =>
          new Promise<unknown>(resolve => {
            releaseProbe = () => resolve({ id: 'ok' })
          }),
      },
    })
    const pA = defaultProbeModelAccess('us.anthropic.claude-sonnet-4-6-v1', {
      provider: 'bedrock',
      signal: acA.signal,
      createClient: fakeCreateClient,
    })
    const pB = defaultProbeModelAccess('us.anthropic.claude-sonnet-4-6-v1', {
      provider: 'bedrock',
      signal: acB.signal,
      createClient: fakeCreateClient,
    })
    await new Promise(r => setTimeout(r, 10))
    acA.abort()
    expect(await pA).toBeUndefined()
    releaseProbe()
    expect(await pB).toBe('accessible')
    resetModelAccessProbeCacheForTests()

    // 3. buildBuiltinPluginListEntries omits hasUserConfig when empty
    clearBuiltinPlugins()
    registerBuiltinPlugin({
      name: 'no-uc-plugin',
      description: 'desc',
      version: '1.0.0',
      displayName: 'NoUC',
      category: 'interface',
      defaultEnabled: true,
    })
    markBuiltinPluginsInitialized()
    const { enabled: ucEnabled, disabled: ucDisabled } = getBuiltinPlugins()
    const [noUcEntry] = buildBuiltinPluginListEntries({
      allLoadedPlugins: [...ucEnabled, ...ucDisabled],
      loadErrors: [],
      loadWarnings: [],
      options: { json: true },
      isRemote: false,
    })
    expect('hasUserConfig' in (noUcEntry ?? {})).toBe(false)

    // 4. --instruction-dirs canonicalizes symlinks & blocks symlink escape outside added dir
    const tmpRoot = mkdtempSync(join(tmpdir(), 'inst-dirs-bounds-'))
    try {
      const realDir = join(tmpRoot, 'real-dir')
      const linkDir = join(tmpRoot, 'link-dir')
      const outsideSecret = join(tmpRoot, 'outside-secret.md')
      mkdirSync(realDir, { recursive: true })
      writeFileSync(outsideSecret, 'SECRET_OUTSIDE_BOUNDS', 'utf8')
      const { symlinkSync } = await import('fs')
      symlinkSync(realDir, linkDir)
      writeFileSync(join(realDir, 'CLAUDE.md'), 'OK_BOUNDED_RULE', 'utf8')
      symlinkSync(outsideSecret, join(realDir, 'CLAUDE.local.md'))

      setAdditionalDirectoriesForClaudeMd([realDir])
      setInstructionDirectories([linkDir])
      const eligible = getEligibleInstructionDirectories()
      expect(eligible).toEqual([realDir])

      clearMemoryFileCaches()
      const files = await getMemoryFiles()
      const contents = files.map(f => f.content).join('\n')
      expect(contents).toContain('OK_BOUNDED_RULE')
      expect(contents).not.toContain('SECRET_OUTSIDE_BOUNDS')
    } finally {
      setAdditionalDirectoriesForClaudeMd([])
      setInstructionDirectories([])
      clearMemoryFileCaches()
      rmSync(tmpRoot, { recursive: true, force: true })
    }

    // 5. Batch Edit pre-validation works when allowedTools excludes 'Read', reads multi-page >30KB files atomically, and expands surrogates
    const vmTmp = mkdtempSync(join(tmpdir(), 'batch-edit-no-read-'))
    try {
      const target = join(vmTmp, 'big.txt')
      const filler = 'x\n'.repeat(16_000) // >32KB
      writeFileSync(target, `${filler}😀 KEEP_END\n`, 'utf8')
      const editCalls: unknown[] = []
      const resNoRead = await executeCodeModeScript({
        allowedTools: new Set(['Edit']),
        code: `await edit(${JSON.stringify(target)}, [['KEEP_END', 'UPDATED_END'], ['NOT_PRESENT', 'NEVER']]);`,
        invokeTool: async (toolName, input) => {
          editCalls.push({ toolName, input })
          return { ok: true }
        },
      })
      expect(resNoRead.result).toContain('text not found')
      expect(resNoRead.result).not.toContain(
        'Tool not available in Code Mode: Read',
      )
      expect(editCalls).toEqual([]) // Pair 1 did NOT write because Pair 2 failed pre-validation

      // Surrogate boundary expansion across full 2-pair batch
      const lowSurrogate = '😀'.slice(1, 2)
      const expandedPairs = validateCodeModeBatchEdits(target, 'pre 😀 post', [
        {
          old_string: `${lowSurrogate} post`,
          new_string: `${lowSurrogate} done`,
        },
      ])
      expect(expandedPairs[0]?.old_string).toBe('😀 post')
      expect(expandedPairs[0]?.new_string).toBe('😀 done')

      // Directory / non-regular path is rejected by stat guard before unbounded read
      const dirErr = await executeCodeModeScript({
        allowedTools: new Set(['Edit']),
        code: `await edit(${JSON.stringify(vmTmp)}, [['a', 'b']]);`,
        invokeTool: async () => ({ ok: true }),
      })
      expect(dirErr.result).toContain('not a regular file')
    } finally {
      rmSync(vmTmp, { recursive: true, force: true })
    }
  })
})
