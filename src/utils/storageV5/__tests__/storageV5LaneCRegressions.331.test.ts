import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createLocalFsBackend,
  resolveKeyFilesystemPath,
} from '../createLocalFsBackend.js'
import { createMemoryStorageV5Backend } from '../createMemoryBackend.js'

const tempDirs: string[] = []

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Lane C StorageV5 crash recovery, deletion, framed torn-tail, and memory tombstones', () => {
  test('P1-13: digestAppendRecordsLocked truncates uncommitted log/index tail left by a crash so subsequent appends succeed', async () => {
    const root = makeTempRoot('sv5-p1-13-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    const key = {
      namespace: 'log',
      sessionId: 'sess-crash',
      channel: 'telemetry',
    }

    const first = await backend.append(key, [{ data: 'record-0\n' }])
    expect(first.ok).toBe(true)

    const logPath = resolveKeyFilesystemPath(backend.roots, key)!
    const streamsDir = join(root, 'storage-v2', 'streams')
    const streamHash = readdirSync(streamsDir)[0]!
    const indexPath = join(streamsDir, streamHash, 'index.jsonl')

    appendFileSync(logPath, 'partial-uncommitted-bytes')
    appendFileSync(
      indexPath,
      '\n{"op":"append","priorLogEnd":9,"entries":[{"seq":1',
    )
    await backend.close()

    const restarted = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    const second = await restarted.append(key, [
      { data: 'record-after-restart\n' },
    ])
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.value.acks[0]?.seq).toBe(1)
    }

    const third = await restarted.append(key, [{ data: 'record-retry\n' }])
    expect(third.ok).toBe(true)
    if (third.ok) {
      expect(third.value.acks[0]?.seq).toBe(2)
    }

    const readRes = await restarted.readRecords(key, { order: 'forward' })
    expect(readRes.ok).toBe(true)
    if (readRes.ok) {
      expect(
        readRes.value.items.map(i => new TextDecoder().decode(i.data)),
      ).toEqual(['record-0\n', 'record-after-restart\n', 'record-retry\n'])
    }
    await restarted.close()
  })

  test('P1-14: delete(key) removes sidecar stream metadata directory so recreating the stream starts cleanly at seq 0', async () => {
    const root = makeTempRoot('sv5-p1-14-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    const key = {
      namespace: 'log',
      sessionId: 'sess-del',
      channel: 'telemetry',
    }

    const a1 = await backend.append(key, [{ data: 'old-record\n' }])
    expect(a1.ok).toBe(true)

    const streamsDir = join(root, 'storage-v2', 'streams')
    const streamHash = readdirSync(streamsDir)[0]!
    expect(existsSync(join(streamsDir, streamHash, 'index.jsonl'))).toBe(true)

    const del = await backend.delete(key)
    expect(del).toEqual({ ok: true, value: { existed: true } })
    expect(existsSync(join(streamsDir, streamHash))).toBe(false)

    const a2 = await backend.append(key, [{ data: 'recreated-record\n' }])
    expect(a2.ok).toBe(true)
    if (a2.ok) {
      expect(a2.value.acks[0]?.seq).toBe(0)
    }

    const reads = await backend.readRecords(key, { order: 'forward' })
    expect(reads.ok).toBe(true)
    if (reads.ok) {
      expect(
        reads.value.items.map(i => ({
          seq: i.seq,
          text: new TextDecoder().decode(i.data),
        })),
      ).toEqual([{ seq: 0, text: 'recreated-record\n' }])
    }
    await backend.close()
  })

  test('P1-15: framed transcript and sessionLog streams truncate torn non-newline tail before appending new records', async () => {
    const root = makeTempRoot('sv5-p1-15-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })

    const transcriptKey = {
      namespace: 'transcript',
      projectKey: 'proj-a',
      sessionId: '11111111-1111-4111-8111-111111111111',
    }
    await backend.append(transcriptKey, [{ data: '{"seq":1,"ok":true}\n' }])
    const transcriptPath = resolveKeyFilesystemPath(
      backend.roots,
      transcriptKey,
    )!
    appendFileSync(transcriptPath, '{"seq":2,"torn":tr')

    const statBefore = await backend.statStream(transcriptKey)
    expect(statBefore.ok).toBe(true)
    if (statBefore.ok) {
      expect(statBefore.value.tornTailBytes).toBe(18)
    }

    const appAfter = await backend.append(transcriptKey, [
      { data: '{"seq":3,"ok":true}\n' },
    ])
    expect(appAfter.ok).toBe(true)

    const statAfter = await backend.statStream(transcriptKey)
    expect(statAfter.ok).toBe(true)
    if (statAfter.ok) {
      expect(statAfter.value.tornTailBytes).toBe(0)
      expect(statAfter.value.recordCount).toBe(2)
    }

    const recs = await backend.readRecords(transcriptKey, { order: 'forward' })
    expect(recs.ok).toBe(true)
    if (recs.ok) {
      expect(
        recs.value.items.map(r => ({
          seq: r.seq,
          parsed: JSON.parse(new TextDecoder().decode(r.data)) as unknown,
        })),
      ).toEqual([
        { seq: 0, parsed: { seq: 1, ok: true } },
        { seq: 20, parsed: { seq: 3, ok: true } },
      ])
    }

    const sessionLogKey = {
      namespace: 'sessionLog',
      projectKey: 'proj-a',
      year: '2026',
      month: '12',
      day: '01',
      logName: 'daily',
    }
    await backend.append(sessionLogKey, [{ data: 'line-1\n' }])
    const sessionLogPath = resolveKeyFilesystemPath(
      backend.roots,
      sessionLogKey,
    )!
    appendFileSync(sessionLogPath, 'half-written-tail')

    const sessionApp = await backend.append(sessionLogKey, [
      { data: 'line-2\n' },
    ])
    expect(sessionApp.ok).toBe(true)
    const sessionRecs = await backend.readRecords(sessionLogKey, {
      order: 'forward',
    })
    expect(sessionRecs.ok).toBe(true)
    if (sessionRecs.ok) {
      expect(
        sessionRecs.value.items.map(r => new TextDecoder().decode(r.data)),
      ).toEqual(['line-1\n', 'line-2\n'])
    }

    await backend.close()
  })

  test('P2-3: createMemoryStorageV5Backend filters out tombstoned records immediately in readRecords', async () => {
    const mem = createMemoryStorageV5Backend({ configHome: '/mem-p2-3' })
    const streamKey = { namespace: 'state', id: 'tomb-check' }
    const app = await mem.append(streamKey, [
      { data: 'keep-1', recordId: 'r1' },
      { data: 'drop-2', recordId: 'r2' },
      { data: 'keep-3', recordId: 'r3' },
    ])
    expect(app.ok).toBe(true)

    const tomb = await mem.tombstone(streamKey, ['r2'])
    expect(tomb).toEqual({
      ok: true,
      value: { matched: [true], newly: ['r2'] },
    })

    const forward = await mem.readRecords(streamKey, { order: 'forward' })
    expect(forward.ok).toBe(true)
    if (forward.ok) {
      expect(forward.value.items.map(i => i.recordId)).toEqual(['r1', 'r3'])
    }

    const backward = await mem.readRecords(streamKey, { order: 'backward' })
    expect(backward.ok).toBe(true)
    if (backward.ok) {
      expect(backward.value.items.map(i => i.recordId)).toEqual(['r3', 'r1'])
    }
    await mem.close()
  })
})
