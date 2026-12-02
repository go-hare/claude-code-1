import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getOriginalCwd, setOriginalCwd } from '../../../../bootstrap/state.js'
import { getEmptyToolPermissionContext } from '../../../../Tool.js'
import { getCwd, runWithCwd } from '../../../cwd.js'
import { matchesPathRule, matchingRuleForInput } from '../pathRuleMatching.js'
import { isBlockedDeviceOrProcessPath } from '../protectedPaths.js'
import {
  checkReadPermissionForTool,
  checkWritePermissionForTool,
} from '../toolPermissions.js'

const tempDirs: string[] = []
const origCwd = getOriginalCwd()

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setOriginalCwd(origCwd)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('E-H1: filesystem allow rules & .claude/skills/<name>/** enforce symlink containment and auto-edit safety', () => {
  test('Read(//allowed/**) allows real files inside root but rejects symlink escapes (leaf and intermediate dir)', () => {
    const root = makeTempDir('eh1-read-')
    const workDir = join(root, 'workspace')
    const allowedDir = join(root, 'allowed')
    const outsideDir = join(root, 'outside')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const insideFile = join(allowedDir, 'ok.txt')
    const outsideSecret = join(outsideDir, 'secret.txt')
    writeFileSync(insideFile, 'ok')
    writeFileSync(outsideSecret, 'secret')

    const dirEscapeLink = join(allowedDir, 'escape-dir')
    symlinkSync(outsideDir, dirEscapeLink)
    const fileEscapeLink = join(allowedDir, 'escape-file.txt')
    symlinkSync(outsideSecret, fileEscapeLink)

    setOriginalCwd(workDir)
    const ctx = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: {
        userSettings: [`Read(/${allowedDir}/**)`],
      },
    }

    runWithCwd(workDir, () => {
      // Legitimate file inside allowedDir is allowed (including on macOS /var -> /private/var)
      const okRes = checkReadPermissionForTool(
        { name: 'Read', getPath: () => insideFile } as never,
        { file_path: insideFile },
        ctx,
      )
      expect(okRes.behavior).toBe('allow')

      // Intermediate directory symlink escaping allowedDir MUST NOT be auto-allowed
      const dirEscRes = checkReadPermissionForTool(
        {
          name: 'Read',
          getPath: () => join(dirEscapeLink, 'secret.txt'),
        } as never,
        { file_path: join(dirEscapeLink, 'secret.txt') },
        ctx,
      )
      expect(dirEscRes.behavior).toBe('ask')

      // Leaf symlink escaping allowedDir MUST NOT be auto-allowed
      const fileEscRes = checkReadPermissionForTool(
        { name: 'Read', getPath: () => fileEscapeLink } as never,
        { file_path: fileEscapeLink },
        ctx,
      )
      expect(fileEscRes.behavior).toBe('ask')
    })
  })

  test('Edit(//allowed/**) allows real files inside root but rejects intermediate directory symlink escapes', () => {
    const root = makeTempDir('eh1-edit-')
    const workDir = join(root, 'workspace')
    const allowedDir = join(root, 'allowed')
    const outsideDir = join(root, 'outside')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const insideFile = join(allowedDir, 'ok.txt')
    const outsideFile = join(outsideDir, 'target.txt')
    writeFileSync(insideFile, 'ok')
    writeFileSync(outsideFile, 'outside')

    const dirEscapeLink = join(allowedDir, 'escape-dir')
    symlinkSync(outsideDir, dirEscapeLink)

    setOriginalCwd(workDir)
    const ctx = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: {
        userSettings: [`Edit(/${allowedDir}/**)`],
      },
    }

    runWithCwd(workDir, () => {
      const okRes = checkWritePermissionForTool(
        { name: 'Edit', getPath: () => insideFile } as never,
        { file_path: insideFile },
        ctx,
      )
      expect(okRes.behavior).toBe('allow')

      const dirEscRes = checkWritePermissionForTool(
        {
          name: 'Edit',
          getPath: () => join(dirEscapeLink, 'target.txt'),
        } as never,
        { file_path: join(dirEscapeLink, 'target.txt') },
        ctx,
      )
      expect(dirEscRes.behavior).toBe('ask')
    })
  })

  test('session Edit(/.claude/skills/<name>/**) enforces symlink containment and checkPathSafetyForAutoEdit', () => {
    const workDir = makeTempDir('eh1-skill-')
    const skillDir = join(workDir, '.claude', 'skills', 'my-skill')
    const gitHooksDir = join(workDir, '.git', 'hooks')
    mkdirSync(skillDir, { recursive: true })
    mkdirSync(gitHooksDir, { recursive: true })

    const normalSkillFile = join(skillDir, 'SKILL.md')
    writeFileSync(normalSkillFile, '# My Skill\n')
    writeFileSync(join(workDir, '.claude', 'settings.json'), '{}')
    writeFileSync(join(gitHooksDir, 'pre-commit'), '#!/bin/sh\n')

    // Intermediate dir symlink inside skill dir pointing to project root & .git/hooks
    const linkToRoot = join(skillDir, 'link-root')
    symlinkSync(workDir, linkToRoot)
    const linkToHooks = join(skillDir, 'link-hooks')
    symlinkSync(gitHooksDir, linkToHooks)

    setOriginalCwd(workDir)
    const ctx = {
      ...getEmptyToolPermissionContext(),
      alwaysAllowRules: {
        session: ['Edit(/.claude/skills/my-skill/**)'],
      },
    }

    runWithCwd(workDir, () => {
      // Legitimate skill file is allowed
      const okRes = checkWritePermissionForTool(
        { name: 'Edit', getPath: () => normalSkillFile } as never,
        { file_path: normalSkillFile },
        ctx,
      )
      expect(okRes.behavior).toBe('allow')

      // Intermediate symlink escaping skill dir to project root -> MUST ask
      const escRootRes = checkWritePermissionForTool(
        {
          name: 'Edit',
          getPath: () => join(linkToRoot, 'outside-skill.txt'),
        } as never,
        { file_path: join(linkToRoot, 'outside-skill.txt') },
        ctx,
      )
      expect(escRootRes.behavior).toBe('ask')

      // Intermediate symlink escaping skill dir to .git/hooks -> MUST ask with safetyCheck
      const escHooksRes = checkWritePermissionForTool(
        {
          name: 'Edit',
          getPath: () => join(linkToHooks, 'pre-commit'),
        } as never,
        { file_path: join(linkToHooks, 'pre-commit') },
        ctx,
      )
      expect(escHooksRes.behavior).toBe('ask')
      expect(escHooksRes.decisionReason?.type).toBe('safetyCheck')

      // Intermediate symlink escaping skill dir to .claude/settings.json -> MUST ask with safetyCheck
      const escSettingsRes = checkWritePermissionForTool(
        {
          name: 'Edit',
          getPath: () => join(linkToRoot, '.claude', 'settings.json'),
        } as never,
        { file_path: join(linkToRoot, '.claude', 'settings.json') },
        ctx,
      )
      expect(escSettingsRes.behavior).toBe('ask')
      expect(escSettingsRes.decisionReason?.type).toBe('safetyCheck')

      // Sensitive files directly inside skill dir (.bashrc, .git/hooks, .mcp.json) MUST NOT bypass checkPathSafetyForAutoEdit
      for (const sensitiveRel of [
        '.bashrc',
        '.mcp.json',
        join('.git', 'hooks', 'pre-commit'),
        join('.vscode', 'settings.json'),
      ]) {
        const sensitivePath = join(skillDir, sensitiveRel)
        const res = checkWritePermissionForTool(
          { name: 'Edit', getPath: () => sensitivePath } as never,
          { file_path: sensitivePath },
          ctx,
        )
        expect(res.behavior).toBe('ask')
        expect(res.decisionReason?.type).toBe('safetyCheck')
      }
    })
  })
})

