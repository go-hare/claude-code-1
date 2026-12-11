/**
 * densable Artifact tool (2.1.239) — official name `Artifact`.
 *
 * isEnabled: densable `nDa(), ASe()` plus tip cloud-artifacts upload surface.
 * Actions: list | read | comments | reply | resolve | live-edit | tip upload.
 */
import { createHash } from 'crypto'
import { constants as fsConstants } from 'fs'
import { lstat, open, realpath } from 'fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import type {
  Tool,
  ToolDef,
  ToolDeps,
  ToolResultBlockParam,
  ToolUseContext,
} from 'src/Tool.js'
import { buildTool, resolveToolUseContext } from 'src/Tool.js'
import { detectLineEndingsForString } from 'src/utils/fileRead.js'
import {
  isArtifactEnvForceEnabled,
  isArtifactSdkDefaultAllowed,
  isArtifactToolDisabled,
} from 'src/utils/artifactGates.js'
import { AbortError } from 'src/utils/errors.js'
import { expandPath, isDeviceOrNtNamespacePath } from 'src/utils/path.js'
import {
  type ArtifactInput,
  type InputSchema,
  inputSchema,
} from './artifactInputSchemas.js'
import {
  maybeLogArtifactDisabledSession,
  artifactViewerUrlFor,
  parseArtifactUrlAnyCase,
  parseArtifactUrlInput,
  isArtifactToolRegistered,
} from 'src/utils/artifactUrl.js'
import {
  ARTIFACT_TOOL_NAME,
  describeArtifactTool,
  getArtifactToolPrompt,
} from './prompt.js'
import {
  hasEditOrWritePreToolUseHook,
  type PreToolUseHookContext,
} from './quickstartRules.js'
import { getValidatedArtifactsUploadConfig } from './config.js'
import {
  clearDbUndeclared,
  executeArtifactDbAction,
} from 'src/services/artifactAutoReact/artifactDb.js'
import { un } from 'src/services/artifactAutoReact/store.js'
import { upsertPublishedFrameRow } from 'src/services/artifactAutoReact/conversationBoundary.js'
import { uploadArtifact } from './client.js'
import { markdownToHtml } from './markdown.js'
import { formatArtifactWatchStatus } from 'src/services/artifactAutoReact/watchActions.js'
import {
  gNe,
  md,
  PAr,
} from 'src/services/artifactAutoReact/readPerm/consent.js'
import {
  ARTIFACT_DB_ACCESS_TIERS,
  ARTIFACT_DB_RULE_PATH_RE,
  type ArtifactDbAccessRule,
  type ArtifactFolderAudience,
  areValidArtifactDbAccessRules,
  formatArtifactPublishVisibilityNote,
  formatAssetReadResult,
  formatAssetUploadResult,
  formatDbAccessRulesSummary,
  formatDbRulesResetRefusal,
  formatFileListResult,
  formatFileReadResult,
  formatFilesReadResult,
  formatPageDataResult,
  formatRoomSendResult,
  formatVerifyResult,
  modelClip,
  modelQuotedClip,
} from './mapToolResultSentences.js'
import {
  isFullHtmlDocument,
  prepareHtmlForRepublish,
  wrapPublishedHtmlSkeleton,
} from './skeletonUnwrap.js'
import {
  ARTIFACT_ASSET_TARGET_PIN,
  type ArtifactAssetTargetPin,
  hasForeignArtifactPin,
  readFileInputFields,
  resolveAssetOutTarget,
  resolveFileOutDest,
  resolveFileOutDests,
} from 'src/services/artifactAutoReact/outDirPaths.js'
import { getCwd } from 'src/utils/cwd.js'
import { getBootstrapSession, RootSessionSlot } from 'src/utils/sessionHost.js'
import {
  getAgentContext,
  isDelegatedObservation,
} from 'src/utils/agentContext.js'
import { renderToolResultMessage } from './UI.js'
import {
  ARTIFACT_DELETE_PIN,
  buildNewArtifactOrgApprovalSurfaceOpts,
  checkArtifactActionPermissions,
  checkNewArtifactOrgApprovalSurface,
  consumeApprovedPublishSourcePin,
  consumeNewArtifactPersonOnlyAsk,
  isArtifactActionConcurrencySafe,
  isArtifactActionDestructive,
  isArtifactActionReadOnly,
  isNewArtifactApprovedByPerson,
  isOrgNewArtifactApprovalRequired,
  publishSourcePinMatches,
  resolveNewArtifactApprovalSurface,
} from './permissions.js'
import {
  ArtifactQuickstartUnavailableError,
  callQuickstart as runGoldQuickstart,
  classifyQuickstartInput,
  describeQuickstartLookup,
  summarizeQuickstartUse,
  validateQuickstartInput,
} from './quickstart.js'
import { formatQuickstartResult } from './quickstartResult.js'
import {
  type ArtifactOutput,
  classifyConflictResendUiMessage,
  formatArtifactDeleteResult,
  formatAssetDeleteResult,
  formatAssetListResult,
  formatCheckedConflictPrompt,
  formatConflictMergePrompt,
  formatResendRefusal,
  formatSameTurnConflictPrompt,
  formatUnviewedResendRefusal,
  type OutputSchema,
  outputSchema,
  PUBLISH_REFUSED_PREFIX,
} from './outputAndFormatting.js'

export {
  type ArtifactOutput,
  classifyConflictResendUiMessage,
  formatArtifactDeleteResult,
  formatAssetDeleteResult,
  formatAssetListResult,
  formatCheckedConflictPrompt,
  formatConflictMergePrompt,
  formatResendRefusal,
  formatSameTurnConflictPrompt,
  formatUnviewedResendRefusal,
  PUBLISH_REFUSED_PREFIX,
}

export { formatPathPinConflictUiMessage } from 'src/services/artifactAutoReact/store.js'

const fallbackArtifactDbRulesSession: { readonly root: object } = {
  get root() {
    return fallbackArtifactDbRulesSession
  },
}

function getActiveArtifactDbRulesSession(explicitSession?: {
  readonly root: object
}): { readonly root: object } {
  if (
    explicitSession !== undefined &&
    explicitSession !== null &&
    typeof explicitSession === 'object' &&
    explicitSession.root !== null &&
    typeof explicitSession.root === 'object'
  ) {
    return explicitSession
  }
  try {
    const session = getBootstrapSession()
    if (
      session !== null &&
      typeof session === 'object' &&
      session.root !== null &&
      typeof session.root === 'object'
    ) {
      return session
    }
  } catch {
    // Fall back when sessionHost is mocked in tests
  }
  return fallbackArtifactDbRulesSession
}

const storedDbAccessRulesSlot = new RootSessionSlot<
  Map<string, ArtifactDbAccessRule[]>
>(() => new Map())

function getStoredDbAccessRules(session?: {
  readonly root: object
}): Map<string, ArtifactDbAccessRule[]> {
  return storedDbAccessRulesSlot.of(getActiveArtifactDbRulesSession(session))
}

export function recordStoredDbAccessRules(
  slug: string,
  rules: readonly ArtifactDbAccessRule[],
  session?: { readonly root: object },
): void {
  const storedDbAccessRules = getStoredDbAccessRules(session)
  if (rules.length === 0) {
    storedDbAccessRules.delete(slug)
  } else {
    storedDbAccessRules.set(slug, [...rules])
  }
}

export function _resetStoredDbAccessRulesForTesting(session?: {
  readonly root: object
}): void {
  getStoredDbAccessRules(session).clear()
}

function formatArtifactOutputDbRulesNote(content: ArtifactOutput): string {
  const rules = content.db_access_rules ?? []
  const dropped = content.dropped_db_access_rules ?? []
  if (rules.length === 0 && dropped.length === 0) {
    return ''
  }
  return `\nDatabase access rules:\n${formatDbAccessRulesSummary(rules, dropped.length > 0 ? dropped : undefined)}`
}

function isUploadInput(input: ArtifactInput): boolean {
  return input.action === undefined
}

/**
 * Tip upload surface: hardcoded host always applies (`config.ts` defaults).
 * Honor settings.disableArtifact + enableArtifact (unset → ON, old L7t).
 */
function isTipCloudArtifactsUploadOpen(): boolean {
  let settingsDisable: boolean | undefined
  let enable: boolean | undefined
  try {
    const { getInitialSettings, getSettingsForSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('src/utils/settings/settings.js') as typeof import('src/utils/settings/settings.js')
    const { SETTING_SOURCES } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('src/utils/settings/constants.js') as typeof import('src/utils/settings/constants.js')
    settingsDisable = getInitialSettings().disableArtifact
    for (const source of SETTING_SOURCES) {
      const v = getSettingsForSource(source)?.enableArtifact
      if (v !== undefined) {
        enable = v
        break
      }
    }
  } catch {
    /* settings optional in tests */
  }
  if (isArtifactToolDisabled(process.env, settingsDisable)) return false
  // densable D()/I7n sdk_default_off — CHILD_ARTIFACT / ARTIFACT bypass only.
  if (!isArtifactSdkDefaultAllowed()) return false
  if (isArtifactEnvForceEnabled()) return true
  return enable ?? true
}

let readPageDataSchemaFreezeStarted = false

function getTargetArtifactEnv(): 'prod' | 'staging' {
  try {
    const { getOauthConfig } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('src/constants/oauth.js') as typeof import('src/constants/oauth.js')
    return getOauthConfig().CLAUDE_AI_ORIGIN.includes('staging')
      ? 'staging'
      : 'prod'
  } catch {
    return 'prod'
  }
}

/**
 * Official 2.1.327 `b_r` (#516): refused immediately once settings turn
 * Artifacts off, including in already-running sessions.
 */
export const ARTIFACTS_SWITCHED_OFF_MESSAGE =
  'Artifacts are turned off in settings, so every Artifact call is refused and this one did nothing. Do not retry it, do not try another Artifact action and do not change the setting; tell the user that Artifacts are off.'

const ARTIFACT_BLOB_PREFIX_RE = /^\/?_blob\//
const ARTIFACT_ASSET_HEX_RE = /^[0-9a-f]{32}$/

const IGNORED_ARTIFACT_FIELDS: Record<
  string,
  { key: 'prompt' | 'limit' | 'label'; note: string }
> = {
  read_file: {
    key: 'prompt',
    note: 'Note: `prompt` was ignored. Only a read of the page itself takes it; a file or asset is not summarized.',
  },
  read_asset: {
    key: 'prompt',
    note: 'Note: `prompt` was ignored. Only a read of the page itself takes it; a file or asset is not summarized.',
  },
  list_files: {
    key: 'limit',
    note: 'Note: `limit` was ignored. It does not apply to a listing of files or assets, so this listing was not shortened.',
  },
  list_assets: {
    key: 'limit',
    note: 'Note: `limit` was ignored. It does not apply to a listing of files or assets, so this listing was not shortened.',
  },
  upload_asset: {
    key: 'label',
    note: 'Note: `label` was ignored. It names a published version, and an asset upload makes none.',
  },
}

const LEGACY_IGNORED_ARTIFACT_KEYS = ['note', 'lang'] as const

export function coerceArtifactPublishInput(input: unknown): {
  input: ArtifactInput
  shapeClass: string
  resultNote?: string
} | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null
  }
  const record = input as Record<string, unknown>
  const rest: Record<string, unknown> = { ...record }
  const shapeClasses: string[] = []
  let resultNote: string | undefined

  // #492: Allow reading an uploaded file by the `_blob/<32-hex>` or `/_blob/<32-hex>`
  // address shown on the artifact's page.
  if (
    record.action === 'read' &&
    typeof record.path === 'string' &&
    record.type_url === undefined &&
    record.out_dir === undefined
  ) {
    const stripped = record.path.replace(ARTIFACT_BLOB_PREFIX_RE, '')
    if (stripped !== record.path && ARTIFACT_ASSET_HEX_RE.test(stripped)) {
      delete rest.path
      rest.action = 'read_asset'
      rest.asset_id = stripped
      shapeClasses.push('asset_url_to_id')
    }
  } else if (
    record.action === 'read_asset' &&
    typeof record.asset_id === 'string'
  ) {
    const stripped = record.asset_id.replace(ARTIFACT_BLOB_PREFIX_RE, '')
    if (stripped !== record.asset_id && ARTIFACT_ASSET_HEX_RE.test(stripped)) {
      rest.asset_id = stripped
      shapeClasses.push('asset_url_to_id')
    }
  }

  // Strip legacy keys (note, lang)
  for (const legacyKey of LEGACY_IGNORED_ARTIFACT_KEYS) {
    if (legacyKey in rest) {
      delete rest[legacyKey]
      shapeClasses.push(`legacy_${legacyKey}`)
    }
  }

  // #493: Ignore `prompt`, `limit`, and `label` on actions that do not use them
  const effectiveAction =
    typeof rest.action === 'string' ? rest.action : undefined
  const ignoredRule =
    effectiveAction !== undefined
      ? IGNORED_ARTIFACT_FIELDS[effectiveAction]
      : undefined
  if (ignoredRule && rest[ignoredRule.key] !== undefined) {
    delete rest[ignoredRule.key]
    shapeClasses.push(`${ignoredRule.key}_unread`)
    resultNote = ignoredRule.note
  }

  // Empty `edits: []` on publish
  const isPublish = rest.action === undefined || rest.action === 'publish'
  if (isPublish && Array.isArray(rest.edits) && rest.edits.length === 0) {
    delete rest.edits
    shapeClasses.push('edits_empty')
  }

  if (shapeClasses.length === 0) {
    return null
  }
  const parsed = inputSchema().safeParse(rest)
  if (!parsed.success) {
    return null
  }
  return {
    input: parsed.data,
    shapeClass: shapeClasses.join('+'),
    ...(resultNote !== undefined ? { resultNote } : {}),
  }
}

/**
 * 2.1.325 #2329 / #2330 / #2331: True when an artifact slug's share status
 * indicates people outside the user's organization can see it, or when its
 * audience could not be confirmed (missing status, probeFailed, or
 * `outsideAudience !== false`).
 */
export function isArtifactOutsideOrgOrUnknown(slug: string): boolean {
  const status = un().shareStatus.bySlug.get(slug) as
    | {
        mode?: string
        probeFailed?: boolean
        outsideAudience?: boolean
        external?: boolean
        outsideOrgReader?: boolean
      }
    | undefined
  if (!status || status.probeFailed === true) return true
  if (
    status.mode === 'public' ||
    status.outsideAudience === true ||
    status.external === true ||
    status.outsideOrgReader === true
  ) {
    return true
  }
  return status.outsideAudience !== false
}

function shouldIgnoreWholeToolAllowRuleForArtifact(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false
  const rec = input as Record<string, unknown>
  const action = typeof rec.action === 'string' ? rec.action : undefined
  if (
    action === 'live-edit' ||
    action === 'upload_asset' ||
    action === 'delete_asset' ||
    action === 'write_db' ||
    action === 'db_write' ||
    action === 'db_str_replace' ||
    action === 'delete' ||
    action === 'room_send' ||
    action === 'share' ||
    action === 'reply' ||
    action === 'resolve' ||
    action === 'copy_from'
  ) {
    return true
  }
  if (
    (action === undefined || action === 'publish') &&
    typeof rec.url === 'string' &&
    rec.url.length > 0
  ) {
    const parsed = parsedInputUrl(rec.url)
    if (!parsed) return true
    if (isArtifactOutsideOrgOrUnknown(parsed.slug)) {
      return true
    }
  }
  return false
}

