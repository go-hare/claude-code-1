export type Input = {
  file_path: string
  offset?: number
  limit?: number
  pages?: string
  allow_large?: boolean
}

export type Output =
  | {
      type: 'text'
      file: {
        filePath: string
        content: string
        numLines: number
        startLine: number
        totalLines: number
        truncatedByTokenCap?: boolean
      }
    }
  | {
      type: 'image'
      file: {
        base64: string
        type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
        originalSize: number
        dimensions?: {
          originalWidth?: number
          originalHeight?: number
          displayWidth?: number
          displayHeight?: number
        }
      }
    }
  | {
      type: 'notebook'
      file: {
        filePath: string
        cells: unknown[]
      }
    }
  | {
      type: 'pdf'
      file: {
        filePath: string
        base64: string
        originalSize: number
      }
    }
  | {
      type: 'parts'
      file: {
        filePath: string
        originalSize: number
        count: number
        outputDir: string
      }
    }
  | {
      type: 'file_unchanged'
      file: {
        filePath: string
      }
    }
