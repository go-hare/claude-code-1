/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handler intentionally exits */

import { createInterface, type Interface as ReadlineInterface } from 'readline'
import { getSSLErrorHint } from '@ant/model-provider'
import { logEvent } from '../../services/analytics/index.js'
import {
  refreshOAuthToken,
  shouldUseClaudeAIAuth,
} from '../../services/oauth/client.js'
import { OAuthService } from '../../services/oauth/index.js'
import {
  getAllowedProviders,
  getAnthropicApiKeyWithSource,
  getAuthTokenSource,
  getCredentialExpiresAtField,
  getNonOrigin403HintFromError,
  getOauthAccountInfo,
  getOAuthRefreshExitWaitMs,
  getSubscriptionType,
  isUsing3PServices,
  validateAllowedProvider,
  validateForceLoginOrg,
  waitForHeldOAuthRefresh,
} from '../../utils/auth.js'
import { installOAuthTokens } from '../../utils/auth/installOAuthTokens.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { isRunningOnHomespace } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { oauthLoginOrgUUIDHint } from '../../utils/forceLoginOrg.js'
import { logError } from '../../utils/log.js'
import { performLogout } from '../../utils/logoutCore.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { logOTelAuthEvent } from '../../utils/sessionSlots.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import {
  buildAccountProperties,
  buildAPIProviderProperties,
} from '../../utils/status.js'
import {
  declareNoWifTokenRenewal,
  releaseAllHeldWifLocks,
} from '../../utils/wifCredentialRace.js'
import {
  formatCliActionSuccess,
  formatCliError,
  formatCliSuccess,
  formatCliWarning,
} from '../cliStatusMarkers.js'
import { formatRevokeUnconfirmedMessage } from './designOauth.js'

export { installOAuthTokens }

/**
 * Official 2.1.326 (#64) `V`: parse a manually pasted OAuth authorization code
 * (either `<code>#<state>` or bare `<code>`) from the TTY readline prompt.
 */
export function parsePastedOAuthCode(
  raw: string,
): { authorizationCode: string; state: string } | null {
  const cleaned = raw.trim()
  if (!cleaned) return null
  const hashIdx = cleaned.indexOf('#')
  if (hashIdx !== -1) {
    const authorizationCode = cleaned.slice(0, hashIdx).trim()
    const state = cleaned.slice(hashIdx + 1).trim()
    if (!authorizationCode) return null
    return { authorizationCode, state }
  }
  return { authorizationCode: cleaned, state: '' }
}

/**
 * Official 2.1.326 (#64) `V`: when `claude auth login` runs in an interactive
 * TTY, attach a `readline` prompt (`Paste code here if prompted > `) so pasted
 * authorization codes are echoed and editable before pressing Enter.
 */
export function attachOAuthManualCodePrompt(
  oauthService: Pick<OAuthService, 'handleManualAuthCodeInput'>,
  io: {
    input?: NodeJS.ReadableStream & { isTTY?: boolean }
    output?: NodeJS.WritableStream & { isTTY?: boolean }
  } = {},
): () => void {
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  if (!input.isTTY || !output.isTTY) {
    return () => {}
  }

  let rl: ReadlineInterface | null = createInterface({
    input,
    output,
    prompt: 'Paste code here if prompted > ',
    terminal: true,
  })
  let closed = false

  const close = (): void => {
    if (closed) return
    closed = true
    rl?.close()
    rl = null
  }

  rl.on('line', line => {
    const parsed = parsePastedOAuthCode(line)
    if (!parsed) {
      rl?.prompt()
      return
    }
    oauthService.handleManualAuthCodeInput(parsed)
    close()
  })

  rl.on('SIGINT', () => {
    close()
  })

  rl.prompt()
  return close
}

