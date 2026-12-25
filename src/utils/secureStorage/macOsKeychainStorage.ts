import { execaSync } from 'execa'
import { logForDebugging } from '../debug.js'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { execSyncWithDefaults_DEPRECATED } from '../execFileNoThrowPortable.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import {
  CREDENTIALS_SERVICE_SUFFIX,
  clearKeychainCache,
  getMacOsKeychainStorageServiceName,
  getUsername,
  KEYCHAIN_CACHE_TTL_MS,
  KEYCHAIN_READ_FAILED,
  KEYCHAIN_READ_FAILURE_COOLDOWN_MS,
  keychainCacheState,
  type KeychainReadFailed,
} from './macOsKeychainHelpers.js'
import {
  SECURE_STORAGE_READ_FAILED,
  type ReadAsyncStrictOptions,
  type SecureStorage,
  type SecureStorageData,
  type SecureStorageReadFailed,
} from './types.js'

/** densable CE_ / AE_ — security exit codes treated as "no item" (null, not MQ). */
const SECURITY_ERR_SEC_ITEM_NOT_FOUND = 44
const SECURITY_ERR_SEC_INTERACTION_NOT_ALLOWED = 36

// `security -i` reads stdin with a 4096-byte fgets() buffer (BUFSIZ on darwin).
// A command line longer than this is truncated mid-argument: the first 4096
// bytes are consumed as one command (unterminated quote → fails), the overflow
// is interpreted as a second unknown command. Net: non-zero exit with NO data
// written, but the *previous* keychain entry is left intact — which fallback
// storage then reads as stale. See #30337.
// Headroom of 64B below the limit guards against edge-case line-terminator
// accounting differences.
const SECURITY_STDIN_LINE_LIMIT = 4096 - 64

