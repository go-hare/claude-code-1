/** gold `LXn` @191774xxx — create-entry initialize honours */
export const HEADLESS_CLOUD_CREATE_HONOURS = [
  'systemPrompt',
  'appendSystemPrompt',
  'appendSubagentSystemPrompt',
] as const

/** gold `gt=12` / `No=40` in `y_n` */
export const HEADLESS_CLOUD_NOTICE_LIST_CAP = 12

export const HEADLESS_CLOUD_NOT_APPLIED_CAP = 40

/** gold `p=8` Feo list cap */
const CLOUD_HOST_REQUEST_LIST_CAP = 8

/** gold `v` / `E` / `w` / `C` / `j` / `A` @191125000 */
export const CLOUD_HOSTED_NOT_SUPPORTED =
  'is not supported in a cloud-hosted session'

export const CLOUD_HOSTED_LOCAL_PATH =
  "names a path on this machine; the agent's files are in the cloud container"

export const CLOUD_HOSTED_WHILE_DRIVING =
  'is not available while this process drives a cloud-hosted session'

export const CLOUD_HOSTED_BYPASS_PERMISSIONS =
  'bypassPermissions is not available in a cloud-hosted session'

export const CLOUD_HOSTED_FILE_REWIND =
  'file rewinding is not available in a cloud-hosted session: the cloud agent keeps no file checkpoints'

export const CLOUD_HOSTED_MCP_CHANGES =
  "MCP server changes are not available in a cloud-hosted session yet; this machine's MCP servers reach cloud sessions through the device link"

export const CLOUD_HOSTED_LOST_OPTIONS = (names: string[]): string =>
  `these options cannot apply to a cloud-hosted session, where the agent runs in the cloud container; remove: ${names.join(', ')}`

export const CLOUD_HOSTED_AGENT_TOOLS =
  'agent definitions that list tools or hooks, or set a permission mode, are not enforced by a cloud session'

export const CLOUD_HOSTED_JSON_SCHEMA =
  'structured output is not delivered to a cloud session yet'

export const CLOUD_HOSTED_INITIALIZE_UNREADABLE =
  'the initialize request could not be read (it does not match the control schema), so its options cannot be applied to a cloud session; nothing was started'

const CLOUD_FLAG_SETTINGS_ALLOWED = new Set([
  'model',
  'advisorModel',
  'effortLevel',
  'ultracode',
  'fastMode',
  'viewMode',
  'alwaysThinkingEnabled',
])

/** gold `f` @191130800 — initialize field fate */
const INITIALIZE_FIELD_FATE: Record<string, 'lost' | 'preference'> = {
  systemPrompt: 'lost',
  appendSystemPrompt: 'lost',
  agents: 'lost',
  jsonSchema: 'lost',
  skills: 'lost',
  title: 'preference',
  planModeInstructions: 'lost',
  systemPromptSnapshot: 'lost',
  toolAliases: 'lost',
  excludeDynamicSections: 'preference',
  appendSubagentSystemPrompt: 'lost',
  promptSuggestions: 'preference',
  agentProgressSummaries: 'preference',
  forwardSubagentText: 'lost',
  webSearchIsolationExemptMcpServers: 'lost',
  supportedDialogKinds: 'preference',
  perTaskStopAffordance: 'lost',
  rapidFollowupPreempt: 'preference',
  plugins: 'lost',
  workspaceTrust: 'preference',
  proactivity: 'preference',
  attachServeRequest: 'preference',
  sdkMcpServerConfigs: 'lost',
  sdkMcpServerManifests: 'lost',
  sdkMcpServerManifestsOrigin: 'preference',
}

/** densable `$eo` @191131188 */
export function initializeFieldFate(name: string): 'lost' | 'preference' {
  return INITIALIZE_FIELD_FATE[name] ?? 'lost'
}

