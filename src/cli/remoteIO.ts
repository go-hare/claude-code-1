import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { PassThrough } from 'stream'
import { URL } from 'url'
import { getSessionId } from '../bootstrap/state.js'
import { getPollIntervalConfig } from '../bridge/pollConfig.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { setCommandLifecycleListener } from '../utils/commandLifecycle.js'
import { isDebugMode, logForDebugging } from '../utils/debug.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { shouldTeeSdkStdout } from '../utils/residualFinalEnvGates.js'
import { errorMessage } from '../utils/errors.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import { logError } from '../utils/log.js'
import { writeToStdout } from '../utils/process.js'
import { getSessionIngressAuthToken } from '../utils/sessionIngressAuth.js'
import {
  setInternalMetadataChangedListener,
  setSessionMetadataChangedListener,
  setSessionStateChangedListener,
} from '../utils/sessionState.js'
import {
  getValidatedCCRTip,
  setInternalEventReader,
  setInternalEventWriter,
  updateCCRTipFromAckedBatch,
} from '../utils/sessionStorage.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { ndjsonSafeStringify } from './ndjsonSafeStringify.js'
import { StructuredIO } from './structuredIO.js'
import { CCRClient, CCRInitError } from './transports/ccrClient.js'
import { SSETransport } from './transports/SSETransport.js'
import type { Transport } from './transports/Transport.js'
import { getTransportForUrl } from './transports/transportUtils.js'

/**
 * Bidirectional streaming for SDK mode with session tracking
 * Supports WebSocket transport
 */
export class RemoteIO extends StructuredIO {
  private url: URL
  private transport: Transport
  private inputStream: PassThrough
  private readonly isBridge: boolean = false
  private readonly isDebug: boolean = false
  private ccrClient: CCRClient | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null
  /**
   * densable hydratePrefetch — started when argv has --resume/-r so print.ts
   * can await a pre-fetched internal-events page + tip validation.
   */
  hydratePrefetch: Promise<
    | [
        Awaited<ReturnType<CCRClient['readInternalEvents']>>,
        Awaited<ReturnType<CCRClient['readSubagentInternalEvents']>>,
        { eventId?: string; fallbackReason?: string } | undefined,
      ]
    | null
  > | null = null

  /**
   * densable remote StructuredIO — drop/repair malformed inbound instead of
   * process.exit (EM0 nested-user unwrap).
   */
  override isRemoteTransport(): boolean {
    return true
  }

  constructor(
    streamUrl: string,
    initialPrompt?: AsyncIterable<string>,
    replayUserMessages?: boolean,
  ) {
    const inputStream = new PassThrough({ encoding: 'utf8' })
    super(inputStream, replayUserMessages)
    this.inputStream = inputStream
    this.url = new URL(streamUrl)

    // Prepare headers with session token if available
    const headers: Record<string, string> = {}
    const sessionToken = getSessionIngressAuthToken()
    if (sessionToken) {
      headers['Authorization'] = `Bearer ${sessionToken}`
    } else {
      logForDebugging('[remote-io] No session ingress token available', {
        level: 'error',
      })
    }

    // Official ENVIRONMENT_RUNNER_VERSION densable (set by Environment Manager).
    let erVersion: string | null =
      process.env.CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION || null
    try {
      const { resolveEnvironmentRunnerVersion } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
      erVersion = resolveEnvironmentRunnerVersion()
    } catch {
      // keep raw env fallback
    }
    if (erVersion) {
      headers['x-environment-runner-version'] = erVersion
    }

    // Provide a callback that re-reads the session token dynamically.
    // When the parent process refreshes the token (via token file or env var),
    // the transport can pick it up on reconnection.
    const refreshHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {}
      const freshToken = getSessionIngressAuthToken()
      if (freshToken) {
        h['Authorization'] = `Bearer ${freshToken}`
      }
      let freshErVersion: string | null =
        process.env.CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION || null
      try {
        const { resolveEnvironmentRunnerVersion } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
        freshErVersion = resolveEnvironmentRunnerVersion()
      } catch {
        // keep raw env fallback
      }
      if (freshErVersion) {
        h['x-environment-runner-version'] = freshErVersion
      }
      return h
    }

