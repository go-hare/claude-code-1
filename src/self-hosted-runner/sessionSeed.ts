/**
 * densable 2.1.224 session seed / fence / cwd helpers:
 *   njv host-config write, WJl session-ingress fence, G2h/oBh child cwd,
 *   F2h debug token write, D trust seed, mcp_config write, sG/Kw/f2t EKn.
 */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from 'node:path'
import {
  formatHostConfigSeedFailureWarning,
  HOST_CONFIG_SEED_TIMEOUT_MS,
  HostConfigSeedTargetError,
  HostConfigSeedTimeoutError,
  type HostConfigSnapshot,
} from './hostConfig.js'
import { sanitizeDisabledMcpServers } from '../services/mcp/mcpSwitchedOffRecord.js'
import {
  assertHooksDirIsPlainDirectory,
  isCcrLauncherHostSeedPath,
} from './launcherHooks.js'
import { SEED_FS_OP_TIMEOUT_MS, withTimeoutMs } from './runnerUtils.js'
import { assertNoSessionDirOverlap } from './sessionConfine.js'

/** densable `wKn` — default fs op timeout for session seed writes */
export const SESSION_SEED_FS_TIMEOUT_MS = 10_000
/** densable `X2h` — host seed write stuck timeout */
export const HOST_SEED_WRITE_TIMEOUT_MS = 60_000
export { SEED_FS_OP_TIMEOUT_MS }
/** densable `ow_` — max byteLength of Kw path before Npr falls back to /tmp */
export const KW_PATH_BYTE_LIMIT = 44

/**
 * densable `Xqv` / runner `YMt`-lite — config file suffix for custom OAuth.
 * rBh uses Xqv(api_base_url) which only checks CLAUDE_CODE_CUSTOM_OAUTH_URL.
 */
export function claudeConfigFileSuffix(): string {
  if (process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL) return '-custom-oauth'
  return ''
}

/**
 * densable `Rne` + `Kw` — CLAUDE_CODE_TMPDIR|/tmp + `claude-{uid}`.
 */
export function densableKwTempDir(): string {
  const base = process.env.CLAUDE_CODE_TMPDIR || '/tmp'
  const uid = process.getuid?.() ?? 0
  return join(base, `claude-${uid}`)
}

/**
 * densable `sG` — realpath(Kw) (no trailing sep; densable memo adds sep for other callers).
 */
export function densableSgResolved(): string {
  const t = densableKwTempDir()
  try {
    return realpathSync(t)
  } catch {
    return t
  }
}

/**
 * densable `Npr` + `f2t` — short Kw, else `/tmp/claude-{uid}` fallback; realpath.
 */
export function densableF2tResolved(): string {
  const kw = densableKwTempDir()
  let npr = kw
  if (Buffer.byteLength(kw) > KW_PATH_BYTE_LIMIT) {
    npr = join('/tmp', `claude-${process.getuid?.() ?? 0}`)
  }
  try {
    return realpathSync(npr)
  } catch {
    return npr
  }
}

/**
 * densable post-confine EKn:
 * `EKn(ae, "config dir", sG().replace(/[/\\]$/,""), [Kw(), f2t().replace(...)])`
 * Refuse spawn when per-session CLAUDE_CONFIG_DIR overlaps global temp dirs.
 */
export function assertConfigDirOutsideGlobalTemp(configDir: string): void {
  const sg = densableSgResolved().replace(/[/\\]$/, '')
  const kw = densableKwTempDir()
  const f2t = densableF2tResolved().replace(/[/\\]$/, '')
  assertNoSessionDirOverlap(configDir, 'config dir', sg, [kw, f2t])
}

/**
 * densable rBh `D` block — seed `.claude${nr}.json` with projects trust map
 * (+ host mcpServers when present). Overwrites prior njv mcpServers-only write.
 */
