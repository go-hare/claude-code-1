/**
 * densable F7e / Ktn / N9e conversation-boundary subset (2.1.289).
 * Semantic export only — invent-ban `export function F7e|Ktn|N9e`.
 *
 * Gold F7e(e) @186747228:
 *   if (a().current===undefined) return
 *   unless e?.continuesConversation===true:
 *     conversationEpoch++ AND clear gold bags (ownPublishedSlugs,
 *     ownCreatedSlugs, strandedMints, reservedMints, live.heardVersions,
 *     roomJoinArming / roomStoppedByUser / roomArmAsked /
 *     roomArmRefusedByUser, live.nonEditorSlugs / pendingSubagentArms /
 *     finishedSubagentAdopters, live.repliesConsent, deferredSurface,
 *     remoteControlSkippedSlugs)
 *     gold m(r) @186732956 wipes codeliveredFollowups / coordinatorEditors
 *     — KEEP (tip has no those bags)
 *   ALWAYS: createdFromType.clear(), verify.lastPublish=void 0,
 *     verify.reads.clear()
 *   then if !continuesConversation: pathPins + resultNotes
 *
 * Gold Ktn(e) @199714905 restores empty Vtn @199713637 (plus JCo
 * workshopTelemetry.invokeT0 and webBrowser). Tip wipes hosted Vtn
 * fields plus N9e AppState maps (frameUrls / artifactReadVersions /
 * artifactReadObservers / artifactRefs). KEEP: webBrowser,
 * AppState.workshopTelemetry (JCo), frameOpenFailed*, artifactWatchApproved,
 * artifactDbWrite*, artifactRoomJoinConsentSlugs, artifactReadPageData*,
 * artifactPlanPublishConsentPaths, prResolvedThisSession,
 * remoteAutocompactState.
 *
 * Gold QAt rewind @217225770 calls F7e() only — not Ktn.
 *
 * Gold N9e @190201509: rje() KEEP (bundledSkillSessionResetHooks not hosted);
 * F7e({continuesConversation}); restore createdFromType; if !continue
 * QXt(pathPins) + L7e() KEEP (refusedPublishBodies not hosted); setAppState
 * frameUrls / artifactReadVersions / artifactReadObservers / artifactRefs.
 * Tip host: restoreSessionStateFromLog → Iun(XXt) then
 * restoreResumedArtifactFrameState with continuesConversation:true.
 * Iun returns mNr() empty when !local / !seedEligible.
 */
import type { AppState } from 'src/state/AppStateStore.js'
import { parseArtifactUrlAnyCase } from 'src/utils/artifactUrl.js'
import { getArtifactAutoReactHolder, type PathPinEntry, un } from './store.js'

export type ArtifactConversationResetOpts = {
  /** densable N9e restore into the same conversation — do not bump the epoch. */
  continuesConversation?: boolean
}

export type ArtifactFrameUrlEntry = {
  url: string
  title?: string
  updatedAt?: number
  sessionMinted?: boolean
  dismissed?: boolean
  mcpPublished?: boolean
  mcpPublishedHere?: boolean
}

/**
 * 2.1.323 #2071 (official `qss`): upserts a published artifact into `frameUrls`
 * at the END of insertion order with a fresh `updatedAt` timestamp and clears
 * any stale dismissed flag or duplicate row for the same slug, so the artifact
 * preview always opens the artifact Claude just published.
 */
export function upsertPublishedFrameRow(
  frameUrls: Record<string, ArtifactFrameUrlEntry> | undefined,
  published: {
    slug: string
    url: string
    title?: string
    rowKey?: string
    mcpPublished?: boolean
  },
): Record<string, ArtifactFrameUrlEntry> {
  const existing = frameUrls ?? {}
  const key = published.rowKey ?? `attached:${published.slug}`
  const next: Record<string, ArtifactFrameUrlEntry> = {}
  let prevEntry: ArtifactFrameUrlEntry | undefined

  for (const [k, entry] of Object.entries(existing)) {
    const matchesSlug =
      k === key ||
      k === published.slug ||
      k === `attached:${published.slug}` ||
      entry.url === published.url ||
      entry.url.endsWith(`/${published.slug}`)
    if (matchesSlug) {
      prevEntry = entry
      continue
    }
    next[k] = entry
  }

  const resolvedTitle = published.title ?? prevEntry?.title
  next[key] = {
    url: published.url,
    updatedAt: Date.now(),
    ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    ...(prevEntry?.sessionMinted ? { sessionMinted: true } : {}),
    ...(published.mcpPublished || prevEntry?.mcpPublished
      ? { mcpPublished: true }
      : {}),
    ...(published.mcpPublished || prevEntry?.mcpPublishedHere
      ? { mcpPublishedHere: true }
      : {}),
  }
  return next
}

