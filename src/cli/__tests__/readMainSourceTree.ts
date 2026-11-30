import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

function readDirTsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
    .sort()
    .map(f => readFileSync(join(dir, f), 'utf8'))
}

/**
 * Concatenates `src/main.tsx` and its extracted acyclic submodules under
 * `src/cli/main/` and `src/cli/commands/` for source-scanning tests.
 */
export function readMainSourceTree(): string {
  return [
    readFileSync(join(REPO_ROOT, 'src/main.tsx'), 'utf8'),
    ...readDirTsFiles(join(REPO_ROOT, 'src/cli/main')),
    ...readDirTsFiles(join(REPO_ROOT, 'src/cli/commands')),
  ].join('\n')
}