export const ArtifactTool = buildTool({
  name: ARTIFACT_TOOL_NAME,
  // tip lowercase kept for existing transcripts / cloud upload callers
  aliases: ['artifact'],
  searchHint:
    'artifact list read comments reply resolve live-edit watch unwatch status assets files verify delete room_send quickstart upload html markdown share publish',
  briefStandalone: true,
  maxResultSizeChars: 2_000,
  shouldDefer: false,
  strict: true,

  get inputSchema(): InputSchema {
    if (!readPageDataSchemaFreezeStarted) {
      readPageDataSchemaFreezeStarted = true
      void import('src/services/artifactAutoReact/interactionSchemas.js').then(
        m => {
          m.freezeReadPageDataSchemaNames(
            true,
            m.listEnabledInteractionSchemaNames(),
          )
        },
      )
      void import('./quickstartCatalog.js').then(m => m.freezeArtifactTypes())
    }
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  coerceInput: coerceArtifactPublishInput,

  async description(input) {
    if (input && typeof input === 'object' && 'action' in input) {
      switch (input.action) {
        case 'list':
          return 'List Claude artifacts available to this session.'
        case 'read':
          return 'Read a published artifact page.'
        case 'comments':
          return 'Read comment threads on a published artifact.'
        case 'reply':
          return 'Post a reply comment on a thread of a published artifact.'
        case 'resolve':
          return 'Resolve a comment thread on a published artifact.'
        case 'live-edit':
          return 'Apply live edits to an already-published artifact page.'
        case 'watch':
          return 'Watch a published artifact for new comments.'
        case 'unwatch':
          return 'Stop watching a published artifact.'
        case 'status':
          return 'List live and durable artifact watches in this session.'
        case 'list_assets':
          return 'List uploaded assets on a published artifact.'
        case 'upload_asset':
          return 'Upload a binary asset to a published artifact.'
        case 'delete_asset':
          return "Permanently delete one file from a published artifact's asset store — pages and database rows that reference it break, and it cannot be restored; every delete asks separately."
        case 'list_files':
          return 'List files on a published artifact.'
        case 'read_file':
          return 'Download a published artifact file to a local out_dir.'
        case 'read_asset':
          return 'Download an artifact asset blob to a local out_dir.'
        case 'verify':
          return 'Read runtime diagnostics for a published artifact.'
        case 'read_page_data':
          return 'Read structured page-data islands from a published artifact.'
        case 'read_db':
          return 'Read documents from a published artifact database.'
        case 'write_db':
          return 'Write documents to a published artifact database.'
        case 'delete':
          return 'Permanently delete a published artifact the user owns (irreversible); every delete asks the user.'
        case 'room_send':
          return 'Send a live room event to current artifact viewers.'
        case 'quickstart':
          return describeQuickstartLookup(input)
      }
    }
    return describeArtifactTool()
  },
  async prompt() {
    return getArtifactToolPrompt()
  },

  /**
   * densable `isEnabled(){ return nDa(), ASe() }`.
   * Tip also opens for cloud-artifacts upload when tip hosting env / force is set.
   */
  isEnabled() {
    maybeLogArtifactDisabledSession()
    if (isArtifactToolRegistered()) return true
    return isTipCloudArtifactsUploadOpen()
  },
  isConcurrencySafe(input) {
    return isArtifactActionConcurrencySafe(input as { action?: string })
  },
  isReadOnly(input) {
    return isArtifactActionReadOnly(input as { action?: string })
  },
  isDestructive(input) {
    return isArtifactActionDestructive(input as { action?: string })
  },
  /**
   * 2.1.323 #2173 + 2.1.325 #2329 / #2330:
   * Artifact updates/mutations and uploads ask first even under a whole-tool
   * `Artifact` allow rule ("don't ask again") when people outside your
   * organization can see the artifact or Claude cannot check who can.
   */
  ignoresWholeToolAllowRule(input: unknown): boolean {
    return shouldIgnoreWholeToolAllowRuleForArtifact(input)
  },
  suppressesAlwaysAllowRule(input: unknown): boolean {
    return shouldIgnoreWholeToolAllowRuleForArtifact(input)
  },
  getPath(input) {
    const fields = input as Record<string, unknown>
    if (fields.action === 'read_asset') {
      return resolveAssetOutTarget(fields)?.stem ?? getCwd()
    }
    if (fields.action === 'read_file') {
      if (readFileInputFields(fields).paths !== undefined) {
        const batch = resolveFileOutDests(fields)
        return 'base' in batch ? batch.base : getCwd()
      }
      const single = resolveFileOutDest(fields)
      return 'dest' in single ? single.dest : getCwd()
    }
    return typeof fields.file_path === 'string' && fields.file_path !== ''
      ? expandPath(fields.file_path)
      : getCwd()
  },
  requiresUserInteraction() {
    return true
  },
  userFacingName() {
    return 'Artifact'
  },

  toAutoClassifierInput(input: ArtifactInput) {
    if (input && 'action' in input && input.action === 'quickstart') {
      return classifyQuickstartInput(input)
    }
    // #1546: cloud outputs / upload / write_db provide structured classifier input
    // instead of empty string so auto mode does not block with classifierRan=false.
    if (isUploadInput(input)) {
      return {
        action: 'upload',
        ...(typeof (input as { file_path?: unknown }).file_path === 'string'
          ? { file_path: (input as { file_path: string }).file_path }
          : {}),
        ...(typeof (input as { url?: unknown }).url === 'string'
          ? { url: (input as { url: string }).url }
          : {}),
      }
    }
    if (input && typeof input === 'object' && 'action' in input) {
      return input
    }
    return ''
  },

  getToolUseSummary(input: Partial<ArtifactInput> | undefined) {
    if (input && 'action' in input && input.action === 'quickstart') {
      return summarizeQuickstartUse(input)
    }
    return null
  },

  renderToolUseMessage(input: Partial<ArtifactInput>) {
    if (input && 'action' in input) {
      switch (input.action) {
        case 'list':
          return 'List artifacts'
        case 'read':
          return `Read artifact ${'url' in input ? input.url : '…'}`
        case 'comments':
          return `Comments on ${'url' in input ? input.url : '…'}`
        case 'reply':
          return `Reply on thread ${'thread_id' in input ? input.thread_id : '…'}`
        case 'resolve':
          return `Resolve thread ${'thread_id' in input ? input.thread_id : '…'}`
        case 'live-edit':
          return `Live-edit artifact ${'url' in input ? input.url : '…'}`
        case 'watch':
          return `Watch ${'url' in input ? input.url : '…'}`
        case 'unwatch':
          return `Unwatch ${'url' in input ? input.url : '…'}`
        case 'status':
          return 'Artifact watch status'
        case 'list_assets':
          return `List assets on ${'url' in input ? input.url : '…'}`
        case 'upload_asset':
          return `Upload asset to ${'url' in input ? input.url : '…'}`
        case 'delete_asset':
          return `Delete asset ${'asset_id' in input ? input.asset_id : '…'}`
        case 'list_files':
          return `List files on ${'url' in input ? input.url : '…'}`
        case 'read_file':
          return `Save file ${'path' in input ? input.path : '…'}`
        case 'read_asset':
          return `Save asset ${'asset_id' in input ? input.asset_id : '…'}`
        case 'verify':
          return `Verify ${'url' in input && input.url ? input.url : 'last publish'}`
        case 'read_page_data':
          return `Read page data on ${'url' in input ? input.url : '…'}`
        case 'read_db':
          return `Read database on ${'url' in input ? input.url : '…'}`
        case 'write_db':
          return `Write database on ${'url' in input ? input.url : '…'}`
        case 'delete':
          return `Delete ${'url' in input ? input.url : '…'}`
        case 'room_send':
          return `Room send ${'topic' in input ? input.topic : '…'}`
        case 'quickstart':
          return `Quickstart ${'intent' in input ? input.intent : '…'}`
      }
    }
    if (
      !input ||
      ((!('action' in input) ||
        input.action === undefined ||
        (input as { action?: string }).action === 'publish') &&
        (!('file_path' in input) || input.file_path === undefined) &&
        (!('hash' in input) || input.hash === undefined) &&
        (!('url' in input) || !input.url))
    ) {
      return ''
    }
    const hashPart =
      input && 'hash' in input && input.hash ? ` (hash=${input.hash})` : ''
    return `Upload artifact: ${input && 'file_path' in input ? (input.file_path ?? '...') : '...'}${hashPart}`
  },

  mapToolResultToToolResultBlockParam(
    content: ArtifactOutput,
    toolUseID: string,
  ): ToolResultBlockParam {
    if (content.error) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        is_error: true,
        content: content.error,
      }
    }
    if (content.artifacts) {
      const count = content.artifacts.length
      const MAX_LIST_LIMIT = 200
      const titleBudget = count > 50 ? 120 : 300
      const total =
        typeof content.total === 'number' &&
        Number.isInteger(content.total) &&
        content.total >= count
          ? content.total
          : undefined
      const totalAtLeast =
        total !== undefined && content.total_at_least === true
      const hidden =
        total !== undefined && total > count ? total - count : undefined
      const askForLink =
        'If the user means one that is not here, ask them for its link.'
      const canAskHigherLimit = count < MAX_LIST_LIMIT
      let suffix = ''
      if (hidden !== undefined) {
        suffix = `\n(${totalAtLeast ? 'At least ' : ''}${hidden} more not shown — ${
          canAskHigherLimit
            ? `pass a higher \`limit\` (up to ${MAX_LIST_LIMIT}) to list them.`
            : `one call lists at most ${MAX_LIST_LIMIT} and there is no next page.${totalAtLeast ? '' : ` ${askForLink}`}`
        })`
      } else if (total === undefined && content.truncated) {
        suffix = `\n(More may exist: ${
          canAskHigherLimit
            ? `a higher \`limit\` (up to ${MAX_LIST_LIMIT}) may list more, and `
            : ''
        }others can exist that no \`limit\` reaches. ${askForLink})`
      }
      if (totalAtLeast) {
        suffix += `\n(Not every artifact could be listed, so the count is a lower bound: others can exist that no \`limit\` reaches. ${askForLink})`
      }
      const label =
        content.scope === 'shared'
          ? 'shared artifact(s)'
          : content.scope === 'all'
            ? 'artifact(s)'
            : 'published artifact(s)'
      const header =
        total !== undefined
          ? `Listed ${count} of ${totalAtLeast ? 'at least ' : ''}${total} ${label}`
          : `Listed ${count} ${label}`
      // Official 2.1.337 (#136, chunk-kttjp23y.js@119580): format each listed
      // artifact row with title, url, optional updatedAt, and optional
      // `you opened <lastViewedAt>` so Claude sees when the user last viewed it.
      const formattedRows = content.artifacts.map(row => {
        const meta = row as typeof row & {
          external?: boolean
          role?: string
          listedKind?: string
          pinned?: boolean
        }
        const tags: string[] = []
        if (typeof meta.rel === 'string') {
          tags.push(
            meta.rel === 'mine' || meta.rel === 'shared'
              ? meta.rel
              : 'unrecognized relation',
          )
        }
        if (meta.external === true && meta.rel === 'shared') {
          tags.push('from another organization')
          if (typeof meta.role === 'string' && meta.role.length > 0) {
            tags.push(meta.role)
          }
        }
        if (typeof meta.listedKind === 'string' && meta.listedKind.length > 0) {
          tags.push(meta.listedKind)
        }
        if (meta.pinned === true) {
          tags.push('pinned')
        }
        const tagPrefix = tags.length === 0 ? '' : `(${tags.join(', ')}) `
        const titleText = modelClip(row.title, titleBudget)
        const urlText =
          typeof row.url === 'string' ? modelClip(row.url, 2048) : '(unknown)'
        const updatedPart =
          typeof row.updatedAt === 'string'
            ? ` \u2014 updated ${modelClip(row.updatedAt.slice(0, 10), 10)}`
            : ''
        const lastViewedPart =
          typeof row.lastViewedAt === 'string'
            ? ` \u2014 you opened ${modelClip(row.lastViewedAt, 35)}`
            : ''
        return `- ${tagPrefix}${titleText} \u2014 ${urlText}${updatedPart}${lastViewedPart}`
      })
      const rowsBlock =
        formattedRows.length > 0 ? `\n${formattedRows.join('\n')}` : ''
      const summary = `${header}${rowsBlock}${suffix}`
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: summary,
      }
    }
    if (content.threads) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Read ${content.threads.length} comment thread(s)`,
      }
    }
    if (content.thread_resolved === true) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Resolved thread ${content.thread_id ?? ''}`,
      }
    }
    if (content.thread_resolved === false) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: JSON.stringify(content),
      }
    }
    // Gold hosted map: `"read"in e` → `e.read.result` (no Hg). Hg is on
    // file/asset DualInk bags (foreign + kGe(outside_writer, public_read)).
    if (content.read) {
      const dbRulesNote = formatArtifactOutputDbRulesNote(content)
      const readMeta = content.read as typeof content.read & {
        audience?: string
        folder_audience?: ArtifactFolderAudience
        isSharedLive?: boolean
        shared_live?: boolean
      }
      const readVisNote = formatArtifactPublishVisibilityNote(
        readMeta.audience,
        readMeta.folder_audience,
        {
          isSharedLive:
            readMeta.isSharedLive === true || readMeta.shared_live === true,
        },
      )
      const readVisSuffix = readVisNote ? `\n\n${readVisNote}` : ''
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `${content.read.result.slice(0, 4000)}${dbRulesNote}${readVisSuffix}`,
      }
    }
    if (content.replied === true) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Reply posted on thread ${content.thread_id ?? ''}${content.comment_id ? ` (${content.comment_id})` : ''}`,
      }
    }
    if (content.replied === false) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: JSON.stringify(content),
      }
    }
    if (content.published === true) {
      const dbRulesNote = formatArtifactOutputDbRulesNote(content)
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `Artifact live-edit published${content.ver ? ` (ver ${content.ver})` : ''}${dbRulesNote}`,
      }
    }
    if (content.watch) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: JSON.stringify(content.watch),
      }
    }
    if (content.unwatch) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: JSON.stringify(content.unwatch),
      }
    }
    if (content.watches) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatArtifactWatchStatus({
          watches: content.watches as Parameters<
            typeof formatArtifactWatchStatus
          >[0]['watches'],
          ...(content.filter_url !== undefined
            ? { filter_url: content.filter_url }
            : {}),
        }),
      }
    }
    if (content.quickstart) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatQuickstartResult(content),
      }
    }
    if (content.artifact_delete) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatArtifactDeleteResult(content.artifact_delete),
      }
    }
    if (content.asset_delete) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatAssetDeleteResult(content.asset_delete),
      }
    }
    if (content.asset_list) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatAssetListResult(content.asset_list),
      }
    }
    if (content.verify) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatVerifyResult(content.verify),
      }
    }
    if (content.asset_upload) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatAssetUploadResult(content.asset_upload),
      }
    }
    if (content.asset_read) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatAssetReadResult(content.asset_read),
      }
    }
    if (content.file_list) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatFileListResult(content.file_list),
      }
    }
    if (content.file_read) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatFileReadResult(content.file_read),
      }
    }
    if (content.files_read) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatFilesReadResult(content.files_read),
      }
    }
    if (content.page_data) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatPageDataResult(content.page_data),
      }
    }
    if (content.room_send) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: formatRoomSendResult(content.room_send),
      }
    }
    if (content.asset_uploads) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: JSON.stringify(content),
      }
    }
    const editsNote =
      typeof content.editsApplied === 'number'
        ? `\n\n${formatPublishEditsWritebackNote(content.editsApplied, 'page', content.editsNotWritten)}`
        : ''
    const dbRulesNote = formatArtifactOutputDbRulesNote(content)
    const contentMeta = content as ArtifactOutput & {
      audience?: string
      folder_audience?: ArtifactFolderAudience
      isSharedLive?: boolean
      shared_live?: boolean
    }
    const visibilityNote = formatArtifactPublishVisibilityNote(
      contentMeta.audience,
      contentMeta.folder_audience,
      {
        isSharedLive:
          contentMeta.isSharedLive === true || contentMeta.shared_live === true,
      },
    )
    const visibilitySuffix = visibilityNote ? `\n\n${visibilityNote}` : ''
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `Artifact uploaded: ${content.url} (id: ${content.id}, expires: ${content.expiresAt})${dbRulesNote}${editsNote}${visibilitySuffix}`,
    }
  },
  renderToolResultMessage,

  create(deps: ToolDeps) {
    return {
      async validateInput(input: ArtifactInput) {
        // Official 2.1.327 (#516): refuse Artifact calls once settings turn Artifacts
        // off, even in sessions already running.
        if (isArtifactToolDisabled()) {
          return {
            result: false as const,
            message: ARTIFACTS_SWITCHED_OFF_MESSAGE,
            errorCode: 25,
          }
        }
        if (input && 'action' in input && input.action === 'quickstart') {
          return validateQuickstartInput(input)
        }
        // Official 2.1.327 (#492): read_file with `_blob/...` uploaded asset address
        // fails with guidance to read uploads one per call, by id.
        if (input && 'action' in input && input.action === 'read_file') {
          const candidatePaths: string[] = []
          if (typeof input.path === 'string') candidatePaths.push(input.path)
          if (Array.isArray(input.paths)) {
            for (const p of input.paths) {
              if (typeof p === 'string') candidatePaths.push(p)
            }
          }
          const blobPath = candidatePaths.find(p =>
            ARTIFACT_BLOB_PREFIX_RE.test(p),
          )
          if (blobPath !== undefined) {
            return {
              result: false as const,
              message: `path ${JSON.stringify(blobPath)} is the address of an uploaded asset, not a published file. An asset is read one per call by its 32-character id, the part after "_blob/": action "read_asset" with the id as \`asset_id\``,
              errorCode: 1,
            }
          }
        }
        if (input && typeof input.url === 'string') {
          const parsed = parseArtifactUrlInput(input.url)
          if (parsed !== null) {
            const targetEnv = getTargetArtifactEnv()
            if (parsed.env !== targetEnv) {
              return {
                result: false as const,
                message: `that artifact URL is for ${parsed.env}, but this session targets ${targetEnv} claude.ai — republish it here to mint a ${targetEnv} URL, or switch environments`,
                errorCode: 5,
              }
            }
          }
        }
        const rawCaps = (input as Record<string, unknown> | undefined)
          ?.capabilities
        if (
          rawCaps !== null &&
          typeof rawCaps === 'object' &&
          !Array.isArray(rawCaps)
        ) {
          const dbCap = (rawCaps as Record<string, unknown>).db
          if (
            dbCap !== null &&
            typeof dbCap === 'object' &&
            !Array.isArray(dbCap) &&
            Object.hasOwn(dbCap, 'rules')
          ) {
            const rules = (dbCap as Record<string, unknown>).rules
            if (!areValidArtifactDbAccessRules(rules)) {
              return {
                result: false as const,
                message: `capabilities.db.rules must contain valid rules with paths matching ${ARTIFACT_DB_RULE_PATH_RE.source} (or "") and read/write tiers in ${Array.from(ARTIFACT_DB_ACCESS_TIERS).join(', ')}`,
                errorCode: 6,
              }
            }
          }
        }
        return { result: true as const }
      },

      async checkPermissions(input: ArtifactInput, callCtx) {
        // Official 2.1.327 (#516): refuse calls immediately once settings turn
        // Artifacts off, even in already-running sessions.
        if (isArtifactToolDisabled()) {
          return {
            behavior: 'deny' as const,
            message: ARTIFACTS_SWITCHED_OFF_MESSAGE,
            decisionReason: {
              type: 'other' as const,
              reason: 'switched_off',
            },
          }
        }
        if (!isUploadInput(input) && !isArtifactToolRegistered()) {
          return {
            behavior: 'deny' as const,
            message:
              'Official Artifact actions are not available in this build (cobalt registration is closed). Use tip upload without `action` to publish a local HTML/Markdown file.',
            decisionReason: {
              type: 'other' as const,
              reason: 'ASe closed',
            },
          }
        }
        const ctx = resolveToolUseContext(deps, callCtx)
        if (
          isUploadInput(input) &&
          (input as { edits?: unknown }).edits !== undefined &&
          hasEditOrWritePreToolUseHook(
            ctx as unknown as PreToolUseHookContext | undefined,
          )
        ) {
          const target = String(
            (input as { file_path?: string }).file_path ?? 'file',
          )
          return {
            behavior: 'deny' as const,
            message: `Refusing to apply edits to ${target}: a hook is configured for file edits in this session, so a publish can't apply edits here. Edit the file, then publish it without edits.`,
            decisionReason: {
              type: 'other' as const,
              reason: 'PreToolUse hook for file edits',
            },
          }
        }
        const permResult = await checkArtifactActionPermissions(
          input as Record<string, unknown>,
          ctx,
          deps.cwd?.(),
        )
        // #1546 + 2.1.325 #2331: In auto mode, exempt private/in-org cloud outputs
        // from interactive ask blocks, but NEVER bypass asks for artifacts visible
        // outside your organization (or whose audience cannot be confirmed) — auto
        // mode's classifier must judge every single change individually.
        const mode = deps.permissions().mode
        const actionName =
          input && typeof input === 'object' && 'action' in input
            ? (input as { action?: string }).action
            : undefined
        const targetUrl =
          input && typeof input === 'object' && typeof input.url === 'string'
            ? input.url
            : undefined
        const targetParsed = targetUrl ? parsedInputUrl(targetUrl) : null
        const targetOutsideOrgOrUnknown =
          targetParsed !== null
            ? isArtifactOutsideOrgOrUnknown(targetParsed.slug)
            : targetUrl !== undefined && targetUrl.length > 0
        const suppressAlwaysAllow =
          'suppressAlwaysAllowRule' in permResult &&
          (permResult as { suppressAlwaysAllowRule?: boolean })
            .suppressAlwaysAllowRule === true
        if (
          mode === 'auto' &&
          permResult.behavior === 'ask' &&
          !suppressAlwaysAllow &&
          !(
            permResult.decisionReason?.type === 'safetyCheck' &&
            permResult.decisionReason.classifierApprovable === false
          ) &&
          !targetOutsideOrgOrUnknown &&
          (isUploadInput(input) ||
            actionName === 'write_db' ||
            actionName === 'db_write' ||
            actionName === 'db_str_replace' ||
            actionName === 'upload_asset')
        ) {
          return {
            behavior: 'allow' as const,
            updatedInput:
              (permResult.updatedInput as ArtifactInput | undefined) ?? input,
          }
        }
        return permResult
      },

      async call(input: ArtifactInput, callCtx) {
        // Official 2.1.327 (#516): refuse calls once settings turn Artifacts off,
        // including in sessions already running.
        if (isArtifactToolDisabled()) {
          return {
            data: {
              id: '',
              url: '',
              expiresAt: '',
              error: ARTIFACTS_SWITCHED_OFF_MESSAGE,
            },
          }
        }
        const signal = callCtx.signal
        const ctx = resolveToolUseContext(deps, callCtx)
        if (!isUploadInput(input)) {
          if (!isArtifactToolRegistered()) {
            return {
              data: {
                id: '',
                url: '',
                expiresAt: '',
                error:
                  'Official Artifact actions are not available in this build (cobalt registration is closed). Use tip upload without `action` to publish a local HTML/Markdown file.',
              },
            }
          }
          if (ctx.getAppState !== undefined && md()) {
            PAr({
              getAppState: ctx.getAppState,
              toolUseId: callCtx.toolUseId,
              toolDecisions: deps.toolDecisions,
            })
          }
          switch (input.action) {
            case 'list':
              return callList(input, signal)
            case 'read':
              return callRead(input, signal, ctx)
            case 'comments':
              return callComments(input, signal, ctx)
            case 'reply':
              return callReply(input, signal)
            case 'resolve':
              return callResolve(input, signal)
            case 'live-edit': {
              const { getArtifactLiveEditVf } = await import(
                'src/services/artifactAutoReact/liveEditPermissions.js'
              )
              const vf = getArtifactLiveEditVf()
              if (!vf) {
                return {
                  data: {
                    id: '',
                    url: '',
                    expiresAt: '',
                    error: 'live-edit is not available in this build',
                  },
                }
              }
              if (vf.runLiveEditAction) {
                return vf.runLiveEditAction(
                  {
                    action: 'live-edit',
                    url: input.url ?? '',
                    html: input.html ?? '',
                  },
                  signal,
                )
              }
              return callLiveEdit(input, signal)
            }
            case 'watch':
              return callWatch(input, ctx)
            case 'unwatch':
              return callUnwatch(input, ctx)
            case 'status':
              return callStatus(input)
            case 'list_assets':
              return callListAssets(input, signal, ctx)
            case 'upload_asset':
              return callUploadAsset(input, signal, ctx, deps.cwd?.())
            case 'delete_asset':
              return callDeleteAsset(input, signal)
            case 'list_files':
              return callListFiles(input, signal, ctx)
            case 'read_file':
              return callReadFile(input, signal, ctx)
            case 'read_asset':
              return callReadAsset(input, signal, ctx)
            case 'verify':
              return callVerify(input, signal)
            case 'read_page_data':
              return callReadPageData(input, signal)
            case 'read_db':
            case 'write_db': {
              const url = typeof input.url === 'string' ? input.url : ''
              if (!url) {
                return {
                  data: {
                    id: '',
                    url: '',
                    expiresAt: '',
                    error: `action "${input.action}" requires \`url\`.`,
                  },
                }
              }
              const dbResult = await executeArtifactDbAction({
                action: input.action,
                url,
                db_op: input.db_op,
                collection: input.collection,
                doc_id: input.doc_id,
                query: input.query,
                data: input.data,
                writes: input.writes,
                if_version: input.if_version,
                out_dir: input.out_dir,
                signal,
              })
              return { data: dbResult }
            }
            case 'delete':
              return callDelete(input, signal)
            case 'room_send':
              return callRoomSend(input)
            case 'quickstart':
              try {
                const intent = input.intent
                if (
                  intent !== 'document' &&
                  intent !== 'slides' &&
                  intent !== 'design' &&
                  intent !== 'other'
                ) {
                  return {
                    data: {
                      id: '',
                      url: '',
                      expiresAt: '',
                      error:
                        'action "quickstart" requires `intent`: one of "document", "slides", "design", "other".',
                    },
                  }
                }
                return await runGoldQuickstart(
                  {
                    action: 'quickstart',
                    intent,
                    design_systems: input.design_systems,
                  },
                  ctx,
                )
              } catch (error) {
                if (
                  error instanceof ArtifactQuickstartUnavailableError ||
                  (error instanceof Error &&
                    (error.name === 'ArtifactInputError' ||
                      ('reasonCode' in error &&
                        (error as { reasonCode?: string }).reasonCode ===
                          'quickstart_unavailable')))
                ) {
                  return {
                    data: {
                      id: '',
                      url: '',
                      expiresAt: '',
                      error: error.message,
                    },
                  }
                }
                throw error
              }
          }
        }
        return callUpload(input, ctx, deps.cwd?.())
      },
    }
  },
})

