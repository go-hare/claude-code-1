import { getSessionId } from '../bootstrap/state.js'
import type { SessionId } from '../types/ids.js'
import { isEnvTruthy } from '../utils/envUtils.js'

import {
  isFastModeDisabled,
  isEmitToolUseSummariesEnabled,
} from '../utils/residualFinalEnvGates.js'
// -- config

// Immutable values snapshotted once at query() entry. Separating these from
// the per-iteration State struct and the mutable ToolUseContext makes future
// step() extraction tractable — a pure reducer can take (state, event, config)
// where config is plain data.
//
// Intentionally excludes feature() gates — those are tree-shaking boundaries
// and must stay inline at the guarded blocks for dead-code elimination.
export type QueryConfig = {
  sessionId: SessionId

  // Runtime gates (env/statsig). NOT feature() gates — see above.
  gates: {
    // Statsig — CACHED_MAY_BE_STALE already admits staleness, so snapshotting
    // once per query() call stays within the existing contract.
    streamingToolExecution: boolean
    emitToolUseSummaries: boolean
    isAnt: boolean
    fastModeEnabled: boolean
  }
}

export function buildQueryConfig(): QueryConfig {
  return {
    sessionId: getSessionId(),
    gates: {
      // Official 2.1.328 (`chunk@305854618.js`): dead `tengu_streaming_tool_execution2`
      // gate removed — StreamingToolExecutor is always enabled.
      streamingToolExecution: true,
      emitToolUseSummaries: (() => {
        return isEmitToolUseSummariesEnabled()
      })(),
      isAnt: process.env.USER_TYPE === 'ant',
      // Official DISABLE_FAST_MODE densable. Lazy require keeps residualFinal
      // out of the heavy fastMode graph (axios/settings/auth) for test shards.
      fastModeEnabled: (() => {
        return !isFastModeDisabled()
      })(),
    },
  }
}
