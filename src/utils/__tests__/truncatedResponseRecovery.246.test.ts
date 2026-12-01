/**
 * densable 2.1.246 #55 — official GJn midstream continue gate.
 *
 * Official GJn @214370857:
 *   assistant && isApiErrorMessage && truncatedAfterOutput
 *   && isNonInteractiveSession && kl(querySource)==="main"
 *   && we("tengu_truncated_response_recovery", true)
 *
 * Call site lQn @214417526 after max_output_tokens / before
 * malformed_tool_use. Shares WJn=3 with max_output_tokens_recovery.
 *
 * Producer @217050118: truncatedAfterOutput: yl&&!Xr ? true : void 0
 *
 * 09-16 promoted to HAVE.
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import {
  isCompanionOrToolUserMessage,
  isUserMessageWithPairedToolResultsOnly,
} from '../messages.js'

const srcRoot = join(import.meta.dir, '../..')

function readModuleTree(entryPath: string, subDir: string): string {
  return [
    readFileSync(entryPath, 'utf8'),
    ...readdirSync(subDir)
      .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
      .sort()
      .map(f => readFileSync(join(subDir, f), 'utf8')),
  ].join('\n')
}

const queryMain = readFileSync(join(srcRoot, 'query.ts'), 'utf8')
const query = readModuleTree(join(srcRoot, 'query.ts'), join(srcRoot, 'query'))
const queryHelpers = readFileSync(
  join(srcRoot, 'query/queryHelpers.ts'),
  'utf8',
)
const transitions = readFileSync(join(srcRoot, 'query/transitions.ts'), 'utf8')
const messages = readModuleTree(
  join(srcRoot, 'utils/messages.ts'),
  join(srcRoot, 'utils/messages'),
)
const claude = readModuleTree(
  join(srcRoot, 'services/api/claude.ts'),
  join(srcRoot, 'services/api/claude'),
)

describe('#55 GJn truncated recovery (2.1.246)', () => {
  test('GJn host + producer field are landed 1:1', () => {
    expect(queryHelpers).toContain('function isTruncatedAfterOutputRecovery(')
    expect(queryHelpers).toContain('tengu_truncated_response_recovery')
    expect(query).toContain('truncated_response_recovery')
    expect(queryHelpers).toContain('cut off mid-stream')
    expect(queryHelpers).toContain(
      'Write the complete response again from the start',
    )
    expect(queryHelpers).toContain("family === 'subagent'")
    expect(queryHelpers).toContain('MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3')
    expect(transitions).toContain('truncated_response_recovery')
    expect(messages).toContain('truncatedAfterOutput')
    expect(claude).toContain('truncatedAfterOutput')
    expect(claude).toContain('hasOutput && !hasToolUse ? true : undefined')
    // Official dt({isMeta:!0,turnCompanion:!0}) on GJn and qJn recoveries.
    expect(messages).toContain('turnCompanion?: true')
    expect(messages).toContain('uMsg.turnCompanion === true ? true : undefined')
    const gjnStart = queryMain.indexOf('truncatedRecoveryCopy(')
    const gjnEnd = queryMain.indexOf("reason: 'truncated_response_recovery'")
    expect(gjnStart).toBeGreaterThan(-1)
    expect(gjnEnd).toBeGreaterThan(gjnStart)
    const gjn = queryMain.slice(gjnStart, gjnEnd)
    expect(gjn).toContain('turnCompanion: true')
    expect(queryHelpers).toContain('Output token limit hit')
    const qjnStart = queryMain.indexOf('selectMaxOutputTokensRecoveryPrompt(')
    const qjnEnd = queryMain.indexOf("reason: 'max_output_tokens_recovery'")
    expect(qjnStart).toBeGreaterThan(-1)
    expect(qjnEnd).toBeGreaterThan(qjnStart)
    const qjn = queryMain.slice(qjnStart, qjnEnd)
    expect(qjn).toContain('turnCompanion: true')
    // densable fl — spinner recovering bag on max_output_tokens_recovery continue
    expect(query).toContain('announceOutputLimitRecovery')
    expect(queryHelpers).toContain('setOutputLimitRecovery')
    // densable ap(): stream withhold + exhausted yield h.
    expect(query).toContain('truncatedAfterOutput:')
    expect(query).toContain('isTruncatedAfterOutputRecovery(')
    const truncIdx = queryMain.indexOf("reason: 'truncated_response_recovery'")
    expect(truncIdx).toBeGreaterThan(-1)
    const rawStopIdx = queryMain.indexOf('const rawStopReason', truncIdx)
    expect(rawStopIdx).toBeGreaterThan(truncIdx)
    const exhaustedSlice = queryMain.slice(truncIdx, rawStopIdx)
    expect(exhaustedSlice).toContain('yield lastMessage')
    expect(query).not.toContain('No yield here, unlike the max_output_tokens')
  })

  test('ae / replacesSpan / Ze pairing are official #55', () => {
    expect(messages).toContain('export function isCompanionOrToolUserMessage(')
    expect(messages).toContain(
      'export function isUserMessageWithPairedToolResultsOnly(',
    )
    expect(messages).toContain('replacesSpan?: true')
    expect(messages).toContain('sourceToolUseID?: string')
    expect(messages).toContain('s.replacesSpan === true')
    expect(messages).toContain('message.turnCompanion === true')
  })

  test('isCompanionOrToolUserMessage official or-chain; isUserMessageWithPairedToolResultsOnly pairs then replacesSpan stops', () => {
    expect(isCompanionOrToolUserMessage({})).toBe(false)
    expect(isCompanionOrToolUserMessage({ turnCompanion: true })).toBe(true)
    expect(isCompanionOrToolUserMessage({ toolUseResult: 1 })).toBe(true)
    const assistant = {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1' }] },
    }
    const user = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
    }
    expect(isUserMessageWithPairedToolResultsOnly([assistant, user], 1)).toBe(
      true,
    )
    const span = {
      type: 'user',
      replacesSpan: true,
      message: { content: [] },
    }
    expect(
      isUserMessageWithPairedToolResultsOnly([assistant, span, user], 2),
    ).toBe(false)
  })
})