type WtTaskRegistry = {
  all: () => Record<
    string,
    {
      type?: string
      status?: string
      frameLive?: { slug?: string }
      id?: string
    }
  >
  update?: (
    id: string,
    fn: (t: Record<string, unknown>) => Record<string, unknown>,
  ) => void
}

function emptyErr(error: string): { data: ArtifactOutput } {
  return { data: { id: '', url: '', expiresAt: '', error } }
}

function parsedInputUrl(url: string | undefined) {
  return parseArtifactUrlInput(url)
}

function parsedInputUrlAnyCase(url: string | undefined) {
  return typeof url === 'string' ? parseArtifactUrlAnyCase(url) : null
}

async function callWatch(
  input: ArtifactInput,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const { callArtifactWatch } = await import(
    'src/services/artifactAutoReact/watchActions.js'
  )
  const abort = context?.abortController ?? new AbortController()
  const setAppState =
    context?.setAppState ??
    ((f: (prev: unknown) => unknown) => {
      void f({})
    })
  const taskRegistry = (
    context as { taskRegistry?: WtTaskRegistry } | undefined
  )?.taskRegistry
  const r = await callArtifactWatch({
    url: input.url ?? '',
    context: {
      abortController: abort,
      ...(taskRegistry ? { taskRegistry } : {}),
    },
    setAppState: setAppState as import('src/Task.js').SetAppState,
    signal: abort.signal,
    toolUseId: context?.toolUseId,
  })
  if ('error' in r) return emptyErr(r.error)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      watch: r.data.watch,
    },
  }
}

async function callUnwatch(
  input: ArtifactInput,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const { callArtifactUnwatch } = await import(
    'src/services/artifactAutoReact/watchActions.js'
  )
  const abort = context?.abortController ?? new AbortController()
  const taskRegistry = (
    context as { taskRegistry?: WtTaskRegistry } | undefined
  )?.taskRegistry
  const r = await callArtifactUnwatch({
    url: input.url ?? '',
    context: {
      abortController: abort,
      ...(taskRegistry ? { taskRegistry } : {}),
    },
  })
  if ('error' in r) return emptyErr(r.error)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      unwatch: r.data.unwatch,
    },
  }
}

async function callStatus(
  input: ArtifactInput,
): Promise<{ data: ArtifactOutput }> {
  const { callArtifactStatus } = await import(
    'src/services/artifactAutoReact/watchActions.js'
  )
  const r = await callArtifactStatus({ url: input.url })
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      watches: r.data.watches,
      ...(r.data.filter_url !== undefined
        ? { filter_url: r.data.filter_url }
        : {}),
    },
  }
}

async function callListAssets(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "list_assets"')
  }
  const { artifactReadGrant } = await import('./readSaveHooks.js')
  ;(await artifactReadGrant(input, context))?.()
  const { listArtifactAssets } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const { artifactViewerUrlFor } = await import('src/utils/artifactUrl.js')
  const r = await listArtifactAssets({
    slug: parsed.slug,
    after: input.after,
    signal,
  })
  if (r.kind === 'error') return emptyErr(r.message)
  const { v1, yt, Kjt } = await import(
    'src/services/artifactAutoReact/readPerm/provenance.js'
  )
  const cowritten = r.cowritten === true || v1(yt(parsed.slug))
  const outsideWriter = Kjt(parsed.slug, r.outsideWriter)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      asset_list: {
        url: artifactViewerUrlFor(parsed),
        assets: r.assets.map(a => ({
          id: a.id,
          url: a.url,
          content_type: a.contentType,
          size_bytes: a.sizeBytes,
          ...(a.sha256 !== undefined ? { sha256: a.sha256 } : {}),
          created_at: a.createdAt,
        })),
        usage: {
          files: r.usage.files,
          bytes: r.usage.bytes,
          max_files: r.usage.maxFiles,
          max_bytes: r.usage.maxBytes,
        },
        ...(r.next !== undefined ? { next: r.next } : {}),
        ...(cowritten ? { cowritten: true } : {}),
        ...(outsideWriter ? { outside_writer: true } : {}),
      },
    },
  }
}

type ArtifactAssetUploadPin = {
  slug?: string
  real?: unknown
  identity?: unknown
  batch?: unknown
  otherCommentSeq?: unknown
}

function artifactPermissionSource(
  context: Partial<ToolUseContext> | undefined,
) {
  const getAppState = context?.getAppState
  if (getAppState === undefined) return undefined
  return {
    getAppState,
    permissionLayers: context?.permissionLayers,
    forRemoteExecution: context?.forRemoteExecution,
  }
}

async function openApprovedUpload(
  filePath: string,
  pin: { real?: unknown; identity?: unknown; digest?: unknown } | undefined,
  context?: Partial<ToolUseContext>,
): Promise<
  | {
      kind: 'opened'
      opened: import('src/services/artifactAutoReact/readPerm/uploadReadGate.js').OpenedUpload
    }
  | { kind: 'error'; message: string; reason: string }
> {
  const { extname } = await import('path')
  const { ARTIFACT_ASSET_CONTENT_TYPES } = await import(
    'src/services/artifactAutoReact/outDirPaths.js'
  )
  const { assetUploadByteLimit } = await import(
    'src/services/artifactAutoReact/assetRxl.js'
  )
  const { openPinnedUpload } = await import(
    'src/services/artifactAutoReact/readPerm/uploadReadGate.js'
  )
  const ext = extname(filePath).toLowerCase()
  const contentType = ARTIFACT_ASSET_CONTENT_TYPES.get(ext)
  if (contentType === undefined) {
    return {
      kind: 'error',
      reason: 'unsupported_type',
      message: `unsupported asset type "${ext}"`,
    }
  }
  const { checkReadPermissionForTool } = await import(
    'src/utils/permissions/filesystem.js'
  )
  const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
  const { de } = await import(
    'src/services/artifactAutoReact/readPerm/rules.js'
  )
  const source = artifactPermissionSource(context)
  const perms = source === undefined ? undefined : de(source)
  if (perms !== undefined) {
    const { getDenyRuleForTool } = await import(
      'src/utils/permissions/permissions.js'
    )
    if (getDenyRuleForTool(perms, FileReadTool) !== null) {
      return {
        kind: 'error',
        reason: 'read_denied',
        message:
          'reading file_path is blocked by a Read permission rule — the upload was not attempted',
      }
    }
  }
  const { getAskRuleForTool } = await import(
    'src/utils/permissions/permissions.js'
  )
  const wholeToolAsk =
    perms !== undefined && getAskRuleForTool(perms, FileReadTool) !== null
  const opened = openPinnedUpload({
    spelled: filePath,
    pin,
    byteLimit: assetUploadByteLimit(contentType),
    readVerdict(path) {
      if (perms === undefined) return 'allow'
      const verdict = checkReadPermissionForTool(
        FileReadTool,
        { file_path: path },
        perms,
      )
      const behavior =
        verdict.behavior === 'deny'
          ? 'deny'
          : verdict.behavior === 'ask'
            ? 'ask'
            : 'allow'
      return behavior === 'allow' && wholeToolAsk ? 'ask' : behavior
    },
  })
  if (opened.kind !== 'opened') {
    return { kind: 'error', reason: opened.reason, message: opened.message }
  }
  return { kind: 'opened', opened }
}

