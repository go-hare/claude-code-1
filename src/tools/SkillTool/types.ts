export type { SkillToolProgress as Progress } from 'src/types/tools.js'

export type Input = {
  skill: string
  args?: string
}

export type Output =
  | {
      success: boolean
      commandName: string
      allowedTools?: string[]
      model?: string
      status?: 'inline'
      readOnly?: boolean
    }
  | {
      success: boolean
      commandName: string
      status: 'forked'
      background?: boolean
      agentId: string
      result: string
    }
