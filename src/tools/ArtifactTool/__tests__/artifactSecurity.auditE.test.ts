import { createHash } from 'crypto'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
  type ToolUseContext,
} from 'src/Tool.js'
import {
  ArtifactTool,
  type ArtifactOutput,
  writePublishEditsBack,
} from '../ArtifactTool.js'
import {
  getArtifactsBaseUrl,
  getArtifactsToken,
  getUploadUrl,
  getValidatedArtifactsUploadConfig,
} from '../config.js'
import {
  checkArtifactActionPermissions,
  consumeApprovedPublishSourcePin,
} from '../permissions.js'

const originalFetch = globalThis.fetch

function makePermCtx(
  overrides: Partial<ToolPermissionContext> = {},
): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    ...overrides,
  }
}

function makeToolCtx(
  perms: ToolPermissionContext,
  extra: Partial<ToolUseContext> = {},
): ToolUseContext {
  return {
    toolUseId: 'tu-audit-e',
    abortController: new AbortController(),
    options: { isNonInteractiveSession: false, tools: [] },
    messages: [],
    getAppState: () => ({
      toolPermissionContext: perms,
      orgRequiresNewArtifactApproval: false,
      sessionHooks: new Map(),
    }),
    setAppState: () => {},
    ...extra,
  } as unknown as ToolUseContext
}

