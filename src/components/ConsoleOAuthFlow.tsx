import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { installOAuthTokens } from '../utils/auth/installOAuthTokens.js';
import { useExitOnCtrlCDWithKeybindings } from '../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import {
  type ClipboardPath,
  getClipboardPath,
  probeLinuxClipboardTool,
  setClipboard,
  StatusIcon,
  useTerminalNotification,
  Box,
  Link,
  Text,
  KeyboardShortcutHint,
  useInput,
  useIsInsideModal,
  MODAL_LAYOUT_PADDING_X,
} from '@anthropic/ink';
import { useKeybinding } from '../keybindings/useKeybinding.js';
import { getSSLErrorHint } from '@ant/model-provider';
import { sendNotification } from '../services/notifier.js';
import {
  completeChatGPTDeviceLogin,
  removeChatGPTAuth,
  requestChatGPTDeviceCode,
  type ChatGPTDeviceCode,
} from '../services/api/openai/chatgptAuth.js';
import { clearOpenAIClientCache } from '../services/api/openai/client.js';
import { OAuthService } from '../services/oauth/index.js';
import {
  createGatewayIdpLoginController,
  ENTRA_BROKER_LABEL,
  FOUNDRY_BASE_URL_LABEL,
  GATEWAY_IDP_PASTE_PROMPT,
  GATEWAY_IDP_REDIRECT_HINT,
  type GatewayIdpConnection,
  type GatewayIdpLoginController,
  type GatewayIdpLoginState,
  resolveConfiguredGatewayIdpConnection,
  WORKFORCE_IDENTITY_AUDIENCE_LABEL,
  WORKFORCE_IDENTITY_IDP_LABEL,
} from '../services/oauth/gatewayIdp.js';
import { getOauthAccountInfo, validateForceLoginOrg } from '../utils/auth.js';
import {
  ConsoleProfileLoginError,
  noteKeylessConsoleFallback,
  RECOMMENDED_SIGNIN_UNAVAILABLE,
  startConsoleProfileLoginPreflight,
} from '../commands/login/getAuthStatus.js';
import { getAPIProvider } from '../utils/model/providers.js';
import { oauthLoginOrgUUIDHint } from '../utils/forceLoginOrg.js';
import { isHeadlessBrowserEnvironment, openBrowser } from '../utils/browser.js';
import { isFullscreenActive, resolveMouseTrackingMode } from '../utils/fullscreen.js';
import { getNativeSelectionHoldKey } from './ScrollKeybindingHandler.js';
import { resolveInteractiveForceLoginMethod } from '../utils/forceLoginMethod.js';
import { logOTelAuthEvent } from '../utils/sessionSlots.js';
import { logError } from '../utils/log.js';
import { getSettings_DEPRECATED, updateSettingsForSource } from '../utils/settings/settings.js';
import { CHINA_LLM_PROVIDERS, type ProviderPreset, resolveChinaProviderBaseURL } from 'src/utils/chinaLlmProviders.js';
import { Select } from './CustomSelect/select.js';
import { GatewayConnect } from './GatewayConnect.js';
import { Spinner } from './Spinner.js';
import TextInput from './TextInput.js';

/**
 * Official 2.1.352 (#329): format `claude setup-token` token as a single
 * unbroken line with no mid-token whitespace or line breaks so copying from
 * narrow terminals never inserts newlines that fail sign-in.
 */
export function formatSetupTokenForTerminal(token: string): string {
  return token.replace(/[\r\n\s]+/g, '');
}

type Props = {
  onDone(): void;
  startingMessage?: string;
  mode?: 'login' | 'setup-token';
  /** densable 2.1.212: includes gateway for Cloud gateway OIDC device flow */
  forceLoginMethod?: 'claudeai' | 'console' | 'gateway';
  /**
   * densable urlOutdent F (default 0). Stacked as
   * q = (useIsInsideModal() ? Io : 0) + F so a long login URL can
   * marginX:-q out of Pane / FullscreenLayout padding.
   */
  urlOutdent?: number;
  /** Official 2.1.328 (#619): notify parent /login Dialog when an inner step owns Esc so Esc goes back instead of closing /login. */
  onHandlesEscapeChange?: (handlesEscape: boolean) => void;
  /** Official 2.1.327 (#464): notify parent /login Dialog when a 3rd-party platform step (Bedrock/Vertex) is active so it suppresses duplicate chrome/dividers. */
  onPlatformStepChange?: (inPlatformStep: boolean) => void;
  /** Notify parent /login Dialog whether the flow is on the idle method picker (for gating outer W/D shortcuts). */
  onIdleStateChange?: (isIdle: boolean) => void;
  /** Official 2.1.335-337 (#5, #128, #164, #331): optional org gateway or Bedrock proxy OIDC IdP connection. */
  gatewayIdpConnection?: GatewayIdpConnection;
};

type OAuthStatus =
  | { state: 'idle' } // Initial state, waiting to select login method
  | { state: 'platform_setup' } // Show platform setup info (Bedrock/Vertex/Foundry)
  | {
      state: 'bedrock_access_keys';
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken: string;
      activeField: 'access_key_id' | 'secret_access_key' | 'session_token';
    } // Official 2.1.328 (#619): Bedrock AWS access keys step (Esc goes back to platform_setup)
  | { state: 'vertex_setup' } // Vertex AI setup step (no doubled divider inside /login)
  | {
      state: 'custom_platform';
      baseUrl: string;
      apiKey: string;
      haikuModel: string;
      sonnetModel: string;
      opusModel: string;
      activeField: 'base_url' | 'api_key' | 'haiku_model' | 'sonnet_model' | 'opus_model';
    } // Custom platform: configure API endpoint and model names
  | {
      state: 'openai_chat_api';
      baseUrl: string;
      apiKey: string;
      haikuModel: string;
      sonnetModel: string;
      opusModel: string;
      activeField: 'base_url' | 'api_key' | 'haiku_model' | 'sonnet_model' | 'opus_model';
    } // OpenAI Chat Completions API platform
  | {
      state: 'chatgpt_subscription';
      phase: 'requesting' | 'waiting';
      deviceCode?: ChatGPTDeviceCode;
    } // ChatGPT account subscription via Codex OAuth device flow
  | {
      state: 'gemini_api';
      baseUrl: string;
      apiKey: string;
      haikuModel: string;
      sonnetModel: string;
      opusModel: string;
      activeField: 'base_url' | 'api_key' | 'haiku_model' | 'sonnet_model' | 'opus_model';
    } // Gemini Generate Content API platform
  | { state: 'china_provider_select'; activeIndex: number } // China LLM: pick provider
  | { state: 'china_mode_select'; provider: ProviderPreset; activeIndex: number } // China LLM: pick access mode
  | { state: 'china_model_select'; provider: ProviderPreset; mode: 'api' | 'coding-plan'; activeIndex: number } // China LLM: pick model
  | { state: 'china_apikey'; provider: ProviderPreset; mode: 'api' | 'coding-plan'; modelId: string; apiKey: string } // China LLM: enter API key
  | { state: 'console_method' } // densable 2.1.243 #5 — Console WIF vs API key
  | { state: 'ready_to_start' } // Flow started, waiting for browser to open
  | { state: 'waiting_for_login'; url: string } // Browser opened, waiting for user to login
  | { state: 'creating_api_key' } // Got access token, creating API key
  /** densable g2s / gateway_setup — interactive Cloud gateway OIDC device flow */
  | { state: 'gateway_setup' }
  /** Official 2.1.335-337 (#5, #128, #164, #331): org gateway / Bedrock proxy OIDC PKCE IdP sign-in */
  | { state: 'gateway_idp_setup' }
  /** densable gateway_done — credential stored; Enter continues */
  | { state: 'gateway_done' }
  | { state: 'about_to_retry'; nextState: OAuthStatus }
  | { state: 'success'; token?: string }
  | {
      state: 'error';
      message: string;
      verbatim?: boolean;
      toRetry?: OAuthStatus;
    };

export const AUTH_CODE_REFUSED_MESSAGE =
  "That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.";

/**
 * Official 2.1.327 (#472, SEA `A` / `vqo` / `Eqo`): sign-in error messages
 * must NOT point to "Claude account with subscription" when `forceLoginMethod`
 * is set to `'console'`.
 */
export function formatConsoleNonConsoleAccountError(forceLoginMethod?: string): string {
  const guidance =
    forceLoginMethod === 'console'
      ? "This computer's settings require a Console sign-in (forceLoginMethod). Sign in again with a Console account. To get one, go to https://platform.claude.com or ask your administrator."
      : 'To use a Claude subscription, sign in again and select "Claude account with subscription". To pay for API usage, set up a Console account at https://platform.claude.com and sign in again.';
  return `This sign-in isn't for an Anthropic Console account, so Claude Code can't use it. Nothing on this computer changed. ${guidance}`;
}

/** Official 2.1.327 (#472, SEA `vqo` vs `Eqo`): saved Console sign-in error message. */
export function formatConsoleSavedSignInError(forceLoginMethod?: string): string {
  if (forceLoginMethod === 'console') {
    return "Claude Code can't use the Anthropic Console sign-in saved on this computer, usually because it isn't for a Console account · Run /login and sign in with a Console account · To get one, go to https://platform.claude.com or ask your administrator";
  }
  return 'Claude Code can\'t use the Anthropic Console sign-in saved on this computer, usually because it isn\'t for a Console account · Run /login and select "Claude account with subscription", or set up a Console account at https://platform.claude.com and run /login again, or use an Anthropic API key instead';
}

/** Official 2.1.326 #57: refusal when signing into Anthropic Console with a non-Console (subscription) account. */
export const NOT_CONSOLE_ACCOUNT_MESSAGE = formatConsoleNonConsoleAccountError(undefined);

/**
 * Official 2.1.328 (#619): target state when pressing Esc on Bedrock/Vertex
 * sub-steps inside `/login` — returns to the previous step instead of closing `/login`.
 */
export function resolveLoginSubstepEscapeTarget(state: OAuthStatus['state']): 'platform_setup' | 'idle' | null {
  if (state === 'bedrock_access_keys' || state === 'vertex_setup') {
    return 'platform_setup';
  }
  if (state === 'platform_setup' || state === 'console_method') {
    return 'idle';
  }
  return null;
}

/** Official 2.1.326 #57: check if an OAuth profile organization_type is a non-Console account. */
export function isNonConsoleOrganizationType(orgType: string | undefined | null): boolean {
  if (!orgType) return false;
  return orgType !== 'api_individual' && orgType !== 'api_team';
}

export type ManualAuthCodeValidation =
  | { ok: true; authorizationCode: string; state: string }
  | { ok: false; problem: string };

/**
 * Official 2.1.326 #266 (`NEe`): validate manual auth code pasted into the OAuth
 * flow and return targeted guidance for localhost URLs, web/magic-link URLs,
 * short OTP verification codes, or incomplete codes missing `#state`.
 */
export function validateManualAuthCodeInput(raw: string): ManualAuthCodeValidation {
  const trimmed = raw.trim();
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(trimmed)) {
    return {
      ok: false,
      problem:
        'That address only works in a browser on this machine. Open the sign-in address shown above instead, and paste the code its last page shows.',
    };
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('/magic-link#')) {
    return {
      ok: false,
      problem:
        "That's a web address, not the code. If it's a sign-in link, open it in your browser. If the last page shows a code, paste it here.",
    };
  }
  const compact = trimmed.replace(/[\s-]/g, '');
  if (/^\d{4,10}$/.test(compact)) {
    return {
      ok: false,
      problem:
        'That looks like a verification code. Enter it in your browser, on the page that asks for it. If a page then shows a longer code, paste it here.',
    };
  }
  const hashIdx = trimmed.indexOf('#');
  const authorizationCode = hashIdx === -1 ? '' : trimmed.slice(0, hashIdx);
  const state = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1);
  if (!authorizationCode || !state) {
    return {
      ok: false,
      problem: "That doesn't look like the full code. Copy all of it, including the # in the middle.",
    };
  }
  return { ok: true, authorizationCode, state };
}

/**
 * Official 2.1.325 #2287: guard before committing OAuth credentials / settings
 * so pressing Esc right after the browser step cancels cleanly without
 * overwriting the user's existing login.
 */
export function shouldCommitOAuthResult(signal: { aborted: boolean }): boolean {
  return !signal.aborted;
}

