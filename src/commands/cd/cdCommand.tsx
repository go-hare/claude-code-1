/**
 * densable 2.1.218 #28 — /cd local-jsx (vCb + CdTrustPrompt + dVo/E7p/fVo/Srd)
 * + set_cwd control (fCb) headless twin.
 *
 * Move session working directory; show trust dialog when target is untrusted.
 */
import { realpath, stat } from 'fs/promises';
import { basename, dirname, parse as pathParse, resolve } from 'path';
import { randomUUID } from 'crypto';
import React from 'react';
import {
  clearSystemPromptSectionState,
  getOriginalCwd,
  resetStickyBetas,
  setCachedClaudeMdContent,
  setOriginalCwd,
  setProjectRoot,
} from '../../bootstrap/state.js';
import type { LocalJSXCommandCall } from '../../types/command.js';
import type { ToolPermissionContext } from '../../Tool.js';
import { getProjectPathForConfig } from '../../utils/config.js';
import { acceptTrustForDirectory, isDirectoryTrusted, projectTrustConfigKey } from '../../utils/directoryTrust.js';
import { getCwd, hasScopedCwd, setCwd } from '../../utils/cwd.js';
import { logForDebugging } from '../../utils/debug.js';
import { hasActiveSessionAls } from '../../utils/sessionHost.js';
import { findCanonicalGitRootUncached, findGitRootUncached, getIsGit } from '../../utils/git.js';
import { clearResolveGitDirCache, reanchorGitFileWatcher } from '../../utils/git/gitFilesystem.js';
import { uniq } from '../../utils/array.js';
import { expandPath } from '../../utils/path.js';
import { getSettingsForSource } from '../../utils/settings/settings.js';
import { logEvent } from '../../services/analytics/index.js';
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../services/analytics/index.js';
import {
  CdPendingMcpApproval,
  collectPendingMcpApprovalsForCd,
  type McpApprovalSkipWarning,
} from '../../services/mcpServerApproval.js';
import { resolveTrustRootNote } from '../../components/TrustDialog/trustDialogCopy.js';
import { readBgJobState, patchBgJobState } from '../../daemon/jobState.js';
import {
  clearMemoryFileCaches,
  getClaudeMds,
  getMemoryFiles,
  getMemoryFilesForNestedDirectory,
  resetGetMemoryFilesCache,
} from '../../utils/claudemd.js';
import { isEnvTruthy } from '../../utils/envUtils.js';
import { wrapInSystemReminder } from '../../utils/messages.js';
import {
  captureSandboxRootMoveHold,
  clearSandboxRootMoveHold,
  SandboxManager,
} from '../../utils/sandbox/sandbox-adapter.js';
import { updateHooksConfigSnapshot } from '../../utils/hooks/hooksConfigSnapshot.js';
import { getProjectDirsUpToHome } from '../../utils/markdownConfigLoader.js';
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js';
import { skillChangeDetector } from '../../utils/skills/skillChangeDetector.js';
import { addSkillDirectories } from '../../skills/loadSkillsDir.js';
import { clearPluginCache } from '../../utils/plugins/pluginLoader.js';
import { escapeXmlForSystemReminder } from '../../utils/xml.js';
import { getGitStatus, getUserContext } from '../../context.js';
import { CdUntrustedMoveFlow, replaceGatedNotice } from './CdUntrustedMoveFlow.js';
import { readCdDisclosures } from './cdDisclosures.js';
import {
  cdRuleRefusalMessage,
  checkCdPermission,
  type CdPermissionCheck,
  hasUnsafePathChars,
  safeWireMessage,
} from './cdPermission.js';
import { probeProjectGrantsGated } from '../../utils/permissions/projectGrantsGate.js';
import { invalidateAllRenders } from '../../utils/render/invalidateAllRenders.js';
import { resetLocalSettingsGitTrackedCache } from '../../utils/settings/localSettingsGitTracked.js';

function meta(s: string): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return s as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS;
}

export { acceptTrustForDirectory, isDirectoryTrusted, projectTrustConfigKey };

/**
 * densable Omt + settings detector trustFlip — only after a successful relocate.
 * Failed transcript/cwd rollback must not leave the dest permanently trusted.
 */
