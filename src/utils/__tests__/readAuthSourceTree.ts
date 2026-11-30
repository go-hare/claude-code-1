import { readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const AUTH_SUBMODULE_DIR = join(REPO_ROOT, 'src/utils/auth')

function readDirTsFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter(f => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'))
    .sort()
    .map(f => readFileSync(join(dir, f), 'utf8'))
}

/**
 * Concatenates `src/utils/auth.ts` and its extracted acyclic submodules under
 * `src/utils/auth/` for whole-tree source-scanning tests.
 */
export function readAuthSourceTree(): string {
  return [
    readFileSync(join(REPO_ROOT, 'src/utils/auth.ts'), 'utf8'),
    ...readDirTsFiles(AUTH_SUBMODULE_DIR),
  ].join('\n')
}

/**
 * Reads a single owning submodule under `src/utils/auth/` for sliced or
 * ordering-sensitive source-scanning assertions (prevents `.slice()` / `indexOf`
 * checks from bleeding across concatenated files).
 */
export function readAuthSubmodule(filename: string): string {
  return readFileSync(join(AUTH_SUBMODULE_DIR, filename), 'utf8')
}