export const macOsKeychainStorage = {
  name: 'keychain',
  read(): SecureStorageData | null {
    const storageServiceName = getMacOsKeychainStorageServiceName(
      CREDENTIALS_SERVICE_SUFFIX,
    )
    const rawPrev = keychainCacheState.cache
    // Official 2.1.353 (#198): if CLAUDE_CONFIG_DIR changed (e.g. applied from
    // settings.env after startup keychain prefetch), invalidate the stale entry.
    const serviceChanged =
      rawPrev.serviceName !== undefined &&
      rawPrev.serviceName !== null &&
      rawPrev.serviceName !== storageServiceName
    if (serviceChanged) {
      clearKeychainCache()
    }
    const prev = serviceChanged
      ? { data: null, cachedAt: 0, serviceName: null }
      : rawPrev
    if (Date.now() - prev.cachedAt < KEYCHAIN_CACHE_TTL_MS) {
      return prev.data
    }
    // densable 2.1.225: within Qgs after hard failure, serve prev cache (not re-spawn).
    const lastFail = keychainCacheState.lastReadFailure
    if (
      lastFail !== null &&
      Date.now() - lastFail < KEYCHAIN_READ_FAILURE_COOLDOWN_MS
    ) {
      return prev.data
    }

    try {
      const username = getUsername()
      const result = execSyncWithDefaults_DEPRECATED(
        `security find-generic-password -a "${username}" -w -s "${storageServiceName}"`,
        { timeout: 5000 },
      )
      if (result) {
        const data = jsonParse(result)
        keychainCacheState.keychainHoldsItem = true
        keychainCacheState.cache = {
          data,
          cachedAt: Date.now(),
          serviceName: storageServiceName,
        }
        return data
      }
    } catch (_e) {
      // fall through
    }
    // Stale-while-error: if we had a value before and the refresh failed,
    // keep serving the stale value rather than caching null. Since #23192
    // clears the upstream memoize on every API request (macOS path), a
    // single transient `security` spawn failure would otherwise poison the
    // cache and surface as "Not logged in" across all subsystems until the
    // next user interaction. clearKeychainCache() sets data=null, so
    // explicit invalidation (logout, delete) still reads through.
    if (prev.data !== null) {
      logForDebugging('[keychain] read failed; serving stale cache', {
        level: 'warn',
      })
      keychainCacheState.cache = {
        data: prev.data,
        cachedAt: Date.now(),
        serviceName: storageServiceName,
      }
      return prev.data
    }
    keychainCacheState.cache = {
      data: null,
      cachedAt: Date.now(),
      serviceName: storageServiceName,
    }
    return null
  },
  async readAsync(): Promise<SecureStorageData | null> {
    const storageServiceName = getMacOsKeychainStorageServiceName(
      CREDENTIALS_SERVICE_SUFFIX,
    )
    const rawPrev = keychainCacheState.cache
    const serviceChanged =
      rawPrev.serviceName !== undefined &&
      rawPrev.serviceName !== null &&
      rawPrev.serviceName !== storageServiceName
    if (serviceChanged) {
      clearKeychainCache()
    }
    const prev = serviceChanged
      ? { data: null, cachedAt: 0, serviceName: null }
      : rawPrev
    if (Date.now() - prev.cachedAt < KEYCHAIN_CACHE_TTL_MS) {
      return prev.data
    }
    if (keychainCacheState.readInFlight) {
      return keychainCacheState.readInFlight
    }
    // densable 2.1.225 + Official 2.1.323 (#2004): within failure cooldown,
    // keep serving cached data instead of returning null ("Not logged in")
    // when the keychain was slow to answer right after /login or refresh.
    const lastFail = keychainCacheState.lastReadFailure
    if (
      lastFail !== null &&
      Date.now() - lastFail < KEYCHAIN_READ_FAILURE_COOLDOWN_MS
    ) {
      return prev.data
    }

    const gen = keychainCacheState.generation
    const promise = doReadAsync().then(data => {
      // If the cache was invalidated or updated while we were reading,
      // our subprocess result is stale — don't overwrite the newer entry.
      if (gen !== keychainCacheState.generation) {
        return data === KEYCHAIN_READ_FAILED ? null : data
      }
      keychainCacheState.readInFlight = null
      // densable: MQ → log "not caching a null", set lastReadFailure, keep prev.data
      if (data === KEYCHAIN_READ_FAILED) {
        logForDebugging('[keychain] readAsync failed; not caching a null', {
          level: 'warn',
        })
        keychainCacheState.lastReadFailure = Date.now()
        if (prev.data !== null) {
          keychainCacheState.cache = {
            data: prev.data,
            cachedAt: Date.now(),
            serviceName: storageServiceName,
          }
        }
        return prev.data
      }
      const next = data ?? prev.data
      keychainCacheState.cache = {
        data: next,
        cachedAt: Date.now(),
        serviceName: storageServiceName,
      }
      keychainCacheState.lastReadFailure = null
      return next
    })
    keychainCacheState.readInFlight = promise
    return promise
  },
  async readAsyncStrict(
    _key?: unknown,
    options?: ReadAsyncStrictOptions,
  ): Promise<SecureStorageData | null | SecureStorageReadFailed> {
    const gen = keychainCacheState.generation
    const strict = await doReadAsyncStrict()
    let result: SecureStorageData | null | SecureStorageReadFailed = null
    switch (strict.said) {
      case 'item':
        result = strict.data
        break
      case 'nothing':
        result = SECURE_STORAGE_READ_FAILED
        break
      case 'unparsable':
        if (options?.unparsableEntryAs === 'failure') {
          result = SECURE_STORAGE_READ_FAILED
        }
        break
      case 'locked':
        if (
          options?.inaccessibleAs === 'failure' ||
          (options?.inaccessibleAs === 'failureIfTransient' &&
            keychainCacheState.keychainHoldsItem)
        ) {
          result = SECURE_STORAGE_READ_FAILED
        }
        break
      case 'no such item':
      case 'empty':
        break
    }
    if (
      result !== SECURE_STORAGE_READ_FAILED &&
      gen === keychainCacheState.generation
    ) {
      const next = result ?? keychainCacheState.cache.data
      keychainCacheState.cache = { data: next, cachedAt: Date.now() }
      keychainCacheState.lastReadFailure = null
    }
    return result
  },
  update(
    data: SecureStorageData,
  ): import('./types.js').SecureStorageUpdateResult {
    // Official 2.1.323 (#2004): mark cache expired while keeping previous data
    // as fallback so a slow keychain write/read right after /login or refresh
    // does not flash "Not logged in · Please run /login".
    const prevData = keychainCacheState.cache.data
    keychainCacheState.cache = { data: prevData, cachedAt: 0 }
    keychainCacheState.generation++
    keychainCacheState.readInFlight = null

    try {
      const storageServiceName = getMacOsKeychainStorageServiceName(
        CREDENTIALS_SERVICE_SUFFIX,
      )
      const username = getUsername()
      const jsonString = jsonStringify(data)

      // Convert to hexadecimal to avoid any escaping issues
      const hexValue = Buffer.from(jsonString, 'utf-8').toString('hex')

      // Prefer stdin (`security -i`) so process monitors (CrowdStrike et al.)
      // see only "security -i", not the payload (INC-3028).
      // When the payload would overflow the stdin line buffer, fall back to
      // argv. Hex in argv is recoverable by a determined observer but defeats
      // naive plaintext-grep rules, and the alternative — silent credential
      // corruption — is strictly worse. ARG_MAX on darwin is 1MB so argv has
      // effectively no size limit for our purposes.
      const command = `add-generic-password -U -a "${username}" -s "${storageServiceName}" -X "${hexValue}"\n`

      let result
      if (command.length <= SECURITY_STDIN_LINE_LIMIT) {
        result = execaSync('security', ['-i'], {
          input: command,
          stdio: ['pipe', 'pipe', 'pipe'],
          reject: false,
        })
      } else {
        logForDebugging(
          `Keychain payload (${jsonString.length}B JSON) exceeds security -i stdin limit; using argv`,
          { level: 'warn' },
        )
        result = execaSync(
          'security',
          [
            'add-generic-password',
            '-U',
            '-a',
            username,
            '-s',
            storageServiceName,
            '-X',
            hexValue,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], reject: false },
        )
      }

      if (result.exitCode !== 0) {
        const timedOut = 'timedOut' in result && Boolean(result.timedOut)
        if (timedOut) {
          // Keep the new credentials in expired fallback cache on slow write
          // timeout if we had no prior data, matching SEA `I8e(A ? null : e)`.
          keychainCacheState.cache = {
            data: prevData === null ? null : data,
            cachedAt: 0,
          }
        }
        if (
          result.exitCode === SECURITY_ERR_SEC_INTERACTION_NOT_ALLOWED &&
          keychainCacheState.keychainHoldsItem
        ) {
          return { success: false, transient: true, keychainLocked: true }
        }
        return {
          success: false,
          ...(timedOut && { transient: true }),
          exitCode: result.exitCode,
        }
      }

      // Update cache with new data on success and invalidate any in-flight read
      keychainCacheState.keychainHoldsItem = true
      keychainCacheState.cache = { data, cachedAt: Date.now() }
      keychainCacheState.lastReadFailure = null
      keychainCacheState.generation++
      keychainCacheState.readInFlight = null
      return { success: true }
    } catch (_e) {
      return { success: false }
    }
  },
  invalidateCache(opts?: { keepForFailedRead?: boolean }): void {
    if (opts?.keepForFailedRead) {
      keychainCacheState.cache = {
        data: keychainCacheState.cache.data,
        cachedAt: 0,
      }
      keychainCacheState.generation++
      keychainCacheState.readInFlight = null
      return
    }
    clearKeychainCache()
  },
  delete(): boolean {
    // Invalidate cache before delete
    clearKeychainCache()

    try {
      const storageServiceName = getMacOsKeychainStorageServiceName(
        CREDENTIALS_SERVICE_SUFFIX,
      )
      const username = getUsername()
      const result = execaSync(
        'security',
        ['delete-generic-password', '-a', username, '-s', storageServiceName],
        { stdio: ['ignore', 'pipe', 'pipe'], reject: false },
      )
      const ok =
        result.exitCode === 0 ||
        result.exitCode === SECURITY_ERR_SEC_ITEM_NOT_FOUND
      if (ok) {
        keychainCacheState.keychainHoldsItem = false
      }
      return ok
    } catch (_e) {
      return false
    }
  },
} satisfies SecureStorage

