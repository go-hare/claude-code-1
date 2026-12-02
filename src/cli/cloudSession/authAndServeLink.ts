import axios from 'axios'
import { getOauthConfig } from 'src/constants/oauth.js'
import { getOauthAccountInfo } from 'src/utils/auth.js'
import { validateBridgeId } from 'src/utils/bridgeId.js'
import { errorMessage } from 'src/utils/errors.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import type { DeviceBindAttestation, DeviceBindKey } from '../deviceBind.js'
import {
  type ServeIdentityOk,
  type ServeIdentityFail,
  checkLocalServeIdentity,
  isLocalServeLinkAllowed,
} from '../serveIdentity.js'
import { servingOffReason } from '../servingOff.js'
import {
  linkSessionDeviceWithRetry,
  asLinkDeviceHttpResult,
} from '../linkDeviceRetry.js'
import {
  logRemoteHeadlessFeatureBad,
  cloudSessionViewUrl,
} from './cliOptions.js'
import { bindPreflight } from './printAndBindPreflight.js'

/** gold `h_n` @202417698 CE() catch fallback */
export const HEADLESS_CLOUD_AUTH_FAILED = 'Failed to authenticate'

/**
 * densable `h_n` @202417698 — wrap opener with auth/open_threw gold strings.
 * Gold `CE()` oauth compositor is not invented: `getCreds` seam default is a
 * no-op (undefined creds). Thrown `getCreds` maps to the gold auth string.
 */
export async function withHeadlessCloudAuth<T>(
  run: (creds?: unknown) => Promise<T>,
  opts?: { getCreds?: () => Promise<unknown> },
): Promise<T | { kind: 'failed'; message: string }> {
  let n: unknown
  try {
    if (opts?.getCreds !== undefined) {
      n = await opts.getCreds()
    }
  } catch (s) {
    const clipped = errorMessage(s).slice(0, 2000)
    logRemoteHeadlessFeatureBad('auth')
    return {
      kind: 'failed',
      message: `Error: ${clipped || HEADLESS_CLOUD_AUTH_FAILED}`,
    }
  }
  try {
    return await run(n)
  } catch (s) {
    const raw = errorMessage(s)
    const clipped = raw.slice(0, 2000)
    logRemoteHeadlessFeatureBad('open_threw')
    return {
      kind: 'failed',
      message: `Error: ${clipped || 'Unable to open the cloud session'}`,
    }
  }
}

export type SessionDeviceBindCredentials = {
  accessToken?: string
}

export type SessionDeviceBindResult =
  | { ok: true }
  | { ok: false; error: string; status?: number }

/**
 * gold `rs` / `w.post` @202318911 — POST
 * `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/device`
 * with `target_device_id` + `bind_attestation` `{kid,signature}`.
 */
export async function postSessionDeviceBind(
  sessionId: string,
  attestation: DeviceBindAttestation,
  credentials?: SessionDeviceBindCredentials,
): Promise<SessionDeviceBindResult> {
  try {
    validateBridgeId(sessionId, 'sessionId')
    const url = `${getOauthConfig().BASE_API_URL}/v1/code/sessions/${sessionId}/device`
    const body = {
      target_device_id: attestation.deviceUUID,
      bind_attestation: {
        kid: attestation.kid,
        signature: attestation.signature,
      },
      bind_attestation_issued_at: attestation.issuedAt,
    }
    const response = await axios.post(url, body, {
      headers: {
        'Content-Type': 'application/json',
        ...(credentials?.accessToken && {
          Authorization: `Bearer ${credentials.accessToken}`,
        }),
      },
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: () => true,
    })
    if (response.status >= 200 && response.status < 300) {
      return { ok: true }
    }
    return {
      ok: false,
      error: `http_${response.status}`,
      status: response.status,
    }
  } catch (err) {
    logForDebugging(`[attach-serve] link request failed: ${errorMessage(err)}`)
    return { ok: false, error: errorMessage(err) }
  }
}

/**
 * densable `We` @202316964 — local serve-link identity.
 * `Jwt` fail with `no_device_proof` is still `{ok:true}` for Yo serveOnly (`U=H.ok||local&&no_device_proof`).
 */
export async function localServeLinkIdentity(opts: {
  sessionId: string
}): Promise<ServeIdentityOk | ServeIdentityFail> {
  return checkLocalServeIdentity({
    sessionId: opts.sessionId,
    seams: {
      servingOff: servingOffReason,
      identity: async () => {
        const bind = await bindPreflight()
        if (bind !== undefined) return { ok: false, error: bind }
        return {
          ok: true,
          accountUuid: getOauthAccountInfo()?.accountUuid,
        }
      },
    },
  })
}

