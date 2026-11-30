export type Output = {
  message: string
  attachments?: Array<{
    path: string
    size: number
    isImage: boolean
    file_uuid?: string
  }>
  sentAt?: string
}