export type ArtifactRefEntry = {
  slug: string
  pin?: string
}

/** densable mNr @190201227 — empty resume seed. */
export type ResumedArtifactFrameSeed = {
  frameUrls: Record<string, ArtifactFrameUrlEntry>
  artifactReadVersions: Record<string, string>
  artifactRefs: ArtifactRefEntry[]
  createdFromType: Record<string, unknown>
  pathPins: Map<string, Map<string, { seq?: number }>>
}

/**
 * densable F7e portable — bump `conversationEpoch` on a new conversation
 * and clear gold bags. No-op when the store was never created
 * (gold `a().current===undefined`).
 */
export function noteArtifactConversationReset(
  opts?: ArtifactConversationResetOpts,
): void {
  const current = getArtifactAutoReactHolder().current
  if (current === undefined) return
  const continues = opts?.continuesConversation === true
  if (!continues) {
    current.conversationEpoch++
    current.ownPublishedSlugs.clear()
    current.ownCreatedSlugs.clear()
    current.strandedMints.clear()
    current.reservedMints.clear()
    current.live.heardVersions.clear()
    current.roomJoinArming.clear()
    current.roomStoppedByUser.clear()
    current.roomArmAsked.clear()
    current.roomArmRefusedByUser.clear()
    // gold m(r) @186732956 — KEEP (no codeliveredFollowups / coordinatorEditors)
    current.live.nonEditorSlugs.clear()
    current.live.pendingSubagentArms.clear()
    current.live.finishedSubagentAdopters.clear()
    current.live.repliesConsent.outstanding.clear()
    current.live.repliesConsent.declined.clear()
    current.live.repliesConsent.approved.clear()
    current.deferredSurface.clear()
    current.remoteControlSkippedSlugs.clear()
    // gold m(r) @186744402 — judged / judgedSends wipe; sightings stay
    for (const row of current.shareStatus.otherComments.values()) {
      row.judged.clear()
      row.judgedSends.clear()
    }
  }
  current.createdFromType.clear()
  current.verify.lastPublish = undefined
  current.verify.reads.clear()
  if (!continues) {
    current.pathPins.clear()
    current.resultNotes.kindSaid = false
    current.resultNotes.watchCodesSaid.clear()
    current.resultNotes.previewedPaths.clear()
    current.resultNotes.previewHintedPaths.clear()
  }
}

function emptySlugs(): Record<string, true> {
  return {}
}

function emptyFrameUrls(): Record<string, ArtifactFrameUrlEntry> {
  return {}
}

function emptyReadVersions(): Record<string, string> {
  return {}
}

function emptyReadObservers(): Record<string, Record<string, string>> {
  return {}
}

function emptyArtifactRefs(): ArtifactRefEntry[] {
  return []
}

/**
 * densable Ktn / empty-Vtn subset — hosted AppState bags only.
 * Reserved db / upload / handlers maps are wiped for gold shape only;
 * they have no tip writer — empty ≠ granted.
 */
export function clearedArtifactConversationAppState(): Pick<
  AppState,
  | 'bagelActive'
  | 'bagelUrl'
  | 'bagelPanelVisible'
  | 'computerUseMcpState'
  | 'denialTracking'
  | 'activeGoal'
  | 'queuedGoalOrigin'
  | 'ultrareviewOverageConfirmed'
  | 'artifactConsentEpoch'
  | 'artifactReadConsentSlugs'
  | 'artifactAssetReadConsentSlugs'
  | 'artifactAssetReadHumanConsentSlugs'
  | 'artifactOutsideOrgConsentSlugs'
  | 'artifactDbReadConsentSlugs'
  | 'artifactDbReadHumanConsentSlugs'
  | 'artifactAssetUploadConsentSlugs'
  | 'artifactAssetUploadHumanConsentSlugs'
  | 'artifactHandlersReadConsentSlugs'
  | 'artifactHandlersReadHumanConsentSlugs'
  | 'artifactHandlersWriteConsentSlugs'
  | 'artifactHandlersWriteHumanConsentSlugs'
  | 'frameUrls'
  | 'artifactReadVersions'
  | 'artifactReadObservers'
  | 'artifactRefs'