    // Get appropriate transport based on URL protocol
    this.transport = getTransportForUrl(
      this.url,
      headers,
      getSessionId(),
      refreshHeaders,
    )

    // Set up data callback
    this.isBridge = process.env.CLAUDE_CODE_ENVIRONMENT_KIND === 'bridge'
    this.isDebug = isDebugMode()
    // Official: CLAUDE_CODE_TEE_SDK_STDOUT mirrors inbound SDK frames to stdout
    // (also tees in bridge+debug). Pure gate; denser activity-fd path separate.
    const teeStdout = shouldTeeSdkStdout()
    this.transport.setOnData((data: string) => {
      this.inputStream.write(data)
      if (teeStdout || (this.isBridge && this.isDebug)) {
        writeToStdout(data.endsWith('\n') ? data : data + '\n')
      }
    })

    // Set up close callback to handle connection failures (#539: permanent
    // close code triggers graceful shutdown so SessionEnd hooks still run).
    this.transport.setOnClose((code?: number) => {
      if (code !== undefined) {
        process.stderr.write(
          `RemoteIO: transport closed permanently (code ${code})\n`,
        )
        if (this.ccrClient?.sessionRefused) {
          void gracefulShutdown(1, 'other')
        }
      }
      // End the input stream to trigger graceful shutdown
      this.inputStream.end()
    })

    // Initialize CCR v2 client (heartbeats, epoch, state reporting, event writes).
    // The CCRClient constructor wires the SSE received-ack handler
    // synchronously, so new CCRClient() MUST run before transport.connect() —
    // otherwise early SSE frames hit an unwired onEventCallback and their
    // 'received' delivery acks are silently dropped.
    // Official USE_CCR_V2 densable.
    let useCcrV2 = isEnvTruthy(process.env.CLAUDE_CODE_USE_CCR_V2)
    try {
      const { isCcrV2EnvEnabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
      useCcrV2 = isCcrV2EnvEnabled()
    } catch {
      // keep raw env fallback
    }
    if (useCcrV2) {
      // CCR v2 is SSE+POST by definition. getTransportForUrl returns
      // SSETransport under the same env var, but the two checks live in
      // different files — assert the invariant so a future decoupling
      // fails loudly here instead of confusingly inside CCRClient.
      if (!(this.transport instanceof SSETransport)) {
        throw new Error(
          'CCR v2 requires SSETransport; check getTransportForUrl',
        )
      }
      this.ccrClient = new CCRClient(this.transport, this.url)
      const init = this.ccrClient.initialize()
      this.restoredWorkerState = init.catch(() => null)
      init.catch((error: unknown) => {
        logForDiagnosticsNoPII('error', 'cli_worker_lifecycle_init_failed', {
          reason: error instanceof CCRInitError ? error.reason : 'unknown',
        })
        logError(
          new Error(`CCRClient initialization failed: ${errorMessage(error)}`),
        )
        void gracefulShutdown(1, 'other')
      })
      registerCleanup(async () => this.ccrClient?.close())

      // Register internal event writer for transcript persistence.
      // When set, sessionStorage writes transcript messages as CCR v2
      // internal events instead of v1 Session Ingress.
      setInternalEventWriter((eventType, payload, options) =>
        this.ccrClient!.writeInternalEvent(eventType, payload, options),
      )

      // densable RPn: reader(after_event_id?) for delta rehydrate (#10).
      setInternalEventReader(
        afterEventId => this.ccrClient!.readInternalEvents(afterEventId),
        () => this.ccrClient!.readSubagentInternalEvents(),
      )

      // densable J0a — advance .ccr-tip.json after successful internal batch ack
      this.ccrClient.onInternalBatchAcked = batch =>
        updateCCRTipFromAckedBatch(batch)

      // densable hydratePrefetch when argv has --resume / -r
      if (argvHasResumeFlag(process.argv)) {
        const client = this.ccrClient
        this.hydratePrefetch = (async () => {
          // densable w3i / C3i
          const enableDelta = getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_ccr_delta_rehydrate',
            false,
          )
          const skipSubagentOnDelta = getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_ccr_subagent_skip_on_delta',
            false,
          )
          // densable _Kr — CLAUDE_CODE_REMOTE_SESSION_ID
          const remoteSessionId =
            process.env.CLAUDE_CODE_REMOTE_SESSION_ID?.trim()
          const tip = remoteSessionId
            ? await getValidatedCCRTip(remoteSessionId, enableDelta)
            : undefined
          // densable: b&&S ? void 0 : readSubagentInternalEvents()
          const [fg, sub] = await Promise.all([
            client.readInternalEvents(tip?.eventId),
            skipSubagentOnDelta && enableDelta
              ? Promise.resolve(undefined)
              : client.readSubagentInternalEvents(),
          ])
          return [fg, sub ?? undefined, tip] as [
            Awaited<ReturnType<CCRClient['readInternalEvents']>>,
            Awaited<ReturnType<CCRClient['readSubagentInternalEvents']>>,
            { eventId?: string; fallbackReason?: string } | undefined,
          ]
        })().catch(err => {
          logError(err instanceof Error ? err : new Error(String(err)))
          return null
        })
      }

