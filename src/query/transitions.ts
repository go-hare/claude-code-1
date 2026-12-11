export type Terminal =
  | { reason: 'completed' }
  | { reason: 'blocking_limit' }
  | { reason: 'image_error' }
  | { reason: 'model_error'; error?: unknown }
  /** densable 2.1.234 — isApiErrorMessage terminal (LMv/pXp). */
  | {
      reason: 'api_error'
      errorKind?: string | null
      isTransient?: boolean
      error?: unknown
    }
  | { reason: 'aborted_streaming' }
  | { reason: 'aborted_tools' }
  | { reason: 'prompt_too_long' }
  | { reason: 'stop_hook_prevented' }
  | { reason: 'hook_stopped' }
  | { reason: 'max_turns'; turnCount: number }
  /** densable terminal reasons referenced by LMv (may be returned by other paths). */
  | { reason: 'malformed_tool_use_exhausted' }
  | { reason: 'tool_deferred' }
  | { reason: 'background_requested' }
  | { reason: 'rapid_refill_breaker' }

export type Continue =
  | { reason: 'collapse_drain_retry'; committed: number }
  | { reason: 'ptl_mcp_shed_retry' }
  | { reason: 'reactive_compact_retry' }
  | { reason: 'max_output_tokens_escalate' }
  | { reason: 'max_output_tokens_recovery'; attempt: number }
  | { reason: 'truncated_response_recovery'; attempt: number }
  | { reason: 'stop_hook_blocking' }
  | { reason: 'token_budget_continuation' }
  | { reason: 'thinking_only_retry' }
  | { reason: 'malformed_tool_use_retry' }
  | { reason: 'next_turn' }