function formatCloudHostedList(names: string[]): string {
  const shown = names.slice(0, CLOUD_HOST_REQUEST_LIST_CAP)
  return names.length > CLOUD_HOST_REQUEST_LIST_CAP
    ? `${shown.join(', ')} (and ${names.length - CLOUD_HOST_REQUEST_LIST_CAP} more)`
    : shown.join(', ')
}

function subtypeLabel(subtype: unknown): string {
  return typeof subtype === 'string'
    ? subtype.slice(0, 64)
    : 'a request without a string subtype'
}

function hooksPresent(hooks: unknown): boolean {
  if (typeof hooks !== 'object' || hooks === null) return false
  return Object.values(hooks).some(v => Array.isArray(v) && v.length > 0)
}

function agentDefinitionEnforced(def: unknown): boolean {
  if (typeof def !== 'object' || def === null) return false
  const bag = def as Record<string, unknown>
  const tools = bag.tools
  const disallowed = bag.disallowedTools
  const hooks = bag.hooks
  const permissionMode = bag.permissionMode
  const star = (o: unknown) =>
    Array.isArray(o) && o.length === 1 && o[0] === '*'
  const nonempty = (o: unknown) => Array.isArray(o) && o.length > 0
  return (
    (tools !== undefined && !star(tools)) ||
    (nonempty(disallowed) && !star(disallowed)) ||
    hooksPresent(hooks) ||
    permissionMode === 'plan' ||
    permissionMode === 'dontAsk'
  )
}

function enforcedAgentNames(agents: unknown): string[] {
  if (agents === undefined) return []
  if (typeof agents !== 'object' || agents === null || Array.isArray(agents)) {
    return ['(unreadable)']
  }
  return Object.entries(agents)
    .filter(([, def]) => agentDefinitionEnforced(def))
    .map(([name]) => name)
}

function emptySystemPrompt(name: string, value: unknown): boolean {
  return (
    name === 'systemPrompt' &&
    Array.isArray(value) &&
    value.length === 1 &&
    value[0] === ''
  )
}

/**
 * densable `Ikn` @191132075.
 */
export function classifyCloudInitializeOptions(
  request: Record<string, unknown>,
  policy: 'strict' | 'lenient',
  honours: ReadonlySet<string> = new Set(),
):
  | { outcome: 'reject'; error: string; ignored: string[] }
  | { outcome: 'accept'; ignored: string[] } {
  const hookNames = hooksPresent(request.hooks) ? ['hooks'] : []
  const sdk = request.sdkMcpServers
  const sdkNames = Array.isArray(sdk) && sdk.length > 0 ? ['sdkMcpServers'] : []
  const jsonSchemaNames = request.jsonSchema !== undefined ? ['jsonSchema'] : []
  const agentNames = enforcedAgentNames(request.agents)
  const agentsTag = agentNames.length > 0 ? ['agents'] : []
  const blocked = [...hookNames, ...sdkNames, ...agentsTag, ...jsonSchemaNames]
  const ignored = Object.keys(INITIALIZE_FIELD_FATE).filter(
    key =>
      request[key] !== undefined &&
      !honours.has(key) &&
      !blocked.includes(key) &&
      !emptySystemPrompt(key, request[key]),
  )
  if (blocked.length > 0 && policy === 'strict') {
    return {
      outcome: 'reject',
      error: CLOUD_HOSTED_LOST_OPTIONS(
        blocked.map(name =>
          name === 'jsonSchema'
            ? `jsonSchema (${CLOUD_HOSTED_JSON_SCHEMA})`
            : name === 'agents'
              ? `agents (${formatCloudHostedList(agentNames)}: ${CLOUD_HOSTED_AGENT_TOOLS})`
              : name,
        ),
      ),
      ignored,
    }
  }
  return { outcome: 'accept', ignored: [...blocked, ...ignored] }
}

// ---------------------------------------------------------------------------
// #1081: sdkMcpServerManifests validation & origin check (official Bki / nxi / exi)
// ---------------------------------------------------------------------------

