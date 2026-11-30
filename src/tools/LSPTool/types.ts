type LspOperation =
  | 'goToDefinition'
  | 'findReferences'
  | 'hover'
  | 'documentSymbol'
  | 'workspaceSymbol'
  | 'goToImplementation'
  | 'prepareCallHierarchy'
  | 'incomingCalls'
  | 'outgoingCalls'

export type Input = {
  operation: LspOperation
  filePath: string
  line: number
  character: number
}

export type Output = {
  operation: LspOperation
  result: string
  filePath: string
  resultCount?: number
  fileCount?: number
}
