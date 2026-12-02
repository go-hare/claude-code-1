import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Bun compile-time macro that embeds a bundled workflow DSL script as a string
 * literal into dev, bundled, and standalone `--compile` builds.
 *
 * Using `with { type: 'macro' }` instead of `import ... from './*.js' with { type: 'text' }`
 * avoids Bun 1.3.x's CJS `require()` bug where `with { type: 'text' }` on `.js`
 * is dropped and `code-review.js` is parsed as an ESM module (failing on its
 * top-level workflow `return` statements).
 */
export function embedBundledWorkflow(filename: string): string {
  return readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), filename),
    'utf-8',
  )
}