export type SdkMcpServerManifestEntry = {
  initializeResult: {
    protocolVersion?: string
    capabilities?: Record<string, unknown>
    serverInfo?: Record<string, unknown>
    instructions?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

export type ParsedSdkMcpServerManifests = {
  manifests: Map<string, SdkMcpServerManifestEntry>
  malformedField: boolean
  malformedServerNames: string[]
}

const MAX_MANIFEST_FRAME_AGE_MS = 300_000

export function parseSdkMcpServerManifests(
  rawManifests: unknown,
  sdkMcpServers: unknown,
): ParsedSdkMcpServerManifests {
  const manifests = new Map<string, SdkMcpServerManifestEntry>()
  const malformedServerNames: string[] = []
  if (rawManifests === undefined || rawManifests === null) {
    return { manifests, malformedField: false, malformedServerNames }
  }
  if (typeof rawManifests !== 'object' || Array.isArray(rawManifests)) {
    return { manifests, malformedField: true, malformedServerNames }
  }
  const serverSet = new Set(
    Array.isArray(sdkMcpServers)
      ? sdkMcpServers.filter((s): s is string => typeof s === 'string')
      : [],
  )
  const record = rawManifests as Record<string, unknown>
  for (const [name, entry] of Object.entries(record)) {
    if (!serverSet.has(name)) continue
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry) ||
      typeof (entry as { initializeResult?: unknown }).initializeResult !==
        'object' ||
      (entry as { initializeResult?: unknown }).initializeResult === null
    ) {
      malformedServerNames.push(name)
      continue
    }
    manifests.set(name, entry as SdkMcpServerManifestEntry)
  }
  return { manifests, malformedField: false, malformedServerNames }
}

export function checkSdkMcpManifestsOrigin(input: {
  origin: unknown
  frameCreatedAt?: number
  now?: number
}): 'no_origin_marker' | 'frame_too_old' | undefined {
  if (input.origin !== 'host_per_send') return 'no_origin_marker'
  const now = input.now ?? Date.now()
  if (
    input.frameCreatedAt !== undefined &&
    now - input.frameCreatedAt > MAX_MANIFEST_FRAME_AGE_MS
  ) {
    return 'frame_too_old'
  }
  return undefined
}

export type CloudHostedControlRoute =
  | { kind: 'local'; handler: string }
  | { kind: 'forward'; holdsLaterSends: boolean }
  | { kind: 'reject'; error: string }

/**
 * densable `D` @191126289 / `Feo` @191125901.
 */
