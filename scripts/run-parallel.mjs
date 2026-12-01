import { spawn } from 'node:child_process'
import { constants } from 'node:os'

const scripts = process.argv.slice(2)
if (scripts.length === 0) {
  process.exit(0)
}

const results = await Promise.all(
  scripts.map(
    script =>
      new Promise(resolve => {
        const child = spawn(process.execPath, [script], {
          stdio: 'inherit',
          shell: false,
        })
        child.on('error', err => {
          console.error(
            `[run-parallel] Failed to spawn ${script}: ${err.message}`,
          )
          resolve(1)
        })
        child.on('close', (code, signal) => {
          if (signal) {
            const signum = constants.signals[signal] ?? 0
            resolve(signum ? 128 + signum : 1)
            return
          }
          resolve(code ?? 1)
        })
      }),
  ),
)

const firstFailure = results.find(code => code !== 0)
process.exit(firstFailure ?? 0)
