import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import axios from 'axios'
import {
  ENVIRONMENT_WRITE_NOT_PERMITTED_MESSAGE,
  fetchSelfHostedPools,
  fetchSelfHostedRunnerPools,
  isEnvironmentWriteNotPermittedError,
  isManagedEnvironmentsDisabledError,
  MANAGED_ENVIRONMENTS_DISABLED_MESSAGE,
} from '../../../utils/teleport/environments.js'
import {
  buildClaudeApiPrompt,
  CLAUDE_API_SUBCOMMANDS,
  matchSubcommand,
  processSkillFiles,
  processSkillMarkdown,
} from '../claudeApi.js'
import * as claudeApiContent from '../claudeApiContent.js'
import { SKILL_FILES as CLAUDE_CODE_DOCS_FILES } from '../claudeCodeDocsContent.js'
import {
  SKILL_FILES as DATAVIZ_FILES,
  SKILL_MD as DATAVIZ_SKILL_MD,
} from '../datavizContent.js'
import {
  DESIGN_SYNC_ARTIFACT_CALLS_MD,
  DESIGN_SYNC_ARTIFACT_SKILL_MD,
  DESIGN_SYNC_ARTIFACT_SWITCH_OVER_MD,
  DESIGN_SYNC_FILES,
  PLUGIN_AUTHORING_FILES,
  PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS,
} from '../goldSkillMarkdown.js'
import {
  buildSchedulePrompt,
  formatScheduleEnvironmentsSection,
} from '../scheduleRemoteAgents.js'

const BUNDLED_ROOT = join(import.meta.dir, '..')

