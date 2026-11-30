import { Option } from '@commander-js/extra-typings'
import { tryQuoteShellArgs } from 'src/utils/bash/shellQuote.js'
import { getRemoteSessionUrl } from 'src/constants/product.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { isEssentialTrafficOnly } from 'src/utils/privacyLevel.js'
import { isRemotePolicyAllowed } from 'src/services/policyLimits/index.js'
import { toCompatSessionId } from 'src/bridge/sessionIdCompat.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'

/** gold `xi` @191760290 */
export const CLOUD_SESSION_ID_RE = /^(?:session|cse)_[A-Za-z0-9_]+$/

/** gold `s` in hZn module @188907206 */
export const CLOUD_REATTACH_HINT =
  'To reattach to a cloud session, pass its id: `claude --cloud <session-id>` (find IDs at claude.ai/code).'

/** gold Lo @202415169 */
export const HEADLESS_CLOUD_STDIN_TTY_ERROR =
  'Error: headless --cloud reads the SDK host messages from stdin as stream-json; stdin is a terminal here.'

export const CLOUD_OPTION_FLAGS =
  '--cloud [description|session_id|url]' as const

export const CLOUD_OPTION_HELP =
  'Create a cloud session with the given description, or attach to an existing one by session ID or claude.ai/code URL.'

export const REMOTE_ALIAS_HELP = 'Deprecated alias for --cloud'

export const FORWARD_HOME_SETTINGS_HELP =
  "Whether this launch sends this machine's settings (CLAUDE.md, rules, output styles, preferences, portable permission rules) into the cloud session it creates or attaches to: false = not this launch; true = yes for this launch, standing in for the machine's stored choice (not saved). Requires --cloud or --environment."

export const ATTACH_SERVE_HELP =
  'Attach a serve-only helper to a bound cloud session (spawned by the desktop app; not for interactive use).'

export const ENVIRONMENT_OPTION_HELP =
  'Create a new cloud session that runs on the given self-hosted environment (ccpool_...).'

export const POOL_ALIAS_HELP = 'Deprecated alias for --environment'

export const CORRELATION_ID_HELP =
  'Opaque id echoed back to the environment orchestrator on the work order (requires --environment).'

export const REF_OPTION_HELP =
  'Branch, tag, or SHA to check out in the remote session; defaults to local current branch. Requires --cloud or --environment.'

export const ON_BRANCH_OPTION_HELP =
  'Work directly on <branch> in the remote session (checkout and push to it). On self-hosted environments this includes pushing to the default branch when it is not protected — use GitHub branch protection to restrict. Mutually exclusive with --ref. Requires --cloud or --environment.'

/** gold `a=100` A7e @188910210 */
const CLOUD_ARG_QUOTE_MAX = 100

export type CloudCliOptions = {
  teleport?: string | true
  cloud?: string | true
  remote?: string | true
  attachServe?: string
  environment?: string
  pool?: string
  ref?: string
  onBranch?: string
  correlationId?: string
  /** Official 2.1.328 (#551): repeatable `--metadata <key=value>` labels for self-hosted orchestrator hooks. */
  metadata?: string[]
  forwardHomeSettings?: string
  print?: boolean | string
  initOnly?: boolean
  continue?: boolean
  resume?: string | true
  fromPr?: string | boolean
  sessionId?: string
  dangerouslySkipPermissions?: boolean
  permissionMode?: string
  inheritPermissionMode?: string
  project?: unknown
}

export type ParseCloudLaunchContext = {
  prompt?: string
  sessionId?: string
  outputFormat?: string
  inputFormat?: string
  hasSdkUrl: boolean
  nonInteractive: boolean
  hasConnect: boolean
  hasSSH: boolean
  hasAssistant?: boolean
  /** gold `f8r()` @188907206 — currently false */
  cloudPrintEnabled?: boolean
  cloudSessionsByDefault?: boolean
  /** gold `Wd` @180782399 — MAIN wires `isViolinWoodEnabled` from violinWood.ts */
  isViolinWoodEnabled?: () => Promise<boolean>
}