function persistTrustAfterSuccessfulMove(directory: string): void {
  acceptTrustForDirectory(directory);
  updateHooksConfigSnapshot();
  settingsChangeDetector.notifyChange('projectSettings', { trustFlip: true });
}

/**
 * densable Srd — when this process is a bg job worker, rehome job state cwd.
 * Continues on failure (caller logs). No-op outside CLAUDE_JOB_DIR + SESSION_KIND=bg.
 */
export function rehomeBgJobCwd(directory: string): void {
  const jobDir = process.env.CLAUDE_JOB_DIR;
  if (!jobDir || process.env.CLAUDE_CODE_SESSION_KIND !== 'bg') {
    return;
  }
  // densable Ma/nm take full job dir; local jobState APIs take short id.
  const short = process.env.CLAUDE_BG_SHORT || basename(jobDir);
  const current = readBgJobState(short);
  if (!current) return;
  const nextOrigin = current.worktreePath ? current.originCwd : directory;
  if (current.cwd === directory && current.originCwd === nextOrigin) {
    return;
  }
  // densable re-reads before write; patchBgJobState re-reads under the hood.
  patchBgJobState(short, {
    cwd: directory,
    originCwd: current.worktreePath ? current.originCwd : directory,
  });
}

/**
 * densable pCb — load CLAUDE.md / rules along the new directory chain and
 * format via getClaudeMds (Guo). Continues empty on DISABLE / failure.
 */
export async function loadCdMemoryContext(directory: string, priorLoadedPaths?: ReadonlySet<string>): Promise<string> {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS)) {
    return '';
  }
  // Official 2.1.334 (#454): seed processedPaths from memory files that were
  // already loaded BEFORE `/cd` changed cwd and cleared caches — NOT from a
  // fresh `getMemoryFiles()` call in `directory` (which would mark the new
  // folder's own CLAUDE.md as already processed and skip it!).
  const processedPaths = new Set<string>(priorLoadedPaths ?? []);
  if (priorLoadedPaths === undefined) {
    try {
      for (const f of await getMemoryFiles()) {
        processedPaths.add(f.path);
      }
    } catch {
      // continue with empty seed
    }
  }
  const chain: string[] = [];
  let n = directory;
  const root = pathParse(n).root;
  while (true) {
    chain.push(n);
    if (n === root) break;
    const parent = dirname(n);
    if (parent === n) break;
    n = parent;
  }
  chain.reverse();
  const files = [];
  for (const dir of chain) {
    files.push(...(await getMemoryFilesForNestedDirectory(dir, directory, processedPaths)));
  }
  return getClaudeMds(files);
}

/**
 * densable fVo core:
 * chdir + session cwd state + tNt + Srd + g_e reanchor +
 * $v isGit cache clear + Fo sandbox refreshConfig + pCb memory + model notice.
 *
 * densable tNt (`relocateSessionTranscript`): rehomes the session jsonl under
 * the project dir for the new originalCwd; on failure densable rolls back
 * chdir/cwd when possible and rethrows (or completes with transcript left
 * behind if rollback chdir fails).
 *
 * densable NC()?.refreshGitBranch?.() is a host/UI status-line callback —
 * no local hang point; omitted intentionally.
 */
/**
 * densable `ft` `a` — project+local additionalDirectories expanded against
 * both originalCwd and cwd, captured before chdir.
 */
function collectDepartedAdditionalDirectories(originalCwd: string, cwd: string): string[] {
  const anchors = uniq([originalCwd, cwd]);
  return uniq(
    [
      ...(getSettingsForSource('projectSettings')?.permissions?.additionalDirectories ?? []),
      ...(getSettingsForSource('localSettings')?.permissions?.additionalDirectories ?? []),
    ].flatMap(dir => {
      try {
        return anchors.map(anchor => expandPath(dir, anchor));
      } catch {
        return [];
      }
    }),
  );
}