export async function seedPersistedWorkspaceTrust(opts: {
  configDir: string
  /** densable Set([ht, ...qt, ...Le.canonicalRepoPath]) */
  trustPaths: string[]
  hostMcpServers?: Record<string, unknown>
  disabledMcpServers?: readonly string[]
  /** Optional worker `internal_metadata` payload to seed persisted `disabled_mcp_servers` (#1600). */
  restoredInternalMetadata?: { disabled_mcp_servers?: unknown } | null
  enabledMcpServers?: readonly string[]
  configSuffix?: string
  onDebug: (msg: string) => void
  fsTimeoutMs?: number
}): Promise<void> {
  const rawDisabled: unknown[] = [
    ...(opts.disabledMcpServers ?? []),
    ...(Array.isArray(opts.restoredInternalMetadata?.disabled_mcp_servers)
      ? opts.restoredInternalMetadata.disabled_mcp_servers
      : []),
  ]
  const disabledMcpServers =
    rawDisabled.length > 0 ? sanitizeDisabledMcpServers(rawDisabled) : undefined
  const enabledMcpServers = opts.enabledMcpServers
    ? [...new Set(opts.enabledMcpServers.filter(s => s.length > 0))]
    : undefined
  const projects: Record<
    string,
    {
      hasTrustDialogAccepted: true
      disabledMcpServers?: string[]
      enabledMcpServers?: string[]
    }
  > = {}
  for (const ar of new Set(opts.trustPaths.filter(p => p.length > 0))) {
    const normalized = normalize(ar)
    let resolved: string | undefined
    try {
      resolved = await withTimeoutMs(
        realpath(ar).then(
          p => p,
          () => undefined as string | undefined,
        ),
        opts.fsTimeoutMs ?? SEED_FS_OP_TIMEOUT_MS,
        `realpath ${ar}`,
      )
    } catch {
      resolved = undefined
    }
    const variants = [
      normalized,
      normalized.normalize('NFC'),
      ...(resolved !== undefined
        ? [resolved, resolved.normalize('NFC')]
        : ([] as string[])),
    ]
    for (const path of variants) {
      projects[path] = {
        hasTrustDialogAccepted: true,
        ...(disabledMcpServers && disabledMcpServers.length > 0
          ? { disabledMcpServers }
          : {}),
        ...(enabledMcpServers && enabledMcpServers.length > 0
          ? { enabledMcpServers }
          : {}),
      }
    }
  }
  const body = JSON.stringify({
    ...(opts.hostMcpServers ? { mcpServers: opts.hostMcpServers } : {}),
    projects,
  })
  const suffix = opts.configSuffix ?? claudeConfigFileSuffix()
  const outPath = join(opts.configDir, `.claude${suffix}.json`)
  await withTimeoutMs(
    writeFile(outPath, body, { mode: 0o600 }),
    opts.fsTimeoutMs ?? SEED_FS_OP_TIMEOUT_MS,
    `writeFile ${outPath}`,
  )
  opts.onDebug(
    `[runner:session] Seeded persisted trust for ${Object.keys(projects).length} path(s) in ${outPath}`,
  )
}

/**
 * Official 2.1.328 (#636) — when a session starts under `--trust-workspace false`
 * with an existing damaged `.claude.json` (corrupt JSON / non-object), repair
 * it back to clean defaults with MCP servers disabled (`disabledMcpServers`,
 * empty `mcpServers`) so later starts do not fail repeatedly.
 */
export async function ensureReadableSessionClaudeJson(opts: {
  configDir: string
  trustWorkspace: boolean
  disabledMcpServers?: readonly string[]
  configSuffix?: string
  onStatus: (msg: string) => void
  fsTimeoutMs?: number
}): Promise<{ repaired: boolean; path: string }> {
  const suffix = opts.configSuffix ?? claudeConfigFileSuffix()
  const outPath = join(opts.configDir, `.claude${suffix}.json`)
  let raw: string | undefined
  try {
    raw = await withTimeoutMs(
      readFile(outPath, 'utf-8'),
      opts.fsTimeoutMs ?? SEED_FS_OP_TIMEOUT_MS,
      `readFile ${outPath}`,
    )
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { repaired: false, path: outPath }
    }
    throw err
  }
  let valid = false
  try {
    const parsed = JSON.parse(raw) as unknown
    valid =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    valid = false
  }
  if (valid) return { repaired: false, path: outPath }

  // Damaged .claude.json — under `--trust-workspace false`, rewrite clean
  // defaults with MCP servers turned off so the session can start cleanly.
  const disabled = opts.disabledMcpServers
    ? sanitizeDisabledMcpServers([...opts.disabledMcpServers])
    : []
  const cleanDefaults: Record<string, unknown> = {
    mcpServers: {},
    ...(disabled.length > 0 ? { disabledMcpServers: disabled } : {}),
  }
  await withTimeoutMs(
    writeFile(outPath, JSON.stringify(cleanDefaults, null, 2), { mode: 0o600 }),
    opts.fsTimeoutMs ?? SEED_FS_OP_TIMEOUT_MS,
    `writeFile ${outPath}`,
  )
  opts.onStatus(
    `[runner:warn] Damaged ${outPath} replaced with defaults (MCP servers disabled${opts.trustWorkspace ? '' : ', --trust-workspace false'})`,
  )
  return { repaired: true, path: outPath }
}