> {
  return {
    bagelActive: undefined,
    bagelUrl: undefined,
    bagelPanelVisible: undefined,
    computerUseMcpState: undefined,
    denialTracking: undefined,
    activeGoal: undefined,
    queuedGoalOrigin: undefined,
    ultrareviewOverageConfirmed: false,
    artifactConsentEpoch: 0,
    artifactReadConsentSlugs: emptySlugs(),
    artifactAssetReadConsentSlugs: emptySlugs(),
    artifactAssetReadHumanConsentSlugs: emptySlugs(),
    artifactOutsideOrgConsentSlugs: emptySlugs(),
    artifactDbReadConsentSlugs: emptySlugs(),
    artifactDbReadHumanConsentSlugs: emptySlugs(),
    artifactAssetUploadConsentSlugs: emptySlugs(),
    artifactAssetUploadHumanConsentSlugs: emptySlugs(),
    artifactHandlersReadConsentSlugs: emptySlugs(),
    artifactHandlersReadHumanConsentSlugs: emptySlugs(),
    artifactHandlersWriteConsentSlugs: emptySlugs(),
    artifactHandlersWriteHumanConsentSlugs: emptySlugs(),
    frameUrls: emptyFrameUrls(),
    artifactReadVersions: emptyReadVersions(),
    artifactReadObservers: emptyReadObservers(),
    artifactRefs: emptyArtifactRefs(),
  }
}

/** densable mNr @190201227 */
export function emptyResumedArtifactFrameSeed(): ResumedArtifactFrameSeed {
  return {
    frameUrls: {},
    artifactReadVersions: {},
    artifactRefs: [],
    createdFromType: {},
    pathPins: new Map(),
  }
}

/** densable JXt @190199900 — observers stub `{main:""}` per version slug. */
export function artifactReadObserversFromVersions(
  versions: Record<string, string>,
): Record<string, { main: string }> {
  return Object.fromEntries(
    Object.keys(versions).map(slug => [slug, { main: '' }]),
  )
}

/**
 * densable N9e portable — F7e then restore createdFromType / AppState
 * frame maps. rje / L7e KEEP. QXt only when !continuesConversation.
 */
export function restoreResumedArtifactFrameState(
  setAppState: (f: (prev: AppState) => AppState) => void,
  seed: ResumedArtifactFrameSeed = emptyResumedArtifactFrameSeed(),
  opts?: ArtifactConversationResetOpts,
): void {
  const continues = opts?.continuesConversation === true
  noteArtifactConversationReset({ continuesConversation: continues })
  // Gold N9e `X()` after F7e — create the store so createdFromType restore lands.
  const current = un()
  for (const [key, value] of Object.entries(seed.createdFromType)) {
    current.createdFromType.set(key, value)
  }
  if (!continues) {
    for (const [slug, pins] of seed.pathPins) {
      const next = new Map<string, { seq?: number }>()
      for (const [key, pin] of pins) {
        current.pathPinSeq += 1
        next.set(key, { ...pin, seq: current.pathPinSeq })
      }
      current.pathPins.set(slug, next)
    }
  }
  const observers = artifactReadObserversFromVersions(seed.artifactReadVersions)
  const frameUrls = seed.frameUrls
  const versions = seed.artifactReadVersions
  const refs = seed.artifactRefs
  setAppState(prev => ({
    ...prev,
    frameUrls,
    artifactReadVersions: versions,
    artifactReadObservers: observers,
    artifactRefs: refs,
  }))
}

