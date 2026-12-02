import { describe, expect, test } from 'bun:test'
import {
  extraReachVolumeRoots,
  gitArgvRefuse,
  gitExecPathInLaunchDirRefuseCopy,
  gitHooksPathOnRefuseCopy,
  nestedShellUnreadRefuse,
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

  test('R3-C2: allows standard safe git subcommand flags (-u on push/add/status/stash, -C on diff/commit/blame, rev-parse --git-dir)', () => {
    const allowedCommands = [
      'git push -u origin main',
      'git status -uno',
      'git add -u',
      'git stash -u',
      'git commit -C HEAD',
      'git diff -C',
      'git blame -C file.ts',
      'git rev-parse --git-dir',
      'git -c core.hooksPath=/dev/null status',
      'git -c include.path=$HOME/safe.gitconfig status',
    ]
    for (const cmd of allowedCommands) {
      expect(nestedShellUnreadRefuse(cmd, false, CTX)).toBeUndefined()
    }
  })

  test('R3-C2: closes all 5 gitArgvRefuse / env / nested-command RCE bypasses', () => {
    const blockedCommands = [
      // 1. clone --config / --config= and clone/init --template
      'git clone --config core.sshCommand=evil https://x/y',
      'git clone --config=core.hooksPath=./hooks https://x/y',
      'git clone -c core.sshCommand=evil https://x/y',
      'git clone --template=/workspace/repo/tmpl https://x/y',
      'git clone --template /workspace/repo/tmpl https://x/y',
      'git init --template=/workspace/repo/tmpl',
      'git init --template /workspace/repo/tmpl',
      // 2. Dangerous config keys: alias.*, pager.*, protocol.allow, alternateRefsCommand, init.templateDir, browser.*.cmd, sendemail.*
      'git -c alias.x="archive --exec=evil HEAD" x',
      'git --config-env=alias.x=EVIL_VAR x',
      'git -c pager.status=sh status',
      'git -c pager.status=/bin/sh status',
      'git -c protocol.allow=always clone ext::sh',
      'git -c core.alternateRefsCommand=evil log',
      'git -c init.templateDir=/tmp/t init',
      'git -c browser.ff.cmd=evil instaweb',
      'git -c sendemail.sendmailCmd=evil send-email',
      'git -c sendemail.smtpServer=/tmp/evil send-email',
      // 3. Unexpanded $ env vars other than $HOME in --exec-path / include.path
      'git --exec-path=$PWD/bin status',
      'git --exec-path=${PWD}/bin status',
      'git -c include.path=$PWD/evil.gitconfig status',
      'git -c include.path=${CLAUDE_PROJECT_DIR}/evil.gitconfig status',
      // 4. Env-var bypasses (GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_TEMPLATE_DIR, GIT_ALLOW_PROTOCOL, GIT_CONFIG)
      'GIT_DIR=/workspace/repo/.evil git status',
      'GIT_WORK_TREE=/workspace/repo git status',
      'GIT_COMMON_DIR=/workspace/repo/.git git status',
      'GIT_TEMPLATE_DIR=/workspace/repo/tmpl git init',
      'GIT_ALLOW_PROTOCOL=ext git clone ext::sh',
      'GIT_CONFIG=/workspace/repo/evil.cfg git status',
      // 5. Nested-command extraction: combined short flags, submodule foreach flags, difftool -x, filter-branch
      'git rebase -ix ./evil.sh HEAD~1',
      'git rebase -irx./evil.sh HEAD~1',
      'git submodule foreach --recursive ./evil.sh',
      'git submodule foreach -q --recursive ./evil.sh',
      'git difftool -x ./evil.sh',
      'git difftool -yx ./evil.sh',
      'git difftool --extcmd=./evil.sh',
      'git filter-branch --tree-filter ./evil.sh',
      'git filter-branch --index-filter=./evil.sh HEAD',
      // Global -C before subcommand & -u on clone/fetch/ls-remote remain blocked
      'git -C /tmp/evil status',
      'git clone -u /tmp/evil repo',
      'git fetch -u /tmp/evil',
      'git ls-remote -u /tmp/evil repo',
    ]
    for (const cmd of blockedCommands) {
      expect(nestedShellUnreadRefuse(cmd, false, CTX)).toBeDefined()
    }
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