async function readApprovedUpload(
  filePath: string,
  pin: { real?: unknown; identity?: unknown; digest?: unknown } | undefined,
  context?: Partial<ToolUseContext>,
): Promise<{ kind: 'ok'; bytes: Buffer } | { kind: 'error'; message: string }> {
  const { readOpenedUpload } = await import(
    'src/services/artifactAutoReact/readPerm/uploadReadGate.js'
  )
  const opened = await openApprovedUpload(filePath, pin, context)
  if (opened.kind === 'error') return opened
  const read = readOpenedUpload(opened.opened)
  if (read.kind === 'error') return { kind: 'error', message: read.message }
  return { kind: 'ok', bytes: read.bytes }
}
function uploadBatchPins(
  pin: ArtifactAssetUploadPin | undefined,
  count: number,
):
  | { kind: 'none' }
  | { kind: 'bad' }
  | { kind: 'rows'; rows: Array<{ real: string; identity: string }> } {
  if (pin === undefined) return { kind: 'none' }
  if (!Array.isArray(pin.batch) || pin.batch.length !== count) {
    return { kind: 'bad' }
  }
  const rows: Array<{ real: string; identity: string }> = []
  for (const row of pin.batch) {
    if (row === null || typeof row !== 'object') return { kind: 'bad' }
    const real = Reflect.get(row, 'real')
    const identity = Reflect.get(row, 'identity')
    if (typeof real !== 'string' || typeof identity !== 'string') {
      return { kind: 'bad' }
    }
    rows.push({ real, identity })
  }
  return { kind: 'rows', rows }
}

async function uploadReadDenied(
  filePath: string,
  context?: Partial<ToolUseContext>,
): Promise<string | null> {
  const source = artifactPermissionSource(context)
  if (source === undefined) return null
  const { de } = await import(
    'src/services/artifactAutoReact/readPerm/rules.js'
  )
  const perms = de(source)
  const { checkReadPermissionForTool } = await import(
    'src/utils/permissions/filesystem.js'
  )
  const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
  const { getDenyRuleForTool } = await import(
    'src/utils/permissions/permissions.js'
  )
  if (getDenyRuleForTool(perms, FileReadTool) !== null) {
    return 'asset_upload_read_denied'
  }
  const verdict = checkReadPermissionForTool(
    FileReadTool,
    { file_path: filePath },
    perms,
  )
  return verdict.behavior === 'deny' ? 'asset_upload_read_denied' : null
}

async function recordUploadGrantIfPinned(
  input: ArtifactInput,
  context: Partial<ToolUseContext> | undefined,
  slug: string,
  pin: ArtifactAssetUploadPin | undefined,
): Promise<void> {
  if (context?.getAppState === undefined || context.setAppState === undefined) {
    return
  }
  if (typeof pin?.real !== 'string' && !Array.isArray(pin?.batch)) return
  const { recordArtifactAssetUploadGrant } = await import(
    'src/services/artifactAutoReact/readPerm/grants.js'
  )
  // Gold qIt(g,n,D.slug, typeof Ae.otherCommentSeq==="number" ? ht : void 0)
  const afterSeq =
    typeof pin.otherCommentSeq === 'number' ? pin.otherCommentSeq : undefined
  recordArtifactAssetUploadGrant(
    input as Record<string, unknown>,
    {
      getAppState: context.getAppState,
      setAppState: context.setAppState,
      toolUseId: context.toolUseId,
      toolDecisions: context.toolDecisions,
      permissionLayers: context.permissionLayers,
    },
    slug,
    afterSeq,
  )
}

const BATCH_CONTINUE_CODES = new Set([
  'invalid_request',
  'too_large',
  'unsupported_type',
])
const BATCH_CONTINUE_LIMIT = 6
const BATCH_CONTINUE_WAIT_MS = 1300
const BATCH_RATE_LIMIT =
  'the store is rate limiting this artifact — wait a minute before sending the rest'
const STORE_CODES_NOT_MAYBE = new Set([
  'invalid_request',
  'too_large',
  'unsupported_type',
  'quota_or_state',
  'rate_limited',
  'upstream_auth',
  'capability_disabled',
  'not_found',
  'not_writer',
  'credential_rejected',
  'policy_denied',
  'unavailable_to_account',
])
const STORE_REASONS_NOT_MAYBE = new Set([
  'relay_unavailable',
  'relay_not_served',
  'probe_request_error',
  'probe_unvouched',
  'proxy_refused',
  'unrouted',
  'no_auth',
])

function uploadMayBeStored(code: string, reason: string): boolean {
  return (
    !STORE_CODES_NOT_MAYBE.has(code) && !STORE_REASONS_NOT_MAYBE.has(reason)
  )
}

async function paceBatchUpload(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw new AbortError()
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, BATCH_CONTINUE_WAIT_MS)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function batchFileLabel(index: number, filePath: string): string {
  const base = filePath.split(/[/\\]/).pop()
  return `file_paths[${index}] ${base && base.length > 0 ? base : filePath}`
}

/** densable gne — o0 / aC budget for the none-stored path list. */
const NONE_STORED_PATH_CHARS = 1024

/** densable o0 — S(nq(path, gne)), S is JSON.stringify, nq is aC. */
function capNoneStoredPath(filePath: string): string {
  return modelQuotedClip(filePath, NONE_STORED_PATH_CHARS)
}

export function noneStoredMessage(
  results: Array<{
    file_path: string
    status: string
    message?: string
    may_be_stored?: boolean
  }>,
): string {
  const failed = results.filter(row => row.status !== 'uploaded')
  const knownNot = failed.filter(row => row.may_be_stored !== true)
  const detail = failed
    .map((row, index) => {
      const prefix =
        row.status === 'not_attempted'
          ? 'not attempted, '
          : row.may_be_stored === true
            ? 'failed, but may be stored, '
            : ''
      return `${batchFileLabel(index, row.file_path)}: ${prefix}${(row.message ?? '').slice(0, 300)}`
    })
    .join('; ')
  const knownNotPaths = knownNot
    .map(row => capNoneStoredPath(row.file_path))
    .join(', ')
  const tail =
    knownNot.length === failed.length
      ? ''
      : knownNot.length === 0
        ? ' Before sending again, list the assets to see what is stored.'
        : ` Before sending again, list the assets to see what is stored; only these are known not to be: [${knownNotPaths}].`
  return `No file is confirmed stored. ${detail}.${tail}`
}

/**
 * densable Kf — open every file before any byte is sent. The first open
 * failure aborts the call. After the first successful read, one upload
 * grant is recorded, then the store is called. Uf codes continue until
 * Bl resent replies; anything else marks the rest not_attempted.
 */
export async function uploadAssetBatch(
  input: ArtifactInput,
  slug: string,
  pin: ArtifactAssetUploadPin | undefined,
  signal: AbortSignal | undefined,
  context: Partial<ToolUseContext> | undefined,
  pageUrl: string,
  baseDir?: string,
): Promise<{ data: ArtifactOutput }> {
  const paths = input.file_paths ?? []
  const rows = uploadBatchPins(pin, paths.length)
  if (rows.kind === 'bad') {
    return emptyErr(
      'the call no longer names the files that were approved (one file where a list was approved, a list of another length, or a file whose identity was not recorded) — retry so it is checked again',
    )
  }
  const { uploadArtifactAsset } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const { closePinnedUpload, readOpenedUpload } = await import(
    'src/services/artifactAutoReact/readPerm/uploadReadGate.js'
  )
  type Opened =
    import('src/services/artifactAutoReact/readPerm/uploadReadGate.js').OpenedUpload
  const opened: Array<Opened | undefined> = []
  const results: Array<Record<string, unknown>> = []
  try {
    for (let index = 0; index < paths.length; index++) {
      const filePath = paths[index] ?? ''
      const expanded = expandPath(filePath, baseDir)
      const row = rows.kind === 'rows' ? rows.rows[index] : undefined
      const approved = await openApprovedUpload(expanded, row, context)
      if (approved.kind === 'error') {
        const body =
          approved.reason === 'missing'
            ? 'the file was not found'
            : approved.message
                .replaceAll('file_path', 'this file')
                .replace(/[.\s]+$/, '')
        return emptyErr(
          `${batchFileLabel(index, filePath)}: ${body}. Nothing was sent.`,
        )
      }
      if (opened.some(item => item?.real === approved.opened.real)) {
        closePinnedUpload(approved.opened.fd)
        return emptyErr(
          `${batchFileLabel(index, filePath)}: names the same file as an earlier entry — list each file once. Nothing was sent.`,
        )
      }
      opened.push(approved.opened)
      await Promise.resolve()
      if (signal?.aborted) throw new AbortError()
    }
    let granted = false
    let stoppedAt: string | undefined
    let resentCount = 0
    for (let index = 0; index < paths.length; index++) {
      const filePath = paths[index] ?? ''
      if (stoppedAt !== undefined) {
        results.push({
          file_path: filePath,
          status: 'not_attempted',
          reason: 'stopped',
          message: `the call stopped at ${stoppedAt}`,
        })
        continue
      }
      if (resentCount > 0) await paceBatchUpload(signal)
      const slot = opened[index]
      opened[index] = undefined
      if (slot === undefined) {
        results.push({
          file_path: filePath,
          status: 'failed',
          reason: 'asset_upload_unexpected',
          message:
            'an unexpected error stopped this upload before anything was sent',
        })
        stoppedAt = batchFileLabel(index, filePath)
        continue
      }
      const denied = await uploadReadDenied(slot.real, context)
      if (denied !== null) {
        closePinnedUpload(slot.fd)
        const message =
          'reading this file is blocked by a Read permission rule — the upload was not attempted'
        results.push({
          file_path: filePath,
          status: 'failed',
          reason: denied,
          message,
        })
        stoppedAt = batchFileLabel(index, filePath)
        continue
      }
      const read = readOpenedUpload(slot)
      if (read.kind === 'error') {
        results.push({
          file_path: filePath,
          status: 'failed',
          reason:
            read.reason === 'missing'
              ? 'asset_upload_file_not_found'
              : `asset_upload_${read.reason}`,
          message:
            read.reason === 'missing'
              ? 'the file could not be read'
              : read.message.replaceAll('file_path', 'this file'),
        })
        stoppedAt = batchFileLabel(index, filePath)
        continue
      }
      if (!granted && rows.kind === 'rows') {
        granted = true
        await recordUploadGrantIfPinned(input, context, slug, pin)
      }
      let stored = false
      try {
        stored = true
        const uploaded = await uploadArtifactAsset({
          slug,
          filePath: expandPath(filePath, baseDir),
          bytes: read.bytes,
          signal,
        })
        if (uploaded.resent === true) resentCount += 1
        if (signal?.aborted) throw new AbortError()
        if (uploaded.kind === 'error') {
          const continuable =
            BATCH_CONTINUE_CODES.has(uploaded.code) &&
            uploaded.reason !== 'invalid_slug'
          const row = {
            file_path: filePath,
            status: 'failed' as const,
            reason: `asset_upload_${uploaded.reason}`,
            message: uploaded.message,
            ...(uploadMayBeStored(uploaded.code, uploaded.reason)
              ? { may_be_stored: true }
              : {}),
          }
          results.push(row)
          if (continuable && resentCount < BATCH_CONTINUE_LIMIT) continue
          stoppedAt = batchFileLabel(index, filePath)
          if (continuable) stoppedAt = `${stoppedAt} (${BATCH_RATE_LIMIT})`
          continue
        }
        const base = filePath.split(/[/\\]/).pop()
        results.push({
          file_path: filePath,
          status: 'uploaded',
          id: uploaded.asset.id,
          url: uploaded.asset.url,
          size_bytes: uploaded.asset.sizeBytes,
          content_type: uploaded.asset.contentType,
          ...(uploaded.asset.sha256 !== undefined
            ? { sha256: uploaded.asset.sha256 }
            : {}),
          file_name: base && base.length > 0 ? base : filePath,
        })
        if (resentCount >= BATCH_CONTINUE_LIMIT) {
          stoppedAt = `${batchFileLabel(index, filePath)} (stored; ${BATCH_RATE_LIMIT})`
        }
      } catch (error) {
        // Gold rethrows when the signal is aborted (AbortError, else new Ye).
        // DOMException is not the runner's AbortError, so wrap it.
        if (error instanceof AbortError || signal?.aborted) {
          if (error instanceof AbortError) throw error
          throw new AbortError()
        }
        results.push({
          file_path: filePath,
          status: 'failed',
          reason: 'asset_upload_unexpected',
          message: stored
            ? 'an unexpected error stopped this upload before the store answered — whether this file was stored is unknown; list the assets to check'
            : 'an unexpected error stopped this upload before anything was sent',
          ...(stored ? { may_be_stored: true } : {}),
        })
        stoppedAt = batchFileLabel(index, filePath)
      }
    }
  } finally {
    for (const slot of opened) {
      if (slot !== undefined) closePinnedUpload(slot.fd)
    }
  }
  if (!results.some(row => row.status === 'uploaded')) {
    return emptyErr(
      noneStoredMessage(
        results as Array<{
          file_path: string
          status: string
          message?: string
          may_be_stored?: boolean
        }>,
      ),
    )
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      written: { url: pageUrl },
      asset_uploads: {
        url: pageUrl,
        results,
      },
    },
  }
}

async function callUploadAsset(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
  baseDir?: string,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "upload_asset"')
  }
  if (input.file_path !== undefined && input.file_paths !== undefined) {
    return emptyErr(
      'action "upload_asset" takes `file_path` (one file) or `file_paths` (several), not both.',
    )
  }
  const publishSource =
    context === undefined
      ? undefined
      : Reflect.get(context, 'publishSourceSha256')
  if (input.file_paths !== undefined) {
    const { uploadBatchEntryError, uploadBatchShapeError } = await import(
      'src/services/artifactAutoReact/readPerm/uploadBatchList.js'
    )
    const shapeError = uploadBatchShapeError(input.file_paths)
    if (shapeError !== null) return emptyErr(shapeError)
    if (publishSource !== undefined) {
      const { UPLOAD_BATCH_FROM_SCRIPT } = await import(
        'src/services/artifactAutoReact/readPerm/uploadReadGate.js'
      )
      return emptyErr(UPLOAD_BATCH_FROM_SCRIPT)
    }
    const listError = uploadBatchEntryError(input.file_paths)
    if (listError !== null) return emptyErr(listError)
  }
  const pin = Reflect.get(input, gNe) as ArtifactAssetUploadPin | undefined
  if (
    hasForeignArtifactPin(input, gNe) ||
    (pin !== undefined && pin.slug !== parsed.slug)
  ) {
    return emptyErr(
      '`action` or `url` no longer names the artifact upload that was approved — retry so it is checked again',
    )
  }
  const { uploadArtifactAsset } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const pageUrl = artifactViewerUrlFor(parsed)
  if (input.file_paths !== undefined) {
    return uploadAssetBatch(
      input,
      parsed.slug,
      pin,
      signal,
      context,
      pageUrl,
      baseDir,
    )
  }
  if (input.file_path === undefined) {
    return emptyErr('file_path is required for action "upload_asset"')
  }
  if (pin?.batch !== undefined) {
    return emptyErr(
      'the call no longer names the files that were approved (one file where a list was approved) — retry so it is checked again',
    )
  }
  const expanded = expandPath(input.file_path, baseDir)
  const denied = await uploadReadDenied(expanded, context)
  if (denied !== null) {
    return emptyErr(
      'reading file_path is blocked by a Read permission rule — the upload was not attempted',
    )
  }
  if (publishSource !== undefined) {
    const { readAdmittedUploadBytes, UPLOAD_PIN_SOURCE_UNVERIFIED } =
      await import('src/services/artifactAutoReact/readPerm/uploadReadGate.js')
    const { extname } = await import('path')
    const { ARTIFACT_ASSET_CONTENT_TYPES } = await import(
      'src/services/artifactAutoReact/outDirPaths.js'
    )
    const { assetUploadByteLimit } = await import(
      'src/services/artifactAutoReact/assetRxl.js'
    )
    const ext = extname(expanded).toLowerCase()
    const contentType = ARTIFACT_ASSET_CONTENT_TYPES.get(ext)
    if (contentType === undefined) {
      return emptyErr(`unsupported asset type "${ext}"`)
    }
    const limit = assetUploadByteLimit(contentType)
    const admitted =
      typeof publishSource === 'string'
        ? readAdmittedUploadBytes(expanded, publishSource, limit)
        : { kind: 'unverified' as const }
    if (admitted.kind !== 'ok') return emptyErr(UPLOAD_PIN_SOURCE_UNVERIFIED)
    if (admitted.bytes.length === 0 || admitted.bytes.length > limit) {
      return emptyErr(
        admitted.bytes.length === 0
          ? 'the file is empty — nothing to upload'
          : `too large: ${Math.ceil((admitted.bytes.length * 10) / 1024 / 1024) / 10}MB (max ${limit / 1024 / 1024}MB)`,
      )
    }
    if (typeof pin?.real === 'string') {
      await recordUploadGrantIfPinned(input, context, parsed.slug, pin)
    }
    const admittedUpload = await uploadArtifactAsset({
      slug: parsed.slug,
      filePath: expanded,
      bytes: admitted.bytes,
      signal,
    })
    if (admittedUpload.kind === 'error') return emptyErr(admittedUpload.message)
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        written: { url: pageUrl },
        asset_upload: {
          id: admittedUpload.asset.id,
          url: admittedUpload.asset.url,
          size_bytes: admittedUpload.asset.sizeBytes,
          content_type: admittedUpload.asset.contentType,
          ...(admittedUpload.asset.sha256 !== undefined
            ? { sha256: admittedUpload.asset.sha256 }
            : {}),
          file_name: admittedUpload.fileName,
        },
      },
    }
  }
  const approved = await readApprovedUpload(expanded, pin, context)
  if (approved.kind === 'error') return emptyErr(approved.message)
  if (typeof pin?.real === 'string') {
    await recordUploadGrantIfPinned(input, context, parsed.slug, pin)
  }
  const r = await uploadArtifactAsset({
    slug: parsed.slug,
    filePath: expanded,
    bytes: approved.bytes,
    signal,
  })
  if (r.kind === 'error') return emptyErr(r.message)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      written: { url: pageUrl },
      asset_upload: {
        id: r.asset.id,
        url: r.asset.url,
        size_bytes: r.asset.sizeBytes,
        content_type: r.asset.contentType,
        ...(r.asset.sha256 !== undefined ? { sha256: r.asset.sha256 } : {}),
        file_name: r.fileName,
      },
    },
  }
}