      // densable RemoteIO: {started:"processing",completed:"processed",cancelled:"processed"}
      // queued/discarded intentionally omitted (Object.hasOwn gate — no CCR delivery).
      const LIFECYCLE_TO_DELIVERY: Partial<
        Record<
          import('../utils/commandLifecycle.js').CommandLifecycleState,
          'processing' | 'processed'
        >
      > = {
        started: 'processing',
        completed: 'processed',
        cancelled: 'processed',
      }
      setCommandLifecycleListener((uuid, state) => {
        const delivery = LIFECYCLE_TO_DELIVERY[state]
        if (delivery === undefined) return
        this.ccrClient?.reportDelivery(uuid, delivery)
      })
      setSessionStateChangedListener((state, details) => {
        this.ccrClient?.reportState(state, details)
      })
      setSessionMetadataChangedListener(
        metadata => {
          this.ccrClient?.reportMetadata(metadata)
        },
        { replayCurrent: true },
      )
      setInternalMetadataChangedListener(metadata => {
        this.ccrClient?.reportInternalMetadata(metadata)
      })
    }

    // Start connection only after all callbacks are wired (setOnData above,
    // setOnEvent inside new CCRClient() when CCR v2 is enabled).
    void this.transport.connect()

    // Push a silent keep_alive frame on a fixed interval so upstream
    // proxies and the session-ingress layer don't GC an otherwise-idle
    // remote control session. The keep_alive type is filtered before
    // reaching any client UI (Query.ts drops it; structuredIO.ts drops it;
    // web/iOS/Android never see it in their message loop). Interval comes
    // from GrowthBook (tengu_bridge_poll_interval_config
    // session_keepalive_interval_v2_ms, default 120s); 0 = disabled.
    // Bridge-only: fixes Envoy idle timeout on bridge-topology sessions
    // (#21931). byoc workers ran without this before #21931 and do not
    // need it — different network path.
    const keepAliveIntervalMs =
      getPollIntervalConfig().session_keepalive_interval_v2_ms
    if (this.isBridge && keepAliveIntervalMs > 0) {
      this.keepAliveTimer = setInterval(() => {
        logForDebugging('[remote-io] keep_alive sent')
        void this.write({ type: 'keep_alive' }).catch(err => {
          logForDebugging(
            `[remote-io] keep_alive write failed: ${errorMessage(err)}`,
          )
        })
      }, keepAliveIntervalMs)
      this.keepAliveTimer.unref?.()
    }

    // Register for graceful shutdown cleanup
    registerCleanup(async () => this.close())

    // If initial prompt is provided, send it through the input stream.
    // Official 2.1.334 (#452 `li` in `chunk-ar3kyfc6.js`): buffer chunks until
    // newline (or a complete JSON object / max line budget) so a host message
    // arriving in two parts does not get split with an artificial newline.
    if (initialPrompt) {
      const stream = this.inputStream
      void (async () => {
        for await (const framed of frameRemoteStdinChunks(initialPrompt)) {
          stream.write(framed + '\n')
        }
      })()
    }
  }

  override flushInternalEvents(): Promise<void> {
    return this.ccrClient?.flushInternalEvents() ?? Promise.resolve()
  }

  override get internalEventsPending(): number {
    return this.ccrClient?.internalEventsPending ?? 0
  }

  /**
   * Official j6o densable host — expose CCRClient synced-file request when v2
   * client is initialized so maybeStartWorkingSync can push working files.
   */
  getWorkingFilestoreHost(): {
    requestSyncedFile: (args: {
      method: 'put' | 'get'
      path: string
      body?: unknown
      timeoutMs?: number
      maxBodyLength?: number
      maxContentLength?: number
    }) => Promise<{
      ok: boolean
      reason?: string
      status?: number
      data?: { content?: string; content_sha256?: string }
    }>
    workerEpoch: number
  } | null {
    if (!this.ccrClient) return null
    const client = this.ccrClient
    return {
      requestSyncedFile: args => client.requestSyncedFile(args),
      workerEpoch: client.getWorkerEpoch(),
    }
  }

  /**
   * densable headless hearth mount deps — `r.readProjectsBinding()` /
   * `r.workerEpoch()` for `createHeadlessHearthMount` when sdkUrl is set.
   */
  getHearthMountWorker(): {
    readProjectsBinding: () => Promise<
      { read: false } | { read: true; assertion: unknown }
    >
    workerEpoch: () => number
  } | null {
    if (!this.ccrClient) return null
    const client = this.ccrClient
    return {
      readProjectsBinding: () => client.readProjectsBinding(),
      workerEpoch: () => client.getWorkerEpoch(),
    }
  }

  /**
   * Send output to the transport.
   * In bridge mode, control_request messages are always echoed to stdout so the
   * bridge parent can detect permission requests. Other messages are echoed only
   * in debug mode.
   */
  async write(message: StdoutMessage): Promise<void> {
    if (this.ccrClient) {
      await this.ccrClient.writeEvent(message)
    } else {
      await this.transport.write(message)
    }
    if (this.isBridge) {
      if (message.type === 'control_request' || this.isDebug) {
        writeToStdout(ndjsonSafeStringify(message) + '\n')
      }
    }
  }

  /**
   * Clean up connections gracefully
   */
  close(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
    this.transport.close()
    this.inputStream.end()
  }
}

