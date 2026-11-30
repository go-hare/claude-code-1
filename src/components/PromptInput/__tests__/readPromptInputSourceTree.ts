import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '../../../..')

function readDirTsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
    .sort()
    .map(f => readFileSync(join(dir, f), 'utf8'))
}

/**
 * Concatenates `src/components/PromptInput/PromptInput.tsx` and its extracted
 * acyclic submodules under `src/components/PromptInput/promptInput/` for
 * source-scanning tests.
 */
export function readPromptInputSourceTree(): string {
  return [
    readFileSync(
      join(REPO_ROOT, 'src/components/PromptInput/PromptInput.tsx'),
      'utf8',
    ),
    ...readDirTsFiles(
      join(REPO_ROOT, 'src/components/PromptInput/promptInput'),
    ),
  ].join('\n')
}
