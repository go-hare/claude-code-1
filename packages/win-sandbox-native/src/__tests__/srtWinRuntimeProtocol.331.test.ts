import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  certThumbprint,
  checkWindowsDependenciesAsync,
  checkWindowsSandboxStatusAsync,
  generateCa,
  getWindowsSandboxCaCert,
  getWindowsSandboxUserStatusAsync,
  getWindowsWfpStatusAsync,
  grantWindowsAcl,
  installWindowsSandbox,
  resolveSrtWin,
  restoreWindowsAcl,
  revokeWindowsAcl,
  SRT_WIN_DISPATCH_ARG1,
  stampWindowsAcl,
  uninstallWindowsSandbox,
  verifyWindowsWfpEgress,
  WindowsSandboxError as RuntimeWindowsSandboxError,
  windowsTrustCaAsync,
} from '@anthropic-ai/sandbox-runtime'
import {
  createSrtWinNativeProvider,
  resolveSrtWinBinaryPath,
  SRT_WIN_EXIT_CODES,
} from '../index.js'

function makeStateScopedSrtWinExe(binPath: string, stateDir: string): string {
  const shimPath = join(stateDir, 'srt-win-shim.sh')
  writeFileSync(
    shimPath,
    `#!/bin/sh\nSRT_WIN_TEST_STATE_DIR=${JSON.stringify(stateDir)} exec ${JSON.stringify(binPath)} "$@"\n`,
    'utf8',
  )
  chmodSync(shimPath, 0o755)
  return shimPath
}