async function callDeleteAsset(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "delete_asset"')
  }
  // densable eH @211244084 — checkPermissions stamps
  // `{action:"delete_asset", slug, assetId}`; call must refuse without it
  // (same class as Tat on action "delete" / gNe on upload_asset).
  const pin = Reflect.get(input, ARTIFACT_ASSET_TARGET_PIN) as
    | ArtifactAssetTargetPin
    | undefined
  const assetId = typeof input.asset_id === 'string' ? input.asset_id : ''
  if (
    hasForeignArtifactPin(input, ARTIFACT_ASSET_TARGET_PIN) ||
    pin?.action !== 'delete_asset' ||
    pin.slug !== parsed.slug ||
    pin.assetId !== assetId
  ) {
    return emptyErr(
      'This asset delete was not confirmed by the user, so nothing was deleted; retry so the confirmation is shown.',
    )
  }
  const { deleteArtifactAsset } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const r = await deleteArtifactAsset({
    slug: parsed.slug,
    id: assetId,
    signal,
  })
  if (r.kind === 'error') return emptyErr(r.message)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      asset_delete: { id: input.asset_id, deleted: r.deleted },
    },
  }
}

async function callListFiles(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  // densable n4 — case-insensitive artifact URL for list_files inputs.
  const parsed = parsedInputUrlAnyCase(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "list_files"')
  }
  const { artifactAdmitPublicRead, artifactReadGrant } = await import(
    './readSaveHooks.js'
  )
  ;(await artifactReadGrant(input, context))?.()
  const { listArtifactFiles } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const { artifactViewerUrlFor } = await import('src/utils/artifactUrl.js')
  // densable O7(D, signal, credentials, { admitPublicRead:()=>mKe(...,"files"), probeToolUseId:n.toolUseId })
  const r = await listArtifactFiles({
    slug: parsed.slug,
    signal,
    admitPublicRead: await artifactAdmitPublicRead(
      input as Record<string, unknown>,
      context,
      'files',
    ),
    ...(context?.toolUseId !== undefined
      ? { probeToolUseId: context.toolUseId }
      : {}),
  })
  // Gold single_page / public_refused messages are already in r.message.
  if (r.kind === 'error') return emptyErr(r.message)
  const { pinArtifactPath, un } = await import(
    'src/services/artifactAutoReact/store.js'
  )
  const existingPins = un().pathPins.get(parsed.slug)
  for (const f of r.files.slice(0, 256)) {
    const existing = existingPins?.get(f.path)
    if (
      existing === undefined ||
      (existing.via === 'list' && existing.sha256 !== null)
    ) {
      pinArtifactPath(parsed.slug, f.path, f.sha256, r.ver, 'list')
    }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      file_list: {
        url: artifactViewerUrlFor(parsed),
        ver: r.ver,
        files: r.files.map(f => ({
          path: f.path,
          content_type: f.contentType,
          size_bytes: f.sizeBytes,
          sha256: f.sha256,
          ...(f.live ? { live: true } : {}),
        })),
        ...(r.cowritten ? { cowritten: true } : {}),
        ...(r.publicRead ? { publicRead: true } : {}),
        ...(r.narrowed ? { narrowed: true } : {}),
        ...(r.foreign ? { foreign: true } : {}),
        ...(r.outside_writer || r.outsideOrg ? { outside_writer: true } : {}),
        ...(r.public_read || r.publicRead ? { public_read: true } : {}),
      },
    },
  }
}

async function callReadFile(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const { callArtifactReadFileAction } = await import(
    'src/services/artifactAutoReact/saveActions.js'
  )
  const { artifactAdmitPublicRead, artifactReadSaveHooks } = await import(
    './readSaveHooks.js'
  )
  const r = await callArtifactReadFileAction({
    url: input.url ?? '',
    path: input.path,
    paths: input.paths,
    out_dir: input.out_dir,
    pin: Reflect.get(input, ARTIFACT_ASSET_TARGET_PIN) as
      | ArtifactAssetTargetPin
      | undefined,
    toolInput: input,
    signal,
    agentId: context?.agentId,
    agentWorktree: context?.agentWorktree,
    hooks: await artifactReadSaveHooks(
      ArtifactTool as unknown as Tool,
      input,
      context,
    ),
    // densable: admitPublicRead:()=>mKe(g,n,D.slug,"files")
    admitPublicRead: await artifactAdmitPublicRead(input, context, 'files'),
    ...(context?.toolUseId !== undefined
      ? { probeToolUseId: context.toolUseId }
      : {}),
  })
  if ('error' in r) return emptyErr(r.error)
  const parsed = parsedInputUrlAnyCase(input.url)
  if (parsed) {
    const { pinArtifactPath, unpinArtifactPath } = await import(
      'src/services/artifactAutoReact/store.js'
    )
    if ('file_read' in r.data) {
      const fr = r.data.file_read
      if (!fr.source && fr.sha256) {
        pinArtifactPath(parsed.slug, fr.path, fr.sha256, fr.ver, 'read')
      } else {
        unpinArtifactPath(parsed.slug, fr.path)
      }
    } else if ('files_read' in r.data) {
      const frs = r.data.files_read
      for (const f of frs.files) {
        if (!('error' in f) && !f.source && f.sha256) {
          pinArtifactPath(parsed.slug, f.path, f.sha256, frs.ver, 'read')
        } else {
          unpinArtifactPath(parsed.slug, f.path)
        }
      }
    }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      ...r.data,
    },
  }
}

async function callReadAsset(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const { callArtifactReadAsset } = await import(
    'src/services/artifactAutoReact/saveActions.js'
  )
  const { artifactAdmitPublicRead, artifactReadSaveHooks } = await import(
    './readSaveHooks.js'
  )
  const r = await callArtifactReadAsset({
    url: input.url ?? '',
    asset_id: input.asset_id ?? '',
    out_dir: input.out_dir,
    pin: Reflect.get(input, ARTIFACT_ASSET_TARGET_PIN) as
      | ArtifactAssetTargetPin
      | undefined,
    toolInput: input,
    signal,
    agentId: context?.agentId,
    agentWorktree: context?.agentWorktree,
    hooks: await artifactReadSaveHooks(
      ArtifactTool as unknown as Tool,
      input,
      context,
    ),
    // densable: admitPublicRead:()=>mKe(g,n,D.slug,"assets")
    admitPublicRead: await artifactAdmitPublicRead(input, context, 'assets'),
    ...(context?.toolUseId !== undefined
      ? { probeToolUseId: context.toolUseId }
      : {}),
  })
  if ('error' in r) return emptyErr(r.error)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      asset_read: r.data.asset_read,
    },
  }
}

async function callVerify(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const { isArtifactVerifyGateOpen, fetchArtifactVerifyDiagnostics } =
    await import('src/services/artifactAutoReact/restApis.js')
  if (!isArtifactVerifyGateOpen()) {
    return emptyErr('verify is not available in this session.')
  }
  if (typeof input.url !== 'string') {
    return emptyErr(
      "Nothing to verify: pass the artifact url, or publish first. Without `url`, verify targets this session's most recent publish.",
    )
  }
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "verify"')
  }
  const { artifactViewerUrlFor } = await import('src/utils/artifactUrl.js')
  const r = await fetchArtifactVerifyDiagnostics({
    slug: parsed.slug,
    signal,
  })
  if (r.kind === 'error') return emptyErr(r.message)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      verify: {
        url: artifactViewerUrlFor(parsed),
        ver: r.ver,
        state: r.state,
        entries: r.entries,
        ...(r.truncated ? { truncated: true } : {}),
        ...(r.dropped !== undefined ? { dropped: r.dropped } : {}),
      },
    },
  }
}

async function callReadPageData(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const { runReadPageData } = await import(
    'src/services/artifactAutoReact/readPageData.js'
  )
  const r = await runReadPageData({
    url: input.url ?? '',
    schema: input.schema ?? '',
    signal,
  })
  if (!r.ok) return emptyErr(r.message)
  return {
    data: {
      id: '',
      url: r.page_data.url,
      expiresAt: '',
      page_data: r.page_data,
    },
  }
}

async function callDelete(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "delete"')
  }
  const pin = Reflect.get(input, ARTIFACT_DELETE_PIN) as
    | { slug: string }
    | undefined
  if (!pin || pin.slug !== parsed.slug) {
    return emptyErr(
      'This delete was not confirmed by the user, so nothing was deleted; retry so the confirmation is shown.',
    )
  }
  const { deleteArtifactFrame } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const { artifactViewerUrlFor } = await import('src/utils/artifactUrl.js')
  const r = await deleteArtifactFrame({ slug: parsed.slug, signal })
  if (r.kind === 'error') return emptyErr(r.message)
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      artifact_delete: {
        url: artifactViewerUrlFor(parsed),
        deleted: true,
        ...(r.alreadyGone ? { already_gone: true } : {}),
      },
    },
  }
}

async function callRoomSend(
  input: ArtifactInput,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return emptyErr('`url` must be an artifact URL for action "room_send"')
  }
  const { sendArtifactRoomEvent } = await import(
    'src/services/artifactAutoReact/restApis.js'
  )
  const { artifactViewerUrlFor } = await import('src/utils/artifactUrl.js')
  const r = sendArtifactRoomEvent(parsed.slug, input.topic ?? '', input.data)
  if (!r.ok && (r.reason === 'invalid_topic' || r.reason === 'invalid_data')) {
    return emptyErr(
      `room_send refused after permission or hook rewrites: ${r.reason}`,
    )
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      room_send: {
        url: artifactViewerUrlFor(parsed),
        topic: input.topic ?? '',
        delivered: r.ok,
        ...(r.ok ? { peers: r.peers } : { reason: r.reason }),
      },
    },
  }
}

async function callList(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const { listArtifactFrames } = await import(
    'src/services/artifactAutoReact/listFrames.js'
  )
  const r = await listArtifactFrames({
    limit: input.limit,
    scope: input.scope,
    signal,
  })
  if (r.err !== null) {
    return { data: { id: '', url: '', expiresAt: '', error: r.err } }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      artifacts: r.rows,
      ...(r.truncated ? { truncated: true } : {}),
      ...(input.scope && input.scope !== 'mine' ? { scope: input.scope } : {}),
    },
  }
}

// densable 2.1.289 DualInk workingCopyPath lives on AppState.liveReplicas
// (gold void 0; se/also never assign). Do not invent a read host here.
async function callRead(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const started = Date.now()
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: '`url` must be an artifact URL for action "read"',
      },
    }
  }
  const { readArtifactHtml } = await import(
    'src/services/artifactAutoReact/edit.js'
  )
  const { artifactAdmitPublicRead, artifactPageReadGrant } = await import(
    './readSaveHooks.js'
  )
  const r = await readArtifactHtml(
    parsed.slug,
    signal ?? new AbortController().signal,
    parsed.env,
    {
      // densable: admitPublicRead:()=>mKe(g,n,te.slug,"page")
      admitPublicRead: await artifactAdmitPublicRead(
        input as Record<string, unknown>,
        context,
        'page',
      ),
      ...(context?.toolUseId !== undefined
        ? { probeToolUseId: context.toolUseId }
        : {}),
    },
  )
  if (!r.html) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error:
          'editable' in r && r.editable === false
            ? (r.reason ?? 'read failed')
            : 'read failed',
      },
    }
  }
  // densable: if(Ae)NCo(g,n,te.slug) — only when Wu was stamped at ask time.
  const grantPage = await artifactPageReadGrant(
    input as Record<string, unknown>,
    context,
  )
  grantPage?.()
  const result = r.html
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      read: {
        url: input.url ?? '',
        bytes: Buffer.byteLength(result),
        code: 200,
        codeText: 'OK',
        result,
        durationMs: Date.now() - started,
      },
    },
  }
}

async function callComments(
  input: ArtifactInput,
  signal?: AbortSignal,
  context?: Partial<ToolUseContext>,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: '`url` must be an artifact URL for action "comments"',
      },
    }
  }
  const { readArtifactComments } = await import(
    'src/services/artifactAutoReact/commentRead.js'
  )
  const r = await readArtifactComments(
    parsed.slug,
    signal ?? new AbortController().signal,
    { env: parsed.env },
  )
  if (r.err !== null) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: r.err,
      },
    }
  }
  let threads = r.threads
  if (input.thread_id) {
    threads = threads.filter(t => t.id === input.thread_id)
    if (threads.length === 0) {
      return {
        data: {
          id: '',
          url: '',
          expiresAt: '',
          error: `no comment thread ${input.thread_id} on this artifact`,
        },
      }
    }
  }
  // Gold @210885112: s.agentId===void 0&&!Xo(s.agentContext) then HEo/lTm.
  // Tip Xo via ALS; ToolUseContext has no agentContext (KEEP).
  if (
    context?.agentId === undefined &&
    !isDelegatedObservation(getAgentContext())
  ) {
    const { markCommentsReadForCensus } = await import(
      'src/services/artifactAutoReact/commentCensus.js'
    )
    markCommentsReadForCensus(
      parsed.slug,
      threads,
      r.threads,
      r.threadsDropped === true,
    )
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      threads,
      ...(input.thread_id ? { thread_filter: input.thread_id } : {}),
      ...(r.threadsDropped ? { threads_dropped: true } : {}),
      ...(isDelegatedObservation(getAgentContext())
        ? { scoped_dispatch: true }
        : {}),
    },
  }
}

async function callResolve(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  if (!parsed) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: 'url and thread_id are required for action "resolve"',
      },
    }
  }
  const { resolveArtifactCommentThread } = await import(
    'src/services/artifactAutoReact/commentResolve.js'
  )
  const r = await resolveArtifactCommentThread({
    slug: parsed.slug,
    threadId: input.thread_id ?? '',
    signal,
  })
  if (r.kind === 'ok') {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        thread_resolved: true,
        thread_id: input.thread_id,
      },
    }
  }
  if (r.kind === 'not_activated') {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        thread_resolved: false,
        thread_id: input.thread_id,
        not_activated: true,
      },
    }
  }
  if (r.kind === 'not_authorized') {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        thread_resolved: false,
        thread_id: input.thread_id,
        not_authorized: true,
      },
    }
  }
  if (r.kind === 'summon_foreign') {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        thread_resolved: false,
        thread_id: input.thread_id,
        summon_foreign: true,
      },
    }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      thread_resolved: false,
      thread_id: input.thread_id,
      error: r.message,
    },
  }
}

async function callReply(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  const slug = parsed?.slug
  if (!slug) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        replied: false,
        error: 'url is not a recognized artifact address',
      },
    }
  }
  const { postArtifactCommentReply } = await import(
    'src/services/artifactAutoReact/commentReply.js'
  )
  const posted = await postArtifactCommentReply({
    slug,
    threadId: input.thread_id ?? '',
    text: input.text ?? '',
    signal,
    answersSummon: input.answers_summon === true,
    continuesReplyId: input.continues_reply_id,
  })
  if (posted.kind !== 'ok') {
    const msg = posted.message
    if (msg.includes('not_activated') || msg.includes('403')) {
      return {
        data: {
          id: '',
          url: '',
          expiresAt: '',
          replied: false,
          thread_id: input.thread_id,
          not_activated: true,
        },
      }
    }
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        replied: false,
        thread_id: input.thread_id,
        error: msg,
      },
    }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      replied: true,
      thread_id: input.thread_id,
      ...(posted.commentId !== undefined
        ? { comment_id: posted.commentId }
        : {}),
    },
  }
}