export async function authLogin({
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
}): Promise<void> {
  const hasStandardOption = Boolean(
    useConsole || claudeai || sso || email !== undefined,
  )

  if (organizationGateway) {
    if (hasStandardOption || gatewayJson) {
      process.stderr.write(
        "--organization-gateway can't be used with another sign-in option.\n",
      )
      process.exit(1)
    }
    const { isChildSession } = await import('../../utils/sessionRoleEnv.js')
    if (!process.stdin.isTTY || !process.stdout.isTTY || isChildSession()) {
      process.stderr.write(
        'This sign-in waits for you to press Enter, then opens your browser. Run this command yourself in a terminal, without piping or redirecting it, or run /login inside Claude Code.\n',
      )
      process.exit(1)
    }
    process.stderr.write(
      "Claude Code can't start the sign-in to your organization's gateway: no organization gateway identity provider is configured in this machine's managed settings.\n",
    )
    process.exit(1)
  }

  if (useConsole && claudeai) {
    process.stderr.write(
      `${formatCliError('--console and --claudeai cannot be used together.', 'Error: ')}\n`,
    )
    process.exit(1)
  }

  if (gatewayJson) {
    if (hasStandardOption) {
      process.stderr.write(
        `${formatCliError("--gateway-json can't be used with --console, --claudeai, --sso, or --email.", 'Error: ')}\n`,
      )
      process.exit(1)
    }
    if (process.stdin.isTTY) {
      process.stderr.write(
        'This command is run by the VS Code extension, not by hand. To sign in from a terminal, run /login in Claude Code.\n',
      )
      process.exit(1)
    }
    const { isChildSession } = await import('../../utils/sessionRoleEnv.js')
    if (isChildSession()) {
      process.stderr.write(
        'Cloud gateway sign-in needs a person to answer its questions, so it cannot run inside a Claude Code session. Sign in from the Claude Code panel in VS Code, or run /login in Claude Code.\n',
      )
      process.exit(1)
    }
    process.stderr.write(
      "Cloud gateway sign-in isn't available with this machine's settings. If your organization manages this machine's settings, a gateway in your own settings file isn't used.\n",
    )
    process.exit(1)
  }

  const settings = getInitialSettings()
  // densable A9t / ibS — forceLoginMethod hard pin; gateway cannot use CLI auth login without interactive /login
  const { resolveEffectiveForceLoginMethod } = await import(
    '../../utils/forceLoginMethod.js'
  )
  const forcedMethod = resolveEffectiveForceLoginMethod()
  if (forcedMethod === 'gateway') {
    process.stderr.write(
      'Managed settings on this machine configure a Cloud gateway sign-in; run interactive /login to authenticate.\n',
    )
    await waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true))
    process.exit(1)
  }
  const providerCheck = validateAllowedProvider('firstParty')
  if (!providerCheck.valid) {
    process.stderr.write(`${providerCheck.message}\n`)
    await waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true))
    process.exit(1)
  }
  // Without pin, --console selects Console; --claudeai (or no flag) selects claude.ai.
  const loginWithClaudeAi = forcedMethod
    ? forcedMethod === 'claudeai'
    : !useConsole
  // densable: suppress forceLoginOrgUUID when effective method mismatches settings pin
  const methodMismatch =
    settings.forceLoginMethod !== undefined &&
    loginWithClaudeAi !== (settings.forceLoginMethod === 'claudeai')
  const orgUUID = oauthLoginOrgUUIDHint(
    settings.forceLoginOrgUUID,
    methodMismatch,
  )

  // Fast path: if a refresh token is provided via env var, skip the browser
  // OAuth flow and exchange it directly for tokens.
  const envRefreshToken = process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN
  if (envRefreshToken) {
    const envScopes = process.env.CLAUDE_CODE_OAUTH_SCOPES
    if (!envScopes) {
      process.stderr.write(
        'CLAUDE_CODE_OAUTH_SCOPES is required when using CLAUDE_CODE_OAUTH_REFRESH_TOKEN.\n' +
          'Set it to the space-separated scopes the refresh token was issued with\n' +
          '(e.g. "user:inference" or "user:profile user:inference user:sessions:claude_code user:mcp_servers").\n',
      )
      process.exit(1)
    }

    const scopes = envScopes.split(/\s+/).filter(Boolean)

    try {
      logEvent('tengu_login_from_refresh_token', {})

      const tokens = await refreshOAuthToken(envRefreshToken, { scopes })
      await installOAuthTokens(tokens)

      const orgResult = await validateForceLoginOrg()
      if (!orgResult.valid) {
        process.stderr.write(
          (orgResult as { valid: false; message: string }).message + '\n',
        )
        process.exit(1)
      }

      // Mark onboarding complete — interactive paths handle this via
      // the Onboarding component, but the env var path skips it.
      saveGlobalConfig(current => {
        if (current.hasCompletedOnboarding) return current
        return { ...current, hasCompletedOnboarding: true }
      })

      logEvent('tengu_oauth_success', {
        loginWithClaudeAi: shouldUseClaudeAIAuth(tokens.scopes),
      })
      process.stdout.write(`${formatCliSuccess('Login successful.', '')}\n`)
      process.exit(0)
    } catch (err) {
      logOTelAuthEvent({
        action: 'login',
        success: false,
        authMethod: 'oauth',
        error: err,
      })
      logError(err)
      const sslHint = getSSLErrorHint(err)
      const nonOriginHint = getNonOrigin403HintFromError(err)
      const extraHint = nonOriginHint ?? sslHint
      process.stderr.write(
        `${formatCliError(`Login failed: ${errorMessage(err)}`, '')}\n${extraHint ? extraHint + '\n' : ''}`,
      )
      await waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true))
      process.exit(1)
    }
  }

  const resolvedLoginMethod = sso ? 'sso' : undefined

  const oauthService = new OAuthService()
  let closeManualCodePrompt: (() => void) | undefined

  try {
    logEvent('tengu_oauth_flow_start', { loginWithClaudeAi })

    const result = await oauthService.startOAuthFlow(
      async url => {
        process.stdout.write('Opening browser to sign in…\n')
        process.stdout.write(`If the browser didn't open, visit: ${url}\n`)
        closeManualCodePrompt?.()
        closeManualCodePrompt = attachOAuthManualCodePrompt(oauthService)
      },
      {
        loginWithClaudeAi,
        loginHint: email,
        loginMethod: resolvedLoginMethod,
        orgUUID,
      },
    )

    closeManualCodePrompt?.()
    closeManualCodePrompt = undefined

    await installOAuthTokens(result)

    const orgResult = await validateForceLoginOrg()
    if (!orgResult.valid) {
      process.stderr.write(
        (orgResult as { valid: false; message: string }).message + '\n',
      )
      process.exit(1)
    }

    logEvent('tengu_oauth_success', { loginWithClaudeAi })

    process.stdout.write(`${formatCliSuccess('Login successful.', '')}\n`)
    process.exit(0)
  } catch (err) {
    logOTelAuthEvent({
      action: 'login',
      success: false,
      authMethod: 'oauth',
      error: err,
    })
    logError(err)
    const sslHint = getSSLErrorHint(err)
    const nonOriginHint = getNonOrigin403HintFromError(err)
    const extraHint = nonOriginHint ?? sslHint
    process.stderr.write(
      `${formatCliError(`Login failed: ${errorMessage(err)}`, '')}\n${extraHint ? extraHint + '\n' : ''}`,
    )
    await waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true))
    process.exit(1)
  } finally {
    closeManualCodePrompt?.()
    oauthService.cleanup()
  }
}