export type CloudLaunchValue = {
  teleport: string | true | null
  remote: string | null
  cloudAttachId: string | null
  poolId: string | null
  poolPromotedRemote: boolean
  poolRef: string | null
  poolOnBranch: string | null
  forwardHomeSettings: boolean
  homeSettingsConsent: 'forward' | null
  projectFlag: string | null
  projectBrowse: string | null
  projectForRemoteControl: boolean
  correlationId: string | null
  /** Official 2.1.328 (#551/#641): session metadata labels (includes `correlation_id` when `--correlation-id` is set). */
  sessionMetadata: Record<string, string> | null
  headlessCloud: boolean
  headlessCloudPrint: boolean
  serveOnly: boolean
  cloudDefault: 'none' | 'declined' | 'applied'
  persistentVolume: boolean
  monorepo: boolean
}

export type ParseCloudLaunchResult =
  | { ok: true; value: CloudLaunchValue }
  | { ok: false; error: string }

export type CloudCombineFlags = {
  print?: boolean | string
  nonInteractive: boolean
  continue?: boolean
  resume?: string | true
  fromPr?: string | boolean
  hasTeleport: boolean
  hasConnect: boolean
  hasSSH: boolean
  hasAssistant: boolean
  hasPool: boolean
  isCloudAttach: boolean
  headlessCloud: boolean
  headlessCloudPrint: boolean
  loneWordValue?: string
}