// ---------------------------------------------------------------------------
// Official 2.1.335 (#51) `Chs` / `Ahs` / `LRt` / `MRt` / `KYn` / `VYn`:
// Compaction carry and post-compaction resume reconstruction for
// `artifactReadVersions` and `pathPins`, preventing `/design-sync` and
// artifact updates from silently overwriting a teammate's newer edit.
// ---------------------------------------------------------------------------

export const ARTIFACT_COMPACT_VERSIONS_CAP = 256
export const ARTIFACT_COMPACT_PATH_HASHES_MAX_BYTES = 655_360

const ARTIFACT_VER_RE = /^[A-Za-z0-9_-]{1,64}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export type CompactCarriedArtifactVersion = {
  slug: string
  ver: string
}

export type CompactCarriedArtifactPathHashes = {
  slug: string
  ver: string
  files: Record<string, string>
}

function isValidArtifactPinPath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && !p.includes('\0')
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function slugFromUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null
  return parseArtifactUrlAnyCase(url)?.slug ?? null
}

/**
 * Official 2.1.335 (#51) `Chs(appState)`: serialize up to `PRt = 256`
 * `{ slug, ver }` entries from `artifactReadVersions` that have recorded
 * `artifactReadObservers` for compaction metadata carry.
 */
export function serializeArtifactReadVersionsForCompact(appState: {
  artifactReadVersions?: Record<string, string>
  artifactReadObservers?: Record<string, Record<string, string>>
}): CompactCarriedArtifactVersion[] | undefined {
  const versions = appState.artifactReadVersions
  if (versions === undefined) return undefined
  const entries: CompactCarriedArtifactVersion[] = []
  for (const [slug, ver] of Object.entries(versions)) {
    const observers = appState.artifactReadObservers?.[slug]
    const hasObserver =
      observers !== undefined && Object.keys(observers).length > 0
    if (hasObserver && typeof ver === 'string' && ARTIFACT_VER_RE.test(ver)) {
      entries.push({ slug, ver })
    }
  }
  return entries.reverse().slice(0, ARTIFACT_COMPACT_VERSIONS_CAP)
}

/**
 * Official 2.1.335 (#51) `Ahs()`: serialize `pathPins` (`sha256`, `ver`)
 * sorted by newest `seq` across slugs, bounded by `vhs = 655_360` bytes.
 */
export function serializePathPinsForCompact(
  pathPins: Map<string, Map<string, PathPinEntry>> = un().pathPins,
  maxBytes: number = ARTIFACT_COMPACT_PATH_HASHES_MAX_BYTES,
): CompactCarriedArtifactPathHashes[] {
  const maxSeqFor = (pins: Map<string, PathPinEntry>): number => {
    let best = 0
    for (const pin of pins.values()) {
      if (typeof pin.seq === 'number' && pin.seq > best) {
        best = pin.seq
      }
    }
    return best
  }

  const sortedSlugs = [...pathPins.entries()].sort(
    (a, b) => maxSeqFor(b[1]) - maxSeqFor(a[1]),
  )

  const out: CompactCarriedArtifactPathHashes[] = []
  let budget = maxBytes

  for (const [slug, pins] of sortedSlugs) {
    const byVer = new Map<string, Record<string, string>>()
    for (const [path, pin] of pins) {
      if (
        !isValidArtifactPinPath(path) ||
        typeof pin.sha256 !== 'string' ||
        !SHA256_HEX_RE.test(pin.sha256) ||
        typeof pin.ver !== 'string' ||
        !ARTIFACT_VER_RE.test(pin.ver)
      ) {
        continue
      }
      let files = byVer.get(pin.ver)
      if (!files) {
        files = {}
        byVer.set(pin.ver, files)
      }
      files[path] = pin.sha256
    }
    if (byVer.size === 0) continue
    const grouped: CompactCarriedArtifactPathHashes[] = [
      ...byVer.entries(),
    ].map(([ver, files]) => ({ slug, ver, files }))
    const size = Buffer.byteLength(JSON.stringify(grouped), 'utf8')
    if (size <= budget) {
      budget -= size
      out.push(...grouped)
    }
  }

  return out
}

export type TranscriptCarrySummary = {
  boundaries: number
  versions: number
  hashes: number
  dropped: number
}

export type ReconstructedArtifactState = {
  artifactReadVersions: Record<string, string>
  pathPins: Map<string, Map<string, PathPinEntry>>
  carry: TranscriptCarrySummary
}