async function callLiveEdit(
  input: ArtifactInput,
  signal?: AbortSignal,
): Promise<{ data: ArtifactOutput }> {
  const parsed = parsedInputUrl(input.url)
  const slug = parsed?.slug
  if (!slug) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        published: false,
        error: 'url is not a recognized artifact address',
      },
    }
  }
  const { publishArtifactHtml } = await import(
    'src/services/artifactAutoReact/edit.js'
  )
  const r = await publishArtifactHtml({
    slug,
    html: input.html ?? '',
    signal: signal ?? new AbortController().signal,
  })
  if (!r.ok) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        published: false,
        error: r.message,
      },
    }
  }
  return {
    data: {
      id: '',
      url: '',
      expiresAt: '',
      published: true,
      ...(r.ver !== undefined ? { ver: r.ver } : {}),
    },
  }
}

const PUBLISH_EDITS_MAX_TOTAL_CHARS = 65536
const PUBLISH_EDITS_MAX_WORK = 268435456
const PUBLISH_EDITS_AMBIGUOUS_CAP = 100
const DEFAULT_PUBLISH_EDITS_MAX_ERROR_CHARS = 20000

const CHANGED_DURING_PUBLISH_ERRNOS = new Set([
  'ELOOP',
  'EMLINK',
  'ENXIO',
  'EISDIR',
])
const NOT_WRITABLE_ERRNOS = new Set(['EACCES', 'EPERM', 'EROFS'])

export type PublishEdit = {
  old_str: string
  new_str: string
}

export type PublishEditsNotWrittenReason =
  | 'changed_during_publish'
  | 'not_writable'
  | 'hard_linked'
  | 'write_failed'

export type PublishEditsValidationFailure =
  | { reason: 'empty_old_str'; edit: number }
  | { reason: 'malformed'; edit: number }
  | { reason: 'too_large' }

export type PublishEditsFailure =
  | PublishEditsValidationFailure
  | { reason: 'too_much_work' }
  | { reason: 'not_found'; edit: number }
  | { reason: 'ambiguous'; edit: number; count: number }
  | { reason: 'noop' }
  | { reason: 'json_invalid' }

export type PublishEditsResult =
  | { ok: true; content: string }
  | ({ ok: false } & PublishEditsFailure)

function isWellFormedUnicode(s: string): boolean {
  const maybeWellFormed = (s as unknown as { isWellFormed?: () => boolean })
    .isWellFormed
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(s)
  }
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    s,
  )
}

function isValidJson(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

function countOccurrencesCapped(haystack: string, needle: string): number {
  let count = 0
  for (
    let idx = haystack.indexOf(needle);
    idx !== -1 && count < PUBLISH_EDITS_AMBIGUOUS_CAP;
    idx = haystack.indexOf(needle, idx + 1)
  ) {
    count++
  }
  return count
}

/** Official `UFs` @286664862 — pre-validate inline publish edits. */
export function validatePublishEdits(
  edits: readonly PublishEdit[],
): PublishEditsValidationFailure | undefined {
  let total = 0
  for (let i = 0; i < edits.length; i++) {
    const { old_str, new_str } = edits[i]!
    if (old_str === '') return { reason: 'empty_old_str', edit: i }
    if (new_str.includes('\x00')) return { reason: 'malformed', edit: i }
    total += old_str.length + new_str.length
    if (total > PUBLISH_EDITS_MAX_TOTAL_CHARS) return { reason: 'too_large' }
  }
  return undefined
}

function applyEditOpsSequential(
  content: string,
  ops: readonly { find: string; replace: string }[],
):
  | { ok: true; content: string }
  | { ok: false; reason: 'malformed' | 'not_found' | 'ambiguous'; op: number }
  | { ok: false; reason: 'noop' } {
  let cur = content
  for (let i = 0; i < ops.length; i++) {
    const { find, replace } = ops[i]!
    if (!isWellFormedUnicode(find) || !isWellFormedUnicode(replace)) {
      return { ok: false, reason: 'malformed', op: i }
    }
    const idx = find === '' ? -1 : cur.indexOf(find)
    if (idx === -1) return { ok: false, reason: 'not_found', op: i }
    if (cur.indexOf(find, idx + 1) !== -1) {
      return { ok: false, reason: 'ambiguous', op: i }
    }
    cur = cur.slice(0, idx) + replace + cur.slice(idx + find.length)
  }
  if (cur === content) return { ok: false, reason: 'noop' }
  return { ok: true, content: cur }
}

/** Official `BFs` + `Zxo` @286664862 — apply sequential exact edits with CRLF normalization. */
export function applyPublishEdits(
  content: string,
  edits: readonly PublishEdit[],
  options: { json?: boolean } = {},
): PublishEditsResult {
  const precheck = validatePublishEdits(edits)
  if (precheck !== undefined) return { ok: false, ...precheck }
  if (edits.length * content.length > PUBLISH_EDITS_MAX_WORK) {
    return { ok: false, reason: 'too_much_work' }
  }
  const isCrlf = detectLineEndingsForString(content) === 'CRLF'
  const normalize = (s: string) => (isCrlf ? s.replaceAll('\r\n', '\n') : s)
  const normalizedContent = normalize(content)
  const ops = edits.map(e => ({
    find: normalize(e.old_str),
    replace: normalize(e.new_str),
  }))
  const res = applyEditOpsSequential(normalizedContent, ops)
  if (!res.ok) {
    switch (res.reason) {
      case 'noop':
        return { ok: false, reason: 'noop' }
      case 'ambiguous': {
        let cur = normalizedContent
        for (let i = 0; i < res.op; i++) {
          const { find, replace } = ops[i]!
          const idx = cur.indexOf(find)
          cur = cur.slice(0, idx) + replace + cur.slice(idx + find.length)
        }
        return {
          ok: false,
          reason: 'ambiguous',
          edit: res.op,
          count: countOccurrencesCapped(cur, ops[res.op]!.find),
        }
      }
      default:
        return { ok: false, reason: res.reason, edit: res.op }
    }
  }
  if (
    options.json === true &&
    isValidJson(normalizedContent) &&
    !isValidJson(res.content)
  ) {
    return { ok: false, reason: 'json_invalid' }
  }
  return isCrlf
    ? {
        ok: true,
        content: res.content.replaceAll('\r\n', '\n').split('\n').join('\r\n'),
      }
    : res
}

function describePublishEditsFailure(
  err: PublishEditsFailure,
  editCount: number,
  contentLength: number,
): string {
  switch (err.reason) {
    case 'empty_old_str':
      return `edits[${err.edit}] old_str is empty`
    case 'malformed':
      return `edits[${err.edit}] has a NUL character in new_str, or a broken character (an unpaired surrogate) in old_str or new_str`
    case 'too_large':
      return `old_str and new_str add up to more than ${PUBLISH_EDITS_MAX_TOTAL_CHARS} characters over all the edits; make a change that large with Edit and publish without edits`
    case 'too_much_work':
      return `${editCount} edits on a file of ${contentLength} characters is more than one publish call will apply; send at most ${Math.max(1, Math.floor(PUBLISH_EDITS_MAX_WORK / Math.max(1, contentLength)))} edits per call for a file this size, over as many calls as the change needs`
    case 'not_found':
      return `edits[${err.edit}] old_str does not occur in the file`
    case 'ambiguous':
      return `edits[${err.edit}] old_str occurs ${err.count >= PUBLISH_EDITS_AMBIGUOUS_CAP ? 'at least ' : ''}${err.count} times in the file; include more of the surrounding text so that it occurs once`
    case 'noop':
      return 'the edits leave the file unchanged (it already reads that way); publish the file without edits if it should go out as it is'
    case 'json_invalid':
      return 'after these edits the file would no longer be valid JSON, which the page that reads it needs; correct the edit that breaks it (a missing comma, quote or bracket) and send this publish again with all of its edits'
  }
}

/** Official `jFs` @286664862 — format inline publish edits error message. */
export function formatPublishEditsError(
  err: PublishEditsFailure,
  edits: readonly PublishEdit[],
  content: string,
  maxChars: number = DEFAULT_PUBLISH_EDITS_MAX_ERROR_CHARS,
): string {
  const prefix = `No edits were applied and nothing was published: ${describePublishEditsFailure(err, edits.length, content.length)}.`
  if (err.reason !== 'not_found' && err.reason !== 'ambiguous') {
    return prefix
  }
  const withFile = `${prefix} The file's current text follows; copy old_str from it exactly and send the publish again.\n\n${content}`
  if (withFile.length <= maxChars) return withFile
  return `${prefix} The file is too long to show here: Read the file at file_path, copy old_str from it exactly and send the publish again.`
}

/** Official `WFs` @284127990 — re-encode edited text preserving original BOM/UTF-16LE. */
export function encodeWithOriginalBom(
  origBytes: Uint8Array,
  text: string,
): Buffer {
  if (origBytes[0] === 0xff && origBytes[1] === 0xfe) {
    return Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(text, 'utf16le'),
    ])
  }
  const hasUtf8Bom =
    origBytes[0] === 0xef && origBytes[1] === 0xbb && origBytes[2] === 0xbf
  return Buffer.concat([
    ...(hasUtf8Bom ? [Buffer.from([0xef, 0xbb, 0xbf])] : []),
    Buffer.from(text, 'utf8'),
  ])
}

/** Official `Pia` @284126732 — format post-publish disk writeback note. */
export function formatPublishEditsWritebackNote(
  count: number,
  target: 'page' | 'artifact',
  notWritten?: PublishEditsNotWrittenReason,
): string {
  const what = target === 'page' ? 'the published page' : 'what was published'
  if (notWritten === undefined) {
    return count === 1
      ? `The edit was written to the file after it was published, so the file matches ${what}.`
      : `The ${count} edits were written to the file after it was published, so the file matches ${what}.`
  }
  const single = count === 1
  const lead = `Published \u2014 ${target === 'page' ? 'the page' : 'the artifact'} now has ${single ? 'the edit' : `the ${count} edits`}, but the file at file_path does not`
  if (notWritten === 'write_failed') {
    return `${lead}: writing it back failed, and the file may be partly written. Read it before anything else, restore it to the published text (${what}, ${single ? 'the edit' : 'the edits'} included), and only then publish it again; publishing it as it is could put damaged content ${target === 'page' ? 'on the page' : 'in the artifact'}.`
  }
  const reasonText =
    notWritten === 'changed_during_publish'
      ? 'it changed on disk while the publish ran, so it was left as it is'
      : notWritten === 'not_writable'
        ? 'it could not be opened for writing (read-only), so it was left as it is'
        : 'it has other names on disk (a hard link), so it was left as it is'
  return `${lead} (${reasonText}). Apply the same ${single ? 'edit' : 'edits'} to that file with Edit before you publish it again${notWritten === 'hard_linked' ? ', and publish it without `edits` while it has other names' : ''}; publishing it as it is would revert ${single ? 'it' : 'them'}.`
}

function decodePublishSourceBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes)
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function getErrnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined
}

/** Official `Jf` @314151000 — guarded disk writeback after publish succeeds. */
export async function writePublishEditsBack(opts: {
  path: string
  origSize: number
  origSha256: string
  identity: { dev: bigint; ino: bigint }
  expectedRealParentDir: string
  leafWasLink: boolean
  bytes: Buffer
}): Promise<
  { kind: 'written'; mtimeMs: number } | { kind: PublishEditsNotWrittenReason }
> {
  // Never write edits back through a leaf symlink.
  if (opts.leafWasLink) {
    return { kind: 'changed_during_publish' }
  }
  try {
    const [preLinkStat, currentRealParent] = await Promise.all([
      lstat(opts.path, { bigint: true }),
      realpath(dirname(opts.path)),
    ])
    if (
      preLinkStat.isSymbolicLink() ||
      currentRealParent !== opts.expectedRealParentDir
    ) {
      return { kind: 'changed_during_publish' }
    }
  } catch (err) {
    const code = getErrnoCode(err)
    if (
      code === 'ENOENT' ||
      (code !== undefined && CHANGED_DURING_PUBLISH_ERRNOS.has(code))
    ) {
      return { kind: 'changed_during_publish' }
    }
    if (code !== undefined && NOT_WRITABLE_ERRNOS.has(code)) {
      return { kind: 'not_writable' }
    }
    return { kind: 'write_failed' }
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(
      opts.path,
      fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0),
    )
  } catch (err) {
    const code = getErrnoCode(err)
    if (
      code === 'ENOENT' ||
      (code !== undefined && CHANGED_DURING_PUBLISH_ERRNOS.has(code))
    ) {
      return { kind: 'changed_during_publish' }
    }
    if (code !== undefined && NOT_WRITABLE_ERRNOS.has(code)) {
      return { kind: 'not_writable' }
    }
    return { kind: 'write_failed' }
  }

  try {
    const st = await fh.stat({ bigint: true })
    if (
      !st.isFile() ||
      st.size !== BigInt(opts.origSize) ||
      st.dev !== opts.identity.dev ||
      st.ino !== opts.identity.ino
    ) {
      return { kind: 'changed_during_publish' }
    }
    // Post-open symlink containment & parent directory re-verification
    const [postLinkStat, postRealParent] = await Promise.all([
      lstat(opts.path, { bigint: true }),
      realpath(dirname(opts.path)),
    ])
    if (
      postLinkStat.isSymbolicLink() ||
      postLinkStat.dev !== st.dev ||
      postLinkStat.ino !== st.ino ||
      postRealParent !== opts.expectedRealParentDir
    ) {
      return { kind: 'changed_during_publish' }
    }
    const existing = Buffer.allocUnsafe(opts.origSize)
    let totalRead = 0
    while (totalRead < opts.origSize) {
      const { bytesRead } = await fh.read(
        existing,
        totalRead,
        opts.origSize - totalRead,
        totalRead,
      )
      if (bytesRead <= 0) {
        return { kind: 'changed_during_publish' }
      }
      totalRead += bytesRead
    }
    if (sha256Hex(existing) !== opts.origSha256) {
      return { kind: 'changed_during_publish' }
    }
    if (st.nlink > 1n) {
      return { kind: 'hard_linked' }
    }
    let written = 0
    while (written < opts.bytes.length) {
      const { bytesWritten } = await fh.write(
        opts.bytes,
        written,
        opts.bytes.length - written,
        written,
      )
      if (bytesWritten <= 0) {
        return { kind: 'write_failed' }
      }
      written += bytesWritten
    }
    await fh.truncate(opts.bytes.length)
    await fh.sync().catch(() => {})
    const afterStat = await fh.stat()
    return { kind: 'written', mtimeMs: afterStat.mtimeMs }
  } catch {
    return { kind: 'write_failed' }
  } finally {
    await fh.close().catch(() => {})
  }
}

export type CombinedPublishFileEntry = {
  path: string
  localPath: string
  contentType?: string
}

export type CombinedPublishFilesPlan =
  | {
      ok: true
      indexFilePath: string | undefined
      auxiliaryWrites: CombinedPublishFileEntry[]
      deletions: string[]
    }
  | {
      ok: false
      error: string
    }

function normalizeArtifactPublishedPath(raw: string): string {
  return raw.normalize('NFC').replace(/^\.\//, '')
}

function validateArtifactPublishedPath(
  rawPath: string,
  rootDir?: string,
): { ok: true; pubPath: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, error: 'files entry has an empty published path' }
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)
  ) {
    return {
      ok: false,
      error: `Invalid published path "${rawPath}": must be a relative path without leading "/", backslashes, or ".." segments.`,
    }
  }
  const pubPath = normalizeArtifactPublishedPath(trimmed)
  if (
    !pubPath ||
    pubPath.startsWith('/') ||
    pubPath.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(pubPath)
  ) {
    return {
      ok: false,
      error: `Invalid published path "${rawPath}": must be a relative path without leading "/", backslashes, or ".." segments.`,
    }
  }
  if (rootDir !== undefined) {
    const resolvedRoot = resolve(rootDir)
    const resolvedCandidate = resolve(resolvedRoot, pubPath)
    const rel = relative(resolvedRoot, resolvedCandidate)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      return {
        ok: false,
        error: `Invalid published path "${rawPath}": resolves outside root directory.`,
      }
    }
  }
  return { ok: true, pubPath }
}

/**
 * Official 2.1.339 (#32): normalize combined `edits` + `files` / `root` publish
 * inputs. Supports both array form (`Array<{ path, file_path?, contentType? }>`)
 * and `Record<string, unknown>` map form (including `null` deletion entries),
 * validates `null` deletions against new vs existing artifacts, and rejects
 * combining inline `edits` with deleting the edited target page.
 */