/** gold `iXe` @191760331 */
export function parseCloudSessionId(value: string): string | null {
  if (CLOUD_SESSION_ID_RE.test(value)) return value
  if (value.includes('/') && !/\s/.test(value)) {
    for (const part of value.split(/[/?#]/)) {
      if (CLOUD_SESSION_ID_RE.test(part)) return part
    }
  }
  return null
}

/** gold `I4` @179765162 */
export function isSelfHostedEnvironmentId(value: string | undefined): boolean {
  return value !== undefined && value.startsWith('ccpool_')
}

/** gold `Vl` @191780697 */
export function parseForwardHomeSettingsFlag(
  value: string | undefined,
): boolean | null | 'invalid' {
  switch (value) {
    case undefined:
      return null
    case 'true':
    case '1':
      return true
    case 'false':
    case '0':
      return false
    default:
      return 'invalid'
  }
}

/** gold `m8r` @188907xxx */
export function isHeadlessCloudSdkHost(flags: {
  print?: boolean | string
  initOnly?: boolean
  nonInteractive: boolean
  inputFormat?: string
  outputFormat?: string
  hasSdkUrl: boolean
}): boolean {
  return (
    !flags.print &&
    !flags.initOnly &&
    flags.nonInteractive &&
    !flags.hasSdkUrl &&
    flags.inputFormat === 'stream-json' &&
    flags.outputFormat === 'stream-json'
  )
}

/** gold `g8r` */
export function isHeadlessCloudPrintArm(flags: {
  print?: boolean | string
  initOnly?: boolean
  hasSdkUrl: boolean
  outputFormat?: string
}): boolean {
  return (
    Boolean(flags.print) &&
    !flags.initOnly &&
    !flags.hasSdkUrl &&
    flags.outputFormat !== 'stream-json'
  )
}

/** gold `A7e` */
export function quoteCloudArg(value: string): string {
  const truncated =
    value.length > CLOUD_ARG_QUOTE_MAX
      ? `${value.slice(0, CLOUD_ARG_QUOTE_MAX)}…`
      : value
  const quoted = tryQuoteShellArgs([truncated])
  return quoted.success ? quoted.quoted : JSON.stringify(truncated)
}

export function cloudSessionViewUrl(sessionId: string): string {
  const base = getRemoteSessionUrl(sessionId)
  return `${base}?${new URLSearchParams({ from: 'cli', m: '0' })}`
}

/** gold `hZn` @188907230 */
export function cloudCombineError(n: CloudCombineFlags): string | null {
  let flag = '--cloud'
  let reattach = `\n${CLOUD_REATTACH_HINT}`
  if (n.hasPool) {
    flag = '--environment'
    reattach = ''
  }
  if (n.print && !n.hasPool && !n.isCloudAttach && !n.headlessCloudPrint) {
    if (n.loneWordValue !== undefined) {
      return `Error: --cloud ${quoteCloudArg(n.loneWordValue)} is not a cloud session ID or URL.\nWith --print, --cloud sends the prompt to an existing cloud session: pass its ID (session_... or cse_...) or its claude.ai/code URL. To start a new cloud session from a description instead, drop --print.`
    }
    return `Error: ${flag} cannot be combined with --print.\nStarting a new cloud session with ${flag} is interactive only: drop --print, or drop ${flag} to run locally. To message an existing cloud session instead, pass its ID: \`claude -p "message" --cloud <session-id>\` (find IDs at claude.ai/code).`
  }
  if (
    n.nonInteractive &&
    !n.hasPool &&
    !n.isCloudAttach &&
    !n.headlessCloud &&
    !n.headlessCloudPrint
  ) {
    if (n.loneWordValue !== undefined) {
      return `Error: --cloud ${quoteCloudArg(n.loneWordValue)} is not a cloud session ID or URL.\nWithout an interactive terminal, --cloud can only send the prompt to an existing cloud session: pass its ID (session_... or cse_...) or its claude.ai/code URL. To start a new cloud session, run from a TTY.`
    }
    return `Error: ${flag} requires an interactive terminal.\nNon-interactive invocations (piped stdout, --init-only, --sdk-url) run locally and would silently ignore ${flag}. Drop ${flag}, or run from a TTY.`
  }
  if (n.continue) {
    return `Error: ${flag} cannot be combined with --continue.${reattach}`
  }
  if (n.hasConnect || n.hasSSH || n.hasAssistant || n.hasTeleport) {
    const other = n.hasConnect
      ? 'a cc:// connect URL'
      : n.hasSSH
        ? '`claude ssh`'
        : n.hasAssistant
          ? '`claude assistant`'
          : '--teleport'
    return `Error: ${flag} cannot be combined with ${other} — both select a remote backend; pick one.`
  }
  if (n.resume || n.fromPr) {
    const other = n.resume ? '--resume' : '--from-pr'
    return `Error: ${flag} cannot be combined with ${other}.${reattach}`
  }
  return null
}

/**
 * gold `os()` @191780828 — commander flags → cloud launch plan.
 * `cloudPrintEnabled` is gold `f8r()` (false). Headless SDK-host needs violin-wood.
 */
export async function parseCloudLaunch(
  e: CloudCliOptions,
  o: ParseCloudLaunchContext,
): Promise<ParseCloudLaunchResult> {
  const teleport = e.teleport ?? null
  const rawCloud = e.cloud ?? e.remote
  let remote: string | null = rawCloud === true ? '' : (rawCloud ?? null)
  let serveOnly = false
  if (e.attachServe !== undefined) {
    if (rawCloud !== undefined) {
      return {
        ok: false,
        error: 'Error: --attach-serve cannot be combined with --cloud/--remote',
      }
    }
    if (parseCloudSessionId(e.attachServe) === null) {
      return {
        ok: false,
        error: `Error: --attach-serve expects a session id (cse_...), got ${quoteCloudArg(e.attachServe)}`,
      }
    }
    remote = e.attachServe
    serveOnly = true
  }
  const cloudAttachId =
    typeof rawCloud === 'string'
      ? parseCloudSessionId(rawCloud)
      : serveOnly
        ? parseCloudSessionId(e.attachServe ?? '')
        : null
  const loneWordValue =
    typeof rawCloud === 'string' &&
    cloudAttachId === null &&
    !e.initOnly &&
    /^\s*\S+\s*$/.test(rawCloud)
      ? rawCloud
      : undefined

  let poolId: string | null = null
  let poolPromotedRemote = false
  let poolRef: string | null = null
  let poolOnBranch: string | null = null
  {
    const environment = e.environment ?? e.pool
    if (environment !== undefined) {
      if (!isSelfHostedEnvironmentId(environment)) {
        return {
          ok: false,
          error: `Error: --environment expects a self-hosted environment id (ccpool_...), got ${quoteCloudArg(environment)}`,
        }
      }
      if (e.resume || e.continue || teleport) {
        return {
          ok: false,
          error:
            'Error: --environment cannot be combined with --resume, --continue, or --teleport',
        }
      }
      if (e.initOnly || o.sessionId) {
        return {
          ok: false,
          error: `Error: --environment cannot be combined with ${e.initOnly ? '--init-only' : '--session-id'}`,
        }
      }
      if (cloudAttachId !== null) {
        return {
          ok: false,
          error:
            'Error: --environment creates a new session; it cannot be combined with --cloud <session_id|url>',
        }
      }
      if (
        (e.print || o.nonInteractive) &&
        typeof rawCloud === 'string' &&
        rawCloud.length > 0
      ) {
        return {
          ok: false,
          error:
            'Error: non-interactive --environment reads the prompt from the positional or stdin; drop --cloud/--remote <description>.',
        }
      }
      if ((e.print || o.nonInteractive) && o.outputFormat === 'stream-json') {
        return {
          ok: false,
          error:
            'Error: --environment does not support --output-format stream-json',
        }
      }
      if (
        typeof rawCloud === 'string' &&
        rawCloud.length > 0 &&
        typeof o.prompt === 'string' &&
        o.prompt.length > 0
      ) {
        return {
          ok: false,
          error:
            'Error: --environment with --cloud <description> cannot also take a positional prompt. Pass the task as the description, or drop --cloud.',
        }
      }
      poolId = environment
      if (remote === null || remote === '') {
        const prompt = typeof o.prompt === 'string' ? o.prompt : ''
        if (
          !(e.print || o.nonInteractive) &&
          parseCloudSessionId(prompt) !== null
        ) {
          return {
            ok: false,
            error:
              'Error: --environment creates a new session; it cannot be combined with a session id or url',
          }
        }
        remote = prompt
        poolPromotedRemote = true
      }
    }
    const ref = e.ref
    if (ref !== undefined) {
      if (poolId === null && remote === null) {
        return {
          ok: false,
          error: `Error: --ref sets the base branch for a cloud session; pass --cloud or --environment${e.project !== undefined ? ' — --project no longer starts cloud sessions' : ''}`,
        }
      }
      if (cloudAttachId !== null) {
        return {
          ok: false,
          error:
            'Error: --ref sets the base for a new cloud session; it cannot be combined with --cloud <session_id|url>',
        }
      }
      if (ref === '') {
        return {
          ok: false,
          error: 'Error: --ref requires a non-empty branch, tag, or SHA',
        }
      }
      poolRef = ref
    }
    const onBranch = e.onBranch
    if (onBranch !== undefined) {
      if (poolId === null && remote === null) {
        return {
          ok: false,
          error: `Error: --on-branch resumes work on a branch in a cloud session; pass --cloud or --environment${e.project !== undefined ? ' — --project no longer starts cloud sessions' : ''}`,
        }
      }
      if (cloudAttachId !== null) {
        return {
          ok: false,
          error:
            'Error: --on-branch resumes a branch in a new cloud session; it cannot be combined with --cloud <session_id|url>',
        }
      }
      if (poolRef !== null) {
        return {
          ok: false,
          error:
            "Error: --on-branch and --ref both set the cloud session's base branch; pass one or the other",
        }
      }
      if (onBranch === '') {
        return {
          ok: false,
          error: 'Error: --on-branch requires a non-empty branch name',
        }
      }
      poolOnBranch = onBranch
    }
  }

  let correlationId: string | null = null
  const sessionMetadataMap = new Map<string, string>()
  {
    const metaFlag =
      e.correlationId !== undefined
        ? '--correlation-id'
        : e.metadata && e.metadata.length > 0
          ? '--metadata'
          : undefined
    if (metaFlag !== undefined && poolId === null) {
      return {
        ok: false,
        error: `Error: ${metaFlag} requires --environment`,
      }
    }
    const id = e.correlationId
    if (id !== undefined) {
      if (!/^[\x21-\x2C\x2E-\x7E][\x21-\x7E]{0,511}$/.test(id)) {
        return {
          ok: false,
          error:
            'Error: --correlation-id must be 1-512 printable ASCII characters with no spaces and no leading "-"',
        }
      }
      correlationId = id
      // Official 2.1.328 (#641): `--correlation-id` is also stored in the
      // session metadata map so the orchestrator always receives it.
      sessionMetadataMap.set('correlation_id', id)
    }
    for (const rawEntry of e.metadata ?? []) {
      const match = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)*)=(.+)$/s.exec(rawEntry)
      const key = match?.[1]
      const value = match?.[2]
      if (key === undefined || value === undefined) {
        return {
          ok: false,
          error:
            'Error: --metadata takes key=value, as in --metadata size=large. A key is lower-case letters and digits with single "_" between them, and starts with a letter',
        }
      }
      if (sessionMetadataMap.has(key)) {
        return {
          ok: false,
          error: `Error: the label ${key} is given twice`,
        }
      }
      sessionMetadataMap.set(key, value)
    }
  }

  const violinWood = await (
    o.isViolinWoodEnabled ?? (async () => false)
  )().catch(() => false)
  const headlessCloud =
    remote !== null &&
    poolId === null &&
    isHeadlessCloudSdkHost({
      print: e.print,
      initOnly: e.initOnly,
      nonInteractive: o.nonInteractive,
      inputFormat: o.inputFormat,
      outputFormat: o.outputFormat,
      hasSdkUrl: o.hasSdkUrl,
    }) &&
    violinWood
  const cloudPrintEnabled = o.cloudPrintEnabled ?? false
  const headlessCloudPrint =
    cloudPrintEnabled &&
    remote !== null &&
    (typeof rawCloud !== 'string' || rawCloud.trim() !== '') &&
    poolId === null &&
    cloudAttachId === null &&
    loneWordValue === undefined &&
    isHeadlessCloudPrintArm({
      print: e.print,
      initOnly: e.initOnly,
      hasSdkUrl: o.hasSdkUrl,
      outputFormat: o.outputFormat,
    })
  if (
    headlessCloudPrint &&
    typeof rawCloud === 'string' &&
    rawCloud.trim() !== '' &&
    typeof o.prompt === 'string' &&
    o.prompt.trim() !== ''
  ) {
    return {
      ok: false,
      error: `Error: the task was given twice: as --cloud's value (${quoteCloudArg(rawCloud)}) and as the prompt. With --print, give it in one place; to name the session, use -n/--name.`,
    }
  }
  if (serveOnly && !headlessCloud) {
    return {
      ok: false,
      error:
        'Error: --attach-serve requires the serve-only headless launch (non-interactive, --input-format stream-json and --output-format stream-json) and an enabled headless cloud client; it never falls back to a plain attach',
    }
  }
  const forwardParsed = parseForwardHomeSettingsFlag(e.forwardHomeSettings)
  if (forwardParsed === 'invalid') {
    return {
      ok: false,
      error: `Error: --forward-home-settings takes true or false, not ${quoteCloudArg(String(e.forwardHomeSettings))}.`,
    }
  }
  const forwardHomeSettings = forwardParsed !== false
  const homeSettingsConsent = forwardParsed === true ? 'forward' : null
  if (
    forwardParsed !== null &&
    poolId === null &&
    remote === null &&
    cloudAttachId === null
  ) {
    return {
      ok: false,
      error:
        "Error: --forward-home-settings says whether this machine's settings go into a cloud session; pass --cloud (a new session, or one to attach to) or --environment",
    }
  }
  if (remote !== null) {
    const combined = cloudCombineError({
      print: e.print,
      nonInteractive: o.nonInteractive,
      continue: e.continue,
      resume: e.resume,
      fromPr: e.fromPr,
      hasTeleport: teleport !== null,
      hasConnect: o.hasConnect,
      hasSSH: o.hasSSH,
      hasAssistant: o.hasAssistant === true,
      hasPool: poolId !== null,
      isCloudAttach: cloudAttachId !== null,
      headlessCloud,
      headlessCloudPrint,
      loneWordValue,
    })
    if (combined) return { ok: false, error: combined }
  }

  let cloudDefault: CloudLaunchValue['cloudDefault'] = 'none'
  if (
    o.cloudSessionsByDefault &&
    remote === null &&
    cloudCombineError({
      print: e.print,
      nonInteractive: o.nonInteractive || Boolean(e.initOnly),
      continue: e.continue,
      resume: e.resume,
      fromPr: e.fromPr,
      hasTeleport: teleport !== null,
      hasConnect: o.hasConnect,
      hasSSH: o.hasSSH,
      hasAssistant: false,
      hasPool: false,
      isCloudAttach: false,
      headlessCloud: false,
      headlessCloudPrint: false,
    }) === null &&
    !o.sessionId
  ) {
    cloudDefault = 'applied'
  }
  if (cloudDefault === 'applied') remote = ''

  return {
    ok: true,
    value: {
      teleport,
      remote,
      cloudAttachId,
      poolId,
      poolPromotedRemote,
      poolRef,
      poolOnBranch,
      forwardHomeSettings,
      homeSettingsConsent,
      projectFlag: null,
      projectBrowse: null,
      projectForRemoteControl: false,
      correlationId,
      sessionMetadata:
        sessionMetadataMap.size > 0
          ? Object.fromEntries(sessionMetadataMap)
          : null,
      headlessCloud,
      headlessCloudPrint,
      serveOnly,
      cloudDefault,
      persistentVolume: false,
      monorepo: false,
    },
  }
}

