import type { z } from 'zod/v4'
import type { gitDiffSchema, hunkSchema } from '../FileEditTool/types.js'

export type Output = {
  type: 'create' | 'update'
  filePath: string
  content: string
  structuredPatch: Array<z.infer<ReturnType<typeof hunkSchema>>>
  originalFile: string | null
  gitDiff?: z.infer<ReturnType<typeof gitDiffSchema>>
  userModified?: boolean
  memdirStamped?: boolean
}
