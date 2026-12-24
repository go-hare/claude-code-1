import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOriginalCwd, setOriginalCwd } from 'src/bootstrap/state.js'
import { setCwd } from 'src/utils/cwd.js'
import {
  isAgentSdkOrGithubActionsEnvironment,
  isReadOnlyBashAutoAllowBlockedForSdkOrActions,
} from 'src/tools/BashTool/bashPermissions/constantsAndEnv.js'
import { bashToolHasPermission } from 'src/tools/BashTool/bashPermissions/evaluationPipeline.js'
import { bashToolCheckPermission } from 'src/tools/BashTool/bashPermissions/ruleMatching.js'
import {
  bashCommandSetsVariable,
  enforceUnsandboxedVarAssignWithStartupFileAsk,
  shellReadsStartupFilePerCommand,
} from 'src/tools/BashTool/bashPermissions/securityGates.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
  type ToolUseContext,
} from 'src/Tool.js'
import { processAtMentionedFiles } from 'src/utils/attachments/fileAttachments.js'
import {
  filterAtMentionDirEntries,
  isSymlinkOutsideProjectWithoutReadAllow,
} from 'src/utils/attachments/shared.js'
import {
  clearCapturedShellExportsForTesting,
  createAndSaveSnapshot,
  getCapturedShellExports,
  shouldRunShellSnapshotInEmptyDir,
} from 'src/utils/bash/ShellSnapshot.js'
import {
  clearCACertsCache,
  filterTrustedCACertificates,
  getCACertificates,
  validateTrustedCACertificate,
} from 'src/utils/caCerts.js'
import {
  getConditionalRulesForCwdLevelDirectory,
  getMemoryFiles,
  getMemoryFilesForNestedDirectory,
  shouldSkipDefaultHomeDotClaudeInstructions,
} from 'src/utils/claudemd.js'
import { walkPermissionPaths } from 'src/utils/fsOperations.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import * as settingsMod from 'src/utils/settings/settings.js'
import { resolveCapturedShellExportsForSpawn } from 'src/utils/Shell.js'

const tempDirs: string[] = []
const savedEnv = new Map<string, string | undefined>()
const savedCwd = getOriginalCwd()

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key])
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function makePermissionContext(
  overrides: Partial<ToolPermissionContext> = {},
): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    ...overrides,
  }
}

function makeToolUseContext(
  toolPermissionContext: ToolPermissionContext,
  overrides: Partial<ToolUseContext> = {},
): ToolUseContext {
  return {
    abortController: new AbortController(),
    options: {
      isNonInteractiveSession: false,
      tools: [],
      commands: [],
      mcpClients: [],
      mcpResources: {},
      debug: false,
      verbose: false,
      mainLoopModel: 'claude-sonnet-4-6',
    },
    getAppState: () =>
      ({
        toolPermissionContext,
      }) as ReturnType<ToolUseContext['getAppState']>,
    setAppState: () => {},
    readFileState: new Map() as unknown as ToolUseContext['readFileState'],
    ...overrides,
  } as unknown as ToolUseContext
}

function generateTestCert(
  dir: string,
  name: string,
  extConfig: string | null,
): string {
  const keyPath = join(dir, `${name}.key`)
  const certPath = join(dir, `${name}.pem`)
  if (extConfig === null) {
    // Generate an X.509 v1 certificate without basicConstraints extension
    const csrPath = join(dir, `${name}.csr`)
    execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        csrPath,
        '-subj',
        `/CN=${name}`,
      ],
      { stdio: 'ignore' },
    )
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        csrPath,
        '-signkey',
        keyPath,
        '-out',
        certPath,
        '-days',
        '30',
      ],
      { stdio: 'ignore' },
    )
    return readFileSync(certPath, 'utf8')
  }

  const confPath = join(dir, `${name}.cnf`)
  writeFileSync(
    confPath,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ext',
      'prompt = no',
      '[dn]',
      `CN = ${name}`,
      '[v3_ext]',
      extConfig,
    ].join('\n'),
    'utf8',
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '30',
      '-config',
      confPath,
    ],
    { stdio: 'ignore' },
  )
  return readFileSync(certPath, 'utf8')
}