describe('Wave 1A (2.1.335-2.1.337) bundled skills & assets alignment', () => {
  describe('claude-api (#7, #69, #75, #76, #201)', () => {
    test('wires all 118 official 2.1.337 SKILL_FILES including the 10 new/audited files', () => {
      const keys = Object.keys(claudeApiContent.SKILL_FILES)
      expect(keys.length).toBeGreaterThanOrEqual(118)
      const requiredFiles = [
        'shared/harness-audit.md',
        'shared/terraform.md',
        'shared/vision-coordinates.md',
        'shared/evals/report/build-report-lite.mjs',
        'shared/preserved-thinking-migration/prefix_diff.py',
        'shared/preserved-thinking-migration/drop_block_probe.py',
        'csharp/claude-api/content-and-headers.md',
        'go/claude-api/batches.md',
        'java/claude-api/batches.md',
        'php/claude-api/client-options.md',
      ]
      for (const rel of requiredFiles) {
        const text = claudeApiContent.SKILL_FILES[rel]
        expect(text).toBeDefined()
        expect(text!.length).toBeGreaterThan(500)
        expect(text!).not.toContain('\u0000')
      }
    })

    test('resolves 100% of {{VAR}} placeholders across SKILL_PROMPT and every .md SKILL_FILE', () => {
      const processedPrompt = processSkillMarkdown(
        claudeApiContent.SKILL_PROMPT,
        claudeApiContent.SKILL_MODEL_VARS,
      )
      expect(processedPrompt.match(/\{\{\w+\}\}/g)).toBeNull()

      const processedFiles = processSkillFiles(claudeApiContent)
      for (const [path, text] of Object.entries(processedFiles)) {
        expect(text).not.toContain('\u0000')
        if (!path.endsWith('.md')) continue
        const leftover = text.match(/\{\{\w+\}\}/g)
        expect(leftover, `unresolved placeholder in ${path}`).toBeNull()
      }
    })

    test('#7 recognizes /claude-api harness-audit subcommand and unavailability fallback', () => {
      expect(CLAUDE_API_SUBCOMMANDS).toContain('harness-audit')
      expect(matchSubcommand('harness-audit')).toBe('harness-audit')
      expect(matchSubcommand('HARNESS-AUDIT src/')).toBe('harness-audit')

      const extractedPrompt = buildClaudeApiPrompt(
        null,
        'harness-audit',
        claudeApiContent,
        true,
      )
      expect(extractedPrompt).toContain('`harness-audit`')
      expect(extractedPrompt).toContain('shared/harness-audit.md')
      expect(extractedPrompt).not.toContain(
        'No project language was auto-detected.',
      )

      const unextractedPrompt = buildClaudeApiPrompt(
        null,
        'harness-audit',
        claudeApiContent,
        false,
      )
      expect(unextractedPrompt).toContain('## Harness Audit Unavailable')
      expect(unextractedPrompt).toContain('shared/harness-audit.md')
    })

    test('#69, #75, #76, #201 sync updated claude-api guides', () => {
      const promptAudit = claudeApiContent.SKILL_FILES['shared/prompt-audit.md']
      expect(promptAudit).toBeDefined()
      expect(promptAudit!.length).toBeGreaterThan(90_000)

      const bugHunter =
        claudeApiContent.SKILL_FILES[
          'shared/managed-agents-quickstarts/bug-hunter.md'
        ]
      expect(bugHunter).toContain('At most 20 agents work at once')

      const errorCodes = claudeApiContent.SKILL_FILES['shared/error-codes.md']
      expect(errorCodes).toBeDefined()
      expect(errorCodes!.length).toBeGreaterThan(25_000)
      expect(errorCodes!).toContain('RateLimitError')

      const preserved =
        claudeApiContent.SKILL_FILES['shared/preserved-thinking-migration.md']
      expect(preserved).toBeDefined()
      expect(preserved!).toContain(
        'because the defaults differ by model and by surface',
      )
      expect(preserved!).not.toContain('by account age')
    })
  })

  describe('plugin-authoring', () => {
    test('includes updated claude-code.d.ts, tools-external.d.ts, and new example/test files', () => {
      const ccDts = PLUGIN_AUTHORING_FILES['types/claude-code.d.ts']
      expect(ccDts).toBeDefined()
      expect(ccDts!.length).toBeGreaterThan(1_045_000)
      expect(ccDts!).toContain("overflowY?: 'scroll'")
      expect(ccDts!).toContain('ChildOpenArgs')
      expect(ccDts!).toContain('isScrolledBack')
      expect(ccDts!).toContain("via?: 'terminal' | 'client'")

      const toolsDts = PLUGIN_AUTHORING_FILES['types/tools-external.d.ts']
      expect(toolsDts).toBe(PLUGIN_AUTHORING_TOOLS_EXTERNAL_DTS)
      expect(toolsDts!.length).toBeGreaterThan(130_000)
      expect(toolsDts!).not.toContain('\u0000')

      for (const rel of [
        'examples/menu.tsx',
        'examples/menu.test.tsx',
        'examples/pane.test.tsx',
        'examples/pane.tsx',
        'examples/pane-state.d.ts',
        'examples/tool-call.ts',
        'look.md',
        'reference.md',
      ]) {
        expect(PLUGIN_AUTHORING_FILES[rel]).toBeDefined()
        expect(PLUGIN_AUTHORING_FILES[rel]!.length).toBeGreaterThan(100)
      }

      for (const diskFile of [
        'plugin-authoring/make-colors.js',
        'plugin-authoring/make-colors.d.ts',
        'plugin-authoring/examples/look.ts',
      ]) {
        const abs = join(BUNDLED_ROOT, diskFile)
        expect(existsSync(abs)).toBe(true)
        const src = readFileSync(abs, 'utf8')
        expect(src.length).toBeGreaterThan(500)
        expect(src).not.toContain('\u0000')
      }
    })
  })

  describe('claude-code-docs (#165 doc)', () => {
    test('syncs plugin-eval.md with managed-settings enabledPlugins refusal & skipWebFetchPreflight', () => {
      const evalDoc = CLAUDE_CODE_DOCS_FILES['references/plugin-eval.md']
      expect(evalDoc).toBeDefined()
      expect(evalDoc!).toContain('enabledPlugins in managed settings requires')
      expect(evalDoc!).toContain('skipWebFetchPreflight')
      for (const [k, v] of Object.entries(CLAUDE_CODE_DOCS_FILES)) {
        expect(v, k).not.toContain('\u0000')
      }
    })
  })

  describe('dataviz (#211)', () => {
    test('syncs SKILL.md and UTF-8 decoded references/*.md rules', () => {
      expect(DATAVIZ_SKILL_MD).toContain('**Plot the data you have.**')
      expect(DATAVIZ_SKILL_MD).toContain('"simulated"')

      const marks = DATAVIZ_FILES['references/marks-and-anatomy.md']
      expect(marks).toBeDefined()
      expect(marks!).not.toContain('\u0000')
      expect(marks!).toContain("**A bar's end label is one number.**")

      for (const [k, v] of Object.entries(DATAVIZ_FILES)) {
        expect(v.length, k).toBeGreaterThan(100)
        expect(v, k).not.toContain('\u0000')
      }
    })
  })

  describe('design-sync', () => {
    test('bundles full 2.1.337 package, storybook, and artifact files in clean UTF-8', () => {
      const requiredKeys = [
        'SKILL.md',
        'storybook/SKILL.md',
        'non-storybook/SKILL.md',
        'package-build.mjs',
        'package-validate.mjs',
        'package-capture.mjs',
        'resync.mjs',
        'lib/common.mjs',
        'lib/detect.mjs',
        'lib/bundle.mjs',
        'lib/dts.mjs',
        'lib/css.mjs',
        'lib/emit.mjs',
        'storybook/compare.mjs',
        'artifact/SKILL.md',
        'artifact/calls-mcp.md',
        'artifact/calls-builtin.md',
        'artifact/storybook/SKILL.md',
        'artifact/non-storybook/SKILL.md',
        'artifact-layout.mjs',
        'artifact-publish.mjs',
        'lib/layout-cards.mjs',
        'lib/layout-css.mjs',
        'lib/layout-preflight.mjs',
        'lib/layout-readme.mjs',
        'lib/layout-tokens.mjs',
        'lib/layout-tree.mjs',
        'lib/publish-forms.mjs',
        'lib/publish-plan.mjs',
      ]
      for (const key of requiredKeys) {
        const val = DESIGN_SYNC_FILES[key]
        expect(val, key).toBeDefined()
        expect(val!.length, key).toBeGreaterThan(100)
        expect(val!, key).not.toContain('\u0000')
      }
      expect(DESIGN_SYNC_ARTIFACT_SKILL_MD.length).toBeGreaterThan(10_000)
      expect(DESIGN_SYNC_ARTIFACT_CALLS_MD.mcp.length).toBeGreaterThan(500)
      expect(DESIGN_SYNC_ARTIFACT_CALLS_MD.builtin.length).toBeGreaterThan(500)
      expect(DESIGN_SYNC_ARTIFACT_SWITCH_OVER_MD.length).toBeGreaterThan(1000)
      expect(DESIGN_SYNC_ARTIFACT_SWITCH_OVER_MD).not.toContain('\u0000')
    })
  })

  describe('/schedule self-hosted runner pools (#16) & CRON_TZ (#170)', () => {
    test('exports fetchSelfHostedRunnerPools alias and 403 error classifiers', () => {
      expect(fetchSelfHostedRunnerPools).toBe(fetchSelfHostedPools)
      expect(MANAGED_ENVIRONMENTS_DISABLED_MESSAGE).toContain(
        'turned off Anthropic-hosted environments',
      )
      expect(ENVIRONMENT_WRITE_NOT_PERMITTED_MESSAGE).toContain(
        'Environments are managed by your organization',
      )

      const make403 = (errorCode: string) =>
        new axios.AxiosError(
          'Forbidden',
          'ERR_BAD_REQUEST',
          undefined,
          undefined,
          {
            status: 403,
            statusText: 'Forbidden',
            headers: {},
            config: {} as never,
            data: { error: { details: { error_code: errorCode } } },
          },
        )

      expect(
        isManagedEnvironmentsDisabledError(
          make403('managed_environments_disabled'),
        ),
      ).toBe(true)
      expect(
        isManagedEnvironmentsDisabledError(
          make403('environment_write_not_permitted'),
        ),
      ).toBe(false)
      expect(
        isEnvironmentWriteNotPermittedError(
          make403('environment_write_not_permitted'),
        ),
      ).toBe(true)
    })

    test('#16 formats cloud-only, mixed, and pool-only environment sections', () => {
      const cloudEnv = {
        kind: 'anthropic_cloud' as const,
        environment_id: 'env_123',
        name: 'Default',
        created_at: '2026-01-01T00:00:00Z',
        state: 'active' as const,
      }
      const pool = {
        kind: 'self_hosted_pool' as const,
        pool_id: 'ccpool_abc',
        name: 'Corp GPU Runners',
        alive_runner_count: 3,
        caller_can_enqueue: true,
      }

      const cloudOnly = formatScheduleEnvironmentsSection([cloudEnv], [])
      expect(cloudOnly).toContain('id: env_123, kind: anthropic_cloud')
      expect(cloudOnly).not.toContain('self_hosted_runner_pool_id')

      const mixed = formatScheduleEnvironmentsSection([cloudEnv], [pool])
      expect(mixed).toContain('id: env_123, kind: anthropic_cloud')
      expect(mixed).toContain('id: ccpool_abc, kind: self_hosted_pool')
      expect(mixed).toContain('job_config.ccr.self_hosted_runner_pool_id')
      expect(mixed).not.toContain('No Anthropic-hosted environment is listed')

      const poolOnly = formatScheduleEnvironmentsSection([], [pool])
      expect(poolOnly).toContain('id: ccpool_abc, kind: self_hosted_pool')
      expect(poolOnly).toContain('job_config.ccr.self_hosted_runner_pool_id')
      expect(poolOnly).toContain(
        'No Anthropic-hosted environment is listed for the user, and none was created.',
      )
    })

    test('#170 emits CRON_TZ=<IANA> guidance and examples instead of UTC conversion', () => {
      const prompt = buildSchedulePrompt({
        userTimezone: 'America/New_York',
        invokedLocal: '2026-12-07 09:00:00',
        invokedUtc: '2026-12-07T14:00:00Z',
        connectorsInfo: 'No connectors.',
        gitRepoUrl: 'https://github.com/org/repo',
        environmentsInfo: formatScheduleEnvironmentsSection([], []),
        createdEnvironment: null,
        setupNotes: [],
        needsGitHubAccessReminder: false,
        userArgs: '',
      })

      expect(prompt).toContain(
        '5-field cron, in the time zone of its `CRON_TZ=<IANA time zone>` prefix, or in UTC without one.',
      )
      expect(prompt).toContain('`CRON_TZ=America/New_York 0 9 * * 1-5`')
      expect(prompt).toContain('`CRON_TZ=America/New_York 0 0 * * *`')
      expect(prompt).toContain('Do not convert a cron to UTC')
      expect(prompt).toContain(
        'One-time runs are different: `run_once_at` is always in UTC',
      )
    })

    test('#16 & #170 E2E: /schedule skips default cloud env creation when a usable self-hosted pool exists and filters caller_can_enqueue === false', () => {
      const child = Bun.spawnSync(
        [
          process.execPath,
          '--eval',
          `
          import { mock } from 'bun:test';
          globalThis.MACRO = { VERSION: '2.1.337-test' };
          let createCalled = 0;
          const axiosMod = await import('axios');
          const origGet = axiosMod.default.get.bind(axiosMod.default);
          const origPost = axiosMod.default.post.bind(axiosMod.default);
          axiosMod.default.get = async (url) => {
            if (String(url).includes('/v1/environment_providers')) {
              return { status: 200, statusText: 'OK', data: { environments: [] } };
            }
            if (String(url).includes('/v1/code/runners/self-hosted/pools')) {
              return {
                status: 200,
                statusText: 'OK',
                data: {
                  pools: [
                    { pool_id: 'ccpool_usable', name: 'Usable Pool', alive_runner_count: 2, caller_can_enqueue: true },
                    { pool_id: 'ccpool_denied', name: 'Denied Pool', alive_runner_count: 1, caller_can_enqueue: false },
                  ],
                },
              };
            }
            return origGet(url);
          };
          axiosMod.default.post = async (url, ...rest) => {
            if (String(url).includes('/v1/environment_providers/cloud/create')) {
              createCalled++;
              return { status: 200, data: { environment_id: 'env_new', name: 'claude-code-default', kind: 'anthropic_cloud', created_at: '', state: 'active' } };
            }
            return origPost(url, ...rest);
          };
          const auth = await import('./src/utils/auth.ts');
          mock.module('src/utils/auth.ts', () => ({
            ...auth,
            getClaudeAIOAuthTokens: () => ({ accessToken: 'tok_test', scopes: ['user:mcp_servers'] }),
          }));
          const oauthClient = await import('./src/services/oauth/client.ts');
          mock.module('src/services/oauth/client.ts', () => ({
            ...oauthClient,
            getOrganizationUUID: async () => 'org-uuid-1',
          }));
          const { clearBundledSkills, getBundledSkills } = await import('./src/skills/bundledSkills.ts');
          const { registerScheduleRemoteAgentsSkill } = await import('./src/skills/bundled/scheduleRemoteAgents.ts');
          clearBundledSkills();
          registerScheduleRemoteAgentsSkill();
          const skill = getBundledSkills().find(s => s.name === 'schedule');
          const blocks = await skill.getPromptForCommand('run daily at 9am', { options: { mcpClients: [] } });
          const text = blocks.map(b => b.type === 'text' ? b.text : '').join('');
          process.stdout.write(JSON.stringify({ createCalled, text }));
        `,
        ],
        { cwd: join(import.meta.dir, '../../../..') },
      )
      expect(child.exitCode, child.stderr.toString()).toBe(0)
      const result = JSON.parse(child.stdout.toString()) as {
        createCalled: number
        text: string
      }
      expect(result.createCalled).toBe(0)
      expect(result.text).toContain('ccpool_usable')
      expect(result.text).not.toContain('ccpool_denied')
      expect(result.text).toContain('job_config.ccr.self_hosted_runner_pool_id')
      expect(result.text).toContain('CRON_TZ=')
    })
  })
})
