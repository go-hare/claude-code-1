export type Output = {
  plan: string | null
  isAgent: boolean
  filePath?: string
  hasTaskTool?: boolean
  planWasEdited?: boolean
  awaitingLeaderApproval?: boolean
  requestId?: string
  mailboxWriteFailed?: boolean
  planSaveNotice?: string
}