/**
 * densable rBh remote `mcp_config.content` (base64) → `mcp-config.json` (wx 0600).
 * Returns absolute path for `--mcp-config`.
 */
export async function writeRemoteMcpConfig(
  configDir: string,
  contentBase64: string,
  onDebug: (msg: string) => void,
  fsTimeoutMs: number = SEED_FS_OP_TIMEOUT_MS,
): Promise<string> {
  const text = Buffer.from(contentBase64, 'base64').toString('utf-8')
  const outPath = join(configDir, 'mcp-config.json')
  await withTimeoutMs(
    unlink(outPath).catch(() => {}),
    fsTimeoutMs,
    `unlink ${outPath}`,
  )
  await withTimeoutMs(
    writeFile(outPath, text, { flag: 'wx', mode: 0o600 }),
    fsTimeoutMs,
    `writeFile ${outPath}`,
  )
  onDebug(
    `[runner:session] Wrote MCP config to ${outPath} (${text.length} bytes)`,
  )
  return outPath
}

/**
 * densable `oBh` — resolve remote cwd under session root; null if escapes.
 */
export function resolveUnderSessionRoot(
  sessionRoot: string,
  cwd: string,
): string | null {
  const root = resolve(sessionRoot)
  const target = isAbsolute(cwd) ? resolve(cwd) : resolve(root, cwd)
  if (target === root) return target
  if (target.startsWith(root + sep)) return target
  return null
}

/**
 * densable `G2h` + Official 2.1.325 #2311 (`Nl`) — pick child cwd + --add-dir
 * list from prepared repos. In multi-repo sessions where checkouts live outside
 * `sessionRoot` (canonical-direct), include `sessionRoot` in `addDirs` so any
 * repository added mid-session under `sessionRoot` is accessible to the child.
 */
export function resolveChildCwdAndAddDirs(
  sessionRoot: string,
  preparedPaths: string[],
  remoteCwd?: string | null,
): { childCwd: string; addDirs: string[] } {
  if (remoteCwd) {
    const n = resolveUnderSessionRoot(sessionRoot, remoteCwd)
    if (n !== null) {
      return { childCwd: n, addDirs: [...preparedPaths, sessionRoot] }
    }
  }
  if (preparedPaths.length === 1) {
    return {
      childCwd: preparedPaths[0]!,
      addDirs: [...preparedPaths, sessionRoot],
    }
  }
  if (preparedPaths.length > 1) {
    const allUnder = preparedPaths.every(p => p.startsWith(sessionRoot + sep))
    return {
      childCwd: allUnder ? sessionRoot : preparedPaths[0]!,
      addDirs: allUnder ? [...preparedPaths] : [...preparedPaths, sessionRoot],
    }
  }
  return { childCwd: sessionRoot, addDirs: [] }
}

/**
 * Official 2.1.325 #2381 (`Pl`): return every prefix path from `sessionRoot`
 * down to `targetPath` when `targetPath` sits under `sessionRoot`, else `[targetPath]`.
 */
export function expandSessionSubpaths(
  sessionRoot: string,
  targetPath: string,
): string[] {
  const prefix = sessionRoot.endsWith(sep) ? sessionRoot : sessionRoot + sep
  if (!targetPath.startsWith(prefix)) {
    return [targetPath]
  }
  const segments = relative(sessionRoot, targetPath).split(sep).filter(Boolean)
  return segments.map((_, idx) =>
    join(sessionRoot, ...segments.slice(0, idx + 1)),
  )
}

/**
 * Official 2.1.325 #2381 (`Il`): true if `targetPath` exists and is a symlink
 * (or non-directory), or if `lstat` fails for any reason other than ENOENT.
 */
export async function isRunnerPathSymlinkOrNonDir(
  targetPath: string,
): Promise<boolean> {
  // Strip trailing slashes on non-root paths so POSIX lstat inspects the
  // symlink itself instead of dereferencing it into its target directory.
  const stripped =
    targetPath.length > 1 ? targetPath.replace(/[\\/]+$/, '') : targetPath
  const statTarget = stripped.length > 0 ? stripped : targetPath
  try {
    const st = await lstat(statTarget)
    return st.isSymbolicLink() || !st.isDirectory()
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? (err as { code?: string }).code
        : undefined
    return code !== 'ENOENT'
  }
}