type PendingCompactCarry = {
  versions?: unknown
  pathHashes?: unknown
  summarySeen: boolean
  lastKept?: string
  lastKeptSeen: boolean
  foreign: boolean
}

function applyCarriedVersions(
  rawVersions: unknown,
  target: Record<string, string>,
): number {
  if (!Array.isArray(rawVersions)) return 0
  let count = 0
  for (const item of rawVersions) {
    if (!isPlainRecord(item)) continue
    const slug = item.slug
    const ver = item.ver
    if (
      typeof slug === 'string' &&
      slug.length > 0 &&
      typeof ver === 'string' &&
      ARTIFACT_VER_RE.test(ver)
    ) {
      if (!(slug in target)) {
        target[slug] = ver
        count++
      }
    }
  }
  return count
}

function applyCarriedPathHashes(
  rawHashes: unknown,
  target: Map<string, Map<string, PathPinEntry>>,
): number {
  if (!Array.isArray(rawHashes)) return 0
  let count = 0
  for (const group of rawHashes) {
    if (!isPlainRecord(group)) continue
    const slug = group.slug
    const ver = group.ver
    const files = group.files
    if (
      typeof slug !== 'string' ||
      slug.length === 0 ||
      typeof ver !== 'string' ||
      !ARTIFACT_VER_RE.test(ver) ||
      !isPlainRecord(files)
    ) {
      continue
    }
    let slugMap = target.get(slug)
    if (!slugMap) {
      slugMap = new Map<string, PathPinEntry>()
      target.set(slug, slugMap)
    }
    for (const [path, sha256] of Object.entries(files)) {
      if (
        !isValidArtifactPinPath(path) ||
        typeof sha256 !== 'string' ||
        !SHA256_HEX_RE.test(sha256)
      ) {
        continue
      }
      if (!slugMap.has(path)) {
        slugMap.set(path, { sha256, ver, via: 'read' })
        count++
      }
    }
  }
  return count
}

function flushCompactCarry(
  pending: PendingCompactCarry,
  summary: TranscriptCarrySummary,
  versions: Record<string, string>,
  pathPins: Map<string, Map<string, PathPinEntry>>,
): void {
  if (
    pending.summarySeen &&
    (pending.lastKept === undefined || pending.lastKeptSeen) &&
    !pending.foreign
  ) {
    summary.versions += applyCarriedVersions(pending.versions, versions)
    summary.hashes += applyCarriedPathHashes(pending.pathHashes, pathPins)
  } else if (Array.isArray(pending.versions)) {
    summary.dropped++
  }
}

