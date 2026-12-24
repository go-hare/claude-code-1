import { chmodSync, closeSync, fsyncSync, openSync, writeSync } from 'fs'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { getErrnoCode } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import {
  SECURE_STORAGE_READ_FAILED,
  type ReadAsyncStrictOptions,
  type SecureStorage,
  type SecureStorageData,
  type SecureStorageReadFailed,
} from './types.js'

/**
 * Write `payload` directly in place to `targetPath` (used when `renameSync` or
 * `unlinkSync` fails with `EBUSY`/`EXDEV` on a bind-mounted `.credentials.json`
 * inside a container).
 */
function writeCredentialsInPlace(targetPath: string, payload: string): void {
  const fd = openSync(targetPath, 'w', 0o600)
  try {
    writeSync(fd, payload, 0, 'utf8')
    try {
      fsyncSync(fd)
    } catch (syncErr: unknown) {
      if (getErrnoCode(syncErr) !== 'EBADF') {
        throw syncErr
      }
    }
  } finally {
    closeSync(fd)
  }
  try {
    chmodSync(targetPath, 0o600)
  } catch {
    // Ignore chmod failures on bind-mounted filesystems where host owns inode
  }
}

/**
 * Official 2.1.348 (#499): delete `.credentials.json`, falling back to
 * truncating/clearing it in place (`{}`) when `unlinkSync` fails with `EBUSY`
 * or `EXDEV` (e.g. a container that bind-mounts the host's `.credentials.json`),
 * so signing out in the container also signs out the host and erases its saved
 * plugin secrets.
 */
export function wipePlainTextCredentialsFile(
  storagePath: string,
  deps?: {
    unlinkSync?: (path: string) => void
    writeInPlace?: (path: string, payload: string) => void
  },
): boolean {
  const unlink = deps?.unlinkSync ?? (p => getFsImplementation().unlinkSync(p))
  const writeInPlace = deps?.writeInPlace ?? writeCredentialsInPlace
  try {
    unlink(storagePath)
    return true
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code === 'ENOENT') {
      return true
    }
    if (code === 'EBUSY' || code === 'EXDEV' || code === 'EPERM') {
      try {
        writeInPlace(storagePath, '{}')
        return true
      } catch {
        return false
      }
    }
    return false
  }
}

function getStoragePath(): { storageDir: string; storagePath: string } {
  const storageDir = getClaudeConfigHomeDir()
  const storageFileName = '.credentials.json'
  return { storageDir, storagePath: join(storageDir, storageFileName) }
}

export const plainTextStorage = {
  name: 'plaintext',
  read(): SecureStorageData | null {
    // sync IO: called from sync context (SecureStorage interface)
    const { storagePath } = getStoragePath()
    try {
      const data = getFsImplementation().readFileSync(storagePath, {
        encoding: 'utf8',
      })
      return jsonParse(data)
    } catch {
      return null
    }
  },
  async readAsync(): Promise<SecureStorageData | null> {
    const { storagePath } = getStoragePath()
    try {
      const data = await getFsImplementation().readFile(storagePath, {
        encoding: 'utf8',
      })
      return jsonParse(data)
    } catch {
      return null
    }
  },
  async readAsyncStrict(
    _key?: unknown,
    options?: ReadAsyncStrictOptions,
  ): Promise<SecureStorageData | null | SecureStorageReadFailed> {
    const { storagePath } = getStoragePath()
    try {
      const data = await getFsImplementation().readFile(storagePath, {
        encoding: 'utf8',
      })
      return jsonParse(data)
    } catch (e: unknown) {
      if (getErrnoCode(e) === 'ENOENT') {
        return null
      }
      return options?.unreadableFileAs === 'failure'
        ? SECURE_STORAGE_READ_FAILED
        : null
    }
  },
  update(data: SecureStorageData): { success: boolean; warning?: string } {
    // sync IO: called from sync context (SecureStorage interface)
    const { storageDir, storagePath } = getStoragePath()
    const fs = getFsImplementation()
    const tempPath = `${storagePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`
    try {
      try {
        fs.mkdirSync(storageDir)
      } catch (e: unknown) {
        const code = getErrnoCode(e)
        if (code !== 'EEXIST') {
          throw e
        }
      }

      // Atomic write (#1655): write to temp file, fsync (forgiving EBADF on NFS),
      // then rename over storagePath so ENOSPC/EDQUOT never truncates .credentials.json.
      const payload = jsonStringify(data)
      const fd = openSync(tempPath, 'w', 0o600)
      try {
        writeSync(fd, payload, 0, 'utf8')
        try {
          fsyncSync(fd)
        } catch (syncErr: unknown) {
          if (getErrnoCode(syncErr) !== 'EBADF') {
            throw syncErr
          }
        }
      } finally {
        closeSync(fd)
      }
      chmodSync(tempPath, 0o600)
      try {
        fs.renameSync(tempPath, storagePath)
        chmodSync(storagePath, 0o600)
      } catch (renameErr: unknown) {
        const renameCode = getErrnoCode(renameErr)
        if (renameCode === 'EBUSY' || renameCode === 'EXDEV') {
          writeCredentialsInPlace(storagePath, payload)
          try {
            fs.unlinkSync(tempPath)
          } catch {
            // Ignore temp cleanup failure
          }
        } else {
          throw renameErr
        }
      }
      return {
        success: true,
        warning: 'Warning: Storing credentials in plaintext.',
      }
    } catch {
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // Ignore cleanup failure on temp file
      }
      return { success: false }
    }
  },
  delete(): boolean {
    // sync IO: called from sync context (SecureStorage interface)
    const { storagePath } = getStoragePath()
    return wipePlainTextCredentialsFile(storagePath)
  },
} satisfies SecureStorage