export class AuthCodeRefusedError extends Error {
  constructor() {
    super(AUTH_CODE_REFUSED_MESSAGE);
    this.name = 'AuthCodeRefusedError';
  }
}

export function isInvalidGrantOAuthError(err: unknown): boolean {
  if (err instanceof AuthCodeRefusedError) {
    return true;
  }
  if (err instanceof Error && err.name === 'AuthCodeRefusedError') {
    return true;
  }
  if (axios.isAxiosError(err) && err.response) {
    const status = err.response.status;
    if (status !== 400 && status !== 401) {
      return false;
    }
    const data: unknown = err.response.data;
    if (typeof data === 'object' && data !== null && 'error' in data) {
      return (data as { error?: unknown }).error === 'invalid_grant';
    }
  }
  if (err instanceof Error) {
    return (
      err.message.includes('Authentication failed: Invalid authorization code') ||
      err.message.includes('Token exchange failed (400)') ||
      err.message.includes('Token exchange failed (401)')
    );
  }
  return false;
}

const PASTE_HERE_MSG = 'Paste code here if prompted > ';
export function ConsoleOAuthFlow({
  onDone,
  startingMessage,
  mode = 'login',
  forceLoginMethod: forceLoginMethodProp,
  urlOutdent: urlOutdentProp = 0,
  onHandlesEscapeChange,
  onPlatformStepChange,
  onIdleStateChange,
  gatewayIdpConnection: gatewayIdpConnectionProp,
}: Props): React.ReactNode {
  // Official 2.1.339 (#18): Ctrl+C and Ctrl+D double-press exits `claude setup-token` and OAuth flows.
  useExitOnCtrlCDWithKeybindings(onDone);
  // densable Zo / er / F — q = (useIsInsideModal() ? Io : 0) + urlOutdent
  const urlOutdent = (useIsInsideModal() ? MODAL_LAYOUT_PADDING_X : 0) + urlOutdentProp;
  // densable n8e — A9t-style interactive forceLoginMethod + admin gateway URL
  const { forceLoginMethod, forceLoginGatewayUrl, gatewayForced } =
    resolveInteractiveForceLoginMethod(forceLoginMethodProp);
  const settings = getSettings_DEPRECATED() || {};
  // densable: suppress forceLoginOrgUUID when selected method mismatches pin
  const loginWithClaudeAiInitial = mode === 'setup-token' || forceLoginMethod === 'claudeai';
  const methodMismatch =
    settings.forceLoginMethod !== undefined && loginWithClaudeAiInitial !== (settings.forceLoginMethod === 'claudeai');
  const orgUUID = oauthLoginOrgUUIDHint(settings.forceLoginOrgUUID, methodMismatch);
  const forcedMethodMessage =
    forceLoginMethod === 'claudeai'
      ? 'Login method pre-selected: Subscription Plan (Claude Pro/Max)'
      : forceLoginMethod === 'console'
        ? 'Login method pre-selected: API Usage Billing (Anthropic Console)'
        : null;
  // densable: gatewayScreenLocked = forceLoginMethod === 'gateway'
  // (cancel cannot leave gateway path to idle method picker)
  const gatewayScreenLocked = forceLoginMethod === 'gateway';
  // densable currently passes gatewayUnsupportedWarning:null in n8e
  const gatewayUnsupportedWarning: string | null = null;

  const terminal = useTerminalNotification();

  const [resolvedGatewayIdpConnection] = useState(() =>
    gatewayIdpConnectionProp === undefined ? resolveConfiguredGatewayIdpConnection() : undefined,
  );
  const gatewayIdpConnection = gatewayIdpConnectionProp ?? resolvedGatewayIdpConnection;
  const [oauthStatus, setOAuthStatus] = useState<OAuthStatus>(() => {
    if (mode === 'setup-token') {
      return { state: 'ready_to_start' };
    }
    if (gatewayIdpConnection !== undefined) {
      return { state: 'gateway_idp_setup' };
    }
    if (forceLoginMethod === 'claudeai') {
      return { state: 'ready_to_start' };
    }
    // densable H6: force console → ready_to_start (API-key). Recommended
    // keyless is at=false until the user picks wif on console_method.
    if (forceLoginMethod === 'console') {
      return { state: 'ready_to_start' };
    }
    // densable: g → gateway_setup (forceLoginMethod gateway or admin URL prefill)
    if (gatewayForced) {
      return { state: 'gateway_setup' };
    }
    return { state: 'idle' };
  });

  const [pastedCode, setPastedCode] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  // Official 2.1.326 #266/#267: inline validation guidance under paste field.
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  // Official 2.1.326 #65: show "Finishing sign-in…" spinner once code is submitted.
  const [isFinishingSignIn, setIsFinishingSignIn] = useState(false);
  const [oauthService] = useState(() => new OAuthService());
  const [loginWithClaudeAi, setLoginWithClaudeAi] = useState(() => {
    // Use Claude AI auth for setup-token mode to support user:inference scope
    return mode === 'setup-token' || forceLoginMethod === 'claudeai';
  });
  // densable 2.1.248 `at` — Console profile (keyless) login. Default false.
  const [preferConsoleToken, setPreferConsoleToken] = useState(false);
  // densable Ht / st — shown on waiting_for_login after fallbackCures.
  const [keyMintFallbackReason, setKeyMintFallbackReason] = useState<{
    cause: string;
    message: string;
  } | null>(null);
  // densable Be — firstParty, no forceLoginOrgUUID pin, not claudeai.
  const consoleProfileLoginAllowed =
    getAPIProvider() === 'firstParty' && settings.forceLoginOrgUUID === undefined && forceLoginMethod !== 'claudeai';
  // After a few seconds we suggest the user to copy/paste url if the
  // browser did not open automatically. In this flow we expect the user to
  // copy the code from the browser and paste it in the terminal
  const [showPastePrompt, setShowPastePrompt] = useState(false);
  // densable he — copy result path, not a boolean. null until `c`.
  const [copyPath, setCopyPath] = useState<ClipboardPath | null>(null);
  // densable Tt — debounce so held/repeated `c` does not retrigger copy.
  const [copyDebounced, setCopyDebounced] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usedManualCodeRef = useRef(false);
  // Official 2.1.325 #2287: track active OAuth attempt cancellation (Esc/unmount)
  // so an in-flight Console OAuth resolution never overwrites existing login.
  const oauthAttemptAbortRef = useRef<AbortController | null>(null);
  // densable fr — fullscreen + mouse-on: tell the user how to native-select.
  const [showFullscreenCopyHint] = useState(() => isFullscreenActive() && resolveMouseTrackingMode() !== 'off');

  const textInputColumns = useTerminalSize().columns - PASTE_HERE_MSG.length - 1;

  // Log forced login method on mount
  useEffect(() => {
    if (forceLoginMethod === 'claudeai') {
      logEvent('tengu_oauth_claudeai_forced', {});
    } else if (forceLoginMethod === 'console') {
      logEvent('tengu_oauth_console_forced', {});
    } else if (gatewayForced && mode !== 'setup-token') {
      logEvent('tengu_oauth_gateway_forced', {});
    }
  }, [forceLoginMethod, gatewayForced, mode]);

  // Retry logic
  useEffect(() => {
    if (oauthStatus.state === 'about_to_retry') {
      const timer = setTimeout(setOAuthStatus, 1000, oauthStatus.nextState);
      return () => clearTimeout(timer);
    }
  }, [oauthStatus]);

  // densable: Enter on success or gateway_done
  useKeybinding(
    'confirm:yes',
    () => {
      logEvent(oauthStatus.state === 'gateway_done' ? 'tengu_oauth_gateway_done' : 'tengu_oauth_success', {
        loginWithClaudeAi,
      });
      onDone();
    },
    {
      context: 'Confirmation',
      isActive: (oauthStatus.state === 'success' && mode !== 'setup-token') || oauthStatus.state === 'gateway_done',
    },
  );

  // Handle Enter to retry on error state
  useKeybinding(
    'confirm:yes',
    () => {
      if (oauthStatus.state === 'error' && oauthStatus.toRetry) {
        setPastedCode('');
        setOAuthStatus({
          state: 'about_to_retry',
          nextState: oauthStatus.toRetry,
        });
      }
    },
    {
      context: 'Confirmation',
      isActive: oauthStatus.state === 'error' && !!oauthStatus.toRetry,
    },
  );

  // Official 2.1.328 (#619): Esc on Bedrock access keys / Vertex / platform setup
  // goes back one step instead of closing `/login`.
  const substepEscapeTarget = resolveLoginSubstepEscapeTarget(oauthStatus.state);
  useKeybinding(
    'confirm:no',
    () => {
      if (substepEscapeTarget !== null) {
        setOAuthStatus({ state: substepEscapeTarget });
      }
    },
    {
      context: 'Confirmation',
      isActive: substepEscapeTarget !== null,
    },
  );

  // Official 2.1.326 #66: Esc while waiting for browser/code clears input or goes back one screen.
  const canEscGoBack =
    oauthStatus.state === 'waiting_for_login' && !isFinishingSignIn && mode !== 'setup-token' && !forceLoginMethod;

  useKeybinding(
    'confirm:no',
    () => {
      setOAuthStatus({ state: 'idle' });
    },
    {
      context: 'Confirmation',
      isActive: oauthStatus.state === 'chatgpt_subscription',
    },
  );

  const handlesEscape =
    substepEscapeTarget !== null ||
    canEscGoBack ||
    oauthStatus.state === 'custom_platform' ||
    oauthStatus.state === 'openai_chat_api' ||
    oauthStatus.state === 'gemini_api' ||
    oauthStatus.state === 'chatgpt_subscription' ||
    oauthStatus.state === 'china_provider_select' ||
    oauthStatus.state === 'china_mode_select' ||
    oauthStatus.state === 'china_model_select' ||
    oauthStatus.state === 'china_apikey' ||
    oauthStatus.state === 'gateway_idp_setup' ||
    (oauthStatus.state === 'gateway_setup' && !gatewayScreenLocked);

  useEffect(() => {
    onHandlesEscapeChange?.(handlesEscape);
  }, [handlesEscape, onHandlesEscapeChange]);

  const isIdle = oauthStatus.state === 'idle';
  useEffect(() => {
    onIdleStateChange?.(isIdle);
  }, [isIdle, onIdleStateChange]);

  const inPlatformStep =
    oauthStatus.state === 'platform_setup' ||
    oauthStatus.state === 'bedrock_access_keys' ||
    oauthStatus.state === 'vertex_setup';
  useEffect(() => {
    onPlatformStepChange?.(inPlatformStep);
  }, [inPlatformStep, onPlatformStepChange]);
  useKeybinding(
    'confirm:no',
    () => {
      if (pastedCode.length > 0) {
        setPastedCode('');
        setCursorOffset(0);
        setPasteProblem(null);
        return;
      }
      oauthAttemptAbortRef.current?.abort();
      oauthService.cleanup();
      setShowPastePrompt(false);
      setPasteProblem(null);
      setIsFinishingSignIn(false);
      setOAuthStatus(
        !loginWithClaudeAi && consoleProfileLoginAllowed ? { state: 'console_method' } : { state: 'idle' },
      );
    },
    {
      context: 'Confirmation',
      isActive: canEscGoBack,
    },
  );

  // densable Vo / YZb — kick linux clipboard probe while the URL is visible.
  useEffect(() => {
    if (oauthStatus.state === 'waiting_for_login' && showPastePrompt) {
      void probeLinuxClipboardTool();
    }
  }, [oauthStatus, showPastePrompt]);

  useEffect(() => {
    if (/^c+$/.test(pastedCode) && oauthStatus.state === 'waiting_for_login' && showPastePrompt) {
      setPastedCode('');
      if (!copyDebounced) {
        setCopyDebounced(true);
        setTimeout(() => setCopyDebounced(false), 2000);
        const path = getClipboardPath();
        void setClipboard(oauthStatus.url).then(raw => {
          if (raw) process.stdout.write(raw);
          setCopyPath(path);
          if (path === 'native') {
            copyResetTimerRef.current = setTimeout(() => setCopyPath(null), 2000);
          }
        });
      }
    }
  }, [pastedCode, oauthStatus, showPastePrompt, copyDebounced]);

  async function handleSubmitCode(value: string, url: string) {
    if (!value.trim()) return;
    try {
      // Official 2.1.326 #266: validate pasted value inline and keep prompt open on mistake.
      const validation = validateManualAuthCodeInput(value);
      if (!validation.ok) {
        setPasteProblem(validation.problem);
        return;
      }

      setPasteProblem(null);
      setIsFinishingSignIn(true);
      // Track which path the user is taking (manual code entry)
      usedManualCodeRef.current = true;
      logEvent('tengu_oauth_manual_entry', {});
      oauthService.handleManualAuthCodeInput({
        authorizationCode: validation.authorizationCode,
        state: validation.state,
      });
    } catch (err: unknown) {
      setIsFinishingSignIn(false);
      logError(err);
      setOAuthStatus({
        state: 'error',
        message: (err as Error).message,
        toRetry: { state: 'waiting_for_login', url },
      });
    }
  }

  const startOAuth = useCallback(async () => {
    const showLoginUrl = (url: string) => {
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      setCopyPath(null);
      setShowPastePrompt(false);
      setOAuthStatus({ state: 'waiting_for_login', url });
      // densable Xo / D: headless (SSH / no TTY / linux no display) → immediate.
      if (isHeadlessBrowserEnvironment()) {
        setShowPastePrompt(true);
      } else {
        setTimeout(() => setShowPastePrompt(true), 3000);
      }
    };
    // densable st(null) at the start of each attempt
    usedManualCodeRef.current = false;
    setKeyMintFallbackReason(null);
    setPasteProblem(null);
    setIsFinishingSignIn(false);
    let fellBackToApiKey = false;
    oauthAttemptAbortRef.current?.abort();
    const attemptController = new AbortController();
    oauthAttemptAbortRef.current = attemptController;
    try {
      logEvent('tengu_oauth_flow_start', { loginWithClaudeAi });

      if (preferConsoleToken && mode !== 'setup-token') {
        if (!consoleProfileLoginAllowed) {
          throw new Error(
            'Settings on this machine pin the login method or organization, so signing in without an API key is not available here.',
          );
        }
        try {
          await startConsoleProfileLoginPreflight();
        } catch (err) {
          if (!(err instanceof ConsoleProfileLoginError) || !err.fallbackCures) {
            throw err;
          }
          setKeyMintFallbackReason(noteKeylessConsoleFallback(err));
          fellBackToApiKey = true;
        }
      }

      const result = await oauthService
        .startOAuthFlow(
          async url => {
            showLoginUrl(url);
          },
          {
            loginWithClaudeAi,
            inferenceOnly: mode === 'setup-token',
            expiresIn: mode === 'setup-token' ? 365 * 24 * 60 * 60 : undefined, // 1 year for setup-token
            orgUUID,
          },
        )
        .catch((err: unknown) => {
          const isRefusedCode = usedManualCodeRef.current && isInvalidGrantOAuthError(err);
          if (isRefusedCode) {
            const refusedErr = new AuthCodeRefusedError();
            setOAuthStatus({
              state: 'error',
              message: refusedErr.message,
              verbatim: true,
              toRetry: mode === 'setup-token' ? { state: 'ready_to_start' } : { state: 'idle' },
            });
            logEvent('tengu_oauth_token_exchange_error', {
              error: refusedErr.message,
              ssl_error: false,
            });
            throw refusedErr;
          }
          const errMessage = err instanceof Error ? err.message : String(err);
          const isTokenExchangeError = errMessage.includes('Token exchange failed');
          // Enterprise TLS proxies (Zscaler et al.) intercept the token
          // exchange POST and cause cryptic SSL errors. Surface an
          // actionable hint so the user isn't stuck in a login loop.
          const sslHint = getSSLErrorHint(err);
          setOAuthStatus({
            state: 'error',
            message:
              sslHint ??
              (isTokenExchangeError
                ? 'Failed to exchange authorization code for access token. Please try again.'
                : errMessage),
            toRetry: mode === 'setup-token' ? { state: 'ready_to_start' } : { state: 'idle' },
          });
          logEvent('tengu_oauth_token_exchange_error', {
            error: errMessage,
            ssl_error: sslHint !== null,
          });
          throw err;
        });

      // Official 2.1.325 #2287: if the user pressed Esc right after the browser
      // step, abort before installOAuthTokens / settings writes so we do not
      // replace their existing login.
      if (!shouldCommitOAuthResult(attemptController.signal)) {
        return;
      }

      if (mode === 'setup-token') {
        // For setup-token mode, return the OAuth access token directly (it can be used as an API key)
        // Don't save to keychain - the token is displayed for manual use with CLAUDE_CODE_OAUTH_TOKEN
        setIsFinishingSignIn(false);
        setOAuthStatus({ state: 'success', token: result.accessToken });
      } else {
        // Official 2.1.326 #57: refuse non-Console (subscription) accounts during Console sign-in
        // before touching stored credentials so an existing Claude login is never replaced.
        if (!loginWithClaudeAi) {
          const resultObj = result as {
            subscriptionType?: string | null;
            profile?: { organization?: { organization_type?: string | null } };
          };
          const orgType = resultObj.profile?.organization?.organization_type;
          const isSubAccount =
            isNonConsoleOrganizationType(orgType) ||
            (resultObj.subscriptionType !== null && resultObj.subscriptionType !== undefined);
          if (isSubAccount) {
            setIsFinishingSignIn(false);
            setOAuthStatus({
              state: 'error',
              message: formatConsoleNonConsoleAccountError(forceLoginMethod),
              verbatim: true,
              toRetry: { state: 'idle' },
            });
            return;
          }
        }

        await installOAuthTokens(result, {
          skipApiKey: !loginWithClaudeAi && preferConsoleToken && !fellBackToApiKey,
        });

        if (!shouldCommitOAuthResult(attemptController.signal)) {
          return;
        }

        const orgResult = await validateForceLoginOrg();
        if (!shouldCommitOAuthResult(attemptController.signal)) {
          return;
        }
        if (!orgResult.valid) {
          throw new Error((orgResult as { valid: false; message: string }).message);
        }
        // Reset modelType to anthropic when using OAuth login, and strip leftover
        // CLAUDE_CODE_USE_OPENAI/GEMINI/GROK from settings.env so getAPIProvider
        // does not stay on a previous third-party provider after login.
        updateSettingsForSource('userSettings', {
          modelType: 'anthropic',
          env: {
            CLAUDE_CODE_USE_OPENAI: undefined,
            CLAUDE_CODE_USE_GEMINI: undefined,
            CLAUDE_CODE_USE_GROK: undefined,
          },
        } as unknown as Parameters<typeof updateSettingsForSource>[1]);
        delete process.env.CLAUDE_CODE_USE_OPENAI;
        delete process.env.CLAUDE_CODE_USE_GEMINI;
        delete process.env.CLAUDE_CODE_USE_GROK;

        setIsFinishingSignIn(false);
        setOAuthStatus({ state: 'success' });
        void sendNotification(
          {
            message: 'Claude Code login successful',
            notificationType: 'auth_success',
          },
          terminal,
        );
      }
    } catch (err) {
      setIsFinishingSignIn(false);
      if (!shouldCommitOAuthResult(attemptController.signal)) {
        return;
      }
      if (mode !== 'setup-token') {
        logOTelAuthEvent({ action: 'login', success: false, authMethod: 'oauth', error: err });
      }
      const errorMessage = (err as Error).message;
      const sslHint = getSSLErrorHint(err);
      setOAuthStatus({
        state: 'error',
        message: sslHint ?? errorMessage,
        verbatim: err instanceof AuthCodeRefusedError,
        toRetry: {
          state: mode === 'setup-token' ? 'ready_to_start' : 'idle',
        },
      });
      logEvent('tengu_oauth_error', {
        error: errorMessage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ssl_error: sslHint !== null,
      });
    }
  }, [
    oauthService,
    setShowPastePrompt,
    loginWithClaudeAi,
    preferConsoleToken,
    consoleProfileLoginAllowed,
    mode,
    orgUUID,
  ]);

  const pendingOAuthStartRef = useRef(false);

  useEffect(() => {
    if (oauthStatus.state === 'ready_to_start' && !pendingOAuthStartRef.current) {
      pendingOAuthStartRef.current = true;
      // Start OAuth flow and reset the pending flag when complete
      void startOAuth().finally(() => {
        pendingOAuthStartRef.current = false;
      });
    }
  }, [oauthStatus.state, startOAuth]);

  // Auto-exit for setup-token mode
  useEffect(() => {
    if (mode === 'setup-token' && oauthStatus.state === 'success') {
      // Delay to ensure static content is fully rendered before exiting
      const timer = setTimeout(
        (loginWithClaudeAi, onDone) => {
          logEvent('tengu_oauth_success', { loginWithClaudeAi });
          // Don't clear terminal so the token remains visible
          onDone();
        },
        500,
        loginWithClaudeAi,
        onDone,
      );
      return () => clearTimeout(timer);
    }
  }, [mode, oauthStatus, loginWithClaudeAi, onDone]);

  // Cleanup OAuth service when component unmounts (including Esc cancel)
  useEffect(() => {
    return () => {
      oauthAttemptAbortRef.current?.abort();
      oauthService.cleanup();
    };
  }, [oauthService]);

  return (
    <Box flexDirection="column" gap={1}>
      {oauthStatus.state === 'waiting_for_login' && showPastePrompt && !isFinishingSignIn && (
        <Box
          flexDirection="column"
          key="urlToCopy"
          gap={1}
          paddingBottom={1}
          marginX={urlOutdent ? -urlOutdent : undefined}
        >
          <Box flexDirection="column" paddingX={urlOutdent}>
            <Box>
              <Text dimColor>Browser didn&apos;t open? Use the url below to sign in </Text>
              {copyPath === 'native' ? (
                <Text color="success">(Copied!)</Text>
              ) : copyPath === null ? (
                <Text dimColor>
                  <KeyboardShortcutHint shortcut="c" action="copy" parens />
                </Text>
              ) : null}
            </Box>
            {copyPath === 'tmux-buffer' && (
              <Text dimColor>(Copied to tmux buffer · select the URL manually if paste fails)</Text>
            )}
            {copyPath === 'osc52' && <Text dimColor>(Sent via OSC 52 · select the URL manually if paste fails)</Text>}
          </Box>
          <Box>
            <Link url={oauthStatus.url} assumeSupport>
              <Text dimColor>{oauthStatus.url}</Text>
            </Link>
          </Box>
          {showFullscreenCopyHint && (
            <Box paddingX={urlOutdent}>
              <Text dimColor>
                Hold {getNativeSelectionHoldKey()} while selecting to use your terminal&apos;s native copy
              </Text>
            </Box>
          )}
        </Box>
      )}
      {mode === 'setup-token' && oauthStatus.state === 'success' && oauthStatus.token && (
        <Box key="tokenOutput" flexDirection="column" gap={1} paddingTop={1}>
          <Text color="success">✓ Long-lived authentication token created successfully!</Text>
          <Box flexDirection="column" gap={1}>
            <Text>Your OAuth token (valid for 1 year):</Text>
            <Box marginX={urlOutdent ? -urlOutdent : undefined}>
              <Text color="warning" wrap="wrap">
                {formatSetupTokenForTerminal(oauthStatus.token)}
              </Text>
            </Box>
            <Text dimColor>Store this token securely. You won&apos;t be able to see it again.</Text>
            <Text dimColor>Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=&lt;token&gt;</Text>
          </Box>
        </Box>
      )}
      <Box paddingLeft={1} flexDirection="column" gap={1}>
        <OAuthStatusMessage
          oauthStatus={oauthStatus}
          mode={mode}
          startingMessage={startingMessage}
          forcedMethodMessage={forcedMethodMessage}
          gatewayUnsupportedWarning={gatewayUnsupportedWarning}
          forceLoginGatewayUrl={forceLoginGatewayUrl}
          gatewayScreenLocked={gatewayScreenLocked}
          gatewayIdpConnection={gatewayIdpConnection}
          keyMintFallbackReason={keyMintFallbackReason}
          showPastePrompt={showPastePrompt}
          pastedCode={pastedCode}
          setPastedCode={value => {
            setPastedCode(value);
            if (pasteProblem !== null) setPasteProblem(null);
          }}
          pasteProblem={pasteProblem}
          isFinishingSignIn={isFinishingSignIn}
          canEscGoBack={canEscGoBack}
          cursorOffset={cursorOffset}
          setCursorOffset={setCursorOffset}
          textInputColumns={textInputColumns}
          handleSubmitCode={handleSubmitCode}
          setOAuthStatus={setOAuthStatus}
          setLoginWithClaudeAi={setLoginWithClaudeAi}
          setPreferConsoleToken={setPreferConsoleToken}
          consoleProfileLoginAllowed={consoleProfileLoginAllowed}
          onDone={onDone}
        />
      </Box>
    </Box>
  );
}