function recordToolResultPinsAndVersions(
  toolUseResult: unknown,
  versions: Record<string, string>,
  pathPins: Map<string, Map<string, PathPinEntry>>,
): void {
  if (!isPlainRecord(toolUseResult)) return
  const ensureSlugMap = (slug: string): Map<string, PathPinEntry> => {
    let m = pathPins.get(slug)
    if (!m) {
      m = new Map<string, PathPinEntry>()
      pathPins.set(slug, m)
    }
    return m
  }

  // Publish result carrying version + files_written / files_removed / merged_over
  const directSlug = slugFromUrl(toolUseResult.url)
  const directVer =
    typeof toolUseResult.version === 'string' &&
    ARTIFACT_VER_RE.test(toolUseResult.version)
      ? toolUseResult.version
      : typeof toolUseResult.ver === 'string' &&
          ARTIFACT_VER_RE.test(toolUseResult.ver)
        ? toolUseResult.ver
        : undefined
  if (directSlug && directVer) {
    versions[directSlug] = directVer
  }
  if (
    directSlug &&
    directVer &&
    (toolUseResult.files_written !== undefined ||
      toolUseResult.files_removed !== undefined ||
      toolUseResult.copied !== undefined ||
      toolUseResult.merged_over !== undefined)
  ) {
    const pins = ensureSlugMap(directSlug)
    if (Array.isArray(toolUseResult.files_written)) {
      for (const entry of toolUseResult.files_written) {
        if (!isPlainRecord(entry)) continue
        if (
          isValidArtifactPinPath(entry.path) &&
          typeof entry.sha256 === 'string' &&
          SHA256_HEX_RE.test(entry.sha256)
        ) {
          pins.set(entry.path, {
            sha256: entry.sha256,
            ver: directVer,
            via: 'publish',
          })
        }
      }
    }
    if (Array.isArray(toolUseResult.files_removed)) {
      for (const p of toolUseResult.files_removed) {
        if (isValidArtifactPinPath(p)) {
          pins.set(p, { sha256: null, ver: directVer, via: 'publish' })
        }
      }
    }
    if (isPlainRecord(toolUseResult.merged_over)) {
      const mergedLive =
        typeof toolUseResult.merged_over.live === 'string' &&
        ARTIFACT_VER_RE.test(toolUseResult.merged_over.live)
          ? toolUseResult.merged_over.live
          : directVer
      const changed = Array.isArray(toolUseResult.merged_over.changed)
        ? toolUseResult.merged_over.changed
        : []
      for (const ch of changed) {
        if (!isPlainRecord(ch) || !isValidArtifactPinPath(ch.path)) continue
        const sha =
          ch.sha256 === null ||
          (typeof ch.sha256 === 'string' && SHA256_HEX_RE.test(ch.sha256))
            ? (ch.sha256 as string | null)
            : undefined
        if (sha === undefined) continue
        const existing = pins.get(ch.path)
        if (!existing) continue
        if (existing.sha256 === sha) {
          const { behind: _dropped, ...rest } = existing
          pins.set(ch.path, rest)
        } else {
          pins.set(ch.path, {
            ...existing,
            behind: { sha256: sha, ver: mergedLive },
          })
        }
      }
    }
    return
  }

  // file_list result
  if (isPlainRecord(toolUseResult.file_list)) {
    const fl = toolUseResult.file_list
    const slug = slugFromUrl(fl.url)
    const ver =
      typeof fl.ver === 'string' && ARTIFACT_VER_RE.test(fl.ver)
        ? fl.ver
        : undefined
    if (slug && ver && Array.isArray(fl.files)) {
      versions[slug] = ver
      const pins = ensureSlugMap(slug)
      for (const item of fl.files) {
        if (!isPlainRecord(item)) continue
        if (
          isValidArtifactPinPath(item.path) &&
          typeof item.sha256 === 'string' &&
          SHA256_HEX_RE.test(item.sha256)
        ) {
          pins.set(item.path, { sha256: item.sha256, ver, via: 'list' })
        }
      }
    }
    return
  }

  // file_read / files_read result
  const readBatch = isPlainRecord(toolUseResult.file_read)
    ? {
        slug: slugFromUrl(toolUseResult.file_read.url),
        ver: toolUseResult.file_read.ver,
        files: [toolUseResult.file_read],
      }
    : isPlainRecord(toolUseResult.files_read)
      ? {
          slug: slugFromUrl(toolUseResult.files_read.url),
          ver: toolUseResult.files_read.ver,
          files: Array.isArray(toolUseResult.files_read.files)
            ? toolUseResult.files_read.files
            : [],
        }
      : undefined
  if (
    readBatch &&
    readBatch.slug &&
    typeof readBatch.ver === 'string' &&
    ARTIFACT_VER_RE.test(readBatch.ver)
  ) {
    versions[readBatch.slug] = readBatch.ver
    const pins = ensureSlugMap(readBatch.slug)
    for (const file of readBatch.files) {
      if (!isPlainRecord(file)) continue
      if (
        !isValidArtifactPinPath(file.path) ||
        typeof file.sha256 !== 'string' ||
        file.live === true
      ) {
        continue
      }
      if (file.as_served === true || !SHA256_HEX_RE.test(file.sha256)) {
        pins.delete(file.path)
      } else {
        pins.set(file.path, {
          sha256: file.sha256,
          ver: readBatch.ver,
          via: 'read',
        })
      }
    }
  }
}

/**
 * Official 2.1.335 (#51) `LRt` + `MRt`: walk a transcript (including compact
 * boundary metadata `preCompactArtifactReadVersions` and
 * `preCompactArtifactPathHashes`) and reconstruct `artifactReadVersions` and
 * `pathPins`.
 */
