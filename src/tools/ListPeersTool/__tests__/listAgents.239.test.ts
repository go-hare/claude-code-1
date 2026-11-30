/**
 * densable 2.1.239 #51 — ListAgents prompt names teammates + one-way cloud
 * + RC account rows. Listing OHm/Z1w is in listAgents.teammates.239.test.ts.
 */
import { describe, expect, test } from 'bun:test'
import { ListAgentsTool } from '../ListPeersTool.js'
import { getListAgentsPrompt } from '../prompt.js'

describe('densable 2.1.239 #51 (+ 2.1.328 #440/#589) ListAgents prompt', () => {
  test('gjv teammates / cloud reply guidance / account sessions', async () => {
    const p = getListAgentsPrompt()
    expect(p).toContain('the teammates on your team')
    // 2.1.328 (#440/#589) replaced the 2.1.239 one-way cloud text with
    // Remote-Control conditional reply & browser-safety guidance.
    expect(p).toContain(
      'a cloud session receives your message, but can message a computer back only while Remote Control is connected there',
    )
    expect(p).toContain(
      'reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that',
    )
    expect(p).toContain("your account's other sessions")
    expect(p).toContain('each row labeled by kind')
    expect(await ListAgentsTool.prompt()).toBe(p)
  })
})