export function routeCloudHostedControlRequest(
  request: { subtype?: string; mode?: string; settings?: unknown },
  { strict }: { strict: boolean },
): CloudHostedControlRoute | null {
  const subtype = request.subtype
  const forwardLater: CloudHostedControlRoute = {
    kind: 'forward',
    holdsLaterSends: true,
  }
  const forwardNow: CloudHostedControlRoute = {
    kind: 'forward',
    holdsLaterSends: false,
  }
  switch (subtype) {
    case 'initialize':
    case 'interrupt':
    case 'end_session':
    case 'cancel_async_message':
      return { kind: 'local', handler: subtype }
    case 'set_permission_mode':
      return strict && request.mode === 'bypassPermissions'
        ? { kind: 'reject', error: CLOUD_HOSTED_BYPASS_PERMISSIONS }
        : forwardLater
    case 'set_model':
    case 'set_max_thinking_tokens':
    case 'mcp_toggle':
    case 'mcp_reconnect':
    case 'reload_plugins':
    case 'reload_skills':
    case 'reload_output_styles':
    case 'set_mcp_permission_mode_override':
    case 'set_chrome_browser_hints':
    case 'set_prompt_suggestions_paused':
      return forwardLater
    case 'apply_flag_settings': {
      if (
        typeof request.settings !== 'object' ||
        request.settings === null ||
        Array.isArray(request.settings)
      ) {
        return {
          kind: 'reject',
          error: 'apply_flag_settings requires settings to be an object',
        }
      }
      const bad = Object.keys(request.settings).filter(
        key => !CLOUD_FLAG_SETTINGS_ALLOWED.has(key),
      )
      return bad.length > 0
        ? {
            kind: 'reject',
            error: `apply_flag_settings keys not available in a cloud-hosted session: ${formatCloudHostedList(bad)}`,
          }
        : forwardLater
    }
    case 'update_settings':
      return {
        kind: 'reject',
        error: 'update_settings is not available in a cloud-hosted session yet',
      }
    case 'get_memory_dialog':
    case 'get_skills_dialog':
    case 'get_status':
    case 'get_hooks_listing':
    case 'export_conversation':
    case 'get_chrome_dialog':
    case 'get_chrome_browsers':
    case 'select_chrome_browser':
    case 'get_sandbox_dialog':
      return {
        kind: 'reject',
        error: `${subtype} is not available in a cloud-hosted session`,
      }
    case 'rewind_conversation':
    case 'seed_read_state':
      return forwardLater
    case 'fork_conversation':
      return {
        kind: 'reject',
        error: 'fork_conversation is not available in a cloud-hosted session',
      }
    case 'rewind_files':
      return { kind: 'reject', error: CLOUD_HOSTED_FILE_REWIND }
    case 'get_context_usage':
    case 'get_session_cost':
    case 'mcp_status':
    case 'list_models':
    case 'get_usage':
    case 'get_binary_version':
    case 'file_suggestions':
    case 'read_file':
    case 'get_workspace_diff':
    case 'get_plan':
    case 'stop_task':
    case 'background_tasks':
    case 'get_settings':
    case 'list_permission_rules':
    case 'submit_feedback':
    case 'message_rated':
    case 'generate_session_title':
    case 'side_question':
    case 'mcp_call':
    case 'prefetch_attachments':
    case 'rename_session':
      return forwardNow
    case 'mcp_set_servers':
      return { kind: 'reject', error: CLOUD_HOSTED_MCP_CHANGES }
    case 'set_cwd':
    case 'claim_session':
    case 'add_directory':
    case 'register_repo_root':
      return {
        kind: 'reject',
        error: `${subtype} ${CLOUD_HOSTED_LOCAL_PATH}`,
      }
    case 'remote_control':
    case 'channel_enable':
    case 'ultrareview_launch':
    case 'claude_authenticate':
    case 'claude_oauth_callback':
    case 'claude_oauth_wait_for_completion':
    case 'mcp_authenticate':
    case 'mcp_clear_auth':
    case 'mcp_oauth_callback_url':
    case 'set_color':
      return {
        kind: 'reject',
        error: `${subtype} ${CLOUD_HOSTED_WHILE_DRIVING}`,
      }
    case 'mcp_message':
      return {
        kind: 'reject',
        error: 'SDK MCP servers are not available in a cloud-hosted session',
      }
    case 'mcp_read_resource':
      return {
        kind: 'reject',
        error:
          'mcp_read_resource is not available in a cloud-hosted session yet',
      }
    case 'poll_event':
      return {
        kind: 'reject',
        error: 'poll_event is not available in a cloud-hosted session yet',
      }
    case 'stage_file':
    case 'turn_handoff':
      return {
        kind: 'reject',
        error: `${subtype} is sent to a cloud agent by the service, not by a host`,
      }
    case 'register_device_hooks':
    case 'upload_device_hook_template':
    case 'remote_tools_announce':
      return {
        kind: 'reject',
        error: `${subtype} is sent to a cloud agent by the attached client, not by a host`,
      }
    case 'can_use_tool':
    case 'hook_callback':
    case 'elicitation':
    case 'request_user_dialog':
    case 'oauth_token_refresh':
    case 'host_auth_token_refresh':
    case 'remote_tool_call':
    case 'remote_plumbing_call':
    case 'remote_tools_probe':
    case 'remote_tools_reannounce':
    case 'remote_control_work_secret':
      return {
        kind: 'reject',
        error: `${subtype} is agent-originated and cannot be sent by a host`,
      }
    default:
      return null
  }
}

