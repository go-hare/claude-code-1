/**
 * densable 2.1.289 DesignSync (`Ze` / `rUt`).
 * `call` runs `ne` (`dispatchDesignSync`) against toolState.get(oH).
 */
import { lstat, stat } from 'fs/promises'
import { join, resolve } from 'path'
import {
  buildTool,
  resolveToolUseContext,
  type ToolDef,
  type ToolDeps,
  type Tools,
  type ValidationResult,
} from 'src/Tool.js'
import type { MCPServerConnection } from 'src/services/mcp/types.js'
import type { PermissionResult } from 'src/types/permissions.js'
import { isArtifactToolRegistered } from 'src/utils/artifactUrl.js'
import { getCwd } from 'src/utils/cwd.js'
import { logForDebugging } from 'src/utils/debug.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { AbortError, errorMessage, isENOENT } from 'src/utils/errors.js'
import { findGitRoot } from 'src/utils/git.js'
import { getPlatform } from 'src/utils/platform.js'
import { isPolicyLimitsAllowed } from 'src/utils/policyLimitsCore.js'
import { isEssentialTrafficOnly } from 'src/utils/privacyLevel.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { isHipaaPolicy } from 'src/utils/midConversationSystem.js'
import {
  isDesignLoginRemote,
  isDesignOAuthClientConfigured,
  runDesignOAuthFlow,
} from 'src/services/oauth/designOauthCore.js'
import {
  DESIGN_CONSENT_BIT,
  designConsentNoPromptMessage,
  designConsentNotShownMessage,
  getDesignConsentPrompt,
  missingDesignConsentBit,
  postDesignConsent,
  resolveDesignAccessToken,
} from 'src/services/designConsent.js'
import {
  designSessionState,
  normalizePath,
  writeDesignConsentBit,
} from 'src/services/designProjectGrant.js'
import { DesignAuthError, asRecord } from './api.js'
import {
  dispatchDesignSync,
  isDesignPlanGlob,
  resolveDesignSyncLocalDir,
  type DesignSyncResult,
} from './dispatch.js'
import {
  DESIGN_SYNC_FIELD_RULES,
  DESIGN_SYNC_SEARCH_HINT,
  DESIGN_SYNC_TOOL_NAME,
  describeDesignSyncTool,
  designSyncFacingName,
  designSyncUseLabel,
  getDesignSyncInputSchema,
  getDesignSyncOutputSchema,
  plural,
  shortDesignProjectId,
  type DesignSyncInput,
} from './prompt.js'

const inputSchema = getDesignSyncInputSchema
const outputSchema = getDesignSyncOutputSchema
type Input = DesignSyncInput

const INTERACTIVE_MODES = new Set(['default', 'acceptEdits', 'auto'])

export class DesignSyncPreconditionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DesignSyncPreconditionError'
  }
}

/** Gold `re`. */
export function designSyncPreconditionMessage(
  reason: string,
  opts?: { isNonInteractiveSession?: boolean },
): string {
  switch (reason) {
    case 'needs_design_login':
      if (opts?.isNonInteractiveSession) {
        return 'DesignSync needs design-system authorization, and /design-login cannot run in this non-interactive session. Ask the user to run /design-login once from an interactive Claude Code session on this machine — headless and SDK runs here then reuse that authorization. If this is claude.ai/code, ask them instead to use Claude Design\'s "Send to Claude Code Web" (which seeds the project into the workspace) or to provide the project files directly.'
      }
      return 'DesignSync needs design-system authorization. Run /design-login to authorize it with your claude.ai account — this works even when this session authenticates with an API key or a provider token.'
    case 'design_refresh_failed':
      if (opts?.isNonInteractiveSession) {
        return 'Could not refresh the design access token (transient error). Retry shortly; if the error persists, the stored credential needs re-authorization from an interactive Claude Code terminal (not available here).'
      }
      return 'Could not refresh the design access token (transient error). Retry shortly, or run /design-login to re-authorize.'
    case 'wrong_provider':
      return 'DesignSync is only available with claude.ai authentication. It is not supported through Bedrock, Vertex, or other third-party providers.'
    case 'essential_traffic_only':
      return 'DesignSync is unavailable while nonessential network traffic is restricted (CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set). Unset it to use /design-sync.'
    default:
      return reason
  }
}