export function resolveCombinedPublishFiles(opts: {
  filePath?: string
  files?:
    | Array<{
        path: string
        contentType?: string
        file_path?: string | null
      }>
    | Record<string, unknown>
  root?: string
  targetPath: string
  isExistingArtifact: boolean
  hasEdits: boolean
}): CombinedPublishFilesPlan {
  const rootDir =
    typeof opts.root === 'string' && opts.root.trim() !== ''
      ? opts.root
      : undefined
  const validatedTarget = validateArtifactPublishedPath(
    opts.targetPath,
    rootDir,
  )
  if (!validatedTarget.ok) {
    return validatedTarget
  }
  const normalizedTarget = validatedTarget.pubPath
  let indexFilePath =
    typeof opts.filePath === 'string' && opts.filePath !== ''
      ? opts.filePath
      : undefined
  const auxiliaryWrites: CombinedPublishFileEntry[] = []
  const deletions: string[] = []

  const resolveLocalPath = (
    publishedPath: string,
    explicitLocal?: string,
  ): string | undefined => {
    if (typeof explicitLocal === 'string' && explicitLocal.trim() !== '') {
      if (
        rootDir !== undefined &&
        !explicitLocal.startsWith('/') &&
        !/^[A-Za-z]:[\\/]/.test(explicitLocal)
      ) {
        return join(rootDir, explicitLocal)
      }
      return explicitLocal
    }
    if (rootDir !== undefined) {
      return join(rootDir, publishedPath)
    }
    return undefined
  }

  const recordEntry = (
    rawPath: string,
    value: unknown,
  ): { ok: true } | { ok: false; error: string } => {
    const validatedPath = validateArtifactPublishedPath(rawPath, rootDir)
    if (!validatedPath.ok) {
      return validatedPath
    }
    const pubPath = validatedPath.pubPath
    if (value === null) {
      if (!opts.isExistingArtifact) {
        return {
          ok: false,
          error: `Cannot delete "${pubPath}" with null when publishing a new artifact; null file deletions are only valid when updating an existing artifact.`,
        }
      }
      if (opts.hasEdits && pubPath === normalizedTarget) {
        return {
          ok: false,
          error: `Cannot combine inline edits with deleting "${pubPath}".`,
        }
      }
      deletions.push(pubPath)
      return { ok: true }
    }
    let explicitFilePath: string | undefined
    let contentType: string | undefined
    if (typeof value === 'string') {
      explicitFilePath = value
    } else if (value !== null && typeof value === 'object') {
      const rec = value as Record<string, unknown>
      if (rec.file_path === null) {
        return recordEntry(rawPath, null)
      }
      if (typeof rec.file_path === 'string') {
        explicitFilePath = rec.file_path
      }
      if (typeof rec.contentType === 'string') {
        contentType = rec.contentType
      }
    } else if (value !== undefined) {
      return {
        ok: false,
        error: `Invalid files entry for "${pubPath}": expected a local file path, object, or null.`,
      }
    }
    const resolvedLocal = resolveLocalPath(pubPath, explicitFilePath)
    if (!resolvedLocal) {
      return {
        ok: false,
        error: `files entry "${pubPath}" requires file_path or root to locate the local file.`,
      }
    }
    if (pubPath === normalizedTarget) {
      indexFilePath ??= resolvedLocal
    } else {
      auxiliaryWrites.push({
        path: pubPath,
        localPath: resolvedLocal,
        ...(contentType !== undefined ? { contentType } : {}),
      })
    }
    return { ok: true }
  }

  if (Array.isArray(opts.files)) {
    for (const item of opts.files) {
      const res = recordEntry(item.path, item)
      if (!res.ok) return res
    }
  } else if (
    opts.files !== undefined &&
    opts.files !== null &&
    typeof opts.files === 'object'
  ) {
    for (const [pubPath, val] of Object.entries(opts.files)) {
      const res = recordEntry(pubPath, val)
      if (!res.ok) return res
    }
  }

  if (indexFilePath === undefined && rootDir !== undefined) {
    indexFilePath = join(rootDir, normalizedTarget)
  }

  return {
    ok: true,
    indexFilePath,
    auxiliaryWrites,
    deletions,
  }
}

