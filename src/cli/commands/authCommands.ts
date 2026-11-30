import {
  type Command as CommanderCommand,
  Option,
} from '@commander-js/extra-typings'
import { getBaseRenderOptions } from '../../utils/renderOptions.js'
import { createSortedHelpConfig } from './shared.js'

export function registerAuthCommands(program: CommanderCommand): void {
  const auth = program
    .command('auth')
    .description('Manage authentication')
    .configureHelp(createSortedHelpConfig())

  auth
    .command('login')
    .description('Sign in to your Anthropic account')
    .option('--email <email>', 'Fill in the email address on the login page')
    .option('--sso', 'Log in with SSO')
    .option(
      '--console',
      'Use Anthropic Console (API usage billing) instead of Claude subscription',
    )
    .option('--claudeai', 'Use Claude subscription (default)')
    .addOption(
      new Option(
        '--gateway-json',
        'For a program that shows the Cloud gateway sign-in to a person: writes its questions as JSON lines and reads the answers from stdin',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--organization-gateway',
        "Sign in to your organization's gateway through its identity provider",
      ).hideHelp(),
    )
    .action(
      async ({
        email,
        sso,
        console: useConsole,
        claudeai,
        gatewayJson,
        organizationGateway,
      }: {
        email?: string
        sso?: boolean
        console?: boolean
        claudeai?: boolean
        gatewayJson?: boolean
        organizationGateway?: boolean
      }) => {
        const { authLogin } = await import('../handlers/auth.js')
        await authLogin({
          email,
          sso,
          console: useConsole,
          claudeai,
          gatewayJson,
          organizationGateway,
        })
      },
    )

  auth
    .command('status')
    .description('Show authentication status')
    .option('--json', 'Output as JSON (default)')
    .option('--text', 'Output as plain text')
    .action(async (opts: { json?: boolean; text?: boolean }) => {
      const { authStatus } = await import('../handlers/auth.js')
      await authStatus(opts)
    })

  auth
    .command('logout')
    .description('Log out from your Anthropic account')
    .addOption(
      new Option('--json', 'Write the result as one JSON line').hideHelp(),
    )
    .action(async (opts: { json?: boolean }) => {
      const { authLogout } = await import('../handlers/auth.js')
      await authLogout(opts)
    })

  // Setup token command — densable 2.1.234 #44 allowExcessArguments(false)
  program
    .command('setup-token')
    .description(
      'Set up a long-lived authentication token (requires Claude subscription)',
    )
    .allowExcessArguments(false)
    .action(async () => {
      const [{ setupTokenHandler }, { createRoot }] = await Promise.all([
        import('../handlers/util.js'),
        import('../../utils/inkRoot.js'),
      ])
      const root = await createRoot(getBaseRenderOptions(false))
      await setupTokenHandler(root)
    })
}