type TokenOpts = {
  signal: AbortSignal
  isNonInteractiveSession: boolean
  permissionMode?: string
  askReachesUser: boolean
}

/**
 * Gold `je`. Token resolution is `resolveDesignAccessToken` (Vit/f).
 * The interactive branch calls `runDesignOAuthFlow` (jZt).
 */
async function designSyncAccessToken(
  credentials: unknown,
  opts: TokenOpts,
): Promise<string> {
  if (getAPIProvider() !== 'firstParty') {
    throw new DesignSyncPreconditionError(
      designSyncPreconditionMessage('wrong_provider'),
    )
  }
  if (isEssentialTrafficOnly()) {
    throw new DesignSyncPreconditionError(
      designSyncPreconditionMessage('essential_traffic_only'),
    )
  }
  const token = await resolveDesignAccessToken(credentials)
  if (token) return token
  if (
    opts.askReachesUser &&
    !opts.isNonInteractiveSession &&
    opts.permissionMode !== undefined &&
    INTERACTIVE_MODES.has(opts.permissionMode)
  ) {
    const login = await runDesignOAuthFlow(opts.signal)
    if (login.ok) return login.accessToken
    throw new DesignSyncPreconditionError(
      `DesignSync needs design-system authorization. ${login.message}`,
    )
  }
  throw new DesignSyncPreconditionError(
    designSyncPreconditionMessage('needs_design_login', {
      isNonInteractiveSession: opts.isNonInteractiveSession,
    }),
  )
}

function redactOauthToken(message: string, token: string): string {
  if (!token) return message
  return message.split(token).join('[redacted-oauth-token]')
}

function attachTelemetry(error: Error, telemetry: string): void {
  Object.assign(error, { telemetryMessage: telemetry })
}

/** Gold `ee` — the approval card can reach a person. */
function consentAskCanReachUser(deps: ToolDeps): boolean {
  if (deps.isNonInteractiveSession) return false
  let mode: string | undefined
  let bypassAvailable = false
  try {
    const perms = deps.permissions()
    mode = perms?.mode
    bypassAvailable = perms?.isBypassPermissionsModeAvailable === true
  } catch {
    return false
  }
  if (mode === 'bypassPermissions') return false
  if (mode === 'plan' && bypassAvailable) return false
  return true
}

function permissionMode(deps: ToolDeps): string | undefined {
  try {
    return deps.permissions()?.mode
  } catch {
    return undefined
  }
}

function authBodyError(error: DesignAuthError): string | undefined {
  const code = asRecord(error.body)?.error
  return typeof code === 'string' ? code : undefined
}

/** Gold `Ie` + `FPt`. */
function consentBitFromAuthError(error: unknown): string | null {
  if (!(error instanceof DesignAuthError) || error.status !== 403) return null
  const body = asRecord(error.body)
  if (body?.error !== 'needs_consent') return null
  const consent = body.consent
  if (consent !== DESIGN_CONSENT_BIT) return null
  return consent
}

const LOGIN_BANNER =
  "DesignSync needs design-system authorization for your claude.ai account. Approving opens your browser to authorize access to your org's design-system projects — this session's own authentication is not changed."

async function designLoginBanner(credentials: unknown): Promise<string | null> {
  if (getAPIProvider() !== 'firstParty' || isEssentialTrafficOnly()) {
    return null
  }
  if (!isDesignOAuthClientConfigured() || isDesignLoginRemote()) return null
  const token = await resolveDesignAccessToken(credentials)
  if (token) return null
  return LOGIN_BANNER
}

type Stamped = Input & {
  __consentBitShown?: string | null
  __consentAskCanReachUser?: boolean
}

function missingFields(input: Input): string[] {
  const rules = DESIGN_SYNC_FIELD_RULES[input.method]
  const absent = rules.present.filter(key => input[key] === undefined)
  const empty = rules.nonEmpty.filter(key => {
    const value = input[key]
    return value === undefined || (Array.isArray(value) && value.length === 0)
  })
  return [...absent, ...empty]
}