/**
 * densable `QTu` — spawn security find-generic-password.
 * Returns parsed data, null (empty / not found / locked), or KEYCHAIN_READ_FAILED (MQ).
 */
async function doReadAsync(): Promise<
  SecureStorageData | null | KeychainReadFailed
> {
  try {
    const storageServiceName = getMacOsKeychainStorageServiceName(
      CREDENTIALS_SERVICE_SUFFIX,
    )
    const username = getUsername()
    const { stdout, code } = await execFileNoThrow(
      'security',
      ['find-generic-password', '-a', username, '-w', '-s', storageServiceName],
      {
        useCwd: false,
        preserveOutputOnError: false,
        timeout: 5000,
      },
    )
    if (code === 0 && stdout) {
      keychainCacheState.keychainHoldsItem = true
      return jsonParse(stdout.trim())
    }
    if (code === SECURITY_ERR_SEC_ITEM_NOT_FOUND) {
      keychainCacheState.keychainHoldsItem = false
    }
    // densable: n===0 || n===44 || n===36 → null; else MQ
    if (
      code === 0 ||
      code === SECURITY_ERR_SEC_ITEM_NOT_FOUND ||
      code === SECURITY_ERR_SEC_INTERACTION_NOT_ALLOWED
    ) {
      return null
    }
    return KEYCHAIN_READ_FAILED
  } catch (_e) {
    // densable MQ: spawn/timeout/unexpected throw is a hard failure — enter
    // cooldown so we do not re-spawn security in a tight loop.
    return KEYCHAIN_READ_FAILED
  }
}