export async function relocateSessionCwd(
  directory: string,
  source: 'cd_command' | 'set_cwd' | 'claim_session' = 'cd_command',
  opts?: { freshSession?: boolean },
): Promise<{
  modelMessage: string;
  transcriptRelocated: boolean;
  projectGrantsGated: boolean;
  gatedNotice: string;
  departedAdditionalDirectories: string[];
  freshSession?: boolean;
}> {
  const previous = getCwd();
  const previousOriginal = getOriginalCwd();
  // Official 2.1.334 (#454): snapshot already-loaded memory paths BEFORE
  // `setCwd(directory)` and `clearMemoryFileCaches()` so `/cd` loads the new
  // folder's CLAUDE.md even after entering and leaving a worktree.
  const priorLoadedMemoryPaths = new Set<string>();
  try {
    for (const f of await getMemoryFiles()) {
      priorLoadedMemoryPaths.add(f.path);
    }
  } catch {
    // ignore memory prefetch failure
  }
  const departedAdditionalDirectories = collectDepartedAdditionalDirectories(previousOriginal, previous);
  // Official 2.1.326 #299: hold sandbox across cross-root moves unless explicitly released by user /cd.
  if (projectTrustConfigKey(previousOriginal) !== projectTrustConfigKey(directory)) {
    captureSandboxRootMoveHold();
  }
  if (!hasActiveSessionAls() && !hasScopedCwd()) {
    process.chdir(directory);
  }
  setCwd(directory);
  setOriginalCwd(directory);
  resetLocalSettingsGitTrackedCache();

  // densable tNt — transcript rehome; rollback cwd on throw when chdir back works
  let transcriptRelocated = true;
  try {
    const { relocateSessionTranscript } = await import('../../utils/sessionStorage.js');
    await relocateSessionTranscript();
  } catch (e) {
    transcriptRelocated = false;
    let rolledBack = false;
    try {
      if (!hasActiveSessionAls() && !hasScopedCwd()) {
        process.chdir(previous);
      }
      rolledBack = true;
    } catch {
      logForDebugging(
        `directory move: transcript move failed and rollback chdir failed; completing the move with the transcript left in its previous home: ${e}`,
        { level: 'error' },
      );
    }
    if (rolledBack) {
      setCwd(previous);
      setOriginalCwd(previousOriginal);
      throw e;
    }
  }

  // Official 2.1.333 (#217 `UW(S ? a : null)` in `chunk-aeyevyrh.js`): if this
  // session was in a worktree and moved out of it (e.g. via Code tab `set_cwd`
  // or `/cd`), clear the persisted `worktree-state` so restarting the session
  // does not go back to the worktree it was moved out of.
  try {
    const { getCurrentWorktreeSession } = await import('../../utils/worktree.js');
    const activeWorktree = getCurrentWorktreeSession();
    if (activeWorktree !== null) {
      const normalizedDest = resolve(getCwd());
      const normalizedWt = resolve(activeWorktree.worktreePath);
      const stillInWorktree =
        normalizedDest === normalizedWt ||
        normalizedDest.startsWith(normalizedWt.endsWith('/') ? normalizedWt : `${normalizedWt}/`);
      if (!stillInWorktree) {
        const { saveWorktreeState } = await import('../../utils/sessionStorage.js');
        saveWorktreeState(null);
      }
    }
  } catch (e) {
    logForDebugging(`directory move: saving the worktree record failed (continuing): ${e}`, { level: 'error' });
  }

  try {
    rehomeBgJobCwd(getCwd());
  } catch (e) {
    logForDebugging(`directory move: bg session state rehome failed (continuing): ${e}`, { level: 'error' });
  }

  // densable g_e() — reanchor git file watcher to new cwd
  reanchorGitFileWatcher();
  // densable $v.cache.clear — getIsGit is memoized on session id / cwd
  getIsGit.cache?.clear?.();
  // densable also clears git status context cache in sibling clear paths
  getGitStatus.cache?.clear?.();
  // Memory files are cwd-rooted; clear so next turn reloads for new root.
  clearMemoryFileCaches();

  // densable 2.1.246 `ft`: retarget watchers and apply the new directory's
  // project settings/hooks/skills immediately (not on --resume).
  // densable A() = Qte = setProjectPathForConfig(null)
  getProjectPathForConfig.cache?.clear?.();
  try {
    await settingsChangeDetector.rehome();
  } catch (e) {
    logForDebugging(
      `directory move: re-targeting the settings watcher failed (continuing with the previous watch): ${e}`,
      { level: 'error' },
    );
  }
  try {
    // densable M() = Hzb/J — store hooks snapshot (also resets settings cache)
    updateHooksConfigSnapshot();
    settingsChangeDetector.notifyChange('projectSettings', { prevCwd: previousOriginal });
  } catch (e) {
    logForDebugging(`directory move: re-resolving settings and hooks for the new directory failed (continuing): ${e}`, {
      level: 'error',
    });
  }
  const fresh = Boolean(opts?.freshSession);
  // densable $7e: if(f)$de(oe()); else Hxt skills. Claim freshSession skips
  // dest skill register and re-derives start-of-session state instead.
  if (fresh) {
    setProjectRoot(getCwd());
  } else {
    try {
      // densable ke(de("skills", cwd)) = iXe(o3("skills", getCwd()))
      await addSkillDirectories(getProjectDirsUpToHome('skills', getCwd()));
    } catch (e) {
      logForDebugging(`directory move: registering the new directory's skills failed (continuing without them): ${e}`, {
        level: 'error',
      });
    }
  }
  try {
    await skillChangeDetector.rehome();
  } catch (e) {
    logForDebugging(
      `directory move: re-targeting the skill watcher failed (continuing with the previous watch): ${e}`,
      { level: 'error' },
    );
  }
  // densable ee() = T0c/so = git watcher reanchor (after skill rehome)
  reanchorGitFileWatcher();

  // Te/`Rt` after /cd must see dest plugins, not the origin loadAllPlugins memo.
  clearPluginCache('directory move: dest plugin discovery');

  // densable Fo.refreshConfig() — official runs this after watcher rehome
  // Official 2.1.326 #299 (`_un`): explicit /cd releases any root-move sandbox hold before refreshing.
  if (source === 'cd_command') {
    clearSandboxRootMoveHold();
  }
  try {
    SandboxManager.refreshConfig();
  } catch (e) {
    logForDebugging(`directory move: sandbox refreshConfig failed (continuing): ${e}`, { level: 'error' });
  }
  invalidateAllRenders();

  logEvent('tengu_cd_command', {
    source: meta(source),
    fresh_session: Boolean(opts?.freshSession) as never,
  });

  // densable $7e @210305767 — claim_session freshSession skips the move notice
  // and re-derives start-of-session state (VG/nTt/dJt/b2t/HUt/zUt/wEe/dv).
  if (fresh) {
    try {
      clearSystemPromptSectionState();
      resetStickyBetas();
      resetGetMemoryFilesCache('session_start');
      getUserContext.cache?.clear?.();
      setCachedClaudeMdContent(null);
      clearResolveGitDirCache();
      getIsGit.cache?.clear?.();
      getGitStatus.cache?.clear?.();
      if (!process.env.CLAUDE_CODE_REMOTE) {
        void getGitStatus();
      }
      void getUserContext();
    } catch (p) {
      logForDebugging(
        `directory move: re-deriving start-of-session state for the new directory failed (continuing): ${p}`,
        { level: 'error' },
      );
    }
    return {
      modelMessage: '',
      transcriptRelocated,
      projectGrantsGated: false,
      gatedNotice: '',
      departedAdditionalDirectories,
      freshSession: true,
    };
  }

  let memory = '';
  try {
    memory = await loadCdMemoryContext(directory, priorLoadedMemoryPaths);
  } catch (e) {
    logForDebugging(`directory move: loading the new directory's memory context failed (continuing without it): ${e}`, {
      level: 'error',
    });
  }

  // densable O8e + BC system-reminder wrap for model-visible notice
  const escaped = escapeXmlForSystemReminder(directory);
  const via = source === 'cd_command' ? 'via /cd' : 'by the user';
  const body =
    `The session's working directory has changed to ${escaped} (${via}). ` +
    'The environment block at the start of this conversation still names the previous directory — that information is stale. ' +
    `All tool calls and relative paths now resolve from ${escaped}. ` +
    `Project settings (permission rules, hooks), project MCP servers, and project skills now come from ${escaped}; its CLAUDE.md, if any, follows below. ` +
    "Environment variables set by the previous directory's settings stay in effect for this process — they cannot be unset — and " +
    "the new directory's settings env is applied on top of them.";
  const notice = wrapInSystemReminder(body);
  let projectGrantsGated = false;
  try {
    projectGrantsGated = probeProjectGrantsGated();
  } catch (e) {
    logForDebugging(`directory move: probing the gated project grants failed (continuing): ${e}`, {
      level: 'error',
    });
  }
  const gatedNotice = projectGrantsGated
    ? wrapInSystemReminder(
        `Note: ${escaped} declares project permission rules and/or additional directories in its settings, but they are NOT applied — the workspace is trusted only through a parent directory's grant, and project-scoped grants require trusting this directory explicitly. Tool calls those rules would have pre-approved will ask for permission.`,
      )
    : '';
  const modelMessage = [notice, gatedNotice, memory].filter(Boolean).join('\n');

  if (previous !== directory) {
    logForDebugging(`/cd relocated ${previous} → ${directory}`);
  }
  return {
    modelMessage,
    transcriptRelocated,
    projectGrantsGated,
    gatedNotice,
    departedAdditionalDirectories,
  };
}