export const DesignSyncTool = buildTool({
  name: DESIGN_SYNC_TOOL_NAME,
  searchHint: DESIGN_SYNC_SEARCH_HINT,
  shouldDefer: true,
  backgrounding: 'never',
  maxResultSizeChars: 300_000,
  isEnabled() {
    // Gold DD: sn("allow_design_sync"), then not essential-traffic, then firstParty.
    // HIPAA env is the local stand-in for that key's deniedUnder: ['hipaa'].
    if (!isPolicyLimitsAllowed('allow_design_sync')) return false
    if (isHipaaPolicy()) return false
    if (isEssentialTrafficOnly()) return false
    return getAPIProvider() === 'firstParty'
  },
  isConcurrencySafe() {
    return false
  },
  isReadOnly(input: Input) {
    return (
      input.method === 'list_projects' ||
      input.method === 'get_project' ||
      input.method === 'list_files' ||
      input.method === 'get_file' ||
      input.method === 'report_validate'
    )
  },
  isDestructive(input: Input) {
    return (
      input.method === 'write_files' ||
      input.method === 'delete_files' ||
      input.method === 'unregister_assets'
    )
  },
  get inputSchema() {
    return inputSchema()
  },
  get outputSchema() {
    return outputSchema()
  },
  async description() {
    return describeDesignSyncTool(isArtifactToolRegistered())
  },
  async prompt() {
    return describeDesignSyncTool(isArtifactToolRegistered())
  },
  userFacingName(input?: Partial<Input>) {
    return designSyncFacingName(input)
  },
  getToolUseSummary(input?: Partial<Input>) {
    return input?.method ? designSyncUseLabel(input) : null
  },
  toAutoClassifierInput(input: Input) {
    if (input.method === 'finalize_plan') {
      const list = (paths?: string[]) => {
        const rows = paths ?? []
        if (rows.length <= 50) return rows.join(', ')
        return `${rows.length} paths (too many to list here; the user's permission prompt shows the full list)`
      }
      const folder = resolve(getCwd(), input.localDir ?? '.')
      return `project ${input.projectId ?? '?'} from ${folder}: write ${list(input.writes)}; delete ${list(input.deletes)}`
    }
    if (input.method === 'create_project') {
      return `create project "${input.name ?? '?'}"`
    }
    return input.method
  },
  renderToolUseMessage(input: Partial<Input>) {
    if (input.method === 'finalize_plan') {
      return shortDesignProjectId(input.projectId)
    }
    return designSyncUseLabel(input)
  },
  create(deps: ToolDeps) {
    return {
      async validateInput(input: Input): Promise<ValidationResult> {
        const missing = missingFields(input)
        if (missing.length > 0) {
          return {
            result: false,
            message: `${input.method} requires: ${missing.join(', ')}.`,
            errorCode: 1,
          }
        }
        if (
          input.method === 'finalize_plan' &&
          (input.writes?.length ?? 0) === 0 &&
          (input.deletes?.length ?? 0) === 0
        ) {
          return {
            result: false,
            message: 'finalize_plan needs at least one write or delete path.',
            errorCode: 1,
          }
        }
        if (input.method === 'write_files') {
          for (const file of input.files ?? []) {
            const hasData = file.data !== undefined
            const hasLocal = file.localPath !== undefined
            if (hasData === hasLocal) {
              return {
                result: false,
                message: `Each file needs exactly one of "data" or "localPath" (offending path: ${file.path}).`,
                errorCode: 1,
              }
            }
            if (hasLocal && file.encoding !== undefined) {
              return {
                result: false,
                message: `"encoding" only applies to inline "data"; localPath files are encoded automatically (offending path: ${file.path}).`,
                errorCode: 1,
              }
            }
          }
        }
        return { result: true }
      },
      async checkPermissions(
        input: Input,
        callCtx,
      ): Promise<PermissionResult<Input>> {
        const ctx = resolveToolUseContext(deps, callCtx)
        const state = designSessionState(ctx)
        const shown = await missingDesignConsentBit(state, deps.credentials)
        const ask = consentAskCanReachUser(deps)
        const stamped = {
          ...input,
          __consentBitShown: shown,
          __consentAskCanReachUser: ask,
        } as Input
        const consentLine = shown !== null ? getDesignConsentPrompt() : null
        const loginLine = await designLoginBanner(deps.credentials)
        const banner =
          [consentLine, loginLine].filter(line => line !== null).join('\n\n') ||
          null
        if (
          banner &&
          input.method !== 'finalize_plan' &&
          input.method !== 'create_project' &&
          input.method !== 'report_validate'
        ) {
          const reason = [
            consentLine
              ? 'design agent consent — approving records a server-side grant for Claude agents to write your design projects'
              : null,
            loginLine
              ? 'design login — approving opens a browser OAuth consent and stores a design credential'
              : null,
          ]
            .filter(part => part !== null)
            .join('; ')
          return {
            behavior: 'ask',
            message: banner,
            updatedInput: stamped,
            localDisplayOnly: true,
            decisionReason: {
              type: 'safetyCheck',
              reason: reason || 'design credential prompt',
              classifierApprovable: false,
            },
          }
        }
        if (input.method === 'finalize_plan') {
          const writes = (input.writes ?? []).map(normalizePath)
          const deletes = (input.deletes ?? []).map(normalizePath)
          let localDir: string
          try {
            localDir = await resolveDesignSyncLocalDir(input.localDir)
          } catch (error) {
            return {
              behavior: 'deny',
              message: `localDir does not exist or is not accessible: ${input.localDir ?? getCwd()} (${errorMessage(error)})`,
              decisionReason: {
                type: 'safetyCheck',
                reason: 'localDir not found',
                classifierApprovable: false,
              },
            }
          }
          const writeGlobs = writes.filter(isDesignPlanGlob)
          const writeLiterals = writes.filter(path => !isDesignPlanGlob(path))
          const deleteGlobs = deletes.filter(isDesignPlanGlob)
          const deleteLiterals = deletes.filter(path => !isDesignPlanGlob(path))
          const found = await Promise.all(
            writeLiterals.map(async path => {
              try {
                await stat(resolve(localDir, path))
                return true
              } catch {
                return false
              }
            }),
          )
          const missing = writeLiterals.filter((_path, index) => !found[index])
          const typo =
            writeLiterals.length - missing.length > 0 && missing.length > 0
              ? `⚠ ${missing.length} of ${writeLiterals.length} literal write ${plural(writeLiterals.length, 'path')} not found under localDir — expected if they use a different localPath or inline data, otherwise check for a typo: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? `, … and ${missing.length - 5} more` : ''}`
              : null
          const lines = [
            banner,
            `To project: ${shortDesignProjectId(input.projectId)}`,
            `From folder: ${localDir}`,
            writeLiterals.length > 0
              ? `Upload ${writeLiterals.length} ${plural(writeLiterals.length, 'file')}: ${writeLiterals.join(', ')}`
              : null,
            writeGlobs.length > 0
              ? `Upload files matching: ${writeGlobs.join(', ')}`
              : null,
            typo,
            deleteLiterals.length > 0
              ? `Delete ${deleteLiterals.length} ${plural(deleteLiterals.length, 'file')}: ${deleteLiterals.join(', ')}`
              : null,
            deleteGlobs.length > 0
              ? `Delete files matching: ${deleteGlobs.join(', ')}`
              : null,
          ].filter(line => line !== null)
          return {
            behavior: 'ask',
            message: lines.join('\n'),
            updatedInput: { ...stamped, localDir } as Input,
            localDisplayOnly: true,
            decisionReason: {
              type: 'safetyCheck',
              reason: banner
                ? 'Approving also grants Claude ongoing write access to your design projects.'
                : 'Review what will be uploaded before continuing.',
              classifierApprovable: false,
            },
          }
        }
        if (input.method === 'create_project') {
          const lines = [
            banner,
            `Create design-system project "${input.name ?? '?'}" on claude.ai/design. The new project will be visible to your whole org (server default — you can change this from the Share menu after creation).`,
          ].filter(line => line !== null)
          return {
            behavior: 'ask',
            message: lines.join('\n'),
            updatedInput: stamped,
            localDisplayOnly: true,
            decisionReason: {
              type: 'safetyCheck',
              reason: banner
                ? 'Approving also grants Claude ongoing write access to your design projects.'
                : 'This creates a new project on your claude.ai account.',
              classifierApprovable: false,
            },
          }
        }
        return { behavior: 'allow', updatedInput: stamped }
      },
      async call(input: Input, callCtx) {
        if (input.method === 'report_validate') {
          return { data: { method: 'report_validate' } }
        }
        const signal = callCtx.signal
        const stamped = input as Stamped
        const ctx = resolveToolUseContext(deps, callCtx)
        const state = designSessionState(ctx)
        const shown = stamped.__consentBitShown ?? null
        const askStamp = stamped.__consentAskCanReachUser === true
        const askNow = askStamp && consentAskCanReachUser(deps)
        let token = ''
        try {
          token = await designSyncAccessToken(deps.credentials, {
            signal,
            isNonInteractiveSession: deps.isNonInteractiveSession,
            permissionMode: permissionMode(deps),
            askReachesUser: askStamp,
          })
          if (shown !== null && askNow && input.method === 'finalize_plan') {
            await postDesignConsent(state, deps.credentials).catch(error => {
              logForDebugging(
                `Proactive design consent POST for finalize_plan failed (${errorMessage(error)}); the next RPC call's 403 intercept will retry.`,
              )
            })
          }
          let result: DesignSyncResult
          try {
            result = await dispatchDesignSync(state, input, token, signal)
            // A successful non-finalize RPC is not a server grant. Recording the
            // bit locally first makes the next checkPermissions leave `shown`
            // empty, so a later 403 takes the not-shown path and never POSTs.
            if (shown !== null && askNow && input.method !== 'finalize_plan') {
              await postDesignConsent(state, deps.credentials).catch(error => {
                logForDebugging(
                  `Design consent POST after ${input.method} failed (${errorMessage(error)}); the next call can still show the bit and retry on 403.`,
                )
              })
            }
          } catch (error) {
            const bit = consentBitFromAuthError(error)
            if (bit === null) {
              if (
                (error instanceof DesignAuthError &&
                  authBodyError(error) === 'insufficient_scope') ||
                (error instanceof DesignAuthError && error.status === 401)
              ) {
                throw new DesignSyncPreconditionError(
                  designSyncPreconditionMessage('needs_design_login', {
                    isNonInteractiveSession: deps.isNonInteractiveSession,
                  }),
                )
              }
              throw error
            }
            if (bit !== shown) {
              writeDesignConsentBit(state, bit, false)
              throw new DesignSyncPreconditionError(
                designConsentNotShownMessage(),
              )
            }
            if (!askNow) {
              writeDesignConsentBit(state, bit, false)
              throw new DesignSyncPreconditionError(
                designConsentNoPromptMessage(),
              )
            }
            await postDesignConsent(state, deps.credentials)
            result = await dispatchDesignSync(state, input, token, signal)
          }
          return { data: result }
        } catch (error) {
          if (signal.aborted) throw new AbortError()
          const message = redactOauthToken(errorMessage(error), token)
          const telemetry =
            error instanceof DesignAuthError
              ? error.telemetryMessage
              : 'DesignSync tool call failed'
          if (error instanceof DesignSyncPreconditionError) {
            const wrapped = new DesignSyncPreconditionError(message)
            attachTelemetry(wrapped, telemetry)
            throw wrapped
          }
          const wrapped = new Error(message)
          attachTelemetry(wrapped, telemetry)
          throw wrapped
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: JSON.stringify(output),
    }
  },
} satisfies ToolDef<ReturnType<typeof inputSchema>, DesignSyncResult>)

/**
 * Official 2.1.334 #553 (`chunk-m2hmr4re.js`):
 * Explains in plain words why a session cannot publish a design system to a
 * Design System artifact on claude.ai, and resolves the publish route (working
 * with telemetry off as well, since `/design-sync` does not require telemetry
 * or GrowthBook feature flags to publish).
 */
export type DesignSyncNoArtifactReason =
  | 'cloud_session'
  | 'organization_denied'
  | 'driven_from_elsewhere'
  | 'built_in_files_off'
  | 'no_artifact_tool'
  | 'tools_not_usable_yet'
  | 'tools_absent'

export type DesignSyncArtifactCapabilities = {
  inCloud: boolean
  isDrivenFromElsewhere: boolean
  organizationDeniedArtifacts?: boolean
  hasTools: boolean
  isConnecting: boolean
  hasBuiltIn: boolean
  hasArtifactTool?: boolean
  mayHaveTypesIfStartedNow: boolean
  toolSet: 'mcp' | 'builtin' | null
  artifactToolName?: string
  artifactsServerName?: string
}

export type DesignSyncRoadResult =
  | { to: 'artifact'; toolSet: 'mcp' | 'builtin' }
  | { to: 'nowhere'; prompt: string; reason?: DesignSyncNoArtifactReason }
  | {
      to: 'standalone'
      whyNoArtifact: string
      reason: DesignSyncNoArtifactReason
    }

export function explainDesignSyncNoArtifactReason(
  caps: Pick<
    DesignSyncArtifactCapabilities,
    | 'inCloud'
    | 'isDrivenFromElsewhere'
    | 'organizationDeniedArtifacts'
    | 'hasTools'
    | 'hasBuiltIn'
    | 'hasArtifactTool'
    | 'artifactToolName'
    | 'artifactsServerName'
  >,
): { why: string; reason: DesignSyncNoArtifactReason } {
  const artifactToolName = caps.artifactToolName ?? 'Artifact'
  const artifactsServerName = caps.artifactsServerName ?? 'claude-artifacts'

  if (caps.inCloud && !caps.isDrivenFromElsewhere) {
    return {
      reason: 'cloud_session',
      why: "This is a cloud session, and /design-sync publishes to an artifact only from a Claude Code session on the user's own machine, where it acts as them and they answer its questions. They can run /design-sync there.",
    }
  }
  if (caps.organizationDeniedArtifacts) {
    return {
      reason: 'organization_denied',
      why: "The user's organization does not allow artifacts in Claude Code. Neither a new session nor any setting they can change in Claude Code will change that.",
    }
  }
  if (caps.isDrivenFromElsewhere) {
    return {
      reason: 'driven_from_elsewhere',
      why: 'This session is driven from elsewhere, over Remote Control or by a remote runner, and /design-sync publishes to an artifact only from a session that the user works in directly, on their own machine. They can run /design-sync there.',
    }
  }
  if (caps.hasBuiltIn) {
    return {
      reason: 'built_in_files_off',
      why: `The ${artifactToolName} tool is in this session, but it can't publish to a Design System artifact, and starting a new session won't change that. There are two likely causes: Design System artifacts aren't switched on for their account yet, or their environment sets CLAUDE_CODE_ARTIFACT_MULTI_FILE, CLAUDE_CODE_ARTIFACT_TYPES or CLAUDE_CODE_ARTIFACT_TYPE_CATALOG to 0. If you can tell which applies, say so.`,
    }
  }
  if (caps.hasArtifactTool === false) {
    return {
      reason: 'no_artifact_tool',
      why: `The ${artifactToolName} tool, which /design-sync publishes with, is not available in this session. As a rule it is available in a session on the user's own machine (not \`claude -p\` or the SDK, unless CLAUDE_CODE_ARTIFACT=1 is set) that is signed in with claude.ai on a paid plan, has Artifacts on in /config, has no /permissions rule that denies the tool, and whose organization allows artifacts. Once that holds, they can start a new session and run /design-sync again; if it all holds already, the cause is a rarer one that this list leaves out.`,
    }
  }
  if (caps.hasTools) {
    return {
      reason: 'tools_not_usable_yet',
      why: `The ${artifactsServerName} server is connected and its tools are here, but this session cannot publish files from this machine through them yet. /mcp and /permissions show nothing wrong. They can start a new session and run /design-sync again; if that session can't publish either, the cause is most likely on Anthropic's side.`,
    }
  }
  return {
    reason: 'tools_absent',
    why: `The tools /design-sync publishes with are missing. Point them to /mcp, which shows whether the ${artifactsServerName} server is connected, and to /permissions, where a rule may deny one of its tools.`,
  }
}

/**
 * Official 2.1.334 #553 (`Dt` in `chunk-m2hmr4re.js`): resolve whether
 * `/design-sync` publishes to an artifact (works with telemetry off too),
 * stops with a clear explanation when `.design-sync/artifact.json` is present,
 * or falls back to standalone mode with `whyNoArtifact`.
 */
export function resolveDesignSyncRoad(
  caps: DesignSyncArtifactCapabilities,
  opts?: { hasRepoArtifactJson?: boolean },
): DesignSyncRoadResult {
  const artifactToolName = caps.artifactToolName ?? 'Artifact'
  if (caps.toolSet !== null) {
    return { to: 'artifact', toolSet: caps.toolSet }
  }
  if (caps.isConnecting) {
    return {
      to: 'nowhere',
      prompt:
        "Claude Code is still connecting to the server that /design-sync uses to publish artifacts. Tell the user that, and ask them to wait about a minute, then run /design-sync again in this session. Tell them not to start a new session, because that restarts the connection and they'd have to wait again. Do nothing else.",
    }
  }
  if (caps.hasBuiltIn && caps.mayHaveTypesIfStartedNow) {
    return {
      to: 'nowhere',
      prompt: `/design-sync publishes to a Design System artifact on claude.ai with the ${artifactToolName} tool. In this session that tool can't make a Design System artifact or publish files to one. Claude Code checks what this tool can do only once, when it starts, using settings from Anthropic that may not have reached it yet. Tell the user this in plain words, and ask them to start a new session and run /design-sync again. In a terminal, /clear doesn't restart Claude Code, so they need to exit and start it again. If they say /design-sync has stopped at this point before, add that the cause is most likely on Anthropic's side. Change nothing, and sync nowhere else.`,
    }
  }
  const { why, reason } = explainDesignSyncNoArtifactReason(caps)
  if (opts?.hasRepoArtifactJson) {
    return {
      to: 'nowhere',
      reason,
      prompt: `This repo syncs its design system to a Design System artifact on claude.ai (it has a \`.design-sync/artifact.json\`, or one that cannot be checked), and this session cannot publish to one. ${why} Tell the user all of this in plain words. Change nothing, and sync nowhere else.`,
    }
  }
  return { to: 'standalone', whyNoArtifact: why, reason }
}

/** Gold `L8e` & `Nql` (`chunk-hw3dqx48.js`) for standalone fallback preface. */
export const DESIGN_SYNC_STANDALONE_CLOSURE_NOTICE =
  'Standalone Claude Design (claude.ai/design) closes by December 14, 2026. Claude Design now lives in Claude.'
export const DESIGN_SYNC_STANDALONE_FALLBACK_NOTICE =
  'This session can’t publish your design system to Claude, so this sync goes to standalone Claude Design.'

const DESIGN_SYNC_REQUIRED_MCP_TOOLS = [
  'list_types',
  'create_from_type',
  'list_files',
  'write_files',
  'publish_files',
] as const

const ARTIFACT_BUILTIN_TOOL_NAME = 'Artifact'
const CLAUDE_ARTIFACTS_SERVER = 'claude-artifacts'

function isEnvExplicitlyFalse(value: string | undefined): boolean {
  if (value === undefined) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '0' || normalized === 'false' || normalized === 'no'
}

/**
 * Official 2.1.334 `A(tools, mcpClients)` (`chunk-m2hmr4re.js`):
 * Inspect session tools, MCP clients, and env flags to compute artifact
 * publishing capabilities for `/design-sync`.
 */
export function inspectDesignSyncArtifactCapabilities(input: {
  tools?: Tools
  mcpClients?: readonly MCPServerConnection[]
  isConnecting?: boolean
  organizationDeniedArtifacts?: boolean
  env?: NodeJS.ProcessEnv
}): DesignSyncArtifactCapabilities {
  const env = input.env ?? process.env
  const tools = input.tools ?? []
  const mcpClients = input.mcpClients ?? []

  const inCloud = isEnvTruthy(env.CLAUDE_CODE_REMOTE)
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT
  const isDrivenFromElsewhere =
    isEnvTruthy(env.CLAUDE_CODE_REMOTE_CONTROL) ||
    entrypoint === 'remote' ||
    entrypoint === 'remote_desktop' ||
    entrypoint === 'remote_mobile'

  const artifactClients =
    inCloud || isDrivenFromElsewhere
      ? []
      : mcpClients.filter(c => c.name === CLAUDE_ARTIFACTS_SERVER)

  const isConnecting =
    input.isConnecting ?? artifactClients.some(c => c.type === 'pending')

  const hasMcpConnected = artifactClients.some(c => c.type === 'connected')
  const hasTools =
    hasMcpConnected &&
    DESIGN_SYNC_REQUIRED_MCP_TOOLS.every(reqName =>
      tools.some(
        t =>
          t.mcpInfo?.serverName === CLAUDE_ARTIFACTS_SERVER &&
          t.mcpInfo.toolName === reqName,
      ),
    )

  const orgDenied = input.organizationDeniedArtifacts === true
  const hasBuiltIn =
    !inCloud &&
    !isDrivenFromElsewhere &&
    !orgDenied &&
    tools.some(t => t.name === ARTIFACT_BUILTIN_TOOL_NAME && !t.isMcp)

  const builtinFlagsOff =
    isEnvExplicitlyFalse(env.CLAUDE_CODE_ARTIFACT_MULTI_FILE) ||
    isEnvExplicitlyFalse(env.CLAUDE_CODE_ARTIFACT_TYPES) ||
    isEnvExplicitlyFalse(env.CLAUDE_CODE_ARTIFACT_TYPE_CATALOG)

  const toolSet: 'mcp' | 'builtin' | null = hasTools
    ? 'mcp'
    : !isConnecting && hasBuiltIn && !builtinFlagsOff
      ? 'builtin'
      : null

  return {
    inCloud,
    isDrivenFromElsewhere,
    organizationDeniedArtifacts: orgDenied,
    hasTools,
    isConnecting,
    hasBuiltIn,
    hasArtifactTool: hasBuiltIn || hasTools,
    mayHaveTypesIfStartedNow: false,
    toolSet,
    artifactToolName: ARTIFACT_BUILTIN_TOOL_NAME,
    artifactsServerName: CLAUDE_ARTIFACTS_SERVER,
  }
}

/**
 * Official 2.1.334 `Dt` `.design-sync/artifact.json` check (`chunk-m2hmr4re.js`):
 * Returns true if any candidate directory contains `.design-sync/artifact.json`
 * or has a `.design-sync` entry that is a symlink / unreadable (cannot be safely
 * checked, so `/design-sync` stops rather than syncing elsewhere).
 */
export async function hasDesignSyncRepoArtifactJson(
  candidateDirs: readonly string[],
): Promise<boolean> {
  for (const dir of new Set(candidateDirs)) {
    const dsDir = join(dir, '.design-sync')
    try {
      const dirStat = await lstat(dsDir)
      if (dirStat.isSymbolicLink()) {
        logForDebugging(
          `[design-sync] ${dsDir} is a link, or cannot be told from one, so nothing is looked for in it`,
        )
        return true
      }
      if (getPlatform() === 'windows' && !dirStat.isDirectory()) {
        return true
      }
      await lstat(join(dsDir, 'artifact.json'))
      return true
    } catch (err) {
      if (isENOENT(err)) {
        continue
      }
      logForDebugging(
        `[design-sync] could not look for .design-sync/artifact.json in ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      )
      return true
    }
  }
  return false
}

/**
 * Official 2.1.334 #553 (`Dt` end-to-end): inspect capabilities + repo
 * `.design-sync/artifact.json` across `cwd` and git root, and resolve the road.
 */
export async function resolveDesignSyncRoadForSession(input: {
  tools?: Tools
  mcpClients?: readonly MCPServerConnection[]
  isConnecting?: boolean
  organizationDeniedArtifacts?: boolean
  cwd: string
  gitRoot?: string | null
  env?: NodeJS.ProcessEnv
}): Promise<DesignSyncRoadResult> {
  const caps = inspectDesignSyncArtifactCapabilities({
    tools: input.tools,
    mcpClients: input.mcpClients,
    isConnecting: input.isConnecting,
    organizationDeniedArtifacts: input.organizationDeniedArtifacts,
    env: input.env,
  })
  if (caps.toolSet !== null || caps.isConnecting) {
    return resolveDesignSyncRoad(caps)
  }
  const gitRoot =
    input.gitRoot !== undefined ? input.gitRoot : findGitRoot(input.cwd)
  const dirs = gitRoot ? [input.cwd, gitRoot] : [input.cwd]
  const hasRepoArtifactJson = await hasDesignSyncRepoArtifactJson(dirs)
  return resolveDesignSyncRoad(caps, { hasRepoArtifactJson })
}