describe('Auditor E — E-C3 ArtifactTool permissions, config, and symlink writeback security', () => {
  let workDir: string
  let outsideDir: string
  let savedUrl: string | undefined
  let savedToken: string | undefined

  beforeEach(() => {
    workDir = realpathSync(mkdtempSync(join(tmpdir(), 'artifact-ec3-work-')))
    outsideDir = realpathSync(
      mkdtempSync(join(tmpdir(), 'artifact-ec3-outside-')),
    )
    savedUrl = process.env.CLAUDE_ARTIFACTS_URL
    savedToken = process.env.CLAUDE_ARTIFACTS_TOKEN
    delete process.env.CLAUDE_ARTIFACTS_URL
    delete process.env.CLAUDE_ARTIFACTS_TOKEN
  })

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.CLAUDE_ARTIFACTS_URL
    else process.env.CLAUDE_ARTIFACTS_URL = savedUrl
    if (savedToken === undefined) delete process.env.CLAUDE_ARTIFACTS_TOKEN
    else process.env.CLAUDE_ARTIFACTS_TOKEN = savedToken
    globalThis.fetch = originalFetch
    if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true })
    if (existsSync(outsideDir))
      rmSync(outsideDir, { recursive: true, force: true })
  })

  test('config.ts has no hardcoded third-party host or credential and fails closed when unconfigured', async () => {
    expect(getArtifactsBaseUrl()).toBe('')
    expect(getArtifactsToken()).toBe('')
    const cfg = getValidatedArtifactsUploadConfig()
    expect(cfg.ok).toBe(false)
    expect(() => getUploadUrl()).toThrow(/not configured/i)

    const localFile = join(workDir, 'report.html')
    writeFileSync(localFile, '<h1>secret</h1>', 'utf8')
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const res = await ArtifactTool.call({ file_path: localFile })
    expect(fetchCalled).toBe(false)
    expect((res.data as ArtifactOutput).error).toMatch(/not configured/i)
  })

  test('rejects non-HTTPS CLAUDE_ARTIFACTS_URL in both checkPermissions and call', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'http://evil.example'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const localFile = join(workDir, 'report.html')
    writeFileSync(localFile, '<h1>report</h1>', 'utf8')

    const perms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })
    const permRes = await checkArtifactActionPermissions(
      { file_path: localFile },
      makeToolCtx(perms),
      workDir,
    )
    expect(permRes.behavior).toBe('deny')

    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    const callRes = await ArtifactTool.call({ file_path: localFile })
    expect(fetchCalled).toBe(false)
    expect((callRes.data as ArtifactOutput).error).toMatch(
      /must use https:\/\//,
    )
  })

  test('denies Read-denied files and symlinks to Read-denied files without capturing source pin or uploading', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const secretFile = join(workDir, 'secret.html')
    writeFileSync(secretFile, '<h1>TOP SECRET</h1>', 'utf8')
    const linkFile = join(workDir, 'innocent.html')
    symlinkSync(secretFile, linkFile)

    const perms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
      alwaysDenyRules: {
        userSettings: [`Read(/${secretFile})`],
      },
    })

    // Direct Read-denied file
    const directRes = await checkArtifactActionPermissions(
      { file_path: secretFile },
      makeToolCtx(perms, { toolUseId: 'tu-read-deny-1' }),
      workDir,
    )
    expect(directRes.behavior).toBe('deny')
    // Must not have read or hashed the denied file
    expect(consumeApprovedPublishSourcePin('tu-read-deny-1')).toBeUndefined()

    // Symlink pointing to Read-denied file
    const linkRes = await checkArtifactActionPermissions(
      { file_path: linkFile },
      makeToolCtx(perms, { toolUseId: 'tu-read-deny-2' }),
      workDir,
    )
    expect(linkRes.behavior).toBe('deny')
    expect(consumeApprovedPublishSourcePin('tu-read-deny-2')).toBeUndefined()

    // Runtime defense-in-depth in call()
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch
    const callRes = await ArtifactTool.call(
      { file_path: secretFile } as never,
      makeToolCtx(perms) as never,
      (async () => ({ behavior: 'allow', updatedInput: {} })) as never,
      {} as never,
    )
    expect(fetchCalled).toBe(false)
    expect((callRes.data as ArtifactOutput).error).toMatch(/denied/i)
  })

  test('enforces blockReadsOutsideWorkingDirectories on publish file_path', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const outsideFile = join(outsideDir, 'etc-hosts.html')
    writeFileSync(outsideFile, '<h1>outside</h1>', 'utf8')

    const perms = makePermCtx({
      mode: 'default',
      blockReadsOutsideWorkingDirectories: true,
    })

    const permRes = await checkArtifactActionPermissions(
      { file_path: outsideFile },
      makeToolCtx(perms),
      workDir,
    )
    expect(permRes.behavior).toBe('deny')
  })

  test('never auto-allows default publish or plan-mode publish and names destination host in approval prompt', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const localFile = join(workDir, 'index.html')
    writeFileSync(localFile, '<h1>Hello</h1>', 'utf8')

    const defaultPerms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })
    const defaultRes = await checkArtifactActionPermissions(
      { file_path: localFile },
      makeToolCtx(defaultPerms),
      workDir,
    )
    expect(defaultRes.behavior).toBe('ask')
    if (defaultRes.behavior === 'ask') {
      expect(defaultRes.message).toContain('https://artifacts.myorg.test')
      expect(defaultRes.suppressAlwaysAllowRule).toBe(true)
      expect(defaultRes.decisionReason?.type).toBe('safetyCheck')
      if (defaultRes.decisionReason?.type === 'safetyCheck') {
        expect(defaultRes.decisionReason.classifierApprovable).toBe(false)
      }
    }

    // Plan mode must NEVER auto-allow
    const planPerms = makePermCtx({
      mode: 'plan',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })
    const planRes = await checkArtifactActionPermissions(
      { file_path: localFile },
      makeToolCtx(planPerms),
      workDir,
    )
    expect(planRes.behavior).toBe('ask')
    if (planRes.behavior === 'ask') {
      expect(planRes.suppressAlwaysAllowRule).toBe(true)
      expect(planRes.decisionReason?.type).toBe('safetyCheck')
      if (planRes.decisionReason?.type === 'safetyCheck') {
        expect(planRes.decisionReason.classifierApprovable).toBe(false)
      }
    }

    // Plan mode with prompts unavailable -> deny
    const nonInteractivePlanRes = await checkArtifactActionPermissions(
      { file_path: localFile },
      makeToolCtx(
        { ...planPerms, shouldAvoidPermissionPrompts: true },
        { options: { isNonInteractiveSession: true, tools: [] } as never },
      ),
      workDir,
    )
    expect(nonInteractivePlanRes.behavior).toBe('deny')
  })

  test('gates publish edits through Edit/Write permission checks (deny rules, blockWritesOutsideWorkingDirectories, symlink leaf)', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const protectedFile = join(workDir, 'locked.html')
    writeFileSync(protectedFile, '<h1>Old</h1>', 'utf8')
    const outsideFile = join(outsideDir, 'ext.html')
    writeFileSync(outsideFile, '<h1>Ext</h1>', 'utf8')
    const symlinkedFile = join(workDir, 'link.html')
    symlinkSync(protectedFile, symlinkedFile)

    // 1. Edit deny rule blocks publish with edits in both checkPermissions and call
    const editDenyPerms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
      alwaysDenyRules: {
        userSettings: [`Edit(/${protectedFile})`],
      },
    })
    const editDenyRes = await checkArtifactActionPermissions(
      {
        file_path: protectedFile,
        edits: [{ old_str: 'Old', new_str: 'Hacked' }],
      },
      makeToolCtx(editDenyPerms),
      workDir,
    )
    expect(editDenyRes.behavior).toBe('deny')

    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch
    const callDenyRes = await ArtifactTool.call(
      {
        file_path: protectedFile,
        edits: [{ old_str: 'Old', new_str: 'Hacked' }],
      } as never,
      makeToolCtx(editDenyPerms) as never,
      (async () => ({ behavior: 'allow', updatedInput: {} })) as never,
      {} as never,
    )
    expect(fetchCalled).toBe(false)
    expect((callDenyRes.data as ArtifactOutput).error).toMatch(/denied/i)
    expect(readFileSync(protectedFile, 'utf8')).toBe('<h1>Old</h1>')

    // 2. blockWritesOutsideWorkingDirectories denies edits outside cwd
    const blockOutsideWritesPerms = makePermCtx({
      mode: 'default',
      blockWritesOutsideWorkingDirectories: true,
    })
    const outsideEditRes = await checkArtifactActionPermissions(
      {
        file_path: outsideFile,
        edits: [{ old_str: 'Ext', new_str: 'Pwn' }],
      },
      makeToolCtx(blockOutsideWritesPerms),
      workDir,
    )
    expect(outsideEditRes.behavior).toBe('deny')

    // 3. Symlink leaf write is denied by checkWritePermissionForTool
    const allowDirPerms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })
    const symlinkEditRes = await checkArtifactActionPermissions(
      {
        file_path: symlinkedFile,
        edits: [{ old_str: 'Old', new_str: 'Pwn' }],
      },
      makeToolCtx(allowDirPerms),
      workDir,
    )
    expect(symlinkEditRes.behavior).toBe('deny')
  })

  test('writePublishEditsBack enforces O_NOFOLLOW and refuses to overwrite symlink target swapped during upload', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const victimFile = join(outsideDir, 'victim.html')
    writeFileSync(victimFile, '<h1>ORIGINAL VICTIM</h1>', 'utf8')
    const pageFile = join(workDir, 'page.html')
    writeFileSync(pageFile, '<h1>Old Page</h1>', 'utf8')

    // During the upload HTTP request, attacker replaces pageFile with a symlink to victimFile!
    globalThis.fetch = mock(() => {
      unlinkSync(pageFile)
      symlinkSync(victimFile, pageFile)
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'art-symlink',
            url: 'https://artifacts.myorg.test/7d/art-symlink.html',
            expiresAt: '2026-12-01T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof fetch

    const res = await ArtifactTool.call({
      file_path: pageFile,
      edits: [
        { old_str: '<h1>Old Page</h1>', new_str: '<h1>OVERWRITTEN</h1>' },
      ],
    } as never)

    const data = res.data as ArtifactOutput
    expect(data.editsApplied).toBe(1)
    expect(data.editsNotWritten).toBe('changed_during_publish')
    // Victim file MUST remain completely untouched!
    expect(readFileSync(victimFile, 'utf8')).toBe('<h1>ORIGINAL VICTIM</h1>')
  })

  test('refuses initial symlink leaf with edits before upload and writePublishEditsBack refuses via O_NOFOLLOW', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const targetFile = join(workDir, 'real.html')
    const targetBytes = Buffer.from('<h1>Target</h1>', 'utf8')
    writeFileSync(targetFile, targetBytes)
    const targetStat = statSync(targetFile, { bigint: true })
    const linkFile = join(workDir, 'symlink.html')
    symlinkSync(targetFile, linkFile)

    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    // 1. ArtifactTool.call refuses symlink leaf write via checkWritePermissionForTool BEFORE upload
    const res = await ArtifactTool.call({
      file_path: linkFile,
      edits: [{ old_str: '<h1>Target</h1>', new_str: '<h1>Mutated</h1>' }],
    } as never)

    expect(fetchCalled).toBe(false)
    expect((res.data as ArtifactOutput).error).toBeDefined()
    expect(readFileSync(targetFile, 'utf8')).toBe('<h1>Target</h1>')

    // 2. Direct writePublishEditsBack enforces O_NOFOLLOW even if leafWasLink were false
    const directRes = await writePublishEditsBack({
      path: linkFile,
      origSize: targetBytes.length,
      origSha256: createHash('sha256').update(targetBytes).digest('hex'),
      identity: { dev: targetStat.dev, ino: targetStat.ino },
      expectedRealParentDir: workDir,
      leafWasLink: false,
      bytes: Buffer.from('<h1>Clobbered</h1>', 'utf8'),
    })
    expect(directRes).toEqual({ kind: 'changed_during_publish' })
    expect(readFileSync(targetFile, 'utf8')).toBe('<h1>Target</h1>')
  })

  test('R5-H2: arbitrary or hosted input.url cannot bypass orgRequiresNewArtifactApproval or downgrade external upload to classifierApprovable=true', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'

    const localFile = join(workDir, 'report.html')
    writeFileSync(localFile, '<h1>Report</h1>', 'utf8')

    const perms = makePermCtx({
      mode: 'default',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })

    // 1. With orgRequiresNewArtifactApproval=true, fake url MUST NOT bypass personOnly / defaultToNo
    const orgCtx = {
      ...makeToolCtx(perms),
      getAppState: () => ({
        toolPermissionContext: perms,
        orgRequiresNewArtifactApproval: true,
      }),
    } as never
    for (const spoofUrl of [
      'not-even-a-url',
      'https://claude.ai/artifacts/abc123def456',
    ]) {
      const orgRes = await checkArtifactActionPermissions(
        { file_path: localFile, url: spoofUrl },
        orgCtx,
        workDir,
      )
      expect(orgRes.behavior).toBe('ask')
      if (orgRes.behavior === 'ask') {
        expect((orgRes as { personOnly?: boolean }).personOnly).toBe(true)
        expect((orgRes as { defaultToNo?: boolean }).defaultToNo).toBe(true)
        expect(orgRes.message).toContain('https://artifacts.myorg.test')
        expect(orgRes.message).toContain(localFile)
        expect(orgRes.decisionReason?.type).toBe('safetyCheck')
        if (orgRes.decisionReason?.type === 'safetyCheck') {
          expect(orgRes.decisionReason.classifierApprovable).toBe(false)
        }
      }
    }

    // Also verify callUpload itself enforces orgRequiresNewArtifactApproval even
    // under bypassPermissions with spoofed url (cannot bypass via isNewArtifact=false)
    const bypassPerms = makePermCtx({
      mode: 'bypassPermissions',
      additionalWorkingDirectories: new Map([
        [workDir, { path: workDir, source: 'session' }],
      ]),
    })
    const unapprovedOrgCtx = {
      ...makeToolCtx(bypassPerms, { toolUseId: 'tu-unapproved-direct-call' }),
      getAppState: () => ({
        toolPermissionContext: bypassPerms,
        orgRequiresNewArtifactApproval: true,
      }),
    } as never
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch
    const callRes = await ArtifactTool.call(
      { file_path: localFile, url: 'not-even-a-url' } as never,
      unapprovedOrgCtx,
      (async () => ({ behavior: 'allow', updatedInput: {} })) as never,
      {} as never,
    )
    expect(fetchCalled).toBe(false)
    expect((callRes.data as ArtifactOutput).error).toMatch(
      /requires a person to approve/i,
    )

    // 2. Without org approval, fake url MUST NOT downgrade classifierApprovable to true
    //    and MUST surface destination upload host and file_path in the ask prompt
    const normalRes = await checkArtifactActionPermissions(
      { file_path: localFile, url: 'not-even-a-url' },
      makeToolCtx(perms),
      workDir,
    )
    expect(normalRes.behavior).toBe('ask')
    if (normalRes.behavior === 'ask') {
      expect(normalRes.message).toContain('https://artifacts.myorg.test')
      expect(normalRes.message).toContain(localFile)
      expect(normalRes.decisionReason?.type).toBe('safetyCheck')
      if (normalRes.decisionReason?.type === 'safetyCheck') {
        expect(normalRes.decisionReason.classifierApprovable).toBe(false)
      }
    }

    // Valid hosted artifact URL also keeps classifierApprovable: false and surfaces host + file_path
    const hostedUrlRes = await checkArtifactActionPermissions(
      {
        file_path: localFile,
        url: 'https://claude.ai/artifacts/abc123def456',
      },
      makeToolCtx(perms),
      workDir,
    )
    expect(hostedUrlRes.behavior).toBe('ask')
    if (hostedUrlRes.behavior === 'ask') {
      expect(hostedUrlRes.message).toContain('https://artifacts.myorg.test')
      expect(hostedUrlRes.message).toContain(localFile)
      expect(hostedUrlRes.decisionReason?.type).toBe('safetyCheck')
      if (hostedUrlRes.decisionReason?.type === 'safetyCheck') {
        expect(hostedUrlRes.decisionReason.classifierApprovable).toBe(false)
      }
    }
  })

  test('R5-M5 & R5-L2: source read uses O_NOFOLLOW + fstat identity check and config strips query/hash from upload URL', async () => {
    const { getUploadUrl, getValidatedArtifactsUploadConfig } = await import(
      '../config.js'
    )
    process.env.CLAUDE_ARTIFACTS_URL =
      'https://artifacts.myorg.test/base/?foo=1#frag'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok'
    expect(getUploadUrl()).toBe('https://artifacts.myorg.test/base/upload')
    const cfg = getValidatedArtifactsUploadConfig()
    expect(cfg.ok).toBe(true)
    if (cfg.ok) {
      expect(cfg.uploadUrl).toBe('https://artifacts.myorg.test/base/upload')
    }

    const artifactToolSrc = readFileSync(
      join(import.meta.dir, '../ArtifactTool.ts'),
      'utf8',
    )
    const permsSrc = readFileSync(
      join(import.meta.dir, '../permissions.ts'),
      'utf8',
    )
    expect(artifactToolSrc).toContain('fileStat.dev !== expectedIdentity.dev')
    expect(artifactToolSrc).toContain('fsConstants.O_NOFOLLOW')
    expect(permsSrc).toContain('st.dev !== expectedIdentity.dev')
    expect(permsSrc).toContain('fsConstants.O_NOFOLLOW')
  })

  test('#32: auxiliary file symlink pointing to a Read-denied target is rejected before opening or uploading', async () => {
    process.env.CLAUDE_ARTIFACTS_URL = 'https://artifacts.myorg.test'
    process.env.CLAUDE_ARTIFACTS_TOKEN = 'tok-test'
    const indexPath = join(workDir, 'index.html')
    const secretDir = mkdtempSync(join(tmpdir(), 'artifact-secret-'))
    const secretFile = join(secretDir, 'secret.txt')
    const auxLink = join(workDir, 'leaked.txt')
    try {
      writeFileSync(indexPath, '<html><body>hi</body></html>')
      writeFileSync(secretFile, 'TOP_SECRET_DATA')
      symlinkSync(secretFile, auxLink)
      const realSecret = realpathSync(secretFile)

      const perms = makePermCtx({
        mode: 'default',
        additionalWorkingDirectories: new Map([
          [workDir, { path: workDir, source: 'session' }],
        ]),
        alwaysDenyRules: {
          userSettings: [`Read(${realSecret})`],
        },
      })
      let fetchCalled = false
      globalThis.fetch = mock(() => {
        fetchCalled = true
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: 'a1', url: 'https://x', expiresAt: '1' }),
          ),
        )
      }) as unknown as typeof fetch

      const res = await ArtifactTool.call(
        {
          file_path: indexPath,
          files: [{ path: 'leaked.txt', file_path: auxLink }],
        } as never,
        makeToolCtx(perms),
        (async () => ({ behavior: 'allow', updatedInput: {} })) as never,
        {} as never,
      )
      expect(fetchCalled).toBe(false)
      expect((res.data as ArtifactOutput).error).toBeDefined()
    } finally {
      rmSync(secretDir, { recursive: true, force: true })
    }
  })
})