/**
 * Official 2.1.325 #2381: refuse a self-hosted runner session when its session
 * folder or a built-in repository path (or any segment below sessionDir) is a
 * symbolic link. Explicitly does NOT apply to a `checkout` hook's checkout.
 */
export async function assertRunnerPathNotSymlink(
  targetPath: string,
  kind: 'session folder' | 'repository path',
  sessionRoot?: string,
): Promise<void> {
  const candidates =
    sessionRoot !== undefined
      ? expandSessionSubpaths(sessionRoot, targetPath)
      : [targetPath]
  for (const candidate of candidates) {
    if (await isRunnerPathSymlinkOrNonDir(candidate)) {
      throw new Error(
        `[runner:session] refusing session: ${kind} '${candidate}' is a symbolic link or not a regular directory`,
      )
    }
  }
}

/**
 * densable `WJl` — write session-ingress token fence file (mkdir + write).
 * Returns false on failure (staged-file fetches degrade); never throws.
 */
export async function writeSessionIngressToken(
  path: string,
  token: string,
  onStatus: (msg: string) => void,
  onBackground?: (p: Promise<unknown>) => void,
  timeoutMs: number = SESSION_SEED_FS_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const mkdirP = mkdir(dirname(path), { recursive: true, mode: 0o700 })
    // densable CKn: if timeout, still let promise settle in background
    let settled = false
    mkdirP.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    try {
      await withTimeoutMs(
        mkdirP,
        timeoutMs,
        '[runner:session] mkdir for session-ingress token file',
      )
    } catch (err) {
      if (!settled)
        onBackground?.(
          mkdirP.then(
            () => {},
            () => {},
          ),
        )
      throw err
    }
    // Official 2.1.333 (#285): write atomically via a temp file in the same
    // directory + rename so credential helpers reading $CLAUDE_SESSION_INGRESS_TOKEN_FILE
    // never observe a truncated file on refresh (wrappers must expose the folder,
    // not a copy or single-file mount).
    const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`
    const writeP = (async () => {
      try {
        await writeFile(tmpPath, token, { mode: 0o600 })
        await rename(tmpPath, path)
      } catch (err) {
        await unlink(tmpPath).catch(() => {})
        throw err
      }
    })()
    settled = false
    writeP.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    try {
      await withTimeoutMs(
        writeP,
        timeoutMs,
        '[runner:session] write session-ingress token file',
      )
    } catch (err) {
      if (!settled)
        onBackground?.(
          writeP.then(
            () => {},
            () => {},
          ),
        )
      throw err
    }
    return true
  } catch (err) {
    onStatus(
      `[runner:session] session-ingress token file write failed (staged-file fetches degraded): ${err}`,
    )
    return false
  }
}

export {
  HOST_CONFIG_SEED_TIMEOUT_MS,
  HostConfigSeedTargetError,
  HostConfigSeedTimeoutError,
  formatHostConfigSeedFailureWarning,
}

export type SeedHostConfigOpts = {
  timeoutMs?: number
  onSeedFailureWarning?: (warning: string) => void
}

/**
 * densable `njv` + Official 2.1.345 (#9, #67, #68) — seed host config snapshot
 * files + optional mcpServers into per-session CLAUDE_CONFIG_DIR.
 * Absent-only: never overwrites existing session-scoped files (e.g. launcher hooks
 * or session settings). Best-effort (logs + propagates seed failure notice on error).
 */
export async function seedHostConfigIntoSession(
  configDir: string,
  snapshot: HostConfigSnapshot | undefined,
  onDebug: (msg: string) => void,
  onStatus: (msg: string) => void,
  configSuffix: string = claudeConfigFileSuffix(),
  opts?: SeedHostConfigOpts,
): Promise<string | undefined> {
  if (!snapshot) return undefined
  const timeoutMs = opts?.timeoutMs ?? HOST_CONFIG_SEED_TIMEOUT_MS
  try {
    const seeded: string[] = []
    const skippedExisting: string[] = []
    const runSeed = (async () => {
      const targetSt = await lstat(configDir).catch(err => {
        const code = (err as NodeJS.ErrnoException)?.code
        throw new HostConfigSeedTargetError(
          configDir,
          err instanceof Error ? err.message : String(err),
          code,
        )
      })
      if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) {
        throw new HostConfigSeedTargetError(
          configDir,
          'session config dir is a symlink or not a regular directory',
        )
      }
      // densable fjw/Pyg: skip host hooks/* when hooks is not a plain dir;
      // always skip hooks/.ccr-launcher (CCR materialize owns that tree)
      const hooksPlain = await assertHooksDirIsPlainDirectory(
        configDir,
        onStatus,
      )
      for (const [rel, { buf, mode }] of snapshot.files) {
        const lower = rel.toLowerCase()
        if (
          !hooksPlain &&
          (lower === 'hooks' || lower.startsWith(`hooks${sep}`))
        ) {
          continue
        }
        if (isCcrLauncherHostSeedPath(rel)) continue
        const full = join(configDir, rel)
        const sepIdx = rel.lastIndexOf(sep)
        if (sepIdx > 0) {
          await mkdir(join(configDir, rel.slice(0, sepIdx)), {
            recursive: true,
          })
        }
        try {
          await writeFile(full, buf, { flag: 'wx', mode })
          seeded.push(rel)
        } catch (writeErr) {
          const code = (writeErr as NodeJS.ErrnoException)?.code
          if (code === 'EEXIST') {
            skippedExisting.push(rel)
            continue
          }
          throw new HostConfigSeedTargetError(
            full,
            writeErr instanceof Error ? writeErr.message : String(writeErr),
            code,
          )
        }
      }
      if (snapshot.mcpServers) {
        const body = JSON.stringify({ mcpServers: snapshot.mcpServers })
        const claudeJsonPath = join(configDir, `.claude${configSuffix}.json`)
        try {
          await writeFile(claudeJsonPath, body, { flag: 'wx', mode: 0o600 })
        } catch (writeErr) {
          const code = (writeErr as NodeJS.ErrnoException)?.code
          if (code === 'EEXIST') {
            skippedExisting.push(`.claude${configSuffix}.json`)
          } else {
            throw new HostConfigSeedTargetError(
              claudeJsonPath,
              writeErr instanceof Error ? writeErr.message : String(writeErr),
              code,
            )
          }
        }
      }
    })()

    try {
      await withTimeoutMs(
        runSeed,
        timeoutMs,
        `[runner:stuck] seed write → ${configDir}`,
      )
    } catch (timeoutOrErr) {
      if (
        timeoutOrErr instanceof Error &&
        timeoutOrErr.message.includes('timed out')
      ) {
        throw new HostConfigSeedTimeoutError(
          snapshot.sourceDir,
          timeoutMs,
          timeoutOrErr.message,
        )
      }
      throw timeoutOrErr
    }

    if (skippedExisting.length > 0) {
      onDebug(
        `[runner:session] Skipped ${skippedExisting.length} already-present file(s) during host config seed: ${skippedExisting.join(', ')}`,
      )
    }
    if (seeded.length > 0 || snapshot.mcpServers) {
      const keys = [...seeded]
      if (snapshot.mcpServers) {
        keys.push(
          `.claude.json[mcpServers×${Object.keys(snapshot.mcpServers).length}]`,
        )
      }
      onDebug(
        `[runner:session] Seeded ${keys.join(', ')} from host config snapshot (${snapshot.sourceDir})`,
      )
    }
    return undefined
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    onStatus(
      `[runner:session] Seed write to ${configDir} failed (best-effort): ${err}`,
    )
    const warning = formatHostConfigSeedFailureWarning(
      snapshot.sourceDir,
      reason,
    )
    onStatus(`[runner:warn] ${warning}`)
    opts?.onSeedFailureWarning?.(warning)
    return warning
  }
}

/**
 * densable `F2h` — best-effort write of debug JWT under debugTokenDir.
 */
export async function writeDebugTokenFile(
  dir: string,
  name: string,
  content: string,
  onStatus: (msg: string) => void,
): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, name), content, { mode: 0o600 })
  } catch (err) {
    onStatus(
      `[runner:debug] failed to write ${name} to ${dir} (best-effort): ${err}`,
    )
  }
}

/**
 * densable `rjv` — write governed gitconfig seed content (mode 0600).
 */
export async function writeGovernedGitconfigSeed(
  path: string,
  content: string,
): Promise<void> {
  await writeFile(path, content, { mode: 0o600 })
}
