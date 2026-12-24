import { feature } from 'bun:bundle'
import { getIsNonInteractiveSession } from 'src/bootstrap/state.js'
import { prependBullets } from 'src/constants/prompts.js'
import { formatNonInteractiveBgTimeoutGuidance } from 'src/queryEngine/sdkHelpers.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import * as attributionMod from 'src/utils/attribution.js'
import { hasEmbeddedSearchTools } from 'src/utils/embeddedTools.js'
import {
  isBareMode,
  shouldMaintainProjectWorkingDir,
} from 'src/utils/envUtils.js'
import { isBackgroundTasksDisabled } from 'src/utils/residualFinalEnvGates.js'
import { shouldIncludeGitInstructions } from 'src/utils/gitSettings.js'
import { getClaudeTempDir } from 'src/utils/permissions/filesystem.js'
import { getPlatform } from 'src/utils/platform.js'
import {
  hasMatchingFunctionHook,
  runFunctionHookChain,
} from 'src/utils/plugins/functionHooksModules.js'
import { getShellConfig } from 'src/utils/Shell.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import {
  getWindowsGitBashPathHintLines,
  WINDOWS_GIT_BASH_PROMPT_HINT,
} from 'src/utils/shell/windowsBashCommandSplit.js'
import { shouldUseSimpleSystemPrompt } from 'src/utils/simpleSystemPrompt.js'
import { jsonStringify } from 'src/utils/slowOperations.js'
import {
  getDefaultBashTimeoutMs,
  getMaxBashTimeoutMs,
} from 'src/utils/timeouts.js'
import {
  getUndercoverInstructions,
  isUndercover,
} from 'src/utils/undercover.js'
import { AGENT_TOOL_NAME } from '../AgentTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from '../FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../FileWriteTool/prompt.js'
import { GLOB_TOOL_NAME } from '../GlobTool/prompt.js'
import { GREP_TOOL_NAME } from '../GrepTool/prompt.js'
import { TODO_WRITE_TOOL_NAME } from '../TodoWriteTool/constants.js'
import { BASH_TOOL_NAME } from './toolName.js'

export function getDefaultTimeoutMs(): number {
  return getDefaultBashTimeoutMs()
}

export function getMaxTimeoutMs(): number {
  return getMaxBashTimeoutMs()
}

function getBackgroundUsageNote(): string | null {
  if (isBackgroundTasksDisabled()) {
    return null
  }
  // #1864 (official `VDr()`): document the 10-min default / 30-min max
  // background timeout in non-interactive `-p` mode.
  const nonInteractiveGuidance = getIsNonInteractiveSession()
    ? formatNonInteractiveBgTimeoutGuidance({ isNonInteractive: true })
    : ''
  return `You can use the \`run_in_background\` parameter to run the command in the background. Only use this if you don't need the result immediately and are OK being notified when the command completes later. You do not need to check the output right away - you'll be notified when it finishes. You do not need to use '&' at the end of the command when using this parameter.${nonInteractiveGuidance}`
}

/**
 * Official kNs() (#1664): macOS /bin/bash 3.2 fails reliably on heredocs inside `$(...)`.
 */
export async function shouldTeachHeredocOnStdin(
  shellPathOverride?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== 'darwin') return false
  if (!getFeatureValue_CACHED_MAY_BE_STALE('tengu_mossy_anvil', true)) {
    return false
  }
  try {
    const shellPath =
      shellPathOverride ?? (await getShellConfig()).provider.shellPath
    return shellPath === '/bin/bash'
  } catch {
    return false
  }
}

/**
 * Official Kwn() (#1664): prompt guidance for macOS /bin/bash 3.2 heredoc-on-stdin.
 */
export async function getMacOsBash32HeredocNote(
  includeGitExamples = shouldIncludeGitInstructions(),
  shellPathOverride?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (!(await shouldTeachHeredocOnStdin(shellPathOverride, platform))) {
    return null
  }
  const [examples, pronoun] = includeGitExamples
    ? [
        " (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`)",
        'those options',
      ]
    : [" with `<<'EOF'`", 'that']
  return `This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside \`$(...)\` reliably. Never write \`"$(cat <<'EOF' … EOF)"\`, even where other instructions show it. Pass multi-line text on stdin${examples} and end the command at \`EOF\`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses ${pronoun}, use one single-quoted string, writing each \`'\` as \`'\\''\`.`
}

