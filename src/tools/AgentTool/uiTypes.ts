import type { z } from 'zod/v4'
import type { AgentToolProgress, ShellProgress } from 'src/types/tools.js'
import type { agentToolResultSchema } from './agentToolUtils.js'

export type RemoteLaunchedOutput = {
  status: 'remote_launched'
  taskId: string
  sessionUrl: string
  description: string
  prompt: string
  outputFile: string
}

type SyncAgentOutput = z.input<ReturnType<typeof agentToolResultSchema>> & {
  status: 'completed'
  prompt: string
  worktreePath?: string
  worktreeBranch?: string
  canContinueAgent?: boolean
}

type AsyncAgentOutput = {
  status: 'async_launched'
  isAsync?: true
  agentId: string
  description: string
  resolvedModel?: string
  modelsUsed?: string[]
  prompt: string
  agentType?: string
  outputFile: string
  canReadOutputFile?: boolean
  canContinueAgent?: boolean
  sharesCwd?: boolean
}

export type AgentToolOutput =
  | SyncAgentOutput
  | AsyncAgentOutput
  | RemoteLaunchedOutput

// AgentTool forwards both its own progress events and shell progress
// events from the sub-agent so the SDK receives tool_progress updates during bash/powershell runs.
export type Progress = AgentToolProgress | ShellProgress