/** Official 2.1.334 (#452 `cDi` / `ui` / `li` in `chunk-ar3kyfc6.js`). */
const REMOTE_STDIN_LINE_BUFFER_LIMIT = 4 * 1024 * 1024

function looksLikeCompleteJsonObject(buf: string): boolean {
  if (buf.length > 65536 || !buf.endsWith('}')) {
    return false
  }
  try {
    JSON.parse(buf)
    return true
  } catch {
    return false
  }
}

/**
 * Official 2.1.334 (#452 `li`): frame an async stream of raw stdin chunks into
 * newline-delimited logical lines without prematurely splitting a single host
 * JSON message that arrived in two parts.
 */
export async function* frameRemoteStdinChunks(
  chunks: AsyncIterable<string | Buffer>,
  maxBufferChars: number = REMOTE_STDIN_LINE_BUFFER_LIMIT,
): AsyncGenerator<string> {
  let buf = ''
  for await (const raw of chunks) {
    const chunk = String(raw)
    const lastNl = chunk.lastIndexOf('\n')
    if (lastNl === -1) {
      buf += chunk
    } else {
      yield buf + chunk.slice(0, lastNl)
      buf = chunk.slice(lastNl + 1)
    }
    if (buf.length > maxBufferChars || looksLikeCompleteJsonObject(buf)) {
      yield buf
      buf = ''
    }
  }
  if (buf !== '') {
    yield buf
  }
}

/** densable zGv — argv has --resume / -r (before bare `--`). */
function argvHasResumeFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') return false
    if (arg === '--resume' || arg === '-r' || arg.startsWith('--resume=')) {
      return true
    }
  }
  return false
}