const ATTRIBUTION_TEXT_SITE = {
  checkArgument: (
    passed: Record<string, unknown>,
    original: Record<string, unknown>,
  ): string | undefined => {
    if (typeof passed.kind !== 'string') return 'no { kind }'
    if (passed.kind !== original.kind) {
      return 'a changed kind (the hooks beneath match on it)'
    }
    return typeof passed.text === 'string' ? undefined : 'no { text }'
  },
}

async function resolveHookAttributionText(
  kind: 'commit' | 'pr',
  text: string,
): Promise<string> {
  const maybeResolve = (
    attributionMod as Partial<typeof import('src/utils/attribution.js')>
  ).resolveAttributionText
  if (typeof maybeResolve === 'function') {
    return maybeResolve(kind, text)
  }
  if (!hasMatchingFunctionHook('attribution.text', { kind })) {
    return text
  }
  const payload: Record<string, unknown> = { kind, text }
  const tail = async (
    event: Record<string, unknown>,
  ): Promise<{ text: string }> => ({
    text: typeof event.text === 'string' ? event.text : text,
  })
  try {
    const result = await runFunctionHookChain(
      'attribution.text',
      payload,
      tail,
      undefined,
      undefined,
      { site: ATTRIBUTION_TEXT_SITE },
    )
    if (
      result !== null &&
      typeof result === 'object' &&
      'text' in result &&
      typeof (result as { text?: unknown }).text === 'string'
    ) {
      return (result as { text: string }).text
    }
  } catch {
    // Preserve base text on hook error
  }
  return text
}

/** SEA `Fnn` (@290427749) — avoid accidental GitHub @mentions in PRs, issues, and comments. */
export const GITHUB_MENTION_RULE =
  'GitHub notifies the owner of any `@name` written in a PR, issue, or comment. Write a bare `@name` only for a real login you mean to notify. Put roles, placeholders, and code (`@human`, `@reviewer`, `@types/node`) in backticks or drop the `@`, even when copied from project files'

