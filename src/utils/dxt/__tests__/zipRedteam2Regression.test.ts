import { describe, expect, test } from 'bun:test'
import { zipSync } from 'fflate'
import { isPathSafe, parseZipModes, unzipFile } from '../zip.js'

/**
 * Helper: build a minimal raw STORED ZIP archive with custom LFH + CD + EOCD
 * so we can test adversarial differential/EOCD/ZIP64/__proto__ structures.
 */
function buildRawStoredZip(
  entries: Array<{
    name: string
    data: Buffer
    inCd?: boolean
    cdUncompressedOverride?: number
    cdExtra?: Buffer
    cdLocalOffsetOverride?: number
  }>,
  comment: Buffer = Buffer.alloc(0),
): Buffer {
  const lfhParts: Buffer[] = []
  const offsets: number[] = []
  let offset = 0
  for (const e of entries) {
    offsets.push(offset)
    const nameBuf = Buffer.from(e.name, 'utf8')
    const lfh = Buffer.alloc(30 + nameBuf.length + e.data.length)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4) // version needed
    lfh.writeUInt16LE(0, 6) // flags
    lfh.writeUInt16LE(0, 8) // method STORED
    lfh.writeUInt32LE(e.data.length, 18) // compressed
    lfh.writeUInt32LE(e.data.length, 22) // uncompressed
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28) // extra len
    nameBuf.copy(lfh, 30)
    e.data.copy(lfh, 30 + nameBuf.length)
    lfhParts.push(lfh)
    offset += lfh.length
  }

  const cdStart = offset
  const cdParts: Buffer[] = []
  let cdCount = 0
  for (let idx = 0; idx < entries.length; idx++) {
    const e = entries[idx]!
    if (e.inCd === false) continue
    cdCount++
    const nameBuf = Buffer.from(e.name, 'utf8')
    const extra = e.cdExtra ?? Buffer.alloc(0)
    const cd = Buffer.alloc(46 + nameBuf.length + extra.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(0x0314, 4) // Unix made-by
    cd.writeUInt16LE(20, 6) // version needed
    cd.writeUInt16LE(0, 8) // flags
    cd.writeUInt16LE(0, 10) // method STORED
    cd.writeUInt32LE(e.data.length, 20)
    cd.writeUInt32LE(e.cdUncompressedOverride ?? e.data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(extra.length, 30)
    cd.writeUInt16LE(0, 32) // comment len
    cd.writeUInt32LE((0o100755 << 16) >>> 0, 38) // Unix mode
    cd.writeUInt32LE(e.cdLocalOffsetOverride ?? offsets[idx]!, 42)
    nameBuf.copy(cd, 46)
    extra.copy(cd, 46 + nameBuf.length)
    cdParts.push(cd)
  }
  const cdBuf = Buffer.concat(cdParts)

  const eocd = Buffer.alloc(22 + comment.length)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(cdCount, 8)
  eocd.writeUInt16LE(cdCount, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(cdStart, 16)
  eocd.writeUInt16LE(comment.length, 20)
  comment.copy(eocd, 22)

  return Buffer.concat([...lfhParts, cdBuf, eocd])
}

describe('Red-Team 2 Regression — dxt/zip.ts (R2-H11, R2-M1, R2-M2)', () => {
  test('R2-H11: fake EOCD in ZIP comment cannot bypass CD pre-validation (both mid-comment and tail-aligned)', async () => {
    // 22-byte fake 0-entry EOCD
    const fakeEocd = Buffer.alloc(22)
    fakeEocd.writeUInt32LE(0x06054b50, 0)

    // Case A: tail-aligned 22-byte fake EOCD placed as the entire ZIP comment
    const zipTailFake = buildRawStoredZip(
      [
        {
          name: 'evil.txt',
          data: Buffer.from('hello'),
          cdUncompressedOverride: 900 * 1024 * 1024,
        },
      ],
      fakeEocd,
    )
    await expect(unzipFile(zipTailFake)).rejects.toThrow(
      /not listed in the central directory|too large/,
    )

    // Case B: mid-comment fake EOCD followed by trailing comment bytes
    const midComment = Buffer.concat([fakeEocd, Buffer.from('trailing')])
    const zipMidFake = buildRawStoredZip(
      [
        {
          name: 'evil.txt',
          data: Buffer.from('hello'),
          cdUncompressedOverride: 900 * 1024 * 1024,
        },
      ],
      midComment,
    )
    await expect(unzipFile(zipMidFake)).rejects.toThrow(/too large/)
  })

  test('R2-H11: CD/LFH differential archive with hidden LFH entry not listed in Central Directory is rejected', async () => {
    const diffZip = buildRawStoredZip([
      { name: 'ok.txt', data: Buffer.from('visible'), inCd: true },
      { name: 'hidden.txt', data: Buffer.from('sneaky'), inCd: false },
    ])
    await expect(unzipFile(diffZip)).rejects.toThrow(
      /not listed in the central directory/,
    )
  })

  test('R2-M1: __proto__ ZIP entry is rejected and result/modes have null prototype', async () => {
    expect(isPathSafe('__proto__')).toBe(false)
    expect(isPathSafe('dir/__proto__/x')).toBe(false)

    const protoZip = Buffer.from(
      zipSync({ __proto__: Buffer.from('hello') } as Record<
        string,
        Uint8Array
      >),
    )
    // Build via raw helper because JS literal `{ __proto__ }` sets prototype rather than own key
    const rawProtoZip = buildRawStoredZip([
      { name: '__proto__', data: Buffer.from('hello') },
    ])
    await expect(unzipFile(rawProtoZip)).rejects.toThrow(/Unsafe file path/)

    // Valid zip returns null-prototype result and modes objects
    const validZip = buildRawStoredZip([
      { name: 'hello.txt', data: Buffer.from('world') },
    ])
    const out = await unzipFile(validZip)
    expect(Object.getPrototypeOf(out)).toBeNull()
    expect(Buffer.from(out['hello.txt']!).toString('utf8')).toBe('world')

    const modes = parseZipModes(validZip)
    expect(Object.getPrototypeOf(modes)).toBeNull()
    expect(modes['hello.txt']).toBe(0o100755)
    expect(protoZip.byteLength).toBeGreaterThan(0)
  })

  test('R2-M2: ZIP64 per-entry 0xffffffff localHeaderOffset extra field (0x0001) uses distinct 64-bit offsets instead of false-positive duplicate offset', async () => {
    const makeZ64OffsetExtra = (offset64: bigint): Buffer => {
      const buf = Buffer.alloc(12)
      buf.writeUInt16LE(0x0001, 0) // ZIP64 extended info header ID
      buf.writeUInt16LE(8, 2) // 8 bytes (only localHeaderOffset is 0xffffffff)
      buf.writeBigUInt64LE(offset64, 4)
      return buf
    }

    const z64Zip = buildRawStoredZip([
      {
        name: 'a.txt',
        data: Buffer.from('aaa'),
        cdLocalOffsetOverride: 0xffffffff,
        cdExtra: makeZ64OffsetExtra(0x1_0000_0000n),
      },
      {
        name: 'b.txt',
        data: Buffer.from('bbb'),
        cdLocalOffsetOverride: 0xffffffff,
        cdExtra: makeZ64OffsetExtra(0x1_0000_0100n),
      },
    ])
    const out = await unzipFile(z64Zip)
    expect(Buffer.from(out['a.txt']!).toString('utf8')).toBe('aaa')
    expect(Buffer.from(out['b.txt']!).toString('utf8')).toBe('bbb')

    // Duplicate 64-bit offsets MUST still be rejected as overlapping zip bomb
    const dupZ64Zip = buildRawStoredZip([
      {
        name: 'a.txt',
        data: Buffer.from('aaa'),
        cdLocalOffsetOverride: 0xffffffff,
        cdExtra: makeZ64OffsetExtra(0x1_0000_0000n),
      },
      {
        name: 'b.txt',
        data: Buffer.from('bbb'),
        cdLocalOffsetOverride: 0xffffffff,
        cdExtra: makeZ64OffsetExtra(0x1_0000_0000n),
      },
    ])
    await expect(unzipFile(dupZ64Zip)).rejects.toThrow(
      /overlapping zip entries reference duplicate offset 4294967296/,
    )
  })
})
