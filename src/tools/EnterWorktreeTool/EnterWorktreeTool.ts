import { resolve } from 'path'
import { z } from 'zod/v4'
import {
  getOriginalCwd,
  getSessionId,
  setOriginalCwd,
} from 'src/bootstrap/state.js'
import { clearSystemPromptSections } from 'src/constants/systemPromptSections.js'
import { logEvent } from 'src/services/analytics/index.js'
import { buildTool, type ToolDef, type ToolDeps } from 'src/Tool.js'
import { clearMemoryFileCaches } from 'src/utils/claudemd.js'
import { getCwd, hasScopedCwd } from 'src/utils/cwd.js'
import { findCanonicalGitRoot } from 'src/utils/git.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import { getPlanSlug, getPlansDirectory } from 'src/utils/plans.js'
import { captureSandboxRootMoveHold } from 'src/utils/sandbox/sandbox-adapter.js'
import { setCwd } from 'src/utils/Shell.js'
import { logForDebugging } from 'src/utils/debug.js'
import { logError } from 'src/utils/log.js'
import { hasActiveSessionAls } from 'src/utils/sessionRoot.js'
import {
  relocateSessionTranscript,
  saveWorktreeState,
} from 'src/utils/sessionStorage.js'
import {
  classifyManagedClaudeWorktree,
  createWorktreeForSession,
  enterExistingWorktreeSession,
  getCurrentWorktreeSession,
  validateEnterExistingWorktreeCwd,
  validateSelfHostedRunnerWorktreeScope,
  validateWorktreeSlug,
} from 'src/utils/worktree.js'
import { ENTER_WORKTREE_TOOL_NAME } from './constants.js'
import { getEnterWorktreeToolPrompt } from './prompt.js'
import { renderToolResultMessage, renderToolUseMessage } from './UI.js'