describe('E-H2: matchingRuleForInput & matchesPathRule handle exact parent dir (..) without RangeError', () => {
  test('does not throw RangeError on exact parent directory and preserves subsequent deny rules', () => {
    const parent = makeTempDir('eh2-parent-')
    const child = join(parent, 'child')
    mkdirSync(child, { recursive: true })

    setOriginalCwd(child)
    const realParent = realpathSync(parent)
    const ctx = {
      ...getEmptyToolPermissionContext(),
      alwaysDenyRules: {
        userSettings: [
          'Read(.env)',
          `Read(/${parent})`,
          `Read(/${realParent})`,
        ],
      },
    }

    runWithCwd(child, () => {
      expect(() => matchesPathRule('.env', parent)).not.toThrow()
      expect(matchesPathRule('.env', parent)).toBe(false)
      expect(() => matchesPathRule('.env', '..')).not.toThrow()
      expect(matchesPathRule('.env', '..')).toBe(false)

      // Relative rule alone must return null without throwing
      const relOnlyCtx = {
        ...getEmptyToolPermissionContext(),
        alwaysDenyRules: { userSettings: ['Read(.env)'] },
      }
      expect(() =>
        matchingRuleForInput(parent, relOnlyCtx, 'read', 'deny'),
      ).not.toThrow()
      expect(
        matchingRuleForInput(parent, relOnlyCtx, 'read', 'deny'),
      ).toBeNull()

      // Combined relative + absolute deny rule on exact parent MUST return deny (not crash -> ask)
      const res = checkReadPermissionForTool(
        { name: 'Read', getPath: () => parent } as never,
        { file_path: parent },
        ctx,
      )
      expect(res.behavior).toBe('deny')

      // blockReadsOutsideWorkingDirectories MUST also return deny on exact parent even with relative rule present
      const fenceCtx = {
        ...relOnlyCtx,
        blockReadsOutsideWorkingDirectories: true,
      }
      const fenceRes = checkReadPermissionForTool(
        { name: 'Read', getPath: () => parent } as never,
        { file_path: parent },
        fenceCtx,
      )
      expect(fenceRes.behavior).toBe('deny')
    })
  })
})

