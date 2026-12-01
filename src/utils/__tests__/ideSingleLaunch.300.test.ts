import { describe, expect, test } from 'bun:test'
import fs from 'fs'
import path from 'path'

describe('2.1.300 #788 IDE extension single CLI launch', () => {
  test('setupIDEAutoInstall does not call isIDEExtensionInstalled before maybeInstallIDEExtension for VSCode IDEs', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../ide.ts'), 'utf8')
    const branchStart = src.indexOf(
      'if (ideToInstallExtension && isVSCodeIde(ideType)) {',
    )
    const branchEnd = src.indexOf(
      '} else if (isJetBrainsIde(ideType)) {',
      branchStart,
    )
    expect(branchStart).toBeGreaterThan(-1)
    expect(branchEnd).toBeGreaterThan(branchStart)
    const block = src.slice(branchStart, branchEnd)
    expect(block).toContain('maybeInstallIDEExtension(ideType)')
    expect(block).not.toContain('isIDEExtensionInstalled(ideType)')
    expect(block).toContain('!status?.previouslyInstalled')
  })
})
