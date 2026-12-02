import { describe, expect, test } from 'bun:test'
import {
  extraReachVolumeRoots,
  gitArgvRefuse,
  gitExecPathInLaunchDirRefuseCopy,
  gitHooksPathOnRefuseCopy,
  tokenizeArgv,
  type ShellScanContext,
} from '../extraReach.js'

const CTX: ShellScanContext = {
  roots: ['/workspace/repo'],
  home: '/home/user',
}

describe('Auditor C fixes — extraReach gitArgvRefuse & volume roots', () => {
  test('C-H16: blocks upload-pack, receive-pack, -u, archive --exec, --git-dir, --work-tree, -C', () => {
    const blockedCases = [
      ['clone', '--upload-pack=/tmp/evil', 'repo'],
      ['clone', '--upload-pack', '/tmp/evil', 'repo'],
      ['push', '--receive-pack=/tmp/evil', 'origin'],
      ['push', '--receive-pack', '/tmp/evil', 'origin'],
      ['clone', '-u', '/tmp/evil', 'repo'],
      ['clone', '-u/tmp/evil', 'repo'],
      ['archive', '--exec=/tmp/evil', 'HEAD'],
      ['archive', '--exec', '/tmp/evil', 'HEAD'],
      ['--git-dir=/tmp/evil/.git', 'status'],
      ['--git-dir', '/tmp/evil/.git', 'status'],
      ['--work-tree=/tmp/evil', 'status'],
      ['--work-tree', '/tmp/evil', 'status'],
      ['-C', '/tmp/evil', 'status'],
      ['-C/tmp/evil', 'status'],
    ]
    for (const argv of blockedCases) {
      expect(gitArgvRefuse(tokenizeArgv(argv), [], [], CTX)).toBeDefined()
    }
  })

  test('C-H16: blocks dangerous git config keys (credential.*.helper, filter.*, remote.*, merge.*, diff.*, protocol.ext.allow)', () => {
    const dangerousConfigs = [
      'credential.https://example.com.helper=evil',
      'filter.lfs.clean=evil',
      'filter.lfs.smudge=evil',
      'filter.lfs.process=evil',
      'remote.origin.uploadpack=evil',
      'remote.origin.receivepack=evil',
      'merge.custom.driver=evil',
      'diff.custom.textconv=evil',
      'difftool.custom.cmd=evil',
      'mergetool.custom.cmd=evil',
      'protocol.ext.allow=always',
    ]
    for (const kv of dangerousConfigs) {
      expect(
        gitArgvRefuse(tokenizeArgv(['-c', kv, 'status']), [], [], CTX),
      ).toBeDefined()
    }
  })

  test('C-H16: blocks absolute paths inside ctx.roots for --exec-path, core.hooksPath, and include.path', () => {
    expect(
      gitArgvRefuse(
        tokenizeArgv(['--exec-path=/workspace/repo/bin', 'status']),
        [],
        [],
        CTX,
      ),
    ).toBe(gitExecPathInLaunchDirRefuseCopy())
    expect(
      gitArgvRefuse(
        tokenizeArgv(['--exec-path', '/workspace/repo/bin', 'status']),
        [],
        [],
        CTX,
      ),
    ).toBe(gitExecPathInLaunchDirRefuseCopy())
    expect(
      gitArgvRefuse(
        tokenizeArgv(['-c', 'core.hooksPath=/workspace/repo/.hooks', 'status']),
        [],
        [],
        CTX,
      ),
    ).toBe(gitHooksPathOnRefuseCopy())
    expect(
      gitArgvRefuse(
        tokenizeArgv([
          '-c',
          'include.path=/workspace/repo/evil.gitconfig',
          'status',
        ]),
        [],
        [],
        CTX,
      ),
    ).toBeDefined()
    // Outside ctx.roots remains permitted for safe hooksPath
    expect(
      gitArgvRefuse(
        tokenizeArgv(['-c', 'core.hooksPath=/dev/null', 'status']),
        [],
        [],
        CTX,
      ),
    ).toBeUndefined()
  })

  test('C-H16: extracts rebase --exec=<cmd> and -x<cmd> into nested scan list', () => {
    const nestedEq: string[] = []
    gitArgvRefuse(
      tokenizeArgv(['rebase', '--exec=./evil.sh', 'HEAD~1']),
      [],
      nestedEq,
      CTX,
    )
    expect(nestedEq).toEqual(['./evil.sh'])

    const nestedShort: string[] = []
    gitArgvRefuse(
      tokenizeArgv(['rebase', '-x./evil.sh', 'HEAD~1']),
      [],
      nestedShort,
      CTX,
    )
    expect(nestedShort).toEqual(['./evil.sh'])
  })

  test('C-M21: extraReachVolumeRoots returns Windows drive/UNC roots when applicable', () => {
    expect(
      extraReachVolumeRoots(
        { spelling: 'D:\\repo', verdict: 'opaque' },
        'C:\\launch',
      ),
    ).toEqual(['D:\\', 'C:\\'])
    expect(
      extraReachVolumeRoots(
        { spelling: '\\\\filesrv\\share\\sub', verdict: 'opaque' },
        '/launch',
      ),
    ).toEqual(['\\\\filesrv\\share'])
    expect(
      extraReachVolumeRoots({ spelling: '/x', verdict: 'opaque' }, '/launch'),
    ).toEqual(['/'])
  })
})
