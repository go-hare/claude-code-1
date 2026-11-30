export type PowerShellToolInput = {
  command: string
  timeout?: number
  description?: string
  run_in_background?: boolean
  dangerouslyDisableSandbox?: boolean
}

export type Out = {
  stdout: string
  stderr: string
  interrupted: boolean
  returnCodeInterpretation?: string
  isImage?: boolean
  persistedOutputPath?: string
  persistedOutputSize?: number
  backgroundTaskId?: string
  backgroundedByUser?: boolean
  assistantAutoBackgrounded?: boolean
  backgroundedToDeliverMessage?: boolean
  backgroundedByTurnAbort?: boolean
  timedOutAfterMs?: number
  backgroundCwdHint?: string
  backgroundEndsWithFinalResponse?: true
}
