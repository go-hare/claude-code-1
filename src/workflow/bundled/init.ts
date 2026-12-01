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

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url))

function resolveBundledWorkflowPath(filename: string): string {
  const localPath = join(CURRENT_DIR, filename)
  if (existsSync(localPath)) return localPath
  const distPath = join(distRoot, 'workflow', 'bundled', filename)
  if (existsSync(distPath)) return distPath
  return join(distRoot, 'src', 'workflow', 'bundled', filename)
}

// Process-global flag matching the process-global `bundled` map inside
// `@claude-code/workflow-engine` so bundled workflows are only read and
// registered once per process rather than re-reading disk per ALS host.
let initialized = false

export function initBundledWorkflows(): void {
  if (initialized) return
  initialized = true

  // densable 2.1.218 #29: /deep-research is user-slash only. Keep the workflow
  // resolvable by name (skill expands to Workflow({name:'deep-research'})),
  // but hide it from the default model-facing list so the model does not
  // proactively pick it the way it could a public named workflow.
  registerBundledWorkflow(
    'deep-research',
    readFileSync(resolveBundledWorkflowPath('deep-research.js'), 'utf-8'),
    { hidden: true },
  )

  // Official CDd: pyo(..., { hidden: true }) — skill-launched only.
  registerBundledWorkflow(
    'code-review',
    readFileSync(resolveBundledWorkflowPath('code-review.js'), 'utf-8'),
    { hidden: true },
  )
}

/** Test helper. */
export function __resetBundledWorkflowsInitForTests(): void {
  initialized = false
}
