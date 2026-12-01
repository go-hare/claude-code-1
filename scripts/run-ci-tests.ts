#!/usr/bin/env bun
/**
 * 全库隔离测试分片执行器（100% 覆盖保障）
 *
 * Bun 的 `mock.module()` 为进程全局，因此按子系统拆分为独立 Bun 进程执行，
 * 并通过 LPT 贪心均衡分配到 N 个 CI matrix shard。
 *
 * 与硬编码目录清单相比，动态扫描保证：
 *   1. 自动覆盖 `src/`、`packages/`、`tests/`、`scripts/` 下 100% 的测试文件（0 遗漏、0 重复）
 *   2. 显式传入 `./` 锚定的文件路径，杜绝 Bun 子串过匹配（如 `src/__tests__/` 误匹配 `packages/`）
 *      以及 Linux glibc locale glob 排序差异
 *
 * 用法：
 *   bun run scripts/run-ci-tests.ts --dry-run --total-shards=4
 *   bun run scripts/run-ci-tests.ts --shard=1/4
 *   bun run scripts/run-ci-tests.ts --shard=2/4 --randomize
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SCAN_ROOTS = ['src', 'packages', 'tests', 'scripts'] as const
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  '.claude',
  'coverage',
])
const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|js|jsx)$/

type TestBatch = {
  name: string
  files: string[]
}

function walkTestFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        walkTestFiles(full, out)
      }
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(ROOT, full).replaceAll('\\', '/'))
    }
  }
}

function classifyBatch(relPath: string): string {
  const parts = relPath.split('/')
  const [root, second, third] = parts

  if (root === 'tests') {
    return second && parts.length > 2 ? `tests/${second}` : 'tests (root)'
  }

  if (root === 'scripts') {
    return second && parts.length > 2 ? `scripts/${second}` : 'scripts (root)'
  }

  if (root === 'packages') {
    if (second?.startsWith('@') && third) {
      return `packages/${second}/${third}`
    }
    return second ? `packages/${second}` : 'packages (root)'
  }

  if (root === 'src') {
    if (parts.length === 2) {
      return 'src (root)'
    }
    if (second === 'utils') {
      if (parts.length === 3) {
        return 'src/utils (root)'
      }
      if (third === '__tests__' && parts.length === 4) {
        const firstChar = basename(relPath)[0]?.toLowerCase() ?? ''
        if (
          (firstChar >= '0' && firstChar <= '9') ||
          (firstChar >= 'a' && firstChar <= 'd')
        ) {
          return 'src/utils/__tests__/[A-D]'
        }
        if (firstChar >= 'e' && firstChar <= 'l') {
          return 'src/utils/__tests__/[E-L]'
        }
        if (firstChar >= 'm' && firstChar <= 'r') {
          return 'src/utils/__tests__/[M-R]'
        }
        return 'src/utils/__tests__/[S-Z]'
      }
      return `src/utils/${third}`
    }
    if (second === 'services') {
      if (parts.length === 3) {
        return 'src/services (root)'
      }
      return `src/services/${third}`
    }
    return `src/${second}`
  }

  return root ?? 'other'
}

function buildBatches(): { totalFiles: number; batches: TestBatch[] } {
  const allFiles: string[] = []
  for (const r of SCAN_ROOTS) {
    walkTestFiles(join(ROOT, r), allFiles)
  }
  allFiles.sort()

  const grouped = new Map<string, string[]>()
  for (const file of allFiles) {
    const batch = classifyBatch(file)
    const list = grouped.get(batch)
    if (list) {
      list.push(file)
    } else {
      grouped.set(batch, [file])
    }
  }

  const batches: TestBatch[] = [...grouped.entries()]
    .map(([name, files]) => ({ name, files: files.sort() }))
    .sort((a, b) => a.name.localeCompare(b.name))

  // Self-check: 100% coverage, 0 duplicates
  const seen = new Set<string>()
  for (const b of batches) {
    for (const f of b.files) {
      if (seen.has(f)) {
        throw new Error(`Duplicate test file in batch plan: ${f}`)
      }
      seen.add(f)
    }
  }
  if (seen.size !== allFiles.length) {
    throw new Error(
      `Batch coverage mismatch: covered ${seen.size} of ${allFiles.length} test files`,
    )
  }

  return { totalFiles: allFiles.length, batches }
}

function assignShards(
  batches: TestBatch[],
  totalShards: number,
): TestBatch[][] {
  const shards: TestBatch[][] = Array.from({ length: totalShards }, () => [])
  const weights = new Array<number>(totalShards).fill(0)

  // LPT greedy bin-packing by descending file count (tie-break deterministically by name)
  const ordered = [...batches].sort(
    (a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name),
  )

  for (const batch of ordered) {
    let minIdx = 0
    for (let i = 1; i < totalShards; i++) {
      if ((weights[i] ?? 0) < (weights[minIdx] ?? 0)) {
        minIdx = i
      }
    }
    shards[minIdx]!.push(batch)
    weights[minIdx] = (weights[minIdx] ?? 0) + batch.files.length
  }

  for (const shard of shards) {
    shard.sort((a, b) => a.name.localeCompare(b.name))
  }
  return shards
}

function parseArgs(): {
  shardIndex: number
  totalShards: number
  dryRun: boolean
  randomize: boolean
  seed?: string
} {
  let shardIndex = 1
  let totalShards = 1
  let dryRun = false
  let randomize = false
  let seed: string | undefined

  for (const arg of process.argv.slice(2)) {
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--randomize') {
      randomize = true
    } else if (arg.startsWith('--seed=')) {
      seed = arg.slice('--seed='.length)
    } else if (arg.startsWith('--total-shards=')) {
      totalShards = Number.parseInt(arg.slice('--total-shards='.length), 10)
    } else if (arg.startsWith('--shard=')) {
      const [idxStr, totalStr] = arg.slice('--shard='.length).split('/')
      shardIndex = Number.parseInt(idxStr ?? '', 10)
      totalShards = Number.parseInt(totalStr ?? '', 10)
    }
  }

  if (
    !Number.isInteger(totalShards) ||
    totalShards < 1 ||
    !Number.isInteger(shardIndex) ||
    shardIndex < 1 ||
    shardIndex > totalShards
  ) {
    console.error(
      `Invalid shard specification: shard=${shardIndex}/${totalShards}`,
    )
    process.exit(2)
  }

  return { shardIndex, totalShards, dryRun, randomize, seed }
}

function main(): void {
  const { shardIndex, totalShards, dryRun, randomize, seed } = parseArgs()
  const { totalFiles, batches } = buildBatches()
  const shards = assignShards(batches, totalShards)

  if (dryRun) {
    console.log(
      `全库测试分片计划 — 总文件 ${totalFiles} 个 · 隔离批次 ${batches.length} 个 · Shards ${totalShards} 路`,
    )
    for (let i = 0; i < shards.length; i++) {
      const shard = shards[i]!
      const fileCount = shard.reduce((acc, b) => acc + b.files.length, 0)
      console.log(
        `\n[Shard ${i + 1}/${totalShards}] ${shard.length} 批次 · ${fileCount} 文件`,
      )
      for (const b of shard) {
        console.log(`  - ${b.name} (${b.files.length})`)
      }
    }
    return
  }

  const targetShard = shards[shardIndex - 1]!
  const shardFiles = targetShard.reduce((acc, b) => acc + b.files.length, 0)
  console.log(
    `=== Running CI Test Shard ${shardIndex}/${totalShards}: ${targetShard.length} batches, ${shardFiles}/${totalFiles} files ===`,
  )

  const failures: Array<{ name: string; status: number | null }> = []
  const startAll = Date.now()

  for (const batch of targetShard) {
    const args = ['test']
    if (randomize) args.push('--randomize')
    if (seed) args.push('--seed', seed)
    for (const file of batch.files) {
      args.push(`./${file}`)
    }

    console.log(`\n=== [${batch.name}] (${batch.files.length} files) ===`)
    const t0 = Date.now()
    const res = spawnSync(process.execPath, args, {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    })
    const secs = ((Date.now() - t0) / 1000).toFixed(1)
    if (res.status !== 0) {
      console.error(
        `✗ FAILED [${batch.name}] exit=${res.status ?? 'signal'} (${secs}s)`,
      )
      failures.push({ name: batch.name, status: res.status })
    } else {
      console.log(`✓ PASS [${batch.name}] (${secs}s)`)
    }
  }

  const totalSecs = ((Date.now() - startAll) / 1000).toFixed(1)
  if (failures.length > 0) {
    console.error(
      `\nShard ${shardIndex}/${totalShards} FAILED (${failures.length}/${targetShard.length} batches failed in ${totalSecs}s):`,
    )
    for (const f of failures) {
      console.error(`  - ${f.name} (exit=${f.status ?? 'signal'})`)
    }
    process.exit(1)
  }

  console.log(
    `\n✓ Shard ${shardIndex}/${totalShards} PASSED (${targetShard.length} batches, ${shardFiles} files in ${totalSecs}s)`,
  )
}

main()