function GatewayIdpConnectStep({
  connection,
  columns,
  onDone,
  onCancel,
}: {
  connection: GatewayIdpConnection;
  columns: number;
  onDone: () => void;
  onCancel: () => void;
}): React.ReactNode {
  const controllerRef = useRef<GatewayIdpLoginController | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const [idpState, setIdpState] = useState<GatewayIdpLoginState>({ state: 'idle' });
  const [pastedUrl, setPastedUrl] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [pasteError, setPasteError] = useState<string | null>(null);

  useEffect(() => {
    const controller = createGatewayIdpLoginController(connection, {
      openPage: url => {
        if (!isHeadlessBrowserEnvironment()) {
          void openBrowser(url);
        }
      },
    });
    controllerRef.current = controller;
    const unsub = controller.subscribe(next => {
      setIdpState(next);
      if (next.state === 'done') {
        onDoneRef.current();
      }
    });
    void controller.start();
    return () => {
      unsub();
      controller.cancel();
    };
  }, [connection]);

  useKeybinding(
    'confirm:no',
    () => {
      controllerRef.current?.cancel();
      onCancel();
    },
    { context: 'Confirmation' },
  );

  const handleSubmitPastedUrl = (value: string): void => {
    const ok = controllerRef.current?.submit(value) ?? false;
    if (!ok) {
      setPasteError('That address did not match this sign-in session. Paste the full callback URL.');
    } else {
      setPasteError(null);
    }
  };

  if (idpState.state === 'error') {
    return (
      <Box flexDirection="column" gap={1} marginTop={1}>
        <Text color="error">{idpState.message}</Text>
        <Text dimColor>Press Esc to go back.</Text>
      </Box>
    );
  }
  if (idpState.state === 'redeeming' || idpState.state === 'saving') {
    return (
      <Box gap={1} marginTop={1}>
        <Spinner />
        <Text>{idpState.state === 'redeeming' ? 'Completing organization sign-in…' : 'Saving credentials…'}</Text>
      </Box>
    );
  }
  if (idpState.state === 'waiting') {
    const providerTitle =
      connection.provider === 'vertex'
        ? `Sign in with ${WORKFORCE_IDENTITY_IDP_LABEL}`
        : connection.provider === 'foundry'
          ? `Sign in to ${FOUNDRY_BASE_URL_LABEL}`
          : "Sign in with your organization's identity provider";
    return (
      <Box flexDirection="column" gap={1} marginTop={1}>
        <Text bold>{providerTitle}</Text>
        {connection.provider === 'vertex' && connection.wif ? (
          <Text dimColor>
            {WORKFORCE_IDENTITY_AUDIENCE_LABEL}: {connection.wif.audience}
          </Text>
        ) : null}
        {connection.provider === 'foundry' && connection.entra ? (
          <Text dimColor>
            {FOUNDRY_BASE_URL_LABEL}: {connection.entra.foundryBaseUrl} ({ENTRA_BROKER_LABEL})
          </Text>
        ) : null}
        <Link url={idpState.authorizationUrl} />
        <Text dimColor>{GATEWAY_IDP_REDIRECT_HINT}</Text>
        {idpState.sshHint ? <Text dimColor>{idpState.sshHint}</Text> : null}
        {idpState.takesPastedAddress ? (
          <Box flexDirection="column" gap={1}>
            <Text dimColor>{GATEWAY_IDP_PASTE_PROMPT}</Text>
            <TextInput
              value={pastedUrl}
              onChange={v => {
                setPastedUrl(v);
                if (pasteError) setPasteError(null);
              }}
              onSubmit={handleSubmitPastedUrl}
              cursorOffset={cursorOffset}
              onChangeCursorOffset={setCursorOffset}
              columns={columns}
              focus={true}
            />
            {pasteError ? <Text color="error">{pasteError}</Text> : null}
          </Box>
        ) : null}
      </Box>
    );
  }
  return (
    <Box gap={1} marginTop={1}>
      <Spinner />
      <Text>Preparing organization sign-in…</Text>
    </Box>
  );
}

