import type { UUID } from 'crypto'

export type BackupFileName = string | null

export type FileHistoryBackup = {
  backupFileName: BackupFileName
  version: number
  backupTime: Date
  /**
   * densable realParentDir — realpath of parent dir at backup create time.
   * Q3g/Z3g refuse restore when parent has moved since the checkpoint.
   */
  realParentDir?: string
}

export type FileHistorySnapshot = {
  messageId: UUID // The associated message ID for this snapshot
  trackedFileBackups: Record<string, FileHistoryBackup> // Map of file paths to backup versions
  timestamp: Date
}

export type ContentReplacementRecord = {
  kind: 'tool-result'
  toolUseId: string
  replacement: string
}
