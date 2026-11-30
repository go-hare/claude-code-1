type StructuredSendMessage =
  | {
      type: 'shutdown_request'
      reason?: string
    }
  | {
      type: 'shutdown_response'
      request_id: string
      approve: boolean
      reason?: string
    }
  | {
      type: 'plan_approval_response'
      request_id: string
      approve: boolean
      feedback?: string
    }

export type Input = {
  to: string
  summary?: string
  message: string | StructuredSendMessage
  notify_when_idle?: boolean
}

type MessageRouting = {
  sender: string
  senderColor?: string
  target: string
  targetColor?: string
  summary?: string
  content?: string
}

type MessageOutput = {
  success: boolean
  message: string
  routing?: MessageRouting
  /** densable aqy — present only when mailbox write succeeded. */
  msg_id?: string
  /** densable errorClass — e.g. mailbox_write_failed / not_reachable. */
  errorClass?: string
  /**
   * densable agent-stopped resume: when the lifecycle was not awaited to a
   * finalText (async bg resume), expose the agent id for follow-up if the
   * task is unowned / owned by main.
   */
  resumedAgentId?: string
}

type RequestOutput = {
  success: boolean
  message: string
  request_id: string
  target: string
  degradedClass?: string
  errorClass?: string
}

type ResponseOutput = {
  success: boolean
  message: string
  request_id?: string
  /** densable: shutdown-approval continues exit even if mailbox write failed. */
  degradedClass?: string
  errorClass?: string
}

export type SendMessageToolOutput =
  | MessageOutput
  | RequestOutput
  | ResponseOutput
