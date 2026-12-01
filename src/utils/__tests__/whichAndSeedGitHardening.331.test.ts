import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import '../teleport/seedGitLayout.js'
import { seedGitWhichOnPathNode } from '../teleport/seedGitHardened.js'
import { which, whichNodeAsync, whichNodeSync, whichSync } from '../which.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('S9b + Node Compat: which.ts shell injection elimination & seedGitHardened Node PATH fallback', () => {
  test('S9b: which/whichSync/whichNodeAsync/whichNodeSync never execute shell metacharacters, reject NUL bytes and leading dashes', async () => {
    if (process.platform === 'win32') return

    const dir = makeTempDir('which-inj-')
    const marker1 = join(dir, 'pwn1')
    const marker2 = join(dir, 'pwn2')
    const marker3 = join(dir, 'pwn3')
    const marker4 = join(dir, 'pwn4')

    const payloads = [
      `sh; touch ${marker1}`,
      `$(touch ${marker2})`,
      `\`touch ${marker3}\``,
      `sh && touch ${marker4}`,
      'sh\0evil',
      '-a',
      '',
    ]

    for (const payload of payloads) {
      expect(await which(payload)).toBeNull()
      expect(whichSync(payload)).toBeNull()
      expect(await whichNodeAsync(payload)).toBeNull()
      expect(whichNodeSync(payload)).toBeNull()
    }

    expect(existsSync(marker1)).toBe(false)
    expect(existsSync(marker2)).toBe(false)
    expect(existsSync(marker3)).toBe(false)
    expect(existsSync(marker4)).toBe(false)

    // Valid command resolves cleanly on both Bun and Node paths
    const shAsync = await whichNodeAsync('sh')
    const shSync = whichNodeSync('sh')
    expect(shAsync).toBeTruthy()
    expect(shSync).toBeTruthy()
    expect(shAsync?.endsWith('/sh')).toBe(true)
    expect(shSync?.endsWith('/sh')).toBe(true)

    // Verify source contains ZERO shell: true and ZERO execSync_DEPRECATED
    const whichSrc = readFileSync(
      new URL('../which.ts', import.meta.url),
      'utf8',
    )
    expect(whichSrc).not.toContain('shell: true')
    expect(whichSrc).not.toContain('execSync_DEPRECATED')
  })

  test('Node Compat: seedGitWhichOnPathNode resolves executables on PATH without Bun and removes dead || false', () => {
    const dir = makeTempDir('seed-git-node-which-')
    const binA = join(dir, 'bin-a')
    const binB = join(dir, 'bin-b')
    mkdirSync(binA)
    mkdirSync(binB)

    // Non-executable file and directory with same name in binA must be skipped
    const subDirSameName = join(binA, 'my-git-tool')
    mkdirSync(subDirSameName)
    const nonExec = join(binA, 'not-exec-tool')
    writeFileSync(nonExec, '#!/bin/sh\necho no\n')
    chmodSync(nonExec, 0o644)

    // Executable file in binB must be found
    const exeName =
      process.platform === 'win32' ? 'my-git-tool.exe' : 'my-git-tool'
    const exePath = join(binB, exeName)
    writeFileSync(exePath, '#!/bin/sh\necho yes\n')
    chmodSync(exePath, 0o755)

    const customPath = `${binA}${delimiter}${binB}`
    expect(seedGitWhichOnPathNode('my-git-tool', customPath)).toBe(exePath)
    if (process.platform !== 'win32') {
      expect(seedGitWhichOnPathNode('not-exec-tool', customPath)).toBeNull()
    }
    expect(seedGitWhichOnPathNode('missing-tool', customPath)).toBeNull()
    expect(seedGitWhichOnPathNode('my-git-tool\0evil', customPath)).toBeNull()
    expect(seedGitWhichOnPathNode('', customPath)).toBeNull()

    // Verify dead `|| false` is removed from seedGitHardened.ts
    const seedSrc = readFileSync(
      new URL('../teleport/seedGitHardened.ts', import.meta.url),
      'utf8',
    )
    expect(seedSrc).not.toContain('|| false ||')
  })
})