describe('E-M1 (filesystem): isBlockedDeviceOrProcessPath normalizes and canonicalizes symlinks & relative paths', () => {
  test('blocks relative paths, .. traversal, leaf symlinks, intermediate dir symlinks, and dangling /proc symlinks', () => {
    const dir = makeTempDir('em1-dev-')
    const normalFile = join(dir, 'normal.txt')
    writeFileSync(normalFile, 'hello')

    const leafZeroLink = join(dir, 'zero-link')
    symlinkSync('/dev/zero', leafZeroLink)

    const dirDevLink = join(dir, 'dev-dir')
    symlinkSync('/dev', dirDevLink)

    const danglingProcLink = join(dir, 'proc-environ-link')
    symlinkSync('/proc/self/environ', danglingProcLink)

    expect(isBlockedDeviceOrProcessPath(normalFile)).toBe(false)
    expect(isBlockedDeviceOrProcessPath('/tmp/../dev/zero')).toBe(true)
    expect(isBlockedDeviceOrProcessPath('/dev//urandom')).toBe(true)
    expect(isBlockedDeviceOrProcessPath('/proc/self/fd/0/..')).toBe(true)
    expect(isBlockedDeviceOrProcessPath(leafZeroLink)).toBe(true)
    expect(isBlockedDeviceOrProcessPath(join(dirDevLink, 'zero'))).toBe(true)
    expect(isBlockedDeviceOrProcessPath(danglingProcLink)).toBe(true)

    // Relative path resolving to /dev/zero from /dev
    runWithCwd('/dev', () => {
      expect(isBlockedDeviceOrProcessPath('zero')).toBe(true)
      expect(isBlockedDeviceOrProcessPath('./urandom')).toBe(true)
    })

    // Relative traversal from a subdirectory of /
    const relFromDir = join(
      ...Array.from({ length: getCwd().split('/').length }, () => '..'),
      'dev',
      'zero',
    )
    expect(isBlockedDeviceOrProcessPath(relFromDir)).toBe(true)

    // checkWritePermissionForTool MUST deny writes through symlinks to /dev/* or /proc/*
    setOriginalCwd(dir)
    const ctx = {
      ...getEmptyToolPermissionContext(),
      mode: 'acceptEdits' as const,
    }
    runWithCwd(dir, () => {
      for (const target of [
        leafZeroLink,
        join(dirDevLink, 'zero'),
        danglingProcLink,
      ]) {
        const res = checkWritePermissionForTool(
          { name: 'Write', getPath: () => target } as never,
          { file_path: target },
          ctx,
        )
        expect(res.behavior).toBe('deny')
      }
    })
  })
})
