/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handler intentionally exits */

import { join, resolve as resolvePath } from 'path'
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
  getEnterpriseAdminConsoleExpiryInfo,
  getNonOrigin403HintFromError,
  getOauthAccountInfo,
  getOAuthRefreshExitWaitMs,
  getSubscriptionType,
  isUsing3PServices,
  validateAllowedProvider,
  validateForceLoginOrg,
  waitForHeldOAuthRefresh,
} from '../../utils/auth.js'
import {
  type InstallOAuthTokensStorageOutcome,
  installOAuthTokens,
} from '../../utils/auth/installOAuthTokens.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  getClaudeConfigHomeDir,
  isRunningOnHomespace,
} from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { oauthLoginOrgUUIDHint } from '../../utils/forceLoginOrg.js'
import { logError } from '../../utils/log.js'
import { performLogoutWithDetails } from '../../utils/logoutCore.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { SECURE_STORAGE_READ_FAILED } from '../../utils/secureStorage/types.js'
import { logOTelAuthEvent } from '../../utils/sessionSlots.js'
import { getProjectsDir } from '../../utils/sessionStoragePortable.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from '../../utils/settings/settings.js'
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

const COULD_NOT_CONFIRM_SAVED_PREFIX =
  "Couldn't confirm that your login was saved"
const CREDENTIALS_FILE_NAME = '.credentials.json'
const CREDENTIALS_LOCK_FILE_NAME = '.credentials.json.lock'

/**
 * Official 2.1.332 #9 (`U` in `chunk-1cv79nx8.js`): error thrown when
 * `claude auth login` cannot persist a claude.ai login to disk/keychain.
 */
export class LoginNotSavedError extends Error {
  readonly shortMessage = 'Login not saved'
  constructor(detail: string, prefix = "Couldn't save your login") {
    super(`${prefix}. ${detail}, then log in again.`)
    this.name = 'LoginNotSavedError'
  }
}

/**
 * Official 2.1.332 #9 (`ie` in `chunk-1cv79nx8.js`): verify that a claude.ai
 * login was saved (or can be read back from credential storage). If not, throw
 * `LoginNotSavedError` explaining what to check (leftover lock file, full disk,
 * locked macOS keychain, or permissions) so `claude auth login` exits 1 instead
 * of printing `Login successful.`.
 */
