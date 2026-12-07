/**
 * Official 2.1.335 (#56 `chunk-ttqjyphy.js@4200`, `chunk-46s56jhe.js@32365`,
 * `chunk-872997pb.js@5949301`):
 * Normalize `NODE_EXTRA_CA_CERTS` PEM bundles (stripping blank lines between
 * certificate blocks and inside base64 bodies) and build the macOS sandboxed
 * `git` `GIT_CONFIG_SYSTEM` preamble so HTTPS `git` succeeds when
 * `NODE_EXTRA_CA_CERTS` contains blank lines.
 */

import { X509Certificate } from 'crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { logForDebugging } from './debug.js'

const PEM_CERT_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

const SAFE_SHELL_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/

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

/**
 * Read a `NODE_EXTRA_CA_CERTS` file and write a blank-line-free normalized CA
 * bundle + matching git config file setting `http.sslCAInfo` for macOS
 * sandboxed `git`.
 */
export function writeNormalizedCommandCaFiles(opts: {
  sourceCaPath: string
  outputCaPath: string
  outputGitConfigPath: string
  gitConfigIncludes?: readonly string[]
}):
  | {
      ok: true
      caFilePath: string
      gitConfigPath: string
      gitConfigIncludes: string[]
    }
  | { ok: false; reason: string } {
  let raw: string
  try {
    raw = readFileSync(opts.sourceCaPath, 'utf8')
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
  const parsed = parseAndNormalizePemBundle(raw)
  if (!parsed.ok) {
    return parsed
  }
  mkdirSync(dirname(opts.outputCaPath), { recursive: true })
  writeFileSync(opts.outputCaPath, parsed.normalizedPem, {
    encoding: 'utf8',
    mode: 0o600,
  })
  const includes = [...(opts.gitConfigIncludes ?? [])]
  const gitConfigLines = [
    ...includes.map(inc => `[include]\n\tpath = ${inc}`),
    `[http]\n\tsslCAInfo = ${opts.outputCaPath}`,
  ]
  mkdirSync(dirname(opts.outputGitConfigPath), { recursive: true })
  writeFileSync(opts.outputGitConfigPath, `${gitConfigLines.join('\n')}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  return {
    ok: true,
    caFilePath: opts.outputCaPath,
    gitConfigPath: opts.outputGitConfigPath,
    gitConfigIncludes: includes,
  }
}

/**
 * Official 2.1.335 (#56 `chunk-872997pb.js@5949301`):
 * Build shell preamble exporting `GIT_CONFIG_SYSTEM` pointing at the generated
 * config with normalized CA bundle when none of `GIT_SSL_CAINFO`,
 * `GIT_CONFIG_SYSTEM`, or `GIT_CONFIG_NOSYSTEM` is already set.
 */
export function buildMacOsSandboxedGitCaPreamble(opts: {
  caFilePath: string
  gitConfigPath: string
  gitConfigIncludes?: readonly string[]
}): string | null {
  const includes = opts.gitConfigIncludes ?? []
  const configPaths = [opts.gitConfigPath, ...includes]
  const allPaths = [opts.caFilePath, ...configPaths]
  if (!allPaths.every(p => SAFE_SHELL_PATH_RE.test(p))) {
    logForDebugging(
      `[sandbox] the shell would take a path apart, so this command's git is not told of the CA file: ${allPaths.join(', ')}`,
      { level: 'warn' },
    )
    return null
  }
  const readGuards = configPaths.map(p => `[ ! -r ${p} ] || `).join('')
  return `if [ -O ${opts.caFilePath} ] && [ -r ${opts.caFilePath} ]; then [ -n "\${GIT_SSL_CAINFO+x}\${GIT_CONFIG_SYSTEM+x}\${GIT_CONFIG_NOSYSTEM+x}" ] || [ ! -O ${opts.gitConfigPath} ] || ${readGuards}export GIT_CONFIG_SYSTEM=${opts.gitConfigPath}; :; fi`
}