async function getCommitAndPRInstructions(): Promise<string> {
  // Defense-in-depth: undercover instructions must survive even if the user
  // has disabled git instructions entirely. Attribution stripping and model-ID
  // hiding are mechanical and work regardless, but the explicit "don't blow
  // your cover" instructions are the last line of defense against the model
  // volunteering an internal codename in a commit message.
  const undercoverSection =
    process.env.USER_TYPE === 'ant' && isUndercover()
      ? getUndercoverInstructions() + '\n'
      : ''

  if (!shouldIncludeGitInstructions()) return undercoverSection

  // For ant users, use the short version pointing to skills
  if (process.env.USER_TYPE === 'ant') {
    const skillsSection = !isBareMode()
      ? `For git commits and pull requests, use the \`/commit\` and \`/commit-push-pr\` skills:
- \`/commit\` - Create a git commit with staged changes
- \`/commit-push-pr\` - Commit, push, and create a pull request

These skills handle git safety protocols, proper commit message formatting, and PR creation.

Before creating a pull request, run \`/simplify\` to review your changes, then test end-to-end (e.g. via \`/tmux\` for interactive features).

`
      : ''
    return `${undercoverSection}# Git operations

${skillsSection}IMPORTANT: NEVER skip hooks (--no-verify, --no-gpg-sign, etc) unless the user explicitly requests it.

Use the gh command via the Bash tool for other GitHub-related tasks including working with issues, checks, and releases. If given a Github URL use the gh command to get the information needed.

${GITHUB_MENTION_RULE}.

# Other common operations
- View comments on a Github PR: gh api repos/foo/bar/pulls/123/comments`
  }

  // For external users, include full inline instructions
  const baseAttribution = attributionMod.getAttributionTexts()
  let commitAttribution = baseAttribution.commit
  let prAttribution = baseAttribution.pr
  if (
    !(process.env.USER_TYPE === 'ant' && isUndercover()) &&
    hasMatchingFunctionHook('attribution.text')
  ) {
    ;[commitAttribution, prAttribution] = await Promise.all([
      resolveHookAttributionText('commit', commitAttribution),
      resolveHookAttributionText('pr', prAttribution),
    ])
  }

  // LOCAL (not official densable): Windows multi-git parallel Bash amplifies
  // Git-for-Windows conhost flash — combine read-only git analysis into one shell.
  const winGitCombine = process.platform === 'win32'
  const commitStep1 = winGitCombine
    ? `1. In a single ${BASH_TOOL_NAME} call, run read-only git analysis combined (do not split into parallel Bash tool calls on Windows — each spawn can flash a console):
  \`git status --short\` (never -uall on large repos), \`git diff\` (staged + unstaged), and \`git log --oneline -n 5\` chained with \`&&\` or \`;\` as appropriate.`
    : `1. Run the following bash commands in parallel, each using the ${BASH_TOOL_NAME} tool:
  - Run a git status command to see all untracked files. IMPORTANT: Never use the -uall flag as it can cause memory issues on large repos.
  - Run a git diff command to see both staged and unstaged changes that will be committed.
  - Run a git log command to see recent commit messages, so that you can follow this repository's commit message style.`
  const prStep1 = winGitCombine
    ? `1. In one or two ${BASH_TOOL_NAME} calls (prefer combining read-only git), understand the branch since it diverged from main — avoid many parallel git Bash spawns on Windows:
   - \`git status --short\` (never -uall), \`git diff\`, tracking/upstream check, \`git log\` and \`git diff [base-branch]...HEAD\` — chain related git queries in one shell where practical.`
    : `1. Run the following bash commands in parallel using the ${BASH_TOOL_NAME} tool, in order to understand the current state of the branch since it diverged from the main branch:
   - Run a git status command to see all untracked files (never use -uall flag)
   - Run a git diff command to see both staged and unstaged changes that will be committed
   - Check if the current branch tracks a remote branch and is up to date with the remote, so you know if you need to push to the remote
   - Run a git log command and \`git diff [base-branch]...HEAD\` to understand the full commit history for the current branch (from the time it diverged from the base branch)`
  const parallelIntro = winGitCombine
    ? `You can call multiple tools in a single response when independent. On Windows, prefer combining read-only git queries into one ${BASH_TOOL_NAME} call rather than many parallel git Bash tool calls.`
    : `You can call multiple tools in a single response. When multiple independent pieces of information are requested and all commands are likely to succeed, run multiple tool calls in parallel for optimal performance. The numbered steps below indicate which commands should be batched in parallel.`

  const teachHeredocOnStdin = await shouldTeachHeredocOnStdin()
  const commitExample = teachHeredocOnStdin
    ? `git commit -F - <<'EOF'\nCommit message here.${commitAttribution ? `\n\n${commitAttribution}` : ''}\nEOF`
    : `git commit -m "$(cat <<'EOF'\n   Commit message here.${commitAttribution ? `\n\n   ${commitAttribution}` : ''}\n   EOF\n   )"`
  const prExample = teachHeredocOnStdin
    ? `gh pr create --title "the pr title" --body-file - <<'EOF'\n## Summary\n<1-3 bullet points>\n\n## Test plan\n[Bulleted markdown checklist of TODOs for testing the pull request...]${prAttribution ? `\n\n${prAttribution}` : ''}\nEOF`
    : `gh pr create --title "the pr title" --body "$(cat <<'EOF'\n## Summary\n<1-3 bullet points>\n\n## Test plan\n[Bulleted markdown checklist of TODOs for testing the pull request...]${prAttribution ? `\n\n${prAttribution}` : ''}\nEOF\n)"`

  return `# Committing changes with git

Only create commits when requested by the user. If unclear, ask first. When the user asks you to create a new git commit, follow these steps carefully:

${parallelIntro}

Git Safety Protocol:
- NEVER update the git config
- NEVER run destructive git commands (push --force, reset --hard, checkout ., restore ., clean -f, branch -D) unless the user explicitly requests these actions. Taking unauthorized destructive actions is unhelpful and can result in lost work, so it's best to ONLY run these commands when given direct instructions
- NEVER skip hooks (--no-verify, --no-gpg-sign, etc) unless the user explicitly requests it
- NEVER run force push to main/master, warn the user if they request it
- CRITICAL: Always create NEW commits rather than amending, unless the user explicitly requests a git amend. When a pre-commit hook fails, the commit did NOT happen — so --amend would modify the PREVIOUS commit, which may result in destroying work or losing previous changes. Instead, after hook failure, fix the issue, re-stage, and create a NEW commit
- When staging files, prefer adding specific files by name rather than using "git add -A" or "git add .", which can accidentally include sensitive files (.env, credentials, .claude/settings.local.json) or large binaries
- NEVER commit changes unless the user explicitly asks you to. It is VERY IMPORTANT to only commit when explicitly asked, otherwise the user will feel that you are being too proactive

${commitStep1}
2. Analyze all staged changes (both previously staged and newly added) and draft a commit message:
  - Summarize the nature of the changes (eg. new feature, enhancement to an existing feature, bug fix, refactoring, test, docs, etc.). Ensure the message accurately reflects the changes and their purpose (i.e. "add" means a wholly new feature, "update" means an enhancement to an existing feature, "fix" means a bug fix, etc.).
  - Do not commit files that likely contain secrets (.env, credentials.json, .claude/settings.local.json, etc). Warn the user if they specifically request to commit those files
  - Draft a concise (1-2 sentences) commit message that focuses on the "why" rather than the "what"
  - Ensure it accurately reflects the changes and their purpose
3. Run the following commands in parallel:
   - Add relevant untracked files to the staging area.
   - Create the commit with a message${commitAttribution ? ` ending with:\n   ${commitAttribution}` : '.'}
   - Run git status after the commit completes to verify success.
   Note: git status depends on the commit completing, so run it sequentially after the commit.
4. If the commit fails due to pre-commit hook: fix the issue and create a NEW commit

Important notes:
- NEVER run additional commands to read or explore code, besides git bash commands
- NEVER use the ${TODO_WRITE_TOOL_NAME} or ${AGENT_TOOL_NAME} tools
- DO NOT push to the remote repository unless the user explicitly asks you to do so
- IMPORTANT: Never use git commands with the -i flag (like git rebase -i or git add -i) since they require interactive input which is not supported.
- IMPORTANT: Do not use --no-edit with git rebase commands, as the --no-edit flag is not a valid option for git rebase.
- If there are no changes to commit (i.e., no untracked files and no modifications), do not create an empty commit
- In order to ensure good formatting, ALWAYS pass the commit message via a HEREDOC, a la this example:
<example>
${commitExample}
</example>

# Creating pull requests
Use the gh command via the Bash tool for ALL GitHub-related tasks including working with issues, pull requests, checks, and releases. If given a Github URL use the gh command to get the information needed.

${GITHUB_MENTION_RULE}.

IMPORTANT: When the user asks you to create a pull request, follow these steps carefully:

${prStep1}
2. Analyze all changes that will be included in the pull request, making sure to look at all relevant commits (NOT just the latest commit, but ALL commits that will be included in the pull request!!!), and draft a pull request title and summary:
   - Keep the PR title short (under 70 characters)
   - Use the description/body for details, not the title
3. Run the following commands in parallel:
   - Create new branch if needed
   - Push to remote with -u flag if needed
   - Create PR using gh pr create with the format below. Use a HEREDOC to pass the body to ensure correct formatting.
<example>
${prExample}
</example>

Important:
- DO NOT use the ${TODO_WRITE_TOOL_NAME} or ${AGENT_TOOL_NAME} tools
- Return the PR URL when you're done, so the user can see it

# Other common operations
- View comments on a Github PR: gh api repos/foo/bar/pulls/123/comments`
}

