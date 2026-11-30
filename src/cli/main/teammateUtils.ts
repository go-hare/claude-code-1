// Lazy require to avoid circular dependency: teammate.ts -> AppState.tsx -> ...
export function getTeammateUtils(): typeof import('../../utils/teammate.js') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../utils/teammate.js') as typeof import('../../utils/teammate.js')
}
