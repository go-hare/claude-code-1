/**
 * Official initBundledWorkflows (2.1.207 yOy → IDd + CDd).
 * Registers product-shipped named workflows into the engine registry so
 * Workflow({ name }) works without a project file.
 *
 * - deep-research (IDd): public, self-contained research harness
 * - code-review (CDd): hidden — launched by /code-review skill at high/xhigh/max
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerBundledWorkflow } from '@claude-code/workflow-engine'
import { distRoot } from '../../utils/distRoot.js'
import { embedBundledWorkflow } from './embedMacro.js' with { type: 'macro' }

const codeReviewEmbedded = embedBundledWorkflow('code-review.js')
const deepResearchEmbedded = embedBundledWorkflow('deep-research.js')

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url))

export function resolveBundledWorkflowPath(filename: string): string {
  const localPath = join(CURRENT_DIR, filename)
  if (existsSync(localPath)) return localPath
  const distPath = join(distRoot, 'workflow', 'bundled', filename)
  if (existsSync(distPath)) return distPath
  const execDir = dirname(process.execPath)
  const execDirPath = join(execDir, 'workflow', 'bundled', filename)
  if (existsSync(execDirPath)) return execDirPath
  const pkgRootPath = join(dirname(execDir), 'workflow', 'bundled', filename)
  if (existsSync(pkgRootPath)) return pkgRootPath
  return join(distRoot, 'src', 'workflow', 'bundled', filename)
}

function loadBundledWorkflowSource(
  filename: string,
  embedded: string,
): string | null {
  if (typeof embedded === 'string' && embedded.length > 0) {
    return embedded
  }
  const resolved = resolveBundledWorkflowPath(filename)
  if (!existsSync(resolved)) {
    return null
  }
  return readFileSync(resolved, 'utf-8')
}

let initialized = false

export function initBundledWorkflows(): void {
  if (initialized) return

  const deepResearchScript = loadBundledWorkflowSource(
    'deep-research.js',
    deepResearchEmbedded,
  )
  const codeReviewScript = loadBundledWorkflowSource(
    'code-review.js',
    codeReviewEmbedded,
  )

  if (deepResearchScript !== null) {
    registerBundledWorkflow('deep-research', deepResearchScript, {
      hidden: true,
    })
  }
  if (codeReviewScript !== null) {
    registerBundledWorkflow('code-review', codeReviewScript, { hidden: true })
  }
  if (deepResearchScript !== null && codeReviewScript !== null) {
    initialized = true
  }
}

/** Test helper. */
export function __resetBundledWorkflowsInitForTests(): void {
  initialized = false
}