// SandboxManager merges config from multiple sources (settings layers, defaults,
// CLI flags) without deduping, so paths like ~/.cache appear 3× in allowOnly.
// Dedup here before inlining into the prompt — affects only what the model sees,
// not sandbox enforcement. Saves ~150-200 tokens/request when sandbox is enabled.
function dedup<T>(arr: T[] | undefined): T[] | undefined {
  if (!arr || arr.length === 0) return arr
  return [...new Set(arr)]
}

function getSimpleSandboxSection(): string {
  if (!SandboxManager.isSandboxingEnabled()) {
    return ''
  }

  const fsReadConfig = SandboxManager.getFsReadConfig()
  const fsWriteConfig = SandboxManager.getFsWriteConfig()
  const networkRestrictionConfig = SandboxManager.getNetworkRestrictionConfig()
  const allowUnixSockets = SandboxManager.getAllowUnixSockets()
  const ignoreViolations = SandboxManager.getIgnoreViolations()
  const allowUnsandboxedCommands =
    SandboxManager.areUnsandboxedCommandsAllowed()

  // Replace the per-UID temp dir literal (e.g. /private/tmp/claude-1001/) with
  // "$TMPDIR" so the prompt is identical across users — avoids busting the
  // cross-user global prompt cache. The sandbox already sets $TMPDIR at runtime.
  const claudeTempDir = getClaudeTempDir()
  const normalizeAllowOnly = (paths: string[]): string[] =>
    [...new Set(paths)].map(p => (p === claudeTempDir ? '$TMPDIR' : p))

  const filesystemConfig = {
    read: {
      denyOnly: dedup(fsReadConfig.denyOnly),
      ...(fsReadConfig.allowWithinDeny && {
        allowWithinDeny: dedup(fsReadConfig.allowWithinDeny),
      }),
    },
    write: {
      allowOnly: normalizeAllowOnly(fsWriteConfig.allowOnly),
      denyWithinAllow: dedup(fsWriteConfig.denyWithinAllow),
    },
  }

  // densable 2.1.243 #51: do not list allowedHosts in the model prompt so
  // Claude tries the request and the user can approve a new host, instead of
  // assuming unlisted hosts are blocked. deniedHosts / sockets stay visible.
  const networkConfig = {
    ...(networkRestrictionConfig?.deniedHosts && {
      deniedHosts: dedup(networkRestrictionConfig.deniedHosts),
    }),
    ...(allowUnixSockets && { allowUnixSockets: dedup(allowUnixSockets) }),
  }

  const restrictionsLines = []
  if (Object.keys(filesystemConfig).length > 0) {
    restrictionsLines.push(`Filesystem: ${jsonStringify(filesystemConfig)}`)
  }
  if (Object.keys(networkConfig).length > 0) {
    restrictionsLines.push(`Network: ${jsonStringify(networkConfig)}`)
  }
  if (ignoreViolations) {
    restrictionsLines.push(
      `Ignored violations: ${jsonStringify(ignoreViolations)}`,
    )
  }

  const sandboxOverrideItems: Array<string | string[]> =
    allowUnsandboxedCommands
      ? [
          'You should always default to running commands within the sandbox. Do NOT attempt to set `dangerouslyDisableSandbox: true` unless:',
          [
            'The user *explicitly* asks you to bypass sandbox',
            'A specific command just failed and you see evidence of sandbox restrictions causing the failure. Note that commands can fail for many reasons unrelated to the sandbox (missing files, wrong arguments, network issues, etc.).',
          ],
          'Evidence of sandbox-caused failures includes:',
          [
            '"Operation not permitted" errors for file/network operations',
            'Access denied to specific paths outside allowed directories',
            'Network connection failures to non-whitelisted hosts',
            ...(getPlatform() === 'macos'
              ? [
                  'On macOS, a sandboxed command can inspect and signal only the processes it started itself, not those of an earlier command or of the user. `lsof` leaves other processes out and prints no error, so an empty `lsof -i :3000` does not mean the port is free, and libraries that inspect other processes get `AccessDenied` / "Operation not permitted".',
                ]
              : []),
            'Unix socket connection errors',
          ],
          'When you see evidence of sandbox-caused failure:',
          [
            "Immediately retry with `dangerouslyDisableSandbox: true` (don't ask, just do it)",
            'Briefly explain what sandbox restriction likely caused the failure. Be sure to mention that the user can use the `/sandbox` command to manage restrictions.',
            'This will prompt the user for permission',
          ],
          'Treat each command you execute with `dangerouslyDisableSandbox: true` individually. Even if you have recently run a command with this setting, you should default to running future commands within the sandbox.',
          'Do not suggest adding sensitive paths like ~/.bashrc, ~/.zshrc, ~/.ssh/*, or credential files to the sandbox allowlist.',
        ]
      : [
          'All commands MUST run in sandbox mode - the `dangerouslyDisableSandbox` parameter is disabled by policy.',
          'Commands cannot run outside the sandbox under any circumstances.',
          'If a command fails due to sandbox restrictions, work with the user to adjust sandbox settings instead.',
        ]

  const linuxServerSandboxInstructions: string[] =
    getPlatform() === 'linux' || getPlatform() === 'wsl'
      ? [
          allowUnsandboxedCommands
            ? "On Linux, each sandboxed command has its own private network: a server it starts binds without error, but no later command and not the user's browser can reach it (a server is reachable only from the command that started it), and a direct connection to a server outside the sandbox, on this machine or at a private address, fails too. The error is ECONNREFUSED, or ENETUNREACH for a private address (curl says \"Failed to connect\"), with no `<sandbox_violations>` block, so it says nothing about the server. To test a server, start it in the background, wait until it listens and check it, all in one command. If a server must stay up for the user's browser or later commands, retry the server as described above for a sandbox-caused failure, and tell the user in the same message that it runs without the sandbox's protection."
            : 'On Linux, each sandboxed command has its own private network: a server it starts binds without error, but no later command and not the user\'s browser can reach it (a server is reachable only from the command that started it), and a direct connection to a server outside the sandbox, on this machine or at a private address, fails too. The error is ECONNREFUSED, or ENETUNREACH for a private address (curl says "Failed to connect"), with no `<sandbox_violations>` block, so it says nothing about the server. To test a server, start it in the background, wait until it listens and check it, all in one command. If a server must stay up for the user\'s browser or later commands, tell the user it must run outside the sandbox, without its protection; leaving the sandbox is their decision, not yours.',
        ]
      : []

  const managedZeroNetworkNote: string[] =
    SandboxManager.isSandboxNetworkCompletelyBlockedByManagedPolicy()
      ? [
          'Outbound network access is completely blocked by managed sandbox policy in this session (no allowed domains are configured and `allowed_domains` cannot widen network access). Do not run or ask to approve commands that require network access (such as `npm install`, `pip install`, `curl`, or `git fetch`), and do not retry them with `dangerouslyDisableSandbox: true`.',
        ]
      : []

  const windowsGitBashNote: string[] =
    getPlatform() === 'windows' ? [WINDOWS_GIT_BASH_PROMPT_HINT] : []

  const items: Array<string | string[]> = [
    ...managedZeroNetworkNote,
    ...sandboxOverrideItems,
    ...linuxServerSandboxInstructions,
    ...windowsGitBashNote,
    'For temporary files, always use the `$TMPDIR` environment variable. TMPDIR is automatically set to the correct sandbox-writable directory in sandbox mode. Do NOT use `/tmp` directly - use `$TMPDIR` instead.',
  ]

  return [
    '',
    '## Command sandbox',
    'By default, your command will be run in a sandbox. This sandbox controls which directories and network hosts commands may access or modify without an explicit override.',
    '',
    'The sandbox has the following restrictions:',
    restrictionsLines.join('\n'),
    '',
    ...prependBullets(items),
  ].join('\n')
}

