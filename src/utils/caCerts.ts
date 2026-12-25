import { createHash, X509Certificate } from 'crypto'
import { logForDebugging } from './debug.js'
import { hasNodeOption, isEnvTruthy } from './envUtils.js'
import { getFsImplementation } from './fsOperations.js'
import { parseCertStoreSources } from './residualFinalEnvGates.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

type HostMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerHost<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): HostMemoized<Args, Result> {
  const slot = new HostSlot<{ cache: Map<unknown, Result> }>(() => ({
    cache: new Map<unknown, Result>(),
  }))
  const memoized = (...args: Args): Result => {
    const key = args[0]
    const cache = slot.of(getBootstrapSessionHost()).cache
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSessionHost()).cache,
    set: (next: Map<unknown, Result>) => {
      slot.of(getBootstrapSessionHost()).cache = next
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as HostMemoized<Args, Result>
}

const warnedExtraCertsHostSlot = new HostSlot<Set<string>>(() => new Set())

const PEM_BLOCK_RE = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g

const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXTENDED_KEY_USAGE = '2.5.29.37'
const OID_EKU_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'
const OID_EKU_ANY = '2.5.29.37.0'

type DerElement = {
  tag: number
  valueStart: number
  valueEnd: number
  nextOffset: number
}

function readDerElement(
  buf: Uint8Array,
  offset: number,
  end: number,
): DerElement {
  if (offset + 2 > end) {
    throw new Error('DER: truncated element header')
  }
  const tag = buf[offset]!
  if ((tag & 0x1f) === 0x1f) {
    throw new Error('DER: high-tag-number form is not supported')
  }
  const lenByte = buf[offset + 1]!
  let length = 0
  let valueStart = offset + 2
  if (lenByte < 0x80) {
    length = lenByte
  } else if (lenByte === 0x80) {
    throw new Error('DER: unsupported length encoding')
  } else {
    const numBytes = lenByte & 0x7f
    if (numBytes > 4) {
      throw new Error('DER: unsupported length encoding')
    }
    if (valueStart + numBytes > end) {
      throw new Error('DER: truncated element header')
    }
    if (buf[valueStart] === 0x00) {
      throw new Error('DER: non-minimal length encoding')
    }
    for (let i = 0; i < numBytes; i++) {
      length = length * 256 + buf[valueStart + i]!
    }
    if (length < 0x80) {
      throw new Error('DER: non-minimal length encoding')
    }
    valueStart += numBytes
  }
  const valueEnd = valueStart + length
  if (valueEnd > end) {
    throw new Error('DER: element overruns its container')
  }
  return { tag, valueStart, valueEnd, nextOffset: valueEnd }
}

export function decodeDerOid(
  buf: Uint8Array,
  start: number,
  end: number,
): string {
  if (start >= end) {
    throw new Error('DER: unexpected tag')
  }
  const readSubidentifier = (
    pos: number,
  ): { value: number; nextPos: number } => {
    if (buf[pos] === 0x80) {
      throw new Error('DER: non-minimal length encoding')
    }
    let val = 0
    let done = false
    let cur = pos
    while (cur < end) {
      const b = buf[cur++]!
      val = val * 128 + (b & 0x7f)
      if ((b & 0x80) === 0) {
        done = true
        break
      }
    }
    if (!done) {
      throw new Error('DER: element overruns its container')
    }
    return { value: val, nextPos: cur }
  }

  // Decode the first subidentifier using base-128 VLQ so enterprise OIDs
  // with arc0 = 2 and arc1 >= 48 (first subidentifier >= 128, e.g. 2.999)
  // decode accurately instead of overflowing a single byte.
  const firstSub = readSubidentifier(start)
  const first = firstSub.value
  const arcs: number[] =
    first >= 80 ? [2, first - 80] : [Math.floor(first / 40), first % 40]
  let pos = firstSub.nextPos
  while (pos < end) {
    const nextSub = readSubidentifier(pos)
    arcs.push(nextSub.value)
    pos = nextSub.nextPos
  }
  return arcs.join('.')
}

function validateDerNonNegativeInt(
  buf: Uint8Array,
  start: number,
  end: number,
): void {
  const len = end - start
  if (len === 0) {
    throw new Error('DER: empty INTEGER')
  }
  const first = buf[start]!
  if ((first & 0x80) !== 0) {
    throw new Error('DER: negative pathLenConstraint')
  }
  if (len > 1 && first === 0x00 && (buf[start + 1]! & 0x80) === 0) {
    throw new Error('DER: non-minimal INTEGER')
  }
  if (len > 4) {
    throw new Error('DER: pathLenConstraint out of range')
  }
}

export type TrustedCAValidationResult =
  | { ok: true }
  | { ok: false; reason: string }

/**
 * Official 2.1.347 (#575): Validate that a trusted root or intermediate CA
 * certificate is explicitly marked as a certificate authority
 * (`basicConstraints` CA:TRUE) and is not restricted to another use
 * (`keyUsage` must include `keyCertSign` when present; `extendedKeyUsage`
 * must include `serverAuth` or `anyExtendedKeyUsage` when present).
 */
export function validateTrustedCACertificate(
  certOrPem: X509Certificate | string,
): TrustedCAValidationResult {
  let cert: X509Certificate
  try {
    cert =
      typeof certOrPem === 'string' ? new X509Certificate(certOrPem) : certOrPem
  } catch (err) {
    return { ok: false, reason: `unparseable certificate: ${err}` }
  }

  try {
    const raw = cert.raw
    const certSeq = readDerElement(raw, 0, raw.length)
    if (certSeq.tag !== 0x30) {
      return { ok: false, reason: 'DER: unexpected tag' }
    }
    if (certSeq.nextOffset !== raw.length) {
      return { ok: false, reason: 'DER: bytes after the Certificate' }
    }

    const tbsSeq = readDerElement(raw, certSeq.valueStart, certSeq.valueEnd)
    if (tbsSeq.tag !== 0x30) {
      return { ok: false, reason: 'DER: unexpected tag' }
    }

    let pos = tbsSeq.valueStart
    const tbsEnd = tbsSeq.valueEnd
    // Optional [0] version
    if (pos < tbsEnd && raw[pos] === 0xa0) {
      pos = readDerElement(raw, pos, tbsEnd).nextOffset
    }
    // 6 required fields: serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
    for (let i = 0; i < 6; i++) {
      pos = readDerElement(raw, pos, tbsEnd).nextOffset
    }
    // Optional [1] issuerUniqueID and [2] subjectUniqueID
    if (pos < tbsEnd && (raw[pos] === 0x81 || raw[pos] === 0xa1)) {
      pos = readDerElement(raw, pos, tbsEnd).nextOffset
    }
    if (pos < tbsEnd && (raw[pos] === 0x82 || raw[pos] === 0xa2)) {
      pos = readDerElement(raw, pos, tbsEnd).nextOffset
    }
    if (pos >= tbsEnd || raw[pos] !== 0xa3) {
      return {
        ok: false,
        reason:
          'Certificate is missing basicConstraints extension and cannot be used as a CA',
      }
    }

    const extWrapper = readDerElement(raw, pos, tbsEnd)
    const extSeq = readDerElement(
      raw,
      extWrapper.valueStart,
      extWrapper.valueEnd,
    )
    if (extSeq.tag !== 0x30 || extSeq.nextOffset !== extWrapper.valueEnd) {
      return {
        ok: false,
        reason: 'DER: [3] must wrap exactly one Extensions sequence',
      }
    }

    let seenBasicConstraints = false
    let isCa = false
    let seenKeyUsage = false
    let missingKeyCertSign = false
    let seenEku = false
    let missingServerAuth = false

    let extPos = extSeq.valueStart
    while (extPos < extSeq.valueEnd) {
      const extItem = readDerElement(raw, extPos, extSeq.valueEnd)
      extPos = extItem.nextOffset
      if (extItem.tag !== 0x30) {
        return {
          ok: false,
          reason: 'DER: Extension is not { extnID, critical?, extnValue }',
        }
      }
      let itemPos = extItem.valueStart
      const oidEl = readDerElement(raw, itemPos, extItem.valueEnd)
      if (oidEl.tag !== 0x06) {
        return {
          ok: false,
          reason: 'DER: Extension is not { extnID, critical?, extnValue }',
        }
      }
      const oid = decodeDerOid(raw, oidEl.valueStart, oidEl.valueEnd)
      itemPos = oidEl.nextOffset

      if (itemPos < extItem.valueEnd && raw[itemPos] === 0x01) {
        const critEl = readDerElement(raw, itemPos, extItem.valueEnd)
        itemPos = critEl.nextOffset
      }
      if (itemPos >= extItem.valueEnd) {
        return {
          ok: false,
          reason: 'DER: Extension is not { extnID, critical?, extnValue }',
        }
      }
      const valEl = readDerElement(raw, itemPos, extItem.valueEnd)
      if (valEl.tag !== 0x04 || valEl.nextOffset !== extItem.valueEnd) {
        return {
          ok: false,
          reason: 'DER: Extension is not { extnID, critical?, extnValue }',
        }
      }

      if (oid === OID_BASIC_CONSTRAINTS) {
        if (seenBasicConstraints) {
          return {
            ok: false,
            reason: 'DER: duplicate basicConstraints extension',
          }
        }
        seenBasicConstraints = true
        const bcSeq = readDerElement(raw, valEl.valueStart, valEl.valueEnd)
        if (bcSeq.tag !== 0x30) {
          return { ok: false, reason: 'DER: unexpected tag' }
        }
        if (bcSeq.nextOffset !== valEl.valueEnd) {
          return { ok: false, reason: 'DER: bytes after BasicConstraints' }
        }
        let bcPos = bcSeq.valueStart
        if (bcPos < bcSeq.valueEnd && raw[bcPos] === 0x01) {
          const caEl = readDerElement(raw, bcPos, bcSeq.valueEnd)
          if (caEl.valueEnd - caEl.valueStart !== 1) {
            return { ok: false, reason: 'DER: unexpected tag' }
          }
          isCa = raw[caEl.valueStart] !== 0x00
          bcPos = caEl.nextOffset
        }
        if (bcPos < bcSeq.valueEnd && raw[bcPos] === 0x02) {
          const pathLenEl = readDerElement(raw, bcPos, bcSeq.valueEnd)
          validateDerNonNegativeInt(
            raw,
            pathLenEl.valueStart,
            pathLenEl.valueEnd,
          )
          bcPos = pathLenEl.nextOffset
        }
        if (bcPos !== bcSeq.valueEnd) {
          return {
            ok: false,
            reason: 'DER: BasicConstraints has extra members',
          }
        }
      } else if (oid === OID_KEY_USAGE) {
        if (seenKeyUsage) {
          return { ok: false, reason: 'DER: duplicate keyUsage extension' }
        }
        seenKeyUsage = true
        const kuBits = readDerElement(raw, valEl.valueStart, valEl.valueEnd)
        if (kuBits.tag !== 0x03 || kuBits.nextOffset !== valEl.valueEnd) {
          return { ok: false, reason: 'DER: unexpected tag' }
        }
        const byteCount = kuBits.valueEnd - kuBits.valueStart
        if (byteCount < 1) {
          return { ok: false, reason: 'DER: invalid keyUsage BIT STRING' }
        }
        const unusedBits = raw[kuBits.valueStart]!
        if (unusedBits > 7) {
          return { ok: false, reason: 'DER: invalid keyUsage unused bits' }
        }
        const totalBits = (byteCount - 1) * 8 - unusedBits
        const hasKeyCertSign =
          byteCount >= 2 &&
          totalBits > 5 &&
          (raw[kuBits.valueStart + 1]! & 0x04) !== 0
        if (!hasKeyCertSign) {
          missingKeyCertSign = true
        }
      } else if (oid === OID_EXTENDED_KEY_USAGE) {
        if (seenEku) {
          return {
            ok: false,
            reason: 'DER: duplicate extendedKeyUsage extension',
          }
        }
        seenEku = true
        const ekuSeq = readDerElement(raw, valEl.valueStart, valEl.valueEnd)
        if (ekuSeq.tag !== 0x30 || ekuSeq.nextOffset !== valEl.valueEnd) {
          return { ok: false, reason: 'DER: unexpected tag' }
        }
        let ekuPos = ekuSeq.valueStart
        let allowsServerAuth = false
        let oidCount = 0
        while (ekuPos < ekuSeq.valueEnd) {
          const purposeEl = readDerElement(raw, ekuPos, ekuSeq.valueEnd)
          if (purposeEl.tag !== 0x06) {
            return { ok: false, reason: 'DER: unexpected tag' }
          }
          oidCount++
          const purposeOid = decodeDerOid(
            raw,
            purposeEl.valueStart,
            purposeEl.valueEnd,
          )
          if (
            purposeOid === OID_EKU_SERVER_AUTH ||
            purposeOid === OID_EKU_ANY
          ) {
            allowsServerAuth = true
          }
          ekuPos = purposeEl.nextOffset
        }
        if (oidCount === 0 || !allowsServerAuth) {
          missingServerAuth = true
        }
      }
    }

    if (!seenBasicConstraints) {
      return {
        ok: false,
        reason:
          'Certificate is missing basicConstraints extension and cannot be used as a CA',
      }
    }
    if (!isCa) {
      return {
        ok: false,
        reason:
          'Certificate basicConstraints indicates the certificate is not a CA',
      }
    }
    if (missingKeyCertSign) {
      return {
        ok: false,
        reason:
          'Certificate keyUsage does not include keyCertSign and cannot be used as a CA',
      }
    }
    if (missingServerAuth) {
      return {
        ok: false,
        reason:
          'Certificate extendedKeyUsage is limited to another use and does not include serverAuth',
      }
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Official 2.1.347 (#575): Remove trusted root/intermediate certificates that
 * are not marked as a CA (`basicConstraints` CA:TRUE) or are restricted to
 * another use (`keyUsage` without `keyCertSign`, or `extendedKeyUsage` without
 * `serverAuth` / `anyExtendedKeyUsage`).
 */
export function filterTrustedCACertificates(
  certs: readonly string[],
  sourceLabel = 'CA store',
): string[] {
  const kept: string[] = []
  for (const entry of certs) {
    const blocks = entry.match(PEM_BLOCK_RE)
    if (!blocks || blocks.length === 0) continue
    const validBlocks: string[] = []
    for (const block of blocks) {
      const validation = validateTrustedCACertificate(block)
      if (validation.ok) {
        validBlocks.push(block)
      } else {
        logForDebugging(
          `CA certs: Refused non-CA or restricted certificate from ${sourceLabel}: ${validation.reason}`,
          { level: 'warn' },
        )
      }
    }
    if (validBlocks.length > 0) {
      kept.push(validBlocks.join('\n'))
    }
  }
  return kept
}

/**
 * Official 2.1.334 `chunk-azexcmtz.js` (`_e`, `Zmi`, `els`, `ehi`):
 * SHA-256 deny lists for revoked/distrusted CA certificates and SPKI public keys.
 */
const BLOCKED_CA_ENTRIES: ReadonlyArray<{ certificate: string; key: string }> =
  [
    {
      certificate:
        '86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b',
      key: '8d417db2dd8bf5e3084d1e3f196d583849d81bdd4c00c70b9d39369e96b8c782',
    },
    {
      certificate:
        'bc4d809b15189d78db3e1d8cf4f9726a795da1643ca5f1358e1ddb0edc0d7eb3',
      key: 'eabc185c4e82d942b1a5978ba3c0181487d6b3b9974e5c49f72f6d0bd9637150',
    },
    {
      certificate:
        '40f6af0346a99aa1cd1d555a4e9cce62c7f9634603ee406615833dc8c8d00367',
      key: '376a1a7082a593dccc20d561d119e9ab8d30f11cc321d0a37fa41f0df284e01c',
    },
    {
      certificate:
        '125609aa301da0a249b97a8239cb6a34216f44dcac9f3954b14292f2e8c8608f',
      key: 'b7408b4d2be0238ba37004dd34e276c6019bd2f24c9db7d4980f5f6c359a4bcc',
    },
    {
      certificate:
        '0d74ef67c88de3560365e225aef976f915e901347b73352d81ab5b4132bb2150',
      key: '941ea0cbce0926d9f34ec667cee669b61fd39f4338fa0b91048d5749d8880d25',
    },
    {
      certificate:
        '1997770a5633fb6d0440abf7d7e87e15d795f094f8c2959dadb00e785866bf48',
      key: '1cbbd4cb5eec6a287e34636c07c78378fa3eb3c6d3fb0563286870f283d87034',
    },
    {
      certificate:
        '1aa0c2709e831bd6e3b5129a00ba41f7eeef020872f1e6504bf0f6c3f24f3af3',
      key: '71f8adeec2b58adbdf6205c98dde928a4254b03695193d7f9a63a9a2588095d0',
    },
    {
      certificate:
        '46cd083b47e80402028df493960ea19c85fe851950d5165f1c7da4faa951e2f8',
      key: '3f83a68c4e80fc3f4f487e3105ad146498e56a09a3ea223b2a2982943f5995d7',
    },
    {
      certificate:
        '47911bc8f32a11b029e0bb10a348b459404b87731b870a2f3fa97b4705dc4c25',
      key: '33836758bd871b8d464bd669b0b81832880b81e363fb8cbb21ba8e843a138858',
    },
    {
      certificate:
        '75d2ce75979cf2a43b172c9f89f733dda2136031db4bbf3698b053714c077155',
      key: '11567f2aaf4325c4044880c6ed2b37f1ca2586d87059cf254934d97c4fee89a5',
    },
    {
      certificate:
        '7dd78d5f4f13459a83dff9abbba62edbaf6f2d102bf257fd712f4d9f2746ed8d',
      key: 'c619e4780ed8e0abeda24ad732567de4383a7ea941338f6d1a7d1b49ac792fe9',
    },
    {
      certificate:
        '8abfc40faeaf13cbc8bb67b61c8d097a321cd2fee047c54256927e0f8bfeadfd',
      key: 'b5ee1c904ac2aae39c92601ab466269c0c1cd0b96badbd251b0ed88e6c4ded68',
    },
    {
      certificate:
        'bbd8b3d745efb79198d93b9c482b9d934537325729ea2f02c129261f91be2e3d',
      key: '8dd3d055a7f47ffbca287285dcfd201dde92823ccc484d30f11cc40f079b3a3e',
    },
    {
      certificate:
        'be0c7a1e9ed59990c3060095c2d6a9fd55a6e9448728f3235c7c3c0108fa2f43',
      key: 'e3212ac258d6d86f464c1150866a298c04a42783c1d17d7baa6a24ac0323f139',
    },
    {
      certificate:
        'c626090fd48ddbf2eee327e6a3d2ca78bd350c1faf0ceff015d834c3bd176ab0',
      key: 'cf36ee3b065cb7405569f6c189b54c2f3d43042a995e3f5fcfccefe09ad73177',
    },
    {
      certificate:
        'cef71e70b7c29addf6c30cd19e614b38fd5f02a435a0eeddd0087e183d101a51',
      key: 'ece28e35289ce8621c72407949e5050052ad4607cc332eaf9b546029aacbfb7a',
    },
    {
      certificate:
        'd7a7a0fb5d7e2731d771e9484ebcdef71d5f0c3e0a2948782bc83ee0ea699ef4',
      key: 'bd153ed7b0434f6886b17bce8bbe84ed340c7132d702a8f4fa318f756ecbd6f3',
    },
    {
      certificate:
        'f2edaaff3d9b701fb4d14c9f285f8c0bad90fc3bcc1fa07d47f4718edaba34a5',
      key: '0a6c2b2ca5b364207954171987ac9d2178561569d8205457e77ca90c32ede282',
    },
    {
      certificate:
        'f76a0d440c418dc5b362be8e11e0a5d06023f4396093e4f455827bf55153d8a4',
      key: '5da77dc800f4c6fa93c6015aa6bd898fdb7c28d869e764571b25c00375a77755',
    },
  ]

export const BLOCKED_CA_CERT_HASHES: ReadonlySet<string> = new Set(
  BLOCKED_CA_ENTRIES.map(e => e.certificate),
)
export const BLOCKED_CA_KEY_HASHES: ReadonlySet<string> = new Set([
  ...BLOCKED_CA_ENTRIES.map(e => e.key),
  'ebed6475c2c2d80fcb199f3fe8dd6e6b3ce60b77eb15d4e42c3dec0c6f5b5105',
  '49dd353dc2b919a3770645117d0e60c16115e7d1bc259eefe734b00ea434fe5f',
  'e0254c7fcdc265e2f0f8a428dabb75ab4ae039b4872d62f5ee57f0877d5a8a41',
  '5c0660a2b164910d8ff589c18e14552e9e0ec237dcefe2cb736d41a4811f81a0',
  'ec4ffa1ad0ac88081314b7aaffef6a91f97cd57291bb5ba686c5415f5eb4f6b6',
  '92c063d67e8f14db71d288e11266ffdaf69cbf115f7bab14f3bc2f68d25e0e30',
  '43bffa19d6ef651451f6841e019931e96f6f2eaeff28ab4b6f1ce4576de2717b',
  '63ecefee431d49523bc1136c4e72d0206a477086caf606cd5cf025686c109cf8',
])

/**
 * Official 2.1.334 `$Ue` (`chunk-azexcmtz.js`): strip blocked CA certificates
 * (matching denied cert or SPKI key SHA-256 hashes) from PEM text and record
 * verified non-blocked certificate blocks into `verifiedCerts` when provided.
 */
export function withoutBlockedCerts(
  pemText: string,
  sourceLabel: string,
  verifiedCerts?: Set<string>,
  extraBlocked?: {
    certificates?: ReadonlySet<string>
    keys?: ReadonlySet<string>
  },
): string | undefined {
  const blocks = pemText.match(PEM_BLOCK_RE)
  if (!blocks || blocks.length === 0) return undefined
  const certDeny = extraBlocked?.certificates ?? BLOCKED_CA_CERT_HASHES
  const keyDeny = extraBlocked?.keys ?? BLOCKED_CA_KEY_HASHES
  const kept: string[] = []
  for (const block of blocks) {
    if (block.startsWith('-----BEGIN TRUSTED')) continue
    try {
      const cert = new X509Certificate(block)
      const certHash = createHash('sha256').update(cert.raw).digest('hex')
      let keyHash: string | undefined
      try {
        const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
        keyHash = createHash('sha256').update(spki).digest('hex')
      } catch {
        keyHash = undefined
      }
      if (
        certDeny.has(certHash) ||
        (keyHash !== undefined && keyDeny.has(keyHash))
      ) {
        logForDebugging(
          `CA certs: Dropped blocked certificate ${certHash} from ${sourceLabel}`,
        )
        continue
      }
      if (keyHash !== undefined) {
        verifiedCerts?.add(block)
      }
      kept.push(block)
    } catch {
      // Unparseable PEM block is excluded from verifiedCerts (matches gold oe/mzr).
    }
  }
  return kept.length > 0 ? kept.join('\n') : undefined
}

function warnExtraCertsOnce(
  reason: 'partlyLoaded' | 'unloadable' | 'selfNamed',
  fingerprintOrHash: string,
  fingerprint?: string,
): void {
  const warnedExtraCerts = warnedExtraCertsHostSlot.of(
    getBootstrapSessionHost(),
  )
  const key = `${reason}:${fingerprintOrHash}`
  if (warnedExtraCerts.has(key)) return
  warnedExtraCerts.add(key)

  const messages: Record<typeof reason, string> = {
    partlyLoaded:
      'Claude Code used only the certificates that it could read in full from the NODE_EXTRA_CA_CERTS file: its certificates cannot be loaded together, most likely because one of them is cut off or damaged, or because a line break is missing between two of them. Each -----BEGIN CERTIFICATE----- marker and each matching END marker must be alone on its line. Fix the file so that every certificate in it is used.',
    unloadable:
      'Claude Code ignored all of the NODE_EXTRA_CA_CERTS file: it holds no certificate that Claude Code can read. The file must hold certificates in PEM format, in which each certificate is base64 text between a -----BEGIN CERTIFICATE----- line and the matching END line. Claude Code does not read a binary (DER) file, UTF-16 text, base64 text without those two lines, or a certificate that is cut off or damaged. Fix or replace the file, or unset NODE_EXTRA_CA_CERTS if you do not need it.',
    selfNamed: `Claude Code ignored the certificate with SHA-256 fingerprint ${fingerprint ?? fingerprintOrHash} in the NODE_EXTRA_CA_CERTS file: it names itself as its issuer, but Claude Code could not confirm that the certificate's own key signed it. Run Claude Code with --debug to write the certificate's subject and the cause to the debug log. If you do not know where the certificate came from, remove it from the file. If another root certificate of the same CA signed it, as when a CA renews its root with a new key, add the root that signed it to the file, if you still trust that root. If connections still fail, take that root out of the file again. Then, or if no other root signed it, set CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP=1, but only if you trust the ignored certificate, such as a self-signed root whose signature Claude Code cannot check or a server's own certificate. The variable keeps every certificate that Claude Code would ignore for this reason, whoever signed it, and can break connections that work without it.`,
  }
  console.error(messages[reason])
}

function tryLoadSecureContextCa(
  tls: typeof import('tls'),
  ca: string,
): string | undefined {
  try {
    tls.createSecureContext({ ca: [ca] })
    return undefined
  } catch (err) {
    return String(err)
  }
}

/**
 * Parse and salvage usable PEM certificates from NODE_EXTRA_CA_CERTS content.
 * Warns to stderr when the file is empty/non-PEM/unloadable or only partly loadable.
 */
export function parseExtraCACertificatesContent(
  content: string,
  tls: typeof import('tls'),
  extraCertsPath: string,
): string | undefined {
  const contentHash = createHash('sha256').update(content).digest('hex')
  const trimmed = content.trim()
  if (!trimmed) {
    logForDebugging(
      `CA certs: NODE_EXTRA_CA_CERTS (${extraCertsPath}) is empty or contains no usable certificates`,
      { level: 'warn' },
    )
    warnExtraCertsOnce('unloadable', contentHash)
    return undefined
  }

  const wholeError = tryLoadSecureContextCa(tls, content)
  const blocks = content.match(PEM_BLOCK_RE) ?? []

  const usable = blocks.filter(block => {
    if (block.startsWith('-----BEGIN TRUSTED')) return false
    try {
      new X509Certificate(block)
      return tryLoadSecureContextCa(tls, block) === undefined
    } catch {
      return false
    }
  })

  if (
    wholeError === undefined &&
    blocks.length > 0 &&
    usable.length === blocks.length
  ) {
    return content
  }

  if (usable.length > 0) {
    logForDebugging(
      `CA certs: The runtime cannot load the NODE_EXTRA_CA_CERTS file as one CA list entry (${wholeError ?? 'malformed content'}); kept only the ${usable.length} certificate(s) in it that the runtime loads one by one`,
      { level: 'error' },
    )
    warnExtraCertsOnce('partlyLoaded', contentHash)
    return usable.join('\n')
  }

  logForDebugging(
    `CA certs: The runtime cannot load the NODE_EXTRA_CA_CERTS file (${wholeError ?? 'no valid PEM certificates'}); ignored it`,
    { level: 'error' },
  )
  warnExtraCertsOnce('unloadable', contentHash)
  return undefined
}

function stripPemHeaders(pem: string): string {
  return pem.replace(/-----[A-Z ]+-----|\s/g, '')
}

/**
 * Drop self-named certificates (subject === issuer) whose own key did not sign them,
 * unless `CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP` is set.
 */
export function filterSelfNamedCertificates(
  certs: string[],
  bundledRoots: readonly string[],
  extraContent: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  knownRootLookup?: (pem: string) => { expires: number } | undefined,
): string[] {
  if (isEnvTruthy(env.CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP)) {
    logForDebugging(
      'CA certs: CLAUDE_CODE_DISABLE_SELF_NAMED_CERT_DROP is set: a certificate whose subject and issuer names match stays, whoever signed it',
      { level: 'warn' },
    )
    return certs
  }
  const bundledSet = new Set(bundledRoots.map(stripPemHeaders))
  const kept: string[] = []
  for (const entry of certs) {
    // Official 2.1.321 (#1931): fast-path known roots via precomputed SHA-256
    // table without constructing X509Certificate.
    if (knownRootLookup?.(entry) !== undefined) {
      kept.push(entry)
      continue
    }
    const blocks = entry.match(PEM_BLOCK_RE)
    if (!blocks || blocks.length !== 1) {
      kept.push(entry)
      continue
    }
    try {
      const cert = new X509Certificate(blocks[0])
      if (cert.subject !== cert.issuer) {
        kept.push(entry)
        continue
      }
      if (bundledSet.has(cert.raw.toString('base64'))) {
        kept.push(entry)
        continue
      }
      let selfSigned = false
      try {
        selfSigned = cert.verify(cert.publicKey)
      } catch {
        selfSigned = false
      }
      if (selfSigned) {
        kept.push(entry)
      } else {
        logForDebugging(
          `CA certs: Dropped self-named certificate ${cert.fingerprint256} whose own key did not sign it`,
          { level: 'warn' },
        )
        if (extraContent && extraContent.includes(blocks[0].trim())) {
          warnExtraCertsOnce(
            'selfNamed',
            cert.fingerprint256,
            cert.fingerprint256,
          )
        }
      }
    } catch {
      kept.push(entry)
    }
  }
  return kept
}

/**
 * Drop looped cross-certificates that share subject & public key with a valid self-signed root
 * in the list, unless `CLAUDE_CODE_DISABLE_LOOPED_CROSS_CERT_DROP` is set.
 */
export function filterLoopedCrossCertificates(
  certs: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (isEnvTruthy(env.CLAUDE_CODE_DISABLE_LOOPED_CROSS_CERT_DROP)) {
    return certs
  }
  const parsed: Array<{ entry: string; cert?: X509Certificate }> = certs.map(
    entry => {
      const blocks = entry.match(PEM_BLOCK_RE)
      if (!blocks || blocks.length !== 1) return { entry }
      try {
        return { entry, cert: new X509Certificate(blocks[0]) }
      } catch {
        return { entry }
      }
    },
  )
  const rootsBySubject = new Map<string, X509Certificate[]>()
  for (const { cert } of parsed) {
    if (!cert || !cert.ca || cert.subject !== cert.issuer) continue
    const list = rootsBySubject.get(cert.subject) ?? []
    list.push(cert)
    rootsBySubject.set(cert.subject, list)
  }
  const now = Date.now()
  return parsed
    .filter(({ cert }) => {
      if (!cert || cert.subject === cert.issuer) return true
      const candidates = rootsBySubject.get(cert.subject)
      if (!candidates) return true
      const hasMatchingRoot = candidates.some(root => {
        try {
          return (
            new Date(root.validFrom).getTime() <= now &&
            new Date(root.validTo).getTime() > now &&
            cert.publicKey.equals(root.publicKey) &&
            root.checkIssued(root) &&
            root.verify(root.publicKey)
          )
        } catch {
          return false
        }
      })
      if (hasMatchingRoot) {
        logForDebugging(
          `CA certs: Dropped looped cross-certificate ${cert.subject.replaceAll('\n', ', ')} beside its root`,
        )
        return false
      }
      return true
    })
    .map(item => item.entry)
}

/**
 * Load CA certificates for TLS connections.
 *
 * Since setting `ca` on an HTTPS agent replaces the default certificate store,
 * we must always include base CAs (either system or bundled Mozilla) when returning.
 *
 * Returns undefined when no custom CA configuration is needed, allowing the
 * runtime's default certificate handling to apply.
 *
 * Behavior:
 * - Neither NODE_EXTRA_CA_CERTS nor --use-system-ca/--use-openssl-ca set: undefined (runtime defaults)
 * - NODE_EXTRA_CA_CERTS only: bundled Mozilla CAs + extra cert file contents
 * - --use-system-ca or --use-openssl-ca only: system CAs
 * - --use-system-ca + NODE_EXTRA_CA_CERTS: system CAs + extra cert file contents
 *
 * Memoized for performance. Call clearCACertsCache() to invalidate after
 * environment variable changes (e.g., after trust dialog applies settings.json).
 *
 * Reads ONLY `process.env.NODE_EXTRA_CA_CERTS`. `caCertsConfig.ts` populates
 * that env var from settings.json at CLI init; this module stays config-free
 * so `proxy.ts`/`mtls.ts` don't transitively pull in the command registry.
 */
/**
 * Official 2.1.354 (#93 / anthropics/claude-code#91426): Determine which CA
 * certificate stores to load.
 *
 * With `NODE_OPTIONS=--use-system-ca`, keep built-in bundled roots alongside
 * system CAs on every OS unless `CLAUDE_CODE_CERT_STORE=system` (without
 * `bundled`) or `NODE_OPTIONS=--use-openssl-ca` explicitly omits bundled roots.
 */
export function resolveCACertStoreSelection(
  env: NodeJS.ProcessEnv = process.env,
  onUnrecognized?: (token: string) => void,
): {
  certStoreSources: Array<'bundled' | 'system'>
  includeSystem: boolean
  includeBundled: boolean
  explicitSystemOnly: boolean
  extraCertsPath: string | undefined
} {
  const certStoreSources = parseCertStoreSources({
    env,
    onUnrecognized,
  })
  const hasFlagInEnv = (flag: string): boolean => {
    if (env === process.env) return hasNodeOption(flag)
    const nodeOpts = env.NODE_OPTIONS
    return Boolean(nodeOpts && nodeOpts.split(/\s+/).includes(flag))
  }
  const hasUseSystemCa = hasFlagInEnv('--use-system-ca')
  const hasUseOpensslCa = hasFlagInEnv('--use-openssl-ca')
  const includeSystem =
    certStoreSources.includes('system') || hasUseSystemCa || hasUseOpensslCa
  const explicitSystemOnly =
    (certStoreSources.length > 0 &&
      certStoreSources.includes('system') &&
      !certStoreSources.includes('bundled')) ||
    (certStoreSources.length === 0 && hasUseOpensslCa && !hasUseSystemCa)
  const includeBundled =
    certStoreSources.includes('bundled') || !explicitSystemOnly
  const extraCertsPath = env.NODE_EXTRA_CA_CERTS
  return {
    certStoreSources,
    includeSystem,
    includeBundled,
    explicitSystemOnly,
    extraCertsPath,
  }
}

export const getCACertificates = memoizePerHost((): string[] | undefined => {
  const {
    certStoreSources,
    includeSystem,
    includeBundled,
    explicitSystemOnly,
    extraCertsPath,
  } = resolveCACertStoreSelection(process.env, token => {
    logForDebugging(
      `CA certs: unrecognized CLAUDE_CODE_CERT_STORE source '${token}', ignoring`,
      { level: 'warn' },
    )
  })
  const forceBundled = certStoreSources.includes('bundled')

  logForDebugging(
    `CA certs: includeSystem=${includeSystem}, includeBundled=${includeBundled}, explicitSystemOnly=${explicitSystemOnly}, extraCertsPath=${extraCertsPath}, certStore=${certStoreSources.join(',') || '(default)'}`,
  )

  // If neither is set, return undefined (use runtime defaults, no override)
  if (!includeSystem && !extraCertsPath && !forceBundled) {
    return undefined
  }

  // Deferred load: Bun's node:tls module eagerly materializes ~150 Mozilla
  // root certificates (~750KB heap) on import, even if tls.rootCertificates
  // is never accessed. Most users hit the early return above, so we only
  // pay this cost when custom CA handling is actually needed.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const tls = require('tls') as typeof import('tls')
  /* eslint-enable @typescript-eslint/no-require-imports */

  const certs: string[] = []
  const pushFilteredCerts = (
    rawCerts: readonly string[],
    sourceLabel: string,
  ): void => {
    for (const raw of rawCerts) {
      const cleaned = withoutBlockedCerts(raw, sourceLabel)
      if (cleaned !== undefined) {
        certs.push(cleaned)
      }
    }
  }

  let loadedSystemCerts = false
  if (includeSystem) {
    // Load system CA store (Bun API)
    const getCACerts = (
      tls as typeof tls & { getCACertificates?: (type: string) => string[] }
    ).getCACertificates
    const systemCAs = getCACerts?.('system')
    if (systemCAs && systemCAs.length > 0) {
      pushFilteredCerts(systemCAs, 'system')
      loadedSystemCerts = true
      logForDebugging(`CA certs: Loaded ${certs.length} system CA certificates`)
    } else if (!getCACerts && !extraCertsPath && explicitSystemOnly) {
      // Under Node.js where getCACertificates doesn't exist and system-only
      // was requested with no extra certs, defer to runtime.
      logForDebugging(
        'CA certs: system CA requested but system CA API unavailable, deferring to runtime',
      )
      return undefined
    }
  }

  // Official 2.1.354 (#93): keep built-in bundled root certificates alongside
  // system CAs on every OS unless CLAUDE_CODE_CERT_STORE=system explicitly
  // excludes them (or fall back to bundled if system store returned empty).
  if (includeBundled || !loadedSystemCerts) {
    const beforeCount = certs.length
    pushFilteredCerts(tls.rootCertificates, 'bundled')
    logForDebugging(
      `CA certs: Loaded ${certs.length - beforeCount} bundled root certificates`,
    )
  }

  // Append extra certs from file (filtered through revoked CA deny-list matching gold oe()/at())
  let parsedExtraCerts: string | undefined
  if (extraCertsPath) {
    try {
      const extraCert = getFsImplementation().readFileSync(extraCertsPath, {
        encoding: 'utf8',
      })
      const salvagedExtra = parseExtraCACertificatesContent(
        extraCert,
        tls,
        extraCertsPath,
      )
      parsedExtraCerts =
        salvagedExtra !== undefined
          ? withoutBlockedCerts(salvagedExtra, 'NODE_EXTRA_CA_CERTS')
          : undefined
      if (parsedExtraCerts !== undefined) {
        certs.push(parsedExtraCerts)
        logForDebugging(
          `CA certs: Appended extra certificates from NODE_EXTRA_CA_CERTS (${extraCertsPath})`,
        )
      }
    } catch (error) {
      logForDebugging(
        `CA certs: Failed to read NODE_EXTRA_CA_CERTS file (${extraCertsPath}): ${error}`,
        { level: 'error' },
      )
    }
  }

  // Official 2.1.321 (#1931): pre-index bundled roots by SHA-256 so known roots
  // bypass per-certificate X509Certificate parsing during startup filtering.
  let lookupKnownRoot:
    | ((pem: string) => { expires: number } | undefined)
    | undefined
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { knownHashes } = require('./mtls.js') as typeof import('./mtls.js')
    knownHashes.registerKnownRoots(tls.rootCertificates)
    lookupKnownRoot = pem => knownHashes.knownRootOf(pem)
  } catch {
    // optional in isolation
  }

  const withoutLoopedCross = filterLoopedCrossCertificates(certs)
  const withoutInvalidSelfNamed = filterSelfNamedCertificates(
    withoutLoopedCross,
    tls.rootCertificates,
    parsedExtraCerts,
    process.env,
    lookupKnownRoot,
  )
  const filtered = filterTrustedCACertificates(withoutInvalidSelfNamed)

  return filtered.length > 0 ? filtered : undefined
})

/**
 * Clear the CA certificates cache.
 * Call this when environment variables that affect CA certs may have changed
 * (e.g., NODE_EXTRA_CA_CERTS, NODE_OPTIONS).
 */
export function clearCACertsCache(): void {
  getCACertificates.cache.clear?.()
  warnedExtraCertsHostSlot.of(getBootstrapSessionHost()).clear()
  logForDebugging('Cleared CA certificates cache')
}
