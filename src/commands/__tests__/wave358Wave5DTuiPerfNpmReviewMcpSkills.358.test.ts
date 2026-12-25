/**
 * Wave 5D verification tests covering all 16 items from official Claude Code
 * 2.1.346-2.1.358:
 *  - #370: Non-fullscreen scrollback re-emission on API retry / overlay close
 *  - #451: Tall streaming tables column-width stabilization outside fullscreen
 *  - #453: Arrow-key history draft preservation across unmount + stopped prompt images
 *  - #455: No stray space when newline / backslash follows a pasted image
 *  - #532: Early `--channels` message buffering before MCP tools/list completes
 *  - #546: Startup Enter never accidentally accepts fullscreen upsell
 *  - #334: macOS paste reliability (recoverable stdin errors + paste exit guard)
 *  - #492: Fast parallel/cached plugin skill loading without per-skill realpathSync
 *  - #131: npm 7+ requirement with NODE_OPTIONS & cwd preserved for npm plugins
 *  - #253: Desktop notification previews (session name + reply start) + /config toggle
 *  - #341 & #495: /code-review Opus 5.5+/Fable below-max missed bugs & --include-nits/--include-pre-existing
 *  - #624: /code-review shallow clone branch guard (missing merge-base)
 *  - #147 & #519: MCP skills GA + 3P cloud managed disableDirectMcpSkills=false (not -p)
 *  - #658: AWS GovCloud Bedrock fine-grained tool streaming + env=0 disable
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Frame } from '../../../packages/@ant/ink/src/core/frame.js'
import { LogUpdate } from '../../../packages/@ant/ink/src/core/log-update.js'
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  StylePool,
  setCellAt,
} from '../../../packages/@ant/ink/src/core/screen.js'
import {
  isRecoverableStdinError,
  shouldSuppressExitOnInput,
} from '../../../packages/@ant/ink/src/components/App.js'
import { CONFIRM_SELECT_ARM_MS } from '../../components/ConfirmSelect.js'
import {
  FULLSCREEN_UPSELL_ARM_MS,
  FULLSCREEN_UPSELL_DEFAULT_FOCUS,
} from '../../components/FullscreenUpsellDialog.js'
import { stabilizeStreamingTableColumnWidths } from '../../components/MarkdownTable.js'
import { shouldInsertLazySpaceAfterImagePill } from '../../components/PromptInput/utils.js'
import {
  addToHistory,
  clearPendingHistoryEntries,
  getHistory,
} from '../../history.js'
import {
  getArrowHistoryBrowseState,
  resetArrowHistoryBrowseState,
} from '../../hooks/useArrowKeyHistory.js'
import {
  attachEarlyChannelBuffer,
  CHANNEL_MESSAGE_METHOD,
  CHANNEL_PERMISSION_METHOD,
  discardEarlyChannelBuffer,
  drainEarlyChannelMessages,
  drainEarlyChannelPermissions,
} from '../../services/mcp/channelNotification.js'
import {
  extractReplyPreview,
  formatDesktopNotificationPayload,
} from '../../services/notifier.js'
import { isMcpSkillsEnabled } from '../../skills/mcpSkills.js'
import { shouldEnableFineGrainedToolStreaming } from '../../utils/api.js'
import { formatCodeReviewFindings } from '../../utils/codeReviewFormat.js'
import { DEFAULT_GLOBAL_CONFIG } from '../../utils/config/schema.js'
import {
  isGenuineBedrockEndpoint,
  isGovCloudBedrockEndpoint,
} from '../../utils/model/providers.js'
import {
  clearPluginSkillsCache,
  loadSkillsFromDirectory,
  mapWithConcurrency,
} from '../../utils/plugins/loadPluginCommands.js'
import {
  buildNpmPluginExecEnv,
  ensureSupportedNpmVersion,
  MIN_NPM_PLUGIN_MAJOR_VERSION,
  parseNpmMajorVersion,
} from '../../utils/plugins/loader/sourceInstaller.js'
import { SettingsSchema } from '../../utils/settings/types.js'
import {
  buildPrompt,
  getCodeReviewHiddenSeverities,
  parseCodeReviewArgs,
  shouldHideMinorFindingsByDefault,
} from '../codeReview.js'
import {
  detectShallowCloneBranchIssue,
  formatShallowCloneReviewInstructions,
  resolveShallowCloneBranchIssue,
} from '../review/stackBranch.js'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  resetArrowHistoryBrowseState()
  clearPendingHistoryEntries()
  clearPluginSkillsCache()
})

describe('Wave 5D — TUI scrollback, tables, prompt/paste, upsell, macOS paste', () => {
  test('#370 LogUpdate re-emits modified rows above viewport on API retry / overlay close instead of dropping them', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const writeRow = (
      screen: ReturnType<typeof createScreen>,
      y: number,
      ch: string,
    ) => {
      setCellAt(screen, 0, y, {
        char: ch,
        styleId: 0,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }

    const prevScreen = createScreen(10, 25, stylePool, charPool, hyperlinkPool)
    const nextReplaced = createScreen(
      10,
      28,
      stylePool,
      charPool,
      hyperlinkPool,
    )

    // Rows 0..9 unchanged; rows 10..24 had tall overlay / API error text in prev,
    // replaced by new reply lines in next (no shifted window match exists).
    for (let y = 0; y < 25; y++) {
      writeRow(prevScreen, y, y < 10 ? String.fromCharCode(65 + y) : 'E')
    }
    for (let y = 0; y < 28; y++) {
      writeRow(nextReplaced, y, y < 10 ? String.fromCharCode(65 + y) : 'R')
    }

    const prev: Frame = {
      screen: prevScreen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 25, visible: true },
    }
    const next: Frame = {
      screen: nextReplaced,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 28, visible: true },
    }

    const lu = new LogUpdate({ isTTY: true, stylePool })
    // Unmatched scrollback region must only skip the identical prefix (rows 0..9)
    expect(lu.rowsStillInScrollback(prev, next, 20)).toBe(10)
    // Growing render where previously committed row < viewportY changed must full-reset
    const patches = lu.render(prev, next, false)
    expect(patches.some(p => p.type === 'clearTerminal')).toBe(true)
    const emitted = patches
      .filter(p => p.type === 'stdout')
      .map(p => p.content)
      .join('')
    expect(emitted).toContain('R')
  })

  test('#451 stabilizeStreamingTableColumnWidths locks widths outside fullscreen when streaming tall tables', () => {
    const first = stabilizeStreamingTableColumnWidths({
      computedWidths: [10, 20],
      computedNeedsHardWrap: false,
      lockedWidths: null,
      availableWidth: 60,
      numCols: 2,
      shouldLock: true,
    })
    expect(first.nextLockedWidths).toEqual([25, 35])
    expect(first.columnWidths).toEqual([25, 35])

    // Subsequent wider row cannot reflow earlier scrolled-out columns
    const second = stabilizeStreamingTableColumnWidths({
      computedWidths: [40, 20],
      computedNeedsHardWrap: false,
      lockedWidths: first.nextLockedWidths,
      availableWidth: 60,
      numCols: 2,
      shouldLock: true,
    })
    expect(second.columnWidths).toEqual([25, 35])
    expect(second.needsHardWrap).toBe(true)

    // Non-streaming or fullscreen releases lock and uses natural computed widths
    const settled = stabilizeStreamingTableColumnWidths({
      computedWidths: [40, 20],
      computedNeedsHardWrap: false,
      lockedWidths: first.nextLockedWidths,
      availableWidth: 60,
      numCols: 2,
      shouldLock: false,
    })
    expect(settled.columnWidths).toEqual([40, 20])
    expect(settled.nextLockedWidths).toBeNull()
  })

  test('#453 preserves arrow-history draft across PromptInput unmount and restores images on stopped prompt recall', async () => {
    // Part A: session-scoped browse state survives dialog / Ctrl+O unmount
    const browse = getArrowHistoryBrowseState()
    browse.historyIndex = 1
    browse.lastShownHistoryEntry = {
      display: 'half written prompt',
      pastedContents: {},
      mode: 'prompt',
    }
    const afterRemount = getArrowHistoryBrowseState()
    expect(afterRemount.historyIndex).toBe(1)
    expect(afterRemount.lastShownHistoryEntry?.display).toBe(
      'half written prompt',
    )
    resetArrowHistoryBrowseState()
    expect(getArrowHistoryBrowseState().historyIndex).toBe(0)
    expect(getArrowHistoryBrowseState().lastShownHistoryEntry).toBeUndefined()

    // Part B: stopped/submitted prompt with pasted image retains image when recalled via getHistory()
    clearPendingHistoryEntries()
    const imgPayload = {
      id: 1,
      type: 'image' as const,
      content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4',
      mediaType: 'image/png',
      filename: 'screenshot.png',
    }
    addToHistory({
      display: '[Image #1] explain this crash',
      pastedContents: { 1: imgPayload },
    })

    let recalled:
      | {
          display: string
          pastedContents: Record<number, { type: string; content: string }>
        }
      | undefined
    for await (const entry of getHistory({ withClearedDrafts: true })) {
      if (entry.display === '[Image #1] explain this crash') {
        recalled = entry
        break
      }
    }
    expect(recalled).toBeDefined()
    expect(recalled?.pastedContents[1]?.type).toBe('image')
    expect(recalled?.pastedContents[1]?.content).toBe(imgPayload.content)
  })

  test('#455 does not insert a stray space after an image pill when followed by newline or backslash', () => {
    const emptyKey = {
      upArrow: false,
      downArrow: false,
      leftArrow: false,
      rightArrow: false,
      pageDown: false,
      pageUp: false,
      home: false,
      end: false,
      return: false,
      escape: false,
      ctrl: false,
      shift: false,
      tab: false,
      backspace: false,
      delete: false,
      meta: false,
      super: false,
      wheelUp: false,
      wheelDown: false,
      fn: false,
    }
    // Typing text right after `[Image #1]` inserts a separating space
    expect(
      shouldInsertLazySpaceAfterImagePill('h', emptyKey, '[Image #1]'),
    ).toBe(true)
    // After a newline following `[Image #1]`, NO stray space is added
    expect(
      shouldInsertLazySpaceAfterImagePill('h', emptyKey, '[Image #1]\n'),
    ).toBe(false)
    // Typing `\` for `\`+Enter newline right after `[Image #1]` adds NO stray space
    expect(
      shouldInsertLazySpaceAfterImagePill('\\', emptyKey, '[Image #1]'),
    ).toBe(false)
    // Pressing Return / newline key adds NO stray space
    expect(
      shouldInsertLazySpaceAfterImagePill(
        '\n',
        { ...emptyKey, return: true },
        '[Image #1]',
      ),
    ).toBe(false)
  })

  test('#546 startup Enter cannot accidentally accept the fullscreen upsell', () => {
    expect(FULLSCREEN_UPSELL_DEFAULT_FOCUS).toBe('cancel')
    expect(FULLSCREEN_UPSELL_ARM_MS).toBe(CONFIRM_SELECT_ARM_MS)
    const elicitationSrc = readFileSync(
      join(REPO_ROOT, 'src/screens/repl/useReplDialogAndElicitation.ts'),
      'utf8',
    )
    const idx = elicitationSrc.indexOf(
      'if (allowDialogsWithAnimation && showFullscreenUpsell)',
    )
    expect(idx).toBeGreaterThan(-1)
    const block = elicitationSrc.slice(idx, idx + 360)
    expect(block).toContain('if (hasDraft) return undefined')
  })

  test('#334 macOS paste reliability guards recoverable TTY read errors and Ctrl+C inside paste', () => {
    expect(isRecoverableStdinError({ code: 'EAGAIN' })).toBe(true)
    expect(isRecoverableStdinError({ code: 'EWOULDBLOCK' })).toBe(true)
    expect(isRecoverableStdinError({ code: 'EINTR' })).toBe(true)
    expect(isRecoverableStdinError({ code: 'EIO' })).toBe(false)
    expect(isRecoverableStdinError(null)).toBe(false)

    expect(shouldSuppressExitOnInput('\x03', true)).toBe(true)
    expect(shouldSuppressExitOnInput('\x03', false)).toBe(false)
    expect(shouldSuppressExitOnInput('a', true)).toBe(false)

    const appSrc = readFileSync(
      join(REPO_ROOT, 'packages/@ant/ink/src/components/App.tsx'),
      'utf8',
    )
    expect(appSrc).toContain(
      "stdin.addListener('error', this.handleStdinError)",
    )
    expect(appSrc).toContain(
      "stdin.removeListener('error', this.handleStdinError)",
    )
  })
})

describe('Wave 5D — Channels early buffering, plugin perf & npm 7+', () => {
  test('#532 buffers early --channels messages before tools/list completes and drains FIFO', async () => {
    const handlers = new Map<
      string,
      (params: Record<string, unknown>) => Promise<void> | void
    >()
    const fakeClient = {
      setNotificationHandler(
        method: string,
        _schema: unknown,
        handler: (params: Record<string, unknown>) => Promise<void> | void,
      ) {
        handlers.set(method, handler)
      },
    }

    attachEarlyChannelBuffer(fakeClient, 'slack', 2)
    const msgHandler = handlers.get(CHANNEL_MESSAGE_METHOD)
    const permHandler = handlers.get(CHANNEL_PERMISSION_METHOD)
    expect(msgHandler).toBeDefined()
    expect(permHandler).toBeDefined()

    // 3 messages arrive before tools/list finishes (cap=2 drops oldest)
    await msgHandler!({ content: 'first', meta: { user: 'a' } })
    await msgHandler!({ content: 'second', meta: { user: 'b' } })
    await msgHandler!({ content: 'third', meta: { user: 'c' } })
    await permHandler!({ request_id: 'req-1', behavior: 'allow' })

    const drainedMsgs = drainEarlyChannelMessages(fakeClient)
    expect(drainedMsgs.map(m => m.content)).toEqual(['second', 'third'])
    expect(drainEarlyChannelMessages(fakeClient)).toEqual([])

    const drainedPerms = drainEarlyChannelPermissions(fakeClient)
    expect(drainedPerms).toEqual([{ request_id: 'req-1', behavior: 'allow' }])

    // Discarding clears any remaining buffered messages
    await msgHandler!({ content: 'discard-me' })
    discardEarlyChannelBuffer(fakeClient)
    expect(drainEarlyChannelMessages(fakeClient)).toEqual([])
  })

  test('#492 loadSkillsFromDirectory loads many plugin skills with bounded concurrency and frontmatter caching', async () => {
    const root = makeTempDir('wave5d-skills-')
    const skillsDir = join(root, 'skills')
    mkdirSync(skillsDir, { recursive: true })
    const count = 40
    for (let i = 0; i < count; i++) {
      const sub = join(skillsDir, `skill-${String(i).padStart(2, '0')}`)
      mkdirSync(sub, { recursive: true })
      writeFileSync(
        join(sub, 'SKILL.md'),
        `---\nname: skill-${i}\ndescription: Skill number ${i}\n---\nBody for skill ${i}\n`,
        'utf8',
      )
    }

    const loaded1 = await loadSkillsFromDirectory(
      skillsDir,
      'perf-plugin',
      'perf-plugin@local',
      { name: 'perf-plugin', version: '1.0.0', description: 'perf' },
      root,
      new Set<string>(),
    )
    expect(loaded1.length).toBe(count)

    // Verify bounded concurrency helper respects limit
    let active = 0
    let peak = 0
    const mapped = await mapWithConcurrency(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async n => {
        active++
        peak = Math.max(peak, active)
        await Promise.resolve()
        active--
        return n * 2
      },
    )
    expect(peak).toBeLessThanOrEqual(4)
    expect(mapped[19]).toBe(38)
  })

  test('#131 npm plugin install requires npm >= 7 and preserves NODE_OPTIONS and cwd', async () => {
    expect(MIN_NPM_PLUGIN_MAJOR_VERSION).toBe(7)
    expect(parseNpmMajorVersion('10.8.2\n')).toBe(10)
    expect(parseNpmMajorVersion('v7.0.0')).toBe(7)
    expect(parseNpmMajorVersion('6.14.18')).toBe(6)
    expect(parseNpmMajorVersion('not-a-version')).toBeNull()

    const env = buildNpmPluginExecEnv(
      { NODE_OPTIONS: '--max-old-space-size=4096' },
      '--require=/tmp/saver.cjs',
    )
    expect(env.NODE_OPTIONS).toBe(
      '--max-old-space-size=4096 --require=/tmp/saver.cjs',
    )

    let seenCwd = ''
    let seenNodeOpts: string | undefined
    const okVer = await ensureSupportedNpmVersion({
      cwd: '/tmp/my-npm-cache',
      env: { NODE_OPTIONS: '--dns-result-order=ipv4first' },
      execNpm: async (_args, opts) => {
        seenCwd = opts.cwd
        seenNodeOpts = opts.env.NODE_OPTIONS
        return { code: 0, stdout: '10.9.0\n', stderr: '' }
      },
    })
    expect(okVer).toBe('10.9.0')
    expect(seenCwd).toBe('/tmp/my-npm-cache')
    expect(seenNodeOpts).toBe('--dns-result-order=ipv4first')

    await expect(
      ensureSupportedNpmVersion({
        cwd: '/tmp/my-npm-cache',
        execNpm: async () => ({ code: 0, stdout: '6.14.18\n', stderr: '' }),
      }),
    ).rejects.toThrow(/npm 7 or later.*NODE_OPTIONS/i)
  })
})

describe('Wave 5D — Notifications, /code-review, MCP Skills GA & GovCloud', () => {
  test('#253 desktop notifications include session name + reply preview and honor /config toggle', () => {
    expect(DEFAULT_GLOBAL_CONFIG.showNotificationPreviews).toBe(true)
    expect(
      SettingsSchema().parse({ showNotificationPreviews: false })
        .showNotificationPreviews,
    ).toBe(false)

    const preview = extractReplyPreview(
      'Here is the \x1b[32mfixed\x1b[0m implementation.\nNext line details.',
    )
    expect(preview).toBe('Here is the fixed implementation. Next line details.')

    const withPreviews = formatDesktopNotificationPayload(
      {
        message: 'Claude is waiting for your input',
        notificationType: 'idle_prompt',
        sessionName: 'refactor-auth',
        replyPreview: 'All 16 tests now pass.',
      },
      { showPreviews: true },
    )
    expect(withPreviews.title).toContain('refactor-auth')
    expect(withPreviews.message).toContain('All 16 tests now pass.')

    const withoutPreviews = formatDesktopNotificationPayload(
      {
        message: 'Claude is waiting for your input',
        notificationType: 'idle_prompt',
        sessionName: 'refactor-auth',
        replyPreview: 'All 16 tests now pass.',
      },
      { showPreviews: false },
    )
    expect(withoutPreviews.title).toBeUndefined()
    expect(withoutPreviews.message).toBe('Claude is waiting for your input')

    const submenuSrc = readFileSync(
      join(REPO_ROOT, 'src/components/Settings/config/ConfigSubmenus.tsx'),
      'utf8',
    )
    expect(submenuSrc).toContain('Show previews in local notifications')
  })

  test('#341 & #495 /code-review hides minor findings on Opus 5.5+/Fable below max unless flags passed', () => {
    expect(shouldHideMinorFindingsByDefault('claude-opus-5-5', 'medium')).toBe(
      true,
    )
    expect(shouldHideMinorFindingsByDefault('claude-opus-5-6', 'high')).toBe(
      true,
    )
    expect(shouldHideMinorFindingsByDefault('claude-fable-5-1', 'low')).toBe(
      true,
    )
    expect(shouldHideMinorFindingsByDefault('claude-opus-5-5', 'max')).toBe(
      false,
    )
    expect(shouldHideMinorFindingsByDefault('claude-sonnet-4-6', 'high')).toBe(
      false,
    )

    expect(
      getCodeReviewHiddenSeverities({
        model: 'claude-opus-5-5',
        level: 'high',
      }),
    ).toEqual(['nit', 'pre_existing'])
    expect(
      getCodeReviewHiddenSeverities({
        model: 'claude-opus-5-5',
        level: 'high',
        includeNits: true,
      }),
    ).toEqual(['pre_existing'])
    expect(
      getCodeReviewHiddenSeverities({
        model: 'claude-opus-5-5',
        level: 'high',
        includeNits: true,
        includePreExisting: true,
      }),
    ).toEqual([])

    const parsed = parseCodeReviewArgs(
      'high --include-nits --include-pre-existing feature/auth',
    )
    expect(parsed.includeNits).toBe(true)
    expect(parsed.includePreExisting).toBe(true)
    expect(parsed.target).toBe('feature/auth')

    const promptDefault = buildPrompt(
      'high',
      '',
      false,
      false,
      '',
      '',
      '',
      undefined,
      'bugs-conventions-v1',
      false,
      '',
      { model: 'claude-opus-5-5' },
    )
    expect(promptDefault).toContain('missed-bugs')
    expect(promptDefault).toContain('not shown the findings graded')

    // formatCodeReviewFindings hides nit/pre_existing but keeps security & review-md
    const findingsJson = JSON.stringify([
      {
        file: 'src/a.ts',
        line: 10,
        summary: 'Real bug',
        severity: 'important',
      },
      {
        file: 'src/b.ts',
        line: 20,
        summary: 'Minor nit',
        severity: 'nit',
      },
      {
        file: 'src/c.ts',
        line: 30,
        summary: 'Old bug',
        severity: 'pre_existing',
      },
      {
        file: 'src/d.ts',
        line: 40,
        summary: 'Old SQLi',
        severity: 'pre_existing',
        category: 'security',
      },
      {
        file: 'src/e.ts',
        line: 50,
        summary: 'Rule break',
        severity: 'nit',
        category: 'review-md',
      },
    ])
    const filtered = formatCodeReviewFindings(findingsJson, {
      hideSeverities: ['nit', 'pre_existing'],
    })
    expect(filtered).toContain('Real bug')
    expect(filtered).toContain('Old SQLi')
    expect(filtered).toContain('Rule break')
    expect(filtered).not.toContain('Minor nit')
    expect(filtered).not.toContain('Old bug')
  })

  test('#624 /code-review detects shallow clone missing merge-base and avoids unrelated branch diffs', async () => {
    expect(
      resolveShallowCloneBranchIssue({
        isShallow: false,
        hasMergeBase: false,
        baseRef: 'origin/main',
        targetRef: 'HEAD',
      }),
    ).toBeNull()
    expect(
      resolveShallowCloneBranchIssue({
        isShallow: true,
        hasMergeBase: true,
        baseRef: 'origin/main',
        targetRef: 'HEAD',
      }),
    ).toBeNull()

    const issue = resolveShallowCloneBranchIssue({
      isShallow: true,
      hasMergeBase: false,
      baseRef: 'origin/main',
      targetRef: 'feature/shallow',
    })
    expect(issue).not.toBeNull()
    const guidance = formatShallowCloneReviewInstructions(issue!)
    expect(guidance).toContain('shallow clone')
    expect(guidance).toContain('Do NOT fall back to a two-dot diff')
    expect(guidance).toContain('git fetch --unshallow')

    // Real git shallow clone with disjoint histories (no merge-base)
    const originDir = makeTempDir('wave5d-git-origin-')
    const shallowDir = makeTempDir('wave5d-git-shallow-')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['init', '-b', 'main'], { cwd: originDir, env: gitEnv })
    writeFileSync(join(originDir, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', '.'], { cwd: originDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'c1'], { cwd: originDir, env: gitEnv })
    execFileSync('git', ['checkout', '-b', 'feat'], {
      cwd: originDir,
      env: gitEnv,
    })
    writeFileSync(join(originDir, 'b.txt'), 'feat1\n')
    execFileSync('git', ['add', '.'], { cwd: originDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'feat1'], {
      cwd: originDir,
      env: gitEnv,
    })
    writeFileSync(join(originDir, 'b.txt'), 'feat2\n')
    execFileSync('git', ['add', '.'], { cwd: originDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'feat2'], {
      cwd: originDir,
      env: gitEnv,
    })

    // Clone only depth 1 of feat so origin/main is absent / has no merge-base
    execFileSync(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--single-branch',
        '--branch',
        'feat',
        `file://${originDir}`,
        shallowDir,
      ],
      { env: gitEnv },
    )
    const detected = await detectShallowCloneBranchIssue({
      base: 'origin/main',
      cwd: shallowDir,
    })
    expect(detected).not.toBeNull()
    expect(detected?.isShallow).toBe(true)
    expect(detected?.hasMergeBase).toBe(false)
  })

  test('#147 & #519 MCP skills are GA on firstParty and enabled on 3P clouds only when managed disableDirectMcpSkills is false (not -p)', () => {
    expect(
      SettingsSchema().parse({ disableDirectMcpSkills: false })
        .disableDirectMcpSkills,
    ).toBe(false)

    // First-party GA by default
    expect(
      isMcpSkillsEnabled({
        provider: 'firstParty',
        isNonInteractive: false,
        managedDisableDirectMcpSkills: undefined,
      }),
    ).toBe(true)
    // Managed disableDirectMcpSkills: true turns off everywhere
    expect(
      isMcpSkillsEnabled({
        provider: 'firstParty',
        isNonInteractive: false,
        managedDisableDirectMcpSkills: true,
      }),
    ).toBe(false)
    // Bedrock / Vertex / Foundry disabled by default
    for (const provider of ['bedrock', 'vertex', 'foundry'] as const) {
      expect(
        isMcpSkillsEnabled({
          provider,
          isNonInteractive: false,
          managedDisableDirectMcpSkills: undefined,
        }),
      ).toBe(false)
      // Enabled when managed disableDirectMcpSkills === false in interactive mode
      expect(
        isMcpSkillsEnabled({
          provider,
          isNonInteractive: false,
          managedDisableDirectMcpSkills: false,
        }),
      ).toBe(true)
      // Still disabled in claude -p (non-interactive)
      expect(
        isMcpSkillsEnabled({
          provider,
          isNonInteractive: true,
          managedDisableDirectMcpSkills: false,
        }),
      ).toBe(false)
    }
  })

  test('#658 AWS GovCloud Bedrock enables fine-grained tool streaming unless CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=0', () => {
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com',
      }),
    ).toBe(true)
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-gov-east-1.amazonaws.com',
      }),
    ).toBe(true)
    expect(
      isGovCloudBedrockEndpoint({
        AWS_REGION: 'us-gov-west-1',
      }),
    ).toBe(true)
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-east-1.amazonaws.com',
      }),
    ).toBe(false)

    expect(
      isGenuineBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com',
      }),
    ).toBe(true)
    expect(
      isGenuineBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL: 'https://proxy.example.com/bedrock',
      }),
    ).toBe(false)

    expect(
      shouldEnableFineGrainedToolStreaming({
        provider: 'bedrock',
        model: 'us-gov.anthropic.claude-sonnet-4-6-v1:0',
        env: {
          ANTHROPIC_BEDROCK_BASE_URL:
            'https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com',
        },
      }),
    ).toBe(true)

    expect(
      shouldEnableFineGrainedToolStreaming({
        provider: 'bedrock',
        model: 'us-gov.anthropic.claude-sonnet-4-6-v1:0',
        env: {
          ANTHROPIC_BEDROCK_BASE_URL:
            'https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com',
          CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: '0',
        },
      }),
    ).toBe(false)
  })
})
