/**
 * Remediation Lane 4 — End-to-end UI, Commands, Permissions, Diff, Compaction & History tests:
 *  - #329: ConsoleOAuthFlow renders full setup-token on narrow 80-col terminal without clipping
 *  - #489: src/utils/theme.ts darkTheme subagent colors match >= 4.5:1 WCAG AA contrast
 *  - #117: /doctor prompt-audit self-contained prompt with no dangling shared/prompt-audit.md reference
 *  - #514/#490: PostTurnBlockedActionCard honors canAlwaysAllow: false (never persists to localSettings)
 *  - #451: MarkdownTable keeps column widths latched when streamed flips from true to false
 *  - #221: DiffDialog turnDiffToDiffData counts new-file lines without trailing blank line over-count
 *  - #341/#495: /code-review formatForegroundForkResult hides nit/pre_existing by default and honors flags
 *  - #140: LocalShellTask enqueueShellNotification populates sandboxBlockedSiteCount from blocked hosts
 *  - #90: stats.ts aggregateDeduplicatedUsageStats deduplicates repeated message/request IDs
 *  - #185 & #453: onSessionSwitch resets IdleCompactionRunner baseline & arrow history browse state
 *  - #352: ScrollKeybindingHandler isWheelScrollAccelerationEnabled defaults false in Apple_Terminal/Ghostty/Rex
 *  - #19/#20/#22: AttachmentMessage goal_status unfinished stats & doctorDiagnostic trust check
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import { Box, Ink, Text } from '@anthropic/ink'
import { regenerateSessionId } from '../../bootstrap/state.js'
import { codeReview } from '../../commands/codeReview.js'
import {
  getArrowHistoryBrowseState,
  resetArrowHistoryBrowseState,
} from '../../hooks/useArrowKeyHistory.js'
import { getIdleCompactionRunner } from '../../screens/repl/idleCompaction.js'
import {
  DOCTOR_PROMPT_AUDIT_INSTRUCTIONS,
  registerDoctorSkill,
} from '../../skills/bundled/doctor.js'
import { getBundledSkills } from '../../skills/bundledSkills.js'
import { enqueueShellNotification } from '../../tasks/LocalShellTask/LocalShellTask.js'
import type { LocalShellTaskState } from '../../tasks/LocalShellTask/guards.js'
import { detectSlowBareShellStartupWarning } from '../../utils/doctorDiagnostic.js'
import {
  enqueueBlockedSandboxSiteOffer,
  resetBlockedActionOffersForTesting,
} from '../../utils/permissions/blockedActionOffer.js'
import { aggregateDeduplicatedUsageStats } from '../../utils/stats.js'
import { createTaskRegistry } from '../../utils/taskRegistry.js'
import { getTheme } from '../../utils/theme.js'
import { formatSetupTokenForTerminal } from '../ConsoleOAuthFlow.js'
import { MarkdownTable } from '../MarkdownTable.js'
import { isWheelScrollAccelerationEnabled } from '../ScrollKeybindingHandler.js'
import { turnDiffToDiffData } from '../diff/DiffDialog.js'
import { AttachmentMessage } from '../messages/AttachmentMessage.js'
import {
  buildPostTurnBlockedApprovalEffect,
  formatAutoModeBlockedCardLines,
} from '../permissions/PostTurnBlockedActionCard.js'

function parseRgb(color: string): [number, number, number] {
  const m = color.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/)
  if (!m) throw new Error(`Expected rgb(...) color, got ${color}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = rgb.map(toLin) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(parseRgb(fg))
  const l2 = relativeLuminance(parseRgb(bg))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function makeTtyStdout(columns = 80, rows = 24) {
  const chunks: string[] = []
  const stdout = new PassThrough() as PassThrough & {
    columns: number
    rows: number
    isTTY: boolean
    chunks: string[]
  }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = true
  stdout.chunks = chunks
  stdout.on('data', (d: Buffer) => chunks.push(d.toString('utf8')))
  return stdout
}

function makeTtyStdin() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    isRaw: boolean
    setRawMode: (raw: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.isRaw = true
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw
  }
  stdin.ref = () => {}
  stdin.unref = () => {}
  return stdin
}

function readInkScreenLines(ink: Ink): string[] {
  const frame = (
    ink as unknown as {
      frontFrame: {
        screen: {
          width: number
          height: number
          charPool: { get: (id: number) => string }
          cells: Uint32Array
        }
      }
    }
  ).frontFrame
  const { width, height, cells, charPool } = frame.screen
  const lines: string[] = []
  for (let y = 0; y < height; y++) {
    let line = ''
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 2
      const word0 = cells[idx] ?? 0
      const charId = word0 & 0x3fffff
      const cellWidth = (word0 >>> 30) & 3
      if (cellWidth === 2) continue // SpacerTail
      line += charId === 0 ? ' ' : (charPool.get(charId) ?? ' ')
    }
    lines.push(line.trimEnd())
  }
  return lines
}

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, val: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
}

afterEach(() => {
  resetBlockedActionOffersForTesting()
  resetArrowHistoryBrowseState()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
})

describe('Rem-4 UI — #329 setup-token narrow terminal visibility without truncation', () => {
  test('108-char OAuth setup-token renders every character on 80-col terminal via soft-wrapped <Text>', () => {
    const longToken = `sk-ant-oat01-${'A1B2C3D4E5'.repeat(9)}XYZ99`
    expect(longToken.length).toBeGreaterThan(100)

    const stdout = makeTtyStdout(80, 24)
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout(80, 24)
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    try {
      ink.render(
        React.createElement(
          Box,
          { flexDirection: 'column', width: 80 },
          React.createElement(
            Text,
            { color: 'warning', wrap: 'wrap' },
            formatSetupTokenForTerminal(longToken),
          ),
        ),
      )
      ink.onRender()
      const plain = readInkScreenLines(ink).join('').replace(/\s+/g, '')
      expect(plain).toContain(longToken)
      expect(plain).toContain('XYZ99')
    } finally {
      ink.unmount()
    }
  })
})

describe('Rem-4 UI — #489 src/utils/theme.ts darkTheme subagent colors', () => {
  test('all 8 darkTheme *_FOR_SUBAGENTS_ONLY entries meet >= 4.5:1 on #1e1e1e', () => {
    const dark = getTheme('dark')
    const keys = [
      'red_FOR_SUBAGENTS_ONLY',
      'blue_FOR_SUBAGENTS_ONLY',
      'green_FOR_SUBAGENTS_ONLY',
      'yellow_FOR_SUBAGENTS_ONLY',
      'purple_FOR_SUBAGENTS_ONLY',
      'orange_FOR_SUBAGENTS_ONLY',
      'pink_FOR_SUBAGENTS_ONLY',
      'cyan_FOR_SUBAGENTS_ONLY',
    ] as const
    for (const k of keys) {
      expect(contrastRatio(dark[k], 'rgb(30,30,30)')).toBeGreaterThanOrEqual(
        4.5,
      )
    }
  })
})

describe('Rem-4 UI — #117 /doctor prompt-audit self-contained rubric', () => {
  test('prompt-audit returns self-contained rubric without dangling shared/prompt-audit.md reference', async () => {
    expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).toContain('CLAUDE.md')
    expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).toContain('memory directory')
    expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).toContain('sacrifice grammar')
    expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).not.toContain(
      'shared/prompt-audit.md',
    )
    expect(DOCTOR_PROMPT_AUDIT_INSTRUCTIONS).not.toContain(
      'Subcommands table above',
    )

    registerDoctorSkill()
    const doctor = getBundledSkills().find(s => s.name === 'doctor')
    expect(doctor?.type).toBe('prompt')
    if (doctor?.type !== 'prompt') return
    const blocks = await doctor.getPromptForCommand('prompt-audit', {} as never)
    const prompt = blocks.map(b => ('text' in b ? b.text : '')).join('\n')
    expect(prompt).toContain('Blanket writing-style rules')
    expect(prompt).not.toContain('shared/prompt-audit.md')
  })
})

describe('Rem-4 UI — #514/#490 PostTurnBlockedActionCard canAlwaysAllow enforcement', () => {
  test('buildPostTurnBlockedApprovalEffect never persists to localSettings when canAlwaysAllow is false', () => {
    const baseOffer = {
      kind: 'auto_mode_action' as const,
      id: 'offer-1',
      toolName: 'Bash',
      command: 'rm -rf /tmp/foo',
      reason: 'destructive',
      canAlwaysAllow: false,
      canAllowForSession: false,
      isCompoundWithPipeOrAnd: false,
      createdAt: Date.now(),
    }
    const deniedPersist = buildPostTurnBlockedApprovalEffect(
      baseOffer,
      'always',
    )
    expect(deniedPersist.persistToSettings).toBe(false)
    expect(deniedPersist.permissionUpdate).toBeUndefined()

    const sessionOnlyOffer = { ...baseOffer, canAllowForSession: true }
    const downgraded = buildPostTurnBlockedApprovalEffect(
      sessionOnlyOffer,
      'always',
    )
    expect(downgraded.persistToSettings).toBe(false)
    expect(downgraded.permissionUpdate?.destination).toBe('session')

    const lines = formatAutoModeBlockedCardLines(baseOffer)
    expect(lines.shortcutLine).not.toContain('ctrl+x y')
  })
})

describe('Rem-4 UI — #451 MarkdownTable post-stream width latch', () => {
  test('keeps locked widths after streamed flips from true to false on tall tables', () => {
    setEnv('CLAUDE_CODE_NO_FLICKER', '0')
    const stdout = makeTtyStdout(60, 12)
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout(60, 12)
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    const mkToken = (lastCell: string) => ({
      type: 'table' as const,
      raw: '',
      align: ['left' as const, 'left' as const],
      header: [
        {
          text: 'ColA',
          header: true,
          align: 'left' as const,
          tokens: [{ type: 'text' as const, raw: 'ColA', text: 'ColA' }],
        },
        {
          text: 'ColB',
          header: true,
          align: 'left' as const,
          tokens: [{ type: 'text' as const, raw: 'ColB', text: 'ColB' }],
        },
      ],
      rows: Array.from({ length: 6 }, (_, i) => [
        {
          text: `a${i}`,
          header: false,
          align: 'left' as const,
          tokens: [{ type: 'text' as const, raw: `a${i}`, text: `a${i}` }],
        },
        {
          text: i === 5 ? lastCell : `b${i}`,
          header: false,
          align: 'left' as const,
          tokens: [
            {
              type: 'text' as const,
              raw: i === 5 ? lastCell : `b${i}`,
              text: i === 5 ? lastCell : `b${i}`,
            },
          ],
        },
      ]),
    })

    try {
      ink.render(
        React.createElement(MarkdownTable, {
          token: mkToken('short'),
          highlight: null,
          streamed: true,
        }),
      )
      ink.onRender()
      const firstHeaderLine =
        readInkScreenLines(ink).find(l => l.includes('ColA')) ?? ''

      // Now streaming finishes and a wider cell arrives — column widths MUST stay latched
      ink.render(
        React.createElement(MarkdownTable, {
          token: mkToken('very_long_final_cell_value_that_would_reflow'),
          highlight: null,
          streamed: false,
        }),
      )
      ink.onRender()
      const secondHeaderLine =
        readInkScreenLines(ink).find(l => l.includes('ColA')) ?? ''
      expect(firstHeaderLine.length).toBeGreaterThan(0)
      expect(secondHeaderLine).toBe(firstHeaderLine)
    } finally {
      ink.unmount()
    }
  })
})

describe('Rem-4 Commands & Wiring — /code-review, LocalShellTask, /diff, /usage, resets, wheel accel & P2s', () => {
  test('#341/#495 /code-review formatForegroundForkResult hides nit/pre_existing by default and honors flags', () => {
    const payload = JSON.stringify([
      {
        summary: 'Real bug: Null deref',
        severity: 'high',
        category: 'bug',
        file: 'a.ts',
        line: 10,
      },
      {
        summary: 'Minor style nit: Spacing',
        severity: 'nit',
        category: 'style',
        file: 'a.ts',
        line: 20,
      },
      {
        summary: 'Old issue: Pre-existing',
        severity: 'pre_existing',
        category: 'maintainability',
        file: 'b.ts',
        line: 5,
      },
    ])

    const defaultFormatted = codeReview.formatForegroundForkResult(payload, {
      args: '',
      model: 'claude-opus-5-6',
    })
    expect(defaultFormatted).toContain('Real bug')
    expect(defaultFormatted).not.toContain('Minor style nit')
    expect(defaultFormatted).not.toContain('Old issue')

    const withFlags = codeReview.formatForegroundForkResult(payload, {
      args: '--include-nits --include-pre-existing',
      model: 'claude-opus-5-6',
    })
    expect(withFlags).toContain('Real bug')
    expect(withFlags).toContain('Minor style nit')
    expect(withFlags).toContain('Old issue')
  })

  test('#140 enqueueShellNotification populates sandboxBlockedSiteCount from blocked hosts', async () => {
    const toolUseId = 'toolu_bg_sandbox_test'
    enqueueBlockedSandboxSiteOffer({ toolUseId, host: 'blocked-a.example' })
    enqueueBlockedSandboxSiteOffer({ toolUseId, host: 'blocked-b.example' })

    const tasks: Record<string, LocalShellTaskState> = {
      'bg-task-1': {
        id: 'bg-task-1',
        type: 'local_bash',
        status: 'completed',
        description: 'curl blocked hosts',
        command: 'curl https://blocked-a.example',
        startTime: Date.now(),
        outputFile: '/tmp/bg-task-1.out',
        outputOffset: 0,
        notified: false,
        shellCommand: null,
        completionStatusSentInAttachment: false,
        lastReportedTotalLines: 0,
        isBackgrounded: true,
      },
    }
    const registry = createTaskRegistry(
      () => ({ tasks }) as never,
      updater => {
        const next = updater({ tasks } as never) as {
          tasks: Record<string, LocalShellTaskState>
        }
        Object.assign(tasks, next.tasks)
      },
    )

    const notif = await enqueueShellNotification(
      'bg-task-1',
      'curl blocked hosts',
      'completed',
      1,
      registry,
      toolUseId,
    )
    expect(tasks['bg-task-1']?.sandboxBlockedSiteCount).toBe(2)
    expect(notif?.summary ?? '').toContain('2')
  })

  test('#221 turnDiffToDiffData uses countFileLinesWithoutTrailingBlank for new files', () => {
    const diff = turnDiffToDiffData({
      turnIndex: 0,
      userPromptPreview: 'create new.ts',
      timestamp: new Date().toISOString(),
      stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 0 },
      files: new Map([
        [
          'new.ts',
          {
            filePath: 'new.ts',
            linesAdded: 3,
            linesRemoved: 0,
            isNewFile: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 0,
                newStart: 1,
                newLines: 3,
                lines: ['+line1', '+line2', '+'],
              },
            ],
          },
        ],
      ]),
    })
    expect(diff.files[0]?.linesAdded).toBe(2)
    expect(diff.stats?.linesAdded).toBe(2)
  })

  test('#90 aggregateDeduplicatedUsageStats counts duplicate message IDs once', () => {
    const totals = aggregateDeduplicatedUsageStats([
      {
        message: {
          id: 'msg_dup_1',
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 20,
          },
        },
      },
      {
        message: {
          id: 'msg_dup_1',
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 20,
          },
        },
      },
      {
        message: {
          id: 'msg_unique_2',
          usage: {
            input_tokens: 30,
            output_tokens: 10,
            cache_read_input_tokens: 5,
          },
        },
      },
    ])
    expect(totals.responseCount).toBe(2)
    expect(totals.inputTokens).toBe(130)
    expect(totals.outputTokens).toBe(60)
    expect(totals.cacheReadInputTokens).toBe(25)
  })

  test('#185 & #453 session switch resets IdleCompactionRunner baseline and arrow history browse state', () => {
    const runner = getIdleCompactionRunner()
    runner.recordCompactionSizes({
      tokensBefore: 250_000,
      tokensAfter: 120_000,
    })
    const browse = getArrowHistoryBrowseState()
    browse.historyIndex = 4
    browse.lastRecalledValue = 'prev command'

    regenerateSessionId()

    expect(getArrowHistoryBrowseState().historyIndex).toBe(0)
    expect(getArrowHistoryBrowseState().lastRecalledValue).toBeNull()
    const internalRunner = runner as unknown as {
      lastCompactedTokensAfter?: number
      lastCompactionSavedTokens?: number
    }
    expect(internalRunner.lastCompactedTokensAfter).toBeUndefined()
    expect(internalRunner.lastCompactionSavedTokens).toBeUndefined()
  })

  test('#352 isWheelScrollAccelerationEnabled defaults false in Terminal.app, Ghostty, and Rex', () => {
    setEnv('TERM_PROGRAM', 'Apple_Terminal')
    setEnv('TERM', 'xterm-256color')
    expect(isWheelScrollAccelerationEnabled()).toBe(false)

    setEnv('TERM_PROGRAM', 'ghostty')
    expect(isWheelScrollAccelerationEnabled()).toBe(false)

    setEnv('TERM_PROGRAM', 'Rex')
    expect(isWheelScrollAccelerationEnabled()).toBe(false)
  })

  test('P2 #19 AttachmentMessage goal_status unfinished shows duration/turns/tokens stats', () => {
    const stdout = makeTtyStdout(100, 10)
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout(100, 10)
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    try {
      ink.render(
        React.createElement(AttachmentMessage, {
          attachment: {
            type: 'goal_status',
            met: false,
            unfinished: true,
            condition: 'all tests pass',
            durationMs: 12_000,
            iterations: 3,
            tokens: 4500,
          },
          addMargin: false,
          verbose: false,
        }),
      )
      ink.onRender()
      const plain = readInkScreenLines(ink).join('\n')
      expect(plain).toContain('Goal ended by its own stop rule')
      expect(plain).toContain('3 turns')
      expect(plain).toContain('4.5k tokens')
    } finally {
      ink.unmount()
    }
  })

  test('P2 #22 detectSlowBareShellStartupWarning skips when workspace is untrusted', async () => {
    let measured = false
    const res = await detectSlowBareShellStartupWarning({
      platform: 'macos',
      trusted: false,
      measureOnce: async () => {
        measured = true
        return 9999
      },
    })
    expect(res).toBeNull()
    expect(measured).toBe(false)
  })
})