export function isCloudRemoteLaunch(value: CloudLaunchValue): boolean {
  return (
    value.remote !== null ||
    value.cloudAttachId !== null ||
    value.poolId !== null ||
    value.poolPromotedRemote
  )
}

/** gold commander registration @192115985 — `--cloud` is public (not hideHelp). */
export function registerCloudCliOptions(program: {
  addOption: (option: Option) => unknown
}): void {
  program.addOption(new Option(CLOUD_OPTION_FLAGS, CLOUD_OPTION_HELP))
  program.addOption(
    new Option(
      '--forward-home-settings <true|false>',
      FORWARD_HOME_SETTINGS_HELP,
    )
      .choices(['true', 'false', '1', '0'])
      .hideHelp(),
  )
  program.addOption(
    new Option(
      '--remote [description|session_id|url]',
      REMOTE_ALIAS_HELP,
    ).hideHelp(),
  )
  program.addOption(
    new Option('--attach-serve <session_id>', ATTACH_SERVE_HELP).hideHelp(),
  )
  program.addOption(
    new Option('--environment <environment_id>', ENVIRONMENT_OPTION_HELP),
  )
  program.addOption(new Option('--pool <pool_id>', POOL_ALIAS_HELP).hideHelp())
  program.addOption(
    new Option('--correlation-id <id>', CORRELATION_ID_HELP).hideHelp(),
  )
  program.addOption(
    new Option(
      '--metadata <key=value>',
      "Label the session for the script that starts its machine (repeatable; requires --environment with a self-hosted environment's ID).",
    )
      .argParser((value: string, previous: string[] = []) => [
        ...previous,
        value,
      ])
      .hideHelp(),
  )
  program.addOption(new Option('--ref <ref>', REF_OPTION_HELP).hideHelp())
  program.addOption(
    new Option('--on-branch <branch>', ON_BRANCH_OPTION_HELP).hideHelp(),
  )
}

/** densable `Moe` @196051102 — HIPAA / non-firstParty / org policy. */
export function isCloudEgressAllowed(): boolean {
  return cloudEgressDenyReason() === undefined
}

/** densable `sZe` @196051134 */
export function cloudEgressDenyReason(): 'egress' | 'policy_org' | undefined {
  if (isEssentialTrafficOnly() || getAPIProvider() !== 'firstParty') {
    return 'egress'
  }
  if (!isRemotePolicyAllowed('allow_remote_sessions')) {
    return 'policy_org'
  }
  return undefined
}

/** densable `RJ` @191773300 — `cse_` → `session_`, clip 128. */
export function formatCloudSessionId(sessionId: string): string {
  return toCompatSessionId(sessionId).slice(0, 128)
}

/** densable `gn` @176416392 — tengu_feature_bad feature_name + error_code. leftover `Yo` compositor CALLs this. */
export function logRemoteHeadlessFeatureBad(
  errorCode: string,
  extra?: Record<string, string>,
): void {
  logEvent('tengu_feature_bad', {
    feature_name:
      'remote_headless_session' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    error_code:
      errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(extra
      ? Object.fromEntries(
          Object.entries(extra).map(([k, v]) => [
            k,
            v as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ]),
        )
      : {}),
  })
}
