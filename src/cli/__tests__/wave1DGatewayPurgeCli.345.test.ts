import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEPRECATED_DESKTOP_SETTINGS_DEC_2026,
  REQUIRE_LOADED_SETTINGS_NO_POLICY_ERROR,
  validateClaudeAppsGatewayStartupConfig,
  validateGatewayDesktopSettings,
} from '../handlers/claudeAppsGateway.js'
import {
  type GatewayRefusedAuditRow,
  type GatewaySignInAuditRow,
  parseGatewayConfig,
  resolveGatewayClientIp,
  startGatewayServer,
} from '../handlers/gatewayServer.js'
import {
  checkPurgePathSymlinkSafety,
  inspectPurgeSymlinkFailure,
  isWindowsNetworkShareTarget,
  purgeProjectHandler,
} from '../handlers/purgeProject.js'
import { goalNonInteractive } from '../../commands/goal/index.js'
import changelogCommand from '../../commands/release-notes/index.js'
import { filterChangelogNotes } from '../../commands/release-notes/release-notes.js'
import {
  classifyGuiEditor,
  splitEditorCommandArgs,
} from '../../utils/editor.js'
import { unescapeDraggedPath } from '../../utils/path.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origConfigDir = process.env.CLAUDE_CONFIG_DIR
const origExitCode = process.exitCode

