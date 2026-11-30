/**
 * Plugin manifest schema parsing, lenient field-stripping diagnostics,
 * and manifest file loading.
 */

import type { PluginManifest } from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import { errorMessage } from '../../errors.js'
import { pathExists } from '../../file.js'
import { stripBOM } from '../../jsonRead.js'
import { jsonParse } from '../../slowOperations.js'
import { PluginManifestSchema } from '../schemas.js'
import { readFile } from 'fs/promises'

/**
 * Loads and validates a plugin manifest from a JSON file.
 *
 * The manifest provides metadata about the plugin including name, version,
 * description, author, and other optional fields. If no manifest exists,
 * a minimal one is created to allow the plugin to function.
 *
 * Example plugin.json:
 * ```json
 * {
 *   "name": "code-assistant",
 *   "version": "1.2.0",
 *   "description": "AI-powered code assistance tools",
 *   "author": {
 *     "name": "John Doe",
 *     "email": "john@example.com"
 *   },
 *   "keywords": ["coding", "ai", "assistant"],
 *   "homepage": "https://example.com/code-assistant",
 *   "hooks": "./custom-hooks.json",
 *   "commands": ["./extra-commands/*.md"]
 * }
 * ```
 */

/**
 * Loads and validates a plugin manifest from a JSON file.
 *
 * The manifest provides metadata about the plugin including name, version,
 * description, author, and other optional fields. If no manifest exists,
 * a minimal one is created to allow the plugin to function.
 *
 * Unknown keys in the manifest are silently stripped (PluginManifestSchema
 * uses zod's default strip behavior, not .strict()). Type mismatches and
 * other validation errors still fail.
 *
 * Behavior:
 * - Missing file: Creates default with provided name and source
 * - Invalid JSON: Throws error with parse details
 * - Schema validation failure: Throws error with validation details
 *
 * @param manifestPath - Full path to the plugin.json file
 * @param pluginName - Name to use in default manifest (e.g., "my-plugin")
 * @param source - Source description for default manifest (e.g., "git:repo" or ".claude-plugin/name")
 * @returns A valid PluginManifest object (either loaded or default)
 * @throws Error if manifest exists but is invalid (corrupt JSON or schema validation failure)
 */
/**
 * Official 2.1.326 #5 & #326 (`JEr`): display-only metadata fields in
 * `plugin.json` that may be ignored when malformed so the plugin still loads
 * (with its hooks and MCP servers) and surfaces a `manifest-field-ignored`
 * diagnostic warning.
 */
export const IGNORABLE_MANIFEST_DISPLAY_FIELDS = new Set<string>([
  '$schema',
  'displayName',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
])

export const MANIFEST_FIELD_IGNORED_HINT =
  'If you did not expect this plugin to run, disable it from /plugin, unless your organization requires it. If you maintain it, run `claude plugin validate <path>` to see the fault'

export function formatManifestFieldIgnoredMessage(fields: string[]): string {
  const quoted = fields.map(f => `"${f}"`).join(' and ')
  return `${quoted} in plugin.json ${fields.length === 1 ? 'is' : 'are'} malformed and ignored. Earlier versions of Claude Code refused this plugin`
}

type LenientManifestParseResult =
  | {
      ok: true
      manifest: PluginManifest
      ignoredFields: string[]
      displayNotes: Array<{ path: string; message: string }>
    }
  | {
      ok: false
      errors: string[]
    }

/**
 * Official 2.1.326 #326 (`vRe` display-field fallback): validates `plugin.json`
 * and, unless `refusesDisplayFaults` is true, drops malformed display-only
 * fields (`author`, `homepage`, `description`, `repository`, `license`,
 * `keywords`, `displayName`, `$schema`) and retries validation so enabled
 * plugins still load.
 */