export type ResolveCdResult =
  | { result: 'not_found'; path: string }
  | { result: 'not_a_directory'; path: string; parent: string }
  | { result: 'same'; directory: string }
  | { result: 'ok'; directory: string }
  | {
      result: 'blocked_by_rule';
      directory: string;
      check: Extract<CdPermissionCheck, { result: 'blockedByRule' } | { result: 'outsideAllowedPatterns' }>;
    }
  | { result: 'unsafe_path'; path: string };

/**
 * densable dVo — validate target path + E7p Cd permission rules.
 * unsafe_path (cVo) is checked on the canonical directory for defense-in-depth
 * (densable set_cwd fCb also gates on cVo after dVo).
 */
export async function resolveCdTarget(
  raw: string,
  toolPermissionContext?: ToolPermissionContext,
): Promise<ResolveCdResult> {
  const expanded = expandPath(raw.trim());
  let path = expanded;
  try {
    const st = await stat(path);
    if (!st.isDirectory()) {
      return { result: 'not_a_directory', path, parent: dirname(path) };
    }
  } catch {
    return { result: 'not_found', path };
  }
  let canonical = path;
  try {
    canonical = await realpath(path);
  } catch {
    // keep expanded
  }
  if (hasUnsafePathChars(canonical) || hasUnsafePathChars(path)) {
    return { result: 'unsafe_path', path: canonical };
  }
  if (canonical === getCwd()) {
    return { result: 'same', directory: canonical };
  }
  if (toolPermissionContext) {
    const check = checkCdPermission({ requestedPath: path, canonicalPath: canonical }, toolPermissionContext);
    if (check.result !== 'allowed') {
      return {
        result: 'blocked_by_rule',
        directory: canonical,
        check,
      };
    }
  }
  return { result: 'ok', directory: canonical };
}