afterEach(() => {
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  savedEnv.clear()
  setOriginalCwd(savedCwd)
  setCwd(savedCwd)
  getMemoryFiles.cache.clear?.()
  clearCACertsCache()
  clearCapturedShellExportsForTesting()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 2A security and breaking rules (2.1.346–2.1.357)', () => {
  describe('#576: Bash allow rules no longer cover commands run through xargs', () => {
    test('Bash(rm *) and Bash(sed *) allow direct commands but do not allow xargs', () => {
      const workDir = makeTempDir('xargs-576-')
      setOriginalCwd(workDir)
      setCwd(workDir)
      const ctx = makePermissionContext({
        mode: 'acceptEdits',
        alwaysAllowRules: {
          userSettings: ['Bash(rm *)', 'Bash(sed *)'],
        },
      })

      expect(
        bashToolCheckPermission({ command: 'rm foo.txt' }, ctx).behavior,
      ).toBe('allow')
      expect(
        bashToolCheckPermission({ command: 'sed -n 1p foo.txt' }, ctx).behavior,
      ).toBe('allow')

      // Breaking (#576): allow rules no longer match `xargs <cmd>`
      const xargsRm = bashToolCheckPermission(
        { command: 'xargs rm foo.txt' },
        ctx,
      )
      expect(xargsRm.behavior).not.toBe('allow')

      const xargsSed = bashToolCheckPermission(
        { command: "xargs sed -i 's/a/b/' foo.txt" },
        ctx,
      )
      expect(xargsSed.behavior).not.toBe('allow')
    })

    test('Bash deny and ask rules still cover xargs invocations, and explicit Bash(xargs rm *) allow rule still works', () => {
      const denyCtx = makePermissionContext({
        alwaysDenyRules: {
          userSettings: ['Bash(rm *)', 'Bash(sed:*)'],
        },
      })
      expect(
        bashToolCheckPermission({ command: 'xargs rm -f foo.txt' }, denyCtx)
          .behavior,
      ).toBe('deny')
      expect(
        bashToolCheckPermission(
          { command: "xargs sed -i 's/a/b/' foo.txt" },
          denyCtx,
        ).behavior,
      ).toBe('deny')

      const askCtx = makePermissionContext({
        alwaysAskRules: {
          userSettings: ['Bash(rm *)'],
        },
      })
      expect(
        bashToolCheckPermission({ command: 'xargs rm foo.txt' }, askCtx)
          .behavior,
      ).toBe('ask')

      const explicitXargsCtx = makePermissionContext({
        alwaysAllowRules: {
          userSettings: ['Bash(xargs rm *)'],
        },
      })
      expect(
        bashToolCheckPermission(
          { command: 'xargs rm foo.txt' },
          explicitXargsCtx,
        ).behavior,
      ).toBe('allow')
    })
  })

  describe('#577: Agent SDK apps and GitHub Actions require permission or Bash allow rule for read-only Bash with shell syntax', () => {
    test('detects Agent SDK and GitHub Actions environments and shell syntax', () => {
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ENTRYPOINT: 'sdk-py',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ENTRYPOINT: 'claude-code-github-action',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ACTION: '1',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_AGENT_SDK_VERSION: '1.0.0',
        }),
      ).toBe(true)
      expect(
        isAgentSdkOrGithubActionsEnvironment({
          CLAUDE_CODE_ENTRYPOINT: 'cli',
        }),
      ).toBe(false)

      expect(
        isReadOnlyBashAutoAllowBlockedForSdkOrActions('ls "$PWD"', {
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        }),
      ).toBe(true)
      expect(
        isReadOnlyBashAutoAllowBlockedForSdkOrActions('ls [a-z]*.ts', {
          CLAUDE_CODE_ENTRYPOINT: 'claude-code-github-action',
        }),
      ).toBe(true)
      expect(
        isReadOnlyBashAutoAllowBlockedForSdkOrActions('ls -la', {
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
        }),
      ).toBe(false)
    })

    test('read-only commands with $ or brackets passthrough under SDK/GHA unless covered by Bash allow rule, but still auto-allow in CLI', () => {
      const emptyCtx = makePermissionContext()
      const allowCtx = makePermissionContext({
        alwaysAllowRules: {
          userSettings: ['Bash(ls *)', 'Bash(grep *)'],
        },
      })

      // Interactive CLI: read-only with $PWD or brackets still auto-allows
      setEnv('CLAUDE_CODE_ENTRYPOINT', 'cli')
      setEnv('CLAUDE_CODE_ACTION', undefined)
      setEnv('CLAUDE_AGENT_SDK_VERSION', undefined)
      expect(
        bashToolCheckPermission({ command: 'ls "$PWD"' }, emptyCtx).behavior,
      ).toBe('allow')
      expect(
        bashToolCheckPermission({ command: 'ls [a-z]*.ts' }, emptyCtx).behavior,
      ).toBe('allow')

      // Agent SDK (sdk-ts) & GitHub Actions: plain read-only still auto-allows,
      // but commands with $ or brackets require permission or a Bash allow rule
      for (const entrypoint of ['sdk-ts', 'claude-code-github-action']) {
        setEnv('CLAUDE_CODE_ENTRYPOINT', entrypoint)
        expect(
          bashToolCheckPermission({ command: 'ls -la' }, emptyCtx).behavior,
        ).toBe('allow')
        expect(
          bashToolCheckPermission({ command: 'ls "$PWD"' }, emptyCtx).behavior,
        ).toBe('passthrough')
        expect(
          bashToolCheckPermission({ command: 'ls [a-z]*.ts' }, emptyCtx)
            .behavior,
        ).toBe('passthrough')
        expect(
          bashToolCheckPermission(
            { command: "grep -E 'foo$' package.json" },
            emptyCtx,
          ).behavior,
        ).toBe('passthrough')
        // Explicit Bash allow rule still allows it
        expect(
          bashToolCheckPermission({ command: 'ls "$PWD"' }, allowCtx).behavior,
        ).toBe('allow')
        expect(
          bashToolCheckPermission(
            { command: "grep -E 'foo$' package.json" },
            allowCtx,
          ).behavior,
        ).toBe('allow')
      }
    })
  })

  describe('#575: TLS refuses root/intermediate certs without CA:TRUE or restricted to another use', () => {
    test('accepts valid CA certs and refuses non-CA, missing basicConstraints, missing keyCertSign, and non-serverAuth EKU certs', () => {
      const dir = makeTempDir('ca-validate-575-')

      const validRootCa = generateTestCert(
        dir,
        'valid-root-ca',
        'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign',
      )
      const validServerAuthCa = generateTestCert(
        dir,
        'valid-server-auth-ca',
        'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nextendedKeyUsage=serverAuth',
      )
      const validAnyEkuCa = generateTestCert(
        dir,
        'valid-any-eku-ca',
        'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nextendedKeyUsage=2.5.29.37.0',
      )
      const leafCert = generateTestCert(
        dir,
        'leaf-ca-false',
        'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth',
      )
      const missingBcCert = generateTestCert(dir, 'missing-bc-v1', null)
      const noKeyCertSignCa = generateTestCert(
        dir,
        'no-key-cert-sign',
        'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment',
      )
      const wrongEkuCa = generateTestCert(
        dir,
        'wrong-eku-ca',
        'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nextendedKeyUsage=clientAuth,emailProtection',
      )

      expect(validateTrustedCACertificate(validRootCa)).toEqual({ ok: true })
      expect(validateTrustedCACertificate(validServerAuthCa)).toEqual({
        ok: true,
      })
      expect(validateTrustedCACertificate(validAnyEkuCa)).toEqual({ ok: true })

      const leafRes = validateTrustedCACertificate(leafCert)
      expect(leafRes.ok).toBe(false)
      if (!leafRes.ok) {
        expect(leafRes.reason).toContain('basicConstraints')
      }

      const missingBcRes = validateTrustedCACertificate(missingBcCert)
      expect(missingBcRes.ok).toBe(false)
      if (!missingBcRes.ok) {
        expect(missingBcRes.reason).toContain('basicConstraints')
      }

      const noKcsRes = validateTrustedCACertificate(noKeyCertSignCa)
      expect(noKcsRes.ok).toBe(false)
      if (!noKcsRes.ok) {
        expect(noKcsRes.reason).toContain('keyCertSign')
      }

      const wrongEkuRes = validateTrustedCACertificate(wrongEkuCa)
      expect(wrongEkuRes.ok).toBe(false)
      if (!wrongEkuRes.ok) {
        expect(wrongEkuRes.reason).toContain('serverAuth')
      }

      // filterTrustedCACertificates keeps only valid CA certs
      const filtered = filterTrustedCACertificates([
        validRootCa,
        leafCert,
        missingBcCert,
        noKeyCertSignCa,
        wrongEkuCa,
        validServerAuthCa,
      ])
      expect(filtered).toHaveLength(2)

      // End-to-end getCACertificates with NODE_EXTRA_CA_CERTS drops invalid certs while keeping valid CA
      const bundlePath = join(dir, 'extra-bundle.pem')
      writeFileSync(
        bundlePath,
        `${validRootCa}\n${leafCert}\n${noKeyCertSignCa}\n${wrongEkuCa}\n`,
        'utf8',
      )
      setEnv('NODE_EXTRA_CA_CERTS', bundlePath)
      clearCACertsCache()
      const store = getCACertificates()
      expect(store).toBeDefined()
      const joinedStore = store!.join('\n')
      expect(joinedStore).toContain(validRootCa.trim())
      expect(joinedStore).not.toContain(leafCert.trim())
      expect(joinedStore).not.toContain(noKeyCertSignCa.trim())
      expect(joinedStore).not.toContain(wrongEkuCa.trim())
    })
  })

  describe('#574: CLAUDE_CONFIG_DIR stops loading ~/.claude instructions', () => {
    test('skips ~/.claude/CLAUDE.md and ~/.claude/rules when CLAUDE_CONFIG_DIR is set, unless explicitly included/linked', async () => {
      const fakeHome = makeTempDir('home-574-')
      const homeDotClaude = join(fakeHome, '.claude')
      const homeRulesDir = join(homeDotClaude, 'rules')
      const projectDir = join(fakeHome, 'my-project')
      const customConfigDir = makeTempDir('custom-cfg-574-')
      const customRulesDir = join(customConfigDir, 'rules')

      mkdirSync(homeRulesDir, { recursive: true })
      mkdirSync(projectDir, { recursive: true })
      mkdirSync(customRulesDir, { recursive: true })

      writeFileSync(
        join(homeDotClaude, 'CLAUDE.md'),
        '# Home Default Instructions\n',
        'utf8',
      )
      writeFileSync(
        join(homeRulesDir, 'home-rule.md'),
        '# Home Default Rule\n',
        'utf8',
      )
      writeFileSync(
        join(projectDir, 'CLAUDE.md'),
        '# Project Instructions\n',
        'utf8',
      )
      writeFileSync(
        join(customConfigDir, 'CLAUDE.md'),
        '# Custom Config Instructions\n',
        'utf8',
      )
      writeFileSync(
        join(customRulesDir, 'custom-rule.md'),
        '# Custom Rule\n',
        'utf8',
      )

      // Helper unit check
      expect(
        shouldSkipDefaultHomeDotClaudeInstructions(fakeHome, {
          HOME: fakeHome,
          CLAUDE_CONFIG_DIR: customConfigDir,
        }),
      ).toBe(true)
      expect(
        shouldSkipDefaultHomeDotClaudeInstructions(projectDir, {
          HOME: fakeHome,
          CLAUDE_CONFIG_DIR: customConfigDir,
        }),
      ).toBe(false)
      expect(
        shouldSkipDefaultHomeDotClaudeInstructions(fakeHome, {
          HOME: fakeHome,
        }),
      ).toBe(false)

      // End-to-end getMemoryFiles with CLAUDE_CONFIG_DIR set
      setEnv('HOME', fakeHome)
      setEnv('CLAUDE_CONFIG_DIR', customConfigDir)
      setOriginalCwd(projectDir)
      setCwd(projectDir)
      getMemoryFiles.cache.clear?.()

      const files = await getMemoryFiles(true)
      const contents = files.map(f => f.content)
      expect(contents.some(c => c.includes('Custom Config Instructions'))).toBe(
        true,
      )
      expect(contents.some(c => c.includes('Custom Rule'))).toBe(true)
      expect(contents.some(c => c.includes('Project Instructions'))).toBe(true)
      // Breaking (#574): ~/.claude/CLAUDE.md and ~/.claude/rules MUST NOT load
      expect(contents.some(c => c.includes('Home Default Instructions'))).toBe(
        false,
      )
      expect(contents.some(c => c.includes('Home Default Rule'))).toBe(false)

      // Nested / conditional helpers also skip ~/.claude when CLAUDE_CONFIG_DIR is set
      const nested = await getMemoryFilesForNestedDirectory(
        fakeHome,
        join(projectDir, 'index.ts'),
        new Set(),
      )
      expect(
        nested.some(f => f.content.includes('Home Default Instructions')),
      ).toBe(false)
      const condRules = await getConditionalRulesForCwdLevelDirectory(
        fakeHome,
        join(projectDir, 'index.ts'),
        new Set(),
      )
      expect(condRules).toEqual([])

      // Opt-in migration path: `@<home>/.claude/CLAUDE.md` in CLAUDE_CONFIG_DIR/CLAUDE.md
      // and symlinked CLAUDE_CONFIG_DIR/rules -> ~/.claude/rules DO load both!
      writeFileSync(
        join(customConfigDir, 'CLAUDE.md'),
        `# Custom Config Instructions\n@${join(homeDotClaude, 'CLAUDE.md')}\n`,
        'utf8',
      )
      rmSync(customRulesDir, { recursive: true, force: true })
      symlinkSync(homeRulesDir, customRulesDir)
      getMemoryFiles.cache.clear?.()

      const optedInFiles = await getMemoryFiles(true)
      const optedInContents = optedInFiles.map(f => f.content)
      expect(
        optedInContents.some(c => c.includes('Home Default Instructions')),
      ).toBe(true)
      expect(optedInContents.some(c => c.includes('Home Default Rule'))).toBe(
        true,
      )
    })
  })

  describe('#134: @-mentions leave out symlinks leading outside project unless Read allow rule covers target', () => {
    test('omits outside symlink mentions by default, keeps inside symlinks, and attaches outside symlink with Read allow rule', async () => {
      const projectDir = makeTempDir('proj-134-')
      const outsideDir = makeTempDir('outside-134-')

      const insideFile = join(projectDir, 'inside.txt')
      const outsideSecret = join(outsideDir, 'secret.txt')
      writeFileSync(insideFile, 'inside content\n', 'utf8')
      writeFileSync(outsideSecret, 'top secret content\n', 'utf8')

      const insideLink = join(projectDir, 'inside-link.txt')
      const outsideLink = join(projectDir, 'outside-link.txt')
      const outsideDirLink = join(projectDir, 'outside-dir-link')
      symlinkSync(insideFile, insideLink)
      symlinkSync(outsideSecret, outsideLink)
      symlinkSync(outsideDir, outsideDirLink)

      setOriginalCwd(projectDir)
      setCwd(projectDir)

      const basePermCtx = makePermissionContext()
      const allowTargetPermCtx = makePermissionContext({
        alwaysAllowRules: {
          // Absolute filesystem paths in Read rules use a leading double slash (`//...`)
          userSettings: [`Read(/${outsideSecret})`],
        },
      })

      // Direct helper checks
      expect(
        isSymlinkOutsideProjectWithoutReadAllow(
          insideLink,
          walkPermissionPaths(insideLink).paths,
          basePermCtx,
        ),
      ).toBe(false)
      expect(
        isSymlinkOutsideProjectWithoutReadAllow(
          outsideLink,
          walkPermissionPaths(outsideLink).paths,
          basePermCtx,
        ),
      ).toBe(true)
      expect(
        isSymlinkOutsideProjectWithoutReadAllow(
          outsideLink,
          walkPermissionPaths(outsideLink).paths,
          allowTargetPermCtx,
        ),
      ).toBe(false)

      // End-to-end processAtMentionedFiles:
      // 1. Inside symlink is attached
      const insideAttachments = await processAtMentionedFiles(
        'Check @inside-link.txt',
        makeToolUseContext(basePermCtx),
        projectDir,
      )
      expect(insideAttachments.length).toBeGreaterThan(0)

      // 2. Outside file symlink is left out without Read allow rule
      const outsideAttachments = await processAtMentionedFiles(
        'Check @outside-link.txt',
        makeToolUseContext(basePermCtx),
        projectDir,
      )
      expect(outsideAttachments).toEqual([])

      // 3. Symlinked directory leading outside is also left out without Read allow rule
      const outsideDirAttachments = await processAtMentionedFiles(
        'Check @outside-dir-link/secret.txt',
        makeToolUseContext(basePermCtx),
        projectDir,
      )
      expect(outsideDirAttachments).toEqual([])

      // 4. With Read allow rule for the target file, outside symlink IS attached
      const allowedAttachments = await processAtMentionedFiles(
        'Check @outside-link.txt',
        makeToolUseContext(allowTargetPermCtx),
        projectDir,
      )
      expect(allowedAttachments.length).toBeGreaterThan(0)

      // 5. Directory listing also filters out symlinks leading outside unless Read allow covers them
      const fakeEntries = [
        { name: 'inside.txt', isFile: () => true, isDirectory: () => false },
        {
          name: 'inside-link.txt',
          isFile: () => false,
          isDirectory: () => false,
        },
        {
          name: 'outside-link.txt',
          isFile: () => false,
          isDirectory: () => false,
        },
      ]
      expect(
        filterAtMentionDirEntries(fakeEntries, projectDir, basePermCtx),
      ).toEqual(['inside.txt', 'inside-link.txt'])
      expect(
        filterAtMentionDirEntries(fakeEntries, projectDir, allowTargetPermCtx),
      ).toEqual(['inside.txt', 'inside-link.txt', 'outside-link.txt'])
    })
  })

  describe('#416: Sandboxed sessions on macOS/Linux run shell startup files in an empty folder and omit Desktop startup variables', () => {
    test('shouldRunShellSnapshotInEmptyDir and resolveCapturedShellExportsForSpawn gate by sandbox & OS', () => {
      expect(shouldRunShellSnapshotInEmptyDir(true, 'macos')).toBe(true)
      expect(shouldRunShellSnapshotInEmptyDir(true, 'linux')).toBe(true)
      expect(shouldRunShellSnapshotInEmptyDir(true, 'windows')).toBe(false)
      expect(shouldRunShellSnapshotInEmptyDir(false, 'macos')).toBe(false)
      expect(shouldRunShellSnapshotInEmptyDir(false, 'linux')).toBe(false)

      // Even for an unsandboxed command (shouldUseSandbox=false), when the session
      // is sandboxed on macOS/Linux, captured shell exports are not injected.
      expect(resolveCapturedShellExportsForSpawn('bash', false, true)).toBe(
        undefined,
      )
    })

    test('createAndSaveSnapshot runs startup files in an empty folder and skips Desktop variable capture when sandboxEnabled', async () => {
      const fakeHome = makeTempDir('home-416-')
      const configDir = makeTempDir('cfg-416-')
      const projectDir = makeTempDir('proj-416-')

      // Create a project-local marker file and a ~/.bashrc that loads project-only
      // aliases/functions if the marker exists in $PWD, and exports a Desktop var.
      writeFileSync(join(projectDir, '.project-marker'), 'yes\n', 'utf8')
      writeFileSync(
        join(fakeHome, '.bashrc'),
        [
          'export DESKTOP_TEST_VAR_416=from_bashrc',
          'if [ -f ".project-marker" ]; then',
          '  alias proj_only_alias_416="echo from-project"',
          '  proj_only_fn_416() { echo from-project; }',
          'fi',
        ].join('\n') + '\n',
        'utf8',
      )

      setEnv('HOME', fakeHome)
      setEnv('CLAUDE_CONFIG_DIR', configDir)
      setEnv('CLAUDE_CODE_ENTRYPOINT', 'claude-desktop')
      clearCapturedShellExportsForTesting()

      const origProcessCwd = process.cwd()
      process.chdir(projectDir)
      try {
        // Sandboxed snapshot: runs in empty folder -> no project-only alias/fn,
        // and no Desktop shell export capture
        const sandboxedSnap = await createAndSaveSnapshot('/bin/bash', [], {
          sandboxEnabled: true,
        })
        expect(sandboxedSnap).toBeDefined()
        const sandboxedContent = readFileSync(sandboxedSnap!, 'utf8')
        expect(sandboxedContent).not.toContain('proj_only_alias_416')
        expect(sandboxedContent).not.toContain('proj_only_fn_416')
        expect(getCapturedShellExports()).toBeUndefined()

        // Unsandboxed snapshot: runs in project cwd -> project-only alias/fn & Desktop var load
        const unsandboxedSnap = await createAndSaveSnapshot('/bin/bash', [], {
          sandboxEnabled: false,
        })
        expect(unsandboxedSnap).toBeDefined()
        const unsandboxedContent = readFileSync(unsandboxedSnap!, 'utf8')
        expect(unsandboxedContent).toContain('proj_only_alias_416')
        expect(unsandboxedContent).toContain('proj_only_fn_416')
        expect(getCapturedShellExports()?.DESKTOP_TEST_VAR_416).toBe(
          'from_bashrc',
        )
      } finally {
        process.chdir(origProcessCwd)
      }
    })
  })

  describe('#417: Sandboxed sessions ask before a Bash command setting a variable runs outside the sandbox when shell reads per-command startup file', () => {
    test('detects per-command shell startup files (.zshenv, /etc/zshenv, BASH_ENV, ENV) and variable assignments', () => {
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/zsh',
          env: { HOME: '/Users/alice' },
          fileExists: p => p === '/Users/alice/.zshenv',
        }),
      ).toBe(true)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/zsh',
          env: { HOME: '/Users/alice', ZDOTDIR: '/tmp/zdot' },
          fileExists: p => p === '/tmp/zdot/.zshenv',
        }),
      ).toBe(true)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/zsh',
          env: { HOME: '/Users/alice' },
          fileExists: p => p === '/etc/zshenv',
        }),
      ).toBe(true)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/zsh',
          env: { HOME: '/Users/alice' },
          fileExists: () => false,
        }),
      ).toBe(false)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/bash',
          env: { BASH_ENV: '/tmp/init.sh' },
          fileExists: () => false,
        }),
      ).toBe(true)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/bash',
          env: {},
          fileExists: () => false,
        }),
      ).toBe(false)
      expect(
        shellReadsStartupFilePerCommand({
          shellPath: '/bin/sh',
          env: { ENV: '/tmp/shrc' },
          fileExists: () => false,
        }),
      ).toBe(true)

      expect(bashCommandSetsVariable('FOO=bar docker ps')).toBe(true)
      expect(bashCommandSetsVariable('NODE_ENV=test docker ps')).toBe(true)
      expect(bashCommandSetsVariable('FOO=1; docker ps')).toBe(true)
      expect(bashCommandSetsVariable('export FOO=1 && docker ps')).toBe(true)
      expect(bashCommandSetsVariable('env FOO=1 docker ps')).toBe(true)
      expect(bashCommandSetsVariable('docker ps')).toBe(false)
      expect(bashCommandSetsVariable('grep --color=always foo file.txt')).toBe(
        false,
      )
    })

    test('downgrades unsandboxed variable-setting commands from allow to ask when sandbox enabled and shell reads .zshenv (preserving deny)', async () => {
      const sbEnabled = spyOn(
        SandboxManager,
        'isSandboxingEnabled',
      ).mockReturnValue(true)
      const settingsSpy = spyOn(
        settingsMod,
        'getSettings_DEPRECATED',
      ).mockReturnValue({
        sandbox: {
          enabled: true,
          excludedCommands: ['docker:*'],
        },
      })
      const sbAutoAllow = spyOn(
        SandboxManager,
        'isAutoAllowBashIfSandboxedEnabled',
      ).mockReturnValue(true)

      const fakeHome = makeTempDir('home-417-')
      writeFileSync(join(fakeHome, '.zshenv'), '# zshenv\n', 'utf8')
      setEnv('HOME', fakeHome)
      setEnv('SHELL', '/bin/zsh')
      setEnv('ZDOTDIR', undefined)

      try {
        const allowDockerCtx = makePermissionContext({
          alwaysAllowRules: {
            userSettings: ['Bash(docker *)'],
          },
        })

        // Command setting a variable (even a normally safe var like NODE_ENV)
        // running outside sandbox (excluded command) MUST ask when .zshenv exists
        const withVar = await bashToolHasPermission(
          { command: 'NODE_ENV=test docker ps' },
          makeToolUseContext(allowDockerCtx),
        )
        expect(withVar.behavior).toBe('ask')
        expect(withVar.decisionReason?.type).toBe('other')

        // Command NOT setting a variable running outside sandbox remains allowed
        const withoutVar = await bashToolHasPermission(
          { command: 'docker ps' },
          makeToolUseContext(allowDockerCtx),
        )
        expect(withoutVar.behavior).toBe('allow')

        // Explicit deny rule still wins over ask
        const denyDockerCtx = makePermissionContext({
          alwaysDenyRules: {
            userSettings: ['Bash(docker *)'],
          },
        })
        const denied = await bashToolHasPermission(
          { command: 'FOO=bar docker ps' },
          makeToolUseContext(denyDockerCtx),
        )
        expect(denied.behavior).toBe('deny')

        // Direct helper check: when shell does NOT read per-command startup file,
        // allow decision is preserved
        const allowedRes = {
          behavior: 'allow' as const,
          updatedInput: { command: 'NODE_ENV=test docker ps' },
        }
        const noStartup = enforceUnsandboxedVarAssignWithStartupFileAsk(
          { command: 'NODE_ENV=test docker ps' },
          allowedRes,
          undefined,
          {
            shellPath: '/bin/zsh',
            env: { HOME: '/nonexistent' },
            fileExists: () => false,
          },
        )
        expect(noStartup.behavior).toBe('allow')
      } finally {
        sbEnabled.mockRestore()
        settingsSpy.mockRestore()
        sbAutoAllow.mockRestore()
      }
    })
  })
})