type KeychainStrictResult =
  | { said: 'item'; data: SecureStorageData }
  | { said: 'nothing' }
  | { said: 'unparsable' }
  | { said: 'locked' }
  | { said: 'no such item' }
  | { said: 'empty' }

async function doReadAsyncStrict(): Promise<KeychainStrictResult> {
  try {
    const storageServiceName = getMacOsKeychainStorageServiceName(
      CREDENTIALS_SERVICE_SUFFIX,
    )
    const username = getUsername()
    const { stdout, code } = await execFileNoThrow(
      'security',
      ['find-generic-password', '-a', username, '-w', '-s', storageServiceName],
      {
        useCwd: false,
        preserveOutputOnError: false,
        timeout: 5000,
      },
    )
    if (code === 0) {
      if (!stdout || !stdout.trim()) {
        return { said: 'empty' }
      }
      keychainCacheState.keychainHoldsItem = true
      try {
        return { said: 'item', data: jsonParse(stdout.trim()) }
      } catch {
        return { said: 'unparsable' }
      }
    }
    if (code === SECURITY_ERR_SEC_ITEM_NOT_FOUND) {
      keychainCacheState.keychainHoldsItem = false
      return { said: 'no such item' }
    }
    if (code === SECURITY_ERR_SEC_INTERACTION_NOT_ALLOWED) {
      return { said: 'locked' }
    }
    return { said: 'nothing' }
  } catch {
    return { said: 'nothing' }
  }
}

const keychainLockedHostSlot = new HostSlot<{
  keychainLockedCache: boolean | undefined
}>(() => ({
  keychainLockedCache: undefined,
}))

/**
 * Checks if the macOS keychain is locked.
 * Returns true if on macOS and keychain is locked (exit code 36 from security show-keychain-info).
 * This commonly happens in SSH sessions where the keychain isn't automatically unlocked.
 *
 * Cached for process lifetime — execaSync('security', ...) is a ~27ms sync
 * subprocess spawn, and this is called from render (AssistantTextMessage).
 * During virtual-scroll remounts on sessions with "Not logged in" messages,
 * each remount re-spawned security(1), adding 27ms/message to the commit.
 * Keychain lock state doesn't change during a CLI session.
 */
export function isMacOsKeychainLocked(): boolean {
  const hostState = keychainLockedHostSlot.of(getBootstrapSessionHost())
  if (hostState.keychainLockedCache !== undefined) {
    return hostState.keychainLockedCache
  }
  // Only check on macOS
  if (process.platform !== 'darwin') {
    hostState.keychainLockedCache = false
    return false
  }

  try {
    const result = execaSync('security', ['show-keychain-info'], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    })
    // Exit code 36 indicates the keychain is locked
    hostState.keychainLockedCache = result.exitCode === 36
  } catch {
    // If the command fails for any reason, assume keychain is not locked
    hostState.keychainLockedCache = false
  }
  return hostState.keychainLockedCache
}
