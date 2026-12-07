/**
 * Official 2.1.335 (#56 `chunk-ttqjyphy.js@4200`, `chunk-46s56jhe.js@32365`):
 * Normalize `NODE_EXTRA_CA_CERTS` PEM bundles (stripping blank lines between
 * certificate blocks and inside base64 bodies) for macOS sandboxed `git` CA
 * synthesis in `wrapCommands.ts`.
 */

import { X509Certificate } from 'crypto'

const PEM_CERT_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

export type NormalizedPemBundleResult =
  | {
      ok: true
      normalizedPem: string
      blocks: string[]
      ders: string[]
    }
  | {
      ok: false
      reason: string
    }

/**
 * Official `Ue(e)` (`chunk-ttqjyphy.js@4200`):
 * Validate and normalize a PEM certificate bundle, allowing blank lines
 * (`[ \t\r\n]*`) between blocks and inside base64 payloads, validating each
 * block via `X509Certificate`, and emitting clean blank-line-free PEM blocks.
 */
export function parseAndNormalizePemBundle(
  rawPem: string,
): NormalizedPemBundleResult {
  const matches = rawPem.match(PEM_CERT_BLOCK_RE)
  if (!matches || matches.length === 0) {
    return { ok: false, reason: 'no certificate block' }
  }

  const separators = rawPem.split(PEM_CERT_BLOCK_RE)
  const validSeparators = separators.every((sep, idx) =>
    idx === matches.length
      ? /^[ \t\r\n]*$/.test(sep)
      : (idx === 0 && sep === '') || /^[ \t\r\n]*\n$/.test(sep),
  )
  if (!validSeparators) {
    return {
      ok: false,
      reason: 'something other than certificate blocks that each start a line',
    }
  }

  const normalizedBlocks: string[] = []
  const ders: string[] = []

  for (const rawBlock of matches) {
    const inner = rawBlock
      .replace(/^-----BEGIN CERTIFICATE-----/, '')
      .replace(/-----END CERTIFICATE-----$/, '')
    if (!/^[A-Za-z0-9+/= \t\r\n]*$/.test(inner)) {
      return {
        ok: false,
        reason: 'a certificate block holds more than base64',
      }
    }
    // Strip all whitespace/blank lines from base64 body and re-wrap at 64 chars
    const compactBase64 = inner.replace(/[ \t\r\n]+/g, '')
    if (!compactBase64) {
      return { ok: false, reason: 'a certificate block does not parse' }
    }
    const wrappedLines = compactBase64.match(/.{1,64}/g) ?? [compactBase64]
    const cleanBlock = `-----BEGIN CERTIFICATE-----\n${wrappedLines.join('\n')}\n-----END CERTIFICATE-----`
    try {
      const cert = new X509Certificate(cleanBlock)
      ders.push(cert.raw.toString('base64'))
      normalizedBlocks.push(cleanBlock)
    } catch {
      return { ok: false, reason: 'a certificate block does not parse' }
    }
  }

  return {
    ok: true,
    normalizedPem: `${normalizedBlocks.join('\n')}\n`,
    blocks: normalizedBlocks,
    ders,
  }
}