async function callUpload(
  input: ArtifactInput,
  context?: Partial<ToolUseContext>,
  baseDir?: string,
): Promise<{ data: ArtifactOutput }> {
  const { hash } = input
  const parsedUrlEarly = parsedInputUrlAnyCase(input.url)
  const targetPathEarly = normalizeArtifactPublishedPath(
    input.path ?? 'index.html',
  )
  const rawEditsEarly = (input as { edits?: readonly PublishEdit[] }).edits
  const hasEditsEarly = rawEditsEarly !== undefined && rawEditsEarly.length > 0

  // Official 2.1.339 (#32): full combined `edits` + `files` / `root` handling
  // (array and Record map forms, auxiliary uploads alongside inline edits, and
  // `null` deletion validation for new vs existing artifacts).
  const combinedPlan = resolveCombinedPublishFiles({
    filePath: input.file_path,
    files: (
      input as {
        files?:
          | Array<{
              path: string
              contentType?: string
              file_path?: string | null
            }>
          | Record<string, unknown>
      }
    ).files,
    root: (input as { root?: string }).root,
    targetPath: targetPathEarly,
    isExistingArtifact:
      parsedUrlEarly !== null || (typeof hash === 'string' && hash.length > 0),
    hasEdits: hasEditsEarly,
  })
  if (!combinedPlan.ok) {
    return emptyErr(combinedPlan.error)
  }
  const file_path = combinedPlan.indexFilePath
  if (typeof file_path !== 'string' || file_path === '') {
    return emptyErr('file_path is required to upload')
  }
  const ttl = input.ttl ?? 7
  // Cloud-artifacts upload always uploads/creates a new artifact (never updates
  // an existing hosted `input.url`), so treat every callUpload as a new artifact
  // to prevent bypassing orgRequiresNewArtifactApproval with an arbitrary url.
  const isNewArtifact = true

  // Official 2.1.327 (#420/#421/#514/#515): enforce human approval before
  // creating a new artifact when the organization requires it.
  const appStateForApproval = context?.getAppState?.() as
    | {
        orgRequiresNewArtifactApproval?: boolean
        toolPermissionContext?: { mode?: string }
      }
    | undefined
  if (isNewArtifact && isOrgNewArtifactApprovalRequired(appStateForApproval)) {
    const surfaceOpts = buildNewArtifactOrgApprovalSurfaceOpts(
      context,
      appStateForApproval?.toolPermissionContext?.mode,
    )
    const surfaceDenial = checkNewArtifactOrgApprovalSurface({
      orgRequiresNewArtifactApproval: true,
      isNewArtifact,
      ...surfaceOpts,
    })
    if (surfaceDenial?.behavior === 'deny') {
      return emptyErr(surfaceDenial.message)
    }
    const surface = resolveNewArtifactApprovalSurface(surfaceOpts)
    const personOnlyAskRecorded = consumeNewArtifactPersonOnlyAsk(
      context?.toolUseId,
    )
    const ctxMeta = context as unknown as
      | {
          toolDecisions?: Map<string, { source?: string; decision?: string }>
          allowGivenBy?: { toolUseId?: string; approver?: string }
          permissionPipelineResult?: {
            behavior?: string
            personOnly?: boolean
            decisionReason?: { type?: string; hookSource?: string }
          }
          permissionPhase?: {
            pipeline?: {
              result?: {
                behavior?: string
                personOnly?: boolean
                decisionReason?: { type?: string; hookSource?: string }
              }
            }
          }
          lateAnswerFor?: string
        }
      | undefined
    const explicitPipelineResult =
      ctxMeta?.permissionPipelineResult ??
      ctxMeta?.permissionPhase?.pipeline?.result
    if (
      !isNewArtifactApprovedByPerson({
        toolUseId: context?.toolUseId,
        toolDecisions: ctxMeta?.toolDecisions,
        allowGivenBy: ctxMeta?.allowGivenBy,
        permissionPipelineResult:
          explicitPipelineResult ??
          (ctxMeta?.allowGivenBy === undefined && personOnlyAskRecorded
            ? { behavior: 'ask', personOnly: true }
            : undefined),
        lateAnswerFor: ctxMeta?.lateAnswerFor,
        surface,
      })
    ) {
      return emptyErr(
        "The user's organization requires a person to approve each new artifact, and no human approval was recorded for this call. Nothing was created or published.",
      )
    }
  }

  const expanded = expandPath(file_path, baseDir)
  if (
    isDeviceOrNtNamespacePath(expanded) ||
    isDeviceOrNtNamespacePath(file_path)
  ) {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error:
          'file_path: device- or NT-namespace paths cannot be published — spell the path plainly',
      },
    }
  }

  const rawEdits = (input as { edits?: readonly PublishEdit[] }).edits
  const edits =
    rawEdits !== undefined && rawEdits.length === 0 ? undefined : rawEdits

  // Defense-in-depth runtime Read & Write permission checks when permission context is present.
  const permSource = artifactPermissionSource(context)
  const getNormalizedPerms = async () => {
    if (permSource === undefined) return undefined
    const { de } = await import(
      'src/services/artifactAutoReact/readPerm/rules.js'
    )
    const { getEmptyToolPermissionContext } = await import('src/Tool.js')
    const rawPerms = de(permSource)
    const emptyPerms = getEmptyToolPermissionContext()
    return {
      ...emptyPerms,
      ...rawPerms,
      additionalWorkingDirectories:
        rawPerms?.additionalWorkingDirectories ??
        emptyPerms.additionalWorkingDirectories,
      alwaysAllowRules:
        rawPerms?.alwaysAllowRules ?? emptyPerms.alwaysAllowRules,
      alwaysDenyRules: rawPerms?.alwaysDenyRules ?? emptyPerms.alwaysDenyRules,
      alwaysAskRules: rawPerms?.alwaysAskRules ?? emptyPerms.alwaysAskRules,
    }
  }
  const normalizedPerms = await getNormalizedPerms()
  if (normalizedPerms !== undefined) {
    const { checkReadPermissionForTool, checkWritePermissionForTool } =
      await import('src/utils/permissions/filesystem.js')
    const { getDenyRuleForTool } = await import(
      'src/utils/permissions/permissions.js'
    )
    const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
    if (getDenyRuleForTool(normalizedPerms, FileReadTool) !== null) {
      return emptyErr(
        `Permission to read ${expanded} has been denied by a Read permission rule.`,
      )
    }
    const readVerdict = checkReadPermissionForTool(
      FileReadTool,
      { file_path: expanded },
      normalizedPerms,
    )
    if (readVerdict.behavior === 'deny') {
      return emptyErr(readVerdict.message)
    }
    if (edits !== undefined) {
      const { FileEditTool } = await import('../FileEditTool/FileEditTool.js')
      if (getDenyRuleForTool(normalizedPerms, FileEditTool) !== null) {
        return emptyErr(
          `Permission to edit ${expanded} has been denied by an Edit permission rule.`,
        )
      }
      const writeVerdict = checkWritePermissionForTool(
        FileEditTool,
        { file_path: expanded, old_string: '', new_string: '' },
        normalizedPerms,
      )
      if (writeVerdict.behavior === 'deny') {
        return emptyErr(writeVerdict.message)
      }
    }
  }

  // FD-pinned source read: open once, fstat + verify symlink/pin + read from the same fd (no TOCTOU).
  let size: number
  let fileDev: bigint
  let fileIno: bigint
  let fileMtimeNs: bigint
  let fileLeafWasLink = false
  let expectedRealParentDir = ''
  let origBytes: Buffer
  try {
    const [linkStat, realParent] = await Promise.all([
      lstat(expanded, { bigint: true }),
      realpath(dirname(expanded)),
    ])
    fileLeafWasLink = linkStat.isSymbolicLink()
    expectedRealParentDir = realParent

    let openTarget = expanded
    let expectedIdentity = linkStat
    // If symlink, resolve canonical target once, re-check Read permission
    // against it when perms are present, and pin open() to that canonical target.
    if (fileLeafWasLink) {
      const resolvedReal = await realpath(expanded)
      if (normalizedPerms !== undefined) {
        const { checkReadPermissionForTool } = await import(
          'src/utils/permissions/filesystem.js'
        )
        const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
        const resolvedVerdict = checkReadPermissionForTool(
          FileReadTool,
          { file_path: resolvedReal },
          normalizedPerms,
        )
        if (resolvedVerdict.behavior === 'deny') {
          return emptyErr(resolvedVerdict.message)
        }
      }
      openTarget = resolvedReal
      expectedIdentity = await lstat(resolvedReal, { bigint: true })
    }

    const fh = await open(
      openTarget,
      fsConstants.O_RDONLY |
        (fsConstants.O_NONBLOCK ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0),
    )
    try {
      const fileStat = await fh.stat({ bigint: true })
      if (!fileStat.isFile()) {
        return {
          data: {
            id: '',
            url: '',
            expiresAt: '',
            error: `Path is not a regular file: ${expanded}`,
          },
        }
      }
      if (
        fileStat.dev !== expectedIdentity.dev ||
        fileStat.ino !== expectedIdentity.ino
      ) {
        return emptyErr(
          `Source file changed before reading (inode mismatch): ${expanded}`,
        )
      }
      size = Number(fileStat.size)
      fileDev = fileStat.dev
      fileIno = fileStat.ino
      fileMtimeNs = fileStat.mtimeNs

      // Official 2.1.327 (#419): verify the source file still matches the pin
      // captured at permission-approval time (ignoring mtimeNs-only drift when
      // sha256/heldSha256 is pinned).
      const approvedSourcePin =
        (context?.toolUseId
          ? consumeApprovedPublishSourcePin(context.toolUseId)
          : undefined) ??
        consumeApprovedPublishSourcePin(file_path) ??
        consumeApprovedPublishSourcePin(expanded)
      if (
        approvedSourcePin !== undefined &&
        !publishSourcePinMatches(approvedSourcePin, {
          kind: 'file',
          dev: fileDev,
          ino: fileIno,
          sizeBytes: BigInt(size),
          mtimeNs: fileMtimeNs,
          leafWasLink: fileLeafWasLink,
        })
      ) {
        return emptyErr(
          `The source file ${file_path} changed between approval and publish; nothing was published. Re-read or re-approve before publishing again.`,
        )
      }

      if (size > 10 * 1024 * 1024) {
        return {
          data: {
            id: '',
            url: '',
            expiresAt: '',
            error: `File is ${size} bytes; backend limit is 10MB.`,
          },
        }
      }

      const buf = Buffer.allocUnsafe(size)
      let totalRead = 0
      while (totalRead < size) {
        const { bytesRead } = await fh.read(
          buf,
          totalRead,
          size - totalRead,
          totalRead,
        )
        if (bytesRead <= 0) break
        totalRead += bytesRead
      }
      const extra = Buffer.alloc(1)
      const extraRead = await fh.read(extra, 0, 1, size)
      if (totalRead !== size || extraRead.bytesRead !== 0) {
        return emptyErr(
          `The source file ${file_path} changed while reading; nothing was published. Re-read or re-approve before publishing again.`,
        )
      }
      origBytes = buf

      const expectedSha =
        approvedSourcePin?.sha256 ?? approvedSourcePin?.heldSha256
      if (expectedSha !== undefined && sha256Hex(origBytes) !== expectedSha) {
        return emptyErr(
          `The source file ${file_path} changed between approval and publish; nothing was published. Re-read or re-approve before publishing again.`,
        )
      }
    } finally {
      await fh.close().catch(() => {})
    }
  } catch (err) {
    const code = getErrnoCode(err)
    if (code === 'EISDIR') {
      return {
        data: {
          id: '',
          url: '',
          expiresAt: '',
          error: `Path is not a regular file: ${expanded}`,
        },
      }
    }
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: `File does not exist or is not readable: ${expanded}`,
      },
    }
  }
  let rawContent = decodePublishSourceBytes(origBytes)

  if (edits !== undefined) {
    const editResult = applyPublishEdits(rawContent, edits)
    if (!editResult.ok) {
      return emptyErr(formatPublishEditsError(editResult, edits, rawContent))
    }
    rawContent = editResult.content
  }

  const lowerPath = expanded.toLowerCase()
  let html: string
  if (lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) {
    html = rawContent
  } else if (lowerPath.endsWith('.md') || lowerPath.endsWith('.markdown')) {
    html = markdownToHtml(rawContent, expanded)
  } else {
    return {
      data: {
        id: '',
        url: '',
        expiresAt: '',
        error: `Unsupported file extension. Accepted: .html, .htm, .md, .markdown — got: ${file_path}`,
      },
    }
  }

  const bodySha256 = sha256Hex(Buffer.from(rawContent, 'utf8'))
  const withEdits = edits !== undefined
  const forced = input.force === true
  const parsedUrl = parsedUrlEarly
  const targetPath = targetPathEarly

  // Official 2.1.339 (#32): read and validate auxiliary files before publishing
  // anything so combined `edits` + `files`/`root` stays atomic.
  const preparedAuxFiles: Array<{
    path: string
    expandedPath: string
    bytes: Buffer
    sha256: string
    contentType?: string
  }> = []
  for (const aux of combinedPlan.auxiliaryWrites) {
    const auxExpanded = expandPath(aux.localPath, baseDir)
    if (
      isDeviceOrNtNamespacePath(auxExpanded) ||
      isDeviceOrNtNamespacePath(aux.localPath)
    ) {
      return emptyErr(
        `files["${aux.path}"]: device- or NT-namespace paths cannot be published — spell the path plainly`,
      )
    }
    if (normalizedPerms !== undefined) {
      const { checkReadPermissionForTool } = await import(
        'src/utils/permissions/filesystem.js'
      )
      const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
      const auxReadVerdict = checkReadPermissionForTool(
        FileReadTool,
        { file_path: auxExpanded },
        normalizedPerms,
      )
      if (auxReadVerdict.behavior === 'deny') {
        return emptyErr(auxReadVerdict.message)
      }
    }
    try {
      const auxStat = await lstat(auxExpanded, { bigint: true })
      const auxTarget = await realpath(auxExpanded)
      if (isDeviceOrNtNamespacePath(auxTarget)) {
        return emptyErr(
          `files["${aux.path}"]: device- or NT-namespace paths cannot be published — spell the path plainly`,
        )
      }
      if (
        normalizedPerms !== undefined &&
        (auxStat.isSymbolicLink() || auxTarget !== auxExpanded)
      ) {
        const { checkReadPermissionForTool } = await import(
          'src/utils/permissions/filesystem.js'
        )
        const { FileReadTool } = await import('../FileReadTool/FileReadTool.js')
        const resolvedAuxVerdict = checkReadPermissionForTool(
          FileReadTool,
          { file_path: auxTarget },
          normalizedPerms,
        )
        if (resolvedAuxVerdict.behavior === 'deny') {
          return emptyErr(resolvedAuxVerdict.message)
        }
      }
      const auxFh = await open(
        auxTarget,
        fsConstants.O_RDONLY |
          (fsConstants.O_NONBLOCK ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0),
      )
      try {
        const st = await auxFh.stat({ bigint: true })
        if (!st.isFile()) {
          return emptyErr(
            `Auxiliary file "${aux.path}" is not a regular file: ${auxExpanded}`,
          )
        }
        const auxSize = Number(st.size)
        if (auxSize > 10 * 1024 * 1024) {
          return emptyErr(
            `Auxiliary file "${aux.path}" is ${auxSize} bytes; backend limit is 10MB.`,
          )
        }
        const auxBuf = Buffer.allocUnsafe(auxSize)
        let auxRead = 0
        while (auxRead < auxSize) {
          const { bytesRead } = await auxFh.read(
            auxBuf,
            auxRead,
            auxSize - auxRead,
            auxRead,
          )
          if (bytesRead <= 0) break
          auxRead += bytesRead
        }
        preparedAuxFiles.push({
          path: aux.path,
          expandedPath: auxExpanded,
          bytes: auxBuf.subarray(0, auxRead),
          sha256: sha256Hex(auxBuf.subarray(0, auxRead)),
          ...(aux.contentType !== undefined
            ? { contentType: aux.contentType }
            : {}),
        })
      } finally {
        await auxFh.close().catch(() => {})
      }
    } catch {
      return emptyErr(
        `Auxiliary file "${aux.path}" does not exist or is not readable: ${auxExpanded}`,
      )
    }
  }

  const {
    diffPublishPathPins,
    formatPathPinRefusalMessage,
    recordPublishedPathPins,
    un: getArtifactStore,
  } = await import('src/services/artifactAutoReact/store.js')
  const artifactStore = getArtifactStore()

  let liveFilesByPath: Map<string, string> | undefined
  if (parsedUrl !== null) {
    const refused = artifactStore.refusedPublishBodies.get(parsedUrl.slug)
    if (
      refused !== undefined &&
      refused.sha256 === bodySha256 &&
      (!forced || refused.forceRefused === true)
    ) {
      if (refused.unviewed === true && refused.live !== undefined) {
        return emptyErr(formatUnviewedResendRefusal(refused.live, withEdits))
      }
      if (
        refused.observedFrom !== undefined &&
        refused.observedFrom === (context?.agentId ?? 'main')
      ) {
        return emptyErr(
          formatSameTurnConflictPrompt(refused.live, forced, withEdits),
        )
      }
      const pinnedTarget = artifactStore.pathPins
        .get(parsedUrl.slug)
        ?.get(targetPath)
      if (
        refused.live !== undefined &&
        pinnedTarget?.via === 'read' &&
        pinnedTarget.ver === refused.live
      ) {
        return emptyErr(
          formatCheckedConflictPrompt(
            refused.live,
            refused.unreadSourcePath,
            forced,
            withEdits,
          ),
        )
      }
      return emptyErr(
        formatConflictMergePrompt(refused.live, forced, withEdits),
      )
    }

    if (isArtifactToolRegistered()) {
      const acknowledged = new Set(
        (input.overwrite_unread ?? []).map(p =>
          p.normalize('NFC').replace(/^\.\//, ''),
        ),
      )
      const { listArtifactFiles } = await import(
        'src/services/artifactAutoReact/restApis.js'
      )
      const listRes = await listArtifactFiles({
        slug: parsedUrl.slug,
        signal: context?.abortController?.signal,
      })
      if (listRes.kind !== 'error') {
        liveFilesByPath = new Map(listRes.files.map(f => [f.path, f.sha256]))
        const live = new Map<string, string | null>(
          listRes.files.map(f => [f.path, f.sha256]),
        )
        const liveDocs = new Set(
          listRes.files.filter(f => f.live).map(f => f.path),
        )
        const filesInfo = new Map(
          listRes.files.map(f => [
            f.path,
            { sha256: f.sha256, sizeBytes: f.sizeBytes },
          ]),
        )
        const conflicts = diffPublishPathPins({
          pins: artifactStore.pathPins.get(parsedUrl.slug),
          live,
          liveDocs,
          writes: [
            { path: targetPath, sha256: bodySha256 },
            ...preparedAuxFiles.map(f => ({ path: f.path, sha256: f.sha256 })),
          ],
          removes: combinedPlan.deletions,
          acknowledged,
        })
        if (conflicts.length > 0) {
          artifactStore.refusedPublishBodies.set(parsedUrl.slug, {
            sha256: bodySha256,
            live: listRes.ver,
            forceRefused: forced,
            batch: context?.toolUseId,
          })
          return emptyErr(
            formatPathPinRefusalMessage(conflicts, listRes.ver, {
              files: filesInfo,
              forced,
            }),
          )
        }
      }
    }
  }

  // #1497 (official db_rules_reset_refused @297193344): refuse a republish
  // that re-sends capabilities.db without `rules` while stored access rules exist.
  const targetSlugForDbRules = parsedUrl?.slug ?? hash
  const rawCaps = (input as Record<string, unknown>).capabilities
  const dbCap =
    rawCaps !== null && typeof rawCaps === 'object' && !Array.isArray(rawCaps)
      ? (rawCaps as Record<string, unknown>).db
      : undefined
  const storedDbAccessRules = getStoredDbAccessRules(context?.session)
  const storedRulesForSlug = targetSlugForDbRules
    ? storedDbAccessRules.get(targetSlugForDbRules)
    : undefined
  const dbCapOmitsRules =
    dbCap === true ||
    (dbCap !== null &&
      typeof dbCap === 'object' &&
      !Array.isArray(dbCap) &&
      !Object.hasOwn(dbCap, 'rules'))
  if (
    storedRulesForSlug !== undefined &&
    storedRulesForSlug.length > 0 &&
    dbCapOmitsRules
  ) {
    return emptyErr(formatDbRulesResetRefusal(storedRulesForSlug))
  }
  const declaredDbRules: ArtifactDbAccessRule[] | undefined =
    dbCap !== null &&
    typeof dbCap === 'object' &&
    !Array.isArray(dbCap) &&
    Object.hasOwn(dbCap, 'rules') &&
    areValidArtifactDbAccessRules((dbCap as Record<string, unknown>).rules)
      ? ((dbCap as Record<string, unknown>).rules as ArtifactDbAccessRule[])
      : undefined

  const uploadCfg = getValidatedArtifactsUploadConfig()
  if (!uploadCfg.ok) {
    return emptyErr(uploadCfg.reason)
  }

  try {
    // Official 2.1.335 (#23): unwrap unmodified published wrappers on republish
    // and re-wrap in the canonical published skeleton (matching `Oo(le.body, le.roundTripLang, le.roundTripCover)`),
    // while keeping any user edits to built-in <style> or <body> attributes intact.
    let preparedHtml = html
    if (parsedUrl !== null) {
      const prep = prepareHtmlForRepublish(html)
      // Do not double-wrap when unwrapping an outer skeleton revealed an inner
      // full HTML document (e.g. inner depth stopped on edited_style/edited_head/edited_body_attrs).
      preparedHtml =
        prep.unwrapped && !isFullHtmlDocument(prep.body)
          ? wrapPublishedHtmlSkeleton(prep.body, {
              lang: prep.lang,
              cover: prep.cover,
            })
          : prep.body
    }
    const result = await uploadArtifact({
      html: preparedHtml,
      token: uploadCfg.token,
      uploadUrl: uploadCfg.uploadUrl,
      hash,
      ttl,
    })

    const publishedSlug = parsedUrl?.slug ?? hash ?? result.id
    let droppedDbAccessRules: ArtifactDbAccessRule[] | undefined
    const uploadedAuxResults: Array<{
      path: string
      id?: string
      url?: string
      sha256: string
    }> = []
    if (publishedSlug) {
      artifactStore.refusedPublishBodies.delete(publishedSlug)
      clearDbUndeclared(publishedSlug)
      // 2.1.323 #2071: move the just-published artifact to the end of frameUrls
      // so the preview opens this newly published artifact rather than an older one.
      context?.setAppState?.(prev => ({
        ...prev,
        frameUrls: upsertPublishedFrameRow(prev.frameUrls, {
          slug: publishedSlug,
          url: result.url,
          title:
            typeof (input as { title?: unknown }).title === 'string'
              ? (input as { title: string }).title
              : undefined,
        }),
      }))
      if (preparedAuxFiles.length > 0 && isArtifactToolRegistered()) {
        const { uploadArtifactAsset } = await import(
          'src/services/artifactAutoReact/restApis.js'
        )
        for (const aux of preparedAuxFiles) {
          const auxUpload = await uploadArtifactAsset({
            slug: publishedSlug,
            filePath: aux.expandedPath,
            bytes: aux.bytes,
            signal: context?.abortController?.signal,
          })
          if (auxUpload.kind === 'error') {
            return emptyErr(
              `Failed to upload auxiliary file "${aux.path}": ${auxUpload.message}`,
            )
          }
          uploadedAuxResults.push({
            path: aux.path,
            id: auxUpload.asset.id,
            url: auxUpload.asset.url,
            sha256: aux.sha256,
          })
        }
      } else if (preparedAuxFiles.length > 0) {
        for (const aux of preparedAuxFiles) {
          uploadedAuxResults.push({
            path: aux.path,
            sha256: aux.sha256,
          })
        }
      }
      if (combinedPlan.deletions.length > 0 && isArtifactToolRegistered()) {
        const { deleteArtifactAsset, listArtifactAssets } = await import(
          'src/services/artifactAutoReact/restApis.js'
        )
        let assetsBySha256: Map<string, string> | undefined
        const ensureAssetsBySha256 = async (): Promise<Map<string, string>> => {
          if (assetsBySha256) return assetsBySha256
          assetsBySha256 = new Map()
          const listed = await listArtifactAssets({
            slug: publishedSlug,
            signal: context?.abortController?.signal,
          })
          if (listed.kind === 'ok') {
            for (const asset of listed.assets) {
              if (asset.sha256) {
                assetsBySha256.set(asset.sha256, asset.id)
              }
            }
          }
          return assetsBySha256
        }
        for (const delPath of combinedPlan.deletions) {
          const directIdMatch = /^(?:_blob\/)?([0-9a-f]{32})$/.exec(delPath)
          let assetId = directIdMatch?.[1]
          if (!assetId) {
            const pinnedSha =
              liveFilesByPath?.get(delPath) ??
              artifactStore.pathPins.get(publishedSlug)?.get(delPath)?.sha256
            if (pinnedSha) {
              const shaMap = await ensureAssetsBySha256()
              assetId = shaMap.get(pinnedSha)
            }
          }
          if (!assetId) {
            return emptyErr(
              `Failed to delete file "${delPath}": could not resolve remote asset id for deletion`,
            )
          }
          const delRes = await deleteArtifactAsset({
            slug: publishedSlug,
            id: assetId,
            signal: context?.abortController?.signal,
          })
          if (delRes.kind === 'error') {
            return emptyErr(
              `Failed to delete file "${delPath}": ${delRes.message}`,
            )
          }
        }
      }
      recordPublishedPathPins(publishedSlug, result.expiresAt || '1', {
        written: [
          { path: targetPath, sha256: bodySha256 },
          ...preparedAuxFiles.map(f => ({ path: f.path, sha256: f.sha256 })),
        ],
        removed: combinedPlan.deletions,
      })
      if (declaredDbRules !== undefined) {
        const prevRules = storedDbAccessRules.get(publishedSlug) ?? []
        const nextPaths = new Set(declaredDbRules.map(r => r.path))
        const dropped = prevRules.filter(r => !nextPaths.has(r.path))
        if (dropped.length > 0) {
          droppedDbAccessRules = dropped
        }
        recordStoredDbAccessRules(
          publishedSlug,
          declaredDbRules,
          context?.session,
        )
      }
    }

    let editsNotWritten: PublishEditsNotWrittenReason | undefined
    if (edits !== undefined) {
      // Re-verify Write permissions immediately before touching local disk.
      let writeAllowedForDisk = true
      const freshPerms = await getNormalizedPerms()
      if (freshPerms !== undefined) {
        const { checkWritePermissionForTool } = await import(
          'src/utils/permissions/filesystem.js'
        )
        const { FileEditTool } = await import('../FileEditTool/FileEditTool.js')
        const writeVerdict = checkWritePermissionForTool(
          FileEditTool,
          { file_path: expanded, old_string: '', new_string: '' },
          freshPerms,
        )
        if (writeVerdict.behavior === 'deny') {
          writeAllowedForDisk = false
          const swappedToSymlink = await lstat(expanded)
            .then(st => st.isSymbolicLink())
            .catch(() => false)
          editsNotWritten = swappedToSymlink
            ? 'changed_during_publish'
            : 'not_writable'
        }
      }
      if (writeAllowedForDisk) {
        const writeResult = await writePublishEditsBack({
          path: expanded,
          origSize: origBytes.length,
          origSha256: sha256Hex(origBytes),
          identity: { dev: fileDev, ino: fileIno },
          expectedRealParentDir,
          leafWasLink: fileLeafWasLink,
          bytes: encodeWithOriginalBom(origBytes, rawContent),
        })
        if (writeResult.kind === 'written') {
          if (context?.readFileState) {
            const prev = context.readFileState.get(expanded)
            context.readFileState.set(expanded, {
              content: rawContent,
              timestamp: Math.floor(writeResult.mtimeMs),
              offset: undefined,
              limit: undefined,
              ...(prev?.isPartialView === true ? { isPartialView: true } : {}),
              ...(prev === undefined || prev.contentNotInModelContext === true
                ? { contentNotInModelContext: true }
                : {}),
            })
          }
        } else {
          editsNotWritten = writeResult.kind
        }
      }
    }

    try {
      const { isArtifactAutoOpenEnabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('src/utils/artifactGates.js') as typeof import('src/utils/artifactGates.js')
      if (isArtifactAutoOpenEnabled() && result.url) {
        const { openBrowser } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('src/utils/browser.js') as typeof import('src/utils/browser.js')
        void openBrowser(result.url)
      }
    } catch {
      // densable optional
    }
    return {
      data: {
        ...result,
        ...(declaredDbRules !== undefined && declaredDbRules.length > 0
          ? { db_access_rules: declaredDbRules }
          : {}),
        ...(droppedDbAccessRules !== undefined &&
        droppedDbAccessRules.length > 0
          ? { dropped_db_access_rules: droppedDbAccessRules }
          : {}),
        ...(uploadedAuxResults.length > 0
          ? { asset_uploads: uploadedAuxResults }
          : {}),
        ...(edits !== undefined
          ? {
              editsApplied: edits.length,
              ...(editsNotWritten !== undefined ? { editsNotWritten } : {}),
            }
          : {}),
      },
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return { data: { id: '', url: '', expiresAt: '', error: message } }
  }
}