afterEach(() => {
  if (origConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = origConfigDir
  }
  process.exitCode = origExitCode ?? 0
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function localPost(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('Wave 1D (2.1.337 -> 2.1.345): Gateway CLI, Purge & Slash Commands', () => {
  test('#28 unescapeDraggedPath unescapes Finder/terminal dragged paths', () => {
    expect(unescapeDraggedPath('/Users/me/My\\ Project/\\(v2\\)/file.ts')).toBe(
      '/Users/me/My Project/(v2)/file.ts',
    )
    expect(unescapeDraggedPath("'/Users/me/My Folder/a.txt'")).toBe(
      '/Users/me/My Folder/a.txt',
    )
    expect(unescapeDraggedPath('"/Users/me/My Folder/a.txt"')).toBe(
      '/Users/me/My Folder/a.txt',
    )
  })

  test('#30 splitEditorCommandArgs and classifyGuiEditor handle quoted $EDITOR/$VISUAL values', () => {
    expect(
      splitEditorCommandArgs(
        '"/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl" --wait',
      ),
    ).toEqual([
      '/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl',
      '--wait',
    ])
    expect(
      classifyGuiEditor(
        '"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --wait',
      ),
    ).toBe('code')
    expect(splitEditorCommandArgs("nvim -u 'my init.vim'")).toEqual([
      'nvim',
      '-u',
      'my init.vim',
    ])
  })

  test('#127 managed.require_loaded_settings fails fast without policy and refuses inference without loaded settings', async () => {
    expect(() =>
      validateClaudeAppsGatewayStartupConfig({
        managedPolicies: [],
        requireLoadedSettings: true,
      }),
    ).toThrow(REQUIRE_LOADED_SETTINGS_NO_POLICY_ERROR)

    const badConfig = parseGatewayConfig(`
listen: "127.0.0.1:0"
managed:
  require_loaded_settings: true
  policies: []
`)
    await expect(startGatewayServer(badConfig)).rejects.toThrow(
      REQUIRE_LOADED_SETTINGS_NO_POLICY_ERROR,
    )

    const auditRows: GatewayRefusedAuditRow[] = []
    const goodConfig = parseGatewayConfig(`
listen: "127.0.0.1:0"
auth:
  allow_unauthenticated: true
upstreams:
  anthropic:
    url: "http://127.0.0.1:9"
managed:
  require_loaded_settings: true
  policies:
    - label: org-default
      payload:
        settings:
          maxEffortLevel: high
`)
    const server = await startGatewayServer(goodConfig, {
      onAuditRow: row => auditRows.push(row),
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: 'msg_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    try {
      const refused = await localPost(
        `${server.url}/v1/messages`,
        {
          'content-type': 'application/json',
          'user-agent': 'claude-code/2.1.345',
        },
        JSON.stringify({ model: 'claude-sonnet-5-5', messages: [] }),
      )
      expect(refused.status).toBe(403)
      expect(auditRows.length).toBe(1)
      expect(auditRows[0]!.reason).toBe('must_load_settings')
      expect(auditRows[0]!['http.user_agent']).toBe('claude-code/2.1.345')
      expect(auditRows[0]!.client_ip).toBe('127.0.0.1')

      const allowed = await localPost(
        `${server.url}/v1/messages`,
        {
          'content-type': 'application/json',
          'x-claude-managed-settings-loaded': 'true',
        },
        JSON.stringify({ model: 'claude-sonnet-5-5', messages: [] }),
      )
      expect(allowed.status).toBe(200)
    } finally {
      await server.close()
    }
  })

  test('#128 gateway resolves client_ip via trusted_proxies, warns on unparseable XFF, and audits sign-in events with client_ip & http.user_agent', async () => {
    const warnings: string[] = []
    // Trusted proxy with valid XFF
    expect(
      resolveGatewayClientIp({
        remoteAddress: '10.0.0.5',
        xForwardedFor: '203.0.113.42, 10.0.0.5',
        trustedProxies: ['10.0.0.0/8'],
        warn: msg => warnings.push(msg),
      }),
    ).toBe('203.0.113.42')

    // Untrusted peer ignores spoofed XFF
    expect(
      resolveGatewayClientIp({
        remoteAddress: '198.51.100.9',
        xForwardedFor: '203.0.113.42',
        trustedProxies: ['10.0.0.0/8'],
      }),
    ).toBe('198.51.100.9')

    // Unparseable XFF via trusted proxy logs gateway_xff_unparseable & falls back to proxy IP
    expect(
      resolveGatewayClientIp({
        remoteAddress: '10.0.0.5',
        xForwardedFor: 'unknown',
        trustedProxies: ['10.0.0.0/8'],
        warn: msg => warnings.push(msg),
      }),
    ).toBe('10.0.0.5')
    expect(warnings.some(w => w.includes('gateway_xff_unparseable'))).toBe(true)

    // Live server sign-in audit event carries client_ip and http.user_agent
    const signIns: GatewaySignInAuditRow[] = []
    const config = parseGatewayConfig(`
listen:
  host: "127.0.0.1"
  port: 0
  trusted_proxies: ["127.0.0.1"]
auth:
  allow_unauthenticated: true
`)
    const server = await startGatewayServer(config, {
      onSignInAuditRow: row => signIns.push(row),
      handleSignIn: async () => ({
        status: 200,
        outcome: 'allowed',
        subject: 'user-123',
        body: { access_token: 'tok' },
      }),
    })
    try {
      const resp = await localPost(
        `${server.url}/device/token`,
        {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.77',
          'user-agent': 'ClaudeDesktop/4.4212',
        },
        JSON.stringify({ device_code: 'abc' }),
      )
      expect(resp.status).toBe(200)
      expect(signIns.length).toBe(1)
      expect(signIns[0]!.event).toBe('device.token')
      expect(signIns[0]!.client_ip).toBe('203.0.113.77')
      expect(signIns[0]!['http.user_agent']).toBe('ClaudeDesktop/4.4212')
    } finally {
      await server.close()
    }
  })

  test('#129 & #257 gateway warns on December 17, 2026 deprecated Desktop settings and allows removed/unknown Desktop keys to start', async () => {
    expect(DEPRECATED_DESKTOP_SETTINGS_DEC_2026).toHaveLength(4)
    const warnings = validateGatewayDesktopSettings([
      {
        label: 'corp-desktop',
        desktop: {
          chatTabEnabled: true,
          chatAdvancedFileAnalysisEnabled: false,
          isChatAdvancedFileAnalysisEnabled: false,
          coworkTabEnabled: false,
          legacyRemovedDesktopFlag: true,
        },
      },
    ])
    expect(
      warnings.filter(w => w.includes('December 17, 2026 (12:00 PM PT)')),
    ).toHaveLength(4)
    expect(
      warnings.some(
        w =>
          w.includes('November 10, 2026 (12:00 PM PT)') &&
          w.includes('coworkTabEnabled'),
      ),
    ).toBe(true)
    expect(
      warnings.some(
        w =>
          w.includes('legacyRemovedDesktopFlag') &&
          w.includes(
            "unknown to the apps gateway's bundled Claude Desktop schema",
          ),
      ),
    ).toBe(true)

    // Gateway still starts cleanly when a removed/unknown desktop key is configured (#257)
    const startupWarnings: string[] = []
    const config = parseGatewayConfig(`
listen: "127.0.0.1:0"
auth:
  allow_unauthenticated: true
managed:
  policies:
    - label: corp-desktop
      desktop:
        removedSettingFromOlderRelease: false
`)
    const server = await startGatewayServer(config, {
      warn: msg => startupWarnings.push(msg),
    })
    try {
      expect(
        startupWarnings.some(w => w.includes('removedSettingFromOlderRelease')),
      ).toBe(true)
    } finally {
      await server.close()
    }
  })

  test('#145 goalNonInteractive has immediate: true so /goal clear runs during active turns', () => {
    expect(goalNonInteractive.immediate).toBe(true)
    expect(goalNonInteractive.supportsNonInteractive).toBe(true)
  })

  test('#349 /changelog is primary command with /release-notes alias and search filtering', () => {
    expect(changelogCommand.name).toBe('changelog')
    expect(changelogCommand.aliases).toContain('release-notes')
    const sampleNotes = [
      ['2.1.345', ['Added /changelog search', 'Fixed Windows purge symlinks']],
      ['2.1.344', ['Updated MCP OAuth']],
    ] as const
    const filtered = filterChangelogNotes(sampleNotes, 'windows')
    expect(filtered).toHaveLength(1)
    expect(filtered[0]![0]).toBe('2.1.345')
    expect(filtered[0]![1]).toEqual(['Fixed Windows purge symlinks'])
  })

  test('#326 & #360 claude purge refuses symlinks and Windows network-share symlinks leaving targets untouched', async () => {
    expect(isWindowsNetworkShareTarget('\\\\fileserver\\share\\claude')).toBe(
      true,
    )
    expect(isWindowsNetworkShareTarget('//fileserver/share/claude')).toBe(true)
    expect(isWindowsNetworkShareTarget('\\\\?\\UNC\\fileserver\\share')).toBe(
      true,
    )
    expect(isWindowsNetworkShareTarget('C:\\Users\\me\\.claude')).toBe(false)

    // Real symlink test on POSIX: ~/.claude/projects/<proj> is a symlink to external folder
    const root = makeTempDir('wave1d-purge-')
    const claudeHome = join(root, '.claude')
    const externalDir = join(root, 'external-secret')
    mkdirSync(join(claudeHome, 'projects'), { recursive: true })
    mkdirSync(externalDir, { recursive: true })
    const secretFile = join(externalDir, 'keep-me.txt')
    writeFileSync(secretFile, 'do not delete')

    const projectPath = join(root, 'my-repo')
    mkdirSync(projectPath, { recursive: true })
    // Sanitized project dir name matches sessionPaths.getProjectDir
    process.env.CLAUDE_CONFIG_DIR = claudeHome
    const { getProjectDir } = await import('../../utils/sessionPaths.js')
    const projectDir = getProjectDir(projectPath)
    symlinkSync(externalDir, projectDir)

    const safetyFail = await checkPurgePathSymlinkSafety(
      projectDir,
      'project transcripts (.jsonl) and memory/',
    )
    expect(safetyFail).not.toBeNull()
    expect(safetyFail!.code).toBe('delete_failed_SYMLINK')
    expect(safetyFail!.message).toContain(
      'was not removed because it is a symlink.',
    )

    // Run purgeProjectHandler --yes and confirm external file is untouched & exitCode = 1
    process.exitCode = 0
    await purgeProjectHandler({ yes: true }, projectPath)
    expect(process.exitCode).toBe(1)
    expect(existsSync(secretFile)).toBe(true)
    expect(readFileSync(secretFile, 'utf8')).toBe('do not delete')

    // Windows network-share symlink detection (#360)
    const winNetFail = await inspectPurgeSymlinkFailure(
      'C:\\Users\\dev\\.claude',
      'Claude Code files',
      {
        platform: 'win32',
        lstatImpl: (async () => ({
          isSymbolicLink: () => true,
        })) as unknown as typeof import('fs/promises').lstat,
        readlinkImpl: (async () =>
          '\\\\corp-nas\\home\\dev\\.claude') as unknown as typeof import('fs/promises').readlink,
      },
    )
    expect(winNetFail).not.toBeNull()
    expect(winNetFail!.code).toBe('delete_failed_ERR_SYMLINK_TO_NETWORK_PATH')
    expect(winNetFail!.message).toContain('network share')
  })
})