export type LinkForServingOpts = {
  sessionId: string
  /** gold `IL(e)` session UUID packed into Far/`$ar`; URL still uses sessionId. */
  sessionUuid?: string
  serveOnly: boolean
  orgUuid?: string
  accountUuid?: string
  deviceUUID?: string
  key?: DeviceBindKey
  request?: { workId: string; environmentId: string }
  capabilities?: string[]
  credentials?: SessionDeviceBindCredentials
  post?: (
    sessionId: string,
    attestation: DeviceBindAttestation,
    credentials?: SessionDeviceBindCredentials,
  ) => Promise<SessionDeviceBindResult>
}

/**
 * densable `Lt` @202316159 — POST `/v1/code/sessions/{id}/device` when Far
 * attestation is available from `opts.key`. Gold Yo:
 * `U=H.ok||(local&&no_device_proof)` then `linkForServing`.
 * Without key: keep current wrap — do not fake signature.
 */
export async function linkForServing(
  opts: LinkForServingOpts,
): Promise<{ ok: true; deviceId?: string } | { ok: false; message: string }> {
  if (!opts.serveOnly) return { ok: true }

  if (opts.key?.sign && opts.deviceUUID && opts.orgUuid && opts.accountUuid) {
    const sessionUuid = opts.sessionUuid ?? opts.sessionId
    const retried = await linkSessionDeviceWithRetry({
      sessionId: opts.sessionId,
      orgUuid: opts.orgUuid,
      credentials: opts.credentials,
      request: opts.request,
      prepared: {
        ok: true,
        local: {
          ok: true,
          sessionUuid,
          accountUuid: opts.accountUuid,
        },
        registered: { deviceUUID: opts.deviceUUID, key: opts.key },
      },
      seams: {
        post: async (_path, body, creds) => {
          const attestationFromBody = {
            deviceUUID: String(body.target_device_id ?? opts.deviceUUID),
            kid: String(
              (body.bind_attestation as { kid?: unknown } | undefined)?.kid ??
                '',
            ),
            signature: String(
              (body.bind_attestation as { signature?: unknown } | undefined)
                ?.signature ?? '',
            ),
            issuedAt: String(body.bind_attestation_issued_at ?? ''),
          } satisfies DeviceBindAttestation
          const posted = await (opts.post ?? postSessionDeviceBind)(
            opts.sessionId,
            attestationFromBody,
            creds as SessionDeviceBindCredentials | undefined,
          )
          return asLinkDeviceHttpResult(posted)
        },
      },
    })
    if (retried.ok) {
      logEvent('tengu_attach_serve_link', {
        outcome:
          'linked' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return { ok: true, deviceId: retried.deviceId }
    }
    logRemoteHeadlessFeatureBad('attach_serve_link')
    logEvent('tengu_attach_serve_link', {
      outcome: retried.refusal
        .kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return { ok: false, message: retried.message }
  }

  const ident = await localServeLinkIdentity({ sessionId: opts.sessionId })
  if (isLocalServeLinkAllowed(ident)) {
    logEvent('tengu_attach_serve_link', {
      outcome:
        'linked' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return { ok: true }
  }
  logRemoteHeadlessFeatureBad('attach_serve_link')
  logEvent('tengu_attach_serve_link', {
    outcome: ident.refusal
      .kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  return {
    ok: false,
    message: ident.message,
  }
}

/**
 * densable `se` deviceBinding bag on zo @202423133.
 */
export type DeviceBindingState =
  | { status: 'unbound'; reason?: string }
  | { status: 'bound'; deviceId: string }

export function createDeviceBindingBag(
  accountUuid?: string,
  orgUuid?: string,
): {
  orgUuid?: string
  accountUuid?: string
  snapshot: () => DeviceBindingState
  status: () => DeviceBindingState['status']
  deviceId: () => string | undefined
  onBound: (deviceId: string) => void
  onUnbound: (reason?: string) => void
} {
  let state: DeviceBindingState = { status: 'unbound' }
  return {
    orgUuid,
    accountUuid,
    snapshot: () => state,
    status: () => state.status,
    deviceId: () => (state.status === 'bound' ? state.deviceId : undefined),
    onBound: deviceId => {
      state = { status: 'bound', deviceId }
    },
    onUnbound: reason => {
      state = { status: 'unbound', reason }
    },
  }
}

export function cloudCreatedUnboundError(
  sessionId: string,
  reason?: string,
  archived = false,
): string {
  const why = reason ?? 'the binding outcome was never reported'
  const rest = archived
    ? `It was archived (nothing was left running); it is listed under Archived at ${cloudSessionViewUrl(sessionId)}.`
    : `It was left running and could not be archived from here.`
  return `Error: cloud session ${sessionId} was created but this machine could not be bound to it: ${why}. ${rest}`
}
