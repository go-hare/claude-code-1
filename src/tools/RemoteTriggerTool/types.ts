export type Input = {
  action:
    | 'list'
    | 'get'
    | 'create'
    | 'update'
    | 'run'
    | 'create_webhook_trigger'
    | 'list_runs'
    | 'get_run_log'
  trigger_id?: string
  session_id?: string
  cursor?: string
  body?: Record<string, unknown>
}

export type Output = {
  status: number
  json: string
  summary?: string
  audit_id?: string
}