// ---------------------------------------------------------------------------
// densable fCb — set_cwd control request (headless / SDK twin of /cd)
// ---------------------------------------------------------------------------

export type SetCwdControlRequest = {
  subtype: 'set_cwd';
  path: string;
  trust_accepted?: boolean;
  trusted_directory?: string;
};

export type SetCwdControlResponse =
  | {
      status: 'ok';
      cwd: string;
      changed: boolean;
      transcript_relocated: boolean;
    }
  | {
      status: 'needs_trust';
      directory: string;
      trust_root?: string;
    }
  | {
      status: 'rejected';
      reason: 'not_found' | 'not_a_directory' | 'blocked_by_rule' | 'busy' | 'unsafe_path';
      message: string;
    };

export type SetCwdControlResult =
  | { kind: 'response'; response: SetCwdControlResponse }
  | { kind: 'invalid'; message: string };

export type SetCwdControlHost = {
  isBusy: () => boolean;
  toolPermissionContext: ToolPermissionContext;
  enqueueMoveNotice: (modelMessage: string) => void;
  retireDepartedAdditionalDirectories?: (directories: string[]) => void;
};

const UNSAFE_PATH_REJECT_MESSAGE =
  'The target path contains invisible or non-printing characters (control, formatting, zero-width, or non-standard space characters such as the narrow no-break space macOS puts in screenshot folder names), so it cannot safely cross the trust boundary. The path is deliberately not echoed back.';