type OAuthStatusMessageProps = {
  oauthStatus: OAuthStatus;
  mode: 'login' | 'setup-token';
  startingMessage: string | undefined;
  forcedMethodMessage: string | null;
  /** densable currently null — reserved warning surface */
  gatewayUnsupportedWarning: string | null;
  forceLoginGatewayUrl: string | undefined;
  gatewayScreenLocked: boolean;
  gatewayIdpConnection: GatewayIdpConnection | undefined;
  keyMintFallbackReason: { cause: string; message: string } | null;
  showPastePrompt: boolean;
  pastedCode: string;
  setPastedCode: (value: string) => void;
  pasteProblem: string | null;
  isFinishingSignIn: boolean;
  canEscGoBack: boolean;
  cursorOffset: number;
  onDone: () => void;
  setCursorOffset: (offset: number) => void;
  textInputColumns: number;
  handleSubmitCode: (value: string, url: string) => void;
  setOAuthStatus: (status: OAuthStatus) => void;
  setLoginWithClaudeAi: (value: boolean) => void;
  setPreferConsoleToken: (value: boolean) => void;
  consoleProfileLoginAllowed: boolean;
};

function OAuthStatusMessage({
  oauthStatus,
  mode,
  startingMessage,
  forcedMethodMessage,
  gatewayUnsupportedWarning,
  forceLoginGatewayUrl,
  gatewayScreenLocked,
  gatewayIdpConnection,
  keyMintFallbackReason,
  showPastePrompt,
  pastedCode,
  setPastedCode,
  pasteProblem,
  isFinishingSignIn,
  canEscGoBack,
  cursorOffset,
  setCursorOffset,
  textInputColumns,
  handleSubmitCode,
  setOAuthStatus,
  setLoginWithClaudeAi,
  setPreferConsoleToken,
  consoleProfileLoginAllowed,
  onDone,
}: OAuthStatusMessageProps): React.ReactNode {
  switch (oauthStatus.state) {
    case 'gateway_idp_setup':
      if (!gatewayIdpConnection) {
        return null;
      }
      return (
        <GatewayIdpConnectStep
          connection={gatewayIdpConnection}
          columns={textInputColumns}
          onDone={() => {
            logOTelAuthEvent({ action: 'login', success: true, authMethod: 'oauth' });
            onDone();
          }}
          onCancel={() => setOAuthStatus({ state: 'idle' })}
        />
      );
    case 'gateway_setup':
      // densable g2s — Cloud gateway OIDC device flow
      return (
        <GatewayConnect
          initialUrl={forceLoginGatewayUrl}
          screenLocked={gatewayScreenLocked}
          onDone={() => {
            logOTelAuthEvent({ action: 'login', success: true, authMethod: 'oauth' });
            setOAuthStatus({ state: 'gateway_done' });
          }}
          onCancel={() => setOAuthStatus({ state: 'idle' })}
        />
      );
    case 'gateway_done':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text color="success">Connected to Cloud gateway.</Text>
          <Text dimColor>
            Press <Text bold>Enter</Text> to continue.
          </Text>
        </Box>
      );
    case 'console_method':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>Anthropic Console account</Text>
          <Text>How do you want to sign in?</Text>
          <Select
            options={[
              {
                label: (
                  <Text>
                    Sign in with your Console account <Text dimColor>(recommended)</Text>
                  </Text>
                ),
                value: 'wif',
              },
              {
                label: (
                  <Text>
                    Create an API key <Text dimColor>(legacy)</Text> ·{' '}
                    <Text dimColor>adds a key to your Console workspace</Text>
                  </Text>
                ),
                value: 'api-key',
              },
              { label: 'Go back', value: 'back' },
            ]}
            onCancel={() => setOAuthStatus({ state: 'idle' })}
            onChange={value => {
              if (value === 'back') {
                setOAuthStatus({ state: 'idle' });
                return;
              }
              setLoginWithClaudeAi(false);
              if (value === 'wif') {
                logEvent('tengu_oauth_console_token_selected', {});
                setPreferConsoleToken(true);
              } else {
                logEvent('tengu_oauth_console_api_key_selected', {});
                setPreferConsoleToken(false);
              }
              setOAuthStatus({ state: 'ready_to_start' });
            }}
          />
        </Box>
      );
    case 'idle':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>
            {startingMessage
              ? startingMessage
              : `Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.`}
          </Text>
          {gatewayUnsupportedWarning ? <Text color="warning">{gatewayUnsupportedWarning}</Text> : null}

          <Text>Select login method:</Text>

          <Box>
            <Select
              options={[
                {
                  label: (
                    <Text>
                      Anthropic Compatible · <Text dimColor>Configure your own API endpoint</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'custom_platform',
                },
                {
                  label: (
                    <Text>
                      OpenAI Compatible · <Text dimColor>Ollama, DeepSeek, vLLM, One API, etc.</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'openai_chat_api',
                },
                {
                  label: (
                    <Text>
                      China LLM Providers · <Text dimColor>DeepSeek, Zhipu GLM, Qwen, MiMo</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'china_providers',
                },
                {
                  label: (
                    <Text>
                      ChatGPT account with subscription · <Text dimColor>Plus, Pro, Business, Edu, or Enterprise</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'chatgpt_subscription',
                },
                {
                  label: (
                    <Text>
                      Gemini API · <Text dimColor>Google Gemini native REST/SSE</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'gemini_api',
                },
                {
                  label: (
                    <Text>
                      Claude account with subscription · <Text dimColor>Pro, Max, Team, or Enterprise</Text>
                      {process.env.USER_TYPE === 'ant' && (
                        <Text>
                          {'\n'}
                          <Text color="warning">[ANT-ONLY]</Text>{' '}
                          <Text dimColor>
                            Please use this option unless you need to login to a special org for accessing sensitive
                            data (e.g. customer data, HIPI data) with the Console option
                          </Text>
                        </Text>
                      )}
                      {'\n'}
                    </Text>
                  ),
                  value: 'claudeai',
                },
                {
                  label: (
                    <Text>
                      Anthropic Console account · <Text dimColor>API usage billing</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'console',
                },
                {
                  label: (
                    <Text>
                      3rd-party platform · <Text dimColor>Amazon Bedrock, Microsoft Foundry, or Vertex AI</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: 'platform',
                },
              ]}
              onChange={value => {
                if (value === 'custom_platform') {
                  logEvent('tengu_custom_platform_selected', {});
                  setOAuthStatus({
                    state: 'custom_platform',
                    baseUrl: process.env.ANTHROPIC_BASE_URL ?? '',
                    apiKey: process.env.ANTHROPIC_AUTH_TOKEN ?? '',
                    haikuModel: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? '',
                    sonnetModel: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? '',
                    opusModel: process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? '',
                    activeField: 'base_url',
                  });
                } else if (value === 'openai_chat_api') {
                  logEvent('tengu_openai_chat_api_selected', {});
                  setOAuthStatus({
                    state: 'openai_chat_api',
                    baseUrl: process.env.OPENAI_BASE_URL ?? '',
                    apiKey: process.env.OPENAI_API_KEY ?? '',
                    haikuModel: process.env.OPENAI_DEFAULT_HAIKU_MODEL ?? '',
                    sonnetModel: process.env.OPENAI_DEFAULT_SONNET_MODEL ?? '',
                    opusModel: process.env.OPENAI_DEFAULT_OPUS_MODEL ?? '',
                    activeField: 'base_url',
                  });
                } else if (value === 'china_providers') {
                  logEvent('tengu_china_providers_selected', {});
                  setOAuthStatus({ state: 'china_provider_select', activeIndex: 0 });
                } else if (value === 'chatgpt_subscription') {
                  logEvent('tengu_chatgpt_subscription_selected', {});
                  setOAuthStatus({
                    state: 'chatgpt_subscription',
                    phase: 'requesting',
                  });
                } else if (value === 'gemini_api') {
                  logEvent('tengu_gemini_api_selected', {});
                  setOAuthStatus({
                    state: 'gemini_api',
                    baseUrl: process.env.GEMINI_BASE_URL ?? '',
                    apiKey: process.env.GEMINI_API_KEY ?? '',
                    haikuModel: process.env.GEMINI_DEFAULT_HAIKU_MODEL ?? '',
                    sonnetModel: process.env.GEMINI_DEFAULT_SONNET_MODEL ?? '',
                    opusModel: process.env.GEMINI_DEFAULT_OPUS_MODEL ?? '',
                    activeField: 'base_url',
                  });
                } else if (value === 'platform') {
                  logEvent('tengu_oauth_platform_selected', {});
                  setOAuthStatus({ state: 'platform_setup' });
                } else {
                  if (value === 'claudeai') {
                    logEvent('tengu_oauth_claudeai_selected', {});
                    setLoginWithClaudeAi(true);
                    setPreferConsoleToken(false);
                    setOAuthStatus({ state: 'ready_to_start' });
                  } else if (consoleProfileLoginAllowed) {
                    logEvent('tengu_oauth_console_selected', {});
                    setOAuthStatus({ state: 'console_method' });
                  } else {
                    logEvent('tengu_oauth_console_selected', {});
                    setLoginWithClaudeAi(false);
                    setPreferConsoleToken(false);
                    setOAuthStatus({ state: 'ready_to_start' });
                  }
                }
              }}
            />
          </Box>
        </Box>
      );

    case 'custom_platform':
      return <CustomPlatformStep oauthStatus={oauthStatus} setOAuthStatus={setOAuthStatus} onDone={onDone} />;

    case 'openai_chat_api':
      return <OpenAIChatApiStep oauthStatus={oauthStatus} setOAuthStatus={setOAuthStatus} onDone={onDone} />;

    case 'chatgpt_subscription':
      return <ChatGptSubscriptionStep oauthStatus={oauthStatus} setOAuthStatus={setOAuthStatus} onDone={onDone} />;

    case 'gemini_api':
      return <GeminiApiStep oauthStatus={oauthStatus} setOAuthStatus={setOAuthStatus} onDone={onDone} />;

    case 'china_provider_select': {
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>Select China LLM Provider</Text>
          <Text dimColor>Direct connection, no proxy needed. All providers are OpenAI-compatible.</Text>
          <Box>
            <Select
              options={CHINA_LLM_PROVIDERS.map(p => ({
                label: (
                  <Text>
                    {p.icon} {p.label} · <Text dimColor>{p.description}</Text>
                    {'\n'}
                  </Text>
                ),
                value: p.id,
              }))}
              onChange={value => {
                const provider = CHINA_LLM_PROVIDERS.find(p => p.id === value);
                if (!provider) return;
                logEvent('tengu_china_provider_selected', {});
                if (provider.codingPlan) {
                  setOAuthStatus({ state: 'china_mode_select', provider, activeIndex: 0 });
                } else {
                  setOAuthStatus({ state: 'china_model_select', provider, mode: 'api', activeIndex: 0 });
                }
              }}
              onCancel={() => setOAuthStatus({ state: 'idle' })}
            />
          </Box>
        </Box>
      );
    }

    case 'china_mode_select': {
      const { provider } = oauthStatus;
      const modeOptions = [
        { id: 'api' as const, label: 'Pay-as-you-go (API)', desc: 'Top up freely, pay per use' },
        { id: 'coding-plan' as const, label: 'Coding Plan', desc: 'Fixed monthly fee, high usage' },
      ];
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>
            {provider.icon} {provider.label} — Select Access Mode
          </Text>
          <Box>
            <Select
              options={modeOptions.map(m => ({
                label: (
                  <Text>
                    {m.label} · <Text dimColor>{m.desc}</Text>
                    {'\n'}
                  </Text>
                ),
                value: m.id,
              }))}
              onChange={value => {
                logEvent('tengu_china_mode_selected', {});
                setOAuthStatus({
                  state: 'china_model_select',
                  provider,
                  mode: value as 'api' | 'coding-plan',
                  activeIndex: 0,
                });
              }}
              onCancel={() => setOAuthStatus({ state: 'china_provider_select', activeIndex: 0 })}
            />
          </Box>
          <Text dimColor>
            No plan? Select "Pay-as-you-go"
            {provider.id === 'zhipu' ? ' · GLM-4.7-Flash is free forever' : ''}
          </Text>
        </Box>
      );
    }

    case 'china_model_select': {
      const { provider, mode: accessMode } = oauthStatus;
      const models = provider.models;
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>
            {provider.icon} {provider.label} — Select Model
          </Text>
          <Box>
            <Select
              options={[
                ...models.map(m => {
                  const priceLabel =
                    m.inputPricePerMTok === 0 && m.outputPricePerMTok === 0
                      ? 'Free'
                      : `¥${m.inputPricePerMTok}/¥${m.outputPricePerMTok}`;
                  const tagLabel = m.tags?.length ? ` [${m.tags.join(', ')}]` : '';
                  return {
                    label: (
                      <Text>
                        {m.label} ·{' '}
                        <Text dimColor>
                          {priceLabel} · {m.contextWindow}
                          {tagLabel}
                        </Text>
                        {'\n'}
                      </Text>
                    ),
                    value: m.id,
                  };
                }),
                {
                  label: (
                    <Text>
                      ✏️ Custom model
                      <Text dimColor> · enter model name manually</Text>
                      {'\n'}
                    </Text>
                  ),
                  value: '__custom__',
                },
              ]}
              onChange={value => {
                logEvent('tengu_china_model_selected', {});
                setOAuthStatus({ state: 'china_apikey', provider, mode: accessMode, modelId: value, apiKey: '' });
              }}
              onCancel={() =>
                setOAuthStatus(
                  provider.codingPlan
                    ? { state: 'china_mode_select', provider, activeIndex: 0 }
                    : { state: 'china_provider_select', activeIndex: 0 },
                )
              }
            />
          </Box>
        </Box>
      );
    }

    case 'china_apikey':
      return <ChinaApiKeyStep oauthStatus={oauthStatus} setOAuthStatus={setOAuthStatus} onDone={onDone} />;

    case 'platform_setup':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>Using 3rd-party platforms</Text>

          <Select
            options={[
              { label: 'Amazon Bedrock (AWS access keys)', value: 'bedrock_access_keys' },
              { label: 'Google Vertex AI', value: 'vertex_setup' },
              { label: 'Go back', value: 'back' },
            ]}
            onChange={value => {
              if (value === 'bedrock_access_keys') {
                setOAuthStatus({
                  state: 'bedrock_access_keys',
                  accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '',
                  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '',
                  sessionToken: process.env.AWS_SESSION_TOKEN ?? '',
                  activeField: 'access_key_id',
                });
              } else if (value === 'vertex_setup') {
                setOAuthStatus({ state: 'vertex_setup' });
              } else {
                setOAuthStatus({ state: 'idle' });
              }
            }}
            onCancel={() => setOAuthStatus({ state: 'idle' })}
          />

          <Box flexDirection="column">
            <Text dimColor>
              Documentation: Bedrock ({' '}
              <Link url="https://code.claude.com/docs/en/amazon-bedrock">
                https://code.claude.com/docs/en/amazon-bedrock
              </Link>{' '}
              ) · Foundry ({' '}
              <Link url="https://code.claude.com/docs/en/microsoft-foundry">
                https://code.claude.com/docs/en/microsoft-foundry
              </Link>{' '}
              ) · Vertex AI ({' '}
              <Link url="https://code.claude.com/docs/en/google-vertex-ai">
                https://code.claude.com/docs/en/google-vertex-ai
              </Link>{' '}
              )
            </Text>
          </Box>
        </Box>
      );

    case 'bedrock_access_keys':
      return (
        <BedrockAccessKeysStep
          oauthStatus={oauthStatus}
          textInputColumns={textInputColumns}
          setOAuthStatus={setOAuthStatus}
          onDone={onDone}
        />
      );

    case 'vertex_setup':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text bold>Set up Google Vertex AI</Text>
          <Text>
            Set <Text bold>CLAUDE_CODE_USE_VERTEX=1</Text> and configure Google Cloud credentials, then restart Claude
            Code.
          </Text>
          <Text dimColor>
            Docs:{' '}
            <Link url="https://code.claude.com/docs/en/google-vertex-ai">
              https://code.claude.com/docs/en/google-vertex-ai
            </Link>
          </Text>
          <Text dimColor>
            Press <Text bold>Esc</Text> to go back.
          </Text>
        </Box>
      );

    case 'waiting_for_login':
      return (
        <Box flexDirection="column" gap={1}>
          {forcedMethodMessage && (
            <Box>
              <Text dimColor>{forcedMethodMessage}</Text>
            </Box>
          )}

          {keyMintFallbackReason && (
            <Box>
              <Text dimColor>
                {`${RECOMMENDED_SIGNIN_UNAVAILABLE} (${keyMintFallbackReason.cause}), so this sign-in will create an API key.`}
              </Text>
            </Box>
          )}

          {isFinishingSignIn ? (
            <Box>
              <Spinner />
              <Text>Finishing sign-in…</Text>
            </Box>
          ) : (
            <>
              {!showPastePrompt && (
                <Box>
                  <Spinner />
                  <Text>Opening browser to sign in…</Text>
                </Box>
              )}

              {showPastePrompt && (
                <Box flexDirection="column">
                  <Box borderStyle="round" borderDimColor paddingX={1}>
                    <Text>{PASTE_HERE_MSG}</Text>
                    <TextInput
                      value={pastedCode}
                      onChange={setPastedCode}
                      onSubmit={(value: string) => handleSubmitCode(value, oauthStatus.url)}
                      cursorOffset={cursorOffset}
                      onChangeCursorOffset={setCursorOffset}
                      columns={Math.max(10, textInputColumns - 4)}
                      mask="*"
                    />
                  </Box>
                  {pasteProblem ? (
                    <Box marginTop={1}>
                      <Text color="error">
                        <StatusIcon status="error" withSpace />
                        {pasteProblem}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              )}

              {canEscGoBack ? <Text dimColor>{pastedCode.length > 0 ? 'Esc to clear' : 'Esc to go back'}</Text> : null}
            </>
          )}
        </Box>
      );

    case 'creating_api_key':
      return (
        <Box flexDirection="column" gap={1}>
          <Box>
            <Spinner />
            <Text>Creating API key for Claude Code…</Text>
          </Box>
        </Box>
      );

    case 'about_to_retry':
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="permission">Retrying…</Text>
        </Box>
      );

    case 'success':
      return (
        <Box flexDirection="column">
          {mode === 'setup-token' && oauthStatus.token ? null : (
            <>
              {getOauthAccountInfo()?.emailAddress ? (
                <Text dimColor>
                  Logged in as <Text>{getOauthAccountInfo()?.emailAddress}</Text>
                </Text>
              ) : null}
              <Text color="success">
                Login successful. Press <Text bold>Enter</Text> to continue…
              </Text>
            </>
          )}
        </Box>
      );

    case 'error':
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="error">
            {oauthStatus.verbatim ? oauthStatus.message : `OAuth error: ${oauthStatus.message}`}
          </Text>
          {keyMintFallbackReason && (
            <Text dimColor>
              {RECOMMENDED_SIGNIN_UNAVAILABLE}: {keyMintFallbackReason.message}
            </Text>
          )}

          {oauthStatus.toRetry && (
            <Box marginTop={1}>
              <Text color="permission">
                Press <Text bold>Enter</Text> to retry.
              </Text>
            </Box>
          )}
        </Box>
      );

    default:
      return null;
  }
}