export function describeCloudHostedControlRoute(
  request: { subtype?: string; mode?: string; settings?: unknown },
  { strict }: { strict: boolean },
): { route: CloudHostedControlRoute; telemetrySubtype: string } {
  const route = routeCloudHostedControlRequest(request, { strict })
  if (route === null) {
    return {
      route: {
        kind: 'reject',
        error: `${subtypeLabel(request.subtype)} ${CLOUD_HOSTED_NOT_SUPPORTED}`,
      },
      telemetrySubtype: 'unknown',
    }
  }
  return { route, telemetrySubtype: request.subtype ?? 'unknown' }
}

export type HeadlessCloudNotice = {
  level: 'warning' | 'notice'
  text: string
}

export type HeadlessCloudNotApplied = {
  kind: 'lost' | 'kept' | 'preference'
  name: string
  why?: string
}

export type HeadlessCloudPolicy = {
  notices: HeadlessCloudNotice[]
  ignored: string[]
  forwarded: HeadlessCloudForwarded
  notApplied: HeadlessCloudNotApplied[]
}

export type HeadlessCloudForwarded = {
  appendSystemPrompt?: string
  customSystemPrompt?: string
  appendSubagentSystemPrompt?: string
  effort?: string
  fallbackModel?: string
  maxBudgetUsd?: number
  allowedTools?: string[]
  disallowedTools?: string[]
  thinking?: string
  proactivityLevel?: string
}

const HEADLESS_CLOUD_EMPTY_PROMPT_SENTINEL = '\n'

/**
 * densable `Hl` @191774650 — join non-empty systemPrompt parts.
 */
export function joinCloudSystemPrompt(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) {
    return typeof parts === 'string' && parts.trim() !== '' ? parts : undefined
  }
  const joined = parts
    .filter(
      (n): n is string =>
        typeof n === 'string' &&
        n !== '' &&
        n !== HEADLESS_CLOUD_EMPTY_PROMPT_SENTINEL,
    )
    .join('\n\n')
    .trim()
  return joined === '' ? undefined : joined
}

/**
 * densable `Jqr` @191774462 — initialize prompt overlays forwarded create options.
 */
export function overlayInitializeOnForwarded(
  forwarded: HeadlessCloudForwarded,
  initialize: {
    systemPrompt?: unknown
    appendSystemPrompt?: unknown
    appendSubagentSystemPrompt?: unknown
  } | null,
): HeadlessCloudForwarded {
  if (initialize === null) return forwarded
  const n =
    initialize.systemPrompt !== undefined
      ? joinCloudSystemPrompt(initialize.systemPrompt)
      : forwarded.customSystemPrompt
  const r =
    initialize.appendSystemPrompt !== undefined
      ? typeof initialize.appendSystemPrompt === 'string'
        ? initialize.appendSystemPrompt
        : undefined
      : forwarded.appendSystemPrompt
  const g =
    initialize.appendSubagentSystemPrompt !== undefined
      ? typeof initialize.appendSubagentSystemPrompt === 'string'
        ? initialize.appendSubagentSystemPrompt
        : undefined
      : forwarded.appendSubagentSystemPrompt
  const {
    customSystemPrompt: _h,
    appendSystemPrompt: _v,
    appendSubagentSystemPrompt: _C,
    ...rest
  } = forwarded
  return {
    ...rest,
    ...(n && { customSystemPrompt: n }),
    ...(r && { appendSystemPrompt: r }),
    ...(g && { appendSubagentSystemPrompt: g }),
  }
}