/**
 * densable fCb — handle set_cwd control request.
 * Trust prompt is delegated to the host via needs_trust; attestation echo pins
 * trusted_directory to the needs_trust directory string.
 */
export async function handleSetCwdControlRequest(
  request: SetCwdControlRequest,
  host: SetCwdControlHost,
): Promise<SetCwdControlResult> {
  if (host.isBusy()) {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'busy',
        message:
          'A turn is in progress — the working directory can only change while the session is idle. Wait for the turn to finish (or interrupt it), then retry.',
      },
    };
  }
  if (typeof request.path !== 'string' || request.path.trim() === '') {
    return {
      kind: 'invalid',
      message: 'set_cwd: invalid request — path must be a non-empty string',
    };
  }
  const trustAccepted = request.trust_accepted === true;
  if (trustAccepted && typeof request.trusted_directory !== 'string') {
    return {
      kind: 'invalid',
      message:
        'set_cwd: invalid request — trust_accepted requires trusted_directory (echo the directory from the needs_trust response)',
    };
  }

  const n = await resolveCdTarget(request.path.trim(), host.toolPermissionContext);
  const o = 'directory' in n ? n.directory : n.path;

  // densable: cVo after dVo for wire path (defense-in-depth; dVo already gates)
  if (hasUnsafePathChars(o)) {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'unsafe_path',
        message: UNSAFE_PATH_REJECT_MESSAGE,
      },
    };
  }
  if (n.result === 'not_found') {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'not_found',
        message: `Couldn't find a directory at ${n.path}.`,
      },
    };
  }
  if (n.result === 'not_a_directory') {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'not_a_directory',
        message: `${n.path} is not a directory.`,
      },
    };
  }
  if (n.result === 'blocked_by_rule') {
    // densable pVo(..., {terminalAffordances:!1}) + C7p wire-safe substitute
    const ruleMsg = cdRuleRefusalMessage(n.directory, n.check, s => s, { terminalAffordances: false });
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'blocked_by_rule',
        message: safeWireMessage(
          ruleMsg,
          'A Cd permission rule blocks this directory. The rule text contains control or invisible characters, so it is not echoed here — check the Cd(...) entries in your settings.',
        ),
      },
    };
  }
  if (n.result === 'unsafe_path') {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'unsafe_path',
        message: UNSAFE_PATH_REJECT_MESSAGE,
      },
    };
  }
  if (n.result === 'same') {
    // densable: same → ok with transcript_relocated:true, changed:false
    return {
      kind: 'response',
      response: {
        status: 'ok',
        cwd: n.directory,
        changed: false,
        transcript_relocated: true,
      },
    };
  }

  const directory = n.directory;
  let latchTrustAfterMove = false;
  if (!isDirectoryTrusted(directory)) {
    // densable I8e via resolveTrustRootNote — uncached rHo/Ydu for trust_root
    const { trustRoot, showRepoRootNote } = resolveTrustRootNote(
      directory,
      findCanonicalGitRootUncached,
      findGitRootUncached,
    );
    const rootForWire = showRepoRootNote && !hasUnsafePathChars(trustRoot) ? trustRoot : undefined;
    if (!trustAccepted) {
      return {
        kind: 'response',
        response:
          rootForWire != null
            ? {
                status: 'needs_trust',
                directory,
                trust_root: rootForWire,
              }
            : { status: 'needs_trust', directory },
      };
    }
    if (request.trusted_directory !== directory) {
      return {
        kind: 'response',
        response:
          rootForWire != null
            ? {
                status: 'needs_trust',
                directory,
                trust_root: rootForWire,
              }
            : { status: 'needs_trust', directory },
      };
    }
    latchTrustAfterMove = true;
  }

  // Re-check busy after async validation (densable second gate)
  if (host.isBusy()) {
    return {
      kind: 'response',
      response: {
        status: 'rejected',
        reason: 'busy',
        message: 'A turn started while the request was being validated. Retry when the session is idle.',
      },
    };
  }

  const { modelMessage, transcriptRelocated, departedAdditionalDirectories } = await relocateSessionCwd(
    directory,
    'set_cwd',
  );
  if (latchTrustAfterMove) {
    persistTrustAfterSuccessfulMove(directory);
  }
  try {
    host.retireDepartedAdditionalDirectories?.(departedAdditionalDirectories);
  } catch (e) {
    logForDebugging(`set_cwd: retiring the previous project's additional directories failed (continuing): ${e}`, {
      level: 'error',
    });
  }
  try {
    host.enqueueMoveNotice(modelMessage);
  } catch (e) {
    logForDebugging(`set_cwd: enqueueing the move notice failed (continuing): ${e}`, { level: 'error' });
  }
  const now = getCwd();
  return {
    kind: 'response',
    response: {
      status: 'ok',
      cwd: hasUnsafePathChars(now) ? directory : now,
      changed: true,
      transcript_relocated: transcriptRelocated,
    },
  };
}

