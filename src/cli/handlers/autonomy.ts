import {
  cancelAutonomyFlowText,
  getAutonomyCommandText,
  getAutonomyDeepSectionText,
  getAutonomyFlowsText,
  getAutonomyFlowText,
  getAutonomyRunsText,
  getAutonomyStatusText,
  parseAutonomyLimit,
  resumeAutonomyFlowText,
} from '../../utils/autonomyText.js'

export {
  cancelAutonomyFlowText,
  getAutonomyCommandText,
  getAutonomyDeepSectionText,
  getAutonomyFlowsText,
  getAutonomyFlowText,
  getAutonomyRunsText,
  getAutonomyStatusText,
  parseAutonomyLimit,
  resumeAutonomyFlowText,
}

export async function autonomyStatusHandler(options?: {
  deep?: boolean
}): Promise<void> {
  process.stdout.write(`${await getAutonomyStatusText(options)}\n`)
}

export async function autonomyRunsHandler(
  limit?: string | number,
): Promise<void> {
  process.stdout.write(`${await getAutonomyRunsText(limit)}\n`)
}

export async function autonomyFlowsHandler(
  limit?: string | number,
): Promise<void> {
  process.stdout.write(`${await getAutonomyFlowsText(limit)}\n`)
}

export async function autonomyFlowHandler(flowId: string): Promise<void> {
  process.stdout.write(`${await getAutonomyFlowText(flowId)}\n`)
}

export async function autonomyFlowCancelHandler(flowId: string): Promise<void> {
  process.stdout.write(`${await cancelAutonomyFlowText(flowId)}\n`)
}

export async function autonomyFlowResumeHandler(flowId: string): Promise<void> {
  process.stdout.write(`${await resumeAutonomyFlowText(flowId)}\n`)
}
