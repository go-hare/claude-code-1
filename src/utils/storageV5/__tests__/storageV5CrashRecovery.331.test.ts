import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createLocalFsBackend } from '../createLocalFsBackend.js'
import { createMemoryStorageV5Backend } from '../createMemoryBackend.js'
import {
  computeRecordDigest,
  type DigestHost,
  digestWithStreamLock,
  formatDigestAppendOpLine,
  formatDigestIndexHeaderLine,
  loadDigestIndex,
  resolveDigestStreamLayout,
  syncDigestStream,
} from '../digestLog.js'
import { leasesDir } from '../storageLease.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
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

describe('StorageV5 C3 + M-ST1 + Medium Hardening', () => {
  test('C3: syncDigestStream consumes leftover apply.marker so reads are never permanently bricked', async () => {
    const root = makeTempDir('sv5-c3-marker-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    try {
      const key = { namespace: 'state', id: 'c3-marker-stream' }
      const app = await backend.append(key, [
        { data: 'alpha' },
        { data: 'beta' },
        { data: 'gamma' },
      ])
      expect(app.ok).toBe(true)

      const streamsRoot = join(root, 'storage-v2', 'streams')
      const hashedDir = readdirSync(streamsRoot)[0]!
      const markerPath = join(streamsRoot, hashedDir, 'apply.marker')

      // 1. Stale JSON marker left behind after a crash
      writeFileSync(
        markerPath,
        JSON.stringify({ purgeId: 'stale-completed-purge' }),
      )
      expect(existsSync(markerPath)).toBe(true)

      const read1 = await backend.readRecords(key)
      expect(read1.ok).toBe(true)
      if (read1.ok) {
        expect(
          read1.value.items.map(item => new TextDecoder().decode(item.data)),
        ).toEqual(['alpha', 'beta', 'gamma'])
      }
      // Marker MUST be consumed after successful reconciliation
      expect(existsSync(markerPath)).toBe(false)

      // 2. Truncated/corrupt marker left behind after power loss
      writeFileSync(markerPath, '{truncated')
      expect(existsSync(markerPath)).toBe(true)

      const read2 = await backend.readRecords(key)
      expect(read2.ok).toBe(true)
      expect(existsSync(markerPath)).toBe(false)
    } finally {
      await backend.close()
    }
  })

  test('C3: recovers half-published compaction where layout.log was renamed but layout.index was not', async () => {
    const root = makeTempDir('sv5-c3-half-rename-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    try {
      const key = { namespace: 'state', id: 'c3-half-rename' }
      const app = await backend.append(key, [
        { data: 'first-record' },
        { data: 'deleted-middle-record' },
        { data: 'third-record' },
      ])
      expect(app.ok).toBe(true)
      if (!app.ok) throw new Error('append failed')
      const [ack0, ack1, ack2] = app.value.acks
      const tomb = await backend.tombstone(key, [ack1!.recordId])
      expect(tomb.ok).toBe(true)

      // Locate actual log + stream directory
      const logPath = join(root, 'state', 'c3-half-rename.json')
      const host: DigestHost = {
        closed: false,
        roots: backend.roots,
        lockUnconditionalPublishes: false,
        indexCache: new Map(),
        scanFilesCache: new Map(),
        scanCountCache: new Map(),
        screenedSessionLogs: new Map(),
      }
      const layout = resolveDigestStreamLayout(host, key, logPath)!
      expect(layout).toBeDefined()

      // Simulate crash right after rename(logTemporary, layout.log) and BEFORE
      // rename(indexTemporary, layout.index):
      // - layout.log now has the compacted bytes (first-record + third-record) with a new inode
      // - layout.index still has the OLD pre-compaction index (old inode, old offsets)
      // - indexTemporary exists with the NEW header matching layout.log's inode
      // - apply.marker points to purgeId
      const purgeId = 'half-crash-001'
      const logTmp = `${layout.log}.purge.${purgeId}.tmp`
      const indexTmp = `${layout.index}.purge.${purgeId}.tmp`
      const bytes0 = new TextEncoder().encode('first-record')
      const bytes2 = new TextEncoder().encode('third-record')
      writeFileSync(logTmp, Buffer.concat([bytes0, bytes2]))
      renameSync(logTmp, layout.log)

      const newLogStat = statSync(layout.log, { bigint: true })
      const newIdent = { device: newLogStat.dev, inode: newLogStat.ino }
      const header = formatDigestIndexHeaderLine(1, newIdent, ack2!.seq, {
        applyGeneration: 0,
        indexBytes: 0,
        logSize: bytes0.byteLength + bytes2.byteLength,
      })
      const entry0 = {
        seq: ack0!.seq,
        recordId: ack0!.recordId,
        offset: 0,
        length: bytes0.byteLength,
        digest: computeRecordDigest(bytes0),
        tombstoned: false,
      }
      const entry2 = {
        seq: ack2!.seq,
        recordId: ack2!.recordId,
        offset: bytes0.byteLength,
        length: bytes2.byteLength,
        digest: computeRecordDigest(bytes2),
        tombstoned: false,
      }
      const body =
        formatDigestAppendOpLine(0, [entry0]) +
        formatDigestAppendOpLine(bytes0.byteLength, [entry2])
      writeFileSync(indexTmp, header + body)
      writeFileSync(layout.marker, JSON.stringify({ purgeId }))

      // Next read must promote indexTemporary -> layout.index and consume apply.marker
      const recovered = await backend.readRecords(key)
      expect(recovered.ok).toBe(true)
      if (recovered.ok) {
        expect(
          recovered.value.items.map(item =>
            new TextDecoder().decode(item.data),
          ),
        ).toEqual(['first-record', 'third-record'])
      }
      expect(existsSync(layout.marker)).toBe(false)
      expect(existsSync(indexTmp)).toBe(false)

      // Subsequent appends & reads work cleanly on the recovered stream
      const followUp = await backend.append(key, [{ data: 'fourth-record' }])
      expect(followUp.ok).toBe(true)
      const afterAppend = await backend.readRecords(key)
      expect(afterAppend.ok).toBe(true)
      if (afterAppend.ok) {
        expect(
          afterAppend.value.items.map(item =>
            new TextDecoder().decode(item.data),
          ),
        ).toEqual(['first-record', 'third-record', 'fourth-record'])
      }
    } finally {
      await backend.close()
    }
  })

  test('C3: cleans up orphaned pre-rename temp files when crash occurred before rename(logTemporary, layout.log)', async () => {
    const root = makeTempDir('sv5-c3-pre-rename-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    try {
      const key = { namespace: 'state', id: 'c3-pre-rename' }
      const app = await backend.append(key, [{ data: 'one' }, { data: 'two' }])
      expect(app.ok).toBe(true)

      const logPath = join(root, 'state', 'c3-pre-rename.json')
      const host: DigestHost = {
        closed: false,
        roots: backend.roots,
        lockUnconditionalPublishes: false,
        indexCache: new Map(),
        scanFilesCache: new Map(),
        scanCountCache: new Map(),
        screenedSessionLogs: new Map(),
      }
      const layout = resolveDigestStreamLayout(host, key, logPath)!

      // Write temp files with a DIFFERENT inode than layout.log (simulating crash before rename)
      const purgeId = 'pre-rename-001'
      const logTmp = `${layout.log}.purge.${purgeId}.tmp`
      const indexTmp = `${layout.index}.purge.${purgeId}.tmp`
      writeFileSync(logTmp, Buffer.from('one'))
      const tmpStat = statSync(logTmp, { bigint: true })
      const fakeHeader = formatDigestIndexHeaderLine(
        1,
        { device: tmpStat.dev, inode: tmpStat.ino },
        0,
        undefined,
      )
      writeFileSync(indexTmp, fakeHeader)
      writeFileSync(layout.marker, JSON.stringify({ purgeId }))

      const synced = await syncDigestStream(host, layout)
      expect(synced.ok).toBe(true)
      expect(existsSync(layout.marker)).toBe(false)
      expect(existsSync(logTmp)).toBe(false)
      expect(existsSync(indexTmp)).toBe(false)

      const read = await backend.readRecords(key)
      expect(read.ok).toBe(true)
      if (read.ok) {
        expect(
          read.value.items.map(item => new TextDecoder().decode(item.data)),
        ).toEqual(['one', 'two'])
      }
    } finally {
      await backend.close()
    }
  })

  test('M-ST1: concurrent tombstoneDigestRecords + purge + append serialize safely under stream lock', async () => {
    const root = makeTempDir('sv5-mst1-concurrent-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    try {
      const key = { namespace: 'state', id: 'mst1-concurrent' }
      const initial = await backend.append(key, [
        { data: 'r0' },
        { data: 'r1' },
        { data: 'r2' },
        { data: 'r3' },
        { data: 'r4' },
        { data: 'r5' },
      ])
      expect(initial.ok).toBe(true)
      if (!initial.ok) throw new Error('initial append failed')
      const ids = initial.value.acks.map(a => a.recordId)

      // Pre-tombstone r0 so purge actually compacts while racing with new tombstones and appends
      const preTomb = await backend.tombstone(key, [ids[0]!])
      expect(preTomb.ok).toBe(true)

      const [tomb1, tomb2, purgeRes, appendRes] = await Promise.all([
        backend.tombstone(key, [ids[1]!, ids[2]!]),
        backend.tombstone(key, [ids[3]!]),
        backend.applyTombstones(key),
        backend.append(key, [{ data: 'r6' }]),
      ])

      // Every operation must either succeed or report clean lock contention (never corrupt)
      for (const res of [tomb1, tomb2, purgeRes, appendRes]) {
        if (!res.ok) {
          expect(res.error.code).toBe('Unavailable')
        }
      }

      // Stream MUST remain readable and intact after concurrent mutations
      const after = await backend.readRecords(key)
      expect(after.ok).toBe(true)
      if (after.ok) {
        const texts = after.value.items.map(item =>
          new TextDecoder().decode(item.data),
        )
        // r0 was tombstoned before the race so must never appear
        expect(texts).not.toContain('r0')
        // r4 and r5 were never tombstoned so must always survive
        expect(texts).toContain('r4')
        expect(texts).toContain('r5')
        if (tomb1.ok) {
          expect(texts).not.toContain('r1')
          expect(texts).not.toContain('r2')
        }
        if (tomb2.ok) {
          expect(texts).not.toContain('r3')
        }
        if (appendRes.ok) {
          expect(texts).toContain('r6')
        }
      }
    } finally {
      await backend.close()
    }
  })

  test('Mediums: indexCache is capped at 256, digestWithStreamLock returns Unavailable on reentry, memory close clears maps, and listLeases tolerates non-ENOENT entry errors', async () => {
    const root = makeTempDir('sv5-mediums-')
    const backend = createLocalFsBackend({
      configHome: root,
      globalConfigFile: join(root, '.claude.json'),
    })
    try {
      const host: DigestHost = {
        closed: false,
        roots: backend.roots,
        lockUnconditionalPublishes: false,
        indexCache: new Map(),
        scanFilesCache: new Map(),
        scanCountCache: new Map(),
        screenedSessionLogs: new Map(),
      }

      // 1. digestWithStreamLock reentrant call returns err('Unavailable')
      const reentKey = { namespace: 'state', id: 'reentrant-lock' }
      const reentLayout = resolveDigestStreamLayout(
        host,
        reentKey,
        join(root, 'state', 'reentrant-lock.json'),
      )!
      const outer = await digestWithStreamLock(reentLayout, async () => {
        const inner = await digestWithStreamLock(reentLayout, async () => ({
          ok: true as const,
          value: 'should-not-run',
        }))
        expect(inner).toEqual({ ok: false, error: { code: 'Unavailable' } })
        return { ok: true as const, value: 'outer-ok' }
      })
      expect(outer).toEqual({ ok: true, value: 'outer-ok' })

      // 2. host.indexCache stays bounded at 256 entries across 270 streams
      for (let i = 0; i < 270; i++) {
        const key = { namespace: 'state', id: `cap-stream-${i}` }
        const logPath = join(root, 'state', `cap-stream-${i}.json`)
        const layout = resolveDigestStreamLayout(host, key, logPath)!
        mkdirSync(join(root, 'state'), { recursive: true })
        mkdirSync(layout.directory, { recursive: true })
        writeFileSync(logPath, '')
        const logStat = statSync(logPath, { bigint: true })
        writeFileSync(
          layout.index,
          formatDigestIndexHeaderLine(
            0,
            { device: logStat.dev, inode: logStat.ino },
            null,
            undefined,
          ),
        )
        const loaded = await loadDigestIndex(host, layout)
        expect(loaded.ok).toBe(true)
      }
      expect(host.indexCache.size).toBeLessThanOrEqual(256)

      // 3. listLeases handles non-ENOENT error (EISDIR on a bogus .json directory) gracefully
      const leaseKey = { namespace: 'state', id: 'valid-lease' }
      const acquired = await backend.acquireLease(leaseKey, 60_000, {
        holder: 'worker-test',
      })
      expect(acquired.ok).toBe(true)
      mkdirSync(join(leasesDir(backend.roots), 'corrupt-dir.json'), {
        recursive: true,
      })
      const listed = await backend.listLeases(leaseKey)
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        expect(listed.value.items.length).toBeGreaterThanOrEqual(1)
      }
      if (acquired.ok) {
        await acquired.value.release()
      }
    } finally {
      await backend.close()
    }

    // 4. createMemoryStorageV5Backend.close() clears stored files/streams/leases
    const mem = createMemoryStorageV5Backend({ configHome: '/mem-close-clear' })
    await mem.write({ namespace: 'plan', name: 'ephemeral' }, 'secret-data')
    expect(Object.keys(mem.snapshot()).length).toBe(1)
    const closed = await mem.close()
    expect(closed.ok).toBe(true)
    expect(mem.snapshot()).toEqual({})
  })
})