/** Build a densable-style queue entry for set_cwd move notice. */
export function buildSetCwdMoveNoticeCommand(modelMessage: string): {
  value: string;
  mode: 'prompt';
  uuid: ReturnType<typeof randomUUID>;
  isMeta: true;
  skipSlashCommands: true;
} {
  return {
    value: modelMessage,
    mode: 'prompt',
    uuid: randomUUID(),
    isMeta: true,
    skipSlashCommands: true,
  };
}

export const call: LocalJSXCommandCall = async (onDone, context, args) => {
  const n = (args ?? '').trim();
  if (!n) {
    onDone('Usage: /cd <path>', { display: 'system' });
    return null;
  }

  const appState = context.getAppState();
  const resolved = await resolveCdTarget(n, appState.toolPermissionContext);
  switch (resolved.result) {
    case 'not_found':
      onDone(`Couldn't find a directory at ${resolved.path}.`, {
        display: 'system',
      });
      return null;
    case 'not_a_directory':
      onDone(`${resolved.path} is not a directory. Did you mean ${resolved.parent}?`, {
        display: 'system',
      });
      return null;
    case 'same':
      onDone(`Already in ${resolved.directory}.`, { display: 'system' });
      return null;
    case 'unsafe_path':
      onDone(UNSAFE_PATH_REJECT_MESSAGE, { display: 'system' });
      return null;
    case 'blocked_by_rule':
      onDone(cdRuleRefusalMessage(resolved.directory, resolved.check), {
        display: 'system',
      });
      return null;
    case 'ok':
      break;
  }

  const directory = resolved.directory;

  // densable `m` / `Mt` — reload plugins after relocate (and after MCP V).
  // Official `$o`/`No` = logFeatureBad/Ok (`tengu_feature_bad`/`_ok`).
  const finishMove = async (
    modelMessage: string,
    persist?: { persistFailed: boolean },
    skipNotice?: McpApprovalSkipWarning,
  ) => {
    try {
      await context.reloadPlugins?.();
    } catch (e) {
      logForDebugging(`/cd: refreshing plugins/MCP for the new directory failed (continuing): ${e}`, {
        level: 'error',
      });
    }
    if (persist?.persistFailed) {
      logEvent('tengu_feature_bad', {
        feature_name: 'mcp_project_approval_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code: 'mcp_approval_persist_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
    } else if (persist) {
      logEvent('tengu_feature_ok', {
        feature_name: 'mcp_project_approval_dialog' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      });
    }
    const moved = `Moved to ${directory}`;
    const notice = persist?.persistFailed
      ? `${moved}. One or more of your MCP server choices could not be saved (check permissions on .claude/settings.local.json) \u2014 you will be asked again next time.`
      : skipNotice
        ? `${moved}. ${skipNotice.text}`
        : moved;
    onDone(notice, {
      display: 'system',
      metaMessages: [modelMessage],
    });
  };

  // densable `p` — relocate then `Rt` pending collection. Official also
  // returns `projectGrantsGated` so a trusted-but-gated dest can reopen
  // as backstop `ae`.
  const afterRelocate = async () => {
    let relocated: Awaited<ReturnType<typeof relocateSessionCwd>>;
    try {
      relocated = await relocateSessionCwd(directory, 'cd_command');
    } catch (e) {
      logForDebugging(`/cd relocate failed: ${e}`, { level: 'error' });
      onDone(
        `Couldn't move to ${directory} — the directory may no longer exist, or the session couldn't be moved. Staying in ${getCwd()}.`,
        { display: 'system' },
      );
      return null;
    }
    try {
      context.retireDepartedAdditionalDirectories?.(relocated.departedAdditionalDirectories);
    } catch (e) {
      logForDebugging(`/cd: retiring the previous project's additional directories failed (continuing): ${e}`, {
        level: 'error',
      });
    }
    const pending = await collectPendingMcpApprovalsForCd({
      strictMcpConfig: context.strictMcpConfig === true,
    });
    return {
      modelMessage: relocated.modelMessage,
      projectGrantsGated: relocated.projectGrantsGated,
      gatedNotice: relocated.gatedNotice,
      pending,
      skipNotice: pending.skipNotice,
    };
  };

  // densable `lr` — persist trust + tell the settings detector this is a
  // trust flip so projectSettings reload applies the gated grants.
  // Gated backstop `ae` only: dest is already relocated.
  const onTrustFlip = () => {
    persistTrustAfterSuccessfulMove(directory);
  };

  if (isDirectoryTrusted(directory)) {
    const outcome = await afterRelocate();
    if (outcome === null) {
      return null;
    }
    if (outcome.projectGrantsGated) {
      return (
        <CdUntrustedMoveFlow
          directory={directory}
          initialOutcome={outcome}
          onConfirm={async () => outcome}
          onComplete={(modelMessage, persist, skipNotice) => {
            void finishMove(modelMessage, persist, skipNotice);
          }}
          onCancel={() => {
            onDone(`Staying in ${getCwd()}`, { display: 'system' });
          }}
          onTrustFlip={onTrustFlip}
        />
      );
    }
    if (outcome.pending.pendingServers.length === 0) {
      await finishMove(outcome.modelMessage, undefined, outcome.skipNotice);
      return null;
    }
    return (
      <CdPendingMcpApproval
        pending={outcome.pending}
        onComplete={persist => {
          void finishMove(outcome.modelMessage, persist, outcome.skipNotice);
        }}
      />
    );
  }

  // densable JqE: trustRoot = I8e(resolve(i)) when distinct — uncached
  const { trustRoot, showRepoRootNote } = resolveTrustRootNote(
    directory,
    findCanonicalGitRootUncached,
    findGitRootUncached,
  );

  let disclosures: Awaited<ReturnType<typeof readCdDisclosures>> | undefined;
  try {
    disclosures = await readCdDisclosures(directory);
  } catch (e) {
    logForDebugging(`/cd: reading the target's project settings for the trust prompt failed: ${e}`, { level: 'error' });
  }

  return (
    <CdUntrustedMoveFlow
      directory={directory}
      trustRoot={showRepoRootNote ? trustRoot : undefined}
      disclosures={disclosures}
      onConfirm={async () => {
        const outcome = await afterRelocate();
        if (outcome === null) {
          return null;
        }
        persistTrustAfterSuccessfulMove(directory);
        // First-prompt Yes already trusted dest — do not reopen `ae`.
        return {
          ...outcome,
          projectGrantsGated: false,
          gatedNotice: '',
          modelMessage: replaceGatedNotice(outcome.modelMessage, outcome.gatedNotice),
        };
      }}
      onComplete={(modelMessage, persist, skipNotice) => {
        void finishMove(modelMessage, persist, skipNotice);
      }}
      onCancel={() => {
        onDone(`Staying in ${getCwd()}`, { display: 'system' });
      }}
      onTrustFlip={onTrustFlip}
    />
  );
};