export function reconstructArtifactStateFromTranscript(
  messages: readonly unknown[],
  _opts?: { applyLinks?: boolean },
): ReconstructedArtifactState {
  const artifactReadVersions: Record<string, string> = {}
  const pathPins = new Map<string, Map<string, PathPinEntry>>()
  const carry: TranscriptCarrySummary = {
    boundaries: 0,
    versions: 0,
    hashes: 0,
    dropped: 0,
  }
  let pending: PendingCompactCarry | undefined

  for (const raw of messages) {
    if (!isPlainRecord(raw)) continue

    // Compact boundary carries pre-compaction artifact state
    if (
      raw.type === 'system' &&
      raw.subtype === 'compact_boundary' &&
      isPlainRecord(raw.compactMetadata)
    ) {
      if (pending !== undefined) {
        flushCompactCarry(pending, carry, artifactReadVersions, pathPins)
      }
      const meta = raw.compactMetadata
      carry.boundaries++
      pending = {
        versions: meta.preCompactArtifactReadVersions,
        pathHashes: meta.preCompactArtifactPathHashes,
        summarySeen: false,
        lastKept:
          typeof meta.lastKeptUuid === 'string' ? meta.lastKeptUuid : undefined,
        lastKeptSeen: false,
        foreign: raw.remoteSourced === true || meta.foreign === true,
      }
      continue
    }

    if (pending !== undefined) {
      if (raw.isCompactSummary === true) {
        pending.summarySeen = true
      }
      if (
        pending.lastKept !== undefined &&
        typeof raw.uuid === 'string' &&
        raw.uuid === pending.lastKept
      ) {
        pending.lastKeptSeen = true
      }
    }

    if (raw.type === 'user' && raw.toolUseResult !== undefined) {
      recordToolResultPinsAndVersions(
        raw.toolUseResult,
        artifactReadVersions,
        pathPins,
      )
    }
  }

  if (pending !== undefined) {
    flushCompactCarry(pending, carry, artifactReadVersions, pathPins)
  }

  return { artifactReadVersions, pathPins, carry }
}

/**
 * Official 2.1.335 (#51) `Vud` / `KYn` / `VYn`: reconstruct artifact read
 * versions and pathPins from a resumed (possibly compacted) transcript,
 * merging into `un().pathPins` while preserving any `behind` conflict markers.
 */
export function restoreArtifactStateOnResume(
  messages: readonly unknown[],
  opts?: { enabled?: boolean },
): {
  artifactReadVersions: Record<string, string>
  artifactReadObservers: Record<string, { main: string }>
  carry: TranscriptCarrySummary
} {
  const store = un()
  const preservedBehind: Array<[string, string, PathPinEntry['behind']]> = []
  for (const [slug, pins] of store.pathPins) {
    for (const [path, pin] of pins) {
      if (pin.behind !== undefined) {
        preservedBehind.push([slug, path, pin.behind])
      }
    }
  }
  store.pathPins.clear()

  if (opts?.enabled === false) {
    return {
      artifactReadVersions: {},
      artifactReadObservers: {},
      carry: { boundaries: 0, versions: 0, hashes: 0, dropped: 0 },
    }
  }

  const reconstructed = reconstructArtifactStateFromTranscript(messages, {
    applyLinks: false,
  })
  // `KYn(store, pathPins)`
  for (const [slug, pins] of reconstructed.pathPins) {
    const next = new Map<string, PathPinEntry>()
    for (const [path, pin] of pins) {
      store.pathPinSeq += 1
      next.set(path, { ...pin, seq: store.pathPinSeq })
    }
    store.pathPins.set(slug, next)
  }
  // Restore `behind` conflict markers if the live sha256 still differs
  for (const [slug, path, behind] of preservedBehind) {
    if (!behind) continue
    const slugPins = store.pathPins.get(slug)
    const entry = slugPins?.get(path)
    if (entry !== undefined && entry.sha256 !== behind.sha256) {
      slugPins!.set(path, { ...entry, behind })
    }
  }

  return {
    artifactReadVersions: reconstructed.artifactReadVersions,
    artifactReadObservers: artifactReadObserversFromVersions(
      reconstructed.artifactReadVersions,
    ),
    carry: reconstructed.carry,
  }
}