export function parsePluginManifestLenient(
  parsedJson: unknown,
  opts: { refusesDisplayFaults?: boolean } = {},
): LenientManifestParseResult {
  if (
    parsedJson === null ||
    typeof parsedJson !== 'object' ||
    Array.isArray(parsedJson)
  ) {
    return { ok: false, errors: ['manifest must be an object'] }
  }
  const initial = PluginManifestSchema().safeParse(parsedJson)
  if (initial.success) {
    return {
      ok: true,
      manifest: initial.data,
      ignoredFields: [],
      displayNotes: [],
    }
  }

  const displayIssues = opts.refusesDisplayFaults
    ? []
    : initial.error.issues.filter(
        issue =>
          typeof issue.path[0] === 'string' &&
          IGNORABLE_MANIFEST_DISPLAY_FIELDS.has(issue.path[0]),
      )

  if (displayIssues.length > 0) {
    const candidate: Record<string, unknown> = {
      ...(parsedJson as Record<string, unknown>),
    }
    const displayNotes = displayIssues.map(issue => ({
      path: issue.path.join('.'),
      message: issue.message,
    }))
    for (const issue of displayIssues) {
      delete candidate[String(issue.path[0])]
    }
    const retried = PluginManifestSchema().safeParse(candidate)
    if (retried.success) {
      const ignoredFields = Array.from(
        new Set(displayNotes.map(n => n.path.split('.')[0]!)),
      )
      return {
        ok: true,
        manifest: retried.data,
        ignoredFields,
        displayNotes,
      }
    }
    return {
      ok: false,
      errors: [
        ...retried.error.issues.map(err =>
          err.path.length > 0
            ? `${err.path.join('.')}: ${err.message}`
            : err.message,
        ),
        ...displayNotes.map(n =>
          n.path ? `${n.path}: ${n.message}` : n.message,
        ),
      ],
    }
  }

  return {
    ok: false,
    errors: initial.error.issues.map(err =>
      err.path.length > 0
        ? `${err.path.join('.')}: ${err.message}`
        : err.message,
    ),
  }
}

export async function loadPluginManifestWithDiagnostics(
  manifestPath: string,
  pluginName: string,
  source: string,
): Promise<{
  manifest: PluginManifest
  ignoredFields: string[]
}> {
  if (!(await pathExists(manifestPath))) {
    return {
      manifest: {
        name: pluginName,
        description: `Plugin from ${source}`,
      },
      ignoredFields: [],
    }
  }

  try {
    const content = await readFile(manifestPath, { encoding: 'utf-8' })
    const parsedJson = jsonParse(stripBOM(content))
    const result = parsePluginManifestLenient(parsedJson)

    if (result.ok) {
      for (const note of result.displayNotes) {
        const topField = note.path.split('.')[0] ?? note.path
        logForDebugging(
          `Plugin ${pluginName}: ignored "${topField}" in plugin.json (${note.path}: ${note.message}); the plugin still loads`,
          { level: 'warn' },
        )
      }
      return {
        manifest: result.manifest,
        ignoredFields: result.ignoredFields,
      }
    }

    const errors = result.errors.join(', ')

    logForDebugging(
      `Plugin ${pluginName} has an invalid manifest file at ${manifestPath}. Validation errors: ${errors}`,
      { level: 'error' },
    )

    throw new Error(
      `Plugin ${pluginName} has an invalid manifest file at ${manifestPath}.\n\nValidation errors: ${errors}`,
    )
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('invalid manifest file')
    ) {
      throw error
    }

    const errorMsg = errorMessage(error)

    logForDebugging(
      `Plugin ${pluginName} has a corrupt manifest file at ${manifestPath}. Parse error: ${errorMsg}`,
      { level: 'error' },
    )

    throw new Error(
      `Plugin ${pluginName} has a corrupt manifest file at ${manifestPath}.\n\nJSON parse error: ${errorMsg}`,
    )
  }
}

export async function loadPluginManifest(
  manifestPath: string,
  pluginName: string,
  source: string,
): Promise<PluginManifest> {
  const { manifest } = await loadPluginManifestWithDiagnostics(
    manifestPath,
    pluginName,
    source,
  )
  return manifest
}

/**
 * Type predicate: check if a value is a non-null, non-array object (i.e., a record).
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
