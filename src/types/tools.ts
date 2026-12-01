// Centralized tool progress types and workflow progress re-exports (breaks tool↔UI import cycles).

export type ShellProgress = {
  type: 'bash_progress' | 'powershell_progress'
  output: string
  fullOutput: string
  elapsedTimeSeconds: number
  totalLines: number
  totalBytes?: number
  taskId?: string
  timeoutMs?: number
  [key: string]: unknown
}

export type BashProgress = ShellProgress & {
  type: 'bash_progress'
}

export type PowerShellProgress = ShellProgress & {
  type: 'powershell_progress'
}

export type MCPProgress = {
  type?: 'mcp_progress'
  status?: string
  serverName?: string
  toolName?: string
  elapsedTimeMs?: number
  progress?: number
  total?: number
  progressMessage?: string
  [key: string]: unknown
}

export type REPLToolProgress = {
  type?: string
  [key: string]: unknown
}

export type TaskOutputProgress = {
  type?: string
  [key: string]: unknown
}

export type ToolProgressData = unknown

// The three shims below remain `any` because unowned call sites perform
// incompatible covariant writes (Message / SearchProgress) and reads
// (AssistantMessage / required resultCount) across tool/UI boundaries.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AgentToolProgress = any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SkillToolProgress = any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WebSearchProgress = any

export type {
  SdkWorkflowAgentProgress,
  SdkWorkflowLogProgress,
  SdkWorkflowPhaseProgress,
  SdkWorkflowProgress,
} from './workflowProgress.js'