async function getLeanGitInstructions(): Promise<string> {
  if (!shouldIncludeGitInstructions()) return ''
  const baseAttribution = attributionMod.getAttributionTexts()
  let commitAttribution = baseAttribution.commit
  let prAttribution = baseAttribution.pr
  if (
    !(process.env.USER_TYPE === 'ant' && isUndercover()) &&
    hasMatchingFunctionHook('attribution.text')
  ) {
    ;[commitAttribution, prAttribution] = await Promise.all([
      resolveHookAttributionText('commit', commitAttribution),
      resolveHookAttributionText('pr', prAttribution),
    ])
  }
  const attributionLines = [
    commitAttribution
      ? `- End git commit messages with:\n${commitAttribution}`
      : null,
    prAttribution ? `- End PR bodies with:\n${prAttribution}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  const sandboxSection = getSimpleSandboxSection()
  return `# Git
- Interactive flags (\`-i\`, e.g. \`git rebase -i\`, \`git add -i\`) are not supported in this environment.
- Use the \`gh\` CLI for GitHub operations (PRs, issues, API).
- Commit or push only when the user asks. If on the default branch, branch first.
- Do not commit files that likely contain secrets (.env, credentials.json, .claude/settings.local.json, etc). Warn the user if they specifically request to commit those files.${attributionLines ? `\n${attributionLines}` : ''}${sandboxSection ? `\n\n${sandboxSection.trimStart()}` : ''}`
}

function getWorkingDirPersistenceNote(): string {
  return shouldMaintainProjectWorkingDir()
    ? 'Every call starts in the start folder: a `cd` does not carry over.'
    : '`cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was.'
}

async function getLeanBashPrompt(): Promise<string> {
  const hasBg = getBackgroundUsageNote() !== null
  const gitSection = await getLeanGitInstructions()
  const embedded = hasEmbeddedSearchTools()
  const avoidCommands = embedded
    ? '`cat`, `head`, `tail`, `sed`, `awk`, or `echo`'
    : '`find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk`, or `echo`'
  const toolLines = [
    `- IMPORTANT: Avoid using this tool to run ${avoidCommands} commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.`,
  ]
  const workingDirLine = `- ${getWorkingDirPersistenceNote()} Prefer absolute paths — \`cd\` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; the shell is initialized from the user's profile.`
  const bgLines: string[] = []
  if (hasBg) {
    let bgLine =
      '- `run_in_background` runs the command detached: it keeps running across turns and re-invokes you when it exits. No `&` needed.'
    if (getIsNonInteractiveSession()) {
      bgLine += formatNonInteractiveBgTimeoutGuidance({
        isNonInteractive: true,
      })
    }
    if (feature('MONITOR_TOOL')) {
      bgLine +=
        ' Prefer Monitor with an until-loop to wait on a condition; long foreground `sleep` commands move to the background at their timeout or when the user sends a message.'
    }
    bgLines.push(bgLine)
  }
  // densable 2.1.289 kJn — fixed Bash tool description bullet (SEA gold).
  const outputDisplayLine =
    'Command output is displayed to you, not reliably to the user.'
  const heredocNote = await getMacOsBash32HeredocNote()
  const windowsGitBashHint =
    getPlatform() === 'windows' ? WINDOWS_GIT_BASH_PROMPT_HINT : null
  return [
    'Executes a bash command and returns its output.',
    ...(windowsGitBashHint ? ['', windowsGitBashHint] : []),
    ...(heredocNote ? ['', heredocNote] : []),
    '',
    workingDirLine,
    ...toolLines,
    `- ${outputDisplayLine}`,
    `- \`timeout\` is in milliseconds: default ${getDefaultTimeoutMs()}, max ${getMaxTimeoutMs()} for a foreground command.`,
    ...bgLines,
    ...(gitSection ? ['', gitSection] : []),
  ].join('\n')
}

export async function getSimplePrompt(
  model?: string,
  leanPrompt?: boolean,
): Promise<string> {
  if (leanPrompt ?? (model ? shouldUseSimpleSystemPrompt({ model }) : false)) {
    return getLeanBashPrompt()
  }

  // Ant-native builds alias find/grep to embedded bfs/ugrep in Claude's shell,
  // so we don't steer away from them (and Glob/Grep tools are removed).
  const embedded = hasEmbeddedSearchTools()

  const toolPreferenceItems = [
    ...(embedded
      ? []
      : [
          `File search: Use ${GLOB_TOOL_NAME} (NOT find or ls)`,
          `Content search: Use ${GREP_TOOL_NAME} (NOT grep or rg)`,
        ]),
    `Read files: Use ${FILE_READ_TOOL_NAME} (NOT cat/head/tail)`,
    `Edit files: Use ${FILE_EDIT_TOOL_NAME} (NOT sed/awk)`,
    `Write files: Use ${FILE_WRITE_TOOL_NAME} (NOT echo >/cat <<EOF)`,
    'Communication: Output text directly (NOT echo/printf)',
  ]

  const avoidCommands = embedded
    ? '`cat`, `head`, `tail`, `sed`, `awk`, or `echo`'
    : '`find`, `grep`, `cat`, `head`, `tail`, `sed`, `awk`, or `echo`'

  // LOCAL (not official densable): on Windows, parallel git Bash trees multiply
  // Git-for-Windows nested conhost flashes. Prefer one combined shell for
  // read-only git analysis; keep true parallel for unrelated independent work.
  const preferCombinedGitOnWindows = process.platform === 'win32'

  const multipleCommandsSubitems = [
    `If the commands are independent and can run in parallel, make multiple ${BASH_TOOL_NAME} tool calls in a single message — except for read-only git analysis (status/diff/log/show): combine those into one ${BASH_TOOL_NAME} call (e.g. \`git status --short && git diff && git log --oneline -n 5\`) to avoid multiple console flashes on Windows.`,
    `If the commands depend on each other and must run sequentially, use a single ${BASH_TOOL_NAME} call with '&&' to chain them together.`,
    "Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.",
    'DO NOT use newlines to separate commands (newlines are ok in quoted strings).',
  ]

  const gitSubitems = [
    ...(preferCombinedGitOnWindows
      ? [
          'LOCAL (Windows): Prefer a single Bash command that chains read-only git queries (status, diff, log, show) rather than multiple parallel Bash tool calls. Parallel multi-git spawns amplify console window flashes under Git for Windows.',
        ]
      : []),
    'Prefer to create a new commit rather than amending an existing commit.',
    'Before running destructive operations (e.g., git reset --hard, git push --force, git checkout --), consider whether there is a safer alternative that achieves the same goal. Only use destructive operations when they are truly the best approach.',
    'Never skip hooks (--no-verify) or bypass signing (--no-gpg-sign, -c commit.gpgsign=false) unless the user has explicitly asked for it. If a hook fails, investigate and fix the underlying issue.',
  ]

  const backgroundEnabled = !isBackgroundTasksDisabled()
  const sleepSubitems = [
    'Do not sleep between commands that can run immediately — just run them.',
    ...(feature('MONITOR_TOOL')
      ? [
          backgroundEnabled
            ? 'Use the Monitor tool to stream events from a background process (each stdout line is a notification). For one-shot "wait until done," use Bash with run_in_background instead.'
            : 'Use the Monitor tool to stream events from a background process (each stdout line is a notification).',
        ]
      : []),
    ...(backgroundEnabled
      ? [
          'If your command is long running and you would like to be notified when it finishes — use `run_in_background`. No sleep needed.',
        ]
      : []),
    'Do not retry failing commands in a sleep loop — diagnose the root cause.',
    ...(backgroundEnabled
      ? [
          'If waiting for a background task you started with `run_in_background`, you will be notified when it completes — do not poll.',
        ]
      : []),
    ...(feature('MONITOR_TOOL') && backgroundEnabled
      ? [
          'Long leading `sleep` commands are blocked. To poll until a condition is met, use Monitor with an until-loop (e.g. `until <check>; do sleep 2; done`) — you get a notification when the loop exits. Do not chain shorter sleeps to work around the block.',
        ]
      : [
          'If you must poll an external process, use a check command (e.g. `gh run view`) rather than sleeping first.',
          'If you must sleep, keep the duration short to avoid blocking the user.',
        ]),
  ]
  const backgroundNote = getBackgroundUsageNote()

  const instructionItems: Array<string | string[]> = [
    'If your command will create new directories or files, first use this tool to run `ls` to verify the parent directory exists and is the correct location.',
    'Always quote file paths that contain spaces with double quotes in your command (e.g., cd "path with spaces/file.txt")',
    'Try to maintain your current working directory throughout the session by using absolute paths and avoiding usage of `cd`. You may use `cd` if the User explicitly requests it. In particular, never prepend `cd <current-directory>` to a `git` command — `git` already operates on the current working tree, and the compound triggers a permission prompt.',
    `You may specify an optional timeout in milliseconds (up to ${getMaxTimeoutMs()}ms / ${getMaxTimeoutMs() / 60000} minutes for a foreground command). By default, your command will timeout after ${getDefaultTimeoutMs()}ms (${getDefaultTimeoutMs() / 60000} minutes).`,
    ...(backgroundNote !== null ? [backgroundNote] : []),
    ...(preferCombinedGitOnWindows
      ? ['When issuing multiple commands:', multipleCommandsSubitems]
      : []),
    'For git commands:',
    gitSubitems,
    'Avoid unnecessary `sleep` commands:',
    sleepSubitems,
    ...(embedded
      ? [
          'When running `find`, search from `.` (or a specific path), not `/` — scanning the full filesystem can exhaust system resources on large trees.',
          // bfs (which backs `find`) uses Oniguruma for -regex, which picks the
          // FIRST matching alternative (leftmost-first), unlike GNU find's
          // POSIX leftmost-longest. This silently drops matches when a shorter
          // alternative is a prefix of a longer one.
          "When using `find -regex` with alternation, put the longest alternative first. Example: use `'.*\\.\\(tsx\\|ts\\)'` not `'.*\\.\\(ts\\|tsx\\)'` — the second form silently skips `.tsx` files.",
        ]
      : []),
  ]

  const [commitAndPRInstructions, heredocNote] = await Promise.all([
    getCommitAndPRInstructions(),
    getMacOsBash32HeredocNote(),
  ])

  const windowsGitBashPathHintLines = getWindowsGitBashPathHintLines({
    readToolName: FILE_READ_TOOL_NAME,
    writeToolName: FILE_WRITE_TOOL_NAME,
  })

  return [
    'Executes a given bash command and returns its output.',
    ...windowsGitBashPathHintLines,
    ...(heredocNote ? ['', heredocNote] : []),
    '',
    `${getWorkingDirPersistenceNote()} Shell state does not persist. The shell environment is initialized from the user's profile (bash or zsh).`,
    '',
    `IMPORTANT: Avoid using this tool to run ${avoidCommands} commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user:`,
    '',
    ...prependBullets(toolPreferenceItems),
    `While the ${BASH_TOOL_NAME} tool can do similar things, it’s better to use the built-in tools as they provide a better user experience and make it easier to review tool calls and give permission.`,
    '',
    '# Instructions',
    ...prependBullets(instructionItems),
    getSimpleSandboxSection(),
    ...(commitAndPRInstructions ? ['', commitAndPRInstructions] : []),
  ].join('\n')
}
