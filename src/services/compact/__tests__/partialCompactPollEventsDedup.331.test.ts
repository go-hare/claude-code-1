/**
 * Regression tests for M5: partial compact `poll_events` remint deduplicates
 * `queued_command` attachments across multiple `poll_events` entries and
 * removes merged standalone `queued_command` entries.
 */
import { describe, expect, test } from 'bun:test'
import { remintKeptPollEventsAttachments } from 'src/services/compact/compact.js'
import type { AttachmentMessage, Message } from 'src/types/message.js'
import { createAttachmentMessage } from 'src/utils/attachments.js'

function makePollEventsMsg(
  envelopes: string[],
  kinds: string[],
  timestamp: string,
): AttachmentMessage {
  return {
    ...createAttachmentMessage({
      type: 'poll_events',
      envelopes,
      kinds,
      provenance: kinds.map(() => null),
      timestamp,
    } as never),
    timestamp,
  }
}

function makeQueuedCommandMsg(
  prompt: string,
  timestamp: string,
): AttachmentMessage {
  return {
    ...createAttachmentMessage({
      type: 'queued_command',
      prompt,
      source_uuid: undefined,
    } as never),
    timestamp,
  }
}

describe('M5: remintKeptPollEventsAttachments deduplicates queued_command across poll_events', () => {
  test('multiple poll_events do not duplicate queued_command and remove consumed standalone queued_command', () => {
    const messagesToKeep: Message[] = [
      makePollEventsMsg(
        ['<event nonce="old1" at="2026-01-01T00:00:01.000Z">tick1</event>'],
        ['idle'],
        '2026-01-01T00:00:01.000Z',
      ),
      makeQueuedCommandMsg('queued-first', '2026-01-01T00:00:02.000Z'),
      makePollEventsMsg(
        ['<event nonce="old2" at="2026-01-01T00:00:03.000Z">tick2</event>'],
        ['idle'],
        '2026-01-01T00:00:03.000Z',
      ),
      makeQueuedCommandMsg('queued-second', '2026-01-01T00:00:04.000Z'),
    ]

    remintKeptPollEventsAttachments(messagesToKeep, envs =>
      envs.map((e, idx) => e.replace(/nonce="old\d+"/, `nonce="new${idx}"`)),
    )

    // Consumed standalone queued_command entries must be removed
    expect(messagesToKeep).toHaveLength(2)
    expect(
      messagesToKeep.some(
        m => m.type === 'attachment' && m.attachment?.type === 'queued_command',
      ),
    ).toBe(false)

    const poll1 = (messagesToKeep[0] as AttachmentMessage)
      .attachment as unknown as {
      envelopes: string[]
      kinds: string[]
    }
    const poll2 = (messagesToKeep[1] as AttachmentMessage)
      .attachment as unknown as {
      envelopes: string[]
      kinds: string[]
    }

    // queued-first belongs ONLY to poll1; queued-second belongs ONLY to poll2
    expect(poll1.envelopes).toEqual([
      '<event nonce="new0" at="2026-01-01T00:00:01.000Z">tick1</event>',
      'queued-first',
    ])
    expect(poll2.envelopes).toEqual([
      '<event nonce="new0" at="2026-01-01T00:00:03.000Z">tick2</event>',
      'queued-second',
    ])
  })

  test('queued_command preceding all poll_events is folded into the first poll_events only', () => {
    const messagesToKeep: Message[] = [
      makeQueuedCommandMsg('early-queued', '2026-01-01T00:00:00.500Z'),
      makePollEventsMsg(
        ['<event nonce="old1" at="2026-01-01T00:00:01.000Z">tick1</event>'],
        ['idle'],
        '2026-01-01T00:00:01.000Z',
      ),
      makePollEventsMsg(
        ['<event nonce="old2" at="2026-01-01T00:00:02.000Z">tick2</event>'],
        ['idle'],
        '2026-01-01T00:00:02.000Z',
      ),
    ]

    remintKeptPollEventsAttachments(messagesToKeep, envs => envs)

    expect(messagesToKeep).toHaveLength(2)
    const poll1 = (messagesToKeep[0] as AttachmentMessage)
      .attachment as unknown as {
      envelopes: string[]
    }
    const poll2 = (messagesToKeep[1] as AttachmentMessage)
      .attachment as unknown as {
      envelopes: string[]
    }
    expect(poll1.envelopes).toEqual([
      'early-queued',
      '<event nonce="old1" at="2026-01-01T00:00:01.000Z">tick1</event>',
    ])
    expect(poll2.envelopes).toEqual([
      '<event nonce="old2" at="2026-01-01T00:00:02.000Z">tick2</event>',
    ])
  })

  test('leaves queued_command untouched when there are no poll_events attachments', () => {
    const messagesToKeep: Message[] = [
      makeQueuedCommandMsg('standalone', '2026-01-01T00:00:01.000Z'),
    ]

    remintKeptPollEventsAttachments(messagesToKeep, envs => envs)

    expect(messagesToKeep).toHaveLength(1)
    expect((messagesToKeep[0] as AttachmentMessage).attachment?.type).toBe(
      'queued_command',
    )
  })
})