export async function authStatus(opts: {
  json?: boolean
  text?: boolean
}): Promise<void> {
  // Official 2.1.325 #2289 (`D9s`): short status commands read valid cached
  // profile tokens without starting a refresh lock that could linger on exit.
  declareNoWifTokenRenewal()
  const { source: authTokenSource, hasToken } = getAuthTokenSource()
  const { source: apiKeySource } = getAnthropicApiKeyWithSource()
  const hasApiKeyEnvVar =
    !!process.env.ANTHROPIC_API_KEY && !isRunningOnHomespace()
  const oauthAccount = getOauthAccountInfo()
  const subscriptionType = getSubscriptionType()
  const using3P = isUsing3PServices()
  const loggedIn =
    hasToken || apiKeySource !== 'none' || hasApiKeyEnvVar || using3P

  // Determine auth method
  let authMethod: string = 'none'
  if (using3P) {
    authMethod = 'third_party'
  } else if (authTokenSource === 'claude.ai') {
    authMethod = 'claude.ai'
  } else if (authTokenSource === 'apiKeyHelper') {
    authMethod = 'api_key_helper'
  } else if (authTokenSource !== 'none') {
    authMethod = 'oauth_token'
  } else if (apiKeySource === 'ANTHROPIC_API_KEY' || hasApiKeyEnvVar) {
    authMethod = 'api_key'
  } else if (apiKeySource === '/login managed key') {
    authMethod = 'claude.ai'
  }

  if (opts.text) {
    const properties = [
      ...buildAccountProperties(),
      ...buildAPIProviderProperties(),
    ]
    let hasAuthProperty = false
    for (const prop of properties) {
      const value =
        typeof prop.value === 'string'
          ? prop.value
          : Array.isArray(prop.value)
            ? prop.value.join(', ')
            : null
      if (value === null || value === 'none') {
        continue
      }
      hasAuthProperty = true
      if (prop.label) {
        process.stdout.write(`${prop.label}: ${value}\n`)
      } else {
        process.stdout.write(`${value}\n`)
      }
    }
    if (!hasAuthProperty && hasApiKeyEnvVar) {
      process.stdout.write('API key: ANTHROPIC_API_KEY\n')
    }
    if (!loggedIn) {
      process.stdout.write(
        'Not logged in. Run claude auth login to authenticate.\n',
      )
    }
  } else {
    const apiProvider = getAPIProvider()
    const resolvedApiKeySource =
      apiKeySource !== 'none'
        ? apiKeySource
        : hasApiKeyEnvVar
          ? 'ANTHROPIC_API_KEY'
          : null
    const output: Record<string, string | boolean | string[] | null> = {
      loggedIn,
      authMethod,
      apiProvider,
      loginExpiresAt:
        getCredentialExpiresAtField().credential_expires_at ?? null,
    }
    const allowedProviders = getAllowedProviders()
    if (allowedProviders !== undefined) {
      output.allowedProviders = [...allowedProviders]
    }
    if (resolvedApiKeySource) {
      output.apiKeySource = resolvedApiKeySource
    }
    if (authMethod === 'claude.ai') {
      output.email = oauthAccount?.emailAddress ?? null
      output.orgId = oauthAccount?.organizationUuid ?? null
      output.orgName = oauthAccount?.organizationName ?? null
      output.subscriptionType = subscriptionType ?? null
    }

    process.stdout.write(jsonStringify(output, null, 2) + '\n')
  }
  await Promise.all([
    waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true)),
    releaseAllHeldWifLocks(),
  ])
  process.exit(loggedIn ? 0 : 1)
}

