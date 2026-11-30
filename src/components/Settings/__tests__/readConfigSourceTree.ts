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
 * Concatenates `src/components/Settings/Config.tsx` and its extracted acyclic
 * submodules under `src/components/Settings/config/` for source-scanning tests.
 */
export function readConfigSourceTree(): string {
  return [
    readFileSync(join(REPO_ROOT, 'src/components/Settings/Config.tsx'), 'utf8'),
    ...readDirTsFiles(join(REPO_ROOT, 'src/components/Settings/config')),
  ].join('\n')
}