export async function verifyOAuthLoginSaved(
  storage: InstallOAuthTokensStorageOutcome | undefined,
  opts?: {
    configDir?: string
    rawConfigDirEnv?: string
    storageBackendName?: string
    readBack?: () => Promise<
      { claudeAiOauth?: { accessToken?: string } } | null | symbol
    >
  },
): Promise<void> {
  if (storage?.success !== false || storage.fault?.landed) return

  let readBackAccessible = false
  try {
    const store = getSecureStorage()
    const readVal = opts?.readBack
      ? await opts.readBack()
      : await (store.readAsyncStrict?.(undefined, {
          inaccessibleAs: 'failureIfTransient',
        }) ?? store.readAsync())
    readBackAccessible = readVal !== SECURE_STORAGE_READ_FAILED
    const landedAccessToken =
      readVal !== SECURE_STORAGE_READ_FAILED &&
      readVal &&
      typeof readVal === 'object'
        ? (readVal as { claudeAiOauth?: { accessToken?: string } })
            .claudeAiOauth?.accessToken
        : undefined
    if (
      landedAccessToken &&
      landedAccessToken === storage.landedToken?.accessToken
    ) {
      return
    }
  } catch (err) {
    logForDebugging(`Read-back of the login threw (${errorMessage(err)})`, {
      level: 'error',
    })
  }

  const fault = storage.fault
  const prefix =
    fault?.at === 'file' && !readBackAccessible
      ? COULD_NOT_CONFIRM_SAVED_PREFIX
      : undefined
  const code = fault?.code
  const backendName = opts?.storageBackendName ?? getSecureStorage().name
  const isKeychain =
    backendName.toLowerCase().includes('keychain') ||
    (process.platform === 'darwin' && fault?.at === 'keychain')

  if (fault === undefined || code === undefined) {
    if (storage.transient && isKeychain) {
      throw new LoginNotSavedError(
        "If your Mac's keychain is locked, unlock it (for example, run `security unlock-keychain`). Make sure Claude Code can write to its config directory (~/.claude by default) and its credential store",
        COULD_NOT_CONFIRM_SAVED_PREFIX,
      )
    }
    throw new LoginNotSavedError(
      'Make sure Claude Code can write to its config directory (~/.claude by default) and its credential store',
      prefix,
    )
  }

  const rawEnv =
    opts?.rawConfigDirEnv !== undefined
      ? opts.rawConfigDirEnv
      : process.env.CLAUDE_CONFIG_DIR
  if (rawEnv !== undefined && rawEnv.trim() === '') {
    throw new LoginNotSavedError(
      'CLAUDE_CONFIG_DIR is set but empty. Unset it or set it to a folder you can write to',
    )
  }
  const configDir = opts?.configDir ?? getClaudeConfigHomeDir()

  if (code === 'ENOSPC' || code === 'EDQUOT') {
    throw new LoginNotSavedError(
      `${code === 'EDQUOT' ? 'Your quota on the disk' : 'The disk'} that holds ${configDir} is full (${code}). Free up space`,
      prefix,
    )
  }
  if (fault.at === 'lock') {
    throw new LoginNotSavedError(
      `${join(configDir, CREDENTIALS_LOCK_FILE_NAME)} is blocking the save (${code}). ${
        code === 'ELOCKED'
          ? 'Try again in a minute. If it keeps happening, stop Claude Code everywhere it uses your config directory (other sessions, background agents, editors, the desktop app, and other computers) and delete the lock'
          : 'Delete it'
      }`,
    )
  }
  const isPermissionOrDirError =
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    code === 'EISDIR'
  throw new LoginNotSavedError(
    `Claude Code can't write to ${fault.at === 'file' ? join(configDir, CREDENTIALS_FILE_NAME) : configDir} (${code}). ${
      isPermissionOrDirError
        ? `Make sure it's a ${fault.at} you own and can write to, and that nothing else blocks it (a sandbox, security software, another program, a read-only or immutable flag, or its drive)`
        : "Check the drive it's on and that no other program has it open"
    }`,
    prefix,
  )
}

/**
 * Official 2.1.334 #506 (`h1` in `chunk-4vf2v4ms.js`): escape invisible format /
 * bidi-control / unassigned / private-use / C1 control characters in serialized
 * JSON output without touching RTL scripts (Hebrew, Arabic) and without running
 * Ink's terminal bidi reorderer that reversed Hebrew/Arabic folder names.
 */
const JSON_UNSAFE_FORMAT_CHAR_RE =
  /[\p{Cf}\p{Co}\p{Cn}\u2028\u2029\u007F-\u009F\u2800]/gu

export function escapeJsonFormatChars(json: string): string {
  return json.replace(JSON_UNSAFE_FORMAT_CHAR_RE, match =>
    Array.from(
      { length: match.length },
      (_, idx) => `\\u${match.charCodeAt(idx).toString(16).padStart(4, '0')}`,
    ).join(''),
  )
}

export function formatAuthStatusJson(
  output: Record<string, string | boolean | string[] | null>,
): string {
  return escapeJsonFormatChars(jsonStringify(output, null, 2))
}

function resolveStatusProjectsDirectory(): string | null {
  const activeConfigDir = resolvePath(getClaudeConfigHomeDir())
  for (const source of ['projectSettings', 'localSettings'] as const) {
    const env = getSettingsForSource(source)?.env ?? {}
    for (const [k, v] of Object.entries(env)) {
      if (
        k === 'CLAUDE_CONFIG_DIR' &&
        typeof v === 'string' &&
        resolvePath(v) !== activeConfigDir
      ) {
        return null
      }
    }
  }
  return getProjectsDir()
}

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
    const {
      createGatewayIdpLoginController,
      ENTRA_BROKER_LABEL,
      FOUNDRY_BASE_URL_LABEL,
      GATEWAY_IDP_PASTE_PROMPT,
      GATEWAY_IDP_REDIRECT_HINT,
      getSshPortForwardHint,
      isSshOrHeadlessLinux,
      resolveConfiguredGatewayIdpConnection,
      WORKFORCE_IDENTITY_AUDIENCE_LABEL,
      WORKFORCE_IDENTITY_IDP_LABEL,
    } = await import('../../services/oauth/gatewayIdp.js')
    const connection = resolveConfiguredGatewayIdpConnection()
    if (!connection) {
      if (isSshOrHeadlessLinux()) {
        process.stdout.write(
          `Over SSH or without a local display, run /login inside Claude Code so you can paste the callback address (${GATEWAY_IDP_PASTE_PROMPT}).\n`,
        )
      }
      process.stderr.write(
        "Claude Code can't start the sign-in to your organization's gateway: no organization gateway identity provider is configured in this machine's managed settings.\n",
      )
      process.exit(1)
    }

    const { openBrowser } = await import('../../utils/browser.js')
    const { createInterface } = await import('readline')
    const controller = createGatewayIdpLoginController(connection, {
      openPage: url => {
        if (!isSshOrHeadlessLinux()) {
          void openBrowser(url)
        }
      },
    })
    let rl: ReturnType<typeof createInterface> | undefined
    const unsubscribe = controller.subscribe(state => {
      if (state.state === 'waiting') {
        const providerDetail =
          connection.provider === 'vertex' && connection.wif
            ? `${WORKFORCE_IDENTITY_IDP_LABEL} (${WORKFORCE_IDENTITY_AUDIENCE_LABEL}: ${connection.wif.audience})\n`
            : connection.provider === 'foundry' && connection.entra
              ? `${FOUNDRY_BASE_URL_LABEL}: ${connection.entra.foundryBaseUrl} via ${ENTRA_BROKER_LABEL}\n`
              : ''
        process.stdout.write(
          `\n${providerDetail}Open this address to sign in to your organization's gateway:\n${state.authorizationUrl}\n\n${GATEWAY_IDP_REDIRECT_HINT}\n`,
        )
        const sshHint =
          state.sshHint ?? getSshPortForwardHint(state.authorizationUrl)
        if (sshHint) {
          process.stdout.write(`\n${sshHint}\n`)
        }
        if (state.takesPastedAddress) {
          process.stdout.write(`\n${GATEWAY_IDP_PASTE_PROMPT}\n`)
          rl = createInterface({
            input: process.stdin,
            output: process.stdout,
          })
          const promptLine = (): void => {
            rl?.question('> ', answer => {
              if (!controller.submit(answer)) {
                process.stderr.write(
                  'That address did not match this sign-in session. Paste the full callback URL.\n',
                )
                promptLine()
              } else {
                rl?.close()
              }
            })
          }
          promptLine()
        }
      } else if (state.state === 'done') {
        rl?.close()
        process.stdout.write(
          state.signedInAs
            ? `Signed in to your organization's gateway as ${state.signedInAs}.\n`
            : "Signed in to your organization's gateway.\n",
        )
      } else if (state.state === 'error') {
        rl?.close()
        process.stderr.write(`${state.message}\n`)
      }
    })
    const onSigInt = (): void => {
      rl?.close()
      controller.cancel()
    }
    process.once('SIGINT', onSigInt)
    try {
      await controller.start()
    } finally {
      process.removeListener('SIGINT', onSigInt)
      rl?.close()
      unsubscribe()
    }
    const finalState = controller.getState()
    if (finalState.state === 'done') {
      saveGlobalConfig(current => {
        if (current.hasCompletedOnboarding) return current
        return { ...current, hasCompletedOnboarding: true }
      })
    }
    process.exit(finalState.state === 'done' ? 0 : 1)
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
      const installResult = await installOAuthTokens(tokens)

      const orgResult = await validateForceLoginOrg()
      if (!orgResult.valid) {
        process.stderr.write(
          (orgResult as { valid: false; message: string }).message + '\n',
        )
        process.exit(1)
      }

      // Official 2.1.332 #9: verify login was actually persisted before reporting success.
      await verifyOAuthLoginSaved(installResult.storage)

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

    const installResult = await installOAuthTokens(result)

    const orgResult = await validateForceLoginOrg()
    if (!orgResult.valid) {
      process.stderr.write(
        (orgResult as { valid: false; message: string }).message + '\n',
      )
      process.exit(1)
    }

    // Official 2.1.332 #9: verify login was actually persisted before reporting success.
    await verifyOAuthLoginSaved(installResult.storage)

    // Official 2.1.336 (#157 `chunk-qmtacbjb.js@43245`): mark onboarding
    // completed so first-run setup does not ask for sign-in again after
    // `claude auth login` (including Enterprise Admin Console org sign-ins).
    saveGlobalConfig(current => {
      if (current.hasCompletedOnboarding) return current
      return { ...current, hasCompletedOnboarding: true }
    })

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
    const adminExpiry = getEnterpriseAdminConsoleExpiryInfo()
    if (adminExpiry?.isWithinWarningWindow) {
      process.stdout.write(
        `${formatCliWarning(adminExpiry.warningMessage, '')}\n`,
      )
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
    const adminExpiry = getEnterpriseAdminConsoleExpiryInfo()
    const credentialExpiresAt =
      getCredentialExpiresAtField().credential_expires_at ??
      adminExpiry?.expiresAtIso ??
      null
    const output: Record<string, string | boolean | string[] | null> = {
      loggedIn,
      authMethod,
      apiProvider,
      projectsDirectory: resolveStatusProjectsDirectory(),
      configDirectory: getClaudeConfigHomeDir(),
      loginExpiresAt: credentialExpiresAt,
      ...(adminExpiry
        ? {
            loginExpiresDate: adminExpiry.expiresDate,
            ...(adminExpiry.isWithinWarningWindow
              ? { loginExpiryWarning: adminExpiry.warningMessage }
              : {}),
          }
        : {}),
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

    // Official 2.1.334 #506: write escaped JSON directly to stdout (bypassing
    // Ink's bidi reorderer) so Hebrew and Arabic folder names are never reversed.
    process.stdout.write(formatAuthStatusJson(output) + '\n')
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
  // Official 2.1.326 #238 + 2.1.347 #525/#582: performLogoutWithDetails revokes
  // OAuth refresh tokens and recently used MCP logins, warning on unrevoked logins.
  let details: Awaited<ReturnType<typeof performLogoutWithDetails>>
  try {
    details = await performLogoutWithDetails({ clearOnboarding: false })
  } catch (err) {
    logError(err)
    process.stderr.write(
      `${formatCliError(`Couldn't log out: ${errorMessage(err)}`, '')}\n`,
    )
    await releaseAllHeldWifLocks()
    process.exit(1)
  }
  const unconfirmed = details.outcome === 'revoke_unconfirmed'
  const baseMessage = unconfirmed
    ? await formatRevokeUnconfirmedMessage()
    : 'Successfully logged out from your Anthropic account.'
  const mcpWarning = details.mcpWarning
  const message = mcpWarning ? `${baseMessage}\n${mcpWarning}` : baseMessage
  if (options.json) {
    process.stdout.write(
      `${jsonStringify({
        message,
        ...(details.unrevokedMcpServers.length > 0
          ? { unrevokedMcpServers: details.unrevokedMcpServers }
          : {}),
        ...(mcpWarning ? { mcpWarning } : {}),
      })}\n`,
    )
  } else if (unconfirmed) {
    process.stdout.write(`${formatCliWarning(message, '')}\n`)
  } else {
    process.stdout.write(`${formatCliActionSuccess(baseMessage, '')}\n`)
    if (mcpWarning) {
      process.stdout.write(`${formatCliWarning(mcpWarning, '')}\n`)
    }
  }
  await Promise.all([
    waitForHeldOAuthRefresh(getOAuthRefreshExitWaitMs(true)),
    releaseAllHeldWifLocks(),
  ])
  process.exit(0)
}