export async function authLogout(
  options: { json?: boolean } = {},
): Promise<void> {
  logOTelAuthEvent({ action: 'logout', success: true, authMethod: 'oauth' })
  // Official 2.1.326 #238: performLogout revokes OAuth refresh tokens via
  // revokeOAuthRefreshTokenWithRetry and returns 'revoke_unconfirmed' if server
  // revocation could not be confirmed.
  let outcome: Awaited<ReturnType<typeof performLogout>>
  try {
    outcome = await performLogout({ clearOnboarding: false })
  } catch (err) {
    logError(err)
    process.stderr.write(
      `${formatCliError(`Couldn't log out: ${errorMessage(err)}`, '')}\n`,
    )
    await releaseAllHeldWifLocks()
    process.exit(1)
  }
  const unconfirmed = outcome === 'revoke_unconfirmed'
  const message = unconfirmed
    ? await formatRevokeUnconfirmedMessage()
    : 'Successfully logged out from your Anthropic account.'
  if (options.json) {
    process.stdout.write(`${jsonStringify({ message })}\n`)
  } else if (unconfirmed) {
    process.stdout.write(`${formatCliWarning(message, '')}\n`)
  } else {
    process.stdout.write(`${formatCliActionSuccess(message, '')}\n`)
  }
  await Promise.all([
    waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true)),
    releaseAllHeldWifLocks(),
  ])
  process.exit(0)
}