const inputSchema = lazySchema(() =>
  z
    .strictObject({
      name: z
        .string()
        .superRefine((s, ctx) => {
          try {
            validateWorktreeSlug(s)
          } catch (e) {
            ctx.addIssue({ code: 'custom', message: (e as Error).message })
          }
        })
        .optional()
        .describe(
          'Optional name for a new worktree. Each "/"-separated segment may contain only letters, digits, dots, underscores, and dashes; max 64 chars total. Mutually exclusive with path. A random name is generated if neither name nor path is provided.',
        ),
      path: z
        .string()
        .optional()
        .describe(
          'Path to an existing worktree to enter instead of creating one — of the current repository, or (on first entry from the launch directory) of a repository nested inside it. Mutually exclusive with name.',
        ),
    })
    .refine(v => !(v.name !== undefined && v.path !== undefined), {
      message: '`name` and `path` are mutually exclusive',
    }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    worktreePath: z.string(),
    worktreeBranch: z.string().optional(),
    message: z.string(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

export const EnterWorktreeTool = buildTool({
  name: ENTER_WORKTREE_TOOL_NAME,
  searchHint: 'create an isolated git worktree and switch into it',
  maxResultSizeChars: 100_000,
  async description() {
    return 'Creates an isolated worktree (via git or configured hooks) and switches the session into it'
  },
  async prompt() {
    return getEnterWorktreeToolPrompt()
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  userFacingName(input) {
    return input?.path ? 'Entering worktree' : 'Creating worktree'
  },
  shouldDefer: true,
  toAutoClassifierInput(input) {
    return input.path ?? input.name ?? ''
  },
  renderToolUseMessage,
  renderToolResultMessage,
  create(deps: ToolDeps) {
    return {
      async validateInput(input) {
        if (getCurrentWorktreeSession() && !input.path) {
          return {
            result: false,
            message:
              'Already in a worktree session. Pass `path` to switch into another existing worktree, or use ExitWorktree to leave this one before creating a new worktree.',
            errorCode: 2,
          }
        }
        // Official 2.1.352 (#356): in self-hosted runner sessions with
        // workspace trust, refuse submodules or repositories the session didn't
        // start with (advise `cd` or `--add-dir <path>`).
        const currentCwd = deps.cwd?.() ?? getCwd()
        const targetForScopeCheck = input.path
          ? resolve(currentCwd, input.path)
          : currentCwd
        const additionalDirsMap =
          deps.permissions?.()?.additionalWorkingDirectories
        const addedDirs = additionalDirsMap
          ? Array.from(additionalDirsMap.keys())
          : undefined
        const runnerScopeCheck = await validateSelfHostedRunnerWorktreeScope({
          targetPath: targetForScopeCheck,
          launchRoot: getOriginalCwd(),
          addedDirs,
        })
        if (!runnerScopeCheck.ok) {
          return {
            result: false,
            message: runnerScopeCheck.message,
            errorCode: 4,
          }
        }
        // Official 2.1.354 (#80): fail before checkPermissions prompts the
        // user when the session started outside a git repository and the target
        // path is not a worktree of a nested repo inside cwd.
        if (input.path) {
          const cwdCheck = await validateEnterExistingWorktreeCwd(
            targetForScopeCheck,
            currentCwd,
          )
          if (!cwdCheck.ok) {
            return {
              result: false,
              message: cwdCheck.message,
              errorCode: 3,
            }
          }
        }
        return { result: true }
      },
      /**
       * Official 2.1.206/207: entering a model-supplied path outside
       * `.claude/worktrees/` relocates the permission root — force a confirm.
       * Managed Claude worktrees auto-allow.
       */
      async checkPermissions(input) {
        if (!input.path) {
          return { behavior: 'allow', updatedInput: input }
        }
        const classified = await classifyManagedClaudeWorktree(input.path)
        if (classified.managed) {
          return {
            behavior: 'allow',
            updatedInput: { ...input, path: classified.targetReal },
          }
        }
        const resolved = resolve(deps.cwd?.() ?? getCwd(), input.path)
        return {
          behavior: 'ask',
          message:
            `Enter the worktree at "${resolved}"? This moves the session's ` +
            `working directory and write access there, and loads project ` +
            `configuration (CLAUDE.md, settings) from that location.`,
          updatedInput: { ...input, path: resolved },
          decisionReason: {
            type: 'safetyCheck',
            reason: `permission-root relocation to "${resolved}" — a model-supplied worktree outside .claude/worktrees/`,
            classifierApprovable: false,
          },
        }
      },
      async call(input) {
        const preEnterCwd = deps.cwd?.() ?? getCwd()
        const launchProjectRoot = getOriginalCwd()
        const scopeTarget = input.path
          ? resolve(preEnterCwd, input.path)
          : preEnterCwd
        const additionalDirsMap =
          deps.permissions?.()?.additionalWorkingDirectories
        const addedDirs = additionalDirsMap
          ? Array.from(additionalDirsMap.keys())
          : undefined
        const runnerScope = await validateSelfHostedRunnerWorktreeScope({
          targetPath: scopeTarget,
          launchRoot: launchProjectRoot,
          addedDirs,
        })
        if (!runnerScope.ok) {
          throw new Error(runnerScope.message)
        }
        const priorWorktree = getCurrentWorktreeSession() as
          | (ReturnType<typeof getCurrentWorktreeSession> & {
              extensionRoot?: string
            })
          | null
        const preservedExtensionRoot =
          priorWorktree?.extensionRoot ??
          (preEnterCwd === launchProjectRoot ? launchProjectRoot : undefined)

        if (input.path) {
          const classified = await classifyManagedClaudeWorktree(input.path)
          const target = classified.managed
            ? classified.targetReal
            : resolve(preEnterCwd, input.path)

          const worktreeSession = await enterExistingWorktreeSession(
            target,
            getSessionId(),
          )
          // Official 325 #1871: preserve original extensionRoot so project skills,
          // commands, and agents stay visible in SDK / Desktop menus after entering a worktree.
          if (
            preservedExtensionRoot !== undefined &&
            !(worktreeSession as { nestedRepoRoot?: string }).nestedRepoRoot
          ) {
            ;(
              worktreeSession as typeof worktreeSession & {
                extensionRoot?: string
              }
            ).extensionRoot = preservedExtensionRoot
          }

          // Official 2.1.326 #299: hold sandbox across worktree root moves so
          // entering a worktree whose repo settings lack sandbox.enabled cannot
          // silently weaken or drop an active sandbox.
          captureSandboxRootMoveHold()
          if (!hasActiveSessionAls() && !hasScopedCwd()) {
            process.chdir(worktreeSession.worktreePath)
          }
          setCwd(worktreeSession.worktreePath)
          setOriginalCwd(getCwd())
          // densable tNt after chdir+mN — soft fail (Cin) so enter still succeeds
          try {
            await relocateSessionTranscript()
          } catch (e) {
            logForDebugging(
              `EnterWorktree: transcript relocation failed: ${e}`,
              {
                level: 'error',
              },
            )
            logError(e)
          }
          saveWorktreeState(worktreeSession)
          clearSystemPromptSections()
          clearMemoryFileCaches()
          getPlansDirectory.cache.clear?.()

          logEvent('tengu_worktree_entered_existing', {
            mid_session: true,
          })

          const branchInfo = worktreeSession.worktreeBranch
            ? ` on branch ${worktreeSession.worktreeBranch}`
            : ''

          return {
            data: {
              worktreePath: worktreeSession.worktreePath,
              worktreeBranch: worktreeSession.worktreeBranch,
              message:
                `Entered worktree at ${worktreeSession.worktreePath}${branchInfo}. ` +
                `This agent's working directory and write access now point at the worktree; ` +
                `the previous directory was left untouched.`,
            },
            contextLayers: [
              {
                kind: 'working_directory',
                directory: worktreeSession.worktreePath,
              },
            ],
          }
        }

        // Validate not already in a worktree created by this session
        if (getCurrentWorktreeSession()) {
          throw new Error('Already in a worktree session')
        }

        // Resolve to main repo root so worktree creation works from within a worktree
        const mainRepoRoot = findCanonicalGitRoot(preEnterCwd)
        const sameRepoRoot =
          mainRepoRoot !== null &&
          mainRepoRoot === findCanonicalGitRoot(launchProjectRoot)
        // Official 2.1.326 #299: capture sandbox hold before moving across root.
        captureSandboxRootMoveHold()
        if (mainRepoRoot && mainRepoRoot !== getCwd()) {
          if (!hasActiveSessionAls() && !hasScopedCwd()) {
            process.chdir(mainRepoRoot)
          }
          setCwd(mainRepoRoot)
        }

        const slug = input.name ?? getPlanSlug()

        const worktreeSession = await createWorktreeForSession(
          getSessionId(),
          slug,
        )
        // Official 325 #1871: record extensionRoot when entering from the launch project root.
        if (preservedExtensionRoot !== undefined && sameRepoRoot) {
          ;(
            worktreeSession as typeof worktreeSession & {
              extensionRoot?: string
            }
          ).extensionRoot = preservedExtensionRoot
        }

        captureSandboxRootMoveHold()
        if (!hasActiveSessionAls() && !hasScopedCwd()) {
          process.chdir(worktreeSession.worktreePath)
        }
        setCwd(worktreeSession.worktreePath)
        setOriginalCwd(getCwd())
        // densable tNt after chdir+mN — soft fail (Cin)
        try {
          await relocateSessionTranscript()
        } catch (e) {
          logForDebugging(`EnterWorktree: transcript relocation failed: ${e}`, {
            level: 'error',
          })
          logError(e)
        }
        saveWorktreeState(worktreeSession)
        // Clear cached system prompt sections so env_info_simple recomputes with worktree context
        clearSystemPromptSections()
        // Clear memoized caches that depend on CWD
        clearMemoryFileCaches()
        getPlansDirectory.cache.clear?.()

        logEvent('tengu_worktree_created', {
          mid_session: true,
        })

        const branchInfo = worktreeSession.worktreeBranch
          ? ` on branch ${worktreeSession.worktreeBranch}`
          : ''

        return {
          data: {
            worktreePath: worktreeSession.worktreePath,
            worktreeBranch: worktreeSession.worktreeBranch,
            message: `Created worktree at ${worktreeSession.worktreePath}${branchInfo}. The session is now working in the worktree. Use ExitWorktree to leave mid-session, or exit the session to be prompted.`,
          },
          contextLayers: [
            {
              kind: 'working_directory',
              directory: worktreeSession.worktreePath,
            },
          ],
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam({ message }, toolUseID) {
    return {
      type: 'tool_result',
      content: message,
      tool_use_id: toolUseID,
    }
  },
} satisfies ToolDef<InputSchema, Output>)