describe('srt-win @anthropic-ai/sandbox-runtime@0.0.73 CLI protocol parity', () => {
  let stateDir: string
  let binPath: string
  let scopedBinPath: string

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'srt-win-rt-proto-'))
    const resolved = resolveSrtWinBinaryPath()
    expect(resolved).not.toBeNull()
    binPath = resolved!
    scopedBinPath = makeStateScopedSrtWinExe(binPath, stateDir)
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  test('strips leading --srt-win sentinel and satisfies checkWindowsDependenciesAsync + status + verifyWindowsWfpEgress', async () => {
    const srtWin = resolveSrtWin({ path: scopedBinPath })
    expect(srtWin.prependArgs).toEqual([SRT_WIN_DISPATCH_ARG1])

    const preInstallDeps = await checkWindowsDependenciesAsync({ srtWin })
    expect(preInstallDeps.errors.length).toBeGreaterThan(0)
    expect(preInstallDeps.errors[0]).toContain(
      'Sandbox user is not provisioned',
    )

    const customGuid = '11223344-5566-4777-8899-aabbccddeeff'
    const installed = installWindowsSandbox({
      srtWin,
      sublayerGuid: customGuid,
      proxyPortRange: [60080, 60089],
    })
    expect(installed.user.provisioned).toBe(true)
    expect(installed.user.credPresent).toBe(true)
    expect(installed.user.sid).toBeDefined()
    expect(installed.user.groupExists).toBe(true)
    expect(installed.user.inSandboxGroup).toBe(true)
    expect(installed.user.hiddenFromLogon).toBe(true)
    expect(installed.wfp.state).toBe('installed')
    expect(installed.wfp.filters).toBeGreaterThanOrEqual(4)
    expect(installed.wfp.portRange).toEqual([60080, 60089])

    const postInstallDeps = await checkWindowsDependenciesAsync({
      srtWin,
      sublayerGuid: customGuid,
    })
    expect(postInstallDeps.errors).toEqual([])

    const userStatus = await getWindowsSandboxUserStatusAsync({ srtWin })
    expect(userStatus.provisioned).toBe(true)
    expect(userStatus.credPresent).toBe(true)
    expect(userStatus.sid).toBe(installed.user.sid)

    const wfpStatus = await getWindowsWfpStatusAsync({
      srtWin,
      sublayerGuid: customGuid,
    })
    expect(wfpStatus.state).toBe('installed')
    expect(wfpStatus.portRange).toEqual([60080, 60089])

    const combinedStatus = await checkWindowsSandboxStatusAsync({
      srtWin,
      sublayerGuid: customGuid,
    })
    expect(combinedStatus.user.provisioned).toBe(true)
    expect(combinedStatus.wfp.state).toBe('installed')

    const legacyProvider = createSrtWinNativeProvider({
      srtWin: { exe: binPath!, prependArgs: [] },
      env: { SRT_WIN_TEST_STATE_DIR: stateDir },
    })
    const legacyStatus = await legacyProvider.checkStatus({
      sublayerGuid: customGuid,
    })
    expect(legacyStatus.user.provisioned).toBe(true)
    expect(legacyStatus.user.credPresent).toBe(true)
    expect(legacyStatus.wfp.state).toBe('installed')
    expect(legacyStatus.wfp.proxyPortRange).toEqual([60080, 60089])

    const verifyRes = await verifyWindowsWfpEgress({
      srtWin,
      proxyPortRange: [60080, 60089],
    })
    expect(verifyRes.target).toMatch(/^127\.0\.0\.1:\d+$/)
  })

  test('enforces install --force conflict exit 13 and uninstall --keep-user', async () => {
    const srtWin = resolveSrtWin({ path: scopedBinPath })
    const guid = '22334455-6677-4888-99aa-bbccddeeff00'

    installWindowsSandbox({
      srtWin,
      sublayerGuid: guid,
      proxyPortRange: [60080, 60089],
    })

    let conflictErr: unknown
    try {
      installWindowsSandbox({
        srtWin,
        sublayerGuid: guid,
        proxyPortRange: [60100, 60109],
      })
    } catch (err) {
      conflictErr = err
    }
    expect(conflictErr).toBeInstanceOf(RuntimeWindowsSandboxError)
    expect((conflictErr as RuntimeWindowsSandboxError).code).toBe(
      'install_config_conflict',
    )

    const replaced = installWindowsSandbox({
      srtWin,
      sublayerGuid: guid,
      proxyPortRange: [60100, 60109],
      force: true,
    })
    expect(replaced.wfp.portRange).toEqual([60100, 60109])

    uninstallWindowsSandbox({
      srtWin,
      sublayerGuid: guid,
      keepUser: true,
    })

    const afterKeepUser = await checkWindowsSandboxStatusAsync({
      srtWin,
      sublayerGuid: guid,
    })
    expect(afterKeepUser.user.provisioned).toBe(true)
    expect(afterKeepUser.user.credPresent).toBe(true)
    expect(afterKeepUser.wfp.state).toBe('absent')

    let staleFenceErr: unknown
    try {
      await verifyWindowsWfpEgress({ srtWin })
    } catch (err) {
      staleFenceErr = err
    }
    expect(staleFenceErr).toBeInstanceOf(RuntimeWindowsSandboxError)
    expect((staleFenceErr as RuntimeWindowsSandboxError).code).toBe(
      'wfp_fence_inactive',
    )
  })

  test('user trust-ca validates X.509 certificate and records uppercase SHA-1 thumbprint + PEM', async () => {
    const srtWin = resolveSrtWin({ path: scopedBinPath })
    installWindowsSandbox({ srtWin })

    expect(getWindowsSandboxCaCert(undefined, { srtWin })).toBeNull()

    const generated = generateCa()
    const certPath = join(stateDir, 'test-ca.pem')
    writeFileSync(certPath, generated.certPem, 'utf8')

    await windowsTrustCaAsync(certPath, { srtWin })

    const trusted = getWindowsSandboxCaCert(undefined, { srtWin })
    expect(trusted).not.toBeNull()
    const expectedThumb = new X509Certificate(generated.certPem).fingerprint
      .replace(/:/g, '')
      .toUpperCase()
    expect(trusted!.thumb).toBe(expectedThumb)
    expect(trusted!.thumb).toBe(certThumbprint(generated.certPem))
    expect(new X509Certificate(trusted!.pem).fingerprint).toBe(
      new X509Certificate(generated.certPem).fingerprint,
    )

    const badCertPath = join(stateDir, 'not-a-cert.pem')
    writeFileSync(badCertPath, 'not an x509 certificate', 'utf8')
    const badRes = spawnSync(
      binPath,
      [SRT_WIN_DISPATCH_ARG1, 'user', 'trust-ca', badCertPath],
      {
        encoding: 'utf8',
        env: { ...process.env, SRT_WIN_TEST_STATE_DIR: stateDir },
      },
    )
    expect(badRes.status).toBe(SRT_WIN_EXIT_CODES.VALIDATION)
  })

  test('acl grant/revoke and acl stamp/restore refcount across multiple holder PIDs and refuse self-SID', async () => {
    const srtWin = resolveSrtWin({ path: scopedBinPath })
    const installed = installWindowsSandbox({ srtWin })
    const sbSid = installed.user.sid!
    const realSid = installed.user.realUserSid

    grantWindowsAcl({
      srtWin,
      holderPid: 4101,
      sandboxUserSid: sbSid,
      read: ['C:\\Work\\shared'],
      write: ['C:\\Work\\out'],
    })
    grantWindowsAcl({
      srtWin,
      holderPid: 4102,
      sandboxUserSid: sbSid,
      read: ['C:\\Work\\shared'],
      write: [],
    })

    const firstRevoke = revokeWindowsAcl({
      srtWin,
      holderPid: 4101,
      sandboxUserSid: sbSid,
    })
    expect(firstRevoke).toEqual([
      { path: 'C:\\Work\\out', status: 'revoked' },
      { path: 'C:\\Work\\shared', status: 'stillHeld' },
    ])

    const secondRevoke = revokeWindowsAcl({
      srtWin,
      holderPid: 4102,
      sandboxUserSid: sbSid,
    })
    expect(secondRevoke).toEqual([
      { path: 'C:\\Work\\shared', status: 'revoked' },
    ])

    stampWindowsAcl({
      srtWin,
      holderPid: 5101,
      sandboxUserSid: sbSid,
      denyRead: ['C:\\Users\\alice\\.ssh'],
      denyWrite: ['C:\\Work\\.git\\hooks'],
    })
    stampWindowsAcl({
      srtWin,
      holderPid: 5102,
      sandboxUserSid: sbSid,
      denyRead: ['C:\\Users\\alice\\.ssh'],
      denyWrite: [],
    })

    const firstRestore = restoreWindowsAcl({
      srtWin,
      holderPid: 5101,
      sandboxUserSid: sbSid,
    })
    expect(firstRestore).toEqual([
      { path: 'C:\\Users\\alice\\.ssh', status: 'stillHeld' },
      { path: 'C:\\Work\\.git\\hooks', status: 'revoked' },
    ])

    const secondRestore = restoreWindowsAcl({
      srtWin,
      holderPid: 5102,
      sandboxUserSid: sbSid,
    })
    expect(secondRestore).toEqual([
      { path: 'C:\\Users\\alice\\.ssh', status: 'revoked' },
    ])

    let selfSidErr: unknown
    try {
      grantWindowsAcl({
        srtWin,
        holderPid: 6001,
        sandboxUserSid: realSid,
        read: ['C:\\Work\\shared'],
        write: [],
      })
    } catch (err) {
      selfSidErr = err
    }
    expect(selfSidErr).toBeInstanceOf(RuntimeWindowsSandboxError)
  })

  test('exec subcommand runs sandboxed child with per-exec denies and --env overlay', () => {
    const srtWin = resolveSrtWin({ path: scopedBinPath })
    installWindowsSandbox({ srtWin })

    const res = spawnSync(
      binPath,
      [
        SRT_WIN_DISPATCH_ARG1,
        'exec',
        '--quiet',
        '--deny-read',
        'C:\\Users\\alice\\.ssh',
        '--deny-write',
        'C:\\Work\\.git\\hooks',
        '--env',
        'CUSTOM_OVERLAY=ok_331',
        '--',
        '/bin/sh',
        '-c',
        'printf "%s|%s|%s" "$CUSTOM_OVERLAY" "$SRT_WIN_SANDBOXED" "${ANTHROPIC_API_KEY:-scrubbed}"',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          SRT_WIN_TEST_STATE_DIR: stateDir,
          ANTHROPIC_API_KEY: 'sk-ant-secret',
        },
      },
    )
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('ok_331|1|scrubbed')
  })
})