type BedrockAccessKeysStatus = Extract<OAuthStatus, { state: 'bedrock_access_keys' }>;

/**
 * Official 2.1.328 (#619): interactive AWS access key step for Amazon Bedrock
 * with editable per-field cursorOffset state and credential persistence on submit.
 */
function BedrockAccessKeysStep({
  oauthStatus,
  textInputColumns,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: BedrockAccessKeysStatus;
  textInputColumns: number;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const [cursorOffsets, setCursorOffsets] = useState<{
    access_key_id: number;
    secret_access_key: number;
    session_token: number;
  }>({
    access_key_id: oauthStatus.accessKeyId.length,
    secret_access_key: oauthStatus.secretAccessKey.length,
    session_token: oauthStatus.sessionToken.length,
  });

  const BEDROCK_FIELDS: ReadonlyArray<BedrockAccessKeysStatus['activeField']> = [
    'access_key_id',
    'secret_access_key',
    'session_token',
  ];

  const moveField = useCallback(
    (delta: 1 | -1) => {
      const idx = BEDROCK_FIELDS.indexOf(oauthStatus.activeField);
      const nextField = BEDROCK_FIELDS[(idx + delta + BEDROCK_FIELDS.length) % BEDROCK_FIELDS.length]!;
      const nextValue =
        nextField === 'access_key_id'
          ? oauthStatus.accessKeyId
          : nextField === 'secret_access_key'
            ? oauthStatus.secretAccessKey
            : oauthStatus.sessionToken;
      setOAuthStatus({ ...oauthStatus, activeField: nextField });
      setCursorOffsets(prev => ({
        ...prev,
        [nextField]: nextValue.length,
      }));
    },
    [oauthStatus, setOAuthStatus],
  );

  useInput((_input, key) => {
    if ((key.tab && key.shift) || key.upArrow) {
      moveField(-1);
    } else if (key.tab || key.downArrow) {
      moveField(1);
    }
  });

  const handleApplyCredentials = useCallback(
    (submittedSessionToken?: string) => {
      const effectiveSessionToken = submittedSessionToken ?? oauthStatus.sessionToken;
      const nextStatus: BedrockAccessKeysStatus = {
        ...oauthStatus,
        sessionToken: effectiveSessionToken,
      };
      const accessKeyId = nextStatus.accessKeyId.trim();
      const secretAccessKey = nextStatus.secretAccessKey.trim();
      const sessionToken = nextStatus.sessionToken.trim();
      if (!accessKeyId || !secretAccessKey) {
        setOAuthStatus({
          state: 'error',
          message: 'Both AWS Access key ID and Secret access key are required for Amazon Bedrock.',
          toRetry: {
            ...nextStatus,
            activeField: !accessKeyId ? 'access_key_id' : 'secret_access_key',
          },
        });
        return;
      }
      const env: Record<string, string> = {
        CLAUDE_CODE_USE_BEDROCK: '1',
        AWS_ACCESS_KEY_ID: accessKeyId,
        AWS_SECRET_ACCESS_KEY: secretAccessKey,
        ...(sessionToken ? { AWS_SESSION_TOKEN: sessionToken } : {}),
      };
      const { error } = updateSettingsForSource('userSettings', {
        env,
      } as unknown as Parameters<typeof updateSettingsForSource>[1]);
      if (error) {
        setOAuthStatus({
          state: 'error',
          message: 'Failed to save AWS Bedrock credentials. Please try again.',
          toRetry: nextStatus,
        });
        return;
      }
      for (const [k, v] of Object.entries(env)) {
        process.env[k] = v;
      }
      setOAuthStatus({ state: 'success' });
      void onDone();
    },
    [oauthStatus, setOAuthStatus, onDone],
  );

  const cols = Math.max(20, textInputColumns);

  return (
    <Box flexDirection="column" gap={1} marginTop={1}>
      <Text bold>Set up Amazon Bedrock · AWS access keys</Text>
      <Text dimColor>
        Enter your AWS credentials or press <Text bold>Esc</Text> to go back.
      </Text>
      <Box flexDirection="column">
        <Text>Access key ID</Text>
        <TextInput
          value={oauthStatus.accessKeyId}
          onChange={value => {
            setOAuthStatus({ ...oauthStatus, accessKeyId: value });
            setCursorOffsets(prev => ({
              ...prev,
              access_key_id: Math.min(prev.access_key_id, value.length),
            }));
          }}
          onSubmit={submittedValue => {
            const nextAccessKeyId = submittedValue ?? oauthStatus.accessKeyId;
            setOAuthStatus({
              ...oauthStatus,
              accessKeyId: nextAccessKeyId,
              activeField: 'secret_access_key',
            });
            setCursorOffsets(prev => ({
              ...prev,
              access_key_id: Math.min(prev.access_key_id, nextAccessKeyId.length),
              secret_access_key: oauthStatus.secretAccessKey.length,
            }));
          }}
          placeholder="AKIA…"
          columns={cols}
          cursorOffset={Math.min(cursorOffsets.access_key_id, oauthStatus.accessKeyId.length)}
          onChangeCursorOffset={offset => setCursorOffsets(prev => ({ ...prev, access_key_id: offset }))}
          showCursor={oauthStatus.activeField === 'access_key_id'}
          focus={oauthStatus.activeField === 'access_key_id'}
        />
      </Box>
      <Box flexDirection="column">
        <Text>Secret access key</Text>
        <TextInput
          value={oauthStatus.secretAccessKey}
          onChange={value => {
            setOAuthStatus({ ...oauthStatus, secretAccessKey: value });
            setCursorOffsets(prev => ({
              ...prev,
              secret_access_key: Math.min(prev.secret_access_key, value.length),
            }));
          }}
          onSubmit={submittedValue => {
            const nextSecretAccessKey = submittedValue ?? oauthStatus.secretAccessKey;
            setOAuthStatus({
              ...oauthStatus,
              secretAccessKey: nextSecretAccessKey,
              activeField: 'session_token',
            });
            setCursorOffsets(prev => ({
              ...prev,
              secret_access_key: Math.min(prev.secret_access_key, nextSecretAccessKey.length),
              session_token: oauthStatus.sessionToken.length,
            }));
          }}
          mask="*"
          columns={cols}
          cursorOffset={Math.min(cursorOffsets.secret_access_key, oauthStatus.secretAccessKey.length)}
          onChangeCursorOffset={offset => setCursorOffsets(prev => ({ ...prev, secret_access_key: offset }))}
          showCursor={oauthStatus.activeField === 'secret_access_key'}
          focus={oauthStatus.activeField === 'secret_access_key'}
        />
      </Box>
      <Box flexDirection="column">
        <Text>Session token (optional)</Text>
        <TextInput
          value={oauthStatus.sessionToken}
          onChange={value => {
            setOAuthStatus({ ...oauthStatus, sessionToken: value });
            setCursorOffsets(prev => ({
              ...prev,
              session_token: Math.min(prev.session_token, value.length),
            }));
          }}
          onSubmit={submittedValue => handleApplyCredentials(submittedValue)}
          mask="*"
          columns={cols}
          cursorOffset={Math.min(cursorOffsets.session_token, oauthStatus.sessionToken.length)}
          onChangeCursorOffset={offset => setCursorOffsets(prev => ({ ...prev, session_token: offset }))}
          showCursor={oauthStatus.activeField === 'session_token'}
          focus={oauthStatus.activeField === 'session_token'}
        />
      </Box>
    </Box>
  );
}

type CustomPlatformStatus = Extract<OAuthStatus, { state: 'custom_platform' }>;
type CustomPlatformField = CustomPlatformStatus['activeField'];
const CUSTOM_PLATFORM_FIELDS: readonly CustomPlatformField[] = [
  'base_url',
  'api_key',
  'haiku_model',
  'sonnet_model',
  'opus_model',
];

function CustomPlatformStep({
  oauthStatus,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: CustomPlatformStatus;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const { activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel } = oauthStatus;
  const displayValues: Record<CustomPlatformField, string> = {
    base_url: baseUrl,
    api_key: apiKey,
    haiku_model: haikuModel,
    sonnet_model: sonnetModel,
    opus_model: opusModel,
  };

  const [inputValue, setInputValue] = useState(() => displayValues[activeField]);
  const [inputCursorOffset, setInputCursorOffset] = useState(() => displayValues[activeField].length);

  const buildState = useCallback(
    (field: CustomPlatformField, value: string, newActive?: CustomPlatformField): CustomPlatformStatus => {
      const s: CustomPlatformStatus = {
        state: 'custom_platform',
        activeField: newActive ?? activeField,
        baseUrl,
        apiKey,
        haikuModel,
        sonnetModel,
        opusModel,
      };
      switch (field) {
        case 'base_url':
          return { ...s, baseUrl: value };
        case 'api_key':
          return { ...s, apiKey: value };
        case 'haiku_model':
          return { ...s, haikuModel: value };
        case 'sonnet_model':
          return { ...s, sonnetModel: value };
        case 'opus_model':
          return { ...s, opusModel: value };
      }
    },
    [activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel],
  );

  const doSave = useCallback(() => {
    const finalVals = { ...displayValues, [activeField]: inputValue };
    const env: Record<string, string> = {};

    // Validate base_url if provided
    if (finalVals.base_url) {
      try {
        new URL(finalVals.base_url);
      } catch {
        setOAuthStatus({
          state: 'error',
          message: 'Invalid base URL: please enter a full URL including protocol (e.g., https://api.example.com)',
          toRetry: {
            state: 'custom_platform',
            baseUrl: '',
            apiKey: '',
            haikuModel: '',
            sonnetModel: '',
            opusModel: '',
            activeField: 'base_url',
          },
        });
        return;
      }
      env.ANTHROPIC_BASE_URL = finalVals.base_url;
    }

    if (finalVals.api_key) env.ANTHROPIC_AUTH_TOKEN = finalVals.api_key;
    if (finalVals.haiku_model) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = finalVals.haiku_model;
    if (finalVals.sonnet_model) env.ANTHROPIC_DEFAULT_SONNET_MODEL = finalVals.sonnet_model;
    if (finalVals.opus_model) env.ANTHROPIC_DEFAULT_OPUS_MODEL = finalVals.opus_model;
    const { error } = updateSettingsForSource('userSettings', {
      modelType: 'anthropic',
      env,
    } as unknown as Parameters<typeof updateSettingsForSource>[1]);
    if (error) {
      setOAuthStatus({
        state: 'error',
        message: 'Failed to save settings. Please try again.',
        toRetry: {
          state: 'custom_platform',
          baseUrl: finalVals.base_url ?? '',
          apiKey: finalVals.api_key ?? '',
          haikuModel: finalVals.haiku_model ?? '',
          sonnetModel: finalVals.sonnet_model ?? '',
          opusModel: finalVals.opus_model ?? '',
          activeField: 'base_url',
        },
      });
    } else {
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      setOAuthStatus({ state: 'success' });
      void onDone();
    }
  }, [activeField, inputValue, displayValues, setOAuthStatus, onDone]);

  const handleEnter = useCallback(() => {
    const idx = CUSTOM_PLATFORM_FIELDS.indexOf(activeField);
    if (idx === CUSTOM_PLATFORM_FIELDS.length - 1) {
      setOAuthStatus(buildState(activeField, inputValue));
      doSave();
    } else {
      const next = CUSTOM_PLATFORM_FIELDS[idx + 1]!;
      setOAuthStatus(buildState(activeField, inputValue, next));
      setInputValue(displayValues[next] ?? '');
      setInputCursorOffset((displayValues[next] ?? '').length);
    }
  }, [activeField, inputValue, buildState, doSave, displayValues, setOAuthStatus]);

  useKeybinding(
    'tabs:next',
    () => {
      const idx = CUSTOM_PLATFORM_FIELDS.indexOf(activeField);
      if (idx < CUSTOM_PLATFORM_FIELDS.length - 1) {
        const next = CUSTOM_PLATFORM_FIELDS[idx + 1]!;
        setOAuthStatus(buildState(activeField, inputValue, next));
        setInputValue(displayValues[next] ?? '');
        setInputCursorOffset((displayValues[next] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'tabs:previous',
    () => {
      const idx = CUSTOM_PLATFORM_FIELDS.indexOf(activeField);
      if (idx > 0) {
        const prev = CUSTOM_PLATFORM_FIELDS[idx - 1]!;
        setOAuthStatus(buildState(activeField, inputValue, prev));
        setInputValue(displayValues[prev] ?? '');
        setInputCursorOffset((displayValues[prev] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'confirm:no',
    () => {
      setOAuthStatus({ state: 'idle' });
    },
    { context: 'Confirmation' },
  );

  const columns = useTerminalSize().columns - 20;

  const renderRow = (field: CustomPlatformField, label: string, opts?: { mask?: boolean; placeholder?: string }) => {
    const active = activeField === field;
    const val = displayValues[field];
    return (
      <Box>
        <Text backgroundColor={active ? 'suggestion' : undefined} color={active ? 'inverseText' : undefined}>
          {` ${label} `}
        </Text>
        <Text> </Text>
        {active ? (
          <TextInput
            value={inputValue}
            onChange={setInputValue}
            onSubmit={handleEnter}
            cursorOffset={inputCursorOffset}
            onChangeCursorOffset={setInputCursorOffset}
            columns={columns}
            mask={opts?.mask ? '*' : undefined}
            focus={true}
          />
        ) : val ? (
          <Text color="success">
            {opts?.mask ? val.slice(0, 8) + '\u00b7'.repeat(Math.max(0, val.length - 8)) : val}
          </Text>
        ) : null}
      </Box>
    );
  };

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Anthropic Compatible Setup</Text>
      <Box flexDirection="column" gap={1}>
        {renderRow('base_url', 'Base URL ')}
        {renderRow('api_key', 'API Key  ', { mask: true })}
        {renderRow('haiku_model', 'Haiku    ')}
        {renderRow('sonnet_model', 'Sonnet   ')}
        {renderRow('opus_model', 'Opus     ')}
      </Box>
      <Text dimColor>↑↓/Tab to switch · Enter on last field to save · Esc to go back</Text>
    </Box>
  );
}

type OpenAIChatApiStatus = Extract<OAuthStatus, { state: 'openai_chat_api' }>;
type OpenAIField = OpenAIChatApiStatus['activeField'];
const OPENAI_FIELDS: readonly OpenAIField[] = ['base_url', 'api_key', 'haiku_model', 'sonnet_model', 'opus_model'];

function OpenAIChatApiStep({
  oauthStatus,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: OpenAIChatApiStatus;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const { activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel } = oauthStatus;
  const openaiDisplayValues: Record<OpenAIField, string> = {
    base_url: baseUrl,
    api_key: apiKey,
    haiku_model: haikuModel,
    sonnet_model: sonnetModel,
    opus_model: opusModel,
  };

  const [openaiInputValue, setOpenaiInputValue] = useState(() => openaiDisplayValues[activeField]);
  const [openaiInputCursorOffset, setOpenaiInputCursorOffset] = useState(() => openaiDisplayValues[activeField].length);

  const buildOpenAIState = useCallback(
    (field: OpenAIField, value: string, newActive?: OpenAIField): OpenAIChatApiStatus => {
      const s: OpenAIChatApiStatus = {
        state: 'openai_chat_api',
        activeField: newActive ?? activeField,
        baseUrl,
        apiKey,
        haikuModel,
        sonnetModel,
        opusModel,
      };
      switch (field) {
        case 'base_url':
          return { ...s, baseUrl: value };
        case 'api_key':
          return { ...s, apiKey: value };
        case 'haiku_model':
          return { ...s, haikuModel: value };
        case 'sonnet_model':
          return { ...s, sonnetModel: value };
        case 'opus_model':
          return { ...s, opusModel: value };
      }
    },
    [activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel],
  );

  const doOpenAISave = useCallback(() => {
    const finalVals = { ...openaiDisplayValues, [activeField]: openaiInputValue };
    const env: Record<string, string | undefined> = {
      OPENAI_AUTH_MODE: undefined,
    };

    // Validate base_url if provided
    if (finalVals.base_url) {
      try {
        new URL(finalVals.base_url);
      } catch {
        setOAuthStatus({
          state: 'error',
          message: 'Invalid base URL: please enter a full URL including protocol (e.g., https://api.example.com)',
          toRetry: {
            state: 'openai_chat_api',
            baseUrl: '',
            apiKey: '',
            haikuModel: '',
            sonnetModel: '',
            opusModel: '',
            activeField: 'base_url',
          },
        });
        return;
      }
      env.OPENAI_BASE_URL = finalVals.base_url;
    }

    if (finalVals.api_key) env.OPENAI_API_KEY = finalVals.api_key;
    if (finalVals.haiku_model) env.OPENAI_DEFAULT_HAIKU_MODEL = finalVals.haiku_model;
    if (finalVals.sonnet_model) env.OPENAI_DEFAULT_SONNET_MODEL = finalVals.sonnet_model;
    if (finalVals.opus_model) env.OPENAI_DEFAULT_OPUS_MODEL = finalVals.opus_model;
    const settingsUpdate: Parameters<typeof updateSettingsForSource>[1] = {
      modelType: 'openai',
      env: env as unknown as Record<string, string>,
    };
    const { error } = updateSettingsForSource('userSettings', settingsUpdate);
    if (error) {
      setOAuthStatus({
        state: 'error',
        message: 'Failed to save settings. Please try again.',
        toRetry: {
          state: 'openai_chat_api',
          baseUrl: finalVals.base_url ?? '',
          apiKey: finalVals.api_key ?? '',
          haikuModel: finalVals.haiku_model ?? '',
          sonnetModel: finalVals.sonnet_model ?? '',
          opusModel: finalVals.opus_model ?? '',
          activeField: 'base_url',
        },
      });
    } else {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      // Drop any cached OpenAI client so the next request rebuilds it
      // with the new env vars. Also clear ChatGPT auth file so a prior
      // ChatGPT Subscription login can't leak into the OpenAI Compatible path.
      clearOpenAIClientCache();
      void removeChatGPTAuth().catch(() => {});
      setOAuthStatus({ state: 'success' });
      void onDone();
    }
  }, [activeField, openaiInputValue, openaiDisplayValues, setOAuthStatus, onDone]);

  const handleOpenAIEnter = useCallback(() => {
    const idx = OPENAI_FIELDS.indexOf(activeField);
    if (idx === OPENAI_FIELDS.length - 1) {
      setOAuthStatus(buildOpenAIState(activeField, openaiInputValue));
      doOpenAISave();
    } else {
      const next = OPENAI_FIELDS[idx + 1]!;
      setOAuthStatus(buildOpenAIState(activeField, openaiInputValue, next));
      setOpenaiInputValue(openaiDisplayValues[next] ?? '');
      setOpenaiInputCursorOffset((openaiDisplayValues[next] ?? '').length);
    }
  }, [activeField, openaiInputValue, buildOpenAIState, doOpenAISave, openaiDisplayValues, setOAuthStatus]);

  useKeybinding(
    'tabs:next',
    () => {
      const idx = OPENAI_FIELDS.indexOf(activeField);
      if (idx < OPENAI_FIELDS.length - 1) {
        const next = OPENAI_FIELDS[idx + 1]!;
        setOAuthStatus(buildOpenAIState(activeField, openaiInputValue, next));
        setOpenaiInputValue(openaiDisplayValues[next] ?? '');
        setOpenaiInputCursorOffset((openaiDisplayValues[next] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'tabs:previous',
    () => {
      const idx = OPENAI_FIELDS.indexOf(activeField);
      if (idx > 0) {
        const prev = OPENAI_FIELDS[idx - 1]!;
        setOAuthStatus(buildOpenAIState(activeField, openaiInputValue, prev));
        setOpenaiInputValue(openaiDisplayValues[prev] ?? '');
        setOpenaiInputCursorOffset((openaiDisplayValues[prev] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'confirm:no',
    () => {
      setOAuthStatus({ state: 'idle' });
    },
    { context: 'Confirmation' },
  );

  const openaiColumns = useTerminalSize().columns - 20;

  const renderOpenAIRow = (field: OpenAIField, label: string, opts?: { mask?: boolean }) => {
    const active = activeField === field;
    const val = openaiDisplayValues[field];
    return (
      <Box>
        <Text backgroundColor={active ? 'suggestion' : undefined} color={active ? 'inverseText' : undefined}>
          {` ${label} `}
        </Text>
        <Text> </Text>
        {active ? (
          <TextInput
            value={openaiInputValue}
            onChange={setOpenaiInputValue}
            onSubmit={handleOpenAIEnter}
            cursorOffset={openaiInputCursorOffset}
            onChangeCursorOffset={setOpenaiInputCursorOffset}
            columns={openaiColumns}
            mask={opts?.mask ? '*' : undefined}
            focus={true}
          />
        ) : val ? (
          <Text color="success">
            {opts?.mask ? val.slice(0, 8) + '\u00b7'.repeat(Math.max(0, val.length - 8)) : val}
          </Text>
        ) : null}
      </Box>
    );
  };

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>OpenAI Compatible API Setup</Text>
      <Text dimColor>Configure an OpenAI Chat Completions compatible endpoint (e.g. Ollama, DeepSeek, vLLM).</Text>
      <Box flexDirection="column" gap={1}>
        {renderOpenAIRow('base_url', 'Base URL ')}
        {renderOpenAIRow('api_key', 'API Key  ', { mask: true })}
        {renderOpenAIRow('haiku_model', 'Haiku    ')}
        {renderOpenAIRow('sonnet_model', 'Sonnet   ')}
        {renderOpenAIRow('opus_model', 'Opus     ')}
      </Box>
      <Text dimColor>↑↓/Tab to switch · Enter on last field to save · Esc to go back</Text>
    </Box>
  );
}

type ChatGptSubscriptionStatus = Extract<OAuthStatus, { state: 'chatgpt_subscription' }>;

function ChatGptSubscriptionStep({
  oauthStatus,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: ChatGptSubscriptionStatus;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const startedRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    const controller = new AbortController();
    async function runLogin() {
      try {
        const deviceCode = await requestChatGPTDeviceCode();
        if (cancelled) return;
        setOAuthStatus({
          state: 'chatgpt_subscription',
          phase: 'waiting',
          deviceCode,
        });
        void openBrowser(deviceCode.verificationUrl);
        await completeChatGPTDeviceLogin(deviceCode, controller.signal);
        if (cancelled) return;
        const env: Record<string, string> = {
          OPENAI_AUTH_MODE: 'chatgpt',
        };
        const settingsUpdate: Parameters<typeof updateSettingsForSource>[1] = {
          modelType: 'openai',
          env,
        };
        const { error } = updateSettingsForSource('userSettings', settingsUpdate);
        if (error) {
          throw new Error('Failed to save settings. Please try again.');
        }
        for (const [k, v] of Object.entries(env)) process.env[k] = v;
        // Drop any cached OpenAI client built from prior OpenAI Compatible
        // env vars; the ChatGPT Subscription path bypasses the SDK client
        // entirely (uses createChatGPTResponsesStream) but a stale cached
        // client would still be picked up by sideQuery.
        clearOpenAIClientCache();
        setOAuthStatus({ state: 'success' });
        void onDoneRef.current();
      } catch (err) {
        if (cancelled) return;
        setOAuthStatus({
          state: 'error',
          message: (err as Error).message,
          toRetry: {
            state: 'chatgpt_subscription',
            phase: 'requesting',
          },
        });
      }
    }
    void runLogin();
    return () => {
      cancelled = true;
      startedRef.current = false;
      controller.abort();
    };
  }, [setOAuthStatus]);

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>ChatGPT Account Setup</Text>
      {oauthStatus.phase === 'requesting' && (
        <Box>
          <Spinner />
          <Text>Requesting sign-in code…</Text>
        </Box>
      )}
      {oauthStatus.phase === 'waiting' && oauthStatus.deviceCode && (
        <Box flexDirection="column" gap={1}>
          <Text>Open this link and sign in with your ChatGPT account:</Text>
          <Link url={oauthStatus.deviceCode.verificationUrl}>
            <Text dimColor>{oauthStatus.deviceCode.verificationUrl}</Text>
          </Link>
          <Text>
            Enter code: <Text bold>{oauthStatus.deviceCode.userCode}</Text>
          </Text>
          <Box>
            <Spinner />
            <Text>Waiting for ChatGPT authorization…</Text>
          </Box>
        </Box>
      )}
      <Text dimColor>Esc to go back. Device codes expire after 15 minutes.</Text>
    </Box>
  );
}

type GeminiApiStatus = Extract<OAuthStatus, { state: 'gemini_api' }>;
type GeminiField = GeminiApiStatus['activeField'];
const GEMINI_FIELDS: readonly GeminiField[] = ['base_url', 'api_key', 'haiku_model', 'sonnet_model', 'opus_model'];

function GeminiApiStep({
  oauthStatus,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: GeminiApiStatus;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const { activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel } = oauthStatus;
  const geminiDisplayValues: Record<GeminiField, string> = {
    base_url: baseUrl,
    api_key: apiKey,
    haiku_model: haikuModel,
    sonnet_model: sonnetModel,
    opus_model: opusModel,
  };

  const [geminiInputValue, setGeminiInputValue] = useState(() => geminiDisplayValues[activeField]);
  const [geminiInputCursorOffset, setGeminiInputCursorOffset] = useState(() => geminiDisplayValues[activeField].length);

  const buildGeminiState = useCallback(
    (field: GeminiField, value: string, newActive?: GeminiField): GeminiApiStatus => {
      const s: GeminiApiStatus = {
        state: 'gemini_api',
        activeField: newActive ?? activeField,
        baseUrl,
        apiKey,
        haikuModel,
        sonnetModel,
        opusModel,
      };
      switch (field) {
        case 'base_url':
          return { ...s, baseUrl: value };
        case 'api_key':
          return { ...s, apiKey: value };
        case 'haiku_model':
          return { ...s, haikuModel: value };
        case 'sonnet_model':
          return { ...s, sonnetModel: value };
        case 'opus_model':
          return { ...s, opusModel: value };
      }
    },
    [activeField, baseUrl, apiKey, haikuModel, sonnetModel, opusModel],
  );

  const doGeminiSave = useCallback(() => {
    const finalVals = { ...geminiDisplayValues, [activeField]: geminiInputValue };
    if (!finalVals.haiku_model || !finalVals.sonnet_model || !finalVals.opus_model) {
      setOAuthStatus({
        state: 'error',
        message: 'Gemini setup requires Haiku, Sonnet, and Opus model names.',
        toRetry: {
          state: 'gemini_api',
          baseUrl: finalVals.base_url,
          apiKey: finalVals.api_key,
          haikuModel: finalVals.haiku_model,
          sonnetModel: finalVals.sonnet_model,
          opusModel: finalVals.opus_model,
          activeField,
        },
      });
      return;
    }

    const env: Record<string, string> = {};
    if (finalVals.base_url) env.GEMINI_BASE_URL = finalVals.base_url;
    if (finalVals.api_key) env.GEMINI_API_KEY = finalVals.api_key;
    if (finalVals.haiku_model) env.GEMINI_DEFAULT_HAIKU_MODEL = finalVals.haiku_model;
    if (finalVals.sonnet_model) env.GEMINI_DEFAULT_SONNET_MODEL = finalVals.sonnet_model;
    if (finalVals.opus_model) env.GEMINI_DEFAULT_OPUS_MODEL = finalVals.opus_model;
    const { error } = updateSettingsForSource('userSettings', {
      modelType: 'gemini',
      env,
    } as unknown as Parameters<typeof updateSettingsForSource>[1]);
    if (error) {
      setOAuthStatus({
        state: 'error',
        message: `Failed to save: ${error.message}`,
        toRetry: {
          state: 'gemini_api',
          baseUrl: '',
          apiKey: '',
          haikuModel: '',
          sonnetModel: '',
          opusModel: '',
          activeField: 'base_url',
        },
      });
    } else {
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      setOAuthStatus({ state: 'success' });
      void onDone();
    }
  }, [activeField, geminiInputValue, geminiDisplayValues, onDone, setOAuthStatus]);

  const handleGeminiEnter = useCallback(() => {
    const idx = GEMINI_FIELDS.indexOf(activeField);
    if (idx === GEMINI_FIELDS.length - 1) {
      setOAuthStatus(buildGeminiState(activeField, geminiInputValue));
      doGeminiSave();
    } else {
      const next = GEMINI_FIELDS[idx + 1]!;
      setOAuthStatus(buildGeminiState(activeField, geminiInputValue, next));
      setGeminiInputValue(geminiDisplayValues[next] ?? '');
      setGeminiInputCursorOffset((geminiDisplayValues[next] ?? '').length);
    }
  }, [activeField, buildGeminiState, doGeminiSave, geminiDisplayValues, geminiInputValue, setOAuthStatus]);

  useKeybinding(
    'tabs:next',
    () => {
      const idx = GEMINI_FIELDS.indexOf(activeField);
      if (idx < GEMINI_FIELDS.length - 1) {
        const next = GEMINI_FIELDS[idx + 1]!;
        setOAuthStatus(buildGeminiState(activeField, geminiInputValue, next));
        setGeminiInputValue(geminiDisplayValues[next] ?? '');
        setGeminiInputCursorOffset((geminiDisplayValues[next] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'tabs:previous',
    () => {
      const idx = GEMINI_FIELDS.indexOf(activeField);
      if (idx > 0) {
        const prev = GEMINI_FIELDS[idx - 1]!;
        setOAuthStatus(buildGeminiState(activeField, geminiInputValue, prev));
        setGeminiInputValue(geminiDisplayValues[prev] ?? '');
        setGeminiInputCursorOffset((geminiDisplayValues[prev] ?? '').length);
      }
    },
    { context: 'FormField' },
  );
  useKeybinding(
    'confirm:no',
    () => {
      setOAuthStatus({ state: 'idle' });
    },
    { context: 'Confirmation' },
  );

  const geminiColumns = useTerminalSize().columns - 20;

  const renderGeminiRow = (field: GeminiField, label: string, opts?: { mask?: boolean }) => {
    const active = activeField === field;
    const val = geminiDisplayValues[field];
    return (
      <Box>
        <Text backgroundColor={active ? 'suggestion' : undefined} color={active ? 'inverseText' : undefined}>
          {` ${label} `}
        </Text>
        <Text> </Text>
        {active ? (
          <TextInput
            value={geminiInputValue}
            onChange={setGeminiInputValue}
            onSubmit={handleGeminiEnter}
            cursorOffset={geminiInputCursorOffset}
            onChangeCursorOffset={setGeminiInputCursorOffset}
            columns={geminiColumns}
            mask={opts?.mask ? '*' : undefined}
            focus={true}
          />
        ) : val ? (
          <Text color="success">
            {opts?.mask ? val.slice(0, 8) + '\u00b7'.repeat(Math.max(0, val.length - 8)) : val}
          </Text>
        ) : null}
      </Box>
    );
  };

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold>Gemini API Setup</Text>
      <Text dimColor>
        Configure a Gemini Generate Content compatible endpoint. Base URL is optional and defaults to Google&apos;s
        v1beta API.
      </Text>
      <Box flexDirection="column" gap={1}>
        {renderGeminiRow('base_url', 'Base URL ')}
        {renderGeminiRow('api_key', 'API Key  ', { mask: true })}
        {renderGeminiRow('haiku_model', 'Haiku    ')}
        {renderGeminiRow('sonnet_model', 'Sonnet   ')}
        {renderGeminiRow('opus_model', 'Opus     ')}
      </Box>
      <Text dimColor>↑↓/Tab to switch · Enter on last field to save · Esc to go back</Text>
    </Box>
  );
}

type ChinaApiKeyStatus = Extract<OAuthStatus, { state: 'china_apikey' }>;

function ChinaApiKeyStep({
  oauthStatus,
  setOAuthStatus,
  onDone,
}: {
  oauthStatus: ChinaApiKeyStatus;
  setOAuthStatus: (status: OAuthStatus) => void;
  onDone: () => void | Promise<void>;
}): React.ReactElement {
  const { provider, mode: accessMode, modelId } = oauthStatus;

  const [chinaKeyValue, setChinaKeyValue] = useState('');
  const [chinaKeyCursor, setChinaKeyCursor] = useState(0);
  const [chinaKeyError, setChinaKeyError] = useState<string | null>(null);
  const terminalColumns = useTerminalSize().columns;

  const doChinaSave = useCallback(() => {
    const effectiveModelId = modelId === '__custom__' ? chinaKeyValue.trim() : modelId;
    if (!effectiveModelId) {
      setChinaKeyError(modelId === '__custom__' ? 'Please enter a model name' : 'Please enter an API key');
      return;
    }
    if (modelId === '__custom__') {
      logEvent('tengu_china_custom_model_entered', {});
      setOAuthStatus({ state: 'china_apikey', provider, mode: accessMode, modelId: effectiveModelId, apiKey: '' });
      setChinaKeyValue('');
      setChinaKeyCursor(0);
      setChinaKeyError(null);
      return;
    }
    if (!chinaKeyValue.trim()) {
      setChinaKeyError('Please enter an API key');
      return;
    }
    const baseUrl = resolveChinaProviderBaseURL(provider.id, accessMode);
    const env: Record<string, string | undefined> = {
      OPENAI_AUTH_MODE: undefined,
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_KEY: chinaKeyValue.trim(),
      OPENAI_DEFAULT_SONNET_MODEL: modelId,
      OPENAI_DEFAULT_HAIKU_MODEL: modelId,
      OPENAI_DEFAULT_OPUS_MODEL: modelId,
    };
    const settingsUpdate: Parameters<typeof updateSettingsForSource>[1] = {
      modelType: 'openai',
      env: env as unknown as Record<string, string>,
    };
    const { error } = updateSettingsForSource('userSettings', settingsUpdate);
    if (error) {
      setOAuthStatus({
        state: 'error',
        message: 'Failed to save settings. Please try again.',
        toRetry: { state: 'china_apikey', provider, mode: accessMode, modelId, apiKey: chinaKeyValue },
      });
    } else {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      // Drop any cached OpenAI client and ChatGPT auth so the new
      // provider/credentials take effect on the next request.
      clearOpenAIClientCache();
      void removeChatGPTAuth().catch(() => {});
      logEvent('tengu_china_login_success', {});
      setOAuthStatus({ state: 'success' });
      void onDone();
    }
  }, [chinaKeyValue, provider, accessMode, modelId, onDone, setOAuthStatus]);

  useKeybinding(
    'confirm:no',
    () => {
      setOAuthStatus({ state: 'china_model_select', provider, mode: accessMode, activeIndex: 0 });
    },
    { context: 'Confirmation' },
  );

  const isCustomModelEntry = modelId === '__custom__';
  const allModels = CHINA_LLM_PROVIDERS.flatMap(p =>
    p.models.map(m => ({ id: m.id, label: m.label, provider: p.label })),
  );
  const modelSuggestions = isCustomModelEntry
    ? chinaKeyValue.trim()
      ? allModels.filter(m => m.id.toLowerCase().includes(chinaKeyValue.trim().toLowerCase()))
      : allModels
    : [];
  const keyPage = isCustomModelEntry
    ? provider.apiKeyPage
    : accessMode === 'coding-plan' && provider.codingPlan
      ? provider.codingPlan.purchasePage
      : provider.apiKeyPage;
  const keyFormat = isCustomModelEntry
    ? provider.keyFormat
    : accessMode === 'coding-plan' && provider.codingPlan
      ? provider.codingPlan.keyFormat
      : provider.keyFormat;

  return (
    <Box flexDirection="column" gap={1} marginTop={1}>
      <Text bold>
        {provider.icon} {provider.label} {isCustomModelEntry ? '— Custom Model' : 'API Key'}
      </Text>
      <Box flexDirection="column" gap={0}>
        {isCustomModelEntry ? (
          <Text dimColor> Enter any model ID supported by this provider. Browse models: {provider.modelsPage}</Text>
        ) : (
          <>
            <Text dimColor> Get your key: {keyPage}</Text>
            <Text dimColor>
              {' '}
              {accessMode === 'coding-plan' ? 'Use your Coding Plan credential here' : provider.freeTier}
            </Text>
            <Text dimColor> Key format: {keyFormat}</Text>
          </>
        )}
      </Box>
      <Box>
        <Text>{isCustomModelEntry ? 'Model name: ' : 'API Key: '}</Text>
        <TextInput
          value={chinaKeyValue}
          onChange={v => {
            setChinaKeyValue(v);
            setChinaKeyError(null);
          }}
          onSubmit={doChinaSave}
          cursorOffset={chinaKeyCursor}
          onChangeCursorOffset={setChinaKeyCursor}
          columns={terminalColumns - 12}
          mask={isCustomModelEntry ? undefined : '*'}
          focus={true}
        />
      </Box>
      {chinaKeyError ? <Text color="error">{chinaKeyError}</Text> : null}
      {isCustomModelEntry && modelSuggestions.length > 0 && (
        <Box flexDirection="column" gap={0}>
          <Text dimColor>{chinaKeyValue.trim() ? 'Matching models:' : 'Known models:'}</Text>
          {modelSuggestions.map(m => (
            <Text key={m.id} dimColor>
              {' '}
              {m.id}{' '}
              <Text>
                ({m.label} — {m.provider})
              </Text>
            </Text>
          ))}
        </Box>
      )}
      <Text dimColor>
        {isCustomModelEntry ? 'Enter to continue · Esc to go back' : 'Enter to confirm · Esc to go back'}
      </Text>
    </Box>
  );
}
