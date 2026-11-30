export type Input = {
  server: string
  uri: string
}

export type Output = {
  contents: Array<{
    uri: string
    mimeType?: string
    text?: string
    blobSavedTo?: string
  }>
}
