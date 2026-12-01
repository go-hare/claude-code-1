import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { readMainSourceTree } from '../../__tests__/readMainSourceTree.js'

const ROOT = join(import.meta.dir, '../../../..')

describe('Deep 1:1 call-chain alignment (#193, #243, #428)', () => {
  test('#193: main source tree and pluginCommands.ts wire --marketplace <source> on plugin install', () => {
    for (const src of [
      readMainSourceTree(),
      readFileSync(join(ROOT, 'src/cli/commands/pluginCommands.ts'), 'utf8'),
    ]) {
      const start = src.indexOf("command('install <plugin>')")
      const end = src.indexOf("command('uninstall <plugin>')", start)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      const block = src.slice(start, end)
      expect(block).toContain("'--marketplace <source>'")
      expect(block).toContain('marketplace?: string')
      expect(block).toContain('pluginInstallHandler')
    }
  })

  test('#243: Onboarding and launchOnboarding ThemeSubcommand wire saveThemeWithConfigSetHook when config.set hooks are active', () => {
    const onboarding = readFileSync(
      join(ROOT, 'src/components/Onboarding.tsx'),
      'utf8',
    )
    expect(onboarding).toContain("hasMatchingFunctionHook('config.set')")
    expect(onboarding).toContain('saveThemeWithConfigSetHook')
    expect(onboarding).toContain('Couldn&apos;t save Theme')

    const launch = readFileSync(
      join(ROOT, 'src/commands/onboarding/launchOnboarding.tsx'),
      'utf8',
    )
    expect(launch).toContain("hasMatchingFunctionHook('config.set')")
    expect(launch).toContain('saveThemeWithConfigSetHook')
    expect(launch).toContain("Couldn't save Theme")
  })

  test('#428: logOTelAuthEvent is wired into ConsoleOAuthFlow, auth.ts, and logout.tsx', () => {
    const flow = readFileSync(
      join(ROOT, 'src/components/ConsoleOAuthFlow.tsx'),
      'utf8',
    )
    expect(flow).toContain('logOTelAuthEvent')
    expect(flow).toContain(
      "action: 'login', success: false, authMethod: 'oauth'",
    )
    expect(flow).toContain(
      "action: 'login', success: true, authMethod: 'oauth'",
    )

    const auth = [
      readFileSync(join(ROOT, 'src/cli/handlers/auth.ts'), 'utf8'),
      readFileSync(join(ROOT, 'src/utils/auth/installOAuthTokens.ts'), 'utf8'),
    ].join('\n')
    expect(auth).toContain('logOTelAuthEvent')
    expect(auth).toContain(
      "action: 'login', success: true, authMethod: 'oauth'",
    )
    expect(auth).toContain("action: 'login',\n        success: false,")
    expect(auth).toContain(
      "action: 'logout', success: true, authMethod: 'oauth'",
    )

    const logout = [
      readFileSync(join(ROOT, 'src/commands/logout/logout.tsx'), 'utf8'),
      readFileSync(join(ROOT, 'src/utils/logoutCore.ts'), 'utf8'),
    ].join('\n')
    expect(logout).toContain('logOTelAuthEvent')
    expect(logout).toContain(
      "action: 'logout', success: true, authMethod: 'oauth'",
    )
  })
})
